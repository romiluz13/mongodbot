import assert from "node:assert";
import test from "node:test";

import { tempDir } from "./testSupport.mjs";
import { guardWrites, takeNotices, turnWritesOff, writesOffReason } from "./writesOff.mjs";

test("writes turned off stay off, are told once, and refuse an Approve without reaching the gate", async (t) => {
  const tmp = tempDir();
  t.after(() => tmp.remove());
  const approved = [];
  const gate = { warning: null, approve: async (id) => (approved.push(id), { ok: true }), list: async () => [] };
  const guarded = guardWrites(gate, { now: async () => writesOffReason(tmp.dir), shown: () => writesOffReason(tmp.dir) });
  assert.deepStrictEqual(await guarded.approve("a", "d"), { ok: true });
  turnWritesOff(tmp.dir, "the container x mounts /y.");
  turnWritesOff(tmp.dir, "the container x mounts /y.");
  const refused = await guarded.approve("b", "d");
  assert.deepStrictEqual([refused.ok, refused.code], [false, "writes_off"]);
  assert.match(refused.message, /^Not run: writes are off\. the container x mounts \/y\./);
  assert.match(guarded.warning, /writes are off/i);
  assert.deepStrictEqual(approved, ["a"]);
  const told = [];
  const trust = { notice: (cause, text) => told.push(text) };
  takeNotices(tmp.dir, trust);
  takeNotices(tmp.dir, trust);
  assert.strictEqual(told.length, 1);
  assert.match(told[0], /^Runner notice: MongoDBot turned writes off, because the container x mounts \/y\./);
  assert.match(told[0], /delete .*writes-off/);
});
