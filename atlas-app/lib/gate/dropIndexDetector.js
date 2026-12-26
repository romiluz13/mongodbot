"use strict";

const { isArray, sizeText, inWatchedDatabase } = require("./gateShared");

const DETECTOR = "drop_index";
const KINDS = [
  ["unusedIndexes", "unused"],
  ["redundantIndexes", "redundant"],
  ["hiddenIndexes", "hidden"],
];
const KIND_LABEL = { unused: "Unused", redundant: "Redundant", hidden: "Hidden" };

const FIXES = {
  unused: "hide it first, because a low count is not proof that nothing needs it.",
  redundant: "hide it first, because Atlas does not name the index that covers it.",
  hidden: "check that it is not unique or TTL, which it still enforces, before dropping it.",
};
const COVERAGE = {
  unused: "Not read: Atlas does not say whether another index starts with the same keys, or whether this one is unique or TTL. Read its options with $indexStats before any advice to drop it.",
  redundant: "Atlas does not name it. Find it in $indexStats: it starts with the same keys and is not partial, sparse, hidden, TTL or collated.",
  hidden: "Not read: whether it is unique or TTL, which it still enforces while hidden, or another index starts with the same keys.",
};
const HINT = "A query that names this index with hint() fails once it is hidden or dropped.";
const HIDE_FIRST = "Hide it before dropping it: queries stop using it, writes keep it up to date, and the same command with hidden: false brings it back at once. A unique or TTL index still enforces its rule while hidden, so hiding does not show what a drop would end. No MongoDB MCP tool can hide an index, so the owner runs the command, and its usage count starts again.";
const ALREADY_HIDDEN = "Queries cannot use it, and unhiding brings it back at once. A unique or TTL index still enforces its rule while hidden, so check for that first. Drop it once the longest gap between your rarest jobs has passed without trouble.";

function usesOf(entry) {
  return typeof entry.accessCount === "number" ? entry.accessCount + (entry.accessCount === 1 ? " use" : " uses") : null;
}

// accessCount is "Usage count (since last restart)" and since is "Date of most recent usage" (Atlas Administration API v2, DropIndexSuggestionsIndex); in $indexStats the same word is the start of the count.
function usageOf(kind, entry) {
  if (kind === "hidden") return "No query can use a hidden index, so its usage count says nothing.";
  const uses = usesOf(entry);
  if (uses === null) return "Atlas gave no usage count. Read it with $indexStats before any advice to drop the index.";
  return uses + " since restart, nodes not named, TTL deletes left out: not proof.";
}

function hideCommand(index) {
  return "db.getSiblingDB(" + JSON.stringify(index.database) + ").runCommand({collMod: " + JSON.stringify(index.collection) + ", index: {name: " + JSON.stringify(index.indexName) + ", hidden: true}})";
}

function titleOf(kind, entry, sizeBytes) {
  const uses = usesOf(entry);
  const last = entry.accessCount > 0 && typeof entry.since === "string" && entry.since.length >= 10 ? ", last used " + entry.since.slice(0, 10) : "";
  const usage = kind === "hidden" ? "already hidden, so no query uses it" : uses === null ? "uses not given" : uses + " counted since the last restart" + last;
  return KIND_LABEL[kind] + " index " + entry.name + " on " + entry.namespace + ": " + sizeText(sizeBytes) + ", " + usage + ". Fix: " + FIXES[kind];
}

function evidenceOf(kind, entry, sizeBytes) {
  // A run is shown the first fields that fit, so what must not be missed comes first. The use count is in the title too; what coverage warns of is nowhere else.
  const evidence = { kind };
  const dot = entry.namespace.indexOf(".");
  if (kind !== "hidden") evidence.hideCommand = hideCommand({ database: entry.namespace.slice(0, dot), collection: entry.namespace.slice(dot + 1), indexName: entry.name });
  if (kind === "redundant") evidence.hint = HINT;
  return Object.assign(evidence, {
    coverage: COVERAGE[kind],
    usage: usageOf(kind, entry),
    hideFirst: kind === "hidden" ? ALREADY_HIDDEN : HIDE_FIRST,
    index: entry.index,
    sizeBytes,
    accessCount: entry.accessCount,
    lastUsed: entry.since,
  });
}

// Turns a Performance Advisor drop-index response into candidates. Only an answer that carries at least one of the three lists is complete: resolving findings on an answer without them could close real ones.
function detectDropIndexes(body, config) {
  const isObject = body !== null && typeof body === "object" && !isArray(body);
  if (!isObject || !KINDS.some((pair) => isArray(body[pair[0]]))) return { complete: false, candidates: [] };
  const seen = {};
  const candidates = [];
  KINDS.forEach((pair) => {
    const entries = isArray(body[pair[0]]) ? body[pair[0]] : [];
    entries.forEach((entry) => {
      if (!entry || typeof entry.namespace !== "string" || typeof entry.name !== "string" || !inWatchedDatabase(config, entry.namespace)) return;
      const fingerprint = DETECTOR + ":" + entry.namespace + ":" + entry.name;
      if (seen[fingerprint]) return;
      seen[fingerprint] = true;
      const sizeBytes = typeof entry.sizeBytes === "number" ? entry.sizeBytes : 0;
      candidates.push({
        fingerprint,
        severity: sizeBytes >= config.dropIndexWarnBytes ? "warn" : "info",
        title: titleOf(pair[1], entry, sizeBytes),
        evidence: evidenceOf(pair[1], entry, sizeBytes),
      });
    });
  });
  return { complete: true, candidates };
}

// An index leaves the Performance Advisor lists when it is dropped, used again, after a restart or stats reset, when unhidden, or when its collection leaves the top 20 most active
// (https://www.mongodb.com/docs/atlas/performance-advisor/drop-indexes.md), so absence from the list proves no space was freed.
function describeDropIndexResolution(finding) {
  return { observed: "no longer suggested by Performance Advisor", lastSeenSizeBytes: finding.evidence.sizeBytes };
}

module.exports = { DETECTOR, hideCommand, detectDropIndexes, describeDropIndexResolution };
