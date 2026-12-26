"use strict";

const { isArray, inWatchedDatabase } = require("./gateShared");

const DETECTOR = "suggested_index";

function keyPatternOf(index) {
  const parts = [];
  index.forEach((entry) => {
    Object.keys(entry).forEach((key) => {
      parts.push(key + "_" + entry[key]);
    });
  });
  return parts.join("_");
}

function indexText(index) {
  const parts = [];
  index.forEach((entry) => {
    Object.keys(entry).forEach((key) => {
      parts.push(key + ":" + entry[key]);
    });
  });
  return "{" + parts.join(", ") + "}";
}

function fingerprintOf(entry) {
  return DETECTOR + ":" + entry.namespace + ":" + keyPatternOf(entry.index);
}

// The keys of an index as [field, direction] pairs, in order.
function pairsOf(index) {
  const pairs = [];
  index.forEach((entry) => Object.keys(entry).forEach((key) => pairs.push([key, entry[key]])));
  return pairs;
}

// Whether the longer keys start with the shorter ones, all in the same direction or all reversed, so that an index on them serves the same queries.
// Hashed, text and geo keys match only themselves. Both are lists of [field, direction] pairs. Ported from mongodb-diagnose at ca545e5 (gateway/referee.py covers).
function covers(longer, shorter) {
  if (longer.length < shorter.length) return false;
  let same = false;
  let reversed = false;
  const matches = shorter.every((pair, at) => {
    const other = longer[at];
    if (other[0] !== pair[0]) return false;
    if (typeof other[1] !== "number" || typeof pair[1] !== "number") return other[1] === pair[1];
    if (other[1] * pair[1] > 0) same = true;
    else reversed = true;
    return true;
  });
  return matches && !(same && reversed);
}

// The longest other suggestion that serves this one's queries as well, or null; of two that serve each other the first stays.
function hostOf(entry, entries) {
  const mine = pairsOf(entry.index);
  const at = entries.indexOf(entry);
  let host = null;
  entries.forEach((other, position) => {
    if (other === entry || other.namespace !== entry.namespace || JSON.stringify(other.collation) !== JSON.stringify(entry.collation)) return;
    const pairs = pairsOf(other.index);
    if (!covers(pairs, mine) || (pairs.length === mine.length && position > at)) return;
    if (host === null || pairs.length > pairsOf(host.index).length) host = other;
  });
  return host;
}

function titleOf(namespace, index, shape) {
  return "Slow query on " + namespace + ": avg " + shape.avgMs + " ms, inefficiency " + shape.inefficiencyScore + "; index " + indexText(index) + " suggested";
}

// inefficiencyScore is the average number of documents read for every document the query returns (Atlas Administration API v2, PerformanceAdvisorShape.inefficiencyScore; https://www.mongodb.com/docs/atlas/performance-advisor/#std-label-query-inefficiency-score).
// A suggestion has the score of the worst shape it impacts. Shape and suggestion ids last for one answer only, so the join happens inside one body and never reaches a fingerprint.
function detectSuggestedIndexes(body, config) {
  const isObject = body !== null && typeof body === "object" && !isArray(body);
  // Only an answer with the suggestions list is complete (and, when there are suggestions, the shapes list their scores come from): resolving findings on any other answer, such as the {content, status} envelope or a tier message, could close real ones.
  if (!isObject || !isArray(body.suggestedIndexes) || (body.suggestedIndexes.length > 0 && !isArray(body.shapes))) return { complete: false, candidates: [] };
  const shapes = {};
  (body.shapes || []).forEach((shape) => {
    shapes[shape.id] = shape;
  });
  const candidates = [];
  const entries = body.suggestedIndexes.filter((entry) => inWatchedDatabase(config, String(entry.namespace)));
  const hosts = entries.map((entry) => hostOf(entry, entries));
  const takenOver = {};
  entries.forEach((entry, at) => {
    if (hosts[at] !== null) {
      takenOver[fingerprintOf(entry)] = indexText(hosts[at].index);
      return;
    }
    const served = entries.filter((other, position) => hosts[position] === entry);
    let worst = null;
    served.concat([entry]).forEach((each) => each.impact.forEach((id) => {
      if (shapes[id] && (worst === null || shapes[id].inefficiencyScore > worst.inefficiencyScore)) worst = shapes[id];
    }));
    if (worst === null || worst.inefficiencyScore < config.suggestedIndexMinScore) return;
    const evidence = {
      namespace: entry.namespace,
      index: entry.index,
      avgMs: worst.avgMs,
      count: worst.count,
      inefficiencyScore: worst.inefficiencyScore,
      weight: entry.weight,
    };
    if (served.length > 0) evidence.alsoServes = served.map((other) => indexText(other.index));
    candidates.push({
      fingerprint: fingerprintOf(entry),
      severity: worst.inefficiencyScore >= config.suggestedIndexWarnScore ? "warn" : "info",
      title: titleOf(entry.namespace, entry.index, worst),
      evidence,
    });
  });
  const result = { complete: true, candidates };
  if (Object.keys(takenOver).length > 0) {
    result.resolution = (finding) => (takenOver[finding._id] ? { observed: "covered by the suggested index " + takenOver[finding._id] } : describeSuggestedIndexResolution());
  }
  return result;
}

function describeSuggestedIndexResolution() {
  return { observed: "no longer suggested" };
}

module.exports = { DETECTOR, covers, detectSuggestedIndexes, describeSuggestedIndexResolution };
