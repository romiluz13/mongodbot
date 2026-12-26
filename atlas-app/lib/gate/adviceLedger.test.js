"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { normalizeConfig } = require("./gateCore");
const { startCheckup } = require("./expertCheckup");
const { fakeCollection } = require("./testSupport");

const DAY = 24 * 60 * 60 * 1000;
// A Monday, the day of "queries and indexes", at 06:45 local time.
const MONDAY = Date.parse("2026-11-30T04:45:00Z");

function harness() {
  const collections = {};
  ["gateState", "work", "findings", "writeApprovals", "incidents"].forEach((name) => {
    collections[name] = fakeCollection(name);
  });
  const calls = [];
  const config = normalizeConfig({ groupId: "g", clusterName: "cluster1", databaseName: "shop", expertCheckup: true, utcOffsetMinutes: 120 });
  return {
    collections,
    calls,
    async run(at) {
      await startCheckup({ collections, clock: { setTimeout, clearTimeout }, now: () => at, emitNotice: async () => {}, startRun: async (request) => { calls.push(request); return { state: "started", executionId: "e", sessionId: request.sessionId }; } }, config, at);
      return calls.length === 0 ? null : calls[calls.length - 1].payload.incident;
    },
  };
}

const checkup = (weeksAgo, summary, over) =>
  Object.assign({ _id: "work-checkup-" + weeksAgo, kind: "findings_delta", checkup: "queries", status: "succeeded", succeededAt: new Date(MONDAY - weeksAgo * 7 * DAY), result: { kind: "finding", summary } }, over || {});
const suggestion = (count, over) => Object.assign({ _id: "suggested_index:shop.orders:status_1", detector: "suggested_index", state: "open", firstSeen: new Date(MONDAY - 20 * DAY), evidence: { namespace: "shop.orders", index: [{ status: 1 }], avgMs: 900, count } }, over || {});
const declined = (over) => Object.assign({ _id: "card1", tool: "create-index", status: "rejected", decidedAt: new Date(MONDAY - 4 * DAY), arguments: { database: "shop", collection: "orders", definition: [{ keys: { status: 1 } }] } }, over || {});

const NOT_LOOKED_UP = [
  "Same-hour baseline: not looked up, because a checkup starts from no alert and no finding.",
  "Atlas events: not looked up, because a checkup starts from no alert and no finding.",
];

test("a checkup starts from what it advised on this topic before, newest first", async () => {
  const h = harness();
  h.collections.work.docs.push(checkup(2, "orders: add an index on status."), checkup(1, "- carts: drop the unused index.\n- users: project two fields."));
  const incident = await h.run(MONDAY);
  assert.deepStrictEqual(incident, {
    readAt: "2026-11-30T04:45:00.000Z",
    baseline: [],
    changes: [],
    history: [],
    said: ["On 23 Nov this checkup advised: carts: drop the unused index.", "On 23 Nov this checkup advised: users: project two fields.", "On 16 Nov this checkup advised: orders: add an index on status."],
    unread: NOT_LOOKED_UP,
  });
});

test("another topic's advice, a run that found nothing and one that could not look are left out", async () => {
  const h = harness();
  h.collections.work.docs.push(
    checkup(1, "events: cap the array.", { checkup: "schema" }),
    checkup(2, "No improvement needed."),
    checkup(3, "Atlas could not be read.", { result: { kind: "unavailable", summary: "Atlas could not be read." } })
  );
  const incident = await h.run(MONDAY);
  assert.deepStrictEqual([incident.history, incident.unread], [[], NOT_LOOKED_UP]);
});

async function afterDeclining(countNow, over) {
  const h = harness();
  h.collections.findings.docs.push(suggestion(40));
  h.collections.writeApprovals.docs.push(declined());
  // Friday's review has no topic, and it is the first one after the owner declined.
  assert.strictEqual(await h.run(MONDAY - 3 * DAY), null);
  Object.assign(h.collections.findings.docs[0], over);
  h.collections.findings.docs[0].evidence.count = countNow;
  return (await h.run(MONDAY)).history;
}

test("a declined card comes with what was first measured after it and what is measured now, each with its day, and only a doubling is worth raising", async () => {
  const told = "On 26 Nov the owner declined create-index on shop.orders. The slow query time behind it was 36 s on 27 Nov and is ";
  assert.deepStrictEqual(await afterDeclining(80), [told + "72 s now, so it can be worth raising again."]);
  assert.deepStrictEqual(await afterDeclining(79), [told + "71 s now, less than double."]);
  assert.deepStrictEqual(await afterDeclining(80, { state: "resolved" }), ["On 26 Nov the owner declined create-index on shop.orders. Atlas no longer suggests it."]);
});

test("a basis measured only today is compared with nothing", async () => {
  const h = harness();
  h.collections.findings.docs.push(suggestion(400));
  h.collections.writeApprovals.docs.push(declined());
  assert.deepStrictEqual((await h.run(MONDAY)).history, ["On 26 Nov the owner declined create-index on shop.orders."]);
});

test("a declined card with no measured basis is told without a comparison, and one the owner approved is not told as declined", async () => {
  const h = harness();
  h.collections.findings.docs.push(suggestion(400, { evidence: { namespace: "shop.orders", index: [{ status: 1 }, { at: 1 }], avgMs: 900, count: 400 } }));
  h.collections.writeApprovals.docs.push(declined(), declined({ _id: "card2", status: "executed" }), declined({ _id: "card3", tool: "drop-index", arguments: { database: "shop", collection: "carts", indexName: "x" }, decidedAt: new Date(MONDAY - 5 * DAY) }));
  const incident = await h.run(MONDAY);
  assert.deepStrictEqual(incident.history, ["On 26 Nov the owner declined create-index on shop.orders.", "On 25 Nov the owner declined drop-index on shop.carts."]);
});

test("a ledger that cannot be read is named, and the checkup starts all the same", async () => {
  const h = harness();
  h.collections.writeApprovals.find = () => {
    throw new Error("unreadable");
  };
  const incident = await h.run(MONDAY);
  assert.deepStrictEqual([incident.history, incident.unread], [[], [...NOT_LOOKED_UP, "Earlier times: not read (the answer could not be used)."]]);
});

const decidedAgo = (n, over) => declined(Object.assign({ _id: "card" + n, tool: "drop-index", decidedAt: new Date(MONDAY - n * DAY), arguments: { database: "shop", collection: "c" + n, indexName: "x" } }, over));

test("every declined card is told however much was advised, joined when they are more than the lines", async () => {
  const h = harness();
  h.collections.work.docs.push(checkup(1, "a: one.\nb: two.\nc: three."), checkup(2, "d: four.\ne: five.\nf: six."));
  h.collections.writeApprovals.docs.push(...[1, 2, 3, 4].map((n) => decidedAgo(n)));
  const few = await h.run(MONDAY);
  assert.deepStrictEqual(few.history, [1, 2, 3, 4].map((n) => "On " + (30 - n) + " Nov the owner declined drop-index on shop.c" + n + "."));
  assert.strictEqual(few.said.length, 6);
  const many = harness();
  many.collections.findings.docs.push(suggestion(80));
  many.collections.incidents.docs.push({ _id: "declined:card12", basisMs: 36000, at: new Date(MONDAY - 3 * DAY) });
  many.collections.writeApprovals.docs.push(...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((n) => decidedAgo(n)), declined({ _id: "card12", decidedAt: new Date(MONDAY - 12 * DAY) }));
  const { history } = await many.run(MONDAY);
  assert.deepStrictEqual(history, [
    "On 18 Nov the owner declined create-index on shop.orders. The slow query time behind it was 36 s on 27 Nov and is 72 s now, so it can be worth raising again.",
    "The owner also declined: drop-index on shop.c1 (29 Nov), drop-index on shop.c2 (28 Nov), drop-index on shop.c3 (27 Nov), drop-index on shop.c4 (26 Nov), drop-index on shop.c5 (25 Nov), drop-index on shop.c6 (24 Nov).",
    "The owner also declined: drop-index on shop.c7 (23 Nov), drop-index on shop.c8 (22 Nov), drop-index on shop.c9 (21 Nov), drop-index on shop.c10 (20 Nov), drop-index on shop.c11 (19 Nov).",
  ]);
});

test("cards with names too long for the lines are counted, not dropped in silence", async () => {
  const h = harness();
  for (let n = 1; n <= 20; n++) h.collections.writeApprovals.docs.push(decidedAgo(n, { arguments: { database: "shop", collection: "c".repeat(200) + n, indexName: "x" } }));
  const { history } = await h.run(MONDAY);
  assert.strictEqual(history.length, 8);
  assert.ok(history.every((line) => line.length <= 240));
  const named = history.slice(0, 7).reduce((sum, line) => sum + line.split("drop-index on").length - 1, 0);
  assert.strictEqual(history[7], "And " + (20 - named) + " more declined cards, not listed here.");
});

test("advice is masked before it is cut, so a value whose quote closes beyond the cut is not kept", async () => {
  const h = harness();
  const head = "orders: index the scan ";
  h.collections.work.docs.push(checkup(1, head + "x".repeat(150) + ' for "Casey Doe ' + "y".repeat(120) + '" soon'));
  const { said } = await h.run(MONDAY);
  assert.strictEqual(said.length, 1);
  assert.ok(said[0].endsWith(" for <value> soon"), said[0]);
});
