import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";

function jsFiles(dir, extensions) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return jsFiles(full, extensions);
    return extensions.some((ext) => entry.name.endsWith(ext)) ? [full] : [];
  });
}

// The Node 10 `--check` of every runtime file, as the trace's node10 gate does. Returns the problems found.
export function checkRuntime({ node10, appDir, nodeModules }) {
  const files = [...jsFiles(path.join(appDir, "functions"), [".js"]).filter((file) => !file.includes(path.sep + "node_modules" + path.sep)), ...jsFiles(nodeModules, [".js"]), ...jsFiles(path.join(import.meta.dirname, "child"), [".cjs"])];
  const problems = [];
  for (const file of files) {
    const checked = spawnSync(node10, ["--check", file], { encoding: "utf8" });
    if (checked.status !== 0) problems.push(file + ": " + checked.stderr.trim().split("\n").slice(0, 3).join(" | "));
  }
  return { checked: files.length, problems };
}
