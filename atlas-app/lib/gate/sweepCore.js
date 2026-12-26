"use strict";

const { normalizeConfig, isQuiet } = require("./gateCore");
const { applyDetectorRun } = require("./findingsCore");
const { recordFacts, tiersOf } = require("./gateShared");
const { tellFindings } = require("./findingsTell");
const { checkFollowUps } = require("./followUps");
const { READ_ONLY, blindSpot, recordBlindSpots } = require("./blindSpots");
const { eventsDetector } = require("./eventsDetector");
const { vitalsDetector } = require("./vitalsDetector");
const { localStamp } = require("./zoneTime");
const { factLines } = require("./workload");
const { hostsDetector, backupsDetector } = require("./healthDetectors");
const { failedLoginsDetector } = require("./securityDetectors");
const { credentialsDetector, mcpCredentialsDetector } = require("./credentialDetector");

const STATE_ID = "sweep";
const VITALS_ID = "vitals";
const CHECKS_ID = "checks";
const RATE_LIMITED_SWEEPS = 3;
const LONG_GAP_MS = 60 * 60 * 1000;
// A detector has a name, read(deps, config, state, at), shouldResolve(config, read) and describeResolution(finding, read, config); it may carry its own source and role for the blind spot.
const DETECTORS = [eventsDetector, vitalsDetector, backupsDetector, hostsDetector, failedLoginsDetector, credentialsDetector, mcpCredentialsDetector];
const SOURCES = { events: "Atlas events", vitals: "Cluster vitals", backups: "Cloud backups", hosts: "Cluster nodes" };
// A detector that lists checks that found nothing (read.checks) has them stored with the read time for the morning brief; an unreadable or skipped read stores none, so the brief never claims them.
const REPORTS_CHECKS = ["vitals", "backups", "hosts"];

// A card the owner removed leaves an empty record, so that no run is still told of it.
async function recordWorkload(collections, config, at) {
  if (config.workload) await recordFacts(collections, "workload", at, factLines(config));
  else await collections.gateState.updateOne({ _id: "facts:workload" }, { $set: { lines: [], more: 0 } });
}

async function recordChecks(collections, name, at, items) {
  if (REPORTS_CHECKS.indexOf(name) === -1) return;
  await collections.gateState.updateOne({ _id: CHECKS_ID }, { $set: { [name]: { at: new Date(at), items } } }, { upsert: true });
}

function sourceOf(detector) {
  return detector.source || SOURCES[detector.name] || detector.name;
}

function roleOf(detector) {
  return detector.role || READ_ONLY;
}

function timeOf(value) {
  return value instanceof Date ? value.getTime() : null;
}

// What a long gap held: findings that opened or opened again at this return, and events that recurred while nothing checked.
async function foundWhileDown(findings, since) {
  const all = await findings.find({ state: { $ne: "resolved" } }).toArray();
  return all.filter((finding) => timeOf(finding.firstSeen) > since || (finding.detector === eventsDetector.name && timeOf(finding.lastSeen) > since)).length;
}

async function tellGap(deps, config, gap) {
  const count = await foundWhileDown(deps.collections.findings, gap.from.getTime());
  await deps.emitNotice({
    cause: "down:" + gap.from.toISOString(),
    text:
      "Down from " + localStamp(gap.from.getTime(), config) + " to " + localStamp(gap.to.getTime(), config) + "; " + count + (count === 1 ? " finding" : " findings") +
      " while down. The checks run once now, not once for every missed time, and today's daily limit of diagnoses goes to the most severe first.",
  });
}

function readDetail(read) {
  const detail = { kind: read.kind };
  if (read.status !== undefined) detail.status = read.status;
  if (read.retryAfterSeconds !== undefined) detail.retryAfterSeconds = read.retryAfterSeconds;
  if (read.address !== undefined) detail.address = read.address;
  return detail;
}

async function interruptForCapacity(deps, config, candidates, pending) {
  for (const metric of ["disk", "connections"]) {
    const id = "vitals:" + config.clusterName + ":" + metric;
    if (!candidates.some((item) => item.fingerprint === id && item.severity === "critical")) continue;
    const finding = pending.find((item) => item._id === id);
    if (!finding) continue;
    // The outbox upserts one notice per critical transition. Keep the full diagnosis pending until morning.
    await deps.emitNotice({
      cause: "critical_capacity:" + metric + ":" + (finding.criticalSince || finding.firstSeen).getTime(),
      text: "Critical " + (metric === "disk" ? "disk usage" : "connection usage") + " sustained. Check capacity in Atlas now.",
    });
  }
}

async function readDetector(detector, deps, config, state, at) {
  try {
    return await detector.read(deps, config, state, at);
  } catch (err) {
    return { ok: false, kind: "error", detail: err.message };
  }
}

// Three 429 sweeps in a row are a finding of their own; one read that completes resolves it.
function rateLimitRun(detector, state, limited) {
  const sweeps = state.rateLimitedSweeps;
  return {
    detector: "sweep:" + detector.name,
    complete: true,
    candidates: !limited
      ? []
      : [
          {
            fingerprint: "sweep:" + detector.name + ":rate_limited",
            severity: "warn",
            title: "Atlas rate-limited the " + detector.name + " read in " + sweeps + " sweeps in a row",
            evidence: { consecutiveSweeps: sweeps },
          },
        ],
    describeResolution: () => ({ observed: "the read succeeded again" }),
  };
}

async function recordSweepConfigError(collections, at, message) {
  const tick = { at: new Date(at), cause: "config_error", error: message };
  await collections.sweepTicks.insertOne(tick);
  return tick;
}

async function runOnce(deps) {
  const { collections } = deps;
  let config;
  try {
    config = normalizeConfig(deps.config);
  } catch (err) {
    return recordSweepConfigError(collections, deps.now(), err.message);
  }
  const at = deps.now();
  const stored = await collections.gateState.findOne({ _id: STATE_ID });
  const states = stored && stored.detectors ? stored.detectors : {};
  const last = stored && stored.ranAt instanceof Date ? stored.ranAt : null;
  // The local runner's heartbeat says it was up after the last sweep; the hosted app has only its sweeps to go by.
  const alive = deps.runner && deps.runner.lastAlive ? await deps.runner.lastAlive() : null;
  const from = last && typeof alive === "number" && alive > last.getTime() ? new Date(alive) : last;
  // Kept until a read succeeds: a summary made while every source is still unreachable would count nothing.
  let gap = (stored && stored.gap) || (from && at - from.getTime() > LONG_GAP_MS ? { from, to: new Date(at) } : null);
  const toTell = [];
  const tick = { at: new Date(at), cause: "no_change", detectors: {} };
  const spots = [];
  for (const detector of DETECTORS) {
    const state = states[detector.name] || {};
    const skipUntil = timeOf(state.skipUntil);
    if (skipUntil !== null && at < skipUntil) {
      await collections.sweepTicks.insertOne({ at: new Date(at), level: "warn", detector: detector.name, cause: "retry_after_wait", skipUntil: new Date(skipUntil) });
      tick.detectors[detector.name] = { status: "skipped" };
      spots.push(blindSpot(sourceOf(detector), roleOf(detector), { kind: "rate_limited" }, deps.localRunner));
      await recordChecks(collections, detector.name, at, []);
      continue;
    }
    const read = await readDetector(detector, deps, config, state, at);
    if (!read.ok) {
      const line = { at: new Date(at), level: "warn", detector: detector.name, cause: read.kind, read: readDetail(read) };
      if (read.kind === "config_error") line.error = read.detail;
      await collections.sweepTicks.insertOne(line);
      tick.detectors[detector.name] = { status: "skipped" };
      spots.push(blindSpot(sourceOf(detector), roleOf(detector), readDetail(read), deps.localRunner));
      await recordChecks(collections, detector.name, at, []);
      const limited = read.kind === "rate_limited";
      const sweeps = limited ? (state.rateLimitedSweeps || 0) + 1 : 0;
      states[detector.name] = Object.assign({}, state, {
        rateLimitedSweeps: sweeps,
        skipUntil: limited && typeof read.retryAfterSeconds === "number" ? new Date(at + read.retryAfterSeconds * 1000) : null,
      });
      if (sweeps >= RATE_LIMITED_SWEEPS) {
        const limitedRun = await applyDetectorRun(deps, rateLimitRun(detector, states[detector.name], true));
        limitedRun.toTell.forEach((finding) => toTell.push(finding));
      }
      continue;
    }
    const applied = await applyDetectorRun(deps, {
      detector: detector.name,
      complete: true,
      candidates: read.candidates,
      sustain: read.sustain,
      resolveAbsent: read.resolveAbsent,
      shouldResolve: detector.shouldResolve(config, read),
      describeResolution: (finding) => detector.describeResolution(finding, read, config),
    });
    if (config.interruptCriticalCapacity && detector === vitalsDetector && isQuiet(at, config)) {
      await interruptForCapacity(deps, config, read.candidates, applied.toTell);
    }
    applied.toTell.forEach((finding) => toTell.push(finding));
    const cleared = await applyDetectorRun(deps, rateLimitRun(detector, state, false));
    cleared.toTell.forEach((finding) => toTell.push(finding));
    tick.detectors[detector.name] = { status: "read", candidateCount: read.candidates.length, resolvedCount: applied.resolved.length };
    if (read.skipped && read.skipped.length > 0) tick.detectors[detector.name].skipped = read.skipped;
    if (read.stats) Object.assign(tick.detectors[detector.name], read.stats);
    await recordChecks(collections, detector.name, at, read.checks || []);
    await recordFacts(collections, detector.name, at, read.facts);
    // The latest vitals are kept for the morning brief; only a complete read replaces them. The day's latest is also kept under its UTC date,
    // so the fact sheet can show today beside about a week ago.
    const missing = read.vitals && read.skipped.filter((item) => (item.check === "disk" || item.check === "connections") && (item.reason === "no_data" || item.reason === "partial_data"));
    if (missing && missing.length) {
      spots.push({ source: sourceOf(detector), reason: "incomplete recent readings for " + missing.map((item) => item.check).join(" and "), fix: "check node metrics in Atlas." });
    } else if (read.vitals) {
      const snapshot = Object.assign({}, read.vitals, { at: new Date(at) });
      await collections.gateState.updateOne({ _id: VITALS_ID }, { $set: snapshot }, { upsert: true });
      const dayId = "vitals-day:" + new Date(at).toISOString().slice(0, 10);
      const seen = tiersOf(await collections.gateState.findOne({ _id: dayId }));
      const tiers = seen.indexOf(snapshot.tier) === -1 ? seen.concat(snapshot.tier) : seen;
      await collections.gateState.updateOne({ _id: dayId }, { $set: Object.assign({ tiers }, snapshot) }, { upsert: true });
    }
    states[detector.name] = Object.assign({}, state, { lastReadAt: new Date(at), rateLimitedSweeps: 0, skipUntil: null });
    if (read.seenEvents !== undefined) states[detector.name].seenEvents = read.seenEvents;
  }
  if (gap && Object.keys(tick.detectors).some((name) => tick.detectors[name].status === "read")) {
    await tellGap(deps, config, gap);
    gap = null;
  }
  await recordWorkload(collections, config, at);
  await recordBlindSpots(collections, "blind:sweep", at, spots);
  await collections.gateState.updateOne({ _id: STATE_ID }, { $set: { detectors: states, ranAt: new Date(at), gap } }, { upsert: true });

  if (toTell.length > 0) {
    if (isQuiet(at, config)) {
      tick.cause = "quiet_hold";
      tick.pendingCount = toTell.length;
    } else {
      const woke = await tellFindings(deps, config, at, toTell, "next check (every 30 minutes)");
      tick.cause = woke.cause;
      if (woke.workId) tick.workId = woke.workId;
      if (woke.outcome) tick.outcome = woke.outcome;
    }
  }
  // Last: it reads whole days of the log, and nothing the owner needs sooner may wait for that.
  try {
    await checkFollowUps(deps, config, at);
  } catch (err) {
    await collections.sweepTicks.insertOne({ at: new Date(at), level: "warn", cause: "follow_up_error", error: err.message });
  }
  await collections.sweepTicks.insertOne(tick);
  return tick;
}

async function runSweep(deps) {
  try {
    return await runOnce(deps);
  } catch (err) {
    try {
      await deps.collections.sweepTicks.insertOne({ at: new Date(deps.now()), cause: "error", error: err.message });
    } catch (recordErr) {
      // the original error is the one to surface
    }
    throw err;
  }
}

module.exports = { runSweep, recordSweepConfigError };
