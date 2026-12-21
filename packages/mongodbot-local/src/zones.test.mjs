import assert from "node:assert";
import { mkdirSync } from "node:fs";
import path from "node:path";
import test, { after, before } from "node:test";

import { createLogger } from "./logger.mjs";
import { createRuntime } from "./runtime.mjs";
import { NODE10, node10Skip, openStore, storeSkip, tempDir, writeFunction } from "./testSupport.mjs";
import { createTrust } from "./trust.mjs";
import { liveClock, zonedGateConfig } from "./zones.mjs";

const at = (iso) => Date.parse(iso);

test("a zone the Functions do not write out becomes the offset in force at that moment, with a label that names it", () => {
  const config = { timeZone: "America/New_York", quietHours: { start: "22:00", end: "07:00" } };
  assert.deepStrictEqual(zonedGateConfig(config, at("2027-01-15T12:00:00Z")), { utcOffsetMinutes: -300, timeZoneLabel: "America/New_York (UTC-5)", quietHours: config.quietHours });
  assert.strictEqual(zonedGateConfig(config, at("2027-03-14T06:59:00Z")).utcOffsetMinutes, -300);
  assert.strictEqual(zonedGateConfig(config, at("2027-03-14T07:00:00Z")).utcOffsetMinutes, -240);
  assert.strictEqual(zonedGateConfig({ timeZone: "Asia/Kolkata", timeZoneLabel: "India" }, at("2027-01-15T12:00:30Z")).timeZoneLabel, "India (UTC+5:30)");
  assert.strictEqual(zonedGateConfig({ timeZone: "Europe/London" }, at("2027-01-15T00:00:00Z")).timeZoneLabel, "Europe/London (UTC)");
  for (const same of [{ timeZone: "UTC" }, { timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" }, { utcOffsetMinutes: 60 }, {}, { timeZone: "Europe/Paris", utcOffsetMinutes: 60 }]) {
    assert.strictEqual(zonedGateConfig(same), same);
  }
  assert.throws(() => zonedGateConfig({ timeZone: "Mars/Olympus_Mons" }), /not an IANA time zone/);
  let now = at("2027-01-15T12:00:00Z");
  const clock = liveClock(config, () => now);
  assert.strictEqual(clock.utcOffsetMinutes, -300);
  now = at("2027-07-15T12:00:00Z");
  assert.deepStrictEqual(JSON.parse(JSON.stringify(clock)), { quietHours: config.quietHours, utcOffsetMinutes: -240, timeZoneLabel: "America/New_York (UTC-4)" });
});

const skip = (await storeSkip()) || node10Skip();
let store;
before(async () => {
  if (!skip) store = await openStore();
});
after(async () => {
  if (store) await store.close();
});

test("the runner gives a Function the offset in force, not the zone name", skip ? { skip } : {}, async () => {
  const tmp = tempDir();
  mkdirSync(path.join(tmp.dir, "triggers"));
  mkdirSync(path.join(tmp.dir, "functions"));
  writeFunction(path.join(tmp.dir, "functions"), "shows", 'exports = function () { return context.values.get("gateConfig"); };');
  const runtime = await createRuntime({ client: store.client, node10: NODE10, appDir: tmp.dir, nodeModules: path.join(tmp.dir, "none"), values: { gateConfig: { timeZone: "Asia/Kolkata" } }, secrets: {}, trust: createTrust({ key: "0".repeat(64) }), slot: "stand-in", gateway: { port: 0, projectId: "live" }, logger: createLogger({ write: () => {} }) });
  try {
    const result = await runtime.invoke("shows");
    assert.strictEqual(result.ok, true, JSON.stringify(result.error));
    assert.deepStrictEqual(result.value, { utcOffsetMinutes: 330, timeZoneLabel: "Asia/Kolkata (UTC+5:30)" });
  } finally {
    await runtime.stop();
    tmp.remove();
  }
});

test("the page clock exposes only the explicit capacity exception", () => {
  for (const value of [false, "true", true]) {
    const clock = liveClock({ timeZone: "UTC", interruptCriticalCapacity: value });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(clock)), value === true ? { timeZone: "UTC", interruptCriticalCapacity: true } : { timeZone: "UTC" });
  }
});
