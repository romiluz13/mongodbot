"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { kindOf, stanceOf, arrange, shortTitle, loadRecords, recordEvent, recordResolution, recordIgnored, LEARN_MIN } = require("./learnedPing");
const { fakeCollection } = require("./testSupport");

const DAY = 24 * 60 * 60 * 1000;
const AT = Date.parse("2026-11-27T05:00:00Z");

test("a finding's kind is its detector and finding type, without the cluster, database, address or event id", () => {
  const cases = [
    [{ detector: "access_list", _id: "access_list:open:0.0.0.0/0" }, "access_list:open"],
    [{ detector: "access_list", _id: "access_list:temporary:203.0.113.10/32" }, "access_list:temporary"],
    [{ detector: "vitals", _id: "vitals:shopcluster:downscale_blocked" }, "vitals:downscale_blocked"],
    [{ detector: "vitals", _id: "vitals:shopcluster:disk" }, "vitals:disk"],
    [{ detector: "slow_query", _id: "slow_query:shop.orders:find:app" }, "slow_query"],
    [{ detector: "suggested_index", _id: "suggested_index:shop.orders:a_1" }, "suggested_index"],
    [{ detector: "events", _id: "event:shopcluster:CLUSTER_UPDATE_COMPLETED" }, "events:CLUSTER_UPDATE_COMPLETED"],
    [{ detector: "events", _id: "event:project:GROUP_SERVICE_ACCOUNT_SECRETS_EXPIRING" }, "events:GROUP_SERVICE_ACCOUNT_SECRETS_EXPIRING"],
    [{ detector: "backups", _id: "backups:shopcluster:stale" }, "backups:stale"],
    [{ detector: "hosts", _id: "hosts:shopcluster:shopcluster-shard-00-01" }, "hosts"],
    [{ detector: "data_size", _id: "size_swing:shop:objects" }, "data_size:objects"],
    [{ detector: "failed_logins", _id: "failed_logins:ip:198.51.100.77" }, "failed_logins"],
    [{ detector: "db_users", _id: "db_users:broad_roles" }, "db_users:broad_roles"],
    [{ detector: "db_users", _id: "db_users:missing_cluster:admin/user-a" }, "db_users:missing_cluster"],
    [{ detector: "auditing", _id: "auditing:off" }, "auditing:off"],
    [{ detector: "sweep:events", _id: "sweep:events:rate_limited" }, "sweep:rate_limited"],
  ];
  cases.forEach(([finding, kind]) => assert.strictEqual(kindOf(finding), kind, finding._id));
});

test("a stored kind wins over the one worked out from the id", () => {
  assert.strictEqual(kindOf({ kind: "custom:kind", detector: "access_list", _id: "access_list:open:x" }), "custom:kind");
});

// The same table is in packages/mongodbot-agent/src/pingRecordTools.test.ts, because the chat tool states the same rule.
const STANCES = [
  [{}, "neutral"],
  [{ ignored: 2 }, "neutral"],
  [{ ignored: 3 }, "quiet"],
  [{ snoozed: 3 }, "quiet"],
  [{ ignored: 2, snoozed: 1 }, "quiet"],
  [{ ignored: 3, acknowledged: 3 }, "neutral"],
  [{ ignored: 3, acknowledged: 1, acted: 1 }, "quiet"],
  [{ acted: 2 }, "neutral"],
  [{ acted: 3 }, "neutral"],
  [{ resolved: 3 }, "neutral"],
  [{ acknowledged: 3 }, "valued"],
  [{ acknowledged: 2, acted: 1 }, "neutral"],
  [{ acted: 3, ignored: 4 }, "quiet"],
  [{ acted: 4, ignored: 3 }, "quiet"],
];

test("stance: three dismissals (ignored plus snoozed) that outnumber the responses make a kind quiet, three responses that outnumber the dismissals make it valued", () => {
  assert.strictEqual(LEARN_MIN, 3);
  STANCES.forEach(([record, stance]) => assert.strictEqual(stanceOf(record).stance, stance, JSON.stringify(record)));
  assert.strictEqual(stanceOf({ ignored: 3 }).reason, "you usually ignore this");
  assert.strictEqual(stanceOf({ snoozed: 3 }).reason, "you usually snooze this");
  assert.strictEqual(stanceOf({ ignored: 1, snoozed: 2 }).reason, "you usually snooze this");
  assert.strictEqual(stanceOf({ acknowledged: 3 }).reason, "you usually acknowledge this");
});

function item(id, severity, firstSeenDaysAgo, title) {
  return { _id: id, detector: id.split(":")[0], severity, firstSeen: new Date(AT - firstSeenDaysAgo * DAY), title: title || "Title of " + id + ". Fix: do the thing." };
}

test("shortTitle keeps the first sentence and drops the fix; a long one is cut at a word", () => {
  assert.strictEqual(shortTitle("Unused index a_idx on shop.orders. Fix: drop it."), "Unused index a_idx on shop.orders");
  assert.strictEqual(shortTitle("Open to the world: entry 0.0.0.0/0 lets any address in. Fix: remove it."), "Open to the world: entry 0.0.0.0/0 lets any address in");
  assert.strictEqual(shortTitle("shopcluster disk 85% full"), "shopcluster disk 85% full");
  const long = "word ".repeat(40).trim();
  const cut = shortTitle(long);
  assert.ok(cut.length <= 103 && /\.\.\.$/.test(cut), cut);
});

test("without a record the order is severity, then first seen, then id, and no line changes", () => {
  const items = [item("b:2", "info", 1), item("a:1", "warn", 1), item("c:3", "warn", 3), item("d:4", "critical", 0)];
  const lines = arrange(items, {});
  assert.deepStrictEqual(lines.map((line) => line.item._id), ["d:4", "c:3", "a:1", "b:2"]);
  lines.forEach((line) => {
    assert.strictEqual(line.note, null);
    assert.strictEqual(line.text, line.item.title);
  });
});

test("a kind the owner ignores three times is shortened, says why, and goes after the kinds he acts on and the unknown ones of the same severity", () => {
  const records = { "quiet": { ignored: 3 }, "valued": { acknowledged: 3 } };
  const items = [item("quiet:1", "warn", 5), item("plain:1", "warn", 4), item("valued:1", "warn", 1)];
  const lines = arrange(items, records);
  assert.deepStrictEqual(lines.map((line) => line.item._id), ["valued:1", "plain:1", "quiet:1"]);
  assert.strictEqual(lines[0].text, "Title of valued:1. Fix: do the thing. (you usually acknowledge this)");
  assert.strictEqual(lines[1].text, "Title of plain:1. Fix: do the thing.");
  assert.strictEqual(lines[2].text, "Title of quiet:1 (you usually ignore this)");
  assert.strictEqual(lines.length, items.length, "no line is dropped");
});

test("a line that keeps its place says nothing: a valued kind already first, or a quiet kind with a short title already last", () => {
  const lines = arrange([item("valued:1", "warn", 5, "Short"), item("quiet:1", "warn", 1, "Short")], { quiet: { ignored: 3 }, valued: { acknowledged: 3 } });
  assert.deepStrictEqual(lines.map((line) => line.item._id), ["valued:1", "quiet:1"]);
  assert.deepStrictEqual(lines.map((line) => line.text), ["Short", "Short"]);
  assert.deepStrictEqual(lines.map((line) => line.note), [null, null]);
});

test("a critical finding is never placed below a non-critical one, never shortened, never hidden, whatever the record says", () => {
  const records = { quiet: { ignored: 9 }, valued: { acknowledged: 9 } };
  const items = [item("valued:1", "warn", 9), item("quiet:1", "critical", 1), item("quiet:2", "critical", 2), item("valued:2", "info", 9), item("quiet:3", "info", 1)];
  const lines = arrange(items, records);
  assert.deepStrictEqual(lines.map((line) => line.item.severity), ["critical", "critical", "warn", "info", "info"]);
  const criticals = lines.filter((line) => line.item.severity === "critical");
  assert.deepStrictEqual(criticals.map((line) => line.item._id), ["quiet:2", "quiet:1"]);
  assert.deepStrictEqual(criticals.map((line) => line.text), [items[2].title, items[1].title]);
  criticals.forEach((line) => assert.strictEqual(line.note, null));
  assert.strictEqual(lines.length, items.length);
});

test("an info kind the owner values is placed before an info kind he ignores, but never above a warn", () => {
  const lines = arrange([item("quiet:1", "info", 9), item("valued:1", "info", 1), item("plain:1", "warn", 1)], { quiet: { ignored: 3 }, valued: { acknowledged: 3 } });
  assert.deepStrictEqual(lines.map((line) => line.item._id), ["plain:1", "valued:1", "quiet:1"]);
});

test("loadRecords reads the record by kind, and answers an empty record when the read fails or there is no collection", async () => {
  const collection = fakeCollection("pingRecord");
  await collection.insertOne({ _id: "slow_query", ignored: 3 });
  assert.deepStrictEqual(await loadRecords({ pingRecord: collection }), { slow_query: { _id: "slow_query", ignored: 3 } });
  assert.deepStrictEqual(await loadRecords({}), {});
  const broken = { find: () => { throw new Error("down"); } };
  assert.deepStrictEqual(await loadRecords({ pingRecord: broken }), {});
});

test("recordEvent counts one event per call in the kind's own document, creating it on the first", async () => {
  const collection = fakeCollection("pingRecord");
  const collections = { pingRecord: collection };
  await recordEvent(collections, "slow_query", "ignored", AT);
  await recordEvent(collections, "slow_query", "ignored", AT + DAY);
  await recordEvent(collections, "slow_query", "snoozed", AT + 2 * DAY, 7);
  await recordEvent(collections, "slow_query", "acknowledged", AT + 3 * DAY);
  await recordEvent(collections, "slow_query", "resolved", AT + 4 * DAY);
  assert.strictEqual(collection.docs.length, 1);
  const doc = collection.docs[0];
  assert.strictEqual(doc._id, "slow_query");
  assert.deepStrictEqual([doc.ignored, doc.snoozed, doc.snoozedDays, doc.acknowledged, doc.resolved], [2, 1, 7, 1, 1]);
  assert.strictEqual(doc.lastEvent, "resolved");
  assert.strictEqual(doc.lastAt.getTime(), AT + 4 * DAY);
  assert.strictEqual(doc.firstAt.getTime(), AT);
});

function told(overrides) {
  return Object.assign(
    { _id: "slow_query:a:find:app", detector: "slow_query", severity: "info", state: "open", firstSeen: new Date(AT - 6 * DAY), firstToldAt: new Date(AT - 4 * DAY), lastToldAt: new Date(AT - DAY), respondedAt: null, ignoredRecordedAt: null },
    overrides || {}
  );
}

test("recordIgnored counts a finding told three or more days ago and still open with no response, once", async () => {
  const findings = fakeCollection("findings");
  const collections = { findings, pingRecord: fakeCollection("pingRecord") };
  await findings.insertOne(told());
  await findings.insertOne(told({ _id: "slow_query:b:find:app", firstToldAt: new Date(AT - 2 * DAY) }));
  await findings.insertOne(told({ _id: "slow_query:c:find:app", firstToldAt: null, lastToldAt: null }));
  await findings.insertOne(told({ _id: "slow_query:d:find:app", respondedAt: new Date(AT - 3 * DAY) }));
  await findings.insertOne(told({ _id: "slow_query:e:find:app", state: "acknowledged" }));
  const open = await findings.find({}).toArray();
  await recordIgnored({ collections }, open, AT);
  assert.deepStrictEqual(collections.pingRecord.docs.map((doc) => [doc._id, doc.ignored]), [["slow_query", 1]]);
  assert.strictEqual(findings.docs[0].ignoredRecordedAt.getTime(), AT);
  const again = await findings.find({}).toArray();
  await recordIgnored({ collections }, again, AT + 3600000);
  assert.strictEqual(collections.pingRecord.docs[0].ignored, 1, "one episode counts once");
});

test("recordResolution counts a resolution within three days of the last telling, but not one that came later, one never told, or one already counted as ignored", async () => {
  const collections = { pingRecord: fakeCollection("pingRecord") };
  await recordResolution({ collections }, told({ lastToldAt: new Date(AT - 2 * DAY) }), AT);
  assert.strictEqual(collections.pingRecord.docs[0].resolved, 1);
  await recordResolution({ collections }, told({ lastToldAt: new Date(AT - 4 * DAY) }), AT);
  await recordResolution({ collections }, told({ firstToldAt: null, lastToldAt: null }), AT);
  await recordResolution({ collections }, told({ ignoredRecordedAt: new Date(AT - DAY) }), AT);
  assert.strictEqual(collections.pingRecord.docs[0].resolved, 1);
});
