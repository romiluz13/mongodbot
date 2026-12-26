"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { checkFollowUps, readFollowUps, markFollowUpsTold } = require("./followUps");
const { normalizeConfig } = require("./gateCore");
const { fakeCollection } = require("./testSupport");
const { AT, slowLogReader } = require("./slowQuerySupport");
const { GROUP_ID } = require("./eventsSupport");

const HOUR = 60 * 60 * 1000;
const BUILT = AT - 24 * HOUR;
const CONFIG = normalizeConfig({ groupId: GROUP_ID, clusterName: "shopcluster", databaseName: "shopdb", quietHours: null });

const card = (fields) => Object.assign({
  _id: "w-1", tool: "create-index", status: "executed", decidedAt: new Date(BUILT),
  arguments: { database: "shopdb", collection: "orders", definition: [{ type: "classic", keys: { customerId: 1, createdAt: -1 } }] },
}, fields);

// count slow finds on one field, spread over the 20 hours before "end".
const slow = (count, end, extra) => Array.from({ length: count }, (_, i) => Object.assign({
  process: 1, t: new Date(end - HOUR - (i * 19 * HOUR) / count).toISOString(), ns: "shopdb.orders", app: "shop", command: "find", stages: [], ms: 900, docs: 50000, returned: 3, plan: "COLLSCAN", extraCommand: { filter: { customerId: i } },
}, extra));

const HASH = { a: "A".repeat(64), b: "B".repeat(64) };
// The filter of a real 9.0.9 $queryStats shape, with the totals the 2025-03-12 summaries carry.
const stat = (runs, docsPerRun, msPerRun, extra) => Object.assign({
  namespace: "shopdb.orders", command: "find", execCount: runs, docsExamined: runs * docsPerRun, totalWorkingMillis: runs * msPerRun, queryShapeHash: HASH.a,
  queryShape: '{"cmdNs":{"db":"shopdb","coll":"orders"},"command":"find","filter":{"$and":[{"customerId":{"$eq":"?string"}},{"status":{"$in":"?array<?string>"}}]},"sort":{"createdAt":-1}}',
}, extra);
const EQ = { $eq: "?string" };
const shapeText = (filter, sort) => JSON.stringify(Object.assign({ cmdNs: { db: "shopdb", coll: "orders" }, command: "find", filter }, sort ? { sort } : {}));
const SAMPLED = { mode: "SAMPLED", sampleRate: 0.05 };
const NO_STATISTICS = { before: [], after: [] };

// Answers as Atlas documents it: one window, cut to the namespaces and at most ten hashes asked for.
function statisticsReader(env, calls) {
  return async (params) => {
    calls.push(params);
    if (params.queryShapeHashes && params.queryShapeHashes.length > 10) return { ok: false, kind: "http_error", status: 400 };
    const side = params.since === BUILT ? "after" : "before";
    const given = env.statistics[side];
    if (!Array.isArray(given)) return given;
    const kept = given.filter((row) => params.namespaces.includes(row.namespace) && (!params.queryShapeHashes || params.queryShapeHashes.includes(row.queryShapeHash)));
    const modes = env.statistics.modes || [SAMPLED, SAMPLED];
    return { ok: true, body: { queryStatsCollection: modes[side === "before" ? 0 : 1], summaries: kept } };
  };
}

// Answers as Atlas does: the events of the types asked for, from minDate on. There is no end date to ask for here.
function eventsReader(env) {
  return async (params) => {
    if (!Array.isArray(env.events)) return env.events;
    return { ok: true, body: { results: env.events.filter((event) => params.eventType.includes(event.eventTypeName) && event.created >= params.minDate) } };
  };
}

function harness({ rows = [], cards = [card()], config = CONFIG, failure, localRunner = true, statistics = NO_STATISTICS, events = [] } = {}) {
  const collections = { writeApprovals: fakeCollection("write_approvals"), followUps: fakeCollection("follow_ups"), gateState: fakeCollection("gateState") };
  collections.writeApprovals.docs.push(...cards);
  const env = { rows, failure, statistics, events };
  const reader = slowLogReader(env);
  const asked = [];
  reader.getQueryShapeSummaries = statisticsReader(env, asked);
  reader.listEvents = eventsReader(env);
  return {
    collections, env, reader, asked,
    check: (at) => checkFollowUps({ collections, reader, localRunner }, config, at),
    row: () => collections.followUps.docs[0],
    facts: () => (collections.gateState.docs.find((doc) => doc._id === "facts:follow_ups") || {}).lines,
  };
}

async function outcome(rows, options) {
  const h = harness(Object.assign({ rows }, options));
  await h.check(BUILT + 20 * 60000);
  await h.check(BUILT + 24 * HOUR);
  return h;
}

test("an index the owner approved is measured before and after, and the result is told once", async () => {
  const h = harness({ rows: slow(40, BUILT).concat(slow(2, AT, { docs: 3 })) });
  await h.check(BUILT + 20 * 60000);
  assert.strictEqual(h.row().status, "waiting");
  assert.deepStrictEqual(h.row().before, { count: 40, medianMs: 900, docsMedian: 50000 });
  assert.deepStrictEqual(await readFollowUps(h.collections), []);
  assert.match(h.facts()[0], /^shopdb\.orders \{customerId: 1, createdAt: -1\}: result due .*; 40 slow queries in the 24 h before$/);
  await h.check(BUILT + 23 * HOUR);
  assert.strictEqual(h.row().status, "waiting");
  await h.check(BUILT + 24 * HOUR);
  const [told] = await readFollowUps(h.collections);
  assert.strictEqual(
    told.text,
    "Index follow-up, shopdb.orders {customerId: 1, createdAt: -1}: inconclusive. Atlas returned no statistics of a query on customerId for the 24 h before. The weaker check: slow queries on customerId went from 40 in the 24 h before to 2 in the 24 h after, median documents examined 50000 to 3. That fits the index helping; less traffic would look the same (Atlas slow query log, sampled)."
  );
  assert.strictEqual(h.facts()[0], "shopdb.orders {customerId: 1, createdAt: -1}: inconclusive; 40 slow queries in the 24 h before, 2 in the 24 h after");
  await markFollowUpsTold(h.collections, [told.id], AT);
  assert.deepStrictEqual(await readFollowUps(h.collections), []);
});

test("more, similar and too few slow queries are each said as they are", async () => {
  assert.match((await outcome(slow(10, BUILT).concat(slow(30, AT)))).row().text, /went from 10 .* to 30 .*That shows no benefit, but more traffic would look the same\. Ask me to look into it/);
  assert.match((await outcome(slow(20, BUILT).concat(slow(18, AT)))).row().text, /went from 20 .* to 18 .*No clear change yet\. Ask me to check whether the query uses the index/);
  assert.match((await outcome(slow(2, BUILT))).row().text, /only 2 slow queries on customerId in the 24 h before, too few to compare/);
});

test("only queries that use the index's first field count, inside a condition or in a sort", async () => {
  const other = slow(30, BUILT, { extraCommand: { filter: { status: "a", customerIdOld: 1 } } });
  const nested = slow(6, BUILT, { extraCommand: { filter: { $or: [{ customerId: 1 }, { status: "a" }] } } });
  const sorted = slow(4, BUILT, { extraCommand: { filter: {}, sort: { customerId: 1 } } });
  assert.strictEqual((await outcome(other.concat(nested, sorted))).row().before.count, 10);
});

test("a second approved change to the collection inside the day is named", async () => {
  const h = await outcome(slow(40, BUILT), { cards: [card(), card({ _id: "w-2", tool: "drop-index", decidedAt: new Date(BUILT + HOUR), arguments: { database: "shopdb", collection: "orders", indexName: "old_1" } })] });
  assert.match(h.row().text, /Another approved change to this collection ran in that time\./);
});

test("nothing is followed that cannot be measured or was not just built", async () => {
  const cases = {
    "another database": { cards: [card({ arguments: Object.assign({}, card().arguments, { database: "other" }) })] },
    "a search index": { cards: [card({ arguments: { database: "shopdb", collection: "orders", definition: [{ type: "search" }] } })] },
    "a card that failed": { cards: [card({ status: "failed" })] },
    "a card finished long ago": { cards: [card({ decidedAt: new Date(BUILT - 96 * HOUR) })] },
    "no local runner": { localRunner: false },
    "no database configured": { config: normalizeConfig({ groupId: GROUP_ID, clusterName: "shopcluster" }) },
  };
  for (const name of Object.keys(cases)) {
    const h = harness(cases[name]);
    await h.check(BUILT + 20 * 60000);
    assert.deepStrictEqual(h.collections.followUps.docs, [], name);
    assert.deepStrictEqual(h.reader.calls, [], name);
  }
});

test("a failed read is tried again, a repeated check adds nothing, and a result that never comes says so", async () => {
  const h = harness({ rows: slow(40, BUILT) });
  h.env.failure = () => ({ ok: false, kind: "http_error", status: 500 });
  await h.check(BUILT + 20 * 60000);
  assert.deepStrictEqual(h.collections.followUps.docs, []);
  h.env.failure = null;
  await h.check(BUILT + 50 * 60000);
  await h.check(BUILT + 50 * 60000);
  assert.strictEqual(h.collections.followUps.docs.length, 1);
  assert.strictEqual(h.row().before.count, 40);
  h.env.failure = () => ({ ok: false, kind: "http_error", status: 500 });
  await h.check(BUILT + 25 * HOUR);
  assert.strictEqual(h.row().status, "waiting");
  await h.check(BUILT + 49 * HOUR);
  assert.match(h.row().text, /I could not read the slow query log for the 24 h after/);
  assert.strictEqual(h.row().status, "done");
});

test("an approved index that could not be measured in time is told, not dropped", async () => {
  const h = harness({ rows: slow(40, BUILT) });
  await h.check(BUILT + 7 * HOUR);
  await h.check(BUILT + 8 * HOUR);
  const told = await readFollowUps(h.collections);
  assert.deepStrictEqual(told.map((row) => row.text), ["Index follow-up, shopdb.orders {customerId: 1, createdAt: -1}: I could not read the slow query log within 6 h of building it, so I cannot say whether it helped."]);
  assert.deepStrictEqual(h.reader.calls, []);
  assert.strictEqual(h.facts()[0], "shopdb.orders {customerId: 1, createdAt: -1}: the log before could not be read, no comparison");
});

test("one check reads the log for at most two indexes, new and due together", async () => {
  const later = BUILT + 24 * HOUR;
  const h = harness({ cards: [card()] });
  await h.check(BUILT + 20 * 60000);
  ["a", "b"].forEach((name) => h.collections.writeApprovals.docs.push(card({ _id: "w-" + name, decidedAt: new Date(later) })));
  await h.check(later + 60000);
  assert.strictEqual(h.row().status, "waiting");
  await h.check(later + 120000);
  assert.strictEqual(h.row().status, "done");
});

test("a log answer cut at its limit is not compared", async () => {
  const h = harness({ rows: slow(40, BUILT) });
  h.env.pad = () => Array.from({ length: 20000 }, () => ({ line: "x", namespace: "other.x" }));
  await h.check(BUILT + 20 * 60000);
  h.env.pad = null;
  await h.check(BUILT + 24 * HOUR);
  assert.match(h.row().text, /Atlas did not return the whole slow query log, so I cannot compare/);
});

const scored = async (before, after, options) => (await outcome([], Object.assign({ statistics: Object.assign({ before, after }, (options || {}).modes ? { modes: options.modes } : {}) }, options))).row();

test("an index is scored on the work per run of the same query, a day before and a day after, and fewer runs do not count as a gain", async () => {
  const h = await outcome(slow(40, BUILT), { statistics: { before: [stat(400, 50000, 900)], after: [stat(35, 3, 2)] } });
  assert.strictEqual(h.row().outcome, "less");
  assert.strictEqual(
    h.row().text,
    "Index follow-up, shopdb.orders {customerId: 1, createdAt: -1}: the find on customerId that read the most examined 3 documents per run in the 24 h after, 50000 before, and worked 2 ms per run, 900 before (400 runs before, 35 after). That fits the index helping; other changes that day would look the same (Atlas query statistics, not every run is recorded)."
  );
  assert.strictEqual(h.facts()[0], "shopdb.orders {customerId: 1, createdAt: -1}: no proof of cause; its main query went from 50000 to 3 documents examined per run, 900 to 2 ms working");
  assert.deepStrictEqual(h.asked, [
    { groupId: GROUP_ID, clusterName: "shopcluster", since: BUILT - 24 * HOUR, until: BUILT, nSummaries: 100, namespaces: ["shopdb.orders"], queryShapeHashes: undefined },
    { groupId: GROUP_ID, clusterName: "shopcluster", since: BUILT, until: BUILT + 24 * HOUR, nSummaries: 100, namespaces: ["shopdb.orders"], queryShapeHashes: [HASH.a] },
  ]);
});

test("trap: less traffic with the same work per run is no gain, and more work per run is no benefit", async () => {
  const same = await scored([stat(400, 50000, 900)], [stat(35, 50000, 880)]);
  assert.strictEqual(same.outcome, "same");
  assert.match(same.text, /No clear change yet\. Ask me to check whether the query uses the index/);
  const more = await scored([stat(40, 100, 5)], [stat(40, 900, 30)]);
  assert.strictEqual(more.outcome, "more");
  assert.match(more.text, /The index shows no benefit here, though larger answers would look the same\. Ask me to look into it \(Atlas.*\)\. The 24 h after start at your approval, so a long build counts in them\./);
  assert.match(same.text, /a long build counts in them/);
  const noise = await scored([stat(40, 2, 0.4)], [stat(40, 1, 0.1)]);
  assert.strictEqual(noise.outcome, "same", "a document or a fraction of a millisecond is not a gain");
  [same, more, noise].forEach((row) => assert.doesNotMatch(row.text, /fits the index helping/));
});

test("trap: one number down and the other up is inconclusive, not a gain", async () => {
  const row = await scored([stat(40, 50000, 10)], [stat(40, 3, 90)]);
  assert.strictEqual(row.outcome, "inconclusive");
  assert.match(row.text, /: inconclusive\. The find on customerId that read the most examined fewer documents per run but worked longer, or the reverse: 50000 to 3 documents, 10 to 90 ms\./);
  assert.doesNotMatch(row.text, /fits the index helping/);
});

test("trap: too few runs, a changed or unnamed way of collecting, or missing numbers are inconclusive with the reason", async () => {
  const good = stat(40, 50000, 900);
  const cases = [
    [[good], [stat(29, 3, 2)], undefined, /has 40 recorded runs before and 29 after; 30 are needed each time/],
    [[stat(29, 50000, 900)], [good], undefined, /has 29 recorded runs before and 40 after/],
    [[good], [], undefined, /has 40 recorded runs before and 0 after/],
    [[good], [stat(40, 3, 2)], [{ mode: "RATE_LIMITED", rateLimitPerSecond: 100 }, SAMPLED], /Atlas changed how it collects query statistics in between/],
    [[good], [stat(40, 3, 2)], [SAMPLED, { mode: "SAMPLED", sampleRate: 0.01 }], /Atlas changed how it collects query statistics in between/],
    [[good], [stat(40, 3, 2)], [undefined, undefined], /Atlas did not say how it collected the query statistics/],
    [[good], [stat(40, 3, 2, { docsExamined: undefined })], undefined, /Atlas left out some of the numbers/],
    [[good, stat(5000, 1, 1, { queryShapeHash: HASH.b })], [stat(5, 3, 2), stat(5000, 1, 1, { queryShapeHash: HASH.b })], undefined, /has 40 recorded runs before and 5 after/],
  ];
  for (const [before, after, modes, why] of cases) {
    const row = await scored(before, after, { modes, rows: slow(40, BUILT) });
    assert.strictEqual(row.outcome, "inconclusive", String(why));
    assert.match(row.text, why);
    assert.match(row.text, /: inconclusive\. .* The weaker check: slow queries on customerId went from 40 .* to 0 .*less traffic would look the same/);
  }
});

test("only a query that can use the index's first field is scored", async () => {
  const shaped = (queryShape) => stat(40, 50000, 900, { queryShape: JSON.stringify(queryShape) });
  const eq = { $eq: "?string" };
  const usable = [
    { command: "find", filter: { customerId: eq } }, { command: "find", filter: { status: eq }, sort: { customerId: 1, total: 1 } }, { command: "count", query: { customerId: eq } }, { command: "update", q: { customerId: eq } },
    { command: "aggregate", pipeline: [{ $match: { status: eq } }, { $match: { customerId: eq } }] }, { command: "aggregate", pipeline: [{ $sort: { customerId: 1 } }] }, { command: "find", filter: { $or: [{ customerId: eq }, { customerId: { $gt: "?string" }, status: eq }] } },
  ];
  const not = [
    { command: "find", filter: { status: eq }, sort: { total: 1, customerId: 1 } }, { command: "find", filter: { $or: [{ customerId: eq }, { status: eq }] } }, { command: "find", filter: { customerIdOld: eq } },
    { command: "aggregate", pipeline: [{ $group: { _id: "$status" } }, { $match: { customerId: eq } }] }, { command: "aggregate", pipeline: [{ $group: { _id: "$customerId" } }] },
  ];
  for (const shape of usable) assert.strictEqual((await scored([shaped(shape)], [stat(40, 3, 2)])).outcome, "less", JSON.stringify(shape));
  for (const shape of not) assert.match((await scored([shaped(shape)], [stat(40, 3, 2)])).text, /no statistics of a query on customerId/, JSON.stringify(shape));
  assert.match((await scored([stat(40, 50000, 900, { queryShape: "{cut off" })], [stat(40, 3, 2)])).text, /no statistics of a query on customerId/);
});

test("another query on the index that clearly does more or less work per run is named in one short clause", async () => {
  const other = (docs, ms) => stat(50, docs, ms, { queryShapeHash: HASH.b });
  const worse = await scored([stat(40, 50000, 900), other(20, 2)], [stat(40, 3, 2), other(4000, 60)]);
  assert.match(worse.text, /That fits the index helping; .*\. Another query \(find on customerId, status, sorted by createdAt\) does more work per run than before: 20 to 4000 documents, 2 to 60 ms\.$/);
  const better = await scored([target(50000, 900), busier(9000, 40)], [target(50000, 900), busier(12, 1)]);
  assert.strictEqual(better.outcome, "same");
  assert.match(better.text, /No clear change yet\. .* Another query \(find on customerId, region\) does less work per run than before: 9000 to 12 documents, 40 to 1 ms\. Other changes in those two days would look the same\.$/);
  const few = await scored([target(50000, 900, { execCount: 29 }), busier(9000, 40)], [target(3, 2), busier(12, 1)]);
  assert.strictEqual(few.outcome, "inconclusive");
  assert.match(few.text, /has 29 recorded runs before and 40 after; 30 are needed each time\. Another query \(find on customerId, region\) does less work per run than before: 9000 to 12 documents, 40 to 1 ms\. Other changes in those two days would look the same\. /);
});

test("several other queries that changed are counted, with the numbers of one", async () => {
  const other = (letter, docs) => stat(50, docs, 2, { queryShapeHash: letter.repeat(64) });
  const row = await scored([stat(40, 50000, 900), other("B", 20), other("C", 30), other("D", 700)], [stat(40, 3, 2), other("B", 4000), other("C", 5000), other("D", 10)]);
  assert.match(row.text, / 2 other queries on customerId do more work per run than before, one of them \(find on customerId, status, sorted by createdAt\) from 30 to 5000 documents, 2 to 2 ms\. Another query \(find on customerId, status, sorted by createdAt\) does less work per run than before: 700 to 10 documents, 2 to 2 ms\.$/);
});

test("trap: another query that did not clearly change, or has too few runs, is not named", async () => {
  const other = (runs, docs, ms) => stat(runs, docs, ms, { queryShapeHash: HASH.b });
  const cases = {
    "no change": [other(50, 20, 2), other(50, 20, 2)],
    "a small change": [other(50, 1000, 20), other(50, 700, 18)],
    "too few runs": [other(50, 20, 2), other(29, 4000, 60)],
    "one number down and the other up": [other(50, 9000, 10), other(50, 12, 90)],
    "gone after the build": [other(50, 9000, 10)],
  };
  for (const name of Object.keys(cases)) {
    const [before, after] = cases[name];
    assert.doesNotMatch((await scored([stat(40, 50000, 900), before], [stat(40, 3, 2)].concat(after || []))).text, /nother|other quer/, name);
  }
});

// The query a card was made for: it filters on customerId and sorts by createdAt, as the index does. The other one only shares customerId.
const target = (docs, ms, extra) => stat(40, docs, ms, Object.assign({ queryShape: shapeText({ customerId: EQ }, { createdAt: -1 }) }, extra));
const busier = (docs, ms, extra) => stat(5000, docs, ms, Object.assign({ queryShapeHash: HASH.b, queryShape: shapeText({ customerId: EQ, region: EQ }) }, extra));

test("the query whose filter and sort match the index is scored, not a busier one that shares only its first field", async () => {
  const row = await scored([busier(9000, 40), target(50000, 900)], [busier(9000, 40), target(12, 2)]);
  assert.strictEqual(row.outcome, "less");
  assert.strictEqual(
    row.text,
    "Index follow-up, shopdb.orders {customerId: 1, createdAt: -1}: the find on customerId that matches the index best examined 12 documents per run in the 24 h after, 50000 before, and worked 2 ms per run, 900 before (40 runs before, 40 after). That fits the index helping; other changes that day would look the same (Atlas query statistics, not every run is recorded)."
  );
});

// The first gained and the second did not, so the outcome says which of the two was scored.
const pick = async (first, second, options) => (await scored([busier(9000, 40, second), target(50000, 900, first)], [busier(9000, 40, second), target(12, 2, first)], options)).outcome;
const RANGE = { $gte: "?date" };

test("a query counts for the index by the keys its filter and sort use, in their order", async () => {
  const pipeline = (stages) => ({ queryShape: JSON.stringify({ command: "aggregate", pipeline: stages }) });
  const uses = {
    "both keys in the filter": { queryShape: shapeText({ customerId: EQ, createdAt: RANGE }) },
    "a sort the index gives backwards": { queryShape: shapeText({ customerId: EQ }, { createdAt: 1 }) },
    "a sort on both keys": { queryShape: shapeText({}, { customerId: 1, createdAt: -1 }) },
    "a sort that repeats the equality": { queryShape: shapeText({ customerId: EQ }, { customerId: 1, createdAt: -1 }) },
    "a sort that ends in the equality": { queryShape: shapeText({ customerId: EQ }, { createdAt: -1, customerId: 1 }) },
    "a list of values before the sort": { queryShape: shapeText({ customerId: { $in: "?array<?string>" } }, { createdAt: -1 }) },
    "a pipeline that filters, then sorts": pipeline([{ $match: { customerId: EQ } }, { $sort: { createdAt: -1 } }]),
    "a pipeline that filters twice": pipeline([{ $match: { customerId: EQ } }, { $match: { createdAt: RANGE } }]),
  };
  for (const name of Object.keys(uses)) assert.strictEqual(await pick(uses[name]), "less", name);
});

test("trap: a query the index does not serve further than its first field is not put before a busier one", async () => {
  const not = {
    "a range before the sort": shapeText({ customerId: { $gt: "?string" } }, { createdAt: -1 }),
    "a sort that ends in a list of values": shapeText({ customerId: { $in: "?array<?string>" } }, { createdAt: -1, customerId: 1 }),
    "a sort on one key more": shapeText({ customerId: EQ }, { createdAt: -1, total: 1 }),
    "a sort both ways the index cannot give": shapeText({}, { customerId: 1, createdAt: 1 }),
    "a second key in one branch only": shapeText({ $or: [{ customerId: EQ, createdAt: RANGE }, { customerId: EQ }] }),
    "a sort after another stage": JSON.stringify({ command: "aggregate", pipeline: [{ $match: { customerId: EQ } }, { $unwind: "$items" }, { $sort: { createdAt: -1 } }] }),
  };
  for (const name of Object.keys(not)) assert.strictEqual(await pick({ queryShape: not[name] }), "same", name);
  const skipped = card({ arguments: { database: "shopdb", collection: "orders", definition: [{ keys: { customerId: 1, status: 1, createdAt: -1 } }] } });
  assert.strictEqual(await pick({ queryShape: shapeText({ customerId: EQ, createdAt: RANGE }) }, {}, { cards: [skipped] }), "same", "a key left out in the middle");
});

test("of queries that match alike the one that read the most is scored, and of equals always the same one", async () => {
  const alike = { queryShape: shapeText({ customerId: EQ }, { createdAt: -1 }) };
  assert.strictEqual(await pick({}, alike), "same");
  const small = target(9000, 40, { queryShapeHash: HASH.b });
  const second = await scored([small, target(50000, 900)], [small, target(12, 2)]);
  assert.match(second.text, /the find on customerId that read the most examined 12 documents per run in the 24 h after, 50000 before/, "listed second");
  const equal = [target(9000, 40, { queryShapeHash: HASH.b }), target(9000, 900)];
  const after = [target(9000, 40, { queryShapeHash: HASH.b }), target(12, 2)];
  assert.strictEqual((await scored(equal, after)).outcome, "less");
  assert.strictEqual((await scored(equal.slice().reverse(), after)).outcome, "less");
});

const restart = (at, extra) => Object.assign({ id: "r1", eventTypeName: "CLUSTER_INSTANCE_RESTARTED", created: new Date(at).toISOString(), clusterName: "shopcluster" }, extra);
const gained = { statistics: { before: [stat(40, 50000, 900)], after: [stat(40, 3, 2)] } };

test("a server restart on either side of the build makes the score inconclusive, with the reason", async () => {
  for (const [at, day] of [[BUILT - 3 * HOUR, "28 Nov"], [BUILT + 20 * HOUR, "29 Nov"]]) {
    const row = (await outcome(slow(40, BUILT), Object.assign({ events: [restart(at)] }, gained))).row();
    assert.strictEqual(row.outcome, "inconclusive");
    assert.match(row.text, new RegExp(": inconclusive\\. Atlas listed a server restart on " + day + ", inside the two days compared, and a restart empties the query statistics\\. The weaker check: slow queries on customerId went from 40 "));
    assert.doesNotMatch(row.text, /examined 3 documents/);
  }
});

test("trap: a restart outside both days, of another cluster, or an event that is no restart changes nothing", async () => {
  const cases = {
    "before the first day": restart(BUILT - 25 * HOUR),
    "after the second day": restart(BUILT + 24 * HOUR + 60000),
    "another cluster": restart(BUILT + HOUR, { clusterName: "othercluster" }),
    "another event": restart(BUILT + HOUR, { eventTypeName: "CLUSTER_UPDATE_COMPLETED" }),
  };
  for (const name of Object.keys(cases)) {
    const h = harness(Object.assign({ events: [cases[name]] }, gained));
    await h.check(BUILT + 20 * 60000);
    await h.check(BUILT + 25 * HOUR);
    assert.strictEqual(h.row().outcome, "less", name);
    assert.doesNotMatch(h.row().text, /restart/, name);
  }
});

test("events that cannot be read are tried again for a day, then said beside the score", async () => {
  const h = harness(Object.assign({ events: { ok: false, kind: "auth", status: 403 } }, gained));
  await h.check(BUILT + 20 * 60000);
  await h.check(BUILT + 25 * HOUR);
  assert.strictEqual(h.row().status, "waiting");
  await h.check(BUILT + 49 * HOUR);
  assert.strictEqual(h.row().outcome, "less");
  assert.match(h.row().text, /examined 3 documents per run .* Atlas events could not be read, so a server restart in those two days cannot be ruled out\.$/);
  assert.match(h.facts()[0], /: no proof of cause, restart not ruled out; its main query went from 50000 to 3 documents/);
  const read = harness(Object.assign({ events: { ok: false, kind: "http_error", status: 500 } }, gained));
  await read.check(BUILT + 20 * 60000);
  await read.check(BUILT + 24 * HOUR);
  read.env.events = [];
  await read.check(BUILT + 25 * HOUR);
  assert.strictEqual(read.row().outcome, "less");
  assert.doesNotMatch(read.row().text, /restart/);
});

test("a busy query that clearly changed is named even when more than ten others match the index better", async () => {
  const many = Array.from("CDEF0123456", (letter) => target(20, 1, { queryShapeHash: letter.repeat(64) }));
  const row = await scored([busier(9000, 40)].concat(many), [busier(90000, 400)].concat(many));
  assert.match(row.text, /Another query \(find on customerId, region\) does more work per run than before: 9000 to 90000 documents, 40 to 400 ms\./);
});

test("the other query is named by what it filters and sorts on", async () => {
  const named = {
    "find on customerId, region, status": shapeText({ $and: [{ customerId: EQ }, { $or: [{ region: EQ }, { status: EQ }] }, { region: EQ }] }),
    "find sorted by customerId, total": shapeText({}, { customerId: 1, total: 1 }),
    "find on customerId, sorted by total": shapeText({ customerId: EQ }, { total: 1 }),
  };
  for (const name of Object.keys(named)) {
    const row = await scored([target(50000, 900), busier(9000, 40, { queryShape: named[name] })], [target(12, 2), busier(12, 1)]);
    assert.ok(row.text.includes(" Another query (" + name + ") does less work per run than before: 9000 to 12 documents, 40 to 1 ms."), row.text);
  }
});

test("another query's change is still named when Atlas left out the numbers of the one that matches best", async () => {
  const row = await scored([target(50000, 900, { docsExamined: undefined }), busier(9000, 40)], [target(12, 2), busier(12, 1)]);
  assert.match(row.text, /: inconclusive\. Atlas left out some of the numbers\. Another query \(find on customerId, region\) does less work per run than before: 9000 to 12 documents/);
});

test("a restart is the reason too when it left no statistics of the day before", async () => {
  const row = (await outcome(slow(40, BUILT), { events: [restart(BUILT - HOUR)] })).row();
  assert.match(row.text, /: inconclusive\. Atlas listed a server restart on 28 Nov, inside the two days compared/);
});

test("the statistics alone are enough when the slow query log cannot be read, and a failed read after the day is tried again", async () => {
  const h = harness({ statistics: { before: [stat(40, 50000, 900)], after: { ok: false, kind: "http_error", status: 500 } }, failure: () => ({ ok: false, kind: "auth", status: 403 }) });
  await h.check(BUILT + 20 * 60000);
  assert.strictEqual(h.row().before, null);
  assert.match(h.facts()[0], /: result due .*; its query statistics of the 24 h before are kept$/);
  await h.check(BUILT + 24 * HOUR);
  assert.strictEqual(h.row().status, "waiting");
  h.env.statistics.after = [stat(40, 3, 2)];
  await h.check(BUILT + 25 * HOUR);
  assert.strictEqual(h.row().outcome, "less");
});

test("statistics and log both unread after a day end in saying so", async () => {
  const fail = { ok: false, kind: "auth", status: 403 };
  const h = harness({ statistics: { before: [stat(40, 50000, 900)], after: fail }, failure: () => fail });
  await h.check(BUILT + 20 * 60000);
  await h.check(BUILT + 49 * HOUR);
  assert.strictEqual(h.row().outcome, "inconclusive");
  assert.match(h.row().text, /: inconclusive\. Atlas query statistics for the 24 h after could not be read\. I could not read the slow query log/);
});

test("trap: fewer documents but clearly slower runs is not a gain", async () => {
  assert.strictEqual((await scored([stat(40, 1000, 10)], [stat(40, 400, 14.5)])).outcome, "inconclusive");
  assert.strictEqual((await scored([stat(40, 1000, 10)], [stat(40, 400, 11)])).outcome, "less");
});

test("statistics of the day before that could not be read at first are read again when the result is due", async () => {
  const limited = { ok: false, kind: "rate_limited", status: 429 };
  const h = harness({ rows: slow(40, BUILT), statistics: { before: limited, after: [stat(40, 3, 2)] } });
  await h.check(BUILT + 20 * 60000);
  assert.strictEqual(h.row().queries, null);
  h.env.statistics.before = [stat(40, 50000, 900)];
  await h.check(BUILT + 24 * HOUR);
  assert.strictEqual(h.row().outcome, "less");
});

test("a follow-up kept by an earlier version, without the index's keys, is still scored", async () => {
  const h = harness({ rows: slow(40, BUILT), statistics: { before: { ok: false, kind: "rate_limited", status: 429 }, after: [stat(40, 3, 2)] } });
  await h.check(BUILT + 20 * 60000);
  delete h.row().keys;
  h.env.statistics.before = [stat(40, 50000, 900)];
  await h.check(BUILT + 24 * HOUR);
  assert.strictEqual(h.row().outcome, "less");
});

test("the limit of a follow-up fact survives the cut of a long index", async () => {
  const keys = Object.assign({ customerId: 1 }, ...Array.from({ length: 12 }, (_, i) => ({ ["someLongFieldName" + i]: 1 })));
  const h = await outcome([], { cards: [card({ arguments: { database: "shopdb", collection: "orders", definition: [{ keys }] } })], statistics: { before: [stat(40, 50000, 900)], after: [stat(40, 3, 2)] } });
  assert.match(h.facts()[0].slice(0, 178), /no proof of cause/);
});
