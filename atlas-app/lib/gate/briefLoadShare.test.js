"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { runAdvisor } = require("./advisorCore");
const { fakeCollection } = require("./testSupport");
const { AT, slowLogReader } = require("./slowQuerySupport");

const GROUP_ID = "32b6e34b3d91647abb20e7b8";

// `count` logged runs of one find, each `ms` long, in the hours before the review.
function runs(collection, count, ms) {
  const rows = [];
  for (let i = 0; i < count; i++) rows.push({ process: 1, t: new Date(AT - 3600000 - i * 60000).toISOString(), ns: "shop." + collection, app: "api", command: "find", stages: [], ms, docs: 5000, nreturned: 1, plan: "COLLSCAN" });
  return rows;
}

async function review(rows, env) {
  const collections = {};
  ["findings", "gateState", "work", "advisorTicks", "writeApprovals", "localRequests", "pingRecord", "incidents"].forEach((name) => {
    collections[name] = fakeCollection(name);
  });
  const reader = slowLogReader(Object.assign({ rows }, env));
  reader.listClusterSuggestedIndexes = async () => ({ ok: true, body: { shapes: [], suggestedIndexes: [] } });
  reader.listDropIndexSuggestions = async () => ({ ok: true, body: { unusedIndexes: [], redundantIndexes: [], hiddenIndexes: [] } });
  await runAdvisor({
    config: { groupId: GROUP_ID, clusterName: "shopcluster", databaseName: "shop", utcOffsetMinutes: 120 },
    reader,
    collections,
    now: () => AT,
    sha256Hex: () => "0".repeat(64),
    emitNotice: async () => {},
    startRun: async () => ({ state: "started", executionId: "exec-1", sessionId: "session-1" }),
  });
  const shares = {};
  collections.findings.docs.filter((doc) => doc.detector === "slow_query").forEach((doc) => {
    shares[doc.evidence.namespace] = [doc.evidence.loadSharePercent, doc.evidence.loadShareAt];
  });
  return shares;
}

test("each slow pattern keeps its share of all the slow query time that was logged, small patterns included", async () => {
  // 120 s, 70 s and 60 s of 260 s: the last 10 s are of a pattern too small to be a finding.
  const shares = await review([].concat(runs("orders", 12, 10000), runs("carts", 70, 1000), runs("users", 100, 600), runs("logs", 100, 100)));
  const at = "2026-11-29T07:15:00.000Z";
  assert.deepStrictEqual(shares, { "shop.orders": [46, at], "shop.carts": [27, at], "shop.users": [23, at] });
});

test("a read that may have missed lines gives no share", async () => {
  const shares = await review(runs("orders", 12, 10000), { ignoreSince: true });
  assert.deepStrictEqual(shares, { "shop.orders": [undefined, undefined] });
});
