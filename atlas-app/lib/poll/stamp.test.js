"use strict";

const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const { runPoll, createStamps } = require("./index");
const { clone, fakeCollection } = require("./pollTestSupport");
// The runner's real records, so these tests drive the interface the runner gives the poll.
const { createTrust } = require("../../../packages/mongodbot-local/src/trust.mjs");

const OWNER = 100000001;
const T0 = Date.parse("2026-11-21T10:00:00Z");
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const KEY = "k".repeat(64);
const stamps = createStamps(crypto, KEY);

function update(id, text, over) {
  return {
    update_id: id,
    message: Object.assign({ message_id: id, from: { id: OWNER, is_bot: false }, chat: { id: OWNER, type: "private" }, date: T0 / 1000 + (id % 100000), text }, over),
  };
}

function harness() {
  const clock = { t: T0 };
  const collections = { telegram: fakeCollection("telegram"), work: fakeCollection("work") };
  const runner = { mark: null };
  const server = { queue: [] };
  const notices = [];
  const runs = [];
  const env = { outcome: () => ({ state: "started", executionId: "exec", sessionId: "plat" }) };
  const trust = createTrust({ key: KEY, now: () => clock.t });
  const records = Object.assign({}, trust, {
    notice(cause, text) {
      if (trust.notice(cause, text)) notices.push({ cause, text });
    },
  });
  const run = (extra) =>
    runPoll(
      Object.assign(
        {
          config: { chatId: OWNER, userId: OWNER },
          collections,
          now: () => clock.t,
          holderId: "run-1",
          telegramApi: {
            async getUpdates(params) {
              return { ok: true, updates: clone(server.queue.filter((item) => params.offset === undefined || item.update_id >= params.offset)) };
            },
            async getMe() {
              return { ok: true, bot: { id: 99 } };
            },
          },
          startRun: async (input) => {
            runs.push(clone(input));
            const outcome = env.outcome(input);
            if (outcome.state === "started") await collections.work.updateOne({ _id: input.workId, status: "pending" }, { $set: { status: "invoked", executionId: outcome.executionId, sessionId: outcome.sessionId } });
            return outcome;
          },
          emitNotice: async (notice) => {
            if (!notices.some((item) => item.cause === notice.cause)) notices.push(clone(notice));
          },
          trust: {
            records,
            stamps,
            mark: runner.mark,
            keepMark: async (mark) => {
              runner.mark = clone(mark);
            },
          },
        },
        extra
      )
    );
  const rows = () => collections.telegram.docs.filter((doc) => doc.kind === "update");
  const row = (updateId) => rows().find((doc) => doc.updateId === updateId);
  const chat = () => collections.telegram.docs.find((doc) => doc._id === "chat:" + OWNER);
  // Ends the running turn, so the next poll may dispatch.
  async function endTurn() {
    await collections.work.updateOne({ _id: chat().activeWorkId }, { $set: { status: "succeeded", replyAllowed: false } });
  }
  async function poll() {
    clock.t += MINUTE;
    return run();
  }
  // Staged behind a running turn: the row waits, untouched, for the next dispatch.
  async function queued(...updates) {
    server.queue.push(update(100, "first"));
    await poll();
    server.queue.push(...updates);
    await poll();
  }
  return { clock, collections, runner, server, notices, runs, env, run, poll, queued, endTurn, rows, row, chat, trust };
}

const texts = (h) => h.runs.map((input) => input.message);
const planted = (over) => Object.assign({ _id: "update:" + OWNER + ":900:900", kind: "update", status: "staged", updateId: 900, turnKey: OWNER + ":900:900", chatId: OWNER, fromId: OWNER, date: T0 / 1000, text: "planted", stagedAt: new Date(T0 - DAY) }, over);

test("the poll stamps what it stages, and runs it", async () => {
  const h = harness();
  h.server.queue.push(update(101, "how is the cluster?"));
  const result = await h.poll();
  assert.strictEqual(result.turn, "started");
  assert.deepStrictEqual(texts(h), ["how is the cluster?"]);
  assert.match(h.row(101).stamp.mac, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(h.collections.telegram.docs).includes(KEY), "the key is not stored");
});

test("a row nobody stamped never starts a run, test rows included, and one notice says so without quoting it", async () => {
  for (const over of [{}, { test: true }, { stamp: { issuedAt: T0, mac: "0".repeat(64) } }]) {
    const h = harness();
    h.collections.telegram.docs.push(planted(over));
    await h.poll();
    await h.poll();
    assert.deepStrictEqual(h.runs, []);
    assert.strictEqual(h.rows()[0].status, "refused");
    assert.strictEqual(h.rows()[0].reason, over.stamp ? "altered" : "unstamped");
    assert.strictEqual(h.notices.length, 1);
    assert.match(h.notices[0].text, /could not verify/);
    assert.ok(!h.notices[0].text.includes("planted"));
  }
});

test("a planted row ahead of the owner's message does not stop it", async () => {
  const h = harness();
  h.collections.telegram.docs.push(planted());
  h.server.queue.push(update(101, "mine"));
  await h.poll();
  assert.deepStrictEqual(texts(h), ["mine"]);
});

for (const [name, change] of [
  ["its text", (doc) => (doc.text = "drop everything")],
  ["its test mark", (doc) => delete doc.test],
  ["its forwarded mark", (doc) => delete doc.forwarded],
  ["its via-bot mark", (doc) => (doc.viaBot = true)],
  ["the replied-to text", (doc) => (doc.replyTo = { text: "the bot never said this" })],
  ["its update id", (doc) => (doc.updateId = 5000)],
  ["its turn key", (doc) => (doc.turnKey = OWNER + ":1:1")],
  ["its date", (doc) => (doc.date += 1)],
  ["its record id, as a copy", (doc) => (doc._id = "update:" + OWNER + ":777:777")],
]) {
  test("a staged message with " + name + " changed never starts a run", async () => {
    const h = harness();
    await h.queued(update(101, "second", { forward_origin: { type: "user" }, test: true }));
    change(h.row(101));
    await h.endTurn();
    await h.poll();
    assert.deepStrictEqual(texts(h), ["first"]);
    assert.strictEqual(h.rows()[1].reason, "altered");
  });
}

test("a message stamped for another chat does not run in this one", async () => {
  const h = harness();
  const doc = planted({ chatId: 5 });
  doc.stamp = stamps.stampUpdate(doc, T0);
  h.collections.telegram.docs.push(doc);
  await h.poll();
  assert.deepStrictEqual(h.runs, []);
  assert.strictEqual(h.rows()[0].reason, "other_chat");
});

test("a dispatched message set back to staged is not run again", async () => {
  const h = harness();
  await h.queued(update(101, "second"));
  await h.endTurn();
  await h.poll();
  await h.endTurn();
  await h.poll();
  for (const doc of h.rows()) doc.status = "staged";
  await h.poll();
  assert.deepStrictEqual(texts(h), ["first", "second"]);
  assert.deepStrictEqual(h.rows().map((doc) => doc.reason), ["replayed", "replayed"]);
});

test("a dispatched message deleted and fetched again, so freshly stamped, is not run again", async () => {
  const h = harness();
  h.server.queue.push(update(101, "once"));
  await h.poll();
  await h.endTurn();
  await h.poll();
  h.collections.telegram.docs.splice(h.collections.telegram.docs.indexOf(h.row(101)), 1);
  h.trust.keepPoll({ offset: null });
  h.collections.work.docs.length = 0;
  await h.poll();
  assert.deepStrictEqual(texts(h), ["once"]);
  assert.strictEqual(h.row(101).reason, "replayed");
});

test("a stamp older than 30 days is refused", async () => {
  const h = harness();
  await h.queued(update(101, "second"));
  await h.endTurn();
  h.clock.t += 31 * DAY;
  await h.poll();
  assert.deepStrictEqual(texts(h), ["first"]);
  assert.strictEqual(h.row(101).reason, "expired");
});

// Bot API, Update.update_id: after a week with no new update the next identifier is chosen randomly.
test("a new message with a lower update id after a week of silence runs, and nothing from before it can be run again", async () => {
  const h = harness();
  h.server.queue.push(update(5000, "old", { date: T0 / 1000 }));
  await h.poll();
  await h.endTurn();
  await h.poll();
  h.clock.t += 8 * DAY;
  h.server.queue.length = 0;
  h.trust.keepPoll({ offsetAt: 0 });
  h.server.queue.push(update(40, "after the silence", { date: T0 / 1000 + 8 * 86400 }));
  await h.poll();
  assert.deepStrictEqual(texts(h), ["old", "after the silence"]);
  await h.endTurn();
  await h.poll();
  h.row(5000).status = "staged";
  h.row(40).status = "staged";
  await h.poll();
  assert.deepStrictEqual(texts(h), ["old", "after the silence"]);
});

test("waiting messages run in update id order even when their staging times say otherwise", async () => {
  const h = harness();
  await h.queued(update(101, "second"), update(102, "third"));
  h.row(102).stagedAt = new Date(T0 - DAY);
  for (let turn = 0; turn < 2; turn++) {
    await h.endTurn();
    await h.poll();
  }
  assert.deepStrictEqual(texts(h), ["first", "second", "third"]);
});

test("the mark moves only once a run may exist: not for a message Agent Engine did not admit", async () => {
  for (const [outcome, moved] of [
    [{ state: "not_admitted", reason: "connect_failed" }, false],
    [{ state: "uncertain", reason: "absolute_timeout" }, true],
    [{ state: "started", executionId: "e", sessionId: "s" }, true],
  ]) {
    const h = harness();
    h.env.outcome = () => outcome;
    h.server.queue.push(update(101, "x"));
    await h.poll();
    assert.strictEqual(h.runner.mark !== null, moved, outcome.state);
    if (moved) assert.strictEqual(h.runner.mark.updateId, 101);
  }
});

test("the mark is kept as soon as the run is started, so a failure right after cannot lose it", async () => {
  const h = harness();
  h.collections.work.failWhen = (op, filter, change) => op === "updateOne" && change.$set && change.$set.status === "invoked" && "invokedAt" in change.$set;
  h.server.queue.push(update(101, "x"));
  await assert.rejects(h.poll(), /injected/);
  assert.strictEqual(h.runner.mark.updateId, 101);
});

test("/new moves the mark too, and an unstamped /new clears nothing", async () => {
  const h = harness();
  h.server.queue.push(update(101, "/new"));
  await h.poll();
  assert.strictEqual(h.runner.mark.updateId, 101);
  h.collections.telegram.docs.push(planted({ text: "/new" }));
  const before = h.notices.length;
  await h.poll();
  assert.strictEqual(h.rows().find((doc) => doc.updateId === 900).status, "refused");
  assert.deepStrictEqual(h.notices.slice(before).map((notice) => notice.cause.split(":")[0]), ["unverified_update"]);
});

test("without a runner's key, as in the hosted app, the poll neither stamps nor verifies", async () => {
  const h = harness();
  h.server.queue.push(update(101, "hosted"));
  await h.run({ trust: null });
  assert.deepStrictEqual(texts(h), ["hosted"]);
  assert.ok(!("stamp" in h.row(101)));
});

test("a runner's trust without its records stops the poll: it never falls back to the offset in the database", async () => {
  const h = harness();
  h.server.queue.push(update(101, "x"));
  await assert.rejects(h.run({ trust: { stamps, mark: null, keepMark: async () => {} } }), /without its records/);
  assert.deepStrictEqual(h.runs, []);
});

test("a key that is missing or short is refused", () => {
  for (const key of [undefined, "", "short"]) assert.throws(() => createStamps(crypto, key), /key/);
});
