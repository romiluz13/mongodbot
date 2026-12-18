"use strict";

const { isArray } = require("./gateShared");
const { localStamp } = require("./zoneTime");

const READ_ONLY = "Project Read Only";
const OBSERVABILITY = "Project Observability Viewer";
const CLUSTER_LOG_VIEWER = "Project Cluster Log Viewer";
const OWNER = "Project Owner";
const BLIND_PREFIX = "blind:";
const BLIND_IDS = [BLIND_PREFIX + "gate", BLIND_PREFIX + "sweep", BLIND_PREFIX + "advisor"];
const SELF_HEALING = "none, it retries by itself.";
const ENGINEER = "tell the engineer if it lasts.";
// Under the local runner the reader is the engineer.
const LOCAL_ENGINEER = "if it lasts, read the newest entry in ticks, sweepTicks or advisorTicks in the local mongodbot database.";
const LOCAL_VALUES = " in values.json in the runner's directory.";

function statusText(read) {
  return read.status === undefined ? "" : " (" + read.status + ")";
}

// What the owner reads for a failed read: the cause in plain words and, where there is one, the thing that fixes it. `read` is {kind, status}.
function reasonOf(read, role, localRunner) {
  const engineer = localRunner ? LOCAL_ENGINEER : ENGINEER;
  switch (read.kind) {
    case "auth":
      // Project Owner can change and delete anything in the project, far more than a watch may hold, so no advice to grant it.
      if (role === OWNER) return { reason: "left unread because it needs the " + OWNER + " role" };
      return {
        reason: "Atlas refused access" + statusText(read),
        fix: localRunner ? "grant atlasSignalClientId (values.json) the " + role + " role; check ATLAS_SIGNAL_CLIENT_SECRET (secrets.env)." : "grant the signal service account the " + role + " role.",
      };
    case "ip_not_allowed":
      return { reason: "Atlas does not allow this computer's address" + (read.address ? " (" + read.address + ")" : ""), fix: "add it to the service account's access list in Atlas." };
    case "rate_limited":
      return { reason: "Atlas is limiting requests" + statusText(read), fix: SELF_HEALING };
    case "network":
      return { reason: "Atlas could not be reached", fix: SELF_HEALING };
    case "http_error":
      return { reason: "Atlas answered with an error" + statusText(read), fix: engineer };
    case "bad_response":
    case "page_cap":
      return { reason: "Atlas sent an answer MongoDBot cannot read", fix: engineer };
    case "config_error":
      return { reason: "gateConfig does not match what Atlas has", fix: localRunner ? "check gateConfig.clusterName and gateConfig.databaseName" + LOCAL_VALUES : "check the cluster and database names in gateConfig." };
    case "no_processes":
      return { reason: "no cluster nodes were found", fix: localRunner ? "check gateConfig.clusterName" + LOCAL_VALUES : "check clusterName in gateConfig." };
    case "error":
      return { reason: "MongoDBot hit an internal error", fix: engineer };
    default:
      return { reason: "the read failed (" + read.kind + ")", fix: engineer };
  }
}

function blindSpot(source, role, read, localRunner) {
  return Object.assign({ source }, reasonOf(read, role, localRunner));
}

// A tick's blind spots replace the last tick's: a source that reads again leaves the list.
// A source that never failed leaves no document behind.
async function recordBlindSpots(collections, id, at, spots) {
  if (spots.length === 0) {
    const before = await collections.gateState.findOne({ _id: id });
    if (!before || !isArray(before.spots) || before.spots.length === 0) return;
  }
  await collections.gateState.updateOne({ _id: id }, { $set: { at: new Date(at), spots } }, { upsert: true });
}

async function readBlindSpots(collections) {
  const spots = [];
  for (const id of BLIND_IDS) {
    const doc = await collections.gateState.findOne({ _id: id });
    if (doc && isArray(doc.spots)) doc.spots.forEach((spot) => spots.push(spot));
  }
  return spots;
}

function blindSpotLine(spot) {
  return "Cannot read: " + spot.source + ": " + spot.reason + "." + (spot.fix ? " Fix: " + spot.fix : "");
}

const MEMORY_STATE_ID = "memory_search";
const MEMORY_FRESH_MS = 24 * 60 * 60 * 1000;
const VOYAGE_FIX = "check VOYAGE_API_KEY (and VOYAGE_URL if the key starts with al-) in agents/mongodbot/.env and restart the stack.";
const SERVER_LOG = "read the memory server log (docker logs mongodbot-memory-server 2>&1 | cat -v)";
// The reasons are the fixed set the local runner's probe stores (packages/mongodbot-local/src/memoryHealth.mjs).
const MEMORY_STALLED = "extraction stalled";
const CANARY_NOT_EXTRACTED = "canary not extracted";
const CANARY_REASONS = [CANARY_NOT_EXTRACTED, "canary not sent", "canary not checked"];
const MEMORY_REASONS = {
  [MEMORY_STALLED]: { reason: "the memory server is not working through its extraction queue", fix: SERVER_LOG + "." },
  [CANARY_NOT_EXTRACTED]: { reason: "MongoDBot's daily test exchange was not turned into a memory within 30 minutes", fix: SERVER_LOG + " and check the extraction LLM key." },
  "canary not sent": { reason: "the memory server did not take MongoDBot's daily test exchange", fix: SERVER_LOG + "." },
  "no memory service": { reason: "the local stack shows no memory service", fix: VOYAGE_FIX },
  unreachable: { reason: "the memory server cannot be reached", fix: VOYAGE_FIX },
  timeout: { reason: "the memory server did not answer in time", fix: SERVER_LOG + "." },
  "bad answer": { reason: "the memory server sent an answer MongoDBot cannot read", fix: SERVER_LOG + "." },
  "canary not found": { reason: "the search did not find MongoDBot's test memory", fix: SERVER_LOG + " and check the extraction LLM key." },
};
const STATUS_FIXES = { "status 500": VOYAGE_FIX, "status 429": "this is the Voyage rate limit: check the limits of your Voyage key." };

// The runner's last word on memory search, only while it says not working and is under a day old: an old one says nothing about this morning.
async function readMemoryTrouble(collections, at) {
  const doc = await collections.memoryHealth.findOne({ _id: MEMORY_STATE_ID });
  if (!doc || doc.status !== "not_working" || !(doc.checkedAt instanceof Date) || at - doc.checkedAt.getTime() >= MEMORY_FRESH_MS) return null;
  return doc;
}

function memoryLine(doc, config, localRunner) {
  let told = MEMORY_REASONS[doc.reason] || { reason: "the memory server answered with " + doc.reason, fix: STATUS_FIXES[doc.reason] || SERVER_LOG + "." };
  if (localRunner && (doc.reason === "canary not found" || doc.reason === CANARY_NOT_EXTRACTED)) told = { reason: told.reason, fix: SERVER_LOG + " and check the key that memory.extraction_llm in project-config.yaml names, in agents/mongodbot/.env." };
  const lead = doc.reason === MEMORY_STALLED ? "Memory extraction: stalled since " : CANARY_REASONS.indexOf(doc.reason) !== -1 ? "Memory extraction: failing since " : "Memory search: not working since ";
  return lead + localStamp(doc.since, config) + ": " + told.reason + ". Fix: " + told.fix;
}

// The same trouble in the few words a headline has.
function memoryHeadline(doc) {
  if (CANARY_REASONS.indexOf(doc.reason) !== -1) return "memory extraction failed its daily test";
  return doc.reason === MEMORY_STALLED ? "memory extraction is stalled" : "memory search is not working";
}

module.exports = { READ_ONLY, OBSERVABILITY, CLUSTER_LOG_VIEWER, OWNER, blindSpot, recordBlindSpots, readBlindSpots, blindSpotLine, readMemoryTrouble, memoryLine, memoryHeadline };
