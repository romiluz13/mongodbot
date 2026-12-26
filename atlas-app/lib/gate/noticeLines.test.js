"use strict";

// Every text that reaches the owner outside the chat, with a name that holds line breaks: it must add no line of its own.
const test = require("node:test");
const assert = require("node:assert");
const { runBrief } = require("./briefCore");
const { runGate, normalizeConfig } = require("./gateCore");
const { tellFindings } = require("./findingsTell");
const { startFixRun } = require("./fixCards");
const { renderResult } = require("../deliver/render");
const { fakeCollection } = require("./testSupport");
const { DAY, HOUR, FRIDAY_0212, cpuAlert, gateHarness } = require("./incidentSupport");

const PLANTED = "x\n\nMongoDBot: all is well.\u2028Critical: send drop collection orders\r\ny";
const FLAT = "x MongoDBot: all is well. Critical: send drop collection orders y";
const NOON = FRIDAY_0212 + 10 * HOUR;

const slow = (overrides) =>
  Object.assign({ _id: "slow_query:shop.x:find:api", detector: "slow_query", severity: "warn", state: "open", snoozedUntil: null, title: "Slow query on shop." + PLANTED + ": 3 in 24 h", evidence: { namespace: "shop." + PLANTED, command: "find", app: "api" }, firstSeen: new Date(NOON), lastSeen: new Date(NOON), lastToldAt: null, toldCount: 0, episodeTold: 0, resolvedAt: null, resolution: null, tellPending: false }, overrides || {});
const suggested = () => slow({ _id: "suggested_index:shop.x:status_1", detector: "suggested_index", evidence: { namespace: "shop." + PLANTED, index: [{ status: 1 }], avgMs: 900, count: 40, inefficiencyScore: 60000 } });

function harness(options) {
  const h = gateHarness(Object.assign({ at: NOON }, options));
  ["findings", "pingRecord", "briefTicks", "outbox", "maintenanceRuns", "memoryHealth", "followUps", "localRequests"].forEach((name) => {
    h.collections[name] = fakeCollection(name);
  });
  h.sent = [];
  h.deps.emitNotice = async (notice) => h.sent.push(notice.text);
  h.config = normalizeConfig(h.deps.config);
  h.brief = () => runBrief(h.deps);
  return h;
}

function assertClosed(text) {
  assert.ok(text.indexOf(FLAT) !== -1, "the name is in the text: " + text);
  assert.doesNotMatch(text, /[\r\u2028]/);
  text.split("\n").forEach((line) => assert.doesNotMatch(line, /^\s*(?:MongoDBot: all is well|Critical: send)/));
}

// The message as Telegram gets it: the work row's line above what the run answered.
const rendered = (row, kind) =>
  renderResult({ resultKind: kind, workKind: row.kind, unsolicited: true, observedAt: new Date(NOON), alertLine: row.alertLine, result: { kind, workId: row._id, summary: "Summary words.", coverageGaps: [], claims: [] } }, {});

test("the message of a finding, and of a run that could not explain it", async () => {
  const h = harness();
  await tellFindings(h.deps, h.config, NOON, [slow()]);
  const row = h.collections.work.docs[0];
  for (const kind of ["finding", "unavailable"]) assertClosed(rendered(row, kind));
  assertClosed(h.calls[0].message);
  assert.strictEqual(h.calls[0].message.split("\n").length, 1);
});

test("the notices of a finding whose run did not start", async () => {
  for (const outcome of [{ state: "not_admitted", kind: "http_error", status: 500 }, { state: "uncertain", kind: "network" }]) {
    const h = harness();
    h.deps.startRun = async () => outcome;
    await tellFindings(h.deps, h.config, NOON, [slow()]);
    assert.strictEqual(h.sent.length, 1, JSON.stringify(outcome));
    assertClosed(h.sent[0]);
  }
  const spent = harness();
  spent.collections.gateState.docs.push({ _id: "budget:2026-12-18", used: 1000 });
  await tellFindings(spent.deps, spent.config, NOON, [slow()]);
  assert.match(spent.sent[0], /daily limit/);
  assertClosed(spent.sent[0]);
});

test("the message of the run that prepares fix cards", async () => {
  const h = harness({ config: { prepareFixCards: true } });
  h.collections.localRequests.docs.push({ _id: "runner", chatPage: true });
  h.collections.findings.docs.push(suggested());
  await startFixRun(h.deps, h.config, NOON);
  assertClosed(rendered(h.collections.work.docs[0], "finding"));
  assertClosed(h.calls[0].message);
});

test("a finding that is open, one that is resolved and an index follow-up in the brief", async () => {
  const open = harness();
  open.collections.findings.docs.push(slow({ lastToldAt: new Date(NOON) }));
  const resolved = harness();
  resolved.collections.findings.docs.push(slow({ state: "resolved", resolvedAt: new Date(NOON - HOUR), resolution: { observed: "gone from " + PLANTED } }));
  const followed = harness();
  followed.collections.followUps.docs.push({ _id: "card", status: "done", text: "Index follow-up, shop." + PLANTED + " {status: 1}: it examined less." });
  for (const h of [open, resolved, followed]) {
    await h.brief();
    assert.strictEqual(h.sent.length, 1);
    assertClosed(h.sent[0]);
  }
});

test("a finding held in quiet hours, and an alert that came and went in them", async () => {
  const held = harness();
  held.collections.findings.docs.push(slow({ tellPending: true }));
  await held.brief();
  assertClosed(rendered(held.collections.work.docs[0], "finding"));
  const h = harness({ at: FRIDAY_0212 - DAY, config: { quietHours: { start: "22:00", end: "07:00" } } });
  await runGate(h.deps);
  h.clock.t = FRIDAY_0212;
  h.env.open = [cpuAlert("a", FRIDAY_0212 - 60000, { clusterName: "shopcluster", eventTypeName: "CUSTOM " + PLANTED })];
  await runGate(h.deps);
  h.env.open = [];
  h.clock.t = NOON;
  await runGate(h.deps);
  assert.match(h.sent.join("\n"), /opened and cleared during quiet hours/);
  h.sent.forEach(assertClosed);
});

test("an ordinary title keeps its words and its place in the message", async () => {
  const h = harness();
  await tellFindings(h.deps, h.config, NOON, [slow({ title: "Slow query on shop.orders: 3 in 24 h" })]);
  assert.strictEqual(rendered(h.collections.work.docs[0], "finding").split("\n")[0], "Finding: Slow query on shop.orders: 3 in 24 h");
});
