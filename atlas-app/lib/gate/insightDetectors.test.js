"use strict";

const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const { runAdvisor } = require("./advisorCore");
const { createAdminReader } = require("./adminReader");
const { INSIGHT_DETECTORS } = require("./insightDetectors");
const { clone, fakeCollection } = require("./testSupport");
const { withQuietDatabases } = require("./healthSupport");

const GROUP_ID = "32b6e34b3d91647abb20e7b8";
const V2 = "https://cloud.mongodb.com/api/atlas/v2/groups/" + GROUP_ID;
const MORNING = Date.parse("2026-11-30T04:45:00Z");
const HOUR = 60 * 60 * 1000;

// listGroupClusterQueryShapeInsightSummaries (Accept 2025-03-12), the fields one read-only call returned on 2026-12-04, with invented values.
function shape(namespace, command, totalWorkingMillis, overrides) {
  return Object.assign(
    { namespace, command, execCount: 40, totalWorkingMillis, avgWorkingMillis: totalWorkingMillis / 40, docsExaminedRatio: 120, keysExaminedRatio: 0, docsExamined: 4800, docsReturned: 40, queryShape: "{\"filter\":{\"a\":{\"$eq\":\"?string\"}}}", queryShapeHash: "A".repeat(64), systemQuery: false },
    overrides || {}
  );
}

// listGroupAlertConfigs (Accept 2023-01-01).
function alert(eventTypeName, overrides) {
  return Object.assign({ id: eventTypeName, groupId: GROUP_ID, enabled: true, eventTypeName, matchers: [], notifications: [{ typeName: "GROUP", emailEnabled: true }] }, overrides || {});
}

function harness() {
  const env = {
    summaries: { queryStatsCollection: { mode: "SAMPLED", sampleRate: 0.05 }, summaries: [shape("shopdb.orders", "find", 45210)] },
    summariesFailure: null,
    alerts: [alert("OUTSIDE_METRIC_THRESHOLD")],
    alertsFailure: null,
    calls: [],
  };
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
  reader.getQueryShapeSummaries = async (params) => {
    env.calls.push(Object.assign({ operation: "getQueryShapeSummaries" }, clone(params)));
    return env.summariesFailure ? clone(env.summariesFailure) : { ok: true, body: clone(env.summaries) };
  };
  reader.listAlertConfigs = async (params) => {
    env.calls.push(Object.assign({ operation: "listAlertConfigs" }, clone(params)));
    if (env.alertsFailure) return clone(env.alertsFailure);
    const from = (params.pageNum - 1) * params.itemsPerPage;
    return { ok: true, body: { results: clone(env.alerts.slice(from, from + params.itemsPerPage)) } };
  };
  const notices = [];
  const deps = {
    config: { groupId: GROUP_ID, clusterName: "cluster1" },
    reader,
    collections,
    now: () => clock.t,
    sha256Hex: (text) => crypto.createHash("sha256").update(text).digest("hex"),
    emitNotice: async (notice) => notices.push(clone(notice)),
    startRun: async (request) => ({ state: "started", executionId: "exec-1", sessionId: request.sessionId }),
  };
  return {
    env,
    clock,
    collections,
    notices,
    tick: () => runAdvisor(deps),
    facts: (name) => {
      const doc = collections.gateState.docs.find((d) => d._id === "facts:" + name);
      return doc ? doc.lines : null;
    },
    finding: (id) => collections.findings.docs.find((d) => d._id === id),
    spots: (source) => {
      const doc = collections.gateState.docs.find((d) => d._id === "blind:advisor");
      return doc ? doc.spots.filter((s) => s.source === source) : [];
    },
  };
}

test("the reader asks for a window of query shape summaries, narrowed to namespaces and hashes when given, with the 2025-03-12 version and pages the alert configurations with 2023-01-01", async () => {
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
  await reader.getQueryShapeSummaries({ groupId: GROUP_ID, clusterName: "cluster1", since: 1000, nSummaries: 100 });
  await reader.getQueryShapeSummaries({ groupId: GROUP_ID, clusterName: "cluster1", since: 1000, until: 2000, nSummaries: 100, namespaces: ["shopdb.orders"], queryShapeHashes: ["A1", "B2"] });
  await reader.listAlertConfigs({ groupId: GROUP_ID, pageNum: 1, itemsPerPage: 500, includeCount: false });
  await reader.getQueryShapeDetails({ groupId: GROUP_ID, clusterName: "cluster1", queryShapeHash: "A1", since: 1000 });
  assert.strictEqual(requests[3].url, V2 + "/clusters/cluster1/queryShapeInsights/A1/details?since=1000");
  assert.deepStrictEqual(requests[3].headers.Accept, ["application/vnd.atlas.2025-03-12+json"]);
  assert.strictEqual(requests[0].url, V2 + "/clusters/cluster1/queryShapeInsights/summaries?since=1000&nSummaries=100");
  assert.deepStrictEqual(requests[0].headers.Accept, ["application/vnd.atlas.2025-03-12+json"]);
  assert.strictEqual(requests[1].url, V2 + "/clusters/cluster1/queryShapeInsights/summaries?since=1000&until=2000&nSummaries=100&namespaces=shopdb.orders&queryShapeHashes=A1&queryShapeHashes=B2");
  assert.strictEqual(requests[2].url, V2 + "/alertConfigs?pageNum=1&itemsPerPage=500&includeCount=false");
  assert.deepStrictEqual(requests[2].headers.Accept, ["application/vnd.atlas.2023-01-01+json"]);
});

test("the advisor reads the last 24 hours of query shapes and stores the costliest ones as facts, saying the counts are a sample", async () => {
  const h = harness();
  h.env.summaries.summaries = [
    shape("shopdb.carts", "update", 900, { execCount: 3, avgWorkingMillis: 300 }),
    shape("shopdb.orders", "find", 45210),
    shape("shopdb.system", "find", 99999, { systemQuery: true }),
    shape("admin.system.users", "find", 88888),
    shape("config.transactions", "find", 77777),
    shape("local.oplog.rs", "find", 66666),
  ];
  const tick = await h.tick();
  assert.deepStrictEqual(h.env.calls.filter((c) => c.operation === "getQueryShapeSummaries"), [{ operation: "getQueryShapeSummaries", groupId: GROUP_ID, clusterName: "cluster1", since: MORNING - 24 * HOUR, nSummaries: 100 }]);
  assert.strictEqual(tick.detectors.query_shapes.status, "read");
  const lines = h.facts("query_shapes");
  assert.match(lines[0], /^Query shapes, 24 h to 2026-11-30 .*: 2 application shapes in the 6 Atlas returned; costliest first/);
  assert.match(lines[1], /sample rate 0\.05/);
  assert.strictEqual(lines[2], "Cannot compare queries with earlier days: 0 of the 3 days needed are kept.");
  assert.strictEqual(lines[3], "shopdb.orders find: 40 runs, 45.2 s working in total, 1130.3 ms each, 120.0 documents examined per returned");
  assert.strictEqual(lines[4], "shopdb.carts update: 3 runs, 0.9 s working in total, 300.0 ms each, 120.0 documents examined per returned");
  assert.strictEqual(lines.length, 5);
});

test("only ten query shapes are stored, and the heading says how many there were", async () => {
  const h = harness();
  h.env.summaries.summaries = Array.from({ length: 14 }, (unused, i) => shape("shopdb.c" + i, "find", 1000 + i));
  await h.tick();
  const lines = h.facts("query_shapes");
  assert.match(lines[0], /14 application shapes in the 14 Atlas returned/);
  assert.strictEqual(lines.length, 13);
  assert.match(lines[3], /^shopdb\.c13 find/);
});

test("a tier without query shape insights is recorded in Atlas's own words, not as an empty result", async () => {
  const h = harness();
  h.env.summaries = { message: "Query Shape Insights is not available on this tier.", summaries: [] };
  await h.tick();
  assert.deepStrictEqual(h.facts("query_shapes").slice(1), ["Atlas says: Query Shape Insights is not available on this tier."]);
});

test("an unreadable query shape read is a blind spot naming the role, keeps the older facts and does not change the tick's cause", async () => {
  const h = harness();
  await h.tick();
  const before = h.facts("query_shapes");
  h.env.summariesFailure = { ok: false, kind: "auth", status: 403 };
  h.clock.t += 24 * HOUR;
  const tick = await h.tick();
  assert.strictEqual(tick.cause, "no_change");
  assert.deepStrictEqual(tick.detectors.query_shapes, { status: "unavailable", read: { kind: "auth", status: 403 } });
  assert.deepStrictEqual(h.facts("query_shapes"), before);
  assert.deepStrictEqual(h.spots("Query shape insights"), [{ source: "Query shape insights", reason: "Atlas refused access (403)", fix: "grant the signal service account the Project Read Only role." }]);
});

test("a query shape answer without a summaries list is unreadable, never an empty cluster", async () => {
  const h = harness();
  h.env.summaries = { links: [] };
  const tick = await h.tick();
  assert.strictEqual(tick.detectors.query_shapes.status, "unavailable");
  assert.strictEqual(h.facts("query_shapes"), null);
});

test("a project with no enabled alert configuration is a warn finding", async () => {
  const h = harness();
  h.env.alerts = [alert("OUTSIDE_METRIC_THRESHOLD", { enabled: false }), alert("NO_PRIMARY", { enabled: false })];
  await h.tick();
  const finding = h.finding("alert_configs:none_enabled");
  assert.strictEqual(finding.severity, "warn");
  assert.match(finding.title, /^The Atlas project has no enabled alert setting \(2 configured\), so Atlas alerts nobody\. Fix: /);
  assert.deepStrictEqual(h.facts("alert_configs"), ["Alert settings: 2 configured, 0 enabled, 0 enabled without a notification target."]);
});

test("no alert configuration at all is the same finding", async () => {
  const h = harness();
  h.env.alerts = [];
  await h.tick();
  assert.match(h.finding("alert_configs:none_enabled").title, /\(0 configured\)/);
});

test("enabled alerts with no notification target are one warn finding that names them, and disabled ones are not counted", async () => {
  const h = harness();
  h.env.alerts = [
    alert("OUTSIDE_METRIC_THRESHOLD", { notifications: [], metricThreshold: { metricName: "DISK_PARTITION_SPACE_USED_DATA" } }),
    alert("NO_PRIMARY", { notifications: undefined }),
    alert("HOST_DOWN", { enabled: false, notifications: [] }),
    alert("JOINED_GROUP"),
  ];
  await h.tick();
  const finding = h.finding("alert_configs:no_notification");
  assert.strictEqual(finding.severity, "warn");
  assert.strictEqual(finding.title, "2 enabled Atlas alert settings have no notification target, so they alert nobody: OUTSIDE_METRIC_THRESHOLD DISK_PARTITION_SPACE_USED_DATA, NO_PRIMARY. Fix: add a notification to each under Project Alerts, Alert Settings, in Atlas.");
  assert.strictEqual(h.finding("alert_configs:none_enabled"), undefined);
});

test("every page of alert configurations is read, so one enabled alert on the second page means alerts are on", async () => {
  const h = harness();
  h.env.alerts = Array.from({ length: 500 }, (unused, i) => alert("OFF_" + i, { enabled: false })).concat([alert("ON")]);
  await h.tick();
  assert.deepStrictEqual(h.env.calls.filter((c) => c.operation === "listAlertConfigs").map((c) => c.pageNum), [1, 2]);
  assert.strictEqual(h.finding("alert_configs:none_enabled"), undefined);
});

test("healthy alert settings raise nothing, and an open finding resolves when they are fixed", async () => {
  const h = harness();
  h.env.alerts = [];
  await h.tick();
  assert.strictEqual(h.finding("alert_configs:none_enabled").state, "open");
  h.env.alerts = [alert("NO_PRIMARY")];
  h.clock.t += 24 * HOUR;
  await h.tick();
  assert.strictEqual(h.finding("alert_configs:none_enabled").state, "resolved");
});

test("an unreadable alert settings read is a blind spot and resolves nothing", async () => {
  const h = harness();
  h.env.alerts = [];
  await h.tick();
  h.env.alertsFailure = { ok: false, kind: "auth", status: 403 };
  h.clock.t += 24 * HOUR;
  const tick = await h.tick();
  assert.strictEqual(tick.detectors.alert_configs.status, "unavailable");
  assert.strictEqual(h.finding("alert_configs:none_enabled").state, "open");
  assert.deepStrictEqual(h.spots("Alert settings"), [{ source: "Alert settings", reason: "Atlas refused access (403)", fix: "grant the signal service account the Project Read Only role." }]);
});

// totalTimeToResponseMicros and totalWorkingMillis as the 2025-03-12 schema describes them: microseconds up to the first batch, and milliseconds that run on through getMore.
const shapesRead = (summaries, config) => {
  const detector = INSIGHT_DETECTORS.find((entry) => entry.name === "query_shapes");
  return detector.detect({ answer: { summaries }, at: MORNING }, Object.assign({ databaseName: "shopdb", timeZone: "UTC", timeZoneLabel: "UTC" }, config || {})).facts;
};
const waiter = (overrides) => shape("shopdb.carts", "find", 800, Object.assign({ docsExamined: 40, totalTimeToResponseMicros: 36000000 }, overrides || {}));

test("a query shape that mostly waits is named first, with its time to respond beside its working time and the busiest work of the same day", () => {
  const facts = shapesRead([shape("shopdb.orders", "aggregate", 45210, { totalTimeToResponseMicros: 45900000 }), waiter(), shape("payroll.salaries", "find", 90000), shape("payroll.runs", "find", 30000), shape("shopdb.tiny", "find", 400)]);
  assert.match(facts[0], /^Query shapes, 24 h/);
  assert.strictEqual(facts[1], "Mostly waiting: shopdb.carts find, 40 runs, 36.0 s to first response, 0.8 s working. Look for the work it waits behind first.");
  assert.strictEqual(facts[2], "Busiest work of the same 24 h, which a waiting query may wait behind: shopdb.orders aggregate 45.2 s; 2 shapes of other databases 120.0 s.");
  assert.strictEqual(facts[3], "shopdb.orders aggregate: 40 runs, 45.2 s working in total, 45.9 s to first response, 1130.3 ms each, 120.0 documents examined per returned");
  assert.doesNotMatch(facts.join("\n"), /payroll/);
});

test("trap: a heavy query shape that also waits is not cleared", () => {
  const facts = shapesRead([waiter({ docsExamined: 8000000, docsReturned: 40 })]);
  assert.strictEqual(facts[1], "Heavy, and also waiting: shopdb.carts find, 40 runs, 36.0 s to first response, 0.8 s working. It may wait behind copies of itself, so the waiting does not clear it.");
  assert.doesNotMatch(facts.join("\n"), /Mostly waiting/);
});

test("trap: waiting is claimed only on a clear excess, and its absence never", () => {
  const cases = {
    "microseconds read as milliseconds": { totalTimeToResponseMicros: 900000 },
    "a third more than its working time": { totalTimeToResponseMicros: 1200000 },
    "getMore work after the first batch": { totalTimeToResponseMicros: 200000 },
    "one lost millisecond a run": { execCount: 1000, totalWorkingMillis: 2900, avgWorkingMillis: 2.9, totalTimeToResponseMicros: 6000000 },
    "quick runs": { execCount: 40, totalWorkingMillis: 0, avgWorkingMillis: 0, totalTimeToResponseMicros: 160000 },
    "no response time": { totalTimeToResponseMicros: undefined },
    "no run count": { execCount: undefined },
  };
  Object.keys(cases).forEach((name) => {
    const text = shapesRead([waiter(cases[name])]).join("\n");
    assert.doesNotMatch(text, /Mostly waiting|also waiting|Busiest work/, name);
    assert.doesNotMatch(text, /not waiting|no waiting|mostly working/i, name);
  });
  const facts = shapesRead([waiter({ totalTimeToResponseMicros: 900000 })]);
  assert.strictEqual(facts[facts.length - 2], "A shape not marked as waiting may still wait: work on later batches counts as working time and can hide it.");
});

test("a waiting shape with nothing busy beside it names no candidate, and one with no database configured names every database", () => {
  assert.doesNotMatch(shapesRead([waiter()]).join("\n"), /Busiest work/);
  const all = shapesRead([waiter(), shape("payroll.salaries", "find", 90000)], { databaseName: undefined });
  assert.strictEqual(all[2], "Busiest work of the same 24 h, which a waiting query may wait behind: payroll.salaries find 90.0 s.");
});

test("three waiting shapes are named, the longest wait first, and the rest are counted", () => {
  const facts = shapesRead([1, 2, 3, 4, 5].map((n) => waiter({ namespace: "shopdb.w" + n, totalTimeToResponseMicros: n * 10000000 })));
  assert.deepStrictEqual(facts.slice(1, 5).map((line) => line.slice(0, 34)), ["Mostly waiting: shopdb.w5 find, 40", "Mostly waiting: shopdb.w4 find, 40", "Mostly waiting: shopdb.w3 find, 40", "2 more query shapes also wait."]);
});

test("trap: the shape with the most working time is not cleared for waiting too, nor left out of the busiest work", () => {
  const busiest = shape("shopdb.orders", "find", 1000000, { execCount: 1000, docsExamined: 200000000, docsReturned: 10000000, totalTimeToResponseMicros: 2500000000 });
  const facts = shapesRead([busiest, shape("shopdb.items", "find", 2000), waiter()]);
  assert.match(facts[1], /^Heavy, and also waiting: shopdb\.orders find/);
  assert.match(facts[2], /^Mostly waiting: shopdb\.carts find/);
  assert.match(facts[3], /wait behind: shopdb\.orders find 1000\.0 s; shopdb\.items find 2\.0 s\./);
  assert.strictEqual(facts[facts.length - 1], "Atlas's list does not name the application of a query shape, so queries of MongoDB's own tools and its MCP server can be among these.");
});

test("a waiting shape that reads far in index keys is heavy, and trap: one whose keys were its answer is not", () => {
  assert.match(shapesRead([waiter({ docsExamined: 0, keysExamined: 80000000, docsReturned: 40 })])[1], /^Heavy, and also waiting: shopdb\.carts find/);
  assert.match(shapesRead([waiter({ docsExamined: 0, keysExamined: 80000000, docsReturned: 80000000 })])[1], /^Mostly waiting: shopdb\.carts find/);
  assert.match(shapesRead([waiter({ keysExamined: undefined })])[1], /^Mostly waiting/);
});
