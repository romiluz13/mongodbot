import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { START_LOG } from "./stackLog.mjs";
import { scratchDir } from "./testSupport.mjs";
import { runUpdate } from "./updateCore.mjs";
import { createEffects } from "./updateEffects.mjs";
import { githubReader, readFreshness, reportOf } from "./updateFreshness.mjs";

const { redLine } = createRequire(import.meta.url)("../../../atlas-app/lib/gate/maintenanceLine.js");

// The reasons the update records come out of three layers: the reader or the effect that fails, the failure text that
// the update's steps and the freshness read apply, and the morning brief that shows a reason only when it is short. Each
// layer has its own tests; these run a failure through the real modules of all of them.
const URL_OF = "https://api.github.com/repos/actions/checkout/releases?per_page=100&page=1";
const unreachable = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("getaddrinfo ENOTFOUND api.github.com"), { code: "ENOTFOUND", hostname: "api.github.com" }) });
const slow = new DOMException("The operation was aborted due to timeout", "TimeoutError");

// An update whose first step, the read of what is installed, fails with what `fails` throws. `run.reason` is what the
// update recorded.
async function recordedReason(fails) {
  const runs = [];
  const effects = { now: () => new Date("2026-12-06T00:30:00Z"), log() {}, deps: { read: fails }, db: { record: async (run) => runs.push(run) } };
  await runUpdate({ dryRun: false, effects });
  assert.strictEqual(runs.length, 1);
  return runs[0];
}

test("a GitHub request that fails is recorded with its host and cause once, and the morning brief shows it", async () => {
  for (const [error, reason] of [
    [unreachable, "fetch failed (api.github.com: ENOTFOUND)"],
    [slow, "The operation was aborted due to timeout (api.github.com: timed out)"],
  ]) {
    const run = await recordedReason(() => githubReader(async () => { throw error; }, {})(URL_OF));
    assert.strictEqual(run.reason, reason);
    assert.match(redLine(run, { utcOffsetMinutes: 0 }), new RegExp("failed at plan \\(" + reason.replace(/[()]/g, "\\$&") + "\\)"));
  }
});

test("the freshness read records a failed GitHub request with its host and cause once", async () => {
  const root = scratchDir("reasons-");
  const put = (file, text) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  put("package.json", '{"packageManager":"pnpm@12.26.0"}\n');
  put(".nvmrc", "26.14.0\n");
  put("agents/mongodbot/package.json", '{"dependencies":{"fakepkg":"1.0.0"}}\n');
  put("pnpm-workspace.yaml", "overrides: {}\n");
  put(".github/workflows/ci.yml", `jobs:\n  one:\n    steps:\n      - uses: actions/checkout@${"a".repeat(40)} # v7.0.1\n`);
  put("agents/mongodbot/skills/VENDORED.md", `- Commit: ${"1".repeat(40)} (x)\n`);
  const fetchJson = githubReader(async () => { throw unreachable; }, {});
  const lines = reportOf(await readFreshness({ root, latest: async () => "1.0.0", fetchJson, record: { read: () => ({}) } })).filter((line) => line.startsWith("could not read") && line.includes("fetch failed"));
  assert.ok(lines.length >= 2, lines.join("\n"));
  for (const line of lines) assert.match(line, /: fetch failed \([a-z.]+: ENOTFOUND\)$/, line);
});

test("a restart that fails is recorded in a reason the morning brief shows, with the path of the log the failed start kept", async () => {
  const runnerDir = scratchDir("r-", "/tmp");
  const file = path.join(runnerDir, START_LOG);
  const exec = async (cmd) => {
    if (cmd === "systemctl") writeFileSync(file, "== mongodbot-app-1 ==\nError\n");
    return { status: 1, stdout: "", stderr: 'Job for mongodbot-stack.service failed because the control process exited with error code.\nSee "systemctl --user status mongodbot-stack.service" and "journalctl --user -xeu mongodbot-stack.service" | for details.' };
  };
  const effects = createEffects({ root: scratchDir("reasons-root-"), backupDir: scratchDir("reasons-backup-"), exec, now: () => new Date("2026-12-06T00:30:00Z"), env: { PATH: "", HOME: os.homedir() }, runnerDir, log() {}, record: async () => {} });
  const run = await recordedReason(() => effects.services.restart("mongodbot-stack"));
  assert.ok(run.reason.length <= 150 && !/[\n|]/.test(run.reason), run.reason);
  assert.ok(run.reason.includes(file), run.reason);
  assert.ok(redLine(run, { utcOffsetMinutes: 0 }).includes("(" + run.reason + ")"), "the brief shows the reason, and so the path");
});
