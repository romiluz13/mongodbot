"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { detectSuggestedIndexes } = require("./suggestedIndexDetector");
const { NAMESPACES, shape, suggestion, fixtureAnswer } = require("./suggestedIndexSupport");

const CONFIG = { suggestedIndexMinScore: 10000, suggestedIndexWarnScore: 50000 };
const EVENTS = "suggested_index:shopdb.shop_exports:storeId_1_timestamp_1";

function byId(candidates) {
  const out = {};
  candidates.forEach((candidate) => {
    out[candidate.fingerprint] = candidate;
  });
  return out;
}

test("shopcluster's four suggestions give one warn and three info findings keyed by namespace and key pattern", () => {
  const result = detectSuggestedIndexes(fixtureAnswer(1), CONFIG);
  assert.strictEqual(result.complete, true);
  assert.deepStrictEqual(result.candidates.map((c) => [c.fingerprint, c.severity]), [
    [EVENTS, "warn"],
    ["suggested_index:shopdb.shop_catalog_pages:storeId_1_supplier_1_text_1_timestamp_1_status_1", "info"],
    ["suggested_index:shopdb.shop_catalog_pages:storeId_1_region_1_regionRef_1_supplier_1", "info"],
    ["suggested_index:shopdb.delivery_notes:feedOrigin_1_timestamp_1", "info"],
  ]);
});

test("the events finding carries the numbers and the index, and its title says them in one line", () => {
  const found = byId(detectSuggestedIndexes(fixtureAnswer(1), CONFIG).candidates)[EVENTS];
  assert.strictEqual(found.title, "Slow query on shopdb.shop_exports: avg 165 ms, inefficiency 100563; index {storeId:1, timestamp:1} suggested");
  assert.deepStrictEqual(found.evidence, {
    namespace: NAMESPACES.events,
    index: [{ storeId: 1 }, { timestamp: 1 }],
    avgMs: 165,
    count: 4,
    inefficiencyScore: 100563,
    weight: 1.74e9,
  });
});

test("ids that change between calls change no fingerprint", () => {
  const first = detectSuggestedIndexes(fixtureAnswer(1), CONFIG).candidates.map((c) => c.fingerprint);
  const second = detectSuggestedIndexes(fixtureAnswer(7), CONFIG).candidates.map((c) => c.fingerprint);
  assert.deepStrictEqual(second, first);
});

function single(score) {
  return {
    shapes: [shape(1, 1, "shop.orders", 20, 5, score)],
    suggestedIndexes: [suggestion(1, 1, "shop.orders", ["status"], [shape(1, 1, "shop.orders", 20, 5, score).id], 1000)],
  };
}

test("no finding below suggestedIndexMinScore, info from it, warn from suggestedIndexWarnScore", () => {
  const severityAt = (score, config) => detectSuggestedIndexes(single(score), config).candidates.map((c) => c.severity);
  assert.deepStrictEqual(severityAt(9999, CONFIG), []);
  assert.deepStrictEqual(severityAt(10000, CONFIG), ["info"]);
  assert.deepStrictEqual(severityAt(49999, CONFIG), ["info"]);
  assert.deepStrictEqual(severityAt(50000, CONFIG), ["warn"]);
  assert.deepStrictEqual(severityAt(500, { suggestedIndexMinScore: 100, suggestedIndexWarnScore: 400 }), ["warn"]);
});

test("a suggestion takes the worst inefficiency among the shapes it impacts, with that shape's avgMs and count", () => {
  const slow = shape(1, 1, "shop.orders", 300, 2, 60000);
  const calm = shape(1, 2, "shop.orders", 20, 80, 12000);
  const body = { shapes: [calm, slow], suggestedIndexes: [suggestion(1, 1, "shop.orders", ["status", "createdAt"], [calm.id, slow.id], 1000)] };
  const found = detectSuggestedIndexes(body, CONFIG).candidates;
  assert.strictEqual(found.length, 1);
  assert.strictEqual(found[0].severity, "warn");
  assert.strictEqual(found[0].fingerprint, "suggested_index:shop.orders:status_1_createdAt_1");
  assert.deepStrictEqual([found[0].evidence.avgMs, found[0].evidence.count, found[0].evidence.inefficiencyScore], [300, 2, 60000]);
});

test("the raw enveloped answer (the API default, content and status) is incomplete, so it resolves nothing", () => {
  const result = detectSuggestedIndexes({ content: fixtureAnswer(1), status: 200 }, CONFIG);
  assert.deepStrictEqual(result, { complete: false, candidates: [] });
});

test("an answer that is not the documented shape is incomplete", () => {
  for (const body of [null, "text", [], {}, { message: "Performance Advisor is not available on this tier" }, { suggestedIndexes: {} }, { suggestedIndexes: [suggestion(1, 1, "a.b", ["c"], [], 1)] }]) {
    assert.deepStrictEqual(detectSuggestedIndexes(body, CONFIG), { complete: false, candidates: [] }, JSON.stringify(body));
  }
});

test("an empty complete answer gives no candidates", () => {
  assert.deepStrictEqual(detectSuggestedIndexes({ shapes: [], suggestedIndexes: [] }, CONFIG), { complete: true, candidates: [] });
  assert.deepStrictEqual(detectSuggestedIndexes({ suggestedIndexes: [] }, CONFIG), { complete: true, candidates: [] });
});

function several(specs) {
  const shapes = specs.map((spec, i) => shape(1, i + 1, "shop.orders", 20 + i, 5, spec.score));
  const suggestedIndexes = specs.map((spec, i) => Object.assign(suggestion(1, i + 1, spec.namespace || "shop.orders", [], [shapes[i].id], 1000), { index: spec.index }, spec.collation ? { collation: spec.collation } : {}));
  return { shapes, suggestedIndexes };
}
const fingerprints = (body) => detectSuggestedIndexes(body, CONFIG).candidates.map((c) => c.fingerprint);

test("a suggestion whose keys start a longer suggested index is no second finding: the longer one names it and takes its worst score", () => {
  const found = detectSuggestedIndexes(several([
    { index: [{ status: 1 }], score: 60000 },
    { index: [{ status: 1 }, { createdAt: -1 }], score: 12000 },
  ]), CONFIG).candidates;
  assert.deepStrictEqual(found.map((c) => [c.fingerprint, c.severity]), [["suggested_index:shop.orders:status_1_createdAt_-1", "warn"]]);
  assert.deepStrictEqual(found[0].evidence.alsoServes, ["{status:1}"]);
  assert.strictEqual(found[0].evidence.inefficiencyScore, 60000);
});

test("a fully reversed start is served too, and of two single-field suggestions that serve each other one stays", () => {
  assert.deepStrictEqual(fingerprints(several([{ index: [{ a: -1 }, { b: 1 }], score: 20000 }, { index: [{ a: 1 }, { b: -1 }, { c: 1 }], score: 20000 }])), ["suggested_index:shop.orders:a_1_b_-1_c_1"]);
  assert.deepStrictEqual(fingerprints(several([{ index: [{ a: 1 }], score: 20000 }, { index: [{ a: -1 }], score: 20000 }])), ["suggested_index:shop.orders:a_1"]);
});

test("suggestions stay apart when the start differs in field, order, one direction, collation or collection, or a key only matches itself", () => {
  const pairs = [
    [{ index: [{ b: 1 }] }, { index: [{ a: 1 }, { b: 1 }] }],
    [{ index: [{ a: 1 }, { b: -1 }] }, { index: [{ a: 1 }, { b: 1 }, { c: 1 }] }],
    [{ index: [{ a: 1 }], collation: { locale: "fr" } }, { index: [{ a: 1 }, { b: 1 }] }],
    [{ index: [{ a: 1 }], namespace: "shop.users" }, { index: [{ a: 1 }, { b: 1 }] }],
    [{ index: [{ a: 1 }] }, { index: [{ a: "hashed" }, { b: 1 }] }],
  ];
  pairs.forEach((pair) => assert.strictEqual(fingerprints(several(pair.map((spec) => Object.assign({ score: 20000 }, spec)))).length, 2, JSON.stringify(pair)));
});

test("a finding that a longer suggestion took over closes with that reason, and any other as before", () => {
  const { resolution } = detectSuggestedIndexes(several([{ index: [{ status: 1 }], score: 20000 }, { index: [{ status: 1 }, { createdAt: -1 }], score: 20000 }]), CONFIG);
  assert.deepStrictEqual(resolution({ _id: "suggested_index:shop.orders:status_1" }), { observed: "covered by the suggested index {status:1, createdAt:-1}" });
  assert.deepStrictEqual(resolution({ _id: "suggested_index:shop.orders:total_1" }), { observed: "no longer suggested" });
});
