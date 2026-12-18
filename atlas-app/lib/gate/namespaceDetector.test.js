"use strict";

const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const { runAdvisor } = require("./advisorCore");
const { createAdminReader } = require("./adminReader");
const { clone, fakeCollection } = require("./testSupport");
const { withQuietDatabases } = require("./healthSupport");

const GROUP_ID = "32b6e34b3d91647abb20e7b8";
const V2 = "https://cloud.mongodb.com/api/atlas/v2/groups/" + GROUP_ID;
const MORNING = Date.parse("2026-11-30T04:45:00Z");
const HOUR = 60 * 60 * 1000;
const METRICS = ["TOTAL_OPS", "AVERAGE_TOTAL_OPS_LATENCY", "TOTAL_OPS_P95_VALUE"];

// getGroupClusterCollStatNamespaces and listGroupClusterCollStatMeasurements (Accept 2023-11-15), the response fields of
// the Atlas Administration API v2 OpenAPI file read on 2026-12-05, with invented values. No live answer has been read.
function series(name, units, values) {
  return { name, units, dataPoints: values.map((value, i) => ({ timestamp: new Date(MORNING - (values.length - i) * HOUR).toISOString(), value })) };
}

function latency(overrides) {
  return Object.assign(
    { measurements: [series("TOTAL_OPS", "SCALAR_PER_SECOND", [2, 14.25, null]), series("AVERAGE_TOTAL_OPS_LATENCY", "MICROSECONDS", [900, 45800]), series("TOTAL_OPS_P95_VALUE", "MICROSECONDS", [1200, 912000, 40])] },
    overrides || {}
  );
}

function harness(overrides) {
  const env = { ranked: ["shopdb.orders", "admin.system.users", "local.oplog.rs", "config.transactions", "shopdb.carts.archive"], rankedFailure: null, latency: {}, latencyFailure: null, calls: [] };
  const clock = { t: MORNING };
  const collections = { findings: fakeCollection("findings"), gateState: fakeCollection("gateState"), work: fakeCollection("work"), advisorTicks: fakeCollection("advisorTicks") };
  const reader = withQuietDatabases(
    {
      listDropIndexSuggestions: async () => ({ ok: true, body: { unusedIndexes: [], redundantIndexes: [], hiddenIndexes: [] } }),
      listClusterSuggestedIndexes: async () => ({ ok: true, body: { shapes: [], suggestedIndexes: [] } }),
      listAccessList: async () => ({ ok: true, body: { results: [] } }),
      listDatabaseUsers: async () => ({ ok: true, body: { results: [] } }),
      listClusters: async () => ({ ok: true, body: { results: [{ name: "cluster1" }] } }),
      getAuditing: async () => ({ ok: true, body: { enabled: true } }),
    },
    "cluster1"
  );
  reader.getRankedNamespaces = async (params) => {
    env.calls.push(Object.assign({ operation: "getRankedNamespaces" }, clone(params)));
    return env.rankedFailure ? clone(env.rankedFailure) : { ok: true, body: { groupId: GROUP_ID, rankedNamespaces: clone(env.ranked) } };
  };
  reader.getNamespaceLatency = async (params) => {
    env.calls.push(Object.assign({ operation: "getNamespaceLatency" }, clone(params)));
    if (env.latencyFailure) return clone(env.latencyFailure);
    const name = params.databaseName + "." + params.collectionName;
    if (env.latency[name] === null) return { ok: false, kind: "http_error", status: 429 };
    return { ok: true, body: clone(env.latency[name] || latency()) };
  };
  const deps = {
    config: { groupId: GROUP_ID, clusterName: "cluster1", databaseName: "shopdb", ...overrides },
    reader,
    collections,
    now: () => clock.t,
    sha256Hex: (text) => crypto.createHash("sha256").update(text).digest("hex"),
    emitNotice: async () => {},
    startRun: async (request) => ({ state: "started", executionId: "exec-1", sessionId: request.sessionId }),
  };
  return {
    env,
    clock,
    collections,
    tick: () => runAdvisor(deps),
    facts: () => {
      const doc = collections.gateState.docs.find((d) => d._id === "facts:namespace_latency");
      return doc ? doc.lines : null;
    },
    spots: () => {
      const doc = collections.gateState.docs.find((d) => d._id === "blind:advisor");
      return doc ? doc.spots.filter((s) => s.source.indexOf("Namespace Insights") === 0) : [];
    },
  };
}

test("the reader asks Atlas for the ranked namespaces and for one namespace's latency with the 2023-11-15 version", async () => {
  const requests = [];
  const reader = createAdminReader({
    http: {
      post: async () => ({ statusCode: 200, headers: {}, body: { text: () => JSON.stringify({ access_token: "tok-1", expires_in: 3600 }) } }),
      get: async (request) => {
        requests.push(request);
        return { statusCode: 200, headers: {}, body: { text: () => "{}" } };
      },
    },
    decodeBody: (response) => JSON.parse(response.body.text()),
    base64: (text) => Buffer.from(text).toString("base64"),
    clientId: "client-id",
    clientSecret: "client-secret",
    now: () => MORNING,
  });
  await reader.getRankedNamespaces({ groupId: GROUP_ID, clusterName: "cluster1", period: "PT24H" });
  await reader.getNamespaceLatency({ groupId: GROUP_ID, clusterName: "cluster1", databaseName: "shop db", collectionName: "a/b", period: "PT24H", metrics: METRICS });
  assert.strictEqual(requests[0].url, V2 + "/clusters/cluster1/PRIMARY/collStats/namespaces?period=PT24H");
  assert.strictEqual(requests[1].url, V2 + "/clusters/cluster1/PRIMARY/shop%20db/a%2Fb/collStats/measurements?period=PT24H&metrics=TOTAL_OPS&metrics=AVERAGE_TOTAL_OPS_LATENCY&metrics=TOTAL_OPS_P95_VALUE");
  requests.forEach((request) => assert.deepStrictEqual(request.headers.Accept, ["application/vnd.atlas.2023-11-15+json"]));
});

test("the advisor stores each ranked application namespace at its highest data point of the last 24 hours, and opens no finding", async () => {
  const h = harness();
  const tick = await h.tick();
  assert.deepStrictEqual(h.env.calls, [
    { operation: "getRankedNamespaces", groupId: GROUP_ID, clusterName: "cluster1", period: "PT24H" },
    { operation: "getNamespaceLatency", groupId: GROUP_ID, clusterName: "cluster1", databaseName: "shopdb", collectionName: "orders", period: "PT24H", metrics: METRICS },
    { operation: "getNamespaceLatency", groupId: GROUP_ID, clusterName: "cluster1", databaseName: "shopdb", collectionName: "carts.archive", period: "PT24H", metrics: METRICS },
  ]);
  assert.strictEqual(tick.detectors.namespace_latency.status, "read");
  assert.strictEqual(tick.detectors.namespace_latency.candidateCount, 0);
  const lines = h.facts();
  assert.match(lines[0], /^Primary, 24 h peaks to 2026-11-30 .*; costliest by execution time first \(2 ranked\):$/);
  assert.strictEqual(lines[1], "shopdb.orders: p95 912.0 ms, average 45.8 ms, 14.25 ops/s");
  assert.strictEqual(lines[2], "shopdb.carts.archive: p95 912.0 ms, average 45.8 ms, 14.25 ops/s");
  assert.strictEqual(lines.length, 3);
});

test("a collection of another database is never measured, named or counted", async () => {
  const h = harness();
  h.env.ranked = ["payroll.salaries", "shopdb.orders", "shopdbx.orders", "crm.people"];
  await h.tick();
  assert.deepStrictEqual(h.env.calls.filter((c) => c.operation === "getNamespaceLatency").map((c) => c.databaseName), ["shopdb"]);
  assert.match(h.facts()[0], /\(1 ranked\):$/);
  assert.ok(!/payroll|shopdbx|crm/.test(h.facts().join(" ")));
});

test("with no watched database configured, no namespace is read", async () => {
  const h = harness({ databaseName: undefined });
  const tick = await h.tick();
  assert.strictEqual(tick.detectors.namespace_latency.status, "skipped");
  assert.deepStrictEqual(h.env.calls, []);
});

test("one collection that cannot be read is named as not read and the others are kept", async () => {
  const h = harness();
  h.env.latency["shopdb.orders"] = null;
  await h.tick();
  assert.strictEqual(h.facts()[1], "shopdb.orders: not read");
  assert.strictEqual(h.facts()[2], "shopdb.carts.archive: p95 912.0 ms, average 45.8 ms, 14.25 ops/s");
});

test("only five namespaces are measured", async () => {
  const h = harness();
  h.env.ranked = Array.from({ length: 12 }, (unused, i) => "shopdb.c" + i);
  await h.tick();
  assert.strictEqual(h.env.calls.filter((c) => c.operation === "getNamespaceLatency").length, 5);
  assert.match(h.facts()[0], /\(12 ranked\):$/);
  assert.strictEqual(h.facts().length, 6);
});

test("measurements named in words are read too, and a missing figure or unit is said as it is", async () => {
  const h = harness();
  h.env.ranked = ["shopdb.orders"];
  h.env.latency["shopdb.orders"] = latency({ measurements: [series("Total Ops", "SCALAR", [840]), series("Average Total Ops Latency", "MILLISECONDS", [null])] });
  await h.tick();
  assert.strictEqual(h.facts()[1], "shopdb.orders: p95 no data, average no data, 840 ops");
});

test("an empty ranking is said as such", async () => {
  const h = harness();
  h.env.ranked = [];
  await h.tick();
  assert.match(h.facts()[0], /\(0 ranked\):$/);
  assert.strictEqual(h.facts().length, 1);
});

test("a refused read is a blind spot that names the tier and the role, keeps the older facts and leaves the tick's cause", async () => {
  const h = harness();
  await h.tick();
  const before = h.facts();
  h.env.rankedFailure = { ok: false, kind: "auth", status: 403 };
  h.clock.t += 24 * HOUR;
  const tick = await h.tick();
  assert.strictEqual(tick.cause, "no_change");
  assert.deepStrictEqual(tick.detectors.namespace_latency, { status: "unavailable", read: { kind: "auth", status: 403 } });
  assert.deepStrictEqual(h.facts(), before);
  assert.deepStrictEqual(h.spots(), [{ source: "Namespace Insights (M10 and larger)", reason: "Atlas refused access (403)", fix: "grant the signal service account the Project Read Only role." }]);
});

[
  ["a ranking without a list", (h) => (h.env.ranked = undefined)],
  ["a latency answer without measurements", (h) => (h.env.latency["shopdb.orders"] = { links: [] })],
  ["measurements under names that were not asked for", (h) => (h.env.latency["shopdb.orders"] = { measurements: [series("SOMETHING_ELSE", "SCALAR", [1])] })],
  ["one measurement under a name that was not asked for beside one that was", (h) => (h.env.latency["shopdb.orders"] = { measurements: [series("TOTAL_OPS", "SCALAR", [1]), series("P95 Total Ops Latency", "MICROSECONDS", [9000])] })],
  ["one namespace whose latency cannot be read", (h) => (h.env.latencyFailure = { ok: false, kind: "http_error", status: 400 })],
].forEach(([label, arrange]) => {
  test(label + " is unreadable, never a quiet cluster", async () => {
    const h = harness();
    arrange(h);
    const tick = await h.tick();
    assert.strictEqual(tick.detectors.namespace_latency.status, "unavailable");
    assert.strictEqual(h.facts(), null);
    assert.strictEqual(h.spots().length, 1);
  });
});
