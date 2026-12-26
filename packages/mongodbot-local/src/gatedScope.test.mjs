import assert from "node:assert";
import { readFileSync } from "node:fs";
import test from "node:test";

import { GATED_WRITE_TOOLS, scopeGatedWrite } from "./gatedScope.mjs";
import { NAMED_BY_OWNER } from "./writeGate.mjs";

const PROJECT = "64a1f3c2e8b94d0012c7a5e1";
const OTHER_PROJECT = "64a1f3c2e8b94d0012c7ffff";
const SCOPE = { target: { projectId: PROJECT, clusterName: "watched-cluster", databaseName: "shop" }, scratchDatabases: ["mongodbot_scratch"] };

const cluster = { clusterName: "second", provider: "AWS", regions: ["US_EAST_1"], instanceSize: "M10" };
const free = { name: "tiny", region: "US_EAST_1" };
const project = { orgId: "64a1f3c2e8b94d0012c70123", projectName: "Sandbox" };
const workspace = { resource: "workspace", workspaceName: "ws1", cloudProvider: "AWS", region: "VIRGINIA_USA", tier: "SP2" };
const connection = { resource: "connection", workspaceName: "ws1", connectionName: "atlas1", connectionType: "Cluster", connectionConfig: { dbRoleToExecute: { role: "readAnyDatabase", type: "BUILT_IN" } } };
const source = { $source: { connectionName: "atlas1", db: "shop", coll: "orders" } };
const merge = (into, over = {}) => ({ $merge: { into: { connectionName: "atlas1", db: "mongodbot_scratch", coll: "totals", ...into }, ...over } });
const processor = { resource: "processor", workspaceName: "ws1", processorName: "p1", processorTier: "SP2", pipeline: [source, merge()] };
const start = { action: "start-processor", workspaceName: "ws1", resourceName: "p1", tier: "SP2" };
const modify = { action: "modify-processor", workspaceName: "ws1", resourceName: "p1", pipeline: [source, merge()] };
const updateConnection = { action: "update-connection", workspaceName: "ws1", resourceName: "atlas1", connectionConfig: { dbRoleToExecute: { role: "readWriteAnyDatabase", type: "BUILT_IN" } } };
const teardown = { resource: "processor", workspaceName: "ws1", resourceName: "p1" };

const VALID = [
  ["atlas-create-cluster", cluster],
  ["atlas-create-free-cluster", free],
  ["atlas-create-project", project],
  ["atlas-load-sample-dataset", {}],
  ["atlas-pause-resume-cluster", { action: "pause" }],
  ["atlas-pause-resume-cluster", { action: "resume" }],
  ["atlas-upgrade-cluster", { targetTier: "M20" }],
  ["atlas-upgrade-cluster", { targetTier: "M10", provider: "AWS", region: "US_EAST_1", computeAutoScaling: true, minInstanceSize: "M10", maxInstanceSize: "M20" }],
  ["atlas-upgrade-cluster", { targetTier: "FLEX" }],
  ["atlas-streams-build", workspace],
  ["atlas-streams-build", connection],
  ["atlas-streams-build", processor],
  ["atlas-streams-manage", start],
  ["atlas-streams-manage", { action: "stop-processor", workspaceName: "ws1", resourceName: "p1" }],
  ["atlas-streams-manage", modify],
  ["atlas-streams-manage", { action: "update-workspace", workspaceName: "ws1", newRegion: "VIRGINIA_USA" }],
  ["atlas-streams-manage", updateConnection],
  ["atlas-streams-teardown", teardown],
  ["atlas-streams-teardown", { resource: "workspace", workspaceName: "ws1" }],
];

const pipeline = (...stages) => ({ ...processor, pipeline: stages });
const config = (over) => ({ ...connection, connectionConfig: { ...connection.connectionConfig, ...over } });

const REFUSED = [
  ["atlas-create-cluster", { ...cluster, projectId: OTHER_PROJECT }, /not the watched project/],
  ["atlas-create-cluster", { ...cluster, clusterName: "watched-cluster" }, /new cluster/],
  ["atlas-create-cluster", { ...cluster, provider: "OTHER" }, /provider/],
  ["atlas-create-cluster", { ...cluster, regions: ["US_EAST_1", "EU_WEST_1"] }, /exactly one region/],
  ["atlas-create-cluster", { ...cluster, instanceSize: undefined }, /instanceSize/],
  ["atlas-create-cluster", { ...cluster, instanceSize: "M200" }, /instanceSize/],
  ["atlas-create-cluster", { ...cluster, clusterType: "SHARDED" }, /clusterType/],
  ["atlas-create-cluster", { ...cluster, computeAutoScaling: true }, /computeAutoScaling/],
  ["atlas-create-cluster", { ...cluster, backup: "SNAPSHOT" }, /backup/],
  ["atlas-create-cluster", { ...cluster, diskSizeGB: 100 }, /diskSizeGB/],
  ["atlas-create-cluster", { ...cluster, terminationProtectionEnabled: true }, /terminationProtectionEnabled/],
  ["atlas-create-cluster", { ...cluster, encryptionAtRestProvider: "AWS" }, /encryptionAtRestProvider/],
  ["atlas-create-cluster", { ...cluster, mongoDBVersion: "6.0" }, /mongoDBVersion/],
  ["atlas-create-free-cluster", { ...free, name: "watched-cluster" }, /new cluster/],
  ["atlas-create-free-cluster", { name: "tiny" }, /region/],
  ["atlas-create-project", { ...project, orgId: "abc" }, /orgId/],
  ["atlas-create-project", { ...project, projectName: "a/b" }, /projectName/],
  ["atlas-load-sample-dataset", { clusterName: "other" }, /not the watched cluster/],
  ["atlas-load-sample-dataset", { jobId: "x" }, /jobId/],
  ["atlas-streams-build", { ...workspace, projectId: OTHER_PROJECT }, /not the watched project/],
  ["atlas-streams-build", { resource: "privatelink", workspaceName: "ws1" }, /private link/],
  ["atlas-streams-build", { ...workspace, includeSampleData: true }, /includeSampleData/],
  ["atlas-streams-build", { ...workspace, tier: undefined }, /tier is required/],
  ["atlas-streams-build", { ...connection, connectionType: "Kafka" }, /connectionType/],
  ["atlas-streams-build", config({ clusterGroupId: OTHER_PROJECT }), /may hold only/],
  ["atlas-streams-build", config({ clusterName: "other" }), /not the watched cluster/],
  ["atlas-streams-build", config({ dbRoleToExecute: { role: "atlasAdmin", type: "BUILT_IN" } }), /dbRoleToExecute/],
  ["atlas-streams-build", { ...connection, connectionConfig: {} }, /dbRoleToExecute/],
  ["atlas-streams-build", { ...processor, autoscaling: { enabled: true } }, /autoscaling/],
  ["atlas-streams-build", { ...processor, processorTier: undefined }, /processorTier/],
  ["atlas-streams-build", pipeline(source), /\$merge/],
  ["atlas-streams-build", pipeline(source, { $emit: {} }, merge()), /\$emit/],
  ["atlas-streams-build", pipeline(source, { $https: { connectionName: "web" } }, merge()), /\$https/],
  ["atlas-streams-build", pipeline({ $source: { connectionName: "atlas1" } }, merge()), /needs a db/],
  ["atlas-streams-build", pipeline({ $source: { connectionName: "atlas1", db: "admin" } }, merge()), /database admin/],
  ["atlas-streams-build", pipeline(source, merge({ db: "other" })), /database other/],
  ["atlas-streams-build", pipeline(source, merge({ db: "$tenant" })), /fixed name/],
  ["atlas-streams-build", pipeline(source, merge({}, { whenMatched: "delete" })), /whenMatched/],
  ["atlas-streams-build", pipeline(source, merge({ db: "shop", coll: "orders" })), /own output/],
  ["atlas-streams-build", pipeline(source, { $lookup: { from: { connectionName: "atlas1", db: "admin", coll: "x" }, as: "x" } }, merge()), /database admin/],
  ["atlas-streams-build", pipeline(source, { $tumblingWindow: { interval: {}, pipeline: [{ $https: {} }] } }, merge()), /\$https/],
  ["atlas-streams-build", pipeline(source, { $project: { x: { connectionName: "web" } } }, merge()), /connectionName/],
  ["atlas-streams-build", pipeline(source, { $match: { $where: "true" } }, merge()), /server-side JavaScript/],
  ["atlas-streams-build", { ...processor, dlq: { connectionName: "atlas1", db: "other", coll: "x" } }, /database other/],
  ["atlas-streams-manage", { action: "accept-peering", workspaceName: "ws1", peeringId: "x" }, /peering/],
  ["atlas-streams-manage", { ...start, tier: undefined }, /tier is required/],
  ["atlas-streams-manage", { ...start, autoscaling: { enabled: true } }, /autoscaling/],
  ["atlas-streams-manage", { ...modify, pipeline: [source, merge({ db: "other" })] }, /database other/],
  ["atlas-streams-manage", { ...updateConnection, connectionConfig: { ...updateConnection.connectionConfig, clusterGroupId: OTHER_PROJECT } }, /may hold only/],
  ["atlas-streams-teardown", { resource: "peering", workspaceName: "ws1", resourceName: "x" }, /resource must be/],
  ["atlas-streams-teardown", { resource: "workspace", workspaceName: "ws1", resourceName: "x" }, /not used/],
  ["atlas-pause-resume-cluster", { action: "pause", clusterName: "other" }, /not the watched cluster/],
  ["atlas-pause-resume-cluster", { action: "delete" }, /action must be/],
  ["atlas-upgrade-cluster", { targetTier: "M20", clusterName: "other" }, /not the watched cluster/],
  ["atlas-upgrade-cluster", {}, /targetTier is required/],
  ["atlas-upgrade-cluster", { targetTier: "M200" }, /targetTier is required/],
  ["atlas-upgrade-cluster", { targetTier: "M20", provider: "TENANT" }, /provider must be/],
  ["atlas-upgrade-cluster", { targetTier: "M20", region: "not a region" }, /region is required/],
  ["atlas-upgrade-cluster", { targetTier: "M20", computeAutoScaling: "yes" }, /computeAutoScaling must be/],
  ["atlas-upgrade-cluster", { targetTier: "M20", computeAutoScaling: true }, /maxInstanceSize is required/],
  ["atlas-upgrade-cluster", { targetTier: "M20", computeAutoScaling: true, maxInstanceSize: "M200" }, /maxInstanceSize is required/],
  ["atlas-upgrade-cluster", { targetTier: "M20", computeAutoScaling: true, maxInstanceSize: "M30", minInstanceSize: "M0" }, /minInstanceSize must be/],
  ["atlas-upgrade-cluster", { targetTier: "M20", maxInstanceSize: "M80" }, /autoscaling off/],
  ["atlas-upgrade-cluster", { targetTier: "FLEX", computeAutoScaling: false }, /Flex cluster has no compute autoscaling/],
];

test("the runner refuses by its own copy of the rules whatever reaches another project, cluster or paid option", () => {
  for (const [tool, args, reason] of REFUSED) assert.match(scopeGatedWrite(SCOPE, tool, args).reason ?? "", reason, tool + " " + JSON.stringify(args));
});

// mongodb-mcp-server up to 3.5.0 granted readWriteAnyDatabase to a new connection with no role; 3.6.0 answers that the role is missing.
test("a stream connection with no role is refused without saying that every release of the tool grants one", () => {
  const { reason } = scopeGatedWrite(SCOPE, "atlas-streams-build", { ...connection, connectionConfig: {} });
  assert.strictEqual(reason, 'atlas-streams-build: dbRoleToExecute must be stated as {"role": readAnyDatabase or readWriteAnyDatabase, "type": "BUILT_IN"}: left out, some releases of the tool grant readWriteAnyDatabase');
});

test("a valid proposal is filled with the safe defaults and passes unchanged a second time", () => {
  for (const [tool, args] of VALID) {
    const scoped = scopeGatedWrite(SCOPE, tool, args);
    assert.strictEqual(scoped.reason, undefined, tool + " " + JSON.stringify(args));
    assert.deepStrictEqual(scopeGatedWrite(SCOPE, tool, scoped.arguments), scoped, tool);
    assert.deepStrictEqual(scoped.target, { projectId: PROJECT, clusterName: "watched-cluster" });
  }
  assert.deepStrictEqual(scopeGatedWrite(SCOPE, "atlas-create-cluster", cluster).arguments, { ...cluster, projectId: PROJECT, clusterType: "REPLICASET", computeAutoScaling: false, backup: "OFF", terminationProtectionEnabled: false, encryptionAtRestProvider: "NONE" });
});

const agent = await import("../../mongodbot-agent/dist/writeProposal.js").catch(() => null);

test("parity: the runner's rules for the nine tools answer and fill as the agent's do", { skip: agent ? false : "packages/mongodbot-agent is not built (pnpm --filter @mongodbot/agent build)" }, () => {
  const catalogue = JSON.parse(readFileSync(new URL("../../../agents/mongodbot/mcp-tools.catalogue.json", import.meta.url), "utf8"));
  const gated = new Set(VALID.map(([tool]) => tool));
  assert.deepStrictEqual([...GATED_WRITE_TOOLS].sort(), [...gated].sort());
  for (const tool of gated) assert.ok(catalogue.tools.some((entry) => entry.name === tool && entry.class === "write"), tool);
  for (const [tool, args] of [...VALID, ...REFUSED]) assert.deepStrictEqual(scopeGatedWrite(SCOPE, tool, args), agent.scopeWrite(SCOPE, tool, args), tool + " " + JSON.stringify(args));
});

const policy = await import("../../mongodbot-agent/dist/operationPolicy.js").catch(() => null);

test("parity: the runner and the agent ask the owner for the same confirmation line, for the same tools", { skip: policy ? false : "packages/mongodbot-agent is not built (pnpm --filter @mongodbot/agent build)" }, () => {
  assert.deepStrictEqual(Object.keys(NAMED_BY_OWNER).sort(), [...policy.NAMED_BY_OWNER_TOOLS.keys()].sort());
  const names = { database: "<database>", collection: "<collection>", newName: "<newName>", clusterName: "<clusterName>", action: "<action>", targetTier: "<targetTier>" };
  for (const [tool, line] of policy.NAMED_BY_OWNER_TOOLS) assert.strictEqual(NAMED_BY_OWNER[tool](names).map((part) => (typeof part === "string" ? part : part.map((name) => '"' + name + '"').join("."))).join(""), line, tool);
});
