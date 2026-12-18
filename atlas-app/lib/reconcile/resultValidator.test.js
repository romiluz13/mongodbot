"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { createValidator } = require("./resultValidator");

const SHIPPED = path.resolve(__dirname, "result.schema.json");
const TICKET_03 = path.resolve(__dirname, "../../../packages/mongodbot-agent/schema/result.schema.json");
const schema = JSON.parse(fs.readFileSync(SHIPPED, "utf8"));
const validator = createValidator(schema);

function finding(over) {
  return Object.assign(
    {
      kind: "finding",
      workId: "work-1",
      summary: "Index scans rose on orders.",
      coverageGaps: [],
      claims: [{ text: "Scans rose 4x", label: "MEASURED", evidenceIds: ["E0123456789ab"] }],
    },
    over
  );
}

function bad(value, pattern) {
  const verdict = validator.validate(value);
  assert.strictEqual(verdict.ok, false, "expected a rejection of " + JSON.stringify(value));
  if (pattern) assert.match(verdict.error, pattern);
}

test("schemacopy: the shipped schema copy is byte-identical to the agent package's schema", () => {
  const copy = fs.readFileSync(SHIPPED);
  const original = fs.readFileSync(TICKET_03);
  assert.ok(copy.equals(original), "result.schema.json differs from packages/mongodbot-agent/schema/result.schema.json");
});

test("a valid finding, reply and unavailable result each validate", () => {
  assert.deepStrictEqual(validator.validate(finding()), { ok: true });
  assert.deepStrictEqual(validator.validate(finding({ kind: "reply", claims: [] })), { ok: true });
  assert.deepStrictEqual(validator.validate(finding({ kind: "unavailable", claims: [], handoff: "Ask again later." })), { ok: true });
  const documented = finding({ claims: [{ text: "Doc says so", label: "DOCUMENTED", evidenceIds: ["E1"], basis: "knowledge-base" }] });
  assert.deepStrictEqual(validator.validate(documented), { ok: true });
});

test("values that are not one of the three shapes are rejected", () => {
  bad(null);
  bad("finding");
  bad([]);
  bad({});
  bad(finding({ kind: "warning" }), /kind|no result shape/);
  bad(finding({ kind: undefined }));
});

test("required properties and additionalProperties false", () => {
  const noSummary = finding();
  delete noSummary.summary;
  bad(noSummary, /summary/);
  bad(finding({ extra: 1 }), /extra/);
  bad(finding({ claims: [{ text: "x", label: "MEASURED", evidenceIds: [], note: "y" }] }), /note/);
  const noEvidenceIds = finding({ claims: [{ text: "x", label: "MEASURED" }] });
  bad(noEvidenceIds, /evidenceIds/);
});

test("type, const, enum and basis", () => {
  bad(finding({ workId: 7 }), /workId/);
  bad(finding({ coverageGaps: "none" }), /coverageGaps/);
  bad(finding({ claims: [{ text: "x", label: "GUESS", evidenceIds: [] }] }), /label/);
  bad(finding({ claims: [{ text: "x", label: "DOCUMENTED", evidenceIds: [], basis: "blog" }] }), /basis/);
  bad(finding({ claims: [{ text: 5, label: "MEASURED", evidenceIds: [] }] }), /text/);
});

test("string and array bounds", () => {
  bad(finding({ workId: "" }), /workId/);
  bad(finding({ workId: "w".repeat(129) }), /workId/);
  bad(finding({ summary: "s".repeat(801) }), /summary/);
  assert.deepStrictEqual(validator.validate(finding({ summary: "s".repeat(800) })), { ok: true });
  bad(finding({ claims: [] }), /claims/);
  bad(finding({ claims: new Array(9).fill({ text: "x", label: "MEASURED", evidenceIds: ["E1"] }) }), /claims/);
  bad(finding({ claims: [{ text: "x", label: "MEASURED", evidenceIds: ["1", "2", "3", "4", "5", "6", "7"] }] }), /evidenceIds/);
  bad(finding({ claims: [{ text: "x", label: "MEASURED", evidenceIds: ["e".repeat(33)] }] }), /evidenceIds/);
  bad(finding({ coverageGaps: new Array(9).fill("gap") }), /coverageGaps/);
  bad(finding({ kind: "unavailable", claims: [{ text: "x", label: "MEASURED", evidenceIds: ["E1"] }] }), /claims/);
});

test("a schema keyword the validator does not implement fails closed at compile time", () => {
  assert.throws(() => createValidator({ type: "object", pattern: "^a" }), /unsupported keyword pattern/);
  assert.throws(() => createValidator({ type: "number" }), /unsupported type number/);
  assert.throws(() => createValidator({ type: "object", additionalProperties: true }), /additionalProperties/);
  assert.throws(() => createValidator({ oneOf: [{ type: "string", format: "date" }] }), /unsupported keyword format/);
});

test("every keyword the shipped schema uses is one the validator implements", () => {
  const used = {};
  (function walk(node) {
    if (node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    Object.keys(node).forEach((key) => {
      used[key] = true;
      if (key === "properties") Object.keys(node[key]).forEach((name) => walk(node[key][name]));
      else walk(node[key]);
    });
  })(schema);
  assert.deepStrictEqual(Object.keys(used).sort(), [
    "$schema",
    "additionalProperties",
    "const",
    "enum",
    "items",
    "maxItems",
    "maxLength",
    "minItems",
    "minLength",
    "oneOf",
    "properties",
    "required",
    "type",
  ]);
});

test("runtime: with the unsupported statics removed the validator still validates", () => {
  const sandbox = { module: { exports: {} } };
  vm.createContext(sandbox);
  vm.runInContext(
    [
      "delete Array.isArray; delete Array.from; delete Array.of;",
      "Object.getOwnPropertyNames(Number).forEach(function (k) {",
      "  if (typeof Number[k] === 'function' && k !== 'prototype') delete Number[k];",
      "});",
      "Math = undefined; Reflect = undefined; Proxy = undefined; WeakSet = undefined; BigInt = undefined;",
    ].join("\n"),
    sandbox
  );
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, "resultValidator.js"), "utf8"), sandbox, { filename: "resultValidator.js" });
  const restricted = sandbox.module.exports.createValidator(JSON.parse(JSON.stringify(schema)));
  assert.strictEqual(restricted.validate(JSON.parse(JSON.stringify(finding()))).ok, true);
  assert.strictEqual(restricted.validate(JSON.parse(JSON.stringify(finding({ claims: [] })))).ok, false);
});
