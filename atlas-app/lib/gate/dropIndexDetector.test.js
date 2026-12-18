"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { detectDropIndexes, describeDropIndexResolution } = require("./dropIndexDetector");

const MB = 1024 * 1024;
const CONFIG = { dropIndexWarnBytes: 100 * MB };

// The documented DropIndexSuggestionsResponse: unusedIndexes, redundantIndexes, hiddenIndexes, each entry with namespace, name, index keys, sizeBytes, accessCount, since.
const RESPONSE = {
  hiddenIndexes: [
    { accessCount: 0, index: [{ status: 1 }], name: "status_1", namespace: "shop.orders", since: "2026-09-01T00:00:00Z", sizeBytes: 5 * MB },
  ],
  message: "",
  redundantIndexes: [
    { accessCount: 12, index: [{ customerId: 1 }], name: "customerId_1", namespace: "shop.orders", since: "2026-11-20T08:00:00Z", sizeBytes: 40 * MB },
  ],
  unusedIndexes: [
    { accessCount: 0, index: [{ body: "text" }], name: "body_text", namespace: "forum.posts", since: "2026-10-01T00:00:00Z", sizeBytes: 841 * MB },
  ],
};

test("a documented response yields one candidate per index with fingerprint, kind, size, access count and since", () => {
  const run = detectDropIndexes(RESPONSE, CONFIG);
  assert.strictEqual(run.complete, true);
  const byId = {};
  run.candidates.forEach((c) => {
    byId[c.fingerprint] = c;
  });
  assert.deepStrictEqual(Object.keys(byId).sort(), [
    "drop_index:forum.posts:body_text",
    "drop_index:shop.orders:customerId_1",
    "drop_index:shop.orders:status_1",
  ]);
  assert.deepStrictEqual(byId["drop_index:forum.posts:body_text"].evidence, {
    sizeBytes: 841 * MB,
    accessCount: 0,
    since: "2026-10-01T00:00:00Z",
    kind: "unused",
  });
  assert.strictEqual(byId["drop_index:shop.orders:customerId_1"].evidence.kind, "redundant");
  assert.strictEqual(byId["drop_index:shop.orders:status_1"].evidence.kind, "hidden");
  assert.strictEqual(byId["drop_index:forum.posts:body_text"].title, "Unused index body_text on forum.posts: 841.0 MiB, 0 uses since 2026-10-01");
});

test("severity is warn at or above the configured size and info below it", () => {
  const run = detectDropIndexes(RESPONSE, CONFIG);
  const severities = {};
  run.candidates.forEach((c) => {
    severities[c.fingerprint] = c.severity;
  });
  assert.strictEqual(severities["drop_index:forum.posts:body_text"], "warn");
  assert.strictEqual(severities["drop_index:shop.orders:customerId_1"], "info");

  const exact = detectDropIndexes({ unusedIndexes: [{ namespace: "a.b", name: "i", sizeBytes: 100 * MB, accessCount: 0 }] }, CONFIG);
  assert.strictEqual(exact.candidates[0].severity, "warn");
  const lowered = detectDropIndexes(RESPONSE, { dropIndexWarnBytes: 1 * MB });
  assert.ok(lowered.candidates.every((c) => c.severity === "warn"));
});

test("empty lists are a complete answer with no candidates", () => {
  const run = detectDropIndexes({ unusedIndexes: [], redundantIndexes: [], hiddenIndexes: [] }, CONFIG);
  assert.deepStrictEqual(run, { complete: true, candidates: [] });
});

test("an answer that holds none of the three lists is incomplete, so nothing resolves on it", () => {
  [{}, { message: "Performance Advisor is not available on this tier" }, { content: { unusedIndexes: [] } }, null, "text", []].forEach((body) => {
    assert.deepStrictEqual(detectDropIndexes(body, CONFIG), { complete: false, candidates: [] });
  });
});

test("an index in two lists is one candidate, kept as unused before redundant before hidden", () => {
  const both = {
    unusedIndexes: [],
    redundantIndexes: [{ namespace: "a.b", name: "i", sizeBytes: MB, accessCount: 3 }],
    hiddenIndexes: [{ namespace: "a.b", name: "i", sizeBytes: MB, accessCount: 0 }],
  };
  const run = detectDropIndexes(both, CONFIG);
  assert.strictEqual(run.candidates.length, 1);
  assert.strictEqual(run.candidates[0].evidence.kind, "redundant");
});

test("an entry without a namespace or name is skipped, and a missing size counts as zero", () => {
  const run = detectDropIndexes(
    { unusedIndexes: [{ name: "x" }, { namespace: "a.b" }, { namespace: "a.b", name: "nosize" }], redundantIndexes: [], hiddenIndexes: [] },
    CONFIG
  );
  assert.deepStrictEqual(run.candidates.map((c) => c.fingerprint), ["drop_index:a.b:nosize"]);
  assert.strictEqual(run.candidates[0].evidence.sizeBytes, 0);
  assert.strictEqual(run.candidates[0].severity, "info");
});

// Atlas docs, Performance Advisor drop index recommendations: an index leaves the lists when dropped, used again, after a restart or stats reset, when unhidden, or when its collection leaves the top 20 most active.
// Absence from the list therefore proves no space was freed, and the resolution must not say so.
test("the resolution of an index that left the list says it is no longer suggested and keeps the last seen size under a name that does not say freed", () => {
  const resolution = describeDropIndexResolution({ evidence: { sizeBytes: 841019392 } });
  assert.deepStrictEqual(resolution, { observed: "no longer suggested by Performance Advisor", lastSeenSizeBytes: 841019392 });
  assert.doesNotMatch(JSON.stringify(resolution), /freed/i);
});

test("a title prints sizes in binary units with their right labels, and a small non-zero size never reads as 0 MB", () => {
  const body = (sizeBytes) => ({ unusedIndexes: [{ namespace: "a.b", name: "i", sizeBytes, accessCount: 0, since: "2026-10-01T00:00:00Z" }], redundantIndexes: [], hiddenIndexes: [] });
  const titleFor = (sizeBytes) => detectDropIndexes(body(sizeBytes), CONFIG).candidates[0].title;
  assert.match(titleFor(36864), /: 36 KiB,/);
  assert.match(titleFor(841019392), /: 802\.1 MiB,/);
  assert.match(titleFor(5 * 1024 * 1024 * 1024), /: 5\.0 GiB,/);
  assert.match(titleFor(300), /: 300 B,/);
  assert.doesNotMatch(titleFor(36864), /MB|0 MiB/);
});

test("a live-like enveloped answer (envelope=true is the API default) is incomplete: the detector never unwraps content", () => {
  const enveloped = { content: RESPONSE, status: 200 };
  assert.deepStrictEqual(detectDropIndexes(enveloped, CONFIG), { complete: false, candidates: [] });
});
