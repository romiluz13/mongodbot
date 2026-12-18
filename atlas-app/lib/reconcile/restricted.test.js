"use strict";

const test = require("node:test");
const assert = require("node:assert");
const path = require("path");
const { spawnSync } = require("child_process");

test("runtime: with the unsupported statics and the Buffer global removed, reader, reconcile, deliver and render still work end to end", () => {
  const run = spawnSync(process.execPath, [path.resolve(__dirname, "restrictedScenario.js")], { encoding: "utf8" });
  assert.strictEqual(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /restricted scenario ok/);
});
