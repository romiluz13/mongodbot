"use strict";

const { isArray, sizeText, inWatchedDatabase } = require("./gateShared");

const DETECTOR = "drop_index";
const KINDS = [
  ["unusedIndexes", "unused"],
  ["redundantIndexes", "redundant"],
  ["hiddenIndexes", "hidden"],
];
const KIND_LABEL = { unused: "Unused", redundant: "Redundant", hidden: "Hidden" };

function titleOf(kind, entry, sizeBytes) {
  const uses = entry.accessCount === undefined ? "" : ", " + entry.accessCount + (entry.accessCount === 1 ? " use" : " uses");
  const since = typeof entry.since === "string" && entry.since.length >= 10 ? " since " + entry.since.slice(0, 10) : "";
  return KIND_LABEL[kind] + " index " + entry.name + " on " + entry.namespace + ": " + sizeText(sizeBytes) + uses + since;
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
        evidence: { sizeBytes, accessCount: entry.accessCount, since: entry.since, kind: pair[1] },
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

module.exports = { DETECTOR, detectDropIndexes, describeDropIndexResolution };
