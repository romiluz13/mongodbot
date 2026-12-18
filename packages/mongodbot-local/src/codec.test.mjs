import assert from "node:assert";
import test, { after, before } from "node:test";

import { BSON } from "mongodb";

import { decode, encode } from "./codec.mjs";
import { runFunction } from "./runner.mjs";
import { NODE10, node10Skip, openStore, storeSkip, tempDir, writeFunction } from "./testSupport.mjs";

const { ObjectId, Decimal128, Long, Binary } = BSON;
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
  const file = writeFunction(tmp.dir, name, `exports = async function (...args) { const c = context.services.get("mongodb-atlas").db("${store.dbName}").collection("items"); ${body} };`);
  return runFunction({ file, args, client: store.client, allowedDatabases: [store.dbName], node10: NODE10 });
}

test("a Date in a filter and in a document is a real BSON Date, so $lte compares dates", options, async () => {
  const result = await run("dates", `
    await c.insertOne({ _id: "old", at: new Date("2026-01-01T00:00:00.000Z") });
    await c.insertOne({ _id: "new", at: new Date("2026-06-01T00:00:00.000Z") });
    const due = await c.find({ at: { $lte: new Date("2026-03-01T00:00:00.000Z") } }).toArray();
    return { due: due.map((d) => d._id), atIsDate: Object.prototype.toString.call(due[0].at), ms: due[0].at.getTime() };`);
  assert.deepStrictEqual(result.value, { due: ["old"], atIsDate: "[object Date]", ms: Date.parse("2026-01-01T00:00:00.000Z") });
  const stored = await store.db.collection("items").findOne({ _id: "new" });
  assert.ok(stored.at instanceof Date, "the driver stored a BSON Date, not a string");
});

test("a Date passed in as an argument, and a Date the Function returns, cross the boundary as Dates", options, async () => {
  const when = new Date("2026-11-22T07:00:00.123Z");
  const result = await run("dateArgs", `return { echoed: args[0], plusOne: new Date(args[0].getTime() + 1) };`, [when]);
  assert.ok(result.value.echoed instanceof Date);
  assert.strictEqual(result.value.echoed.getTime(), when.getTime());
  assert.strictEqual(result.value.plusOne.getTime(), when.getTime() + 1);
});

test("an ObjectId read by the Function encodes back to the same ObjectId in a filter and in the result", options, async () => {
  const id = new ObjectId();
  await store.db.collection("items").insertOne({ _id: id, label: "oid" });
  const result = await run("oid", `
    const doc = await c.findOne({ label: "oid" });
    const again = await c.findOne({ _id: doc._id });
    const updated = await c.updateOne({ _id: doc._id }, { $set: { seen: true } });
    return { id: doc._id, matched: again !== null, updated: updated.matchedCount, text: String(doc._id) };`);
  assert.ok(result.value.id instanceof ObjectId);
  assert.strictEqual(result.value.id.toHexString(), id.toHexString());
  assert.deepStrictEqual([result.value.matched, result.value.updated, result.value.text], [true, 1, id.toHexString()]);
  assert.strictEqual((await store.db.collection("items").findOne({ _id: id })).seen, true);
});

test("undefined becomes null, as the driver's default does", options, async () => {
  const result = await run("undef", `await c.insertOne({ _id: "u", a: undefined }); return await c.findOne({ _id: "u" });`);
  assert.deepStrictEqual(result.value, { _id: "u", a: null });
});

test("any other $-typed value throws unsupported, from the child and from the parent", options, async () => {
  const fromChild = {
    numberLong: `await c.insertOne({ _id: "t", n: { $numberLong: "1" } });`,
    binary: `await c.insertOne({ _id: "t", n: { $binary: { base64: "AA==", subType: "00" } } });`,
    regexp: `await c.findOne({ n: /a/ });`,
    nonFinite: `await c.insertOne({ _id: "t", n: NaN });`,
    fn: `await c.insertOne({ _id: "t", n: function () {} });`,
    badDate: `await c.insertOne({ _id: "t", n: new Date("nope") });`,
  };
  for (const [name, body] of Object.entries(fromChild)) {
    const result = await run("typed-" + name, body);
    assert.strictEqual(result.ok, false, name);
    assert.match(result.error.message, /^unsupported/, name);
  }
  await store.db.collection("items").insertOne({ _id: "dec", n: Decimal128.fromString("1.5") });
  await store.db.collection("items").insertOne({ _id: "bin", n: new Binary(Buffer.from("x")) });
  await store.db.collection("items").insertOne({ _id: "long", n: Long.fromString("9007199254740993") });
  for (const id of ["dec", "bin", "long"]) {
    const result = await run("read-" + id, `return await c.findOne({ _id: ${JSON.stringify(id)} });`);
    assert.strictEqual(result.ok, false, id);
    assert.match(result.error.message, /^unsupported/, id);
  }
  assert.throws(() => decode({ n: { $numberInt: "1" } }), /^Error: unsupported/);
  assert.throws(() => decode({ n: { $date: { $numberLong: "1" } } }), /^Error: unsupported/);
  assert.throws(() => encode({ n: Decimal128.fromString("1") }), /^Error: unsupported/);
});

test("a Function that returns a value the codec refuses fails with unsupported at once, not at the 300 s kill", options, async () => {
  const file = writeFunction(tmp.dir, "returns-error", `exports = async function () { return { cause: "x", err: new Error("boom") }; };`);
  const started = Date.now();
  const result = await runFunction({ file, client: null, allowedDatabases: [], node10: NODE10, timeoutMs: 5000 });
  assert.strictEqual(result.ok, false);
  assert.notStrictEqual(result.killed, true);
  assert.match(result.error.message, /^unsupported/);
  assert.strictEqual(result.error.code, "unsupported");
  assert.ok(Date.now() - started < 4000);
});

test("a $regex filter that carries other operators beside $options throws unsupported instead of losing them", () => {
  assert.throws(() => decode({ name: { $regex: "ab", $options: "i", $exists: true } }), /^Error: unsupported/);
  assert.throws(() => decode({ name: { $regex: "ab", $ne: "abc" } }), /^Error: unsupported/);
});

test("operator keys that only look like types pass through: $in, $lte, $set, $regex", options, async () => {
  const result = await run("operators", `
    await c.insertOne({ _id: "op1", n: 1, s: "abc" });
    return {
      in: (await c.find({ n: { $in: [1, 2] } }).toArray()).length,
      regex: (await c.find({ s: { $regex: "^a", $options: "i" } }).toArray()).length,
    };`);
  assert.deepStrictEqual(result.value, { in: 1, regex: 1 });
});

test("the parent codec round-trips Dates and ObjectIds", () => {
  const value = { at: new Date("2026-01-02T03:04:05.006Z"), id: new ObjectId(), list: [1, "a", null, true], nested: { n: 1.5 } };
  assert.deepStrictEqual(decode(encode(value)), value);
  assert.deepStrictEqual(encode({ at: new Date("2026-01-02T03:04:05.006Z") }), { at: { $date: "2026-01-02T03:04:05.006Z" } });
});
