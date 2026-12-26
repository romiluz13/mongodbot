"use strict";

const crypto = require("crypto");
const { runAdvisor } = require("./advisorCore");
const { runBrief } = require("./briefCore");
const { clone, fakeCollection } = require("./testSupport");
const { withQuietDatabases } = require("./healthSupport");

const GROUP_ID = "32b6e34b3d91647abb20e7b8";
const HOUR = 3600000;
const DAY = 24 * HOUR;
// A Saturday, 06:45 in the owner's zone (UTC+2).
const REVIEW = Date.parse("2026-12-26T04:45:00Z");

const hashOf = (letter) => letter.repeat(64);

// One summary as listGroupClusterQueryShapeInsightSummaries describes it (QueryStatsSummary, 2025-03-12): totals over the window. `docs` and `ms` are per run.
function shape(letter, collection, runs, docs, ms, overrides) {
  return Object.assign(
    { namespace: "shop." + collection, command: "find", queryShapeHash: hashOf(letter), execCount: runs, docsExamined: runs * docs, docsReturned: runs, totalWorkingMillis: runs * ms, avgWorkingMillis: ms, systemQuery: false },
    overrides || {}
  );
}

// getGroupClusterQueryShapeInsightDetails: QueryStatsDetailsResponse, whose firstSeen and lastSeen are QueryShapeSeenMetadata.
function details(firstSeen, applicationName, lastApplication) {
  return { firstSeen: { timestamp: firstSeen, applicationName }, lastSeen: { timestamp: REVIEW - HOUR, applicationName: lastApplication || applicationName } };
}

const SAMPLED = { mode: "SAMPLED", sampleRate: 0.01 };

function shapesHarness(config) {
  const clock = { t: REVIEW };
  const env = { summaries: [], collected: SAMPLED, details: {}, events: [], fail: {}, calls: [] };
  const collections = {};
  ["findings", "gateState", "work", "advisorTicks", "briefTicks", "writeApprovals", "incidents", "outbox", "pingRecord", "followUps", "maintenanceRuns", "memoryHealth"].forEach((name) => {
    collections[name] = fakeCollection(name);
  });
  const answer = (name, params, body) => {
    env.calls.push(Object.assign({ operation: name }, clone(params)));
    return env.fail[name] ? clone(env.fail[name]) : { ok: true, body: clone(body) };
  };
  const reader = withQuietDatabases(
    {
      listDropIndexSuggestions: async () => ({ ok: true, body: { unusedIndexes: [], redundantIndexes: [], hiddenIndexes: [] } }),
      listClusterSuggestedIndexes: async () => ({ ok: true, body: { shapes: [], suggestedIndexes: [] } }),
      listAccessList: async () => ({ ok: true, body: { results: [] } }),
      listDatabaseUsers: async () => ({ ok: true, body: { results: [] } }),
      listClusters: async () => ({ ok: true, body: { results: [{ name: "shopcluster" }] } }),
      getAuditing: async () => ({ ok: true, body: { enabled: true } }),
      listAlertConfigs: async (params) => ({ ok: true, body: { results: params.pageNum === 1 ? [{ id: "a", enabled: true, eventTypeName: "NO_PRIMARY", notifications: [{ typeName: "GROUP" }] }] : [] } }),
    },
    "shopcluster"
  );
  reader.getQueryShapeSummaries = async (params) => answer("getQueryShapeSummaries", params, Object.assign({ summaries: env.summaries }, env.collected ? { queryStatsCollection: env.collected } : {}));
  reader.getQueryShapeDetails = async (params) => (env.details[params.queryShapeHash] ? answer("getQueryShapeDetails", params, env.details[params.queryShapeHash]) : { ok: false, kind: "http_error", status: 404 });
  reader.listEvents = async (params) => answer("listEvents", params, { results: env.events.filter((event) => params.eventType.indexOf(event.eventTypeName) !== -1) });
  const calls = [];
  const deps = {
    config: Object.assign({ groupId: GROUP_ID, clusterName: "shopcluster", utcOffsetMinutes: 120 }, config || {}),
    reader,
    collections,
    now: () => clock.t,
    sha256Hex: (text) => crypto.createHash("sha256").update(text).digest("hex"),
    emitNotice: async (notice) => {
      collections.outbox.docs.push(Object.assign({ _id: "notice:" + notice.cause, createdAt: new Date(clock.t) }, clone(notice)));
    },
    startRun: async (request) => {
      calls.push(clone(request));
      return { state: "started", executionId: "exec-" + calls.length, sessionId: request.sessionId };
    },
    clock: { setTimeout: (fn, ms) => setTimeout(fn, ms / 1000), clearTimeout },
  };
  return {
    clock,
    env,
    collections,
    deps,
    calls,
    // One daily review, `day` days after REVIEW, of what Atlas then lists.
    async review(day, summaries) {
      clock.t = REVIEW + day * DAY;
      env.summaries = summaries;
      return runAdvisor(deps);
    },
    async brief(day) {
      clock.t = REVIEW + day * DAY + 15 * 60000;
      await runBrief(Object.assign({}, deps, { reader: undefined }));
      return collections.outbox.docs[collections.outbox.docs.length - 1].text;
    },
    findings: () => collections.findings.docs.filter((doc) => doc.detector === "query_shapes"),
    facts: () => collections.gateState.docs.filter((doc) => doc._id === "facts:query_shapes")[0].lines,
  };
}

module.exports = { GROUP_ID, HOUR, DAY, REVIEW, SAMPLED, hashOf, shape, details, shapesHarness };
