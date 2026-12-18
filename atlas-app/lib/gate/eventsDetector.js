"use strict";

const { isArray } = require("./gateShared");
const { localStamp } = require("./zoneTime");

const DEFAULT_EVENT_SEVERITIES = {
  COMPUTE_AUTO_SCALE_MAX_INSTANCE_SIZE_FAIL_BASE: "warn",
  DISK_AUTO_SCALE_MAX_DISK_SIZE_FAIL: "critical",
  INDEX_FAILED_INDEX_BUILD: "warn",
  FTS_INDEX_STALE: "warn",
  FTS_INDEX_BUILD_FAILED: "warn",
  HOST_MONGOT_CRASHING_OOM: "critical",
  GROUP_SERVICE_ACCOUNT_SECRETS_EXPIRING: "warn",
  COMPUTE_AUTO_SCALE_INITIATED_BASE: "info",
  CLUSTER_UPDATE_COMPLETED: "info",
  CLUSTER_DELETED: "critical",
  PROJECT_SCHEDULED_MAINTENANCE: "warn",
  CPS_SNAPSHOT_FAILED: "warn",
  CPS_SNAPSHOT_FALLBACK_FAILED: "warn",
  CPS_COPY_SNAPSHOT_FAILED: "warn",
};

const PAGE_SIZE = 500;
const MAX_PAGES = 5;
const DAY_MS = 86400000;
// Events can reach Atlas's list late, so each read starts this long before the last successful one; ids already counted keep the overlap from counting twice.
const OVERLAP_MS = 10 * 60000;

function titleOf(event, count, lastMs, config) {
  return event.type + " on " + (event.cluster === null ? "the project" : event.cluster) + ": " + count + (count === 1 ? " event" : " events") + ", last " + localStamp(lastMs, config);
}

async function read(deps, config, state, at) {
  const lastReadAt = state.lastReadAt instanceof Date ? state.lastReadAt.getTime() : null;
  const minDate = new Date(lastReadAt === null ? at - config.eventFirstLookbackDays * DAY_MS : lastReadAt - OVERLAP_MS).toISOString();
  const items = [];
  for (let pageNum = 1; ; pageNum++) {
    if (pageNum > MAX_PAGES) return { ok: false, kind: "page_cap" };
    const page = await deps.reader.listEvents({
      groupId: config.groupId,
      eventType: Object.keys(config.eventSeverities),
      minDate,
      pageNum,
      itemsPerPage: PAGE_SIZE,
      includeCount: false,
    });
    if (!page.ok) return { ok: false, kind: page.kind, status: page.status, retryAfterSeconds: page.retryAfterSeconds };
    const results = page.body && page.body.results;
    if (!isArray(results)) return { ok: false, kind: "bad_response" };
    results.forEach((result) => items.push(result));
    if (results.length < PAGE_SIZE) break;
  }
  const seen = {};
  (isArray(state.seenEvents) ? state.seenEvents : []).forEach((entry) => {
    seen[entry.id] = true;
  });
  const counted = [];
  const groups = {};
  items.forEach((raw) => {
    const type = raw.eventTypeName;
    if (!type || !config.eventSeverities[type]) return;
    if (raw.clusterName && raw.clusterName !== config.clusterName) return;
    const cluster = raw.clusterName || null;
    const key = "event:" + (cluster === null ? "project" : cluster) + ":" + type;
    if (seen[raw.id]) return;
    const parsed = Date.parse(raw.created);
    const createdMs = isNaN(parsed) ? at : parsed;
    counted.push({ id: raw.id, created: createdMs });
    if (!groups[key]) groups[key] = { type, cluster, events: [] };
    groups[key].events.push({ id: raw.id, createdMs });
  });
  const candidates = Object.keys(groups)
    .sort()
    .map((key) => {
      const group = groups[key];
      const sorted = group.events.slice().sort((a, b) => a.createdMs - b.createdMs);
      const first = sorted[0];
      const last = sorted[sorted.length - 1];
      return {
        fingerprint: key,
        severity: config.eventSeverities[group.type],
        title: titleOf(group, sorted.length, last.createdMs, config),
        lastSeen: new Date(last.createdMs),
        evidence: {
          count: sorted.length,
          firstCreated: new Date(first.createdMs).toISOString(),
          lastCreated: new Date(last.createdMs).toISOString(),
          latestEventId: last.id,
        },
      };
    });
  // The next read starts at at - OVERLAP_MS, so an event created earlier cannot come back and its id need not be kept.
  const remembered = (isArray(state.seenEvents) ? state.seenEvents : []).concat(counted).filter((entry) => entry.created >= at - OVERLAP_MS);
  return { ok: true, candidates, seenEvents: remembered };
}

function shouldResolve(config) {
  // A warn or critical finding that has not been told yet stays open, so the owner hears of it before it is closed.
  // One the owner acknowledged or snoozed in chat is never told (his tools change only state), so it does not wait.
  return (finding, at) =>
    (finding.tellPending !== true || finding.state === "acknowledged" || finding.state === "snoozed") &&
    at - finding.lastSeen.getTime() >= config.eventResolveDays * DAY_MS;
}

function describeResolution(finding, read, config) {
  return { observed: "no recurrence since " + localStamp(finding.lastSeen.getTime(), config || {}) };
}

module.exports = { eventsDetector: { name: "events", read, shouldResolve, describeResolution }, DEFAULT_EVENT_SEVERITIES };
