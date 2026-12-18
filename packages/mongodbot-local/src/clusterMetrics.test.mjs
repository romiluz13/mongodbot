import assert from "node:assert/strict";
import { test } from "node:test";

import { createClusterMetrics } from "./clusterMetrics.mjs";

const SECRET = "mdb_sa_sk_reader";
const target = { projectId: "a".repeat(24), clusterName: "shop", databaseName: "store" };
const series = (name, units, values) => ({
  name,
  units,
  dataPoints: values.map((value, index) => ({ timestamp: "2026-12-18T12:0" + index + ":00Z", value })),
});
const node = (alias, typeName) => ({ id: alias + ".x1.example.net:27017", userAlias: alias + ".x1.example.net", typeName });

function atlas({ processes = [node("shop-shard-00-00", "REPLICA_PRIMARY")], refuse = {} } = {}) {
  const calls = [];
  const reply = (status, body) => ({ status, headers: new Headers(), text: async () => JSON.stringify(body) });
  const fetch = async (url, { method = "GET" } = {}) => {
    calls.push(method + " " + url);
    const at = new URL(url);
    const hit = Object.keys(refuse).find((part) => at.pathname.includes(part));
    if (hit) return reply(...refuse[hit]);
    if (at.pathname === "/api/oauth/token") return reply(200, { access_token: "t", expires_in: 3600 });
    if (at.pathname.endsWith("/processes")) return reply(200, { results: processes });
    if (at.pathname.endsWith("/clusters")) return reply(200, { results: [{ name: "shop" }, { name: "shop-test" }] });
    if (at.pathname.includes("/disks/data/")) return reply(200, { measurements: [series("DISK_PARTITION_SPACE_PERCENT_USED", "PERCENT", [40, 41])] });
    return reply(200, { measurements: [series("CONNECTIONS", "SCALAR", [10, 30, 20, null]), series("OPCOUNTER_QUERY", "SCALAR_PER_SECOND", [null, null])] });
  };
  return { calls, read: createClusterMetrics({ clientId: "mdb_sa_id_reader", clientSecret: SECRET, target, fetch }) };
}

test("each node answers with its latest, average and highest value and the time of the latest", async () => {
  const { read, calls } = atlas({ processes: [node("shop-shard-00-00", "REPLICA_PRIMARY"), node("shop-shard-00-01", "REPLICA_SECONDARY")] });
  const answered = await read({ period: "1h" });
  assert.equal(answered.ok, true);
  const report = JSON.parse(answered.text);
  assert.equal(report.cluster, "shop");
  assert.equal(report.nodesRead, 2);
  assert.deepEqual(
    report.nodes.map((entry) => [entry.node, entry.role]),
    [
      ["shop-shard-00-00", "REPLICA_PRIMARY"],
      ["shop-shard-00-01", "REPLICA_SECONDARY"],
    ],
  );
  assert.deepEqual(report.nodes[0].metrics.CONNECTIONS, { units: "SCALAR", latest: 20, at: "2026-12-18T12:02:00Z", average: 20, max: 30 });
  assert.equal(report.nodes[0].metrics.DISK_PARTITION_SPACE_PERCENT_USED.latest, 41);
  assert.ok(calls.some((call) => call.includes("granularity=PT1M") && call.includes("period=PT1H")));
  const lag = calls.filter((call) => call.includes("OPLOG_REPLICATION_LAG_TIME"));
  assert.equal(lag.length, 1);
  assert.ok(lag[0].includes("shop-shard-00-01"));
});

test("a series with no number is named as no data, never zero", async () => {
  const report = JSON.parse((await atlas().read({})).text);
  assert.deepEqual(report.nodes[0].noData, ["OPCOUNTER_QUERY"]);
  assert.equal(report.nodes[0].metrics.OPCOUNTER_QUERY, undefined);
});

test("a longer-named cluster's nodes are not read as the watched cluster's", async () => {
  const { read } = atlas({ processes: [node("shop-shard-00-00", "REPLICA_PRIMARY"), node("shop-test-shard-00-00", "REPLICA_PRIMARY")] });
  const report = JSON.parse((await read({})).text);
  assert.deepEqual(report.nodes.map((entry) => entry.node), ["shop-shard-00-00"]);
});

test("a node Atlas refuses is reported beside the ones that answered", async () => {
  const { read } = atlas({ processes: [node("shop-shard-00-00", "REPLICA_PRIMARY"), node("shop-shard-00-01", "REPLICA_SECONDARY")], refuse: { "shop-shard-00-01": [500, {}] } });
  const report = JSON.parse((await read({})).text);
  assert.equal(report.nodesFound, 2);
  assert.equal(report.nodesRead, 1);
  assert.match(report.nodes[1].unread, /HTTP 500/);
});

test("a refused sign-in says which account and what Atlas said, and never the secret", async () => {
  const refused = await atlas({ refuse: { "/api/oauth/token": [401, {}] } }).read({});
  assert.equal(refused.ok, false);
  assert.match(refused.text, /reader's service account/);
  const address = await atlas({ refuse: { "/processes": [403, { errorCode: "IP_ADDRESS_NOT_ON_ACCESS_LIST", detail: "IP address 203.0.113.9 is not allowed" }] } }).read({});
  assert.match(address.text, /203\.0\.113\.9/);
  assert.ok(!(refused.text + address.text).includes(SECRET));
});

test("only the three named windows are asked of Atlas", async () => {
  const { read, calls } = atlas();
  const refused = await read({ period: "PT99999H" });
  assert.equal(refused.ok, false);
  assert.match(refused.text, /1h, 24h or 7d/);
  assert.equal(calls.length, 0);
});

test("a disk Atlas will not measure leaves the node's other numbers in place", async () => {
  const { read } = atlas({ refuse: { "/disks/data/": [404, {}] } });
  const answered = await read({});
  assert.equal(answered.ok, true);
  const report = JSON.parse(answered.text);
  assert.equal(report.nodesRead, 1);
  assert.equal(report.nodes[0].metrics.CONNECTIONS.latest, 20);
  assert.match(report.nodes[0].diskUnread, /HTTP 404/);
});

test("sizes are given in gigabytes, so nobody has to read millions of kilobytes", async () => {
  const fetch = async (url) => {
    const at = new URL(url);
    const body = at.pathname === "/api/oauth/token" ? { access_token: "t", expires_in: 3600 } : at.pathname.endsWith("/processes") ? { results: [node("shop-shard-00-00", "REPLICA_PRIMARY")] } : at.pathname.endsWith("/clusters") ? { results: [{ name: "shop" }] } : at.pathname.includes("/disks/data/") ? { measurements: [series("DISK_PARTITION_SPACE_FREE", "BYTES", [10 * 1024 ** 3])] } : { measurements: [series("SYSTEM_MEMORY_USED", "KILOBYTES", [2796156.35]), series("NETWORK_BYTES_IN", "BYTES_PER_SECOND", [2048])] };
    return { status: 200, headers: new Headers(), text: async () => JSON.stringify(body) };
  };
  const { metrics } = JSON.parse((await createClusterMetrics({ clientId: "mdb_sa_id_reader", clientSecret: SECRET, target, fetch })({ period: "1h" })).text).nodes[0];

  assert.deepEqual([metrics.SYSTEM_MEMORY_USED.units, metrics.SYSTEM_MEMORY_USED.latest, metrics.SYSTEM_MEMORY_USED.max], ["GIGABYTES", 2.67, 2.67]);
  assert.deepEqual([metrics.DISK_PARTITION_SPACE_FREE.units, metrics.DISK_PARTITION_SPACE_FREE.average], ["GIGABYTES", 10]);
  assert.deepEqual([metrics.NETWORK_BYTES_IN.units, metrics.NETWORK_BYTES_IN.latest], ["BYTES_PER_SECOND", 2048]);
});
