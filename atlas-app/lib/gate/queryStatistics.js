"use strict";

const { isArray } = require("./gateShared");

// The API's maximum for nSummaries.
const MAX_SUMMARIES = 100;
// Below this many recorded runs an average per run says little.
const FEWEST_RUNS = 30;
// Smaller differences per run are noise: working time is in whole milliseconds.
const DOCS_NOISE = 10;
const MS_NOISE = 1;
const PAGE_SIZE = 500;
const RESTARTS = ["CLUSTER_INSTANCE_RESTARTED", "CLUSTER_INSTANCE_STOP_START", "CLUSTER_INSTANCE_REPLACED", "CLUSTER_MONGODB_VERSION_UPDATED", "OS_MAINTENANCE_RESTART", "PROCESS_RESTART_REQUESTED", "AUTO_HEALING_REQUESTED_CRITICAL_INSTANCE_POWER_CYCLE"];

// How Atlas collected the statistics of an answer, or null when it did not say. Counts collected in two ways do not compare.
function collectedAs(answer) {
  const collected = answer.queryStatsCollection;
  return collected !== null && typeof collected === "object" ? [collected.mode, collected.sampleRate, collected.rateLimitPerSecond].join(" ") : null;
}

// When Atlas listed a restart of the cluster since then, the latest first, or null when that cannot be told.
// The server keeps the statistics in memory: a restart empties them, and with them the first-seen times.
async function restartsSince(reader, config, since) {
  const read = await reader.listEvents({ groupId: config.groupId, eventType: RESTARTS, minDate: new Date(since).toISOString(), pageNum: 1, itemsPerPage: PAGE_SIZE, includeCount: false });
  const events = read.ok && read.body ? read.body.results : null;
  if (!isArray(events) || events.length >= PAGE_SIZE) return null;
  const times = events.filter((event) => !event.clusterName || event.clusterName === config.clusterName).map((event) => Date.parse(event.created));
  return times.some(isNaN) ? null : times.sort((a, b) => b - a);
}

const plain = (value) => value.toFixed(value < 10 ? 1 : 0).replace(/\.0$/, "");

module.exports = { MAX_SUMMARIES, FEWEST_RUNS, DOCS_NOISE, MS_NOISE, collectedAs, restartsSince, plain };
