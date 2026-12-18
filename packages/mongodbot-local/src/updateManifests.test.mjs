import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { scratchDir } from "./testSupport.mjs";
import { createManifests, pinsOf, rewritePin } from "./updateManifests.mjs";

const AGENT = `{
  "name": "mongodbot",
  "dependencies": {
    "deepagents": "1.16.2",
    "dotenv": "^16.4.5",
    "@mongodbot/agent": "file:../../packages/mongodbot-agent",
    "zod": "4.6.7"
  },
  "devDependencies": { "yaml": "2.9.1" },
  "overrides": {
    "zod": "4.6.7",
    "deepagents": {
      ".": "1.16.2",
      "langsmith": "0.9.0"
    }
  }
}
`;

const WORKSPACE = `packages:
  - "agents/*"

overrides:
  "zod": "4.6.7"
  "deepagents": "1.16.2"
  "deepagents>langsmith": "0.9.0"
`;

test("pinsOf lists only exact x.y.z pins from the dependency sections", () => {
  assert.deepEqual(pinsOf(AGENT), [
    { name: "deepagents", version: "1.16.2" },
    { name: "zod", version: "4.6.7" },
    { name: "yaml", version: "2.9.1" },
  ]);
});

test("rewritePin changes the dependency and its override, and nothing else", () => {
  const out = rewritePin(AGENT, "deepagents", "1.16.2", "1.17.1");
  assert.equal(out.split("1.17.1").length - 1, 2);
  assert.ok(out.includes('"langsmith": "0.9.0"'));
  assert.ok(out.includes('"zod": "4.6.7"'));
  assert.equal(out.replaceAll("1.17.1", "1.16.2"), AGENT);
});

test("rewritePin in the workspace file keeps the langsmith override of deepagents", () => {
  const out = rewritePin(WORKSPACE, "deepagents", "1.16.2", "1.17.1");
  assert.ok(out.includes('"deepagents": "1.17.1"'));
  assert.ok(out.includes('"deepagents>langsmith": "0.9.0"'));
});

test("manifests.apply rewrites every file that holds the pin and reads the pins back", async () => {
  const root = scratchDir("manifests-");
  mkdirSync(path.join(root, "agents/mongodbot"), { recursive: true });
  mkdirSync(path.join(root, "packages/one"), { recursive: true });
  writeFileSync(path.join(root, "agents/mongodbot/package.json"), AGENT);
  writeFileSync(path.join(root, "packages/one/package.json"), '{ "dependencies": { "zod": "4.6.7", "mongodb": "6.22.0" } }\n');
  writeFileSync(path.join(root, "pnpm-workspace.yaml"), WORKSPACE);
  const manifests = createManifests({ root });
  const pins = await manifests.read();
  assert.deepEqual(pins.filter((p) => p.name === "zod"), Array(4).fill({ name: "zod", version: "4.6.7" }), "a dependency and an override in the agent, a dependency in the package, an override in the workspace file");
  await manifests.apply([{ name: "zod", from: "4.6.7", to: "4.7.0" }, { name: "mongodb", from: "6.22.0", to: "6.23.0" }]);
  assert.match(readFileSync(path.join(root, "packages/one/package.json"), "utf8"), /"zod": "4.7.0", "mongodb": "6.23.0"/);
  assert.ok(readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8").includes('"zod": "4.7.0"'));
  assert.ok(readFileSync(path.join(root, "agents/mongodbot/package.json"), "utf8").includes('"zod": "4.7.0"'));
});

test("manifests.apply fails when a pin is not found in any file", async () => {
  const root = scratchDir("manifests-");
  mkdirSync(path.join(root, "agents/mongodbot"), { recursive: true });
  writeFileSync(path.join(root, "agents/mongodbot/package.json"), AGENT);
  await assert.rejects(createManifests({ root }).apply([{ name: "ghost", from: "1.0.0", to: "1.0.1" }]), /ghost 1\.0\.0 is not pinned/);
});

const RUNBOOK = [
  "Status: written 2026-11-23 for the fallback band (`deepagents` 1.16.2)",
  "",
  "- Deployed `deepagents` must be 1.16.2 (the fallback band). Before the build, grep prints `\"deepagents\": \"1.16.2\"`.",
  "- The band: `@langchain/langgraph` 1.4.21, `zod` 4.6.7, `langsmith` 0.9.0.",
  "- Whether the deployed `deepagents` is 1.16.2. Other: @scope/deepagents 1.16.2 and langchain 1.6.1 stay.",
  "",
].join("\n");

function tree(extra = {}) {
  const root = scratchDir("manifests-");
  mkdirSync(path.join(root, "agents/mongodbot"), { recursive: true });
  mkdirSync(path.join(root, "packages/one"), { recursive: true });
  mkdirSync(path.join(root, "docs"), { recursive: true });
  writeFileSync(path.join(root, "agents/mongodbot/package.json"), AGENT);
  writeFileSync(path.join(root, "packages/one/package.json"), '{ "dependencies": { "mongodb": "6.22.0" } }\n');
  writeFileSync(path.join(root, "pnpm-workspace.yaml"), extra.workspace ?? WORKSPACE_WITH_LINK);
  writeFileSync(path.join(root, "docs/deploy-runbook.md"), RUNBOOK);
  return root;
}

const WORKSPACE_WITH_LINK = WORKSPACE + `  "@langchain/openai": "1.8.5"
  "@mongodbot/agent": "workspace:*"
`;

test("manifests.read also lists override-only pins under pnpm's parent>child name and skips workspace: links", async () => {
  const pins = await createManifests({ root: tree() }).read();
  const has = (name, version) => pins.some((pin) => pin.name === name && pin.version === version);
  assert.ok(has("deepagents>langsmith", "0.9.0"), "the langsmith override under deepagents is a pin");
  assert.ok(has("@langchain/openai", "1.8.5"), "an override with no dependency entry is a pin");
  assert.ok(pins.every((pin) => pin.name !== "@mongodbot/agent"), "a workspace: link has no version to move");
  assert.ok(pins.every((pin) => /^\d+\.\d+\.\d+$/.test(pin.version)));
});

test("rewritePin moves a parent>child override in package.json and in the workspace file", () => {
  const json = rewritePin(AGENT, "deepagents>langsmith", "0.9.0", "0.14.2");
  assert.ok(json.includes('"langsmith": "0.14.2"'));
  assert.ok(json.includes('".": "1.16.2"'));
  const yaml = rewritePin(WORKSPACE, "deepagents>langsmith", "0.9.0", "0.14.2");
  assert.ok(yaml.includes('"deepagents>langsmith": "0.14.2"'));
  assert.ok(yaml.includes('"deepagents": "1.16.2"'));
});

test("manifests.apply moves an override-only pin and the runbook's mentions, and leaves the Status header and other packages alone", async () => {
  const root = tree();
  await createManifests({ root }).apply([
    { name: "deepagents", from: "1.16.2", to: "1.17.1" },
    { name: "deepagents>langsmith", from: "0.9.0", to: "0.14.2" },
    { name: "@langchain/openai", from: "1.8.5", to: "1.8.6" },
  ]);
  const yaml = readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8");
  assert.ok(yaml.includes('"deepagents>langsmith": "0.14.2"') && yaml.includes('"@langchain/openai": "1.8.6"') && yaml.includes('"deepagents": "1.17.1"'));
  assert.ok(yaml.includes('"@mongodbot/agent": "workspace:*"'));
  const runbook = readFileSync(path.join(root, "docs/deploy-runbook.md"), "utf8");
  assert.ok(runbook.includes("Deployed `deepagents` must be 1.17.1"));
  assert.ok(runbook.includes('prints `"deepagents": "1.17.1"`'));
  assert.ok(runbook.includes("`langsmith` 0.14.2"));
  assert.ok(runbook.includes("the deployed `deepagents` is 1.17.1"));
  assert.ok(runbook.includes("Status: written 2026-11-23 for the fallback band (`deepagents` 1.16.2)"), "the Status header is history");
  assert.ok(runbook.includes("@scope/deepagents 1.16.2") && runbook.includes("langchain 1.6.1") && runbook.includes("`@langchain/langgraph` 1.4.21"), "other names are not moved");
});

test("a pin that only the runbook mentions is still not pinned", async () => {
  const root = tree();
  await assert.rejects(createManifests({ root }).apply([{ name: "zzz", from: "1.16.2", to: "1.17.1" }]), /zzz 1\.16\.2 is not pinned/);
});
