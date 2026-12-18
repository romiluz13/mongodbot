"use strict";

const { isArray, inWatchedDatabase } = require("./gateShared");
const { READ_ONLY } = require("./blindSpots");
const { localStamp } = require("./zoneTime");
const { safely, readPages } = require("./securityDetectors");

const HOUR_MS = 60 * 60 * 1000;
const WINDOW_HOURS = 24;
// The documented default and maximum of nSummaries (Atlas Administration API v2, listGroupClusterQueryShapeInsightSummaries).
const MAX_SUMMARIES = 100;
const SHAPES_SHOWN = 10;
const NAMESPACE_CHARS = 90;
const NAMES_SHOWN = 5;
const SYSTEM_DATABASES = ["admin", "config", "local"];

function failureOf(read) {
  const out = { ok: false, kind: read.kind };
  if (read.status !== undefined) out.status = read.status;
  if (read.address !== undefined) out.address = read.address;
  if (read.retryAfterSeconds !== undefined) out.retryAfterSeconds = read.retryAfterSeconds;
  return out;
}

function readQueryShapes(reader, config, at) {
  return safely(async () => {
    const got = await reader.getQueryShapeSummaries({ groupId: config.groupId, clusterName: config.clusterName, since: at - WINDOW_HOURS * HOUR_MS, nSummaries: MAX_SUMMARIES });
    return got.ok ? { ok: true, body: { answer: got.body, at } } : failureOf(got);
  });
}

function isApplicationShape(summary) {
  return (
    summary !== null &&
    typeof summary === "object" &&
    summary.systemQuery !== true &&
    typeof summary.namespace === "string" &&
    SYSTEM_DATABASES.indexOf(summary.namespace.split(".")[0]) === -1 &&
    typeof summary.totalWorkingMillis === "number"
  );
}

function shapeLine(summary) {
  const parts = [
    summary.execCount + " runs",
    (summary.totalWorkingMillis / 1000).toFixed(1) + " s working in total",
  ];
  if (typeof summary.avgWorkingMillis === "number") parts.push(summary.avgWorkingMillis.toFixed(1) + " ms each");
  if (typeof summary.docsExaminedRatio === "number") parts.push(summary.docsExaminedRatio.toFixed(1) + " documents examined per returned");
  return summary.namespace.slice(0, NAMESPACE_CHARS) + " " + summary.command + ": " + parts.join(", ");
}

// Atlas samples or rate-limits what it records, so a count without that note reads as a total.
function collectionLine(collection) {
  if (!collection) return null;
  if (collection.mode === "SAMPLED" && typeof collection.sampleRate === "number") {
    return "Counts are from a sample, sample rate " + collection.sampleRate + "; Atlas says dividing a count by the rate estimates the true total.";
  }
  if (collection.mode === "RATE_LIMITED" && typeof collection.rateLimitPerSecond === "number") {
    return "Atlas records at most " + collection.rateLimitPerSecond + " read queries a second on this cluster, so counts can be below the true totals.";
  }
  return null;
}

// Facts only: a costly query shape is not by itself a defect, so nothing here opens a finding.
function detectQueryShapes(body, config) {
  const answer = body.answer;
  if (answer === null || typeof answer !== "object" || !isArray(answer.summaries)) return { complete: false, candidates: [] };
  const shapes = answer.summaries.filter((summary) => isApplicationShape(summary) && inWatchedDatabase(config, summary.namespace)).sort((a, b) => b.totalWorkingMillis - a.totalWorkingMillis);
  const lines = [
    "Query shapes, " + WINDOW_HOURS + " h to " + localStamp(body.at, config) + ": " + shapes.length + " application shapes in the " + answer.summaries.length + " Atlas returned; costliest first.",
  ];
  const collection = collectionLine(answer.queryStatsCollection);
  if (collection) lines.push(collection);
  if (typeof answer.message === "string" && answer.message !== "") lines.push("Atlas says: " + answer.message);
  shapes.slice(0, SHAPES_SHOWN).forEach((summary) => lines.push(shapeLine(summary)));
  return { complete: true, candidates: [], facts: lines };
}

function describeQueryShapeResolution() {
  return { observed: "the query shape read raises no findings" };
}

function readAlertConfigs(reader, config) {
  return safely(async () => {
    const got = await readPages((pageNum) => reader.listAlertConfigs({ groupId: config.groupId, pageNum, itemsPerPage: 500, includeCount: false }));
    return got.ok ? { ok: true, body: { configs: got.items } } : got;
  });
}

function alertName(entry) {
  const metric = entry.metricThreshold && entry.metricThreshold.metricName;
  return String(entry.eventTypeName) + (metric ? " " + metric : "");
}

function detectAlertConfigs(body) {
  const configs = body.configs;
  if (!configs.every((entry) => entry !== null && typeof entry === "object" && typeof entry.enabled === "boolean")) return { complete: false, candidates: [] };
  const enabled = configs.filter((entry) => entry.enabled);
  const unrouted = enabled.filter((entry) => !isArray(entry.notifications) || entry.notifications.length === 0).map(alertName);
  const candidates = [];
  if (enabled.length === 0) {
    candidates.push({
      fingerprint: "alert_configs:none_enabled",
      severity: "warn",
      title: "The Atlas project has no enabled alert setting (" + configs.length + " configured), so Atlas alerts nobody. Fix: enable the alerts you need under Project Alerts, Alert Settings, in Atlas.",
      evidence: { configured: configs.length, enabled: 0 },
    });
  }
  if (unrouted.length > 0) {
    const shown = unrouted.slice(0, NAMES_SHOWN).join(", ") + (unrouted.length > NAMES_SHOWN ? " and " + (unrouted.length - NAMES_SHOWN) + " more" : "");
    candidates.push({
      fingerprint: "alert_configs:no_notification",
      severity: "warn",
      title:
        unrouted.length + (unrouted.length === 1 ? " enabled Atlas alert setting has" : " enabled Atlas alert settings have") + " no notification target, so " +
        (unrouted.length === 1 ? "it alerts" : "they alert") + " nobody: " + shown + ". Fix: add a notification to " + (unrouted.length === 1 ? "it" : "each") + " under Project Alerts, Alert Settings, in Atlas.",
      evidence: { count: unrouted.length, names: unrouted.slice(0, 20) },
    });
  }
  return {
    complete: true,
    candidates,
    facts: ["Alert settings: " + configs.length + " configured, " + enabled.length + " enabled, " + unrouted.length + " enabled without a notification target."],
  };
}

function describeAlertConfigResolution(finding) {
  return { observed: finding._id === "alert_configs:none_enabled" ? "an alert setting is enabled" : "every enabled alert setting has a notification target" };
}

// Optional like the security reads: a refusal is a blind spot naming the role and never changes the tick's cause.
const INSIGHT_DETECTORS = [
  { name: "query_shapes", source: "Query shape insights", role: READ_ONLY, optional: true, unreadableStatus: "unavailable", read: readQueryShapes, detect: detectQueryShapes, describeResolution: describeQueryShapeResolution },
  { name: "alert_configs", source: "Alert settings", role: READ_ONLY, optional: true, unreadableStatus: "unavailable", read: readAlertConfigs, detect: detectAlertConfigs, describeResolution: describeAlertConfigResolution },
];

module.exports = { INSIGHT_DETECTORS };
