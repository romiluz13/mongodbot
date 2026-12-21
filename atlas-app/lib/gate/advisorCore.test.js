"use strict";

const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const { runAdvisor } = require("./advisorCore");
const { runDailyJob } = require("./dailyJob");
const { clone, fakeCollection } = require("./testSupport");
const { fixtureAnswer } = require("./suggestedIndexSupport");

const GROUP_ID = "32b6e34b3d91647abb20e7b8";
const MB = 1024 * 1024;
const NOON = Date.parse("2026-11-27T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

function entry(name, sizeBytes, overrides) {
  return Object.assign({ namespace: "forum.posts", name, index: [{ body: "text" }], sizeBytes, accessCount: 0, since: "2026-10-01T00:00:00Z" }, overrides || {});
}

function harness(options) {
  const opts = options || {};
  const env = {
    unused: opts.unused || [entry("body_text", 841 * MB)],
    redundant: [],
    hidden: [],
    failure: null,
    body: null,
    suggested: { shapes: [], suggestedIndexes: [] },
    suggestedFailure: null,
  };
  const clock = { t: opts.at || NOON };
  const collections = {
    findings: fakeCollection("findings"),
    gateState: fakeCollection("gateState"),
    work: fakeCollection("work"),
    advisorTicks: fakeCollection("advisorTicks"),
    writeApprovals: fakeCollection("write_approvals"),
    localRequests: fakeCollection("local_requests"),
  };
  const notices = [];
  const startRunCalls = [];
  const readerCalls = [];
  const suggestedCalls = [];
  const reader = {
    async listClusterSuggestedIndexes(params) {
      suggestedCalls.push(clone(params));
      if (env.suggestedFailure) return clone(env.suggestedFailure);
      return { ok: true, body: clone(env.suggested) };
    },
    async listDropIndexSuggestions(params) {
      readerCalls.push(clone(params));
      if (env.failure) return clone(env.failure);
      if (env.body) return { ok: true, body: clone(env.body) };
      return { ok: true, body: { unusedIndexes: clone(env.unused), redundantIndexes: clone(env.redundant), hiddenIndexes: clone(env.hidden) } };
    },
  };
  const defaultStartRun = async ({ workId, sessionId }) => ({ state: "started", executionId: "exec-" + workId.slice(-6), sessionId });
  const startRunImpl = opts.startRun || defaultStartRun;
  const deps = {
    config: Object.assign({ groupId: GROUP_ID, clusterName: "cluster1", quietHours: { start: "22:00", end: "07:00" }, utcOffsetMinutes: 120 }, opts.config || {}),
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
    suggestedCalls,
    async tick() {
      await runAdvisor(deps);
      const ticks = collections.advisorTicks.docs;
      return ticks[ticks.length - 1];
    },
    finding(id) {
      return collections.findings.docs.find((d) => d._id === id);
    },
  };
}

const BODY_TEXT = "drop_index:forum.posts:body_text";

test("outside quiet hours a new unused index starts one findings_delta run, stamps the finding and charges the budget", async () => {
  const h = harness();
  const tick = await h.tick();
  assert.strictEqual(tick.cause, "wake");
  assert.strictEqual(tick.outcome, "started");
  assert.strictEqual(h.startRunCalls.length, 1);
  const call = h.startRunCalls[0];
  assert.strictEqual(call.userId, "watch");
  assert.strictEqual(call.payload.ownerUserId, "owner");
  assert.strictEqual(call.payload.kind, "findings_delta");
  assert.strictEqual(call.payload.groupId, GROUP_ID);
  assert.strictEqual(call.payload.clusterName, "cluster1");
  assert.deepStrictEqual(call.payload.findings.map((f) => f.id), [BODY_TEXT]);
  assert.strictEqual(call.payload.findings[0].severity, "warn");
  assert.strictEqual(call.payload.findings[0].evidence.sizeBytes, 841 * MB);
  assert.match(call.message, /body_text/);

  assert.deepStrictEqual(h.readerCalls, [{ groupId: GROUP_ID, clusterName: "cluster1" }]);
  const work = h.collections.work.docs[0];
  assert.strictEqual(work.kind, "findings_delta");
  assert.strictEqual(work.status, "invoked");
  assert.strictEqual(work.userId, "watch");
  assert.strictEqual(work.sessionId, call.sessionId);
  assert.strictEqual(work.executionId, "exec-" + call.workId.slice(-6));
  assert.match(work.alertLine, /^Finding: Unused index body_text on forum\.posts/);
  assert.deepStrictEqual(work.candidateIds, [BODY_TEXT]);

  const finding = h.finding(BODY_TEXT);
  assert.strictEqual(finding.toldCount, 1);
  assert.strictEqual(finding.lastToldAt.getTime(), NOON);
  assert.strictEqual(finding.tellPending, false);
  assert.strictEqual(h.collections.gateState.docs.find((d) => d._id === "budget:2026-11-27").used, 1);
});

test("an unchanged second run tells nothing and starts nothing", async () => {
  const h = harness();
  await h.tick();
  h.clock.t += DAY;
  const tick = await h.tick();
  assert.strictEqual(tick.cause, "no_change");
  assert.strictEqual(h.startRunCalls.length, 1);
  assert.strictEqual(h.finding(BODY_TEXT).toldCount, 1);
});

test("several new warn findings go in one run, and info findings stay out of it", async () => {
  const h = harness({ unused: [entry("a_idx", 5 * MB), entry("b_idx", 500 * MB), entry("c_idx", 1 * MB), entry("d_idx", 300 * MB)] });
  const tick = await h.tick();
  assert.strictEqual(tick.cause, "wake");
  assert.strictEqual(h.startRunCalls.length, 1);
  assert.deepStrictEqual(h.startRunCalls[0].payload.findings.map((f) => f.id).sort(), ["drop_index:forum.posts:b_idx", "drop_index:forum.posts:d_idx"]);
  assert.strictEqual(h.collections.work.docs.length, 1);
  assert.strictEqual(h.finding("drop_index:forum.posts:b_idx").toldCount, 1);
  assert.strictEqual(h.finding("drop_index:forum.posts:a_idx").toldCount, 0);
  assert.strictEqual(h.finding("drop_index:forum.posts:a_idx").tellPending, false);
});

test("only info findings start no run and leave nothing held", async () => {
  const h = harness({ unused: [entry("a_idx", 5 * MB), entry("c_idx", 1 * MB)] });
  const tick = await h.tick();
  assert.strictEqual(tick.cause, "no_change");
  assert.strictEqual(tick.candidateCount, 2);
  assert.strictEqual(h.startRunCalls.length, 0);
  assert.strictEqual(h.collections.work.docs.length, 0);
  assert.strictEqual(h.collections.findings.docs.length, 2);
});

test("quiet hours hold the findings: nothing starts, and the next run outside quiet hours tells them", async () => {
  const h = harness({ at: Date.parse("2026-11-27T04:45:00Z") });
  const held = await h.tick();
  assert.strictEqual(held.cause, "quiet_hold");
  assert.strictEqual(held.pendingCount, 1);
  assert.strictEqual(h.startRunCalls.length, 0);
  assert.strictEqual(h.collections.work.docs.length, 0);
  assert.strictEqual(h.finding(BODY_TEXT).toldCount, 0);
  assert.strictEqual(h.finding(BODY_TEXT).tellPending, true);
  assert.deepStrictEqual(h.collections.gateState.docs.map((d) => d._id), ["blind:advisor"]);

  h.clock.t = Date.parse("2026-11-27T12:00:00Z");
  const told = await h.tick();
  assert.strictEqual(told.cause, "wake");
  assert.strictEqual(h.startRunCalls.length, 1);
  assert.strictEqual(h.finding(BODY_TEXT).toldCount, 1);
});

test("a spent daily budget holds the findings with one notice; the next day starts a fresh budget and tells them", async () => {
  const h = harness({ config: { dailyBudget: 1 } });
  await h.collections.gateState.insertOne({ _id: "budget:2026-11-27", used: 1 });
  const refused = await h.tick();
  assert.strictEqual(refused.cause, "budget_exhausted");
  assert.strictEqual(h.startRunCalls.length, 0);
  assert.strictEqual(h.finding(BODY_TEXT).tellPending, true);
  assert.strictEqual(h.finding(BODY_TEXT).toldCount, 0);
  assert.strictEqual(h.collections.work.docs[0].status, "failed");
  assert.strictEqual(h.collections.work.docs[0].failure.reason, "budget_exhausted");
  assert.strictEqual(h.notices.length, 1);
  assert.strictEqual(h.notices[0].cause, "findings_budget_exhausted:2026-11-27");
  assert.match(h.notices[0].text, /^Finding: Unused index body_text on forum\.posts/);

  h.clock.t += DAY;
  const next = await h.tick();
  assert.strictEqual(next.cause, "wake");
  assert.strictEqual(h.startRunCalls.length, 1);
  assert.strictEqual(h.finding(BODY_TEXT).toldCount, 1);
});

test("a run that is not admitted keeps the findings to tell, fails the work item and sends one notice", async () => {
  const h = harness({ startRun: async () => ({ state: "not_admitted", reason: "http_status", status: 403 }) });
  const tick = await h.tick();
  assert.strictEqual(tick.cause, "wake");
  assert.strictEqual(tick.outcome, "not_admitted");
  assert.strictEqual(h.finding(BODY_TEXT).toldCount, 0);
  assert.strictEqual(h.finding(BODY_TEXT).tellPending, true);
  assert.strictEqual(h.collections.work.docs[0].status, "failed");
  assert.strictEqual(h.notices.length, 1);
  assert.strictEqual(h.notices[0].cause, "findings_not_admitted:http_status:403:2026-11-27");
  assert.match(h.notices[0].text, /invoker key was refused/);
});

test("an uncertain start keeps the findings to tell and marks the work item uncertain with one notice", async () => {
  const h = harness({ startRun: async () => ({ state: "uncertain", reason: "idle_timeout" }) });
  const tick = await h.tick();
  assert.strictEqual(tick.outcome, "uncertain");
  assert.strictEqual(h.collections.work.docs[0].status, "uncertain");
  assert.strictEqual(h.finding(BODY_TEXT).toldCount, 0);
  assert.strictEqual(h.notices.length, 1);
  assert.match(h.notices[0].cause, /^findings_work_uncertain:work-/);
});

test("50 findings to tell send 20 in the payload and the message, with the count of the other 30; only the 20 sent count as told", async () => {
  const h = harness({ unused: Array.from({ length: 50 }, (_, i) => entry("idx_" + String(i + 10), (900 - i) * MB)) });
  await h.tick();
  assert.strictEqual(h.startRunCalls.length, 1);
  const { payload, message } = h.startRunCalls[0];
  assert.strictEqual(payload.findings.length, 20);
  assert.strictEqual(payload.more, 30);
  assert.strictEqual(message.split("Unused index ").length - 1, 20);
  assert.ok(message.endsWith(" and 30 more."), message.slice(-60));
  const work = h.collections.work.docs[0];
  assert.strictEqual(work.payload.findings.length, 20);
  assert.match(work.alertLine, / and 47 more$/);
  assert.strictEqual(work.candidateIds.length, 20);
  assert.strictEqual(h.collections.findings.docs.filter((d) => d.toldCount === 1 && !d.tellPending).length, 20);
  assert.strictEqual(h.collections.findings.docs.filter((d) => d.toldCount === 0 && d.tellPending).length, 30);
});

test("20 findings to tell are all sent, with no count of others", async () => {
  const h = harness({ unused: Array.from({ length: 20 }, (_, i) => entry("idx_" + String(i + 10), (900 - i) * MB)) });
  await h.tick();
  const { payload, message } = h.startRunCalls[0];
  assert.strictEqual(payload.findings.length, 20);
  assert.strictEqual(payload.more, undefined);
  assert.ok(!/ more\.$/.test(message), message.slice(-60));
});

test("a startRun that throws is treated as uncertain", async () => {
  const h = harness({
    startRun: async () => {
      throw new Error("boom");
    },
  });
  const tick = await h.tick();
  assert.strictEqual(tick.outcome, "uncertain");
  assert.strictEqual(h.finding(BODY_TEXT).toldCount, 0);
});

test("an index that is gone on a later complete run is resolved as no longer suggested, never as freed, and nothing is started for it", async () => {
  const h = harness();
  await h.tick();
  h.env.unused = [];
  h.clock.t += DAY;
  const tick = await h.tick();
  assert.strictEqual(tick.cause, "no_change");
  assert.strictEqual(tick.resolvedCount, 1);
  assert.strictEqual(h.startRunCalls.length, 1);
  const finding = h.finding(BODY_TEXT);
  assert.strictEqual(finding.state, "resolved");
  assert.deepStrictEqual(finding.resolution, { observed: "no longer suggested by Performance Advisor", lastSeenSizeBytes: 841 * MB });
});

test("an unreadable Admin API answer changes nothing, starts nothing and is recorded", async () => {
  const h = harness();
  await h.tick();
  h.env.failure = { ok: false, kind: "rate_limited", status: 429, retryAfterSeconds: 30 };
  h.clock.t += DAY;
  const before = JSON.stringify(h.collections.findings.docs);
  const tick = await h.tick();
  assert.strictEqual(tick.cause, "unknown");
  assert.deepStrictEqual(tick.read, { kind: "rate_limited", status: 429, retryAfterSeconds: 30 });
  assert.strictEqual(JSON.stringify(h.collections.findings.docs), before);
  assert.strictEqual(h.startRunCalls.length, 1);
  assert.strictEqual(h.notices.length, 0);
});

test("an answer without the three lists is incomplete: it resolves nothing", async () => {
  const h = harness();
  await h.tick();
  h.env.body = { message: "Performance Advisor is not available on this tier" };
  h.clock.t += DAY;
  const tick = await h.tick();
  assert.strictEqual(tick.cause, "unknown");
  assert.strictEqual(tick.read.kind, "bad_response");
  assert.strictEqual(h.finding(BODY_TEXT).state, "open");
});

test("the warn size threshold comes from the configuration", async () => {
  const low = harness({ unused: [entry("small_idx", 2 * MB)], config: { dropIndexWarnBytes: 1 * MB } });
  await low.tick();
  assert.strictEqual(low.finding("drop_index:forum.posts:small_idx").severity, "warn");
  const dflt = harness({ unused: [entry("small_idx", 2 * MB)] });
  await dflt.tick();
  assert.strictEqual(dflt.finding("drop_index:forum.posts:small_idx").severity, "info");
});

test("a config without a group id or cluster name records a config_error tick and reads nothing", async () => {
  for (const config of [{ groupId: "" }, { clusterName: "" }]) {
    const h = harness({ config });
    const tick = await h.tick();
    assert.strictEqual(tick.cause, "config_error");
    assert.match(tick.error, /groupId|clusterName/);
    assert.strictEqual(h.readerCalls.length, 0);
    assert.strictEqual(h.startRunCalls.length, 0);
  }
});

test("a throw in the middle of a run records an error tick and is rethrown", async () => {
  const h = harness();
  h.collections.findings.insertOne = async () => {
    throw new Error("disk full");
  };
  await assert.rejects(() => runAdvisor(h.deps), /disk full/);
  assert.strictEqual(h.collections.advisorTicks.docs[0].cause, "error");
});

test("the advisor's failed-tell notices keep saying next daily review", async () => {
  const budget = harness({ config: { dailyBudget: 0 } });
  await budget.tick();
  assert.match(budget.notices[0].text, /tells you at its next daily review\.$/);
  const refused = harness({ startRun: async () => ({ state: "not_admitted", reason: "http_status", status: 500 }) });
  await refused.tick();
  assert.match(refused.notices[0].text, /tries again at its next daily review\.$/);
  const unsure = harness({ startRun: async () => ({ state: "uncertain", reason: "idle_timeout" }) });
  await unsure.tick();
  assert.match(unsure.notices[0].text, /will not try again before tomorrow\.$/);
});

const EVENTS_INDEX = "suggested_index:shopdb.shop_exports:storeId_1_timestamp_1";
const HOUR = 60 * 60 * 1000;

test("shopcluster's suggestions open one warn finding that is told and three info findings that wait for the brief", async () => {
  const h = harness({ unused: [] });
  h.env.suggested = fixtureAnswer(1);
  const tick = await h.tick();
  assert.strictEqual(tick.cause, "wake");
  assert.strictEqual(h.startRunCalls.length, 1);
  assert.deepStrictEqual(h.startRunCalls[0].payload.findings.map((f) => f.id), [EVENTS_INDEX]);
  assert.strictEqual(h.startRunCalls[0].payload.findings[0].detector, "suggested_index");
  assert.strictEqual(h.startRunCalls[0].payload.findings[0].evidence.inefficiencyScore, 100563);
  const suggested = h.collections.findings.docs.filter((d) => d.detector === "suggested_index");
  assert.deepStrictEqual(suggested.map((d) => [d.severity, d.toldCount, d.tellPending]), [["warn", 1, false], ["info", 0, false], ["info", 0, false], ["info", 0, false]]);
});

test("the suggested-index read covers the last 24 hours by default and the window comes from the configuration", async () => {
  const dflt = harness();
  await dflt.tick();
  assert.deepStrictEqual(dflt.suggestedCalls, [{ groupId: GROUP_ID, clusterName: "cluster1", since: NOON - 24 * HOUR }]);
  const wide = harness({ config: { suggestedIndexWindowHours: 168 } });
  await wide.tick();
  assert.strictEqual(wide.suggestedCalls[0].since, NOON - 168 * HOUR);
});

test("a later run whose ids all changed tells nothing new", async () => {
  const h = harness({ unused: [] });
  h.env.suggested = fixtureAnswer(1);
  await h.tick();
  h.env.suggested = fixtureAnswer(9);
  h.clock.t += DAY;
  const tick = await h.tick();
  assert.strictEqual(tick.cause, "no_change");
  assert.strictEqual(h.startRunCalls.length, 1);
  assert.strictEqual(h.collections.findings.docs.length, 4);
  assert.strictEqual(h.finding(EVENTS_INDEX).toldCount, 1);
});

test("a suggestion absent from a complete run resolves as no longer suggested, and starts nothing", async () => {
  const h = harness({ unused: [] });
  h.env.suggested = fixtureAnswer(1);
  await h.tick();
  const remaining = fixtureAnswer(2);
  remaining.suggestedIndexes = remaining.suggestedIndexes.slice(1);
  h.env.suggested = remaining;
  h.clock.t += DAY;
  const tick = await h.tick();
  assert.strictEqual(tick.cause, "no_change");
  assert.strictEqual(tick.resolvedCount, 1);
  assert.strictEqual(h.startRunCalls.length, 1);
  const finding = h.finding(EVENTS_INDEX);
  assert.strictEqual(finding.state, "resolved");
  assert.deepStrictEqual(finding.resolution, { observed: "no longer suggested" });
  assert.strictEqual(h.finding("suggested_index:shopdb.delivery_notes:feedOrigin_1_timestamp_1").state, "open");
});

test("a failed suggested-index read leaves its findings alone while the drop-index findings still resolve", async () => {
  const h = harness();
  h.env.suggested = fixtureAnswer(1);
  await h.tick();
  h.env.unused = [];
  h.env.suggestedFailure = { ok: false, kind: "rate_limited", status: 429, retryAfterSeconds: 30 };
  h.clock.t += DAY;
  const tick = await h.tick();
  assert.strictEqual(h.finding(BODY_TEXT).state, "resolved");
  assert.strictEqual(h.finding(EVENTS_INDEX).state, "open");
  assert.strictEqual(h.collections.findings.docs.filter((d) => d.detector === "suggested_index" && d.state !== "open").length, 0);
  assert.strictEqual(tick.cause, "unknown");
  assert.deepStrictEqual(tick.read, { kind: "rate_limited", status: 429, retryAfterSeconds: 30 });
  assert.deepStrictEqual(tick.detectors.suggested_index, { status: "unreadable", read: { kind: "rate_limited", status: 429, retryAfterSeconds: 30 } });
  assert.strictEqual(tick.detectors.drop_index.status, "read");
});

test("a failed drop-index read leaves its findings alone while the suggested-index findings still resolve", async () => {
  const h = harness();
  h.env.suggested = fixtureAnswer(1);
  await h.tick();
  h.env.failure = { ok: false, kind: "http_error", status: 500 };
  h.env.suggested = { shapes: [], suggestedIndexes: [] };
  h.clock.t += DAY;
  const tick = await h.tick();
  assert.strictEqual(h.finding(BODY_TEXT).state, "open");
  assert.strictEqual(h.collections.findings.docs.filter((d) => d.detector === "suggested_index" && d.state === "resolved").length, 4);
  assert.strictEqual(tick.cause, "unknown");
  assert.strictEqual(tick.detectors.drop_index.status, "unreadable");
  assert.strictEqual(tick.detectors.suggested_index.status, "read");
});

test("a suggested-index body whose impact is not an array makes that detector incomplete, and the drop-index findings still apply and are told", async () => {
  const h = harness();
  h.env.suggested = { shapes: [], suggestedIndexes: [{ id: "i1", namespace: "forum.posts", index: [{ body: 1 }], impact: "not-a-list", weight: 1 }] };
  const tick = await h.tick();
  assert.strictEqual(tick.detectors.suggested_index.status, "unreadable");
  assert.deepStrictEqual(tick.detectors.suggested_index.read, { kind: "error" });
  assert.strictEqual(typeof tick.detectors.suggested_index.error, "string");
  assert.deepStrictEqual(tick.read, { kind: "error" });
  assert.strictEqual(tick.detectors.drop_index.status, "read");
  assert.strictEqual(h.finding(BODY_TEXT).toldCount, 1);
  assert.strictEqual(h.startRunCalls.length, 1);
  assert.strictEqual(h.collections.advisorTicks.docs.filter((d) => d.cause === "error").length, 0);
});

test("a throw while detecting drop-index findings leaves the suggested-index findings applied and told", async () => {
  const h = harness();
  h.deps.reader.listDropIndexSuggestions = async () => ({
    ok: true,
    body: {
      get unusedIndexes() {
        throw new Error("boom");
      },
    },
  });
  h.env.suggested = fixtureAnswer(1);
  const tick = await h.tick();
  assert.strictEqual(tick.detectors.drop_index.status, "unreadable");
  assert.deepStrictEqual(tick.detectors.drop_index, { status: "unreadable", read: { kind: "error" }, error: "boom" });
  assert.strictEqual(tick.detectors.suggested_index.status, "read");
  assert.strictEqual(h.finding(EVENTS_INDEX).toldCount, 1);
  assert.strictEqual(h.startRunCalls.length, 1);
});

test("the raw enveloped suggested-index body is incomplete and resolves nothing", async () => {
  const h = harness({ unused: [] });
  h.env.suggested = fixtureAnswer(1);
  await h.tick();
  h.env.suggested = { content: fixtureAnswer(2), status: 200 };
  h.clock.t += DAY;
  const tick = await h.tick();
  assert.strictEqual(tick.cause, "unknown");
  assert.strictEqual(tick.detectors.suggested_index.read.kind, "bad_response");
  assert.strictEqual(h.collections.findings.docs.filter((d) => d.state === "resolved").length, 0);
});

test("a warn drop-index finding and a warn suggested-index finding go in one findings_delta run", async () => {
  const h = harness();
  h.env.suggested = fixtureAnswer(1);
  await h.tick();
  assert.strictEqual(h.startRunCalls.length, 1);
  assert.deepStrictEqual(h.startRunCalls[0].payload.findings.map((f) => f.id).sort(), [BODY_TEXT, EVENTS_INDEX].sort());
  assert.strictEqual(h.finding(BODY_TEXT).toldCount, 1);
  assert.strictEqual(h.finding(EVENTS_INDEX).toldCount, 1);
});

test("both thresholds come from the configuration", async () => {
  const h = harness({ unused: [], config: { suggestedIndexMinScore: 30000, suggestedIndexWarnScore: 35000 } });
  h.env.suggested = fixtureAnswer(1);
  await h.tick();
  const severities = h.collections.findings.docs.map((d) => [d._id, d.severity]);
  assert.deepStrictEqual(severities, [
    [EVENTS_INDEX, "warn"],
    ["suggested_index:shopdb.shop_catalog_pages:storeId_1_supplier_1_text_1_timestamp_1_status_1", "info"],
    ["suggested_index:shopdb.delivery_notes:feedOrigin_1_timestamp_1", "warn"],
  ]);
});

test("identity: a findings run and its work item carry gateConfig.agentUserId", async () => {
  const h = harness({ config: { agentUserId: "dana" } });
  const seen = [];
  const start = h.deps.startRun;
  h.deps.startRun = async (request) => {
    seen.push((await h.collections.work.findOne({ _id: request.workId })).userId);
    return start(request);
  };
  assert.strictEqual((await h.tick()).cause, "wake");
  assert.strictEqual(h.startRunCalls[0].userId, "watch");
  assert.strictEqual(h.startRunCalls[0].payload.ownerUserId, "dana");
  assert.deepStrictEqual(seen, ["watch"]);
});

test("under the local runner a refused findings run says what to check locally and names no key or runbook", async () => {
  const h = harness({ startRun: async () => ({ state: "not_admitted", reason: "token_failed" }) });
  h.deps.localRunner = true;
  await h.tick();
  const text = h.notices[0].text;
  assert.ok(
    text.endsWith(
      "MongoDBot could not start the run that explains these findings: the local runner gave no Agent Engine token. There is no key to replace locally: check with `docker ps` that the stack runs, check invokeConfig.workspaceId in values.json in the runner's directory (MONGODBOT_LOCAL_DIR) against the Invoke URL that `pnpm run local:stack` prints, and restart the runner. It keeps them and tries again at its next daily review."
    ),
    text
  );
  assert.doesNotMatch(text, /runbook|invoker key|rotation/);
});

const MINUTE = 60 * 1000;

// A daily run still open in the ledger: the runner ended it and the platform never confirmed the cancel.
function lostDay(ageMinutes, released) {
  const collections = { work: fakeCollection("work"), gateState: fakeCollection("gateState"), findings: fakeCollection("findings") };
  collections.work.docs.push({ _id: "work-advisor-2026-11-27", status: "invoked", executionId: "ex", sessionId: "s", invokedAt: new Date(NOON - ageMinutes * MINUTE), candidateIds: ["f1"] });
  collections.gateState.docs.push({ _id: "daily:advisor:2026-11-27", leaseUntil: new Date(0), doneAt: new Date(NOON - ageMinutes * MINUTE) });
  collections.findings.docs.push({ _id: "f1", state: "open", tellPending: false });
  const notices = [];
  const runs = [];
  const deps = { config: {}, collections, now: () => NOON, emitNotice: async (notice) => notices.push(notice), runner: { stopReason: async () => (released ? "released" : null) } };
  const tick = () => runDailyJob("advisor", { at: NOON, due: "07:00", date: "2026-11-27", minute: 720 }, deps, async (daily) => (runs.push(daily.attempt), { cause: "wake" }));
  return { collections, notices, runs, tick };
}

test("runlink: a daily run the runner released and could not confirm cancelled frees its date once its time limit has passed", async () => {
  const day = lostDay(61, true);
  await day.tick();
  assert.deepStrictEqual(day.runs, [2]);
  const lost = day.collections.work.docs[0];
  assert.deepStrictEqual([lost.status, lost.failure.reason, lost.retireSession, lost.reconcileDone], ["failed", "execution_cancelled", true, undefined]);
  assert.strictEqual(day.collections.findings.docs[0].tellPending, true);
  assert.deepStrictEqual(day.notices.map((n) => n.cause), ["execution_released:work-advisor-2026-11-27"]);
  assert.match(day.notices[0].text, /could not confirm that it was cancelled.*runs again/);
});

test("runlink: a daily run keeps its date before its time limit, and when the runner did not release it", async () => {
  for (const day of [lostDay(59, true), lostDay(600, false)]) {
    assert.strictEqual((await day.tick()).skipped, "already_ran");
    assert.deepStrictEqual([day.runs, day.notices, day.collections.work.docs[0].status], [[], [], "invoked"]);
  }
});


test("with fix cards chosen, the daily review starts their run in quiet hours, and the findings in it get no second run", async () => {
  const h = harness({ at: Date.parse("2026-11-27T04:45:00Z"), unused: [], config: { prepareFixCards: true } });
  h.collections.localRequests.docs.push({ _id: "runner", chatPage: true });
  h.env.suggested = {
    shapes: [{ id: "s1", inefficiencyScore: 90000, avgMs: 12, count: 5, namespace: "shop.orders" }, { id: "s2", inefficiencyScore: 20000, avgMs: 9, count: 5, namespace: "shop.users" }],
    suggestedIndexes: [{ id: "i1", namespace: "shop.orders", index: [{ a: 1 }], impact: ["s1"], weight: 1 }, { id: "i2", namespace: "shop.users", index: [{ b: 1 }], impact: ["s2"], weight: 1 }],
  };
  const tick = await h.tick();
  assert.deepStrictEqual(h.startRunCalls.map((call) => call.payload.kind), ["fix_cards"]);
  assert.strictEqual(tick.cause, "no_change");
  assert.strictEqual(tick.fixes.count, 2);
  assert.strictEqual(tick.fixes.outcome, "started");
  assert.strictEqual(h.finding("suggested_index:shop.orders:a_1").tellPending, false);
});

test("with the suggestions unreadable no fix run starts from what an earlier review stored", async () => {
  const h = harness({ unused: [], config: { prepareFixCards: true } });
  h.collections.localRequests.docs.push({ _id: "runner", chatPage: true });
  h.collections.findings.docs.push({ _id: "suggested_index:shop.orders:a_1", detector: "suggested_index", severity: "info", state: "open", firstSeen: new Date(NOON - DAY), title: "t", evidence: { namespace: "shop.orders", index: [{ a: 1 }], inefficiencyScore: 20000 } });
  h.env.suggestedFailure = { ok: false, kind: "network" };
  await h.tick();
  assert.strictEqual(h.startRunCalls.length, 0);
});
