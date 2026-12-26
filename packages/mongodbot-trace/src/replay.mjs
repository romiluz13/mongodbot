// One incident of an invented shop: the shipped gate, sweep and daily review over stand-in Atlas answers and collections, then the shipped agent on the
// payload they woke it with. REAL and recorded once (fixtures/incidents.json): every slow query line, index list, count, plan and index statistic.
// SHAPED BY HAND after the Admin API's documented fields, because no local server answers for Atlas: alerts, events, metrics, logins and index suggestions.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { runRealAgent } from "./agentRun.mjs";

const nodeRequire = createRequire(import.meta.url);
const gate = (name) => nodeRequire(path.resolve(import.meta.dirname, "../../../atlas-app/lib/gate", name));
const { runAdvisor } = gate("advisorCore.js");
const { runSweep } = gate("sweepCore.js");
const { runBrief } = gate("briefCore.js");
const { rememberResult } = gate("incidentMemory.js");
const { fakeCollection } = gate("testSupport.js");
const { gateHarness, cpuAlert, quietHour, FRIDAY_0212, GROUP_ID, HOUR, DAY } = gate("incidentSupport.js");
const { vitalsReader, vitalsEnv, PRIMARY, SECONDARY_A, SECONDARY_B } = gate("vitalsSupport.js");
const { withHealthyNodes, withQuietDatabases } = gate("healthSupport.js");
const { slowLogReader } = gate("slowQuerySupport.js");
const { shape, suggestion } = gate("suggestedIndexSupport.js");
const { event } = gate("eventsSupport.js");

const RECORDED = JSON.parse(readFileSync(path.join(import.meta.dirname, "fixtures/incidents.json"), "utf8"));
const TARGET = { projectId: GROUP_ID, clusterName: "shopcluster", databaseName: "shopdb" };
const CALM = { SYSTEM_MEMORY_USED: [2000000] };

export { cpuAlert, event, quietHour, FRIDAY_0212, HOUR, DAY, PRIMARY };

const toolName = (tool) => `mongodb__${tool.replaceAll("-", "_")}`;

/** A read the agent makes that the real MongoDB MCP Server answered: `kind` is indexes, size, explain, indexStats or options.<index name>. */
export function read(collection, kind) {
  const { tool, arguments: args } = RECORDED.answers[`${collection}.${kind}`];
  return { name: toolName(tool), args };
}

function recordedAnswer(name, args) {
  const found = Object.values(RECORDED.answers).find((answer) => toolName(answer.tool) === name && isDeepStrictEqual(answer.arguments, args));
  if (found === undefined) throw new Error(`nothing was recorded for ${name} ${JSON.stringify(args)}`);
  return JSON.stringify({ isError: false, ...found.result });
}

/**
 * The shop at `at`, a quiet Friday night unless told otherwise. `review()` runs the daily review, `check()` the 30-minute checks and `alert()` opens
 * an alert; each returns the run it woke, or null.
 */
export function incident({ at = FRIDAY_0212, valueAt, events, config } = {}) {
  const h = gateHarness({ at, valueAt, events, config: { databaseName: TARGET.databaseName, ...config } });
  const { clock, collections, deps } = h;
  for (const name of ["findings", "sweepTicks", "advisorTicks", "pingRecord", "localRequests", "outbox", "briefTicks", "maintenanceRuns", "memoryHealth"]) collections[name] = fakeCollection(name);
  collections.writeApprovals.name = "write_approvals";
  collections.maintenanceRuns.name = "maintenance_runs";
  const log = [];
  const logins = [];
  const indexes = { shapes: [], suggestedIndexes: [], unusedIndexes: [], redundantIndexes: [] };
  const hourly = deps.reader;
  const vitals = withHealthyNodes(vitalsReader(vitalsEnv({ values: { [PRIMARY]: CALM, [SECONDARY_A]: CALM, [SECONDARY_B]: CALM } }), clock), clock);
  deps.reader = {
    ...withQuietDatabases(vitals, TARGET.clusterName),
    listAlerts: hourly.listAlerts,
    listEvents: hourly.listEvents,
    getProcessMeasurements: (params) => (params.granularity === "PT1H" ? hourly : vitals).getProcessMeasurements(params),
    listAccessLogs: async () => ({ ok: true, body: { accessLogs: logins } }),
    listSlowQueryLogs: (params) => slowLogReader({ rows: log }).listSlowQueryLogs(params),
    listClusterSuggestedIndexes: async () => ({ ok: true, body: { shapes: indexes.shapes, suggestedIndexes: indexes.suggestedIndexes } }),
    listDropIndexSuggestions: async () => ({ ok: true, body: { unusedIndexes: indexes.unusedIndexes, redundantIndexes: indexes.redundantIndexes, hiddenIndexes: [] } }),
  };

  async function woken(work) {
    const before = h.calls.length;
    await work();
    return h.calls.length > before ? wokenRun(h.calls.at(-1), collections, () => clock.t) : null;
  }

  let watching = false;
  /** The gate's first look only records what is already open, so it has looked an hour before. */
  async function watch() {
    if (watching) return;
    const now = clock.t;
    await h.tick(now - HOUR);
    clock.t = now;
    watching = true;
  }

  return {
    clock,
    collections,
    env: h.env,
    /** `count` lines of the last 20 hours: the recorded ones over and over, each at its own time, because the log of a busy day repeats them. */
    logged(name, count, change = (line) => line) {
      const lines = RECORDED.lines[name];
      for (let i = 0; i < count; i++) {
        const line = change(structuredClone(lines[i % lines.length]));
        line.t.$date = new Date(clock.t - 20 * HOUR + i * 1000).toISOString();
        line.attr.opid = log.length;
        log.push({ process: 1, t: line.t.$date, entry: { line: JSON.stringify(line), namespace: line.attr.ns } });
      }
    },
    failedLogins(ipAddress, usernames) {
      const since = clock.t - usernames.length * 60000;
      usernames.forEach((username, i) => logins.push({ authResult: false, authSource: "admin", failureReason: "AuthenticationFailed", ipAddress, username, timestamp: new Date(since + i * 60000).toString() }));
    },
    suggested(collection, keys, { avgMs, count, inefficiencyScore }) {
      const n = indexes.shapes.length + 1;
      const from = shape(1, n, `shopdb.${collection}`, avgMs, count, inefficiencyScore);
      indexes.shapes.push(from);
      indexes.suggestedIndexes.push({ ...suggestion(1, n, `shopdb.${collection}`, [], [from.id], 1e8), index: Object.entries(keys).map(([field, direction]) => ({ [field]: direction })) });
    },
    /** An index Atlas suggests to drop; `list` is unusedIndexes or redundantIndexes. */
    spare(list, collection, name, keys, sizeBytes) {
      indexes[list].push({ namespace: `shopdb.${collection}`, name, index: [keys], sizeBytes, accessCount: 0, since: "2026-10-01T00:00:00Z" });
    },
    review: () => woken(() => runAdvisor(deps)),
    check: () => woken(() => runSweep(deps)),
    /** The morning brief as the owner reads it. */
    async brief() {
      const sent = [];
      await runBrief({ ...deps, emitNotice: async (notice) => void sent.push(notice.text) });
      return sent.join("\n\n");
    },
    clear: h.clear,
    /** The same tools in the owner's own chat, which no incident started. */
    chat: (text) => wokenRun({ payload: { kind: "chat" }, message: text }, collections, () => clock.t),
    async alert(alert) {
      await watch();
      return woken(() => h.open(alert));
    },
  };
}

/** A run the gate started: `told` is what the shipped agent holds before its first model call, by tool, and `asked` its opening message. */
async function wokenRun(request, collections, now) {
  const input = { payload: { ...request.payload, message: request.message } };
  const runScripted = async (steps) => {
    const proposed = [];
    const run = await runRealAgent({ input, steps, watchedTarget: TARGET, mcpAnswer: recordedAnswer, state: { collections, now, proposed } });
    return { result: JSON.parse(run.response), replies: run.replies, mcpCalls: run.mcpCalls, proposed, opening: run.opening, humanTexts: run.humanTexts };
  };
  const first = await runScripted([{ final: { kind: "unavailable", workId: "unknown", summary: "Nothing read.", coverageGaps: [], claims: [] } }]);
  return {
    payload: request.payload,
    told: first.opening,
    asked: first.humanTexts.join("\n"),
    /** The run again, with a model that makes `calls` and answers `final(id)`, where `id(n)` cites its n-th call. */
    answer: (calls, final) => runScripted([...calls.map((call) => ({ call })), { final: ({ evidenceId }) => final(evidenceId) }]),
    /** The result as delivery would hand it to the incident memory. */
    remember: (result) => rememberResult(collections.incidents, collections.work.docs.at(-1), result, now()),
  };
}
