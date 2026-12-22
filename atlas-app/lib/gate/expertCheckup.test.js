"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { normalizeConfig } = require("./gateCore");
const { startCheckup, readCheckup } = require("./expertCheckup");
const { clone, fakeCollection } = require("./testSupport");

const DAY = 24 * 60 * 60 * 1000;
// 2026-11-29 is a Sunday; 04:45Z is 06:45 local.
const SUNDAY = Date.parse("2026-11-29T04:45:00Z");

function harness(options) {
  const opts = options || {};
  const clock = { t: opts.at || SUNDAY };
  const collections = { gateState: fakeCollection("gateState"), work: fakeCollection("work") };
  const calls = [];
  const notices = [];
  const config = normalizeConfig(Object.assign({ groupId: "g", clusterName: "cluster1", databaseName: "shop", expertCheckup: true, dailyBudget: 3, utcOffsetMinutes: 120 }, opts.config));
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
  return { clock, collections, calls, notices, run: () => startCheckup(deps, config, clock.t), read: (since) => readCheckup(collections, since) };
}

test("each day from Sunday to Wednesday has its topic, and the rest of the week has none", async () => {
  const topics = [];
  for (let day = 0; day < 7; day++) {
    const h = harness({ at: SUNDAY + day * DAY });
    await h.run();
    topics.push(h.calls.length === 0 ? null : h.calls[0].payload.topic);
    if (h.calls.length > 0) assert.strictEqual(h.calls[0].payload.kind, "expert_checkup");
  }
  assert.deepStrictEqual(topics, ["schema", "queries", "search", "connections", null, null, null]);
});

test("it starts one run a day, as its own user, naming the topic, the cluster and the database", async () => {
  const h = harness();
  assert.strictEqual((await h.run()).outcome, "started");
  assert.strictEqual(await h.run(), null);
  assert.strictEqual(h.calls.length, 1);
  assert.strictEqual(h.calls[0].userId, "watch");
  assert.match(h.calls[0].message, /schema design.*cluster1.*shop/);
  assert.strictEqual(h.collections.work.docs[0].checkup, "schema");
  assert.strictEqual(h.collections.work.docs[0].status, "invoked");
});

test("it is off unless setup turned it on with true", async () => {
  for (const expertCheckup of [undefined, false, "yes"]) {
    const h = harness({ config: { expertCheckup } });
    assert.strictEqual(await h.run(), null);
    assert.strictEqual(h.calls.length, 0);
  }
});

test("it never takes the day's last run, which an alert may need, and says nothing of it", async () => {
  const h = harness();
  h.collections.gateState.docs.push({ _id: "budget:2026-11-29", used: 2 });
  assert.strictEqual(await h.run(), null);
  assert.deepStrictEqual([h.calls.length, h.notices.length, h.collections.work.docs.length], [0, 0, 0]);
});

test("a run that could not start is told, with words of its own", async () => {
  const h = harness({ outcome: { state: "not_admitted", reason: "connect_failed" } });
  await h.run();
  assert.strictEqual(h.notices.length, 1);
  assert.match(h.notices[0].text, /could not start this week's checkup of schema design/);
});

const row = (over) => Object.assign({ _id: "work-checkup-1", kind: "findings_delta", checkup: "schema", status: "succeeded", succeededAt: new Date(SUNDAY), result: { kind: "finding", summary: "orders: cap the events array, 9 KB on average.\n\n- users: drop the duplicate address.\nthree\nfour" } }, over);

test("the brief gets at most three improvements, one a line, only from a run since the last brief", async () => {
  const h = harness();
  h.collections.work.docs.push(row());
  assert.deepStrictEqual(await h.read(SUNDAY - DAY), { id: "work-checkup-1", name: "schema design", lines: ["orders: cap the events array, 9 KB on average.", "users: drop the duplicate address.", "three"] });
  assert.strictEqual(await h.read(SUNDAY + 1), null);
});

test("a checkup that found nothing, could not look or has no result is silent in the brief", async () => {
  for (const over of [{ result: { kind: "finding", summary: "No improvement needed." } }, { result: { kind: "unavailable", summary: "Could not read." } }, { status: "failed", result: null }]) {
    const h = harness();
    h.collections.work.docs.push(row(over));
    assert.strictEqual(await h.read(SUNDAY - DAY), null);
  }
});
