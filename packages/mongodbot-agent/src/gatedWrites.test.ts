/**
 * Copyright 2026 MongoDB, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// The nine tools behind the owner's switches: they spend money, create resources or change the cluster. These tests drive the two seams the model reaches (the
// propose_write body and the tool policy chain) and scopeWrite; nothing here calls Atlas. The runner holds the same
// argument rules (packages/mongodbot-local gatedScope.mjs, with a parity test) and alone holds the switches.

import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import { describe, expect, it, vi } from "vitest";

import { RUN_MARKER } from "./chatRun.js";
import { GATED_WRITE_TOOLS } from "./gatedWrites.js";
import { buildMongoDBotAgentOptions, type MongoDBotConfig } from "./index.js";
import { PROPOSE_WRITE_TOOL, registerWriteProposalTool, scopeWrite, type WriteProposalStore } from "./writeProposal.js";

const PROJECT = "64a1f3c2e8b94d0012c7a5e1";
const OTHER_PROJECT = "64a1f3c2e8b94d0012c7ffff";
const ORG = "64a1f3c2e8b94d0012c70123";
const CLUSTER = "watched-cluster";
const DB = "shop";
const SCRATCH = "mongodbot_scratch";
const SCOPE = { target: { projectId: PROJECT, clusterName: CLUSTER, databaseName: DB }, scratchDatabases: [SCRATCH] };

const NINE = [
  "atlas-create-cluster",
  "atlas-create-free-cluster",
  "atlas-create-project",
  "atlas-load-sample-dataset",
  "atlas-pause-resume-cluster",
  "atlas-streams-build",
  "atlas-streams-manage",
  "atlas-streams-teardown",
  "atlas-upgrade-cluster",
];

const reasonFor = (tool: string, args: Record<string, unknown>): string => {
  const scoped = scopeWrite(SCOPE, tool, args);
  return "reason" in scoped ? scoped.reason : "accepted";
};
const filledFor = (tool: string, args: Record<string, unknown>): Record<string, unknown> => {
  const scoped = scopeWrite(SCOPE, tool, args);
  if ("reason" in scoped) throw new Error(scoped.reason);
  // What the proposal stores is judged again by the runner, so a filled proposal must pass unchanged.
  expect(scopeWrite(SCOPE, tool, scoped.arguments)).toEqual(scoped);
  return scoped.arguments;
};

const cluster = { clusterName: "second", provider: "AWS", regions: ["US_EAST_1"], instanceSize: "M10" };
const free = { name: "tiny", region: "US_EAST_1" };
const project = { orgId: ORG, projectName: "Sandbox (test)" };
const workspace = { resource: "workspace", workspaceName: "ws1", cloudProvider: "AWS", region: "VIRGINIA_USA", tier: "SP2" };
const connection = {
  resource: "connection",
  workspaceName: "ws1",
  connectionName: "atlas1",
  connectionType: "Cluster",
  connectionConfig: { dbRoleToExecute: { role: "readAnyDatabase", type: "BUILT_IN" } },
};
const source = { $source: { connectionName: "atlas1", db: DB, coll: "orders" } };
const sink = { $merge: { into: { connectionName: "atlas1", db: SCRATCH, coll: "totals" } } };
const processor = { resource: "processor", workspaceName: "ws1", processorName: "p1", processorTier: "SP2", pipeline: [source, { $match: { n: 1 } }, sink] };
const start = { action: "start-processor", workspaceName: "ws1", resourceName: "p1", tier: "SP2" };
const updateWorkspace = { action: "update-workspace", workspaceName: "ws1", newTier: "SP5" };
const updateConnection = { action: "update-connection", workspaceName: "ws1", resourceName: "atlas1", connectionConfig: { dbRoleToExecute: { role: "readWriteAnyDatabase", type: "BUILT_IN" } } };
const teardown = { resource: "processor", workspaceName: "ws1", resourceName: "p1" };

const VALID: [string, Record<string, unknown>][] = [
  ["atlas-create-cluster", cluster],
  ["atlas-create-free-cluster", free],
  ["atlas-create-project", project],
  ["atlas-load-sample-dataset", {}],
  ["atlas-streams-build", workspace],
  ["atlas-streams-build", connection],
  ["atlas-streams-build", processor],
  ["atlas-streams-manage", start],
  ["atlas-streams-manage", { action: "stop-processor", workspaceName: "ws1", resourceName: "p1" }],
  ["atlas-streams-manage", { action: "modify-processor", workspaceName: "ws1", resourceName: "p1", pipeline: [source, sink] }],
  ["atlas-streams-manage", updateWorkspace],
  ["atlas-streams-manage", updateConnection],
  ["atlas-streams-teardown", teardown],
  ["atlas-streams-teardown", { resource: "workspace", workspaceName: "ws1" }],
  ["atlas-pause-resume-cluster", { action: "pause" }],
  ["atlas-upgrade-cluster", { targetTier: "M20" }],
];

describe("the nine switched tools can be proposed", () => {
  it("are these nine", () => {
    expect([...GATED_WRITE_TOOLS].sort()).toEqual(NINE);
  });

  it.each(VALID)("accepts %s %j, and the filled proposal passes unchanged", (tool, args) => {
    filledFor(tool, args);
  });

  it("sets every cost-raising default of a new cluster itself", () => {
    expect(filledFor("atlas-create-cluster", cluster)).toEqual({
      ...cluster,
      projectId: PROJECT,
      clusterType: "REPLICASET",
      computeAutoScaling: false,
      backup: "OFF",
      terminationProtectionEnabled: false,
      encryptionAtRestProvider: "NONE",
    });
  });

  it("sets the other defaults that would add cost or widen access", () => {
    expect(filledFor("atlas-streams-build", workspace)).toMatchObject({ includeSampleData: false });
    expect(filledFor("atlas-streams-build", processor)).toMatchObject({ autoStart: false, autoscaling: { enabled: false } });
    expect(filledFor("atlas-streams-manage", start)).toMatchObject({ autoscaling: { enabled: false }, resumeFromCheckpoint: true });
    expect(filledFor("atlas-streams-build", connection)["connectionConfig"]).toEqual({ clusterName: CLUSTER, dbRoleToExecute: { role: "readAnyDatabase", type: "BUILT_IN" } });
    expect(filledFor("atlas-load-sample-dataset", {})).toEqual({ projectId: PROJECT, clusterName: CLUSTER });
  });
});

describe("no argument of the nine reaches another project, cluster or paid option", () => {
  const withProject = VALID.filter(([tool]) => tool !== "atlas-create-project");

  it.each(withProject)("refuses %s %j on another project", (tool, args) => {
    expect(reasonFor(tool, { ...args, projectId: OTHER_PROJECT })).toMatch(/not the watched project/);
  });

  it.each(VALID)("refuses %s %j with an argument outside the catalogue", (tool, args) => {
    expect(reasonFor(tool, { ...args, connectionId: "x" })).toMatch(/arguments connectionId are not in the catalogue entry/);
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ["no name", { clusterName: undefined }, /clusterName must name a new cluster/],
    ["the watched cluster's name", { clusterName: CLUSTER }, /clusterName must name a new cluster/],
    ["a name with a slash", { clusterName: "a/b" }, /clusterName must name a new cluster/],
    ["no provider", { provider: undefined }, /provider must be AWS, AZURE or GCP/],
    ["no region", { regions: [] }, /regions must list exactly one region/],
    ["two regions", { regions: ["US_EAST_1", "EU_WEST_1"] }, /regions must list exactly one region/],
    ["regions as a string", { regions: '["US_EAST_1"]' }, /regions must list exactly one region/],
    ["no instance size", { instanceSize: undefined }, /instanceSize is required/],
    ["an unlisted instance size", { instanceSize: "M200" }, /instanceSize is required/],
    ["sharding", { clusterType: "SHARDED" }, /clusterType may only be/],
    ["compute autoscaling", { computeAutoScaling: true }, /computeAutoScaling may only be false/],
    ["autoscaling as a string", { computeAutoScaling: "false" }, /computeAutoScaling may only be false/],
    ["backups", { backup: "CONTINUOUS" }, /backup may only be "OFF"/],
    ["a disk size", { diskSizeGB: 4096 }, /diskSizeGB may not be proposed/],
    ["termination protection", { terminationProtectionEnabled: true }, /terminationProtectionEnabled may only be false/],
    ["customer keys", { encryptionAtRestProvider: "AWS" }, /encryptionAtRestProvider may only be "NONE"/],
    ["an unknown version", { mongoDBVersion: "6.0" }, /mongoDBVersion must be/],
    ["the legacy region argument", { region: "US_EAST_1" }, /arguments region are not in the catalogue entry/],
  ])("refuses a new cluster with %s", (_label, over, reason) => {
    expect(reasonFor("atlas-create-cluster", { ...cluster, ...over })).toMatch(reason);
  });

  it.each<[string, string, Record<string, unknown>, RegExp]>([
    ["atlas-create-free-cluster", "no name", { name: undefined }, /name must name a new cluster/],
    ["atlas-create-free-cluster", "the watched cluster's name", { name: CLUSTER }, /name must name a new cluster/],
    ["atlas-create-free-cluster", "no region", { region: undefined }, /region is required/],
    ["atlas-create-free-cluster", "a region with a space", { region: "US EAST" }, /region is required/],
    ["atlas-create-project", "no organization", { orgId: undefined }, /orgId must be an organization id/],
    ["atlas-create-project", "a short organization id", { orgId: "abc" }, /orgId must be an organization id/],
    ["atlas-create-project", "no project name", { projectName: undefined }, /projectName must be/],
    ["atlas-create-project", "a name Atlas refuses", { projectName: "a/b" }, /projectName must be/],
    ["atlas-create-project", "a 65 character name", { projectName: "a".repeat(65) }, /projectName must be/],
    ["atlas-load-sample-dataset", "another cluster", { clusterName: "other" }, /not the watched cluster/],
    ["atlas-load-sample-dataset", "a job id", { jobId: "64a1f3c2e8b94d0012c70999" }, /jobId only reads a load's status/],
  ])("refuses %s with %s", (tool, _label, over, reason) => {
    const base = tool === "atlas-create-free-cluster" ? free : tool === "atlas-create-project" ? project : {};
    expect(reasonFor(tool, { ...base, ...over })).toMatch(reason);
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ["a private link", { resource: "privatelink", workspaceName: "ws1" }, /private link/],
    ["no resource", { workspaceName: "ws1" }, /resource must be workspace, connection or processor/],
    ["no workspace name", { ...workspace, workspaceName: undefined }, /workspaceName must be/],
    ["a workspace name with a slash", { ...workspace, workspaceName: "a/../b" }, /workspaceName must be/],
    ["a workspace with no provider", { ...workspace, cloudProvider: undefined }, /cloudProvider must be/],
    ["a workspace with no region", { ...workspace, region: undefined }, /region is required/],
    ["a workspace with no tier", { ...workspace, tier: undefined }, /tier is required/],
    ["a workspace with sample connections", { ...workspace, includeSampleData: true }, /includeSampleData may only be false/],
    ["a workspace carrying a pipeline", { ...workspace, pipeline: [] }, /arguments pipeline are not used/],
    ["a connection that is not to a cluster", { ...connection, connectionType: "Https" }, /connectionType may only be "Cluster"/],
    ["a connection with no name", { ...connection, connectionName: undefined }, /connectionName must be/],
    ["a connection to another cluster", { ...connection, connectionConfig: { ...connection.connectionConfig, clusterName: "other" } }, /not the watched cluster/],
    ["a connection into another project", { ...connection, connectionConfig: { ...connection.connectionConfig, clusterGroupId: OTHER_PROJECT } }, /connectionConfig may hold only clusterName, dbRoleToExecute, not clusterGroupId/],
    ["a connection with a URL", { ...connection, connectionConfig: { ...connection.connectionConfig, url: "https://example.com" } }, /connectionConfig may hold only/],
    ["a connection with no stated role", { ...connection, connectionConfig: {} }, /dbRoleToExecute must be stated/],
    ["an admin role", { ...connection, connectionConfig: { dbRoleToExecute: { role: "atlasAdmin", type: "BUILT_IN" } } }, /dbRoleToExecute must be stated/],
    ["a custom role", { ...connection, connectionConfig: { dbRoleToExecute: { role: "readAnyDatabase", type: "CUSTOM" } } }, /dbRoleToExecute must be stated/],
    ["a role with an extra key", { ...connection, connectionConfig: { dbRoleToExecute: { role: "readAnyDatabase", type: "BUILT_IN", db: "x" } } }, /dbRoleToExecute must be stated/],
    ["a connection config as a string", { ...connection, connectionConfig: "{}" }, /connectionConfig may hold only/],
    ["private link settings", { ...connection, privateLinkConfig: {} }, /arguments privateLinkConfig are not used/],
    ["a processor with no name", { ...processor, processorName: undefined }, /processorName must be/],
    ["a processor with no tier", { ...processor, processorTier: undefined }, /processorTier is required/],
    ["a processor that autoscales", { ...processor, autoscaling: { enabled: true, maxTier: "SP50" } }, /autoscaling may only be \{"enabled":false\}/],
    ["autoStart as a string", { ...processor, autoStart: "true" }, /autoStart must be true or false/],
    ["a processor with a workspace tier", { ...processor, tier: "SP50" }, /arguments tier are not used/],
  ])("refuses atlas-streams-build for %s", (_label, args, reason) => {
    expect(reasonFor("atlas-streams-build", args)).toMatch(reason);
  });

  // mongodb-mcp-server up to 3.5.0 granted readWriteAnyDatabase to a new connection with no role; 3.6.0 answers that the role is missing.
  it("refuses a connection with no role without saying that every release of the tool grants one", () => {
    expect(reasonFor("atlas-streams-build", { ...connection, connectionConfig: {} })).toBe(
      'atlas-streams-build: dbRoleToExecute must be stated as {"role": readAnyDatabase or readWriteAnyDatabase, "type": "BUILT_IN"}: left out, some releases of the tool grant readWriteAnyDatabase',
    );
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ["accepting a peering", { action: "accept-peering", workspaceName: "ws1", peeringId: "p" }, /peering/],
    ["rejecting a peering", { action: "reject-peering", workspaceName: "ws1", peeringId: "p" }, /peering/],
    ["no action", { workspaceName: "ws1" }, /action must be/],
    ["a start with no processor", { ...start, resourceName: undefined }, /resourceName must be/],
    ["a start with no tier", { ...start, tier: undefined }, /tier is required/],
    ["a start that autoscales", { ...start, autoscaling: { enabled: true } }, /autoscaling may only be/],
    ["a start from a word", { ...start, startAtOperationTime: "yesterday" }, /startAtOperationTime must be an ISO 8601/],
    ["a start that carries a pipeline", { ...start, pipeline: [source, sink] }, /arguments pipeline are not used/],
    ["a stop that changes the tier", { action: "stop-processor", workspaceName: "ws1", resourceName: "p1", tier: "SP50" }, /arguments tier are not used/],
    ["a modified pipeline writing elsewhere", { action: "modify-processor", workspaceName: "ws1", resourceName: "p1", pipeline: [source, { $merge: { into: { connectionName: "atlas1", db: "other", coll: "x" } } }] }, /database other/],
    ["a modified dead letter queue elsewhere", { action: "modify-processor", workspaceName: "ws1", resourceName: "p1", dlq: { connectionName: "atlas1", db: "admin", coll: "x" } }, /database admin/],
    ["a rename with a slash", { action: "modify-processor", workspaceName: "ws1", resourceName: "p1", newName: "a/b" }, /newName must be/],
    ["a workspace update with nothing new", { action: "update-workspace", workspaceName: "ws1" }, /newTier or newRegion/],
    ["a workspace update naming a resource", { ...updateWorkspace, resourceName: "p1" }, /arguments resourceName are not used/],
    ["an unlisted new tier", { ...updateWorkspace, newTier: "SP100" }, /newTier must be/],
    ["a connection moved to another project", { ...updateConnection, connectionConfig: { ...updateConnection.connectionConfig, clusterGroupId: OTHER_PROJECT } }, /connectionConfig may hold only/],
    ["a connection moved to another cluster", { ...updateConnection, connectionConfig: { ...updateConnection.connectionConfig, clusterName: "other" } }, /not the watched cluster/],
    ["a connection update with new servers", { ...updateConnection, connectionConfig: { bootstrapServers: "x:9092" } }, /connectionConfig may hold only/],
  ])("refuses atlas-streams-manage for %s", (_label, args, reason) => {
    expect(reasonFor("atlas-streams-manage", args)).toMatch(reason);
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ["a private link", { resource: "privatelink", workspaceName: "ws1", resourceName: "x" }, /resource must be processor, connection or workspace/],
    ["a peering", { resource: "peering", workspaceName: "ws1", resourceName: "x" }, /resource must be processor, connection or workspace/],
    ["a processor with no name", { ...teardown, resourceName: undefined }, /resourceName must be/],
    ["no workspace", { ...teardown, workspaceName: undefined }, /workspaceName must be/],
    ["a workspace naming a resource", { resource: "workspace", workspaceName: "ws1", resourceName: "p1" }, /arguments resourceName are not used/],
  ])("refuses atlas-streams-teardown for %s", (_label, args, reason) => {
    expect(reasonFor("atlas-streams-teardown", args)).toMatch(reason);
  });
});

describe("a stream pipeline reads and writes only the watched or a scratch database", () => {
  const window = (inner: object[]) => ({ $tumblingWindow: { interval: { size: 1, unit: "minute" }, pipeline: inner } });
  const lookup = (from: object, pipeline?: object[]) => ({ $lookup: { from, as: "x", localField: "a", foreignField: "b", ...(pipeline ? { pipeline } : {}) } });
  const merge = (into: object, over: object = {}) => ({ $merge: { into, ...over } });
  const into = { connectionName: "atlas1", db: SCRATCH, coll: "totals" };

  it.each<[string, unknown, RegExp]>([
    ["not a list", "[]", /pipeline must be a list/],
    ["no source", [sink], /first stage must be \$source/],
    ["no sink", [source, { $match: {} }], /last stage must be \$merge/],
    ["a second source", [source, source, sink], /\$source/],
    ["a stage as a string", [source, '{"$match":{}}', sink], /one stage/],
    ["two stages in one object", [source, { $match: {}, $emit: {} }, sink], /one stage/],
    ["an emit", [source, { $emit: { connectionName: "atlas1", db: SCRATCH, coll: "x" } }, sink], /\$emit/],
    ["a web call", [source, { $https: { connectionName: "web" } }, sink], /\$https/],
    ["an external function", [source, { $externalFunction: { connectionName: "lambda" } }, sink], /\$externalFunction/],
    ["an Iceberg sink", [source, { $iceberg: {} }, sink], /\$iceberg/],
    ["an out", [source, { $out: { db: "x", coll: "y" } }, sink], /\$out/],
    ["a web call inside a window", [source, window([{ $https: {} }]), sink], /\$https/],
    ["a merge inside a window", [source, window([merge(into)]), sink], /\$merge/],
    ["server JavaScript", [source, { $addFields: { x: { $function: { body: "x", args: [], lang: "js" } } } }, sink], /server-side JavaScript/],
    ["a hidden connection name", [source, { $project: { x: { connectionName: "web" } } }, sink], /connectionName/],
    ["a source with no database", [{ $source: { connectionName: "atlas1" } }, sink], /\$source needs a db/],
    ["a source on another database", [{ $source: { connectionName: "atlas1", db: "admin" } }, sink], /database admin/],
    ["a source of documents", [{ $source: { documents: [] } }, sink], /\$source/],
    ["a source with its own pipeline", [{ $source: { connectionName: "atlas1", db: DB, config: { pipeline: [] } } }, sink], /config\.pipeline/],
    ["a source that first copies everything", [{ $source: { connectionName: "atlas1", db: DB, coll: "orders", initialSync: { enable: true } } }, sink], /initialSync/],
    ["a sink on another database", [source, merge({ ...into, db: "other" })], /database other/],
    ["a sink chosen per message", [source, merge({ ...into, db: "$tenant" })], /fixed name/],
    ["a collection chosen per message", [source, merge({ ...into, coll: "$type" })], /fixed name/],
    ["a computed database", [source, merge({ ...into, db: { $concat: ["a", "b"] } })], /fixed name/],
    ["a sink with a cluster of its own", [source, merge({ ...into, clusterName: "other" })], /into may hold only/],
    ["a sink into a system collection", [source, merge({ ...into, coll: "system.js" })], /system/],
    ["a deleting sink", [source, merge(into, { whenMatched: "delete" })], /whenMatched/],
    ["a computed whenMatched", [source, merge(into, { whenMatched: { $cond: [] } })], /whenMatched/],
    ["a computed whenNotMatched", [source, merge(into, { whenNotMatched: "$x" })], /whenNotMatched/],
    ["a sink with parallel writers", [source, merge(into, { parallelism: 16 })], /\$merge may hold only/],
    ["a processor reading its own output", [source, merge({ connectionName: "atlas1", db: DB, coll: "orders" })], /read its own output/],
    ["a database source writing into itself", [{ $source: { connectionName: "atlas1", db: SCRATCH } }, sink], /read its own output/],
    ["a lookup on another database", [source, lookup({ connectionName: "atlas1", db: "admin", coll: "x" }), sink], /database admin/],
    ["a lookup from a bare collection", [source, lookup("users" as unknown as object), sink], /\$lookup\.from/],
    ["a nested lookup", [source, lookup({ connectionName: "atlas1", db: DB, coll: "x" }, [lookup({ connectionName: "atlas1", db: "admin", coll: "x" })]), sink], /\$lookup/],
    ["a lookup on another database inside a window", [source, window([lookup({ connectionName: "atlas1", db: "admin", coll: "x" })]), sink], /database admin/],
  ])("refuses %s", (_label, pipeline, reason) => {
    expect(reasonFor("atlas-streams-build", { ...processor, pipeline })).toMatch(reason);
  });

  it.each<[string, object]>([
    ["a dead letter queue elsewhere", { connectionName: "atlas1", db: "other", coll: "x" }],
    ["a dead letter queue with another key", { connectionName: "atlas1", db: SCRATCH, coll: "x", cluster: "y" }],
    ["a dead letter queue that is the source", { connectionName: "atlas1", db: DB, coll: "orders" }],
  ])("refuses %s", (_label, dlq) => {
    expect(reasonFor("atlas-streams-build", { ...processor, dlq })).toMatch(/dlq/);
  });

  it("accepts windows, a lookup and a dead letter queue in scope", () => {
    const pipeline = [
      { $source: { connectionName: "atlas1", db: DB, coll: ["orders"], config: { fullDocument: "updateLookup" } } },
      { $addFields: { at: "$wallTime" } },
      window([{ $group: { _id: "$at", n: { $sum: 1 } } }, { $sort: { n: -1 } }]),
      lookup({ connectionName: "atlas1", db: DB, coll: "customers" }, [{ $match: {} }]),
      merge(into, { on: "_id", whenMatched: "replace", whenNotMatched: "insert" }),
    ];
    expect(reasonFor("atlas-streams-build", { ...processor, pipeline, dlq: { connectionName: "atlas1", db: SCRATCH, coll: "dead" } })).toBe("accepted");
  });
});

type Handler = (request: unknown) => Promise<unknown>;
const config: MongoDBotConfig = {
  llm: { provider: "anthropic", model: "test-model" },
  watchedTarget: SCOPE.target,
  inputGuard: { mode: "enforce" },
  diagnostics: { logRuntimeLifecycle: false },
};

async function policy(args: unknown, messages: unknown[], propose?: (input: unknown) => Promise<unknown>) {
  const options = buildMongoDBotAgentOptions({ config, tools: [] });
  const wraps = options.middleware.flatMap((item) => (item.wrapToolCall ? [item.wrapToolCall as (request: unknown, next: Handler) => Promise<unknown>] : []));
  const reached = vi.fn(async () => ({ content: propose ? JSON.stringify(await propose(args)) : "ran", name: PROPOSE_WRITE_TOOL, tool_call_id: "c1" }));
  const invoke = wraps.reduceRight<Handler>((next, wrap) => (request) => wrap(request, next), reached as unknown as Handler);
  const result = (await invoke({ toolCall: { id: "c1", name: PROPOSE_WRITE_TOOL, args }, state: { messages } })) as ToolMessage;
  return { result, reached: reached.mock.calls.length > 0 };
}

const ownerChat = new HumanMessage({ content: "[chat message: end with a reply or unavailable]\nload the sample data", additional_kwargs: { [RUN_MARKER]: { kind: "chat" } } });

describe("only the owner's own chat message can propose one of the nine", () => {
  it.each(NINE)("refuses %s from a watch run", async (tool) => {
    const { reached, result } = await policy({ tool, arguments: {}, expectedEffect: "x" }, [new HumanMessage("Check the cluster.")]);
    expect(reached).toBe(false);
    expect(String(result.content)).toMatch(new RegExp(`only .* can ask for ${tool}`));
  });

  it.each(NINE)("lets the owner's chat propose %s", async (tool) => {
    expect((await policy({ tool, arguments: {}, expectedEffect: "x" }, [ownerChat])).reached).toBe(true);
  });
});

describe("only the owner's own chat message can propose what removes or moves data", () => {
  const NAMED = ["drop-collection", "drop-database", "delete-many", "update-many", "rename-collection"];
  const watch = [new HumanMessage("Check the cluster.")];

  it.each(NAMED)("refuses %s from a watch run, and lets the owner's chat propose it", async (tool) => {
    const { reached, result } = await policy({ tool, arguments: {}, expectedEffect: "x" }, watch);
    expect(reached).toBe(false);
    expect(String(result.content)).toMatch(new RegExp(`only .* can ask for ${tool}`));
    expect((await policy({ tool, arguments: {}, expectedEffect: "x" }, [ownerChat])).reached).toBe(true);
  });

  it.each([
    ["drop-database", 'drop database "<database>"'],
    ["drop-collection", 'drop collection "<database>"."<collection>"'],
    ["delete-many", 'delete documents in "<database>"."<collection>"'],
    ["update-many", 'update documents in "<database>"."<collection>"'],
    ["rename-collection", 'rename collection "<database>"."<collection>" to "<database>"."<newName>"'],
    ["atlas-pause-resume-cluster", '<action> cluster "<clusterName>"'],
    ["atlas-upgrade-cluster", 'upgrade cluster "<clusterName>" to <targetTier>'],
  ])("tells the agent the whole message the owner has to send for %s", async (tool, line) => {
    const said = String((await policy({ tool, arguments: {}, expectedEffect: "x" }, watch)).result.content);
    expect(said).toContain(`own chat message is nothing but: ${line}`);
    const why = tool.startsWith("atlas-") ? "spends money or changes the cluster" : tool === "update-many" ? "changes data" : "removes or moves data";
    expect(said).toContain("because it " + why);
  });

  it.each(["create-index", "drop-index"])("leaves %s to a watch run, for the runner to judge", async (tool) => {
    const target = { database: DB, collection: "orders" };
    const before = [
      ...watch,
      new AIMessage({ content: "", tool_calls: [{ name: "mongodb__collection_indexes", id: "i", args: target }] }),
      new ToolMessage({ tool_call_id: "i", content: JSON.stringify({ structuredContent: { classicIndexes: [{ name: "_id_", key: { _id: 1 } }] } }) }),
    ];
    const args = { ...target, definition: [{ type: "classic", keys: { a: 1 } }] };
    expect((await policy({ tool, arguments: JSON.stringify(args), expectedEffect: "x" }, before)).reached).toBe(true);
  });
});

function register() {
  const proposals: Record<string, unknown>[] = [];
  const store: WriteProposalStore = {
    async insertProposal(doc) {
      proposals.push(structuredClone(doc));
    },
    async insertAudit() {},
    async counts() {
      return { open: 0, day: 0 };
    },
    async chatPageServed() {
      return true;
    },
  };
  let run: ((input?: unknown) => Promise<string>) | undefined;
  let description = "";
  registerWriteProposalTool(
    {
      tool: (options: Record<string, unknown> = {}) => <F extends (...input: never[]) => unknown>(fn: F): F => {
        run = fn as never;
        description = options["description"] as string;
        return fn;
      },
    },
    { target: SCOPE.target, scratchDatabases: [SCRATCH], openStore: () => store, env: { MONGODB_URI: "mongodb://x", MONGODB_DATABASE: "mongodbot" } },
  );
  // The model writes the arguments as JSON text; the helper does the same.
  const asText = (input: unknown) => {
    const given = input as { arguments?: unknown };
    return typeof given.arguments === "object" ? { ...given, arguments: JSON.stringify(given.arguments) } : input;
  };
  return { proposals, description, propose: async (input: unknown) => JSON.parse(await run!(asText(input))) as Record<string, unknown> };
}

describe("the proposal answer names the switch and the cost", () => {
  it.each<[string, Record<string, unknown>, string, RegExp]>([
    ["atlas-create-cluster", cluster, "_gatedWrites.clusters", /billed for every hour/],
    ["atlas-create-free-cluster", free, "_gatedWrites.clusters", /free/],
    ["atlas-load-sample-dataset", {}, "_gatedWrites.sampleData", /storage/],
    ["atlas-create-project", project, "_gatedWrites.projects", /Organization Project Creator/],
    ["atlas-streams-build", processor, "_gatedWrites.streams", /per hour for each running processor/],
    ["atlas-streams-manage", start, "_gatedWrites.streams", /per hour for each running processor/],
    ["atlas-streams-teardown", teardown, "_gatedWrites.streams", /per hour for each running processor/],
  ])("for %s", async (tool, args, setting, cost) => {
    const ctx = register();
    const reply = await ctx.propose({ tool, arguments: args, expectedEffect: "x" });
    expect(reply).toMatchObject({ ok: true, status: "proposed" });
    const message = String(reply["message"]);
    expect(message).toContain("off unless");
    expect(message).toContain(setting);
    expect(message).toMatch(cost);
    expect(ctx.proposals).toHaveLength(1);
  });

  it("says nothing of a switch for an ordinary write", async () => {
    const reply = await register().propose({ tool: "create-index", arguments: { database: DB, collection: "c", definition: [] }, expectedEffect: "x" });
    expect(String(reply["message"])).not.toContain("_gatedWrites");
  });

  it("no longer tells the model these are made in Atlas", () => {
    expect(register().description).not.toContain("are made in Atlas");
  });

  it("hides a refused connection's secrets", async () => {
    const ctx = register();
    const reply = await ctx.propose({ tool: "atlas-streams-build", arguments: { ...connection, connectionConfig: { authentication: { password: "hunter2" } } }, expectedEffect: "x" });
    expect(reply).toMatchObject({ status: "refused" });
    expect(JSON.stringify(reply)).not.toContain("hunter2");
    expect(ctx.proposals).toEqual([]);
  });
});

it("stores only verifiably different ordered classic indexes through the proposal policy", async () => {
  const ctx = register();
  const target = { database: DB, collection: "orders" };
  const before = [
    ownerChat,
    new AIMessage({ content: "", tool_calls: [{ name: "mongodb__collection_indexes", id: "list", args: target }] }),
    new ToolMessage({ tool_call_id: "list", content: JSON.stringify({ structuredContent: { classicIndexes: [{ name: "customer_time", key: { customer: 1, time: -1 } }] } }) }),
  ];
  const create = (keys: unknown, messages: unknown[] = before) =>
    policy({ tool: "create-index", arguments: JSON.stringify({ ...target, definition: [{ type: "classic", keys }] }), expectedEffect: "Support the lookup" }, messages, ctx.propose);
  expect((await create({ customer: 1, time: -1 })).result.content).toContain("customer_time");
  expect((await create({ time: -1 }, [ownerChat])).result.content).toContain("could not verify");
  expect((await create({ "2": 1, "1": -1 })).result.content).toContain("numeric");
  await create({});
  expect(ctx.proposals).toHaveLength(0);
  await create({ time: -1, customer: 1 });
  await create({ customer: 1, time: 1 });
  expect(ctx.proposals).toHaveLength(2);
});
