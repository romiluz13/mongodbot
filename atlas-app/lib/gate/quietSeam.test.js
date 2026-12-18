"use strict";

const test = require("node:test");
const assert = require("node:assert");
const gateLib = require("./index");

const CONFIG = { quietHours: { start: "22:00", end: "07:00" }, utcOffsetMinutes: 120 };

test("lib/gate exports the quiet-hours rule so deliver shares the gate's configuration", () => {
  assert.strictEqual(typeof gateLib.isQuiet, "function");
  assert.strictEqual(gateLib.isQuiet(Date.parse("2026-11-21T20:30:00Z"), CONFIG), true);
  assert.strictEqual(gateLib.isQuiet(Date.parse("2026-11-21T04:59:00Z"), CONFIG), true);
  assert.strictEqual(gateLib.isQuiet(Date.parse("2026-11-21T05:00:00Z"), CONFIG), false);
  assert.strictEqual(gateLib.isQuiet(Date.parse("2026-11-21T19:59:00Z"), CONFIG), false);
  assert.strictEqual(gateLib.isQuiet(Date.parse("2026-11-21T03:00:00Z"), { quietHours: null, utcOffsetMinutes: 0 }), false);
});

const ISRAEL = { quietHours: { start: "22:00", end: "07:00" }, timeZone: "Asia/Jerusalem" };

test("quiet hours follow Israel wall-clock time: winter UTC+2 and summer UTC+3", () => {
  const quiet = (iso) => gateLib.isQuiet(Date.parse(iso), ISRAEL);
  assert.strictEqual(quiet("2026-11-21T04:59:00Z"), true);
  assert.strictEqual(quiet("2026-11-21T05:00:00Z"), false);
  assert.strictEqual(quiet("2026-11-21T19:59:00Z"), false);
  assert.strictEqual(quiet("2026-11-21T20:00:00Z"), true);
  assert.strictEqual(quiet("2027-07-01T03:59:00Z"), true);
  assert.strictEqual(quiet("2027-07-01T04:00:00Z"), false);
  assert.strictEqual(quiet("2027-07-01T04:30:00Z"), false);
  assert.strictEqual(quiet("2027-07-01T18:59:00Z"), false);
  assert.strictEqual(quiet("2027-07-01T19:00:00Z"), true);
  assert.strictEqual(quiet("2027-07-01T19:30:00Z"), true);
});

test("an explicit utcOffsetMinutes alone decides, and one set beside a zone is refused", () => {
  const fixed = { quietHours: { start: "22:00", end: "07:00" }, utcOffsetMinutes: 120 };
  assert.strictEqual(gateLib.isQuiet(Date.parse("2027-07-01T04:30:00Z"), fixed), true);
  assert.throws(() => gateLib.isQuiet(Date.parse("2027-07-01T04:30:00Z"), Object.assign({ timeZone: "Asia/Jerusalem" }, fixed)), /set timeZone or utcOffsetMinutes, not both/);
});
