import assert from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { node10Binary, runNode10Checks, syntaxProblems } from "./node10.mjs";

const binary = node10Binary();
const options = binary === null ? { skip: "no Node 10.18.1 binary on this machine" } : {};

test("Node 10.18.1 rejects syntax that the Atlas runtime cannot take, so --check is a real gate", options, () => {
  const dir = mkdtempSync(path.join(tmpdir(), "node10-plant-"));
  try {
    const planted = path.join(dir, "optional.js");
    writeFileSync(planted, "const a = {};\nconst b = a?.c ?? 1;\n");
    const fine = path.join(dir, "fine.js");
    writeFileSync(fine, "var a = {};\nexports = async function () { return a; };\n");
    const problems = syntaxProblems(binary, [planted, fine], dir);
    assert.strictEqual(problems.length, 1, problems.join("\n"));
    assert.match(problems[0], /optional\.js/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("on Node 10.18.1: --check passes on every runtime file, every assembled package loads, every function evaluates in vm and the dead-man and the gate's first tick run", options, () => {
  const result = runNode10Checks(binary);
  assert.deepStrictEqual(result.problems, []);
  assert.strictEqual(result.version, "v10.18.1");
  assert.strictEqual(Object.keys(result.report.packages).length, 7);
  assert.deepStrictEqual(Object.keys(result.report.functions).sort(), ["deadman", "deliver", "gate", "reconcile", "telegramPoll"]);
});

test("without a Node 10 binary the check reports that it did not run", () => {
  assert.deepStrictEqual(runNode10Checks(null).ran, false);
});
