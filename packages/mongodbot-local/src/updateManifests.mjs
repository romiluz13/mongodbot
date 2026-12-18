import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const SECTIONS = ["dependencies", "devDependencies", "optionalDependencies"];
const EXACT = /^\d+\.\d+\.\d+$/;
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Exact x.y.z pins only: a range, a file: or a workspace: spec is not ours to move.
export function pinsOf(packageJsonText) {
  const json = JSON.parse(packageJsonText);
  const pins = [];
  for (const section of SECTIONS) {
    for (const [name, version] of Object.entries(json[section] ?? {})) {
      if (typeof version === "string" && EXACT.test(version)) pins.push({ name, version });
    }
  }
  return pins;
}

// pnpm writes an override of a package under another one as "parent>child"; the registry knows only the child.
export const registryName = (name) => name.slice(name.lastIndexOf(">") + 1);

// Overrides that npm reads from package.json: `"name": "v"`, or `"name": { ".": "v", "child": "w" }`, which is name and name>child.
export function overridePinsOf(packageJsonText) {
  const pins = [];
  for (const [name, value] of Object.entries(JSON.parse(packageJsonText).overrides ?? {})) {
    if (typeof value === "string") {
      if (EXACT.test(value)) pins.push({ name, version: value });
      continue;
    }
    for (const [child, version] of Object.entries(value ?? {})) {
      if (typeof version === "string" && EXACT.test(version)) pins.push({ name: child === "." ? name : `${name}>${child}`, version });
    }
  }
  return pins;
}

// The `overrides:` block of pnpm-workspace.yaml, one `"name": "x.y.z"` line each; a `workspace:*` link is not a version.
export function workspacePinsOf(yamlText) {
  const pins = [];
  let inside = false;
  for (const line of yamlText.split("\n")) {
    if (/^overrides:\s*$/.test(line)) {
      inside = true;
      continue;
    }
    if (inside && /^\S/.test(line)) inside = false;
    const hit = inside && /^\s+(?:"([^"]+)"|([^\s:"]+)):\s*"?(\d+\.\d+\.\d+)"?\s*(?:#.*)?$/.exec(line);
    if (hit) pins.push({ name: hit[1] ?? hit[2], version: hit[3] });
  }
  return pins;
}

// Text edits, so the file keeps its bytes elsewhere. The same pin is moved where it is repeated as an override
// (`"name": "v"` in package.json and pnpm-workspace.yaml, or `"name": { ".": "v" }`); "parent>child" is the child's override under
// its parent: a `"parent>child": "v"` line in the workspace file, or the child's entry inside the parent's object in package.json.
export function rewritePin(text, name, from, to) {
  const key = escape(name);
  const plain = new RegExp(`("${key}":\\s*")${escape(from)}(")`, "g");
  const nested = new RegExp(`("${key}":\\s*\\{\\s*"\\.":\\s*")${escape(from)}(")`, "g");
  let out = text.replace(nested, `$1${to}$2`).replace(plain, `$1${to}$2`);
  const cut = name.lastIndexOf(">");
  if (cut > 0) {
    const child = new RegExp(`("${escape(name.slice(0, cut))}":\\s*\\{[^}]*?"${escape(name.slice(cut + 1))}":\\s*")${escape(from)}(")`, "g");
    out = out.replace(child, `$1${to}$2`);
  }
  return out;
}

// The runbook states the band in prose ("`deepagents` must be 1.16.2", "`zod` 4.6.7") and as a package.json line. Both forms move;
// the `Status:` header is history and stays. atlas-app's runbook.test.js reads the same two forms back.
export function rewriteRunbook(text, name, from, to) {
  const key = escape(registryName(name));
  const prose = new RegExp(`((?<![\\w@/>-])\`?${key}\`?(?: (?:must be|is))? \`?)${escape(from)}(?!\\.?\\d)`, "g");
  return text
    .split("\n")
    .map((line) => (line.startsWith("Status:") ? line : rewritePin(line, registryName(name), from, to).replace(prose, `$1${to}`)))
    .join("\n");
}

export function createManifests({ root }) {
  const packageFiles = () => {
    const files = [path.join(root, "agents/mongodbot/package.json")];
    const packagesDir = path.join(root, "packages");
    if (existsSync(packagesDir)) {
      for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
        const file = path.join(packagesDir, entry.name, "package.json");
        if (entry.isDirectory() && existsSync(file)) files.push(file);
      }
    }
    return files.filter((file) => existsSync(file));
  };
  const workspaceFile = path.join(root, "pnpm-workspace.yaml");
  const runbookFile = path.join(root, "docs/deploy-runbook.md");
  return {
    async read() {
      const fromPackages = packageFiles().flatMap((file) => [...pinsOf(readFileSync(file, "utf8")), ...overridePinsOf(readFileSync(file, "utf8"))]);
      return existsSync(workspaceFile) ? [...fromPackages, ...workspacePinsOf(readFileSync(workspaceFile, "utf8"))] : fromPackages;
    },
    async apply(changes) {
      const files = [...packageFiles(), ...(existsSync(workspaceFile) ? [workspaceFile] : [])];
      for (const change of changes) {
        let found = false;
        for (const file of files) {
          const before = readFileSync(file, "utf8");
          const after = rewritePin(before, change.name, change.from, change.to);
          if (after !== before) {
            writeFileSync(file, after);
            found = true;
          }
        }
        if (!found) throw new Error(`${change.name} ${change.from} is not pinned in any package.json`);
        if (existsSync(runbookFile)) {
          const before = readFileSync(runbookFile, "utf8");
          const after = rewriteRunbook(before, change.name, change.from, change.to);
          if (after !== before) writeFileSync(runbookFile, after);
        }
      }
    },
  };
}
