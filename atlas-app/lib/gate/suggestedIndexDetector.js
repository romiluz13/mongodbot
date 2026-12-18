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
  body.suggestedIndexes.filter((entry) => inWatchedDatabase(config, String(entry.namespace))).forEach((entry) => {
    let worst = null;
    entry.impact.forEach((id) => {
      if (shapes[id] && (worst === null || shapes[id].inefficiencyScore > worst.inefficiencyScore)) worst = shapes[id];
    });
    if (worst === null || worst.inefficiencyScore < config.suggestedIndexMinScore) return;
    candidates.push({
      fingerprint: DETECTOR + ":" + entry.namespace + ":" + keyPatternOf(entry.index),
      severity: worst.inefficiencyScore >= config.suggestedIndexWarnScore ? "warn" : "info",
      title: titleOf(entry.namespace, entry.index, worst),
      evidence: {
        namespace: entry.namespace,
        index: entry.index,
        avgMs: worst.avgMs,
        count: worst.count,
        inefficiencyScore: worst.inefficiencyScore,
        weight: entry.weight,
      },
    });
  });
  return { complete: true, candidates };
}

function describeSuggestedIndexResolution() {
  return { observed: "no longer suggested" };
}

module.exports = { DETECTOR, detectSuggestedIndexes, describeSuggestedIndexResolution };
