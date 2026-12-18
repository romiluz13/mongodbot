import assert from "node:assert";
import test, { after, before } from "node:test";

import { openStore, storeSkip, tempDir } from "./testSupport.mjs";
import { openTrust } from "./trust.mjs";
import { createWriteGate } from "./writeGate.mjs";
import { proposalDigestOf } from "./writeScope.mjs";

// Needs a mongod on 127.0.0.1:27118; skipped without one. It proves on the real server what the
// in-memory fake in writeGate.test.mjs can only assume: findOneAndUpdate on a status filter lets one approval through.
const skip = await storeSkip();
const options = skip ? { skip } : {};

let store;
before(async () => {
  if (!skip) store = await openStore();
});
after(async () => {
  if (store) await store.close();
});

test("on a real mongod, ten approvals of one record at the same moment run the write once", options, async () => {
  const calls = [];
  const target = { projectId: "p", clusterName: "k", database: "mongodbot_scratch" };
  const record = { _id: "w-int", status: "proposed", tool: "create-collection", arguments: { database: "mongodbot_scratch", collection: "c" }, target, expectedEffect: "Creates c.", proposedAt: new Date() };
  await store.db.collection("write_approvals").insertOne({ ...record, proposalDigest: proposalDigestOf(record) });
  const tmp = tempDir();
  const gate = createWriteGate({
    trust: openTrust(tmp.dir),
    db: store.db,
    entryOf: () => ({ name: "create-collection", class: "write", arguments: ["collection", "connectionId", "database"] }),
    scope: { target: { projectId: "p", clusterName: "k", databaseName: "other" }, scratchDatabases: ["mongodbot_scratch"] },
    sentinel: { review: async () => ({ verdict: "allow", reason: "additive" }) },
    executor: { execute: async (call) => (calls.push(call), { ok: true, text: "done" }) },
  });
  await Promise.all([gate.reviewPending(), gate.reviewPending()]);
  const stored = await store.db.collection("write_approvals").findOne({ _id: "w-int" });
  assert.strictEqual(stored.status, "awaiting_approval");
  const shown = (await gate.list()).find((row) => row.id === "w-int").digest;
  const answers = await Promise.all(Array.from({ length: 10 }, () => gate.approve("w-int", shown)));
  assert.strictEqual(answers.filter((answer) => answer.ok).length, 1);
  assert.strictEqual(calls.length, 1);
  const events = (await store.db.collection("write_audit").find({ writeId: "w-int" }).sort({ at: 1 }).toArray()).map((row) => row.event);
  assert.deepStrictEqual(events.filter((event, index) => events.indexOf(event) === index), ["sentinel", "approved", "executed"]);
  assert.strictEqual(events.filter((event) => event === "sentinel").length, 1);

  // A card stamped on a real round trip through BSON still verifies after a restart, and a re-opened one does not.
  const bulk = { _id: "w-int-2", status: "proposed", tool: "create-collection", arguments: { database: "mongodbot_scratch", collection: "d" }, target, expectedEffect: "Creates d.", proposedAt: new Date(), askedIn: { kind: "alert_delta" } };
  await store.db.collection("write_approvals").insertOne({ ...bulk, proposalDigest: proposalDigestOf(bulk) });
  await gate.reviewPending();
  const restarted = createWriteGate({ trust: openTrust(tmp.dir), db: store.db, entryOf: () => ({ name: "create-collection", class: "write", arguments: ["collection", "connectionId", "database"] }), scope: { target: { projectId: "p", clusterName: "k", databaseName: "other" }, scratchDatabases: ["mongodbot_scratch"] }, sentinel: null, executor: { execute: async (call) => (calls.push(call), { ok: true, text: "done" }) } });
  const card = (await restarted.list()).find((row) => row.id === "w-int-2");
  assert.strictEqual(card.status, "awaiting_approval", card.unverified);
  assert.strictEqual((await restarted.approve("w-int-2", card.digest)).ok, true);
  await store.db.collection("write_approvals").updateOne({ _id: "w-int-2" }, { $set: { status: "awaiting_approval" } });
  const again = (await restarted.list()).find((row) => row.id === "w-int-2");
  assert.strictEqual(again.status, "unverified");
  assert.strictEqual((await restarted.approve("w-int-2", again.digest)).ok, false);
  assert.strictEqual(calls.length, 2);
  tmp.remove();
});
