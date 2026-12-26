"use strict";

const { localDate } = require("./gateCore");
const { WATCH_USER_ID, startWake, uncertainCauseText, notAdmittedReasonKey } = require("./wake");
const { markBriefed } = require("./findingsCore");
const { payloadOf, notAdmittedWhy } = require("./findingsTell");
const { DETECTOR: SUGGESTED_INDEX } = require("./suggestedIndexDetector");
const { isArray } = require("./gateShared");
const { oneLine } = require("./incidentText");

const CARDS_PER_RUN = 3;
const RUNS_PER_FINDING = 3;
const HOUR_MS = 60 * 60 * 1000;
// The agent's own limit on proposals waiting for the owner (writeProposal.ts MAX_OPEN_PROPOSALS).
const OPEN_CARDS = 5;
const WAITING = { awaiting_approval: "ready", proposed: "checking", reviewing: "checking", review_failed: "unchecked" };
const RAN = ["executing", "executed", "unconfirmed"];
const UNFINISHED = ["pending", "invoked", "uncertain"];

// A finding whose evidence already names the change that fixes it.
function hasFix(finding) {
  return finding.detector === SUGGESTED_INDEX;
}

// The ordered keys as one text: the order of an index's keys is part of what it is.
function keysText(parts) {
  const pairs = [];
  parts.forEach((part) => Object.keys(part).forEach((field) => pairs.push([field, part[field]])));
  return JSON.stringify(pairs);
}

function namespaceOf(card) {
  return card.arguments ? card.arguments.database + "." + card.arguments.collection : null;
}

function builds(card, finding) {
  const definition = card.arguments && card.arguments.definition;
  if (namespaceOf(card) !== finding.evidence.namespace || !isArray(definition)) return false;
  return definition.some((entry) => Boolean(entry && entry.keys) && keysText([entry.keys]) === keysText(finding.evidence.index));
}

// The card for this finding: one that builds its index, else one that its own run proposed for the collection and that
// builds no other index the run was asked about.
function cardOf(finding, cards, run) {
  const asked = run && run.payload && isArray(run.payload.findings) ? run.payload.findings : [];
  const forAnother = (card) => asked.some((other) => other.id !== finding._id && isArray(other.evidence.index) && builds(card, other));
  const time = (card) => new Date(card.proposedAt).getTime();
  const newest = cards.slice().sort((a, b) => time(b) - time(a));
  // An index built or refused before this episode did not fix it. A rejection is the owner's answer for good.
  const counts = (card) => WAITING[card.status] !== undefined || card.status === "rejected" || time(card) >= finding.firstSeen.getTime();
  const own = (card) => Boolean(finding.fixRun && card.askedIn) && card.askedIn.workId === finding.fixRun.workId && namespaceOf(card) === finding.evidence.namespace && !forAnother(card);
  const exact = newest.filter((card) => builds(card, finding) && counts(card));
  return exact.filter((card) => WAITING[card.status] !== undefined)[0] || exact.filter((card) => card.status === "rejected")[0] || exact[0] || newest.filter(own)[0] || null;
}

// Where the fix of a finding stands: its card says it, and without one, the run that was to prepare it.
function fixStateOf(finding, cards, run, at) {
  const card = cardOf(finding, cards, run);
  if (card) {
    if (WAITING[card.status]) return { kind: WAITING[card.status], card };
    return { kind: card.status === "rejected" || RAN.indexOf(card.status) !== -1 ? "decided" : "refused", card };
  }
  if (!finding.fixRun) return { kind: "available" };
  if (run && run.status === "succeeded") return { kind: "considered" };
  const running = Boolean(run) && UNFINISHED.indexOf(run.status) !== -1 && at - finding.fixRun.at.getTime() < HOUR_MS;
  return { kind: running ? "preparing" : "failed" };
}

// The state of the fix of every given finding that has one, by finding id.
async function readFixes(collections, findings, at) {
  const states = {};
  const fixable = findings.filter(hasFix);
  if (fixable.length === 0) return { states, waiting: 0 };
  const store = collections.writeApprovals;
  const open = store ? await store.find({ status: { $in: Object.keys(WAITING) } }).toArray() : [];
  const cards = store ? await store.find({ tool: "create-index" }).toArray() : [];
  for (const finding of fixable) {
    const run = finding.fixRun ? await collections.work.findOne({ _id: finding.fixRun.workId }) : null;
    states[finding._id] = fixStateOf(finding, cards, run, at);
  }
  return { states, waiting: open.length };
}

function wantsRun(finding, state) {
  return state.kind === "available" || (state.kind === "failed" && finding.fixRun.attempts < RUNS_PER_FINDING);
}

// The one scheduled run a day that may prepare cards, only where the owner chose it in setup. It may start in quiet
// hours, so that the morning brief can name the cards: what it says waits for them to end.
async function startFixRun(deps, config, at) {
  const { collections } = deps;
  if (!config.prepareFixCards) return null;
  const served = await collections.localRequests.findOne({ _id: "runner" });
  if (!served || served.chatPage !== true) return null;
  const day = localDate(at, config).toISOString().slice(0, 10);
  const workId = "work-fixes-" + day;
  if (await collections.work.findOne({ _id: workId })) return null;
  const open = await collections.findings.find({ detector: SUGGESTED_INDEX, state: "open" }).toArray();
  const { states, waiting } = await readFixes(collections, open, at);
  const room = OPEN_CARDS - waiting < CARDS_PER_RUN ? OPEN_CARDS - waiting : CARDS_PER_RUN;
  const chosen = open
    .filter((finding) => wantsRun(finding, states[finding._id]))
    .sort((a, b) => b.evidence.inefficiencyScore - a.evidence.inefficiencyScore || (a._id < b._id ? -1 : 1))
    .slice(0, room > 0 ? room : 0);
  if (chosen.length === 0) return null;
  const sessionId = "session-fixes-" + day;
  const payload = Object.assign(payloadOf(config, chosen), { kind: "fix_cards" });
  const line = oneLine("Suggested fix: " + chosen.map((finding) => finding.title).join("; "));
  const work = { kind: "findings_delta", fixCards: true, status: "pending", userId: WATCH_USER_ID, sessionId, candidateIds: chosen.map((finding) => finding._id), alertLine: line, payload, createdAt: new Date(at) };
  const claim = await collections.work.updateOne({ _id: workId }, { $setOnInsert: work }, { upsert: true });
  if (!claim.upsertedId) return null;
  const later = " Nothing was changed. Ask me in chat to prepare one, or wait for tomorrow's daily review.";
  const result = await startWake(deps, config, {
    workId,
    sessionId,
    day,
    at,
    message: oneLine("Suggested indexes on cluster " + config.clusterName + " with no fix card yet: " + chosen.map((finding) => finding.title).join("; ") + "."),
    payload,
    notices: {
      budgetExhausted: () => ({
        cause: "fix_run_budget:" + day,
        text: line + "\n\nMongoDBot did not prepare fix cards: today's daily limit of " + config.dailyBudget + " agent run" + (config.dailyBudget === 1 ? "" : "s") + " is used up." + later,
      }),
      notAdmitted: (outcome) => ({
        cause: "fix_run_not_admitted:" + notAdmittedReasonKey(outcome) + ":" + day,
        text: line + "\n\nMongoDBot could not start the run that prepares fix cards: " + notAdmittedWhy(outcome, deps.localRunner) + later,
      }),
      uncertain: (reason) => ({
        cause: "fix_run_uncertain:" + workId,
        text: line + "\n\nMongoDBot tried to start the run that prepares fix cards but could not confirm whether it was admitted (" + uncertainCauseText(reason) + "). A card it prepares still waits for your Approve on the chat page.",
      }),
    },
  });
  if (result.outcome === "started" || result.outcome === "uncertain") {
    for (const finding of chosen) {
      const attempts = (finding.fixRun ? finding.fixRun.attempts : 0) + 1;
      await collections.findings.updateOne({ _id: finding._id }, { $set: { fixRun: { workId, at: new Date(at), attempts } } });
    }
  }
  // Its result explains these findings, so no other run has to.
  if (result.outcome === "started" || result.executionId) await markBriefed(deps, chosen);
  return Object.assign({ ids: chosen.map((finding) => finding._id) }, result);
}

module.exports = { builds, hasFix, fixStateOf, readFixes, startFixRun };
