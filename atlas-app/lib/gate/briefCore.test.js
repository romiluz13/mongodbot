"use strict";

const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const { runBrief } = require("./briefCore");
const { tellFindings } = require("./findingsTell");
const { isQuiet, normalizeConfig } = require("./gateCore");
const { clone, fakeCollection } = require("./testSupport");

const GROUP_ID = "32b6e34b3d91647abb20e7b8";
const MB = 1024 * 1024;
const DAY = 24 * 60 * 60 * 1000;
const BRIEF_TIME = Date.parse("2026-11-27T05:00:00Z");

function seed(id, overrides) {
  return Object.assign(
    {
      _id: id,
      detector: "drop_index",
      severity: "info",
      state: "open",
      snoozedUntil: null,
      firstSeen: new Date(BRIEF_TIME - DAY),
      lastSeen: new Date(BRIEF_TIME - DAY),
      lastToldAt: null,
      toldCount: 0,
      evidence: { sizeBytes: 5 * MB, accessCount: 0 },
      title: "Unused index " + id,
      resolvedAt: null,
      resolution: null,
      tellPending: false,
    },
    overrides || {}
  );
}

// The gate has just read the alerts and found none open, unless a test put its own state there.
function checkedAlerts(gateState, at) {
  const found = gateState.docs.find((doc) => doc._id === "alerts");
  if (!found) gateState.docs.push({ _id: "alerts", readAt: new Date(at - 60000), unknown: null, open: [], seeded: true });
  else if (found.seeded) found.readAt = new Date(at - 60000);
}

function checkedSweep(gateState, at) {
  const found = gateState.docs.find((doc) => doc._id === "sweep");
  if (!found) gateState.docs.push({ _id: "sweep", ranAt: new Date(at - 60000), seeded: true });
  else if (found.seeded) found.ranAt = new Date(at - 60000);
}

function harness(options) {
  const opts = options || {};
  const clock = { t: opts.at || BRIEF_TIME };
  const collections = {
    findings: fakeCollection("findings"),
    gateState: fakeCollection("gateState"),
    work: fakeCollection("work"),
    briefTicks: fakeCollection("briefTicks"),
    outbox: fakeCollection("outbox"),
    pingRecord: fakeCollection("pingRecord"),
    maintenanceRuns: fakeCollection("maintenance_runs"),
    memoryHealth: fakeCollection("memory_health"),
    writeApprovals: fakeCollection("write_approvals"),
  };
  const notices = [];
  const startRunCalls = [];
  const defaultStartRun = async ({ workId, sessionId }) => ({ state: "started", executionId: "exec-" + workId.slice(-6), sessionId });
  const startRunImpl = opts.startRun || defaultStartRun;
  const deps = {
    config: Object.assign({ groupId: GROUP_ID, clusterName: "cluster1", quietHours: { start: "22:00", end: "07:00" }, utcOffsetMinutes: 120 }, opts.config || {}),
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
    clock,
    collections,
    notices,
    startRunCalls,
    async add(...docs) {
      for (const doc of docs) await collections.findings.insertOne(doc);
    },
    async tick() {
      if (opts.alertsChecked !== false) checkedAlerts(collections.gateState, clock.t);
      if (opts.sweepChecked !== false) checkedSweep(collections.gateState, clock.t);
      await runBrief(deps);
      const ticks = collections.briefTicks.docs;
      return ticks[ticks.length - 1];
    },
    finding(id) {
      return collections.findings.docs.find((d) => d._id === id);
    },
    briefNotices() {
      return notices.filter((notice) => /^brief:/.test(notice.cause));
    },
    briefText() {
      const sent = notices.filter((notice) => /^brief:/.test(notice.cause));
      return sent.length === 1 ? sent[0].text : null;
    },
  };
}

test("a new finding is written to the outbox as the morning brief, with no agent run, no work item and no budget charge, and is then marked told", async () => {
  const h = harness();
  await h.add(seed("drop_index:shop.orders:a_idx", { title: "Unused index a_idx on shop.orders", evidence: { sizeBytes: 5 * MB, accessCount: 0, kind: "unused" } }));
  const tick = await h.tick();

  assert.strictEqual(tick.cause, "sent");
  assert.strictEqual(h.briefText(), "Morning brief, cluster1:\nNew: Unused index a_idx on shop.orders");
  assert.strictEqual(h.briefNotices()[0].cause, "brief:2026-11-27");
  assert.strictEqual(h.startRunCalls.length, 0);
  assert.strictEqual(h.collections.work.docs.length, 0);
  assert.strictEqual(h.collections.gateState.docs.find((d) => d._id.startsWith("budget:")), undefined);

  const finding = h.finding("drop_index:shop.orders:a_idx");
  assert.strictEqual(finding.toldCount, 1);
  assert.strictEqual(finding.lastToldAt.getTime(), BRIEF_TIME);
  assert.strictEqual(finding.tellPending, false);
  assert.strictEqual(h.collections.gateState.docs.find((d) => d._id === "brief").lastBriefAt.getTime(), BRIEF_TIME);
});

async function rememberLastBrief(h, at) {
  await h.collections.gateState.insertOne({ _id: "brief", lastBriefAt: new Date(at) });
}

test("still open findings carry their age in days; acknowledged ones stay listed, snoozed ones leave the list and are counted", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  await h.add(
    seed("told_warn", { severity: "warn", firstSeen: new Date(BRIEF_TIME - 12 * DAY), lastToldAt: new Date(BRIEF_TIME - 11 * DAY), toldCount: 1, title: "Unused index told_warn" }),
    seed("acked", { state: "acknowledged", firstSeen: new Date(BRIEF_TIME - 3 * DAY - 3600000), lastToldAt: new Date(BRIEF_TIME - 3 * DAY), toldCount: 2, title: "Unused index acked" }),
    seed("asleep", { state: "snoozed", snoozedUntil: new Date(BRIEF_TIME + 2 * DAY), firstSeen: new Date(BRIEF_TIME - 9 * DAY), toldCount: 1, lastToldAt: new Date(BRIEF_TIME - 9 * DAY), title: "Unused index asleep" }),
    seed("woke", { state: "snoozed", snoozedUntil: new Date(BRIEF_TIME - 3600000), firstSeen: new Date(BRIEF_TIME - 6 * DAY), toldCount: 1, lastToldAt: new Date(BRIEF_TIME - 6 * DAY), title: "Unused index woke" }),
    seed("fresh", { firstSeen: new Date(BRIEF_TIME - 3600000), title: "Unused index fresh" })
  );
  await h.tick();
  assert.strictEqual(
    h.briefText(),
    [
      "Morning brief, cluster1:",
      "New: Unused index fresh",
      "Older, still open: Unused index told_warn (12 days)",
      "Older, still open: Unused index woke (6 days)",
      "Older, still open: Unused index acked (3 days)",
      "Snoozed: 1",
    ].join("\n")
  );
  assert.ok(!h.briefText().includes("asleep"), "a snoozed finding is only counted");
  assert.strictEqual(h.finding("told_warn").toldCount, 2);
  assert.strictEqual(h.finding("asleep").toldCount, 1);
});

test("a day is singular at one, and the evidence part names only what the finding carries", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  await h.add(
    seed("one", { firstSeen: new Date(BRIEF_TIME - DAY - 3600000), lastToldAt: new Date(BRIEF_TIME - DAY), toldCount: 1, title: "Thing one" }),
    seed("bare", { firstSeen: new Date(BRIEF_TIME - 3600000), evidence: {}, title: "Thing bare" })
  );
  await h.tick();
  assert.strictEqual(h.briefText(), "Morning brief, cluster1:\nNew: Thing bare\nStill open: Thing one, open 1 day");
});

test("a finding told before its current episode is new again, and one first seen and told since the last brief is still open", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  await h.add(
    seed("back", { firstSeen: new Date(BRIEF_TIME - 2 * 3600000), lastToldAt: new Date(BRIEF_TIME - 20 * DAY), toldCount: 1, title: "Thing back" }),
    seed("told_since", { severity: "warn", firstSeen: new Date(BRIEF_TIME - 2 * 3600000), lastToldAt: new Date(BRIEF_TIME - 3600000), toldCount: 1, title: "Thing told_since" })
  );
  await h.tick();
  assert.match(h.briefText(), /\nNew: Thing back\n/);
  assert.match(h.briefText(), /\nStill open: Thing told_since, open under a day$/);
});

test("a finding resolved since the last brief is listed with what was observed; a stored bytesFreed reads with the new wording, not as freed; one resolved before it is not", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  await h.add(
    seed("freed", {
      severity: "warn",
      state: "resolved",
      firstSeen: new Date(BRIEF_TIME - 8 * DAY),
      resolvedAt: new Date(BRIEF_TIME - 5 * 3600000),
      resolution: { observed: "no longer in the drop-index suggestions", bytesFreed: 841 * MB },
      toldCount: 1,
      lastToldAt: new Date(BRIEF_TIME - 8 * DAY),
      title: "Unused index freed",
    }),
    seed("other", { state: "resolved", resolvedAt: new Date(BRIEF_TIME - 2 * 3600000), resolution: { observed: "no longer reported" }, title: "Thing other" }),
    seed("long_gone", { state: "resolved", resolvedAt: new Date(BRIEF_TIME - 3 * DAY), resolution: { observed: "no longer reported" }, title: "Thing long_gone" })
  );
  await h.tick();
  assert.strictEqual(
    h.briefText(),
    ["Morning brief, cluster1:", "Resolved since yesterday: Unused index freed: no longer suggested by Performance Advisor; was 841.0 MiB", "Resolved since yesterday: Thing other: no longer reported"].join("\n")
  );
  assert.strictEqual(h.finding("freed").toldCount, 2, "the brief that lists it tells it");
  assert.strictEqual(h.finding("long_gone").toldCount, 0);
});

test("a resolution written by the new detector prints the last seen size in binary units; 841019392 bytes is 802.1 MiB and 36864 bytes is 36 KiB", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  const resolved = (id, lastSeenSizeBytes) =>
    seed(id, { state: "resolved", resolvedAt: new Date(BRIEF_TIME - 3600000), resolution: { observed: "no longer suggested by Performance Advisor", lastSeenSizeBytes }, title: "Unused index " + id });
  await h.add(resolved("big", 841019392), resolved("small", 36864));
  await h.tick();
  const text = h.briefText();
  assert.match(text, /Unused index big: no longer suggested by Performance Advisor; was 802\.1 MiB/);
  assert.match(text, /Unused index small: no longer suggested by Performance Advisor; was 36 KiB/);
  assert.doesNotMatch(text, /freed|\bMB\b/);
});

test("a new slow-query finding is listed under New like any info finding and wakes nothing", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  const title = "Slow query pattern on shop_customer_reviews: aggregate $scoreFusion, 68 in 24 h, median 902 ms, max 1602 ms (app shopcluster)";
  await h.add(seed("slow_query:shopdb.shop_customer_reviews:aggregate $scoreFusion:shopcluster", { detector: "slow_query", firstSeen: new Date(BRIEF_TIME - 3600000), title }));
  await h.tick();
  assert.strictEqual(h.briefText(), ["Morning brief, cluster1:", "New: " + title].join("\n"));
  assert.strictEqual(h.startRunCalls.length, 0);
});

test("with no earlier brief on record, every resolved finding is listed", async () => {
  const h = harness();
  await h.add(seed("old", { state: "resolved", resolvedAt: new Date(BRIEF_TIME - 30 * DAY), resolution: { observed: "no longer reported" }, title: "Thing old" }));
  await h.tick();
  assert.match(h.briefText(), /Resolved since yesterday: Thing old: no longer reported/);
});

test("with nothing new, open or resolved the brief is one all-quiet line naming the last brief's date, and it is still written", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  const tick = await h.tick();
  assert.strictEqual(tick.cause, "sent");
  assert.strictEqual(h.briefText(), "Morning brief, cluster1: all quiet. Nothing new, open or resolved since 2026-11-26.");
  assert.strictEqual(h.startRunCalls.length, 0);
  assert.strictEqual(h.collections.gateState.docs.find((d) => d._id === "brief").lastBriefAt.getTime(), BRIEF_TIME);
});

test("an open Atlas alert is named in the brief, which is then never all quiet", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  await h.collections.gateState.insertOne({ _id: "alerts", readAt: new Date(BRIEF_TIME - 60000), unknown: null, open: [{ id: "a", type: "OUTSIDE_METRIC_THRESHOLD" }, { id: "b", type: "OUTSIDE_METRIC_THRESHOLD" }, { id: "c", type: "HOST_DOWN" }] });
  await h.tick();
  assert.strictEqual(h.briefText(), "Morning brief, cluster1: nothing new, open or resolved since 2026-11-26, but 3 Atlas alerts are open.\nDo first: look at the nodes in Atlas. An open alert says one is down.\nOpen Atlas alerts: HOST_DOWN, OUTSIDE_METRIC_THRESHOLD (2)");
});

[
  ["not read for an hour", { unknown: null, readAt: new Date(BRIEF_TIME - 2 * 3600000), open: [] }],
  ["read by a version that kept no list", { unknown: null }],
].forEach(([label, state]) => {
  test("alerts " + label + " are said, and the brief is never all quiet", async () => {
    const h = harness();
    await rememberLastBrief(h, BRIEF_TIME - DAY);
    await h.collections.gateState.insertOne({ _id: "alerts", ...state });
    await h.tick();
    assert.ok(!h.briefText().includes("all quiet"), h.briefText());
    assert.match(h.briefText(), /Atlas alerts are not current/);
  });
});

test("while alerts cannot be read, the list from before is not shown as open", async () => {
  const h = harness();
  await h.collections.gateState.insertOne({ _id: "alerts", unknown: { since: BRIEF_TIME - 3600000 }, readAt: new Date(BRIEF_TIME - 2 * 3600000), open: [{ id: "a", type: "HOST_DOWN" }] });
  await h.tick();
  assert.ok(!h.briefText().includes("HOST_DOWN"), h.briefText());
  assert.doesNotMatch(h.briefText(), /all quiet/);
  assert.match(h.briefText(), /Atlas alerts.*last successful check.*05:00/i);
});

test("with no alert open and a fresh read the brief is still all quiet", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  await h.collections.gateState.insertOne({ _id: "alerts", readAt: new Date(BRIEF_TIME - 60000), unknown: null, open: [] });
  await h.tick();
  assert.match(h.briefText(), /all quiet/);
});

test("with no alert check on record the brief is never all quiet, and says alerts were not checked", async () => {
  const h = harness({ alertsChecked: false });
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  await h.tick();
  assert.strictEqual(h.briefText(), "Morning brief, cluster1: nothing new, open or resolved since 2026-11-26, but Atlas alerts have not been checked.");
});

test("in summer the brief runs from 07:00 Israel time (04:00Z) and names the last brief's date by the Israel calendar", async () => {
  const config = { utcOffsetMinutes: undefined, timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" };
  const before = harness({ at: Date.parse("2027-07-01T03:59:00Z"), config });
  assert.strictEqual((await before.tick()).cause, "quiet_hold");
  const h = harness({ at: Date.parse("2027-07-01T04:00:00Z"), config });
  await rememberLastBrief(h, Date.parse("2027-06-30T21:30:00Z"));
  assert.strictEqual((await h.tick()).cause, "sent");
  assert.strictEqual(h.briefText(), "Morning brief, cluster1: all quiet. Nothing new, open or resolved since 2027-07-01.");
  assert.strictEqual(h.briefNotices()[0].cause, "brief:2027-07-01");
});

test("the first brief ever has no 'since' date", async () => {
  const h = harness();
  await h.tick();
  assert.strictEqual(h.briefText(), "Morning brief, cluster1: all quiet. Nothing new, open or resolved.");
});

test("only snoozed findings still read all quiet, plus how many are asleep", async () => {
  const h = harness();
  await h.add(seed("asleep", { state: "snoozed", snoozedUntil: new Date(BRIEF_TIME + DAY) }));
  await h.tick();
  assert.strictEqual(h.briefText(), "Morning brief, cluster1: all quiet. Nothing new, open or resolved.\nSnoozed: 1");
  assert.strictEqual(h.finding("asleep").toldCount, 0);
});

test("each section shows at most five lines, then 'and N more'", async () => {
  const h = harness();
  for (let i = 1; i <= 7; i++) await h.add(seed("n" + i, { title: "Thing n" + i, firstSeen: new Date(BRIEF_TIME - i * 3600000) }));
  await h.tick();
  const lines = h.briefText().split("\n");
  assert.strictEqual(lines.length, 1 + 5 + 1);
  assert.strictEqual(lines[6], "New: and 2 more");
  assert.deepStrictEqual(["n7", "n1"].map((id) => h.finding(id).toldCount), [1, 0], "a finding behind 'and N more' was not shown, so it was not told");
});

test("findings held in quiet hours are told in full first by their own findings_delta run, then the brief lists them as still open only", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  await h.add(
    seed("held", { severity: "warn", tellPending: true, firstSeen: new Date(BRIEF_TIME - 3 * 3600000), title: "Unused index held" }),
    seed("quiet_info", { firstSeen: new Date(BRIEF_TIME - 3 * 3600000), title: "Unused index quiet_info" })
  );
  const tick = await h.tick();

  assert.deepStrictEqual(h.startRunCalls.map((call) => call.payload.kind), ["findings_delta"]);
  assert.deepStrictEqual(h.startRunCalls[0].payload.findings.map((f) => f.id), ["held"]);
  const text = h.briefText();
  assert.match(text, /\nNew: Unused index quiet_info/);
  assert.match(text, /\nStill open: Unused index held, open under a day/);
  assert.ok(!/New: Unused index held/.test(text));
  assert.strictEqual(h.finding("held").tellPending, false);
  assert.strictEqual(h.finding("held").toldCount, 2, "told once by the flush and once by the brief that lists it");
  assert.strictEqual(h.collections.work.docs.map((w) => w.kind).join(), "findings_delta");
  assert.strictEqual(h.collections.gateState.docs.find((d) => d._id === "budget:2026-11-27").used, 1, "only the flush is charged");
  assert.strictEqual(tick.cause, "sent");
  assert.strictEqual(tick.flush.cause, "wake");
  assert.strictEqual(tick.flush.count, 1);
});

// The owner's acknowledge and snooze change only state, so a finding held in quiet hours can carry tellPending when he deals with it.
test("a held finding that the owner acknowledged or snoozed is not flushed to an agent run", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  await h.add(
    seed("acked", { severity: "warn", state: "acknowledged", tellPending: true, firstSeen: new Date(BRIEF_TIME - 3 * 3600000) }),
    seed("snoozed", { severity: "warn", state: "snoozed", snoozedUntil: new Date(BRIEF_TIME + 3 * DAY), tellPending: true, firstSeen: new Date(BRIEF_TIME - 3 * 3600000) })
  );
  const tick = await h.tick();

  assert.strictEqual(h.startRunCalls.length, 0);
  assert.strictEqual(h.collections.work.docs.length, 0);
  assert.strictEqual(tick.flush, undefined);
});

test("nothing held means no flush run and no agent call at all", async () => {
  const h = harness();
  await h.add(seed("a"));
  const tick = await h.tick();
  assert.strictEqual(h.startRunCalls.length, 0);
  assert.strictEqual(tick.flush, undefined);
});

test("a flush that cannot start leaves the held finding untold, so the brief lists it as new and tells it", async () => {
  const h = harness({ startRun: async () => ({ state: "not_admitted", reason: "http_status", status: 503 }) });
  await h.add(seed("held", { severity: "warn", tellPending: true, firstSeen: new Date(BRIEF_TIME - 3 * 3600000), title: "Unused index held" }));
  const tick = await h.tick();
  assert.deepStrictEqual(h.startRunCalls.map((call) => call.payload.kind), ["findings_delta"]);
  assert.match(h.briefText(), /\nNew: Unused index held/);
  assert.ok(!/Still open/.test(h.briefText()));
  assert.strictEqual(h.finding("held").toldCount, 1);
  assert.strictEqual(h.finding("held").tellPending, false);
  assert.strictEqual(tick.flush.outcome, "not_admitted");
  assert.strictEqual(tick.cause, "sent");
});

test("the gate's own held alerts are not touched: the gate tick that runs at the same time releases them", async () => {
  const h = harness();
  await h.collections.gateState.insertOne({ _id: "alerts", baselineComplete: true, seen: { a1: 1 }, pending: { a1: { heldAt: new Date(BRIEF_TIME - 3600000) } } });
  const before = JSON.stringify(h.collections.gateState.docs.find((d) => d._id === "alerts"));
  await h.tick();
  assert.strictEqual(JSON.stringify(h.collections.gateState.docs.find((d) => d._id === "alerts")), before);
  assert.strictEqual(h.startRunCalls.length, 0);
});

test("a day whose diagnosis budget is spent still gets its brief: only the flush of held findings is refused", async () => {
  const h = harness({ config: { dailyBudget: 1 } });
  await h.collections.gateState.insertOne({ _id: "budget:2026-11-27", used: 1 });
  await h.add(
    seed("held", { severity: "warn", tellPending: true, firstSeen: new Date(BRIEF_TIME - 3 * 3600000), title: "Unused index held" }),
    seed("a", { firstSeen: new Date(BRIEF_TIME - 3600000), title: "Thing a" })
  );
  const tick = await h.tick();
  assert.strictEqual(h.startRunCalls.length, 0);
  assert.strictEqual(tick.cause, "sent");
  assert.strictEqual(tick.flush.cause, "budget_exhausted");
  assert.match(h.briefText(), /\nNew: Thing a/);
  assert.match(h.briefText(), /\nNew: Unused index held/);
  assert.strictEqual(h.collections.gateState.docs.find((d) => d._id === "budget:2026-11-27").used, 1);
  assert.strictEqual(h.notices.filter((n) => n.cause.startsWith("findings_budget_exhausted")).length, 1);
  assert.strictEqual(h.finding("a").toldCount, 1);
});

test("a brief with nothing to flush sends on a day whose budget is spent, and does not touch the budget", async () => {
  const h = harness({ config: { dailyBudget: 1 } });
  await h.collections.gateState.insertOne({ _id: "budget:2026-11-27", used: 1 });
  await h.add(seed("a", { title: "Thing a" }));
  await h.tick();
  assert.match(h.briefText(), /New: Thing a/);
  assert.strictEqual(h.collections.gateState.docs.find((d) => d._id === "budget:2026-11-27").used, 1);
  assert.strictEqual(h.notices.length, 1);
});

test("a second brief the next day lists yesterday's new finding as still open, and only what changed since", async () => {
  const h = harness();
  await h.add(seed("a", { firstSeen: new Date(BRIEF_TIME - 3600000), title: "Thing a" }));
  await h.tick();
  h.clock.t += DAY;
  await h.add(seed("b", { firstSeen: new Date(h.clock.t - 3600000), title: "Thing b" }));
  await h.collections.findings.updateOne({ _id: "a" }, { $set: { state: "resolved", resolvedAt: new Date(h.clock.t - 7200000), resolution: { observed: "no longer reported" } } });
  await h.tick();
  const second = h.briefNotices()[1];
  assert.strictEqual(second.cause, "brief:2026-11-28");
  assert.match(second.text, /\nNew: Thing b/);
  assert.match(second.text, /\nResolved since yesterday: Thing a: no longer reported/);
  h.clock.t += DAY;
  await h.tick();
  const third = h.briefNotices()[2].text;
  assert.ok(!/New:/.test(third));
  assert.ok(!/Resolved/.test(third), "a resolved finding is listed once");
  assert.match(third, /\nStill open: Thing b, open 1 day/);
});

test("05:00Z with the default quiet window is not quiet, so the brief is never held by its own schedule; the hour before is", async () => {
  const config = normalizeConfig({ groupId: GROUP_ID, clusterName: "cluster1", quietHours: { start: "22:00", end: "07:00" }, utcOffsetMinutes: 120 });
  assert.strictEqual(isQuiet(Date.parse("2026-11-27T05:00:00Z"), config), false);
  assert.strictEqual(isQuiet(Date.parse("2026-11-27T04:59:00Z"), config), true);
  const sends = harness({ at: Date.parse("2026-11-27T05:00:00Z") });
  assert.strictEqual((await sends.tick()).cause, "sent");
  const held = harness({ at: Date.parse("2026-11-27T04:59:00Z") });
  await held.add(seed("held", { severity: "warn", tellPending: true }));
  const tick = await held.tick();
  assert.strictEqual(tick.cause, "quiet_hold");
  assert.strictEqual(held.startRunCalls.length, 0);
  assert.strictEqual(held.notices.length, 0);
  assert.strictEqual(held.finding("held").tellPending, true);
  assert.deepStrictEqual(held.collections.gateState.docs.filter((doc) => !doc.seeded), []);
});

test("a failed outbox write tells nothing and keeps the last brief time, and the error is recorded and rethrown", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  await h.add(seed("a", { firstSeen: new Date(BRIEF_TIME - 3600000) }));
  h.deps.emitNotice = async () => {
    throw new Error("outbox down");
  };
  await assert.rejects(() => runBrief(h.deps), /outbox down/);
  assert.strictEqual(h.finding("a").toldCount, 0);
  assert.strictEqual(h.collections.gateState.docs.find((d) => d._id === "brief").lastBriefAt.getTime(), BRIEF_TIME - DAY);
  assert.strictEqual(h.collections.briefTicks.docs[0].cause, "error");
});

test("a config without a group id or cluster name records a config_error tick and writes nothing", async () => {
  for (const config of [{ groupId: "" }, { clusterName: "" }]) {
    const h = harness({ config });
    const tick = await h.tick();
    assert.strictEqual(tick.cause, "config_error");
    assert.match(tick.error, /groupId|clusterName/);
    assert.strictEqual(h.notices.length, 0);
  }
});

test("a throw in the middle of a run records an error tick and is rethrown", async () => {
  const h = harness();
  h.collections.findings.find = () => {
    throw new Error("disk full");
  };
  await assert.rejects(() => runBrief(h.deps), /disk full/);
  assert.strictEqual(h.collections.briefTicks.docs[0].cause, "error");
});

const HOUR = 60 * 60 * 1000;
const VITALS = { _id: "vitals", tier: "M30", memoryPercent: 60.7, lowerTier: "M20", projectedPercent: 122, connections: 162, maxConnections: 3000, diskPercent: 52.9, cpuPercent: 7.5 };

test("a vitals document under two hours old adds one Vitals line at the end of the brief", async () => {
  const h = harness();
  await h.add(seed("drop_index:shop.orders:a_idx", { title: "Unused index a_idx on shop.orders" }));
  await h.collections.gateState.insertOne(Object.assign({}, VITALS, { at: new Date(BRIEF_TIME - 119 * 60000) }));
  await h.tick();
  assert.strictEqual(
    h.briefText(),
    "Morning brief, cluster1:\nNew: Unused index a_idx on shop.orders\nVitals: M30, memory 61% (4 h average), projected 122% at M20, connections 162 of 3000, disk 53%, CPU 8% (4 h average)"
  );
});

test("stale vitals show the last check without recycling old measurements", async () => {
  const stale = harness();
  await stale.collections.gateState.insertOne(Object.assign({}, VITALS, { at: new Date(BRIEF_TIME - 2 * HOUR) }));
  await stale.tick();
  assert.doesNotMatch(stale.briefText(), /all quiet|53%/);
  assert.match(stale.briefText(), /Vitals: last successful check .*05:00/);
  const none = harness();
  await none.tick();
  assert.strictEqual(none.briefText(), "Morning brief, cluster1: all quiet. Nothing new, open or resolved.");
});

test("an all-quiet brief still shows fresh vitals on a line of their own, and parts the sweep could not read are left out", async () => {
  const h = harness();
  await h.collections.gateState.insertOne({ _id: "vitals", tier: "M10", memoryPercent: 60.7, lowerTier: null, projectedPercent: null, connections: 162, maxConnections: 1500, diskPercent: null, cpuPercent: 7.5, at: new Date(BRIEF_TIME - HOUR) });
  await h.tick();
  assert.strictEqual(h.briefText(), "Morning brief, cluster1: all quiet. Nothing new, open or resolved.\nVitals: M10, memory 61% (4 h average), connections 162 of 1500, CPU 8% (4 h average)");
});

const FINE_VITALS = [
  { label: "replication lag", value: "0 s" },
  { label: "oplog window", value: "112.5 h" },
  { label: "cache fill", value: "36.3%" },
  { label: "disk", value: "53%" },
  { label: "connections", value: "162 of 3000" },
];
const FINE_BACKUPS = [{ label: "newest backup", value: "1.6 h old, one due every 6 h" }];
const FINE_HOSTS = [{ label: "nodes pinging", value: "3 of 3, newest ping 2 min ago" }];

test("the brief ends with one Checked, found fine line from the sweep's stored checks, vitals first, with every value", async () => {
  const h = harness();
  await h.collections.gateState.insertOne({
    _id: "checks",
    hosts: { at: new Date(BRIEF_TIME - 10 * 60000), items: FINE_HOSTS },
    vitals: { at: new Date(BRIEF_TIME - 10 * 60000), items: FINE_VITALS },
    backups: { at: new Date(BRIEF_TIME - 10 * 60000), items: FINE_BACKUPS },
  });
  await h.tick();
  assert.strictEqual(
    h.briefText(),
    "Morning brief, cluster1: all quiet. Nothing new, open or resolved.\n" +
      "Checked, found fine: replication lag 0 s; oplog window 112.5 h; cache fill 36.3%; disk 53%; connections 162 of 3000; newest backup 1.6 h old, one due every 6 h; nodes pinging 3 of 3, newest ping 2 min ago"
  );
});

test("a check that ran two hours ago or earlier, or that has no items, is left off the line, so silence never claims a check that did not run", async () => {
  const h = harness();
  await h.collections.gateState.insertOne({
    _id: "checks",
    vitals: { at: new Date(BRIEF_TIME - 2 * HOUR), items: FINE_VITALS },
    backups: { at: new Date(BRIEF_TIME - HOUR), items: [] },
    hosts: { at: new Date(BRIEF_TIME - 119 * 60000), items: FINE_HOSTS },
  });
  await h.tick();
  assert.strictEqual(h.briefText(), "Morning brief, cluster1: all quiet. Nothing new, open or resolved.\nChecked, found fine: nodes pinging 3 of 3, newest ping 2 min ago");
  const none = harness();
  await none.tick();
  assert.ok(none.briefText().indexOf("Checked") === -1);
});

test("the Checked line follows the Vitals line and counts for nothing in whether the brief is quiet", async () => {
  const h = harness();
  await h.add(seed("drop_index:shop.orders:a_idx", { title: "Unused index a_idx on shop.orders" }));
  await h.collections.gateState.insertOne(Object.assign({}, VITALS, { at: new Date(BRIEF_TIME - HOUR) }));
  await h.collections.gateState.insertOne({ _id: "checks", vitals: { at: new Date(BRIEF_TIME - HOUR), items: FINE_VITALS.slice(0, 1) } });
  await h.tick();
  assert.strictEqual(
    h.briefText(),
    "Morning brief, cluster1:\nNew: Unused index a_idx on shop.orders\nVitals: M30, memory 61% (4 h average), projected 122% at M20, connections 162 of 3000, disk 53%, CPU 8% (4 h average)\nChecked, found fine: replication lag 0 s"
  );
});

// Learning when to ping.
async function remember(h, kind, counts) {
  await h.collections.pingRecord.insertOne(Object.assign({ _id: kind }, counts));
}

function warn(id, detector, title, overrides) {
  return seed(id, Object.assign({ detector, severity: "warn", title }, overrides || {}));
}

test("a finding told four days ago and still open, with no acknowledge or snooze, is counted once as ignored for its kind", async () => {
  const h = harness();
  await h.add(warn("slow_query:a:find:app", "slow_query", "Slow query a", { firstSeen: new Date(BRIEF_TIME - 6 * DAY), firstToldAt: new Date(BRIEF_TIME - 4 * DAY), lastToldAt: new Date(BRIEF_TIME - 4 * DAY), toldCount: 1 }));
  await h.tick();
  assert.deepStrictEqual(h.collections.pingRecord.docs.map((d) => [d._id, d.ignored]), [["slow_query", 1]]);
  assert.strictEqual(h.finding("slow_query:a:find:app").ignoredRecordedAt.getTime(), BRIEF_TIME);
  h.clock.t += DAY;
  await h.tick();
  assert.strictEqual(h.collections.pingRecord.docs[0].ignored, 1, "the next brief does not count the same episode again");
});

test("a finding told two days ago, one the owner snoozed or acknowledged, and one never told are not counted as ignored", async () => {
  const h = harness();
  const told = (days) => ({ firstSeen: new Date(BRIEF_TIME - 9 * DAY), firstToldAt: new Date(BRIEF_TIME - days * DAY), lastToldAt: new Date(BRIEF_TIME - days * DAY), toldCount: 1 });
  await h.add(
    warn("slow_query:young", "slow_query", "Young", told(2)),
    warn("slow_query:snoozed", "slow_query", "Snoozed", Object.assign(told(5), { state: "snoozed", snoozedUntil: new Date(BRIEF_TIME - 3600000), respondedAt: new Date(BRIEF_TIME - 4 * DAY) })),
    warn("slow_query:acked", "slow_query", "Acked", Object.assign(told(5), { state: "acknowledged", respondedAt: new Date(BRIEF_TIME - 4 * DAY) })),
    warn("slow_query:silent", "slow_query", "Silent", { firstSeen: new Date(BRIEF_TIME - 9 * DAY) })
  );
  await h.tick();
  assert.deepStrictEqual(h.collections.pingRecord.docs, []);
});

test("a kind the owner ignores three times is shortened with its reason and listed after the kinds he acts on and the unknown ones; nothing is hidden", async () => {
  const h = harness();
  await remember(h, "slow_query", { ignored: 3 });
  await remember(h, "drop_index", { acknowledged: 3 });
  await h.add(
    warn("slow_query:a:find:app", "slow_query", "Slow query a on shop.orders. Fix: add an index.", { firstSeen: new Date(BRIEF_TIME - 5 * 3600000) }),
    warn("suggested_index:b", "suggested_index", "Suggested index b. Fix: build it.", { firstSeen: new Date(BRIEF_TIME - 4 * 3600000) }),
    warn("drop_index:c", "drop_index", "Unused index c. Fix: drop it.", { firstSeen: new Date(BRIEF_TIME - 3 * 3600000) })
  );
  await h.tick();
  assert.strictEqual(
    h.briefText(),
    [
      "Morning brief, cluster1:",
      "Fix available: Suggested index b. Fix: build it. Ask me to prepare it.",
      "New: Unused index c. Fix: drop it. (you usually acknowledge this)",
      "New: Slow query a on shop.orders (you usually ignore this)",
    ].join("\n")
  );
});

test("a critical finding is never placed below a non-critical one, shortened or hidden, whatever the record says", async () => {
  const h = harness();
  await remember(h, "slow_query", { ignored: 9 });
  await remember(h, "drop_index", { acknowledged: 9 });
  await h.add(
    warn("drop_index:w", "drop_index", "Warn kind valued. Fix: x.", { firstSeen: new Date(BRIEF_TIME - 9 * 3600000) }),
    warn("slow_query:crit", "slow_query", "Critical kind ignored. Fix: do it now.", { severity: "critical", firstSeen: new Date(BRIEF_TIME - 1 * 3600000) })
  );
  await h.tick();
  assert.strictEqual(h.briefText(), ["Morning brief, cluster1:", "Critical, new: Critical kind ignored. Fix: do it now.", "New: Warn kind valued. Fix: x."].join("\n"));
});

test("after forget the record is empty and the brief reads as it did before any learning", async () => {
  const h = harness();
  await h.add(
    warn("slow_query:a:find:app", "slow_query", "Slow query a on shop.orders. Fix: add an index.", { firstSeen: new Date(BRIEF_TIME - 5 * 3600000) }),
    warn("drop_index:c", "drop_index", "Unused index c. Fix: drop it.", { firstSeen: new Date(BRIEF_TIME - 3 * 3600000) })
  );
  await remember(h, "slow_query", { ignored: 3 });
  await remember(h, "drop_index", { acknowledged: 3 });
  await h.collections.pingRecord.docs.splice(0);
  await h.tick();
  assert.strictEqual(
    h.briefText(),
    ["Morning brief, cluster1:", "New: Slow query a on shop.orders. Fix: add an index.", "New: Unused index c. Fix: drop it."].join("\n")
  );
});

test("the still open lines are ranked and shortened the same way, keeping their age", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  await remember(h, "slow_query", { snoozed: 3 });
  const told = { firstSeen: new Date(BRIEF_TIME - 2 * DAY), lastToldAt: new Date(BRIEF_TIME - 2 * DAY), toldCount: 1 };
  await h.add(
    warn("slow_query:a:find:app", "slow_query", "Slow query a. Fix: add an index.", told),
    warn("drop_index:c", "drop_index", "Unused index c. Fix: drop it.", Object.assign({}, told, { firstSeen: new Date(BRIEF_TIME - 2 * DAY + 3600000) }))
  );
  await h.tick();
  assert.strictEqual(
    h.briefText(),
    ["Morning brief, cluster1:", "Still open: Unused index c. Fix: drop it, open 1 day", "Older, still open: Slow query a (2 days) (you usually snooze this)"].join("\n")
  );
});

test("a title that ends with a full stop loses it before an age or an outcome, never an ellipsis", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  const told = { firstSeen: new Date(BRIEF_TIME - DAY), lastToldAt: new Date(BRIEF_TIME - DAY), toldCount: 1 };
  await h.add(
    warn("drop_index:a", "drop_index", "Unused index a. Fix: drop it.", told),
    warn("drop_index:b", "drop_index", "Query on b cut here...", told),
    warn("drop_index:c", "drop_index", "Unused index c. Fix: drop it.", Object.assign({}, told, { state: "resolved", resolvedAt: new Date(BRIEF_TIME - 3600000), resolution: { observed: "no longer reported" } }))
  );
  await h.tick();
  const text = h.briefText();
  assert.ok(text.includes("\nStill open: Unused index a. Fix: drop it, open 1 day"), text);
  assert.ok(text.includes("\nStill open: Query on b cut here..., open 1 day"), text);
  assert.ok(text.includes("\nResolved since yesterday: Unused index c. Fix: drop it: no longer reported"), text);
});

test("a record that cannot be read leaves the default order and the brief still goes out", async () => {
  const h = harness();
  h.collections.pingRecord.find = () => {
    throw new Error("record down");
  };
  await h.add(warn("slow_query:a:find:app", "slow_query", "Slow query a. Fix: add an index."));
  const tick = await h.tick();
  assert.strictEqual(tick.cause, "sent");
  assert.strictEqual(h.briefText(), "Morning brief, cluster1:\nNew: Slow query a. Fix: add an index.");
});

const UPDATE_FINISHED = new Date("2026-11-27T01:30:00Z");

function updateRun(fields) {
  return Object.assign(
    {
      started: new Date(UPDATE_FINISHED.getTime() - 600000),
      finished: UPDATE_FINISHED,
      outcome: "green",
      applied: true,
      plan: { deps: [{ name: "deepagents", from: "1.16.2", to: "1.17.1" }], clis: [], skills: null, catalogue: null },
    },
    fields || {}
  );
}

test("a green update run shows as one line with what changed", async () => {
  const h = harness();
  await h.collections.maintenanceRuns.insertOne(
    updateRun({
      plan: {
        deps: [
          { name: "deepagents", from: "1.16.2", to: "1.17.1" },
          { name: "sdk", from: "0.11.16", to: "0.11.17" },
          { name: "zod", from: "4.6.7", to: "4.7.0" },
          { name: "yaml", from: "2.9.1", to: "2.9.2" },
        ],
        clis: [{ name: "agentengine", from: "0.1.126", to: "0.1.128", mode: "auto" }],
        skills: { from: "967cbea1a51e", to: "abcdef012345" },
        catalogue: { added: ["atlas-new-reader"], removed: [], changed: [] },
      },
    })
  );
  await h.tick();
  assert.strictEqual(
    h.briefText(),
    "Morning brief, cluster1: all quiet. Nothing new, open or resolved.\nLast update, 2026-11-27: green. Changed deepagents 1.16.2 to 1.17.1, sdk 0.11.16 to 0.11.17, zod 4.6.7 to 4.7.0 and 4 more."
  );
});

test("a green run with nothing newer says so, and a CLI that needs a person is named", async () => {
  const h = harness();
  await h.collections.maintenanceRuns.insertOne(
    updateRun({ applied: false, plan: { deps: [], clis: [{ name: "atlas", from: "1.60.1", to: "1.61.0", mode: "manual", reason: "needs sudo" }], skills: null, catalogue: null } })
  );
  await h.tick();
  assert.match(h.briefText(), /\nLast update, 2026-11-27: green, nothing to apply\. Needs you: atlas 1\.60\.1 to 1\.61\.0 \(needs sudo\)\.$/);
});

test("the Needs you list is cut to three entries and says how many more there are", async () => {
  const h = harness();
  const clis = ["a", "b", "c", "d", "e"].map((name) => ({ name, from: "1", to: "2", mode: "manual" }));
  await h.collections.maintenanceRuns.insertOne(updateRun({ applied: false, plan: { deps: [], clis, skills: null, catalogue: null } }));
  await h.tick();
  assert.match(h.briefText(), /Needs you: a 1 to 2, b 1 to 2, c 1 to 2 and 2 more in maintenance_runs\.$/);
});

test("a failed update that was rolled back is its own line with the step, a short reason and the next step, and the brief is not all quiet", async () => {
  const h = harness();
  await h.collections.maintenanceRuns.insertOne(updateRun({ outcome: "red", failedStep: "suite:atlas-app", reason: "a real failing test", rollback: { ok: true } }));
  await h.tick();
  assert.strictEqual(
    h.briefText(),
    [
      "Morning brief, cluster1: nothing new, open or resolved, but the weekly update failed.",
      "Weekly update: the update of 2026-11-27 failed at suite:atlas-app (a real failing test) and was rolled back, so the old versions run. Read the reason in maintenance_runs, fix it, then run the update again.",
    ].join("\n")
  );
});

test("a raw multi-line or long failure text is left out of the line", async () => {
  for (const reason of ["the suite failed (    code: 'ERR_ASSERTION', |     actual: false, |     expected: true )", "line one\nline two", "x".repeat(151)]) {
    const h = harness();
    await h.collections.maintenanceRuns.insertOne(updateRun({ outcome: "red", failedStep: "suite:atlas-app", reason, rollback: { ok: true } }));
    await h.tick();
    assert.strictEqual(
      h.briefText().split("\n")[1],
      "Weekly update: the update of 2026-11-27 failed at suite:atlas-app and was rolled back, so the old versions run. Read the reason in maintenance_runs, fix it, then run the update again."
    );
  }
});

test("a run that failed before anything was applied does not claim a rollback", async () => {
  const h = harness();
  await h.collections.maintenanceRuns.insertOne(updateRun({ outcome: "red", failedStep: "plan", reason: "registry unreachable", applied: false }));
  await h.tick();
  assert.match(h.briefText(), /\nWeekly update: the update of 2026-11-27 failed at plan \(registry unreachable\), before anything changed\. Read the reason/);
  assert.ok(!/rolled back/.test(h.briefText()));
});

test("a red run whose rollback also failed says MongoDBot may be down", async () => {
  const h = harness();
  await h.collections.maintenanceRuns.insertOne(updateRun({ outcome: "red", failedStep: "health", reason: "tools/list failed", rollback: { ok: false, failedStep: "install", reason: "pnpm missing" } }));
  await h.tick();
  assert.match(h.briefText(), /\nWeekly update: the update of 2026-11-27 failed at health \(tools\/list failed\) and the rollback failed at install \(pnpm missing\), so MongoDBot may be down\. Fix: restore from the newest folder in \.local-run\/maintenance and restart mongodbot-runner\./);
});

test("a dry run never replaces the last real run, and a brief with no run says nothing about updates", async () => {
  const h = harness();
  await h.collections.maintenanceRuns.insertOne(updateRun({ outcome: "red", failedStep: "build", reason: "tsc", rollback: { ok: true } }));
  await h.collections.maintenanceRuns.insertOne(updateRun({ outcome: "dry-run", finished: new Date(UPDATE_FINISHED.getTime() + 3600000), applied: false }));
  await h.tick();
  assert.match(h.briefText(), /failed at build/);
  assert.ok(!/dry/.test(h.briefText()));
  const none = harness();
  await none.tick();
  assert.ok(!/update/i.test(none.briefText()));
});

test("every open critical finding comes first, new or still open, whole, and is marked told", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  await h.add(
    seed("info_new", { firstSeen: new Date(BRIEF_TIME - 3600000), title: "Unused index info_new" }),
    seed("crit_old", { severity: "critical", firstSeen: new Date(BRIEF_TIME - 3 * DAY), lastToldAt: new Date(BRIEF_TIME - 2 * DAY), toldCount: 2, title: "Open to the world: entry x. Fix: remove it." }),
    seed("crit_new", { severity: "critical", firstSeen: new Date(BRIEF_TIME - 3600000), title: "Disk almost full. Fix: grow it." })
  );
  await h.tick();
  assert.strictEqual(
    h.briefText(),
    ["Morning brief, cluster1:", "Critical, new: Disk almost full. Fix: grow it.", "Critical, open 3 days: Open to the world: entry x. Fix: remove it.", "New: Unused index info_new"].join("\n")
  );
  assert.strictEqual(h.finding("crit_old").toldCount, 3);
  assert.strictEqual(h.finding("crit_new").toldCount, 1);
});

test("criticals are never cut to five, and one the owner acknowledged stays in its usual section", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  for (let i = 1; i <= 6; i++) await h.add(seed("c" + i, { severity: "critical", firstSeen: new Date(BRIEF_TIME - i * 60000), title: "Critical c" + i }));
  await h.add(seed("seen", { severity: "critical", state: "acknowledged", firstSeen: new Date(BRIEF_TIME - DAY - 60000), lastToldAt: new Date(BRIEF_TIME - DAY), toldCount: 1, title: "Critical seen" }));
  await h.tick();
  const lines = h.briefText().split("\n");
  assert.strictEqual(lines.filter((line) => /^Critical, new: /.test(line)).length, 6);
  assert.strictEqual(lines[lines.length - 1], "Still open: Critical seen, open 1 day");
});

test("a non-critical finding two or more days old goes under 'Older, still open' as its first sentence and age, and no told count is shown", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  const told = (days, extra) => Object.assign({ firstSeen: new Date(BRIEF_TIME - days * DAY - 60000), lastToldAt: new Date(BRIEF_TIME - DAY), toldCount: days }, extra);
  await h.add(
    seed("m20", told(5, { severity: "warn", title: "shopcluster can't scale down to M20: projected memory 132% (Atlas needs under 60%). Read it again before resizing." })),
    seed("recent", told(1, { title: "Unused index recent. Fix: drop it." })),
    seed("ack_crit", told(4, { severity: "critical", state: "acknowledged", title: "Known risk. Fix: close it." }))
  );
  await h.tick();
  assert.strictEqual(
    h.briefText(),
    [
      "Morning brief, cluster1:",
      "Still open: Known risk. Fix: close it, open 4 days",
      "Still open: Unused index recent. Fix: drop it, open 1 day",
      "Older, still open: shopcluster can't scale down to M20: projected memory 132% (Atlas needs under 60%) (5 days)",
    ].join("\n")
  );
  assert.strictEqual(h.finding("m20").toldCount, 6, "the count is still recorded");
});

function slowSeed(collection, command, count, medianMs, maxMs, extra) {
  return seed("slow_query:shopdb." + collection + ":" + command + ":shop", Object.assign({
    detector: "slow_query",
    firstSeen: new Date(BRIEF_TIME - 3600000),
    title: "Slow query pattern on " + collection + ": " + command + ", " + count + " in 24 h, median " + medianMs + " ms, max " + maxMs + " ms (app shop, Atlas slow query log, sampled)",
    evidence: { namespace: "shopdb." + collection, command, app: "shop", count, medianMs, maxMs, windowHours: 24 },
  }, extra || {}));
}

test("the same slow command from one app on several collections of a database is one line, and every finding is marked told", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  await h.add(
    slowSeed("catalog", "aggregate $listSearchIndexes", 324, 543, 631),
    slowSeed("reviews", "aggregate $listSearchIndexes", 319, 544, 609),
    slowSeed("suppliers", "aggregate $listSearchIndexes", 325, 544, 645),
    slowSeed("orders", "aggregate $scoreFusion", 74, 830, 1586)
  );
  await h.tick();
  const lines = h.briefText().split("\n");
  assert.strictEqual(lines.length, 3);
  assert.ok(lines.includes("New: Slow query pattern on 3 collections of shopdb: aggregate $listSearchIndexes, 968 in 24 h, median 543 to 544 ms, max 645 ms (app shop, Atlas slow query log, sampled): catalog, reviews, suppliers"), h.briefText());
  assert.ok(lines.some((line) => /^New: Slow query pattern on orders: aggregate \$scoreFusion, 74 in 24 h/.test(line)));
  ["catalog", "reviews", "suppliers"].forEach((c) => assert.strictEqual(h.finding("slow_query:shopdb." + c + ":aggregate $listSearchIndexes:shop").toldCount, 1));
});

test("slow collections are grouped by what their queries spend time on, and the line says it", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  const spending = (c, spends) => slowSeed(c, "find", 10, 100, 200, { evidence: { namespace: "shopdb." + c, command: "find", app: "shop", count: 10, medianMs: 100, maxMs: 200, windowHours: 24, spends } });
  await h.add(spending("a", "mostly waiting for a lock"), spending("b", "mostly waiting for a lock"), spending("c", "mostly working"), spending("d", "mostly working"));
  await h.tick();
  const lines = h.briefText().split("\n").filter((line) => /collections of shopdb/.test(line));
  assert.strictEqual(lines.length, 2, h.briefText());
  assert.ok(lines.some((line) => line.includes("median 100 ms, max 200 ms, mostly waiting for a lock (app shop") && line.endsWith(": a, b")), h.briefText());
  assert.ok(lines.some((line) => line.includes("max 200 ms, mostly working (app shop") && line.endsWith(": c, d")), h.briefText());
});

test("older repeats collapse too, names stop at three, and the line counts once toward the five a section shows", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  const old = { firstSeen: new Date(BRIEF_TIME - 4 * DAY - 60000), lastToldAt: new Date(BRIEF_TIME - DAY), toldCount: 4 };
  for (const [i, c] of ["a", "b", "c", "d", "e"].entries()) await h.add(slowSeed(c, "find", 10, 100 + i, 200 + i, old));
  for (let i = 1; i <= 4; i++) await h.add(seed("other" + i, Object.assign({}, old, { title: "Thing " + i })));
  await h.tick();
  const lines = h.briefText().split("\n").slice(1);
  assert.strictEqual(lines.length, 5, h.briefText());
  assert.ok(lines.includes("Older, still open: Slow query pattern on 5 collections of shopdb: find, 50 in 24 h, median 100 to 104 ms, max 204 ms (app shop, Atlas slow query log, sampled): a, b, c and 2 more (4 days)"), h.briefText());
});

const LONG = " detail".repeat(40);

test("more criticals than one message holds are counted, new ones are shown first, trouble lines stay, and only shown ones are marked told", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  await h.collections.maintenanceRuns.insertOne(updateRun({ outcome: "red", failedStep: "plan", reason: "registry unreachable", applied: false }));
  const old = { severity: "critical", firstSeen: new Date(BRIEF_TIME - 3 * DAY), lastToldAt: new Date(BRIEF_TIME - DAY), toldCount: 1 };
  for (let i = 10; i < 30; i++) await h.add(seed("c" + i, Object.assign({}, old, { title: "Critical c" + i + LONG })));
  await h.add(seed("fresh", { severity: "critical", firstSeen: new Date(BRIEF_TIME - 3600000), title: "Critical fresh" + LONG }), seed("small", { title: "Unused index small" }));
  await h.tick();
  const text = h.briefText();
  const lines = text.split("\n");
  assert.ok(text.length <= 4096, String(text.length));
  assert.match(lines[1], /^Critical, new: Critical fresh/);
  const shown = lines.filter((line) => /^Critical, /.test(line)).length;
  assert.ok(shown > 5 && shown < 21, String(shown));
  assert.ok(lines.includes("Critical: and " + (21 - shown) + " more, left out to fit one message. Ask me for the open critical findings."), text);
  assert.ok(lines.some((line) => /^Weekly update: .*before anything changed/.test(line)), text);
  const told = h.collections.findings.docs.filter((doc) => /^c\d/.test(doc._id) && doc.toldCount === 2).length;
  assert.strictEqual(told, shown - 1);
  assert.strictEqual(h.finding("fresh").toldCount, 1);
});

test("when the other sections do not fit, lines are left out from the bottom and the update failure stays", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  await h.collections.maintenanceRuns.insertOne(updateRun({ outcome: "red", failedStep: "plan", reason: "registry unreachable", applied: false }));
  for (let i = 1; i <= 8; i++) await h.add(seed("c" + i, { severity: "critical", firstSeen: new Date(BRIEF_TIME - i * 60000), title: "Critical c" + i + LONG }));
  for (let i = 1; i <= 5; i++) await h.add(seed("n" + i, { firstSeen: new Date(BRIEF_TIME - i * 60000), title: "New thing " + i + LONG }));
  await h.tick();
  const text = h.briefText();
  assert.ok(text.length <= 4096, String(text.length));
  assert.strictEqual(text.split("\n").filter((line) => /^Critical, new: /.test(line)).length, 8);
  assert.match(text, /\n\d+ more lines? left out to fit one message\. Ask me for the open findings\.\nWeekly update: /);
});

test("one slow command resolved on several collections of a database is one line", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  for (const c of ["catalog", "reviews", "suppliers"]) await h.add(slowSeed(c, "find", 10, 100, 200, { state: "resolved", resolvedAt: new Date(BRIEF_TIME - 3600000), resolution: { observed: "not in the log in the last 24 h" } }));
  await h.tick();
  const resolved = h.briefText().split("\n").filter((line) => /^Resolved since yesterday: /.test(line));
  assert.strictEqual(resolved.length, 1, h.briefText());
  assert.match(resolved[0], /Slow query pattern on 3 collections of shopdb: find, .*: catalog, reviews, suppliers: .*not in the log in the last 24 h/);
});

test("a new critical that did not fit is shown and marked told the next day, ahead of those already told", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  for (let i = 10; i < 30; i++) await h.add(seed("c" + i, { severity: "critical", firstSeen: new Date(BRIEF_TIME - 3600000), title: "Critical c" + i + LONG }));
  await h.tick();
  const untold = () => h.collections.findings.docs.filter((doc) => !doc.toldCount).length;
  const first = untold();
  assert.ok(first > 0 && first < 12, String(first));
  h.clock.t += DAY;
  await h.tick();
  assert.strictEqual(untold(), 0);
});

const KEY_FIX = "check VOYAGE_API_KEY (and VOYAGE_URL if the key starts with al-) in agents/mongodbot/.env and restart the stack.";
const LOG_FIX = "read the memory server log (docker logs mongodbot-memory-server 2>&1 | cat -v).";

function memoryHealth(overrides) {
  return Object.assign({ _id: "memory_search", status: "not_working", checkedAt: new Date(BRIEF_TIME - 60000), since: new Date(BRIEF_TIME - 2 * HOUR), reason: "status 500" }, overrides || {});
}

async function briefWith(doc, options) {
  const h = harness(options);
  await h.collections.memoryHealth.insertOne(doc);
  await h.tick();
  return h.briefText();
}

test("memory search that is not working is never all quiet: the header names it and its line says since when, why and the fix", async () => {
  assert.strictEqual(
    await briefWith(memoryHealth()),
    "Morning brief, cluster1: nothing new, open or resolved, but memory search is not working.\n" +
      "Memory search: not working since 2026-11-27 05:00 UTC+2: the memory server answered with status 500. Fix: " + KEY_FIX
  );
  assert.match(await briefWith(memoryHealth(), { config: { utcOffsetMinutes: undefined, timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" } }), /not working since 2026-11-27 05:00 Israel time: /);
});

test("a stalled memory extraction is headlined as extraction, as its own line says, not as memory search", async () => {
  const lines = (await briefWith(memoryHealth({ reason: "extraction stalled" }))).split("\n");
  assert.strictEqual(lines[0], "Morning brief, cluster1: nothing new, open or resolved, but memory extraction is stalled.");
  assert.match(lines[1], /^Memory extraction: stalled since 2026-11-27 05:00 UTC\+2: /);
});

test("each reason memory search can fail for is told in plain words with the fix that fits it", async () => {
  const expected = [
    ["no memory service", "the local stack shows no memory service", KEY_FIX],
    ["unreachable", "the memory server cannot be reached", KEY_FIX],
    ["status 500", "the memory server answered with status 500", KEY_FIX],
    ["status 429", "the memory server answered with status 429", "this is the Voyage rate limit: check the limits of your Voyage key."],
    ["canary not found", "the search did not find MongoDBot's test memory", "read the memory server log (docker logs mongodbot-memory-server 2>&1 | cat -v) and check the extraction LLM key."],
    ["timeout", "the memory server did not answer in time", LOG_FIX],
    ["bad answer", "the memory server sent an answer MongoDBot cannot read", LOG_FIX],
    ["status 503", "the memory server answered with status 503", LOG_FIX],
    ["status 5000", "the memory server answered with status 5000", LOG_FIX],
  ];
  for (const [reason, words, fix] of expected) {
    const line = (await briefWith(memoryHealth({ reason }))).split("\n")[1];
    assert.strictEqual(line, "Memory search: not working since 2026-11-27 05:00 UTC+2: " + words + ". Fix: " + fix, reason);
  }
});

test("the brief is silent about memory search when it works, when nothing was checked, and when the last check is 24 h old", async () => {
  const quiet = "Morning brief, cluster1: all quiet. Nothing new, open or resolved.";
  assert.strictEqual(await briefWith(memoryHealth({ status: "ok", since: null, reason: null })), quiet);
  assert.strictEqual(await briefWith(memoryHealth({ checkedAt: new Date(BRIEF_TIME - 24 * HOUR) })), quiet);
  assert.strictEqual(await briefWith(memoryHealth({ checkedAt: new Date(BRIEF_TIME - 30 * 24 * HOUR) })), quiet);
  assert.match(await briefWith(memoryHealth({ checkedAt: new Date(BRIEF_TIME - 24 * HOUR + 1) })), /but memory search is not working\./);
  const none = harness();
  await none.tick();
  assert.strictEqual(none.briefText(), quiet);
});

test("memory search joins the other troubles in the header, and its line stays when a long brief leaves lines out", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  await h.collections.maintenanceRuns.insertOne(updateRun({ outcome: "red", failedStep: "plan", reason: "registry unreachable", applied: false }));
  await h.collections.gateState.insertOne({ _id: "blind:sweep", at: new Date(BRIEF_TIME - HOUR), spots: [{ source: "backups", reason: "Atlas could not be reached", fix: "none, it retries by itself." }] });
  await h.collections.memoryHealth.insertOne(memoryHealth());
  await h.tick();
  const lines = h.briefText().split("\n");
  assert.strictEqual(lines[0], "Morning brief, cluster1: nothing new, open or resolved since 2026-11-26, but 1 source could not be read, the weekly update failed and memory search is not working.");
  assert.deepStrictEqual(lines.slice(1).map((line) => line.split(":")[0]), ["Cannot read", "Weekly update", "Memory search"]);

  const full = harness();
  await full.collections.memoryHealth.insertOne(memoryHealth());
  for (let i = 10; i < 40; i++) await full.add(seed("c" + i, { severity: "critical", firstSeen: new Date(BRIEF_TIME - 3600000), title: "Critical c" + i + LONG }));
  await full.tick();
  assert.ok(full.briefText().length <= 4096);
  assert.strictEqual(full.briefText().split("\n")[0], "Morning brief, cluster1:");
  assert.match(full.briefText(), /\nCritical: and \d+ more, left out to fit one message\.[^\n]*\nMemory search: not working since /);
});

test("the sixth of six findings is not told or learned as ignored while unshown, and is shown the next day", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  for (let i = 1; i <= 6; i++) await h.add(seed("f" + i, { firstSeen: new Date(BRIEF_TIME - DAY + i * 60000), title: "Unused index f" + i }));
  await h.tick();
  assert.ok(!h.briefText().includes("index f6"), h.briefText());
  assert.strictEqual(h.finding("f6").toldCount, 0);
  assert.strictEqual(h.finding("f6").firstToldAt, undefined);
  h.clock.t += DAY;
  await h.tick();
  assert.match(h.briefNotices()[1].text.split("\n")[1], /^Still open: Unused index f6, /);
  assert.strictEqual(h.finding("f6").toldCount, 1);
});

test("a finding whose line was left out to fit one message is not marked told", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  for (let i = 10; i <= 20; i++) await h.add(seed("c" + i, { severity: "critical", firstSeen: new Date(BRIEF_TIME - i * 60000), title: "Critical c" + i + LONG }));
  for (let i = 1; i <= 5; i++) await h.add(seed("n" + i, { firstSeen: new Date(BRIEF_TIME - i * 60000), title: "New thing " + i + LONG }));
  await h.tick();
  const shown = h.briefText().split("\n").filter((line) => /^New: /.test(line)).length;
  assert.ok(shown < 5, String(shown));
  assert.strictEqual(h.collections.findings.docs.filter((doc) => /^n\d/.test(doc._id) && doc.toldCount === 1).length, shown);
});

test("an explanation run marks told only the findings it was sent, and keeps the rest to be told", async () => {
  const h = harness();
  for (let i = 10; i < 35; i++) await h.add(seed("w" + i, { severity: "warn", tellPending: true, firstSeen: new Date(BRIEF_TIME - 3600000 + i) }));
  const due = await h.collections.findings.find({}).toArray();
  await tellFindings(h.deps, normalizeConfig(h.deps.config), BRIEF_TIME, due);
  const sent = h.startRunCalls[0].payload.findings.map((finding) => finding.id).sort();
  assert.strictEqual(sent.length, 20);
  const docs = h.collections.findings.docs;
  assert.deepStrictEqual(docs.filter((doc) => doc.toldCount === 1).map((doc) => doc._id).sort(), sent);
  assert.strictEqual(docs.filter((doc) => doc.tellPending).length, 5);
  assert.deepStrictEqual(h.collections.work.docs[0].candidateIds, sent);
});

test("database checks that stopped running are said, and keep the brief from saying all quiet", async () => {
  const h = harness();
  await h.collections.gateState.insertOne({ _id: "sweep", ranAt: new Date(BRIEF_TIME - 3 * 3600000) });
  await h.tick();
  assert.match(h.briefNotices()[0].text, /but the database checks have not run since /);
  assert.doesNotMatch(h.briefNotices()[0].text, /all quiet/);
});

test("database checks that just ran say nothing", async () => {
  const h = harness();
  await h.collections.gateState.insertOne({ _id: "sweep", ranAt: new Date(BRIEF_TIME - 600000) });
  await h.tick();
  assert.match(h.briefNotices()[0].text, /all quiet/);
});

test("database checks that stopped running are still shown when a finding is open", async () => {
  const h = harness();
  await h.add(seed("f1"));
  await h.collections.gateState.insertOne({ _id: "sweep", ranAt: new Date(BRIEF_TIME - 3 * 3600000) });
  await h.tick();
  assert.match(h.briefNotices()[0].text, /Database checks: have not run since /);
});

test("database checks that have never run are not shown as all quiet", async () => {
  const h = harness({ sweepChecked: false });
  await h.tick();
  assert.match(h.briefNotices()[0].text, /have not run yet/);
  assert.doesNotMatch(h.briefNotices()[0].text, /all quiet/);
});

test("the brief reports MCP removals and schema changes even without additions", async () => {
  const h = harness();
  await h.collections.maintenanceRuns.insertOne(updateRun({ plan: { catalogue: { added: [], removed: ["old"], changed: ["find"] } } }));
  await h.tick();
  assert.match(h.briefText(), /MCP tools removed 1, MCP schemas changed 1/);
});

test("a held dependency is visible without claiming nothing newer or repeating a manual notice", async () => {
  const h = harness();
  const dep = { name: "@langchain/google", from: "0.2.21", to: "0.2.22", reason: "held for compatibility" };
  const cli = { name: "agent skills", from: "abc", to: "def", reason: "review folders" };
  await h.collections.maintenanceRuns.insertOne(updateRun({ applied: false, plan: { held: [dep, cli], clis: [{ ...cli, mode: "manual" }] } }));
  await h.tick();
  assert.match(h.briefText(), /Held: @langchain\/google 0\.2\.21 to 0\.2\.22 \(held for compatibility\)/);
  assert.doesNotMatch(h.briefText(), /nothing newer|agent skills.*agent skills/);
});

test("a morning with overnight clearances is not all quiet and older notices are not repeated", async () => {
  for (const age of [5 * 60000, DAY + HOUR]) {
    const h = harness();
    await rememberLastBrief(h, BRIEF_TIME - DAY);
    await h.collections.gateState.insertOne({
      _id: "alerts", readAt: new Date(BRIEF_TIME - 60000), open: [],
      overnightCleared: { count: 2, at: new Date(BRIEF_TIME - age) },
    });
    await h.tick();
    if (age > DAY) assert.match(h.briefText(), /all quiet/);
    else {
      assert.doesNotMatch(h.briefText(), /all quiet/);
      assert.match(h.briefText(), /2 alerts opened and cleared during quiet hours/);
    }
  }
});

const suggested = (id, overrides) =>
  seed("suggested_index:shop." + id + ":a_1", Object.assign({ detector: "suggested_index", title: "Slow query on shop." + id + ": avg 90 ms, inefficiency 39197; index {a:1} suggested", evidence: { namespace: "shop." + id, index: [{ a: 1 }] } }, overrides));

const ignoredFor = (days, told) => ({ firstSeen: new Date(BRIEF_TIME - days * DAY), firstToldAt: new Date(BRIEF_TIME - (days - 1) * DAY), lastToldAt: new Date(BRIEF_TIME - DAY), toldCount: told, episodeTold: told });

test("among 22 open findings, one new info finding that has a fix is named, ahead of new findings without one and of every older one", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  for (let i = 0; i < 7; i++) await h.add(seed("w" + i, { severity: "warn", firstSeen: new Date(BRIEF_TIME - 3600000 - i), title: "Warning w" + i }));
  for (let i = 0; i < 14; i++) await h.add(seed("old" + i, Object.assign(ignoredFor(9, 1), { title: "Thing old" + i })));
  await h.add(suggested("orders", { firstSeen: new Date(BRIEF_TIME - 3600000) }));
  await h.tick();
  const lines = h.briefText().split("\n");
  assert.match(lines[1], /^Fix available: Slow query on shop\.orders: .*index \{a:1\} suggested\. Ask me to prepare it\.$/);
  assert.strictEqual(lines.filter((line) => /shop\.orders/.test(line)).length, 1, "it is named once");
  assert.strictEqual(h.finding("suggested_index:shop.orders:a_1").toldCount, 1);
});

test("an open finding told three times in this episode with no answer becomes part of one count line, which tells nothing", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  await h.add(
    seed("a", Object.assign(ignoredFor(9, 3), { title: "Thing a" })),
    seed("b", Object.assign(ignoredFor(9, 5), { severity: "warn", title: "Thing b" })),
    seed("c", Object.assign(ignoredFor(9, 2), { title: "Thing c" })),
    seed("d", Object.assign(ignoredFor(9, 6), { state: "acknowledged", title: "Thing d" }))
  );
  await h.tick();
  const text = h.briefText();
  assert.match(text, /\nOlder, still open: Thing c \(9 days\)/);
  assert.match(text, /\nOlder, still open: Thing d \(9 days\)/);
  assert.ok(!/Thing [ab]/.test(text), text);
  assert.match(text, /\nAlso still open: 2 findings I have told you about at least 3 times \(1 warning\)\. Ask me for the open findings to see them\./);
  assert.strictEqual(h.finding("a").toldCount, 3);
  assert.strictEqual(h.finding("c").toldCount, 3);
});

test("a critical finding told many times is still shown whole and first", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  await h.add(seed("crit", Object.assign(ignoredFor(9, 9), { severity: "critical", title: "Disk is 96 percent full. Fix: grow it." })));
  await h.tick();
  assert.strictEqual(h.briefText().split("\n")[1], "Critical, open 9 days: Disk is 96 percent full. Fix: grow it.");
});

test("a finding told often in an earlier episode is not collapsed in a new one", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  await h.add(seed("back", { firstSeen: new Date(BRIEF_TIME - 3 * DAY), firstToldAt: new Date(BRIEF_TIME - 2 * DAY), lastToldAt: new Date(BRIEF_TIME - DAY), toldCount: 12, episodeTold: 1, title: "Thing back" }));
  await h.tick();
  assert.match(h.briefText(), /Older, still open: Thing back/);
});

test("a line that names three of five collections tells three findings, and names the other two the next day", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  for (const name of ["a", "b", "c", "d", "e"]) await h.add(seed("slow:" + name, { detector: "slow_query", firstSeen: new Date(BRIEF_TIME - 3600000), title: "Slow " + name, evidence: { namespace: "shop." + name, command: "find", app: null, count: 4, windowHours: 24, medianMs: 10, maxMs: 20 } }));
  await h.tick();
  const told = () => ["a", "b", "c", "d", "e"].map((name) => h.finding("slow:" + name).toldCount);
  assert.deepStrictEqual(told(), [1, 1, 1, 0, 0]);
  h.clock.t += DAY;
  await h.tick();
  assert.match(h.briefNotices()[1].text, /sampled\): d, e, a and 2 more/);
  assert.deepStrictEqual(told(), [2, 1, 1, 1, 1]);
});

test("a weekly update that stopped running is said, not shown as its last green run", async () => {
  const h = harness();
  await h.collections.maintenanceRuns.insertOne(updateRun({ finished: new Date(BRIEF_TIME - 7 * DAY), applied: false, plan: {} }));
  await h.tick();
  assert.match(h.briefText(), /\nLast update, .*: green, nothing newer\.$/);
  h.clock.t += 2 * DAY;
  await h.tick();
  assert.match(h.briefNotices()[1].text, /\nWeekly update: no run since \d{4}-\d\d-\d\d\. If you did not turn it off, run `systemctl --user list-timers mongodbot-update\.timer` on its machine\.$/);
});

test("a failed update names the last one that finished, and what is held is kept for chat", async () => {
  const h = harness();
  await h.collections.maintenanceRuns.insertOne(updateRun({ finished: new Date(Date.parse("2026-11-20T04:00:00Z")) }));
  await h.collections.maintenanceRuns.insertOne(
    updateRun({ outcome: "red", failedStep: "build", reason: "tsc", rollback: { ok: true }, plan: { held: [{ name: "@langchain/google", from: "0.2.21", to: "0.2.22", reason: "held with the SDK" }], clis: [{ name: "atlas", from: "1.60.1", to: "1.61.0", mode: "manual", reason: "needs sudo" }] } })
  );
  await h.tick();
  assert.match(h.briefText(), /Weekly update: .*The last update that worked was on 2026-11-20\./);
  assert.deepStrictEqual(h.collections.gateState.docs.find((doc) => doc._id === "facts:updates").lines, [
    "last run 2026-11-27: failed at build",
    "last run that worked: 2026-11-20",
    "@langchain/google 0.2.21 installed, 0.2.22 available: held with the SDK",
    "atlas 1.60.1 installed, 1.61.0 available, yours to move: needs sudo",
  ]);
});

test("a finding with a waiting card is named after the criticals every day with what the card says, until the owner decides", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  await h.add(suggested("orders", Object.assign(ignoredFor(9, 7))), seed("crit", { severity: "critical", title: "Disk full." }), seed("plain", { severity: "warn", firstSeen: new Date(BRIEF_TIME - 1000), title: "Plain" }));
  h.collections.writeApprovals.docs.push({ _id: "w-1", tool: "create-index", status: "awaiting_approval", arguments: { database: "shop", collection: "orders", definition: [{ keys: { a: 1 } }] }, expectedEffect: "Reads 10 documents instead of 39,197.\nEvery write to orders updates one more index. Worth it.", proposedAt: new Date(BRIEF_TIME - 600000) });
  await h.tick();
  const lines = h.briefText().split("\n");
  assert.match(lines[1], /^Critical, /);
  assert.strictEqual(lines[2], "Fix ready: Slow query on shop.orders: avg 90 ms, inefficiency 39197; index {a:1} suggested. Reads 10 documents instead of 39,197. Every write to orders updates one more index. Worth it. It waits for your Approve or Reject on the chat page.");
  h.collections.writeApprovals.docs[0].status = "rejected";
  h.clock.t += DAY;
  await h.tick();
  assert.doesNotMatch(h.briefNotices()[1].text, /Fix |shop\.orders/);
});

test("a fix the owner has not heard of is never the one the cap leaves out", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  const ready = (name, proposedAt) => h.collections.writeApprovals.docs.push({ _id: "w-" + name, tool: "create-index", status: "awaiting_approval", arguments: { database: "shop", collection: name, definition: [{ keys: { a: 1 } }] }, expectedEffect: "", proposedAt: new Date(proposedAt) });
  for (const name of ["a", "b", "c", "d", "e"]) {
    await h.add(suggested(name, ignoredFor(3, 2)));
    ready(name, BRIEF_TIME - 2 * DAY);
  }
  await h.add(suggested("fresh", { firstSeen: new Date(BRIEF_TIME - 3600000) }));
  await h.add(suggested("prepared", ignoredFor(3, 2)));
  ready("prepared", BRIEF_TIME - 600000);
  await h.tick();
  assert.match(h.briefText(), /^Fix available: .*shop\.fresh/m);
  assert.match(h.briefText(), /^Fix ready: .*shop\.prepared/m);
  assert.match(h.briefText(), /^And 2 more findings with a fix\./m);
});

for (const [status, words] of [["invoked", /^Fix being prepared: .* The card is not ready yet\.$/m], ["failed", /^Fix not ready: .* The run that prepares it did not finish\. Ask me to prepare it\.$/m]]) {
  test("a finding whose run is " + status + " with no card says so, though the run counted it as told", async () => {
    const h = harness();
    await rememberLastBrief(h, BRIEF_TIME - DAY);
    await h.add(suggested("orders", { firstSeen: new Date(BRIEF_TIME - DAY / 2), lastToldAt: new Date(BRIEF_TIME - 900000), toldCount: 1, episodeTold: 1, fixRun: { workId: "work-fixes-x", at: new Date(BRIEF_TIME - 900000), attempts: 1 } }));
    h.collections.work.docs.push({ _id: "work-fixes-x", status });
    await h.tick();
    assert.match(h.briefText(), words);
  });
}

test("the brief says once that one call is most of the slow queries, on the line of that call", async () => {
  const h = harness();
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  const seeds = ["catalog", "reviews"].map((c) => slowSeed(c, "aggregate $listSearchIndexes", 480, 543, 631)).concat(slowSeed("quotes", "aggregate $listSearchIndexes shape ab12cd34", 1, 500, 500), slowSeed("orders", "find", 74, 830, 1586));
  seeds.slice(0, 3).forEach((finding) => { finding.evidence.mostOf = { operation: "aggregate $listSearchIndexes", app: "shop", count: 961, of: 1200 }; });
  await h.add(...seeds);
  await h.tick();
  const said = h.briefText().split("\n").filter((line) => /of the 1200 slow queries/.test(line));
  assert.strictEqual(said.length, 1, h.briefText());
  assert.match(said[0], /aggregate \$listSearchIndexes.* That one call is 961 of the 1200 slow queries logged on shopdb \(80%\)\.$/);
});

test("a finished index follow-up is told first and once, and a brief that stopped after it was queued still counts it as told", async () => {
  const h = harness();
  h.collections.followUps = fakeCollection("follow_ups");
  await rememberLastBrief(h, BRIEF_TIME - DAY);
  h.collections.followUps.docs.push({ _id: "w-1", status: "done", text: "Index follow-up, shop.orders {a: 1}: it helped." }, { _id: "w-2", status: "waiting" });
  await h.tick();
  const lines = h.briefText().split("\n");
  assert.strictEqual(lines[1], "Index follow-up, shop.orders {a: 1}: it helped.");
  assert.strictEqual(h.collections.followUps.docs[0].toldAt.getTime(), BRIEF_TIME);
  assert.strictEqual(h.collections.followUps.docs[1].toldAt, undefined);

  const stopped = harness();
  stopped.collections.followUps = fakeCollection("follow_ups");
  stopped.collections.followUps.docs.push({ _id: "w-1", status: "done", text: "x" });
  stopped.collections.outbox = fakeCollection("outbox");
  stopped.collections.outbox.docs.push({ _id: "notice:brief:" + new Date(BRIEF_TIME).toISOString().slice(0, 10), createdAt: new Date(BRIEF_TIME), told: [{ id: "w-1", followUp: true }] });
  assert.strictEqual((await stopped.tick()).cause, "already_queued");
  assert.strictEqual(stopped.collections.followUps.docs[0].toldAt.getTime(), BRIEF_TIME);
});

test("the checkup's improvements stand after what is new, and the brief is not quiet when they are all it has", async () => {
  const h = harness();
  const checkup = { _id: "work-checkup-1", kind: "findings_delta", checkup: "schema", status: "succeeded", succeededAt: new Date(BRIEF_TIME - 600000), result: { kind: "finding", summary: "orders: cap the events array.\nusers: drop the copied address." } };
  await h.collections.work.insertOne(checkup);
  await h.tick();
  assert.strictEqual(h.briefText(), "Morning brief, cluster1:\nCheckup of schema design: orders: cap the events array.\nCheckup of schema design: users: drop the copied address.");
  h.clock.t += DAY;
  await h.tick();
  assert.doesNotMatch(h.briefNotices()[1].text, /Checkup/);
});
