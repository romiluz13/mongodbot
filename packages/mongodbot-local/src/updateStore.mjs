import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";

const KEEP = 4;

// Copy to a sibling name and rename over the target: a running binary cannot be written in place, a rename can replace it.
function putFile(source, target) {
  mkdirSync(path.dirname(target), { recursive: true });
  const staging = target + ".restore-tmp";
  cpSync(source, staging);
  chmodSync(staging, statSync(source).mode & 0o7777);
  renameSync(staging, target);
}

function put(source, target, isDir) {
  if (isDir) {
    rmSync(target, { recursive: true, force: true });
    mkdirSync(path.dirname(target), { recursive: true });
    cpSync(source, target, { recursive: true, preserveTimestamps: true });
  } else {
    putFile(source, target);
  }
}

// Everything the job may change goes into one backup folder first. `files` and `dirs` are relative to `root`;
// `binaries` maps a CLI name to the absolute path of its binary and is copied only when the plan will upgrade it.
export function createStore({ root, backupDir, files, dirs, binaries = {} }) {
  const entries = (request) => [
    ...files.map((rel) => ({ rel, target: path.join(root, rel), isDir: false, area: "files" })),
    ...dirs.map((rel) => ({ rel, target: path.join(root, rel), isDir: true, area: "files" })),
    ...Object.entries(binaries)
      .filter(([name]) => request.binaries.includes(name))
      .map(([name, target]) => ({ rel: name, target, isDir: false, area: "binaries" })),
  ];
  return {
    async backup(request) {
      mkdirSync(backupDir, { recursive: true });
      const dir = mkdtempSync(path.join(backupDir, "backup-" + new Date().toISOString().replace(/[:.]/g, "-") + "-"));
      const saved = [];
      for (const entry of entries(request)) {
        const existed = existsSync(entry.target);
        if (existed) put(entry.target, path.join(dir, entry.area, entry.rel), entry.isDir);
        saved.push({ ...entry, existed });
      }
      const older = readdirSync(backupDir)
        .filter((name) => name.startsWith("backup-"))
        .sort()
        .slice(0, -KEEP);
      for (const name of older) rmSync(path.join(backupDir, name), { recursive: true, force: true });
      return { dir, saved };
    },
    async restore(handle) {
      for (const entry of handle.saved) {
        if (entry.existed) put(path.join(handle.dir, entry.area, entry.rel), entry.target, entry.isDir);
        else rmSync(entry.target, { recursive: true, force: true });
      }
    },
  };
}
