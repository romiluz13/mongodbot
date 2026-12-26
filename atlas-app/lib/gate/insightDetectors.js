"use strict";

const { isArray, inWatchedDatabase } = require("./gateShared");
const { READ_ONLY } = require("./blindSpots");
const { localStamp } = require("./zoneTime");
const { safely, readPages } = require("./securityDetectors");
const { readsFar } = require("./slowQueryDetector");
const { MAX_SUMMARIES } = require("./queryStatistics");
const { readShapeChanges, changeCandidates, changeSustain, changeResolution, changeLine, keepShapes } = require("./shapeDigest");

const HOUR_MS = 60 * 60 * 1000;
const WINDOW_HOURS = 24;
const SHAPES_SHOWN = 10;
const NAMESPACE_CHARS = 90;
const NAMES_SHOWN = 5;
const WAITERS_SHOWN = 3;
// Under this average a wait is not what makes a query slow.
const WAIT_MIN_RESPONSE_MS = 5;
const BUSY_MIN_MS = 1000;
const SYSTEM_DATABASES = ["admin", "config", "local"];

function failureOf(read) {
  const out = { ok: false, kind: read.kind };
  if (read.status !== undefined) out.status = read.status;
  if (read.address !== undefined) out.address = read.address;
  if (read.retryAfterSeconds !== undefined) out.retryAfterSeconds = read.retryAfterSeconds;
  return out;
}

function readQueryShapes(reader, config, at, collections) {
  return safely(async () => {
    const got = await reader.getQueryShapeSummaries({ groupId: config.groupId, clusterName: config.clusterName, since: at - WINDOW_HOURS * HOUR_MS, nSummaries: MAX_SUMMARIES });
    if (!got.ok) return failureOf(got);
    const shapes = applicationShapes(got.body);
    // An answer with no query in it is no day to compare with.
    const changes = shapes && shapes.length > 0 ? await readShapeChanges(reader, config, at, got.body, shapes, collections) : null;
    return { ok: true, body: { answer: got.body, at, changes } };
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

// The costliest first, or null when the answer holds no list.
function applicationShapes(answer) {
  if (answer === null || typeof answer !== "object" || !isArray(answer.summaries)) return null;
  return answer.summaries.filter(isApplicationShape).sort((a, b) => b.totalWorkingMillis - a.totalWorkingMillis);
}

const inSeconds = (ms) => (ms / 1000).toFixed(1) + " s";
const nameOf = (summary) => summary.namespace.slice(0, NAMESPACE_CHARS) + " " + summary.command;
const respondsMs = (summary) => (typeof summary.totalTimeToResponseMicros === "number" ? summary.totalTimeToResponseMicros / 1000 : null);

// Working time runs on through getMore and response time stops at the first batch, so only a clear excess of response time shows waiting, and no excess shows nothing.
// Working time is in whole milliseconds a run, so one lost millisecond a run is no excess.
function waitsMostly(summary) {
  const response = respondsMs(summary);
  const runs = summary.execCount;
  if (response === null || !(runs > 0) || response < WAIT_MIN_RESPONSE_MS * runs) return false;
  return (response - summary.totalWorkingMillis - runs) * 2 >= response;
}

function waiterLine(summary, heavy) {
  const seen = nameOf(summary) + ", " + summary.execCount + " runs, " + inSeconds(respondsMs(summary)) + " to first response, " + inSeconds(summary.totalWorkingMillis) + " working. ";
  return heavy
    ? "Heavy, and also waiting: " + seen + "It may wait behind copies of itself, so the waiting does not clear it."
    : "Mostly waiting: " + seen + "Look for the work it waits behind first.";
}

// Tickets, cache and disk belong to the whole server, so the work a query waits behind can be another database's: that is counted, never named.
function busiestLine(summaries, config) {
  const busy = summaries.filter((summary) => summary.totalWorkingMillis >= BUSY_MIN_MS);
  const named = busy.filter((summary) => inWatchedDatabase(config, summary.namespace)).slice(0, WAITERS_SHOWN);
  const others = busy.filter((summary) => !inWatchedDatabase(config, summary.namespace));
  const parts = named.map((summary) => nameOf(summary) + " " + inSeconds(summary.totalWorkingMillis));
  if (others.length > 0) {
    const total = others.reduce((ms, summary) => ms + summary.totalWorkingMillis, 0);
    parts.push(others.length + (others.length === 1 ? " shape" : " shapes") + " of other databases " + inSeconds(total));
  }
  return parts.length > 0 ? "Busiest work of the same " + WINDOW_HOURS + " h, which a waiting query may wait behind: " + parts.join("; ") + "." : null;
}

function waitingLines(shapes, summaries, config) {
  const waiters = shapes.filter(waitsMostly).sort((a, b) => respondsMs(b) - b.totalWorkingMillis - (respondsMs(a) - a.totalWorkingMillis));
  const more = waiters.length - WAITERS_SHOWN;
  // The shape that works the most is what others wait behind, however long it waits itself.
  const examined = (summary) => (summary.keysExamined > summary.docsExamined ? summary.keysExamined : summary.docsExamined);
  const isHeavy = (summary) => readsFar(examined(summary), summary.docsReturned, summary.execCount) || (summary === summaries[0] && summary.totalWorkingMillis >= BUSY_MIN_MS);
  const busiest = waiters.every(isHeavy) ? null : busiestLine(summaries, config);
  return waiters
    .slice(0, WAITERS_SHOWN)
    .map((summary) => waiterLine(summary, isHeavy(summary)))
    .concat(more > 0 ? more + (more === 1 ? " more query shape also waits." : " more query shapes also wait.") : [], busiest || []);
}

function shapeLine(summary) {
  const parts = [
    summary.execCount + " runs",
    inSeconds(summary.totalWorkingMillis) + " working in total",
  ];
  if (respondsMs(summary) !== null) parts.push(inSeconds(respondsMs(summary)) + " to first response");
  if (typeof summary.avgWorkingMillis === "number") parts.push(summary.avgWorkingMillis.toFixed(1) + " ms each");
  if (typeof summary.docsExaminedRatio === "number") parts.push(summary.docsExaminedRatio.toFixed(1) + " documents examined per returned");
  return nameOf(summary) + ": " + parts.join(", ");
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

// A costly query shape is not by itself a defect, so it stays a fact; only one that is new or has become much heavier opens a finding.
function detectQueryShapes(body, config) {
  const answer = body.answer;
  const summaries = applicationShapes(answer);
  if (summaries === null) return { complete: false, candidates: [] };
  const shapes = summaries.filter((summary) => inWatchedDatabase(config, summary.namespace));
  // The fact sheet shows the agent only the first lines, so what waits stands before the notes on sampling.
  const lines = [
    "Query shapes, " + WINDOW_HOURS + " h to " + localStamp(body.at, config) + ": " + shapes.length + " application shapes in the " + answer.summaries.length + " Atlas returned; costliest first.",
  ].concat(waitingLines(shapes, summaries, config));
  const collection = collectionLine(answer.queryStatsCollection);
  if (collection) lines.push(collection);
  if (typeof answer.message === "string" && answer.message !== "") lines.push("Atlas says: " + answer.message);
  if (body.changes) lines.push(changeLine(body.changes));
  const facts = lines.concat(shapes.slice(0, SHAPES_SHOWN).map(shapeLine));
  if (shapes.some((summary) => respondsMs(summary) !== null)) {
    facts.push(
      "A shape not marked as waiting may still wait: work on later batches counts as working time and can hide it.",
      "Atlas's list does not name the application of a query shape, so queries of MongoDB's own tools and its MCP server can be among these."
    );
  }
  return { complete: true, candidates: body.changes ? changeCandidates(body.changes, config) : [], sustain: body.changes ? changeSustain(body.changes, config) : [], resolution: (finding) => changeResolution(finding, body.changes, body.at, config), facts };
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
  { name: "query_shapes", source: "Query shape insights", role: READ_ONLY, optional: true, unreadableStatus: "unavailable", read: readQueryShapes, detect: detectQueryShapes, keep: (collections, body, config) => keepShapes(collections, body.changes, config) },
  { name: "alert_configs", source: "Alert settings", role: READ_ONLY, optional: true, unreadableStatus: "unavailable", read: readAlertConfigs, detect: detectAlertConfigs, describeResolution: describeAlertConfigResolution },
];

module.exports = { INSIGHT_DETECTORS };
