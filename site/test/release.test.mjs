import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SITE = fileURLToPath(new URL("..", import.meta.url));

function releaseCheck(address) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "site-release-"));
  try {
    mkdirSync(path.join(dir, "src/data"), { recursive: true });
    cpSync(path.join(SITE, "scripts/release-check.mjs"), path.join(dir, "scripts/release-check.mjs"), { recursive: true });
    writeFileSync(path.join(dir, "src/data/repository.mjs"), `export const repository = ${JSON.stringify(address)};\n`);
    return spawnSync(process.execPath, [path.join(dir, "scripts/release-check.mjs")], { encoding: "utf8" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the release check refuses a page with no repository address, or one that cannot be cloned", () => {
  for (const address of ["", "<address of this repository>", "https://code.example.test/owner/mongodbot/"]) {
    const run = releaseCheck(address);

    assert.equal(run.status, 1, JSON.stringify(address) + " " + run.stderr);
    assert.match(run.stderr, /src\/data\/repository\.mjs/);
  }
});

test("the release check passes once the address is set", () => {
  const run = releaseCheck("https://code.example.test/owner/mongodbot");

  assert.equal(run.status, 0, run.stderr);
});
