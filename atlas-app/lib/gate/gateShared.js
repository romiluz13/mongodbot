"use strict";

// The Atlas Functions runtime has no static Array methods, so arrays are recognised by their tag.
function isArray(value) {
  return Object.prototype.toString.call(value) === "[object Array]";
}

// A failed reader answer reduced to the fields a blind spot and a tick need.
function failureOf(read) {
  const out = { ok: false, kind: read.kind };
  if (read.status !== undefined) out.status = read.status;
  if (read.address !== undefined) out.address = read.address;
  if (read.retryAfterSeconds !== undefined) out.retryAfterSeconds = read.retryAfterSeconds;
  if (read.detail !== undefined) out.detail = read.detail;
  return out;
}

const SEVERITY_RANK = { info: 0, warn: 1, critical: 2 };

// Only these detectors watch a state from one check to the next; a suggestion or a setting has no moment it began.
const STATE_DETECTORS = ["vitals", "hosts"];

// A local runner's values.json keeps the stub client id its own gateway answers (README, Values template); a cloud app holds a real service account's.
function isLocalRunner(agentEngineClientId) {
  return agentEngineClientId === "local-stub";
}

const SIZE_UNITS = ["B", "KiB", "MiB", "GiB", "TiB"];

// Sizes are bytes end to end and are converted only here, in 1024 steps with binary labels (Atlas Administration API sizeBytes; $collStats scale 1 is bytes).
// Whole numbers below a MiB, tenths from there; the Functions scan rejects Math, so no rounding call.
function sizeText(bytes) {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < SIZE_UNITS.length - 1) {
    value = value / 1024;
    unit++;
  }
  let text = unit === 0 ? String(value) : value.toFixed(unit === 1 ? 0 : 1);
  if (unit > 0 && unit < SIZE_UNITS.length - 1 && parseFloat(text) >= 1024) {
    value = value / 1024;
    unit++;
    text = value.toFixed(1);
  }
  return text + " " + SIZE_UNITS[unit];
}

const FACT_LINES = 60;
const FACT_LINE_CHARS = 200;

function factLine(line) {
  const text = String(line).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ");
  return text.length > FACT_LINE_CHARS ? text.slice(0, FACT_LINE_CHARS - 3) + "..." : text;
}

// What a detector read and would otherwise drop, kept in gateState for the agent's fact sheet (deployment_facts). Only a detector that read its source
// passes lines, so a failed or skipped read leaves the older facts with their older read time.
async function recordFacts(collections, detector, at, lines) {
  if (!isArray(lines)) return;
  await collections.gateState.updateOne(
    { _id: "facts:" + detector },
    { $set: { at: new Date(at), lines: lines.slice(0, FACT_LINES).map(factLine), more: lines.length > FACT_LINES ? lines.length - FACT_LINES : 0 } },
    { upsert: true }
  );
}

// Atlas answers for the whole cluster; MongoDBot reads and names one database of it.
const inWatchedDatabase = (config, namespace) => !config.databaseName || namespace.startsWith(config.databaseName + ".");

// Work that must not hold a run: it settles as its promise does, or rejects after `ms`.
function within(clock, ms, start) {
  return new Promise((resolve, reject) => {
    const timer = clock.setTimeout(() => reject(Object.assign(new Error("no answer in " + ms / 1000 + " s"), { kind: "timeout" })), ms);
    const settle = (done) => (value) => {
      clock.clearTimeout(timer);
      done(value);
    };
    Promise.resolve().then(start).then(settle(resolve), settle(reject));
  });
}

// What a finding is about: the check of the vitals, the type of an event, else its detector.
function checkOf(finding) {
  return finding.detector === "vitals" || finding.detector === "events" ? finding._id.split(":")[2] : finding.detector;
}

// The collection a finding is about, or null for one of a database or the whole cluster. An index finding has it only in its fingerprint.
function namespaceOf(finding) {
  return (finding.evidence && finding.evidence.namespace) || (finding.detector === "drop_index" ? finding._id.split(":")[1] : null);
}

// Every tier a day's checks saw. A record from before the list was kept holds only the last one.
function tiersOf(day) {
  return day ? day.tiers || [day.tier] : [];
}

function byUrgency(a, b) {
  return SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || a.firstSeen.getTime() - b.firstSeen.getTime() || (a._id < b._id ? -1 : 1);
}

module.exports = { STATE_DETECTORS, namespaceOf, tiersOf, within, checkOf, byUrgency, inWatchedDatabase, isArray, isLocalRunner, failureOf, SEVERITY_RANK, sizeText, recordFacts };
