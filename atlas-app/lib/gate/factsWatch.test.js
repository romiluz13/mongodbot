"use strict";

// The watch keeps what it already reads, as `facts:DETECTOR` lines with a read time, and one vitals snapshot a day.

const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { runSweep } = require("./sweepCore");
const { runAdvisor } = require("./advisorCore");
const { clone, fakeCollection } = require("./testSupport");
const { GROUP_ID } = require("./eventsSupport");
const { PRIMARY, SECONDARY_A, SECONDARY_B, vitalsReader, vitalsEnv, clusterBody, processesBody } = require("./vitalsSupport");
const { databasesBody, databaseMeasurementsBody, withHealthyNodes, withQuietDatabases } = require("./healthSupport");
const { slowLogReader, AT } = require("./slowQuerySupport");

const securityFixture = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "security", name + ".json"), "utf8"));
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const CONFIG = { groupId: GROUP_ID, clusterName: "shopcluster", databaseName: "shopdb", timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time", quietHours: null };

const row = (ns, command, stages, app, ms, docs, nreturned, i) => ({
  process: 1,
  t: new Date(AT - (i + 1) * 20 * MIN).toISOString(),
  ns,
  app,
  command,
  stages,
  ms,
  docs,
  nreturned,
  plan: "IXSCAN",
});

function slowRows() {
  const rows = [];
  const add = (count, make) => {
    for (let n = 0; n < count; n++) rows.push(make(n, rows.length));
  };
  add(3, (n, i) => row("shopdb.shop_catalog_pages", "aggregate", ["$listSearchIndexes"], "shop-web", [500, 600, 700][n], 0, 3, i));
  add(2, (n, i) => row("shopdb.shop_exports", "find", [], "worker", 400, 5000, 10, i));
  ["c1", "c2", "c3", "c4", "c5"].forEach((name, rank) => add(1, (n, i) => row("shopdb." + name, "find", [], "worker", 300 - rank * 20, 100, 1, i)));
  return rows;
}

function advisorHarness() {
  const env = {
    accessList: securityFixture("accessList").results.concat({ cidrBlock: "198.51.100.7/32", comment: "vendor\nwindow", deleteAfterDate: "2026-11-28T10:00:00Z" }),
    users: [
      { username: "shop-app", databaseName: "admin", roles: [{ roleName: "readWrite", databaseName: "shopdb" }], scopes: [{ name: "shopcluster", type: "CLUSTER" }] },
      { username: "ops-admin", databaseName: "admin", roles: [{ roleName: "atlasAdmin", databaseName: "admin" }], scopes: [] },
    ],
    databases: ["admin", "config", "local", "analytics", "shopdb"].concat(Array.from({ length: 28 }, (_, i) => "z" + String(i).padStart(2, "0"))),
    series: {
      shopdb: { DATABASE_OBJECT_COUNT: [325000, 325902], DATABASE_INDEX_SIZE: [169000000, 169671340] },
      analytics: { DATABASE_OBJECT_COUNT: [12, 12], DATABASE_INDEX_SIZE: [40960, 40960] },
    },
    broken: {},
    rows: slowRows(),
  };
  const operations = new Set();
  const metrics = new Set();
  const failed = (operation) => (env.broken[operation] ? clone(env.broken[operation]) : null);
  const list = (items) => ({ ok: true, body: { results: clone(items), totalCount: items.length } });
  const slow = slowLogReader(env);
  const answers = {
    listDropIndexSuggestions: async () => ({ ok: true, body: { unusedIndexes: [], redundantIndexes: [], hiddenIndexes: [] } }),
    listClusterSuggestedIndexes: async () => ({ ok: true, body: { shapes: [], suggestedIndexes: [] } }),
    listAccessList: async () => failed("listAccessList") || list(env.accessList),
    listDatabaseUsers: async () => list(env.users),
    listClusters: async () => list([{ name: "shopcluster" }]),
    getAuditing: async () => ({ ok: true, body: { enabled: true } }),
    listGroupProcesses: async () => ({ ok: true, body: processesBody() }),
    listSlowQueryLogs: (params) => slow.listSlowQueryLogs(params),
    listProcessDatabases: async () => ({ ok: true, body: databasesBody(env.databases) }),
    getProcessDatabaseMeasurements: async (params) => {
      params.metrics.forEach((name) => metrics.add(name));
      return { ok: true, body: databaseMeasurementsBody(params.processId, params.databaseName, params.metrics, env.series[params.databaseName]) };
    },
  };
  const reader = {};
  Object.keys(answers).forEach((name) => {
    reader[name] = (params) => {
      operations.add(name);
      return answers[name](params);
    };
  });
  const clock = { t: AT };
  const collections = { findings: fakeCollection("findings"), gateState: fakeCollection("gateState"), work: fakeCollection("work"), advisorTicks: fakeCollection("advisorTicks") };
  const deps = {
    config: Object.assign({}, CONFIG),
    reader,
    collections,
    now: () => clock.t,
    sha256Hex: (text) => crypto.createHash("sha256").update(text).digest("hex"),
    emitNotice: async () => {},
    startRun: async (request) => ({ state: "started", executionId: "e", sessionId: request.sessionId }),
  };
  const facts = (detector) => collections.gateState.docs.find((doc) => doc._id === "facts:" + detector);
  return { env, clock, collections, deps, operations, metrics, facts, run: () => runAdvisor(deps) };
}

test("an advisor run keeps the access list: open entries first, comments and delete dates, one line each", async () => {
  const h = advisorHarness();
  await h.run();
  const stored = h.facts("access_list");
  assert.deepStrictEqual(stored.at, new Date(AT));
  assert.deepStrictEqual(stored.lines, [
    "4 entries, 1 open to any address",
    "0.0.0.0/0 open to any address",
    '203.0.113.10/32 "load test host; remove at campaign teardown"',
    '198.51.100.7/32 deleteAfterDate 2026-11-28 12:00 Israel time "vendor window"',
    '203.0.113.20/32 "Created as part of the Auto Setup process"',
  ]);
  assert.strictEqual(stored.more, 0);
});

test("an advisor run keeps the database users: broad roles first, with their cluster limits", async () => {
  const h = advisorHarness();
  await h.run();
  assert.deepStrictEqual(h.facts("db_users").lines, [
    "2 database users, 1 with a broad role",
    "ops-admin@admin: atlasAdmin@admin",
    "shop-app@admin: readWrite@shopdb; limited to cluster shopcluster",
  ]);
});

test("an advisor run keeps index sizes and object counts of the databases it read, largest indexes first, and says how many it did not read", async () => {
  const h = advisorHarness();
  await h.run();
  const stored = h.facts("data_size");
  assert.deepStrictEqual(stored.lines.slice(0, 4), [
    "25 of 30 databases read (5 not read); data size is not read",
    "shopdb: 325,902 objects, indexes 161.8 MiB",
    "analytics: 12 objects, indexes 40 KiB",
    "z00: objects no data, indexes no data",
  ]);
  assert.strictEqual(stored.lines.length, 26);
});

test("an advisor run keeps the top five slow query shapes by total time", async () => {
  const h = advisorHarness();
  await h.run();
  assert.deepStrictEqual(h.facts("slow_query").lines, [
    "7 shapes in the last 24 h, top 5 by total time (Atlas slow query log, sampled)",
    "shopdb.shop_catalog_pages aggregate $listSearchIndexes (app shop-web): 3 times, total 1.8 s, p95 700 ms, max 700 ms, median 0 docs examined, 3 returned",
    "shopdb.shop_exports find (app worker): 2 times, total 0.8 s, p95 400 ms, max 400 ms, median 5000 docs examined, 10 returned",
    "shopdb.c1 find (app worker): 1 time, total 0.3 s, p95 300 ms, max 300 ms, median 100 docs examined, 1 returned",
    "shopdb.c2 find (app worker): 1 time, total 0.3 s, p95 280 ms, max 280 ms, median 100 docs examined, 1 returned",
    "shopdb.c3 find (app worker): 1 time, total 0.3 s, p95 260 ms, max 260 ms, median 100 docs examined, 1 returned",
  ]);
});

test("keeping the facts takes no new Atlas read: the same operations and database metrics as before", async () => {
  const h = advisorHarness();
  await h.run();
  assert.deepStrictEqual(Array.from(h.operations).sort(), [
    "getAuditing",
    "getProcessDatabaseMeasurements",
    "listAccessList",
    "listClusterSuggestedIndexes",
    "listClusters",
    "listDatabaseUsers",
    "listDropIndexSuggestions",
    "listGroupProcesses",
    "listProcessDatabases",
    "listSlowQueryLogs",
  ]);
  assert.deepStrictEqual(Array.from(h.metrics).sort(), ["DATABASE_INDEX_SIZE", "DATABASE_OBJECT_COUNT"]);
});

test("a failed or skipped read keeps the older facts with their old read time", async () => {
  const h = advisorHarness();
  await h.run();
  const access = clone(h.facts("access_list"));
  const slow = clone(h.facts("slow_query"));
  h.clock.t = AT + DAY;
  assert.ok(slow);
  h.env.broken.listAccessList = { ok: false, kind: "auth", status: 401 };
  delete h.deps.config.databaseName;
  await h.run();
  assert.deepStrictEqual(h.facts("access_list"), access);
  assert.deepStrictEqual(h.facts("slow_query"), slow);
  assert.deepStrictEqual(h.facts("db_users").at, new Date(AT + DAY));
});

test("facts are bounded: a long list stores 60 lines and counts the rest", async () => {
  const h = advisorHarness();
  h.env.accessList = Array.from({ length: 90 }, (_, i) => ({ cidrBlock: "10.0." + i + ".1/32", comment: "x".repeat(500) }));
  await h.run();
  const stored = h.facts("access_list");
  assert.strictEqual(stored.lines.length, 60);
  assert.strictEqual(stored.more, 31);
  assert.ok(stored.lines.every((line) => line.length <= 200));
});

function sweepHarness(clusterOverride) {
  const calm = { SYSTEM_MEMORY_USED: [2000000] };
  const env = vitalsEnv({ values: { [PRIMARY]: calm, [SECONDARY_A]: calm, [SECONDARY_B]: calm } });
  const body = clusterBody();
  body.mongoDBVersion = "8.0.12";
  body.replicationSpecs[0].regionConfigs[0].electableSpecs.diskSizeGB = 40;
  env.cluster = clusterOverride || body;
  const clock = { t: Date.parse("2026-11-30T04:45:00Z") };
  const reader = Object.assign(vitalsReader(env, clock), {
    listEvents: async () => ({ ok: true, body: { links: [], results: [], totalCount: 0 } }),
    listAccessLogs: async () => ({ ok: true, body: { accessLogs: [] } }),
  });
  withHealthyNodes(reader, clock);
  withQuietDatabases(reader, "shopcluster");
  const collections = { findings: fakeCollection("findings"), gateState: fakeCollection("gateState"), work: fakeCollection("work"), sweepTicks: fakeCollection("sweepTicks") };
  const deps = {
    config: Object.assign({}, CONFIG),
    reader,
    collections,
    now: () => clock.t,
    sha256Hex: (text) => crypto.createHash("sha256").update(text).digest("hex"),
    emitNotice: async () => {},
    startRun: async (request) => ({ state: "started", executionId: "e", sessionId: request.sessionId }),
  };
  const doc = (id) => collections.gateState.docs.find((d) => d._id === id);
  const days = () => collections.gateState.docs.filter((d) => /^vitals-day:/.test(d._id)).map((d) => d._id).sort();
  return { env, clock, collections, doc, days, run: () => runSweep(deps) };
}

test("a sweep keeps the cluster's version, tier and disk from the cluster read it already makes", async () => {
  const h = sweepHarness();
  await h.run();
  const stored = h.doc("facts:vitals");
  assert.deepStrictEqual(stored.at, new Date(h.clock.t));
  assert.deepStrictEqual(stored.lines, ["MongoDB 8.0.12, tier M30 on GCP", "disk 40 GB per node, 52.9% full on the fullest node"]);
  assert.strictEqual(h.env.calls.filter((call) => call.operation === "getCluster").length, 1);
});

test("a cluster answer without a version or disk size says so", async () => {
  const h = sweepHarness(clusterBody());
  await h.run();
  assert.deepStrictEqual(h.doc("facts:vitals").lines, ["MongoDB version not reported, tier M30 on GCP", "disk size not reported, 52.9% full on the fullest node"]);
});

test("one vitals snapshot is kept per UTC day, the day's latest, and a failed read writes none", async () => {
  const h = sweepHarness();
  await h.run();
  h.clock.t += 30 * MIN;
  await h.run();
  assert.deepStrictEqual(h.days(), ["vitals-day:2026-11-30"]);
  const day = h.doc("vitals-day:2026-11-30");
  assert.deepStrictEqual(day.at, new Date(h.clock.t));
  assert.strictEqual(day.diskPercent, 52.9);
  assert.strictEqual(day.tier, "M30");
  const facts = clone(h.doc("facts:vitals"));
  h.clock.t += DAY;
  h.env.failure.getCluster = { ok: false, kind: "network" };
  await h.run();
  assert.deepStrictEqual(h.days(), ["vitals-day:2026-11-30"]);
  assert.deepStrictEqual(h.doc("facts:vitals"), facts);
  delete h.env.failure.getCluster;
  h.clock.t += 30 * MIN;
  await h.run();
  assert.deepStrictEqual(h.days(), ["vitals-day:2026-11-30", "vitals-day:2026-12-01"]);
});

test("a day keeps every tier its checks saw, also one it scaled up to and back from", async () => {
  const h = sweepHarness();
  const at = async (tier, minutes) => {
    h.env.cluster = clusterBody({ instanceSize: tier });
    h.clock.t += minutes * MIN;
    await h.run();
  };
  await at("M30", 0);
  await at("M40", 30);
  await at("M30", 30);
  await at("M30", 30);
  const day = h.doc("vitals-day:2026-11-30");
  assert.deepStrictEqual([day.tier, day.tiers], ["M30", ["M30", "M40"]]);
  assert.strictEqual(h.doc("vitals").tiers, undefined);
  await at("M30", 24 * 60);
  assert.deepStrictEqual(h.doc("vitals-day:2026-12-01").tiers, ["M30"]);
});

test("a day's record from before the list was kept counts as its one tier", async () => {
  const h = sweepHarness();
  h.collections.gateState.docs.push({ _id: "vitals-day:2026-11-30", tier: "M40" });
  await h.run();
  assert.deepStrictEqual(h.doc("vitals-day:2026-11-30").tiers, ["M40", "M30"]);
});
