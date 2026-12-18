"use strict";

const { isArray, failureOf } = require("./gateShared");
const { listClusterProcesses } = require("./vitalsDetector");
const { localStamp } = require("./zoneTime");

const MINUTE_MS = 60000;
const HOUR_MS = 3600000;
const SNAPSHOT_PAGE_SIZE = 100;
const SNAPSHOT_MAX_PAGES = 10;
// Hours between snapshots for each policy frequency; a monthly or yearly item is taken as its longest length, so it only sets the frequency when it is the only one.
const FREQUENCY_HOURS = { daily: 24, weekly: 168, monthly: 744, yearly: 8784 };

// The Functions scan rejects Math, so rounding and whole units are remainder computations (values here are never negative).
function tenths(value) {
  const shifted = value * 10 + 0.5;
  return (shifted - (shifted % 1)) / 10;
}

function wholeUnits(ms, unitMs) {
  const units = ms / unitMs;
  return units <= 0 ? 0 : units - (units % 1);
}

function summary(read) {
  const out = { ok: true, candidates: read.candidates, checks: read.checks };
  if (read.facts) out.facts = read.facts;
  if (read.nodes) out.nodes = read.nodes;
  return out;
}

// Node liveness from the process list alone, so a dead node whose measurements fail cannot hide it. Atlas calls a host down after 15 minutes
// and treats more than 24 hours as critical (Atlas Architecture Center, monitoring and alerts).
async function readHosts(deps, config, state, at) {
  const listed = await listClusterProcesses(deps, config);
  if (!listed.ok) return failureOf(listed);
  if (listed.processes.length === 0) return { ok: false, kind: "no_processes" };
  const candidates = [];
  let counted = 0;
  let pinging = 0;
  let newestAge = null;
  const nodes = {};
  listed.processes.forEach((atlasHost) => {
    nodes[atlasHost.userAlias] = "unmeasured";
    const ping = Date.parse(atlasHost.lastPing);
    if (atlasHost.typeName === "NO_DATA" || isNaN(ping)) return;
    counted++;
    const ageMs = at > ping ? at - ping : 0;
    if (newestAge === null || ageMs < newestAge) newestAge = ageMs;
    if (ageMs <= config.hostPingStaleMinutes * MINUTE_MS) {
      pinging++;
      nodes[atlasHost.userAlias] = "pinging";
      return;
    }
    const minutes = wholeUnits(ageMs, MINUTE_MS);
    candidates.push({
      fingerprint: "hosts:" + config.clusterName + ":" + atlasHost.userAlias,
      severity: ageMs > config.hostPingCriticalHours * HOUR_MS ? "critical" : "warn",
      title:
        config.clusterName + " node " + atlasHost.userAlias + " has not pinged Atlas for " + minutes + " min (last ping " + localStamp(ping, config) + "). Atlas calls a host down after " +
        config.hostPingStaleMinutes + " min. Fix: check the node in Atlas (Clusters, Metrics).",
      evidence: { node: atlasHost.userAlias, lastPing: atlasHost.lastPing, minutesSincePing: minutes, limitMinutes: config.hostPingStaleMinutes },
    });
  });
  const unmeasured = listed.processes.length - counted;
  const value = () => pinging + " of " + listed.processes.length + ", newest ping " + wholeUnits(newestAge, MINUTE_MS) + " min ago" + (unmeasured > 0 ? ", " + unmeasured + " with no ping data" : "");
  const checks = candidates.length === 0 && counted > 0 ? [{ label: "nodes pinging", value: value() }] : [];
  return summary({ candidates, checks, nodes });
}

const nodeOf = (finding) => finding._id.slice(finding._id.indexOf(":", "hosts:".length) + 1);

// A listed node clears its finding only by pinging; a node the complete listing no longer holds has nothing left to clear.
const hostShouldResolve = (config, read) => (finding) => read.nodes[nodeOf(finding)] !== "unmeasured";

function describeHostResolution(finding, read) {
  return read.nodes[nodeOf(finding)] === undefined ? { observed: "the node is no longer listed", subjectGone: true } : { observed: "the node pings Atlas again" };
}

// The cluster's snapshot frequency: the shortest period among the schedule's policy items (hourly items are every frequencyInterval hours).
function frequencyHoursOf(schedule) {
  const policies = schedule && isArray(schedule.policies) ? schedule.policies : [];
  let shortest = null;
  policies.forEach((policy) => {
    (policy && isArray(policy.policyItems) ? policy.policyItems : []).forEach((item) => {
      const hours = item.frequencyType === "hourly" ? item.frequencyInterval : FREQUENCY_HOURS[item.frequencyType];
      if (typeof hours === "number" && hours > 0 && (shortest === null || hours < shortest)) shortest = hours;
    });
  });
  return shortest;
}

async function readSnapshots(reader, config) {
  const items = [];
  for (let pageNum = 1; pageNum <= SNAPSHOT_MAX_PAGES; pageNum++) {
    const page = await reader.listBackupSnapshots({ groupId: config.groupId, clusterName: config.clusterName, pageNum, itemsPerPage: SNAPSHOT_PAGE_SIZE, includeCount: false });
    if (!page.ok) return failureOf(page);
    const results = page.body && page.body.results;
    if (!isArray(results)) return { ok: false, kind: "bad_response" };
    results.forEach((result) => items.push(result));
    if (results.length < SNAPSHOT_PAGE_SIZE) return { ok: true, items };
  }
  return { ok: false, kind: "page_cap" };
}

// The newest completed snapshot is due again one frequency after it was taken. Later than that plus the margin is a warn finding, and more than the documented
// 12 hours behind the schedule is critical (Atlas Architecture Center: "Backup schedule behind", > 12 hours).
async function readBackups(deps, config, state, at) {
  const schedule = await deps.reader.getBackupSchedule({ groupId: config.groupId, clusterName: config.clusterName });
  if (!schedule.ok) return failureOf(schedule);
  const frequency = frequencyHoursOf(schedule.body);
  if (frequency === null) return { ok: false, kind: "bad_response" };
  const snapshots = await readSnapshots(deps.reader, config);
  if (!snapshots.ok) return snapshots;
  let newest = null;
  snapshots.items.forEach((snapshot) => {
    const taken = snapshot && snapshot.status === "completed" ? Date.parse(snapshot.createdAt) : NaN;
    if (!isNaN(taken) && (newest === null || taken > newest.at)) newest = { at: taken, createdAt: snapshot.createdAt };
  });
  const facts = snapshotFacts(snapshots.items, newest, frequency, config);
  const name = config.clusterName;
  // "No completed snapshot" and "snapshot too old" are one episode under one id, so turning into the other never reads as a recovery.
  const fingerprint = "backups:" + name + ":stale";
  if (newest === null) {
    return summary({
      candidates: [
        {
          fingerprint,
          severity: "warn",
          title: name + " has no completed backup snapshot, and its schedule takes one every " + frequency + " h. Fix: look at Backup in Atlas.",
          evidence: { condition: "no_snapshot", frequencyHours: frequency, snapshotsRead: snapshots.items.length },
        },
      ],
      checks: [],
      facts,
    });
  }
  const ageHours = (at > newest.at ? at - newest.at : 0) / HOUR_MS;
  const behind = ageHours - frequency;
  if (behind <= config.backupMarginHours) {
    return summary({ candidates: [], checks: [{ label: "newest backup", value: tenths(ageHours) + " h old, one due every " + frequency + " h" }], facts });
  }
  return summary({
    candidates: [
      {
        fingerprint,
        severity: behind > config.backupBehindCriticalHours ? "critical" : "warn",
        title:
          name + "'s newest completed backup snapshot is " + tenths(ageHours) + " h old, but its schedule takes one every " + frequency + " h (taken " + localStamp(newest.at, config) +
          "). Fix: look at Backup in Atlas for failed snapshots.",
        evidence: { newestCompleted: newest.createdAt, ageHours: tenths(ageHours), frequencyHours: frequency, marginHours: config.backupMarginHours, behindHours: tenths(behind) },
      },
    ],
    checks: [],
    facts,
  });
}

function snapshotFacts(snapshots, newestCompleted, frequency, config) {
  let latest = null;
  snapshots.forEach((snapshot) => {
    const taken = snapshot ? Date.parse(snapshot.createdAt) : NaN;
    if (!isNaN(taken) && (latest === null || taken > latest.at)) latest = { at: taken, snapshot };
  });
  if (latest === null) return ["Backup snapshots: Atlas lists none."];
  const snapshot = latest.snapshot;
  // Atlas's frequencyType names a policy item, not a rate: an "hourly" one can run every 6 h.
  const label = snapshot.frequencyType && "(" + snapshot.frequencyType + " label; one due every " + frequency + " h)";
  const kind = [snapshot.snapshotType, label].filter(Boolean).join(" ");
  const lines = ["Newest backup snapshot: " + localStamp(latest.at, config) + ", status " + [snapshot.status, kind, snapshot.type].filter(Boolean).join(", ") + "."];
  if (snapshot.status !== "completed") {
    lines.push(newestCompleted === null ? "No completed backup snapshot is listed." : "Newest completed backup snapshot: " + localStamp(newestCompleted.at, config) + ".");
  }
  return lines;
}

function describeBackupResolution() {
  return { observed: "a completed snapshot is inside its schedule again" };
}

const shouldResolve = () => () => true;

module.exports = {
  hostsDetector: { name: "hosts", read: readHosts, shouldResolve: hostShouldResolve, describeResolution: describeHostResolution },
  backupsDetector: { name: "backups", read: readBackups, shouldResolve, describeResolution: describeBackupResolution },
};
