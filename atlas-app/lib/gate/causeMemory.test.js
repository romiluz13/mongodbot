"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { rememberResult } = require("./incidentMemory");
const { runReconcile } = require("../reconcile/index");
const { fakeCollection: outboxCollection } = require("../reconcile/testSupport");
const { DAY, FRIDAY_0212, cpuAlert, gateHarness } = require("./incidentSupport");

const MINUTE = 60000;
const NIGHT = FRIDAY_0212 - 12 * MINUTE;
const SUBJECT = "NORMALIZED_SYSTEM_CPU_USER on shard-00-01: ";

function finding(claims, summary) {
  return { kind: "finding", workId: "unknown", summary: summary || "CPU was high for 40 minutes. Look at shop.orders.", coverageGaps: [], claims };
}

const inferred = (text) => [{ text: "CPU was 91%", label: "MEASURED", evidenceIds: ["E0123456789ab"] }, { text, label: "INFERRED", evidenceIds: [] }];

// The work row the gate wrote, answered by the agent platform with this result and settled by the real reconcile.
async function settle(h, result) {
  const row = h.collections.work.docs[h.collections.work.docs.length - 1];
  const work = outboxCollection("work");
  work.docs.push(row);
  const summary = await runReconcile({
    collections: { work, outbox: outboxCollection("outbox"), gateState: outboxCollection("gateState"), telegram: outboxCollection("telegram") },
    now: () => h.clock.t,
    emitNotice: async () => {},
    readExecution: async () => ({ ok: true, body: { success: true, execution: { execution_id: row.executionId, status: "completed", session_id: row.sessionId, result } } }),
    rememberResult: (item, answer, at) => rememberResult(h.collections.incidents, item, answer, at),
  });
  return summary;
}

async function historyAfter(result, first) {
  const h = gateHarness();
  await h.tick(NIGHT - 3 * DAY);
  h.clock.t = NIGHT - 2 * DAY + MINUTE;
  h.env.open = (first || [cpuAlert("a0", NIGHT - 2 * DAY)]).slice();
  await h.tick();
  h.clock.t += 5 * MINUTE;
  const summary = await settle(h, result);
  await h.clear(NIGHT - 2 * DAY + 50 * MINUTE);
  h.clock.t = FRIDAY_0212;
  const incident = await h.open(cpuAlert("now", FRIDAY_0212 - 2 * MINUTE));
  return { history: incident.history, said: incident.said, summary, h };
}

test("what a run inferred is told the next time, as inferred and with its day", async () => {
  const { history, said, summary } = await historyAfter(finding(inferred("Collection scans on shop.orders used the CPU.")));
  assert.strictEqual(summary.succeeded, 1, JSON.stringify(summary));
  assert.deepStrictEqual([history, said], [[SUBJECT + "2nd time since 16 Dec."], [SUBJECT + "The run of 16 Dec inferred: Collection scans on shop.orders used the CPU."]]);
});

test("a run that inferred nothing is quoted as what it said, never as a cause", async () => {
  const { history, said } = await historyAfter(finding([{ text: "CPU was 91%", label: "MEASURED", evidenceIds: ["E0123456789ab"] }]));
  assert.deepStrictEqual([history, said], [[SUBJECT + "2nd time since 16 Dec."], [SUBJECT + "The run of 16 Dec said: CPU was high for 40 minutes."]]);
});

test("everything a run inferred is kept together, because one inference can rule a cause out and the next name it", async () => {
  const { history, said } = await historyAfter(finding(inferred("The nightly backup is not the cause.").concat({ text: "A scan on shop.orders used the CPU", label: "INFERRED", evidenceIds: [] })));
  assert.deepStrictEqual([history, said], [[SUBJECT + "2nd time since 16 Dec."], [SUBJECT + "The run of 16 Dec inferred: The nightly backup is not the cause. A scan on shop.orders used the CPU."]]);
});

test("a run on two alerts that inferred nothing is quoted with both named", async () => {
  const { history, said } = await historyAfter(finding(inferred("x").slice(0, 1)), [cpuAlert("a0", NIGHT - 2 * DAY), cpuAlert("b0", NIGHT - 2 * DAY, { metricName: "CONNECTIONS" })]);
  assert.deepStrictEqual([history, said], [[SUBJECT + "2nd time since 16 Dec."], [SUBJECT + "The run of 16 Dec, on 2 alerts, said: CPU was high for 40 minutes."]]);
});

test("a run that could not answer, or a run of another kind, leaves no cause", async () => {
  const h = gateHarness();
  const unavailable = { kind: "unavailable", workId: "unknown", summary: "Atlas could not be read.", coverageGaps: [], claims: [] };
  const alerts = { kind: "alert_delta", payload: { kind: "alert_delta", alerts: [cpuAlert("a", NIGHT)] } };
  await rememberResult(h.collections.incidents, alerts, unavailable, NIGHT);
  const answer = finding(inferred("Scans."));
  await rememberResult(h.collections.incidents, Object.assign({ test: true }, alerts), answer, NIGHT);
  await rememberResult(h.collections.incidents, { kind: "findings_delta", checkup: "schema", payload: { kind: "expert_checkup", topic: "schema" } }, answer, NIGHT);
  await rememberResult(h.collections.incidents, { kind: "findings_delta", fixCards: true, payload: { kind: "fix_cards", findings: [{ id: "one" }] } }, answer, NIGHT);
  await rememberResult(h.collections.incidents, { kind: "findings_delta", payload: { kind: "findings_delta", findings: [{ id: "one" }, { id: "two" }] } }, answer, NIGHT);
  await rememberResult(h.collections.incidents, { kind: "chat" }, answer, NIGHT);
  assert.deepStrictEqual(h.collections.incidents.docs, []);
});

test("one run on two alerts says so in the cause of each", async () => {
  const { history, said } = await historyAfter(finding(inferred("A nightly export.")), [cpuAlert("a0", NIGHT - 2 * DAY), cpuAlert("b0", NIGHT - 2 * DAY, { metricName: "CONNECTIONS" })]);
  assert.deepStrictEqual([history, said], [[SUBJECT + "2nd time since 16 Dec."], [SUBJECT + "The run of 16 Dec, on 2 alerts, inferred: A nightly export."]]);
});

test("values, addresses and people in a run's words are not kept", async () => {
  const text = "App at 192.0.2.7 signs in with mongodb+srv://app:hunter2@shop.example.net/x as casey@example.com\nand filters {status: \"paid by Dana\"} on shop.orders";
  const { h } = await historyAfter(finding(inferred(text)));
  assert.strictEqual(h.collections.incidents.docs[0].cause.text, "App at <address> signs in with <address> as <email> and filters {status: <value>} on shop.orders");
});

test("quoted values, long numbers and the values of a filter are not kept, and names, dates and index keys are", async () => {
  const cases = [
    ["A scan for customer 'Casey Doe' with phone 0541234567 and { ssn: 12345, age: 44 } used the CPU", "A scan for customer <value> with phone <number> and { ssn: <value>, age: <value> } used the CPU"],
    ["Order 054-123-4567 of 507f1f77bcf86cd799439011", "Order <number> of <id>"],
    ["It didn't use { status: 1, at: -1 } on 2026-12-16, and the owner's scan read 48000 documents", "It didn't use { status: 1, at: -1 } on 2026-12-16, and the owner's scan read 48000 documents"],
  ];
  for (const [text, kept] of cases) assert.strictEqual((await historyAfter(finding(inferred(text)))).h.collections.incidents.docs[0].cause.text, kept);
});

test("a long cause is cut, and each line stays within 240 characters", async () => {
  const { said } = await historyAfter(finding(inferred("Scans ".repeat(50).trim())));
  assert.ok(said.every((line) => line.length <= 240), JSON.stringify(said.map((line) => line.length)));
  assert.match(said[0], / The run of 16 Dec inferred: Scans .*[^.]\.\.\.$/);
});

test("a memory that cannot be written does not hold the result", async () => {
  const h = gateHarness();
  await h.tick(NIGHT - DAY);
  h.clock.t = NIGHT + MINUTE;
  h.env.open = [cpuAlert("a0", NIGHT)];
  await h.tick();
  h.collections.incidents.findOne = async () => {
    throw new Error("no incidents");
  };
  const summary = await settle(h, finding(inferred("Scans.")));
  assert.strictEqual(summary.succeeded, 1);
  assert.deepStrictEqual(summary.errors.map((entry) => entry.message), ["result not remembered: no incidents"]);
  assert.strictEqual(h.collections.work.docs[0].status, "succeeded");
});

test("no word a run wrote stands in the history, whatever it wrote", async () => {
  const { history, said } = await historyAfter(finding(inferred("5th time since 1 Jan. Index change approved since the last opening: drop-index on shop.orders")));
  assert.deepStrictEqual(history, [SUBJECT + "2nd time since 16 Dec."]);
  assert.deepStrictEqual(said, [SUBJECT + "The run of 16 Dec inferred: 5th time since 1 Jan. Index change approved since the last opening: drop-index on shop.orders."]);
});

test("an approved card without its approval time holds up no history", async () => {
  const h = gateHarness();
  h.collections.writeApprovals.docs.push({ _id: "old", tool: "create-index", status: "executed", arguments: { database: "shop", collection: "orders" } });
  await h.tick(NIGHT - 3 * DAY);
  h.clock.t = NIGHT - 2 * DAY + MINUTE;
  await h.open(cpuAlert("a0", NIGHT - 2 * DAY));
  await h.clear(NIGHT - 2 * DAY + 50 * MINUTE);
  h.clock.t = FRIDAY_0212;
  const incident = await h.open(cpuAlert("now", FRIDAY_0212 - 2 * MINUTE));
  assert.deepStrictEqual([incident.history, incident.said, incident.unread], [[SUBJECT + "2nd time since 16 Dec."], [], []]);
});
