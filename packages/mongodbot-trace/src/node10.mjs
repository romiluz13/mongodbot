// The Node 10.18.1 runtime check: `--check` on every atlas-app runtime file, load every
// assembled package, evaluate every functions/*.js source in vm with a fake context. The assembly goes into a
// temp directory, never into atlas-app.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { atlasRuntimeFiles } from "./sourceScan.mjs";

const APP = path.resolve(import.meta.dirname, "../../../atlas-app");
const DEFAULT_NODE10 = path.join(process.env.HOME ?? "", ".local/share/mise/installs/node/10.18.1/bin/node");

export function node10Binary() {
  const candidate = process.env.NODE10 || DEFAULT_NODE10;
  return existsSync(candidate) ? candidate : null;
}

export function syntaxProblems(binary, files, relativeTo = APP) {
  const problems = [];
  for (const file of files) {
    const checked = spawnSync(binary, ["--check", file], { encoding: "utf8" });
    if (checked.status !== 0) problems.push(`--check ${path.relative(relativeTo, file)}: ${checked.stderr.trim().split("\n").slice(0, 4).join(" | ")}`);
  }
  return problems;
}

export function runNode10Checks(binary = node10Binary()) {
  if (binary === null) return { ran: false, reason: "no Node 10.18.1 binary (set NODE10 or install it with mise)" };
  const version = spawnSync(binary, ["-v"], { encoding: "utf8" }).stdout.trim();
  const files = [...atlasRuntimeFiles(), path.join(import.meta.dirname, "node10Harness.cjs"), path.join(APP, "lib/reconcile/testSupport.js")];
  const problems = syntaxProblems(binary, files);
  const root = mkdtempSync(path.join(tmpdir(), "mongodbot-trace-node10-"));
  try {
    const out = path.join(root, "functions", "node_modules");
    const assembled = spawnSync(process.execPath, [path.join(APP, "scripts/assembleNodeModules.js"), "--out", out], { encoding: "utf8" });
    if (assembled.status !== 0) problems.push(`assemble: ${assembled.stderr.trim()}`);
    let report = null;
    if (assembled.status === 0) {
      const ran = spawnSync(binary, [path.join(import.meta.dirname, "node10Harness.cjs"), out, APP], { encoding: "utf8" });
      if (ran.status !== 0) problems.push(`harness: ${ran.stderr.trim().split("\n").slice(0, 6).join(" | ")}`);
      else report = JSON.parse(ran.stdout);
    }
    if (report) {
      if (report.version !== "v10.18.1") problems.push(`ran on ${report.version}, not v10.18.1`);
      const packages = Object.keys(report.packages);
      if (packages.length !== 7) problems.push(`loaded ${packages.length} assembled packages, expected 7`);
      for (const [name, info] of Object.entries(report.functions)) if (info.type !== "function" || !info.async) problems.push(`functions/${name}.js did not evaluate to an async function`);
      if (report.runs.deadman !== "outage_notified") problems.push(`dead-man ran to ${report.runs.deadman}`);
      if (report.runs.gate !== "baseline") problems.push(`gate ran to ${report.runs.gate}`);
    }
    return { ran: true, version, checkedFiles: files.length, problems, report };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
