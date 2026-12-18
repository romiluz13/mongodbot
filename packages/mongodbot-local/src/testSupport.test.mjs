import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { scratchDir } from "./testSupport.mjs";

test("a temporary folder that sits behind a link is given by its real path, as the stack code resolves it", () => {
  const base = scratchDir("linked-tmp-");
  mkdirSync(path.join(base, "real"));
  symlinkSync(path.join(base, "real"), path.join(base, "link"));
  const script = 'import { realpathSync } from "node:fs"; import { tempDir } from "./testSupport.mjs"; const t = tempDir(); console.log(JSON.stringify([t.dir, realpathSync(t.dir)])); t.remove();';
  const [dir, real] = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd: import.meta.dirname, env: { ...process.env, TMPDIR: path.join(base, "link") }, encoding: "utf8" }));
  assert.strictEqual(path.dirname(dir), realpathSync(path.join(base, "real")));
  assert.strictEqual(dir, real);
});

test("a scratch folder, and what a test wrote in it, is gone when the test process ends", () => {
  const base = scratchDir("scratch-base-");
  const script = 'import { writeFileSync } from "node:fs"; import { scratchDir } from "./testSupport.mjs"; const dir = scratchDir("scratch-made-"); writeFileSync(dir + "/file", "x"); console.log(dir);';
  const dir = execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd: import.meta.dirname, env: { ...process.env, TMPDIR: base }, encoding: "utf8" }).trim();
  assert.strictEqual(realpathSync(path.dirname(dir)), realpathSync(base));
  assert.strictEqual(existsSync(dir), false, dir);
  writeFileSync(path.join(base, "kept-until-this-process-ends"), "x");
});
