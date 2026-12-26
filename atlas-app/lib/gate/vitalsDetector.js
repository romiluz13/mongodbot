"use strict";

const { isArray } = require("./gateShared");
const { readPages } = require("./securityDetectors");

// Atlas documents Projected Memory Utilization against a 60% limit for scaling down
// (cluster-autoscaling-compute-core, "Conditions for Scaling Down").
const DEFAULT_PROJECTED_MEMORY_LIMIT_PERCENT = 60;

// Maximum connections per node by tier, from the Atlas limits page ("Atlas Cluster Limits", connection limits).
const DEFAULT_TIER_MAX_CONNECTIONS = { M10: 1500, M20: 3000, M30: 3000, M40: 6000, M50: 16000, M60: 32000 };
const DEFAULT_THRESHOLDS = { connectionsWarnPercent: 80, connectionsCriticalPercent: 95, diskWarnPercent: 80, diskCriticalPercent: 90 };

// Tier RAM in GB per provider: GCP from the Atlas GCP "Cluster Configuration Options" page, AWS M30 and M40 from the AWS page.
// A provider or tier that is absent skips the downscale check; this detector never guesses a RAM figure.
const DEFAULT_TIER_RAM_GB = {
  GCP: { M10: 1.7, M20: 3.8, M30: 8, M40: 16, M50: 32, M60: 64, M80: 128 },
  AWS: { M30: 8, M40: 16 },
};
// The tiers in ascending order; the next lower tier of one is its neighbour here.
const TIER_ORDER = ["M10", "M20", "M30", "M40", "M50", "M60", "M80"];

const GRANULARITY = "PT5M";
const PERIOD = "PT4H";
const PROCESS_METRICS = [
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
// A secondary's series: the primary's answer to "all metrics" has none, so the primary is never asked for it.
const SECONDARY_METRIC = "OPLOG_REPLICATION_LAG_TIME";
const PRIMARY_TYPE = "REPLICA_PRIMARY";
// A health series counts when its last three 5-minute points are consecutive, fresh and each past the limit.
const SUSTAINED_POINTS = 3;
const SUSTAINED_MINUTES = 15;
const POINT_MS = 5 * 60000;
const DISK_METRICS = ["DISK_PARTITION_SPACE_PERCENT_USED"];
const DISK_PARTITION = "data";
const PAGE_SIZE = 500;
const MAX_PAGES = 5;
const NODE_LABEL = /^(shard|config)-\d+-\d+\./;

// Memory measurements arrive in the unit the series names. SYSTEM_MEMORY_USED comes in KILOBYTES, and KILOBYTES is taken as 1024 bytes.
const BYTES_PER_UNIT = { BYTES: 1, KILOBYTES: 1024, MEGABYTES: 1048576, GIGABYTES: 1073741824 };
// The worked example in the Atlas documentation treats a tier's GB as 1e9 bytes.
const BYTES_PER_GB = 1e9;

// The Functions runtime scan rejects Math, so rounding is a remainder computation (values here are never negative).
function roundTo(value, places) {
  const scale = places === 0 ? 1 : 10;
  const shifted = value * scale + 0.5;
  return (shifted - (shifted % 1)) / scale;
}

function average(dataPoints) {
  let sum = 0;
  let count = 0;
  (isArray(dataPoints) ? dataPoints : []).forEach((point) => {
    if (point && typeof point.value === "number") {
      sum += point.value;
      count++;
    }
  });
  return count === 0 ? null : sum / count;
}

function failure(read) {
  const out = { ok: false, kind: read.kind === "invalid_metric" ? "config_error" : read.kind };
  if (read.status !== undefined) out.status = read.status;
  if (read.address !== undefined) out.address = read.address;
  if (read.retryAfterSeconds !== undefined) out.retryAfterSeconds = read.retryAfterSeconds;
  if (read.detail !== undefined) out.detail = read.detail;
  return out;
}

function clusterFacts(body) {
  const specs = body && isArray(body.replicationSpecs) ? body.replicationSpecs[0] : null;
  const regions = specs && isArray(specs.regionConfigs) ? specs.regionConfigs : [];
  const region = regions.filter((r) => r && r.electableSpecs && r.electableSpecs.instanceSize)[0];
  if (!region) return null;
  let configuredNodes = 0;
  body.replicationSpecs.forEach((spec) => {
    if (!spec || !isArray(spec.regionConfigs)) return;
    spec.regionConfigs.forEach((entry) => {
      if (!entry) return;
      [entry.electableSpecs, entry.readOnlySpecs, entry.analyticsSpecs].forEach((group) => {
        if (group && typeof group.nodeCount === "number") configuredNodes += group.nodeCount;
      });
    });
  });
  const compute = region.autoScaling && region.autoScaling.compute ? region.autoScaling.compute : {};
  return {
    configuredNodes,
    tier: region.electableSpecs.instanceSize,
    provider: region.providerName,
    version: body.mongoDBVersion,
    diskSizeGB: region.electableSpecs.diskSizeGB,
    minTier: compute.minInstanceSize,
    scaleDownOn: compute.enabled === true && compute.scaleDownEnabled === true,
  };
}

async function readProcesses(deps, config) {
  const items = [];
  for (let pageNum = 1; ; pageNum++) {
    if (pageNum > MAX_PAGES) return { ok: false, kind: "page_cap" };
    const page = await deps.reader.listGroupProcesses({ groupId: config.groupId, pageNum, itemsPerPage: PAGE_SIZE, includeCount: false });
    if (!page.ok) return failure(page);
    const results = page.body && page.body.results;
    if (!isArray(results)) return { ok: false, kind: "bad_response" };
    results.forEach((result) => items.push(result));
    if (results.length < PAGE_SIZE) break;
  }
  const prefix = config.clusterName.toLowerCase() + "-";
  const aliasOf = (p) => p.userAlias.toLowerCase();
  const under = items.filter((p) => p && typeof p.userAlias === "string" && aliasOf(p).indexOf(prefix) === 0);
  // Atlas documents userAlias only as a node label. Labels seen are <cluster>-shard-NN-NN or <cluster>-config-NN-NN, so any other remainder may be a
  // longer-named cluster's node ("shop-test-shard-00-00" begins like a node of "shop"), and the project's cluster names decide.
  if (under.every((p) => NODE_LABEL.test(aliasOf(p).slice(prefix.length)))) return { ok: true, processes: under };
  const clusters = await readPages((pageNum) => deps.reader.listClusters({ groupId: config.groupId, pageNum, itemsPerPage: PAGE_SIZE, includeCount: false }));
  if (!clusters.ok) return clusters;
  const longer = clusters.items.map((cluster) => String(cluster.name).toLowerCase() + "-").filter((other) => other.length > prefix.length && other.indexOf(prefix) === 0);
  return { ok: true, processes: under.filter((p) => !longer.some((other) => aliasOf(p).indexOf(other) === 0)) };
}

// The numeric points of a series with their times, or none when the newest is older than the sustained window at the end of the answer.
// The clocks of Atlas and of this check can differ a little, so a point up to one sample ahead counts; one further ahead makes the series unusable.
function freshPoints(dataPoints, end, at) {
  const points = [];
  (isArray(dataPoints) ? dataPoints : []).forEach((point) => {
    if (point && typeof point.value === "number") points.push({ t: Date.parse(point.timestamp), value: point.value });
  });
  return points.length > 0 && points.every((point) => point.t < at + POINT_MS) && end - points[points.length - 1].t <= SUSTAINED_MINUTES * 60000 ? points : [];
}

const nextSample = (gap) => gap > POINT_MS / 2 && gap < POINT_MS * 1.5;

// The last three values, only when no 5-minute point is missing between them.
function sustainedValues(points) {
  const last = points.slice(-SUSTAINED_POINTS);
  const consecutive = last.length === SUSTAINED_POINTS && last.every((point, i) => i === 0 || nextSample(point.t - last[i - 1].t));
  return consecutive ? last.map((point) => point.value) : [];
}

async function readProcessAverages(deps, config, atlasHost, at) {
  const processId = atlasHost.id;
  const metrics = atlasHost.typeName === PRIMARY_TYPE ? PROCESS_METRICS : PROCESS_METRICS.concat(SECONDARY_METRIC);
  const measured = await deps.reader.getProcessMeasurements({ groupId: config.groupId, processId, granularity: GRANULARITY, period: PERIOD, metrics });
  if (!measured.ok) return failure(measured);
  const disk = await deps.reader.getProcessDiskMeasurements({
    groupId: config.groupId,
    processId,
    partitionName: DISK_PARTITION,
    granularity: GRANULARITY,
    period: PERIOD,
    metrics: DISK_METRICS,
  });
  if (!disk.ok) return failure(disk);
  const out = {};
  for (const body of [measured.body, disk.body]) {
    const reported = Date.parse(body.end);
    const end = reported > at ? reported : at;
    for (const measurement of body.measurements || []) {
      const points = freshPoints(measurement.dataPoints, end, at);
      out[measurement.name] = { value: average(points), units: measurement.units, recent: sustainedValues(points) };
    }
  }
  return { ok: true, averages: out };
}

function bytesOf(entry) {
  if (!entry || entry.value === null) return null;
  const perUnit = BYTES_PER_UNIT[entry.units];
  return perUnit === undefined ? undefined : entry.value * perUnit;
}

function averageOf(entry) {
  return entry && entry.value !== null ? entry.value : null;
}

function maxOf(values) {
  const present = values.filter((v) => v !== null && v !== undefined);
  return present.length === 0 ? null : present.reduce((a, b) => (b > a ? b : a));
}

// Projected Memory Utilization at the lower tier: (memory used - WiredTiger cache used + 80% of the lower tier's max cache) / lower tier RAM.
// The default WiredTiger cache is max(50% of (RAM - 1 GB), 0.256 GB).
function projectedPercent(usedBytes, cacheBytes, lowerRamGb) {
  const ramBytes = lowerRamGb * BYTES_PER_GB;
  const half = 0.5 * (ramBytes - BYTES_PER_GB);
  const maxCache = half > 0.256 * BYTES_PER_GB ? half : 0.256 * BYTES_PER_GB;
  return ((usedBytes - cacheBytes + 0.8 * maxCache) / ramBytes) * 100;
}

function factsOf(averages) {
  const used = bytesOf(averages.SYSTEM_MEMORY_USED);
  const available = bytesOf(averages.SYSTEM_MEMORY_AVAILABLE);
  const cache = bytesOf(averages.CACHE_USED_BYTES);
  if (used === undefined || available === undefined || cache === undefined) return null;
  return {
    used,
    available,
    cache,
    connections: averageOf(averages.CONNECTIONS),
    cpu: averageOf(averages.SYSTEM_NORMALIZED_CPU_USER),
    disk: averageOf(averages.DISK_PARTITION_SPACE_PERCENT_USED),
    series: {
      connections: recentOf(averages.CONNECTIONS),
      disk: recentOf(averages.DISK_PARTITION_SPACE_PERCENT_USED),
      targetingScanned: recentOf(averages.QUERY_TARGETING_SCANNED_PER_RETURNED),
      targetingObjects: recentOf(averages.QUERY_TARGETING_SCANNED_OBJECTS_PER_RETURNED),
      lag: recentOf(averages.OPLOG_REPLICATION_LAG_TIME),
      oplogWindow: recentOf(averages.OPLOG_MASTER_TIME),
      cacheFill: recentOf(averages.CACHE_FILL_RATIO),
    },
  };
}

function recentOf(entry) {
  return entry && isArray(entry.recent) ? entry.recent : [];
}

function capacity(nodes, key, warn, critical) {
  const { latest, bad } = seriesCheck(nodes, key, "high", critical);
  const breach = bad || seriesCheck(nodes, key, "high", warn).bad;
  if (!breach) return { value: latest, severity: null };
  const node = nodes.find((item) => item.processId === breach.processId);
  return { latest, value: breach.value, severity: bad ? "critical" : "warn", node: node.name, processId: node.processId, average: roundTo(node[key], 1) };
}

// Connections against the tier's documented per-node maximum; a tier with no documented maximum is skipped, not guessed.
function checkConnections(config, cluster, nodes) {
  const max = config.tierMaxConnections[cluster.tier];
  if (max === undefined) return { skipped: { check: "connections", reason: "unknown_tier", tier: cluster.tier, provider: cluster.provider } };
  const { value: busiest, latest, severity, node, processId, average } = capacity(nodes, "connections", max * config.connectionsWarnPercent / 100, max * config.connectionsCriticalPercent / 100);
  if (busiest === null) return { skipped: { check: "connections", reason: "no_data", tier: cluster.tier, provider: cluster.provider } };
  const percent = (busiest * 100) / max;
  if (severity === null) return { max, busiest, percent };
  return {
    max,
    busiest: latest,
    percent: (latest * 100) / max,
    candidate: {
      fingerprint: "vitals:" + config.clusterName + ":connections",
      severity,
      title: config.clusterName + " connections at " + roundTo(percent, 0) + "% of the " + max + " per-node maximum (" + cluster.tier + ")",
      evidence: { tier: cluster.tier, maxConnections: max, connections: roundTo(busiest, 1), percent: roundTo(percent, 1), node, processId, average4hConnections: average },
    },
  };
}

function checkDisk(config, cluster, nodes) {
  const { value: fullest, latest, severity, node, processId, average } = capacity(nodes, "disk", config.diskWarnPercent, config.diskCriticalPercent);
  if (fullest === null) return { skipped: { check: "disk", reason: "no_data", tier: cluster.tier, provider: cluster.provider } };
  if (severity === null) return { percent: fullest };
  return {
    percent: latest,
    candidate: {
      fingerprint: "vitals:" + config.clusterName + ":disk",
      severity,
      title: config.clusterName + " disk " + roundTo(fullest, 0) + "% full",
      evidence: { percent: roundTo(fullest, 1), node, processId, average4hPercent: average },
    },
  };
}

// One series across the nodes. "high" is bad when a point is at or over the limit, "low" when it is under. latest is the worst node's newest point
// (what the all-quiet line shows); bad is the worst node whose every recent point is past the limit, or null.
function seriesCheck(nodes, key, direction, limit) {
  const past = (value) => (direction === "high" ? value >= limit : value < limit);
  const worse = (a, b) => (direction === "high" ? b > a : b < a);
  let latest = null;
  let bad = null;
  nodes.forEach((node) => {
    const points = node.series[key];
    if (points.length === 0) return;
    const newest = points[points.length - 1];
    if (latest === null || worse(latest, newest)) latest = newest;
    if (points.every(past) && (bad === null || worse(bad.value, newest))) bad = { node: node.name, processId: node.processId, value: newest, points };
  });
  return { latest, bad };
}

function noData(check, cluster) {
  return { skipped: { check, reason: "no_data", tier: cluster.tier, provider: cluster.provider } };
}

function targetingCheck(config, cluster, nodes, key, check, metric, thing) {
  const strong = seriesCheck(nodes, key, "high", config.queryTargetingWarn);
  const found = strong.bad ? strong : seriesCheck(nodes, key, "high", config.queryTargetingNote);
  if (found.latest === null) return noData(check, cluster);
  if (found.bad === null) return { latest: found.latest };
  const bad = found.bad;
  const warn = strong.bad !== null;
  const value = roundTo(bad.value, 0);
  const head = config.clusterName + " query targeting is ";
  return {
    latest: found.latest,
    candidate: {
      fingerprint: "vitals:" + config.clusterName + ":" + check,
      severity: warn ? "warn" : "info",
      title: warn
        ? head + "poor: " + value + " " + thing + " scanned per document returned on " + bad.node + ", at or over " + config.queryTargetingWarn + " for the last " + SUSTAINED_MINUTES + " minutes (Atlas alerts at " + config.queryTargetingWarn + "; ideal is close to 1)"
        : head + "above ideal: " + value + " " + thing + " scanned per document returned on " + bad.node + " for the last " + SUSTAINED_MINUTES + " minutes. A posture note: Atlas alerts at " + config.queryTargetingWarn + " and ideal is close to 1",
      evidence: { metric, node: bad.node, processId: bad.processId, value, points: bad.points.map((point) => roundTo(point, 0)), limit: warn ? config.queryTargetingWarn : config.queryTargetingNote, windowMinutes: SUSTAINED_MINUTES },
    },
  };
}

function lagCheck(config, cluster, nodes) {
  const critical = seriesCheck(nodes, "lag", "high", config.replicationLagCriticalSeconds);
  const found = critical.bad ? critical : seriesCheck(nodes, "lag", "high", config.replicationLagWarnSeconds);
  if (found.latest === null) return noData("replication_lag", cluster);
  if (found.bad === null) return { latest: found.latest };
  const bad = found.bad;
  return {
    latest: found.latest,
    candidate: {
      fingerprint: "vitals:" + config.clusterName + ":replication_lag",
      severity: critical.bad ? "critical" : "warn",
      title: config.clusterName + " replication lag is " + roundTo(bad.value, 0) + " s on " + bad.node + ", at or over " + config.replicationLagWarnSeconds + " s for the last " + SUSTAINED_MINUTES + " minutes. Fix: look at the secondary's load and the oplog window.",
      evidence: { node: bad.node, processId: bad.processId, seconds: roundTo(bad.value, 1), points: bad.points.map((point) => roundTo(point, 1)), warnSeconds: config.replicationLagWarnSeconds, windowMinutes: SUSTAINED_MINUTES },
    },
  };
}

function oplogCheck(config, cluster, nodes) {
  const hours = (seconds) => seconds / 3600;
  const critical = seriesCheck(nodes, "oplogWindow", "low", config.oplogWindowCriticalHours * 3600);
  const found = critical.bad ? critical : seriesCheck(nodes, "oplogWindow", "low", config.oplogWindowWarnHours * 3600);
  if (found.latest === null) return noData("oplog_window", cluster);
  if (found.bad === null) return { latest: found.latest };
  const bad = found.bad;
  return {
    latest: found.latest,
    candidate: {
      fingerprint: "vitals:" + config.clusterName + ":oplog_window",
      severity: critical.bad ? "critical" : "warn",
      title: config.clusterName + " oplog window is down to " + roundTo(hours(bad.value), 1) + " h on " + bad.node + ", under " + config.oplogWindowWarnHours + " h for the last " + SUSTAINED_MINUTES + " minutes. A secondary that falls behind longer than this needs a full resync.",
      evidence: { node: bad.node, processId: bad.processId, hours: roundTo(hours(bad.value), 1), points: bad.points.map((point) => roundTo(hours(point), 1)), warnHours: config.oplogWindowWarnHours, windowMinutes: SUSTAINED_MINUTES },
    },
  };
}

function cacheCheck(config, cluster, nodes) {
  const { latest, bad } = seriesCheck(nodes, "cacheFill", "high", config.cacheFillWarnPercent);
  if (latest === null) return noData("cache_fill", cluster);
  if (bad === null) return { latest };
  return {
    latest,
    candidate: {
      fingerprint: "vitals:" + config.clusterName + ":cache_fill",
      severity: "warn",
      title: config.clusterName + " WiredTiger cache is " + roundTo(bad.value, 0) + "% full on " + bad.node + ", at or over " + config.cacheFillWarnPercent + "% for the last " + SUSTAINED_MINUTES + " minutes. This is occupancy only: eviction and waits were not measured",
      evidence: { node: bad.node, processId: bad.processId, percent: roundTo(bad.value, 1), points: bad.points.map((point) => roundTo(point, 1)), warnPercent: config.cacheFillWarnPercent, windowMinutes: SUSTAINED_MINUTES },
    },
  };
}

// The downscale check: a result with a candidate, with nothing to say, or with a skip note saying why Atlas's rule cannot be applied.
function checkDownscale(config, cluster, nodes) {
  const note = (reason) => ({ skipped: { check: "downscale_blocked", reason, tier: cluster.tier, provider: cluster.provider } });
  // Atlas does not scale down when compute autoscaling or its scale-down is off, so "can't scale down" would mislead.
  if (!cluster.scaleDownOn) return note("scale_down_off");
  const tierIndex = TIER_ORDER.indexOf(cluster.tier);
  const minIndex = TIER_ORDER.indexOf(cluster.minTier);
  if (cluster.minTier === undefined) return note("no_autoscale_minimum");
  if (tierIndex === -1 || minIndex === -1) return note("unknown_tier");
  if (tierIndex <= minIndex) return {};
  const lowerTier = TIER_ORDER[tierIndex - 1];
  const lowerRamGb = (config.tierRamGb[cluster.provider] || {})[lowerTier];
  if (lowerRamGb === undefined) return note("unknown_tier");
  let worst = null;
  nodes.forEach((node) => {
    if (node.used === null || node.cache === null) return;
    const projected = projectedPercent(node.used, node.cache, lowerRamGb);
    if (worst === null || projected > worst.projected) worst = { projected, used: node.used, cache: node.cache };
  });
  if (worst === null) return note("no_data");
  const projected = { lowerTier, percent: worst.projected };
  if (worst.projected < config.projectedMemoryLimitPercent) return projected;
  return {
    lowerTier,
    percent: worst.projected,
    candidate: {
      fingerprint: "vitals:" + config.clusterName + ":downscale_blocked",
      severity: "warn",
      title: config.clusterName + " can't scale down to " + lowerTier + ": projected memory " + roundTo(worst.projected, 0) + "% (Atlas needs under " + config.projectedMemoryLimitPercent + "%)",
      evidence: { tier: cluster.tier, lowerTier, lowerTierRamGb: lowerRamGb, projectedPercent: roundTo(worst.projected, 1), usedBytes: worst.used, cacheBytes: worst.cache },
    },
  };
}

async function read(deps, config, state, at) {
  const described = await deps.reader.getCluster({ groupId: config.groupId, clusterName: config.clusterName });
  if (!described.ok) return failure(described);
  const cluster = clusterFacts(described.body);
  if (!cluster) return { ok: false, kind: "bad_response" };
  const listed = await readProcesses(deps, config);
  if (!listed.ok) return listed;
  const nodes = [];
  for (const atlasHost of listed.processes) {
    const got = await readProcessAverages(deps, config, atlasHost, at);
    if (!got.ok) return got;
    const facts = factsOf(got.averages);
    if (facts === null) return { ok: false, kind: "bad_response" };
    // A router and a mongod on one machine have the same userAlias; the process id tells them apart.
    facts.name = atlasHost.userAlias;
    facts.processId = atlasHost.id;
    facts.type = atlasHost.typeName;
    nodes.push(facts);
  }
  const candidates = [];
  const skipped = [];
  const downscale = checkDownscale(config, cluster, nodes);
  const connections = checkConnections(config, cluster, nodes);
  const disk = checkDisk(config, cluster, nodes);
  const targetingObjects = targetingCheck(config, cluster, nodes, "targetingObjects", "targeting_objects", "QUERY_TARGETING_SCANNED_OBJECTS_PER_RETURNED", "documents");
  const targetingScanned = targetingCheck(config, cluster, nodes, "targetingScanned", "targeting_scanned", "QUERY_TARGETING_SCANNED_PER_RETURNED", "index keys");
  const lag = lagCheck(config, cluster, nodes);
  const oplog = oplogCheck(config, cluster, nodes);
  const cache = cacheCheck(config, cluster, nodes);
  // "Nothing wrong" speaks for every node that carries a measurement (a mongos holds no data), so one unread node leaves its check partial:
  // its finding stays, and the all-quiet line says how many nodes it speaks for.
  const dataNodes = nodes.filter((node) => node.type !== "SHARD_MONGOS");
  const secondaries = dataNodes.filter((node) => !/PRIMARY$/.test(node.type));
  const point = (key) => (node) => node.series[key].length > 0;
  [
    ["downscale_blocked", downscale, downscale.lowerTier === undefined ? [] : dataNodes, (node) => node.used !== null && node.cache !== null],
    ["connections", connections, dataNodes, point("connections")],
    ["disk", disk, dataNodes, point("disk")],
    ["targeting_objects", targetingObjects, dataNodes, point("targetingObjects")],
    ["targeting_scanned", targetingScanned, dataNodes, point("targetingScanned")],
    ["replication_lag", lag, secondaries, point("lag")],
    ["oplog_window", oplog, dataNodes, point("oplogWindow")],
    ["cache_fill", cache, dataNodes, point("cacheFill")],
  ].forEach(([name, check, relevant, has]) => {
    const readCount = relevant.filter(has).length;
    const expected = (name === "connections" || name === "disk") && cluster.configuredNodes > relevant.length ? cluster.configuredNodes : relevant.length;
    if (readCount < expected && !check.skipped) {
      if (check.candidate) check.candidate.partialCoverage = true;
      check.skipped = { check: name, reason: "partial_data", tier: cluster.tier, provider: cluster.provider };
      check.coverage = " (" + readCount + " of " + expected + " nodes read)";
    }
    if (check.candidate) candidates.push(check.candidate);
    if (check.skipped) skipped.push(check.skipped);
  });
  const memory = maxOf(nodes.map((node) => (node.used !== null && node.available !== null && node.used + node.available > 0 ? (node.used * 100) / (node.used + node.available) : null)));
  const cpu = maxOf(nodes.map((node) => node.cpu));
  const vitals = {
    tier: cluster.tier,
    memoryPercent: memory === null ? null : roundTo(memory, 1),
    lowerTier: downscale.lowerTier === undefined ? null : downscale.lowerTier,
    projectedPercent: downscale.percent === undefined ? null : roundTo(downscale.percent, 1),
    connections: connections.busiest === undefined ? null : roundTo(connections.busiest, 1),
    maxConnections: connections.max === undefined ? null : connections.max,
    diskPercent: disk.percent === undefined ? null : roundTo(disk.percent, 1),
    cpuPercent: cpu === null ? null : roundTo(cpu, 1),
    queryTargetingObjects: valueOrNull(targetingObjects.latest, 1),
    queryTargetingScanned: valueOrNull(targetingScanned.latest, 1),
    replicationLagSeconds: valueOrNull(lag.latest, 1),
    oplogWindowHours: oplog.latest === undefined ? null : roundTo(oplog.latest / 3600, 1),
    cacheFillPercent: valueOrNull(cache.latest, 1),
  };
  // Only a check that read data and found nothing is listed, so the brief never claims one that raised a finding or had no data.
  const checks = [];
  const fine = (check, value) => {
    if (!check.candidate && value !== null) return value + (check.coverage || "");
    return null;
  };
  const addCheck = (label, text) => {
    if (text !== null) checks.push({ label, value: text });
  };
  addCheck("replication lag", fine(lag, vitals.replicationLagSeconds === null ? null : vitals.replicationLagSeconds + " s"));
  addCheck("oplog window", fine(oplog, vitals.oplogWindowHours === null ? null : vitals.oplogWindowHours + " h"));
  addCheck("cache fill", fine(cache, vitals.cacheFillPercent === null ? null : vitals.cacheFillPercent + "%"));
  addCheck("disk", fine(disk, disk.percent === undefined ? null : roundTo(disk.percent, 0) + "%"));
  addCheck("connections", fine(connections, connections.busiest === undefined ? null : roundTo(connections.busiest, 0) + " of " + connections.max));
  const targetingFine = !targetingObjects.candidate && !targetingScanned.candidate && vitals.queryTargetingObjects !== null && vitals.queryTargetingScanned !== null;
  addCheck("query targeting", targetingFine ? roundTo(vitals.queryTargetingScanned, 0) + " index keys and " + roundTo(vitals.queryTargetingObjects, 0) + " documents scanned per returned" + (targetingObjects.coverage || targetingScanned.coverage || "") : null);
  return { ok: true, candidates, skipped, vitals, checks, facts: clusterLines(cluster, vitals.diskPercent) };
}

// ClusterDescription20240805: mongoDBVersion, and diskSizeGB on a region's electableSpecs (dedicated tiers).
function clusterLines(cluster, diskPercent) {
  const size = cluster.diskSizeGB ? cluster.diskSizeGB + " GB per node" : "size not reported";
  const used = diskPercent === null ? "use not read" : diskPercent + "% full on the fullest node";
  return ["MongoDB " + (cluster.version || "version not reported") + ", tier " + cluster.tier + " on " + cluster.provider, "disk " + size + ", " + used];
}

function valueOrNull(value, places) {
  return value === undefined || value === null ? null : roundTo(value, places);
}

// A check that was skipped or had no data says nothing, so its finding stays; every other absent finding is a condition that cleared.
function shouldResolve(config, readResult) {
  const silent = {};
  readResult.skipped.forEach((note) => {
    silent["vitals:" + config.clusterName + ":" + note.check] = true;
  });
  return (finding) => silent[finding._id] !== true;
}

function describeResolution(finding, readResult) {
  const vitals = readResult.vitals;
  const check = finding._id.split(":")[2];
  if (check === "downscale_blocked") {
    if (vitals.projectedPercent === null) return { observed: "already at the autoscale minimum tier " + vitals.tier };
    return { observed: "projected memory " + roundTo(vitals.projectedPercent, 0) + "%", projectedPercent: vitals.projectedPercent, lowerTier: vitals.lowerTier };
  }
  if (check === "connections") {
    const percent = roundTo((vitals.connections * 100) / vitals.maxConnections, 1);
    return { observed: "connections " + roundTo(percent, 0) + "% of the " + vitals.maxConnections + " per-node maximum", percent };
  }
  if (check === "targeting_objects") return { observed: roundTo(vitals.queryTargetingObjects, 0) + " documents scanned per document returned", value: vitals.queryTargetingObjects };
  if (check === "targeting_scanned") return { observed: roundTo(vitals.queryTargetingScanned, 0) + " index keys scanned per document returned", value: vitals.queryTargetingScanned };
  if (check === "replication_lag") return { observed: "replication lag " + vitals.replicationLagSeconds + " s", seconds: vitals.replicationLagSeconds };
  if (check === "oplog_window") return { observed: "oplog window " + vitals.oplogWindowHours + " h", hours: vitals.oplogWindowHours };
  if (check === "cache_fill") return { observed: "cache fill " + vitals.cacheFillPercent + "%", percent: vitals.cacheFillPercent };
  return { observed: "disk " + roundTo(vitals.diskPercent, 0) + "%", percent: vitals.diskPercent };
}

module.exports = { listClusterProcesses: readProcesses, vitalsDetector: { name: "vitals", read, shouldResolve, describeResolution }, DEFAULT_TIER_RAM_GB, DEFAULT_TIER_MAX_CONNECTIONS, DEFAULT_THRESHOLDS, DEFAULT_PROJECTED_MEMORY_LIMIT_PERCENT };
