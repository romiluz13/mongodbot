"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { vitalsDetector } = require("./vitalsDetector");
const { normalizeConfig } = require("./gateCore");
const { GROUP_ID } = require("./eventsSupport");
const { PRIMARY, SECONDARY_A, SECONDARY_B, OTHER_CLUSTER_PROCESS, clusterBody, vitalsReader, vitalsEnv } = require("./vitalsSupport");

const NOW = Date.parse("2026-11-27T12:00:00Z");
const BASE_METRICS = [
  "SYSTEM_MEMORY_USED",
  "SYSTEM_MEMORY_AVAILABLE",
  "CACHE_USED_BYTES",
  "CONNECTIONS",
  "SYSTEM_NORMALIZED_CPU_USER",
  "QUERY_TARGETING_SCANNED_PER_RETURNED",
  "QUERY_TARGETING_SCANNED_OBJECTS_PER_RETURNED",
  "OPLOG_MASTER_TIME",
  "CACHE_FILL_RATIO",
];
// Replication lag is a series of secondaries; the primary's answer to "all metrics" has none, so the primary is not asked for it.
const metricsFor = (processId) => (processId === PRIMARY ? BASE_METRICS : BASE_METRICS.concat("OPLOG_REPLICATION_LAG_TIME"));
const DOWNSCALE = "vitals:shopcluster:downscale_blocked";
const CONNECTIONS = "vitals:shopcluster:connections";
const DISK = "vitals:shopcluster:disk";

function config(overrides) {
  return normalizeConfig(Object.assign({ groupId: GROUP_ID, clusterName: "shopcluster" }, overrides || {}));
}

async function read(envOverrides, configOverrides) {
  const env = vitalsEnv(envOverrides);
  const result = await vitalsDetector.read({ reader: vitalsReader(env) }, config(configOverrides), {}, NOW);
  return { result, env };
}

function byId(result) {
  const out = {};
  result.candidates.forEach((c) => {
    out[c.fingerprint] = c;
  });
  return out;
}

test("the sample numbers for shopcluster on M30 give a warn downscale_blocked finding at about 122% projected memory on M20, against Atlas's 60% limit", async () => {
  const { result } = await read();
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(Object.keys(byId(result)), [DOWNSCALE]);
  const finding = byId(result)[DOWNSCALE];
  assert.strictEqual(finding.severity, "warn");
  assert.strictEqual(finding.title, "shopcluster can't scale down to M20: projected memory 122% (Atlas needs under 60%)");
  assert.deepStrictEqual(finding.evidence, {
    tier: "M30",
    lowerTier: "M20",
    lowerTierRamGb: 3.8,
    projectedPercent: 122,
    usedBytes: 4892514304,
    cacheBytes: 1378000000,
  });
});

test("the read asks getCluster, then the project's processes, then four-hour measurements and the data partition's disk percent for each of the cluster's own nodes only", async () => {
  const { env } = await read();
  assert.deepStrictEqual(env.calls, [
    { operation: "getCluster", groupId: GROUP_ID, clusterName: "shopcluster" },
    { operation: "listGroupProcesses", groupId: GROUP_ID, pageNum: 1, itemsPerPage: 500, includeCount: false },
    ...[SECONDARY_A, PRIMARY, SECONDARY_B].flatMap((processId) => [
      {
        operation: "getProcessMeasurements",
        groupId: GROUP_ID,
        processId,
        granularity: "PT5M",
        period: "PT4H",
        metrics: metricsFor(processId),
      },
      { operation: "getProcessDiskMeasurements", groupId: GROUP_ID, processId, partitionName: "data", granularity: "PT5M", period: "PT4H", metrics: ["DISK_PARTITION_SPACE_PERCENT_USED"] },
    ]),
  ]);
});

test("the worst value across the cluster's nodes drives the finding, and another cluster's node never counts", async () => {
  const { result } = await read({
    values: {
      [PRIMARY]: { SYSTEM_MEMORY_USED: [2000000] },
      [SECONDARY_B]: { SYSTEM_MEMORY_USED: [4777846], CACHE_USED_BYTES: [1378000000] },
      [OTHER_CLUSTER_PROCESS]: { SYSTEM_MEMORY_USED: [99999999] },
    },
  });
  const finding = byId(result)[DOWNSCALE];
  assert.strictEqual(finding.evidence.projectedPercent, 122);
  assert.strictEqual(finding.evidence.usedBytes, 4892514304);
});

test("the four-hour average is used, not the latest point, and a null point is left out of it", async () => {
  const { result } = await read({
    values: { [PRIMARY]: { SYSTEM_MEMORY_USED: [4000000, null, 5555692], CACHE_USED_BYTES: [1378000000, 1378000000, null] } },
  });
  assert.strictEqual(byId(result)[DOWNSCALE].evidence.projectedPercent, 122);
  const rising = { SYSTEM_MEMORY_USED: [1000000, 3500000] };
  const smoothed = await read({ values: { [PRIMARY]: rising, [SECONDARY_A]: rising, [SECONDARY_B]: rising } });
  assert.deepStrictEqual(Object.keys(byId(smoothed.result)), [], "a last point of about 87% projected memory is smoothed by an average of about 54%");
});

test("projected memory under the limit opens nothing, and the limit comes from configuration", async () => {
  const calm = await read({ values: { [PRIMARY]: { SYSTEM_MEMORY_USED: [2000000] }, [SECONDARY_A]: { SYSTEM_MEMORY_USED: [2000000] }, [SECONDARY_B]: { SYSTEM_MEMORY_USED: [2000000] } } });
  assert.deepStrictEqual(Object.keys(byId(calm.result)), []);
  const stricter = await read({}, { projectedMemoryLimitPercent: 130 });
  assert.deepStrictEqual(Object.keys(byId(stricter.result)), [], "122% is under a 130% limit");
  const looser = await read({ values: { [PRIMARY]: { SYSTEM_MEMORY_USED: [2000000] }, [SECONDARY_A]: { SYSTEM_MEMORY_USED: [2000000] }, [SECONDARY_B]: { SYSTEM_MEMORY_USED: [2000000] } } }, { projectedMemoryLimitPercent: 40 });
  assert.strictEqual(byId(looser.result)[DOWNSCALE].title, "shopcluster can't scale down to M20: projected memory 47% (Atlas needs under 40%)");
});

test("SYSTEM_MEMORY_USED in KILOBYTES is taken as 1024 bytes each (an assumption the probe did not settle), so 4777846 KB and 4892514304 bytes are the same reading; an unrecognised unit is a bad read", async () => {
  const kb = await read();
  assert.strictEqual(byId(kb.result)[DOWNSCALE].evidence.usedBytes, 4777846 * 1024);
  const bytes = await read({ unit: { SYSTEM_MEMORY_USED: "BYTES" }, values: { [PRIMARY]: { SYSTEM_MEMORY_USED: [4892514304] }, [SECONDARY_A]: { SYSTEM_MEMORY_USED: [1] }, [SECONDARY_B]: { SYSTEM_MEMORY_USED: [1] } } });
  assert.strictEqual(byId(bytes.result)[DOWNSCALE].evidence.projectedPercent, 122);
  const odd = await read({ unit: { SYSTEM_MEMORY_USED: "FURLONGS" } });
  assert.deepStrictEqual(odd.result, { ok: false, kind: "bad_response" });
});

test("a cluster already at its autoscale minimum tier has nothing to scale down to, so nothing opens and nothing is skipped", async () => {
  const { result } = await read({ cluster: clusterBody({ instanceSize: "M10" }) });
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(result.candidates.filter((c) => c.fingerprint === DOWNSCALE), []);
  assert.deepStrictEqual(result.skipped, []);
});

test("an unknown tier, an unknown provider, an AWS tier whose lower tier has no RAM figure and a missing autoscale minimum skip the downscale check with a note, never a guess", async () => {
  const cases = [
    [{ cluster: clusterBody({ instanceSize: "M30_NVME" }) }, { check: "downscale_blocked", reason: "unknown_tier", tier: "M30_NVME", provider: "GCP" }],
    [{ cluster: clusterBody({ providerName: "AZURE" }) }, { check: "downscale_blocked", reason: "unknown_tier", tier: "M30", provider: "AZURE" }],
    [{ cluster: clusterBody({ providerName: "AWS" }) }, { check: "downscale_blocked", reason: "unknown_tier", tier: "M30", provider: "AWS" }],
    [{ cluster: clusterBody({ compute: { minInstanceSize: undefined } }) }, { check: "downscale_blocked", reason: "no_autoscale_minimum", tier: "M30", provider: "GCP" }],
  ];
  for (const [env, note] of cases) {
    const { result } = await read(env);
    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(result.skipped.filter((n) => n.check === "downscale_blocked"), [note]);
    assert.deepStrictEqual(result.candidates.filter((c) => c.fingerprint === DOWNSCALE), []);
  }
});

test("AWS M40 has a documented M30 neighbour of 8 GB, so the downscale check runs there", async () => {
  const { result } = await read({ cluster: clusterBody({ providerName: "AWS", instanceSize: "M40" }) });
  assert.strictEqual(byId(result)[DOWNSCALE].evidence.lowerTier, "M30");
  assert.strictEqual(byId(result)[DOWNSCALE].evidence.lowerTierRamGb, 8);
});

function onAllNodes(values) {
  return { values: { [PRIMARY]: values, [SECONDARY_A]: values, [SECONDARY_B]: values } };
}

test("connections open at 80% of the tier's per-node maximum as warn and at 95% as critical, and stay quiet below 80%", async () => {
  const cases = [
    [2399, null],
    [2400, "warn"],
    [2849, "warn"],
    [2850, "critical"],
  ];
  for (const [connections, severity] of cases) {
    const { result } = await read(Object.assign(onAllNodes({ CONNECTIONS: [connections], SYSTEM_MEMORY_USED: [2000000] })));
    const found = byId(result)[CONNECTIONS];
    assert.strictEqual(found ? found.severity : null, severity, connections + " connections of 3000");
  }
  const { result } = await read(onAllNodes({ CONNECTIONS: [2850], SYSTEM_MEMORY_USED: [2000000] }));
  const finding = byId(result)[CONNECTIONS];
  assert.strictEqual(finding.title, "shopcluster connections at 95% of the 3000 per-node maximum (M30)");
  assert.deepStrictEqual(finding.evidence, { tier: "M30", maxConnections: 3000, connections: 2850, percent: 95, node: "shopcluster-shard-00-00.xy9z0.mongodb.net", processId: SECONDARY_A, average4hConnections: 2850 });
});

test("the busiest node drives connections, and the per-node maximum follows the tier's documented table", async () => {
  const m10 = await read({ cluster: clusterBody({ instanceSize: "M10" }), values: { [SECONDARY_A]: { CONNECTIONS: [1300] } } });
  assert.strictEqual(byId(m10.result)[CONNECTIONS].evidence.maxConnections, 1500);
  assert.strictEqual(byId(m10.result)[CONNECTIONS].severity, "warn");
  const m40 = await read({ cluster: clusterBody({ instanceSize: "M40" }), values: { [SECONDARY_A]: { CONNECTIONS: [5800] } } });
  assert.strictEqual(byId(m40.result)[CONNECTIONS].evidence.maxConnections, 6000);
  assert.strictEqual(byId(m40.result)[CONNECTIONS].severity, "critical");
});

test("disk opens at 80% as warn and at 90% as critical of DISK_PARTITION_SPACE_PERCENT_USED, and stays quiet below", async () => {
  const cases = [
    [79.9, null],
    [80, "warn"],
    [89.9, "warn"],
    [90, "critical"],
  ];
  for (const [disk, severity] of cases) {
    const { result } = await read(onAllNodes({ DISK_PARTITION_SPACE_PERCENT_USED: [disk], SYSTEM_MEMORY_USED: [2000000] }));
    const found = byId(result)[DISK];
    assert.strictEqual(found ? found.severity : null, severity, disk + "% used");
  }
  const { result } = await read(onAllNodes({ DISK_PARTITION_SPACE_PERCENT_USED: [91.4], SYSTEM_MEMORY_USED: [2000000] }));
  assert.strictEqual(byId(result)[DISK].title, "shopcluster disk 91% full");
  assert.deepStrictEqual(byId(result)[DISK].evidence, { percent: 91.4, node: "shopcluster-shard-00-00.xy9z0.mongodb.net", processId: SECONDARY_A, average4hPercent: 91.4 });
});

test("the thresholds, the per-node maximums and the tier RAM table come from configuration, with the documented values as defaults", async () => {
  const defaults = config();
  assert.strictEqual(defaults.connectionsWarnPercent, 80);
  assert.strictEqual(defaults.connectionsCriticalPercent, 95);
  assert.strictEqual(defaults.diskWarnPercent, 80);
  assert.strictEqual(defaults.diskCriticalPercent, 90);
  assert.strictEqual(defaults.projectedMemoryLimitPercent, 60);
  assert.deepStrictEqual(defaults.tierMaxConnections, { M10: 1500, M20: 3000, M30: 3000, M40: 6000, M50: 16000, M60: 32000 });
  assert.deepStrictEqual(defaults.tierRamGb, {
    GCP: { M10: 1.7, M20: 3.8, M30: 8, M40: 16, M50: 32, M60: 64, M80: 128 },
    AWS: { M30: 8, M40: 16 },
  });
  const tuned = await read(onAllNodes({ CONNECTIONS: [1200], DISK_PARTITION_SPACE_PERCENT_USED: [60], SYSTEM_MEMORY_USED: [2000000] }), {
    connectionsWarnPercent: 30,
    connectionsCriticalPercent: 70,
    diskWarnPercent: 50,
    diskCriticalPercent: 60,
    tierMaxConnections: { M30: 2000 },
  });
  assert.strictEqual(byId(tuned.result)[CONNECTIONS].severity, "warn");
  assert.strictEqual(byId(tuned.result)[CONNECTIONS].evidence.maxConnections, 2000);
  assert.strictEqual(byId(tuned.result)[DISK].severity, "critical");
});

test("an unknown tier skips the connections check with a note and still checks disk", async () => {
  const { result } = await read(Object.assign({ cluster: clusterBody({ instanceSize: "M30_NVME" }) }, onAllNodes({ DISK_PARTITION_SPACE_PERCENT_USED: [85], CONNECTIONS: [5000] })));
  assert.deepStrictEqual(result.skipped.filter((n) => n.check === "connections"), [{ check: "connections", reason: "unknown_tier", tier: "M30_NVME", provider: "GCP" }]);
  assert.deepStrictEqual(Object.keys(byId(result)), [DISK]);
});

test("the vitals document carries memory, projected memory at the lower tier, connections, disk, CPU and the tier from the probe's numbers", async () => {
  const { result } = await read();
  assert.deepStrictEqual(result.vitals, {
    tier: "M30",
    memoryPercent: 60.7,
    lowerTier: "M20",
    projectedPercent: 122,
    connections: 162,
    maxConnections: 3000,
    diskPercent: 52.9,
    cpuPercent: 7.5,
    queryTargetingObjects: 8,
    queryTargetingScanned: 12,
    replicationLagSeconds: 0,
    oplogWindowHours: 112.5,
    cacheFillPercent: 36.3,
  });
  const atMinimum = await read({ cluster: clusterBody({ instanceSize: "M10" }) });
  assert.strictEqual(atMinimum.result.vitals.projectedPercent, null);
  assert.strictEqual(atMinimum.result.vitals.lowerTier, null);
});

test("INVALID_METRIC_NAME from Atlas is a config error, and a 429 passes through with its Retry-After for the sweep's own handling", async () => {
  const bad = await read({ failure: { getProcessMeasurements: { ok: false, kind: "invalid_metric", status: 400, detail: "Invalid measurement name" } } });
  assert.deepStrictEqual(bad.result, { ok: false, kind: "config_error", status: 400, detail: "Invalid measurement name" });
  const limited = await read({ failure: { getProcessDiskMeasurements: { ok: false, kind: "rate_limited", status: 429, retryAfterSeconds: 90 } } });
  assert.deepStrictEqual(limited.result, { ok: false, kind: "rate_limited", status: 429, retryAfterSeconds: 90 });
  const noCluster = await read({ failure: { getCluster: { ok: false, kind: "http_error", status: 404 } } });
  assert.deepStrictEqual(noCluster.result, { ok: false, kind: "http_error", status: 404 });
});

test("a vitals finding resolves when a complete read no longer reports it, and its resolution carries the observed value", async () => {
  const cfg = config();
  const calm = await read(onAllNodes({ SYSTEM_MEMORY_USED: [2000000], CONNECTIONS: [1200], DISK_PARTITION_SPACE_PERCENT_USED: [52.9] }));
  const resolves = vitalsDetector.shouldResolve(cfg, calm.result);
  [DOWNSCALE, CONNECTIONS, DISK].forEach((id) => assert.strictEqual(resolves({ _id: id }, NOW), true, id));
  assert.deepStrictEqual(vitalsDetector.describeResolution({ _id: DOWNSCALE }, calm.result), {
    observed: "projected memory 47%",
    projectedPercent: 47.1,
    lowerTier: "M20",
  });
  assert.deepStrictEqual(vitalsDetector.describeResolution({ _id: CONNECTIONS }, calm.result), { observed: "connections 40% of the 3000 per-node maximum", percent: 40 });
  assert.deepStrictEqual(vitalsDetector.describeResolution({ _id: DISK }, calm.result), { observed: "disk 53%", percent: 52.9 });
});

test("a check that was skipped or had no data resolves nothing, because absence then says nothing", async () => {
  const cfg = config();
  const unknown = await read({ cluster: clusterBody({ instanceSize: "M30_NVME" }) });
  const resolves = vitalsDetector.shouldResolve(cfg, unknown.result);
  assert.strictEqual(resolves({ _id: DOWNSCALE }, NOW), false);
  assert.strictEqual(resolves({ _id: CONNECTIONS }, NOW), false);
  assert.strictEqual(resolves({ _id: DISK }, NOW), true);
  const noDisk = await read(onAllNodes({ DISK_PARTITION_SPACE_PERCENT_USED: [null] }));
  assert.deepStrictEqual(noDisk.result.skipped, [{ check: "disk", reason: "no_data", tier: "M30", provider: "GCP" }]);
  assert.strictEqual(vitalsDetector.shouldResolve(cfg, noDisk.result)({ _id: DISK }, NOW), false);
});

test("a cluster that has reached its autoscale minimum resolves a downscale finding and says so", async () => {
  const atMinimum = await read({ cluster: clusterBody({ instanceSize: "M10" }) });
  assert.strictEqual(vitalsDetector.shouldResolve(config(), atMinimum.result)({ _id: DOWNSCALE }, NOW), true);
  assert.deepStrictEqual(vitalsDetector.describeResolution({ _id: DOWNSCALE }, atMinimum.result), { observed: "already at the autoscale minimum tier M10" });
});

test("nodes with no memory points give null memory vitals, not 0%, and the downscale check is skipped for want of data", async () => {
  const { result } = await read(onAllNodes({ SYSTEM_MEMORY_USED: [null], SYSTEM_MEMORY_AVAILABLE: [null] }));
  assert.strictEqual(result.vitals.memoryPercent, null);
  assert.strictEqual(result.vitals.projectedPercent, null);
  assert.deepStrictEqual(result.skipped, [{ check: "downscale_blocked", reason: "no_data", tier: "M30", provider: "GCP" }]);
});

test("memory percent needs both the used and the available series; one missing is no reading, not 0%", async () => {
  const { result } = await read(onAllNodes({ SYSTEM_MEMORY_USED: [null] }));
  assert.strictEqual(result.vitals.memoryPercent, null);
});

for (const [label, compute] of [["compute autoscale off (enabled false)", { enabled: false }], ["scale-down off (scaleDownEnabled false)", { scaleDownEnabled: false }]]) {
  test(label + " skips the downscale check with a scale_down_off note: Atlas would not scale down anyway, so no finding and nothing resolves", async () => {
    const { result } = await read({ cluster: clusterBody({ compute }) });
    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(result.skipped.filter((n) => n.check === "downscale_blocked"), [{ check: "downscale_blocked", reason: "scale_down_off", tier: "M30", provider: "GCP" }]);
    assert.deepStrictEqual(result.candidates.filter((c) => c.fingerprint === DOWNSCALE), []);
    assert.strictEqual(vitalsDetector.shouldResolve(config(), result)({ _id: DOWNSCALE }, NOW), false);
  });
}

const TARGETING_OBJECTS = "vitals:shopcluster:targeting_objects";
const TARGETING_SCANNED = "vitals:shopcluster:targeting_scanned";
const LAG = "vitals:shopcluster:replication_lag";
const OPLOG = "vitals:shopcluster:oplog_window";
const CACHE = "vitals:shopcluster:cache_fill";
const PRIMARY_NAME = "shopcluster-shard-00-01.xy9z0.mongodb.net";

function onNode(processId, values) {
  return { values: { [processId]: values } };
}

test("query targeting: documents scanned per returned at or over 1000 on each of the last three points is a warn finding naming the node, the value and the window", async () => {
  const { result } = await read(onNode(PRIMARY, { QUERY_TARGETING_SCANNED_OBJECTS_PER_RETURNED: [20, 1100, 1250, 1300] }));
  const finding = byId(result)[TARGETING_OBJECTS];
  assert.strictEqual(finding.severity, "warn");
  assert.strictEqual(
    finding.title,
    "shopcluster query targeting is poor: 1300 documents scanned per document returned on " + PRIMARY_NAME + ", at or over 1000 for the last 15 minutes (Atlas alerts at 1000; ideal is close to 1)"
  );
  assert.deepStrictEqual(finding.evidence, { metric: "QUERY_TARGETING_SCANNED_OBJECTS_PER_RETURNED", node: PRIMARY_NAME, processId: PRIMARY, value: 1300, points: [1100, 1250, 1300], limit: 1000, windowMinutes: 15 });
  assert.strictEqual(byId(result)[TARGETING_SCANNED], undefined, "the index-keys ratio is its own check and stayed healthy");
});

test("query targeting: one spike is not sustained, so a single bad 5-minute point raises nothing", async () => {
  const { result } = await read(onNode(PRIMARY, { QUERY_TARGETING_SCANNED_OBJECTS_PER_RETURNED: [10, 10, 2000] }));
  assert.strictEqual(byId(result)[TARGETING_OBJECTS], undefined);
});

test("query targeting: a moderate sustained level, 100 up to 1000, is an info posture note on the same finding id, and the index-keys ratio has its own finding", async () => {
  const { result } = await read(onNode(SECONDARY_A, { QUERY_TARGETING_SCANNED_PER_RETURNED: [150, 160, 170] }));
  const note = byId(result)[TARGETING_SCANNED];
  assert.strictEqual(note.severity, "info");
  assert.strictEqual(
    note.title,
    "shopcluster query targeting is above ideal: 170 index keys scanned per document returned on shopcluster-shard-00-00.xy9z0.mongodb.net for the last 15 minutes. A posture note: Atlas alerts at 1000 and ideal is close to 1"
  );
  const worse = await read(onNode(SECONDARY_A, { QUERY_TARGETING_SCANNED_PER_RETURNED: [1500, 1600, 1700] }));
  assert.strictEqual(byId(worse.result)[TARGETING_SCANNED].severity, "warn");
});

test("replication lag: 240 seconds or more sustained on a secondary is warn, an hour or more critical, and the primary is never asked for the series", async () => {
  const warn = await read(onNode(SECONDARY_B, { OPLOG_REPLICATION_LAG_TIME: [300, 300, 310] }));
  assert.strictEqual(byId(warn.result)[LAG].severity, "warn");
  assert.strictEqual(byId(warn.result)[LAG].title, "shopcluster replication lag is 310 s on shopcluster-shard-00-02.xy9z0.mongodb.net, at or over 240 s for the last 15 minutes. Fix: look at the secondary's load and the oplog window.");
  const critical = await read(onNode(SECONDARY_B, { OPLOG_REPLICATION_LAG_TIME: [3700, 3700, 3800] }));
  assert.strictEqual(byId(critical.result)[LAG].severity, "critical");
  const primaryCalls = warn.env.calls.filter((call) => call.operation === "getProcessMeasurements" && call.processId === PRIMARY);
  assert.ok(primaryCalls[0].metrics.indexOf("OPLOG_REPLICATION_LAG_TIME") === -1);
  const one = await read(onNode(SECONDARY_B, { OPLOG_REPLICATION_LAG_TIME: [5, 300, 300] }));
  assert.strictEqual(byId(one.result)[LAG], undefined, "5 s then two high points is not three in a row");
});

test("oplog window: under 24 hours sustained is warn, under 1 hour critical, and the smallest window across the nodes counts", async () => {
  const warn = await read(onNode(SECONDARY_A, { OPLOG_MASTER_TIME: [80000, 80000, 80000] }));
  assert.strictEqual(byId(warn.result)[OPLOG].severity, "warn");
  assert.strictEqual(byId(warn.result)[OPLOG].title, "shopcluster oplog window is down to 22.2 h on shopcluster-shard-00-00.xy9z0.mongodb.net, under 24 h for the last 15 minutes. A secondary that falls behind longer than this needs a full resync.");
  const critical = await read(onNode(SECONDARY_A, { OPLOG_MASTER_TIME: [3000, 3000, 3000] }));
  assert.strictEqual(byId(critical.result)[OPLOG].severity, "critical");
});

test("cache fill: 95% or more sustained is warn, reported as occupancy", async () => {
  const { result } = await read(onNode(PRIMARY, { CACHE_FILL_RATIO: [96, 97, 98] }));
  const finding = byId(result)[CACHE];
  assert.strictEqual(finding.severity, "warn");
  assert.strictEqual(finding.title, "shopcluster WiredTiger cache is 98% full on " + PRIMARY_NAME + ", at or over 95% for the last 15 minutes. This is occupancy only: eviction and waits were not measured");
  assert.strictEqual(byId((await read(onNode(PRIMARY, { CACHE_FILL_RATIO: [90, 99, 99] }))).result)[CACHE], undefined);
});

test("healthy numbers give the all-quiet checks in the documented order with their values, and no health finding", async () => {
  const { result } = await read();
  assert.deepStrictEqual(Object.keys(byId(result)), [DOWNSCALE]);
  assert.deepStrictEqual(result.checks, [
    { label: "replication lag", value: "0 s" },
    { label: "oplog window", value: "112.5 h" },
    { label: "cache fill", value: "36.3%" },
    { label: "disk", value: "53%" },
    { label: "connections", value: "162 of 3000" },
    { label: "query targeting", value: "12 index keys and 8 documents scanned per returned" },
  ]);
});

test("a check that raised a finding is not on the all-quiet list, and a series with no data is skipped, not claimed", async () => {
  const { result } = await read(Object.assign({}, onNode(PRIMARY, { CACHE_FILL_RATIO: [96, 97, 98], OPLOG_MASTER_TIME: [null] }), {}));
  const labels = result.checks.map((check) => check.label);
  assert.ok(labels.indexOf("cache fill") === -1);
  assert.ok(labels.indexOf("oplog window") !== -1, "the other nodes still reported a window");
  const none = await read({ values: { [PRIMARY]: { OPLOG_MASTER_TIME: [null] }, [SECONDARY_A]: { OPLOG_MASTER_TIME: [null] }, [SECONDARY_B]: { OPLOG_MASTER_TIME: [null] } } });
  assert.ok(none.result.checks.map((check) => check.label).indexOf("oplog window") === -1);
  assert.ok(none.result.skipped.some((note) => note.check === "oplog_window" && note.reason === "no_data"));
  assert.strictEqual(vitalsDetector.shouldResolve(config(), none.result)({ _id: OPLOG }, NOW), false);
});

test("resolutions of the new checks say what the numbers are now", async () => {
  const { result } = await read();
  const say = (id) => vitalsDetector.describeResolution({ _id: id }, result, config()).observed;
  assert.strictEqual(say(TARGETING_OBJECTS), "8 documents scanned per document returned");
  assert.strictEqual(say(TARGETING_SCANNED), "12 index keys scanned per document returned");
  assert.strictEqual(say(LAG), "replication lag 0 s");
  assert.strictEqual(say(OPLOG), "oplog window 112.5 h");
  assert.strictEqual(say(CACHE), "cache fill 36.3%");
});

test("a lag finding is not cleared by the other secondary alone: an unread secondary leaves the check partial and unclaimed", async () => {
  const { result } = await read({ values: { [SECONDARY_A]: { OPLOG_REPLICATION_LAG_TIME: [null, null, null] }, [SECONDARY_B]: { OPLOG_REPLICATION_LAG_TIME: [2, 2, 2] } } });
  const lagId = "vitals:shopcluster:replication_lag";
  assert.strictEqual(byId(result)[lagId], undefined);
  assert.strictEqual(vitalsDetector.shouldResolve(config(), result)({ _id: lagId }), false);
  assert.strictEqual(result.checks.find((c) => c.label === "replication lag").value, "2 s (1 of 2 nodes read)");
});

test("disk and connections are not cleared while a node that could carry them is unread", async () => {
  const { result } = await read({ values: { [PRIMARY]: { DISK_PARTITION_SPACE_PERCENT_USED: [null], CONNECTIONS: [null] } } });
  const resolves = vitalsDetector.shouldResolve(config(), result);
  assert.strictEqual(resolves({ _id: DISK }), false);
  assert.strictEqual(resolves({ _id: CONNECTIONS }), false);
  assert.deepStrictEqual(result.checks.filter((c) => c.label === "disk" || c.label === "connections").map((c) => c.value), ["53% (2 of 3 nodes read)", "162 of 3000 (2 of 3 nodes read)"]);
});

const blank = (count) => Array.from({ length: count }, () => null);

test("sustained means three consecutive fresh points: one reading, readings with a gap and old readings raise nothing and clear nothing", async () => {
  const cases = {
    "one usable point": [3900, null, null],
    "a gap": [3900, null, 3900, 3900],
    "old readings": [3900, 3900, 3900].concat(blank(4)),
  };
  for (const name of Object.keys(cases)) {
    const { result } = await read({ values: { [SECONDARY_A]: { OPLOG_REPLICATION_LAG_TIME: cases[name] } } });
    assert.strictEqual(byId(result)[LAG], undefined, name);
    assert.strictEqual(vitalsDetector.shouldResolve(config(), result)({ _id: LAG }), false, name);
  }
  const { result } = await read({ values: { [SECONDARY_A]: { OPLOG_REPLICATION_LAG_TIME: [null, 3900, 3900, 3900] } } });
  assert.strictEqual(byId(result)[LAG].severity, "critical");
});

test("an average with no fresh point is not read", async () => {
  const { result } = await read({ values: { [PRIMARY]: { DISK_PARTITION_SPACE_PERCENT_USED: [99].concat(blank(6)) } } });
  assert.strictEqual(byId(result)[DISK], undefined);
  assert.strictEqual(vitalsDetector.shouldResolve(config(), result)({ _id: DISK }), false);
});

test("a full cache is reported as occupancy: eviction and slowdown were not measured", async () => {
  const { result } = await read({ values: { [PRIMARY]: { CACHE_FILL_RATIO: [96, 97, 98] } } });
  const title = byId(result)["vitals:shopcluster:cache_fill"].title;
  assert.ok(!/are made to evict, which slows/.test(title), title);
  assert.match(title, /eviction and waits were not measured/);
});

test("three high samples on one node outweigh 45 calm samples, a spike stays quiet and gaps cannot clear a finding", async () => {
  const { result } = await read({ values: {
    [PRIMARY]: { DISK_PARTITION_SPACE_PERCENT_USED: Array(45).fill(60).concat(96, 96, 96), CONNECTIONS: [100, 100, 3000] },
    [SECONDARY_B]: { DISK_PARTITION_SPACE_PERCENT_USED: [81, 81, 99], CONNECTIONS: Array(45).fill(100).concat(2900, 2900, 2900) },
  } });
  assert.strictEqual(byId(result)[DISK].severity, "critical");
  assert.strictEqual(byId(result)[DISK].evidence.average4hPercent, 62.3);
  assert.strictEqual(byId(result)[DISK].evidence.percent, 96);
  assert.strictEqual(result.vitals.diskPercent, 99);
  assert.match(result.facts[1], /99% full/);
  assert.strictEqual(byId(result)[CONNECTIONS].evidence.connections, 2900);
  assert.strictEqual(result.vitals.connections, 3000);
  assert.strictEqual(byId(result)[CONNECTIONS].severity, "critical");
  assert.strictEqual(byId(result)[CONNECTIONS].evidence.average4hConnections, 275);
  const gap = await read({ values: { [PRIMARY]: { DISK_PARTITION_SPACE_PERCENT_USED: [96, null, 96, 96], CONNECTIONS: [100, 100, 3000] } } });
  assert.ok(!byId(gap.result)[CONNECTIONS]);
  assert.ok(!byId(gap.result)[DISK]);
  assert.strictEqual(vitalsDetector.shouldResolve(config(), gap.result)({ _id: DISK }, NOW), false);
});

test("an old response cannot make stale capacity readings current by reporting an old end time", async () => {
  const env = vitalsEnv(onAllNodes({ DISK_PARTITION_SPACE_PERCENT_USED: [96] }));
  env.processes.results.forEach((p) => { p.lastPing = new Date(NOW + 3600000).toISOString(); });
  const result = await vitalsDetector.read({ reader: vitalsReader(env) }, config(), {}, NOW + 3600000);
  assert.ok(!byId(result)[DISK]);
  assert.strictEqual(vitalsDetector.shouldResolve(config(), result)({ _id: DISK }, NOW), false);
});

test("repeated timestamps cannot open or clear replication lag", async () => {
  const reader = vitalsReader(vitalsEnv({ values: { [SECONDARY_A]: { OPLOG_REPLICATION_LAG_TIME: [3900, 3900, 3900] } } }));
  const measure = reader.getProcessMeasurements;
  reader.getProcessMeasurements = async (params) => {
    const response = await measure(params);
    if (params.processId === SECONDARY_A) {
      const lag = response.body.measurements.find((m) => m.name === "OPLOG_REPLICATION_LAG_TIME");
      lag.dataPoints[0].timestamp = lag.dataPoints[1].timestamp;
    }
    return response;
  };
  const result = await vitalsDetector.read({ reader }, config(), {}, NOW);
  assert.strictEqual(byId(result)[LAG], undefined);
  assert.strictEqual(vitalsDetector.shouldResolve(config(), result)({ _id: LAG }), false);
});

test("future-dated samples cannot open or clear a critical disk finding", async () => {
  const env = vitalsEnv(onAllNodes({ DISK_PARTITION_SPACE_PERCENT_USED: [96] }));
  const result = await vitalsDetector.read({ reader: vitalsReader(env, { t: NOW + 3600000 }) }, config(), {}, NOW);
  assert.ok(!byId(result)[DISK]);
  assert.strictEqual(vitalsDetector.shouldResolve(config(), result)({ _id: DISK }, NOW), false);
});

test("a clock a little behind Atlas, or points a second off the five-minute grid, never hides a full disk", async () => {
  const cases = { "one second ahead": [600000, 300000, 0].map((ago) => NOW + 1000 - ago), "a second off the grid": [601000, 299000, 0].map((ago) => NOW - ago) };
  for (const name of Object.keys(cases)) {
    const inner = vitalsReader(vitalsEnv(onAllNodes({ DISK_PARTITION_SPACE_PERCENT_USED: [96] })));
    const reader = Object.assign({}, inner, {
      async getProcessDiskMeasurements(params) {
        const answer = await inner.getProcessDiskMeasurements(params);
        answer.body.measurements[0].dataPoints.forEach((point, i) => { point.timestamp = new Date(cases[name][i]).toISOString(); });
        return answer;
      },
    });
    const result = await vitalsDetector.read({ reader }, config(), {}, NOW);
    assert.strictEqual((byId(result)[DISK] || {}).severity, "critical", name);
  }
});

test("a router beside a mongod shares its name, and the finding holds the busy process's own id and average", async () => {
  const ROUTER = PRIMARY.replace("27017", "27016");
  const env = vitalsEnv({ values: { [ROUTER]: { CONNECTIONS: [2750] }, [PRIMARY]: { CONNECTIONS: [40] } } });
  const mongod = env.processes.results.find((item) => item.id === PRIMARY);
  env.processes.results.push(Object.assign({}, mongod, { id: ROUTER, port: 27016, typeName: "SHARD_MONGOS" }));
  const evidence = byId((await read(env)).result)[CONNECTIONS].evidence;
  assert.deepStrictEqual([evidence.node, evidence.processId, evidence.connections, evidence.average4hConnections], [mongod.userAlias, ROUTER, 2750, 2750]);
});
