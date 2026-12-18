import assert from "node:assert/strict";
import test from "node:test";

import { maskAddressPasswords } from "./addressMask.mjs";
import { maskLog } from "./stackLog.mjs";
import { maskExported, maskForDisplay, maskText } from "./writeScope.mjs";
import { timedCall } from "./testSupport.mjs";

const MODULE_URL = new URL("./addressMask.mjs", import.meta.url).href;
const LIMIT_MS = 1000;
const lineOf = (unit, length) => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);

// What a line can repeat so that a rule which reads the scheme before "://" backtracks over it ("pa-" took 740 ms
// at 64,000 characters and 2.9 s at 128,000 with no bound on the scheme).
const SHAPES = {
  "hyphenated words": (n) => lineOf("pa-", n),
  "scheme and colon": (n) => lineOf("a://b:", n),
  "slashes": (n) => lineOf("://", n),
  "name and colons": (n) => lineOf("://a:b:", n),
  "long names": (n) => lineOf("://" + "x".repeat(200) + ":" + "y".repeat(400) + " ", n),
  "host run": (n) => "a://" + lineOf("x", n - 4),
  "an ordinary line": (n) => lineOf("2026-12-06T10:00:00Z INFO request handled in 12 ms\n", n),
};

test("the address rule takes under a second on 64,000 and 128,000 characters, whatever the text repeats", async () => {
  for (const size of [64000, 128000]) {
    for (const [name, make] of Object.entries(SHAPES)) {
      const { ms } = await timedCall(MODULE_URL, "maskAddressPasswords", make(size));
      assert.ok(ms < LIMIT_MS, name + " at " + size + ": " + ms + " ms");
    }
  }
});

test("the password after any scheme is hidden: the length of the scheme is no boundary", () => {
  for (const scheme of [1, 31, 32, 33, 100, 5000]) {
    const text = "see " + "a".repeat(scheme) + "://user:hunter2@host:27017/db ok";
    assert.strictEqual(maskAddressPasswords(text), "see " + "a".repeat(scheme) + "://user:***@host:27017/db ok", "scheme of " + scheme);
  }
  assert.strictEqual(maskAddressPasswords("mongodb+srv://u:p%40ss@cluster0.example.net/db"), "mongodb+srv://u:***@cluster0.example.net/db");
});

test("addresses without a password, and text that only looks like one, are left as written", () => {
  for (const text of ["https://example.com:8443/path", "mongodb://host1:27017,host2:27017/db", "ssh://git@example.com/org/repo", "listening on 0.0.0.0:3000", "a:b@c without a scheme", "http://[::1]:3000/x"]) {
    assert.strictEqual(maskAddressPasswords(text), text);
  }
});

test("the card, the export and the failed-start log hide an address password by the one rule", () => {
  const long = "x".repeat(40) + "://user:hunter2@host/db";
  assert.ok(!maskText(long).includes("hunter2"));
  assert.ok(!maskLog(long).includes("hunter2"));
  assert.ok(!JSON.stringify(maskExported({ url: long, nested: [long] })).includes("hunter2"));
  assert.ok(!JSON.stringify(maskForDisplay("find", { filter: { url: long } })).includes("hunter2"));
});

test("a password after an empty user name (redis://:password@host) is hidden (303 INFO 4)", () => {
  assert.strictEqual(maskAddressPasswords("cache redis://:hunter2@host:6379/0 up"), "cache redis://:***@host:6379/0 up");
  assert.strictEqual(maskAddressPasswords("rediss://:hunter2@host:6379"), "rediss://:***@host:6379");
});
