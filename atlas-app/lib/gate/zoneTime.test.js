"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { offsetMinutes, localDate, localStamp, assertSupportedZone } = require("./zoneTime");

const ISRAEL = { timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" };
const at = (iso) => Date.parse(iso);

test("summer time starts on Friday 2027-03-26 at 02:00 local: 00:00 UTC", () => {
  assert.strictEqual(offsetMinutes(at("2027-03-25T23:59:59.999Z"), ISRAEL), 120);
  assert.strictEqual(offsetMinutes(at("2027-03-26T00:00:00.000Z"), ISRAEL), 180);
  assert.strictEqual(localStamp(at("2027-03-25T23:59:00Z"), ISRAEL), "2027-03-26 01:59 Israel time");
  assert.strictEqual(localStamp(at("2027-03-26T00:00:00Z"), ISRAEL), "2027-03-26 03:00 Israel time");
});

test("summer time ends on Sunday 2027-10-31 at 02:00 local: 23:00 UTC the evening before", () => {
  assert.strictEqual(offsetMinutes(at("2027-10-30T22:59:59.999Z"), ISRAEL), 180);
  assert.strictEqual(offsetMinutes(at("2027-10-30T23:00:00.000Z"), ISRAEL), 120);
  assert.strictEqual(localStamp(at("2027-10-30T22:59:00Z"), ISRAEL), "2027-10-31 01:59 Israel time");
  assert.strictEqual(localStamp(at("2027-10-30T23:00:00Z"), ISRAEL), "2027-10-31 01:00 Israel time");
});

test("the zone defaults to UTC, and the stamp reads YYYY-MM-DD HH:MM UTC", () => {
  assert.strictEqual(offsetMinutes(at("2026-11-23T11:02:39Z"), {}), 0);
  assert.strictEqual(localStamp(at("2026-11-23T11:02:39Z"), {}), "2026-11-23 11:02 UTC");
  assert.strictEqual(localStamp(at("2027-07-01T11:02:00Z"), { timeZone: "UTC" }), "2027-07-01 11:02 UTC");
});

test("timeZoneLabel names the clock in a stamp, over the zone's name and over an offset's label", () => {
  assert.strictEqual(localStamp(at("2026-11-23T11:02:00Z"), { timeZone: "Asia/Jerusalem" }), "2026-11-23 13:02 Asia/Jerusalem");
  assert.strictEqual(localStamp(at("2026-11-23T11:02:00Z"), { timeZone: "UTC", timeZoneLabel: "server time" }), "2026-11-23 11:02 server time");
  assert.strictEqual(localStamp(at("2026-11-23T11:02:00Z"), { utcOffsetMinutes: 60, timeZoneLabel: "Berlin time" }), "2026-11-23 12:02 Berlin time");
  assert.strictEqual(localStamp(at("2026-11-23T11:02:00Z"), { timeZoneLabel: "" }), "2026-11-23 11:02 UTC");
});

test("an explicit utcOffsetMinutes overrides the zone and is labelled with its offset", () => {
  assert.strictEqual(offsetMinutes(at("2027-07-01T00:00:00Z"), { utcOffsetMinutes: 60 }), 60);
  assert.strictEqual(localStamp(at("2026-11-23T11:02:00Z"), { utcOffsetMinutes: 120 }), "2026-11-23 13:02 UTC+2");
  assert.strictEqual(localStamp(at("2026-11-23T11:02:00Z"), { utcOffsetMinutes: -210 }), "2026-11-23 07:32 UTC-3:30");
  assert.strictEqual(localStamp(at("2026-11-23T11:02:00Z"), { utcOffsetMinutes: 0 }), "2026-11-23 11:02 UTC");
});

test("a config that sets both timeZone and utcOffsetMinutes is refused, not resolved by letting the offset win", () => {
  const both = { timeZone: "Asia/Jerusalem", utcOffsetMinutes: 120 };
  assert.throws(() => offsetMinutes(at("2027-07-01T11:02:00Z"), both), /set timeZone or utcOffsetMinutes, not both/);
  assert.throws(() => localStamp(at("2027-07-01T11:02:00Z"), both), /set timeZone or utcOffsetMinutes, not both/);
  assert.throws(() => offsetMinutes(0, { utcOffsetMinutes: "120" }), /utcOffsetMinutes must be a number/);
  assert.strictEqual(offsetMinutes(at("2027-07-01T11:02:00Z"), { utcOffsetMinutes: 120 }), 120);
});

test("a Date gives the same offset, local date and stamp as its milliseconds", () => {
  const summer = new Date("2027-07-01T11:02:00Z");
  assert.strictEqual(localStamp(summer, ISRAEL), "2027-07-01 14:02 Israel time");
  assert.strictEqual(offsetMinutes(summer, ISRAEL), 180);
  assert.strictEqual(localDate(summer, ISRAEL).getTime(), localDate(summer.getTime(), ISRAEL).getTime());
  assert.strictEqual(localStamp(new Date("2026-11-23T11:02:39Z"), {}), "2026-11-23 11:02 UTC");
  assert.strictEqual(localStamp(new Date("2026-11-23T11:02:00Z"), { utcOffsetMinutes: 120 }), "2026-11-23 13:02 UTC+2");
});

test("only UTC and Asia/Jerusalem are supported zones, and any other is refused by name and pointed at utcOffsetMinutes", () => {
  assertSupportedZone("UTC");
  assertSupportedZone("Asia/Jerusalem");
  assert.throws(() => assertSupportedZone("Europe/Berlin"), /timeZone must be UTC or Asia\/Jerusalem \(any other zone is utcOffsetMinutes\), got Europe\/Berlin/);
  assert.throws(() => offsetMinutes(0, { timeZone: "Europe/Berlin" }), /Europe\/Berlin/);
});

test("the in-code rule agrees with the ICU Asia/Jerusalem zone of the test's Node at every transition from 2013 to 2040 and at ordinary instants", () => {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Jerusalem", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  const icuOffset = (ms) => {
    const p = {};
    parts.formatToParts(new Date(ms)).forEach((x) => {
      p[x.type] = x.value;
    });
    return (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - Math.floor(ms / 60000) * 60000) / 60000;
  };
  for (let year = 2013; year <= 2040; year++) {
    for (let month = 0; month < 12; month++) {
      for (let day = 1; day <= 28; day += 3) {
        const ms = Date.UTC(year, month, day, 12, 0);
        assert.strictEqual(offsetMinutes(ms, ISRAEL), icuOffset(ms), new Date(ms).toISOString());
      }
    }
    const march = Date.UTC(year, 2, 23);
    for (let d = 0; d < 8; d++) {
      for (let h = 0; h < 24; h++) {
        const ms = march + d * 86400000 + h * 3600000;
        assert.strictEqual(offsetMinutes(ms, ISRAEL), icuOffset(ms), new Date(ms).toISOString());
      }
    }
    const october = Date.UTC(year, 9, 24);
    for (let d = 0; d < 9; d++) {
      for (let h = 0; h < 24; h++) {
        const ms = october + d * 86400000 + h * 3600000;
        assert.strictEqual(offsetMinutes(ms, ISRAEL), icuOffset(ms), new Date(ms).toISOString());
      }
    }
  }
});
