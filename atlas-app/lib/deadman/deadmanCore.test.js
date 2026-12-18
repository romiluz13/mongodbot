"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { runDeadman } = require("./deadmanCore");
const { fakeCollection } = require("./testSupport");

const T0 = Date.parse("2026-11-21T10:00:00Z");
const MIN = 60 * 1000;
const ZONE = { timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" };

function harness(options) {
  const clock = { t: T0 };
  const collections = { ticks: fakeCollection("ticks"), gateState: fakeCollection("gateState") };
  const sent = [];
  const env = { sendFails: false, failWrite: null, failCall: null, calls: 0 };
  const attempts = [];
  const realUpdate = collections.gateState.updateOne;
  collections.gateState.updateOne = async function (filter, update, options) {
    if (env.failWrite && env.failWrite(update)) throw new Error("gateState write failed");
    return realUpdate.call(this, filter, update, options);
  };
  const deps = {
    collections,
    ...(options && options.utcOffsetMinutes !== undefined ? { utcOffsetMinutes: options.utcOffsetMinutes } : ZONE),
    now: () => clock.t,
    async send(text) {
      env.calls += 1;
      attempts.push(text);
      if (env.failCall === env.calls) throw new Error("Telegram sendMessage failed: Too Many Requests");
      if (env.sendFails) throw new Error("Telegram sendMessage failed: Bad Request: chat not found");
      sent.push(text);
    },
  };
  return {
    clock,
    collections,
    sent,
    attempts,
    env,
    tickAt(ms) {
      return collections.ticks.insertOne({ at: new Date(ms), cause: "no_change" });
    },
    run() {
      return runDeadman(deps);
    },
  };
}

test("fresh ticks stay silent", async () => {
  const h = harness();
  await h.tickAt(T0 - 5 * MIN);
  const result = await h.run();
  assert.strictEqual(result.cause, "fresh");
  assert.deepStrictEqual(h.sent, []);
});

test("stale ticks send one message that says only that ticks stopped", async () => {
  const h = harness();
  await h.tickAt(T0 - 45 * MIN);
  const result = await h.run();
  assert.strictEqual(result.cause, "outage_notified");
  assert.deepStrictEqual(h.sent, [
    "MongoDBot: gate ticks have stopped. The newest tick was recorded at 2026-11-21 11:15 Israel time (45 minutes ago). " +
      "Nothing else is known: this check reads only the tick record.",
  ]);
});

test("the outage message never claims that runs or deliveries failed", async () => {
  const h = harness();
  await h.tickAt(T0 - 45 * MIN);
  await h.run();
  assert.doesNotMatch(h.sent[0], /fail|error|lost|broken|down|crash|undeliver/i);
  assert.match(h.sent[0], /ticks have stopped/);
});

test("still stale an hour later sends no second message", async () => {
  const h = harness();
  await h.tickAt(T0 - 45 * MIN);
  await h.run();
  h.clock.t = T0 + 60 * MIN;
  const second = await h.run();
  h.clock.t = T0 + 120 * MIN;
  const third = await h.run();
  assert.strictEqual(second.cause, "still_stale");
  assert.strictEqual(third.cause, "still_stale");
  assert.strictEqual(h.sent.length, 1);
});

test("a tick exactly 15 minutes old is still fresh; one millisecond more is stale", async () => {
  const h = harness();
  await h.tickAt(T0 - 15 * MIN);
  assert.strictEqual((await h.run()).cause, "fresh");
  h.clock.t = T0 + 1;
  assert.strictEqual((await h.run()).cause, "outage_notified");
});

test("when ticks resume, one recovery message is sent and then silence", async () => {
  const h = harness();
  await h.tickAt(T0 - 45 * MIN);
  await h.run();
  h.clock.t = T0 + 60 * MIN;
  await h.tickAt(T0 + 58 * MIN);
  const recovered = await h.run();
  assert.strictEqual(recovered.cause, "recovered");
  assert.strictEqual(h.sent.length, 2);
  assert.strictEqual(h.sent[1], "MongoDBot: gate ticks have resumed. The newest tick was recorded at 2026-11-21 12:58 Israel time.");
  h.clock.t = T0 + 120 * MIN;
  await h.tickAt(T0 + 118 * MIN);
  assert.strictEqual((await h.run()).cause, "fresh");
  assert.strictEqual(h.sent.length, 2);
});

test("a second outage after a recovery sends a new message", async () => {
  const h = harness();
  await h.tickAt(T0 - 45 * MIN);
  await h.run();
  h.clock.t = T0 + 60 * MIN;
  await h.tickAt(T0 + 58 * MIN);
  await h.run();
  h.clock.t = T0 + 180 * MIN;
  const again = await h.run();
  assert.strictEqual(again.cause, "outage_notified");
  assert.strictEqual(h.sent.length, 3);
  assert.match(h.sent[2], /ticks have stopped/);
});

test("the recovery message does not claim that runs or deliveries are fine", async () => {
  const h = harness();
  await h.tickAt(T0 - 45 * MIN);
  await h.run();
  h.clock.t = T0 + 60 * MIN;
  await h.tickAt(T0 + 58 * MIN);
  await h.run();
  assert.doesNotMatch(h.sent[1], /fail|error|recover|fixed|healthy|working|all clear|ok\b/i);
});

test("when no tick has ever been recorded, that is reported once", async () => {
  const h = harness();
  const first = await h.run();
  h.clock.t = T0 + 60 * MIN;
  const second = await h.run();
  assert.strictEqual(first.cause, "outage_notified");
  assert.strictEqual(second.cause, "still_stale");
  assert.deepStrictEqual(h.sent, ["MongoDBot: no gate tick has been recorded yet. Nothing else is known: this check reads only the tick record."]);
});

test("a failed send is not counted as notified: the next hour sends again", async () => {
  const h = harness();
  await h.tickAt(T0 - 45 * MIN);
  h.env.sendFails = true;
  await assert.rejects(h.run(), /chat not found/);
  h.env.sendFails = false;
  h.clock.t = T0 + 60 * MIN;
  const retry = await h.run();
  assert.strictEqual(retry.cause, "outage_notified");
  assert.strictEqual(h.sent.length, 1);
});

test("a failed recovery send keeps the outage open so the recovery is retried", async () => {
  const h = harness();
  await h.tickAt(T0 - 45 * MIN);
  await h.run();
  h.clock.t = T0 + 60 * MIN;
  await h.tickAt(T0 + 58 * MIN);
  h.env.sendFails = true;
  await assert.rejects(h.run(), /chat not found/);
  h.env.sendFails = false;
  h.clock.t = T0 + 70 * MIN;
  assert.strictEqual((await h.run()).cause, "recovered");
  assert.strictEqual(h.sent.length, 2);
});

test("the dead-man never writes a tick, so it cannot hide a stopped clock", async () => {
  const h = harness();
  await h.tickAt(T0 - 45 * MIN);
  await h.run();
  h.clock.t = T0 + 60 * MIN;
  await h.run();
  assert.strictEqual(h.collections.ticks.docs.length, 1);
});

test("the newest tick wins regardless of insertion order", async () => {
  const h = harness();
  await h.tickAt(T0 - 3 * MIN);
  await h.tickAt(T0 - 90 * MIN);
  assert.strictEqual((await h.run()).cause, "fresh");
});

const KNOWN = "Nothing else is known: this check reads only the tick record.";

test("a send that failed, then ticks resume: the refused stop notice and the recovery both arrive, in order", async () => {
  const h = harness();
  await h.tickAt(T0 - 45 * MIN);
  h.env.sendFails = true;
  await assert.rejects(h.run(), /chat not found/);
  h.env.sendFails = false;
  h.clock.t = T0 + 60 * MIN;
  await h.tickAt(T0 + 58 * MIN);
  const result = await h.run();
  assert.strictEqual(result.cause, "recovered");
  assert.deepStrictEqual(h.sent, [
    "MongoDBot: gate ticks have stopped. The newest tick was recorded at 2026-11-21 11:15 Israel time (45 minutes ago). " + KNOWN,
    "MongoDBot: gate ticks have resumed. The newest tick was recorded at 2026-11-21 12:58 Israel time.",
  ]);
  h.clock.t = T0 + 120 * MIN;
  await h.tickAt(T0 + 118 * MIN);
  assert.strictEqual((await h.run()).cause, "fresh");
  assert.strictEqual(h.sent.length, 2);
});

test("ticks resume and stop again between two checks: one message says so, and the new outage is tracked", async () => {
  const h = harness();
  await h.tickAt(T0 - 45 * MIN);
  await h.run();
  h.clock.t = T0 + 120 * MIN;
  await h.tickAt(T0 + 75 * MIN);
  const result = await h.run();
  assert.strictEqual(result.cause, "outage_notified");
  assert.strictEqual(h.sent.length, 2);
  assert.strictEqual(
    h.sent[1],
    "MongoDBot: gate ticks had stopped, resumed, and have stopped again. " +
      "The newest tick was recorded at 2026-11-21 13:15 Israel time (45 minutes ago). " + KNOWN
  );
  h.clock.t = T0 + 180 * MIN;
  assert.strictEqual((await h.run()).cause, "still_stale");
  assert.strictEqual(h.sent.length, 2);
  h.clock.t = T0 + 200 * MIN;
  await h.tickAt(T0 + 199 * MIN);
  assert.strictEqual((await h.run()).cause, "recovered");
  assert.strictEqual(h.sent.length, 3);
});

test("a failed outage send, then ticks resume and stop again: the refused notice and the stopped-again notice both arrive", async () => {
  const h = harness();
  await h.tickAt(T0 - 45 * MIN);
  h.env.sendFails = true;
  await assert.rejects(h.run(), /chat not found/);
  h.env.sendFails = false;
  h.clock.t = T0 + 120 * MIN;
  await h.tickAt(T0 + 75 * MIN);
  assert.strictEqual((await h.run()).cause, "outage_notified");
  assert.strictEqual(h.sent.length, 2);
  assert.match(h.sent[0], /^MongoDBot: gate ticks have stopped\./);
  assert.match(h.sent[1], /^MongoDBot: gate ticks had stopped, resumed, and have stopped again\./);
});

test("empty history, then ticks appear: the recovery says a tick has now been recorded, not that ticks resumed", async () => {
  const h = harness();
  await h.run();
  h.clock.t = T0 + 60 * MIN;
  await h.tickAt(T0 + 58 * MIN);
  const result = await h.run();
  assert.strictEqual(result.cause, "recovered");
  assert.strictEqual(h.sent[1], "MongoDBot: a gate tick has now been recorded. The newest tick was recorded at 2026-11-21 12:58 Israel time.");
});

test("empty history, a failed send, then a tick: the unreported empty history is not turned into a stop claim", async () => {
  const h = harness();
  h.env.sendFails = true;
  await assert.rejects(h.run(), /chat not found/);
  h.env.sendFails = false;
  h.clock.t = T0 + 60 * MIN;
  await h.tickAt(T0 + 58 * MIN);
  await h.run();
  assert.doesNotMatch(h.sent[0], /stopped|resumed/);
});

test("the outage is recorded before the send: if the record write fails, nothing is sent and the run throws", async () => {
  const h = harness();
  await h.tickAt(T0 - 45 * MIN);
  h.env.failWrite = () => true;
  await assert.rejects(h.run(), /gateState write failed/);
  assert.deepStrictEqual(h.sent, []);
  h.env.failWrite = null;
  h.clock.t = T0 + 60 * MIN;
  assert.strictEqual((await h.run()).cause, "outage_notified");
  assert.strictEqual(h.sent.length, 1);
});

test("accepted trade: a delivered message whose removal write fails is sent again next hour", async () => {
  const h = harness();
  await h.tickAt(T0 - 45 * MIN);
  h.env.failWrite = (update) => update.$set.pending && update.$set.pending.length === 0;
  await assert.rejects(h.run(), /gateState write failed/);
  h.env.failWrite = null;
  h.clock.t = T0 + 60 * MIN;
  assert.strictEqual((await h.run()).cause, "outage_notified");
  assert.strictEqual(h.sent.length, 2);
});

test("35.1: a refused combined notice is retried unchanged, so the recovery half is not lost", async () => {
  const h = harness();
  await h.tickAt(T0 - 45 * MIN);
  await h.run();
  h.clock.t = T0 + 120 * MIN;
  await h.tickAt(T0 + 75 * MIN);
  h.env.sendFails = true;
  await assert.rejects(h.run(), /chat not found/);
  const refused = h.attempts[h.attempts.length - 1];
  assert.match(refused, /^MongoDBot: gate ticks had stopped, resumed, and have stopped again\./);
  h.env.sendFails = false;
  h.clock.t = T0 + 180 * MIN;
  const retry = await h.run();
  assert.strictEqual(retry.cause, "outage_notified");
  assert.deepStrictEqual(h.sent.slice(1), [refused]);
  h.clock.t = T0 + 240 * MIN;
  assert.strictEqual((await h.run()).cause, "still_stale");
  assert.strictEqual(h.sent.length, 2);
});

test("a run that fails mid-list: the first pending text is sent, the second is refused, the next run sends only the second", async () => {
  const h = harness();
  await h.tickAt(T0 - 45 * MIN);
  h.env.sendFails = true;
  await assert.rejects(h.run(), /chat not found/);
  h.env.sendFails = false;
  h.clock.t = T0 + 60 * MIN;
  await h.tickAt(T0 + 58 * MIN);
  h.env.failCall = h.env.calls + 2;
  await assert.rejects(h.run(), /Too Many Requests/);
  assert.strictEqual(h.sent.length, 1);
  assert.match(h.sent[0], /^MongoDBot: gate ticks have stopped\./);
  h.env.failCall = null;
  h.clock.t = T0 + 120 * MIN;
  await h.tickAt(T0 + 118 * MIN);
  const result = await h.run();
  assert.strictEqual(result.cause, "recovered");
  assert.strictEqual(h.sent.length, 2);
  assert.strictEqual(h.sent[1], "MongoDBot: gate ticks have resumed. The newest tick was recorded at 2026-11-21 12:58 Israel time.");
  assert.strictEqual((await h.run()).cause, "fresh");
  assert.strictEqual(h.sent.length, 2);
});

test("delivery sends the stored text, not a recomputed one: the minutes-ago in a retried notice stays as detected", async () => {
  const h = harness();
  await h.tickAt(T0 - 45 * MIN);
  h.env.sendFails = true;
  await assert.rejects(h.run(), /chat not found/);
  h.env.sendFails = false;
  h.clock.t = T0 + 600 * MIN;
  await h.run();
  assert.match(h.sent[0], /\(45 minutes ago\)/);
});

function israel(ms) {
  return new Date(ms + 2 * 3600000).toISOString().slice(0, 16).replace("T", " ") + " Israel time";
}

function overflowNote(count) {
  return "MongoDBot: " + count + " earlier dead-man notices were dropped from the queue before they could be confirmed as sent.";
}

// Sixteen transitions queue up while every send is refused: cycle i is a stop notice then a recovery notice.
async function queueSixteen(h) {
  h.env.sendFails = true;
  const texts = [];
  for (let i = 0; i < 8; i++) {
    const base = T0 + i * 240 * MIN;
    h.clock.t = base;
    await h.tickAt(base - 60 * MIN);
    texts.push("MongoDBot: gate ticks have stopped. The newest tick was recorded at " + israel(base - 60 * MIN) + " (60 minutes ago). " + KNOWN);
    await assert.rejects(h.run(), /chat not found/);
    h.clock.t = base + 120 * MIN;
    await h.tickAt(base + 119 * MIN);
    texts.push("MongoDBot: gate ticks have resumed. The newest tick was recorded at " + israel(base + 119 * MIN) + ".");
    await assert.rejects(h.run(), /chat not found/);
  }
  h.env.sendFails = false;
  return texts;
}

test("the pending list is capped at 10 in total: one stored overflow notice first, then the newest nine, no suffix anywhere", async () => {
  const h = harness();
  const texts = await queueSixteen(h);
  h.clock.t = T0 + 8 * 240 * MIN;
  await h.tickAt(h.clock.t - MIN);
  const result = await h.run();
  assert.strictEqual(result.cause, "recovered");
  assert.deepStrictEqual(h.sent, [overflowNote(7)].concat(texts.slice(7)));
  assert.strictEqual((await h.run()).cause, "fresh");
  assert.strictEqual(h.sent.length, 10);
});

test("35.2: a refused final notice keeps identical text on retry and the overflow count does not move onto another notice", async () => {
  const h = harness();
  await queueSixteen(h);
  h.clock.t = T0 + 8 * 240 * MIN;
  await h.tickAt(h.clock.t - MIN);
  h.env.failCall = h.env.calls + 10;
  await assert.rejects(h.run(), /Too Many Requests/);
  assert.strictEqual(h.sent.length, 9);
  const refused = h.attempts[h.attempts.length - 1];
  assert.match(refused, /^MongoDBot: gate ticks have resumed\./);
  h.env.failCall = null;
  h.clock.t = T0 + 8 * 240 * MIN + 300 * MIN;
  const retry = await h.run();
  assert.strictEqual(retry.cause, "outage_notified");
  assert.strictEqual(h.sent.length, 11);
  assert.strictEqual(h.sent[9], refused);
  assert.match(h.sent[10], /^MongoDBot: gate ticks have stopped\./);
  assert.strictEqual(h.sent.filter((text) => /dropped/.test(text)).length, 1);
});

test("35.2: when only the removal writes fail and every send succeeds, the overflow notice does not blame Telegram", async () => {
  const h = harness();
  h.env.failWrite = (update) => !update.$set.baseline;
  for (let i = 0; i < 6; i++) {
    const base = T0 + i * 240 * MIN;
    h.clock.t = base;
    await h.tickAt(base - 60 * MIN);
    await assert.rejects(h.run(), /gateState write failed/);
    h.clock.t = base + 120 * MIN;
    await h.tickAt(base + 119 * MIN);
    await assert.rejects(h.run(), /gateState write failed/);
  }
  h.env.failWrite = null;
  const before = h.sent.length;
  h.clock.t = T0 + 6 * 240 * MIN;
  await h.tickAt(h.clock.t - MIN);
  await h.run();
  const last = h.sent.slice(before);
  assert.strictEqual(last[0], overflowNote(3));
  h.sent.forEach((text) => assert.doesNotMatch(text, /Telegram|fail|could not be reached/i));
  assert.strictEqual(last.filter((text) => /dropped/.test(text)).length, 1);
});

test("a later eviction updates the one stored overflow notice, and the newest transitions are kept", async () => {
  const h = harness();
  const texts = await queueSixteen(h);
  h.clock.t = T0 + 8 * 240 * MIN;
  await h.tickAt(h.clock.t - MIN);
  h.env.failCall = h.env.calls + 1;
  await assert.rejects(h.run(), /Too Many Requests/);
  assert.strictEqual(h.attempts[h.attempts.length - 1], overflowNote(7));
  h.env.failCall = null;
  h.clock.t = T0 + 8 * 240 * MIN + 300 * MIN;
  await h.run();
  assert.deepStrictEqual(h.sent.slice(0, 1), [overflowNote(8)]);
  assert.strictEqual(h.sent.length, 10);
  assert.deepStrictEqual(h.sent.slice(1, 9), texts.slice(8));
  assert.match(h.sent[9], /^MongoDBot: gate ticks have stopped\./);
});

test("times in the outage, repeat and recovery texts use an explicit configured offset with its label", async () => {
  const h = harness({ utcOffsetMinutes: 120 });
  await h.tickAt(T0 - 45 * MIN);
  await h.run();
  assert.strictEqual(h.sent[0], "MongoDBot: gate ticks have stopped. The newest tick was recorded at 2026-11-21 11:15 UTC+2 (45 minutes ago). " + KNOWN);
  h.clock.t = T0 + 60 * MIN;
  await h.tickAt(h.clock.t - 2 * MIN);
  await h.run();
  assert.strictEqual(h.sent[1], "MongoDBot: gate ticks have resumed. The newest tick was recorded at 2026-11-21 12:58 UTC+2.");
  assert.doesNotMatch(h.sent.join("\n"), /T\d\d:\d\d:\d\d|Z\b/);
});

test("a summer outage names the newest tick at UTC+3, in Israel time", async () => {
  const h = harness();
  h.clock.t = Date.parse("2027-07-01T09:45:00Z");
  await h.tickAt(Date.parse("2027-07-01T09:00:00Z"));
  await h.run();
  assert.strictEqual(h.sent[0], "MongoDBot: gate ticks have stopped. The newest tick was recorded at 2027-07-01 12:00 Israel time (45 minutes ago). " + KNOWN);
});

test("an offset with minutes keeps them in the label", async () => {
  const h = harness({ utcOffsetMinutes: -210 });
  await h.tickAt(T0 - 45 * MIN);
  await h.run();
  assert.match(h.sent[0], /recorded at 2026-11-21 05:45 UTC-3:30 \(45 minutes ago\)/);
});

test("ticks that only record a failure do not count as checking, carry a safe category and time without raw error text, and an old failure does not claim checks still run", async () => {
  const h = harness();
  await h.collections.ticks.insertOne({ at: new Date(T0 - 20 * MIN), cause: "no_change" });
  await h.collections.ticks.insertOne({ at: new Date(T0 - MIN), cause: "config_error", error: "mongodb+srv://secret@host config.groupId is missing" });
  await h.run();
  assert.strictEqual(h.sent.length, 1);
  assert.match(h.sent[0], /configuration error/);
  assert.match(h.sent[0], /2026-11-21 11:59 Israel time/);
  assert.match(h.sent[0], /still ran/);
  assert.doesNotMatch(h.sent[0], /secret|groupId|mongodb\+srv/);

  const old = harness();
  await old.collections.ticks.insertOne({ at: new Date(T0 - 40 * MIN), cause: "no_change" });
  await old.collections.ticks.insertOne({ at: new Date(T0 - 25 * MIN), cause: "error", error: "raw stack ECONNREFUSED" });
  await old.run();
  assert.strictEqual(old.sent.length, 1);
  assert.match(old.sent[0], /check error/);
  assert.match(old.sent[0], /2026-11-21 11:35 Israel time/);
  assert.doesNotMatch(old.sent[0], /still run|still ran|ECONNREFUSED|raw stack/i);
});
