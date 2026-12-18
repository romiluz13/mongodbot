import assert from "node:assert";
import test from "node:test";

import { ERROR_CUT, createLogger, redactor } from "./logger.mjs";
import * as runner from "./runner.mjs";
import { NODE10, node10Skip, tempDir, writeFunction } from "./testSupport.mjs";

const { runFunction } = runner;
const MIB = 1024 * 1024;

const SECRET = "7391Q4WX8J2KZ5Q9H7XQW3J";
const leaks = (text, secret = SECRET) => {
  for (let at = 0; at + 4 <= secret.length; at++) if (text.includes(secret.slice(at, at + 4))) return secret.slice(at, at + 4);
  return null;
};

test("a child's stderr is held to a bound whatever the size of the pieces, and what it says last is kept", () => {
  const { STDERR_KEEP, stderrTail } = runner;
  assert.ok(STDERR_KEEP > 0 && STDERR_KEEP <= 64 * 1024, String(STDERR_KEEP));
  const tail = stderrTail();
  const began = performance.now();
  const piece = "n".repeat(64 * 1024);
  for (let sent = 0; sent < 256 * MIB; sent += piece.length) tail.add(piece);
  for (let sent = 0; sent < 1 * MIB; sent++) tail.add("z");
  tail.add("\nFATAL: out of memory\n");
  assert.ok(tail.size() <= 3 * STDERR_KEEP, "holds " + tail.size() + " characters");
  assert.ok(performance.now() - began < 5000, "took " + Math.round(performance.now() - began) + " ms");
  const said = tail.said(300);
  const dropped = Number(/^\[(\d+) characters of earlier output left out\] /.exec(said)?.[1]);
  const written = 257 * MIB + "\nFATAL: out of memory\n".length;
  assert.ok(dropped >= written - 2 * STDERR_KEEP && dropped <= written - STDERR_KEEP, said);
  assert.ok(said.length <= 300, said.length + " characters");
  assert.ok(said.endsWith("FATAL: out of memory"), said);
});

test("a short stderr is shown whole and trimmed; a longer one shows its start, its fatal line and its end, within the room", () => {
  const { stderrTail } = runner;
  const small = stderrTail();
  small.add("\n  boom: ");
  small.add("the disk is full \n\n");
  assert.strictEqual(small.said(300), "boom: the disk is full");
  assert.strictEqual(stderrTail().said(300), "");
  const long = stderrTail();
  long.add("first words " + "a".repeat(250) + "\n" + "b".repeat(250) + " last words");
  const said = long.said(300);
  assert.ok(said.length <= 300 && said.startsWith("first words aaa") && said.endsWith("bbb last words"), said);
  assert.ok(!said.includes("characters of earlier output"), "nothing was dropped: " + said);
});

test("a Node 10 fatal line survives what was dropped before it: the last line that names an error or a fatal is shown in front of the end", () => {
  const { stderrTail } = runner;
  const tail = stderrTail();
  tail.add("noise line " + "n".repeat(80) + "\n");
  for (let sent = 0; sent < 200 * 1024; sent += 91) tail.add("noise line " + "n".repeat(80) + "\n");
  tail.add("<--- Last few GCs --->\n[1:0x1] 5 ms: Mark-sweep 31.5 (33.0) -> 31.5 (33.0) MB\n");
  tail.add("FATAL ERROR: CALL_AND_RETRY_LAST Allocation failed - JavaScript heap out of memory\n");
  for (let frame = 1; frame <= 40; frame++) tail.add(" " + frame + ": 0x" + (0x8fb090 + frame * 4096).toString(16) + " v8::internal::Heap::CollectGarbage(int) [/opt/node/bin/node]\n");
  const said = tail.said(300);
  assert.ok(said.length <= 300, said.length + " characters");
  assert.match(said, /FATAL ERROR: CALL_AND_RETRY_LAST Allocation failed - JavaScript heap out of memory/);
  assert.match(said, /^\[\d+ characters of earlier output left out\] /);
  assert.ok(said.endsWith("[/opt/node/bin/node]"), said);
  const hostile = stderrTail();
  hostile.add("Error: " + "x".repeat(MIB) + "\n" + "y".repeat(100));
  assert.ok(hostile.said(300).length <= 300);
});

test("the notice never shows a fragment of a secret, at any offset of the secret across the cut, and still ends with the last words", () => {
  const { stderrTail } = runner;
  const redact = redactor([SECRET]);
  for (let after = 0; after <= 460; after++) {
    const tail = stderrTail(undefined, redact);
    tail.add("n".repeat(40 * 1024) + "\n");
    tail.add("n ".repeat(2000) + SECRET + " ".repeat(after % 3) + "n".repeat(after) + " and these are the last words");
    const said = tail.said(300);
    assert.strictEqual(leaks(said), null, "offset " + after + ": " + said);
    assert.ok(said.length <= 300 && said.endsWith(" and these are the last words"), "offset " + after + ": " + said);
  }
});

test("a secret that the oldest cut of the held text splits is never shown, whichever of its characters the cut leaves", () => {
  const { stderrTail } = runner;
  const keep = 2048;
  for (let split = 1; split < SECRET.length; split++) {
    const before = keep + 1 - split;
    const tail = stderrTail(keep, redactor([SECRET]));
    tail.add("n".repeat(before) + SECRET + "n".repeat(2 * keep + 1 - before - SECRET.length));
    assert.strictEqual(tail.size(), keep);
    assert.strictEqual(leaks(tail.said(300)), null, "split " + split + ": " + tail.said(300));
  }
});

const skip = node10Skip();

function logLine(message) {
  const lines = [];
  createLogger({ write: (line) => lines.push(line), secrets: [SECRET] }).log("function", { function: "poll", ok: false, error: message });
  return lines[0];
}

test("a Function that writes 2 MB to stderr and dies reports its exit, the note of what was left out, the fatal line and the last it said", { skip }, async () => {
  const tmp = tempDir();
  try {
    const file = writeFunction(tmp.dir, "flood", `exports = async function () {
      var p = context.constructor.constructor("return process")();
      var line = "noise line " + "x".repeat(88) + "\\n";
      for (var i = 0; i < 20000; i++) p.stderr.write(line);
      p.stderr.write("FATAL: disk full at step 7\\n", function () { p.exit(3); });
      return new Promise(function () {});
    };`);
    const result = await runFunction({ file, node10: NODE10, client: null, allowedDatabases: [] });
    const written = ("noise line " + "x".repeat(88) + "\n").repeat(20000) + "FATAL: disk full at step 7\n";
    assert.strictEqual(result.ok, false);
    const match = /^child_exited: 3 \[(\d+) characters of earlier output left out\] /.exec(result.error.message);
    assert.ok(match && Number(match[1]) <= written.length - 16 * 1024, result.error.message);
    assert.ok(result.error.message.length <= ERROR_CUT && result.error.message.endsWith("FATAL: disk full at step 7"), result.error.message);
  } finally {
    tmp.remove();
  }
});

test("the log of a Function that died after 40 KiB of stderr ends with its last words and shows no fragment of its secret, whatever the offset", { skip, timeout: 60000 }, async () => {
  const tmp = tempDir();
  try {
    const file = writeFunction(tmp.dir, "leaky", `exports = async function (arg) {
      var p = context.constructor.constructor("return process")();
      var line = "noise line " + "x".repeat(88) + "\\n";
      for (var i = 0; i < 400; i++) p.stderr.write(line);
      p.stderr.write("could not sign in with " + context.values.get("apiToken") + new Array(arg.after + 1).join("."), function () { p.stderr.write(" and then the disk was full", function () { p.exit(3); }); });
      return new Promise(function () {});
    };`);
    for (let after = 0; after <= 420; after += 7) {
      const result = await runFunction({ file, args: [{ after }], values: { apiToken: SECRET }, node10: NODE10, client: null, allowedDatabases: [] });
      const line = logLine(result.error.message);
      assert.strictEqual(leaks(line), null, "after " + after + ": " + line);
      assert.ok(line.endsWith("and then the disk was full"), "after " + after + ": " + line);
    }
  } finally {
    tmp.remove();
  }
});

test("a Node 10 Function that runs out of heap after 40 KiB of stderr still shows the heap line in the log", { skip, timeout: 60000 }, async () => {
  const tmp = tempDir();
  try {
    const file = writeFunction(tmp.dir, "oom", `exports = async function () {
      var p = context.constructor.constructor("return process")();
      p.mainModule.require("v8").setFlagsFromString("--max-old-space-size=32");
      p.stderr.write(new Array(40 * 1024).join("n") + "\\n", function () {
        var keep = [];
        for (;;) keep.push(new Array(1000).join("x") + Math.random());
      });
      return new Promise(function () {});
    };`);
    const result = await runFunction({ file, node10: NODE10, client: null, allowedDatabases: [] });
    assert.strictEqual(result.ok, false);
    assert.match(logLine(result.error.message), /JavaScript heap out of memory/);
  } finally {
    tmp.remove();
  }
});

test("a Function that writes 16 MB to stderr and finishes still returns its value", { skip, timeout: 60000 }, async () => {
  const tmp = tempDir();
  try {
    const file = writeFunction(tmp.dir, "chatty", `exports = async function () {
      var p = context.constructor.constructor("return process")();
      var piece = "e".repeat(8 * 1024) + "\\n";
      for (var i = 0; i < 2048; i++) p.stderr.write(piece);
      return "finished";
    };`);
    const result = await runFunction({ file, node10: NODE10, client: null, allowedDatabases: [] });
    assert.deepStrictEqual([result.ok, result.value], [true, "finished"]);
  } finally {
    tmp.remove();
  }
});
