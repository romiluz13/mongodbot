"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { detectDropIndexes } = require("./dropIndexDetector");
const { detectSuggestedIndexes } = require("./suggestedIndexDetector");
const { suggestion, shape } = require("./suggestedIndexSupport");
const { INSIGHT_DETECTORS } = require("./insightDetectors");

const CONFIG = { databaseName: "shopdb", dropIndexWarnBytes: 1, suggestedIndexMinScore: 0, suggestedIndexWarnScore: 1e9, timeZone: "UTC", timeZoneLabel: "UTC" };
const NAMESPACES = ["shopdb.orders", "payroll.salaries", "shopdbx.orders"];

test("index advice names only the watched database", () => {
  const unused = detectDropIndexes({ unusedIndexes: NAMESPACES.map((namespace) => ({ namespace, name: "a_1", sizeBytes: 10 })) }, CONFIG);
  const suggested = detectSuggestedIndexes(
    { shapes: NAMESPACES.map((namespace, i) => shape("s", i, namespace, 5, 9, 100)), suggestedIndexes: NAMESPACES.map((namespace, i) => ({ ...suggestion("s", i, namespace, ["a"], [], 1), impact: [shape("s", i, namespace, 5, 9, 100).id] })) },
    CONFIG
  );
  for (const found of [unused, suggested]) {
    assert.strictEqual(found.candidates.length, 1);
    assert.match(found.candidates[0].fingerprint, /:shopdb\.orders:/);
  }
});

test("query shapes of another database reach no fact line", () => {
  const detector = INSIGHT_DETECTORS.find((entry) => entry.name === "query_shapes");
  const summaries = NAMESPACES.map((namespace) => ({ namespace, command: "find", execCount: 1, totalWorkingMillis: 1000 }));
  const found = detector.detect({ answer: { summaries }, at: 0 }, CONFIG);
  const text = found.facts.join("\n");
  assert.ok(text.includes("shopdb.orders"));
  assert.ok(!/payroll|shopdbx/.test(text));
});
