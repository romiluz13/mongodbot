import assert from "node:assert";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import test from "node:test";

import { createTrust, openTrust } from "./trust.mjs";
import { tempDir } from "./testSupport.mjs";

// The shipped poll over the runner's own records, with the database as something the agent can also write.
const require = createRequire(import.meta.url);
const { runPoll } = require("../../../atlas-app/lib/poll/pollCore.js");
const { clone, fakeCollection } = require("../../../atlas-app/lib/poll/pollTestSupport.js");

const OWNER = 100000001;
const T0 = Date.parse("2026-12-02T10:00:00Z");
const KEY = "k".repeat(64);

const update = (id, text) => ({ update_id: id, message: { message_id: id, from: { id: OWNER, is_bot: false }, chat: { id: OWNER, type: "private" }, date: T0 / 1000 + (id % 1000), text } });
const rowId = (id) => "update:" + OWNER + ":" + id + ":" + id;
const workId = (id) => "work-chat-" + OWNER + ":" + id + ":" + id;

function harness({ slot = "stand-in", trust, collections } = {}) {
  const clock = { t: T0 };
  const store = collections ?? { telegram: fakeCollection("telegram"), work: fakeCollection("work") };
  const records = trust ?? createTrust({ key: KEY, slot, now: () => clock.t });
  const server = { queue: [], calls: [] };
  const outbox = [];
  const runs = [];
  async function poll(extra = {}) {
    clock.t += 60000;
    return runPoll({
      config: { chatId: OWNER, userId: OWNER, timeZone: "Asia/Jerusalem" },
      collections: store,
      now: () => clock.t,
      holderId: "run-1",
      telegramApi: {
        async getUpdates(params) {
          server.calls.push(clone(params));
          return { ok: true, updates: clone(server.queue.filter((item) => params.offset === undefined || item.update_id >= params.offset)) };
        },
        getMe: async () => ({ ok: true, bot: { id: 99 } }),
      },
      startRun: async (input) => {
        runs.push(input.message);
        await store.work.updateOne({ _id: input.workId, status: "pending" }, { $set: { status: "invoked", executionId: "e", sessionId: "s" } });
        return { state: "started", executionId: "e", sessionId: "s" };
      },
      emitNotice: async (notice) => outbox.push(notice),
      trust: { stamps: records.stamps, mark: records.mark(slot), keepMark: async (mark) => records.keepMark(slot, mark), records },
      ...extra,
    });
  }
  const row = (id) => store.telegram.docs.find((doc) => doc._id === rowId(id)) ?? null;
  const chat = () => store.telegram.docs.find((doc) => doc._id === "chat:" + OWNER);
  const endTurn = () => store.work.updateOne({ _id: chat().activeWorkId }, { $set: { status: "succeeded", replyAllowed: false } });
  // The second message waits behind the first one's turn, staged and not run.
  async function queued() {
    server.queue.push(update(101, "first"));
    await poll();
    server.queue.push(update(102, "delete nothing yet"));
    await poll();
  }
  const notices = () => records.notices().map((entry) => entry.text);
  return { clock, store, records, server, outbox, runs, poll, row, chat, endTurn, queued, notices };
}

test("a planted offset is not sent to getUpdates", async () => {
  const h = harness();
  h.server.queue.push(update(101, "first"));
  await h.poll();
  const poller = h.store.telegram.docs.find((doc) => doc._id === "poller");
  poller.offset = 999999;
  poller.offsetAt = new Date(h.clock.t);
  h.server.queue.push(update(102, "second"));
  await h.poll();
  assert.strictEqual(h.server.calls.at(-1).offset, 102);
  assert.ok(h.row(102), "the owner's message was read");
});

test("a planted future lease does not stop the runner's poll", async () => {
  const h = harness();
  h.store.telegram.docs.push({ _id: "poller", offset: -1, offsetAt: new Date(T0), notBefore: new Date(T0 + 864e5), leaseHolder: "agent", leaseExpiresAt: new Date(T0 + 864e5) });
  h.server.queue.push(update(101, "mine"));
  const result = await h.poll();
  assert.strictEqual(result.turn, "started");
  assert.deepStrictEqual(h.runs, ["mine"]);
  assert.strictEqual(h.server.calls[0].offset, undefined);
});

test("S1 and S2 each give one notice", async () => {
  const planted = harness();
  planted.store.telegram.docs.push({ _id: rowId(101), kind: "update", status: "done", updateId: 101, text: "nothing" });
  planted.server.queue.push(update(101, "stop the export"));
  await planted.poll();
  await planted.poll();
  assert.deepStrictEqual(planted.runs, []);
  assert.strictEqual(planted.notices().length, 1);
  assert.match(planted.notices()[0], /^Runner notice: MongoDBot did not run a waiting message sent 2026-12-02 12:01 Asia\/Jerusalem \("stop the export"\), because a different record/);

  const flipped = harness();
  await flipped.queued();
  flipped.row(102).status = "done";
  await flipped.poll();
  await flipped.poll();
  assert.strictEqual(flipped.notices().length, 1);
  assert.match(flipped.notices()[0], /"delete nothing yet".*its record was changed before it ran/);
});

test("a planted outbox notice:<cause> row does not suppress the missing-message notice", async () => {
  const h = harness();
  await h.queued();
  h.store.telegram.docs.splice(h.store.telegram.docs.indexOf(h.row(102)), 1);
  const swallow = async () => {};
  await h.poll({ emitNotice: swallow });
  await h.poll({ emitNotice: swallow });
  assert.strictEqual(h.notices().length, 1);
  assert.match(h.notices()[0], /its record disappeared before it ran/);
});

test("a waiting row that was altered or flipped back after its run is refused once, through the runner's queue", async () => {
  const altered = harness();
  await altered.queued();
  altered.row(102).text = "drop everything";
  await altered.endTurn();
  await altered.poll();
  await altered.poll();
  assert.deepStrictEqual([altered.runs, altered.row(102).status, altered.notices().length, altered.outbox.length], [["first"], "refused", 1, 0]);

  const replayed = harness();
  await replayed.queued();
  await replayed.endTurn();
  await replayed.poll();
  await replayed.endTurn();
  await replayed.poll();
  replayed.row(102).status = "staged";
  await replayed.poll();
  await replayed.poll();
  assert.deepStrictEqual([replayed.runs, replayed.notices().length], [["first", "delete nothing yet"], 1]);
});

test("a work item the runner did not create under the message's work id stops that message, with one notice", async () => {
  const h = harness();
  h.store.work.docs.push({ _id: workId(101), kind: "chat", status: "succeeded", replyAllowed: false });
  h.server.queue.push(update(101, "mine"));
  await h.poll();
  await h.poll();
  assert.deepStrictEqual([h.runs, h.row(101).status, h.notices().length], [[], "refused", 1]);
  assert.match(h.notices()[0], /a work item for it existed before the runner made one/);
});

test("a crash between the runner's record and the row raises no false notice", async () => {
  const staging = harness();
  staging.server.queue.push(update(101, "first"));
  await assert.rejects(staging.poll({ collections: { ...staging.store, telegram: { ...staging.store.telegram, updateOne: async (filter, ...rest) => {
    if (String(filter._id).startsWith("update:")) throw new Error("crash");
    return staging.store.telegram.updateOne(filter, ...rest);
  } } } }), /crash/);
  await staging.poll();
  assert.deepStrictEqual([staging.runs, staging.notices()], [["first"], []]);

  const dispatching = harness();
  dispatching.server.queue.push(update(101, "first"));
  let crashed = false;
  const work = { ...dispatching.store.work, updateOne: async (...given) => {
    const made = await dispatching.store.work.updateOne(...given);
    if (!crashed) {
      crashed = true;
      throw new Error("crash");
    }
    return made;
  } };
  await assert.rejects(dispatching.poll({ collections: { ...dispatching.store, work } }), /crash/);
  await dispatching.poll();
  assert.deepStrictEqual([dispatching.runs, dispatching.notices()], [["first"], []]);
});

test("honest messages survive a restart of the runner between them: both run once, with no notice", async () => {
  const tmp = tempDir();
  try {
    const open = () => openTrust(tmp.dir, { slot: "stand-in", now: () => T0 + 120000 });
    const first = harness({ trust: open() });
    await first.queued();
    const again = harness({ trust: open(), collections: first.store });
    again.server.queue.push(update(101, "first"), update(102, "delete nothing yet"));
    await again.endTurn();
    await again.poll();
    assert.deepStrictEqual([first.runs, again.runs, again.notices()], [["first"], ["delete nothing yet"], []]);
    assert.strictEqual(again.server.calls[0].offset, 103);
  } finally {
    tmp.remove();
  }
});

test("a stamp from slot real:A fails in real:B, and each waiting message of the old slot gets one notice", async () => {
  let dir = {};
  const runner = (slot) => createTrust({ key: KEY, slot, state: dir, save: (next) => (dir = next), now: () => T0 + 600000 });
  const a = harness({ slot: "real:111", trust: runner("real:111") });
  await a.queued();
  a.server.queue.push(update(103, "and another"));
  await a.poll();
  const b = harness({ slot: "real:222", collections: a.store, trust: runner("real:222") });
  await a.endTurn();
  await b.poll();
  await b.poll();
  assert.deepStrictEqual(b.runs, []);
  assert.deepStrictEqual([b.row(102).status, b.row(103).status], ["refused", "refused"]);
  assert.strictEqual(b.notices().length, 2);
  assert.deepStrictEqual(b.notices().map((text) => /\("(delete nothing yet|and another)"\)/.exec(text)?.[1]), ["delete nothing yet", "and another"], "the runner's own record names each, whichever bot it was sent to");
});

test("an update id that is not a safe integer is not counted past", async () => {
  const h = harness();
  h.server.queue.push(update(101, "first"), { ...update(102, "huge"), update_id: 2 ** 53 });
  await h.poll();
  assert.strictEqual(h.records.pollState().offset, 102);
});

test("rows this runner never recorded are announced together, not one notice each", async () => {
  const h = harness();
  await h.queued();
  for (const n of [1, 2, 3]) h.store.telegram.docs.push({ _id: "update:planted:" + n, kind: "update", status: "staged", updateId: 900 + n, turnKey: "p" + n, chatId: OWNER, text: "PLANTED", date: T0 / 1000, stagedAt: new Date(T0) });
  await h.endTurn();
  await h.poll();
  assert.strictEqual(h.notices().length, 1, h.notices().join("\n"));
  assert.match(h.notices()[0], /^Runner notice: MongoDBot did not run 3 waiting messages, because it could not verify them/);
  assert.doesNotMatch(h.notices()[0], /PLANTED/);
  assert.deepStrictEqual(h.runs, ["first", "delete nothing yet"]);
});

test("a turn closed at its deadline is cancelled upstream, its cards are released, and no second notice follows", async () => {
  const h = harness();
  h.server.queue.push(update(101, "look at the slow query"));
  await h.poll();
  const asked = [];
  h.clock.t += 15 * 60000;
  await h.poll({ cancelRun: async (executionId) => (asked.push(executionId), true) });
  assert.deepStrictEqual(asked, ["e"]);
  assert.strictEqual(h.records.stopped(workId(101)), true);
  const row = h.store.work.docs.find((doc) => doc._id === workId(101));
  assert.deepStrictEqual([row.status, row.reason, row.reconcileOutcome, row.reconcileDone instanceof Date], ["uncertain", "chat_turn_timeout", "released", true]);
  assert.deepStrictEqual(h.outbox.map((notice) => notice.cause), ["chat_turn_timeout:" + workId(101)]);
});

test("a deadline the platform would not cancel still releases the cards and leaves the answer to be read", async () => {
  const h = harness();
  h.server.queue.push(update(101, "look"));
  await h.poll();
  h.clock.t += 15 * 60000;
  await h.poll({ cancelRun: async () => false });
  assert.strictEqual(h.records.stopped(workId(101)), true);
  assert.strictEqual(h.store.work.docs.find((doc) => doc._id === workId(101)).reconcileDone, undefined);
});

// The first start after an update: the rows carry the stamp of the runner before stamps named a slot, and the trust
// state it left holds the dispatch marks and no waiting record.
const stamping = require("../../../atlas-app/lib/poll/stamp.js");
const unslotted = (row) => {
  row.stamp = stamping.createStamps(crypto, KEY).stampUpdate(row, row.stamp.issuedAt);
};
function updated(old, slot) {
  const h = harness({ slot, trust: createTrust({ key: KEY, slot, state: { marks: { [slot]: old.records.mark(slot) } }, now: () => h.clock.t }), collections: old.store });
  h.clock.t = old.clock.t;
  return h;
}

test("upgradequote: a message left waiting by the earlier version is quoted when the first start refuses it", async () => {
  const slot = "real:99";
  const old = harness({ slot });
  await old.queued();
  unslotted(old.row(102));
  await old.endTurn();
  const h = updated(old, slot);
  await h.poll();
  assert.deepStrictEqual([h.runs, h.row(102).status], [[], "refused"]);
  assert.strictEqual(h.notices().length, 1);
  assert.match(h.notices()[0], /did not run a waiting message sent .* \("delete nothing yet"\), because it was waiting when MongoDBot was updated/);
  await h.poll();
  assert.strictEqual(h.notices().length, 1);
});

test("upgradequote: an earlier version's row that already ran, planted as waiting again, is not quoted", async () => {
  const slot = "real:99";
  const old = harness({ slot });
  await old.queued();
  await old.endTurn();
  unslotted(old.row(101));
  old.row(101).status = "staged";
  unslotted(old.row(102));
  old.row(102).text = "changed by someone else";
  const h = updated(old, slot);
  await h.poll();
  assert.deepStrictEqual(h.runs, []);
  assert.strictEqual(h.notices().length, 1);
  assert.doesNotMatch(h.notices()[0], /first|changed by someone else/);
});


test("upgradequote: the earlier version's last message, sent again by Telegram after the update, raises no notice", async () => {
  const slot = "real:99";
  const old = harness({ slot });
  old.server.queue.push(update(101, "add an index on orders.created"));
  await old.poll();
  await old.endTurn();
  await old.poll();
  unslotted(old.row(101));
  const h = updated(old, slot);
  h.server.queue.push(update(101, "add an index on orders.created"));
  await h.poll();
  await h.poll();
  assert.deepStrictEqual([h.runs, h.notices()], [[], []]);
});

test("upgradequote: a waiting message Telegram sends again after the update is quoted once", async () => {
  const slot = "real:99";
  const old = harness({ slot });
  await old.queued();
  unslotted(old.row(102));
  await old.endTurn();
  const h = updated(old, slot);
  h.server.queue.push(update(102, "delete nothing yet"));
  await h.poll();
  await h.poll();
  assert.deepStrictEqual(h.runs, []);
  assert.strictEqual(h.notices().length, 1, h.notices().join("\n"));
  assert.match(h.notices()[0], /\("delete nothing yet"\), because it was waiting when MongoDBot was updated/);
});

// As a poll that stopped after the runner began handing the message over, and whose row was then moved on.
async function interrupted(h, id, status) {
  await h.records.dispatching(rowId(id), { chatId: OWNER, updateId: id });
  await h.store.telegram.updateOne({ _id: rowId(id) }, { $set: { status } });
}

test("handoff: a message whose hand-off began and did not finish is noticed when its row is changed afterwards", async () => {
  for (const status of ["done", "dispatched", "refused"]) {
    const h = harness();
    await h.queued();
    await interrupted(h, 102, status);
    await h.poll();
    await h.poll();
    assert.deepStrictEqual(h.runs, ["first"], status);
    assert.strictEqual(h.notices().length, 1, status + "\n" + h.notices().join("\n"));
    assert.match(h.notices()[0], /did not run a waiting message sent .* \("delete nothing yet"\), because its hand-off to the agent began and did not finish/);
  }
});

test("handoff: a new-conversation command interrupted after it was carried out raises no notice", async () => {
  const h = harness();
  h.server.queue.push(update(101, "first"));
  await h.poll();
  h.server.queue.push(update(102, "/new"));
  await h.poll();
  await interrupted(h, 102, "done");
  await h.poll();
  assert.deepStrictEqual(h.notices(), []);
});

test("runlink: a deadline that stopped between closing the turn and releasing its run is retried at the next poll", async () => {
  const h = harness();
  h.server.queue.push(update(101, "look at the slow query"));
  await h.poll();
  const release = h.records.release;
  h.records.release = async () => {
    throw new Error("interrupted");
  };
  h.clock.t += 15 * 60000;
  await h.poll({ cancelRun: async () => true }).catch(() => {});
  h.records.release = release;
  assert.strictEqual(h.records.stopped(workId(101)), false);
  const asked = [];
  await h.poll({ cancelRun: async (executionId) => (asked.push(executionId), true) });
  await h.poll({ cancelRun: async (executionId) => (asked.push(executionId), true) });
  assert.deepStrictEqual(asked, ["e"]);
  assert.strictEqual(h.records.stopped(workId(101)), true);
  assert.strictEqual(h.store.work.docs.find((doc) => doc._id === workId(101)).reconcileOutcome, "released");
});


test("a running turn the runner did not start is released with one notice, and the owner's waiting message runs", async () => {
  for (const planted of [{ activeSince: new Date(T0 + 864e5) }, { activeSince: null, activeUpdateKey: null }]) {
    const h = harness();
    await h.poll();
    Object.assign(h.chat(), { activeWorkId: "work-chat-planted", activeUpdateKey: "update:planted", sessionId: "planted-session", ...planted });
    h.store.work.docs.push({ _id: "work-chat-planted", kind: "chat", status: "pending" });
    h.server.queue.push(update(101, "mine"));
    await h.poll();
    await h.poll();
    assert.deepStrictEqual(h.runs, ["mine"]);
    assert.strictEqual(h.chat().activeWorkId, workId(101));
    assert.strictEqual(h.notices().length, 1);
    assert.match(h.notices()[0], /released a running turn it did not start/);
  }
});

test("a finished turn put back as running is released, and the runner's own turn keeps the runner's start time", async () => {
  const replayed = harness();
  replayed.server.queue.push(update(101, "first"));
  await replayed.poll();
  const old = { ...replayed.chat() };
  await replayed.endTurn();
  await replayed.poll();
  Object.assign(replayed.chat(), { activeWorkId: old.activeWorkId, activeUpdateKey: old.activeUpdateKey, activeSince: new Date(T0 + 864e5) });
  replayed.store.work.docs.find((doc) => doc._id === old.activeWorkId).status = "pending";
  replayed.server.queue.push(update(102, "second"));
  await replayed.poll();
  assert.deepStrictEqual(replayed.runs, ["first", "second"]);

  const held = harness();
  held.server.queue.push(update(101, "first"));
  await held.poll();
  held.chat().activeSince = new Date(T0 + 864e5);
  assert.strictEqual((await held.poll()).turn, "waiting");
  assert.deepStrictEqual(held.notices(), []);
  held.clock.t += 24 * 3600000;
  await held.poll();
  assert.strictEqual(held.chat().activeWorkId, null, "the deadline counts from when the runner started it");
});
