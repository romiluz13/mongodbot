"use strict";

const { isArray, checkOf, tiersOf } = require("./gateShared");
const { offsetMinutes } = require("./zoneTime");
const { listClusterProcesses } = require("./vitalsDetector");
const { DAY_MS, nodeLabel, weekdayText } = require("./incidentText");

const HOUR_MS = 3600000;
const WEEKS = 4;
const FEWEST_WEEKS = 3;
const NODES = 2;

const PERCENT = "percent";
const COUNT = "count";
const BYTES = "bytes";
const SECONDS = "seconds";

// An alert's metricName and the name its measurement has on /processes/{processId}/measurements, from the Admin API's own lists of both
// (HostMetricAlert, and the parameter m). A name that is not here gets no baseline: one wrong name fails the whole read.
const MEASUREMENTS = {
  NORMALIZED_SYSTEM_CPU_USER: ["SYSTEM_NORMALIZED_CPU_USER", PERCENT],
  MAX_NORMALIZED_SYSTEM_CPU_USER: ["MAX_SYSTEM_NORMALIZED_CPU_USER", PERCENT],
  NORMALIZED_SYSTEM_CPU_STEAL: ["SYSTEM_NORMALIZED_CPU_STEAL", PERCENT],
  MAX_NORMALIZED_SYSTEM_CPU_STEAL: ["MAX_SYSTEM_NORMALIZED_CPU_STEAL", PERCENT],
  CONNECTIONS: ["CONNECTIONS", COUNT],
  QUERY_TARGETING_SCANNED_PER_RETURNED: ["QUERY_TARGETING_SCANNED_PER_RETURNED", COUNT],
  QUERY_TARGETING_SCANNED_OBJECTS_PER_RETURNED: ["QUERY_TARGETING_SCANNED_OBJECTS_PER_RETURNED", COUNT],
  TICKETS_AVAILABLE_READS: ["TICKETS_AVAILABLE_READS", COUNT],
  TICKETS_AVAILABLE_WRITES: ["TICKETS_AVAILABLE_WRITE", COUNT],
  GLOBAL_LOCK_CURRENT_QUEUE_READERS: ["GLOBAL_LOCK_CURRENT_QUEUE_READERS", COUNT],
  GLOBAL_LOCK_CURRENT_QUEUE_WRITERS: ["GLOBAL_LOCK_CURRENT_QUEUE_WRITERS", COUNT],
  GLOBAL_LOCK_CURRENT_QUEUE_TOTAL: ["GLOBAL_LOCK_CURRENT_QUEUE_TOTAL", COUNT],
  OPCOUNTER_CMD: ["OPCOUNTER_CMD", COUNT],
  OPCOUNTER_QUERY: ["OPCOUNTER_QUERY", COUNT],
  OPCOUNTER_UPDATE: ["OPCOUNTER_UPDATE", COUNT],
  OPCOUNTER_DELETE: ["OPCOUNTER_DELETE", COUNT],
  OPCOUNTER_INSERT: ["OPCOUNTER_INSERT", COUNT],
  OPCOUNTER_GETMORE: ["OPCOUNTER_GETMORE", COUNT],
  CACHE_USAGE_USED: ["CACHE_USED_BYTES", BYTES],
  CACHE_USAGE_DIRTY: ["CACHE_DIRTY_BYTES", BYTES],
  SYSTEM_MEMORY_USED: ["SYSTEM_MEMORY_USED", BYTES],
  SYSTEM_MEMORY_AVAILABLE: ["SYSTEM_MEMORY_AVAILABLE", BYTES],
  SWAP_USAGE_USED: ["SWAP_USAGE_USED", BYTES],
  OPLOG_MASTER_TIME: ["OPLOG_MASTER_TIME", SECONDS],
  OPLOG_REPLICATION_LAG_TIME: ["OPLOG_REPLICATION_LAG_TIME", SECONDS],
  OPLOG_SLAVE_LAG_MASTER_TIME: ["OPLOG_SLAVE_LAG_MASTER_TIME", SECONDS],
};

// A short job hides in an hour's average, so a CPU reading is also shown the peaks of its hours.
const PEAKS = { SYSTEM_NORMALIZED_CPU_USER: "MAX_SYSTEM_NORMALIZED_CPU_USER", SYSTEM_NORMALIZED_CPU_STEAL: "MAX_SYSTEM_NORMALIZED_CPU_STEAL" };

// The units both sides name, as a factor to the kind's own; a value in any other is not compared.
const FACTORS = {
  percent: { RAW: 1, PERCENT: 1 },
  count: { RAW: 1, COUNT: 1, SCALAR: 1, SCALAR_PER_SECOND: 1, THOUSAND: 1e3, MILLION: 1e6, BILLION: 1e9 },
  bytes: { BYTES: 1, KILOBYTES: 1024, MEGABYTES: 1048576, GIGABYTES: 1073741824, TERABYTES: 1099511627776 },
  seconds: { MILLISECONDS: 0.001, SECONDS: 1, MINUTES: 60, HOURS: 3600, DAYS: 86400 },
};

function inKind(kind, value, units) {
  const factor = FACTORS[kind][units];
  return typeof value === "number" && factor !== undefined ? value * factor : null;
}

// One decimal below ten, where a whole number would hide the difference.
function numberText(value) {
  return value < 10 ? String(parseFloat(value.toFixed(1))) : value.toFixed(0);
}

function scaleOf(kind, largest) {
  if (kind === PERCENT) return { by: 1, unit: "%" };
  if (kind === BYTES) return largest >= 1073741824 ? { by: 1073741824, unit: " GiB" } : { by: 1048576, unit: " MiB" };
  if (kind === SECONDS) return largest >= 7200 ? { by: 3600, unit: " h" } : { by: 1, unit: " s" };
  return { by: 1, unit: "" };
}

// The same local hour of the same weekday, whatever summer time did in between.
function weeksBefore(onset, config) {
  const times = [];
  for (let week = 1; week <= WEEKS; week++) {
    const t = onset - week * 7 * DAY_MS;
    times.push(t + (offsetMinutes(onset, config) - offsetMinutes(t, config)) * 60000);
  }
  return times;
}

const dayId = (ms) => "vitals-day:" + new Date(ms).toISOString().slice(0, 10);

// A day's record holds the tiers its checks saw, and its first check can come after the hour, so the day before must have been on today's tier too.
async function onSameTier(gateState, times) {
  const now = await gateState.findOne({ _id: "vitals" });
  const same = [];
  for (const t of times) {
    const days = [await gateState.findOne({ _id: dayId(t) }), await gateState.findOne({ _id: dayId(t - DAY_MS) })];
    if (now && now.tier && days.every((day) => day && tiersOf(day).every((tier) => tier === now.tier))) same.push(t);
  }
  return same;
}

function distance(a, b) {
  return a > b ? a - b : b - a;
}

// Atlas does not say whether an hourly point is stamped at the start or the end of its hour, so the nearest one is taken.
function valueNear(measurement, t, kind) {
  let nearest = null;
  (isArray(measurement.dataPoints) ? measurement.dataPoints : []).forEach((point) => {
    if (!point || typeof point.value !== "number") return;
    const off = distance(Date.parse(point.timestamp), t);
    if (off <= HOUR_MS / 2 && (nearest === null || off < nearest.off)) nearest = { off, value: point.value };
  });
  return nearest === null ? null : inKind(kind, nearest.value, measurement.units);
}

const headOf = (reading, text, unit) => reading.name + " on " + reading.node + ": " + text(reading.value) + unit + " " + reading.when + "; ";

function lineOf(reading, measurementOf, times, config) {
  const valuesAt = (name, hours) => hours.map((t) => ({ t, value: valueNear(measurementOf(name), t, reading.kind) })).filter((point) => point.value !== null);
  const points = valuesAt(reading.measurement, times);
  const values = points.map((point) => point.value).sort((a, b) => a - b);
  const scale = scaleOf(reading.kind, values.concat(reading.value).sort((a, b) => b - a)[0]);
  const text = (value) => numberText(value / scale.by);
  const head = headOf(reading, text, scale.unit);
  if (values.length < FEWEST_WEEKS) {
    return head + "no baseline, " + (values.length === 0 ? "no comparable week" : "only " + values.length + " comparable week" + (values.length === 1 ? "" : "s")) + ".";
  }
  const low = text(values[0]);
  const high = text(values[values.length - 1]);
  const days = (values.length === WEEKS ? "the last " + WEEKS : values.length + " of the last " + WEEKS) + " " + weekdayText(reading.onset, config) + "s";
  const range = "same hour on " + days + ": " + (low === high ? low : low + " to " + high) + scale.unit;
  if (!PEAKS[reading.measurement]) return head + range + (reading.measurement.indexOf("MAX_") === 0 ? " (hourly peaks)." : " (hourly averages).");
  const peaks = valuesAt(PEAKS[reading.measurement], points.map((point) => point.t)).map((point) => point.value).sort((a, b) => b - a);
  return head + range + " on average, peaks " + (peaks.length === points.length ? "to " + text(peaks[0]) + scale.unit : "not known") + ".";
}

function sharedNameLine(reading, count) {
  const scale = scaleOf(reading.kind, reading.value);
  return headOf(reading, (value) => numberText(value / scale.by), scale.unit) + "no baseline, because " + count + " processes have this name and the finding does not say which.";
}

function alertReadingOf(alert) {
  const known = MEASUREMENTS[alert.metricName];
  const onset = Date.parse(alert.created);
  const current = alert.currentValue || {};
  if (!known || !alert.hostnameAndPort || isNaN(onset)) return null;
  const value = inKind(known[1], current.number, current.units);
  return value === null ? null : { name: alert.metricName, measurement: known[0], kind: known[1], value, when: "at alert time", host: alert.hostnameAndPort, node: nodeLabel(alert.hostnameAndPort), onset };
}

// The vitals findings that hold a reading of one node: the measurement, its kind and where the evidence keeps the value.
const VITALS = {
  connections: ["CONNECTIONS", COUNT, "connections"],
  targeting_objects: ["QUERY_TARGETING_SCANNED_OBJECTS_PER_RETURNED", COUNT, "value"],
  targeting_scanned: ["QUERY_TARGETING_SCANNED_PER_RETURNED", COUNT, "value"],
  cache_fill: ["CACHE_FILL_RATIO", PERCENT, "percent"],
  replication_lag: ["OPLOG_REPLICATION_LAG_TIME", SECONDS, "seconds"],
};

function findingReadingOf(finding) {
  const known = finding.detector === "vitals" ? VITALS[checkOf(finding)] : undefined;
  const evidence = finding.evidence || {};
  if (!known || !evidence.node || typeof evidence[known[2]] !== "number") return null;
  return { name: known[0], measurement: known[0], kind: known[1], value: evidence[known[2]], when: "at the last check", host: evidence.processId || evidence.node, node: nodeLabel(evidence.node), onset: finding.lastSeen.getTime() };
}

const isHost = (host) => (node) => node.id === host || node.hostname + ":" + node.port === host || node.userAlias === host || node.userAlias + ":" + node.port === host;

// What each reading was at this hour in the weeks before, so that a nightly job does not read as an accident. It states the range and judges nothing.
async function readBaseline(deps, config, readings) {
  if (readings.length === 0) return { lines: [], failures: [], leftOut: 0 };
  const listed = await listClusterProcesses(deps, config);
  if (!listed.ok) return { lines: [], failures: [listed], leftOut: 0 };
  const byNode = {};
  const lines = [];
  readings.forEach((reading) => {
    const nodes = listed.processes.filter(isHost(reading.host));
    if (nodes.length > 1) lines.push(sharedNameLine(reading, nodes.length));
    else if (nodes.length === 1) byNode[nodes[0].id] = (byNode[nodes[0].id] || []).concat(reading);
  });
  const ids = Object.keys(byNode);
  const failures = [];
  for (const processId of ids.slice(0, NODES)) {
    const metrics = byNode[processId].reduce((names, reading) => names.concat(reading.measurement, PEAKS[reading.measurement] || []), []).filter((name, i, all) => all.indexOf(name) === i);
    const read = await deps.reader.getProcessMeasurements({ groupId: config.groupId, processId, granularity: "PT1H", period: "P29D", metrics });
    if (!read.ok) {
      failures.push(read);
      continue;
    }
    const measurementOf = (name) => (read.body.measurements || []).filter((item) => item.name === name)[0] || {};
    for (const reading of byNode[processId]) {
      lines.push(lineOf(reading, measurementOf, await onSameTier(deps.collections.gateState, weeksBefore(reading.onset, config)), config));
    }
  }
  return { lines, failures, leftOut: ids.length > NODES ? ids.length - NODES : 0 };
}

const alertReadings = (alerts) => alerts.map(alertReadingOf).filter(Boolean);
const findingReadings = (findings) => findings.map(findingReadingOf).filter(Boolean);

module.exports = { readBaseline, alertReadings, findingReadings };
