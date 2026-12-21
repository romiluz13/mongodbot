"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { normalizeConfig } = require("./gateCore");
const { startFixRun, fixStateOf } = require("./fixCards");
const { clone, fakeCollection } = require("./testSupport");

const EARLY = Date.parse("2026-11-27T04:45:00Z");
const DAY = 24 * 60 * 60 * 1000;

function suggested(name, overrides) {
  return Object.assign(
    {
      _id: "suggested_index:shop." + name + ":a_1_b_-1",
      detector: "suggested_index",
      severity: "info",
      state: "open",
      firstSeen: new Date(EARLY - DAY),
      lastToldAt: null,
      toldCount: 0,
      tellPending: false,
      title: "Slow query on shop." + name,
      evidence: { namespace: "shop." + name, index: [{ a: 1 }, { b: -1 }], inefficiencyScore: 20000 },
    },
    overrides
  );
}

function card(name, status, overrides) {
  return Object.assign(
    { _id: "w-" + name, tool: "create-index", status, arguments: { database: "shop", collection: name, definition: [{ keys: { a: 1, b: -1 } }] }, expectedEffect: "Builds {a:1, b:-1}.", proposedAt: new Date(EARLY - DAY / 2) },
    overrides
  );
}

function harness(options) {
  const opts = options || {};
  const clock = { t: EARLY };
  const collections = {
    findings: fakeCollection("findings"),
    gateState: fakeCollection("gateState"),
    work: fakeCollection("work"),
    pingRecord: fakeCollection("pingRecord"),
    writeApprovals: fakeCollection("write_approvals"),
    localRequests: fakeCollection("local_requests"),
  };
  collections.localRequests.docs.push({ _id: "runner", chatPage: opts.chatPage !== false });
  const calls = [];
  const notices = [];
  const config = normalizeConfig(Object.assign({ groupId: "g", clusterName: "cluster1", prepareFixCards: true, quietHours: { start: "22:00", end: "07:00" }, utcOffsetMinutes: 120 }, opts.config));
  const deps = {
    collections,
    now: () => clock.t,
    localRunner: true,
    emitNotice: async (notice) => notices.push(clone(notice)),
    startRun: async (request) => {
      calls.push(clone(request));
      return opts.outcome || { state: "started", executionId: "e1", sessionId: request.sessionId };
    },
  };
  return {
    clock,
    collections,
    calls,
    notices,
    run: () => startFixRun(deps, config, clock.t),
    finding: (name) => collections.findings.docs.find((doc) => doc.evidence.namespace === "shop." + name),
  };
}

test("an info suggested index starts one scheduled run that may prepare its card, before quiet hours end, and is counted as told", async () => {
  const h = harness();
  h.collections.findings.docs.push(suggested("orders"));
  const result = await h.run();
  assert.strictEqual(result.outcome, "started");
  assert.strictEqual(h.calls.length, 1);
  assert.strictEqual(h.calls[0].workId, "work-fixes-2026-11-27");
  assert.strictEqual(h.calls[0].userId, "watch");
  assert.strictEqual(h.calls[0].payload.kind, "fix_cards");
  assert.deepStrictEqual(h.calls[0].payload.findings.map((finding) => finding.id), [h.finding("orders")._id]);
  assert.strictEqual(h.collections.work.docs[0].kind, "findings_delta");
  assert.strictEqual(h.finding("orders").toldCount, 1);
  assert.strictEqual(h.finding("orders").fixRun.workId, "work-fixes-2026-11-27");
});

test("one run a day, for at most three findings, the least efficient query first", async () => {
  const h = harness();
  ["a", "b", "c", "d", "e"].forEach((name, i) => h.collections.findings.docs.push(suggested(name, { evidence: { namespace: "shop." + name, index: [{ a: 1 }, { b: -1 }], inefficiencyScore: 10000 + i } })));
  await h.run();
  assert.deepStrictEqual(h.calls[0].payload.findings.map((finding) => finding.evidence.namespace), ["shop.e", "shop.d", "shop.c"]);
  assert.strictEqual(await h.run(), null);
  assert.strictEqual(h.calls.length, 1);
  h.collections.work.docs[0].status = "succeeded";
  h.clock.t += DAY;
  await h.run();
  assert.deepStrictEqual(h.calls[1].payload.findings.map((finding) => finding.evidence.namespace), ["shop.b", "shop.a"], "a finding a finished run looked at is not asked about again");
});

for (const status of ["proposed", "reviewing", "awaiting_approval", "review_failed", "rejected", "executing", "executed"]) {
  test("a finding whose card is " + status + " gets no second card, whoever asked for the first", async () => {
    const h = harness();
    h.collections.findings.docs.push(suggested("orders"));
    h.collections.writeApprovals.docs.push(card("orders", status));
    assert.strictEqual(await h.run(), null);
    assert.strictEqual(h.calls.length, 0);
  });
}

test("a card for other keys, or for the same keys in another order or collection, does not count", async () => {
  const h = harness();
  h.collections.findings.docs.push(suggested("orders"));
  h.collections.writeApprovals.docs.push(card("orders", "rejected", { arguments: { database: "shop", collection: "orders", definition: [{ keys: { b: -1, a: 1 } }] } }), card("users", "rejected"));
  assert.strictEqual((await h.run()).outcome, "started");
});

test("a run never asks for more cards than may still wait for the owner", async () => {
  const h = harness();
  ["a", "b", "c"].forEach((name) => h.collections.findings.docs.push(suggested(name)));
  ["u", "v", "w", "x"].forEach((name) => h.collections.writeApprovals.docs.push(card(name, "awaiting_approval")));
  await h.run();
  assert.strictEqual(h.calls[0].payload.findings.length, 1);
});

test("nothing starts with the setting off, with no chat page to approve on, or for a finding the owner set aside", async () => {
  for (const [options, over] of [[{ config: { prepareFixCards: undefined } }, {}], [{ config: { prepareFixCards: "yes" } }, {}], [{ chatPage: false }, {}], [{}, { state: "acknowledged" }], [{}, { state: "snoozed" }], [{}, { state: "resolved" }]]) {
    const h = harness(options);
    h.collections.findings.docs.push(suggested("orders", over));
    assert.strictEqual(await h.run(), null);
    assert.strictEqual(h.calls.length, 0);
  }
});

test("a run that failed is tried again on later days, three times in all", async () => {
  const h = harness();
  h.collections.findings.docs.push(suggested("orders"));
  for (let day = 0; day < 5; day++) {
    await h.run();
    h.collections.work.docs.forEach((row) => (row.status = "failed"));
    h.clock.t += DAY;
  }
  assert.strictEqual(h.calls.length, 3);
});

test("a run that could not start leaves the finding untold, and the owner is told why once", async () => {
  const h = harness({ outcome: { state: "not_admitted", reason: "connect_failed" } });
  h.collections.findings.docs.push(suggested("orders"));
  await h.run();
  assert.strictEqual(h.finding("orders").toldCount, 0);
  assert.strictEqual(h.finding("orders").fixRun, undefined);
  assert.strictEqual(h.notices.length, 1);
  assert.match(h.notices[0].text, /could not start the run that prepares fix cards: MongoDBot could not connect to Agent Engine/);
  const spent = harness({ config: { dailyBudget: 0 } });
  spent.collections.findings.docs.push(suggested("orders"));
  await spent.run();
  assert.match(spent.notices[0].text, /did not prepare fix cards: today's daily limit of 0 agent runs is used up/);
});

test("the state of a finding's fix follows its card first, then the run that was to prepare it", () => {
  const finding = suggested("orders");
  const ran = Object.assign({}, finding, { fixRun: { workId: "work-1", at: new Date(EARLY), attempts: 1 } });
  const state = (subject, cards, row) => fixStateOf(subject, cards, row, EARLY + 60000).kind;
  assert.strictEqual(state(finding, [], null), "available");
  assert.strictEqual(state(finding, [card("orders", "awaiting_approval")], null), "ready");
  assert.strictEqual(state(finding, [card("orders", "reviewing")], null), "checking");
  assert.strictEqual(state(finding, [card("orders", "review_failed")], null), "unchecked");
  assert.strictEqual(state(finding, [card("orders", "refused")], null), "refused");
  assert.strictEqual(state(finding, [card("orders", "rejected")], null), "decided");
  assert.strictEqual(state(finding, [card("orders", "executed", { proposedAt: new Date(EARLY - 9 * DAY) })], null), "available", "an index built for an earlier episode did not fix this one");
  assert.strictEqual(state(ran, [], { status: "invoked" }), "preparing");
  assert.strictEqual(fixStateOf(ran, [], { status: "invoked" }, EARLY + 2 * 60 * 60 * 1000).kind, "failed");
  assert.strictEqual(state(ran, [], { status: "failed" }), "failed");
  assert.strictEqual(state(ran, [], { status: "succeeded" }), "considered");
  assert.strictEqual(state(ran, [card("orders", "awaiting_approval", { arguments: { database: "shop", collection: "orders", definition: [{ keys: { a: 1, b: -1, c: 1 } }] }, askedIn: { kind: "fix_cards", workId: "work-1" } })], { status: "succeeded" }), "ready", "the run may widen the suggested index");
});

test("a card its run made for another suggestion on the same collection is not this finding's card", () => {
  const ran = { fixRun: { workId: "work-1", at: new Date(EARLY), attempts: 1 } };
  const made = suggested("orders", ran);
  const skipped = suggested("orders", Object.assign({ _id: "suggested_index:shop.orders:c_1", evidence: { namespace: "shop.orders", index: [{ c: 1 }], inefficiencyScore: 9000 } }, ran));
  const run = { status: "succeeded", payload: { findings: [made, skipped].map((finding) => ({ id: finding._id, evidence: finding.evidence })) } };
  for (const status of ["awaiting_approval", "executed"]) {
    const cards = [card("orders", status, { askedIn: { kind: "fix_cards", workId: "work-1" } })];
    assert.strictEqual(fixStateOf(made, cards, run, EARLY + 60000).card, cards[0]);
    assert.deepStrictEqual(fixStateOf(skipped, cards, run, EARLY + 60000), { kind: "considered" });
  }
});
