"use strict";

const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const { runGate } = require("./gateCore");
const { clone, fakeCollection } = require("./testSupport");

const T0 = Date.parse("2026-11-21T10:00:00Z");
const FIVE_MIN = 5 * 60 * 1000;
const ID_A = "32b6e34b3d91647abb20e7b8";
const ID_B = "32b6e34b3d91647abb20e7b9";
const ID_C = "32b6e34b3d91647abb20e7ba";
const LINE_A = "Alert: OUTSIDE_METRIC_THRESHOLD on cluster1, opened 2026-11-21 11:00 UTC+2";

function alert(id, overrides) {
  return Object.assign(
    { id, groupId: "g", eventTypeName: "OUTSIDE_METRIC_THRESHOLD", status: "OPEN", clusterName: "cluster1", created: "2026-11-21T09:00:00Z" },
    overrides || {}
  );
}

function harness(options) {
  const opts = options || {};
  const env = { alerts: opts.alerts || [], failure: null };
  const clock = { t: T0 };
  const collections = { gateState: fakeCollection("gateState"), ticks: fakeCollection("ticks"), work: fakeCollection("work") };
  const notices = [];
  const reader = {
    async listAlerts(params) {
      if (env.failure) return clone(env.failure);
      const open = env.alerts.filter((a) => a.status === params.status);
      return { ok: true, body: { links: [], results: params.pageNum === 1 ? clone(open) : [] } };
    },
    async listEvents() {
      return { ok: true, body: { links: [], results: [] } };
    },
    async getSuggestedIndexes() {
      return { ok: true, body: { shapes: [] } };
    },
  };
  const deps = {
    config: Object.assign({ groupId: "g", clusterName: "cluster1", utcOffsetMinutes: 120 }, opts.config || {}),
    reader,
    collections,
    now: () => clock.t,
    sha256Hex: (text) => crypto.createHash("sha256").update(text).digest("hex"),
    emitNotice: async (notice) => {
      notices.push(clone(notice));
    },
    startRun: opts.startRun || (async ({ sessionId }) => ({ state: "started", executionId: "e", sessionId })),
    localRunner: opts.localRunner,
  };
  return {
    env,
    clock,
    collections,
    notices,
    deps,
    async tick() {
      await runGate(deps);
      clock.t += FIVE_MIN;
      const ticks = collections.ticks.docs;
      return ticks[ticks.length - 1];
    },
  };
}

function noInternals(text) {
  assert.doesNotMatch(text, /work-[0-9a-f]{8}/);
  assert.doesNotMatch(text, /32b6e34b3d91647abb20e7b/);
  assert.doesNotMatch(text, /\b[a-z]+_[a-z_]+\b/);
}

test("a wake stores the alert's event type, cluster and open time on the work item", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  await h.tick();
  h.env.alerts.push(alert(ID_B));
  await h.tick();
  const work = h.collections.work.docs[0];
  assert.deepStrictEqual(work.alertInfo, [{ eventTypeName: "OUTSIDE_METRIC_THRESHOLD", clusterName: "cluster1", created: "2026-11-21T09:00:00Z" }]);
  assert.strictEqual(work.alertLine, LINE_A);
});

test("with no explicit offset the alert line names its open time in Israel time, winter and summer", async () => {
  const wake = async (created) => {
    const h = harness({ alerts: [alert(ID_A)], config: { utcOffsetMinutes: undefined, timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" } });
    await h.tick();
    h.env.alerts.push(alert(ID_B, { created }));
    await h.tick();
    return h.collections.work.docs[0].alertLine;
  };
  assert.strictEqual(await wake("2026-11-21T09:00:00Z"), "Alert: OUTSIDE_METRIC_THRESHOLD on cluster1, opened 2026-11-21 11:00 Israel time");
  assert.strictEqual(await wake("2027-07-01T09:00:00Z"), "Alert: OUTSIDE_METRIC_THRESHOLD on cluster1, opened 2027-07-01 12:00 Israel time");
});

test("a budget-exhausted wake queues one notice per day that names the alert it dropped", async () => {
  const h = harness({ alerts: [alert(ID_A)], config: { dailyBudget: 1 } });
  await h.tick();
  h.env.alerts.push(alert(ID_B));
  assert.strictEqual((await h.tick()).cause, "wake");
  assert.strictEqual(h.notices.length, 0);
  h.env.alerts.push(alert(ID_C, { eventTypeName: "HOST_DOWN" }));
  assert.strictEqual((await h.tick()).cause, "budget_exhausted");
  assert.strictEqual(h.notices.length, 1);
  assert.strictEqual(h.notices[0].cause, "wake_budget_exhausted:2026-11-21");
  assert.ok(h.notices[0].text.startsWith("Alert: HOST_DOWN on cluster1, opened 2026-11-21 11:00 UTC+2\n\n"), h.notices[0].text);
  assert.match(h.notices[0].text, /daily limit of 1 diagnosis/);
  assert.match(h.notices[0].text, /Atlas/);
  noInternals(h.notices[0].text);
  h.clock.t = Date.parse("2026-11-22T10:00:00Z");
  h.env.alerts.push(alert("32b6e34b3d91647abb20e7bb"));
  assert.strictEqual((await h.tick()).cause, "wake");
  h.env.alerts.push(alert("32b6e34b3d91647abb20e7bc"));
  await h.tick();
  assert.strictEqual(h.notices.length, 2);
  assert.strictEqual(h.notices[1].cause, "wake_budget_exhausted:2026-11-22");
});

test("a refused wake keeps its alert claimed, so one refusal is one notice and no retry", async () => {
  const h = harness({ alerts: [alert(ID_A)], config: { dailyBudget: 0 } });
  await h.tick();
  h.env.alerts.push(alert(ID_B));
  await h.tick();
  await h.tick();
  h.clock.t += 24 * 3600000;
  await h.tick();
  assert.strictEqual(h.notices.length, 1);
  assert.strictEqual(h.collections.work.docs.length, 1);
});

test("a not-admitted wake caused by a token failure tells the owner the agent invoker key failed and points to the rotation step", async () => {
  const h = harness({ alerts: [alert(ID_A)], startRun: async () => ({ state: "not_admitted", reason: "token_failed", detail: "Agent Engine token request failed: auth" }) });
  await h.tick();
  h.env.alerts.push(alert(ID_B));
  assert.strictEqual((await h.tick()).outcome, "not_admitted");
  assert.strictEqual(h.notices.length, 1);
  assert.strictEqual(h.notices[0].cause, "wake_not_admitted:token_failed:2026-11-21:" + h.collections.work.docs[0]._id);
  const text = h.notices[0].text;
  assert.ok(text.startsWith(LINE_A + "\n\n"), text);
  assert.match(text, /agent invoker key/);
  assert.match(text, /rotation step in the deploy runbook/);
  noInternals(text);
  assert.strictEqual((await h.tick()).cause, "no_change");
  assert.strictEqual(h.notices.length, 1);
});

test("a 401 or 403 from Agent Engine is also a key failure; other refusals get a plain cause and one notice per reason", async () => {
  const outcomes = [
    { state: "not_admitted", reason: "http_status", status: 403 },
    { state: "not_admitted", reason: "connect_failed", detail: "ECONNREFUSED" },
  ];
  const h = harness({ alerts: [alert(ID_A)], startRun: async () => outcomes.shift() });
  await h.tick();
  h.env.alerts.push(alert(ID_B));
  await h.tick();
  h.env.alerts.push(alert(ID_C));
  await h.tick();
  assert.deepStrictEqual(
    h.notices.map((n) => n.cause),
    [
      "wake_not_admitted:http_status:403:2026-11-21:" + h.collections.work.docs[0]._id,
      "wake_not_admitted:connect_failed:2026-11-21:" + h.collections.work.docs[1]._id,
    ]
  );
  assert.match(h.notices[0].text, /agent invoker key/);
  assert.doesNotMatch(h.notices[1].text, /invoker key/);
  assert.match(h.notices[1].text, /could not connect to Agent Engine/);
  h.notices.forEach((n) => noInternals(n.text));
});

test("two different rejected alerts with the same reason on the same day get distinct notice causes so both reach the owner", async () => {
  const h = harness({ alerts: [alert(ID_A)], startRun: async () => ({ state: "not_admitted", reason: "connect_failed", detail: "ECONNREFUSED" }) });
  await h.tick();
  h.env.alerts.push(alert(ID_B));
  await h.tick();
  h.env.alerts.push(alert(ID_C));
  await h.tick();
  assert.strictEqual(h.notices.length, 2);
  assert.notStrictEqual(h.notices[0].cause, h.notices[1].cause);
  assert.ok(h.notices[0].cause.startsWith("wake_not_admitted:connect_failed:2026-11-21:"), h.notices[0].cause);
  assert.ok(h.notices[1].cause.startsWith("wake_not_admitted:connect_failed:2026-11-21:"), h.notices[1].cause);
});

test("an uncertain start names the alert, keeps raw ids out of the text, and states the plain cause", async () => {
  const h = harness({ alerts: [alert(ID_A)], startRun: async () => ({ state: "uncertain", reason: "absolute_timeout", executionId: "exec-1" }) });
  await h.tick();
  h.env.alerts.push(alert(ID_B));
  await h.tick();
  const text = h.notices[0].text;
  assert.ok(text.startsWith(LINE_A + "\n\n"), text);
  assert.match(text, /could not confirm whether the run was admitted/);
  assert.match(text, /did not answer in time/);
  assert.match(text, /its result will still be delivered/);
  noInternals(text);
  assert.strictEqual(h.notices[0].cause, "work_uncertain:" + h.collections.work.docs[0]._id);
});

test("a stale pending work item is noticed with the alert data stored at wake time, or a plain fallback when none was stored", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  await h.tick();
  const old = new Date(h.clock.t - 11 * 60000);
  h.collections.work.docs.push({
    _id: "work-stale1",
    kind: "alert_delta",
    status: "pending",
    alertIds: [ID_B],
    candidateInfo: [{ id: ID_B, eventTypeName: "OUTSIDE_METRIC_THRESHOLD", clusterName: "cluster1", created: "2026-11-21T09:00:00Z" }],
    createdAt: old,
  });
  h.collections.work.docs.push({ _id: "work-stale2", kind: "alert_delta", status: "pending", alertIds: [ID_C], createdAt: old });
  await h.tick();
  const byCause = {};
  h.notices.forEach((n) => (byCause[n.cause] = n.text));
  assert.ok(byCause["work_uncertain:work-stale1"].startsWith(LINE_A + "\n\n"));
  assert.ok(byCause["work_uncertain:work-stale2"].startsWith("Alert: details were not saved, new alerts on cluster1\n\n"), byCause["work_uncertain:work-stale2"]);
  Object.keys(byCause).forEach((cause) => noInternals(byCause[cause]));
});

test("lost visibility uses a plain cause and local time, adds an action line for an auth failure", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  await h.tick();
  h.env.failure = { ok: false, kind: "rate_limited", status: 429, retryAfterSeconds: 55 };
  await h.tick();
  assert.match(h.notices[0].text, /^MongoDBot cannot see Atlas alerts for cluster1 since 2026-11-21 12:05 UTC\+2: Atlas is limiting requests\./);
  assert.doesNotMatch(h.notices[0].text, /rate_limited/);
  h.env.failure = { ok: false, kind: "auth", status: 401 };
  await h.tick();
  const auth = h.notices[1].text;
  assert.match(auth, /refused the credentials MongoDBot reads alerts with/);
  assert.match(auth, /deploy runbook/);
  h.notices.forEach((n) => assert.doesNotMatch(n.text, /\b(rate_limited|page_cap|http_error|bad_response|auth\))/));
});

test("a refusal of this machine's address names the address and the fix, not an expired secret", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  await h.tick();
  h.env.failure = { ok: false, kind: "ip_not_allowed", status: 403, address: "203.0.113.7" };
  await h.tick();
  const text = h.notices[0].text;
  assert.match(text, /203\.0\.113\.7/);
  assert.match(text, /access list/);
  assert.doesNotMatch(text, /expired|revoked|ip_not_allowed/);
});

test("a recovery sends one visibility-restored notice, and none when visibility was never lost", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  await h.tick();
  await h.tick();
  assert.strictEqual(h.notices.length, 0);
  h.env.failure = { ok: false, kind: "network", detail: "x" };
  await h.tick();
  await h.tick();
  h.env.failure = null;
  await h.tick();
  await h.tick();
  assert.strictEqual(h.notices.length, 2);
  assert.match(h.notices[1].cause, /^visibility_restored:/);
  assert.strictEqual(h.notices[1].text, "MongoDBot can read Atlas alerts for cluster1 again (it could not since 2026-11-21 12:10 UTC+2). Alerts still open are checked now; one that opened and closed again in that time was not seen.");
});

test("the alert line falls back plainly when an alert lacks its type or open time, and counts alerts beyond three", async () => {
  const h = harness({ alerts: [alert(ID_A)] });
  await h.tick();
  h.env.alerts.push(alert(ID_B, { eventTypeName: undefined, created: undefined }));
  await h.tick();
  assert.strictEqual(h.collections.work.docs[0].alertLine, "Alert: an alert of unknown type on cluster1");
  const many = harness({ alerts: [alert(ID_A)] });
  await many.tick();
  ["b1", "b2", "b3", "b4", "b5"].forEach((id) => many.env.alerts.push(alert("32b6e34b3d91647abb20e7" + id)));
  await many.tick();
  assert.match(many.collections.work.docs[0].alertLine, /^Alert: (OUTSIDE_METRIC_THRESHOLD on cluster1, opened 2026-11-21 11:00 UTC\+2(; )?){3} and 2 more$/);
});

const LOCAL_REFUSAL =
  "the local agent stack refused the request (HTTP 401). There is no key to replace locally: check with `docker ps` that the stack runs, check invokeConfig.workspaceId in values.json in the runner's directory (MONGODBOT_LOCAL_DIR) against the Invoke URL that `pnpm run local:stack` prints, and restart the runner.";

test("under the local runner a refused wake says what to check locally and names no key or runbook", async () => {
  const h = harness({ alerts: [alert(ID_A)], localRunner: true, startRun: async () => ({ state: "not_admitted", reason: "http_status", status: 401 }) });
  await h.tick();
  h.env.alerts.push(alert(ID_B));
  await h.tick();
  const text = h.notices[0].text;
  assert.ok(text.includes("MongoDBot could not start a diagnosis: " + LOCAL_REFUSAL + " Until then MongoDBot cannot diagnose new alerts. It will not retry this alert. Look at it in Atlas."), text);
  assert.doesNotMatch(text, /runbook|invoker key|rotation/);
});

test("a budget notice that could not be written leaves the alert still owed", async () => {
  const h = harness({ alerts: [alert(ID_A)], config: { dailyBudget: 0 } });
  await h.tick();
  h.env.alerts.push(alert(ID_B));
  const emit = h.deps.emitNotice;
  let broken = true;
  h.deps.emitNotice = async (notice) => {
    if (broken) throw new Error("outbox is unavailable");
    return emit(notice);
  };
  await assert.rejects(h.tick());
  assert.strictEqual(h.collections.work.docs[0].status, "pending");
  broken = false;
  h.clock.t += 15 * 60000;
  await h.tick();
  assert.strictEqual(h.collections.work.docs[0].status, "uncertain");
  assert.strictEqual(h.notices.length, 1);
  assert.strictEqual(h.notices[0].cause, "work_uncertain:" + h.collections.work.docs[0]._id);
});
