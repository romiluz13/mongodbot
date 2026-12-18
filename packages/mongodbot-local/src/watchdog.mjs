// The health timer's check, run every minute by mongodbot-health.timer: systemd restarts a runner that died, but not one
// that hangs, and the stack's oneshot unit stays "active" whatever its containers do.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

import { dropTokenVariables, loadConfig } from "./config.mjs";
import { checkModel, modelSettings, modelText } from "./modelCheck.mjs";
import { agentCredential, probeMcp, RECHECK_MS, refusalText, stackSettings } from "./refusal.mjs";
import { localDir, STOPPED_FILE } from "./runnerDir.mjs";
import { listContainers, mountProblem, runCommand, stackPaths, startHolder } from "./stack.mjs";
import { stopStack, upStack } from "./stackCopy.mjs";
import { createTelegramNotify } from "./telegramNotify.mjs";
import { postNotice, telegramSender, turnWritesOff, waitingNotices, writesOffReason } from "./writesOff.mjs";

export const HEARTBEAT_FILE = "heartbeat";
export const BEAT_MS = 15000;
export const STALE_MS = 3 * 60000;
// A runner that has only just started has not beaten yet: assembling its modules and checking them comes first.
export const GRACE_MS = 5 * 60000;
// The stack is rebuilt only after this many looks in a row found it unwell, so a resume from sleep or a slow start does
// not rebuild it, and only so often in an hour, so an agent that keeps crashing cannot keep the host rebuilding.
const UNWELL_TICKS = 3;
const REBUILDS_AN_HOUR = 3;
const HOUR = 60 * 60000;
export const HISTORY_FILE = "health-state.json";
const REFUSED_TOLD = "atlas-refused-told";
const MODEL_TOLD = "model-refused-told";
const BACKUP_TOLD = "model-backup-refused-told";
const QUIET_TOLD = "model-quiet-told";
// A model that stays unreachable or overloaded this long is told too: no refusal, but nothing is answering.
const MODEL_QUIET_MS = 2 * 60 * 60000;
const START_LIMIT_TOLD = "stack-start-limit-told";
const UPDATE_TOLD = "update-failed-told";
const DOWN_TOLD = "stack-down-told";
const RUNNER_TOLD = "runner-told";
const LOOP_RESTARTS = 5;
const LOOP_KICKS = 3;
export const RUNNER_DOWN_MS = 10 * 60000;
// Starts that each fail slowly never make systemd's start limit, so a stack that has not run this long is told anyway.
export const DOWN_MS = 30 * 60000;
// Looks further apart than this are not one stretch of down time: the computer slept, or the check did not run. Longer
// than the check itself may take (mongodbot-health.service).
const LOOK_GAP_MS = 20 * 60000;
const newHistory = () => ({ ticks: 0, rebuilds: [], gaveUp: false, down: null, runnerDown: null, refused: null, modelRefused: null, modelQuiet: null, checkedAt: null });
const GAVE_UP = "the stack stayed unhealthy after three rebuilds within an hour, so it was stopped";
// cat -v: the app container's output is the agent's, and must not drive the terminal that shows it.
const GAVE_UP_ADVICE = "Read what failed with `docker logs mongodbot-app-1 2>&1 | cat -v` and the kept log of the last failed start (stack-failed-start.log in the runner's directory), then start the stack with `pnpm run local:stack`";

// The runner's own user service, out of /proc/<pid>/cgroup. A runner started in a terminal sits in a scope, or in a
// service that is not MongoDBot's and must not be stopped.
export const serviceOfCgroup = (text) => /\/user@\d+\.service\/(?:[^\n]*\/)?(mongodbot[\w@.-]*\.service)\s*$/m.exec(text)?.[1] ?? null;

// CLOCK_MONOTONIC, as systemd's ActiveEnterTimestampMonotonic: it stands still in a suspend and no clock step moves it.
// Written once the runner has its agent and is checking; a heartbeat alone also comes from a runner still waiting.
export const READY_FILE = "runner-ready";
// The updater's own record of its last attempt: the unit's state is lost at a reboot or the next run.
export const LAST_UPDATE_FILE = "update-last.json";
export const monotonicMs = () => Number(process.hrtime.bigint() / 1000000n);

// Written only while the scheduler's minute loop is waking, so a stopped loop goes stale as a frozen process does.
// How long ago it woke is counted on the monotonic clock: after a suspend the beat goes on before the loop's next minute.
export function startHeartbeat({ file, lastWake, every = BEAT_MS, now = Date.now, mono = monotonicMs, onBeat = () => {} }) {
  let seen = lastWake();
  let seenAt = mono() - Math.max(0, now() - seen);
  const beat = () => {
    if (lastWake() !== seen) {
      seen = lastWake();
      seenAt = mono();
    }
    if (!(mono() - seenAt < STALE_MS)) return;
    writeFileSync(file, new Date(now()).toISOString() + " " + process.pid + " " + mono() + "\n", { mode: 0o600 });
    onBeat();
  };
  beat();
  const timer = setInterval(beat, every);
  timer.unref();
  return () => clearInterval(timer);
}

// The last beat: its wall time, and its time on the monotonic clock. null when there is none to read.
export function readHeartbeat(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const [at, , mono] = text.trim().split(" ");
  return { at: Number.isNaN(Date.parse(at)) ? null : Date.parse(at), mono: /^\d+$/.test(mono ?? "") ? Number(mono) : null };
}

// A beat later than now on the monotonic clock is from before a reboot, and counts as no beat.
export const heartbeatAge = (beat, mono = monotonicMs()) => (beat && beat.mono !== null && beat.mono <= mono ? mono - beat.mono : undefined);

// When the runner was last alive before it was last silent: the previous life's last beat, or the last one before a
// suspend or a hang. What a down summary counts from.
export function createLastAlive({ previous, now = Date.now }) {
  let before = previous;
  let last = null;
  const silent = () => last !== null && now() - last > STALE_MS;
  return {
    beat() {
      if (silent()) before = last;
      last = now();
    },
    lastAlive: () => (silent() ? last : before),
  };
}

// The check of the agent's credential runs every 30 minutes, and also just before a rebuild, so that a refusal is found
// before any of the three rebuilds that end in giving up.
export function probeDue(history, now = Date.now()) {
  if (!history.refused && history.ticks >= UNWELL_TICKS - 1) return true;
  const since = now - (history.checkedAt ?? NaN);
  return !(since >= 0 && since < RECHECK_MS);
}

const lostUpdate = (run, updating) => (run.outcome ? run.outcome === "red" : !updating && !run.running);

// What to do about what was seen. `runner` and `stack` are the units' states, `containers` the stack's, as docker lists
// them. `history` is what earlier looks left, and is brought up to date.
export function decide({ updating, stoppedByOwner, runner, heartbeatAgeMs, stack, containers, mounts = null, probe = null, model = null, updateFailed = false, updateRun = null, history = newHistory(), now = Date.now() }) {
  const actions = mounts ? [{ do: "writes_off", reason: mounts }] : [];
  // Containers that differ from the list are the owner's to look at: nothing is started over them.
  const watched = !updating && !stoppedByOwner && stack.active && !mounts;
  const unwell = containers.length === 0 || containers.some((c) => c.state !== "running" || c.status.includes("(unhealthy)"));
  if (probe) history.checkedAt = now;
  if (model?.state === "refused") history.modelRefused = { model: model.model, status: model.status, reason: model.reason, backup: model.backup, ...(model.backupState ? { backupState: model.backupState } : {}) };
  if (model?.state === "ok") history.modelRefused = null;
  if (model?.state === "unknown") history.modelQuiet ??= { since: now, model: model.model, why: model.why };
  else if (model) history.modelQuiet = null;
  if (probe?.state === "refused") history.refused = { cause: probe.cause, address: probe.address, ...(probe.file ? { file: probe.file } : {}) };
  // With nothing left to ask with, a refusal could never be withdrawn, and would hold back rebuilds and notices for good.
  if (probe?.state === "none") history.refused = null;
  if (history.modelRefused && !updating && !stoppedByOwner) actions.push({ do: "tell_model_refused", ...history.modelRefused, ...(history.modelRefused.backupState?.state === "refused" ? { again: "backup" } : {}) });
  else if (history.modelQuiet && now - history.modelQuiet.since >= MODEL_QUIET_MS && !updating && !stoppedByOwner) actions.push({ do: "tell_model_quiet", model: history.modelQuiet.model, why: history.modelQuiet.why });
  // A unit that is inactive beside healthy containers is a stack run by hand, which is not started again from here.
  const byHand = stack.inactive && !unwell;
  const recovered = probe?.state === "ok" && Boolean(history.refused);
  if (recovered) {
    Object.assign(history, { ticks: 0, rebuilds: [], gaveUp: false });
    // Where a restart is due, the refusal is cleared by the caller once the restart has succeeded. Until then the next
    // look asks Atlas again, so a failed restart is retried.
    if (!updating && !stoppedByOwner && !mounts && !byHand) {
      history.checkedAt = null;
      actions.push({ do: "recover" });
    } else history.refused = null;
  }
  // A rebuild cannot make Atlas accept a credential, and three of them would end in writes turned off.
  if (history.refused && !recovered && !updating && !stoppedByOwner) actions.push({ do: "tell_refused", ...history.refused });
  if (!watched || !unwell || history.refused) history.ticks = 0;
  if (watched && !unwell) history.gaveUp = false;
  if (watched && unwell && !recovered && !history.refused && !history.gaveUp && ++history.ticks >= UNWELL_TICKS) {
    history.ticks = 0;
    history.rebuilds = history.rebuilds.filter((at) => now - at < HOUR);
    history.gaveUp = history.rebuilds.length >= REBUILDS_AN_HOUR;
    if (!history.gaveUp) history.rebuilds.push(now);
    actions.push({ do: history.gaveUp ? "give_up" : "stack_up" });
  }
  // systemd has given up on the unit: nothing brings the stack back until the owner has looked.
  if (!updating && !stoppedByOwner && stack.startLimitHit) actions.push({ do: "tell_start_limit" });
  // An update that was killed records nothing, so the unit's own state is what says it did not finish.
  const lost = updateRun && lostUpdate(updateRun, updating);
  if (updateFailed || lost) actions.push({ do: "tell_update_failed", ...(lost ? { run: updateRun.startedAt, ...(updateRun.failedStep ? { step: updateRun.failedStep } : {}) } : {}) });
  // An inactive unit nobody is starting, beside healthy containers, is a stack the owner runs by hand.
  const down = !updating && !stoppedByOwner && !stack.active && !byHand;
  if (!down) history.down = null;
  else {
    const anew = !history.down || history.down.seen > now || now - history.down.seen > LOOK_GAP_MS;
    history.down = { since: anew ? now : history.down.since, seen: now };
    if ((!history.refused || recovered) && !stack.startLimitHit && now - history.down.since >= DOWN_MS) actions.push({ do: "tell_stack_down" });
  }
  // A runner that is stopped or hung checks nothing and can say nothing itself, so this check says it. Its beat is what
  // counts: a runner started by hand beats beside an idle unit. While the stack is down its own notice speaks, and that
  // time is not counted against the runner.
  if (updating || stoppedByOwner || heartbeatAgeMs <= STALE_MS) history.runnerDown = null;
  else {
    const anew = !history.runnerDown || history.runnerDown.seen > now || now - history.runnerDown.seen > LOOK_GAP_MS;
    const paused = down || byHand || stack.startLimitHit;
    history.runnerDown = { since: anew ? now : history.runnerDown.since + (paused ? now - history.runnerDown.seen : 0), seen: now };
    if (!paused && now - history.runnerDown.since >= RUNNER_DOWN_MS) actions.push({ do: "tell_runner_down" });
  }
  // The weekly update stops and starts both units itself. After pnpm run local:stop nothing is started again.
  const hung = !updating && !stoppedByOwner && runner.active && runner.activeForMs > GRACE_MS && !(heartbeatAgeMs <= STALE_MS);
  // A runner that keeps failing may be alive at each look, and even beat: systemd's count of restarts shows the crashes,
  // and this check's own restarts show the hangs.
  if (stoppedByOwner) Object.assign(history, { kicks: [], restarts: [], restartedAt: null });
  const recent = (times) => (times ?? []).filter((at) => at <= now && now - at < HOUR);
  history.kicks = [...recent(history.kicks), ...(hung ? [now] : [])];
  let crashes = 0;
  if (Number.isInteger(runner.restarts)) {
    const before = history.restarts?.at(-1)?.n;
    if (runner.restarts > before) history.restartedAt = now;
    history.restarts = [...(history.restarts ?? []).filter((c) => c.at <= now && now - c.at < HOUR && c.n <= runner.restarts), { at: now, n: runner.restarts }];
    crashes = runner.restarts - history.restarts[0].n;
  }
  if (hung) history.restartedAt = now;
  // The episode ends only after a whole hour without a restart, or a count near the line would be told over and over.
  history.settled = !(history.restartedAt != null && now - history.restartedAt < HOUR);
  // One mark serves every way of telling that the runner fails, and goes once it is well again or the owner stopped it.
  history.runnerCalm = stoppedByOwner || (heartbeatAgeMs <= STALE_MS && history.settled);
  const looping = crashes >= LOOP_RESTARTS || history.kicks.length >= LOOP_KICKS;
  if (looping && !updating && !stoppedByOwner) actions.push({ do: "tell_runner_looping" });
  if (hung) actions.push({ do: "restart_runner" });
  return actions;
}

// The runner's secrets are read into an object of their own, so no process started here inherits them.
function runnerConfig(env, runnerDir, options) {
  try {
    const file = path.join(runnerDir, "secrets.env");
    return loadConfig({ ...env, ...(existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {}) }, runnerDir, options);
  } catch (error) {
    console.log("health: " + error.message);
    return null;
  }
}

// The runner may be down with the stack, since its unit is ordered after the stack's, so with a real bot the message goes
// from here. Without a real bot the message waits for the runner, whose chat page shows it.
async function tellOwner(text, { env, runnerDir, cause }) {
  const config = runnerConfig(env, runnerDir);
  if (config?.telegram !== "real") {
    postNotice(runnerDir, cause, text);
    return true;
  }
  // The error's name alone: its message can hold the address, which holds the token.
  const send = telegramSender(config.secrets.telegramBotToken, config.values.pollConfig.chatId);
  return send(text).catch((error) => (console.log("health: the message was not sent: " + error.name), false));
}

// With _telegramNotify, what waits for the runner also goes into the queue it shares with this check, and what is due
// there is sent from here, so a runner that is down does not hold it back.
export async function tellTelegram({ env, runnerDir, fetch }) {
  const notify = runnerConfig(env, runnerDir, { needSecrets: false })?.notify;
  if (!notify?.token) return;
  const queue = createTelegramNotify({ dir: runnerDir, ...notify, fetch, logger: { log: (event, fields) => console.log("health: " + event + " " + (fields.note ?? fields.error)) } });
  queue.notices(waitingNotices(runnerDir));
  await queue.flush();
}

export async function act(action, { env, paths, runnerDir, run, processes, units = {} }) {
  const command = run ?? runCommand;
  const stop = () => stopStack({ paths, runnerDir, run: command, processes, foreignToo: true });
  if (action.do === "writes_off") {
    turnWritesOff(runnerDir, action.reason);
    // A start under way checks its containers itself, and stops them when they differ.
    if (startHolder(paths) === null) await stop();
  }
  if (action.do === "give_up") {
    const told = writesOffReason(runnerDir)?.startsWith(GAVE_UP);
    if (!turnWritesOff(runnerDir, GAVE_UP, new Date(), GAVE_UP_ADVICE) && !told) postNotice(runnerDir, "stack_gave_up:" + new Date().toISOString(), "Runner notice: " + GAVE_UP + ". " + GAVE_UP_ADVICE + ".");
    await stop();
  }
  const unit = (units.stack ?? "mongodbot-stack.service").replace(/\.service$/, "");
  // Marked only once the owner has it, so a message the bot did not take is tried again.
  const tellOnce = async (name, cause, text) => {
    const marker = path.join(runnerDir, name);
    if (!existsSync(marker) && (await tellOwner(text, { env, runnerDir, cause: cause + ":" + new Date().toISOString() }))) writeFileSync(marker, new Date().toISOString() + "\n", { mode: 0o600 });
  };
  if (action.do === "tell_model_refused") {
    // A backup that answers again ends that episode, so its next refusal is news.
    if (action.backupState?.state === "ok") rmSync(path.join(runnerDir, BACKUP_TOLD), { force: true });
    await tellOnce(action.again ? BACKUP_TOLD : MODEL_TOLD, "model_refused", "Runner notice: " + modelText(action));
  }
  if (action.do === "tell_model_quiet") {
    await tellOnce(QUIET_TOLD, "model_quiet", "Runner notice: MongoDBot's model " + action.model + " has not answered a test call for over " + MODEL_QUIET_MS / 3600000 + " hours (" + action.why + "), so your messages and alerts may be getting no answer. Check the provider's status page and the network.");
  }
  if (action.do === "tell_update_failed") {
    const marker = path.join(runnerDir, UPDATE_TOLD);
    // Each attempt is told once; with no record of one, the failed unit is told until it recovers.
    if (action.run && existsSync(marker) && readFileSync(marker, "utf8").trim() !== action.run) rmSync(marker);
    const where = action.step ? " at the step " + action.step : "";
    const text = "Runner notice: MongoDBot's last automatic update did not finish cleanly" + where + ". Read why with `journalctl --user -u mongodbot-update`, then check the install with `pnpm run doctor`.";
    if (!existsSync(marker) && (await tellOwner(text, { env, runnerDir, cause: "update_failed:" + new Date().toISOString() }))) writeFileSync(marker, (action.run ?? new Date().toISOString()) + "\n", { mode: 0o600 });
  }
  if (action.do === "tell_start_limit") {
    await tellOnce(START_LIMIT_TOLD, "stack_start_limit", "Runner notice: MongoDBot's stack is down and stays down: systemd gave up on " + unit + " after too many failed starts. Read why with `journalctl --user -u " + unit + "`, put it right, then run `systemctl --user reset-failed " + unit + "` and `systemctl --user start " + unit + "`.");
  }
  if (action.do === "tell_runner_down") {
    const runner = (units.runner ?? "mongodbot-runner.service").replace(/\.service$/, "");
    await tellOnce(RUNNER_TOLD, "runner_down", "Runner notice: MongoDBot's runner has not been working for " + RUNNER_DOWN_MS / 60000 + " minutes, so nothing is being checked. Read why with `journalctl --user -u " + runner + "`, then `systemctl --user restart " + runner + "`. If you want it off, run `pnpm run local:stop`.");
  }
  if (action.do === "tell_runner_looping") {
    const runner = (units.runner ?? "mongodbot-runner.service").replace(/\.service$/, "");
    await tellOnce(RUNNER_TOLD, "runner_looping", "Runner notice: MongoDBot's runner keeps crashing or hanging and being restarted, several times within an hour, so checks are being missed. Read why with `journalctl --user -u " + runner + "`.");
  }
  // The start-limit notice has already said that this stack is down.
  if (action.do === "tell_stack_down" && !existsSync(path.join(runnerDir, START_LIMIT_TOLD))) {
    await tellOnce(DOWN_TOLD, "stack_down", "Runner notice: MongoDBot's stack has not been running for " + DOWN_MS / 60000 + " minutes. It may still be starting, or its starts keep failing. Read what happened with `journalctl --user -u " + unit + "`. If you want it off, run `pnpm run local:stop`.");
  }
  if (action.do === "tell_refused") {
    const marker = path.join(runnerDir, REFUSED_TOLD);
    const key = action.cause + " " + action.address;
    const told = existsSync(marker) ? readFileSync(marker, "utf8").trim() : null;
    if (told !== key.trim() && (await tellOwner("Runner notice: " + refusalText(action), { env, runnerDir, cause: "atlas_refused:" + new Date().toISOString() + ":" + key }))) writeFileSync(marker, key + "\n", { mode: 0o600 });
  }
  if (action.do === "recover") {
    // reset-failed: the unit may have used up its starts while Atlas refused.
    await command("systemctl", ["--user", "reset-failed", unit + ".service"]).catch((error) => console.log("health: reset-failed was not run: " + error.message));
    await command("systemctl", ["--user", "restart", "--no-block", unit + ".service"]);
    // The restart is done: a notice that cannot be saved must not count it as failed.
    await tellOwner("Runner notice: Atlas accepts the agent's MCP service account again. MongoDBot is restarting its stack.", { env, runnerDir, cause: "atlas_accepted:" + new Date().toISOString() })
      .catch((error) => console.log("health: the recovery notice was not saved: " + error.message));
  }
  if (action.do === "stack_up") await upStack({ paths, runnerDir, run, processes, env, replace: true, log: (line) => console.log("health: " + line) });
  // try-restart: a runner that was stopped since this check began stays stopped.
  if (action.do === "restart_runner") await command("systemctl", ["--user", "try-restart", "--no-block", units.runner]);
}

function readHistory(file) {
  try {
    return { ...newHistory(), ...JSON.parse(readFileSync(file, "utf8")) };
  } catch {
    return newHistory();
  }
}

async function main(env) {
  const units = {
    runner: env.MONGODBOT_RUNNER_UNIT || "mongodbot-runner.service",
    stack: env.MONGODBOT_STACK_UNIT || "mongodbot-stack.service",
    update: env.MONGODBOT_UPDATE_UNIT || "mongodbot-update.service",
  };
  const paths = stackPaths(env);
  const runnerDir = localDir(env);
  // Before the first child: each inherits this environment.
  dropTokenVariables(env, runnerDir);
  const show = async (unit) => Object.fromEntries((await runCommand("systemctl", ["--user", "show", unit, "--property=ActiveState,Result,ActiveEnterTimestampMonotonic,NRestarts"])).split("\n").filter(Boolean).map((line) => line.split("=")));
  const runner = await show(units.runner);
  const stack = await show(units.stack);
  const updateState = (await show(units.update)).ActiveState;
  const updating = ["active", "activating"].includes(updateState);
  const heartbeatAgeMs = heartbeatAge(readHeartbeat(path.join(runnerDir, HEARTBEAT_FILE)));
  const startLimitHit = stack.ActiveState === "failed" && stack.Result === "start-limit-hit";
  // With no answer from Docker the stack counts as down, whatever its unit says: nothing is rebuilt, and the owner is told.
  let unanswered = false;
  const found = await listContainers({ project: paths.project }).catch((error) => {
    unanswered = true;
    console.log("health: " + error.message);
    return [];
  });
  const containers = found.map((c) => ({ name: c.name, state: c.state, status: c.health ? "(" + c.health + ")" : "" }));
  const historyFile = path.join(runnerDir, HISTORY_FILE);
  const history = readHistory(historyFile);
  let updateRun = null;
  try {
    updateRun = JSON.parse(readFileSync(path.join(runnerDir, LAST_UPDATE_FILE), "utf8"));
    updateRun.running = !updateRun.outcome && sameProcessRuns({ pid: updateRun.pid, startedAt: updateRun.started });
  } catch (error) {
    if (error.code !== "ENOENT") console.log("health: the record of the last update cannot be read: " + error.message);
  }
  const stoppedByOwner = existsSync(path.join(runnerDir, STOPPED_FILE));
  let probe = null;
  let model = null;
  if (!updating && !stoppedByOwner && probeDue(history)) {
    const secrets = runnerConfig(env, runnerDir, { needSecrets: false })?.writeGate;
    const credential = agentCredential({ paths, secrets, runnerDir });
    probe = credential ? { ...(await probeMcp(credential)), file: credential.file } : { state: "none" };
    if (probe.state === "unknown") console.log("health: the Atlas credential check is inconclusive: " + probe.why);
    const settings = modelSettings(stackSettings(paths));
    if (settings) model = await checkModel(settings);
    if (model?.state === "unknown") console.log("health: the model check is inconclusive: " + model.why);
  }
  const actions = decide({
    probe,
    model,
    history,
    updating,
    stoppedByOwner,
    runner: { active: runner.ActiveState === "active", activeForMs: monotonicMs() - Number(runner.ActiveEnterTimestampMonotonic) / 1000, restarts: runner.NRestarts === undefined ? undefined : Number(runner.NRestarts) },
    heartbeatAgeMs,
    stack: { active: !unanswered && stack.ActiveState === "active", inactive: !unanswered && stack.ActiveState === "inactive", startLimitHit },
    containers,
    mounts: mountProblem(found, paths, { starting: startHolder(paths) !== null }),
    updateFailed: updateState === "failed",
    updateRun,
  });
  if (updateState !== "failed" && !(updateRun && lostUpdate(updateRun, updating))) rmSync(path.join(runnerDir, UPDATE_TOLD), { force: true });
  mkdirSync(runnerDir, { recursive: true, mode: 0o700 });
  // Up again, or off by the owner's word: the next time it stays down is told again. An update only pauses the count.
  if (stack.ActiveState === "active") rmSync(path.join(runnerDir, START_LIMIT_TOLD), { force: true });
  if (history.down === null && !updating) rmSync(path.join(runnerDir, DOWN_TOLD), { force: true });
  if (history.runnerCalm) rmSync(path.join(runnerDir, RUNNER_TOLD), { force: true });
  if (!history.refused) rmSync(path.join(runnerDir, REFUSED_TOLD), { force: true });
  if (!history.modelRefused) for (const told of [MODEL_TOLD, BACKUP_TOLD]) rmSync(path.join(runnerDir, told), { force: true });
  if (!history.modelQuiet) rmSync(path.join(runnerDir, QUIET_TOLD), { force: true });
  // Written first: a rebuild that is cut short still counts.
  const save = () => writeFileSync(historyFile, JSON.stringify(history) + "\n", { mode: 0o600 });
  save();
  try {
    await perform(actions, { env, paths, runnerDir, units, history, heartbeatAgeMs, save });
  } finally {
    await tellTelegram({ env, runnerDir }).catch((error) => console.log("health: the Telegram notices were not sent: " + error.name));
  }
}

async function perform(actions, { env, paths, runnerDir, units, history, heartbeatAgeMs, save }) {
  for (const action of actions) {
    console.log("health: " + action.do + (action.name ? " " + action.name : "") + (action.reason ? ": " + action.reason : "") + (action.do === "restart_runner" ? " (heartbeat " + (heartbeatAgeMs === undefined ? "missing" : Math.round(heartbeatAgeMs / 1000) + " s old") + ")" : ""));
    if (action.do !== "recover") {
      await act(action, { env, paths, runnerDir, units });
      continue;
    }
    try {
      await act(action, { env, paths, runnerDir, units });
    } catch (error) {
      console.log("health: the restart failed, and is tried again at the next look: " + error.message);
      continue;
    }
    history.refused = null;
    save();
    rmSync(path.join(runnerDir, REFUSED_TOLD), { force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.env).catch((error) => {
    console.error("health: " + error.message);
    process.exit(1);
  });
}
