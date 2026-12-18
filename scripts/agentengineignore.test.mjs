// `agentengine build` uploads the repository root (agent.yaml lists the agent under it) and reads .agentengineignore, not
// .gitignore (docs/agentengine/deploy/agent-image). A secret kept out of git must be kept out of that upload too.
import "./test-guard.cjs";

import assert from "node:assert";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");
const patterns = (file) =>
  readFileSync(path.join(ROOT, file), "utf8")
    .split("\n")
    .map((line) => line.trim().replace(/\/$/, ""))
    .filter((line) => line !== "" && !line.startsWith("#"));

// What these name is generated from the sources and holds no secret.
const GENERATED = ["docker-compose.yml", ".dockerignore", ".devcontainer", "src/agent_mongodbot/main.bundle.js", "src/agent_mongodbot/main.bundle.js.map", "*.tsbuildinfo", "functions/node_modules"];
const IGNORE_FILES = [".gitignore", "agents/mongodbot/.gitignore", "atlas-app/.gitignore", "site/.gitignore"];

test("everything git is told to leave out is left out of the build upload too", () => {
  const left = new Set(patterns(".agentengineignore"));
  const missing = IGNORE_FILES.flatMap((file) => patterns(file).filter((pattern) => !GENERATED.includes(pattern) && !left.has(pattern)).map((pattern) => file + ": " + pattern));
  assert.deepStrictEqual(missing, []);
});

test("the files the setup steps write secrets or install values into are left out of the build upload", () => {
  const left = new Set(patterns(".agentengineignore"));
  const missing = ["secrets.env", "*.out", ".mcp-credentials.json", ".local-run", "values.json", "mcp-config*.json", "mcp-secret.json"].filter((pattern) => !left.has(pattern));
  assert.deepStrictEqual(missing, []);
});
