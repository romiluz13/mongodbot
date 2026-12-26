"use strict";

const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const { runSweep } = require("./sweepCore");
const { runBrief } = require("./briefCore");
const { normalizeConfig } = require("./gateCore");
const { applyDetectorRun } = require("./findingsCore");
const { tellFindings } = require("./findingsTell");
const { fakeCollection } = require("./testSupport");
const { PRIMARY, SECONDARY_A, SECONDARY_B, vitalsReader, vitalsEnv } = require("./vitalsSupport");
const { withHealthyNodes } = require("./healthSupport");
const { GROUP_ID, DAY, HOUR, iso, hourlyBody } = require("./incidentSupport");

const MINUTE = 60000;
// Friday 2026-11-27, 14:00 in the owner's zone.
const NOON = Date.parse("2026-11-27T12:00:00Z");
const CONNECTIONS = "vitals:shopcluster:connections";
const LIMIT = 3000;

function harness(options) {
  const opts = options || {};
  const clock = { t: NOON };
  const env = { vitals: vitalsEnv(), events: opts.events || [], fail: {}, calls: [], usual: opts.usual || 200 };
  const calm = { SYSTEM_MEMORY_USED: [2000000] };
  const set = (connections) => {
    env.vitals.values = { [PRIMARY]: Object.assign({ CONNECTIONS: [connections] }, calm), [SECONDARY_A]: calm, [SECONDARY_B]: calm };
    Object.keys(env.busy || {}).forEach((id) => (env.vitals.values[id] = Object.assign({ CONNECTIONS: [env.busy[id]] }, calm)));
  };
  set(200);
  const collections = {};
  ["findings", "gateState", "work", "sweepTicks", "pingRecord", "incidents", "writeApprovals"].forEach((name) => {
    collections[name] = fakeCollection(name);
  });
  const reader = vitalsReader(env.vitals, clock);
  const recent = reader.getProcessMeasurements;
  reader.getProcessMeasurements = async (params) => {
    if (params.granularity !== "PT1H") return recent(params);
    env.calls.push("hourly");
    return env.fail.hourly || { ok: true, body: hourlyBody(params.processId, params.metrics, () => (typeof env.usual === "number" ? env.usual : env.usual[params.processId]), clock.t) };
  };
  reader.listEvents = async (params) => {
    env.calls.push("events");
    if (env.fail.events) return env.fail.events;
    return { ok: true, body: { results: env.events.filter((event) => params.eventType.indexOf(event.eventTypeName) !== -1 && Date.parse(event.created) >= Date.parse(params.minDate)) } };
  };
  reader.listAccessLogs = async () => ({ ok: true, body: { accessLogs: [] } });
  withHealthyNodes(reader, clock);
  const calls = [];
  const deps = {
    config: Object.assign({ groupId: GROUP_ID, clusterName: "shopcluster", utcOffsetMinutes: 120, tierMaxConnections: { M30: LIMIT } }, opts.config || {}),
    reader,
    collections,
    now: () => clock.t,
    sha256Hex: (text) => crypto.createHash("sha256").update(text).digest("hex"),
    emitNotice: async () => {},
    startRun: async (request) => {
      calls.push(request);
      return { state: "started", executionId: "exec-" + calls.length, sessionId: request.sessionId };
    },
    clock: { setTimeout: (fn) => setTimeout(fn, 50), clearTimeout },
  };
  return {
    deps,
    env,
    clock,
    collections,
    calls,
    async sweep(at, connections) {
      clock.t = at;
      set(connections);
      await runSweep(deps);
    },
    last: () => calls[calls.length - 1].payload.incident,
  };
}

test("a finding that comes back is told with its earlier times, which reopening it no longer erases", async () => {
  const h = harness();
  await h.sweep(NOON - 10 * DAY, 2600);
  assert.deepStrictEqual(h.last().history, []);
  await h.sweep(NOON - 9 * DAY, 200);
  await h.sweep(NOON - 4 * DAY, 2600);
  await h.sweep(NOON - 3 * DAY, 200);
  await h.sweep(NOON, 2600);
  assert.strictEqual(h.calls.length, 3);
  assert.deepStrictEqual(h.last().history, ["shopcluster connections at 87% of the 3000 per-node maximum (M30): 3rd time since 17 Nov."]);
  const memory = h.collections.incidents.docs[0];
  assert.deepStrictEqual([memory._id, memory.episodes.map((episode) => [episode.openedAt.getTime(), episode.closedAt.getTime()])], ["finding:" + CONNECTIONS, [[NOON - 10 * DAY, NOON - 9 * DAY], [NOON - 4 * DAY, NOON - 3 * DAY]]]);
});

const TITLE = "shopcluster connections at 87% of the 3000 per-node maximum (M30)";

function tiers(h) {
  for (let day = 0; day <= 30; day++) h.collections.gateState.docs.push({ _id: "vitals-day:" + iso(NOON - day * DAY).slice(0, 10), tier: "M30" });
}

test("a vitals finding stands beside the same hour of earlier weeks and what changed before the check that found it", async () => {
  const h = harness({ events: [{ id: "e1", eventTypeName: "PRIMARY_ELECTED", created: iso(NOON - 10 * MINUTE), clusterName: "shopcluster", hostname: PRIMARY.split(":")[0] }] });
  tiers(h);
  await h.sweep(NOON - DAY, 200);
  await h.sweep(NOON, 2600);
  assert.deepStrictEqual(h.last(), {
    readAt: "2026-11-27T12:00:00.000Z",
    baseline: ["CONNECTIONS on shard-00-01: 2600 at the last check; same hour on the last 4 Fridays: 200 (hourly averages)."],
    changes: ["13:50 primary election on shard-00-01 (10 min before the check that found it)."],
    history: [],
    said: [],
    unread: [],
  });
});

test("reads that fail are named, and the run for the finding starts all the same", async () => {
  const h = harness();
  h.env.fail.hourly = { ok: false, kind: "network" };
  h.collections.incidents.findOne = async () => {
    throw new Error("no incidents");
  };
  await h.sweep(NOON, 2600);
  assert.deepStrictEqual(h.last().unread, ["Same-hour baseline: not read (Atlas could not be reached).", "Earlier times: not read (the answer could not be used)."]);
  await h.sweep(NOON + HOUR, 200);
  await h.sweep(NOON + 2 * HOUR, 2600);
  assert.strictEqual(h.calls.length, 2, "it opened again although its last episode could not be kept");
});

test("a finding with no time it began gets no changes and says so, and no hourly point is read for it", async () => {
  const h = harness({ events: [{ id: "e1", eventTypeName: "INDEX_FAILED_INDEX_BUILD", created: iso(NOON - 10 * MINUTE), clusterName: "shopcluster" }] });
  await h.sweep(NOON, 200);
  const incident = h.last();
  assert.deepStrictEqual([incident.baseline, incident.changes], [[], []]);
  assert.deepStrictEqual(incident.unread, ["Atlas events: not looked up, because no finding here has a time it began."]);
  assert.deepStrictEqual(h.env.calls, ["events"], "only the sweep's own read");
});

const SUGGESTED = "suggested_index:shop.orders:status_1";
const PATTERN = { fingerprint: SUGGESTED, severity: "warn", title: "Slow query on shop.orders: avg 900 ms, inefficiency 60000; index {status:1} suggested", evidence: { namespace: "shop.orders", index: [{ status: 1 }], avgMs: 900, count: 40, inefficiencyScore: 60000 } };

// The same finding opens, closes and opens again on the given days, and `cards` are what the owner decided meanwhile.
async function reopened(cards, days) {
  const collections = {};
  ["findings", "gateState", "work", "pingRecord", "incidents", "writeApprovals"].forEach((name) => {
    collections[name] = fakeCollection(name);
  });
  cards.forEach((card) => collections.writeApprovals.docs.push(card));
  const clock = { t: 0 };
  const deps = { collections, clock: { setTimeout, clearTimeout }, now: () => clock.t, sha256Hex: (text) => crypto.createHash("sha256").update(text).digest("hex"), emitNotice: async () => {}, startRun: async (request) => ({ state: "started", executionId: "exec-1", sessionId: request.sessionId }) };
  let applied;
  for (const [i, day] of days.entries()) {
    clock.t = NOON + day * DAY;
    applied = await applyDetectorRun(deps, { detector: "suggested_index", complete: true, candidates: i % 2 === 0 ? [PATTERN] : [] });
  }
  const config = normalizeConfig({ groupId: GROUP_ID, clusterName: "shopcluster", utcOffsetMinutes: 120 });
  await tellFindings(deps, config, clock.t, applied.toTell);
  const work = collections.work.docs;
  return work[work.length - 1].payload.incident;
}

const card = (day, overrides) => Object.assign({ _id: "card" + day, tool: "create-index", status: "executed", arguments: { database: "shop", collection: "orders", definition: [] }, approvedAt: new Date(NOON + day * DAY), decidedAt: new Date(NOON + day * DAY) }, overrides || {});

test("an index change the owner approved since the finding last opened is told, with how long before this opening", async () => {
  const incident = await reopened([card(-13)], [-14, -12, -3]);
  assert.deepStrictEqual(incident.history, [
    "Slow query on shop.orders: avg 900 ms, inefficiency 60000; index {status:1} suggested: 2nd time since 13 Nov. Index change approved since the last opening: create-index on shop.orders on 14 Nov, 10 days before this one.",
  ]);
  assert.deepStrictEqual(incident.unread, ["Atlas events: not looked up, because no finding here has a time it began."]);
});

test("a change to another collection, one that never ran, a data write, or one from before the last opening is not told", async () => {
  const orders = { database: "shop", collection: "orders", definition: [] };
  const incident = await reopened(
    [card(-13, { arguments: { database: "shop", collection: "orders_archive" } }), card(-13.5, { status: "rejected", arguments: orders }), card(-8, { tool: "insert-many", arguments: orders }), card(-20, { arguments: orders })],
    [-14, -12, -3]
  );
  assert.deepStrictEqual(incident.history, ["Slow query on shop.orders: avg 900 ms, inefficiency 60000; index {status:1} suggested: 2nd time since 13 Nov."]);
});

test("a change on the day it came back is under a day before, and one day is one day", async () => {
  for (const [day, text] of [[-3.5, "less than a day before this one."], [-4.5, "1 day before this one."]]) assert.ok((await reopened([card(day)], [-14, -12, -3])).history.join(" ").endsWith(text), text);
});

test("a node that stopped answering began at its last sign of life, so what followed that is no change before it", async () => {
  const down = (lastPing) => ({ _id: "hosts:shopcluster:n1", detector: "hosts", severity: "warn", state: "open", title: "shopcluster node shard-00-01 has not pinged Atlas for 30 min", firstSeen: new Date(NOON), lastSeen: new Date(NOON), toldCount: 0, evidence: { node: "shopcluster-shard-00-01", lastPing, minutesSincePing: 30, limitMinutes: 15 } });
  const config = normalizeConfig({ groupId: GROUP_ID, clusterName: "shopcluster", utcOffsetMinutes: 120 });
  const events = [["PRIMARY_ELECTED", 28], ["CLUSTER_UPDATE_STARTED", 33]].map(([eventTypeName, minutes]) => ({ id: eventTypeName, eventTypeName, created: iso(NOON - minutes * MINUTE), clusterName: "shopcluster" }));
  const h = harness({ events });
  await tellFindings(h.deps, config, NOON, [down(iso(NOON - 30 * MINUTE))]);
  assert.deepStrictEqual(h.last().changes, ["13:27 cluster configuration change started (3 min before the node's last sign of life)."]);
});

test("a memory that never answers does not hold a finding from opening again", { timeout: 5000 }, async () => {
  const h = harness();
  await h.sweep(NOON - 2 * HOUR, 2600);
  await h.sweep(NOON - HOUR, 200);
  h.collections.incidents.findOne = () => new Promise(() => {});
  await h.sweep(NOON, 2600);
  assert.strictEqual(h.calls.length, 2);
});

test("findings told by the morning brief, which has no reader, keep their history and name what was not read", async () => {
  const h = harness({ config: { quietHours: { start: "22:00", end: "07:00" } } });
  const night = Date.parse("2026-11-27T01:00:00Z");
  await h.sweep(night - 3 * DAY, 2600);
  await h.sweep(night - 2 * DAY, 200);
  await h.sweep(night, 2600);
  assert.strictEqual(h.calls.length, 0);
  h.clock.t = Date.parse("2026-11-27T05:00:00Z");
  await runBrief(Object.assign({}, h.deps, { reader: undefined, collections: Object.assign({ briefTicks: fakeCollection("briefTicks"), maintenanceRuns: fakeCollection("maintenanceRuns"), memoryHealth: fakeCollection("memoryHealth") }, h.collections) }));
  assert.strictEqual(h.calls.length, 1);
  assert.deepStrictEqual(h.last().history, [TITLE + ": 2nd time since 24 Nov."]);
  assert.deepStrictEqual(h.last().unread, ["Same-hour baseline: not read (the morning brief does not read Atlas).", "Atlas events: not read (the morning brief does not read Atlas)."]);
});

const ROUTER = PRIMARY.replace("27017", "27016");

// Atlas gives a router and the mongod on the same machine one userAlias.
function sharded() {
  const h = harness({ usual: { [ROUTER]: 2700, [PRIMARY]: 40 } });
  const listed = h.env.vitals.processes.results;
  listed.push(Object.assign({}, listed.find((item) => item.id === PRIMARY), { id: ROUTER, port: 27016, typeName: "SHARD_MONGOS" }));
  tiers(h);
  return h;
}

test("a router's connections are compared with the router's own, not with those of the mongod of the same name", async () => {
  const h = sharded();
  await h.sweep(NOON - DAY, 40);
  h.env.busy = { [ROUTER]: 2750 };
  await h.sweep(NOON, 40);
  assert.deepStrictEqual(h.last().baseline, ["CONNECTIONS on shard-00-01: 2750 at the last check; same hour on the last 4 Fridays: 2700 (hourly averages)."]);
});

test("a finding kept without the process id has no baseline when two processes have its name, and says why", async () => {
  const h = sharded();
  await h.sweep(NOON - DAY, 40);
  const config = normalizeConfig(h.deps.config);
  const alias = PRIMARY.replace("atlas-ab12cd", "shopcluster").split(":")[0];
  await tellFindings(h.deps, config, NOON, [{ _id: CONNECTIONS, detector: "vitals", severity: "warn", state: "open", title: "Connections", firstSeen: new Date(NOON), lastSeen: new Date(NOON), toldCount: 0, evidence: { node: alias, connections: 2750 } }]);
  assert.deepStrictEqual(h.last().baseline, ["CONNECTIONS on shard-00-01: 2750 at the last check; no baseline, because 2 processes have this name and the finding does not say which."]);
  assert.ok(!h.env.calls.includes("hourly"));
});

const REVIEW = NOON - 5 * HOUR;
const found = (detector, evidence, overrides) => Object.assign({ _id: detector + ":one", detector, severity: "warn", state: "open", title: "Found by " + detector, firstSeen: new Date(REVIEW), lastSeen: new Date(REVIEW), toldCount: 0, evidence }, overrides || {});
const HEAVIER = () => found("query_shapes", { namespace: "shop.orders" });
const SLOW = () => found("slow_query", { namespace: "shop.orders" });
const BACKUP = () => found("backups", { ageHours: 60, frequencyHours: 6 }, { severity: "critical" });
const owned = (id, status, hoursBefore, tool, args) => ({ _id: id, tool, status, arguments: args, [status === "rejected" ? "decidedAt" : "approvedAt"]: new Date(REVIEW - hoursBefore * HOUR) });
const orders = (more) => Object.assign({ database: "shop", collection: "orders" }, more);
const CARDS = () => [
  owned("drop", "executed", 1, "drop-index", orders({ indexName: "status_1" })),
  owned("carts", "executed", 2, "drop-index", { database: "shop", collection: "carts", indexName: "a_1" }),
  owned("cluster", "executed", 50, "atlas-pause-resume-cluster", { action: "resume" }),
  owned("old", "executed", 8 * 24, "create-index", orders()),
  owned("after", "executed", -1, "create-index", orders()),
  owned("no", "rejected", 24, "create-index", orders()),
  owned("no2", "rejected", 24, "create-index", { database: "shop", collection: "carts" }),
  owned("no3", "rejected", 8 * 24, "drop-index", orders()),
];
const DROP = "08:00 you approved drop-index on shop.orders (1 h before the check that found it).";
const RESUME = "25 Nov 07:00 you approved atlas-pause-resume-cluster (2 days before the check that found it).";
const DECLINED = "On 26 Nov the owner declined create-index on shop.orders.";
const NO_TIME = "Atlas events: not looked up, because no finding here has a time it began.";

async function toldOf(findings, options) {
  const opts = options || {};
  const h = harness({ events: opts.events });
  h.collections.advisorTicks = fakeCollection("advisorTicks");
  h.collections.advisorTicks.docs.push({ at: new Date(REVIEW - 26 * HOUR), cause: "no_change" }, { at: new Date(REVIEW - HOUR), cause: "error" });
  (opts.cards || CARDS()).forEach((item) => h.collections.writeApprovals.docs.push(item));
  const deps = Object.assign({}, h.deps, { clock: { setTimeout: (fn, ms) => setTimeout(fn, ms / 1000), clearTimeout } }, opts.offline ? { reader: undefined } : {});
  if (opts.events === "hang") h.deps.reader.listEvents = () => new Promise(() => {});
  h.asked = [];
  if (deps.reader && opts.events !== "hang") {
    const list = deps.reader.listEvents;
    deps.reader.listEvents = (params) => {
      h.asked.push(params.minDate);
      return list(params);
    };
  }
  await tellFindings(deps, normalizeConfig(h.deps.config), NOON, findings);
  return Object.assign({ asked: h.asked }, h.last());
}

test("a dropped index on the finding's collection is listed for a heavier and for a slow query, and what the owner declined there is history", async () => {
  for (const finding of [HEAVIER(), SLOW()]) {
    const told = await toldOf([finding]);
    assert.deepStrictEqual([told.changes, told.history, told.said, told.unread], [[RESUME, DROP], [DECLINED], [], []], finding.detector);
    assert.deepStrictEqual(told.asked, [iso(REVIEW - 26 * HOUR)], "events since the last review that finished");
  }
});

test("a finding of the whole cluster gets the owner's cluster-wide changes, and no event it has no time for", async () => {
  const told = await toldOf([BACKUP()]);
  assert.deepStrictEqual([told.changes, told.history, told.unread, told.asked], [[RESUME], [], [NO_TIME], []]);
});

test("the events since the previous daily review stand beside a slow query, and nothing older", async () => {
  const at = (hours) => ({ id: "e" + hours, eventTypeName: "PRIMARY_ELECTED", created: iso(REVIEW - hours * HOUR), clusterName: "shopcluster", hostname: PRIMARY.split(":")[0] });
  const told = await toldOf([SLOW()], { cards: [], events: [at(-1), at(20), at(27)] });
  assert.deepStrictEqual(told.changes, ["26 Nov 13:00 primary election on shard-00-01 (20 h before the check that found it)."]);
});

test("the owner's own changes are told also when Atlas does not answer or the morning brief asks", async () => {
  const late = await toldOf([HEAVIER()], { events: "hang" });
  assert.deepStrictEqual([late.changes, late.unread], [[RESUME, DROP], ["Atlas events: not read (no answer in time)."]]);
  const brief = await toldOf([HEAVIER()], { offline: true });
  assert.deepStrictEqual([brief.changes, brief.unread], [[RESUME, DROP], ["Atlas events: not read (the morning brief does not read Atlas)."]]);
});

test("a storm of events does not push the owner's own change out", async () => {
  const events = [];
  for (let i = 1; i <= 30; i++) events.push({ id: "e" + i, eventTypeName: "PRIMARY_ELECTED", created: iso(REVIEW - i * MINUTE), clusterName: "shopcluster", hostname: PRIMARY.split(":")[0] });
  const { changes } = await toldOf([SLOW()], { events });
  assert.strictEqual(changes.length, 8);
  assert.strictEqual(changes[0], "And 25 more before it, not listed here.");
  assert.deepStrictEqual(changes.slice(1, 3), [RESUME, DROP]);
});

test("with two findings a change is told against the one it concerns", async () => {
  const { changes } = await toldOf([HEAVIER(), BACKUP()], { cards: [owned("drop", "executed", 1, "drop-index", orders())] });
  assert.deepStrictEqual(changes, ["08:00 you approved drop-index on shop.orders (1 h before the check that found Found by query_shapes)."]);
});

test("a finding about an unused index is told what was changed and declined on its collection", async () => {
  const unused = found("drop_index", { kind: "unused", index: [{ status: 1 }] }, { _id: "drop_index:shop.orders:status_1" });
  const told = await toldOf([unused]);
  assert.deepStrictEqual([told.changes, told.history, told.unread], [[RESUME, DROP], [DECLINED], [NO_TIME]]);
});

test("a disk almost full leads the brief although a node of the same check gave no connections", async () => {
  const h = harness();
  h.env.busy = { [PRIMARY]: 200 };
  for (const at of [NOON - 30 * MINUTE, NOON]) {
    h.clock.t = at;
    h.env.vitals.values[PRIMARY].DISK_PARTITION_SPACE_PERCENT_USED = [97];
    h.env.vitals.values[SECONDARY_A] = { SYSTEM_MEMORY_USED: [2000000], CONNECTIONS: [] };
    await runSweep(h.deps);
  }
  assert.match(JSON.stringify(h.collections.gateState.docs.find((doc) => doc._id === "blind:sweep")), /incomplete recent readings for connections/);
  ["briefTicks", "maintenanceRuns", "memoryHealth"].forEach((name) => (h.collections[name] = fakeCollection(name)));
  const sent = [];
  h.clock.t = NOON + 5 * MINUTE;
  await runBrief(Object.assign({}, h.deps, { emitNotice: async (notice) => sent.push(notice.text) }));
  assert.match(sent.join("\n"), /^Do first: free disk space or add storage\. The disk is 97% full\.$/m);
});
