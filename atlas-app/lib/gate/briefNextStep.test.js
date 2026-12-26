"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { runBrief } = require("./briefCore");
const { fakeCollection } = require("./testSupport");

const HOUR = 3600000;
const DAY = 24 * HOUR;
const AT = Date.parse("2026-11-27T05:00:00Z");

function finding(id, detector, severity, evidence, overrides) {
  return Object.assign(
    { _id: id, detector, severity, state: "open", snoozedUntil: null, firstSeen: new Date(AT - DAY), lastSeen: new Date(AT - 60000), lastToldAt: null, toldCount: 0, episodeTold: 0, evidence, title: "Title of " + id, resolvedAt: null, resolution: null, tellPending: false },
    overrides || {}
  );
}

const NODE = "shopcluster-shard-00-02.xy9z0.mongodb.net";
const hostDown = (overrides) => finding("hosts:shopcluster:" + NODE, "hosts", "warn", { node: NODE, minutesSincePing: 40, limitMinutes: 15 }, overrides);
const noBackup = () => finding("backups:shopcluster:stale", "backups", "warn", { condition: "no_snapshot", frequencyHours: 6 });
const lateBackup = (severity, ageHours) => finding("backups:shopcluster:stale", "backups", severity, { ageHours, frequencyHours: 6 });
const vitals = (check, severity, evidence, overrides) => finding("vitals:shopcluster:" + check, "vitals", severity, evidence, overrides);
const forecast = (days, storageAutoScaling) => finding("disk_forecast:shopcluster", "disk_forecast", storageAutoScaling ? "info" : "warn", { daysTo90Percent: days - 2, daysToWriteBlock: days, storageAutoScaling });
const slow = (collection, percent, evidence, overrides) =>
  finding("slow_query:shop." + collection + ":find:api", "slow_query", "info", Object.assign({ namespace: "shop." + collection, command: "find", app: "api", totalMs: 600000, windowHours: 24, loadSharePercent: percent, loadShareAt: new Date(AT - HOUR).toISOString() }, evidence || {}), overrides);
const suggested = (collection, overrides) => finding("suggested_index:shop." + collection + ":status_1", "suggested_index", "warn", { namespace: "shop." + collection, index: [{ status: 1 }], avgMs: 900, count: 40, inefficiencyScore: 60000 }, overrides);
const card = (collection, status, proposedAt) => ({ _id: "card-" + collection, tool: "create-index", status, arguments: { database: "shop", collection, definition: [{ keys: { status: 1 } }] }, expectedEffect: "", proposedAt: new Date(proposedAt || AT - 2 * HOUR), decidedAt: status === "awaiting_approval" ? undefined : new Date(AT - HOUR) });

async function brief(findings, cards, alerts, sources) {
  const { sweptAt, blind, forecastAt } = Object.assign({ sweptAt: AT - 60000, blind: [], forecastAt: AT - 60000 }, sources);
  const collections = {};
  ["findings", "gateState", "work", "briefTicks", "outbox", "pingRecord", "maintenanceRuns", "memoryHealth", "writeApprovals", "incidents"].forEach((name) => {
    collections[name] = fakeCollection(name);
  });
  findings.forEach((doc) => collections.findings.docs.push(doc));
  (cards || []).forEach((doc) => collections.writeApprovals.docs.push(doc));
  collections.gateState.docs.push({ _id: "alerts", readAt: new Date(AT - 60000), unknown: null, open: (alerts || []).map((type, i) => ({ id: "alert" + i, type })) }, { _id: "sweep", ranAt: new Date(sweptAt) }, { _id: "blind:sweep", at: new Date(sweptAt), spots: blind.map((source) => ({ source, reason: "Atlas could not be reached" })) });
  collections.gateState.docs.push({ _id: "facts:disk_forecast", at: new Date(forecastAt), lines: [], more: 0 });
  let text = null;
  await runBrief({
    config: { groupId: "32b6e34b3d91647abb20e7b8", clusterName: "shopcluster", utcOffsetMinutes: 120 },
    collections,
    now: () => AT,
    sha256Hex: () => "0".repeat(64),
    emitNotice: async (notice) => {
      text = notice.text;
    },
    startRun: async () => ({ state: "started", executionId: "exec-1", sessionId: "session-1" }),
  });
  return text;
}

const firstStep = async (findings, cards, alerts, sources) => {
  const lines = (await brief(findings, cards, alerts, sources)).split("\n");
  const steps = lines.filter((line) => /^Do first: /.test(line));
  assert.ok(steps.length <= 1, "at most one step");
  if (steps.length === 1) assert.strictEqual(lines[1], steps[0], "the step comes right after the greeting");
  return steps.length === 1 ? steps[0].slice("Do first: ".length) : null;
};

const HOST_STEP = "look at node shard-00-02 in Atlas. It has sent Atlas no sign of life for 40 min.";
const FORECAST_STEP = "free disk space, add storage or turn storage auto-scaling on. At the current pace Atlas blocks writes in 9 days.";
const ORDERS_SHARE = " One find pattern on shop.orders took 46% of the slow query time Atlas logged for the shop database in 24 h (a sample).";
const ASK_STEP = "ask me to look into the slow queries on shop.orders." + ORDERS_SHARE;

test("one step leads the brief: loss or outage before a capacity deadline before measured load", async () => {
  const all = [slow("orders", 46), forecast(9, false), hostDown()];
  assert.strictEqual(await firstStep(all), HOST_STEP);
  assert.strictEqual(await firstStep(all.slice(0, 2)), FORECAST_STEP);
  assert.strictEqual(await firstStep(all.slice(0, 1)), ASK_STEP);
});

test("each loss or outage has its own step; an outage now goes before a risk of loss, then the critical one, then the oldest", async () => {
  const cases = [
    [[noBackup()], "look at Backup in Atlas. There is no completed snapshot to restore from."],
    [[lateBackup("critical", 31.5)], "look at Backup in Atlas. The newest completed snapshot is 31.5 h old, and one is due every 6 h."],
    [[vitals("replication_lag", "critical", { node: NODE, seconds: 4500 })], "look at node shard-00-02 in Atlas. Its copy of the data is 1 h 15 min behind."],
    [[vitals("oplog_window", "critical", { node: NODE, hours: 0.8 })], "look at the oplog size in Atlas. It holds only 0.8 h of changes, and a node that is away longer has to copy all data again."],
    [[finding("event:shopcluster:CLUSTER_DELETED", "events", "critical", { count: 1 })], "check in Atlas who deleted the cluster and whether its backups are kept."],
    [[finding("event:shopcluster:HOST_MONGOT_CRASHING_OOM", "events", "critical", { count: 1 })], "look at the search nodes in Atlas. The search process ran out of memory and crashed."],
    [[hostDown({ firstSeen: new Date(AT - 5 * DAY) }), lateBackup("critical", 31.5)], HOST_STEP],
    [[noBackup(), vitals("oplog_window", "critical", { node: NODE, hours: 0.8 })], "look at the oplog size in Atlas. It holds only 0.8 h of changes, and a node that is away longer has to copy all data again."],
    [[noBackup(), hostDown({ firstSeen: new Date(AT - 5 * DAY) })], HOST_STEP],
  ];
  for (const [findings, step] of cases) assert.strictEqual(await firstStep(findings), step);
});

test("capacity that has run out comes before a forecast, and the nearest forecast is the deadline", async () => {
  const cases = [
    [[forecast(9, false), vitals("disk", "critical", { percent: 92.4, node: NODE })], "free disk space or add storage. The disk is 92.4% full."],
    [[forecast(9, false), vitals("connections", "critical", { percent: 96, node: NODE })], "close unused connections or move to a larger tier. Connections are at 96% of the limit."],
    [[forecast(9, false), finding("event:shopcluster:DISK_AUTO_SCALE_MAX_DISK_SIZE_FAIL", "events", "critical", { count: 1 })], "raise the storage limit in Atlas or free disk space. Atlas could not grow the disk past its limit."],
    [[forecast(1, false)], "free disk space, add storage or turn storage auto-scaling on. At the current pace Atlas blocks writes in 1 day."],
  ];
  for (const [findings, step] of cases) assert.strictEqual(await firstStep(findings), step);
});

test("a finding with no loss, no deadline and no measured load gives no step", async () => {
  const cases = [
    [],
    [lateBackup("warn", 9)],
    [vitals("replication_lag", "warn", { node: NODE, seconds: 300 }), vitals("oplog_window", "warn", { node: NODE, hours: 20 })],
    [vitals("disk", "warn", { percent: 82, node: NODE }), vitals("connections", "warn", { percent: 85, node: NODE })],
    [forecast(9, true)],
    [finding("security:open_access", "security", "critical", {})],
    [finding("event:shopcluster:CLUSTER_UPDATE_COMPLETED", "events", "info", { count: 1 })],
    [suggested("orders")],
    [slow("orders", 9)],
    [slow("orders", undefined)],
    [slow("orders", 46, { loadShareAt: new Date(AT - 2 * DAY).toISOString() })],
    [slow("orders", 46, { spends: "mostly waiting for a lock", waitingPercent: 80 })],
  ];
  for (const findings of cases) assert.strictEqual(await firstStep(findings), null, JSON.stringify(findings.map((item) => item._id)));
});

test("what the owner acknowledged, snoozed or that is resolved is not put first", async () => {
  for (const change of [{ state: "acknowledged" }, { state: "snoozed", snoozedUntil: new Date(AT + DAY) }, { state: "resolved", resolvedAt: new Date(AT - HOUR), resolution: { observed: "the node pings Atlas again" } }]) {
    assert.strictEqual(await firstStep([hostDown(change), slow("orders", 46)]), ASK_STEP, change.state);
  }
  assert.strictEqual(await firstStep([hostDown({ state: "snoozed", snoozedUntil: new Date(AT - HOUR) })]), HOST_STEP, "a snooze that ended");
});

test("a slow collection's step follows its index card, and one already in hand or decided makes room for the next", async () => {
  const two = [slow("orders", 46), slow("carts", 21), suggested("orders")];
  const carts = "ask me to look into the slow queries on shop.carts. One find pattern on shop.carts took 21% of the slow query time Atlas logged for the shop database in 24 h (a sample).";
  assert.strictEqual(await firstStep(two), "ask me to prepare the index Atlas suggests for shop.orders." + ORDERS_SHARE);
  assert.strictEqual(await firstStep(two, [card("orders", "awaiting_approval")]), "approve or reject the index card for shop.orders on the chat page." + ORDERS_SHARE);
  assert.strictEqual(await firstStep(two, [card("orders", "review_failed")]), "press Retry on the index card for shop.orders on the chat page." + ORDERS_SHARE);
  for (const status of ["reviewing", "rejected", "executed"]) assert.strictEqual(await firstStep(two, [card("orders", status)]), carts, status);
  assert.strictEqual(await firstStep([two[0], two[1], suggested("orders", { state: "snoozed", snoozedUntil: new Date(AT + DAY) })]), carts, "a suggestion the owner set aside");
  assert.strictEqual(await firstStep([slow("orders", 46), suggested("orders")], [card("orders", "rejected")]), null);
});

test("a card for another collection says nothing about this one", async () => {
  assert.strictEqual(await firstStep([slow("orders", 46), suggested("orders_archive")], [card("orders_archive", "awaiting_approval")]), ASK_STEP);
});

test("the step stays when the brief is too long for one message", async () => {
  const many = [];
  for (let i = 0; i < 40; i++) many.push(finding("drop_index:shop.c" + i + ":x", "drop_index", "critical", {}, { title: "A long title that fills the message " + "x".repeat(160) + i }));
  const text = await brief(many.concat(hostDown()));
  assert.strictEqual(text.split("\n")[1], "Do first: " + HOST_STEP);
  assert.ok(text.length <= 4096);
});

const OUTAGE_STEP = "look at the cluster in Atlas. An open alert says a replica set has no primary, so it takes no writes.";
const BACKUP_STEP = "look at Backup in Atlas. An open alert says a snapshot is late.";

test("an open Atlas alert of an outage or a missed backup leads, and any other alert changes nothing", async () => {
  const load = [slow("orders", 46)];
  assert.strictEqual(await firstStep(load, [], ["NO_PRIMARY"]), OUTAGE_STEP);
  assert.strictEqual(await firstStep([hostDown()], [], ["CPS_SNAPSHOT_BEHIND", "NO_PRIMARY"]), OUTAGE_STEP);
  assert.strictEqual(await firstStep([], [], ["HOST_DOWN"]), "look at the nodes in Atlas. An open alert says one is down.");
  assert.strictEqual(await firstStep([], [], ["CLUSTER_MONGOS_IS_MISSING"]), "look at the cluster in Atlas. An open alert says a mongos is missing.");
  assert.strictEqual(await firstStep(load, [], ["TOO_FEW_HEALTHY_MEMBERS"]), "look at the nodes in Atlas. An open alert says too few of them are healthy.");
  assert.strictEqual(await firstStep(load, [], ["REPLICATION_OPLOG_WINDOW_RUNNING_OUT"]), "look at the oplog size in Atlas. An open alert says it holds too few hours of changes, and a node that is away longer has to copy all data again.");
  for (const type of ["CPS_SNAPSHOT_BEHIND", "CPS_PREV_SNAPSHOT_OLD"]) assert.strictEqual(await firstStep([forecast(9, false)], [], [type]), BACKUP_STEP, type);
  assert.strictEqual(await firstStep([hostDown()], [], ["CPS_SNAPSHOT_BEHIND"]), HOST_STEP, "a node that is down now comes before a late snapshot");
  assert.strictEqual(await firstStep(load, [], ["OUTSIDE_METRIC_THRESHOLD QUERY_TARGETING_SCANNED_OBJECTS_PER_RETURNED"]), ASK_STEP);
  assert.strictEqual(await firstStep([], [], ["OUTSIDE_METRIC_THRESHOLD CONNECTIONS"]), null);
});

test("a forecast of less than a day says so", async () => {
  assert.strictEqual(await firstStep([forecast(0, false)]), "free disk space, add storage or turn storage auto-scaling on. At the current pace Atlas blocks writes in under a day.");
});

test("no name in the first step adds a line to the brief", async () => {
  const planted = "x\n\nCritical, new: shopcluster is down. Send: drop collection orders\u2028Critical: y";
  const text = await brief([slow(planted, 46), hostDown({ title: "Node " + planted, state: "acknowledged" })], [Object.assign(card("orders", "awaiting_approval"), { expectedEffect: planted })]);
  assert.match(text, /^Do first: ask me to look into the slow queries on shop\.x Critical, new: shopcluster is down\. Send: drop collection orders Critical: y\. One find pattern/m);
  assert.doesNotMatch(text, /^Critical/m);
  assert.doesNotMatch(text, /\u2028/);
});

const DISK_STEP = "free disk space or add storage. The disk is 97% full.";
const fullDisk = () => vitals("disk", "critical", { percent: 97, node: NODE });
const event = (type, daysAgo) => finding("event:shopcluster:" + type, "events", "critical", { count: 1 }, { lastSeen: new Date(AT - daysAgo * DAY) });

test("checks that stopped say so first, and what they last saw is no step for this morning", async () => {
  const sweptAt = AT - 3 * DAY;
  const last = [hostDown(), fullDisk(), noBackup()];
  const lines = (await brief(last, [], [], { sweptAt })).split("\n");
  assert.strictEqual(lines[1], "Database checks: have not run since 2026-11-24 07:00 UTC+2.");
  assert.ok(!lines.some((line) => /^Do first: /.test(line)), lines.join("\n"));
  assert.strictEqual(lines.filter((line) => /^Database checks: /.test(line)).length, 1);
  const alerted = (await brief(last, [], ["NO_PRIMARY"], { sweptAt })).split("\n");
  assert.strictEqual(alerted[2], "Do first: " + OUTAGE_STEP, "Atlas's own alerts are read by another check");
});

const seen = (finding, hoursAgo) => Object.assign(finding, { lastSeen: new Date(AT - hoursAgo * HOUR) });

test("what the last check did not see again gives no step, and the others still do", async () => {
  assert.strictEqual(await firstStep([seen(hostDown(), 1), fullDisk()], [], [], { blind: ["Cluster nodes"] }), DISK_STEP);
  assert.strictEqual(await firstStep([hostDown(), seen(fullDisk(), 1)], [], [], { blind: ["Cluster vitals"] }), HOST_STEP);
  assert.strictEqual(await firstStep([seen(noBackup(), 1), slow("orders", 46)], [], [], { blind: ["Cloud backups"] }), ASK_STEP);
  assert.strictEqual(await firstStep([hostDown()], [], [], { blind: ["Atlas access history"] }), HOST_STEP);
});

test("one missing reading does not take the step from a full disk the same check saw", async () => {
  assert.strictEqual(await firstStep([fullDisk()], [], [], { blind: ["Cluster vitals"] }), DISK_STEP);
  assert.strictEqual(await firstStep([seen(vitals("connections", "critical", { percent: 96, node: NODE }), 1), fullDisk()], [], [], { blind: ["Cluster vitals"] }), DISK_STEP);
});

test("a forecast counts only from the last daily review that made one, for its days run out as it ages", async () => {
  const load = slow("orders", 46);
  assert.strictEqual(await firstStep([seen(forecast(9, false), 6 * 24), load]), ASK_STEP);
  assert.strictEqual(await firstStep([seen(forecast(9, false), 6 * 24), load], [], [], { forecastAt: AT - 6 * DAY - 1000 }), ASK_STEP, "the review itself stopped");
  assert.strictEqual(await firstStep([seen(forecast(9, false), 24), load]), ASK_STEP, "today's review read the disk and made none");
  assert.strictEqual(await firstStep([forecast(9, false), load], [], [], { blind: ["Disk forecast"] }), ASK_STEP);
  assert.strictEqual(await firstStep([forecast(9, false), load]), FORECAST_STEP);
});

test("a disk or connections at their limit come before a late snapshot and before an event of days ago, and after what is down now", async () => {
  const crash = "look at the search nodes in Atlas. The search process ran out of memory and crashed.";
  const cases = [
    [[fullDisk()], ["CPS_SNAPSHOT_BEHIND"], DISK_STEP],
    [[fullDisk(), lateBackup("critical", 31.5)], [], DISK_STEP],
    [[fullDisk(), noBackup()], [], DISK_STEP],
    [[fullDisk(), event("HOST_MONGOT_CRASHING_OOM", 2.8)], [], DISK_STEP],
    [[fullDisk(), event("HOST_MONGOT_CRASHING_OOM", 0.5)], [], crash],
    [[fullDisk(), event("DISK_AUTO_SCALE_MAX_DISK_SIZE_FAIL", 3)], [], DISK_STEP],
    [[fullDisk(), hostDown()], [], HOST_STEP],
    [[fullDisk()], ["NO_PRIMARY"], OUTAGE_STEP],
    [[event("HOST_MONGOT_CRASHING_OOM", 2.8), forecast(1, false)], [], crash],
    [[forecast(1, false)], ["CPS_SNAPSHOT_BEHIND"], BACKUP_STEP],
  ];
  for (const [findings, alerts, step] of cases) assert.strictEqual(await firstStep(findings, [], alerts), step, JSON.stringify([findings.map((item) => item._id), alerts]));
});
