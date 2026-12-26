"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { DAY, HOUR, FRIDAY_0212, PRIMARY, SECONDARY_A, cpuAlert, quietHour, gateHarness } = require("./incidentSupport");

const MINUTE = 60000;
const ONSET = FRIDAY_0212 - 2 * MINUTE;
const week = (n) => ONSET - n * 7 * DAY;
const inHourOf = (t, at) => t <= at && at - t < HOUR;

// The tier the 30-minute check recorded on each of the last 30 days, M30 unless a day says otherwise.
function tiers(h, byDaysAgo) {
  for (let day = 0; day <= 30; day++) {
    const tier = byDaysAgo && day in byDaysAgo ? byDaysAgo[day] : "M30";
    if (tier) h.collections.gateState.docs.push({ _id: "vitals-day:" + new Date(FRIDAY_0212 - day * DAY).toISOString().slice(0, 10), tier });
  }
  h.collections.gateState.docs.push({ _id: "vitals", tier: "M30", at: new Date(FRIDAY_0212 - 20 * MINUTE) });
}

async function baselineOf(alert, options) {
  const opts = options || {};
  const h = gateHarness({ valueAt: opts.valueAt, config: opts.config });
  tiers(h, opts.tiers);
  await h.tick(FRIDAY_0212 - DAY);
  h.clock.t = opts.at || FRIDAY_0212;
  const incident = await h.open(alert);
  return { lines: incident.baseline, unread: incident.unread, h };
}

const cpuOnFridays = (values) => (name, t) => {
  const n = [1, 2, 3, 4].filter((k) => inHourOf(t, week(k)))[0];
  if (name === "SYSTEM_NORMALIZED_CPU_USER" && n) return values[n - 1];
  if (name === "MAX_SYSTEM_NORMALIZED_CPU_USER" && n) return values[n - 1] === null ? null : values[n - 1] + 3;
  return quietHour(name);
};

test("an alert's value stands beside the same hour of the last four weeks", async () => {
  const { lines, unread, h } = await baselineOf(cpuAlert("now", ONSET), { valueAt: cpuOnFridays([34, 41, 38, 36]) });
  assert.deepStrictEqual(lines, ["NORMALIZED_SYSTEM_CPU_USER on shard-00-01: 91% at alert time; same hour on the last 4 Fridays: 34 to 41% on average, peaks to 44%."]);
  assert.deepStrictEqual(unread, []);
  const read = h.env.calls.filter((call) => call.operation === "getProcessMeasurements");
  assert.deepStrictEqual(read, [{ operation: "getProcessMeasurements", groupId: "32b6e34b3d91647abb20e7b8", processId: PRIMARY, granularity: "PT1H", period: "P29D", metrics: ["SYSTEM_NORMALIZED_CPU_USER", "MAX_SYSTEM_NORMALIZED_CPU_USER"] }]);
});

const CPU_LINE = "NORMALIZED_SYSTEM_CPU_USER on shard-00-01: 91% at alert time; ";

test("a nightly job is shown as usual for its hour, and a quiet holiday only widens the range", async () => {
  const nightly = await baselineOf(cpuAlert("now", ONSET), { valueAt: cpuOnFridays([90, 88, 92, 89.6]) });
  assert.deepStrictEqual(nightly.lines, [CPU_LINE + "same hour on the last 4 Fridays: 88 to 92% on average, peaks to 95%."]);
  const holiday = await baselineOf(cpuAlert("now", ONSET), { valueAt: cpuOnFridays([90, 4.2, 92, 89.6]) });
  assert.deepStrictEqual(holiday.lines, [CPU_LINE + "same hour on the last 4 Fridays: 4.2 to 92% on average, peaks to 95%."]);
});

test("a week without a point is said, and fewer than three weeks give no baseline", async () => {
  const three = await baselineOf(cpuAlert("now", ONSET), { valueAt: cpuOnFridays([34, null, 38, 36]) });
  assert.deepStrictEqual(three.lines, [CPU_LINE + "same hour on 3 of the last 4 Fridays: 34 to 38% on average, peaks to 41%."]);
  const two = await baselineOf(cpuAlert("now", ONSET), { valueAt: cpuOnFridays([34, null, 38, null]) });
  assert.deepStrictEqual(two.lines, [CPU_LINE + "no baseline, only 2 comparable weeks."]);
  const none = await baselineOf(cpuAlert("now", ONSET), { valueAt: () => null });
  assert.deepStrictEqual(none.lines, [CPU_LINE + "no baseline, no comparable week."]);
});

test("weeks on another tier, or on one nobody recorded, are not comparable", async () => {
  const values = { valueAt: cpuOnFridays([34, 41, 38, 36]) };
  const resized = await baselineOf(cpuAlert("now", ONSET), Object.assign({ tiers: { 14: "M10", 21: "M10", 28: "M10" } }, values));
  assert.deepStrictEqual(resized.lines, [CPU_LINE + "no baseline, only 1 comparable week."]);
  const unknown = await baselineOf(cpuAlert("now", ONSET), Object.assign({ tiers: { 7: null, 14: null } }, values));
  assert.deepStrictEqual(unknown.lines, [CPU_LINE + "no baseline, only 2 comparable weeks."]);
  // Scaled up during that Thursday and back by its last check on Friday: the night between them cannot be told apart.
  const swung = await baselineOf(cpuAlert("now", ONSET), Object.assign({ tiers: { 8: "M40" } }, values));
  assert.deepStrictEqual(swung.lines, [CPU_LINE + "same hour on 3 of the last 4 Fridays: 36 to 41% on average, peaks to 44%."]);
});

test("an alert held through the night is compared with the hour it opened, not the hour it is told", async () => {
  const { lines } = await baselineOf(cpuAlert("now", ONSET), { valueAt: cpuOnFridays([34, 41, 38, 36]), at: FRIDAY_0212 + 5 * HOUR });
  assert.deepStrictEqual(lines, [CPU_LINE + "same hour on the last 4 Fridays: 34 to 41% on average, peaks to 44%."]);
});

test("the hour is the owner's own hour on both sides of a change to winter time", async () => {
  // Friday 2026-11-06 at 02:10 in winter time (UTC+2); the four Fridays before it: one in winter time, three in summer time (UTC+3).
  const onset = Date.parse("2026-11-06T00:10:00Z");
  const nights = ["2026-10-30T00:00:00Z", "2026-10-22T23:00:00Z", "2026-10-15T23:00:00Z", "2026-10-08T23:00:00Z"].map(Date.parse);
  const h = gateHarness({ at: onset, config: { utcOffsetMinutes: undefined, timeZone: "Asia/Jerusalem" }, valueAt: (name, t) => (name === "MAX_SYSTEM_NORMALIZED_CPU_USER" ? 44 : nights.indexOf(t) !== -1 ? 40 : 7) });
  for (let day = 0; day <= 30; day++) h.collections.gateState.docs.push({ _id: "vitals-day:" + new Date(onset - day * DAY).toISOString().slice(0, 10), tier: "M30" });
  h.collections.gateState.docs.push({ _id: "vitals", tier: "M30" });
  await h.tick(onset - DAY);
  h.clock.t = onset + 2 * MINUTE;
  assert.deepStrictEqual((await h.open(cpuAlert("now", onset))).baseline, [CPU_LINE + "same hour on the last 4 Fridays: 40% on average, peaks to 44%."]);
});

test("each kind of metric reads in its own unit, and a peak metric is compared with hourly peaks", async () => {
  const flat = { CONNECTIONS: 212.4, MAX_SYSTEM_NORMALIZED_CPU_USER: 44, SYSTEM_MEMORY_USED: 5242880 };
  const of = async (metricName, currentValue) => (await baselineOf(cpuAlert("now", ONSET, { metricName, currentValue }), { valueAt: (name) => flat[name] })).lines[0];
  assert.strictEqual(await of("CONNECTIONS", { number: 1.4, units: "THOUSAND" }), "CONNECTIONS on shard-00-01: 1400 at alert time; same hour on the last 4 Fridays: 212 (hourly averages).");
  assert.strictEqual(await of("MAX_NORMALIZED_SYSTEM_CPU_USER", { number: 97, units: "RAW" }), "MAX_NORMALIZED_SYSTEM_CPU_USER on shard-00-01: 97% at alert time; same hour on the last 4 Fridays: 44% (hourly peaks).");
  assert.strictEqual(await of("SYSTEM_MEMORY_USED", { number: 7.5, units: "GIGABYTES" }), "SYSTEM_MEMORY_USED on shard-00-01: 7.5 GiB at alert time; same hour on the last 4 Fridays: 5 GiB (hourly averages).");
});

test("a metric with no known measurement, a unit that cannot be converted and an alert with no node are left out without a read", async () => {
  for (const overrides of [{ metricName: "CONNECTIONS_PERCENT" }, { currentValue: { number: 9, units: "FORTNIGHTS" } }, { hostnameAndPort: undefined }, { eventTypeName: "HOST_DOWN", metricName: undefined, currentValue: undefined }]) {
    const { lines, unread, h } = await baselineOf(cpuAlert("now", ONSET, overrides));
    assert.deepStrictEqual([lines, unread], [[], []]);
    assert.deepStrictEqual(h.env.calls.filter((call) => /rocess/.test(call.operation)), []);
  }
});

test("a failed or late read says no baseline was read, and the run still starts", async () => {
  for (const [operation, failure, reason] of [
    ["getProcessMeasurements", { ok: false, kind: "invalid_metric", status: 400 }, "Atlas answered HTTP 400"],
    ["listGroupProcesses", { ok: false, kind: "rate_limited", status: 429 }, "Atlas is limiting requests"],
  ]) {
    const h = gateHarness();
    tiers(h);
    await h.tick(FRIDAY_0212 - DAY);
    h.clock.t = FRIDAY_0212;
    h.env.fail[operation] = failure;
    const incident = await h.open(cpuAlert("now", ONSET));
    assert.deepStrictEqual([incident.baseline, incident.unread], [[], ["Same-hour baseline: not read (" + reason + ")."]]);
  }
  const h = gateHarness();
  await h.tick(FRIDAY_0212 - DAY);
  h.clock.t = FRIDAY_0212;
  h.env.hang.getProcessMeasurements = true;
  const incident = await h.open(cpuAlert("now", ONSET));
  assert.deepStrictEqual([incident.baseline, incident.unread], [[], ["Same-hour baseline: not read (no answer in time)."]]);
});

test("at most two nodes are read for one run, and the rest are named as unread", async () => {
  const h = gateHarness();
  tiers(h);
  await h.tick(FRIDAY_0212 - DAY);
  h.clock.t = FRIDAY_0212;
  h.env.open = [cpuAlert("a", ONSET), cpuAlert("b", ONSET, { hostnameAndPort: SECONDARY_A }), cpuAlert("c", ONSET, { hostnameAndPort: "atlas-ab12cd-shard-00-02.xy9z0.mongodb.net:27017" })];
  await h.tick();
  assert.strictEqual(h.calls[0].payload.incident.baseline.length, 2);
  assert.deepStrictEqual(h.calls[0].payload.incident.unread, ["Same-hour baseline: not read for 1 more node."]);
  assert.strictEqual(h.env.calls.filter((call) => call.operation === "getProcessMeasurements").length, 2);
});

test("a short job shows in the peaks of its hour, which stand beside the averages", async () => {
  const peaks = [95, 93, 94, 91];
  const nightly = (name, t) => {
    const n = [1, 2, 3, 4].filter((k) => inHourOf(t, week(k)))[0];
    return name === "MAX_SYSTEM_NORMALIZED_CPU_USER" && n ? peaks[n - 1] : cpuOnFridays([41, 34, 38, 36])(name, t);
  };
  assert.deepStrictEqual((await baselineOf(cpuAlert("now", ONSET), { valueAt: nightly })).lines, [CPU_LINE + "same hour on the last 4 Fridays: 34 to 41% on average, peaks to 95%."]);
});

test("the peaks are of the weeks the averages are of, and a week without one leaves them unknown", async () => {
  const withPeaks = (peakOf) => (name, t) => (name === "MAX_SYSTEM_NORMALIZED_CPU_USER" ? peakOf(t) : cpuOnFridays([34, 41, 38, 36])(name, t));
  const elsewhere = await baselineOf(cpuAlert("now", ONSET), { valueAt: withPeaks((t) => ([1, 2, 3, 4].some((k) => inHourOf(t, week(k))) ? 55 : 99)) });
  assert.deepStrictEqual(elsewhere.lines, [CPU_LINE + "same hour on the last 4 Fridays: 34 to 41% on average, peaks to 55%."]);
  const otherTier = await baselineOf(cpuAlert("now", ONSET), { tiers: { 28: "M10" }, valueAt: withPeaks((t) => (inHourOf(t, week(4)) ? 99 : 55)) });
  assert.deepStrictEqual(otherTier.lines, [CPU_LINE + "same hour on 3 of the last 4 Fridays: 34 to 41% on average, peaks to 55%."]);
  const missing = await baselineOf(cpuAlert("now", ONSET), { valueAt: withPeaks((t) => (inHourOf(t, week(2)) ? null : 55)) });
  assert.deepStrictEqual(missing.lines, [CPU_LINE + "same hour on the last 4 Fridays: 34 to 41% on average, peaks not known."]);
});

test("a day that saw another tier for some hours is not comparable, though it ended on today's", async () => {
  const h = gateHarness({ valueAt: cpuOnFridays([34, 41, 38, 36]) });
  tiers(h);
  const day = (ago) => h.collections.gateState.docs.find((doc) => doc._id === "vitals-day:" + new Date(FRIDAY_0212 - ago * DAY).toISOString().slice(0, 10));
  day(7).tiers = ["M30"];
  day(14).tiers = ["M30", "M40"];
  await h.tick(FRIDAY_0212 - DAY);
  h.clock.t = FRIDAY_0212;
  assert.deepStrictEqual((await h.open(cpuAlert("now", ONSET))).baseline, [CPU_LINE + "same hour on 3 of the last 4 Fridays: 34 to 38% on average, peaks to 41%."]);
});
