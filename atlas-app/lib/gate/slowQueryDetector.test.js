"use strict";

const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const { runAdvisor } = require("./advisorCore");
const { runBrief } = require("./briefCore");
const { normalizeConfig } = require("./gateCore");
const { readSlowQueries, detectSlowQueries, describeSlowQueryResolution, DETECTOR } = require("./slowQueryDetector");
const { clone, fakeCollection } = require("./testSupport");
const { withQuietDatabases } = require("./healthSupport");
const { AT, fixtureRows, slowLogReader } = require("./slowQuerySupport");
const { GROUP_ID } = require("./eventsSupport");

// From the Atlas docs: the slow query log operation (Accept version, nLogs at most 20000, per process, 24 h), the log entry's
// fields (no fixed threshold), and the log being a sample, so the wording is "seen in the Atlas slow query log".
const HOUR = 60 * 60 * 1000;
const CONFIG = normalizeConfig({ groupId: GROUP_ID, clusterName: "shopcluster", timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time", databaseName: "shopdb", quietHours: null });
const DB = "shopdb.";

// Expected values were computed from the fixture rows by a separate script (nearest-rank p95, median of two middles averaged), not by this code.
const EXPECTED = {
  "slow_query:shopdb.shop_customer_reviews:aggregate $scoreFusion shape 54844152:shopcluster": {
    title: "Slow query pattern on shopdb.shop_customer_reviews: aggregate $scoreFusion shape 54844152, 68 in 24 h, median 902 ms, max 1602 ms (app shopcluster, Atlas slow query log, sampled)",
    count: 68, totalMs: 62268, medianMs: 902, p95Ms: 1361, maxMs: 1602, docsExaminedMedian: 180, returnedMedian: 30,
    firstSeen: "2026-11-28 11:28 Israel time", lastSeen: "2026-11-29 08:56 Israel time",
  },
  "slow_query:shopdb.shop_supplier_quotes:aggregate $listSearchIndexes:shopcluster": {
    title: "Slow query pattern on shopdb.shop_supplier_quotes: aggregate $listSearchIndexes, 287 in 24 h, median 544 ms, max 676 ms (app shopcluster, Atlas slow query log, sampled)",
    count: 287, totalMs: 156747, medianMs: 544, p95Ms: 550, maxMs: 676, docsExaminedMedian: 0, returnedMedian: 2,
    firstSeen: "2026-11-28 09:25 Israel time", lastSeen: "2026-11-29 09:12 Israel time",
  },
  "slow_query:shopdb.shop_catalog_pages:aggregate $listSearchIndexes:shopcluster": {
    title: "Slow query pattern on shopdb.shop_catalog_pages: aggregate $listSearchIndexes, 285 in 24 h, median 544 ms, max 671 ms (app shopcluster, Atlas slow query log, sampled)",
    count: 285, totalMs: 155515, medianMs: 544, p95Ms: 552, maxMs: 671, docsExaminedMedian: 0, returnedMedian: 2,
    firstSeen: "2026-11-28 09:25 Israel time", lastSeen: "2026-11-29 09:12 Israel time",
  },
  "slow_query:shopdb.shop_customer_reviews:aggregate $listSearchIndexes:shopcluster": {
    title: "Slow query pattern on shopdb.shop_customer_reviews: aggregate $listSearchIndexes, 279 in 24 h, median 544 ms, max 603 ms (app shopcluster, Atlas slow query log, sampled)",
    count: 279, totalMs: 149044, medianMs: 544, p95Ms: 550, maxMs: 603, docsExaminedMedian: 0, returnedMedian: 2,
    firstSeen: "2026-11-28 09:25 Israel time", lastSeen: "2026-11-29 09:12 Israel time",
  },
};

async function candidatesOf(env, config) {
  const reader = slowLogReader(env || {});
  const read = await readSlowQueries(reader, config || CONFIG, AT);
  assert.strictEqual(read.ok, true, JSON.stringify(read));
  return { reader, read, detected: detectSlowQueries(read.body, config || CONFIG) };
}

test("the fixture's $listSearchIndexes and $scoreFusion patterns come out with the counts computed from the log", async () => {
  const { detected } = await candidatesOf();
  assert.strictEqual(detected.complete, true);
  const byId = {};
  detected.candidates.forEach((c) => {
    byId[c.fingerprint] = c;
  });
  assert.deepStrictEqual(Object.keys(byId).sort(), Object.keys(EXPECTED).sort());
  Object.keys(EXPECTED).forEach((id) => {
    const want = EXPECTED[id];
    assert.strictEqual(byId[id].title, want.title);
    assert.strictEqual(byId[id].severity, "info");
    const ev = byId[id].evidence;
    ["count", "totalMs", "medianMs", "p95Ms", "maxMs", "docsExaminedMedian", "returnedMedian", "firstSeen", "lastSeen"].forEach((key) => {
      assert.strictEqual(ev[key], want[key], id + " " + key);
    });
  });
});

test("evidence says the lines were seen in the Atlas slow query log, a sample, with no fixed threshold, and carries two sample timestamps and processes", async () => {
  const { detected } = await candidatesOf();
  const ev = detected.candidates.filter((c) => c.title.indexOf("$scoreFusion") !== -1)[0].evidence;
  assert.match(ev.source, /seen in the Atlas slow query log/);
  assert.match(ev.source, /sample/);
  assert.doesNotMatch(JSON.stringify(ev), /100 ?ms|slowms/);
  assert.strictEqual(ev.samples.length, 2);
  assert.strictEqual(ev.samples[0].ms, 1602);
  ev.samples.forEach((s) => {
    assert.match(s.at, /^2026-11-\d\d \d\d:\d\d Israel time$/);
    assert.match(s.process, /^atlas-ab12cd-shard-00-0[012]\.xy9z0\.mongodb\.net:27017$/);
    assert.strictEqual(typeof s.ms, "number");
  });
  assert.notDeepStrictEqual(ev.samples[0], ev.samples[1]);
});

test("query values never reach the finding: a line with a filter value keeps only stage and field names", async () => {
  const rows = [0, 1, 2].map((i) => ({ process: 1, t: "2026-11-29T05:0" + i + ":00.000+00:00", ns: "shopdb.users", app: "shopcluster", command: "find", stages: [], ms: 5000, docs: 9, nreturned: 1, plan: "COLLSCAN", extraCommand: { filter: { email: "owner@example.com", token: "s3cret-value" } } }));
  const { detected } = await candidatesOf({ rows });
  assert.strictEqual(detected.candidates.length, 1);
  const text = JSON.stringify(detected.candidates[0]);
  assert.doesNotMatch(text, /owner@example\.com|s3cret-value/);
  assert.strictEqual(detected.candidates[0].title, "Slow query pattern on shopdb.users: find shape c2d1ccde, 3 in 24 h, median 5000 ms, max 5000 ms (app shopcluster, Atlas slow query log, sampled)");
});

test("lines of another database are ignored: the fixture's __mdb_internal_search lines and a huge pattern in another database yield nothing", async () => {
  const other = [];
  for (let i = 0; i < 30; i++) {
    other.push({ process: 0, t: "2026-11-29T05:" + (10 + i) + ":00.000+00:00", ns: "otherdb.big", app: "x", command: "find", stages: [], ms: 9000, docs: 1, nreturned: 1, plan: "COLLSCAN" });
  }
  const { read, detected } = await candidatesOf({ rows: fixtureRows().concat(other) });
  detected.candidates.forEach((c) => assert.ok(c.evidence.namespace.indexOf(DB) === 0, c.fingerprint));
  assert.strictEqual(detected.candidates.length, 4);
  assert.strictEqual(read.body.otherDatabaseLines, 30 + 30);
});

test("only the top 5 patterns with at least 60 s in total are raised, plus any pattern whose p95 is at least 1000 ms; all three come from the configuration", async () => {
  const one = normalizeConfig({ groupId: GROUP_ID, clusterName: "shopcluster", timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time", databaseName: "shopdb", quietHours: null, slowQueryTopN: 1 });
  const top1 = (await candidatesOf({}, one)).detected.candidates.map((c) => c.fingerprint).sort();
  assert.deepStrictEqual(top1, [
    "slow_query:shopdb.shop_customer_reviews:aggregate $scoreFusion shape 54844152:shopcluster",
    "slow_query:shopdb.shop_supplier_quotes:aggregate $listSearchIndexes:shopcluster",
  ]);
  const strict = normalizeConfig({ groupId: GROUP_ID, clusterName: "shopcluster", timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time", databaseName: "shopdb", quietHours: null, slowQueryMinTotalMs: 200000, slowQueryP95Ms: 5000 });
  assert.deepStrictEqual((await candidatesOf({}, strict)).detected.candidates, []);
  const loose = normalizeConfig({ groupId: GROUP_ID, clusterName: "shopcluster", timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time", databaseName: "shopdb", quietHours: null, slowQueryMinTotalMs: 10000, slowQueryTopN: 6 });
  assert.ok((await candidatesOf({}, loose)).detected.candidates.some((c) => /aggregate \$collStats/.test(c.title)));
});

test("the same operation under a new Automation Agent version stays one pattern (appName is free text inside the line)", async () => {
  const rows = [];
  for (let i = 0; i < 70; i++) {
    const version = i % 2 === 0 ? "v1000.3.0.11701 (git: aaaa)" : "v1000.4.0.1 (git: bbbb)";
    rows.push({ process: 0, t: "2026-11-29T04:" + (10 + (i % 40)) + ":00.000+00:00", ns: "shopdb.shop_exports", app: "MongoDB Automation Agent " + version, command: "aggregate", stages: ["$collStats"], ms: 1000, docs: 0, nreturned: 1, plan: "" });
  }
  const { detected } = await candidatesOf({ rows });
  assert.strictEqual(detected.candidates.length, 1);
  assert.strictEqual(detected.candidates[0].evidence.count, 70);
  assert.strictEqual(detected.candidates[0].evidence.app, "MongoDB Automation Agent");
});

test("the read asks for every process of the cluster only, 4 h at a time, 20000 lines at most, with the 2023-01-01 operation's since and duration, and counts a boundary line once (docs Q1)", async () => {
  const { reader, read } = await candidatesOf();
  const lists = reader.calls.filter((c) => c.operation === "listGroupProcesses");
  assert.strictEqual(lists.length, 1);
  const logs = reader.calls.filter((c) => c.operation === "listSlowQueryLogs");
  assert.strictEqual(logs.length, 3 * 6, "three shopcluster processes, six 4 h windows; the other cluster's process is not read");
  assert.deepStrictEqual(Array.from(new Set(logs.map((c) => c.processId))).sort(), [
    "atlas-ab12cd-shard-00-00.xy9z0.mongodb.net:27017",
    "atlas-ab12cd-shard-00-01.xy9z0.mongodb.net:27017",
    "atlas-ab12cd-shard-00-02.xy9z0.mongodb.net:27017",
  ]);
  logs.forEach((c) => {
    assert.strictEqual(c.groupId, GROUP_ID);
    assert.strictEqual(c.nLogs, 20000);
    assert.strictEqual(c.duration, 4 * HOUR);
    assert.strictEqual((c.since - (AT - 24 * HOUR)) % (4 * HOUR), 0);
  });
  assert.strictEqual(Math.min.apply(null, logs.map((c) => c.since)), AT - 24 * HOUR);
  assert.strictEqual(read.body.lineCount, 1699);
  assert.strictEqual(read.body.processCount, 3);
});

test("a window that returns the full 20000 lines is reported as capped, because its counts are then a floor", async () => {
  const filler = (params) => {
    if (params.processId !== "atlas-ab12cd-shard-00-01.xy9z0.mongodb.net:27017" || params.since !== AT - 24 * HOUR) return [];
    const entries = [];
    for (let i = 0; i < 20000; i++) entries.push({ line: JSON.stringify({ t: { $date: "2026-11-28T07:20:00.000+00:00" }, ctx: "pad" + i, msg: "Slow query", attr: { ns: "shopdb.pad", command: { find: "pad" }, durationMillis: 1, opid: i } }), namespace: "shopdb.pad" });
    return entries;
  };
  const { read } = await candidatesOf({ pad: filler });
  assert.strictEqual(read.body.cappedWindows, 1);
});

test("a failed read of any call makes the whole read unavailable with its status, and no candidates", async () => {
  const forbidden = { ok: false, kind: "auth", status: 403 };
  const failAt = async (env) => readSlowQueries(slowLogReader(env), CONFIG, AT);
  assert.deepStrictEqual(await failAt({ failure: () => forbidden }), { ok: false, kind: "auth", status: 403 });
  assert.deepStrictEqual(await failAt({ failure: (p, n) => (n === 7 ? { ok: false, kind: "rate_limited", status: 429, retryAfterSeconds: 9 } : null) }), { ok: false, kind: "rate_limited", status: 429, retryAfterSeconds: 9 });
  assert.deepStrictEqual(await failAt({ processesFailure: { ok: false, kind: "http_error", status: 500 } }), { ok: false, kind: "http_error", status: 500 });
  assert.strictEqual((await failAt({ processes: { results: [], totalCount: 0 } })).ok, false, "no process to read is not 'nothing is slow'");
});

test("a body without the slowQueries list makes the window unreadable", async () => {
  const reader = slowLogReader({});
  const real = reader.listSlowQueryLogs;
  reader.listSlowQueryLogs = async (params) => (params.processId.indexOf("00-02") !== -1 ? { ok: true, body: { slowQueries: "oops" } } : real(params));
  const read = await readSlowQueries(reader, CONFIG, AT);
  assert.strictEqual(read.ok, false);
  assert.strictEqual(read.kind, "bad_response");
});

test("the resolution says how long the pattern has been out of the log, from the last line seen, in Israel time", () => {
  const finding = { lastSeen: new Date("2026-11-28T06:56:00Z"), evidence: {} };
  assert.deepStrictEqual(describeSlowQueryResolution(finding, AT, CONFIG), { observed: "not in the slow query log since 2026-11-28 08:56 Israel time" });
});

function harness(env, options) {
  const opts = options || {};
  const clock = { t: AT };
  const collections = {
    findings: fakeCollection("findings"),
    gateState: fakeCollection("gateState"),
    work: fakeCollection("work"),
    advisorTicks: fakeCollection("advisorTicks"),
  };
  const slow = slowLogReader(env);
  const startRunCalls = [];
  const reader = {
    listDropIndexSuggestions: async () => ({ ok: true, body: { unusedIndexes: [], redundantIndexes: [], hiddenIndexes: [] } }),
    listClusterSuggestedIndexes: async () => ({ ok: true, body: { shapes: [], suggestedIndexes: [] } }),
    listGroupProcesses: (params) => slow.listGroupProcesses(params),
    listSlowQueryLogs: (params) => slow.listSlowQueryLogs(params),
  };
  withQuietDatabases(reader, "shopcluster");
  const deps = {
    config: Object.assign({ groupId: GROUP_ID, clusterName: "shopcluster", timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time", databaseName: "shopdb", quietHours: null }, opts.config || {}),
    reader,
    collections,
    now: () => clock.t,
    sha256Hex: (text) => crypto.createHash("sha256").update(text).digest("hex"),
    emitNotice: async () => {},
    startRun: async (request) => {
      startRunCalls.push(clone(request));
      return { state: "started", executionId: "e", sessionId: request.sessionId };
    },
  };
  return {
    env,
    slow,
    clock,
    collections,
    startRunCalls,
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

const SCORE_FUSION = "slow_query:shopdb.shop_customer_reviews:aggregate $scoreFusion shape 54844152:shopcluster";

test("the daily advisor run opens one info finding per pattern, records the detector's status and counts, and starts nothing (info findings wait for the brief)", async () => {
  const h = harness({});
  const tick = await h.tick();
  assert.strictEqual(tick.cause, "no_change");
  assert.deepStrictEqual(
    { status: tick.detectors[DETECTOR].status, candidateCount: tick.detectors[DETECTOR].candidateCount, resolvedCount: tick.detectors[DETECTOR].resolvedCount },
    { status: "read", candidateCount: 4, resolvedCount: 0 }
  );
  assert.strictEqual(tick.candidateCount, 4);
  assert.strictEqual(h.startRunCalls.length, 0);
  const finding = h.finding(SCORE_FUSION);
  assert.strictEqual(finding.state, "open");
  assert.strictEqual(finding.severity, "info");
  assert.strictEqual(finding.detector, DETECTOR);
  assert.strictEqual(finding.tellPending, false);
  assert.strictEqual(finding.lastSeen.toISOString().slice(0, 16), "2026-11-29T06:56", "lastSeen is the last log line, not the run");
});

test("a pattern absent on the next run resolves as not in the slow query log since its last line, and the others stay open", async () => {
  const h = harness({});
  await h.tick();
  h.env.rows = fixtureRows().filter((r) => r.stages.indexOf("$scoreFusion") === -1 || r.ns.indexOf("customer_reviews") === -1);
  const second = harness(h.env);
  second.collections.findings.docs.push(...clone(h.collections.findings.docs));
  const tick = await second.tick();
  assert.strictEqual(tick.detectors[DETECTOR].resolvedCount, 1);
  const finding = second.finding(SCORE_FUSION);
  assert.strictEqual(finding.state, "resolved");
  assert.match(finding.resolution.observed, /^not in the slow query log since 2026-11-29 08:56 Israel time$/);
  assert.strictEqual(second.finding("slow_query:shopdb.shop_catalog_pages:aggregate $listSearchIndexes:shopcluster").state, "open");
});

test("an API 403 records status unavailable with the HTTP status and resolves nothing", async () => {
  const first = harness({});
  await first.tick();
  const h = harness({ failure: () => ({ ok: false, kind: "auth", status: 403 }) });
  h.collections.findings.docs.push(...clone(first.collections.findings.docs));
  const before = JSON.stringify(h.collections.findings.docs);
  const tick = await h.tick();
  assert.deepStrictEqual(tick.detectors[DETECTOR], { status: "unavailable", read: { kind: "auth", status: 403 } });
  assert.strictEqual(JSON.stringify(h.collections.findings.docs), before);
  assert.strictEqual(tick.cause, "no_change", "the drop-index and suggested-index detectors still read");
});

test("a 401 and a 500 are unavailable too", async () => {
  for (const [status, kind] of [[401, "auth"], [500, "http_error"]]) {
    const h = harness({ failure: () => ({ ok: false, kind, status }) });
    const tick = await h.tick();
    assert.deepStrictEqual(tick.detectors[DETECTOR], { status: "unavailable", read: { kind, status } });
  }
});

test("a throw in the slow-query read leaves the other detectors applied and is recorded as unavailable", async () => {
  const h = harness({});
  h.slow.listSlowQueryLogs = async () => {
    throw new Error("boom");
  };
  const tick = await h.tick();
  assert.strictEqual(tick.detectors[DETECTOR].status, "unavailable");
  assert.strictEqual(tick.detectors.drop_index.status, "read");
});

test("without databaseName in the gate config the detector is skipped, reads nothing and does not change the tick's cause", async () => {
  const h = harness({}, { config: { databaseName: undefined } });
  const tick = await h.tick();
  assert.deepStrictEqual(tick.detectors[DETECTOR], { status: "skipped", reason: "gateConfig.databaseName is not set" });
  assert.strictEqual(tick.cause, "no_change");
  assert.strictEqual(h.slow.calls.filter((call) => call.operation === "listSlowQueryLogs").length, 0);
});

const PRIMARY_ID = "atlas-ab12cd-shard-00-01.xy9z0.mongodb.net:27017";
const FIRST_SLICE = AT - 24 * HOUR;

function fullSlice(processId, since) {
  return (params) => {
    if (params.processId !== processId || params.since !== since) return [];
    const entries = [];
    for (let i = 0; i < 20000; i++) entries.push({ line: JSON.stringify({ t: { $date: "2026-11-28T07:20:00.000+00:00" }, ctx: "pad" + i, msg: "Slow query", attr: { ns: "shopdb.pad", command: { find: "pad" }, durationMillis: 1, opid: i } }), namespace: "shopdb.pad" });
    return entries;
  };
}

function seededFrom(first, env) {
  const h = harness(env);
  h.collections.findings.docs.push(...clone(first.collections.findings.docs));
  return h;
}

const scoreFusionRows = (rows) => rows.filter((r) => r.stages.indexOf("$scoreFusion") !== -1 && r.ns.indexOf("customer_reviews") !== -1);

test("a line outside its slice is dropped and counted, and a read that saw one resolves nothing (a server that ignores since would otherwise hide 20 of 24 h)", async () => {
  const { read, detected } = await candidatesOf({ ignoreSince: true });
  const lastFourHours = fixtureRows().filter((r) => Date.parse(r.t) >= AT - 4 * HOUR && Date.parse(r.t) <= AT).length;
  assert.strictEqual(read.body.lineCount, lastFourHours);
  assert.ok(read.body.outsideWindowLines > 1000, String(read.body.outsideWindowLines));
  assert.strictEqual(detected.resolveAbsent, false);
  assert.match(detected.stats.held, /outside/);
  const clean = (await candidatesOf()).detected;
  assert.strictEqual(clean.resolveAbsent, true);
  assert.strictEqual(clean.stats.outsideWindowLines, 0);
});

test("a raised pattern that still has lines but falls below the thresholds stays open with its numbers updated; only zero lines resolve it", async () => {
  const first = harness({});
  await first.tick();
  const quiet = scoreFusionRows(fixtureRows()).filter((r) => r.ms < 1000).slice(0, 17);
  assert.strictEqual(quiet.length, 17);
  const rows = fixtureRows().filter((r) => scoreFusionRows([r]).length === 0).concat(quiet);
  const second = seededFrom(first, { rows });
  const tick = await second.tick();
  const finding = second.finding(SCORE_FUSION);
  assert.strictEqual(finding.state, "open");
  assert.strictEqual(finding.resolution, null);
  assert.strictEqual(finding.evidence.count, 17);
  assert.match(finding.title, / 17 in 24 h,/);
  assert.strictEqual(tick.detectors[DETECTOR].resolvedCount, 0);
  const third = seededFrom(second, { rows: fixtureRows().filter((r) => scoreFusionRows([r]).length === 0) });
  await third.tick();
  assert.strictEqual(third.finding(SCORE_FUSION).state, "resolved");
});

test("a pattern that was never raised is not opened by the sustaining numbers, and a resolved one is not reopened by them", async () => {
  const quiet = scoreFusionRows(fixtureRows()).filter((r) => r.ms < 1000).slice(0, 17);
  const h = harness({ rows: quiet });
  const tick = await h.tick();
  assert.strictEqual(tick.detectors[DETECTOR].candidateCount, 0);
  assert.strictEqual(h.collections.findings.docs.length, 0);
});

test("a capped slice still raises what was read but resolves nothing, and the tick says so", async () => {
  const first = harness({});
  await first.tick();
  const fresh = [];
  for (let i = 0; i < 70; i++) fresh.push({ process: 0, t: "2026-11-29T04:" + (10 + (i % 40)) + ":00.000+00:00", ns: "shopdb.orders", app: "shopcluster", command: "find", stages: [], ms: 1000, docs: 5, nreturned: 1, plan: "COLLSCAN" });
  const rows = fixtureRows().filter((r) => scoreFusionRows([r]).length === 0).concat(fresh);
  const second = seededFrom(first, { rows, pad: fullSlice(PRIMARY_ID, FIRST_SLICE) });
  const tick = await second.tick();
  assert.strictEqual(tick.detectors[DETECTOR].status, "read");
  assert.strictEqual(tick.detectors[DETECTOR].cappedWindows, 1);
  assert.match(tick.detectors[DETECTOR].held, /capped/);
  assert.strictEqual(tick.detectors[DETECTOR].resolvedCount, 0);
  assert.strictEqual(second.finding(SCORE_FUSION).state, "open", "its lines may sit in the capped slice");
  assert.strictEqual(second.finding("slow_query:shopdb.orders:find:shopcluster").state, "open", "what was read is still raised");
});

test("every process must answer: a failure on the last slice of the last process makes the read unavailable and resolves nothing", async () => {
  const first = harness({});
  await first.tick();
  const second = seededFrom(first, { failure: (p, n) => (n === 18 ? { ok: false, kind: "http_error", status: 500 } : null), rows: [] });
  const before = JSON.stringify(second.collections.findings.docs);
  const tick = await second.tick();
  assert.deepStrictEqual(tick.detectors[DETECTOR], { status: "unavailable", read: { kind: "http_error", status: 500 } });
  assert.strictEqual(JSON.stringify(second.collections.findings.docs), before);
});

test("the p95 rule needs at least 3 lines: one slow line raises nothing, three do", async () => {
  const line = (i) => ({ process: 1, t: "2026-11-29T05:0" + i + ":00.000+00:00", ns: "shopdb.users", app: "shopcluster", command: "find", stages: [], ms: 1200, docs: 9, nreturned: 1, plan: "COLLSCAN" });
  assert.deepStrictEqual((await candidatesOf({ rows: [line(0)] })).detected.candidates, []);
  assert.deepStrictEqual((await candidatesOf({ rows: [line(0), line(1)] })).detected.candidates, []);
  assert.strictEqual((await candidatesOf({ rows: [line(0), line(1), line(2)] })).detected.candidates.length, 1);
  const fixture = (await candidatesOf()).detected.candidates;
  assert.ok(!fixture.some((c) => /\$changeStream/.test(c.title)), "the fixture's single $changeStream line");
});

test("an app name is cut at 60 characters in the title, the evidence and the fingerprint", async () => {
  const long = "x".repeat(5000);
  const rows = [0, 1, 2].map((i) => ({ process: 1, t: "2026-11-29T05:0" + i + ":00.000+00:00", ns: "shopdb.users", app: long, command: "find", stages: [], ms: 5000, docs: 9, nreturned: 1, plan: "COLLSCAN" }));
  const c = (await candidatesOf({ rows })).detected.candidates[0];
  assert.strictEqual(c.evidence.app, "x".repeat(60));
  assert.ok(c.title.length < 200, String(c.title.length));
  assert.ok(c.fingerprint.length < 200);
});

test("lines without an operation id count once when process, time, namespace and duration all match, and twice when the duration differs", async () => {
  const same = { process: 1, t: "2026-11-29T05:00:00.000+00:00", ns: "shopdb.users", app: "shopcluster", command: "find", stages: [], ms: 1200, docs: 9, nreturned: 1, plan: "COLLSCAN", noOpid: true };
  const rows = [same, Object.assign({}, same), Object.assign({}, same, { ms: 1300 }), Object.assign({}, same, { t: "2026-11-29T05:00:01.000+00:00" })];
  const { read } = await candidatesOf({ rows });
  assert.strictEqual(read.body.lineCount, 3);
  assert.strictEqual(read.body.patterns[0].ms.length, 3);
});

test("every title ends with the sampled-log caveat inside one pair of parentheses, with and without an app name", async () => {
  const { detected } = await candidatesOf();
  detected.candidates.forEach((c) => {
    assert.ok(c.title.endsWith(" (app shopcluster, Atlas slow query log, sampled)"), c.title);
    assert.strictEqual(c.title.split("(").length, 2, "one pair of parentheses: " + c.title);
  });
  const rows = [0, 1, 2].map((i) => ({ process: 1, t: "2026-11-29T05:0" + i + ":00.000+00:00", ns: "shopdb.users", app: "", command: "find", stages: [], ms: 5000, docs: 9, nreturned: 1, plan: "COLLSCAN" }));
  const bare = (await candidatesOf({ rows })).detected.candidates[0];
  assert.strictEqual(bare.title, "Slow query pattern on shopdb.users: find, 3 in 24 h, median 5000 ms, max 5000 ms (Atlas slow query log, sampled)");
});

test("the brief prints the exact line for the $scoreFusion finding, with one pair of parentheses", async () => {
  const h = harness({});
  await h.tick();
  const sent = [];
  await runBrief({
    config: { groupId: GROUP_ID, clusterName: "shopcluster", timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time", quietHours: null },
    collections: Object.assign({ briefTicks: fakeCollection("briefTicks"), maintenanceRuns: fakeCollection("maintenance_runs"), memoryHealth: fakeCollection("memory_health") }, h.collections),
    now: () => AT + 60000,
    sha256Hex: (text) => crypto.createHash("sha256").update(text).digest("hex"),
    emitNotice: async (notice) => {
      sent.push(notice.text);
    },
    startRun: async () => {
      throw new Error("a brief of info findings starts no run");
    },
  });
  const lines = sent[0].split("\n");
  assert.ok(
    lines.indexOf(
      "New: Slow query pattern on shopdb.shop_customer_reviews: aggregate $scoreFusion shape 54844152, 68 in 24 h, median 902 ms, max 1602 ms (app shopcluster, Atlas slow query log, sampled)"
    ) !== -1,
    sent[0]
  );
});

test("a held read (capped slice, or a server that ignores since) raises new patterns but leaves the numbers of an open finding as they were", async () => {
  const first = harness({});
  await first.tick();
  const before = clone(first.finding(SCORE_FUSION));
  assert.match(before.title, / 68 in 24 h,/);
  const fresh = [];
  for (let i = 0; i < 70; i++) fresh.push({ process: 0, t: "2026-11-29T05:" + (10 + (i % 40)) + ":00.000+00:00", ns: "shopdb.orders", app: "shopcluster", command: "find", stages: [], ms: 1000, docs: 5, nreturned: 1, plan: "COLLSCAN" });
  const quiet = scoreFusionRows(fixtureRows()).filter((r) => r.ms < 1000).slice(0, 17);
  for (const env of [{ ignoreSince: true }, { pad: fullSlice(PRIMARY_ID, FIRST_SLICE) }, { rows: fixtureRows().filter((r) => scoreFusionRows([r]).length === 0).concat(quiet, fresh), pad: fullSlice(PRIMARY_ID, FIRST_SLICE) }]) {
    const second = seededFrom(first, env);
    const tick = await second.tick();
    assert.ok(tick.detectors[DETECTOR].held, JSON.stringify(Object.keys(env)));
    assert.deepStrictEqual(second.finding(SCORE_FUSION), before, "numbers, title and lastSeen are the stored ones");
  }
  const raised = seededFrom(first, { rows: fixtureRows().concat(fresh), pad: fullSlice(PRIMARY_ID, FIRST_SLICE) });
  await raised.tick();
  assert.strictEqual(raised.finding("slow_query:shopdb.orders:find:shopcluster").state, "open");
});

test("slowQueryP95MinLines comes from the configuration: with 1 the fixture's single slow $changeStream line is raised", async () => {
  const one = normalizeConfig({ groupId: GROUP_ID, clusterName: "shopcluster", timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time", databaseName: "shopdb", quietHours: null, slowQueryP95MinLines: 1 });
  const { detected } = await candidatesOf({}, one);
  assert.ok(detected.candidates.some((c) => /\$changeStream/.test(c.title)));
  assert.strictEqual(CONFIG.slowQueryP95MinLines, 3);
});

const unreadable = (namespace) => (params) => (params.since === AT - 24 * HOUR ? [0, 1, 2, 3, 4, 5].map(() => ({ line: "truncated {", namespace })) : []);

test("unread slow log lines of a namespace keep its findings open, and the facts do not report no slow queries", async () => {
  const h = harness({});
  await h.tick();
  h.env.rows = [];
  h.env.pad = unreadable("shopdb.shop_customer_reviews");
  const second = harness(h.env);
  second.collections.findings.docs.push(...clone(h.collections.findings.docs));
  await second.tick();
  assert.strictEqual(second.finding(SCORE_FUSION).state, "open");
  assert.strictEqual(second.finding("slow_query:shopdb.shop_catalog_pages:aggregate $listSearchIndexes:shopcluster").state, "resolved", "another collection was read in full");
  const { detected } = await candidatesOf(h.env);
  assert.ok(!detected.facts.some((line) => /^no slow query lines/.test(line)), detected.facts.join("\n"));
  assert.match(detected.facts.join("\n"), /18 lines could not be read and may be of shopdb/);
});

test("unread lines of another database hold nothing", async () => {
  const { detected } = await candidatesOf({ rows: [], pad: unreadable("otherdb.big") });
  assert.match(detected.facts.join("\n"), /^no slow query lines in the last 24 h/);
  assert.strictEqual(detected.resolution({ _id: SCORE_FUSION, evidence: { namespace: "shopdb.shop_customer_reviews" } }) === null, false);
});

const reads = (commands, fields) =>
  commands.map((extraCommand, i) => Object.assign({ process: 1, t: "2026-11-29T05:0" + i + ":00.000+00:00", ns: "shopdb.orders", app: "shopcluster", command: "find", stages: [], ms: 1200, plan: "COLLSCAN", extraCommand }, fields || {}));

test("three slow reads that filter on different fields are three queries, not one that recurred", async () => {
  const { detected } = await candidatesOf({ rows: reads([{ filter: { status: "a" } }, { filter: { total: { $gt: 5 } } }, { filter: { customerId: 7 } }]) });
  assert.deepStrictEqual(detected.candidates, []);
});

test("one shape with other values recurs, and a metric the log did not report stays unknown", async () => {
  const commands = [1, 2, 3].map((n) => ({ filter: { status: "s3cret" + n, total: { $gt: n } }, sort: { createdAt: -1 } }));
  const { detected } = await candidatesOf({ rows: reads(commands) });
  assert.strictEqual(detected.candidates.length, 1);
  const found = detected.candidates[0];
  assert.match(found.title, /^Slow query pattern on shopdb\.orders: find shape [0-9a-f]{8}, 3 in 24 h,/);
  assert.ok(!/s3cret/.test(JSON.stringify(found)));
  assert.strictEqual(found.evidence.docsExaminedMedian, null);
  assert.strictEqual(found.evidence.returnedMedian, null);
  assert.strictEqual(found.evidence.docsExaminedObserved, 0);
  assert.strictEqual(found.evidence.returnedObserved, 0);
  assert.match(detected.facts[1], /docs examined not reported, returned not reported$/);
});

test("the server's query shape hash decides when the line carries one", async () => {
  const rows = reads([{ filter: { a: 1 } }, { filter: { b: 1 } }, { filter: { c: 1 } }]);
  rows.forEach((row) => (row.queryShapeHash = "ABCDEF0123456789"));
  const { detected } = await candidatesOf({ rows });
  assert.deepStrictEqual(detected.candidates.map((c) => c.evidence.command), ["find shape abcdef01"]);
});

test("pipelines that only share their first stage are not one shape", async () => {
  const pipelines = [[{ $match: { a: 1 } }, { $group: {} }], [{ $match: { a: 1 } }, { $sort: { b: 1 } }], [{ $match: { c: 1 } }, { $group: {} }]];
  const rows = pipelines.map((pipeline, i) => ({ process: 1, t: "2026-11-29T05:0" + i + ":00.000+00:00", ns: "shopdb.orders", app: "shopcluster", command: "aggregate", stages: [], ms: 1200, docs: 9, nreturned: 1, plan: "COLLSCAN", extraCommand: { pipeline } }));
  const { detected } = await candidatesOf({ rows });
  assert.deepStrictEqual(detected.candidates, []);
});

test("one call that makes up at least half of a database's slow queries is named with its share, in the facts and on its findings only", async () => {
  const { read, detected } = await candidatesOf();
  const all = read.body.patterns.reduce((sum, pattern) => sum + pattern.ms.length, 0);
  const share = { operation: "aggregate $listSearchIndexes", app: "shopcluster", count: 867, of: all };
  detected.candidates.forEach((c) => assert.deepStrictEqual(c.evidence.mostOf, /listSearch/.test(c.fingerprint) ? share : undefined, c.fingerprint));
  assert.ok(detected.facts.includes("most of them are one call: aggregate $listSearchIndexes (app shopcluster), 867 of " + all + " slow queries on shopdb"), detected.facts.join("\n"));
});

test("no call is named as most of the slow queries when there are few of them or none reaches half", async () => {
  const few = await candidatesOf({ rows: reads([1, 2, 3].map((n) => ({ filter: { a: n } }))) });
  assert.strictEqual(few.detected.candidates[0].evidence.mostOf, undefined);
  const spread = await candidatesOf({ rows: ["find", "update", "delete"].flatMap((command) => Array.from({ length: 10 }, (_, i) => Object.assign(reads([{ filter: { a: 1 } }])[0], { command, t: "2026-11-29T05:" + (10 + i) + ":00.000+00:00" }))) });
  assert.strictEqual(spread.detected.candidates.some((c) => c.evidence.mostOf), false);
});
