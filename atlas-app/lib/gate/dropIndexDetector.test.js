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
    lastUsed: "2026-10-01T00:00:00Z",
    kind: "unused",
    index: [{ body: "text" }],
    usage: "0 uses since restart, nodes not named, TTL deletes left out: not proof.",
    coverage: "Not read: Atlas does not say whether another index starts with the same keys, or whether this one is unique or TTL. Read its options with $indexStats before any advice to drop it.",
    hideFirst: "Hide it before dropping it: queries stop using it, writes keep it up to date, and the same command with hidden: false brings it back at once. A unique or TTL index still enforces its rule while hidden, so hiding does not show what a drop would end. No MongoDB MCP tool can hide an index, so the owner runs the command, and its usage count starts again.",
    hideCommand: 'db.getSiblingDB("forum").runCommand({collMod: "posts", index: {name: "body_text", hidden: true}})',
  });
  assert.strictEqual(byId["drop_index:shop.orders:customerId_1"].evidence.kind, "redundant");
  assert.strictEqual(byId["drop_index:shop.orders:status_1"].evidence.kind, "hidden");
  assert.strictEqual(byId["drop_index:forum.posts:body_text"].title, "Unused index body_text on forum.posts: 841.0 MiB, 0 uses counted since the last restart. Fix: hide it first, because a low count is not proof that nothing needs it.");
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

// Atlas Administration API v2, DropIndexSuggestionsIndex: accessCount is "Usage count (since last restart) of index" and since is "Date of most recent usage of index".
test("the date Atlas gives is the last use, never the start of the count, and is left out beside a count of zero", () => {
  const titles = detectDropIndexes(RESPONSE, CONFIG).candidates.map((c) => c.title);
  assert.strictEqual(titles[1], "Redundant index customerId_1 on shop.orders: 40.0 MiB, 12 uses counted since the last restart, last used 2026-11-20. Fix: hide it first, because Atlas does not name the index that covers it.");
  assert.doesNotMatch(titles[0], /2026/);
  const one = detectDropIndexes({ unusedIndexes: [{ namespace: "a.b", name: "i", sizeBytes: MB, accessCount: 1, since: "2026-12-01T00:00:00Z" }] }, CONFIG).candidates[0].title;
  assert.match(one, /, 1 use counted since the last restart, last used 2026-12-01\./);
});

test("an index with no count given is not said to have zero uses", () => {
  const { title, evidence } = detectDropIndexes({ unusedIndexes: [{ namespace: "a.b", name: "i", sizeBytes: MB }] }, CONFIG).candidates[0];
  assert.match(title, /: 1\.0 MiB, uses not given\. Fix:/);
  assert.match(evidence.usage, /^Atlas gave no usage count\./);
});

test("a redundant index is said to be covered on Atlas's word, with the hint() risk; a hidden one is not told to be hidden", () => {
  const [, redundant, hidden] = detectDropIndexes(RESPONSE, CONFIG).candidates;
  assert.strictEqual(redundant.evidence.coverage, "Atlas does not name it. Find it in $indexStats: it starts with the same keys and is not partial, sparse, hidden, TTL or collated.");
  assert.strictEqual(hidden.title, "Hidden index status_1 on shop.orders: 5.0 MiB, already hidden, so no query uses it. Fix: check that it is not unique or TTL, which it still enforces, before dropping it.");
  assert.strictEqual(hidden.evidence.hideFirst, "Queries cannot use it, and unhiding brings it back at once. A unique or TTL index still enforces its rule while hidden, so check for that first. Drop it once the longest gap between your rarest jobs has passed without trouble.");
  assert.strictEqual(hidden.evidence.usage, "No query can use a hidden index, so its usage count says nothing.");
  assert.strictEqual(hidden.evidence.hideCommand, undefined);
});

// The incident file shows a run the first evidence fields that fit in 400 characters, each whole (packages/mongodbot-agent/src/incidentFile.ts).
function shownFields(evidence) {
  let room = 400;
  return Object.keys(evidence).filter((name) => {
    const field = name + " " + (typeof evidence[name] === "string" ? evidence[name] : JSON.stringify(evidence[name]));
    if (field.length > room) return false;
    room -= field.length + 2;
    return true;
  });
}

test("a run is shown the command that hides the index, what was not read, and the usage", () => {
  const [unused, redundant, hidden] = detectDropIndexes(RESPONSE, CONFIG).candidates.map((row) => row.evidence);
  assert.deepStrictEqual(Object.keys(unused).slice(0, 5), ["kind", "hideCommand", "coverage", "usage", "hideFirst"]);
  assert.deepStrictEqual(shownFields(unused).slice(0, 4), ["kind", "hideCommand", "coverage", "usage"]);
  assert.deepStrictEqual(shownFields(redundant).slice(0, 4), ["kind", "hideCommand", "hint", "coverage"]);
  assert.deepStrictEqual(shownFields(hidden).slice(0, 3), ["kind", "coverage", "usage"], "trap: a hidden index has no command to hide it");
});

test("trap: a long index name does not push out the warning that the index may be unique or TTL", () => {
  const long = { namespace: "warehouse.shipment_events", name: "organisationId_1_customerId_1_createdAt_-1", index: [{ organisationId: 1 }], sizeBytes: MB, accessCount: 0 };
  const shown = shownFields(detectDropIndexes({ unusedIndexes: [long] }, CONFIG).candidates[0].evidence);
  assert.deepStrictEqual(shown.slice(0, 3), ["kind", "hideCommand", "coverage"]);
});

test("trap: the shorter sentences keep every limit", () => {
  const [unused, redundant, hidden] = detectDropIndexes(RESPONSE, CONFIG).candidates.map((row) => row.evidence);
  [/nodes not named/, /TTL deletes left out/, /not proof/].forEach((limit) => assert.match(unused.usage, limit));
  [/^Not read/, /unique or TTL/, /starts with the same keys/, /\$indexStats/].forEach((limit) => assert.match(unused.coverage, limit));
  [/does not name/, /\$indexStats/, /same keys/, /partial, sparse, hidden, TTL or collated/].forEach((limit) => assert.match(redundant.coverage, limit));
  assert.strictEqual(redundant.hint, "A query that names this index with hint() fails once it is hidden or dropped.");
  assert.strictEqual(unused.hint, undefined);
  [/unique or TTL index still enforces/, /does not show what a drop would end/, /hidden: false/, /No MongoDB MCP tool/, /the owner runs/, /usage count/].forEach((limit) => assert.match(unused.hideFirst, limit));
  [/unhiding brings it back/, /unique or TTL index still enforces/, /longest gap between your rarest jobs/].forEach((limit) => assert.match(hidden.hideFirst, limit));
});
