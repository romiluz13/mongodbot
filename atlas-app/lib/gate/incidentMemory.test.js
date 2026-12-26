"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { DAY, FRIDAY_0212, SECONDARY_A, cpuAlert, gateHarness } = require("./incidentSupport");
const { recordAlerts, recordPastEpisode, rememberResult } = require("./incidentMemory");

const MINUTE = 60000;

// The alert opens on each given day at 02:00 plus the given minutes, is seen two minutes later and clears within the hour.
async function nights(h, openings) {
  for (let i = 0; i < openings.length; i++) {
    const created = openings[i];
    h.clock.t = created + 2 * MINUTE;
    await h.open(cpuAlert("a" + i, created));
    await h.clear(created + 50 * MINUTE);
  }
}

const NIGHT = FRIDAY_0212 - 12 * MINUTE;

test("an alert that opened, cleared and opened again is told as the same trouble: how often, since when and at what time", async () => {
  const h = gateHarness();
  await h.tick(NIGHT - 16 * DAY);
  await nights(h, [NIGHT - 15 * DAY, NIGHT - 9 * DAY + 20 * MINUTE, NIGHT - 2 * DAY + 5 * MINUTE]);
  h.clock.t = FRIDAY_0212;
  const incident = await h.open(cpuAlert("now", FRIDAY_0212 - 2 * MINUTE));
  assert.deepStrictEqual(incident.history, ["NORMALIZED_SYSTEM_CPU_USER on shard-00-01: 4th time since 3 Dec, always opened 02:00 to 02:20."]);
});

const HOUR = 3600000;
const now = (overrides) => cpuAlert("now", FRIDAY_0212 - 2 * MINUTE, overrides);

async function historyAfter(openings, overrides) {
  const h = gateHarness();
  await h.tick(openings[0] - DAY);
  await nights(h, openings);
  h.clock.t = FRIDAY_0212;
  return (await h.open(now(overrides))).history;
}

test("a first alert has no history", async () => {
  const h = gateHarness();
  await h.tick(NIGHT - DAY);
  h.clock.t = FRIDAY_0212;
  const incident = await h.open(now());
  assert.deepStrictEqual([incident.history, incident.unread], [[], []]);
  assert.strictEqual(incident.readAt, "2026-12-18T00:12:00.000Z");
});

test("a time of day is claimed only for three openings or more, all within an hour", async () => {
  assert.deepStrictEqual(await historyAfter([NIGHT - 2 * DAY]), ["NORMALIZED_SYSTEM_CPU_USER on shard-00-01: 2nd time since 16 Dec."]);
  assert.deepStrictEqual(await historyAfter([NIGHT - 3 * DAY, NIGHT - 2 * DAY + 61 * MINUTE]), ["NORMALIZED_SYSTEM_CPU_USER on shard-00-01: 3rd time since 15 Dec."]);
});

test("openings on both sides of midnight are one time of day", async () => {
  const h = gateHarness();
  const midnight = Date.parse("2026-12-14T22:00:00Z");
  await h.tick(midnight - DAY);
  await nights(h, [midnight - 10 * MINUTE, midnight + DAY + 5 * MINUTE]);
  h.clock.t = midnight + 2 * DAY + 2 * MINUTE;
  const incident = await h.open(cpuAlert("now", midnight + 2 * DAY));
  assert.deepStrictEqual(incident.history, ["NORMALIZED_SYSTEM_CPU_USER on shard-00-01: 3rd time since 14 Dec, always opened 23:50 to 00:05."]);
});

test("an alert on another node or another metric is not the same trouble", async () => {
  const openings = [NIGHT - 3 * DAY, NIGHT - 2 * DAY];
  assert.deepStrictEqual(await historyAfter(openings, { hostnameAndPort: SECONDARY_A }), []);
  assert.deepStrictEqual(await historyAfter(openings, { metricName: "CONNECTIONS" }), []);
  assert.deepStrictEqual(await historyAfter(openings, { eventTypeName: "HOST_DOWN", metricName: undefined }), []);
});

test("a warning and a critical alert that overlap are one time, not two", async () => {
  const h = gateHarness();
  await h.tick(NIGHT - 3 * DAY);
  h.clock.t = NIGHT - 2 * DAY;
  await h.open(cpuAlert("warn", NIGHT - 2 * DAY));
  h.clock.t = NIGHT - 2 * DAY + 10 * MINUTE;
  await h.open(cpuAlert("critical", NIGHT - 2 * DAY + 9 * MINUTE));
  await h.clear(NIGHT - 2 * DAY + HOUR);
  h.clock.t = FRIDAY_0212;
  assert.deepStrictEqual((await h.open(now())).history, ["NORMALIZED_SYSTEM_CPU_USER on shard-00-01: 2nd time since 16 Dec."]);
});

test("an alert held in quiet hours, or cleared in them, still counts as a time", async () => {
  const h = gateHarness({ config: { quietHours: { start: "22:00", end: "07:00" } } });
  await h.tick(NIGHT - 3 * DAY);
  await nights(h, [NIGHT - 2 * DAY, NIGHT - DAY]);
  h.clock.t = FRIDAY_0212;
  assert.strictEqual(await h.open(now()), null);
  await h.tick(Date.parse("2026-12-18T05:00:00Z"));
  assert.deepStrictEqual(h.calls.map((call) => call.payload.incident.history), [["NORMALIZED_SYSTEM_CPU_USER on shard-00-01: 3rd time since 16 Dec, always opened 02:00 to 02:10."]]);
});

const closed = (id, created) => cpuAlert(id, created, { status: "CLOSED", resolved: new Date(created + 30 * MINUTE).toISOString() });

test("closed alerts Atlas still lists count from the first day, and one both know is counted once", async () => {
  const h = gateHarness({ closed: [closed("old", NIGHT - 9 * DAY), closed("a0", NIGHT - 2 * DAY), closed("elsewhere", NIGHT - 5 * DAY)] });
  h.env.closed[2].hostnameAndPort = SECONDARY_A;
  await h.tick(NIGHT - 3 * DAY);
  await nights(h, [NIGHT - 2 * DAY]);
  h.clock.t = FRIDAY_0212;
  assert.deepStrictEqual((await h.open(now())).history, ["NORMALIZED_SYSTEM_CPU_USER on shard-00-01: 3rd time since 9 Dec, always opened 02:00 to 02:10."]);
});

test("a full page of closed alerts may hide more, so the count is a lower bound", async () => {
  const page = [closed("old", NIGHT - 9 * DAY)];
  for (let i = 1; i < 500; i++) page.push(cpuAlert("other" + i, NIGHT - 4 * DAY, { status: "CLOSED", metricName: "CONNECTIONS", resolved: new Date(NIGHT - 3 * DAY).toISOString() }));
  const h = gateHarness({ closed: page });
  await h.tick(NIGHT - DAY);
  h.clock.t = FRIDAY_0212;
  assert.deepStrictEqual((await h.open(now())).history, ["NORMALIZED_SYSTEM_CPU_USER on shard-00-01: at least the 2nd time since 9 Dec."]);
});

test("the memory keeps the last 20 episodes and still counts them all", async () => {
  const openings = [];
  for (let day = 24; day > 0; day--) openings.push(NIGHT - day * DAY);
  const h = gateHarness();
  await h.tick(openings[0] - DAY);
  await nights(h, openings);
  h.clock.t = FRIDAY_0212;
  assert.deepStrictEqual((await h.open(now())).history, ["NORMALIZED_SYSTEM_CPU_USER on shard-00-01: 25th time since 24 Nov, the last 20 opened 02:00 to 02:10."]);
  assert.strictEqual(h.collections.incidents.docs[0].episodes.length, 20);
});

test("closed alerts that cannot be read are named, and what the memory holds is still told", async () => {
  const h = gateHarness();
  await h.tick(NIGHT - 3 * DAY);
  await nights(h, [NIGHT - 2 * DAY]);
  h.env.fail.listClosedAlerts = { ok: false, kind: "rate_limited", status: 429 };
  h.clock.t = FRIDAY_0212;
  const incident = await h.open(now());
  assert.deepStrictEqual(incident.history, ["NORMALIZED_SYSTEM_CPU_USER on shard-00-01: 2nd time since 16 Dec."]);
  assert.deepStrictEqual(incident.unread, ["Atlas's closed alerts: not read (Atlas is limiting requests)."]);
});

test("a read that never answers does not hold the run", async () => {
  const h = gateHarness();
  await h.tick(NIGHT - DAY);
  h.env.hang.listClosedAlerts = true;
  h.clock.t = FRIDAY_0212;
  const incident = await h.open(now());
  assert.deepStrictEqual([incident.history, incident.unread], [[], ["Atlas's closed alerts: not read (no answer in time)."]]);
});

test("closed alerts that never arrive do not take what the memory holds with them", async () => {
  const h = gateHarness();
  await h.tick(NIGHT - 3 * DAY);
  await nights(h, [NIGHT - 2 * DAY]);
  h.env.hang.listClosedAlerts = true;
  h.clock.t = FRIDAY_0212;
  assert.deepStrictEqual((await h.open(now())).history, ["NORMALIZED_SYSTEM_CPU_USER on shard-00-01: 2nd time since 16 Dec."]);
});

test("a memory that never answers does not hold the run", { timeout: 5000 }, async () => {
  const h = gateHarness();
  await h.tick(NIGHT - DAY);
  h.collections.incidents.find = () => ({ toArray: () => new Promise(() => {}) });
  h.clock.t = FRIDAY_0212;
  assert.notStrictEqual(await h.open(now()), null);
  assert.strictEqual(h.collections.ticks.docs[1].incidentMemoryError, "no answer in 5 s");
});

test("an alert that cleared and opened again between two checks is two times, by the time Atlas gives for its end", async () => {
  const h = gateHarness({ closed: [cpuAlert("a", FRIDAY_0212 - 11 * MINUTE, { status: "CLOSED", resolved: new Date(FRIDAY_0212 - 7 * MINUTE).toISOString() })] });
  await h.tick(NIGHT - DAY);
  h.clock.t = FRIDAY_0212 - 10 * MINUTE;
  await h.open(cpuAlert("a", FRIDAY_0212 - 11 * MINUTE));
  h.env.open = [];
  h.clock.t = FRIDAY_0212;
  assert.deepStrictEqual((await h.open(now())).history, ["NORMALIZED_SYSTEM_CPU_USER on shard-00-01: 2nd time since 18 Dec."]);
});

test("the eleventh to thirteenth time read as such", async () => {
  const openings = [];
  for (let day = 11; day > 0; day--) openings.push(NIGHT - day * DAY);
  for (const [count, text] of [[10, "11th time since 8 Dec"], [11, "12th time since 7 Dec"]]) assert.match((await historyAfter(openings.slice(-count)))[0], new RegExp(": " + text + ","));
});

const approved = (tool, at, overrides) => Object.assign({ _id: tool + at, tool, status: "executed", approvedAt: new Date(at), decidedAt: new Date(at + 10 * MINUTE), arguments: { database: "shop", collection: "orders" } }, overrides || {});

async function historyWithCards(cards) {
  const h = gateHarness();
  await h.tick(NIGHT - 14 * DAY);
  await nights(h, [NIGHT - 12 * DAY]);
  cards.forEach((card) => h.collections.writeApprovals.docs.push(card));
  h.clock.t = FRIDAY_0212;
  return (await h.open(now())).history;
}

test("an index change approved since the alert last opened is told with its distance, and nothing is said of what it did", async () => {
  const again = "NORMALIZED_SYSTEM_CPU_USER on shard-00-01: 2nd time since 6 Dec.";
  assert.deepStrictEqual(await historyWithCards([approved("create-index", NIGHT - 9 * DAY - HOUR)]), [again + " Index change approved since the last opening: create-index on shop.orders on 9 Dec, 9 days before this one."]);
  assert.deepStrictEqual(await historyWithCards([approved("insert-many", NIGHT - 9 * DAY)]), [again], "a data write is no fix");
  assert.deepStrictEqual(await historyWithCards([approved("create-index", NIGHT - 13 * DAY)]), [again], "from before the last opening");
  assert.deepStrictEqual(await historyWithCards([approved("create-index", NIGHT - 9 * DAY, { status: "rejected" })]), [again]);
});

test("a memory that cannot be written stops neither the check nor the run", async () => {
  const h = gateHarness();
  await h.tick(NIGHT - DAY);
  h.collections.incidents.find = () => {
    throw new Error("no incidents");
  };
  h.clock.t = FRIDAY_0212;
  const incident = await h.open(now());
  assert.deepStrictEqual(incident.history, []);
  const tick = h.collections.ticks.docs[1];
  assert.deepStrictEqual([tick.cause, tick.outcome, tick.incidentMemoryError], ["wake", "started", "no incidents"]);
});

test("an index change approved after this opening, while the alert waited for the morning, is not told as before it", async () => {
  const h = gateHarness({ config: { quietHours: { start: "22:00", end: "07:00" } } });
  await h.tick(NIGHT - 3 * DAY);
  await nights(h, [NIGHT - 2 * DAY]);
  h.clock.t = FRIDAY_0212;
  await h.open(now());
  h.collections.writeApprovals.docs.push(approved("create-index", FRIDAY_0212 + HOUR));
  await h.tick(Date.parse("2026-12-18T05:00:00Z"));
  assert.deepStrictEqual(h.calls[0].payload.incident.history, ["NORMALIZED_SYSTEM_CPU_USER on shard-00-01: 2nd time since 16 Dec."]);
});

test("a close and a run's answer written at once are both kept", async () => {
  const { incidents } = gateHarness().collections;
  const alert = cpuAlert("a", NIGHT);
  await recordAlerts(incidents, [alert], NIGHT);
  const row = { _id: "work-1", payload: { kind: "alert_delta", alerts: [alert] } };
  await Promise.all([recordAlerts(incidents, [], NIGHT + HOUR), rememberResult(incidents, row, { kind: "finding", summary: "Scans.", claims: [] }, NIGHT + HOUR)]);
  assert.deepStrictEqual([incidents.docs[0].open, incidents.docs[0].cause.text], [false, "Scans."]);
});

test("an episode of a finding written twice counts once", async () => {
  const { incidents } = gateHarness().collections;
  const finding = { _id: "vitals:shopcluster:connections", firstSeen: new Date(NIGHT), resolvedAt: new Date(NIGHT + HOUR) };
  await recordPastEpisode(incidents, finding);
  await recordPastEpisode(incidents, finding);
  assert.deepStrictEqual([incidents.docs[0].total, incidents.docs[0].episodes.length], [1, 1]);
});

test("a stream processor's own error message reaches the run on one line, without the values in it", async () => {
  const h = gateHarness();
  await h.tick(NIGHT - DAY);
  h.clock.t = NIGHT + MINUTE;
  const stream = { eventTypeName: "STREAM_PROCESSOR_STATE_IS_FAILED", processorName: "orders-feed", processorErrorMsg: "Sink failed for casey@example.com\nwith { ssn: 12345 } at mongodb://app:hunter2@shop.example.net/x after 3 tries" };
  await h.open(cpuAlert("s", NIGHT, stream));
  const { alerts } = h.calls[0].payload;
  assert.strictEqual(alerts[0].processorErrorMsg, "Sink failed for <email> with { ssn: <value> } at <address> after 3 tries");
  assert.strictEqual(alerts[0].processorName, "orders-feed");
  assert.doesNotMatch(JSON.stringify(h.collections.work.docs), /casey@|hunter2|12345/);
});

test("an alert with no error message gets none", async () => {
  const h = gateHarness();
  await h.tick(NIGHT - DAY);
  h.clock.t = NIGHT + MINUTE;
  await h.open(cpuAlert("s", NIGHT));
  assert.strictEqual("processorErrorMsg" in h.calls[0].payload.alerts[0], false);
});
