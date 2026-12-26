"use strict";

const { localDate } = require("./gateCore");
const { WATCH_USER_ID, startWake, startFailureText, isKeyFailure, localRefusalText, uncertainCauseText, notAdmittedReasonKey } = require("./wake");
const { markTold } = require("./findingsCore");
const { SEVERITY_RANK } = require("./gateShared");
const { arrange, favour, loadRecords } = require("./learnedPing");
const { findingIncident } = require("./incidentFile");
const { isCriticalFinding } = require("./workload");
const { oneLine } = require("./incidentText");

const LINE_FINDINGS = 3;
const SENT_FINDINGS = 20;

// The lines come ordered and worded by what the owner does with each kind; each changed one says why.
function findingLineOf(lines) {
  const shown = lines.slice(0, LINE_FINDINGS).map((line) => line.text);
  const more = lines.length > LINE_FINDINGS ? " and " + (lines.length - LINE_FINDINGS) + " more" : "";
  return oneLine("Finding: " + shown.join("; ") + more);
}

function isoOrNull(value) {
  return value instanceof Date ? value.toISOString() : value === undefined ? null : value;
}

function payloadOf(config, findings) {
  const payload = {
    kind: "findings_delta",
    groupId: config.groupId,
    clusterName: config.clusterName,
    findings: findings.slice(0, SENT_FINDINGS).map((finding) => ({
      id: finding._id,
      detector: finding.detector,
      severity: finding.severity,
      title: finding.title,
      evidence: finding.evidence,
      firstSeen: isoOrNull(finding.firstSeen),
      toldCount: finding.toldCount,
    })),
  };
  if (findings.length > SENT_FINDINGS) payload.more = findings.length - SENT_FINDINGS;
  return payload;
}

function describeDelta(config, findings) {
  const shown = findings.slice(0, SENT_FINDINGS).map((finding) => finding.title).join("; ");
  const more = findings.length > SENT_FINDINGS ? "; and " + (findings.length - SENT_FINDINGS) + " more" : "";
  return oneLine("New findings on cluster " + config.clusterName + ": " + shown + more + ".");
}

function notAdmittedWhy(outcome, localRunner) {
  if (!isKeyFailure(outcome)) return startFailureText(outcome) + ".";
  if (localRunner) return localRefusalText(outcome);
  return "the agent invoker key was refused by Agent Engine. It has probably expired or been rotated. Replace it using the rotation step in the deploy runbook.";
}

// An uncertain start without an execution id has no result to wait for, so its findings are tried again, but only on another day.
// A finding that got worse or opened anew since is news, and is not held.
function holdOf(finding, day) {
  return { day, rank: SEVERITY_RANK[finding.severity], firstSeen: isoOrNull(finding.firstSeen) };
}

function isHeld(finding, day) {
  const hold = finding.uncertainHold;
  return Boolean(hold) && hold.day === day && hold.firstSeen === isoOrNull(finding.firstSeen) && SEVERITY_RANK[finding.severity] <= hold.rank;
}

// `retry` finishes the sentence "at its ..." in the notices that say the findings are kept: the caller's own next chance.
async function tellFindings(deps, config, at, toTell, retry) {
  const nextTry = retry || "next daily review";
  const { collections } = deps;
  const day = localDate(at, config).toISOString().slice(0, 10);
  const due = toTell.filter((finding) => !isHeld(finding, day));
  if (due.length === 0) return { cause: "uncertain_wait" };
  const lines = favour(arrange(due, await loadRecords(collections)), isCriticalFinding(config), LINE_FINDINGS);
  const ordered = lines.map((entry) => entry.item);
  // Only these go to the agent; the rest stay to be told.
  const sent = ordered.slice(0, SENT_FINDINGS);
  const ids = sent.map((finding) => finding._id).sort();
  const hash = deps.sha256Hex("findings:" + at + ":" + ids.join(",")).slice(0, 32);
  const workId = "work-" + hash;
  const sessionId = "session-" + hash;
  const payload = Object.assign(payloadOf(config, ordered), { incident: await findingIncident(deps, config, sent, at) });
  const line = findingLineOf(lines);
  await collections.work.updateOne(
    { _id: workId },
    {
      $setOnInsert: {
        kind: "findings_delta",
        status: "pending",
        userId: WATCH_USER_ID,
        sessionId,
        candidateIds: ids,
        alertLine: line,
        payload,
        createdAt: new Date(at),
      },
    },
    { upsert: true }
  );

  const result = await startWake(deps, config, {
    workId,
    sessionId,
    day,
    at,
    message: describeDelta(config, ordered),
    payload,
    notices: {
      budgetExhausted: () => ({
        cause: "findings_budget_exhausted:" + day,
        text:
          line +
          "\n\nMongoDBot did not explain these findings: today's daily limit of " +
          config.dailyBudget +
          " diagnos" +
          (config.dailyBudget === 1 ? "is" : "es") +
          " is used up. It keeps them and tells you at its " + nextTry + ".",
      }),
      notAdmitted: (outcome) => ({
        cause: "findings_not_admitted:" + notAdmittedReasonKey(outcome) + ":" + day,
        text: line + "\n\nMongoDBot could not start the run that explains these findings: " + notAdmittedWhy(outcome, deps.localRunner) + " It keeps them and tries again at its " + nextTry + ".",
      }),
      uncertain: (reason, outcome) => ({
        cause: "findings_work_uncertain:" + workId,
        text:
          line +
          "\n\nMongoDBot tried to start the run that explains these findings but could not confirm whether it was admitted (" +
          uncertainCauseText(reason) +
          "). " +
          (outcome.executionId
            ? "If it was, its result will still be delivered. It will not start another run for these findings; while they are open the morning brief lists them."
            : "Its result cannot be tracked. It keeps the findings and will not try again before tomorrow."),
      }),
    },
  });
  // With an execution id the result is read back later, so another run would only repeat it.
  if (result.outcome === "started" || result.executionId) await markTold(deps, sent);
  else if (result.outcome === "uncertain") {
    for (const finding of due) await collections.findings.updateOne({ _id: finding._id }, { $set: { uncertainHold: holdOf(finding, day) } });
  }
  return result;
}

module.exports = { tellFindings, payloadOf, notAdmittedWhy };
