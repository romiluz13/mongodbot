"use strict";

const { isArray, failureOf, sizeText } = require("./gateShared");
const { READ_ONLY } = require("./blindSpots");
const { listClusterProcesses } = require("./vitalsDetector");

const DETECTOR = "disk_forecast";
const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;
// Atlas keeps hourly points for 63 days and compacts them to daily ones only after that (monitor-cluster-metrics, "Metrics Data
// Retention"), so the days are averaged here from hourly points.
const GRANULARITY = "PT1H";
const PERIOD = "P30D";
// From 21 days on, one load spread over two days can never be most of the slopes in medianPace while it still tilts the last week.
const MIN_DAYS = 21;
const RECENT_DAYS = 7;
const MIN_RECENT = 4;
const HORIZON_DAYS = 30;
// A day counts with at least this many of its 24 hourly points.
const MIN_HOURS = 12;
const STALE_MS = 6 * HOUR_MS;
const RESIZED_SHARE = 0.02;
// Storage auto-scaling starts, and the default Atlas alert fires, at 90% of any data-bearing node's disk (cluster-autoscaling-storage).
const SCALE_SHARE = 0.9;
const GIB = 1073741824;
const USED = "DISK_PARTITION_SPACE_USED";
const FREE = "DISK_PARTITION_SPACE_FREE";

const whole = (value) => value - (value % 1);
const tenth = (value) => whole(value * 10 + 0.5) / 10;
const daysText = (days) => (days < 1 ? "less than a day" : "about " + whole(days) + (whole(days) === 1 ? " day" : " days"));

// The free space under which Atlas blocks writes (intelligent-workload-management, write-blocking thresholds by disk size).
function blockedBelow(total) {
  if (total <= 20 * GIB) return 600 * 1048576;
  return total < 1280 * GIB ? total * 0.04 : 50 * GIB;
}

function pointsOf(measurements, name) {
  const found = measurements.filter((entry) => entry && entry.name === name)[0];
  const byTime = {};
  (found && isArray(found.dataPoints) ? found.dataPoints : []).forEach((point) => {
    if (point && typeof point.value === "number") byTime[Date.parse(point.timestamp)] = point.value;
  });
  return byTime;
}

// One mean of used and total bytes for each whole day before `end`, oldest first, from the last resize on.
function dailyOf(body, at) {
  const reported = Date.parse(body.end);
  const end = reported <= at ? reported : at;
  const used = pointsOf(body.measurements, USED);
  const free = pointsOf(body.measurements, FREE);
  const days = {};
  let newest = 0;
  Object.keys(used).forEach((key) => {
    const t = Number(key);
    if (free[key] === undefined || t > end) return;
    if (t > newest) newest = t;
    const age = whole((end - t) / DAY_MS);
    const day = days[age] || (days[age] = { age, used: 0, total: 0, hours: 0 });
    day.used += used[key];
    day.total += used[key] + free[key];
    day.hours++;
  });
  if (end - newest > STALE_MS) return [];
  const daily = Object.keys(days)
    .map((age) => days[age])
    .filter((day) => day.hours >= MIN_HOURS)
    .sort((a, b) => b.age - a.age)
    .map((day) => ({ x: -day.age, used: day.used / day.hours, total: day.total / day.hours }));
  let start = 0;
  for (let i = 1; i < daily.length; i++) {
    const change = daily[i].total - daily[i - 1].total;
    if ((change < 0 ? -change : change) > daily[i - 1].total * RESIZED_SHARE) start = i;
  }
  return daily.slice(start);
}

// Bytes a day: the least-squares line through the daily means.
function paceOf(daily) {
  const n = daily.length;
  const meanX = daily.reduce((sum, day) => sum + day.x, 0) / n;
  const meanY = daily.reduce((sum, day) => sum + day.used, 0) / n;
  const spread = daily.reduce((sum, day) => sum + (day.x - meanX) * (day.x - meanX), 0);
  return daily.reduce((sum, day) => sum + (day.x - meanX) * (day.used - meanY), 0) / spread;
}

// Bytes a day: the middle one of the slopes between every two days, which a one-time load does not move.
function medianPace(daily) {
  const slopes = [];
  daily.forEach((from, i) => daily.slice(i + 1).forEach((to) => slopes.push((to.used - from.used) / (to.x - from.x))));
  slopes.sort((a, b) => a - b);
  const middle = whole(slopes.length / 2);
  return slopes.length % 2 === 1 ? slopes[middle] : (slopes[middle - 1] + slopes[middle]) / 2;
}

// The slower of the whole window's pace and the last week's, so a one-time load forecasts nothing.
function nodeForecast(node) {
  const { name, daily } = node;
  const last = daily[daily.length - 1];
  const week = daily.filter((day) => day.x > last.x - RECENT_DAYS);
  if (daily.length < MIN_DAYS || week.length < MIN_RECENT) return { name, unjudged: true };
  const overall = medianPace(daily);
  const recent = paceOf(week);
  const pace = recent < overall ? recent : overall;
  const percent = (last.used * 100) / last.total;
  const out = { name, days: daily.length, percent, pace, total: last.total };
  if (pace <= 0 || percent >= SCALE_SHARE * 100) return out;
  out.toLimit = (last.total * SCALE_SHARE - last.used) / pace;
  out.toBlock = (last.total - blockedBelow(last.total) - last.used) / pace;
  return out;
}

function storageScales(body) {
  const regions = [];
  (isArray(body.replicationSpecs) ? body.replicationSpecs : []).forEach((spec) => (spec && isArray(spec.regionConfigs) ? spec.regionConfigs : []).forEach((region) => region && regions.push(region)));
  return regions.length > 0 && regions.every((region) => Boolean(region.autoScaling && region.autoScaling.diskGB && region.autoScaling.diskGB.enabled === true));
}

async function readAll(reader, config, at) {
  const cluster = await reader.getCluster({ groupId: config.groupId, clusterName: config.clusterName });
  if (!cluster.ok) return failureOf(cluster);
  const listed = await listClusterProcesses({ reader }, config);
  if (!listed.ok) return failureOf(listed);
  const nodes = [];
  for (const atlasHost of listed.processes) {
    // A mongos holds no data.
    if (atlasHost.typeName === "SHARD_MONGOS") continue;
    const got = await reader.getProcessDiskMeasurements({ groupId: config.groupId, processId: atlasHost.id, partitionName: "data", granularity: GRANULARITY, period: PERIOD, metrics: [USED, FREE] });
    if (!got.ok) return failureOf(got);
    if (!got.body || !isArray(got.body.measurements)) return { ok: false, kind: "bad_response" };
    nodes.push({ name: String(atlasHost.userAlias).split(".")[0], daily: dailyOf(got.body, at) });
  }
  if (nodes.length === 0) return { ok: false, kind: "no_processes" };
  return { ok: true, body: { nodes, autoScales: storageScales(cluster.body) } };
}

async function read(reader, config, at) {
  try {
    return await readAll(reader, config, at);
  } catch (err) {
    return { ok: false, kind: "error", detail: err.message };
  }
}

function candidateOf(config, first, autoScales) {
  const pace = sizeText(whole(first.pace)).replace(/\.0 /, " ");
  const head =
    config.clusterName + " disk: at the pace of the last " + first.days + " days (about " + pace + " a day), node " + first.name + " is 90% full in " + daysText(first.toLimit) +
    ", assuming no cleanup or resize. It is " + whole(first.percent + 0.5) + "% full now. ";
  const tail = autoScales
    ? "Storage auto-scaling is on: at 90% Atlas adds disk, which raises the cost, unless the disk fills faster than it can grow."
    : "Storage auto-scaling is off: Atlas blocks writes in " + daysText(first.toBlock) + ". Fix: free space, add storage or turn auto-scaling on.";
  return {
    fingerprint: DETECTOR + ":" + config.clusterName,
    severity: autoScales ? "info" : "warn",
    title: head + tail,
    evidence: {
      node: first.name,
      windowDays: first.days,
      percentUsed: tenth(first.percent),
      growthGiBPerDay: tenth(first.pace / GIB),
      daysTo90Percent: whole(first.toLimit),
      daysToWriteBlock: whole(first.toBlock),
      storageAutoScaling: autoScales,
    },
  };
}

function detect(body, config) {
  const nodes = body.nodes.map(nodeForecast);
  const judged = nodes.filter((node) => !node.unjudged);
  const first = judged.filter((node) => node.toLimit !== undefined && node.toLimit < HORIZON_DAYS).sort((a, b) => a.toLimit - b.toLimit)[0];
  const fullest = judged.slice().sort((a, b) => b.percent - a.percent)[0];
  const calm = fullest ? "the fullest node is " + whole(fullest.percent + 0.5) + "% full" + (fullest.percent >= SCALE_SHARE * 100 ? "" : " and not on course for 90% within " + HORIZON_DAYS + " days") : null;
  const candidates = first ? [candidateOf(config, first, body.autoScales)] : [];
  const partial = judged.length < nodes.length;
  const line = first
    ? "Disk: 90% full in " + daysText(first.toLimit) + " at the pace of the last " + first.days + " days, on node " + first.name
    : calm
      ? "Disk: " + calm + (partial ? " (" + judged.length + " of " + nodes.length + " nodes had enough readings)" : "")
      : "Disk: no forecast, fewer than " + MIN_DAYS + " days of readings since the last resize";
  return {
    complete: true,
    candidates,
    // A node that cannot be judged may be the one the finding is about.
    resolution: () => (partial || !calm ? null : { observed: calm }),
    facts: [line],
    stats: { nodesJudged: judged.length, nodes: nodes.length },
  };
}

const diskForecastDetector = { name: DETECTOR, source: "Disk forecast", role: READ_ONLY, optional: true, unreadableStatus: "unavailable", read, detect };

module.exports = { diskForecastDetector };
