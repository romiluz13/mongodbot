"use strict";

const { SEVERITY_RANK } = require("./gateShared");
const { kindOf, recordResolution } = require("./learnedPing");
const { keepEpisode } = require("./incidentFile");
const { oneLine } = require("./incidentText");

// An info finding waits for the daily brief; only warn and critical are told as soon as they open or reopen.
function tellsOnOpen(severity) {
  return SEVERITY_RANK[severity] >= SEVERITY_RANK.warn;
}

// A detector of moments reports when the thing happened; otherwise a finding was last seen at the run.
function seenAt(candidate, at) {
  return candidate.lastSeen instanceof Date ? candidate.lastSeen : at;
}

function laterOf(stored, seen) {
  return stored && stored.getTime() > seen.getTime() ? stored : seen;
}

const DEFAULT_RESOLUTION = { observed: "no longer reported" };

async function applyDetectorRun(deps, run) {
  const { findings } = deps.collections;
  if (!run.complete) return { complete: false, toTell: [], resolved: [] };
  const at = new Date(deps.now());
  // resolveAbsent false means the read may be partial: nothing is resolved, and an open finding keeps the numbers it has rather than take a partial count.
  const partial = run.resolveAbsent === false;
  const sustain = run.sustain || [];
  // One read of the detector's unresolved findings serves the sustaining numbers and the resolution below, so the cost follows the findings, not the patterns.
  const unresolved = partial && sustain.length === 0 ? [] : await findings.find({ detector: run.detector, state: { $ne: "resolved" } }).toArray();
  for (const candidate of run.candidates) {
    const existing = await findings.findOne({ _id: candidate.fingerprint });
    if (existing && partial && existing.state !== "resolved") continue;
    if (existing && existing.state !== "resolved" && candidate.partialCoverage && SEVERITY_RANK[candidate.severity] < SEVERITY_RANK[existing.severity]) continue;
    if (!existing) {
      await findings.insertOne({
        _id: candidate.fingerprint,
        detector: run.detector,
        kind: kindOf({ detector: run.detector, _id: candidate.fingerprint }),
        severity: candidate.severity,
        state: "open",
        snoozedUntil: null,
        firstSeen: at,
        lastSeen: seenAt(candidate, at),
        lastToldAt: null,
        firstToldAt: null,
        respondedAt: null,
        ignoredRecordedAt: null,
        toldCount: 0,
        episodeTold: 0,
        evidence: candidate.evidence,
        title: oneLine(candidate.title),
        resolvedAt: null,
        resolution: null,
        tellPending: tellsOnOpen(candidate.severity),
      });
    } else {
      const lastSeen = seenAt(candidate, at);
      const set = {
        lastSeen: laterOf(existing.lastSeen, lastSeen),
        severity: candidate.severity,
        evidence: candidate.evidence,
        title: oneLine(candidate.title),
        kind: kindOf({ detector: run.detector, _id: candidate.fingerprint }),
      };
      if (candidate.severity === "critical" && (existing.severity !== "critical" || existing.state === "resolved")) set.criticalSince = at;
      if (existing.state === "resolved") {
        await keepEpisode(deps, existing);
        Object.assign(set, { state: "open", firstSeen: at, resolvedAt: null, resolution: null, tellPending: tellsOnOpen(candidate.severity), firstToldAt: null, respondedAt: null, ignoredRecordedAt: null, episodeTold: 0, fixRun: null });
      } else if ((candidate.reopensWorse || candidate.severity === "critical") && (existing.state === "acknowledged" || existing.state === "snoozed") && SEVERITY_RANK[candidate.severity] > SEVERITY_RANK[existing.severity]) {
        // The owner set aside a warning, not what it turned into.
        Object.assign(set, { state: "open", snoozedUntil: null, tellPending: true, respondedAt: at, episodeTold: 0 });
      } else if (existing.state === "snoozed" && existing.snoozedUntil && existing.snoozedUntil.getTime() <= at.getTime()) {
        // respondedAt notes the owner's snooze when it ends: the chat tool changes only state and snoozedUntil, so this is where the episode learns he answered it.
        Object.assign(set, { state: "open", snoozedUntil: null, tellPending: false, respondedAt: at, episodeTold: 0 });
      } else if (existing.state === "open" && SEVERITY_RANK[candidate.severity] > SEVERITY_RANK[existing.severity]) {
        Object.assign(set, { tellPending: true, episodeTold: 0 });
      } else if (existing.state === "open" && candidate.evidence && candidate.evidence.condition && candidate.evidence.condition !== (existing.evidence && existing.evidence.condition)) {
        // One episode that turned into something else is news, and the turn never makes it look milder.
        Object.assign(set, { tellPending: true, episodeTold: 0, severity: existing.severity });
      }
      await findings.updateOne({ _id: candidate.fingerprint }, { $set: set });
    }
  }
  const present = {};
  run.candidates.forEach((candidate) => {
    present[candidate.fingerprint] = true;
  });
  // Sustaining candidates are things still present that do not qualify: a finding already raised keeps its state and takes the new numbers, and none is opened or reopened.
  const openById = {};
  unresolved.forEach((finding) => {
    openById[finding._id] = finding;
  });
  for (const candidate of sustain) {
    present[candidate.fingerprint] = true;
    const existing = openById[candidate.fingerprint];
    if (!existing || partial) continue;
    await findings.updateOne(
      { _id: candidate.fingerprint },
      { $set: { lastSeen: laterOf(existing.lastSeen, seenAt(candidate, at)), evidence: candidate.evidence, title: oneLine(candidate.title) } }
    );
  }
  const describe = run.describeResolution || (() => DEFAULT_RESOLUTION);
  const resolved = [];
  for (const finding of partial ? [] : unresolved) {
    if (present[finding._id]) continue;
    // A detector of moments (events) says when absence is long enough to resolve; a detector of states resolves at once.
    if (run.shouldResolve && !run.shouldResolve(finding, at.getTime())) continue;
    const resolution = describe(finding);
    await findings.updateOne({ _id: finding._id }, { $set: { state: "resolved", resolvedAt: at, resolution, tellPending: false } });
    // A subject that is gone, or news that is over, did not recover, so it teaches nothing about what the owner acts on.
    if (!resolution.subjectGone && !resolution.quiet) await recordResolution(deps, finding, at.getTime());
    resolved.push(finding);
  }
  // The owner's acknowledge and snooze change only state, so a held finding can still carry tellPending; only an open one is told.
  const toTell = await findings.find({ detector: run.detector, tellPending: true, state: "open" }).toArray();
  return { complete: true, toTell, resolved };
}

// firstToldAt is when this episode was first told: a null or missing one is set, a set one is kept, so the brief's daily reminders do not move it.
async function markFirstTold(findings, id, at) {
  await findings.updateOne({ _id: id, firstToldAt: null }, { $set: { firstToldAt: at } });
}

// toldCount is for the life of the finding; episodeTold starts again when it reopens, gets worse or its snooze ends.
async function markTold(deps, toldFindings) {
  const { findings } = deps.collections;
  const at = new Date(deps.now());
  for (const finding of toldFindings) {
    await findings.updateOne(
      { _id: finding._id, tellPending: true },
      { $set: { lastToldAt: at, tellPending: false }, $inc: { toldCount: 1, episodeTold: 1 } }
    );
    await markFirstTold(findings, finding._id, at);
  }
}

// A brief tells what it lists, whether or not the finding was waiting to be told.
async function markBriefed(deps, briefedFindings) {
  const { findings } = deps.collections;
  const at = new Date(deps.now());
  for (const finding of briefedFindings) {
    await findings.updateOne({ _id: finding._id }, { $set: { lastToldAt: at, tellPending: false }, $inc: { toldCount: 1, episodeTold: 1 } });
    await markFirstTold(findings, finding._id, at);
  }
}

module.exports = { applyDetectorRun, markTold, markBriefed };
