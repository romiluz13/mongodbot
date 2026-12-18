import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { IMAGE_TAG, LOCAL_DISABLED_TOOLS, LOCAL_ENTRIES, LOCAL_NEVER_RUN, LOCAL_READ_TOOLS, LOCAL_WRITE_TOOLS, STACK_PORT, scopeLocalWrite } from "./localScope.mjs";

const SCOPE = { target: { projectId: "a".repeat(24), clusterName: "Cluster0", databaseName: "shop" }, scratchDatabases: [] };
const create = (args) => scopeLocalWrite(SCOPE, "atlas-local-create-deployment", args);
const remove = (args) => scopeLocalWrite(SCOPE, "atlas-local-delete-deployment", args);
const connect = (args) => scopeLocalWrite(SCOPE, "atlas-connect-cluster", args);

test("the three writes the local server keeps are the two deployment writes and atlas-connect-cluster, which is never run by us", () => {
  assert.deepEqual([...LOCAL_WRITE_TOOLS].sort(), ["atlas-connect-cluster", "atlas-local-create-deployment", "atlas-local-delete-deployment"]);
  assert.deepEqual([...LOCAL_NEVER_RUN], ["atlas-connect-cluster"]);
  assert.deepEqual(Object.keys(LOCAL_ENTRIES).sort(), [...LOCAL_WRITE_TOOLS].sort());
  const all = [...LOCAL_READ_TOOLS, ...LOCAL_WRITE_TOOLS, ...LOCAL_DISABLED_TOOLS];
  assert.equal(new Set(all).size, all.length);
});

test("a deployment is created only with a scratch name, the pinned image and no sample data unless asked", () => {
  assert.deepEqual(create({ deploymentName: "mongodbot-scratch-a1" }), { tool: "atlas-local-create-deployment", arguments: { deploymentName: "mongodbot-scratch-a1", imageTag: "9.0.9", loadSampleData: false }, target: { deploymentName: "mongodbot-scratch-a1" } });
  assert.equal(create({ deploymentName: "mongodbot-scratch-a1", loadSampleData: true }).arguments.loadSampleData, true);
  assert.match(create({}).reason, /deploymentName must be mongodbot-scratch-/);
  assert.match(create({ deploymentName: "mongodbot-scratch-a1", imageTag: "latest" }).reason, /imageTag is fixed at 9\.0\.9/);
  assert.match(create({ deploymentName: "mongodbot-scratch-a1", loadSampleData: "yes" }).reason, /loadSampleData must be true or false/);
  assert.match(create({ deploymentName: "mongodbot-scratch-a1", voyageApiKey: "k" }).reason, /voyageApiKey are not in the catalogue entry/);
});

// Names that start like a scratch deployment, or reach another container through the Docker API path.
const FOREIGN = [
  "mongodbot-mongodb-1",
  "orders",
  "mongodbot-scratch-",
  "mongodbot-scratch--",
  "mongodbot-scratch-a-",
  "Mongodbot-scratch-a",
  "mongodbot-scratch-A",
  " mongodbot-scratch-a",
  "mongodbot-scratch-a ",
  "mongodbot-scratch-a\n",
  "mongodbot-scratch-a/../mongodbot-mongodb-1",
  "mongodbot-scratch-a%2F..",
  "mongodbot-scratch-a?force=true",
  "mongodbot-scratch-a#",
  "mongodbot-scratch-a_b",
  "mongodbot-scratch-a.b",
  "mongodbot-scratch-" + "a".repeat(43),
  "mongodbot‐scratch‐a",
  ["mongodbot-scratch-a"],
  { toString: () => "mongodbot-scratch-a" },
];

test("create and delete refuse every other name", () => {
  for (const deploymentName of FOREIGN) {
    assert.match(String(create({ deploymentName }).reason), /deploymentName must be mongodbot-scratch-/, JSON.stringify(deploymentName));
    assert.match(String(remove({ deploymentName }).reason), /deploymentName must be mongodbot-scratch-/, JSON.stringify(deploymentName));
  }
  assert.deepEqual(remove({ deploymentName: "mongodbot-scratch-a1" }), { tool: "atlas-local-delete-deployment", arguments: { deploymentName: "mongodbot-scratch-a1" }, target: { deploymentName: "mongodbot-scratch-a1" } });
});

test("atlas-connect-cluster reaches only the watched cluster", () => {
  assert.deepEqual(connect({}), { tool: "atlas-connect-cluster", arguments: { projectId: "a".repeat(24), clusterName: "Cluster0", connectionType: "standard" }, target: { projectId: "a".repeat(24), clusterName: "Cluster0" } });
  assert.match(connect({ projectId: "b".repeat(24) }).reason, /not the watched project/);
  assert.match(connect({ clusterName: "other" }).reason, /not the watched cluster/);
  assert.match(connect({ connectionType: "public" }).reason, /connectionType must be/);
});

// The runner removes the two volumes a deployment was made with once the server's delete answered (localGate.mjs).
test("the delete's description, which the reviewer reads, says when the volumes go with the deployment and when they stay", () => {
  const { description } = LOCAL_ENTRIES["atlas-local-delete-deployment"];
  assert.match(description, /two Docker volumes it was made with are removed too, with their data, once the delete answers as done and Docker no longer shows the container/);
  assert.match(description, /All volumes stay when the container is not exactly such a deployment, when the delete does not answer as done, or when Docker still shows the container or cannot say/);
  assert.match(description, /a volume Docker will not remove, one still in use for instance, stays too/);
});

// A release proven with a scratch deployment; the local stack runs whatever the Agent Engine CLI sets.
test("the scratch image is one pinned release, and the protected port is the stack's", () => {
  assert.equal(IMAGE_TAG, "9.0.9");
  assert.equal(STACK_PORT, 27117);
});

test("CI's database and the checkpoint gate run the same release", () => {
  const read = (file) => readFileSync(path.resolve(import.meta.dirname, "../../..", file), "utf8");
  assert.deepEqual(read(".github/workflows/ci.yml").match(/mongodb-atlas-local:[\w.-]+/g), ["mongodb-atlas-local:9.0.9"]);
  assert.deepEqual(read("agents/mongodbot/src/agent_mongodbot/checkpointIntegrity.test.ts").match(/mongodb-atlas-local:[\w.-]+/g), ["mongodb-atlas-local:9.0.9"]);
});

test("the agent applies the same write rules", async () => {
  const agent = await import("../../mongodbot-agent/dist/index.js");
  const cases = [
    ["atlas-local-create-deployment", { deploymentName: "mongodbot-scratch-a1" }],
    ["atlas-local-create-deployment", { deploymentName: "mongodbot-scratch-a1", loadSampleData: true, imageTag: "9.0.9" }],
    ["atlas-local-create-deployment", { deploymentName: "mongodbot-scratch-a1", imageTag: "latest" }],
    ["atlas-local-create-deployment", { deploymentName: "mongodbot-scratch-a1", loadSampleData: 1 }],
    ["atlas-local-create-deployment", { deploymentName: "mongodbot-scratch-a1", extra: 1 }],
    ...FOREIGN.map((deploymentName) => ["atlas-local-delete-deployment", { deploymentName }]),
    ["atlas-local-delete-deployment", { deploymentName: "mongodbot-scratch-a1" }],
    ["atlas-connect-cluster", {}],
    ["atlas-connect-cluster", { connectionType: "private" }],
    ["atlas-connect-cluster", { clusterName: "other" }],
    ["atlas-connect-cluster", { projectId: "b".repeat(24) }],
    ["atlas-connect-cluster", { connectionType: "public" }],
  ];
  for (const [tool, args] of cases) {
    const entry = LOCAL_ENTRIES[tool];
    assert.deepEqual(agent.scopeWrite(SCOPE, tool, args), scopeLocalWrite(SCOPE, tool, args), entry.name + " " + JSON.stringify(args));
  }
});
