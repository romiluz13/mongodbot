"use strict";

const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const { hostsDetector, backupsDetector } = require("./healthDetectors");
const { dataSizeDetector } = require("./dataSizeDetector");
const { runSweep } = require("./sweepCore");
const { runAdvisor } = require("./advisorCore");
const { normalizeConfig } = require("./gateCore");
const { DEFAULT_EVENT_SEVERITIES } = require("./eventsDetector");
const { clone, fakeCollection } = require("./testSupport");
const { GROUP_ID } = require("./eventsSupport");
const { FRESH_PING, PRIMARY, SECONDARY_A, SECONDARY_B, OTHER_CLUSTER_PROCESS, processesBody, vitalsEnv } = require("./vitalsSupport");
const { withQuietCredentials, snapshotsBody, healthReader, healthEnv, flat } = require("./healthSupport");

const MIN = 60000;
const HOUR = 60 * MIN;
const NOON = Date.parse("2026-11-27T12:00:00Z");
// The newest completed snapshot in the fixture was taken 2026-12-02T07:26:59Z, on a schedule of one every 6 hours.
const NEWEST = Date.parse("2026-12-02T07:26:59Z");
const MIB = 1048576;

function config(overrides) {
  return normalizeConfig(Object.assign({ groupId: GROUP_ID, clusterName: "shopcluster", timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" }, overrides || {}));
}

function isoAgo(minutes, from) {
  return new Date((from === undefined ? NOON : from) - minutes * MIN).toISOString().slice(0, 19) + "Z";
}

async function readHosts(pings, overrides, extraFailure) {
  const env = healthEnv({ vitals: vitalsEnv({ processes: processesBody(pings), failure: extraFailure || {} }) });
  const result = await hostsDetector.read({ reader: healthReader(env) }, config(overrides), {}, NOON);
  return { result, env };
}

test("hosts: nodes that pinged a minute or two ago raise nothing and the all-quiet line says how many answered", async () => {
  const { result } = await readHosts({});
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(result.candidates, []);
  assert.deepStrictEqual(result.checks, [{ label: "nodes pinging", value: "3 of 3, newest ping 2 min ago" }]);
});

test("hosts: a node whose lastPing is 20 minutes old gets a warn finding naming the node, the age and the last ping in Israel time", async () => {
  const { result } = await readHosts({ [SECONDARY_B]: isoAgo(20) });
  assert.strictEqual(result.candidates.length, 1);
  const finding = result.candidates[0];
  assert.strictEqual(finding.fingerprint, "hosts:shopcluster:shopcluster-shard-00-02.xy9z0.mongodb.net");
  assert.strictEqual(finding.severity, "warn");
  assert.strictEqual(
    finding.title,
    "shopcluster node shopcluster-shard-00-02.xy9z0.mongodb.net has not pinged Atlas for 20 min (last ping 2026-11-27 13:40 Israel time). Atlas calls a host down after 15 min. Fix: check the node in Atlas (Clusters, Metrics)."
  );
  assert.deepStrictEqual(finding.evidence, { node: "shopcluster-shard-00-02.xy9z0.mongodb.net", lastPing: isoAgo(20), minutesSincePing: 20, limitMinutes: 15 });
  assert.strictEqual(result.checks.length, 0, "a stale node means the pinging check did not find nothing");
});

test("hosts: 15 minutes exactly is not stale, 16 is; a day or more is critical", async () => {
  assert.strictEqual((await readHosts({ [PRIMARY]: isoAgo(15) })).result.candidates.length, 0);
  assert.strictEqual((await readHosts({ [PRIMARY]: isoAgo(16) })).result.candidates.length, 1);
  const day = (await readHosts({ [PRIMARY]: isoAgo(24 * 60 + 1) })).result.candidates[0];
  assert.strictEqual(day.severity, "critical");
  assert.match(day.title, /for 1441 min/);
});

test("hosts: another cluster's stale node, a NO_DATA process and a missing lastPing raise nothing, and the unread nodes are counted", async () => {
  const body = processesBody({ [OTHER_CLUSTER_PROCESS]: isoAgo(600) });
  body.results[0].typeName = "NO_DATA";
  body.results[0].lastPing = isoAgo(600);
  delete body.results[2].lastPing;
  const env = healthEnv({ vitals: vitalsEnv({ processes: body }) });
  const result = await hostsDetector.read({ reader: healthReader(env) }, config(), {}, NOON);
  assert.deepStrictEqual(result.candidates, []);
  assert.deepStrictEqual(result.checks, [{ label: "nodes pinging", value: "1 of 3, newest ping 2 min ago, 2 with no ping data" }]);
});

test("hosts: the read asks the project's processes only, and a refusal comes back as a failed read", async () => {
  const { env } = await readHosts({});
  assert.deepStrictEqual(env.vitals.calls, [{ operation: "listGroupProcesses", groupId: GROUP_ID, pageNum: 1, itemsPerPage: 500, includeCount: false }]);
  const refused = await readHosts({}, {}, { listGroupProcesses: { ok: false, kind: "auth", status: 403 } });
  assert.deepStrictEqual(refused.result, { ok: false, kind: "auth", status: 403 });
});

test("hosts: a resolved finding says the node pinged again", () => {
  assert.deepStrictEqual(hostsDetector.describeResolution({ _id: "hosts:shopcluster:n1" }, { ok: true, nodes: { n1: "pinging" } }, config()), { observed: "the node pings Atlas again" });
});

async function readBackups(at, envOverrides) {
  const env = healthEnv(envOverrides);
  const result = await backupsDetector.read({ reader: healthReader(env) }, config(), {}, at);
  return { result, env };
}

test("backups: a snapshot 1.6 hours old on a 6-hour schedule raises nothing and shows on the all-quiet line", async () => {
  const { result } = await readBackups(NEWEST + 96 * MIN);
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(result.candidates, []);
  assert.deepStrictEqual(result.checks, [{ label: "newest backup", value: "1.6 h old, one due every 6 h" }]);
});

test("backups: 7.6 hours without a new completed snapshot on a 6-hour schedule is a warn finding with the numbers", async () => {
  const { result } = await readBackups(NEWEST + 7.6 * HOUR);
  assert.strictEqual(result.candidates.length, 1);
  const finding = result.candidates[0];
  assert.strictEqual(finding.fingerprint, "backups:shopcluster:stale");
  assert.strictEqual(finding.severity, "warn");
  assert.strictEqual(
    finding.title,
    "shopcluster's newest completed backup snapshot is 7.6 h old, but its schedule takes one every 6 h (taken 2026-12-02 09:26 Israel time). Fix: look at Backup in Atlas for failed snapshots."
  );
  assert.deepStrictEqual(finding.evidence, { newestCompleted: "2026-12-02T07:26:59Z", ageHours: 7.6, frequencyHours: 6, marginHours: 1, behindHours: 1.6 });
  assert.strictEqual(result.checks.length, 0);
});

test("backups: one frequency plus the one-hour margin is the limit: 6.9 hours is fine, 7.1 is not", async () => {
  assert.strictEqual((await readBackups(NEWEST + 6.9 * HOUR)).result.candidates.length, 0);
  assert.strictEqual((await readBackups(NEWEST + 7.1 * HOUR)).result.candidates.length, 1);
});

test("backups: more than 12 hours behind the schedule, the documented limit, is critical", async () => {
  assert.strictEqual((await readBackups(NEWEST + 17.9 * HOUR)).result.candidates[0].severity, "warn");
  const late = (await readBackups(NEWEST + 18.5 * HOUR)).result.candidates[0];
  assert.strictEqual(late.severity, "critical");
  assert.strictEqual(late.evidence.behindHours, 12.5);
});

test("backups: a failed snapshot is not a completed one, so the newest completed is the one before it", async () => {
  const snapshots = snapshotsBody();
  snapshots.results[0].status = "failed";
  const { result } = await readBackups(NEWEST + 96 * MIN, { snapshots });
  assert.strictEqual(result.candidates.length, 1);
  assert.strictEqual(result.candidates[0].evidence.newestCompleted, "2026-12-02T01:27:13Z");
});

test("backups: the newest snapshot's time, status and type are stored as facts, and the newest completed one when that is another", async () => {
  const { result } = await readBackups(NEWEST + 96 * MIN);
  assert.deepStrictEqual(result.facts.length, 1);
  assert.match(result.facts[0], /^Newest backup snapshot: 2026-12-02 .*, status completed, scheduled \(hourly label; one due every 6 h\), replicaSet\.$/);
  const failed = snapshotsBody();
  failed.results[0].status = "failed";
  failed.results[0].snapshotType = "onDemand";
  failed.results[0].frequencyType = undefined;
  const second = await readBackups(NEWEST + 96 * MIN, { snapshots: failed });
  assert.match(second.result.facts[0], /^Newest backup snapshot: 2026-12-02 .*, status failed, onDemand, replicaSet\.$/);
  assert.match(second.result.facts[1], /^Newest completed backup snapshot: 2026-12-02 /);
  const none = await readBackups(NEWEST, { snapshots: { results: [] } });
  assert.deepStrictEqual(none.result.facts, ["Backup snapshots: Atlas lists none."]);
});

test("backups: a snapshot's frequency label is never printed as a rate beside the schedule's own", async () => {
  const snapshots = snapshotsBody();
  Object.assign(snapshots.results[0], { frequencyType: "weekly", status: "inProgress" });
  const { result } = await readBackups(NEWEST + 96 * MIN, { snapshots });
  assert.match(result.facts[0], /, status inProgress, scheduled \(weekly label; one due every 6 h\), replicaSet\.$/);
  assert.doesNotMatch(result.facts.join(" "), /scheduled (hourly|daily|weekly)/);
  // The agent's fact sheet gives the section 200 characters.
  assert.ok(result.facts.map((line) => "- " + line).join("\n").length <= 200, "both lines fit the fact sheet's section");
});

test("backups: the order of the list does not matter, and the frequency is the shortest policy item", async () => {
  const snapshots = snapshotsBody();
  snapshots.results.reverse();
  assert.strictEqual((await readBackups(NEWEST + 96 * MIN, { snapshots })).result.candidates.length, 0);
  const schedule = healthEnv().schedule;
  schedule.policies[0].policyItems = schedule.policies[0].policyItems.filter((item) => item.frequencyType === "daily" || item.frequencyType === "weekly");
  assert.strictEqual((await readBackups(NEWEST + 24.5 * HOUR, { schedule })).result.candidates.length, 0, "daily: due every 24 h");
  const late = await readBackups(NEWEST + 26 * HOUR, { schedule });
  assert.strictEqual(late.result.candidates.length, 1);
  assert.strictEqual(late.result.candidates[0].evidence.frequencyHours, 24);
});

test("backups: no completed snapshot at all is a warn finding of its own", async () => {
  const snapshots = snapshotsBody();
  snapshots.results = snapshots.results.map((snapshot) => Object.assign({}, snapshot, { status: "failed" }));
  const { result } = await readBackups(NEWEST, { snapshots });
  assert.strictEqual(result.candidates.length, 1);
  assert.strictEqual(result.candidates[0].fingerprint, "backups:shopcluster:stale");
  assert.strictEqual(result.candidates[0].severity, "warn");
  assert.strictEqual(result.candidates[0].evidence.condition, "no_snapshot");
  assert.match(result.candidates[0].title, /has no completed backup snapshot/);
});

test("backups: the read asks the cluster's snapshots and its schedule, and a 403 on either is a failed read", async () => {
  const { env } = await readBackups(NEWEST);
  assert.deepStrictEqual(env.calls, [
    { operation: "getBackupSchedule", groupId: GROUP_ID, clusterName: "shopcluster" },
    { operation: "listBackupSnapshots", groupId: GROUP_ID, clusterName: "shopcluster", pageNum: 1, itemsPerPage: 100, includeCount: false },
  ]);
  for (const operation of ["listBackupSnapshots", "getBackupSchedule"]) {
    const refused = await readBackups(NEWEST, { failure: { [operation]: { ok: false, kind: "auth", status: 403 } } });
    assert.deepStrictEqual(refused.result, { ok: false, kind: "auth", status: 403 }, operation);
  }
});

test("backups: a snapshot answer or a schedule that is not what Atlas documents is a bad_response, never a guess", async () => {
  const noPolicy = await readBackups(NEWEST, { schedule: { policies: [] } });
  assert.deepStrictEqual(noPolicy.result, { ok: false, kind: "bad_response" });
  const noResults = await readBackups(NEWEST, { snapshots: { links: [] } });
  assert.deepStrictEqual(noResults.result, { ok: false, kind: "bad_response" });
});

test("backups: the three snapshot-failure events were already on the default events allowlist, so none is added", () => {
  ["CPS_SNAPSHOT_FAILED", "CPS_SNAPSHOT_FALLBACK_FAILED", "CPS_COPY_SNAPSHOT_FAILED"].forEach((type) => assert.strictEqual(DEFAULT_EVENT_SEVERITIES[type], "warn", type));
});

const MORNING = Date.parse("2026-12-02T04:00:00Z");

function dataSeries(objects, index) {
  return { DATABASE_OBJECT_COUNT: objects, DATABASE_INDEX_SIZE: index };
}

async function readSizes(dbSeries, overrides, at) {
  const env = healthEnv(Object.assign({ dbSeries }, overrides || {}));
  const reader = healthReader(env);
  const read = await dataSizeDetector.read(reader, config(), at || MORNING);
  return { read, env, detected: read.ok ? dataSizeDetector.detect(read.body, config()) : null };
}

test("data size: a database that holds still raises nothing and the system databases are never read", async () => {
  const { detected, env } = await readSizes(undefined);
  assert.strictEqual(detected.complete, true);
  assert.deepStrictEqual(detected.candidates, []);
  const measured = env.calls.filter((call) => call.operation === "getProcessDatabaseMeasurements").map((call) => call.databaseName);
  assert.deepStrictEqual(measured, ["shopdb"]);
  assert.strictEqual(detected.stats.databasesChecked, 1);
});

test("data size: a drop from 744000 to 326000 objects, 56%, is an info note with before and after", async () => {
  const objects = flat(12, 744000).concat(flat(13, 326000));
  const { detected } = await readSizes({ shopdb: dataSeries(objects, flat(25, 169671340)) });
  assert.strictEqual(detected.candidates.length, 1);
  const note = detected.candidates[0];
  assert.strictEqual(note.fingerprint, "size_swing:shopdb:objects");
  assert.strictEqual(note.severity, "info");
  assert.strictEqual(note.title, "Database shopdb: object count fell 56% in 24 h (744,000 to 326,000 objects). A note, not an alarm: a large delete or purge, or a collection dropped.");
  assert.deepStrictEqual(note.evidence, { database: "shopdb", metric: "object count", before: 744000, after: 326000, changePercent: -56.2, windowHours: 24, sharePercent: 25 });
});

test("data size: a 50% object drop raises a note, a 20% one does not", async () => {
  const half = await readSizes({ shopdb: dataSeries(flat(12, 400000).concat(flat(13, 200000)), flat(25, 200 * MIB)) });
  assert.deepStrictEqual(half.detected.candidates.map((c) => c.fingerprint), ["size_swing:shopdb:objects"]);
  const fifth = await readSizes({ shopdb: dataSeries(flat(12, 400000).concat(flat(13, 320000)), flat(25, 200 * MIB)) });
  assert.deepStrictEqual(fifth.detected.candidates, []);
});

test("data size: index size is measured on its own, in binary units, and growth is noted too", async () => {
  const shrink = await readSizes({ shopdb: dataSeries(flat(25, 325902), flat(10, 2147483648).concat(flat(15, 512 * MIB))) });
  assert.strictEqual(shrink.detected.candidates.length, 1);
  assert.strictEqual(shrink.detected.candidates[0].fingerprint, "size_swing:shopdb:index");
  assert.strictEqual(
    shrink.detected.candidates[0].title,
    "Database shopdb: index size fell 75% in 24 h (2.0 GiB to 512.0 MiB). A note, not an alarm: indexes were dropped or rebuilt smaller."
  );
  const grow = await readSizes({ shopdb: dataSeries(flat(12, 100000).concat(flat(13, 140000)), flat(25, 200 * MIB)) });
  assert.strictEqual(grow.detected.candidates[0].title, "Database shopdb: object count grew 40% in 24 h (100,000 to 140,000 objects). A note, not an alarm: a bulk load or a runaway insert.");
});

test("data size: a tiny database never makes a note, and a database that began at zero is skipped", async () => {
  const tiny = await readSizes({ shopdb: dataSeries(flat(12, 200).concat(flat(13, 50)), flat(25, 100)) });
  assert.deepStrictEqual(tiny.detected.candidates, []);
  assert.deepStrictEqual(tiny.detected.resolution({ _id: "size_swing:shopdb:objects" }), { observed: "now too small to compare" });
  const fresh = await readSizes({ shopdb: dataSeries(flat(12, 0).concat(flat(13, 50000)), flat(25, 200 * MIB)) });
  assert.deepStrictEqual(fresh.detected.candidates, []);
});

test("data size: leading and trailing null points are skipped, and a series of fewer than two points says nothing", async () => {
  const nulls = [null].concat(flat(11, 744000), flat(12, 326000), [null]);
  const noted = await readSizes({ shopdb: dataSeries(nulls, flat(25, 200 * MIB)) });
  assert.strictEqual(noted.detected.candidates.length, 1);
  assert.strictEqual(noted.detected.candidates[0].evidence.before, 744000);
  const one = await readSizes({ shopdb: dataSeries([744000], [200 * MIB]) });
  assert.deepStrictEqual(one.detected.candidates, []);
});

test("data size: the read goes to the cluster's primary, with hourly points over one day and the two metrics", async () => {
  const { env } = await readSizes(undefined);
  assert.deepStrictEqual(env.calls.filter((call) => call.operation !== "listGroupProcesses"), [
    { operation: "listProcessDatabases", groupId: GROUP_ID, processId: PRIMARY, pageNum: 1, itemsPerPage: 500, includeCount: false },
    {
      operation: "getProcessDatabaseMeasurements",
      groupId: GROUP_ID,
      processId: PRIMARY,
      databaseName: "shopdb",
      granularity: "PT1H",
      period: "P1D",
      metrics: ["DATABASE_OBJECT_COUNT", "DATABASE_INDEX_SIZE"],
    },
  ]);
});

test("data size: at most 25 databases are read, and the tick says how many were left out", async () => {
  const names = [];
  for (let i = 10; i < 40; i++) names.push("db" + i);
  const { env, detected } = await readSizes(undefined, { databases: names });
  assert.strictEqual(env.calls.filter((call) => call.operation === "getProcessDatabaseMeasurements").length, 25);
  assert.strictEqual(detected.stats.databasesChecked, 25);
  assert.strictEqual(detected.stats.databasesSkipped, 5);
});

test("data size: a 403 on the database list or on a measurement is a failed read, so nothing resolves", async () => {
  for (const operation of ["listProcessDatabases", "getProcessDatabaseMeasurements"]) {
    const { read } = await readSizes(undefined, { failure: { [operation]: { ok: false, kind: "auth", status: 403 } } });
    assert.deepStrictEqual(read, { ok: false, kind: "auth", status: 403 }, operation);
  }
});

test("data size: a resolved note says the size is back within the share", async () => {
  const { detected } = await readSizes({ shopdb: dataSeries(flat(25, 325902), flat(25, 200 * MIB)) });
  assert.deepStrictEqual(detected.resolution({ _id: "size_swing:shopdb:objects" }), { observed: "within 25% over the last 24 h" });
});

function sweepHarness(envOverrides, at) {
  const env = healthEnv(Object.assign({ vitals: vitalsEnv({ values: { [PRIMARY]: { SYSTEM_MEMORY_USED: [2000000] }, [SECONDARY_A]: { SYSTEM_MEMORY_USED: [2000000] }, [SECONDARY_B]: { SYSTEM_MEMORY_USED: [2000000] } } }) }, envOverrides || {}));
  const clock = { t: at === undefined ? NEWEST + 90 * MIN : at };
  const collections = { findings: fakeCollection("findings"), pingRecord: fakeCollection("pingRecord"), gateState: fakeCollection("gateState"), work: fakeCollection("work"), sweepTicks: fakeCollection("sweepTicks") };
  const notices = [];
  const reader = healthReader(env, clock);
  withQuietCredentials(reader);
  reader.listEvents = async () => ({ ok: true, body: { links: [], results: [], totalCount: 0 } });
  reader.listAccessLogs = async () => ({ ok: true, body: { accessLogs: [] } });
  const deps = {
    config: { groupId: GROUP_ID, clusterName: "shopcluster", timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time", eventTypes: [] },
    reader,
    collections,
    now: () => clock.t,
    sha256Hex: (text) => crypto.createHash("sha256").update(text).digest("hex"),
    emitNotice: async (notice) => {
      notices.push(clone(notice));
    },
    startRun: async ({ workId, sessionId }) => ({ state: "started", executionId: "exec-" + workId.slice(-6), sessionId }),
  };
  return { env, clock, collections, notices, deps };
}

function freshPings(at) {
  const ping = new Date(at - 2 * MIN).toISOString().slice(0, 19) + "Z";
  const out = {};
  out[PRIMARY] = ping;
  out[SECONDARY_A] = ping;
  out[SECONDARY_B] = ping;
  return out;
}

test("sweep: healthy hosts and backups open no finding, and the checks that found nothing are stored with the time they ran", async () => {
  const h = sweepHarness({ vitals: vitalsEnv({ processes: processesBody(freshPings(NEWEST + 90 * MIN)) }) });
  await runSweep(h.deps);
  assert.strictEqual(h.collections.findings.docs.filter((f) => /^(hosts|backups):/.test(f._id)).length, 0);
  const stored = await h.collections.gateState.findOne({ _id: "checks" });
  assert.deepStrictEqual(stored.hosts, { at: new Date(NEWEST + 90 * MIN), items: [{ label: "nodes pinging", value: "3 of 3, newest ping 2 min ago" }] });
  assert.deepStrictEqual(stored.backups, { at: new Date(NEWEST + 90 * MIN), items: [{ label: "newest backup", value: "1.5 h old, one due every 6 h" }] });
  assert.strictEqual(stored.vitals.items[0].label, "replication lag");
});

test("sweep: a stale snapshot and a silent node become warn findings that are told, and each shows up on the tick", async () => {
  const at = NEWEST + 8 * HOUR;
  const pings = freshPings(at);
  pings[SECONDARY_A] = new Date(at - 30 * MIN).toISOString().slice(0, 19) + "Z";
  const h = sweepHarness({ vitals: vitalsEnv({ processes: processesBody(pings) }) }, at);
  await runSweep(h.deps);
  const ids = h.collections.findings.docs.map((f) => f._id).filter((id) => /^(hosts|backups):/.test(id)).sort();
  assert.deepStrictEqual(ids, ["backups:shopcluster:stale", "hosts:shopcluster:shopcluster-shard-00-00.xy9z0.mongodb.net"]);
  const tick = h.collections.sweepTicks.docs[h.collections.sweepTicks.docs.length - 1];
  assert.strictEqual(tick.detectors.hosts.status, "read");
  assert.strictEqual(tick.detectors.backups.candidateCount, 1);
  assert.strictEqual(tick.cause, "wake", "warn findings are told");
});

test("sweep: a 403 on the snapshot list is a blind spot naming the role, leaves the hosts detector alone and clears the backups entry of the line", async () => {
  const h = sweepHarness({ failure: { listBackupSnapshots: { ok: false, kind: "auth", status: 403 } }, vitals: vitalsEnv({ processes: processesBody(freshPings(NEWEST + 90 * MIN)) }) });
  await h.collections.gateState.insertOne({ _id: "checks", backups: { at: new Date(NEWEST), items: [{ label: "newest backup", value: "old claim" }] } });
  await runSweep(h.deps);
  const spots = (await h.collections.gateState.findOne({ _id: "blind:sweep" })).spots;
  assert.deepStrictEqual(spots, [{ source: "Cloud backups", reason: "Atlas refused access (403)", fix: "grant the signal service account the Project Read Only role." }]);
  const stored = await h.collections.gateState.findOne({ _id: "checks" });
  assert.deepStrictEqual(stored.backups.items, []);
  assert.strictEqual(stored.hosts.items.length, 1);
});

function advisorHarness(envOverrides) {
  const env = healthEnv(envOverrides);
  const reader = healthReader(env);
  reader.listDropIndexSuggestions = async () => ({ ok: true, body: { unusedIndexes: [], redundantIndexes: [], hiddenIndexes: [] } });
  reader.listClusterSuggestedIndexes = async () => ({ ok: true, body: { shapes: [], suggestedIndexes: [] } });
  reader.listAccessList = async () => ({ ok: true, body: { results: [] } });
  reader.listDatabaseUsers = async () => ({ ok: true, body: { results: [] } });
  reader.listClusters = async () => ({ ok: true, body: { results: [{ name: "shopcluster" }] } });
  reader.listAccessLogs = async () => ({ ok: true, body: { accessLogs: [] } });
  reader.getAuditing = async () => ({ ok: true, body: { enabled: true } });
  const collections = { findings: fakeCollection("findings"), gateState: fakeCollection("gateState"), work: fakeCollection("work"), advisorTicks: fakeCollection("advisorTicks") };
  const deps = {
    config: { groupId: GROUP_ID, clusterName: "shopcluster", timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" },
    reader,
    collections,
    now: () => MORNING,
    sha256Hex: (text) => crypto.createHash("sha256").update(text).digest("hex"),
    startRun: async ({ workId, sessionId }) => ({ state: "started", executionId: "exec-" + workId.slice(-6), sessionId }),
    emitNotice: async () => {},
  };
  return { env, collections, deps };
}

test("advisor: the daily run opens an info note for a database whose objects halved and resolves it once the size holds", async () => {
  const swing = { shopdb: dataSeries(flat(12, 744000).concat(flat(13, 326000)), flat(25, 200 * MIB)) };
  const h = advisorHarness({ dbSeries: swing });
  await runAdvisor(h.deps);
  const note = h.collections.findings.docs.find((f) => f._id === "size_swing:shopdb:objects");
  assert.strictEqual(note.severity, "info");
  assert.strictEqual(note.state, "open");
  assert.strictEqual(note.tellPending, false, "an info note waits for the morning brief");
  h.env.dbSeries = { shopdb: dataSeries(flat(25, 326000), flat(25, 200 * MIB)) };
  await runAdvisor(h.deps);
  const resolved = h.collections.findings.docs.find((f) => f._id === "size_swing:shopdb:objects");
  assert.strictEqual(resolved.state, "resolved");
  assert.deepStrictEqual(resolved.resolution, { observed: "within 25% over the last 24 h" });
});

test("advisor: a 403 on the database list is a blind spot for Database sizes and changes no other detector", async () => {
  const h = advisorHarness({ failure: { listProcessDatabases: { ok: false, kind: "auth", status: 403 } } });
  await runAdvisor(h.deps);
  const spots = (await h.collections.gateState.findOne({ _id: "blind:advisor" })).spots.filter((spot) => spot.source === "Database sizes");
  assert.deepStrictEqual(spots, [{ source: "Database sizes", reason: "Atlas refused access (403)", fix: "grant the signal service account the Project Read Only role." }]);
  const tick = h.collections.advisorTicks.docs[0];
  assert.strictEqual(tick.cause, "no_change");
  assert.strictEqual(tick.detectors.data_size.status, "unavailable");
});

test("the new thresholds default to the documented numbers and the stated choices", () => {
  const c = config();
  assert.strictEqual(c.queryTargetingWarn, 1000);
  assert.strictEqual(c.queryTargetingNote, 100);
  assert.strictEqual(c.replicationLagWarnSeconds, 240);
  assert.strictEqual(c.replicationLagCriticalSeconds, 3600);
  assert.strictEqual(c.oplogWindowWarnHours, 24);
  assert.strictEqual(c.oplogWindowCriticalHours, 1);
  assert.strictEqual(c.cacheFillWarnPercent, 95);
  assert.strictEqual(c.hostPingStaleMinutes, 15);
  assert.strictEqual(c.hostPingCriticalHours, 24);
  assert.strictEqual(c.backupMarginHours, 1);
  assert.strictEqual(c.backupBehindCriticalHours, 12);
  assert.strictEqual(c.dataSwingPercent, 25);
  assert.strictEqual(c.dataSwingMinObjects, 1000);
  assert.strictEqual(c.dataSwingMinIndexBytes, 10 * MIB);
  assert.strictEqual(FRESH_PING.length, 20);
});

test("hosts: a longer-named cluster's nodes are not this cluster's: \"shop\" never counts \"shop-test\"", async () => {
  const node = (cluster, n, lastPing) => ({ id: cluster + "-" + n, userAlias: cluster + "-shard-00-0" + n + ".xy9z0.mongodb.net", typeName: "REPLICA_SECONDARY", lastPing });
  const results = [node("shop", 0, FRESH_PING), node("shop-test", 0, isoAgo(600))];
  const env = healthEnv({ vitals: vitalsEnv({ processes: { links: [], results, totalCount: results.length } }) });
  const reader = healthReader(env);
  reader.listClusters = async () => ({ ok: true, body: { results: [{ name: "shop" }, { name: "Shop-Test" }] } });
  const result = await hostsDetector.read({ reader }, config({ clusterName: "shop" }), {}, NOON);
  assert.deepStrictEqual(result.candidates, []);
  assert.deepStrictEqual(result.checks, [{ label: "nodes pinging", value: "1 of 1, newest ping 2 min ago" }]);
});

test("data size: the watched database is measured first, so 25 databases that sort before it cannot push it out", async () => {
  const names = [];
  for (let i = 10; i < 40; i++) names.push("db" + i);
  const env = healthEnv({ databases: names.concat("shopdb") });
  const read = await dataSizeDetector.read(healthReader(env), config({ databaseName: "shopdb" }), MORNING);
  const measured = env.calls.filter((call) => call.operation === "getProcessDatabaseMeasurements").map((call) => call.databaseName);
  assert.strictEqual(measured.length, 25);
  assert.strictEqual(measured[0], "shopdb");
  assert.strictEqual(read.body.skipped, 6);
});

async function sweepSilentNode(change) {
  const at = NEWEST + 90 * MIN;
  const stale = freshPings(at);
  stale[SECONDARY_A] = new Date(at - 30 * MIN).toISOString().slice(0, 19) + "Z";
  const processes = processesBody(stale);
  const h = sweepHarness({ vitals: vitalsEnv({ processes }) });
  await runSweep(h.deps);
  const found = () => h.collections.findings.docs.find((f) => f._id.indexOf("hosts:") === 0);
  const firstToldAt = found().firstToldAt;
  change(processes.results);
  await runSweep(h.deps);
  const checks = (await h.collections.gateState.findOne({ _id: "checks" })).hosts.items;
  return { h, finding: found(), checks, firstToldAt };
}

test("sweep: a silent node that turns NO_DATA is not measured, so its finding stays open and the node line does not claim full coverage", async () => {
  const { finding, checks } = await sweepSilentNode((results) => {
    results[0].typeName = "NO_DATA";
  });
  assert.strictEqual(finding.state, "open");
  assert.deepStrictEqual(checks, [{ label: "nodes pinging", value: "2 of 3, newest ping 2 min ago, 1 with no ping data" }]);
});

test("sweep: a silent node that is no longer listed resolves as gone, and is not counted as the owner acting on it", async () => {
  const { h, finding, firstToldAt } = await sweepSilentNode((results) => {
    results.splice(0, 1);
  });
  assert.ok(firstToldAt instanceof Date, "the finding was told, so a resolution could count as a recovery");
  assert.strictEqual(finding.state, "resolved");
  assert.strictEqual(finding.resolution.observed, "the node is no longer listed");
  const records = h.collections.pingRecord.docs;
  assert.deepStrictEqual(records.filter((r) => r.resolved > 0), []);
});

test("sweep: a stale backup followed by an empty snapshot listing stays one open episode, never a recovery", async () => {
  const h = sweepHarness({ vitals: vitalsEnv({ processes: processesBody(freshPings(NEWEST + 8 * HOUR)) }) }, NEWEST + 8 * HOUR);
  await runSweep(h.deps);
  h.env.snapshots = { results: [] };
  await runSweep(h.deps);
  const found = h.collections.findings.docs.filter((f) => f._id.indexOf("backups:") === 0);
  assert.deepStrictEqual(found.map((f) => [f.state, f.resolution]), [["open", null]]);
  assert.match(found[0].title, /has no completed backup snapshot/);
});

async function advisorWithSwing() {
  const swing = dataSeries(flat(12, 744000).concat(flat(13, 326000)), flat(25, 200 * MIB));
  const h = advisorHarness({ databases: ["zzz"], dbSeries: { zzz: swing } });
  h.collections.pingRecord = fakeCollection("pingRecord");
  await runAdvisor(h.deps);
  const found = () => h.collections.findings.docs.find((f) => f._id === "size_swing:zzz:objects");
  assert.strictEqual(found().state, "open");
  return { h, found };
}

test("advisor: a size note stays open while its database is listed but not measured", async () => {
  const skipped = await advisorWithSwing();
  const names = [];
  for (let i = 10; i < 35; i++) names.push("db" + i);
  skipped.h.env.databases = names.concat("zzz");
  await runAdvisor(skipped.h.deps);
  assert.strictEqual(skipped.found().state, "open", "over the 25-database cap");

  const empty = await advisorWithSwing();
  empty.h.env.dbSeries = { zzz: dataSeries([], []) };
  await runAdvisor(empty.h.deps);
  assert.strictEqual(empty.found().state, "open", "no points");
});

test("advisor: a size note resolves as gone when the database is no longer listed", async () => {
  const { h, found } = await advisorWithSwing();
  h.env.databases = [];
  await runAdvisor(h.deps);
  assert.strictEqual(found().state, "resolved");
  assert.strictEqual(found().resolution.observed, "the database is no longer listed");
});

const gap = (count) => Array.from({ length: count }, () => null);

test("data size: a change over one hour says one hour, not a day, and a part of a day clears nothing", async () => {
  const { detected } = await readSizes({ shopdb: dataSeries(gap(23).concat([744000, 326000]), flat(25, 200 * MIB)) });
  assert.strictEqual(detected.candidates[0].title, "Database shopdb: object count fell 56% in 1 h (744,000 to 326,000 objects). A note, not an alarm: a large delete or purge, or a collection dropped.");
  assert.strictEqual(detected.candidates[0].evidence.windowHours, 1);
  const quiet = await readSizes({ shopdb: dataSeries(gap(23).concat([326000, 326000]), flat(25, 200 * MIB)) });
  assert.strictEqual(quiet.detected.resolution({ _id: "size_swing:shopdb:objects" }), null);
});

test("data size: points that stopped hours ago are no reading of the last day", async () => {
  const { detected } = await readSizes({ shopdb: dataSeries([744000, 326000].concat(gap(23)), flat(25, 200 * MIB)) });
  assert.deepStrictEqual(detected.candidates, []);
  assert.strictEqual(detected.resolution({ _id: "size_swing:shopdb:objects" }), null);
});
