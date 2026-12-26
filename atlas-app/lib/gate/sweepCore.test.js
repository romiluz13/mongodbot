"use strict";

const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const { runSweep, recordSweepConfigError } = require("./sweepCore");
const { clone, fakeCollection } = require("./testSupport");
const { GROUP_ID, event, liveEventsBody } = require("./eventsSupport");
const { PRIMARY, SECONDARY_A, SECONDARY_B, clusterBody, vitalsReader, vitalsEnv } = require("./vitalsSupport");
const { withHealthyNodes } = require("./healthSupport");

const MIN = 60000;
const DAY = 24 * 60 * MIN;
const NOON = Date.parse("2026-11-27T12:00:00Z");
const AUTOSCALE = "COMPUTE_AUTO_SCALE_MAX_INSTANCE_SIZE_FAIL_BASE";
const AUTOSCALE_ID = "event:shopcluster:" + AUTOSCALE;
const SECRETS_ID = "event:project:GROUP_SERVICE_ACCOUNT_SECRETS_EXPIRING";
const UPDATE_ID = "event:shopcluster:CLUSTER_UPDATE_COMPLETED";
const RATE_LIMIT_ID = "sweep:events:rate_limited";

// The events tests run with vitals well under every threshold; the vitals tests ask for the probe's numbers with `vitals: {}`.
function calmNodes() {
  const calm = { SYSTEM_MEMORY_USED: [2000000] };
  return { [PRIMARY]: calm, [SECONDARY_A]: calm, [SECONDARY_B]: calm };
}

function harness(options) {
  const opts = options || {};
  const env = { events: opts.events || liveEventsBody(opts.at || NOON).results, failure: null, throws: null, vitals: vitalsEnv(opts.vitals || { values: calmNodes() }) };
  const clock = { t: opts.at || NOON };
  const collections = {
    findings: fakeCollection("findings"),
    gateState: fakeCollection("gateState"),
    work: fakeCollection("work"),
    sweepTicks: fakeCollection("sweepTicks"),
    pingRecord: fakeCollection("pingRecord"),
  };
  const notices = [];
  const startRunCalls = [];
  const readerCalls = [];
  const reader = Object.assign(vitalsReader(env.vitals, clock), {
    async listEvents(params) {
      readerCalls.push(clone(params));
      if (env.throws) throw new Error(env.throws);
      if (env.failure) return clone(env.failure);
      const since = Date.parse(params.minDate);
      const results = env.events.filter((e) => Date.parse(e.created) >= since);
      return { ok: true, body: { links: [], results: clone(results), totalCount: results.length } };
    },
  });
  withHealthyNodes(reader, clock);
  reader.listAccessLogs = async () => ({ ok: true, body: { accessLogs: [] } });
  const defaultStartRun = async ({ workId, sessionId }) => ({ state: "started", executionId: "exec-" + workId.slice(-6), sessionId });
  const startRunImpl = opts.startRun || defaultStartRun;
  const deps = {
    config: Object.assign({ groupId: GROUP_ID, clusterName: "shopcluster", quietHours: { start: "22:00", end: "07:00" }, utcOffsetMinutes: 120 }, opts.config || {}),
    reader,
    collections,
    now: () => clock.t,
    sha256Hex: (text) => crypto.createHash("sha256").update(text).digest("hex"),
    emitNotice: async (notice) => {
      notices.push(clone(notice));
    },
    startRun: async (request) => {
      startRunCalls.push(clone(request));
      return startRunImpl(request);
    },
  };
  return {
    deps,
    env,
    clock,
    collections,
    notices,
    startRunCalls,
    readerCalls,
    async sweep() {
      await runSweep(deps);
      const ticks = collections.sweepTicks.docs;
      return ticks[ticks.length - 1];
    },
    finding(id) {
      return collections.findings.docs.find((d) => d._id === id);
    },
    state() {
      return collections.gateState.docs.find((d) => d._id === "sweep");
    },
    warnLines() {
      return collections.sweepTicks.docs.filter((t) => t.level === "warn");
    },
    advance(ms) {
      clock.t += ms;
    },
  };
}

test("the first sweep looks back seven days, opens a finding per event type on the watched cluster, and tells the warn ones in one findings_delta run", async () => {
  const h = harness();
  const tick = await h.sweep();
  assert.strictEqual(tick.cause, "wake");
  assert.strictEqual(tick.outcome, "started");
  assert.deepStrictEqual(h.readerCalls, [
    { groupId: GROUP_ID, eventType: Object.keys(require("./eventsDetector").DEFAULT_EVENT_SEVERITIES), minDate: new Date(NOON - 7 * DAY).toISOString(), pageNum: 1, itemsPerPage: 500, includeCount: false },
  ]);
  assert.deepStrictEqual(h.collections.findings.docs.map((d) => d._id).sort(), [AUTOSCALE_ID, UPDATE_ID, SECRETS_ID].sort());
  const autoscale = h.finding(AUTOSCALE_ID);
  assert.strictEqual(autoscale.detector, "events");
  assert.strictEqual(autoscale.severity, "warn");
  assert.strictEqual(autoscale.firstSeen.getTime(), NOON);
  assert.strictEqual(autoscale.lastSeen.getTime(), NOON - 20 * MIN);
  assert.strictEqual(autoscale.toldCount, 1);
  assert.strictEqual(h.finding(UPDATE_ID).toldCount, 0, "info waits for the brief");
  assert.strictEqual(h.finding(UPDATE_ID).tellPending, false);

  assert.strictEqual(h.startRunCalls.length, 1);
  const call = h.startRunCalls[0];
  assert.strictEqual(call.payload.kind, "findings_delta");
  assert.deepStrictEqual(call.payload.findings.map((f) => f.id).sort(), [AUTOSCALE_ID, SECRETS_ID].sort());
  assert.strictEqual(h.collections.gateState.docs.find((d) => d._id === "budget:2026-11-27").used, 1);
  assert.strictEqual(h.collections.ticks, undefined);
});

test("the sweep state keeps the last successful read per detector, and the next read starts ten minutes before it", async () => {
  const h = harness();
  await h.sweep();
  assert.strictEqual(h.state().detectors.events.lastReadAt.getTime(), NOON);
  h.advance(30 * MIN);
  await h.sweep();
  assert.strictEqual(h.readerCalls[1].minDate, new Date(NOON - 10 * MIN).toISOString());
  assert.strictEqual(h.state().detectors.events.lastReadAt.getTime(), NOON + 30 * MIN);
});

test("a repeat inside the window updates lastSeen and the evidence without telling again; an event absent from a sweep resolves nothing", async () => {
  const h = harness();
  await h.sweep();
  h.advance(30 * MIN);
  const quiet = await h.sweep();
  assert.strictEqual(quiet.cause, "no_change");
  assert.strictEqual(h.startRunCalls.length, 1);
  assert.strictEqual(h.finding(AUTOSCALE_ID).state, "open");

  h.env.events = h.env.events.concat([event("6a1b2c3d4e5f607182939901", "2026-11-27T12:40:00Z", AUTOSCALE, "shopcluster")]);
  h.advance(30 * MIN);
  const repeat = await h.sweep();
  assert.strictEqual(repeat.cause, "no_change");
  assert.strictEqual(h.startRunCalls.length, 1);
  const autoscale = h.finding(AUTOSCALE_ID);
  assert.strictEqual(autoscale.lastSeen.getTime(), Date.parse("2026-11-27T12:40:00Z"));
  assert.strictEqual(autoscale.evidence.count, 1);
  assert.strictEqual(autoscale.evidence.latestEventId, "6a1b2c3d4e5f607182939901");
  assert.strictEqual(autoscale.toldCount, 1);
  assert.strictEqual(autoscale.state, "open");
});

test("an event that both sweeps read because of the overlap is counted once", async () => {
  const h = harness({ events: [] });
  await h.sweep();
  h.env.events = [event("6a1b2c3d4e5f607182939902", new Date(NOON + 25 * MIN).toISOString(), "INDEX_FAILED_INDEX_BUILD", "shopcluster")];
  h.advance(30 * MIN);
  await h.sweep();
  const id = "event:shopcluster:INDEX_FAILED_INDEX_BUILD";
  assert.strictEqual(h.finding(id).evidence.count, 1);
  const lastSeen = h.finding(id).lastSeen.getTime();
  h.advance(30 * MIN);
  const tick = await h.sweep();
  assert.strictEqual(h.readerCalls[2].minDate, new Date(NOON + 20 * MIN).toISOString(), "the overlap does read the event again");
  assert.strictEqual(h.finding(id).evidence.count, 1, "its id was already counted");
  assert.strictEqual(h.finding(id).lastSeen.getTime(), lastSeen);
  assert.strictEqual(tick.detectors.events.candidateCount, 0);
});

test("an event finding resolves only after eventResolveDays on complete sweeps, with no recurrence since its lastSeen", async () => {
  const h = harness();
  await h.sweep();
  const lastSeen = NOON - 20 * MIN;
  h.clock.t = lastSeen + 3 * DAY - MIN;
  h.env.events = [];
  await h.sweep();
  assert.strictEqual(h.finding(AUTOSCALE_ID).state, "open");
  h.clock.t = lastSeen + 3 * DAY;
  const tick = await h.sweep();
  const autoscale = h.finding(AUTOSCALE_ID);
  assert.strictEqual(autoscale.state, "resolved");
  assert.strictEqual(autoscale.resolvedAt.getTime(), lastSeen + 3 * DAY);
  assert.strictEqual(autoscale.resolution.observed, "no recurrence since 2026-11-27 13:40 UTC+2");
  assert.strictEqual(tick.detectors.events.resolvedCount >= 1, true);
});

test("eventResolveDays and the allow list come from the config the sweep is given", async () => {
  const h = harness({ config: { eventResolveDays: 1, eventSeverities: { [AUTOSCALE]: "critical" } } });
  await h.sweep();
  assert.deepStrictEqual(h.collections.findings.docs.map((d) => d._id), [AUTOSCALE_ID]);
  assert.strictEqual(h.finding(AUTOSCALE_ID).severity, "critical");
  h.env.events = [];
  h.clock.t = NOON - 20 * MIN + DAY;
  await h.sweep();
  assert.strictEqual(h.finding(AUTOSCALE_ID).state, "resolved");
});

test("a recurrence after resolution reopens the finding and tells it again", async () => {
  const h = harness();
  await h.sweep();
  h.env.events = [];
  h.clock.t = NOON - 20 * MIN + 4 * DAY;
  await h.sweep();
  assert.strictEqual(h.finding(AUTOSCALE_ID).state, "resolved");
  h.env.events = [event("6a1b2c3d4e5f607182939903", new Date(h.clock.t + 20 * MIN).toISOString(), AUTOSCALE, "shopcluster")];
  h.advance(30 * MIN);
  const tick = await h.sweep();
  assert.strictEqual(h.finding(AUTOSCALE_ID).state, "open");
  assert.strictEqual(h.finding(AUTOSCALE_ID).toldCount, 2);
  assert.strictEqual(tick.cause, "wake");
});

test("in quiet hours the warn findings are held and nothing starts; the next sweep outside them tells the held ones", async () => {
  const h = harness({ at: Date.parse("2026-11-27T03:00:00Z") });
  const tick = await h.sweep();
  assert.strictEqual(tick.cause, "quiet_hold");
  assert.strictEqual(tick.pendingCount, 2);
  assert.strictEqual(h.startRunCalls.length, 0);
  assert.strictEqual(h.finding(AUTOSCALE_ID).tellPending, true);
  assert.strictEqual(h.state().detectors.events.lastReadAt.getTime(), Date.parse("2026-11-27T03:00:00Z"), "the read itself still counts");
  h.clock.t = Date.parse("2026-11-27T05:00:00Z");
  const next = await h.sweep();
  assert.strictEqual(next.cause, "wake");
  assert.deepStrictEqual(h.startRunCalls[0].payload.findings.map((f) => f.id).sort(), [AUTOSCALE_ID, SECRETS_ID].sort());
  assert.strictEqual(h.finding(AUTOSCALE_ID).toldCount, 1);
});

test("a warn event finding held in quiet hours stays open past its window until it has been told, and resolves on a later sweep", async () => {
  const h = harness({ at: Date.parse("2026-11-27T03:00:00Z"), config: { eventResolveDays: 1 } });
  await h.sweep();
  assert.strictEqual(h.finding(AUTOSCALE_ID).tellPending, true);
  h.env.events = [];
  h.clock.t = Date.parse("2026-11-28T03:00:00Z");
  const stillQuiet = await h.sweep();
  assert.strictEqual(stillQuiet.cause, "quiet_hold");
  assert.strictEqual(h.finding(AUTOSCALE_ID).state, "open", "its window has passed, but it was never told");

  h.clock.t = Date.parse("2026-11-28T05:02:00Z");
  const told = await h.sweep();
  assert.strictEqual(told.cause, "wake");
  assert.strictEqual(h.finding(AUTOSCALE_ID).state, "open");
  assert.strictEqual(h.finding(AUTOSCALE_ID).toldCount, 1);

  h.advance(30 * MIN);
  await h.sweep();
  assert.strictEqual(h.finding(AUTOSCALE_ID).state, "resolved");
});

test("a warn event finding whose run failed to start also stays open until a run has started for it", async () => {
  const h = harness({ config: { eventResolveDays: 1 }, startRun: async () => ({ state: "not_admitted", reason: "http_status", status: 500 }) });
  await h.sweep();
  assert.strictEqual(h.finding(AUTOSCALE_ID).tellPending, true);
  h.env.events = [];
  h.clock.t = NOON + 2 * DAY;
  await h.sweep();
  assert.strictEqual(h.finding(AUTOSCALE_ID).state, "open");
  assert.strictEqual(h.finding(AUTOSCALE_ID).toldCount, 0);
});

test("an info event finding, which waits for no tell, resolves after its window", async () => {
  const h = harness();
  await h.sweep();
  assert.strictEqual(h.finding(UPDATE_ID).tellPending, false);
  h.env.events = [];
  h.clock.t = NOON - 2 * 60 * MIN + 3 * DAY;
  await h.sweep();
  assert.strictEqual(h.finding(UPDATE_ID).state, "resolved");
});

test("a failed tell names the sweep's own retry in its notices, not the daily review", async () => {
  const budget = harness({ config: { dailyBudget: 0 } });
  await budget.sweep();
  assert.match(budget.notices[0].text, /tells you at its next check \(every 30 minutes\)\.$/);
  const refused = harness({ startRun: async () => ({ state: "not_admitted", reason: "http_status", status: 500 }) });
  await refused.sweep();
  assert.match(refused.notices[0].text, /tries again at its next check \(every 30 minutes\)\.$/);
  const unsure = harness({ startRun: async () => ({ state: "uncertain", reason: "idle_timeout" }) });
  await unsure.sweep();
  assert.match(unsure.notices[0].text, /will not try again before tomorrow\.$/);
  [budget, refused, unsure].forEach((h) => assert.ok(!/daily review/.test(h.notices[0].text)));
});

test("two sweeps after an uncertain start that carries an execution id create one run: the findings count as told, its result still arrives", async () => {
  const h = harness({ startRun: async () => ({ state: "uncertain", reason: "bind_failed", executionId: "exec-late" }) });
  await h.sweep();
  h.advance(30 * MIN);
  const second = await h.sweep();
  assert.strictEqual(second.cause, "no_change");
  assert.strictEqual(h.startRunCalls.length, 1);
  assert.strictEqual(h.finding(AUTOSCALE_ID).tellPending, false);
  assert.strictEqual(h.finding(AUTOSCALE_ID).toldCount, 1);
  assert.strictEqual(h.collections.work.docs[0].status, "uncertain");
  assert.strictEqual(h.collections.work.docs[0].executionId, "exec-late");
  assert.strictEqual(h.notices.length, 1);
  assert.match(h.notices[0].text, /If it was, its result will still be delivered\. It will not start another run for these findings; while they are open the morning brief lists them\.$/);
});

test("without an execution id an uncertain start is retried once a day at most, and the findings stay to tell", async () => {
  const h = harness({ startRun: async () => ({ state: "uncertain", reason: "idle_timeout" }) });
  await h.sweep();
  h.advance(30 * MIN);
  const second = await h.sweep();
  assert.strictEqual(second.cause, "uncertain_wait");
  assert.strictEqual(h.startRunCalls.length, 1);
  assert.strictEqual(h.notices.length, 1);
  assert.strictEqual(h.finding(AUTOSCALE_ID).tellPending, true);
  assert.strictEqual(h.finding(AUTOSCALE_ID).toldCount, 0);
  assert.strictEqual(h.collections.gateState.docs.find((d) => d._id === "budget:2026-11-27").used, 1);
  assert.match(h.notices[0].text, /Its result cannot be tracked\. It keeps the findings and will not try again before tomorrow\.$/);

  h.clock.t = NOON + DAY - 3 * 60 * MIN;
  await h.sweep();
  h.advance(30 * MIN);
  await h.sweep();
  assert.strictEqual(h.startRunCalls.length, 2);
  assert.strictEqual(h.collections.gateState.docs.find((d) => d._id === "budget:2026-11-28").used, 1);
});

test("a finding that gets worse while it waits after an uncertain start is told at once", async () => {
  const h = harness({ startRun: async () => ({ state: "uncertain", reason: "idle_timeout" }) });
  await h.sweep();
  h.deps.config.eventSeverities = Object.assign({}, require("./eventsDetector").DEFAULT_EVENT_SEVERITIES, { [AUTOSCALE]: "critical" });
  h.env.events = h.env.events.concat([event("6a1b2c3d4e5f607182939904", new Date(NOON + 10 * MIN).toISOString(), AUTOSCALE, "shopcluster")]);
  h.advance(30 * MIN);
  await h.sweep();
  assert.strictEqual(h.startRunCalls.length, 2);
  assert.deepStrictEqual(h.startRunCalls[1].payload.findings.map((f) => f.id), [AUTOSCALE_ID]);
  h.deps.config.eventSeverities = require("./eventsDetector").DEFAULT_EVENT_SEVERITIES;
  h.env.events = h.env.events.concat([event("6a1b2c3d4e5f607182939905", new Date(NOON + 40 * MIN).toISOString(), AUTOSCALE, "shopcluster")]);
  h.advance(30 * MIN);
  await h.sweep();
  assert.strictEqual(h.finding(AUTOSCALE_ID).severity, "warn");
  assert.strictEqual(h.startRunCalls.length, 2, "getting less severe is not news");
});

test("only info findings start no run", async () => {
  const h = harness({ events: liveEventsBody(NOON).results.filter((e) => e.eventTypeName === "CLUSTER_UPDATE_COMPLETED") });
  const tick = await h.sweep();
  assert.strictEqual(tick.cause, "no_change");
  assert.strictEqual(h.startRunCalls.length, 0);
  assert.strictEqual(h.finding(UPDATE_ID).severity, "info");
});

test("a spent daily budget queues one notice, starts nothing and keeps the findings to tell", async () => {
  const h = harness({ config: { dailyBudget: 0 } });
  const tick = await h.sweep();
  assert.strictEqual(tick.cause, "budget_exhausted");
  assert.strictEqual(h.startRunCalls.length, 0);
  assert.strictEqual(h.notices.length, 1);
  assert.strictEqual(h.finding(AUTOSCALE_ID).tellPending, true);
});

function seedFinding(h, id, overrides) {
  h.collections.findings.docs.push(
    Object.assign(
      { _id: id, detector: "events", severity: "warn", state: "open", snoozedUntil: null, firstSeen: new Date(NOON - DAY), lastSeen: new Date(NOON - DAY), lastToldAt: new Date(NOON - DAY), toldCount: 1, evidence: { count: 1 }, title: "old", resolvedAt: null, resolution: null, tellPending: false },
      overrides || {}
    )
  );
}

test("a 429 skips the detector, changes no finding, keeps the last read time and writes one warn line with Retry-After", async () => {
  const h = harness();
  await h.sweep();
  const before = clone(h.collections.findings.docs);
  const lastReadAt = h.state().detectors.events.lastReadAt.getTime();
  h.env.failure = { ok: false, kind: "rate_limited", status: 429, retryAfterSeconds: 120 };
  h.advance(30 * MIN);
  const tick = await h.sweep();
  assert.deepStrictEqual(h.collections.findings.docs, before);
  assert.strictEqual(h.state().detectors.events.lastReadAt.getTime(), lastReadAt);
  assert.strictEqual(h.state().detectors.events.rateLimitedSweeps, 1);
  assert.strictEqual(tick.detectors.events.status, "skipped");
  assert.deepStrictEqual(h.warnLines().length, 1);
  const line = h.warnLines()[0];
  assert.strictEqual(line.detector, "events");
  assert.strictEqual(line.cause, "rate_limited");
  assert.deepStrictEqual(line.read, { kind: "rate_limited", status: 429, retryAfterSeconds: 120 });
  assert.strictEqual(h.startRunCalls.length, 1);
});

test("a detector asked to wait is not read again until its Retry-After has passed, and the wait does not count as another 429", async () => {
  const h = harness({ events: [] });
  h.env.failure = { ok: false, kind: "rate_limited", status: 429, retryAfterSeconds: 3600 };
  await h.sweep();
  assert.strictEqual(h.state().detectors.events.skipUntil.getTime(), NOON + 3600 * 1000);
  h.env.failure = null;
  h.advance(30 * MIN);
  const waiting = await h.sweep();
  assert.strictEqual(h.readerCalls.length, 1, "no read while waiting");
  assert.strictEqual(waiting.detectors.events.status, "skipped");
  assert.strictEqual(h.state().detectors.events.rateLimitedSweeps, 1);
  assert.deepStrictEqual(h.warnLines().map((l) => l.cause), ["rate_limited", "retry_after_wait"]);
  h.advance(30 * MIN);
  const read = await h.sweep();
  assert.strictEqual(h.readerCalls.length, 2);
  assert.strictEqual(read.detectors.events.status, "read");
  assert.strictEqual(h.state().detectors.events.rateLimitedSweeps, 0);
  assert.strictEqual(h.state().detectors.events.skipUntil, null);
});

test("three consecutive 429 sweeps open a warn finding of their own and tell it once; a complete read resolves it", async () => {
  const h = harness({ events: [] });
  h.env.failure = { ok: false, kind: "rate_limited", status: 429 };
  await h.sweep();
  h.advance(30 * MIN);
  await h.sweep();
  assert.strictEqual(h.collections.findings.docs.length, 0, "two are noise");
  h.advance(30 * MIN);
  const third = await h.sweep();
  const limited = h.finding(RATE_LIMIT_ID);
  assert.strictEqual(limited.severity, "warn");
  assert.strictEqual(limited.state, "open");
  assert.match(limited.title, /events/);
  assert.strictEqual(third.cause, "wake");
  assert.deepStrictEqual(h.startRunCalls[0].payload.findings.map((f) => f.id), [RATE_LIMIT_ID]);
  assert.strictEqual(limited.toldCount, 1);

  h.advance(30 * MIN);
  await h.sweep();
  assert.strictEqual(h.startRunCalls.length, 1, "a fourth 429 does not tell again");
  assert.strictEqual(h.finding(RATE_LIMIT_ID).toldCount, 1);

  h.env.failure = null;
  h.advance(30 * MIN);
  await h.sweep();
  assert.strictEqual(h.finding(RATE_LIMIT_ID).state, "resolved");
  assert.strictEqual(h.finding(RATE_LIMIT_ID).resolution.observed, "the read succeeded again");
  assert.strictEqual(h.state().detectors.events.rateLimitedSweeps, 0);
});

test("another failure between two 429 sweeps breaks the run of three", async () => {
  const h = harness({ events: [] });
  h.env.failure = { ok: false, kind: "rate_limited", status: 429 };
  await h.sweep();
  await h.sweep();
  h.env.failure = { ok: false, kind: "http_error", status: 500 };
  await h.sweep();
  h.env.failure = { ok: false, kind: "rate_limited", status: 429 };
  await h.sweep();
  assert.strictEqual(h.finding(RATE_LIMIT_ID), undefined);
  assert.strictEqual(h.state().detectors.events.rateLimitedSweeps, 1);
});

test("an error, a refused credential and a thrown reader each skip the detector with one warn line and change no finding", async () => {
  const h = harness();
  await h.sweep();
  const before = clone(h.collections.findings.docs);
  const cases = [
    [{ ok: false, kind: "http_error", status: 500 }, null, "http_error"],
    [{ ok: false, kind: "auth", status: 403 }, null, "auth"],
    [null, "socket hang up", "error"],
  ];
  for (const [failure, throws, cause] of cases) {
    h.env.failure = failure;
    h.env.throws = throws;
    h.advance(30 * MIN);
    await h.sweep();
    assert.strictEqual(h.warnLines()[h.warnLines().length - 1].cause, cause);
  }
  assert.strictEqual(h.warnLines().length, 3);
  assert.deepStrictEqual(h.collections.findings.docs, before);
  assert.strictEqual(h.state().detectors.events.lastReadAt.getTime(), NOON);
});

test("a configuration without a groupId records a config_error tick in sweepTicks and reads nothing", async () => {
  const h = harness({ config: { groupId: "" } });
  const tick = await h.sweep();
  assert.strictEqual(tick.cause, "config_error");
  assert.match(tick.error, /groupId/);
  assert.strictEqual(h.readerCalls.length, 0);
  const direct = await recordSweepConfigError(h.collections, NOON, "invokeConfig: bad");
  assert.deepStrictEqual(direct, { at: new Date(NOON), cause: "config_error", error: "invokeConfig: bad" });
});

test("a store that fails while findings are applied records an error tick and rethrows", async () => {
  const h = harness();
  h.collections.findings.findOne = async () => {
    throw new Error("store down");
  };
  await assert.rejects(() => runSweep(h.deps), /store down/);
  const tick = h.collections.sweepTicks.docs[h.collections.sweepTicks.docs.length - 1];
  assert.strictEqual(tick.cause, "error");
  assert.strictEqual(tick.error, "store down");
});

test("the gate's own ticks and the other detectors' findings are left alone", async () => {
  const h = harness({ events: [] });
  seedFinding(h, "drop_index:forum.posts:idx");
  seedFinding(h, AUTOSCALE_ID, { lastSeen: new Date(NOON - DAY) });
  await h.sweep();
  assert.strictEqual(h.finding("drop_index:forum.posts:idx").state, "open");
  assert.strictEqual(h.finding(AUTOSCALE_ID).state, "open", "one day since the last event is inside the window");
});

const DOWNSCALE_ID = "vitals:shopcluster:downscale_blocked";
const CONNECTIONS_ID = "vitals:shopcluster:connections";
const DISK_ID = "vitals:shopcluster:disk";

function everyNode(values) {
  return { values: { [PRIMARY]: values, [SECONDARY_A]: values, [SECONDARY_B]: values } };
}

function setNodes(h, values) {
  h.env.vitals.values = everyNode(values).values;
}

test("the probe's numbers open the downscale_blocked finding, tell it once in a findings_delta run and store the vitals document", async () => {
  const h = harness({ events: [], vitals: {} });
  const tick = await h.sweep();
  assert.strictEqual(tick.cause, "wake");
  assert.strictEqual(tick.detectors.vitals.status, "read");
  const finding = h.finding(DOWNSCALE_ID);
  assert.strictEqual(finding.detector, "vitals");
  assert.strictEqual(finding.severity, "warn");
  assert.strictEqual(finding.title, "shopcluster can't scale down to M20: projected memory 122% (Atlas needs under 60%)");
  assert.strictEqual(finding.toldCount, 1);
  assert.deepStrictEqual(h.startRunCalls[0].payload.findings.map((f) => f.id), [DOWNSCALE_ID]);
  const vitals = h.collections.gateState.docs.find((d) => d._id === "vitals");
  assert.deepStrictEqual(vitals, {
    _id: "vitals",
    tier: "M30",
    memoryPercent: 60.7,
    lowerTier: "M20",
    projectedPercent: 122,
    connections: 162,
    maxConnections: 3000,
    diskPercent: 52.9,
    cpuPercent: 7.5,
    queryTargetingObjects: 8,
    queryTargetingScanned: 12,
    replicationLagSeconds: 0,
    oplogWindowHours: 112.5,
    cacheFillPercent: 36.3,
    at: new Date(NOON),
  });
  assert.strictEqual(h.state().detectors.vitals.lastReadAt.getTime(), NOON);
});

test("staying above the limit does not tell again, and a sweep whose 4-hour average is back under 60% resolves the finding with the observed value", async () => {
  const h = harness({ events: [], vitals: {} });
  await h.sweep();
  h.advance(30 * MIN);
  const still = await h.sweep();
  assert.strictEqual(still.cause, "no_change");
  assert.strictEqual(h.startRunCalls.length, 1);
  assert.strictEqual(h.finding(DOWNSCALE_ID).toldCount, 1);
  setNodes(h, { SYSTEM_MEMORY_USED: [2293000] });
  h.advance(30 * MIN);
  const tick = await h.sweep();
  const resolved = h.finding(DOWNSCALE_ID);
  assert.strictEqual(resolved.state, "resolved");
  assert.strictEqual(resolved.resolution.observed, "projected memory 55%");
  assert.strictEqual(tick.detectors.vitals.resolvedCount, 1);
  assert.strictEqual(h.startRunCalls.length, 1, "a resolution tells nothing; the brief reports it");
});

test("connections open at 85%, stay quiet while above, tell a rise to critical, and resolve on falling back below 80%", async () => {
  const h = harness({ events: [], vitals: { cluster: clusterBody({ instanceSize: "M10" }) } });
  setNodes(h, { CONNECTIONS: [1275] });
  await h.sweep();
  assert.strictEqual(h.finding(CONNECTIONS_ID).severity, "warn");
  assert.strictEqual(h.startRunCalls.length, 1);
  h.advance(30 * MIN);
  await h.sweep();
  assert.strictEqual(h.startRunCalls.length, 1, "85% again is not news");
  setNodes(h, { CONNECTIONS: [1440] });
  h.advance(30 * MIN);
  await h.sweep();
  assert.strictEqual(h.finding(CONNECTIONS_ID).severity, "critical");
  assert.strictEqual(h.startRunCalls.length, 2, "a rise to critical is told");
  setNodes(h, { CONNECTIONS: [900] });
  h.advance(30 * MIN);
  await h.sweep();
  assert.strictEqual(h.finding(CONNECTIONS_ID).state, "resolved");
  assert.strictEqual(h.finding(CONNECTIONS_ID).resolution.observed, "connections 60% of the 1500 per-node maximum");
});

test("disk opens at 80% as warn, stays quiet while above, and resolves on falling back", async () => {
  const h = harness({ events: [], vitals: { cluster: clusterBody({ instanceSize: "M10" }) } });
  setNodes(h, { DISK_PARTITION_SPACE_PERCENT_USED: [82] });
  await h.sweep();
  assert.strictEqual(h.finding(DISK_ID).severity, "warn");
  assert.strictEqual(h.finding(DISK_ID).title, "shopcluster disk 82% full");
  h.advance(30 * MIN);
  await h.sweep();
  assert.strictEqual(h.startRunCalls.length, 1);
  setNodes(h, { DISK_PARTITION_SPACE_PERCENT_USED: [52.9] });
  h.advance(30 * MIN);
  await h.sweep();
  assert.strictEqual(h.finding(DISK_ID).state, "resolved");
  assert.strictEqual(h.finding(DISK_ID).resolution.observed, "disk 53%");
});

test("an unknown tier skips the downscale and connections checks with a tick note and keeps the open downscale finding", async () => {
  const h = harness({ events: [], vitals: {} });
  await h.sweep();
  h.env.vitals.cluster = clusterBody({ instanceSize: "M30_NVME" });
  h.advance(30 * MIN);
  const tick = await h.sweep();
  assert.deepStrictEqual(tick.detectors.vitals.skipped, [
    { check: "downscale_blocked", reason: "unknown_tier", tier: "M30_NVME", provider: "GCP" },
    { check: "connections", reason: "unknown_tier", tier: "M30_NVME", provider: "GCP" },
  ]);
  assert.strictEqual(h.finding(DOWNSCALE_ID).state, "open", "a skipped check changes no finding");
});

test("INVALID_METRIC_NAME is a config_error tick that changes no finding and never counts as a 429", async () => {
  const h = harness({ events: [], vitals: {} });
  await h.sweep();
  const before = clone(h.collections.findings.docs);
  const vitalsBefore = clone(h.collections.gateState.docs.find((d) => d._id === "vitals"));
  h.env.vitals.failure = { getProcessMeasurements: { ok: false, kind: "invalid_metric", status: 400, detail: "Invalid measurement name" } };
  for (let i = 0; i < 4; i++) {
    h.advance(30 * MIN);
    await h.sweep();
  }
  const lines = h.warnLines();
  assert.strictEqual(lines.length, 4);
  assert.strictEqual(lines[0].cause, "config_error");
  assert.strictEqual(lines[0].detector, "vitals");
  assert.deepStrictEqual(lines[0].read, { kind: "config_error", status: 400 });
  assert.strictEqual(lines[0].error, "Invalid measurement name");
  assert.deepStrictEqual(h.collections.findings.docs, before, "four config errors are not a rate limit");
  assert.strictEqual(h.state().detectors.vitals.rateLimitedSweeps, 0);
  assert.deepStrictEqual(h.collections.gateState.docs.find((d) => d._id === "vitals"), vitalsBefore, "an incomplete read stores no vitals");
});

test("a 429 on the vitals read follows the events detector's handling: Retry-After wait, then a finding after three sweeps", async () => {
  const h = harness({ events: [] });
  h.env.vitals.failure = { getCluster: { ok: false, kind: "rate_limited", status: 429, retryAfterSeconds: 60 } };
  await h.sweep();
  assert.strictEqual(h.state().detectors.vitals.skipUntil.getTime(), NOON + 60000);
  h.advance(30 * MIN);
  await h.sweep();
  h.advance(30 * MIN);
  await h.sweep();
  assert.strictEqual(h.finding("sweep:vitals:rate_limited").severity, "warn");
  assert.strictEqual(h.finding("sweep:events:rate_limited"), undefined, "the events read was fine");
});

test("a vitals failure leaves the events detector reading, and an events failure leaves the vitals read alone", async () => {
  const h = harness({ vitals: {} });
  h.env.vitals.failure = { getCluster: { ok: false, kind: "http_error", status: 500 } };
  const tick = await h.sweep();
  assert.strictEqual(tick.detectors.vitals.status, "skipped");
  assert.strictEqual(tick.detectors.events.status, "read");
  assert.strictEqual(h.finding(AUTOSCALE_ID).state, "open");
  h.env.vitals.failure = {};
  h.env.failure = { ok: false, kind: "http_error", status: 500 };
  h.advance(30 * MIN);
  const second = await h.sweep();
  assert.strictEqual(second.detectors.events.status, "skipped");
  assert.strictEqual(second.detectors.vitals.status, "read");
  assert.ok(h.finding(DOWNSCALE_ID));
});

test("the ping line and the payload follow what the owner does with each kind: a valued kind first, an ignored one after with its reason, every finding still told", async () => {
  const h = harness();
  await h.collections.pingRecord.insertOne({ _id: "events:COMPUTE_AUTO_SCALE_MAX_INSTANCE_SIZE_FAIL_BASE", acknowledged: 3 });
  await h.collections.pingRecord.insertOne({ _id: "events:GROUP_SERVICE_ACCOUNT_SECRETS_EXPIRING", ignored: 3 });
  await h.sweep();
  const autoscale = h.finding(AUTOSCALE_ID);
  const secrets = h.finding(SECRETS_ID);
  const work = h.collections.work.docs[0];
  assert.strictEqual(work.alertLine, "Finding: " + autoscale.title + " (you usually acknowledge this); " + secrets.title + " (you usually ignore this)");
  assert.deepStrictEqual(work.payload.findings.map((f) => f.id), [AUTOSCALE_ID, SECRETS_ID]);
  assert.strictEqual(work.payload.findings[1].title, secrets.title, "the payload keeps the full title");
  assert.strictEqual(secrets.toldCount, 1);
});

test("without a record the ping line keeps its default order and wording", async () => {
  const h = harness();
  await h.sweep();
  const work = h.collections.work.docs[0];
  assert.strictEqual(work.alertLine, "Finding: " + h.finding(SECRETS_ID).title + "; " + h.finding(AUTOSCALE_ID).title);
});

test("only explicit opt-in interrupts quiet hours for fresh critical capacity, without disclosing a target or starting a diagnosis", async () => {
  for (const interrupt of [undefined, "true", false, true]) {
    const h = harness({
      at: Date.parse("2026-10-24T22:30:00Z"),
      config: { utcOffsetMinutes: undefined, timeZone: "Asia/Jerusalem", interruptCriticalCapacity: interrupt },
      vitals: { cluster: clusterBody({ instanceSize: "M10" }) },
    });
    setNodes(h, { DISK_PARTITION_SPACE_PERCENT_USED: [96] });
    assert.strictEqual((await h.sweep()).cause, "quiet_hold");
    assert.strictEqual(h.notices.length, interrupt === true ? 1 : 0);
    if (interrupt !== true) continue;
    assert.match(h.notices[0].text, /critical disk/i);
    assert.doesNotMatch(h.notices[0].text, /shopcluster|96|mongodb\.net/);
    h.advance(60 * MIN);
    await h.sweep();
    assert.strictEqual(new Set(h.notices.map((notice) => notice.cause)).size, 1);
    assert.strictEqual(h.startRunCalls.length, 0);
    assert.strictEqual(h.finding(DISK_ID).tellPending, true);
  }
});

test("a renewed critical breach interrupts again after an acknowledged warning without repeating a continuous breach", async () => {
  const h = harness({
    at: Date.parse("2026-11-27T00:00:00Z"), events: [], config: { interruptCriticalCapacity: true },
    vitals: { cluster: clusterBody({ instanceSize: "M10" }) },
  });
  for (const percent of [96, 96, 82, 96, 96]) {
    setNodes(h, { DISK_PARTITION_SPACE_PERCENT_USED: [percent] });
    await h.sweep();
    if (percent === 82) await h.collections.findings.updateOne({ _id: DISK_ID }, { $set: { state: "acknowledged" } });
    h.advance(30 * MIN);
  }
  assert.strictEqual(h.finding(DISK_ID).state, "open");
  assert.strictEqual(new Set(h.notices.map((notice) => notice.cause)).size, 2);
  assert.strictEqual(h.startRunCalls.length, 0);
});

test("losing a critical node's readings cannot manufacture a recovery and second interruption", async () => {
  const h = harness({
    at: Date.parse("2026-11-27T00:00:00Z"), events: [], config: { interruptCriticalCapacity: true },
    vitals: { cluster: clusterBody({ instanceSize: "M10" }) },
  });
  setNodes(h, { DISK_PARTITION_SPACE_PERCENT_USED: [82] });
  for (const values of [[96], [], [96]]) {
    h.env.vitals.values[PRIMARY] = { DISK_PARTITION_SPACE_PERCENT_USED: values };
    await h.sweep();
    assert.strictEqual(h.finding(DISK_ID).severity, "critical");
    if (h.notices.length === 1) await h.collections.findings.updateOne({ _id: DISK_ID }, { $set: { state: "acknowledged" } });
    h.advance(30 * MIN);
  }
  assert.strictEqual(h.finding(DISK_ID).state, "acknowledged");
  assert.strictEqual(h.notices.length, 1);
});

test("missing capacity readings keep the last complete snapshot and prevent an all quiet brief until recovery", async () => {
  const h = harness({ events: [] });
  for (const name of ["briefTicks", "maintenanceRuns", "memoryHealth", "outbox"]) h.collections[name] = fakeCollection(name);
  await h.sweep();
  h.advance(30 * MIN);
  setNodes(h, { SYSTEM_MEMORY_USED: [2000000], CONNECTIONS: [], DISK_PARTITION_SPACE_PERCENT_USED: [] });
  await h.sweep();
  await h.collections.gateState.insertOne({ _id: "alerts", readAt: new Date(h.clock.t), open: [] });
  await require("./briefCore").runBrief(h.deps);
  const brief = h.notices.find((notice) => notice.cause.startsWith("brief:")).text;
  assert.doesNotMatch(brief, /all quiet/);
  assert.match(brief, /Cannot read: .*connections.*disk/);
  assert.match(brief, /Vitals: last successful check/);
  assert.doesNotMatch(brief, /Vitals: M30/);
  assert.strictEqual(h.collections.gateState.docs.find((doc) => doc._id === "vitals").at.getTime(), NOON);
  h.advance(30 * MIN);
  h.env.vitals.values = calmNodes();
  await h.sweep();
  assert.deepStrictEqual(h.collections.gateState.docs.find((doc) => doc._id === "blind:sweep").spots, []);
  assert.strictEqual(h.collections.gateState.docs.find((doc) => doc._id === "vitals").at.getTime(), h.clock.t);
});

test("a missing process cannot resolve a critical disk incident when the cluster still has three nodes", async () => {
  const h = harness({ events: [], at: Date.parse("2026-11-27T00:00:00Z"), config: { interruptCriticalCapacity: true } });
  h.env.vitals.values[PRIMARY] = { SYSTEM_MEMORY_USED: [2000000], DISK_PARTITION_SPACE_PERCENT_USED: [96] };
  await h.sweep();
  const all = h.env.vitals.processes;
  h.env.vitals.processes = { results: all.results.filter((process) => process.id !== PRIMARY), totalCount: all.totalCount - 1 };
  h.advance(30 * MIN);
  await h.sweep();
  assert.strictEqual(h.finding(DISK_ID).state, "open");
  h.env.vitals.processes = all;
  h.advance(30 * MIN);
  await h.sweep();
  assert.strictEqual(new Set(h.notices.map((notice) => notice.cause)).size, 1);
});

test("a follow-up that fails is noted and stops nothing else the sweep does", async () => {
  const h = harness();
  h.deps.localRunner = true;
  h.deps.config.databaseName = "shopdb";
  h.collections.followUps = fakeCollection("follow_ups");
  h.collections.writeApprovals = { find() { throw new Error("no answer"); } };
  const tick = await h.sweep();
  assert.notStrictEqual(tick.cause, "error");
  assert.strictEqual(h.state().ranAt.getTime(), NOON);
  assert.deepStrictEqual(h.warnLines().map((line) => [line.cause, line.error]), [["follow_up_error", "no answer"]]);
});

test("the sweep tells its findings before it reads logs for follow-ups", async () => {
  const h = harness();
  h.deps.localRunner = true;
  h.deps.config.databaseName = "shopdb";
  h.collections.followUps = fakeCollection("follow_ups");
  let callsBefore = null;
  h.collections.writeApprovals = { find() { callsBefore = [h.startRunCalls.length, h.state().ranAt.getTime()]; return { toArray: async () => [] }; } };
  h.env.vitals.values[PRIMARY] = { SYSTEM_MEMORY_USED: [2000000], DISK_PARTITION_SPACE_PERCENT_USED: [96] };
  const tick = await h.sweep();
  assert.ok(tick.workId, JSON.stringify(tick));
  assert.deepStrictEqual(callsBefore, [1, NOON]);
});

test("the sweep keeps the owner's workload card for the fact sheet, and empties it once the card is gone", async () => {
  const workload = { critical: ["orders"], batch: [{ name: "nightly-import", days: ["Mon", "Tue"], start: "02:00", end: "03:00" }, { name: "sync", start: "23:00", end: "01:00" }], targets: [{ namespace: "shop.orders", ms: 50 }] };
  const h = harness({ config: { workload } });
  const kept = () => h.collections.gateState.docs.filter((doc) => doc._id === "facts:workload").map((doc) => doc.lines);
  await h.sweep();
  assert.deepStrictEqual(kept(), [["critical collections: orders", "latency targets: shop.orders 50 ms", "batch window nightly-import: Mon, Tue 02:00 to 03:00 UTC+2", "batch window sync: every day 23:00 to 01:00 UTC+2"]]);
  delete h.deps.config.workload;
  h.advance(30 * MIN);
  await h.sweep();
  assert.deepStrictEqual(kept(), [[]]);
  const never = harness();
  await never.sweep();
  assert.strictEqual(never.collections.gateState.docs.some((doc) => doc._id === "facts:workload"), false);
});
