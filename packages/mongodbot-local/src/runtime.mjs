import path from "node:path";

import { startDeliver } from "./deliver.mjs";
import { createGateway } from "./gateway.mjs";
import { createLedger } from "./ledger.mjs";
import { runFunction } from "./runner.mjs";
import { createScheduler, loadScheduledTriggers } from "./schedule.mjs";
import { zonedGateConfig } from "./zones.mjs";

const SAFE_CAUSE = /^[a-z_]{1,40}$/;
const POLL_RECORDS = ["pollState", "keepPoll", "staging", "staged", "pending", "pendingOf", "dispatching", "dispatchState", "dispatchOf", "turnEnded", "undispatch", "settle", "notice", "release"];
const WAKE_RECORDS = ["charge", "claimOf", "claim", "alertState", "keepAlertState", "stopReason"];
const WAKING = ["gate", "sweep", "advisor", "brief"];
// An execution id in a read comes from the request; only a plain id reaches the log, so a request cannot write fields.
const SAFE_EXECUTION_ID = /^[A-Za-z0-9._:-]{1,100}$/;

// The child's egress table: Agent Engine calls go to the local gateway; the Admin API admits only the token
// call and read-only v2 calls.
export function productionHosts(gatewayPort) {
  return {
    "agentengine.mongodb.com": { protocol: "http:", hostname: "127.0.0.1", port: gatewayPort },
    "cloud.mongodb.com": { protocol: "https:", hostname: "cloud.mongodb.com", port: 443, routes: [["POST", "/api/oauth/token"], ["GET", "/api/atlas/v2/"]] },
    "api.telegram.org": { protocol: "https:", hostname: "api.telegram.org", port: 443 },
  };
}

// A finished run's result is read and sent at once, and the next queued message goes to the agent, without waiting for
// the minute (L1). Both go through the scheduler's single flight.
export function wakeOnRunEnd(events, scheduler) {
  events.on("run:end", () => scheduler.wake("reconcile").then(() => scheduler.wake("telegramPoll")));
}

// Wires the gateway, the Function runner, the schedules and the deliver stream for one run of the local stack.
export async function createRuntime({ client, node10, appDir, nodeModules, values, secrets, trust, slot, sendNotice, gateway: gatewayOptions, hostsOverride = {}, lastAlive = () => null, logger, expected, memoryForget, notify }) {
  // Without it the poll would run every staged row, as the hosted app does.
  if (!trust || !slot) throw new Error("the runtime needs the runner's trust and the slot of its dispatch mark");
  const ledger = createLedger(client.db("mongodbotLocal").collection("executions"));
  const gateway = await createGateway({
    ...gatewayOptions,
    ledger,
    runs: { started: trust.runStarted, ended: trust.runEnded, open: trust.openRuns },
    onStop: async (workId, why) => {
      // Recorded before the cards are settled: with or without a write gate, a released run stays released.
      if (why) trust.release(workId);
      await gatewayOptions?.onStop?.(workId, ...(why ? [why] : []));
    },
    onLost: (lost) => logger.log("lost", lost),
  });
  gateway.events.on("run:end", (end) => logger.log("agent_run", end));
  gateway.events.on("ledger:error", (err) => logger.log("ledger_error", { error: err.message }));
  gateway.events.on("read:miss", ({ executionId }) => logger.log("execution_read_miss", { executionId: SAFE_EXECUTION_ID.test(executionId) ? executionId : "invalid" }));

  const hosts = { ...productionHosts(gateway.port), ...hostsOverride };
  const everyValue = { ...values, ...secrets };

  // A notice stays queued until the bot has taken it. One the bot refuses must not hold back the ones behind it.
  async function sendNotices() {
    if (!sendNotice) return;
    for (const notice of trust.notices().filter((entry) => !entry.sent)) {
      try {
        if (await sendNotice(notice.text)) trust.noticeSent(notice.cause);
        else logger.log("runner_notice_error", { error: "refused" });
      } catch (err) {
        logger.log("runner_notice_error", { error: err.name });
      }
    }
  }

  async function invoke(name, args = [], { timeoutMs } = {}) {
    const started = Date.now();
    // Only the poll stages and dispatches messages, so only its child is given the key. The scheduler runs one poll
    // at a time, which the mark and the offset rely on.
    const kept = (names) => Object.fromEntries(names.map((record) => [record, (...given) => trust[record](...given)]));
    // A message given to the agent is one an answer is expected to.
    const dispatches = {
      async dispatching(id, info) {
        trust.dispatching(id, info);
        if (info?.workId) expected?.dispatched(id, info.workId);
        // The poll waits for this, so the preferences a message removes are read before the agent has it.
        await memoryForget?.dispatching(id);
      },
      undispatch(id) {
        trust.undispatch(id);
        expected?.undispatched(id);
      },
    };
    const trusted =
      name === "telegramPoll"
        ? { runner: { stampKey: trust.key, slot, dispatchMark: trust.mark(slot) }, onKeep: (mark) => trust.keepMark(slot, mark), records: { ...kept(POLL_RECORDS), ...dispatches } }
        : WAKING.includes(name)
          ? { runner: {}, records: { ...kept(WAKE_RECORDS), lastAlive: async () => lastAlive() } }
          : {};
    const observe = notify
      ? (call, value) => {
          expected?.observe(call, value);
          notify.observe(name, call, value);
        }
      : expected?.observe;
    const zoned = everyValue.gateConfig ? { ...everyValue, gateConfig: zonedGateConfig(everyValue.gateConfig) } : everyValue;
    const result = await runFunction({ file: path.join(appDir, "functions", name + ".js"), args, values: zoned, ...trusted, nodeModules, hosts, client, allowedDatabases: ["mongodbot"], node10, timeoutMs, observe });
    if (result.ok) expected?.returned(name, result.value);
    const cause = result.ok && typeof result.value?.cause === "string" && SAFE_CAUSE.test(result.value.cause) ? result.value.cause : undefined;
    logger.log("function", { function: name, ok: result.ok, ms: Date.now() - started, cause, killed: result.killed, reason: result.error?.code, error: result.error?.message });
    if (name === "telegramPoll") {
      memoryForget?.sweep();
      await sendNotices();
    }
    return result;
  }

  const scheduler = createScheduler({ triggers: loadScheduledTriggers(path.join(appDir, "triggers")), run: (name, options) => invoke(name, [], options) });
  scheduler.events.on("skip", (skip) => logger.log("skip", skip));
  scheduler.events.on("gap", (gap) => logger.log("clock_gap", gap));
  wakeOnRunEnd(gateway.events, scheduler);
  let deliver = null;

  return {
    gateway,
    hosts,
    invoke,
    scheduler,
    startSchedules() {
      expected?.start();
      return scheduler.start();
    },
    async startDeliver() {
      deliver = await startDeliver({ client, run: (event) => invoke("deliver", [event]), onError: (err, event) => logger.log(event === null ? "deliver_suspended" : "deliver_error", { error: err.message }) });
    },
    async stop() {
      scheduler.stop();
      expected?.stop();
      if (deliver) await deliver.stop();
      await gateway.close();
    },
  };
}
