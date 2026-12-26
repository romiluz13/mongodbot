"use strict";

const { byUrgency, checkOf } = require("./gateShared");
const { DAY_MS, nodeLabel, oneLine, spanText, wholeOf } = require("./incidentText");

// The daily review measures the share; an older one says nothing about this morning.
const SHARE_FRESH_MS = 1.5 * DAY_MS;
// A query below a tenth of the logged time is not where to start.
const SHARE_MIN_PERCENT = 10;

const days = (count) => (count < 1 ? "under a day" : count === 1 ? "1 day" : count + " days");

// Open alerts by Atlas's eventTypeName, in the order they are put first. Any other alert is told on the brief's own line and gives no step.
const OUTAGE_ALERTS = {
  NO_PRIMARY: "look at the cluster in Atlas. An open alert says a replica set has no primary, so it takes no writes.",
  CLUSTER_MONGOS_IS_MISSING: "look at the cluster in Atlas. An open alert says a mongos is missing.",
  TOO_FEW_HEALTHY_MEMBERS: "look at the nodes in Atlas. An open alert says too few of them are healthy.",
  HOST_DOWN: "look at the nodes in Atlas. An open alert says one is down.",
};
const LATE_SNAPSHOT = "look at Backup in Atlas. An open alert says a snapshot is late.";
const RISK_ALERTS = {
  CPS_SNAPSHOT_BEHIND: LATE_SNAPSHOT,
  CPS_PREV_SNAPSHOT_OLD: LATE_SNAPSHOT,
  REPLICATION_OPLOG_WINDOW_RUNNING_OUT: "look at the oplog size in Atlas. An open alert says it holds too few hours of changes, and a node that is away longer has to copy all data again.",
};

const alertStep = (steps, types) => Object.keys(steps).filter((type) => types.indexOf(type) !== -1).map((type) => steps[type])[0];

const isEvent = (finding) => finding.detector === "events";

// An outage now: a node that is silent, or an event of the last day.
function outageStep(finding, at) {
  const kind = checkOf(finding);
  if (kind === "hosts") return "look at node " + nodeLabel(finding.evidence.node) + " in Atlas. It has sent Atlas no sign of life for " + spanText(finding.evidence.minutesSincePing * 60000) + ".";
  return isEvent(finding) && at - finding.lastSeen.getTime() <= DAY_MS ? eventStep(kind) : null;
}

function eventStep(kind) {
  if (kind === "CLUSTER_DELETED") return "check in Atlas who deleted the cluster and whether its backups are kept.";
  if (kind === "HOST_MONGOT_CRASHING_OOM") return "look at the search nodes in Atlas. The search process ran out of memory and crashed.";
  return null;
}

// What loses data only when something else fails too, and an event of days ago that nobody answered.
function riskStep(finding) {
  const seen = finding.evidence || {};
  const critical = finding.severity === "critical";
  const kind = checkOf(finding);
  if (kind === "backups" && seen.condition === "no_snapshot") return "look at Backup in Atlas. There is no completed snapshot to restore from.";
  if (kind === "backups" && critical) return "look at Backup in Atlas. The newest completed snapshot is " + seen.ageHours + " h old, and one is due every " + seen.frequencyHours + " h.";
  if (kind === "replication_lag" && critical) return "look at node " + nodeLabel(seen.node) + " in Atlas. Its copy of the data is " + spanText(seen.seconds * 1000) + " behind.";
  if (kind === "oplog_window" && critical) return "look at the oplog size in Atlas. It holds only " + seen.hours + " h of changes, and a node that is away longer has to copy all data again.";
  if (kind === "DISK_AUTO_SCALE_MAX_DISK_SIZE_FAIL") return "raise the storage limit in Atlas or free disk space. Atlas could not grow the disk past its limit.";
  return isEvent(finding) ? eventStep(kind) : null;
}

// Capacity that has run out.
function fullStep(finding, at) {
  const kind = checkOf(finding);
  if (finding.severity === "critical" && kind === "disk") return "free disk space or add storage. The disk is " + finding.evidence.percent + "% full.";
  if (finding.severity === "critical" && kind === "connections") return "close unused connections or move to a larger tier. Connections are at " + finding.evidence.percent + "% of the limit.";
  return kind === "DISK_AUTO_SCALE_MAX_DISK_SIZE_FAIL" && at - finding.lastSeen.getTime() <= DAY_MS ? riskStep(finding) : null;
}

// A disk that Atlas grows by itself has no deadline.
function forecastStep(finding) {
  const seen = finding.evidence || {};
  if (checkOf(finding) !== "disk_forecast" || seen.storageAutoScaling !== false) return null;
  return "free disk space, add storage or turn storage auto-scaling on. At the current pace Atlas blocks writes in " + days(seen.daysToWriteBlock) + ".";
}

// What the owner can do about a slow collection, by where the fix for its suggested index stands; null when it is in hand or was decided.
function loadStep(seen, suggestions, fixStates) {
  const kinds = suggestions.filter((item) => item.evidence.namespace === seen.namespace).map((item) => (item.state === "snoozed" ? "decided" : fixStates[item._id].kind));
  const has = (kind) => kinds.indexOf(kind) !== -1;
  if (has("ready")) return "approve or reject the index card for " + seen.namespace + " on the chat page.";
  if (has("unchecked")) return "press Retry on the index card for " + seen.namespace + " on the chat page.";
  if (["decided", "checking", "preparing"].some(has)) return null;
  if (has("available") || has("failed")) return "ask me to prepare the index Atlas suggests for " + seen.namespace + ".";
  return "ask me to look into the slow queries on " + seen.namespace + ".";
}

function shareText(seen) {
  const command = seen.command.replace(/ shape \w+$/, "");
  const database = seen.namespace.slice(0, seen.namespace.indexOf("."));
  return " One " + command + " pattern on " + seen.namespace + " took " + seen.loadSharePercent + "% of the slow query time Atlas logged for the " + database + " database in " + seen.windowHours + " h (a sample).";
}

function isLoad(finding, at) {
  const seen = finding.evidence || {};
  if (finding.detector !== "slow_query" || !(seen.loadSharePercent >= SHARE_MIN_PERCENT) || at - Date.parse(seen.loadShareAt) > SHARE_FRESH_MS) return false;
  // A query that mostly waits is slowed by something else, so it is not the one to change first.
  return !/^mostly (?!working)/.test(seen.spends || "");
}

// The one thing to do first, or null. The order is fixed: an outage now, capacity that has run out, a risk of data loss, a capacity deadline, then the
// largest measured share of slow query time. Nothing is scored across them. `open` holds only findings that are current.
function nextStep({ alerts, open, suggestions, fixStates, at }) {
  const urgent = open.slice().sort(byUrgency);
  const first = (stepOf) => urgent.map((finding) => stepOf(finding, at)).filter(Boolean)[0];
  const step = alertStep(OUTAGE_ALERTS, alerts) || first(outageStep) || first(fullStep) || first(riskStep) || alertStep(RISK_ALERTS, alerts) || first(forecastStep) || firstLoad(open, suggestions, fixStates, at);
  return step ? oneLine("Do first: " + step) : null;
}

function firstLoad(open, suggestions, fixStates, at) {
  const load = open.filter((finding) => isLoad(finding, at)).map((finding) => finding.evidence).sort((a, b) => b.loadSharePercent - a.loadSharePercent || b.totalMs - a.totalMs);
  for (const seen of load) {
    const step = loadStep(seen, suggestions, fixStates);
    if (step) return step + shareText(seen);
  }
  return null;
}

// Each pattern's share of the slow query time the read saw, which is the configured database's only. A read that may have missed lines has no whole to take a share of.
function addLoadShares(detected, at) {
  if (!detected.complete || detected.resolveAbsent === false) return;
  const seen = detected.candidates.concat(detected.sustain).map((row) => row.evidence);
  const total = seen.reduce((sum, evidence) => sum + evidence.totalMs, 0);
  if (total === 0) return;
  seen.forEach((evidence) => {
    Object.assign(evidence, { loadSharePercent: wholeOf((evidence.totalMs * 100) / total + 0.5), loadShareAt: new Date(at).toISOString() });
  });
}

module.exports = { nextStep, addLoadShares };
