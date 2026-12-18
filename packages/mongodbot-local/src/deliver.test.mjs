import assert from "node:assert";
import test, { after, before } from "node:test";

import { startDeliver } from "./deliver.mjs";
import { openStore, sleep, storeSkip } from "./testSupport.mjs";

const skip = await storeSkip();
const options = skip ? { skip } : {};

let store;
before(async () => {
  if (!skip) store = await openStore();
});
after(async () => {
  if (store) await store.close();
});

async function waitFor(check, ms = 5000) {
  const stop = Date.now() + ms;
  while (Date.now() < stop) {
    if (check()) return;
    await sleep(25);
  }
  throw new Error("timed out");
}

test("deliver starts at now and passes each insert in order, one at a time, as a change event", options, async () => {
  const outbox = store.db.collection("outbox");
  await outbox.insertOne({ _id: "before-start", text: "older than the stream" });

  const seen = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const deliver = await startDeliver({
    client: store.client,
    database: store.dbName,
    run: async (event) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      seen.push(event);
      await sleep(event.documentKey._id === "n1" ? 200 : 20);
      inFlight -= 1;
    },
  });
  try {
    const created = new Date("2026-11-22T07:00:00.000Z");
    await outbox.insertOne({ _id: "n1", kind: "notice", status: "queued", createdAt: created });
    await outbox.insertOne({ _id: "n2", kind: "notice", status: "queued", createdAt: created });
    await outbox.insertOne({ _id: "n3", kind: "finding", status: "queued", createdAt: created });
    await outbox.updateOne({ _id: "n1" }, { $set: { status: "claimed" } });
    await waitFor(() => seen.length >= 3);
    await sleep(150);

    assert.deepStrictEqual(seen.map((event) => event.documentKey._id), ["n1", "n2", "n3"], "in insert order; the earlier row and the update are not delivered");
    assert.strictEqual(maxInFlight, 1, "ordered: a slow first event holds the later ones");
    assert.deepStrictEqual(Object.keys(seen[0]).sort(), ["documentKey", "fullDocument", "ns", "operationType"]);
    assert.strictEqual(seen[0].operationType, "insert");
    assert.deepStrictEqual(seen[0].ns, { db: store.dbName, coll: "outbox" });
    assert.deepStrictEqual(seen[0].fullDocument, { _id: "n1", kind: "notice", status: "queued", createdAt: created });
  } finally {
    await deliver.stop();
  }
});

test("a handler that throws is reported and the next event still runs", options, async () => {
  const outbox = store.db.collection("outbox2");
  const seen = [];
  const errors = [];
  const deliver = await startDeliver({
    client: store.client,
    database: store.dbName,
    collection: "outbox2",
    run: async (event) => {
      seen.push(event.documentKey._id);
      if (event.documentKey._id === "bad") throw new Error("boom");
    },
    onError: (err, event) => errors.push([err.message, event.documentKey._id]),
  });
  try {
    await outbox.insertOne({ _id: "bad" });
    await outbox.insertOne({ _id: "good" });
    await waitFor(() => seen.length >= 2);
    assert.deepStrictEqual(seen, ["bad", "good"]);
    assert.deepStrictEqual(errors, [["boom", "bad"]]);
  } finally {
    await deliver.stop();
  }
});

test("an insert that lands while the stream is opening is delivered, not dropped by the opening read", options, async () => {
  const outbox = store.db.collection("outbox3");
  const seen = [];
  const starting = startDeliver({ client: store.client, database: store.dbName, collection: "outbox3", run: async (event) => seen.push(event.documentKey._id) });
  await sleep(300);
  await outbox.insertOne({ _id: "during-start" });
  const deliver = await starting;
  try {
    await outbox.insertOne({ _id: "after-start" });
    await waitFor(() => seen.length >= 2);
    assert.deepStrictEqual(seen, ["during-start", "after-start"]);
  } finally {
    await deliver.stop();
  }
});

test("a stream that cannot continue is reported once as the end of delivery, and a stop is not", options, async () => {
  const outbox = store.db.collection("outbox4");
  const ends = [];
  const onError = (err, event) => ends.push(event === null ? "loop" : "event");
  await outbox.insertOne({ _id: "seed" });
  const deliver = await startDeliver({ client: store.client, database: store.dbName, collection: "outbox4", run: async () => {}, onError });
  await outbox.drop();
  await waitFor(() => ends.length >= 1);
  await deliver.stop();
  assert.deepStrictEqual(ends, ["loop"]);

  const stopped = [];
  const quiet = await startDeliver({ client: store.client, database: store.dbName, collection: "outbox5", run: async () => {}, onError: (err, event) => stopped.push(event) });
  await quiet.stop();
  await sleep(100);
  assert.deepStrictEqual(stopped, []);
});
