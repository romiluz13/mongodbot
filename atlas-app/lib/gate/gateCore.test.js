"use strict";

const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const { runGate, normalizeConfig } = require("./gateCore");
const { clone, fakeCollection } = require("./testSupport");

const GROUP_ID = "32b6e34b3d91647abb20e7b8";
const T0 = Date.parse("2026-11-21T10:00:00Z");
const FIVE_MIN = 5 * 60 * 1000;

function alert(id, overrides) {
  return Object.assign(
    {
      id,
      alertConfigId: "32b6e34b3d91647abb20e7b1",
      groupId: GROUP_ID,
      eventTypeName: "OUTSIDE_METRIC_THRESHOLD",
      status: "OPEN",
      severity: "ERROR",
      clusterName: "cluster1",
      replicaSetName: "event-replica-set",
      hostnameAndPort: "cloud-test.mongodb.com:27017",
      metricName: "CACHE_BYTES_READ_INTO",
      currentValue: { number: 2300000000, units: "BYTES" },
      created: "2026-11-21T09:00:00Z",
      updated: "2026-11-21T09:55:00Z",
      lastNotified: "2026-11-21T09:55:00Z",
      links: [],
    },
    overrides || {}
  );
}

const ID_A = "32b6e34b3d91647abb20e7b8";
const ID_B = "32b6e34b3d91647abb20e7b9";
const ID_C = "32b6e34b3d91647abb20e7ba";

function harness(options) {
  const opts = options || {};
  const env = {
    alerts: opts.alerts || [],
    pageSize: 2,
    failOnPage: null,
    failure: { ok: false, kind: "rate_limited", status: 429, retryAfterSeconds: 55 },
    totalCount: undefined,
    events: [],
    eventsFailure: null,
    suggested: { shapes: [] },
  };
  const clock = { t: T0 };
  const collections = {
    gateState: fakeCollection("gateState"),
    ticks: fakeCollection("ticks"),
    work: fakeCollection("work"),
    incidents: fakeCollection("incidents"),
  };
  const notices = [];
  const startRunCalls = [];
  const readerCalls = [];
  const reader = {
    async listAlerts(params) {
      readerCalls.push({ op: "listAlerts", params: clone(params) });
      if (env.failOnPage === params.pageNum) return clone(env.failure);
      const open = env.alerts.filter((a) => a.status === params.status);
      const start = (params.pageNum - 1) * env.pageSize;
      const body = { links: [], results: clone(open.slice(start, start + env.pageSize)) };
      if (env.totalCount !== undefined) body.totalCount = env.totalCount;
      return { ok: true, body };
    },
    async listEvents(params) {
      readerCalls.push({ op: "listEvents", params: clone(params) });
      if (env.eventsFailure) return clone(env.eventsFailure);
      const start = (params.pageNum - 1) * env.pageSize;
      return { ok: true, body: { links: [], results: clone(env.events.slice(start, start + env.pageSize)) } };
    },
    async getSuggestedIndexes(params) {
      readerCalls.push({ op: "getSuggestedIndexes", params: clone(params) });
      return { ok: true, body: clone(env.suggested) };
    },
  };
  const defaultStartRun = async ({ workId, sessionId }) => ({
    state: "started",
    executionId: "exec-" + workId.slice(-6),
    sessionId,
  });
  const startRunImpl = opts.startRun || defaultStartRun;
  const zone = opts.config && opts.config.utcOffsetMinutes !== undefined ? {} : { timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" };
  const config = Object.assign({ groupId: GROUP_ID, clusterName: "cluster1" }, zone, opts.config || {});
  const deps = {
    config,
    reader,
    collections,
    now: () => clock.t,
    sha256Hex: (text) => crypto.createHash("sha256").update(text).digest("hex"),
    emitNotice: async (notice) => {
      notices.push(clone(notice));
    },
    startRun: async (request) => {
      startRunCalls.push(clone(request));
      return startRunImpl(request, { collections, env });
    },
  };
  return {
    env,
    clock,
    collections,
    notices,
    startRunCalls,
    readerCalls,
    deps,
    async tick() {
      await runGate(deps);
      clock.t += FIVE_MIN;
      const ticks = collections.ticks.docs;
      return ticks[ticks.length - 1];
    },
  };
}

test("the first complete read is a silent baseline", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  const tick = await h.tick();
  assert.strictEqual(tick.cause, "baseline");
  assert.strictEqual(h.startRunCalls.length, 0);
  assert.strictEqual(h.notices.length, 0);
  assert.strictEqual(h.collections.work.docs.length, 0);
});

test("an unchanged tick records no-change, reading every page and ignoring totalCount", async () => {
  const h = harness({ alerts: [alert(ID_A), alert(ID_B), alert(ID_C)] });
  h.env.totalCount = 1;
  await h.tick();
  const tick = await h.tick();
  assert.strictEqual(tick.cause, "no_change");
  assert.strictEqual(tick.openCount, 3);
  assert.strictEqual(h.startRunCalls.length, 0);
  const pages = h.readerCalls.filter((c) => c.op === "listAlerts").map((c) => c.params.pageNum);
  assert.deepStrictEqual(pages, [1, 2, 3, 1, 2, 3]);
});

test("each complete read keeps which alerts are open now, for the brief", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  await h.tick();
  const state = () => h.collections.gateState.docs.find((d) => d._id === "alerts");
  assert.deepStrictEqual(state().open, [{ id: ID_A, type: "OUTSIDE_METRIC_THRESHOLD CACHE_BYTES_READ_INTO" }]);
  assert.ok(state().readAt instanceof Date);
  h.env.alerts = [];
  await h.tick();
  assert.deepStrictEqual(state().open, []);
});

test("a new alert instance wakes once, as the default agentUserId, with a per-work session and the delta", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  await h.tick();
  h.env.alerts.push(alert(ID_B, { eventTypeName: "CLUSTER_MONGOS_IS_MISSING" }));
  const tick = await h.tick();
  assert.strictEqual(tick.cause, "wake");
  assert.strictEqual(h.startRunCalls.length, 1);
  const call = h.startRunCalls[0];
  assert.strictEqual(call.userId, "watch");
  assert.strictEqual(call.payload.ownerUserId, "owner");
  assert.match(call.workId, /^work-[0-9a-f]{32}$/);
  assert.match(call.sessionId, /^session-[0-9a-f]{32}$/);
  assert.deepStrictEqual(
    call.payload.alerts.map((a) => a.id),
    [ID_B]
  );
  assert.strictEqual(call.payload.alerts[0].eventTypeName, "CLUSTER_MONGOS_IS_MISSING");
  assert.strictEqual(call.payload.clusterName, "cluster1");
  const next = await h.tick();
  assert.strictEqual(next.cause, "no_change");
  assert.strictEqual(h.startRunCalls.length, 1);
});

test("updates to the same open instance do not wake again", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  await h.tick();
  h.env.alerts[0] = alert(ID_A, {
    severity: "CRITICAL",
    updated: "2026-11-21T10:30:00Z",
    lastNotified: "2026-11-21T10:30:00Z",
    currentValue: { number: 9900000000, units: "BYTES" },
  });
  const tick = await h.tick();
  assert.strictEqual(tick.cause, "no_change");
  assert.strictEqual(h.startRunCalls.length, 0);
});

test("a recurrence with a new instance id wakes", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  await h.tick();
  h.env.alerts[0] = alert(ID_A, { status: "CLOSED", resolved: "2026-11-21T10:02:00Z" });
  assert.strictEqual((await h.tick()).cause, "no_change");
  h.env.alerts.push(alert(ID_B, { alertConfigId: alert(ID_A).alertConfigId }));
  const tick = await h.tick();
  assert.strictEqual(tick.cause, "wake");
  assert.strictEqual(h.startRunCalls.length, 1);
  assert.deepStrictEqual(
    h.startRunCalls[0].payload.alerts.map((a) => a.id),
    [ID_B]
  );
});

test("an alert that names no cluster is about the whole project and is told as that", async () => {
  const h = harness();
  await h.tick();
  h.env.alerts.push(alert(ID_B, { clusterName: undefined, eventTypeName: "GROUP_SERVICE_ACCOUNT_SECRETS_EXPIRING" }));
  const tick = await h.tick();
  assert.strictEqual(h.startRunCalls.length, 1, JSON.stringify(tick));
  assert.match(h.collections.work.docs[0].alertLine, /GROUP_SERVICE_ACCOUNT_SECRETS_EXPIRING on the project/);
});

test("an alert on another cluster does not wake", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  await h.tick();
  h.env.alerts.push(alert(ID_B, { clusterName: "other-cluster" }));
  assert.strictEqual((await h.tick()).cause, "no_change");
  assert.strictEqual(h.startRunCalls.length, 0);
});

test("the work item is claimed and the budget charged before startRun is called", async () => {
  const seenAtStart = [];
  const h = harness({
    alerts: [alert(ID_A)],
    startRun: async ({ workId }, { collections }) => {
      seenAtStart.push({
        work: await collections.work.findOne({ _id: workId }),
        budget: await collections.gateState.findOne({ _id: "budget:2026-11-21" }),
      });
      return { state: "started", executionId: "exec-1", sessionId: "s-1" };
    },
  });
  await h.tick();
  h.env.alerts.push(alert(ID_B));
  await h.tick();
  assert.strictEqual(seenAtStart.length, 1);
  assert.strictEqual(seenAtStart[0].work.status, "pending");
  assert.strictEqual(seenAtStart[0].work.userId, "watch");
  assert.deepStrictEqual(seenAtStart[0].work.alertIds, [ID_B]);
  assert.strictEqual(seenAtStart[0].budget.used, 1);
});

function newAlertEveryTick(h) {
  let n = 0;
  return async () => {
    n += 1;
    const id = "32b6e34b3d91647abb21" + String(1000 + n).slice(-4);
    h.env.alerts.push(alert(id));
    return h.tick();
  };
}

test("started: the execution id and session id are stored on the work item", async () => {
  const h = harness({
    alerts: [alert(ID_A)],
    startRun: async () => ({ state: "started", executionId: "exec-42", sessionId: "platform-session-7" }),
  });
  await h.tick();
  h.env.alerts.push(alert(ID_B));
  await h.tick();
  const work = h.collections.work.docs[0];
  assert.strictEqual(work.status, "invoked");
  assert.strictEqual(work.executionId, "exec-42");
  assert.strictEqual(work.sessionId, "platform-session-7");
});

test("uncertain: the work is marked uncertain, surfaced once, never retried, budget stays charged", async () => {
  const h = harness({
    alerts: [alert(ID_A)],
    startRun: async () => ({ state: "uncertain", reason: "idle deadline" }),
  });
  await h.tick();
  h.env.alerts.push(alert(ID_B));
  const tick = await h.tick();
  const work = h.collections.work.docs[0];
  assert.strictEqual(work.status, "uncertain");
  assert.strictEqual(work.uncertainReason, "idle deadline");
  assert.strictEqual(tick.outcome, "uncertain");
  assert.strictEqual(h.notices.length, 1);
  assert.strictEqual(h.notices[0].cause, "work_uncertain:" + work._id);
  assert.match(h.notices[0].text, /could not confirm whether the run was admitted/);
  assert.strictEqual((await h.tick()).cause, "no_change");
  assert.strictEqual(h.startRunCalls.length, 1);
  assert.strictEqual(h.notices.length, 1);
  assert.strictEqual(h.collections.gateState.docs.find((d) => d._id === "budget:2026-11-21").used, 1);
});

test("not_admitted: a notice that could not be written is not lost", async () => {
  const h = harness({
    alerts: [alert(ID_A)],
    startRun: async () => ({ state: "not_admitted", reason: "gateway answered 503" }),
  });
  await h.tick();
  h.env.alerts.push(alert(ID_B));
  const emit = h.deps.emitNotice;
  let broken = true;
  h.deps.emitNotice = async (notice) => {
    if (broken) throw new Error("outbox is unavailable");
    return emit(notice);
  };
  await assert.rejects(h.tick());
  broken = false;
  assert.strictEqual(h.collections.work.docs[0].status, "pending", "still owed a notice");
  h.clock.t += 15 * 60000;
  await h.tick();
  assert.strictEqual(h.collections.work.docs[0].status, "uncertain");
  assert.strictEqual(h.notices.length, 1);
  assert.strictEqual(h.notices[0].cause, "work_uncertain:" + h.collections.work.docs[0]._id);
  assert.strictEqual(h.startRunCalls.length, 1);
});

test("not_admitted: the work is marked failed with the reason and the budget charge stands", async () => {
  const h = harness({
    alerts: [alert(ID_A)],
    startRun: async () => ({ state: "not_admitted", reason: "gateway answered 503" }),
  });
  await h.tick();
  h.env.alerts.push(alert(ID_B));
  const tick = await h.tick();
  const work = h.collections.work.docs[0];
  assert.strictEqual(work.status, "failed");
  assert.strictEqual(work.failure.reason, "gateway answered 503");
  assert.strictEqual(tick.outcome, "not_admitted");
  assert.strictEqual((await h.tick()).cause, "no_change");
  assert.strictEqual(h.startRunCalls.length, 1);
  assert.strictEqual(h.collections.gateState.docs.find((d) => d._id === "budget:2026-11-21").used, 1);
});

test("a startRun that throws is treated as uncertain and is not retried", async () => {
  const h = harness({
    alerts: [alert(ID_A)],
    startRun: async () => {
      throw new Error("socket hang up");
    },
  });
  await h.tick();
  h.env.alerts.push(alert(ID_B));
  await h.tick();
  const work = h.collections.work.docs[0];
  assert.strictEqual(work.status, "uncertain");
  assert.match(work.uncertainReason, /socket hang up/);
  assert.strictEqual(h.notices.length, 1);
  assert.strictEqual((await h.tick()).cause, "no_change");
  assert.strictEqual(h.startRunCalls.length, 1);
});

test("the 25th wake of a day is refused and recorded; the next day starts a fresh budget", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  await h.tick();
  const wake = newAlertEveryTick(h);
  for (let i = 0; i < 24; i++) assert.strictEqual((await wake()).cause, "wake");
  assert.strictEqual(h.startRunCalls.length, 24);
  const refused = await wake();
  assert.strictEqual(refused.cause, "budget_exhausted");
  assert.strictEqual(h.startRunCalls.length, 24);
  const work = h.collections.work.docs[24];
  assert.strictEqual(work.status, "failed");
  assert.strictEqual(work.failure.reason, "budget_exhausted");
  assert.strictEqual(h.collections.gateState.docs.find((d) => d._id === "budget:2026-11-21").used, 24);
  h.clock.t = Date.parse("2026-11-22T00:05:00Z");
  assert.strictEqual((await wake()).cause, "wake");
  assert.strictEqual(h.startRunCalls.length, 25);
  assert.strictEqual(h.collections.gateState.docs.find((d) => d._id === "budget:2026-11-22").used, 1);
});

test("incomplete pagination keeps the baseline, records unknown and sends one notice per cause", async () => {
  const h = harness({ alerts: [alert(ID_A), alert(ID_B), alert(ID_C)] });
  await h.tick();
  h.env.failOnPage = 2;
  const first = await h.tick();
  assert.strictEqual(first.cause, "unknown");
  assert.strictEqual(first.read.kind, "rate_limited");
  assert.strictEqual(first.read.retryAfterSeconds, 55);
  assert.strictEqual(h.notices.length, 1);
  assert.match(h.notices[0].cause, /^lost_visibility:rate_limited:2026-11-21T10:05:00\.000Z$/);
  assert.match(h.notices[0].text, /cluster1/);

  assert.strictEqual((await h.tick()).cause, "unknown");
  assert.strictEqual(h.notices.length, 1);

  h.env.failure = { ok: false, kind: "http_error", status: 503 };
  assert.strictEqual((await h.tick()).cause, "unknown");
  assert.strictEqual(h.notices.length, 2);
  assert.match(h.notices[1].cause, /^lost_visibility:http_error:2026-11-21T10:05:00\.000Z$/);
  assert.strictEqual(h.startRunCalls.length, 0);

  h.env.alerts.push(alert("32b6e34b3d91647abb20e7bb"));
  h.env.failOnPage = null;
  const recovered = await h.tick();
  assert.strictEqual(recovered.cause, "wake");
  assert.deepStrictEqual(
    h.startRunCalls[0].payload.alerts.map((a) => a.id),
    ["32b6e34b3d91647abb20e7bb"]
  );
});

test("a later outage is a new cause and sends its own notice", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  await h.tick();
  h.env.failOnPage = 1;
  await h.tick();
  h.env.failOnPage = null;
  assert.strictEqual((await h.tick()).cause, "no_change");
  h.env.failOnPage = 1;
  await h.tick();
  assert.deepStrictEqual(h.notices.map((n) => n.cause.split(":")[0]), ["lost_visibility", "visibility_restored", "lost_visibility"]);
  assert.notStrictEqual(h.notices[0].cause, h.notices[2].cause);
});

test("an incomplete first read leaves no baseline, so the next complete read is still silent", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  h.env.failOnPage = 1;
  assert.strictEqual((await h.tick()).cause, "unknown");
  h.env.failOnPage = null;
  assert.strictEqual((await h.tick()).cause, "baseline");
  assert.strictEqual(h.startRunCalls.length, 0);
});

test("hitting the page cap is an incomplete read", async () => {
  const h = harness({ alerts: [alert(ID_A), alert(ID_B), alert(ID_C)], config: { maxPages: 2 } });
  const tick = await h.tick();
  assert.strictEqual(tick.cause, "unknown");
  assert.strictEqual(tick.read.kind, "page_cap");
});

test("a page without a results array is an incomplete read", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  h.deps.reader.listAlerts = async () => ({ ok: true, body: { totalCount: 0 } });
  const tick = await h.tick();
  assert.strictEqual(tick.cause, "unknown");
  assert.strictEqual(tick.read.kind, "bad_response");
});

const QUIET = { quietHours: { start: "22:00", end: "07:00" }, utcOffsetMinutes: 0 };

test("quiet hours hold a new alert, then wake after rechecking that it is still open", async () => {
  const h = harness({ alerts: [alert(ID_A)], config: QUIET });
  h.clock.t = Date.parse("2026-11-21T21:00:00Z");
  await h.tick();
  h.clock.t = Date.parse("2026-11-21T22:30:00Z");
  h.env.alerts.push(alert(ID_B));
  const held = await h.tick();
  assert.strictEqual(held.cause, "quiet_hold");
  assert.strictEqual(held.pendingCount, 1);
  h.clock.t = Date.parse("2026-11-22T06:00:00Z");
  assert.strictEqual((await h.tick()).cause, "quiet_hold");
  assert.strictEqual(h.startRunCalls.length, 0);

  h.clock.t = Date.parse("2026-11-22T07:05:00Z");
  h.env.alerts[1] = alert(ID_B, { updated: "2026-11-22T07:00:00Z", severity: "CRITICAL" });
  const woke = await h.tick();
  assert.strictEqual(woke.cause, "wake");
  assert.strictEqual(h.startRunCalls.length, 1);
  assert.strictEqual(h.startRunCalls[0].payload.alerts[0].severity, "CRITICAL");
  assert.strictEqual((await h.tick()).cause, "no_change");
  assert.strictEqual(h.startRunCalls.length, 1);
});

test("quiet hours: a held alert that cleared is dropped and recorded, not sent", async () => {
  const h = harness({ alerts: [alert(ID_A)], config: QUIET });
  h.clock.t = Date.parse("2026-11-21T21:00:00Z");
  await h.tick();
  h.clock.t = Date.parse("2026-11-21T23:00:00Z");
  h.env.alerts.push(alert(ID_B));
  await h.tick();
  h.clock.t = Date.parse("2026-11-22T07:10:00Z");
  h.env.alerts[1] = alert(ID_B, { status: "CLOSED", resolved: "2026-11-22T03:00:00Z" });
  const tick = await h.tick();
  assert.strictEqual(tick.cause, "pending_cleared");
  assert.deepStrictEqual(tick.droppedCleared, [ID_B]);
  assert.strictEqual(h.startRunCalls.length, 0);
  assert.strictEqual(h.notices.length, 1, "what opened and cleared overnight is still told");
  assert.match(h.notices[0].text, /^Alert: .* on cluster1.*opened and cleared during quiet hours/);
  assert.strictEqual((await h.tick()).cause, "no_change");
});

test("quiet hours use the configured UTC offset", async () => {
  const h = harness({ alerts: [alert(ID_A)], config: { quietHours: QUIET.quietHours, utcOffsetMinutes: 120 } });
  h.clock.t = Date.parse("2026-11-21T10:00:00Z");
  await h.tick();
  h.clock.t = Date.parse("2026-11-21T20:30:00Z");
  h.env.alerts.push(alert(ID_B));
  assert.strictEqual((await h.tick()).cause, "quiet_hold");
  h.clock.t = Date.parse("2026-11-22T04:30:00Z");
  assert.strictEqual((await h.tick()).cause, "quiet_hold");
  h.clock.t = Date.parse("2026-11-22T05:30:00Z");
  assert.strictEqual((await h.tick()).cause, "wake");
});

test("a held alert waits through an incomplete read at the end of quiet hours", async () => {
  const h = harness({ alerts: [alert(ID_A)], config: QUIET });
  h.clock.t = Date.parse("2026-11-21T21:00:00Z");
  await h.tick();
  h.clock.t = Date.parse("2026-11-21T22:30:00Z");
  h.env.alerts.push(alert(ID_B));
  await h.tick();
  h.clock.t = Date.parse("2026-11-22T07:05:00Z");
  h.env.failOnPage = 1;
  assert.strictEqual((await h.tick()).cause, "unknown");
  assert.strictEqual(h.startRunCalls.length, 0);
  h.env.failOnPage = null;
  assert.strictEqual((await h.tick()).cause, "wake");
});

test("an instance missing from one complete read and back again is not a new wake; old ids are pruned", async () => {
  const h = harness({ alerts: [alert(ID_A), alert(ID_B)] });
  await h.tick();
  h.env.alerts.pop();
  assert.strictEqual((await h.tick()).cause, "no_change");
  h.env.alerts.push(alert(ID_B));
  assert.strictEqual((await h.tick()).cause, "no_change");
  assert.strictEqual(h.startRunCalls.length, 0);

  h.env.alerts.pop();
  await h.tick();
  h.clock.t += 73 * 3600 * 1000;
  await h.tick();
  const state = h.collections.gateState.docs.find((d) => d._id === "alerts");
  assert.deepStrictEqual(Object.keys(state.seen), [ID_A]);
});

test("context reads happen only on a wake, use the allowlist and cluster filter, and are context only", async () => {
  const h = harness({
    alerts: [alert(ID_A)],
    config: { eventTypes: ["CLUSTER_MONGOS_IS_MISSING"], processId: "cluster1-shard-00-00.example.mongodb.net:27017" },
  });
  h.env.events = [
    { id: "e1", created: "2026-11-21T10:01:00Z", eventTypeName: "CLUSTER_MONGOS_IS_MISSING", groupId: GROUP_ID },
    { id: "e2", created: "2026-11-21T10:02:00Z", eventTypeName: "CLUSTER_MONGOS_IS_MISSING", groupId: GROUP_ID },
    { id: "e3", created: "2026-11-21T10:03:00Z", eventTypeName: "CLUSTER_MONGOS_IS_MISSING", groupId: GROUP_ID },
  ];
  h.env.suggested = {
    shapes: [{ id: "s1", namespace: "sampledb.orders", count: 1024, avgMs: 108, inefficiencyScore: 10000, operations: [] }],
    suggestedIndexes: [],
  };
  await h.tick();
  await h.tick();
  assert.strictEqual(h.readerCalls.filter((c) => c.op !== "listAlerts").length, 0);

  h.env.alerts.push(alert(ID_B));
  const tick = await h.tick();
  assert.strictEqual(tick.cause, "wake");
  const eventCalls = h.readerCalls.filter((c) => c.op === "listEvents" && c.params.clusterNames);
  assert.deepStrictEqual(
    eventCalls.map((c) => c.params.pageNum),
    [1, 2, 3]
  );
  assert.deepStrictEqual(eventCalls[0].params.clusterNames, ["cluster1"]);
  assert.deepStrictEqual(eventCalls[0].params.eventType, ["CLUSTER_MONGOS_IS_MISSING"]);
  assert.strictEqual(eventCalls[0].params.minDate, "2026-11-21T09:10:00.000Z");
  const context = h.startRunCalls[0].payload.context;
  assert.strictEqual(context.events.complete, true);
  assert.deepStrictEqual(
    context.events.items.map((e) => e.id),
    ["e1", "e2", "e3"]
  );
  assert.strictEqual(context.performanceAdvisor.complete, true);
  assert.strictEqual(context.performanceAdvisor.shapes[0].namespace, "sampledb.orders");
  const advisorCall = h.readerCalls.find((c) => c.op === "getSuggestedIndexes");
  assert.strictEqual(advisorCall.params.processId, "cluster1-shard-00-00.example.mongodb.net:27017");
});

test("a rate-limited context read is recorded as incomplete context and does not block the wake or send a notice", async () => {
  const h = harness({ alerts: [alert(ID_A)], config: { eventTypes: ["CLUSTER_MONGOS_IS_MISSING"] } });
  await h.tick();
  h.env.eventsFailure = { ok: false, kind: "rate_limited", status: 429, retryAfterSeconds: 30 };
  h.env.alerts.push(alert(ID_B));
  const tick = await h.tick();
  assert.strictEqual(tick.cause, "wake");
  const events = h.startRunCalls[0].payload.context.events;
  assert.strictEqual(events.complete, false);
  assert.strictEqual(events.kind, "rate_limited");
  assert.strictEqual(h.startRunCalls[0].payload.context.performanceAdvisor.skipped, "no_process_id");
  assert.strictEqual(h.notices.length, 0);
});

test("replaying a tick whose state write was lost does not claim, charge or start a second time", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  await h.tick();
  const stateBefore = clone(h.collections.gateState.docs.find((d) => d._id === "alerts"));
  h.env.alerts.push(alert(ID_B));
  await h.tick();
  Object.assign(
    h.collections.gateState.docs.find((d) => d._id === "alerts"),
    stateBefore
  );
  const replay = await h.tick();
  assert.strictEqual(replay.cause, "duplicate_claim");
  assert.strictEqual(h.startRunCalls.length, 1);
  assert.strictEqual(h.collections.work.docs.length, 1);
  assert.strictEqual(h.collections.gateState.docs.find((d) => d._id === "budget:2026-11-21").used, 1);
});

test("a config without a group id or cluster name records a config_error tick and starts nothing", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  h.deps.config = { clusterName: "cluster1" };
  const first = await runGate(h.deps);
  assert.strictEqual(first.cause, "config_error");
  assert.match(first.error, /groupId/);
  h.deps.config = undefined;
  const second = await runGate(h.deps);
  assert.strictEqual(second.cause, "config_error");
  assert.deepStrictEqual(
    h.collections.ticks.docs.map((t) => t.cause),
    ["config_error", "config_error"]
  );
  assert.strictEqual(h.readerCalls.length, 0);
  assert.strictEqual(h.startRunCalls.length, 0);
});

test("an alert id is posted at most once across work items, even when a crash loses the state write and the next fresh set differs", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  await h.tick();
  const stateCollection = h.collections.gateState;
  const realUpdateOne = stateCollection.updateOne;
  let failNext = true;
  stateCollection.updateOne = async function (filter, update, options) {
    if (failNext && filter._id === "alerts" && update.$set && update.$set.seen) {
      failNext = false;
      throw new Error("simulated crash before the state write");
    }
    return realUpdateOne.call(stateCollection, filter, update, options);
  };

  h.env.alerts.push(alert(ID_B));
  await assert.rejects(() => h.tick(), /simulated crash/);
  h.env.alerts.push(alert(ID_C));
  const tick = await h.tick();

  const posted = [].concat(...h.startRunCalls.map((c) => c.payload.alerts.map((a) => a.id)));
  assert.deepStrictEqual(posted.slice().sort(), [ID_B, ID_C]);
  assert.strictEqual(tick.cause, "wake");
  assert.strictEqual(h.collections.gateState.docs.find((d) => d._id === "budget:2026-11-21").used, 2);
  assert.strictEqual((await h.tick()).cause, "no_change");
  assert.strictEqual(h.startRunCalls.length, 2);
});

test("context reads finish before anything is claimed or charged", async () => {
  const h = harness({
    alerts: [alert(ID_A)],
    config: { eventTypes: ["CLUSTER_MONGOS_IS_MISSING"], processId: "cluster1-shard-00-00.example.mongodb.net:27017" },
  });
  await h.tick();
  const stored = [];
  ["listEvents", "getSuggestedIndexes"].forEach((op) => {
    const real = h.deps.reader[op];
    h.deps.reader[op] = async (params) => {
      stored.push({
        op,
        work: h.collections.work.docs.length,
        claimsAndBudget: h.collections.gateState.docs.filter((d) => d._id !== "alerts").length,
      });
      return real(params);
    };
  });
  h.env.alerts.push(alert(ID_B));
  assert.strictEqual((await h.tick()).cause, "wake");
  assert.ok(stored.length >= 2);
  stored.forEach((s) => assert.deepStrictEqual([s.work, s.claimsAndBudget], [0, 0], s.op));
});

test("a pending work item older than the recovery limit becomes uncertain with one notice and is never started again", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  await h.tick();
  h.collections.work.docs.push({
    _id: "work-stale",
    kind: "alert_delta",
    status: "pending",
    userId: "owner",
    sessionId: "session-stale",
    alertIds: [ID_B],
    createdAt: new Date(h.clock.t - 11 * 60 * 1000),
  });
  h.collections.work.docs.push({
    _id: "work-young",
    kind: "alert_delta",
    status: "pending",
    userId: "owner",
    sessionId: "session-young",
    alertIds: [ID_C],
    createdAt: new Date(h.clock.t - 2 * 60 * 1000),
  });
  const tick = await h.tick();
  const stale = h.collections.work.docs.find((d) => d._id === "work-stale");
  assert.strictEqual(stale.status, "uncertain");
  assert.strictEqual(stale.uncertainReason, "stale_pending");
  assert.strictEqual(h.collections.work.docs.find((d) => d._id === "work-young").status, "pending");
  assert.deepStrictEqual(h.notices.map((n) => n.cause), ["work_uncertain:work-stale"]);
  assert.deepStrictEqual(tick.staleUncertain, ["work-stale"]);
  assert.strictEqual(h.startRunCalls.length, 0);
  await h.tick();
  assert.strictEqual(h.notices.length, 1);
  assert.strictEqual(h.startRunCalls.length, 0);
});

test("the recovery limit comes from config", async () => {
  const h = harness({ alerts: [alert(ID_A)], config: { workRecoveryMinutes: 1 } });
  await h.tick();
  h.collections.work.docs.push({ _id: "work-x",
    kind: "alert_delta", status: "pending", alertIds: [ID_B], createdAt: new Date(h.clock.t - 2 * 60 * 1000) });
  await h.tick();
  assert.strictEqual(h.collections.work.docs[0].status, "uncertain");
});

test("every startRun carries a non-empty message built from the delta, and keeps the delta in payload", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  await h.tick();
  h.env.alerts.push(alert(ID_B, { eventTypeName: "CLUSTER_MONGOS_IS_MISSING" }));
  h.env.alerts.push(alert(ID_C, { eventTypeName: "OUTSIDE_METRIC_THRESHOLD" }));
  await h.tick();
  const call = h.startRunCalls[0];
  assert.strictEqual(typeof call.message, "string");
  assert.ok(call.message.length > 0);
  [ID_B, ID_C, "CLUSTER_MONGOS_IS_MISSING", "OUTSIDE_METRIC_THRESHOLD", "cluster1"].forEach((part) =>
    assert.ok(call.message.includes(part), part)
  );
  assert.deepStrictEqual(
    call.payload.alerts.map((a) => a.id),
    [ID_B, ID_C]
  );
});

test("an uncertain outcome that carries an execution id stores it, without marking the run invoked", async () => {
  const h = harness({
    alerts: [alert(ID_A)],
    startRun: async ({ sessionId }) => ({ state: "uncertain", reason: "bind_failed", executionId: "exec-late", sessionId }),
  });
  await h.tick();
  h.env.alerts.push(alert(ID_B));
  await h.tick();
  const work = h.collections.work.docs[0];
  assert.strictEqual(work.status, "uncertain");
  assert.strictEqual(work.executionId, "exec-late");
  assert.strictEqual(work.uncertainReason, "bind_failed");
});

test("a late bind that already made the work invoked is not overwritten by uncertain", async () => {
  const h = harness({
    alerts: [alert(ID_A)],
    startRun: async ({ workId }, { collections }) => {
      await collections.work.updateOne({ _id: workId, status: "pending" }, { $set: { status: "invoked", executionId: "exec-bound" } });
      return { state: "uncertain", reason: "absolute_timeout", executionId: "exec-bound" };
    },
  });
  await h.tick();
  h.env.alerts.push(alert(ID_B));
  await h.tick();
  assert.strictEqual(h.collections.work.docs[0].status, "invoked");
});

test("the uncertain notice is sent before the state and tick writes", async () => {
  const h = harness({
    alerts: [alert(ID_A)],
    startRun: async () => ({ state: "uncertain", reason: "idle_timeout" }),
  });
  await h.tick();
  const atNotice = [];
  const realEmit = h.deps.emitNotice;
  h.deps.emitNotice = async (notice) => {
    const state = h.collections.gateState.docs.find((d) => d._id === "alerts");
    atNotice.push({ ticks: h.collections.ticks.docs.length, seenB: ID_B in state.seen });
    return realEmit(notice);
  };
  h.env.alerts.push(alert(ID_B));
  await h.tick();
  assert.deepStrictEqual(atNotice, [{ ticks: 1, seenB: false }]);
});

function failOnce(collection, method, predicate) {
  const original = collection[method];
  let armed = true;
  collection[method] = async function (...args) {
    if (armed && predicate(...args)) {
      armed = false;
      throw new Error("simulated crash in " + method);
    }
    return original.apply(this, args);
  };
}

const claimDocs = (h) => h.collections.gateState.docs.filter((d) => d._id.indexOf("claim:") === 0);

test("a throw on the first work write loses nothing: the alert wakes on the next tick", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  await h.tick();
  failOnce(h.collections.work, "updateOne", () => true);
  h.env.alerts.push(alert(ID_B));
  await assert.rejects(() => h.tick(), /simulated crash/);
  assert.strictEqual(claimDocs(h).length, 0);
  const tick = await h.tick();
  assert.strictEqual(tick.cause, "wake");
  assert.deepStrictEqual(
    h.startRunCalls[0].payload.alerts.map((a) => a.id),
    [ID_B]
  );
});

test("a crash after the work item is written and before the alerts are set is recovered by the sweep, with one notice and no POST", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  await h.tick();
  let writes = 0;
  failOnce(h.collections.work, "updateOne", () => ++writes === 2);
  h.env.alerts.push(alert(ID_B));
  await assert.rejects(() => h.tick(), /simulated crash/);
  assert.strictEqual(h.collections.work.docs.length, 1);
  assert.strictEqual(h.collections.work.docs[0].status, "pending");
  h.clock.t += 15 * 60 * 1000;
  const tick = await h.tick();
  assert.strictEqual(h.collections.work.docs[0].status, "uncertain");
  assert.strictEqual(tick.staleUncertain.length, 1);
  assert.deepStrictEqual(h.notices.map((n) => n.cause), ["work_uncertain:" + h.collections.work.docs[0]._id]);
  assert.strictEqual(h.startRunCalls.length, 0);
  await h.tick();
  assert.strictEqual(h.notices.length, 1);
});

test("a throw on a later alert claim leaves a pending work item that the sweep surfaces once", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  await h.tick();
  failOnce(h.collections.gateState, "updateOne", (filter) => filter._id === "claim:" + ID_C);
  h.env.alerts.push(alert(ID_B));
  h.env.alerts.push(alert(ID_C));
  await assert.rejects(() => h.tick(), /simulated crash/);
  assert.deepStrictEqual(claimDocs(h).map((d) => d._id), ["claim:" + ID_B]);
  assert.strictEqual(claimDocs(h)[0].workId, h.collections.work.docs[0]._id);
  assert.strictEqual(h.startRunCalls.length, 0);
  h.clock.t += 15 * 60 * 1000;
  await h.tick();
  assert.strictEqual(h.collections.work.docs[0].status, "uncertain");
  assert.strictEqual(h.notices.length, 1);
  const posted = [].concat(...h.startRunCalls.map((c) => c.payload.alerts.map((a) => a.id)));
  assert.deepStrictEqual(posted, [ID_C]);
});

test("a claim lost to another run leaves no pending work item behind", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  await h.tick();
  h.collections.gateState.docs.push({ _id: "claim:" + ID_B, workId: "work-other" });
  const realFindOne = h.collections.gateState.findOne;
  h.collections.gateState.findOne = async function (filter) {
    if (filter._id === "claim:" + ID_B) return null;
    return realFindOne.call(this, filter);
  };
  h.env.alerts.push(alert(ID_B));
  const tick = await h.tick();
  assert.strictEqual(tick.cause, "duplicate_claim");
  assert.strictEqual(h.collections.work.docs.length, 1);
  assert.strictEqual(h.collections.work.docs[0].status, "failed");
  assert.strictEqual(h.collections.work.docs[0].failure.reason, "duplicate_claim");
  h.clock.t += 15 * 60 * 1000;
  await h.tick();
  assert.strictEqual(h.notices.length, 0);
});

test("a throw in the middle of a tick records an error tick and is rethrown", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  await h.tick();
  failOnce(h.collections.work, "updateOne", () => true);
  h.env.alerts.push(alert(ID_B));
  await assert.rejects(() => runGate(h.deps), /simulated crash/);
  const last = h.collections.ticks.docs[h.collections.ticks.docs.length - 1];
  assert.strictEqual(last.cause, "error");
  assert.match(last.error, /simulated crash/);
});

test("the uncertain notice says only what is known: the run may or may not have been admitted", async () => {
  const h = harness({
    alerts: [alert(ID_A)],
    startRun: async () => ({ state: "uncertain", reason: "absolute_timeout" }),
  });
  await h.tick();
  h.env.alerts.push(alert(ID_B));
  await h.tick();
  const text = h.notices[0].text;
  assert.match(text, /could not confirm whether the run was admitted/);
  assert.match(text, /its result cannot be tracked/i);
  assert.match(text, /did not answer in time/);
  assert.doesNotMatch(text, /absolute_timeout/);
  assert.match(text, /will not retry/);
});

test("the stale-pending notice says only that the run was never confirmed as admitted", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  await h.tick();
  h.collections.work.docs.push({ _id: "work-stale",
    kind: "alert_delta", status: "pending", alertIds: [ID_B], createdAt: new Date(h.clock.t - 11 * 60 * 1000) });
  await h.tick();
  const text = h.notices[0].text;
  assert.match(text, /never confirmed/);
  assert.doesNotMatch(text, /work-stale/);
  assert.ok(!text.includes(ID_B));
  assert.doesNotMatch(text, /started a diagnosis/);
  assert.doesNotMatch(text, /result will/);
});

test("an alert without an event type is described as an unknown event type", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  await h.tick();
  h.env.alerts.push(alert(ID_B, { eventTypeName: undefined }));
  await h.tick();
  assert.match(h.startRunCalls[0].message, /unknown event type \(alert /);
  assert.doesNotMatch(h.startRunCalls[0].message, /undefined/);
});

function failOnceAfter(collection, method, predicate) {
  const original = collection[method];
  let armed = true;
  collection[method] = async function (...args) {
    const result = await original.apply(this, args);
    if (armed && predicate(...args)) {
      armed = false;
      throw new Error("simulated crash after " + method);
    }
    return result;
  };
}

async function orphanScenario(arm) {
  const h = harness({ alerts: [alert(ID_A)] });
  await h.tick();
  arm(h);
  h.env.alerts.push(alert(ID_B));
  await assert.rejects(() => h.tick(), /simulated crash/);
  h.clock.t += FIVE_MIN;
  assert.strictEqual(h.collections.work.docs.length === 1 && h.collections.work.docs[0].status, "pending");
  assert.strictEqual(claimDocs(h).length, 0);
  assert.strictEqual((await h.tick()).cause, "wake");
  assert.strictEqual(h.startRunCalls.length, 1);
  h.clock.t += 15 * 60 * 1000;
  await h.tick();
  return h;
}

test("an orphan pending item that owns no claim becomes failed(no_claims) with no notice: crash right after the work write", async () => {
  const h = await orphanScenario((x) => failOnceAfter(x.collections.work, "updateOne", () => true));
  const orphan = h.collections.work.docs[0];
  assert.strictEqual(orphan.status, "failed");
  assert.strictEqual(orphan.failure.reason, "no_claims");
  assert.strictEqual(h.notices.length, 0);
  assert.strictEqual(h.startRunCalls.length, 1);
});

test("an orphan pending item that owns no claim becomes failed(no_claims) with no notice: first claim throws", async () => {
  const h = await orphanScenario((x) => failOnce(x.collections.gateState, "updateOne", (filter) => filter._id === "claim:" + ID_B));
  const orphan = h.collections.work.docs[0];
  assert.strictEqual(orphan.status, "failed");
  assert.strictEqual(orphan.failure.reason, "no_claims");
  assert.strictEqual(h.notices.length, 0);
});

test("a stale item that owns only some of its candidates names only those alerts in its notice", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  await h.tick();
  h.collections.work.docs.push({
    _id: "work-partial",
    kind: "alert_delta",
    status: "pending",
    candidateIds: [ID_B, ID_C],
    candidateInfo: [
      { id: ID_B, eventTypeName: "HOST_DOWN", clusterName: "cluster1", created: "2026-11-21T09:00:00Z" },
      { id: ID_C, eventTypeName: "REPLICATION_OOS", clusterName: "cluster1", created: "2026-11-21T09:00:00Z" },
    ],
    createdAt: new Date(h.clock.t - 11 * 60 * 1000),
  });
  h.collections.gateState.docs.push({ _id: "claim:" + ID_B, workId: "work-partial" });
  h.collections.gateState.docs.push({ _id: "claim:" + ID_C, workId: "work-other" });
  await h.tick();
  assert.strictEqual(h.collections.work.docs.find((d) => d._id === "work-partial").status, "uncertain");
  assert.strictEqual(h.notices.length, 1);
  assert.match(h.notices[0].text, /HOST_DOWN/);
  assert.doesNotMatch(h.notices[0].text, /REPLICATION_OOS/);
  assert.ok(!h.notices[0].text.includes(ID_B));
});

test("the uncertain notice promises delivery only when an execution id is stored, and names the alert", async () => {
  const withId = harness({
    alerts: [alert(ID_A)],
    startRun: async () => ({ state: "uncertain", reason: "bind_failed", executionId: "exec-known" }),
  });
  await withId.tick();
  withId.env.alerts.push(alert(ID_B));
  await withId.tick();
  assert.match(withId.notices[0].text, /its result will still be delivered/i);
  assert.ok(withId.notices[0].text.startsWith("Alert: OUTSIDE_METRIC_THRESHOLD on cluster1"));

  const withoutId = harness({
    alerts: [alert(ID_A)],
    startRun: async () => ({ state: "uncertain", reason: "idle_timeout" }),
  });
  await withoutId.tick();
  withoutId.env.alerts.push(alert(ID_B));
  await withoutId.tick();
  assert.match(withoutId.notices[0].text, /its result cannot be tracked/i);
  assert.doesNotMatch(withoutId.notices[0].text, /will still be delivered/);
  assert.ok(withoutId.notices[0].text.startsWith("Alert: OUTSIDE_METRIC_THRESHOLD on cluster1"));
});

test("the gate's stale sweep leaves a pending chat work item alone", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  await h.tick();
  const chat = {
    _id: "work-chat-1",
    kind: "chat",
    status: "pending",
    createdAt: new Date(h.clock.t - 30 * 60 * 1000),
  };
  h.collections.work.docs.push(clone(chat));
  const tick = await h.tick();
  await h.tick();
  assert.deepStrictEqual(h.collections.work.docs[0], chat);
  assert.strictEqual(h.notices.length, 0);
  assert.strictEqual(tick.staleUncertain, undefined);
});

test("the gate writes kind alert_delta on its work items, and its own stale items are still swept", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  await h.tick();
  failOnceAfter(h.collections.work, "updateOne", () => true);
  h.env.alerts.push(alert(ID_B));
  await assert.rejects(() => h.tick(), /simulated crash/);
  assert.strictEqual(h.collections.work.docs[0].kind, "alert_delta");
  h.clock.t += 15 * 60 * 1000;
  await h.tick();
  assert.strictEqual(h.collections.work.docs.filter((d) => d.status === "pending").length, 0);
});

test("gate config defaults the zone to UTC, keeps a zone, a label and an explicit offset, and refuses another zone or a non-number offset by name", () => {
  const base = { groupId: GROUP_ID, clusterName: "cluster1" };
  assert.strictEqual(normalizeConfig(base).timeZone, "UTC");
  assert.strictEqual(normalizeConfig(base).utcOffsetMinutes, undefined);
  assert.strictEqual(normalizeConfig(base).timeZoneLabel, undefined);
  assert.strictEqual(normalizeConfig(Object.assign({ timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" }, base)).timeZone, "Asia/Jerusalem");
  assert.strictEqual(normalizeConfig(Object.assign({ timeZoneLabel: "server time" }, base)).timeZoneLabel, "server time");
  assert.strictEqual(normalizeConfig(Object.assign({ utcOffsetMinutes: 0 }, base)).utcOffsetMinutes, 0);
  assert.throws(() => normalizeConfig(Object.assign({ timeZone: "Europe/Berlin" }, base)), /gate config: timeZone must be UTC or Asia\/Jerusalem \(any other zone is utcOffsetMinutes\), got Europe\/Berlin/);
  assert.throws(() => normalizeConfig(Object.assign({ utcOffsetMinutes: "120" }, base)), /gate config: utcOffsetMinutes must be a number/);
  assert.throws(() => normalizeConfig(Object.assign({ timeZone: "Asia/Jerusalem", utcOffsetMinutes: 120 }, base)), /gate config: set timeZone or utcOffsetMinutes, not both/);
  assert.strictEqual(normalizeConfig(Object.assign({ utcOffsetMinutes: 120 }, base)).timeZone, undefined);
});

test("identity: an alert run and its work item are user watch, and the payload names gateConfig.agentUserId", async () => {
  const h = harness({ alerts: [alert(ID_A)], config: { agentUserId: "dana" } });
  await h.tick();
  h.env.alerts.push(alert(ID_B));
  assert.strictEqual((await h.tick()).cause, "wake");
  assert.strictEqual(h.startRunCalls[0].userId, "watch");
  assert.strictEqual(h.startRunCalls[0].payload.ownerUserId, "dana");
  assert.strictEqual(h.collections.work.docs[0].userId, "watch");
});

test("identity: agentUserId defaults to owner, and anything but a non-empty string is a gate config error", () => {
  const base = { groupId: GROUP_ID, clusterName: "cluster1" };
  assert.strictEqual(normalizeConfig(base).agentUserId, "owner");
  assert.strictEqual(normalizeConfig(Object.assign({ agentUserId: "dana" }, base)).agentUserId, "dana");
  ["", 7, null].forEach((agentUserId) => {
    assert.throws(() => normalizeConfig(Object.assign({ agentUserId }, base)), /gate config: agentUserId must be a non-empty string/);
  });
});

test("the gate config refuses watch as the owner's user id", async () => {
  assert.throws(() => normalizeConfig({ groupId: GROUP_ID, clusterName: "cluster1", agentUserId: "watch" }), /agentUserId must not be "watch"/);
  const h = harness({ alerts: [alert(ID_A)] });
  h.deps.config = Object.assign({}, h.deps.config, { agentUserId: "watch" });
  const tick = await runGate(h.deps);
  assert.strictEqual(tick.cause, "config_error");
  assert.strictEqual(h.startRunCalls.length, 0);
});

// What the local runner keeps in its own directory and hands the Functions: the day's charges, the alert claims and
// what the gate has seen.
function runnerRecords() {
  const used = {};
  const claims = {};
  let alerts = null;
  return {
    claims,
    alertState: async () => clone(alerts),
    keepAlertState: async (next) => {
      alerts = clone(next);
    },
    charge: async (day, limit) => ((used[day] || 0) < limit ? ((used[day] = (used[day] || 0) + 1), true) : false),
    claimOf: async (id) => claims[id] || null,
    claim: async (id, workId) => (claims[id] ? false : ((claims[id] = workId), true)),
  };
}

test("resetting budget:<day> does not allow a run past dailyBudget", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  h.deps.runner = runnerRecords();
  h.deps.config = Object.assign({}, h.deps.config, { dailyBudget: 2 });
  await h.tick();
  const wake = newAlertEveryTick(h);
  for (let i = 0; i < 2; i++) assert.strictEqual((await wake()).cause, "wake");
  h.collections.gateState.docs.filter((d) => d._id.indexOf("budget:") === 0).forEach((d) => (d.used = -100));
  assert.strictEqual((await wake()).cause, "budget_exhausted");
  assert.strictEqual(h.startRunCalls.length, 2);
});

test("a planted claim does not suppress a new alert", async () => {
  const h = harness({ alerts: [] });
  h.deps.runner = runnerRecords();
  await h.tick();
  h.collections.gateState.docs.push({ _id: "claim:" + ID_B, claimedAt: new Date(T0), workId: "work-planted" });
  h.env.alerts.push(alert(ID_B));
  assert.strictEqual((await h.tick()).cause, "wake");
  assert.strictEqual(h.startRunCalls.length, 1);
});

const alertRow = (h) => h.collections.gateState.docs.find((d) => d._id === "alerts");

test("alertseen: an alert id written into the database's seen set still gets its wake", async () => {
  const h = harness({ alerts: [] });
  h.deps.runner = runnerRecords();
  await h.tick();
  alertRow(h).seen[ID_B] = T0;
  h.env.alerts.push(alert(ID_B));
  assert.strictEqual((await h.tick()).cause, "wake");
  assert.strictEqual(h.startRunCalls.length, 1);
});

test("alertseen: resetting baselineComplete in the database does not make a new alert part of a silent baseline", async () => {
  const h = harness({ alerts: [] });
  h.deps.runner = runnerRecords();
  await h.tick();
  alertRow(h).baselineComplete = false;
  h.env.alerts.push(alert(ID_B));
  assert.strictEqual((await h.tick()).cause, "wake");
  assert.strictEqual(h.startRunCalls.length, 1);
});

test("alertseen: clearing the database's held alerts in quiet hours does not drop their wake", async () => {
  const h = harness({ alerts: [], config: QUIET });
  h.deps.runner = runnerRecords();
  await h.tick();
  h.clock.t = Date.parse("2026-11-21T23:00:00Z");
  h.env.alerts.push(alert(ID_B));
  assert.strictEqual((await h.tick()).cause, "quiet_hold");
  alertRow(h).pending = {};
  h.clock.t = Date.parse("2026-11-22T08:00:00Z");
  assert.strictEqual((await h.tick()).cause, "wake");
  assert.strictEqual(h.startRunCalls.length, 1);
});

test("alertseen: a runner's first check keeps an alert that was already held waiting for its wake", async () => {
  const h = harness({ alerts: [], config: QUIET });
  h.clock.t = Date.parse("2026-11-21T23:00:00Z");
  await h.tick();
  h.env.alerts.push(alert(ID_B));
  await h.tick();
  h.deps.runner = runnerRecords();
  assert.strictEqual((await h.tick()).cause, "baseline");
  h.clock.t = Date.parse("2026-11-22T08:00:00Z");
  assert.strictEqual((await h.tick()).cause, "wake");
  assert.strictEqual(h.startRunCalls.length, 1);
});

test("with the runner's claims a replayed tick still does not claim, charge or start a second time", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  h.deps.runner = runnerRecords();
  await h.tick();
  const stateBefore = clone(h.collections.gateState.docs.find((d) => d._id === "alerts"));
  const memoryBefore = await h.deps.runner.alertState();
  h.env.alerts.push(alert(ID_B));
  await h.tick();
  // As after a tick that stopped between starting the run and keeping what it saw.
  await h.deps.runner.keepAlertState(memoryBefore);
  Object.assign(h.collections.gateState.docs.find((d) => d._id === "alerts"), stateBefore);
  h.collections.gateState.docs.splice(0, h.collections.gateState.docs.length, ...h.collections.gateState.docs.filter((d) => d._id.indexOf("claim:") !== 0));
  assert.strictEqual((await h.tick()).cause, "duplicate_claim");
  assert.strictEqual(h.startRunCalls.length, 1);
});

test("the gate keeps the overnight clearance count for the brief before and after the first daytime tick", async () => {
  const h = harness({ alerts: [], config: QUIET });
  const state = () => h.collections.gateState.docs.find((d) => d._id === "alerts");
  h.clock.t = Date.parse("2026-11-21T21:00:00Z");
  await h.tick();
  h.clock.t = Date.parse("2026-11-21T23:00:00Z");
  h.env.alerts.push(alert(ID_B));
  await h.tick();
  h.env.alerts = [];
  for (const time of ["06:55", "07:00", "07:05"]) {
    h.clock.t = Date.parse("2026-11-22T" + time + ":00Z");
    await h.tick();
    assert.strictEqual(state().overnightCleared.count, 1, time);
  }
});
