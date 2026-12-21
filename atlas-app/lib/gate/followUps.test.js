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

function harness({ rows = [], cards = [card()], config = CONFIG, failure, localRunner = true } = {}) {
  const collections = { writeApprovals: fakeCollection("write_approvals"), followUps: fakeCollection("follow_ups"), gateState: fakeCollection("gateState") };
  collections.writeApprovals.docs.push(...cards);
  const env = { rows, failure };
  const reader = slowLogReader(env);
  return {
    collections, env, reader,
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
    "Index follow-up, shopdb.orders {customerId: 1, createdAt: -1}: slow queries on customerId went from 40 in the 24 h before to 2 in the 24 h after, median documents examined 50000 to 3. That fits the index helping; less traffic would look the same (Atlas slow query log, sampled)."
  );
  assert.strictEqual(h.facts()[0], "shopdb.orders {customerId: 1, createdAt: -1}: 40 slow queries in the 24 h before, 2 in the 24 h after");
  await markFollowUpsTold(h.collections, [told.id], AT);
  assert.deepStrictEqual(await readFollowUps(h.collections), []);
});

test("more, similar and too few slow queries are each said as they are", async () => {
  assert.match((await outcome(slow(10, BUILT).concat(slow(30, AT)))).row().text, /went from 10 .* to 30 .*The index shows no benefit here\. Ask me to look into it/);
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
