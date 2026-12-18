"use strict";

// The clock for every time MongoDBot shows or compares: UTC unless the config says otherwise. App Services Functions document
// no Intl or time zone data (functions/javascript-support.md lists no Intl; the runtime is held to Node 10.18.1 APIs), so a zone
// with daylight saving needs its rule written out. Config: timeZone is "UTC" (the default) or "Asia/Jerusalem", the one rule
// written out below; any other zone is utcOffsetMinutes, a fixed offset. timeZoneLabel is what a stamp calls the clock
// (default: the zone's name, or the offset as UTC+2).
// Rule for Asia/Jerusalem, from the IANA tz database "asia" file (Rule Zion, 2013 to max): summer time (UTC+3) runs from the
// Friday on or after March 23 at 02:00 local standard time to the last Sunday of October at 02:00 local summer time; otherwise UTC+2.
// lib/gate/zoneTime.js is the source; lib/deadman and lib/poll hold byte-identical copies because a package cannot require a sibling.
const UTC = "UTC";
const ISRAEL = "Asia/Jerusalem";
const HOUR = 3600000;
const STANDARD_MINUTES = 120;
const SUMMER_MINUTES = 180;

function summerStart(year) {
  const fridayOffset = (5 - new Date(Date.UTC(year, 2, 23)).getUTCDay() + 7) % 7;
  return Date.UTC(year, 2, 23 + fridayOffset, 2) - 2 * HOUR;
}

function summerEnd(year) {
  return Date.UTC(year, 9, 31 - new Date(Date.UTC(year, 9, 31)).getUTCDay(), 2) - 3 * HOUR;
}

function assertSupportedZone(zone) {
  if (zone !== UTC && zone !== ISRAEL) throw new Error("timeZone must be " + UTC + " or " + ISRAEL + " (any other zone is utcOffsetMinutes), got " + zone);
}

// A zone follows summer time and an offset does not, so a config that names both has no right answer: refuse it.
function assertClock(config) {
  const hasOffset = config.utcOffsetMinutes !== undefined;
  if (hasOffset && typeof config.utcOffsetMinutes !== "number") throw new Error("utcOffsetMinutes must be a number");
  if (hasOffset && config.timeZone !== undefined) throw new Error("set timeZone or utcOffsetMinutes, not both");
  if (config.timeZone !== undefined) assertSupportedZone(config.timeZone);
}

function millis(at) {
  return at instanceof Date ? at.getTime() : at;
}

function offsetMinutes(at, config) {
  assertClock(config);
  if (typeof config.utcOffsetMinutes === "number") return config.utcOffsetMinutes;
  if (config.timeZone !== ISRAEL) return 0;
  const ms = millis(at);
  const year = new Date(ms).getUTCFullYear();
  return ms >= summerStart(year) && ms < summerEnd(year) ? SUMMER_MINUTES : STANDARD_MINUTES;
}

function offsetLabel(minutes) {
  if (!minutes) return "UTC";
  const abs = minutes < 0 ? -minutes : minutes;
  const rest = abs % 60;
  return "UTC" + (minutes < 0 ? "-" : "+") + (abs - rest) / 60 + (rest ? ":" + (rest < 10 ? "0" + rest : rest) : "");
}

// A wall-clock instant read with the getUTC* methods: at shifted by the offset in force at at.
function localDate(at, config) {
  return new Date(millis(at) + offsetMinutes(at, config) * 60000);
}

function zoneLabel(config) {
  if (typeof config.timeZoneLabel === "string" && config.timeZoneLabel !== "") return config.timeZoneLabel;
  if (typeof config.utcOffsetMinutes === "number") return offsetLabel(config.utcOffsetMinutes);
  return config.timeZone === ISRAEL ? ISRAEL : UTC;
}

function localStamp(at, config) {
  const label = zoneLabel(config);
  return localDate(at, config).toISOString().slice(0, 16).replace("T", " ") + " " + label;
}

module.exports = { UTC, ISRAEL, zoneLabel, offsetMinutes, localDate, localStamp, assertSupportedZone, assertClock };
