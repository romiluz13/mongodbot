"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { cpuAlert, gateHarness } = require("./incidentSupport");
const { HOUR, DAY, REVIEW, hashOf, shape, details, shapesHarness } = require("./shapeDigestSupport");

const orders = () => shape("a", "orders", 1000, 2, 5);
const carts = (overrides) => shape("b", "carts", 400, 30, 10, overrides);

// Reviews on the days before, so that the review of day 0 has that many to compare with.
async function usual(days, summaries, config) {
  const h = shapesHarness(config);
  for (let day = -days; day < 0; day++) await h.review(day, summaries || [orders()]);
  return h;
}

test("a query absent from the earlier days and first seen in the last 24 hours is one info finding that calls a deploy only possible", async () => {
  const h = await usual(5);
  h.env.details[hashOf("b")] = details(REVIEW - 15 * HOUR, "checkout-api");
  const tick = await h.review(0, [orders(), carts()]);
  assert.strictEqual(tick.cause, "no_change");
  const found = h.findings();
  assert.deepStrictEqual(found.map((finding) => [finding._id, finding.severity]), [["query_shapes:new:bbbbbbbbbbbbbbbb", "info"]]);
  assert.strictEqual(
    found[0].title,
    "New query on shop.carts: find shape bbbbbbbb from checkout-api, first seen 2026-12-25 15:45 UTC+2, 400 recorded runs, 44% of the working time Atlas lists for 24 h. It was on none of the 5 earlier days compared. It may be a deploy, or a job that runs rarely."
  );
  assert.deepStrictEqual(h.env.calls.filter((call) => call.operation === "getQueryShapeDetails"), [{ operation: "getQueryShapeDetails", groupId: "32b6e34b3d91647abb20e7b8", clusterName: "shopcluster", queryShapeHash: hashOf("b"), since: REVIEW - 7 * DAY }]);
});

const NEW_CARTS = "query_shapes:new:bbbbbbbbbbbbbbbb";
const HEAVY_CARTS = "query_shapes:heavier:bbbbbbbbbbbbbbbb";
const compareLine = (h) => h.facts().filter((line) => /earlier days/.test(line))[0];

async function idsAfter(h, summaries) {
  await h.review(0, summaries);
  return h.findings().map((finding) => finding._id);
}

test("trap: a query is not new when it ran on any earlier day kept, ran too rarely, or Atlas saw it before the last 24 hours", async () => {
  const seenOnce = shapesHarness();
  await seenOnce.review(-7, [orders(), carts({ execCount: 2 })]);
  for (let day = -6; day < 0; day++) await seenOnce.review(day, [orders()]);
  assert.deepStrictEqual(await idsAfter(seenOnce, [orders(), carts()]), [], "a weekly job");

  const rare = await usual(5);
  assert.deepStrictEqual(await idsAfter(rare, [orders(), carts({ execCount: 29 })]), [], "29 recorded runs");

  const older = await usual(5);
  older.env.details[hashOf("b")] = details(REVIEW - 25 * HOUR, "checkout-api");
  assert.deepStrictEqual(await idsAfter(older, [orders(), carts()]), [], "first seen 25 hours ago");
});

test("trap: a query of MongoDB's own programs, of a system database or of a database not watched is not new", async () => {
  const own = await usual(5);
  own.env.details[hashOf("b")] = details(REVIEW - HOUR, "MongoDB MCP Server", "MongoDB Automation Agent v13.1 (git: abc)");
  assert.deepStrictEqual(await idsAfter(own, [orders(), carts()]), []);
  const system = await usual(5);
  assert.deepStrictEqual(await idsAfter(system, [orders(), carts({ systemQuery: true }), shape("c", "x", 400, 1, 1, { namespace: "config.transactions" })]), []);
  const other = await usual(5, null, { databaseName: "shop" });
  assert.deepStrictEqual(await idsAfter(other, [orders(), carts({ namespace: "payroll.runs" })]), []);
});

test("a query that an own program ran first and the owner's program runs now is still told, with the owner's program", async () => {
  const h = await usual(5);
  h.env.details[hashOf("b")] = details(REVIEW - 2 * HOUR, "MongoDB MCP Server", "checkout-api");
  await h.review(0, [orders(), carts()]);
  assert.match(h.findings()[0].title, /^New query on shop\.carts: find shape bbbbbbbb from checkout-api, first seen/);
});

test("without an answer about the query, the finding says so and names no program and no time", async () => {
  const h = await usual(3);
  await h.review(0, [orders(), carts()]);
  assert.strictEqual(
    h.findings()[0].title,
    "New query on shop.carts: find shape bbbbbbbb, 400 recorded runs, 44% of the working time Atlas lists for 24 h. It was on none of the 3 earlier days compared. It may be a deploy, or a job that runs rarely. Atlas did not say who sent it or when it was first seen."
  );
});

test("trap: a full list of 100 shapes proves no absence, so a query is new only when Atlas dates it to the last 24 hours", async () => {
  const letters = "0123456789".split("");
  const hundred = [];
  letters.forEach((a) => letters.forEach((b) => hundred.push(shape("a", "c" + a + b, 100, 1, 1, { queryShapeHash: (a + b).repeat(32) }))));
  const undated = await usual(4, hundred);
  assert.deepStrictEqual(await idsAfter(undated, [orders(), carts()]), []);
  const dated = await usual(4, hundred);
  dated.env.details[hashOf("b")] = details(REVIEW - 3 * HOUR, "checkout-api");
  assert.deepStrictEqual(await idsAfter(dated, [orders(), carts()]), [NEW_CARTS]);
  assert.match(dated.findings()[0].title, / It was not among the 100 costliest on the 4 earlier days compared\. /);
});

test("trap: with fewer than three earlier days nothing is new, and the facts say it cannot compare", async () => {
  const h = await usual(2);
  assert.deepStrictEqual(await idsAfter(h, [orders(), carts()]), []);
  assert.strictEqual(compareLine(h), "Cannot compare queries with earlier days: 2 of the 3 days needed are kept.");
});

test("trap: nothing is compared across a change in how Atlas collects the statistics, or when it does not say how", async () => {
  const moved = await usual(5);
  moved.env.collected = { mode: "SAMPLED", sampleRate: 0.05 };
  assert.deepStrictEqual(await idsAfter(moved, [orders(), carts()]), []);
  assert.strictEqual(compareLine(moved), "Cannot compare queries with earlier days: Atlas changed how it collects the statistics, and 0 of the 3 days needed since are kept.");

  // There and back: the days before the change stay apart.
  const back = shapesHarness();
  for (let day = -6; day < 0; day++) {
    back.env.collected = day === -2 ? { mode: "RATE_LIMITED", rateLimitPerSecond: 100 } : { mode: "SAMPLED", sampleRate: 0.01 };
    await back.review(day, [orders()]);
  }
  assert.deepStrictEqual(await idsAfter(back, [orders(), carts()]), []);

  const silent = await usual(5);
  silent.env.collected = null;
  assert.deepStrictEqual(await idsAfter(silent, [orders(), carts()]), []);
  assert.strictEqual(compareLine(silent), "Cannot compare queries with earlier days: Atlas did not say how it collected the statistics.");
});

const restart = (at, overrides) => Object.assign({ id: "r1", eventTypeName: "CLUSTER_INSTANCE_RESTARTED", created: new Date(at).toISOString(), clusterName: "shopcluster" }, overrides || {});

test("trap: nothing is compared across a restart, and a restart that cannot be ruled out counts as one", async () => {
  const today = await usual(5);
  today.env.events = [restart(REVIEW - 3 * HOUR)];
  assert.deepStrictEqual(await idsAfter(today, [orders(), carts()]), []);
  assert.strictEqual(compareLine(today), "Cannot compare queries with earlier days: Atlas listed a server restart on 26 Dec, and 0 of the 3 full days needed since are kept.");

  const lately = await usual(5);
  lately.env.events = [restart(REVIEW - 3 * DAY)];
  assert.deepStrictEqual(await idsAfter(lately, [orders(), carts()]), []);

  const unread = await usual(5);
  unread.env.fail.listEvents = { ok: false, kind: "auth", status: 403 };
  assert.deepStrictEqual(await idsAfter(unread, [orders(), carts()]), []);
  assert.strictEqual(compareLine(unread), "Cannot compare queries with earlier days: Atlas events could not be read, so a restart cannot be ruled out.");
});

test("three full days after a restart are enough, and another cluster's restart changes nothing", async () => {
  const later = await usual(7);
  later.env.events = [restart(REVIEW - 4 * DAY)];
  assert.deepStrictEqual(await idsAfter(later, [orders(), carts()]), [NEW_CARTS]);
  assert.match(later.findings()[0].title, /none of the 3 earlier days compared/);
  const other = await usual(5);
  other.env.events = [restart(REVIEW - HOUR, { clusterName: "othercluster" })];
  assert.deepStrictEqual(await idsAfter(other, [orders(), carts()]), [NEW_CARTS]);
});

test("trap: an answer with no query in it is no day to compare with", async () => {
  const h = shapesHarness();
  for (let day = -3; day < 0; day++) await h.review(day, day === -2 ? [] : [orders()]);
  assert.deepStrictEqual(await idsAfter(h, [orders(), carts()]), []);
});

test("trap: the first review after the watched database changes calls nothing new", async () => {
  const h = await usual(5, [orders(), carts({ namespace: "payroll.runs" })], { databaseName: "shop" });
  h.deps.config.databaseName = "payroll";
  assert.deepStrictEqual(await idsAfter(h, [orders(), carts({ namespace: "payroll.runs" })]), []);
});

// carts as on every earlier day (30 documents and 10 ms a run), and today with other numbers per run.
const usualCarts = () => usual(5, [orders(), carts()]);
const cartsNow = (runs, docs, ms) => shape("b", "carts", runs, docs, ms);

test("a query that examines at least three times the documents per run, and takes a large share of the work, is one warning with both numbers", async () => {
  const h = await usualCarts();
  h.env.details[hashOf("b")] = details(REVIEW - 6 * DAY, "checkout-api");
  const tick = await h.review(0, [orders(), cartsNow(400, 5200, 120)]);
  assert.deepStrictEqual(h.findings().map((finding) => [finding._id, finding.severity]), [[HEAVY_CARTS, "warn"]]);
  assert.strictEqual(
    h.findings()[0].title,
    "Heavier query on shop.carts: find shape bbbbbbbb from checkout-api examined 5200 documents per run, 30 before, and took 120 ms of working time per run, 10 before (24 h to 26 Dec, against the median of 5 earlier days). It was 91% of the working time Atlas lists for 24 h. A deploy, a lost index or more data can each look like this."
  );
  assert.strictEqual(tick.cause, "wake");
  assert.deepStrictEqual(h.findings()[0].evidence, {
    namespace: "shop.carts", command: "find", queryShapeHash: hashOf("b"), application: "checkout-api", recordedRuns: 400, docsPerRun: 5200, workingMsPerRun: 120, sharePercent: 91,
    docsPerRunBefore: 30, workingMsPerRunBefore: 10, comparedDays: 5, collected: "SAMPLED 0.01 ", inDigestsSince: "2026-12-21T04:45:00.000Z",
  });
});

test("the digest keeps eight days and nothing of what the queries ask for", async () => {
  const h = await usual(12, [orders(), carts({ queryShape: '{"filter":{"card":{"$eq":"?string"}}}' })]);
  const kept = h.collections.gateState.docs.filter((doc) => /^shapes:/.test(doc._id));
  assert.strictEqual(kept.length, 1);
  assert.deepStrictEqual([kept[0].days.length, kept[0].days[0].date], [8, "2026-12-18"]);
  assert.doesNotMatch(JSON.stringify(kept), /card|\?string/);
});

test("a heavier query is info when its share of the work is small or the work itself is little", async () => {
  const busy = shape("c", "stock", 1000, 2, 5000);
  const small = await usual(5, [busy, carts()]);
  await small.review(0, [busy, cartsNow(400, 5200, 200)]);
  assert.deepStrictEqual(small.findings().map((finding) => [finding._id, finding.severity]), [[HEAVY_CARTS, "info"]]);
  // 40 runs of 14 ms at a rate of 1 in 100 stand for 56 s in a day.
  const little = await usualCarts();
  await little.review(0, [cartsNow(40, 5200, 14)]);
  assert.deepStrictEqual(little.findings().map((finding) => [finding._id, finding.severity]), [[HEAVY_CARTS, "info"]]);
});

test("trap: more runs, less than three times the work, a rise within the noise or too few runs is not heavier", async () => {
  const cases = {
    "ten times the traffic": cartsNow(4000, 30, 10),
    "under three times": cartsNow(400, 89, 29),
    "too few runs": cartsNow(29, 5200, 120),
  };
  for (const name of Object.keys(cases)) {
    const h = await usualCarts();
    assert.deepStrictEqual(await idsAfter(h, [orders(), cases[name]]), [], name);
  }
  // Whole milliseconds a run: 0 can have been 0.9, so 2 is not yet three times.
  const quick = await usual(5, [orders(), cartsNow(400, 1, 0)]);
  assert.deepStrictEqual(await idsAfter(quick, [orders(), cartsNow(400, 9, 2)]), [], "within the noise");
});

test("trap: a query that ran often enough on only two earlier days has no usual work to compare with", async () => {
  const h = shapesHarness();
  for (let day = -5; day < 0; day++) await h.review(day, [orders(), carts(day < -2 ? { execCount: 12, docsExamined: 12, totalWorkingMillis: 12 } : {})]);
  assert.deepStrictEqual(await idsAfter(h, [orders(), cartsNow(400, 5200, 120)]), []);
});

test("trap: one odd earlier day does not hide or make a heavier query", async () => {
  const odd = (day) => (day === -3 ? cartsNow(400, 9000, 300) : carts());
  const hidden = shapesHarness();
  for (let day = -5; day < 0; day++) await hidden.review(day, [orders(), odd(day)]);
  assert.deepStrictEqual((await idsAfter(hidden, [orders(), cartsNow(400, 5200, 120)])).filter((id) => id === HEAVY_CARTS), [HEAVY_CARTS]);
  const made = shapesHarness();
  for (let day = -5; day < 0; day++) await made.review(day, [orders(), day === -3 ? cartsNow(400, 1, 0) : carts()]);
  assert.deepStrictEqual(await idsAfter(made, [orders(), carts()]), []);
});

test("trap: a heavier query only MongoDB's own programs send is not told, nor one compared across a restart", async () => {
  const own = await usualCarts();
  own.env.details[hashOf("b")] = details(REVIEW - 6 * DAY, "MongoDB MCP Server");
  assert.deepStrictEqual(await idsAfter(own, [orders(), cartsNow(400, 5200, 120)]), []);
  const restarted = await usualCarts();
  restarted.env.events = [restart(REVIEW - HOUR)];
  assert.deepStrictEqual(await idsAfter(restarted, [orders(), cartsNow(400, 5200, 120)]), []);
});

test("trap: an answer that leaves out the documents or the hash of a query breaks nothing and claims nothing of them", async () => {
  const bare = (ms) => shape("b", "carts", 400, 0, ms, { docsExamined: undefined });
  const h = await usual(5, [orders(), bare(10)]);
  await h.review(0, [orders(), bare(120), shape("c", "x", 400, 1, 1, { queryShapeHash: undefined })]);
  assert.deepStrictEqual(h.findings().map((finding) => finding._id), [HEAVY_CARTS]);
  assert.match(h.findings()[0].title, /shape bbbbbbbb took 120 ms of working time per run, 10 before \(24 h/);
  await h.review(1, [orders(), bare(10)]);
  assert.match(h.findings()[0].resolution.observed, /\(now 10 ms per run\)$/);
});

test("the facts count what is new, what is heavier and what was not looked up", async () => {
  const h = await usualCarts();
  await h.review(0, [orders(), carts()]);
  assert.strictEqual(compareLine(h), "Against 5 earlier days: no new query found and none much heavier.");
  const many = await usualCarts();
  const added = "cdef0123".split("").map((letter) => shape(letter, "c" + letter, 100, 1, 1));
  await many.review(0, [orders(), cartsNow(400, 5200, 120)].concat(added));
  assert.strictEqual(many.findings().length, 6);
  assert.strictEqual(compareLine(many), "Against 5 earlier days: 5 new queries, 1 much heavier, 3 more not looked at one by one. See the findings.");
});

const heavyCarts = () => [orders(), cartsNow(400, 5200, 120)];

test("a new query is told in one brief, and later briefs say nothing of it, neither as open nor as resolved", async () => {
  const h = await usual(5);
  h.env.details[hashOf("b")] = details(REVIEW - 15 * HOUR, "checkout-api");
  await h.review(0, [orders(), carts()]);
  assert.match(await h.brief(0), /\nNew: New query on shop\.carts: find shape bbbbbbbb from checkout-api, /);
  await h.review(1, [orders(), carts()]);
  assert.doesNotMatch(await h.brief(1), /shop\.carts/);
  assert.deepStrictEqual(h.findings().map((finding) => [finding.state, finding.toldCount]), [["resolved", 1]]);
  assert.strictEqual(h.calls.length, 0);
  assert.deepStrictEqual(h.collections.pingRecord.docs, [], "the end of news is no recovery the owner's habits are learned from");
});

test("trap: a review that runs again on the same day compares with the earlier days, not with itself, and keeps one digest a day", async () => {
  const h = await usual(5);
  await h.review(0, [orders(), carts()]);
  assert.deepStrictEqual(await idsAfter(h, [orders(), carts()]), [NEW_CARTS]);
  assert.strictEqual(compareLine(h), "Against 5 earlier days: 1 new query, 0 much heavier. See the findings.");
  assert.strictEqual(h.collections.gateState.docs.find((doc) => /^shapes:/.test(doc._id)).days.length, 6);
});

test("of several restarts the latest decides, in whatever order Atlas lists them", async () => {
  const h = await usualCarts();
  h.env.events = [restart(REVIEW - 3 * DAY), restart(REVIEW - HOUR)];
  assert.deepStrictEqual(await idsAfter(h, [orders(), cartsNow(400, 5200, 120)]), []);
  assert.strictEqual(compareLine(h), "Cannot compare queries with earlier days: Atlas listed a server restart on 26 Dec, and 0 of the 3 full days needed since are kept.");
});

test("trap: a full page of events may hide a restart, so nothing is compared", async () => {
  const h = await usual(5);
  h.env.events = Array.from({ length: 500 }, () => restart(REVIEW - 3 * DAY));
  assert.deepStrictEqual(await idsAfter(h, [orders(), carts()]), []);
  assert.match(compareLine(h), /^Cannot compare queries with earlier days: Atlas events could not be read/);
});

test("trap: a new query found when no brief could tell it stays open until one does", async () => {
  const h = await usual(5);
  await h.review(0, [orders(), carts()]);
  await h.review(1, [orders(), carts()]);
  assert.match(await h.brief(1), /New query on shop\.carts/);
  await h.review(2, [orders(), carts()]);
  assert.doesNotMatch(await h.brief(2), /shop\.carts/);
});

test("a heavier query starts one run, not one a day, and is resolved when its work is back", async () => {
  const h = await usualCarts();
  await h.review(0, heavyCarts());
  await h.review(1, heavyCarts());
  assert.strictEqual(h.calls.length, 1);
  assert.strictEqual(h.findings()[0].state, "open");
  await h.brief(1);
  await h.review(2, [orders(), carts()]);
  assert.match(await h.brief(2), /Resolved since yesterday: Heavier query on shop\.carts.*: no longer three times heavier than before it was found \(now 30 documents and 10 ms per run\)/);
});

test("trap: a heavier query that stays heavy is never called better, even once the heavy days are the usual ones", async () => {
  const h = await usualCarts();
  for (let day = 0; day < 12; day++) await h.review(day, heavyCarts());
  assert.deepStrictEqual(h.findings().map((finding) => [finding._id, finding.state]), [[HEAVY_CARTS, "open"]]);
  assert.strictEqual(h.calls.length, 1);
  await h.review(12, [orders(), carts()]);
  assert.deepStrictEqual(h.findings()[0].resolution, { observed: "no longer three times heavier than before it was found (now 30 documents and 10 ms per run)" });
});

test("trap: a query that is as heavy as before is not resolved because five costlier ones were found", async () => {
  const letters = "cdef0".split("");
  const others = (docs, ms) => letters.map((letter) => shape(letter, "c" + letter, 400, docs, ms));
  const h = await usual(5, [orders(), carts()].concat(others(30, 10)));
  await h.review(0, heavyCarts().concat(others(30, 10)));
  await h.review(1, heavyCarts().concat(others(9000, 900)));
  assert.strictEqual(h.collections.findings.docs.find((finding) => finding._id === HEAVY_CARTS).state, "open");
});

test("trap: after a change in how Atlas collects the statistics a heavier query is closed without being called better, and only once three days compare", async () => {
  const h = await usualCarts();
  await h.review(0, heavyCarts());
  h.env.collected = { mode: "SAMPLED", sampleRate: 0.05 };
  for (let day = 1; day < 4; day++) await h.review(day, [orders(), carts()]);
  assert.strictEqual(h.findings()[0].state, "open");
  await h.review(4, [orders(), carts()]);
  assert.deepStrictEqual(h.findings()[0].resolution, { observed: "closed without a verdict, because Atlas changed how it collects the statistics (now 30 documents and 10 ms per run)", subjectGone: true });
});

test("trap: a load that stays heavy across a change in how Atlas collects the statistics is closed with its numbers, not called better", async () => {
  const h = await usualCarts();
  await h.review(0, heavyCarts());
  h.env.collected = { mode: "SAMPLED", sampleRate: 0.05 };
  for (let day = 1; day < 5; day++) await h.review(day, heavyCarts());
  assert.deepStrictEqual(h.findings()[0].resolution, { observed: "closed without a verdict, because Atlas changed how it collects the statistics (now 5200 documents and 120 ms per run)", subjectGone: true });
});

test("trap: a load that rose in two steps is judged by the numbers from before the first", async () => {
  const h = shapesHarness();
  const by = (docs) => [orders(), cartsNow(400, docs, 10)];
  for (let day = -3; day < 0; day++) await h.review(day, by(30));
  for (const [day, docs] of [[0, 100], [1, 100], [2, 100], [3, 5200], [4, 5200], [5, 250]]) await h.review(day, by(docs));
  assert.strictEqual(h.findings()[0].state, "open");
  assert.match(h.findings()[0].title, / examined 250 documents per run, 30 before \(24 h to 31 Dec, against the median of 3 earlier days\)/);
  await h.review(6, by(80));
  assert.deepStrictEqual(h.findings()[0].resolution, { observed: "no longer three times heavier than before it was found (now 80 documents and 10 ms per run)" });
});

test("an open heavier query keeps the day its numbers are from", async () => {
  const h = await usualCarts();
  await h.review(0, heavyCarts());
  await h.review(1, [orders(), cartsNow(400, 100, 10)]);
  assert.match(h.findings()[0].title, / examined 100 documents per run, 30 before \(24 h to 27 Dec, /);
  await h.review(2, [orders()]);
  assert.match(h.findings()[0].title, / examined 100 documents per run, 30 before \(24 h to 27 Dec, /);
});

test("trap: a query last sent by an application that gives no name is not taken for MongoDB's own", async () => {
  const h = await usual(5);
  h.env.details[hashOf("b")] = { firstSeen: { applicationName: "MongoDB MCP Server", driverName: "nodejs", timestamp: REVIEW - 4 * HOUR }, lastSeen: { applicationName: "unknown", driverName: "nodejs", timestamp: REVIEW - HOUR } };
  assert.deepStrictEqual(await idsAfter(h, [orders(), carts()]), [NEW_CARTS]);
});

test("trap: a heavier query that pauses, or a day that cannot be compared, resolves nothing", async () => {
  const paused = await usualCarts();
  await paused.review(0, heavyCarts());
  await paused.review(1, [orders()]);
  assert.strictEqual(paused.findings()[0].state, "open");
  const blind = await usualCarts();
  await blind.review(0, heavyCarts());
  blind.env.fail.listEvents = { ok: false, kind: "network" };
  await blind.review(1, [orders(), carts()]);
  assert.strictEqual(blind.findings()[0].state, "open");
});

test("a heavier query that hardly ran for more than a week is closed for that reason", async () => {
  const h = await usualCarts();
  await h.review(0, heavyCarts());
  for (let day = 1; day <= 9; day++) await h.review(day, [orders()]);
  assert.deepStrictEqual(h.findings()[0].resolution, { observed: "Atlas has listed fewer than 30 recorded runs a day of it since 27 Dec 2026" });
});

// What a run is told when an alert opens `opened` hours after the review of day 0, read `later` hours after that review.
async function incidentAfter(h, opened, later, events) {
  const at = REVIEW + later * HOUR;
  const gate = gateHarness({ at: at - HOUR, events: events || [] });
  gate.collections.gateState.docs.push(...h.collections.gateState.docs.filter((doc) => /^shapes:/.test(doc._id)));
  await gate.tick();
  gate.clock.t = at;
  return gate.open(cpuAlert("a1", REVIEW + opened * HOUR));
}

async function reviewed(summaries) {
  const h = await usualCarts();
  h.env.details[hashOf("c")] = details(REVIEW - 15 * HOUR, "checkout-api");
  await h.review(0, summaries);
  return h;
}
const stock = () => shape("c", "stock", 400, 30, 10);

test("a new and a heavier query stand among the changes before an alert, each with its own time", async () => {
  const h = await reviewed([orders(), cartsNow(400, 5200, 120), stock()]);
  const incident = await incidentAfter(h, 1.25, 1.5);
  assert.deepStrictEqual(incident.changes, [
    "25 Dec 15:45 new query first seen: find shape cccccccc on shop.stock from checkout-api (16 h 15 min before the alert opened).",
    "06:45 daily review found a heavier query: find shape bbbbbbbb on shop.carts examined 5200 documents per run, 30 before, and took 120 ms of working time per run, 10 before (1 h 15 min before the alert opened).",
  ]);
  assert.deepStrictEqual(incident.unread, ["New or heavier queries since 26 Dec 06:45: not compared before the next daily review."]);
});

test("trap: a query first seen, or found heavier, after the alert opened is not listed", async () => {
  const h = await reviewed([orders(), cartsNow(400, 5200, 120), stock()]);
  const incident = await incidentAfter(h, -16, 1);
  assert.deepStrictEqual(incident.changes, []);
  assert.deepStrictEqual(incident.unread, [], "the review came after the alert opened, so it covers the time before");
});

test("trap: a review that could not compare, or is more than a day old, is said to be unread, never that nothing changed", async () => {
  const blind = await usualCarts();
  blind.env.events = [restart(REVIEW - HOUR)];
  await blind.review(0, [orders(), carts(), stock()]);
  const incident = await incidentAfter(blind, 1, 2);
  assert.deepStrictEqual([incident.changes, incident.unread], [[], ["New or heavier queries: not compared (Atlas listed a server restart on 26 Dec, and 0 of the 3 full days needed since are kept)."]]);
  const old = await incidentAfter(await reviewed([orders(), carts(), stock()]), 40, 41);
  assert.deepStrictEqual([old.changes, old.unread], [[], ["New or heavier queries since 26 Dec 06:45: not compared before the next daily review."]]);
});

test("a storm of events does not push the new query out, and is still counted by itself", async () => {
  const events = [];
  for (let i = 1; i <= 30; i++) events.push({ id: "e" + i, eventTypeName: "CLUSTER_UPDATE_STARTED", clusterName: "shopcluster", created: new Date(REVIEW + HOUR - i * 60000).toISOString() });
  const incident = await incidentAfter(await reviewed([orders(), carts(), stock()]), 1, 2, events);
  assert.strictEqual(incident.changes.length, 8);
  assert.match(incident.changes[0], /^25 Dec 15:45 new query first seen/);
  assert.strictEqual(incident.changes[1], "And 24 earlier in the 6 hours before, not listed here.");
});

test("trap: a query that any kept digest already holds is not new, whatever a restart did to its first-seen time", async () => {
  const h = shapesHarness();
  for (let day = -7; day < 0; day++) await h.review(day, day === -7 ? [orders(), carts()] : [orders()]);
  h.env.events = [restart(REVIEW - 4 * DAY - HOUR)];
  h.env.details[hashOf("b")] = details(REVIEW - 4 * HOUR, "weekly-report");
  assert.deepStrictEqual(await idsAfter(h, [orders(), carts()]), []);
});

test("a query that had only begun at the review before is found once it has run enough", async () => {
  const h = await usual(5);
  h.env.details[hashOf("b")] = details(REVIEW - 26 * HOUR, "checkout-api");
  h.collections.gateState.docs.find((doc) => /^shapes:/.test(doc._id)).days.slice(-1)[0].shapes.push({ hash: hashOf("b"), namespace: "shop.carts", command: "find", runs: 20, docsPerRun: 30, msPerRun: 10, firstSeen: new Date(REVIEW - 26 * HOUR) });
  assert.deepStrictEqual(await idsAfter(h, [orders(), carts()]), [NEW_CARTS]);
  assert.match(h.findings()[0].title, /It was on none of the 4 earlier days compared, apart from a start with fewer than 30 recorded runs\. It may be a deploy/);
});

test("trap: a query that ran enough at the review before was that review's news, not today's", async () => {
  const h = await usual(5);
  h.env.details[hashOf("b")] = details(REVIEW - 26 * HOUR, "checkout-api");
  h.collections.gateState.docs.find((doc) => /^shapes:/.test(doc._id)).days.slice(-1)[0].shapes.push({ hash: hashOf("b"), namespace: "shop.carts", command: "find", runs: 30, docsPerRun: 30, msPerRun: 10, firstSeen: new Date(REVIEW - 26 * HOUR) });
  assert.deepStrictEqual(await idsAfter(h, [orders(), carts()]), []);
});

test("trap: an old query that ran little on the day before is not new", async () => {
  const h = await usual(5);
  h.env.details[hashOf("b")] = details(REVIEW - 6 * DAY, "checkout-api");
  h.collections.gateState.docs.find((doc) => /^shapes:/.test(doc._id)).days.slice(-1)[0].shapes.push({ hash: hashOf("b"), namespace: "shop.carts", command: "find", runs: 20, docsPerRun: 30, msPerRun: 10, firstSeen: new Date(REVIEW - 26 * HOUR) });
  assert.deepStrictEqual(await idsAfter(h, [orders(), carts()]), []);
});

test("trap: a query Atlas marks as MongoDB's own, with neither a program nor a driver, is not new; one with only a driver is", async () => {
  const seen = (driverName) => ({ applicationName: "unknown", driverName, timestamp: REVIEW - 4 * HOUR });
  const internal = await usual(5);
  internal.env.details[hashOf("b")] = { firstSeen: seen("unknown"), lastSeen: seen("unknown") };
  assert.deepStrictEqual(await idsAfter(internal, [orders(), carts()]), []);
  const unnamed = await usual(5);
  unnamed.env.details[hashOf("b")] = { firstSeen: seen("nodejs"), lastSeen: seen("nodejs") };
  assert.deepStrictEqual(await idsAfter(unnamed, [orders(), carts()]), [NEW_CARTS]);
  assert.match(unnamed.findings()[0].title, /Atlas did not say who sent it\.$/);
});

test("trap: a new query is told once even when the next reviews cannot read the statistics", async () => {
  const h = await usual(5);
  await h.review(0, [orders(), carts()]);
  assert.match(await h.brief(0), /New query on shop\.carts/);
  h.env.fail.getQueryShapeSummaries = { ok: false, kind: "network" };
  for (const day of [1, 2, 3]) {
    await h.review(day, [orders(), carts()]);
    assert.doesNotMatch(await h.brief(day), /shop\.carts|told you about/);
  }
});

test("trap: a job that comes back after its digests are gone is not told as new a second time", async () => {
  const h = await usual(5);
  await h.review(0, [orders(), carts()]);
  await h.brief(0);
  for (let day = 1; day < 14; day++) await h.review(day, [orders()]);
  await h.review(14, [orders(), carts()]);
  assert.doesNotMatch(await h.brief(14), /shop\.carts/);
});

test("trap: when no listed query took any working time, the share is not a broken number", async () => {
  const idle = shape("a", "orders", 1000, 2, 0);
  const h = await usual(5, [idle]);
  await h.review(0, [idle, shape("b", "carts", 400, 30, 0)]);
  assert.match(h.findings()[0].title, /, under 1% of the working time/);
});

test("trap: every event by which Atlas names a restart stops the comparison", async () => {
  for (const eventTypeName of ["CLUSTER_INSTANCE_RESTARTED", "CLUSTER_INSTANCE_STOP_START", "CLUSTER_INSTANCE_REPLACED", "CLUSTER_MONGODB_VERSION_UPDATED", "OS_MAINTENANCE_RESTART", "PROCESS_RESTART_REQUESTED", "AUTO_HEALING_REQUESTED_CRITICAL_INSTANCE_POWER_CYCLE"]) {
    const h = await usual(5);
    h.env.events = [restart(REVIEW - HOUR, { eventTypeName })];
    assert.deepStrictEqual(await idsAfter(h, [orders(), carts()]), [], eventTypeName);
  }
});
