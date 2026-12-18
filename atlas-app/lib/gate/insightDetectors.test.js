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

test("the reader asks for the last window of query shape summaries with the 2025-03-12 version and pages the alert configurations with 2023-01-01", async () => {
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
  await reader.listAlertConfigs({ groupId: GROUP_ID, pageNum: 1, itemsPerPage: 500, includeCount: false });
  assert.strictEqual(requests[0].url, V2 + "/clusters/cluster1/queryShapeInsights/summaries?since=1000&nSummaries=100");
  assert.deepStrictEqual(requests[0].headers.Accept, ["application/vnd.atlas.2025-03-12+json"]);
  assert.strictEqual(requests[1].url, V2 + "/alertConfigs?pageNum=1&itemsPerPage=500&includeCount=false");
  assert.deepStrictEqual(requests[1].headers.Accept, ["application/vnd.atlas.2023-01-01+json"]);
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
  assert.strictEqual(lines[2], "shopdb.orders find: 40 runs, 45.2 s working in total, 1130.3 ms each, 120.0 documents examined per returned");
  assert.strictEqual(lines[3], "shopdb.carts update: 3 runs, 0.9 s working in total, 300.0 ms each, 120.0 documents examined per returned");
  assert.strictEqual(lines.length, 4);
});

test("only ten query shapes are stored, and the heading says how many there were", async () => {
  const h = harness();
  h.env.summaries.summaries = Array.from({ length: 14 }, (unused, i) => shape("shopdb.c" + i, "find", 1000 + i));
  await h.tick();
  const lines = h.facts("query_shapes");
  assert.match(lines[0], /14 application shapes in the 14 Atlas returned/);
  assert.strictEqual(lines.length, 12);
  assert.match(lines[2], /^shopdb\.c13 find/);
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
