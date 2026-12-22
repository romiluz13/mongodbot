"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { diskForecastDetector } = require("./diskForecastDetector");
const { normalizeConfig } = require("./gateCore");

const HOUR = 3600000;
const DAY = 24 * HOUR;
const GIB = 1073741824;
const AT = Date.parse("2026-12-22T04:45:00Z");
const config = normalizeConfig({ groupId: "g", clusterName: "shop", databaseName: "orders", agentUserId: "owner" });

// Hourly points of one node: `usedOn(day)` GiB for each day before now, day 0 being the oldest of `days`.
function series(days, usedOn, totalOn) {
  const used = [];
  const free = [];
  for (let hour = days * 24; hour > 0; hour--) {
    const day = days - Math.ceil(hour / 24);
    const timestamp = new Date(AT - hour * HOUR).toISOString();
    used.push({ timestamp, value: usedOn(day) * GIB });
    free.push({ timestamp, value: (totalOn(day) - usedOn(day)) * GIB });
  }
  return { end: new Date(AT).toISOString(), measurements: [{ name: "DISK_PARTITION_SPACE_USED", units: "BYTES", dataPoints: used }, { name: "DISK_PARTITION_SPACE_FREE", units: "BYTES", dataPoints: free }] };
}

function readerOf(nodes, autoScale) {
  const asked = [];
  return {
    asked,
    getCluster: async () => ({ ok: true, body: { replicationSpecs: [{ regionConfigs: [{ providerName: "GCP", electableSpecs: { instanceSize: "M30", nodeCount: 3, diskSizeGB: 100 }, autoScaling: { diskGB: { enabled: autoScale } } }] }] } }),
    listGroupProcesses: async () => ({ ok: true, body: { results: Object.keys(nodes).map((id, i) => ({ id, userAlias: "shop-shard-00-0" + i + ".abcde.mongodb.net", typeName: i === 0 ? "REPLICA_PRIMARY" : "REPLICA_SECONDARY" })) } }),
    getProcessDiskMeasurements: async (params) => {
      asked.push(params);
      return nodes[params.processId].measurements ? { ok: true, body: nodes[params.processId] } : nodes[params.processId];
    },
  };
}

async function run(nodes, autoScale) {
  const reader = readerOf(nodes, autoScale === undefined ? false : autoScale);
  const read = await diskForecastDetector.read(reader, config, AT);
  return { reader, read, found: read.ok ? diskForecastDetector.detect(read.body, config) : null };
}

const hundred = () => 100;

test("a disk that grows 2 GiB a day from 40 to 78 of 100 GiB reaches 90% in 6 days", async () => {
  const { reader, found } = await run({ a: series(21, (day) => 38 + 2 * day, hundred) });

  assert.strictEqual(found.candidates.length, 1);
  const only = found.candidates[0];
  assert.strictEqual(only.fingerprint, "disk_forecast:shop");
  assert.strictEqual(only.severity, "warn");
  assert.strictEqual(only.evidence.daysTo90Percent, 6);
  assert.strictEqual(only.evidence.daysToWriteBlock, 9);
  assert.strictEqual(only.evidence.growthGiBPerDay, 2);
  assert.match(only.title, /^shop disk: at the pace of the last 21 days \(about 2 GiB a day\), .* is 90% full in about 6 days/);
  assert.match(only.title, /no cleanup or resize/);
  assert.match(only.title, /Atlas blocks writes in about 9 days/);
  assert.match(only.title, /[Ss]torage auto-scaling is off/);
  assert.deepStrictEqual([reader.asked[0].granularity, reader.asked[0].period], ["PT1H", "P30D"]);
});

test("with storage auto-scaling on it is a note that Atlas will add disk, with no threat of blocked writes", async () => {
  const { found } = await run({ a: series(21, (day) => 38 + 2 * day, hundred) }, true);

  assert.strictEqual(found.candidates[0].severity, "info");
  assert.match(found.candidates[0].title, /auto-scaling is on/);
  assert.doesNotMatch(found.candidates[0].title, /blocks writes/);
});

test("the node that fills first speaks for the cluster", async () => {
  const { found } = await run({ a: series(21, (day) => 40 + day, hundred), b: series(21, (day) => 50 + 1.5 * day, hundred) });

  assert.strictEqual(found.candidates[0].evidence.node, "shop-shard-00-01");
});

const SILENT = {
  "a flat disk": series(21, () => 60, hundred),
  "a shrinking disk": series(21, (day) => 80 - day, hundred),
  "a one-time load that has been flat since": series(21, (day) => (day < 8 ? 50 : 80), hundred),
  "a limit more than 30 days away": series(21, (day) => 40 + 0.5 * day, hundred),
  "fewer than 21 days of readings": series(20, (day) => 40 + 2 * day, hundred),
  "a disk resized 5 days ago": series(21, (day) => 38 + 2 * day, (day) => (day < 15 ? 90 : 100)),
  "a disk already past 90%, which the vitals tell": series(21, (day) => 71 + day, hundred),
};
Object.keys(SILENT).forEach((name) => {
  test("says nothing for " + name, async () => {
    const { found } = await run({ a: SILENT[name] });
    assert.strictEqual(found.complete, true);
    assert.deepStrictEqual(found.candidates, []);
  });
});

test("an open forecast resolves on a measured slowdown and is kept while a node cannot be judged", async () => {
  const finding = { _id: "disk_forecast:shop", evidence: {} };
  const flat = (await run({ a: series(21, () => 60, hundred) })).found;
  assert.match(flat.resolution(finding).observed, /60% full.*not on course for 90% within 30 days/);
  const short = (await run({ a: series(21, () => 60, hundred), b: series(5, () => 60, hundred) })).found;
  assert.strictEqual(short.resolution(finding), null);
  const past = (await run({ a: series(21, (day) => 71 + day, hundred) })).found;
  assert.match(past.resolution(finding).observed, /91% full/);
});

test("a refused read is a refusal, and a node with no readings is not a finding", async () => {
  const refused = await run({ a: { ok: false, kind: "http_status", status: 403 } });
  assert.deepStrictEqual(refused.read, { ok: false, kind: "http_status", status: 403 });
  const empty = await run({ a: { end: new Date(AT).toISOString(), measurements: [] } });
  assert.deepStrictEqual(empty.found.candidates, []);
  assert.strictEqual(empty.found.resolution({ _id: "disk_forecast:shop" }), null);
});

test("it leaves one line for the fact sheet, also when there is nothing to warn of", async () => {
  assert.match((await run({ a: series(21, (day) => 38 + 2 * day, hundred) })).found.facts[0], /about 6 days/);
  assert.match((await run({ a: series(21, () => 60, hundred) })).found.facts[0], /not on course for 90% within 30 days/);
  assert.match((await run({ a: series(5, () => 60, hundred) })).found.facts[0], /fewer than 21 days/);
});

test("one load never warns, whichever day it came, in one day or over two", async () => {
  for (const days of [21, 22, 25, 30]) {
    for (let on = 1; on < days; on++) {
      for (const first of [1, 0.5]) {
        const { found } = await run({ a: series(days, (day) => (day < on ? 60 : day === on ? 60 + 18 * first : 78), hundred) });
        assert.deepStrictEqual(found.candidates, [], days + " days, load on day " + on + ", first part " + first);
      }
    }
  }
});

test("a load every week is growth, and warns", async () => {
  const { found } = await run({ a: series(30, (day) => 50 + 7 * Math.floor(day / 7), hundred) });
  assert.strictEqual(found.candidates.length, 1);
});
