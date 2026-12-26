"use strict";

const { normalizeConfig, isQuiet } = require("./gateCore");
const { applyDetectorRun } = require("./findingsCore");
const { recordFacts } = require("./gateShared");
const { tellFindings } = require("./findingsTell");
const { startFixRun } = require("./fixCards");
const { startCheckup } = require("./expertCheckup");
const { READ_ONLY, OBSERVABILITY, blindSpot, recordBlindSpots } = require("./blindSpots");
const { DETECTOR: DROP_INDEX, detectDropIndexes, describeDropIndexResolution } = require("./dropIndexDetector");
const { DETECTOR: SUGGESTED_INDEX, detectSuggestedIndexes, describeSuggestedIndexResolution } = require("./suggestedIndexDetector");
const { DETECTOR: SLOW_QUERY, readSlowQueries, detectSlowQueries, describeSlowQueryResolution } = require("./slowQueryDetector");

const { SECURITY_DETECTORS } = require("./securityDetectors");
const { dataSizeDetector } = require("./dataSizeDetector");
const { diskForecastDetector } = require("./diskForecastDetector");
const { INSIGHT_DETECTORS } = require("./insightDetectors");
const { addLoadShares } = require("./nextStep");
const { namespaceDetector } = require("./namespaceDetector");

const HOUR_MS = 60 * 60 * 1000;
// Each detector reads and applies on its own, so an unreadable answer for one never resolves or changes the other's findings.
const DETECTORS = [
  {
    name: DROP_INDEX,
    source: "Unused index suggestions",
    role: READ_ONLY,
    read: (reader, config) => reader.listDropIndexSuggestions({ groupId: config.groupId, clusterName: config.clusterName }),
    detect: detectDropIndexes,
    describeResolution: describeDropIndexResolution,
  },
  {
    name: SUGGESTED_INDEX,
    source: "Suggested indexes",
    role: READ_ONLY,
    read: (reader, config, at) =>
      reader.listClusterSuggestedIndexes({ groupId: config.groupId, clusterName: config.clusterName, since: at - config.suggestedIndexWindowHours * HOUR_MS }),
    detect: detectSuggestedIndexes,
    describeResolution: describeSuggestedIndexResolution,
  },
  // Optional: it needs gateConfig.databaseName and a role the Admin API accepts for slowQueryLogs, so its absence or refusal is recorded on the tick but never changes the tick's cause.
  {
    name: SLOW_QUERY,
    source: "Slow queries",
    role: OBSERVABILITY,
    optional: true,
    skipNote: { reason: "no database is configured to read", fix: "set databaseName in gateConfig.", localFix: "set gateConfig.databaseName in values.json in the runner's directory." },
    unreadableStatus: "unavailable",
    skipReason: (config) => (config.databaseName ? null : "gateConfig.databaseName is not set"),
    read: readSlowQueries,
    detect: detectSlowQueries,
    describeResolution: describeSlowQueryResolution,
  },
].concat(SECURITY_DETECTORS, [dataSizeDetector, diskForecastDetector], INSIGHT_DETECTORS, [namespaceDetector]);

function readDetail(read) {
  const detail = { kind: read.kind };
  if (read.status !== undefined) detail.status = read.status;
  if (read.retryAfterSeconds !== undefined) detail.retryAfterSeconds = read.retryAfterSeconds;
  if (read.address !== undefined) detail.address = read.address;
  return detail;
}

async function recordAdvisorConfigError(collections, at, message) {
  const tick = { at: new Date(at), cause: "config_error", error: message };
  await collections.advisorTicks.insertOne(tick);
  return tick;
}

// The result of this run is delivered under its alert line, so the owner sees it was not on time.
async function labelLate(work, workId, due) {
  const item = await work.findOne({ _id: workId });
  if (item && item.alertLine) await work.updateOne({ _id: workId }, { $set: { alertLine: "Late daily review (due " + due + "). " + item.alertLine } });
}

async function runOnce(deps) {
  const { reader, collections } = deps;
  let config;
  try {
    config = normalizeConfig(deps.config);
  } catch (err) {
    return recordAdvisorConfigError(collections, deps.now(), err.message);
  }
  const at = deps.now();
  const tick = { at: new Date(at), cause: "no_change", detectors: {} };
  let toTell = [];
  let candidateCount = 0;
  let resolvedCount = 0;
  let readAny = false;
  const spots = [];
  for (const detector of DETECTORS) {
    const skipReason = detector.skipReason ? detector.skipReason(config) : null;
    if (skipReason) {
      tick.detectors[detector.name] = { status: "skipped", reason: skipReason };
      // A source with no note of its own shares another's remedy, so the owner is told it once.
      if (detector.skipNote) spots.push({ source: detector.source, reason: detector.skipNote.reason, fix: deps.localRunner ? detector.skipNote.localFix : detector.skipNote.fix });
      continue;
    }
    const read = await detector.read(reader, config, at, collections);
    let detected = { complete: false, candidates: [] };
    let thrown = null;
    if (read.ok) {
      try {
        detected = detector.detect(read.body, config);
        if (detector.name === SLOW_QUERY) addLoadShares(detected, at);
      } catch (err) {
        thrown = err;
      }
    }
    if (!detected.complete) {
      const detail = readDetail(thrown ? { kind: "error" } : read.ok ? { kind: "bad_response" } : read);
      tick.detectors[detector.name] = { status: detector.unreadableStatus || "unreadable", read: detail };
      spots.push(blindSpot(detector.source, detector.role, detail, deps.localRunner));
      if (thrown) tick.detectors[detector.name].error = thrown.message;
      else if (!read.ok && read.kind === "error" && read.detail) tick.detectors[detector.name].error = read.detail;
      if (!detector.optional && !tick.read) {
        tick.cause = "unknown";
        tick.read = detail;
      }
      continue;
    }
    const applied = await applyDetectorRun(deps, {
      detector: detector.name,
      complete: true,
      candidates: detected.candidates,
      sustain: detected.sustain,
      resolveAbsent: detected.resolveAbsent,
      // A detector that can tell an unmeasured subject from a cleared one answers per finding: null keeps it open.
      shouldResolve: detected.resolution && ((finding) => detected.resolution(finding) !== null),
      describeResolution: (finding) => (detected.resolution ? detected.resolution(finding) : detector.describeResolution(finding, at, config)),
    });
    await recordFacts(collections, detector.name, at, detected.facts);
    if (detector.keep) await detector.keep(collections, read.body, config);
    applied.toTell.forEach((finding) => toTell.push(finding));
    candidateCount += detected.candidates.length;
    resolvedCount += applied.resolved.length;
    readAny = true;
    tick.detectors[detector.name] = Object.assign({ status: "read", candidateCount: detected.candidates.length, resolvedCount: applied.resolved.length }, detected.stats || {});
  }
  await recordBlindSpots(collections, "blind:advisor", at, spots);
  if (readAny) {
    tick.candidateCount = candidateCount;
    tick.resolvedCount = resolvedCount;
  }
  // Only from what this run read: an older suggestion may be gone.
  const fixes = tick.detectors[SUGGESTED_INDEX].status === "read" ? await startFixRun(deps, config, at) : null;
  if (fixes) {
    tick.fixes = { workId: fixes.workId, count: fixes.ids.length, cause: fixes.cause };
    if (fixes.outcome) tick.fixes.outcome = fixes.outcome;
    // Its result explains them, so they need no second run.
    if (fixes.outcome === "started" || fixes.executionId) toTell = toTell.filter((finding) => fixes.ids.indexOf(finding._id) === -1);
  }
  if (toTell.length > 0) {
    if (isQuiet(at, config)) {
      tick.cause = "quiet_hold";
      tick.pendingCount = toTell.length;
    } else {
      const woke = await tellFindings(deps, config, at, toTell);
      tick.cause = woke.cause;
      if (woke.workId) tick.workId = woke.workId;
      if (woke.outcome) tick.outcome = woke.outcome;
      if (woke.workId && deps.daily && deps.daily.late) await labelLate(collections.work, woke.workId, deps.daily.late);
      // What the notice of this run can say about the day, should the run end without a finding.
      if (woke.workId && deps.daily && deps.daily.date) await collections.work.updateOne({ _id: woke.workId }, { $set: { dayRunsAgain: deps.daily.again } });
    }
  }
  // Last, so that what the owner must hear of today is started first.
  const checkup = await startCheckup(deps, config, at);
  if (checkup) tick.checkup = { workId: checkup.workId, cause: checkup.cause, outcome: checkup.outcome || null };
  await collections.advisorTicks.insertOne(tick);
  return tick;
}

async function runAdvisor(deps) {
  try {
    return await runOnce(deps);
  } catch (err) {
    try {
      await deps.collections.advisorTicks.insertOne({ at: new Date(deps.now()), cause: "error", error: err.message });
    } catch (recordErr) {
      // the original error is the one to surface
    }
    throw err;
  }
}

module.exports = { runAdvisor, recordAdvisorConfigError };
