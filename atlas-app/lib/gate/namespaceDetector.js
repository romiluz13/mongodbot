"use strict";

const { isArray, failureOf } = require("./gateShared");
const { READ_ONLY } = require("./blindSpots");
const { localStamp } = require("./zoneTime");
const { safely } = require("./securityDetectors");

const WINDOW_HOURS = 24;
const PERIOD = "PT" + WINDOW_HOURS + "H";
// Each ranked namespace is one more request against the project's Admin API limit.
const NAMESPACES_MEASURED = 5;
const SYSTEM_DATABASES = ["admin", "config", "local"];
const METRICS = ["TOTAL_OPS", "AVERAGE_TOTAL_OPS_LATENCY", "TOTAL_OPS_P95_VALUE"];

function namespaceOf(name) {
  if (typeof name !== "string") return null;
  const dot = name.indexOf(".");
  if (dot < 1 || SYSTEM_DATABASES.indexOf(name.slice(0, dot)) !== -1) return null;
  return { name, databaseName: name.slice(0, dot), collectionName: name.slice(dot + 1) };
}

function readNamespaceLatency(reader, config, at) {
  return safely(async () => {
    const ranked = await reader.getRankedNamespaces({ groupId: config.groupId, clusterName: config.clusterName, period: PERIOD });
    if (!ranked.ok) return failureOf(ranked);
    const names = ranked.body && ranked.body.rankedNamespaces;
    if (!isArray(names)) return { ok: false, kind: "bad_response" };
    // Atlas ranks the whole cluster; only the watched database is ours to read or to name.
    const own = names.map(namespaceOf).filter((namespace) => namespace && namespace.databaseName === config.databaseName);
    const chosen = own.slice(0, NAMESPACES_MEASURED);
    const measured = [];
    let failed = null;
    for (const namespace of chosen) {
      const got = await reader.getNamespaceLatency({ groupId: config.groupId, clusterName: config.clusterName, databaseName: namespace.databaseName, collectionName: namespace.collectionName, period: PERIOD, metrics: METRICS });
      if (!got.ok) failed = got;
      measured.push({ name: namespace.name, answer: got.ok ? got.body : null });
    }
    if (failed && measured.every((entry) => entry.answer === null)) return failureOf(failed);
    return { ok: true, body: { ranked: own.length, measured, at } };
  });
}

// The API describes a measurement's name only as a human-readable label, so "Total Ops" and TOTAL_OPS are the same one.
const metricName = (name) => String(name).toUpperCase().replace(/[^A-Z0-9]+/g, "_");

// Only the three metrics are asked for, so a series under any other name means a name was not recognised.
function seriesOf(answer) {
  const list = answer && answer.measurements;
  if (!isArray(list)) return null;
  const found = {};
  for (const series of list) {
    if (!series || METRICS.indexOf(metricName(series.name)) === -1 || !isArray(series.dataPoints)) return null;
    found[metricName(series.name)] = series;
  }
  return found;
}

function peakText(series) {
  const values = series ? series.dataPoints.map((point) => point && point.value).filter((value) => typeof value === "number") : [];
  if (values.length === 0) return "no data";
  const peak = values.reduce((highest, value) => (value > highest ? value : highest));
  if (series.units === "MICROSECONDS") return (peak / 1000).toFixed(1) + " ms";
  if (series.units === "MILLISECONDS") return peak.toFixed(1) + " ms";
  const rounded = String(Number(peak.toFixed(2)));
  if (series.units === "SCALAR_PER_SECOND") return rounded + " ops/s";
  return series.units === "SCALAR" ? rounded + " ops" : rounded + " " + series.units;
}

function latencyLine(name, series) {
  return name + ": p95 " + peakText(series.TOTAL_OPS_P95_VALUE) + ", average " + peakText(series.AVERAGE_TOTAL_OPS_LATENCY) + ", " + peakText(series.TOTAL_OPS);
}

// Facts only: a busy or slow namespace is not by itself a defect, so nothing here opens a finding.
function detectNamespaceLatency(body, config) {
  // The fact sheet bounds this section, so the heading line stays short enough to leave room for the namespaces.
  const lines = ["Primary, " + WINDOW_HOURS + " h peaks to " + localStamp(body.at, config) + "; costliest by execution time first (" + body.ranked + " ranked):"];
  for (const entry of body.measured) {
    if (entry.answer === null) {
      lines.push(entry.name + ": not read");
      continue;
    }
    const series = seriesOf(entry.answer);
    if (series === null) return { complete: false, candidates: [] };
    lines.push(latencyLine(entry.name, series));
  }
  return { complete: true, candidates: [], facts: lines };
}

function describeNamespaceResolution() {
  return { observed: "the namespace latency read raises no findings" };
}

// Namespace Insights is documented for M10 and larger clusters, so its blind spot says so.
const namespaceDetector = { name: "namespace_latency", source: "Namespace Insights (M10 and larger)", role: READ_ONLY, optional: true, unreadableStatus: "unavailable", skipReason: (config) => (config.databaseName ? null : "gateConfig.databaseName is not set"), read: readNamespaceLatency, detect: detectNamespaceLatency, describeResolution: describeNamespaceResolution };

module.exports = { namespaceDetector };
