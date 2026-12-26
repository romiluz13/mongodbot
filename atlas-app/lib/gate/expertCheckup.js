"use strict";

const { localDate } = require("./gateCore");
const { WATCH_USER_ID, startWake, uncertainCauseText, notAdmittedReasonKey } = require("./wake");
const { notAdmittedWhy } = require("./findingsTell");
const { ledgerIncident } = require("./incidentFile");
const { adviceOf, keepDeclinedBasis, readLedger } = require("./adviceLedger");

// One topic a day from Sunday to Wednesday, by the local weekday (0 is Sunday).
const TOPICS = [
  { id: "schema", name: "schema design" },
  { id: "queries", name: "queries and indexes" },
  { id: "search", name: "search and vector search" },
  { id: "connections", name: "connections and cluster setup" },
];

const nameOf = (id) => TOPICS.filter((topic) => topic.id === id)[0].name;

// Every daily review, also on a day with no topic; the checkup itself does not depend on it.
async function keepBasis(collections, at) {
  try {
    await keepDeclinedBasis(collections, at);
  } catch (err) {
    // The ledger then says that a card was declined, without what changed since.
  }
}

// A scheduled run that compares the deployment with MongoDB's own guidance, only where the owner chose it in setup.
async function startCheckup(deps, config, at) {
  if (!config.expertCheckup) return null;
  const { collections } = deps;
  await keepBasis(collections, at);
  const today = localDate(at, config);
  const topic = TOPICS[today.getUTCDay()];
  if (!topic) return null;
  const day = today.toISOString().slice(0, 10);
  const workId = "work-checkup-" + day;
  if (await collections.work.findOne({ _id: workId })) return null;
  // The day's last run is kept for an alert.
  const budget = await collections.gateState.findOne({ _id: "budget:" + day });
  if (config.dailyBudget - (budget ? budget.used : 0) < 2) return null;
  const sessionId = "session-checkup-" + day;
  const payload = { kind: "expert_checkup", topic: topic.id, groupId: config.groupId, clusterName: config.clusterName, incident: await ledgerIncident(deps, () => readLedger(collections, topic.id, config, at), at) };
  const line = "Weekly checkup: " + topic.name;
  const work = { kind: "findings_delta", checkup: topic.id, status: "pending", userId: WATCH_USER_ID, sessionId, alertLine: line, payload, createdAt: new Date(at) };
  const claim = await collections.work.updateOne({ _id: workId }, { $setOnInsert: work }, { upsert: true });
  if (!claim.upsertedId) return null;
  const could = "MongoDBot could not start this week's checkup of " + topic.name;
  const later = " Nothing was changed. This topic comes round again next week.";
  return startWake(deps, config, {
    workId,
    sessionId,
    day,
    at,
    message: "Topic: " + topic.name + ". Cluster " + config.clusterName + (config.databaseName ? ", database " + config.databaseName : "") + ".",
    payload,
    notices: {
      budgetExhausted: () => ({ cause: "checkup_budget:" + day, text: could + ": today's daily limit of " + config.dailyBudget + " agent runs is used up." + later }),
      notAdmitted: (outcome) => ({ cause: "checkup_not_admitted:" + notAdmittedReasonKey(outcome) + ":" + day, text: could + ": " + notAdmittedWhy(outcome, deps.localRunner) + later }),
      uncertain: (reason) => ({ cause: "checkup_uncertain:" + workId, text: "MongoDBot tried to start this week's checkup of " + topic.name + " but could not confirm it (" + uncertainCauseText(reason) + "). If it ran, the next morning brief has its result." }),
    },
  });
}

// What the newest checkup since `since` advises, for the morning brief; null when there is nothing to say.
async function readCheckup(collections, since) {
  const rows = await collections.work.find({ checkup: { $in: TOPICS.map((topic) => topic.id) }, status: "succeeded", succeededAt: { $gt: new Date(since) } }).toArray();
  const newest = rows.sort((a, b) => b.succeededAt.getTime() - a.succeededAt.getTime())[0];
  const lines = newest ? adviceOf(newest) : [];
  return lines.length === 0 ? null : { id: newest._id, name: nameOf(newest.checkup), lines };
}

module.exports = { startCheckup, readCheckup };
