import assert from "node:assert";
import test, { after, before, beforeEach } from "node:test";

import { standInLookups } from "./telegramStore.mjs";
import { openStore, storeSkip } from "./testSupport.mjs";

const skip = await storeSkip();
const options = skip ? { skip } : {};

let store;
before(async () => {
  if (!skip) store = await openStore();
});
after(async () => {
  if (store) await store.close();
});
beforeEach(async () => {
  if (store) for (const name of ["telegram", "outbox", "ticks", "settings", "work"]) await store.db.collection(name).deleteMany({});
});

test("the page's lookups: a deliver send in flight, an outbox row's label in plain words, and the latest gate tick", options, async () => {
  const startedAt = new Date("2026-11-23T08:00:00Z");
  const { senderHint, labelOf, activity } = standInLookups({ state: store.db, startedAt });
  const outbox = store.db.collection("outbox");
  assert.strictEqual(await senderHint(), false);
  await outbox.insertOne({ _id: "o1", kind: "result", unsolicited: false, status: "claimed", sendStartedAt: new Date() });
  assert.strictEqual(await senderHint(), true);
  await outbox.insertOne({ _id: "o0", kind: "notice", status: "claimed", sendStartedAt: null });
  await outbox.deleteOne({ _id: "o1" });
  assert.strictEqual(await senderHint(), false, "a claimed row not yet sending is not in flight");

  await outbox.insertMany([
    { _id: "r", kind: "result", unsolicited: false, status: "sent", sentAt: new Date("2026-11-23T08:01:00Z"), telegramMessageId: 3 },
    { _id: "f", kind: "result", unsolicited: true, status: "sent", sentAt: new Date("2026-11-23T08:02:00Z"), telegramMessageId: 4 },
    { _id: "n", kind: "notice", status: "sent", sentAt: new Date("2026-11-23T08:03:00Z"), telegramMessageId: 5 },
    { _id: "old", kind: "result", unsolicited: true, status: "sent", sentAt: new Date("2026-11-23T07:00:00Z"), telegramMessageId: 6 },
  ]);
  assert.deepStrictEqual([await labelOf(3), await labelOf(4), await labelOf(5), await labelOf(6), await labelOf(99)], ["reply", "finding", "notice", null, null]);

  assert.strictEqual(await activity(), null);
  await store.db.collection("ticks").insertMany([
    { at: new Date("2026-11-23T08:05:00Z"), cause: "no_change", openCount: 0 },
    { at: new Date("2026-11-23T08:10:00Z"), cause: "woke", openCount: 1, newCount: 1 },
  ]);
  assert.strictEqual((await activity()).cause, "woke");
});

test("the page's lookup of new conversations reads only the asked work rows that carry the mark", options, async () => {
  const { conversationStarts } = standInLookups({ state: store.db, startedAt: new Date() });
  await store.db.collection("work").insertMany([
    { _id: "work-chat-1:1:1", kind: "chat", newConversation: { recap: 2 } },
    { _id: "work-chat-1:2:2", kind: "chat" },
    { _id: "work-chat-1:3:3", kind: "chat", newConversation: { recap: 0 } },
  ]);
  assert.deepStrictEqual(await conversationStarts(["work-chat-1:1:1", "work-chat-1:2:2"]), [{ workId: "work-chat-1:1:1", recap: 2 }]);
  assert.deepStrictEqual(await conversationStarts([]), []);
});

test("the label of a message from before a restart is read from rows sent since it arrived", async () => {
  const asked = [];
  const state = { collection: () => ({ findOne: async (query) => (asked.push(query), null) }) };
  const { labelOf } = standInLookups({ state, startedAt: new Date("2026-11-23T08:00:00Z") });
  await labelOf(3, Date.parse("2026-11-22T21:00:00Z"));
  await labelOf(4);
  assert.deepStrictEqual(asked.map((query) => query.sentAt.$gte.toISOString()), ["2026-11-22T21:00:00.000Z", "2026-11-23T08:00:00.000Z"]);
});
