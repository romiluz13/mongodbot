import assert from "node:assert";
import test, { after, before } from "node:test";

import { runFunction } from "./runner.mjs";
import { NODE10, node10Skip, openStore, storeSkip, tempDir, writeFunction } from "./testSupport.mjs";

const skip = node10Skip() || (await storeSkip());
const options = skip ? { skip } : {};

let store;
let tmp;
before(async () => {
  if (skip) return;
  store = await openStore();
  tmp = tempDir();
});
after(async () => {
  if (store) await store.close();
  if (tmp) tmp.remove();
});

async function run(name, body, args = []) {
  const file = writeFunction(tmp.dir, name, `exports = async function () { const c = context.services.get("mongodb-atlas").db("${store.dbName}").collection("items"); ${body} };`);
  return runFunction({ file, args, client: store.client, allowedDatabases: [store.dbName], node10: NODE10 });
}

test("the child runs the Function on the Node 10 engine, which has none of the later built-ins", options, async () => {
  const result = await run("engine", 'return { fromEntries: typeof Object.fromEntries, flat: typeof [].flat, globalThis: typeof globalThis };');
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(result.value, { fromEntries: "undefined", flat: "undefined", globalThis: "undefined" });
});

test("findOne resolves the first match, or null", options, async () => {
  const result = await run("findOne", `
    await c.insertOne({ _id: "a", n: 1 });
    return { hit: await c.findOne({ _id: "a" }), miss: await c.findOne({ _id: "nope" }) };`);
  assert.deepStrictEqual(result.value, { hit: { _id: "a", n: 1 }, miss: null });
});

test("find with sort and limit resolves an array through toArray; next walks the cursor and ends with undefined", options, async () => {
  const result = await run("find", `
    await c.insertOne({ _id: "f1", g: "x", n: 3 });
    await c.insertOne({ _id: "f2", g: "x", n: 1 });
    await c.insertOne({ _id: "f3", g: "x", n: 2 });
    const top2 = await c.find({ g: "x" }).sort({ n: -1 }).limit(2).toArray();
    const cursor = c.find({ g: "x" }).sort({ n: 1 });
    const first = await cursor.next();
    const second = await cursor.next();
    const third = await cursor.next();
    const done = await cursor.next();
    return { top2: top2.map((d) => d._id), order: [first._id, second._id, third._id], done: done === undefined, none: (await c.find({ g: "none" }).toArray()).length };`);
  assert.deepStrictEqual(result.value, { top2: ["f1", "f3"], order: ["f2", "f3", "f1"], done: true, none: 0 });
});

test("insertOne resolves { insertedId }", options, async () => {
  const result = await run("insertOne", `return await c.insertOne({ _id: "ins1", n: 1 });`);
  assert.deepStrictEqual(result.value, { insertedId: "ins1" });
});

test("updateOne resolves { matchedCount, modifiedCount } and adds upsertedId only for an upsert that inserted", options, async () => {
  const result = await run("updateOne", `
    const upserted = await c.updateOne({ _id: "u1" }, { $set: { n: 1 } }, { upsert: true });
    const matched = await c.updateOne({ _id: "u1" }, { $set: { n: 2 } });
    const none = await c.updateOne({ _id: "u-none" }, { $set: { n: 2 } });
    const same = await c.updateOne({ _id: "u1" }, { $set: { n: 2 } }, { upsert: true });
    return { upserted, matched, none, same, doc: await c.findOne({ _id: "u1" }) };`);
  assert.deepStrictEqual(result.value, {
    upserted: { matchedCount: 0, modifiedCount: 0, upsertedId: "u1" },
    matched: { matchedCount: 1, modifiedCount: 1 },
    none: { matchedCount: 0, modifiedCount: 0 },
    same: { matchedCount: 1, modifiedCount: 0 },
    doc: { _id: "u1", n: 2 },
  });
});

test("findOneAndUpdate returns the pre-update document by default, the updated one with returnNewDocument, and null on no match", options, async () => {
  const result = await run("findOneAndUpdate", `
    await c.insertOne({ _id: "m1", used: 0 });
    const before = await c.findOneAndUpdate({ _id: "m1" }, { $inc: { used: 1 } });
    const after = await c.findOneAndUpdate({ _id: "m1" }, { $inc: { used: 1 } }, { returnNewDocument: true });
    const guarded = await c.findOneAndUpdate({ _id: "m1", used: { $lt: 2 } }, { $inc: { used: 1 } }, { returnNewDocument: true });
    return { before, after, guarded };`);
  assert.deepStrictEqual(result.value, { before: { _id: "m1", used: 0 }, after: { _id: "m1", used: 2 }, guarded: null });
});

test("any other method or option throws unsupported, and the driver was never called", options, async () => {
  const cases = {
    deleteOne: `await c.deleteOne({});`,
    aggregate: `await c.aggregate([]);`,
    findProjection: `await c.find({}, { n: 1 });`,
    findOneProjection: `await c.findOne({}, { n: 1 });`,
    cursorSkip: `await c.find({}).skip(1).toArray();`,
    updateOption: `await c.updateOne({ _id: "x" }, { $set: { n: 1 } }, { upsert: true, bypassDocumentValidation: true });`,
    findOneAndUpdateOption: `await c.findOneAndUpdate({ _id: "x" }, { $set: { n: 1 } }, { upsert: true });`,
    findOption: `await c.find({}).sort({ n: 1 }).hint({ n: 1 }).toArray();`,
  };
  for (const [name, body] of Object.entries(cases)) {
    const result = await run("unsupported-" + name, body);
    assert.strictEqual(result.ok, false, name);
    assert.match(result.error.message, /^unsupported/, name);
  }
  assert.strictEqual(await store.db.collection("items").findOne({ _id: "x" }), null);
});

test("a database outside the allowed list is refused", options, async () => {
  const file = writeFunction(tmp.dir, "otherDb", `exports = async function () { return context.services.get("mongodb-atlas").db("admin").collection("x").findOne({}); };`);
  const result = await runFunction({ file, client: store.client, allowedDatabases: [store.dbName], node10: NODE10 });
  assert.strictEqual(result.ok, false);
  assert.match(result.error.message, /^database_not_allowed/);
});
