import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { MongoClient } from "mongodb";

import { createClusterMetrics } from "./clusterMetrics.mjs";
import { checkRuntime } from "./check.mjs";
import { APP_DIR, AGENT_DIR, DEFAULT_NODE10, LOCAL_DIR, loadConfig } from "./config.mjs";
import { assertLoopbackStore } from "./guard.mjs";
import { createExpected } from "./expected.mjs";
import { ensureIndexes } from "./indexes.mjs";
import { LOCAL_REQUESTS, LOCAL_RUNNER_ID, createExportStore, createLocalCalls } from "./localCalls.mjs";
import { STACK_PORT } from "./localScope.mjs";
import { createLocalServer } from "./localServer.mjs";
import { createLogger } from "./logger.mjs";
import { launchedAgentId, refusalText } from "./refusal.mjs";
import { createMemoryForget, withMemoryCards } from "./memoryForget.mjs";
import { readMemoryServerLog, startMemoryHealth } from "./memoryHealth.mjs";
import { createRuntime } from "./runtime.mjs";
import { claimRunner, GATEWAY_PORT } from "./runnerClaim.mjs";
import { parseStatus, readStack, stackPaths } from "./stack.mjs";
import { guardWrites, takeNotices, telegramSender, turnWritesOff, writesOffReason } from "./writesOff.mjs";
import { createTelegramNotify } from "./telegramNotify.mjs";
import { createTelegramStandIn } from "./telegramStandIn.mjs";
import { PID_FILE_NAME, sameProcessRuns, startTimeOf, STOPPED_FILE, UNIT_FILE, writeChatUrl } from "./runnerDir.mjs";
import { standInLookups } from "./telegramStore.mjs";
import { liveClock } from "./zones.mjs";
import { markSlot, openTrust } from "./trust.mjs";
import { pinnedCatalogue, targetMismatch, writeScopeOf } from "./watchedScope.mjs";
import { createLastAlive, HEARTBEAT_FILE, HISTORY_FILE, READY_FILE, readHeartbeat, serviceOfCgroup, startHeartbeat } from "./watchdog.mjs";
import { assembleWriteGate, closeUnofferable } from "./writeGate.mjs";

const PID_FILE = path.join(LOCAL_DIR, PID_FILE_NAME);
const REVIEW_EVERY_MS = 3000;
const LOCAL_EVERY_MS = 500;
const NOTICES_EVERY_MS = 5000;
const APP_LOOK_EVERY_MS = 2000;

function ownCgroup() {
  try {
    return readFileSync("/proc/self/cgroup", "utf8");
  } catch {
    return "";
  }
}

const appUp = (status) => Boolean(status?.services.some((service) => service.name === "app" && service.running && service.healthy));

function appDownText() {
  let refused = null;
  try {
    refused = JSON.parse(readFileSync(path.join(LOCAL_DIR, HISTORY_FILE), "utf8")).refused;
  } catch {}
  const next = refused ? refusalText(refused) : 'If it does not come back, see docs/operating.md, "If something goes wrong".';
  return "MongoDBot's agent is not running, so it cannot answer messages or run its checks. " + next;
}

// The degraded runner: while the app container is down it sends nothing to the agent and opens no store, and with the
// local chat page it serves the notices and why. Resolves once the app is up, with the key of the page it served.
async function waitForApp({ look, config, trust, tell, logger, heartbeatFile }) {
  const page = config.telegram === "stand-in" ? await createTelegramStandIn({ port: 8791, journalDir: LOCAL_DIR, storedBelow: trust.pollState().offset, addNotice: trust.notice, nextId: trust.nextUpdateId, runnerNotices: trust.notices, unavailable: appDownText, logger }) : null;
  const chatUrlFile = page ? writeChatUrl(LOCAL_DIR, page.pageUrl) : null;
  writeFileSync(PID_FILE, JSON.stringify({ pid: process.pid, startedAt: startTimeOf(process.pid) }));
  const stopHeartbeat = startHeartbeat({ file: heartbeatFile, lastWake: Date.now });
  const leave = () => {
    if (chatUrlFile) rmSync(chatUrlFile, { force: true });
    rmSync(PID_FILE, { force: true });
    process.exit(0);
  };
  process.once("SIGTERM", leave);
  process.once("SIGINT", leave);
  logger.log("app_down", { note: "the agent app is not up: waiting for it" + (chatUrlFile ? ", and serving the notices; open the address in " + chatUrlFile : "") });
  let status;
  do {
    try {
      takeNotices(LOCAL_DIR, trust);
    } catch (error) {
      logger.log("runner_notice_error", { error: error.name });
    }
    await tell();
    await new Promise((resolve) => setTimeout(resolve, APP_LOOK_EVERY_MS));
    status = await look();
    if (status?.problem) turnWritesOff(LOCAL_DIR, status.problem);
  } while (!appUp(status));
  process.off("SIGTERM", leave);
  process.off("SIGINT", leave);
  stopHeartbeat();
  if (page) await page.close();
  if (chatUrlFile) rmSync(chatUrlFile, { force: true });
  return { status, pageToken: page?.token };
}

async function main() {
  // First, before any spawn: loadConfig takes the secrets out of the environment every helper below inherits.
  const config = loadConfig();
  const node10 = process.env.NODE10 || DEFAULT_NODE10;
  if (!existsSync(node10)) throw new Error("no Node 10.18.1 binary at " + node10 + " (install it with mise, or set NODE10)");
  const probe = spawnSync(node10, ["-v"], { encoding: "utf8" });
  if (probe.error) throw new Error("the child must be Node v10.18.1, and " + node10 + " did not run: " + (probe.error.code ?? probe.error.name));
  const version = probe.stdout.trim();
  if (version !== "v10.18.1") throw new Error("the child must be Node v10.18.1, found " + version);
  if (existsSync(PID_FILE)) {
    let other = {};
    try {
      other = JSON.parse(readFileSync(PID_FILE, "utf8")) ?? {};
    } catch {}
    if (sameProcessRuns(other)) throw new Error("the runner may already be running as pid " + other.pid + ": run pnpm local:stop first");
  }

  // Before anything is written or reached: a second runner finds the first here.
  const claim = await claimRunner();
  // Refuses a runner directory inside the repository before anything is written there.
  const slot = markSlot(config.telegram, config.secrets.telegramBotToken);
  const trust = openTrust(LOCAL_DIR, { slot });
  // This start ends a deliberate stop.
  rmSync(path.join(LOCAL_DIR, STOPPED_FILE), { force: true });
  const unit = serviceOfCgroup(ownCgroup());
  if (unit) writeFileSync(path.join(LOCAL_DIR, UNIT_FILE), unit + "\n", { mode: 0o600 });
  else rmSync(path.join(LOCAL_DIR, UNIT_FILE), { force: true });
  const heartbeatFile = path.join(LOCAL_DIR, HEARTBEAT_FILE);
  // Read before this life writes its own.
  const alive = createLastAlive({ previous: readHeartbeat(heartbeatFile)?.at ?? null });
  const logger = createLogger({ secrets: [trust.key, config.notify?.token, ...Object.values(config.secrets), ...Object.values(config.writeGate).filter(Boolean), ...Object.values(config.localServer).filter(Boolean)] });
  const { catalogue, mismatch } = pinnedCatalogue({ agentDir: AGENT_DIR, runnerDir: LOCAL_DIR, logger });
  // Notices to a real Telegram chat beside the chat page: off unless _telegramNotify is in values.json.
  const notify = config.notify ? createTelegramNotify({ dir: LOCAL_DIR, ...config.notify, logger }) : null;
  notify?.register();
  let writes = null;
  const tell = async () => {
    try {
      await notify?.look({ trust, cards: async () => (await writes?.list()) ?? [] });
    } catch (error) {
      logger.log("telegram_notify_error", { error: error.name });
    }
  };
  const paths = stackPaths(process.env);
  const look = () => readStack({ paths }).catch((error) => (logger.log("stack_read_error", { error: error.name }), null));
  // A Docker that does not answer at the start still ends this run, for its unit to start again.
  let status = await readStack({ paths });
  let pageToken;
  if (!appUp(status)) ({ status, pageToken } = await waitForApp({ look, config, trust, tell, logger, heartbeatFile }));
  const stack = parseStatus(status, config.stack);
  assertLoopbackStore(stack.mongoUri);
  if (mismatch) {
    trust.notice(mismatch.cause, "Runner notice: MongoDBot started without writes. " + mismatch.reason + ".");
    logger.log("write_gate", { note: "writes are off: " + mismatch.reason });
  }
  const envFile = path.join(AGENT_DIR, ".env");
  const otherTarget = targetMismatch(existsSync(envFile) ? readFileSync(envFile, "utf8") : null, config.values.gateConfig);
  if (otherTarget) {
    trust.notice("target_mismatch", "Runner notice: " + otherTarget + ". Make them equal and restart.");
    logger.log("target_mismatch", { note: otherTarget });
  }
  if (status.problem) turnWritesOff(LOCAL_DIR, status.problem);
  takeNotices(LOCAL_DIR, trust);
  // Looked at again before each Approve runs: someone may have started the stack by hand since the health check last did.
  const writesOffNow = async () => {
    if (mismatch) return mismatch.reason;
    let seen;
    try {
      seen = await readStack({ paths });
    } catch {
      return "The runner could not read what the stack's containers mount, so it sends nothing now.";
    }
    if (seen.problem) {
      turnWritesOff(LOCAL_DIR, seen.problem);
      takeNotices(LOCAL_DIR, trust);
    }
    return writesOffReason(LOCAL_DIR);
  };

  mkdirSync(LOCAL_DIR, { recursive: true });
  const nodeModules = path.join(LOCAL_DIR, "functions", "node_modules");
  const assembled = spawnSync(process.execPath, [path.join(APP_DIR, "scripts/assembleNodeModules.js"), "--out", nodeModules], { encoding: "utf8" });
  if (assembled.status !== 0) throw new Error("assembling node_modules failed: " + assembled.stderr.trim());
  const checked = checkRuntime({ node10, appDir: APP_DIR, nodeModules });
  if (checked.problems.length > 0) throw new Error("Node 10 --check failed:\n" + checked.problems.join("\n"));
  logger.log("check", { count: checked.checked, note: "node 10.18.1 --check passed" });

  const client = new MongoClient(stack.mongoUri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const state = client.db("mongodbot");
  const { missing } = await ensureIndexes(state);
  if (missing.length > 0) throw new Error("indexes not listed by getIndexes in mongodbot: " + missing.join("; "));
  let standIn = null;
  let chatUrlFile = null;
  let reviewTimer = null;
  let localTimer = null;
  const hostsOverride = {};
  let running = () => [];
  let runtime = null;
  let memoryForget;
  let scope = null;
  let exportStore = null;
  // The runner's own MongoDB MCP server: off unless _localServer.enabled in values.json. Its reads are answered
  // whichever chat is in use; an export and the approval of its writes need the local chat page.
  const localServer = createLocalServer({ runnerDir: LOCAL_DIR, secrets: config.localServer });
  const protectedPorts = [STACK_PORT, Number(new URL(stack.mongoUri).port) || STACK_PORT];
  if (config.telegram === "stand-in") {
    // reconcile.js:80 fills the same defaults before it holds unasked findings for quiet hours.
    const gateConfig = { quietHours: { start: "22:00", end: "07:00" }, ...config.values.gateConfig };
    // Write proposals from the agent are reviewed here and decided on the chat page.
    scope = writeScopeOf(config.values.gateConfig, config.scratchDatabases);
    if (!scope) logger.log("write_gate", { note: "gateConfig in values.json names no watched project, cluster and database: every proposal is refused" });
    const signal = config.signalReader ? { clientId: config.values.atlasSignalClientId, clientSecret: config.secrets.atlasSignalClientSecret } : null;
    const clock = liveClock(gateConfig);
    exportStore = createExportStore({ runnerDir: LOCAL_DIR });
    const gate = assembleWriteGate({ db: state, catalogue, scope, chatId: config.values.pollConfig.chatId, keys: { ...config.writeGate, stackAgentClientId: launchedAgentId(stackPaths(process.env)) }, writes: config.writes, trust, signal, clock, secretsFile: path.join(LOCAL_DIR, "secrets.env"), logger, localServer, protectedPorts, sampleProof: config.sampleProof });
    // A removed preference's copies in long-term memory are offered on the same page and stop with the other writes.
    memoryForget = createMemoryForget({ dir: LOCAL_DIR, db: state, trust, chatId: config.values.pollConfig.chatId, userId: config.values.gateConfig?.agentUserId ?? "owner", clock, logger });
    writes = guardWrites(withMemoryCards(gate, memoryForget), { now: writesOffNow, shown: () => mismatch?.reason ?? writesOffReason(LOCAL_DIR) });
    await writes.recoverInterrupted();
    const review = () => writes.reviewPending().catch((err) => logger.log("write_review_error", { error: err.name }));
    reviewTimer = setInterval(review, REVIEW_EVERY_MS);
    reviewTimer.unref();
    logger.log("write_gate", { note: "sentinel " + (writes.keys.sentinel ? "on" : "off (no ANTHROPIC_API_KEY or GEMINI_API_KEY in secrets.env: proposals wait)") + ", executor " + (writes.off ? "off (" + writes.off + ": approved writes are refused)" : "on") });
    standIn = await createTelegramStandIn({
      port: 8791,
      token: pageToken,
      writes,
      exports: exportStore,
      progress: () => running(),
      nextId: trust.nextUpdateId,
      runnerNotices: trust.notices,
      journalDir: LOCAL_DIR,
      storedBelow: trust.pollState().offset,
      addNotice: trust.notice,
      ...standInLookups({ state, startedAt: new Date() }),
      quietWindow: clock,
      onSend: () => runtime?.scheduler.wake("telegramPoll"),
      stop: async () => (runtime ? runtime.gateway.stop() : { runs: 0, failed: 0 }),
      logger,
    });
    hostsOverride["api.telegram.org"] = { protocol: "http:", hostname: "127.0.0.1", port: standIn.port };
    chatUrlFile = writeChatUrl(LOCAL_DIR, standIn.pageUrl);
    logger.log("telegram_stand_in", { port: standIn.port, note: "chat page: open the address in " + chatUrlFile });
  }
  // The agent's proposal tool reads this: without a chat page nothing could ever offer a proposal, so it records none.
  await state.collection(LOCAL_REQUESTS).replaceOne({ _id: LOCAL_RUNNER_ID }, { chatPage: exportStore !== null }, { upsert: true });
  // After that mark, so the agent records nothing new behind it.
  if (config.telegram === "real") await closeUnofferable({ db: state, trust });
  // Never another cluster's numbers: the agent's own settings must name the same target.
  const watched = otherTarget ? undefined : writeScopeOf(config.values.gateConfig, config.scratchDatabases)?.target;
  const metrics = config.signalReader && watched ? createClusterMetrics({ clientId: config.values.atlasSignalClientId, clientSecret: config.secrets.atlasSignalClientSecret, target: watched }) : null;
  const localCalls = createLocalCalls({ db: state, server: localServer, scope, metrics, ownerWork: (id) => runtime?.gateway.ownerWork(id) ?? null, runs: { mark: () => runtime?.gateway.runMark() ?? 0, since: (mark) => runtime?.gateway.runsSince(mark) ?? [] }, trust, chatId: config.values.pollConfig.chatId, exportStore, protectedPorts, logger });
  let serving = false;
  localTimer = setInterval(() => {
    if (serving) return;
    serving = true;
    localCalls.serve().catch((err) => logger.log("local_call_error", { error: err.name })).finally(() => (serving = false));
  }, LOCAL_EVERY_MS);
  localTimer.unref();
  runtime = await createRuntime({
    client,
    node10,
    appDir: APP_DIR,
    nodeModules,
    values: config.values,
    secrets: config.secrets,
    trust,
    slot,
    gateway: { port: GATEWAY_PORT, claim, upstream: stack.playgroundUrl, projectId: stack.projectId, streamRoute: config.stack.streamRoute ?? "same-path", onStop: (workId, why) => writes?.stopRun(workId, why) },
    lastAlive: alive.lastAlive,
    hostsOverride,
    expected: createExpected({ dir: LOCAL_DIR, trust, gateConfig: config.values.gateConfig, pollConfig: config.values.pollConfig, logger }),
    memoryForget,
    notify,
    // The stand-in page reads the runner's queue itself; a real bot has to be told.
    sendNotice: config.telegram === "real" ? telegramSender(config.secrets.telegramBotToken, config.values.pollConfig.chatId) : undefined,
    logger,
  });
  running = runtime.gateway.running;
  await runtime.startDeliver();
  runtime.startSchedules();
  writeFileSync(PID_FILE, JSON.stringify({ pid: process.pid, startedAt: startTimeOf(process.pid) }));
  const stopHeartbeat = startHeartbeat({ file: heartbeatFile, lastWake: runtime.scheduler.lastWake, onBeat: alive.beat });
  const takeAndTell = () => {
    try {
      takeNotices(LOCAL_DIR, trust);
    } catch (error) {
      logger.log("runner_notice_error", { error: error.name });
    }
    return tell();
  };
  const noticeTimer = setInterval(takeAndTell, NOTICES_EVERY_MS);
  noticeTimer.unref();
  takeAndTell();

  const memoryHealth = startMemoryHealth({ agentDir: AGENT_DIR, collection: state.collection("memory_health"), logger, canaryDir: config.memoryCanary ? LOCAL_DIR : null, tell: trust.notice, serverLog: readMemoryServerLog });

  let stopping = false;
  const stop = async (signal) => {
    if (stopping) return;
    stopping = true;
    logger.log("stopping", { note: signal });
    if (reviewTimer) clearInterval(reviewTimer);
    if (localTimer) clearInterval(localTimer);
    writes?.stop();
    stopHeartbeat();
    rmSync(path.join(LOCAL_DIR, READY_FILE), { force: true });
    clearInterval(noticeTimer);
    memoryHealth?.stop();
    await runtime.stop();
    await localServer.close();
    // After the runtime, so a Function mid-send still gets its answer.
    if (standIn) await standIn.close();
    if (chatUrlFile) rmSync(chatUrlFile, { force: true });
    await client.close();
    rmSync(PID_FILE, { force: true });
    process.exit(0);
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
  // Said last: whoever reads it may stop the runner at once.
  writeFileSync(path.join(LOCAL_DIR, READY_FILE), JSON.stringify({ pid: process.pid, at: Date.now() }) + "\n", { mode: 0o600 });
  logger.log("started", { port: runtime.gateway.port, note: config.signalReader ? "signal reader on" : "no " + config.secretEnv.atlasSignalClientSecret + " in " + path.join(LOCAL_DIR, "secrets.env") + ": the gate will report lost visibility" });
}

main().catch((err) => {
  process.stderr.write("local runner: " + err.message + "\n");
  process.exit(1);
});
