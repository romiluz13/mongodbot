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

module.exports = { inWatchedDatabase, isArray, isLocalRunner, failureOf, SEVERITY_RANK, sizeText, recordFacts };
