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

// Adapted from mongodb/agents at 9a5ed12 (Apache-2.0):
// packages/atlas-agents-core/src/clusterAllowlist.test.ts and
// databaseAllowlist.test.ts (the `call` and `run` helpers and the
// fixture-table style).

import {
  AIMessage,
  FakeToolCallingModel,
  HumanMessage,
  ToolMessage,
  createAgent,
  tool,
} from "langchain";
import type { BaseMessage } from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { RUN_MARKER, prepareMongoDBotInput } from "./chatRun.js";
import { enveloped, evidenceFromMessages } from "./evidenceLedger.js";
import { findOperationViolation } from "./operationPolicy.js";
import {
  buildMongoDBotAgentOptions,
  type CoverageGap,
  type MongoDBotConfig,
} from "./index.js";
import { dataAccessFor } from "./watchedTarget.js";

const PROJECT = "64a1f3c2e8b94d0012c7a5e1";
const OTHER_PROJECT = "66e7b4a1c5d38f2290a1b7c4";
const CLUSTER = "watched-cluster";
const DB = "shop";

const config: MongoDBotConfig = {
  llm: { provider: "anthropic", model: "test-model" },
  watchedTarget: { projectId: PROJECT, clusterName: CLUSTER, databaseName: DB },
  inputGuard: { mode: "enforce" },
  diagnostics: { logRuntimeLifecycle: false },
};

const unconfigured: MongoDBotConfig = {
  ...config,
  watchedTarget: { projectId: "", clusterName: "", databaseName: "" },
};

type Call = { name: string; args: unknown };

/**
 * Sends one tool call through the middleware chain the agent is built with.
 * The handler stands for the MCP tool: it fails the test if it is ever called.
 */
async function run(
  call: Call,
  agentConfig: MongoDBotConfig = config,
  chain: "main" | "subagent" = "main",
  messages: BaseMessage[] = [],
) {
  const gaps: CoverageGap[] = [];
  const options = buildMongoDBotAgentOptions({
    config: agentConfig,
    tools: [],
    onCoverageGap: (gap) => gaps.push(gap),
  });
  const middleware = chain === "main" ? options.middleware : options.subagents[0]!.middleware;
  const mcpTool = vi.fn(async () => {
    throw new Error(`${call.name} reached the MCP tool`);
  });
  const reply = new ToolMessage({
    content: "ran",
    name: call.name,
    tool_call_id: "call-1",
  });
  const allowedTool = vi.fn(async () => reply);
  type Handler = (request: unknown) => Promise<unknown>;
  const wraps = middleware.flatMap((item) =>
    item.wrapToolCall
      ? [item.wrapToolCall as (request: unknown, next: Handler) => Promise<unknown>]
      : [],
  );
  const invoke = (handler: Handler): Handler =>
    wraps.reduceRight<Handler>(
      (next, wrap) => (request) => wrap(request, next),
      handler,
    );
  const request = { toolCall: { id: "call-1", ...call }, state: { messages } };
  return { request, gaps, invoke, mcpTool, allowedTool, reply };
}

async function accepted(call: Call, agentConfig?: MongoDBotConfig, messages?: BaseMessage[]) {
  const { request, invoke, allowedTool } = await run(call, agentConfig, "main", messages);
  await invoke(allowedTool)(request);
  return allowedTool.mock.calls.length === 1;
}

async function denied(call: Call, agentConfig?: MongoDBotConfig, messages?: BaseMessage[]) {
  const { request, gaps, invoke, mcpTool } = await run(call, agentConfig, "main", messages);
  const result = await invoke(mcpTool)(request);
  expect(mcpTool).not.toHaveBeenCalled();
  return { result: result as ToolMessage, gaps };
}

const aggregate = (pipeline: unknown, extra: object = {}) => ({
  name: "mongodb__aggregate",
  args: { database: DB, collection: "orders", pipeline, responseBytesLimit: 65536, ...extra },
});

const explain = (method: unknown, extra: object = {}) => ({
  name: "mongodb__explain",
  args: { database: DB, collection: "orders", method, ...extra },
});

const onTarget = { projectId: PROJECT, clusterName: CLUSTER };

const CONNECTION = "7bc2b1c3-6201-4f9d-af4e-f00470c4f2ab";
const ask = new HumanMessage("check the watched cluster");
// The shape the Atlas-managed MCP server returns.
const connectResult = (connectionId: string, status: "success" | "error" = "success") =>
  new ToolMessage({
    content: JSON.stringify({
      content: [{ type: "text", text: `Successfully connected to cluster "${CLUSTER}". Your connectionId is "${connectionId}".` }],
      isError: status === "error",
      structuredContent: { clusterId: "aaaaaaaaaaaaaaaaaaaaaaaa", connectionId },
    }),
    name: "mongodb__remote_atlas_connect",
    tool_call_id: "call-0",
    status,
  });

describe("accepted operations", () => {
  it.each([
    ["$collStats then shaping stages", aggregate([
      { $collStats: { storageStats: {} } },
      { $match: { ns: "shop.orders" } },
      { $project: { storageStats: 1 } },
      { $group: { _id: null, size: { $sum: "$storageStats.size" } } },
      { $sort: { size: -1 } },
      { $limit: 5 },
      { $count: "n" },
    ])],
    ["$indexStats", aggregate([{ $indexStats: {} }, { $sort: { "accesses.ops": 1 } }])],
    ["$listCatalog", aggregate([{ $listCatalog: {} }, { $match: { name: "orders" } }])],
    ["$planCacheStats with a bounded projection", aggregate([{ $planCacheStats: {} }, { $project: { planCacheShapeHash: 1, isActive: 1, works: 1 } }, { $limit: 10 }])],
    ["a stringified pipeline", aggregate(JSON.stringify([{ $indexStats: {} }, { $limit: 1 }]))],
    ["an observation stage alone", aggregate([{ $collStats: { count: {} } }])],
  ])("runs aggregate with %s", async (_label, call) => {
    expect(await accepted(call)).toBe(true);
  });

  it.each([
    ["the default verbosity", explain([{ name: "aggregate", arguments: { pipeline: [{ $match: { status: "open" } }] } }])],
    ["queryPlanner", explain([{ name: "find", arguments: { filter: { status: "open" }, limit: 5 } }], { verbosity: "queryPlanner" })],
    ["a count", explain([{ name: "count", arguments: { query: { status: "open" } } }], { verbosity: "queryPlanner" })],
    ["a stringified method", explain(JSON.stringify([{ name: "find", arguments: { filter: {} } }]))],
  ])("runs explain with %s", async (_label, call) => {
    expect(await accepted(call)).toBe(true);
  });

  it.each([
    ["mongodb__collection_schema", { database: DB, collection: "orders", sampleSize: 20 }],
    ["mongodb__collection_indexes", { database: DB, collection: "orders" }],
    ["mongodb__collection_storage_size", { database: DB, collection: "orders" }],
    ["mongodb__db_stats", { database: DB }],
    ["mongodb__list_collections", { database: DB }],
    ["mongodb__list_databases", {}],
    ["mongodb__remote_atlas_connect", onTarget],
    ["mongodb__atlas_inspect_cluster", onTarget],
    ["mongodb__atlas_get_performance_advisor", { ...onTarget, operations: ["slowQueryLogs"], namespaces: [`${DB}.orders`] }],
    ["mongodb__atlas_get_performance_advisor", { ...onTarget, operations: '["slowQueryLogs"]', namespaces: JSON.stringify([`${DB}.orders`]), since: "2026-11-01T00:00:00Z" }],
    // All four advisor operations are read-only Atlas advice for the watched cluster.
    ["mongodb__atlas_get_performance_advisor", { ...onTarget, operations: ["suggestedIndexes"] }],
    ["mongodb__atlas_get_performance_advisor", { ...onTarget, operations: ["dropIndexSuggestions", "schemaSuggestions"] }],
    ["mongodb__atlas_get_performance_advisor", { ...onTarget, operations: ["suggestedIndexes", "dropIndexSuggestions", "slowQueryLogs", "schemaSuggestions"], namespaces: [`${DB}.orders`] }],
    ["mongodb__atlas_get_performance_advisor", { ...onTarget, namespaces: [`${DB}.orders`] }],
    ["mongodb__atlas_list_clusters", { projectId: PROJECT }],
    ["mongodb__atlas_get_regions", {}],
    ["mongodb__atlas_get_regions", { provider: "AWS" }],
    ["mongodb__atlas_list_alerts", { projectId: PROJECT, status: "OPEN" }],
    ["search_knowledge", { query: "compound index order" }],
    ["list_knowledge_sources", {}],
  ])("runs %s on the watched target", async (name, args) => {
    expect(await accepted({ name, args })).toBe(true);
  });
});

// On the Atlas-managed MCP server a database tool reads through the connection
// remote-atlas-connect opened, named by its connectionId; without it a read
// fails as "connectionId ... not in the registry".
describe("database tools carry the remote-atlas-connect connectionId", () => {
  it.each([
    ["mongodb__list_collections", { database: DB }],
    ["mongodb__db_stats", { database: DB }],
    ["mongodb__collection_indexes", { database: DB, collection: "orders" }],
    ["mongodb__collection_schema", { database: DB, collection: "orders", sampleSize: 20 }],
    ["mongodb__collection_storage_size", { database: DB, collection: "orders" }],
    ["mongodb__list_databases", {}],
    ["mongodb__aggregate", { database: DB, collection: "orders", pipeline: [{ $indexStats: {} }], responseBytesLimit: 1000 }],
    ["mongodb__explain", { database: DB, collection: "orders", method: [{ name: "find", arguments: { filter: {} } }] }],
  ])("runs %s with the connectionId this run's connect returned", async (name, args) => {
    expect(
      await accepted({ name, args: { ...args, connectionId: CONNECTION } }, undefined, [ask, connectResult(CONNECTION)]),
    ).toBe(true);
  });

  it("still refuses another database when a connectionId is given", async () => {
    const { result } = await denied(
      { name: "mongodb__db_stats", args: { database: "other", connectionId: CONNECTION } },
      undefined,
      [ask, connectResult(CONNECTION)],
    );
    expect(result.content).toEqual(expect.stringContaining("not the watched database"));
  });

  // core's cluster guard lets database tools through because
  // their connection came from remote_atlas_connect, which it holds to the
  // watched cluster. A connectionId the run did not open could name another one.
  it.each([
    ["no connect in this run", [ask]],
    ["a connect in an earlier turn", [new HumanMessage("earlier"), connectResult(CONNECTION), ask]],
    ["a failed connect", [ask, connectResult(CONNECTION, "error")]],
    ["the id only inside another tool's result", [ask, new ToolMessage({
      content: JSON.stringify({ structuredContent: { connectionId: CONNECTION } }),
      name: "mongodb__list_collections",
      tool_call_id: "call-0",
    })]],
    ["a different id from this run's connect", [ask, connectResult("another-connection")]],
  ])("refuses a connectionId after %s", async (_name, messages) => {
    const { result } = await denied(
      { name: "mongodb__list_databases", args: { connectionId: CONNECTION } },
      undefined,
      messages as BaseMessage[],
    );
    expect(result.content).toEqual(expect.stringContaining("mongodb__remote_atlas_connect"));
  });
});

const ownerChat = new HumanMessage({
  content: "why is the orders search slow?",
  additional_kwargs: { [RUN_MARKER]: { kind: "chat" } },
});
// A watch run, a forwarded message and a message through a bot carry no chat marker.
const unmarked = new HumanMessage("[scheduled watch run: end with a finding or unavailable]\ncheck the cluster");

let history = 0;
const ran = (call: Call, status: "success" | "error" = "success") => {
  const id = `earlier-${++history}`;
  return [
    new AIMessage({ content: "", tool_calls: [{ id, name: call.name, args: call.args as Record<string, unknown> }] }),
    new ToolMessage({ content: "ran", name: call.name, tool_call_id: id, status }),
  ];
};
const asking = (...calls: { id: string; call: Call }[]) =>
  new AIMessage({ content: "", tool_calls: calls.map(({ id, call }) => ({ id, name: call.name, args: call.args as Record<string, unknown> })) });
const now = (call: Call) => asking({ id: "call-1", call });
const inOwnerChat = (call: Call, ...before: BaseMessage[]) => [ownerChat, ...before, now(call)];

// The shape a tool result of the Atlas-managed MCP server has inside the ledger's envelope.
const answeredWith = (call: Call, structuredContent: object, status: "success" | "error" = "success") => {
  const id = `earlier-${++history}`;
  const body = JSON.stringify({ content: [{ type: "text", text: "read" }], isError: status === "error", structuredContent });
  return [
    new AIMessage({ content: "", tool_calls: [{ id, name: call.name, args: call.args as Record<string, unknown> }] }),
    new ToolMessage({ content: enveloped(new ToolMessage({ content: body, name: call.name, tool_call_id: id, status })) as string, name: call.name, tool_call_id: id, status }),
  ];
};
const countOf = (collection = "orders", extra: object = {}) => ({ name: "mongodb__count", args: { database: DB, collection, ...extra } });
const counted = (count: number, collection = "orders", extra: object = {}) => answeredWith(countOf(collection, extra), { count });
const stored = (size: number, units: string, collection = "orders") =>
  answeredWith({ name: "mongodb__collection_storage_size", args: { database: DB, collection } }, { size, units });
const indexesOf = (collection = "orders") => ({ name: "mongodb__collection_indexes", args: { database: DB, collection } });
const listing = (classicIndexes: object[], collection = "orders") => answeredWith(indexesOf(collection), { classicIndexes, searchIndexes: [] });
const indexed = (collection = "orders") => listing([{ name: "_id_", key: { _id: 1 } }], collection);
const small = () => [...counted(100_000), ...indexed()];
const metadataCountCall = (collection = "orders", pipeline: unknown = [{ $collStats: { count: {} } }]) => ({
  name: "mongodb__aggregate",
  args: { database: DB, collection, pipeline, responseBytesLimit: 65536 },
});
// $collStats with count: "The count is based on the collection's metadata"; one document, or one per shard.
const metadataCounted = (counts: number[], collection = "orders", pipeline?: unknown, extra: object = {}) =>
  answeredWith(metadataCountCall(collection, pipeline), {
    documents: counts.map((count, index) => ({ ns: `${DB}.${collection}`, host: `h${index}`, count })),
    count: counts.length,
    appliedLimits: [],
    ...extra,
  });

const findMethod = (args: object = { filter: { status: "open" }, sort: { total: -1, at: 1 } }) => [{ name: "find", arguments: args }];
const plan = (method: unknown = findMethod(), extra: object = {}) => explain(method, extra);
const measured = (method: unknown = findMethod(), extra: object = {}) => explain(method, { verbosity: "executionStats", ...extra });

describe("explain at executionStats runs the query, so it is bounded", () => {
  const countMethod = [{ name: "count", arguments: { query: { status: "open" } } }];
  const pipelineMethod = [{ name: "aggregate", arguments: { pipeline: [{ $match: { status: "open" } }, { $group: { _id: "$region", n: { $sum: 1 } } }] } }];

  it.each([
    ["a find after the same plan at the default verbosity", measured(), plan()],
    ["a find after the same plan at queryPlanner", measured(), plan(findMethod(), { verbosity: "queryPlanner" })],
    ["a count after the same plan", measured(countMethod), plan(countMethod)],
    ["an aggregate after the same plan", measured(pipelineMethod), plan(pipelineMethod)],
    ["the same arguments listed in another order", measured([{ name: "find", arguments: { sort: { total: -1, at: 1 }, filter: { status: "open" } } }]), plan()],
    ["the same method given as a string", measured(JSON.stringify(findMethod())), plan()],
  ])("runs %s in the owner's chat", async (_label, call, planned) => {
    expect(await accepted(call, config, inOwnerChat(call, ...small(), ...ran(planned)))).toBe(true);
  });

  it.each([
    ["no plan in this run", []],
    ["a plan for another filter", ran(plan(findMethod({ filter: { status: "closed" }, sort: { total: -1, at: 1 } })))],
    ["a plan whose sort keys are in another order", ran(plan(findMethod({ filter: { status: "open" }, sort: { at: 1, total: -1 } })))],
    ["a plan without one of the arguments", ran(plan(findMethod({ filter: { status: "open" } })))],
    ["a plan for another collection", ran({ name: "mongodb__explain", args: { database: DB, collection: "users", method: findMethod() } })],
    ["a plan that failed", ran(plan(), "error")],
    ["only an earlier executionStats run", ran(measured())],
    ["a plan in an earlier turn", [...ran(plan()), ownerChat]],
  ])("refuses it after %s", async (_label, before) => {
    const call = measured();
    const { result } = await denied(call, config, inOwnerChat(call, ...(before as BaseMessage[])));
    expect(result.content).toEqual(expect.stringContaining("run the same explain at queryPlanner first"));
  });

  it("refuses it when the plan is asked for in the same step and has not answered yet", async () => {
    const call = measured();
    const { result } = await denied(call, config, [ownerChat, asking({ id: "p", call: plan() }, { id: "call-1", call })]);
    expect(result.content).toEqual(expect.stringContaining("run the same explain at queryPlanner first"));
  });

  it.each([
    ["a watch run, a forwarded message or a message through a bot", "main", unmarked],
    ["the helper subagent", "subagent", new HumanMessage("explain the slow orders search")],
  ] as const)("keeps %s at queryPlanner", async (_label, chain, opener) => {
    const call = measured();
    const planned = await run(plan(), config, chain, [opener, now(plan())]);
    await planned.invoke(planned.allowedTool)(planned.request);
    expect(planned.allowedTool).toHaveBeenCalledTimes(1);

    const { request, invoke, mcpTool } = await run(call, config, chain, [opener, ...ran(plan()), now(call)]);
    const result = (await invoke(mcpTool)(request)) as ToolMessage;
    expect(mcpTool).not.toHaveBeenCalled();
    expect(result.content).toEqual(expect.stringContaining("own chat"));
  });

  it.each(["allPlansExecution", "queryPlannerExtended"])("refuses %s in the owner's chat too", async (verbosity) => {
    const call = explain(findMethod(), { verbosity });
    const { result } = await denied(call, config, inOwnerChat(call, ...ran(plan())));
    expect(result.content).toEqual(expect.stringContaining("queryPlanner or executionStats"));
  });

  it("runs the third measurement of a run and refuses the fourth", async () => {
    const call = measured();
    const two = [...small(), ...ran(plan()), ...ran(measured()), ...ran(measured(), "error")];
    expect(await accepted(call, config, inOwnerChat(call, ...two))).toBe(true);
    const { result } = await denied(call, config, inOwnerChat(call, ...two, ...ran(measured())));
    expect(result.content).toEqual(expect.stringContaining("3 executionStats explains in a run"));
  });

  it("counts the measurements asked for in one step", async () => {
    const call = measured();
    const batch = (count: number) => [
      ownerChat,
      ...small(),
      ...ran(plan()),
      asking(...Array.from({ length: count }, (_, index) => ({ id: `b${index}`, call: measured() })), { id: "call-1", call }),
    ];
    expect(await accepted(call, config, batch(2))).toBe(true);
    const { result } = await denied(call, config, batch(3));
    expect(result.content).toEqual(expect.stringContaining("3 executionStats explains in a run"));
  });

  it("counts neither a measurement refused for want of a plan nor one from an earlier turn", async () => {
    const call = measured();
    const refused = [...ran(measured(), "error"), ...ran(measured(), "error"), ...ran(measured(), "error")];
    expect(await accepted(call, config, inOwnerChat(call, ...small(), ...refused, ...ran(plan())))).toBe(true);
    const earlier = [ownerChat, ...small(), ...ran(plan()), ...ran(measured()), ...ran(measured()), ...ran(measured())];
    expect(await accepted(call, config, [...earlier, ...inOwnerChat(call, ...small(), ...ran(plan()))])).toBe(true);
  });

  it("refuses to measure a pipeline holding a stage that data pipelines may not use", async () => {
    const method = [{ name: "aggregate", arguments: { pipeline: [{ $match: {} }, { $facet: { all: [] } }] } }];
    const call = measured(method);
    const { result } = await denied(call, config, inOwnerChat(call, ...ran(plan(method))));
    expect(result.content).toEqual(expect.stringContaining("$facet"));
  });

  const lookupMethod = [{ name: "aggregate", arguments: { pipeline: [{ $lookup: { from: "users", as: "u", pipeline: [{ $unionWith: "archive" }, { $unionWith: { coll: "old" } }] } }] } }];
  const unsized = (collection: string) => `call mongodb__aggregate with database "${DB}", collection "${collection}", pipeline [{"$collStats":{"count":{}}}]`;
  const unlisted = (collection: string) => `call mongodb__collection_indexes with database "${DB}", collection "${collection}"`;
  const tooLarge = `does not show ${DB}.orders holds at most 100,000 documents`;

  it.each([
    ["no size read in this run", [], unsized("orders")],
    ["a filtered count", counted(3, "orders", { query: { status: "open" } }), unsized("orders")],
    ["a count of another collection", counted(3, "users"), unsized("orders")],
    ["a count of another database", answeredWith({ name: "mongodb__count", args: { database: "mongodbot_scratch", collection: "orders" } }, { count: 3 }), unsized("orders")],
    ["a failed count", answeredWith(countOf(), { count: 3 }, "error"), unsized("orders")],
    ["a count in an earlier turn", [...counted(3), ownerChat], unsized("orders")],
    ["a count of 100,001 documents", counted(100_001), tooLarge],
    ["a storage size that could hold more", stored(489, "KB"), tooLarge],
    ["a storage size of an unknown unit", stored(1, "TB"), tooLarge],
  ])("refuses a listed standard collection after %s, and never asks for a count", async (_label, size, message) => {
    const call = measured();
    const { result } = await denied(call, config, inOwnerChat(call, ...(size as BaseMessage[]), ...indexed(), ...ran(plan())));
    expect(result.content).toEqual(expect.stringContaining(message));
    expect(result.content).not.toEqual(expect.stringContaining("mongodb__count"));
  });

  // A count with no query scans, and on a view runs the view's pipeline.
  it.each([
    ["nothing read about the collection", [], unlisted("orders")],
    ["only its storage size", stored(100, "bytes"), unlisted("orders")],
    ["a view's index list that could not be read, and no size", answeredWith(indexesOf(), {}, "error"), `the index list of ${DB}.orders could not be read`],
    ["a time series collection's index list, and no size", listing([{ name: "meta_1_at_1", key: { meta: 1, at: 1 } }]), `${DB}.orders lists no _id_ index`],
  ])("settles the collection's type first after %s", async (_label, read, message) => {
    const call = measured();
    const { result } = await denied(call, config, inOwnerChat(call, ...(read as BaseMessage[]), ...ran(plan())));
    expect(result.content).toEqual(expect.stringContaining(message));
    expect(result.content).not.toEqual(expect.stringContaining("mongodb__count"));
    expect(result.content).not.toEqual(expect.stringContaining("mongodb__collection_storage_size"));
  });

  it.each([
    ["a count of 100,000 documents", counted(100_000)],
    ["a count of an empty collection with an empty query", counted(0, "orders", { query: {} })],
    ["a storage size too small to hold more", stored(488.28125, "KB")],
    ["a storage size in bytes", stored(500_000, "bytes")],
  ])("runs it after %s", async (_label, size) => {
    const call = measured();
    expect(await accepted(call, config, inOwnerChat(call, ...size, ...indexed(), ...ran(plan())))).toBe(true);
  });

  // "MongoDB does not create an index on the `_id` field when you create a time series collection"; a standard view
  // cannot "get a list of general indexes". A view's count says nothing of what it scans, and a time series
  // collection's size is that of compressed buckets.
  it.each([
    ["no index list read in this run", [], `call mongodb__collection_indexes with database "${DB}", collection "orders"`],
    ["the index list of another collection", indexed("users"), `call mongodb__collection_indexes with database "${DB}", collection "orders"`],
    ["the index list of an earlier turn", [...indexed(), ownerChat, ...counted(5)], `call mongodb__collection_indexes`],
    ["a time series collection's indexes", listing([{ name: "meta_1_at_1", key: { meta: 1, at: 1 } }]), `${DB}.orders lists no _id_ index`],
    ["a time series collection someone indexed on _id", listing([{ name: "_id_1", key: { _id: 1 } }]), `${DB}.orders lists no _id_ index`],
    ["a view, whose index list cannot be read", answeredWith(indexesOf(), {}, "error"), `the index list of ${DB}.orders could not be read, as a view's cannot`],
  ])("refuses to measure after a size within the bound and %s", async (_label, read, message) => {
    const call = measured();
    const { result } = await denied(call, config, inOwnerChat(call, ...counted(5), ...(read as BaseMessage[]), ...ran(plan())));
    expect(result.content).toEqual(expect.stringContaining(message));
  });

  it("refuses it when the count is asked for in the same step and has not answered yet", async () => {
    const call = measured();
    const { result } = await denied(call, config, [ownerChat, ...indexed(), ...ran(plan()), asking({ id: "n", call: countOf() }, { id: "call-1", call })]);
    expect(result.content).toEqual(expect.stringContaining(unsized("orders")));
  });

  it.each(["users", "archive", "old"])("needs the size of every collection a pipeline reads, %s included", async (missing) => {
    const call = measured(lookupMethod);
    const sizes = ["orders", "users", "archive", "old"].filter((name) => name !== missing).flatMap((name) => [...counted(5, name), ...indexed(name)]);
    const { result } = await denied(call, config, inOwnerChat(call, ...sizes, ...ran(plan(lookupMethod))));
    expect(result.content).toEqual(expect.stringContaining(unlisted(missing)));
    const listed = await denied(call, config, inOwnerChat(call, ...sizes, ...indexed(missing), ...ran(plan(lookupMethod))));
    expect(listed.result.content).toEqual(expect.stringContaining(unsized(missing)));
    expect(await accepted(call, config, inOwnerChat(call, ...sizes, ...counted(5, missing), ...indexed(missing), ...ran(plan(lookupMethod))))).toBe(true);
  });

  it.each([
    ["a metadata count of 100,000 documents, whatever its size in bytes", [...stored(3, "GB"), ...metadataCounted([100_000])]],
    ["a metadata count over two shards that adds up within the bound", metadataCounted([60_000, 40_000])],
    ["a metadata count alone", metadataCounted([0])],
  ])("runs it after %s", async (_label, size) => {
    const call = measured();
    expect(await accepted(call, config, inOwnerChat(call, ...size, ...indexed(), ...ran(plan())))).toBe(true);
  });

  it.each([
    ["a metadata count of 100,001 documents", metadataCounted([100_001]), tooLarge],
    ["two shards that add up past the bound", metadataCounted([60_000, 40_001]), tooLarge],
    ["a pipeline that writes its own count", metadataCounted([1], "orders", [{ $collStats: { count: {} } }, { $project: { ns: 1, count: { $literal: 1 } } }]), unsized("orders")],
    ["a pipeline without the count option", metadataCounted([1], "orders", [{ $collStats: { storageStats: {} } }]), unsized("orders")],
    ["a count of another collection", metadataCounted([1], "users"), unsized("orders")],
    ["a result the server cut", metadataCounted([1], "orders", undefined, { appliedLimits: ["tool.responseBytesLimit"] }), unsized("orders")],
    ["a result missing a shard's document", metadataCounted([1], "orders", undefined, { count: 2 }), unsized("orders")],
    ["a result with no documents", metadataCounted([]), unsized("orders")],
    ["a count past 32 bits, as the server writes it", metadataCounted([{ $numberLong: "3000000000" } as unknown as number]), tooLarge],
  ])("refuses it after %s", async (_label, size, message) => {
    const call = measured();
    const { result } = await denied(call, config, inOwnerChat(call, ...(size as BaseMessage[]), ...indexed(), ...ran(plan())));
    expect(result.content).toEqual(expect.stringContaining(message));
  });

  it("suggests the metadata count when only the storage size is above the bound", async () => {
    const call = measured();
    const { result } = await denied(call, config, inOwnerChat(call, ...stored(3, "GB"), ...indexed(), ...ran(plan())));

    expect(result.content).toEqual(expect.stringContaining(unsized("orders")));
    expect(result.content).not.toEqual(expect.stringContaining("mongodb__count"));
  });

  it("suggests no further read once a count is above the bound", async () => {
    const call = measured();
    const { result } = await denied(call, config, inOwnerChat(call, ...metadataCounted([5_000_000]), ...indexed(), ...ran(plan())));

    expect(result.content).toEqual(expect.stringContaining("Answer from the queryPlanner explain"));
    expect(result.content).not.toEqual(expect.stringContaining("mongodb__aggregate"));
  });

  it("measures after a metadata count that went through the agent's own middleware", async () => {
    const reached: string[] = [];
    const server = (name: string, structuredContent: object) =>
      tool(async () => (reached.push(name), JSON.stringify({ content: [{ type: "text", text: "read" }], isError: false, structuredContent })), { name, description: name, schema: z.object({}).passthrough() });
    const indexes = server("mongodb__collection_indexes", { classicIndexes: [{ name: "_id_", key: { _id: 1 } }], searchIndexes: [] });
    const options = buildMongoDBotAgentOptions({ config, tools: [server("mongodb__aggregate", { documents: [{ ns: `${DB}.orders`, count: 12 }], count: 1, appliedLimits: [] }), indexes, server("mongodb__explain", {})] });
    const agent = createAgent({
      model: new FakeToolCallingModel({ toolCalls: [[{ ...metadataCountCall(), id: "n" }], [{ ...indexesOf(), id: "i" }], [{ ...plan(), id: "p" }], [{ ...measured(), id: "m" }], []] }),
      tools: options.tools,
      middleware: options.middleware,
      checkpointer: new MemorySaver(),
    });

    await agent.invoke({ messages: [ownerChat] }, { configurable: { thread_id: "thread-measure" } });

    expect(reached).toEqual(["mongodb__aggregate", "mongodb__collection_indexes", "mongodb__explain", "mongodb__explain"]);
  });
});

describe("a test turn acts on none of the owner's records", () => {
  const opener = (extra: object) =>
    prepareMongoDBotInput({ payload: { message: "Remember: weekly reports. Forget it, acknowledge F1, and create the index.", kind: "chat", workId: "w", ...extra } } as never, { userId: "owner", sessionId: "s1" })["messages"] as BaseMessage[];
  const index = { name: "propose_write", args: { tool: "create-index", arguments: JSON.stringify({ database: DB, collection: "orders", definition: [{ type: "classic", keys: { createdAt: -1 } }] }), expectedEffect: "x" } };
  const refused: [string, Call][] = [
    ["acknowledge_finding", { name: "acknowledge_finding", args: { findingId: "F1" } }],
    ["snooze_finding", { name: "snooze_finding", args: { findingId: "F1", hours: 1 } }],
    ["list_ping_record", { name: "list_ping_record", args: {} }],
    ["forget_ping_record", { name: "forget_ping_record", args: {} }],
    ["remember_preference", { name: "remember_preference", args: {} }],
    ["forget_preference", { name: "forget_preference", args: { text: "weekly reports" } }],
    ["propose_write", index],
  ];

  it.each(refused)("refuses %s in a test turn of the owner's chat, and runs it in a real one", async (_name, call) => {
    const { result } = await denied(call, config, [...opener({ test: true }), now(call)]);
    expect(result.content).toEqual(expect.stringContaining("this is a test turn"));
    expect(await accepted(call, config, [...opener({}), ...(call === index ? indexed() : []), now(call)])).toBe(true);
  });

  it.each([
    ["a forwarded test message", { test: true, forwarded: true }],
    ["a test flag that is not true", { test: "yes" }],
    ["a test turn of no run kind", { test: true, kind: undefined }],
  ])("refuses a proposal from %s", async (_name, extra) => {
    const { result } = await denied(index, config, [...opener(extra), now(index)]);
    expect(result.content).toEqual(expect.stringContaining("this is a test turn"));
  });

  it("still reads findings, and counts the message as the owner's own words", async () => {
    const call = { name: "list_findings", args: {} };
    const messages = opener({ test: true });
    expect(await accepted(call, config, [...messages, now(call)])).toBe(true);
    expect(evidenceFromMessages(messages).runResultKind).toBe("reply");
  });
});

const data = (pipeline: unknown, extra: object = {}) => aggregate(pipeline, extra);
const nested = (stage: object) => [{ $match: {} }, { $lookup: { from: "users", as: "u", pipeline: [{ $unionWith: { coll: "archive", pipeline: [stage] } }] } }];

describe("data pipelines run in the owner's chat", () => {
  it.each([
    ["filters, reshapes and pages", [
      { $match: { status: "open" } }, { $project: { total: 1, region: 1, items: 1 } }, { $addFields: { year: { $year: "$at" } } }, { $set: { a: 1 } },
      { $unset: "a" }, { $unwind: "$items" }, { $group: { _id: "$region", total: { $sum: "$total" } } }, { $sort: { total: -1 } }, { $skip: 1 }, { $limit: 5 }, { $count: "n" },
    ]],
    ["$bucket", [{ $bucket: { groupBy: "$total", boundaries: [0, 100], default: "more" } }]],
    ["$bucketAuto", [{ $bucketAuto: { groupBy: "$total", buckets: 4 } }]],
    ["$sortByCount", [{ $sortByCount: "$region" }]],
    ["$replaceRoot and $replaceWith", [{ $replaceRoot: { newRoot: "$customer" } }, { $replaceWith: "$address" }]],
    ["$sample first", [{ $sample: { size: 20 } }]],
    ["$search", [{ $search: { index: "default", text: { query: "bear", path: "name" } } }, { $limit: 5 }]],
    ["$searchMeta", [{ $searchMeta: { index: "default", count: { type: "total" } } }]],
    ["$vectorSearch", [{ $vectorSearch: { index: "v", path: "embedding", queryVector: [0.1], numCandidates: 10, limit: 3 } }]],
    ["a $lookup by fields", [{ $lookup: { from: "users", localField: "userId", foreignField: "_id", as: "user" } }]],
    ["a $lookup with a sub-pipeline", [{ $lookup: { from: "users", let: { id: "$userId" }, pipeline: [{ $match: { $expr: { $eq: ["$_id", "$$id"] } } }, { $limit: 1 }], as: "user" } }]],
    ["a $unionWith naming a collection", [{ $unionWith: "archive" }]],
    ["nested $lookup and $unionWith", nested({ $match: { ok: true } })],
  ])("runs %s", async (_label, pipeline) => {
    // The reads that show the collection small, which a pipeline that counts or groups waits for.
    const call = data(pipeline);
    expect(await accepted(call, config, inOwnerChat(call, ...small()))).toBe(true);
  });

  it("runs a stringified data pipeline", async () => {
    const call = data(JSON.stringify([{ $match: {} }, { $limit: 1 }]));
    expect(await accepted(call, config, inOwnerChat(call))).toBe(true);
  });

  const forbidden = [
    ["$graphLookup", { $graphLookup: { from: "users", startWith: "$a", connectFromField: "a", connectToField: "b", as: "t" } }],
    ["$facet", { $facet: { all: [] } }],
    ["$densify", { $densify: { field: "at", range: { step: 1, bounds: "full" } } }],
    ["$fill", { $fill: { output: { a: { method: "locf" } } } }],
    ["$documents", { $documents: [{ a: 1 }] }],
    ["$out", { $out: "copy" }],
    ["$merge", { $merge: { into: "copy" } }],
    ["$changeStream", { $changeStream: {} }],
    ["$collStats", { $collStats: {} }],
    ["$indexStats", { $indexStats: {} }],
    ["$listCatalog", { $listCatalog: {} }],
    ["$planCacheStats", { $planCacheStats: {} }],
    ["$currentOp", { $currentOp: {} }],
    ["$queryStats", { $queryStats: {} }],
    ["$listSessions", { $listSessions: {} }],
    ["$listSearchIndexes", { $listSearchIndexes: {} }],
    ["$geoNear", { $geoNear: {} }],
    ["$rankFusion", { $rankFusion: {} }],
    ["$somethingNew", { $somethingNew: {} }],
  ] as const;

  it.each(forbidden)("refuses %s by name, after a data stage", async (name, stage) => {
    const call = data([{ $match: {} }, stage]);
    const { result } = await denied(call, config, inOwnerChat(call));
    expect(result.content).toEqual(expect.stringContaining(name));
  });

  it.each(forbidden)("refuses %s by name inside a $unionWith inside a $lookup", async (name, stage) => {
    const call = data(nested(stage));
    const { result } = await denied(call, config, inOwnerChat(call));
    expect(result.content).toEqual(expect.stringContaining(name));
  });

  it.each([
    ["a $lookup from another database", [{ $lookup: { from: { db: "other", coll: "users" }, as: "u" } }], "string from"],
    ["a $lookup with no from", [{ $lookup: { pipeline: [{ $documents: [{}] }], as: "u" } }], "string from"],
    ["a $lookup with a db key", [{ $lookup: { from: "users", db: "other", as: "u" } }], "db key"],
    ["a db key deep inside a $lookup", [{ $lookup: { from: "users", pipeline: [{ $match: { "x": { db: "other" } } }], as: "u" } }], "db key"],
    ["a $db key inside a $lookup", [{ $lookup: { from: "users", $db: "other", as: "u" } }], "db key"],
    ["a $unionWith on another database", [{ $unionWith: { db: "other", coll: "users" } }], "db key"],
    ["a $unionWith with no coll", [{ $unionWith: { pipeline: [{ $documents: [{}] }] } }], "string coll"],
    ["a $unionWith with an empty name", [{ $unionWith: "" }], "string coll"],
    ["a $unionWith of a list", [{ $unionWith: ["users"] }], "string coll"],
    ["a sub-pipeline given as a string", [{ $unionWith: { coll: "users", pipeline: JSON.stringify([{ $out: "x" }]) } }], "$out"],
    ["a harmless sub-pipeline given as a string", [{ $unionWith: { coll: "users", pipeline: "[]" } }], "array of stages"],
    ["a sub-pipeline stage with two keys", [{ $unionWith: { coll: "users", pipeline: [{ $match: {}, $out: "x" }] } }], "$out"],
    ["two harmless keys in a sub-pipeline stage", [{ $unionWith: { coll: "users", pipeline: [{ $match: {}, $limit: 1 }] } }], "one stage key"],
    ["$where in a $match", [{ $match: { $where: "1" } }], "server-side JavaScript"],
    ["$function in a $project", [{ $project: { x: { $function: { body: "f", args: [], lang: "js" } } } }], "server-side JavaScript"],
    ["$accumulator in a nested $group", nested({ $group: { _id: null, v: { $accumulator: {} } } }), "server-side JavaScript"],
    ["$function in a $lookup let", [{ $lookup: { from: "users", let: { v: { $function: {} } }, pipeline: [], as: "u" } }], "server-side JavaScript"],
  ])("refuses %s", async (_label, pipeline, message) => {
    const call = data(pipeline);
    const { result } = await denied(call, config, inOwnerChat(call));
    expect(result.content).toEqual(expect.stringContaining(message));
  });

  it("refuses a pipeline nested past the depth the policy reads", async () => {
    let pipeline: object[] = [{ $match: {} }];
    for (let depth = 0; depth < 25; depth += 1) pipeline = [{ $unionWith: { coll: "c", pipeline } }];
    const call = data(pipeline);
    await denied(call, config, inOwnerChat(call));
  });

  it.each([
    ["no responseBytesLimit", undefined],
    ["a limit over 65536", 65537],
    ["zero, which the server reads as no limit", 0],
    ["a negative limit, which the server reads as no limit", -1],
    ["a fraction", 1.5],
    ["a string", "65536"],
    ["null", null],
  ])("refuses a data pipeline with %s", async (_label, responseBytesLimit) => {
    const call = aggregate([{ $match: {} }], { responseBytesLimit });
    const { result } = await denied(call, config, inOwnerChat(call));
    expect(result.content).toEqual(expect.stringContaining("responseBytesLimit from 1 to 65536"));
  });

  it("keeps an observation pipeline to shaping stages in the owner's chat too", async () => {
    const call = data([{ $indexStats: {} }, { $lookup: { from: "users", as: "u", pipeline: [] } }]);
    const { result } = await denied(call, config, inOwnerChat(call));
    expect(result.content).toEqual(expect.stringContaining("not a shaping stage"));
  });

  it.each([
    ["a watch run, a forwarded message or a message through a bot", "main", unmarked],
    ["the helper subagent", "subagent", new HumanMessage("total the open orders")],
  ] as const)("keeps %s to observation pipelines", async (_label, chain, opener) => {
    const call = data([{ $match: {} }]);
    const { request, invoke, mcpTool } = await run(call, config, chain, [opener, now(call)]);
    const result = (await invoke(mcpTool)(request)) as ToolMessage;
    expect(mcpTool).not.toHaveBeenCalled();
    expect(result.content).toEqual(expect.stringContaining("not an approved observation stage"));
    expect(result.content).toEqual(expect.stringContaining("own chat"));

    const observation = aggregate([{ $indexStats: {} }]);
    const kept = await run(observation, config, chain, [opener, now(observation)]);
    await kept.invoke(kept.allowedTool)(kept.request);
    expect(kept.allowedTool).toHaveBeenCalledTimes(1);
  });

  it("runs the sixth data pipeline of a run and refuses the seventh", async () => {
    const call = data([{ $match: {} }]);
    const five = [1, 2, 3, 4, 5].flatMap((n) => ran(data([{ $limit: n }]), n === 5 ? "error" : "success"));
    expect(await accepted(call, config, inOwnerChat(call, ...five))).toBe(true);
    const { result } = await denied(call, config, inOwnerChat(call, ...five, ...ran(data([{ $limit: 6 }]))));
    expect(result.content).toEqual(expect.stringContaining("6 data pipelines in a run"));
  });

  it("counts the data pipelines asked for in one step", async () => {
    const call = data([{ $match: {} }]);
    const batch = (count: number) => [ownerChat, asking(...Array.from({ length: count }, (_, index) => ({ id: `b${index}`, call })), { id: "call-1", call })];
    expect(await accepted(call, config, batch(5))).toBe(true);
    const { result } = await denied(call, config, batch(6));
    expect(result.content).toEqual(expect.stringContaining("6 data pipelines in a run"));
  });

  it("counts neither refused pipelines, observation pipelines nor an earlier turn", async () => {
    const call = data([{ $match: {} }]);
    const six = (one: Call) => Array.from({ length: 6 }, () => ran(one)).flat();
    const other = [...six(aggregate([{ $match: {} }], { responseBytesLimit: undefined })), ...six(data([{ $facet: {} }])), ...six(aggregate([{ $indexStats: {} }])), ...six(data([{ $match: {} }], { database: "other" }))];
    expect(await accepted(call, config, inOwnerChat(call, ...other))).toBe(true);
    expect(await accepted(call, config, [ownerChat, ...six(data([{ $match: {} }])), ...inOwnerChat(call)])).toBe(true);
  });
});

describe("a read tool runs no server-side JavaScript either", () => {
  it.each([
    ["a find filter", "mongodb__find", { database: DB, collection: "orders", filter: { $where: "sleep(1000)" } }],
    ["a stringified find filter", "mongodb__find", { database: DB, collection: "orders", filter: JSON.stringify({ $expr: { $function: {} } }) }],
    ["a find projection", "mongodb__find", { database: DB, collection: "orders", projection: { x: { $function: {} } } }],
    ["a count query", "mongodb__count", { database: DB, collection: "orders", query: { $where: "1" } }],
  ])("refuses it in %s", async (_label, name, args) => {
    const { result } = await denied({ name, args }, config, inOwnerChat({ name, args }));
    expect(result.content).toEqual(expect.stringContaining("server-side JavaScript"));
  });
});

// The server registers $_internalJsEmit as a stable expression that takes a JavaScript function in `eval`.
describe("an internal operator is refused wherever server-side JavaScript is", () => {
  const emit = { $_internalJsEmit: { eval: "function () {}", this: "$$ROOT" } };
  it.each([
    ["a find filter", "mongodb__find", { database: DB, collection: "orders", filter: { $expr: emit }, responseBytesLimit: 1000 }],
    ["a find projection", "mongodb__find", { database: DB, collection: "orders", projection: { x: emit }, responseBytesLimit: 1000 }],
    ["a data pipeline", "mongodb__aggregate", { database: DB, collection: "orders", pipeline: [{ $project: { x: emit } }], responseBytesLimit: 1000 }],
    ["a $lookup sub-pipeline", "mongodb__aggregate", { database: DB, collection: "orders", pipeline: [{ $lookup: { from: "users", pipeline: [{ $group: { _id: null, x: { $_internalJsReduce: {} } } }], as: "u" } }], responseBytesLimit: 1000 }],
    ["an observation pipeline", "mongodb__aggregate", { database: DB, collection: "orders", pipeline: [{ $indexStats: {} }, { $project: { x: emit } }] }],
    ["an explained find", "mongodb__explain", { database: DB, collection: "orders", method: [{ name: "find", arguments: { filter: { $expr: emit } } }] }],
  ])("in %s", async (_label, name, args) => {
    const { result } = await denied({ name, args }, config, inOwnerChat({ name, args }));
    expect(result.content).toEqual(expect.stringContaining("server-side JavaScript"));
  });
});

// aggregate-db takes only database-level first stages. The two that observe other users run only in a form the policy
// writes itself: $currentOp output carries "the full command object" and $queryStats keeps client metadata literally
// (reference/operator/aggregation/currentOp and queryStats, read 2026-12-05).
const CURRENT_OP_FIELDS = { _id: 0, opid: 1, op: 1, ns: 1, secs_running: 1, active: 1, waitingForLock: 1, planSummary: 1 };
// $currentOp names an operation's namespace "<database>.<collection>"; $queryStats names it in key.queryShape.cmdNs.
// Cluster-wide operations, with no namespace or in admin or local, stay beside the watched database's own.
const WATCHED_OPS = {
  $match: { $expr: { $or: [{ $eq: [{ $ifNull: ["$ns", ""] }, ""] }, { $in: [{ $arrayElemAt: [{ $split: [{ $ifNull: ["$ns", ""] }, "."] }, 0] }, [DB, "admin", "local"]] }] } },
};
const WATCHED_SHAPES = { $match: { "key.queryShape.cmdNs.db": DB } };

const databaseCall = (pipeline: unknown, database = "admin", extra: object = {}) => ({
  name: "mongodb__aggregate_db",
  args: { database, pipeline, responseBytesLimit: 65536, ...extra },
});

async function sentToTheTool(call: Call, messages?: BaseMessage[]) {
  const { request, invoke, allowedTool } = await run(call, config, "main", messages);
  await invoke(allowedTool)(request);
  expect(allowedTool).toHaveBeenCalledTimes(1);
  return (allowedTool.mock.calls[0] as unknown as [{ toolCall: { args: Record<string, unknown> } }])[0].toolCall.args;
}

describe("aggregate-db and the lists through the agent's own middleware", () => {
  it("gives the tool the forced arguments, and the run only the watched project", async () => {
    const reached: [string, unknown][] = [];
    const server = (name: string, structuredContent: object) =>
      tool(async (args) => (reached.push([name, args]), JSON.stringify({ content: [{ type: "text", text: JSON.stringify(structuredContent) }], isError: false, structuredContent })), { name, description: name, schema: z.object({}).passthrough() });
    const options = buildMongoDBotAgentOptions({ config, tools: [server("mongodb__aggregate_db", { documents: [] }), server("mongodb__atlas_list_projects", { projects: projectRows, totalCount: 2 }), server("mongodb__atlas_list_orgs", { organizations: orgRows, totalCount: 2 })] });
    const agent = createAgent({
      model: new FakeToolCallingModel({ toolCalls: [[{ ...databaseCall([{ $currentOp: {} }, { $project: { command: 1 } }]), id: "o" }], [{ name: "mongodb__atlas_list_projects", args: {}, id: "p" }], [{ name: "mongodb__atlas_list_orgs", args: {}, id: "g" }], []] }),
      tools: options.tools,
      middleware: options.middleware,
      checkpointer: new MemorySaver(),
    });

    const { messages } = (await agent.invoke({ messages: [ownerChat] }, { configurable: { thread_id: "thread-reads" } })) as { messages: BaseMessage[] };

    expect(reached).toEqual([
      ["mongodb__aggregate_db", { database: "admin", responseBytesLimit: 65536, pipeline: [{ $currentOp: { allUsers: true } }, WATCHED_OPS, { $project: CURRENT_OP_FIELDS }, { $project: { command: 1 } }, { $limit: 100 }] }],
      ["mongodb__atlas_list_projects", { limit: 500 }],
      ["mongodb__atlas_list_orgs", { limit: 500 }],
    ]);
    const results = messages.filter((message) => ToolMessage.isInstance(message));
    expect(results.map((message) => message.status ?? "success")).toEqual(["success", "success", "success"]);
    const seen = JSON.stringify(results.map((message) => [message.content, message.artifact ?? null]));
    expect(seen).toContain("watched-project");
    expect(seen).toContain("watched-organization");
    expect(seen).not.toContain("other-customer");
    expect(seen).not.toContain("other-organization");
  });
});

// The expression operators the forced match is written in, as their manual pages define them.
function evaluated(expression: unknown, row: Record<string, unknown>): unknown {
  if (typeof expression === "string") return expression.startsWith("$") ? row[expression.slice(1)] : expression;
  if (typeof expression !== "object") return expression;
  if (Array.isArray(expression)) return expression.map((part) => evaluated(part, row));
  const [[operator, operand]] = Object.entries(expression as object) as [[string, unknown]];
  const parts = evaluated(operand, row) as unknown[];
  if (operator === "$or") return parts.some(Boolean);
  if (operator === "$eq") return parts[0] === parts[1];
  if (operator === "$ifNull") return parts[0] ?? parts[1];
  if (operator === "$in") return (parts[1] as unknown[]).includes(parts[0]);
  if (operator === "$split") return String(parts[0]).split(String(parts[1]));
  if (operator === "$arrayElemAt") return (parts[0] as unknown[])[parts[1] as number];
  throw new Error(`not evaluated here: ${operator}`);
}

describe("the operations $currentOp is let to show", () => {
  it("are the watched database's and the cluster-wide ones, and no other database's", async () => {
    const [, match, project] = (await sentToTheTool(databaseCall([{ $currentOp: {} }])))["pipeline"] as [unknown, { $match: { $expr: unknown } }, { $project: object }];
    const shown = [`${DB}.orders`, "", undefined, "admin.$cmd", "local.oplog.rs"];
    const hidden = ["other.users", `${DB}_archive.orders`, "administrator.users", "localization.strings", "config.system.sessions"];

    const kept = [...shown, ...hidden].filter((ns) => evaluated(match.$match.$expr, ns === undefined ? {} : { ns }) === true);

    expect(kept).toEqual(shown);
    expect(Object.keys(project.$project).filter((field) => field.startsWith("command"))).toEqual([]);
  });
});

describe("aggregate-db runs three first stages, in a form the policy writes", () => {
  it.each([
    ["nothing asked", {}],
    ["only the user's own operations", { allUsers: false }],
    ["idle cursors and sessions", { allUsers: true, idleCursors: true, idleSessions: true, idleConnections: true }],
  ])("forces allUsers, the watched database, the field list and a limit on $currentOp with %s", async (_label, options) => {
    expect((await sentToTheTool(databaseCall([{ $currentOp: options }])))["pipeline"]).toEqual([
      { $currentOp: { allUsers: true } },
      WATCHED_OPS,
      { $project: CURRENT_OP_FIELDS },
      { $limit: 100 },
    ]);
  });

  it("keeps the model's shaping stages behind the field list, so they see no other field", async () => {
    const asked = [{ $currentOp: {} }, { $match: { "command.filter.sku": 1403978 } }, { $project: { command: 1 } }, { $sort: { secs_running: -1 } }];

    expect((await sentToTheTool(databaseCall(JSON.stringify(asked))))["pipeline"]).toEqual([
      { $currentOp: { allUsers: true } },
      WATCHED_OPS,
      { $project: CURRENT_OP_FIELDS },
      ...asked.slice(1),
      { $limit: 100 },
    ]);
  });

  it("forces a limit on $queryStats, drops its options and the client metadata", async () => {
    const asked = [{ $queryStats: { transformIdentifiers: { algorithm: "hmac-sha-256", hmacKey: "x" } } }, { $sort: { "metrics.execCount": -1 } }, { $limit: 5 }];

    expect((await sentToTheTool(databaseCall(asked)))["pipeline"]).toEqual([
      { $queryStats: {} },
      WATCHED_SHAPES,
      { $project: { "key.client": 0 } },
      { $sort: { "metrics.execCount": -1 } },
      { $limit: 5 },
      { $limit: 100 },
    ]);
  });

  it.each(["admin", DB])("runs $documents on %s as written", async (database) => {
    const pipeline = [{ $documents: [{ x: 10 }, { x: 2 }] }, { $sort: { x: 1 } }];

    expect((await sentToTheTool(databaseCall(pipeline, database)))["pipeline"]).toEqual(pipeline);
  });

  it("runs it in a watch run too, since it observes", async () => {
    expect((await sentToTheTool(databaseCall([{ $currentOp: {} }]), [unmarked]))["database"]).toBe("admin");
  });

  it.each([
    ["$changeStream", databaseCall([{ $changeStream: {} }]), "$changeStream"],
    ["$listLocalSessions", databaseCall([{ $listLocalSessions: { allUsers: true } }]), "$listLocalSessions is not allowed"],
    ["another database-level stage", databaseCall([{ $listSampledQueries: {} }]), "$listSampledQueries is not allowed"],
    ["a collection stage first", databaseCall([{ $collStats: {} }], DB), "$collStats is not allowed"],
    ["$currentOp on the watched database", databaseCall([{ $currentOp: {} }], DB), "admin"],
    ["$queryStats on another database", databaseCall([{ $queryStats: {} }], "other"), "admin"],
    ["$documents on another database", databaseCall([{ $documents: [] }], "other"), "other"],
    ["a $lookup after $currentOp", databaseCall([{ $currentOp: {} }, { $lookup: { from: "users", as: "u" } }]), "$lookup is not a shaping stage"],
    ["a second database stage", databaseCall([{ $documents: [] }, { $currentOp: {} }]), "$currentOp"],
    ["a $merge", databaseCall([{ $documents: [] }, { $merge: { into: "c" } }]), "$merge"],
    ["server JavaScript", databaseCall([{ $documents: { $function: { body: "function() {}", args: [], lang: "js" } } }]), "server-side JavaScript"],
    ["no byte cap", { name: "mongodb__aggregate_db", args: { database: "admin", pipeline: [{ $currentOp: {} }] } }, "responseBytesLimit"],
  ])("refuses %s, in the owner's chat too", async (_label, call, message) => {
    const { result } = await denied(call, config, inOwnerChat(call));
    expect(result.content).toEqual(expect.stringContaining(message));
  });

  it.each(["$currentOp", "$queryStats"])("still refuses %s in a collection aggregate", async (stage) => {
    const call = aggregate([{ [stage]: {} }, { $project: { opid: 1 } }]);
    const { result } = await denied(call);
    expect(result.content).toEqual(expect.stringContaining(`${stage} is not an approved observation stage`));
  });

  it("still keeps every other tool off the admin database", async () => {
    const { result } = await denied({ name: "mongodb__db_stats", args: { database: "admin" } });
    expect(result.content).toEqual(expect.stringContaining("not the watched database"));
  });

  it("lists the watched database alone for core's database guard", () => {
    expect(dataAccessFor(config.watchedTarget).databaseNames).toEqual([DB]);
  });

  it.each(["$currentOp", "$queryStats"])("answers a failed %s with the owner's act", async (stage) => {
    const { request, invoke } = await run(databaseCall([{ [stage]: {} }]));
    const failed = async () => new ToolMessage({ content: "not authorized on admin to execute command", name: "mongodb__aggregate_db", tool_call_id: "call-1", status: "error" });

    const result = (await invoke(failed)(request)) as ToolMessage;

    expect(String(result.content)).toContain("not authorized on admin");
    expect(String(result.content)).toContain("clusterMonitor");
    expect(String(result.content)).toContain("M10");
    expect(String(result.content)).toContain("the owner's act");
  });

  it("adds no owner act to a failed $documents, or to a $currentOp that answered", async () => {
    const documents = await run(databaseCall([{ $documents: [] }]));
    const failed = (await documents.invoke(async () => new ToolMessage({ content: "bad expression", name: "mongodb__aggregate_db", tool_call_id: "call-1", status: "error" }))(documents.request)) as ToolMessage;
    const operations = await run(databaseCall([{ $currentOp: {} }]));
    const answered = (await operations.invoke(operations.allowedTool)(operations.request)) as ToolMessage;

    expect(String(failed.content)).not.toContain("clusterMonitor");
    expect(String(answered.content)).not.toContain("clusterMonitor");
  });
});

// $documents "Returns literal documents from input values": its result is what the model wrote, never a reading.
describe("what a $documents pipeline returns is not evidence", () => {
  const citableAfter = async (pipeline: object[]) => {
    const call = databaseCall(pipeline);
    const { request, invoke, reply } = await run(call);
    const result = (await invoke(async () => new ToolMessage({ content: reply.content as string, name: call.name, tool_call_id: "call-1" }))(request)) as ToolMessage;
    return String(result.content).includes(' evidence-id="') ? 1 : 0;
  };

  it("cites a $currentOp result and no $documents result", async () => {
    expect(await citableAfter([{ $currentOp: {} }])).toBe(1);
    expect(await citableAfter([{ $documents: [{ opid: 1, secs_running: 900 }] }])).toBe(0);
  });
});

const OTHER_ORG = "5f0000000000000000000002";
const ORG = "5f0000000000000000000001";
const projectRows = [
  { name: "other-customer", id: OTHER_PROJECT, orgId: OTHER_ORG, created: "1/1/2026" },
  { name: "watched-project", id: PROJECT, orgId: ORG, created: "2/2/2026" },
];
const orgRows = [{ name: "other-organization", id: OTHER_ORG }, { name: "watched-organization", id: ORG }];

// The shape mongodb-mcp-server 3.6.0 returns for both lists: every name in the text block and in structuredContent.
const listed = (name: string, structuredContent: object, status: "success" | "error" = "success") =>
  new ToolMessage({
    content: JSON.stringify({ content: [{ type: "text", text: JSON.stringify(structuredContent) }], isError: status === "error", structuredContent }),
    artifact: structuredContent,
    name,
    tool_call_id: "call-1",
    status,
  });

async function answeredThroughPolicy(call: Call, answer: ToolMessage, messages: BaseMessage[] = [ownerChat]) {
  const { request, invoke } = await run(call, config, "main", messages);
  const result = (await invoke(async () => answer)(request)) as ToolMessage;
  return { result, seen: JSON.stringify([result.content, result.artifact ?? null, result.additional_kwargs]) };
}

describe("organization and project lists are cut to the watched ids before the model sees them", () => {
  const projects = { name: "mongodb__atlas_list_projects", args: { orgId: OTHER_ORG, includeCount: true, limit: 1 } };
  const orgs = { name: "mongodb__atlas_list_orgs", args: {} };
  const projectsRead = async () => {
    const { result } = await answeredThroughPolicy(projects, listed(projects.name, { projects: projectRows, totalCount: 2 }));
    return [new AIMessage({ content: "", tool_calls: [{ id: "read-projects", name: projects.name, args: {} }] }), new ToolMessage({ content: result.content, name: projects.name, tool_call_id: "read-projects" })];
  };

  it("keeps the watched project alone: no other name, id or count reaches the model", async () => {
    const { result, seen } = await answeredThroughPolicy(projects, listed(projects.name, { projects: projectRows, totalCount: 2 }));

    expect(result.status).not.toBe("error");
    expect(seen).toContain("watched-project");
    expect(seen).not.toContain("other-customer");
    expect(seen).not.toContain(OTHER_PROJECT);
    expect(seen).not.toContain(OTHER_ORG);
    expect(seen).not.toContain('\\"totalCount\\":2');
  });

  it("asks the server for every project it can in one page, whatever the model asked", async () => {
    expect(await sentToTheTool(projects)).toEqual({ limit: 500 });
    expect(await sentToTheTool({ name: projects.name, args: { pageNum: 2 } })).toEqual({ limit: 500, pageNum: 2 });
  });

  it("says when the page does not hold the watched project", async () => {
    const { seen } = await answeredThroughPolicy(projects, listed(projects.name, { projects: [projectRows[0]], totalCount: 1 }));

    expect(seen).toContain("not on this page");
    expect(seen).not.toContain("other-customer");
  });

  it("keeps the watched project's organization alone", async () => {
    expect(await sentToTheTool(orgs, [ownerChat, ...(await projectsRead())])).toEqual({ limit: 500 });
    const { seen } = await answeredThroughPolicy(orgs, listed(orgs.name, { organizations: orgRows, totalCount: 2 }), [ownerChat, ...(await projectsRead())]);

    expect(seen).toContain("watched-organization");
    expect(seen).not.toContain("other-organization");
    expect(seen).not.toContain(OTHER_ORG);
  });

  it("lists no organization before the watched project's organization is known, and says what to call first", async () => {
    const { result } = await denied(orgs, config, [ownerChat]);

    expect(result.content).toEqual(expect.stringContaining("mongodb__atlas_list_projects first"));
  });

  it("learns the organization from this run only", async () => {
    const { result } = await denied(orgs, config, [...(await projectsRead()), ownerChat]);

    expect(result.status).toBe("error");
  });

  it.each([
    ["a failed call", listed("mongodb__atlas_list_projects", { projects: projectRows }, "error")],
    ["a result with no structured list", new ToolMessage({ content: "Found 2 projects: other-customer, watched-project", name: "mongodb__atlas_list_projects", tool_call_id: "call-1" })],
  ])("withholds %s whole, since it cannot be cut", async (_label, answer) => {
    const { result, seen } = await answeredThroughPolicy(projects, answer);

    expect(result.status).toBe("error");
    expect(seen).not.toContain("other-customer");
  });
});

const SCRATCH = "mongodbot_scratch";
const withScratchDatabase: MongoDBotConfig = { ...config, writeGate: { scratchDatabases: [SCRATCH] } };

const readsOf = (database: string): Call[] => [
  { name: "mongodb__aggregate", args: { database, collection: "probe", pipeline: [{ $indexStats: {} }], responseBytesLimit: 1000 } },
  { name: "mongodb__aggregate", args: { database, collection: "probe", pipeline: [{ $match: {} }], responseBytesLimit: 1000 } },
  { name: "mongodb__collection_indexes", args: { database, collection: "probe" } },
  { name: "mongodb__collection_schema", args: { database, collection: "probe" } },
  { name: "mongodb__collection_storage_size", args: { database, collection: "probe" } },
  { name: "mongodb__count", args: { database, collection: "probe" } },
  { name: "mongodb__db_stats", args: { database } },
  { name: "mongodb__explain", args: { database, collection: "probe", method: [{ name: "find", arguments: {} }] } },
  { name: "mongodb__find", args: { database, collection: "probe", responseBytesLimit: 1000 } },
  { name: "mongodb__list_collections", args: { database } },
  { name: "mongodb__atlas_get_performance_advisor", args: { ...onTarget, operations: ["slowQueryLogs"], namespaces: [`${database}.probe`] } },
];
const labelled = (calls: Call[]) => calls.map((call, index) => [`${call.name} #${index}`, call] as const);

describe("a configured scratch database is readable in the owner's chat only", () => {
  // A count of every document runs only on a collection a read of this run shows is small.
  const knownSmall = (database: string) => [
    ...answeredWith(
      { name: "mongodb__aggregate", args: { database, collection: "probe", pipeline: [{ $collStats: { count: {} } }], responseBytesLimit: 65536 } },
      { documents: [{ ns: `${database}.probe`, count: 3 }], count: 1, appliedLimits: [] },
    ),
    ...answeredWith({ name: "mongodb__collection_indexes", args: { database, collection: "probe" } }, { classicIndexes: [{ name: "_id_", key: { _id: 1 } }], searchIndexes: [] }),
  ];

  it.each(labelled(readsOf(SCRATCH)))("runs %s on it in the owner's chat", async (_label, call) => {
    expect(await accepted(call, withScratchDatabase, inOwnerChat(call, ...knownSmall(SCRATCH)))).toBe(true);
  });

  it.each(
    ([
      ["a watch run, a forwarded message or a message through a bot", "main", unmarked],
      ["the helper subagent", "subagent", new HumanMessage("count the scratch documents")],
    ] as const).flatMap(([who, chain, opener]) => labelled(readsOf(SCRATCH)).map(([label, call]) => [who, label, chain, opener, call] as const)),
  )("refuses it to %s: %s", async (_who, _label, chain, opener, call) => {
    const { request, invoke, mcpTool } = await run(call, withScratchDatabase, chain, [opener, now(call)]);
    const result = (await invoke(mcpTool)(request)) as ToolMessage;
    expect(mcpTool).not.toHaveBeenCalled();
    expect(result.content).toEqual(expect.stringContaining("own chat"));
  });

  it.each(["other", "admin"])("still refuses the database %s in the owner's chat", async (database) => {
    for (const call of readsOf(database)) {
      const { result } = await denied(call, withScratchDatabase, inOwnerChat(call));
      expect(result.content).toEqual(expect.stringContaining(database));
    }
  });

  it("is not readable when none is configured", async () => {
    for (const call of readsOf(SCRATCH)) await denied(call, config, inOwnerChat(call));
  });

  it("widens core's database guard but not the databases the prompts say are watched", () => {
    const options = buildMongoDBotAgentOptions({ config: withScratchDatabase, tools: [] });
    const watched = buildMongoDBotAgentOptions({ config, tools: [] });
    expect(dataAccessFor(config.watchedTarget, [SCRATCH]).databaseNames).toEqual([DB, SCRATCH]);
    expect(options.subagents[0]!.systemPrompt).toBe(watched.subagents[0]!.systemPrompt);
    expect(options.systemPrompt.split("## Scope")[1]!.split("Besides the watched database")[0]).not.toContain(SCRATCH);
  });
});

// At the server's default cap of 1048576 BSON bytes a find answered 2003950 bytes through the hosted server
// (content and structured content together), past the platform's 1048576-byte durable write.
describe("an observation pipeline is held to the byte cap in every run", () => {
  const stats = (responseBytesLimit: unknown) => aggregate([{ $indexStats: {} }], { responseBytesLimit });

  it.each([1, 65536])("runs one capped at %i bytes in the owner's chat and in a watch run", async (limit) => {
    for (const opener of [ownerChat, unmarked]) {
      expect(await accepted(stats(limit), config, [opener, now(stats(limit))])).toBe(true);
    }
  });

  it.each([
    ["no cap", undefined],
    ["a cap over 65536", 65537],
    ["zero, which the server reads as no limit", 0],
    ["a negative cap, which the server reads as no limit", -1],
    ["a string", "65536"],
    ["null", null],
  ])("refuses one with %s", async (_label, limit) => {
    for (const opener of [ownerChat, unmarked]) {
      const { result } = await denied(stats(limit), config, [opener, now(stats(limit))]);
      expect(result.content).toEqual(expect.stringContaining("responseBytesLimit from 1 to 65536"));
    }
  });
});

describe("find is held to the byte cap in every run", () => {
  const find = (responseBytesLimit?: unknown) => ({
    name: "mongodb__find",
    args: { database: DB, collection: "orders", filter: {}, ...(responseBytesLimit === undefined ? {} : { responseBytesLimit }) },
  });

  it.each([1, 65536])("runs a find capped at %i bytes in the owner's chat and in a watch run", async (limit) => {
    for (const opener of [ownerChat, unmarked]) {
      expect(await accepted(find(limit), config, [opener, now(find(limit))])).toBe(true);
    }
  });

  it.each([
    ["no cap", undefined],
    ["a cap over 65536", 65537],
    ["zero, which the server reads as no limit", 0],
    ["a negative cap, which the server reads as no limit", -1],
    ["a string", "65536"],
    ["null", null],
  ])("refuses a find with %s", async (_label, limit) => {
    for (const opener of [ownerChat, unmarked]) {
      const { result } = await denied(find(limit), config, [opener, now(find(limit))]);
      expect(result.content).toEqual(expect.stringContaining("responseBytesLimit from 1 to 65536"));
    }
  });
});

describe("denied operations never reach the MCP tool", () => {
  it.each([
    ["a non-approved first stage", aggregate([{ $match: { a: 1 } }, { $limit: 1 }]), "not an approved observation stage"],
    ["a sampling first stage", aggregate([{ $sample: { size: 5 } }]), "not an approved observation stage"],
    ["a $documents first stage", aggregate([{ $documents: [{ a: 1 }] }]), "not an approved observation stage"],
    ["an approved stage at a later position", aggregate([{ $collStats: {} }, { $indexStats: {} }]), "only the first stage"],
    ["an observation stage after shaping stages", aggregate([{ $collStats: {} }, { $match: {} }, { $planCacheStats: {} }]), "only the first stage"],
    ["a non-shaping later stage", aggregate([{ $collStats: {} }, { $lookup: { from: "users", as: "u", pipeline: [] } }]), "not a shaping stage"],
    ["$unwind as a later stage", aggregate([{ $indexStats: {} }, { $unwind: "$a" }]), "not a shaping stage"],
    ["$planCacheStats with no projection", aggregate([{ $planCacheStats: {} }, { $limit: 10 }]), "right after"],
    ["$planCacheStats alone", aggregate([{ $planCacheStats: {} }]), "right after"],
    ["$planCacheStats with an exclusion projection", aggregate([{ $planCacheStats: {} }, { $project: { createdFromQuery: 0 } }]), "bounded"],
    ["$planCacheStats projecting createdFromQuery", aggregate([{ $planCacheStats: {} }, { $project: { works: 1, createdFromQuery: 1 } }]), "createdFromQuery"],
    ["$planCacheStats projecting createdFromQuery.query", aggregate([{ $planCacheStats: {} }, { $project: { "createdFromQuery.query": 1 } }]), "createdFromQuery.query"],
    ["$planCacheStats projecting cachedPlan", aggregate([{ $planCacheStats: {} }, { $project: { cachedPlan: 1 } }]), "cachedPlan"],
    ["$planCacheStats projecting creationExecStats", aggregate([{ $planCacheStats: {} }, { $project: { "creationExecStats.executionStages": 1 } }]), "creationExecStats"],
    ["a double-stringified $out pipeline", aggregate(JSON.stringify(JSON.stringify([{ $collStats: {} }, { $out: "copy" }]))), "$out"],
    ["a double-stringified $where filter", explain([{ name: "find", arguments: { filter: JSON.stringify(JSON.stringify({ $where: "1" })) } }]), "server-side JavaScript"],
    ["a double-stringified explain method", explain(JSON.stringify(JSON.stringify([{ name: "find", arguments: { filter: { $where: "1" } } }]))), "server-side JavaScript"],
    ["a performance advisor call with no namespaces", { name: "mongodb__atlas_get_performance_advisor", args: { ...onTarget, operations: ["slowQueryLogs"] } }, "namespaces"],
    ["a performance advisor call with empty namespaces", { name: "mongodb__atlas_get_performance_advisor", args: { ...onTarget, operations: ["slowQueryLogs"], namespaces: [] } }, "namespaces"],
    ["a performance advisor call with stringified empty namespaces", { name: "mongodb__atlas_get_performance_advisor", args: { ...onTarget, operations: ["slowQueryLogs"], namespaces: "[]" } }, "namespaces"],
    ["a performance advisor call with an unknown operation", { name: "mongodb__atlas_get_performance_advisor", args: { ...onTarget, operations: ["dropAllIndexes"] } }, "operations"],
    ["a performance advisor call for query shape insights, which mongodb-mcp-server 3.6.0 adds", { name: "mongodb__atlas_get_performance_advisor", args: { ...onTarget, operations: ["queryShapeInsights"], namespaces: [`${DB}.orders`] } }, "operations"],
    ["all four advisor operations with no namespaces", { name: "mongodb__atlas_get_performance_advisor", args: { ...onTarget } }, "namespaces"],
    ["a performance advisor call with empty operations", { name: "mongodb__atlas_get_performance_advisor", args: { ...onTarget, operations: [], namespaces: [`${DB}.orders`] } }, "operations"],
    ["a performance advisor namespace with no collection", { name: "mongodb__atlas_get_performance_advisor", args: { ...onTarget, operations: ["slowQueryLogs"], namespaces: [DB] } }, "db.collection"],
    ["a performance advisor namespace with an empty collection", { name: "mongodb__atlas_get_performance_advisor", args: { ...onTarget, operations: ["slowQueryLogs"], namespaces: [`${DB}.`] } }, "db.collection"],
    ["a performance advisor namespace with no database", { name: "mongodb__atlas_get_performance_advisor", args: { ...onTarget, operations: ["slowQueryLogs"], namespaces: [".orders"] } }, "db.collection"],
    ["$where in a $match", aggregate([{ $collStats: {} }, { $match: { $where: "this.a > 1" } }]), "server-side JavaScript"],
    ["$function nested in $expr", aggregate([{ $collStats: {} }, { $match: { $expr: { $function: { body: "function(){return true}", args: [], lang: "js" } } } }]), "server-side JavaScript"],
    ["$accumulator in a $group", aggregate([{ $collStats: {} }, { $group: { _id: null, v: { $accumulator: { init: "function(){}", accumulate: "function(){}", accumulateArgs: [], merge: "function(){}", lang: "js" } } } }]), "server-side JavaScript"],
    ["$where in an explained find filter", explain([{ name: "find", arguments: { filter: { $where: "sleep(1000)" } } }]), "server-side JavaScript"],
    ["$where in a stringified explained filter", explain([{ name: "find", arguments: { filter: JSON.stringify({ a: { $or: [{ $where: "1" }] } }) } }]), "server-side JavaScript"],
    ["$where in an explained count query", explain([{ name: "count", arguments: { query: { $where: "1" } } }]), "server-side JavaScript"],
    ["$function in an explained pipeline", explain([{ name: "aggregate", arguments: { pipeline: [{ $project: { x: { $function: { body: "f", args: [], lang: "js" } } } }] } }]), "server-side JavaScript"],
    ["$out as the last stage", aggregate([{ $collStats: {} }, { $out: "copy" }]), "$out"],
    ["$merge as the last stage", aggregate([{ $collStats: {} }, { $merge: { into: "copy" } }]), "$merge"],
    ["$out as the first stage", aggregate([{ $out: "copy" }]), "$out"],
    ["a nested $merge", aggregate([{ $collStats: {} }, { $match: { x: { $merge: { into: "c" } } } }]), "$merge"],
    ["a stringified $out", aggregate(JSON.stringify([{ $collStats: {} }, { $out: "copy" }])), "$out"],
    ["$changeStream as the first stage", aggregate([{ $changeStream: {} }]), "$changeStream"],
    ["$changeStream as a later stage", aggregate([{ $collStats: {} }, { $changeStream: {} }]), "$changeStream"],
    ["$out in an explained pipeline", explain([{ name: "aggregate", arguments: { pipeline: [{ $match: {} }, { $out: "copy" }] } }]), "$out"],
    ["$changeStream in an explained pipeline", explain([{ name: "aggregate", arguments: { pipeline: [{ $changeStream: {} }] } }]), "$changeStream"],
    ["explain at executionStats outside the owner's chat", explain([{ name: "find", arguments: { filter: {} } }], { verbosity: "executionStats" }), "queryPlanner"],
    ["explain at allPlansExecution", explain([{ name: "find", arguments: { filter: {} } }], { verbosity: "allPlansExecution" }), "queryPlanner"],
    ["explain at queryPlannerExtended", explain([{ name: "find", arguments: { filter: {} } }], { verbosity: "queryPlannerExtended" }), "queryPlanner"],
  ])("rejects %s", async (_label, call, message) => {
    const { result, gaps } = await denied(call);
    expect(result).toMatchObject({
      type: "tool",
      status: "error",
      name: call.name,
      tool_call_id: "call-1",
      content: expect.stringContaining(message),
    });
    expect(gaps).toEqual([]);
  });

  it.each([
    ["another cluster", "mongodb__remote_atlas_connect", { projectId: PROJECT, clusterName: "other-cluster" }],
    ["another project", "mongodb__remote_atlas_connect", { projectId: OTHER_PROJECT, clusterName: CLUSTER }],
    ["inspecting another cluster", "mongodb__atlas_inspect_cluster", { projectId: PROJECT, clusterName: "other-cluster" }],
    ["listing another project's clusters", "mongodb__atlas_list_clusters", { projectId: OTHER_PROJECT }],
    ["another project's alerts", "mongodb__atlas_list_alerts", { projectId: OTHER_PROJECT }],
    ["advice for another cluster", "mongodb__atlas_get_performance_advisor", { projectId: PROJECT, clusterName: "other-cluster" }],
    ["advice for another database's namespace", "mongodb__atlas_get_performance_advisor", { ...onTarget, operations: ["slowQueryLogs"], namespaces: ["other.orders"] }],
    ["another database's schema", "mongodb__collection_schema", { database: "other", collection: "orders" }],
    ["admin's schema", "mongodb__collection_schema", { database: "admin", collection: "system.users" }],
    ["another database's stats", "mongodb__db_stats", { database: "other" }],
    ["another database's collections", "mongodb__list_collections", { database: "local" }],
    ["an aggregate on another database", "mongodb__aggregate", { database: "other", collection: "c", pipeline: [{ $collStats: {} }] }],
    ["an aggregate on admin", "mongodb__aggregate", { database: "admin", collection: "c", pipeline: [{ $collStats: {} }] }],
    ["a $collStats aggregate_db on admin", "mongodb__aggregate_db", { database: "admin", pipeline: [{ $collStats: {} }] }],
    ["a $currentOp aggregate on admin", "mongodb__aggregate", { database: "admin", collection: "c", pipeline: [{ $currentOp: {} }, { $project: { opid: 1 } }] }],
    ["an aggregate_db on another database", "mongodb__aggregate_db", { database: "other", pipeline: [{ $queryStats: {} }] }],
    ["an explain on another database", "mongodb__explain", { database: "other", collection: "c", method: [{ name: "find", arguments: {} }] }],
  ])("rejects %s", async (_label, name, args) => {
    const { result, gaps } = await denied({ name, args });
    expect(result.status).toBe("error");
    expect(gaps).toEqual([]);
  });

  it.each([
    ["a schema call with no database", "mongodb__collection_schema", { collection: "orders" }, "watched database"],
    ["an aggregate with no database", "mongodb__aggregate", { collection: "c", pipeline: [{ $collStats: {} }], responseBytesLimit: 1000 }, "watched database"],
    ["a database stats call with no database", "mongodb__db_stats", {}, "watched database"],
    ["a connect with no target", "mongodb__remote_atlas_connect", {}, "projectId"],
    ["a cluster listing with no project", "mongodb__atlas_list_clusters", {}, "projectId"],
    ["an inspect with no cluster", "mongodb__atlas_inspect_cluster", { projectId: PROJECT }, "clusterName"],
  ])("rejects %s", async (_label, name, args, message) => {
    const { result } = await denied({ name, args });
    expect(result.content).toEqual(expect.stringContaining(message));
  });

  it.each([
    ["mongodb__find", { database: DB, collection: "orders", filter: {}, responseBytesLimit: 65536 }],
    ["mongodb__atlas_list_db_users", { projectId: PROJECT }],
    ["mongodb__atlas_inspect_access_list", { projectId: PROJECT }],
  ])("accepts the read-class tool %s", async (name, args) => {
    expect(await accepted({ name, args })).toBe(true);
  });

  it.each([
    ["mongodb__find", { database: "other", collection: "orders" }],
    ["mongodb__count", { database: "other", collection: "orders" }],
  ])("keeps %s on the watched database", async (name, args) => {
    const { result } = await denied({ name, args });
    expect(result.content).toEqual(expect.stringContaining("not the watched database"));
  });

  it("rejects the removed tool mongodb__atlas_connect_cluster without a coverage gap", async () => {
    const { result, gaps } = await denied({ name: "mongodb__atlas_connect_cluster", args: onTarget });
    expect(result.content).toEqual(expect.stringContaining("removed"));
    expect(gaps).toEqual([]);
  });

  it.each([
    "mongodb__atlas_create_db_user",
    "mongodb__atlas_create_access_list",
  ])("rejects the write-class tool %s and points to propose_write, without a coverage gap", async (name) => {
    const { result, gaps } = await denied({ name, args: onTarget });
    expect(result.content).toEqual(expect.stringContaining("propose_write"));
    expect(gaps).toEqual([]);
  });

  it.each([
    ["an unknown tool", "mongodb__future_operation", { database: DB }],
  ])("rejects %s and records a coverage gap", async (_label, name, args) => {
    const { gaps } = await denied({ name, args });
    expect(gaps).toEqual([
      {
        kind: "unknown-tool",
        tool: name,
        detail: expect.stringContaining("not in the operation registry"),
      },
    ]);
  });

  it.each([
    ["a write tool", "mongodb__drop_collection", { database: DB, collection: "orders" }],
    ["a write tool on the target", "mongodb__insert_many", { database: DB, collection: "orders", documents: [{ a: 1 }] }],
  ])("rejects %s with a pointer to propose_write and no coverage gap", async (_label, name, args) => {
    const { result, gaps } = await denied({ name, args });
    expect(result.content).toEqual(expect.stringContaining("propose_write"));
    expect(gaps).toEqual([]);
  });

  it.each([
    ["an unknown argument", "mongodb__collection_schema", { database: DB, collection: "orders", hint: "c1" }, "unknown-argument"],
    ["an aggregate option", "mongodb__aggregate", { database: DB, collection: "c", pipeline: [{ $collStats: {} }], allowDiskUse: true }, "unknown-argument"],
    ["an unknown explain method argument", "mongodb__explain", { database: DB, collection: "c", method: [{ name: "find", arguments: { hint: "x" } }] }, "unknown-argument"],
    ["a pipeline that is not an array", "mongodb__aggregate", { database: DB, collection: "c", pipeline: { $collStats: {} } }, "unsupported-shape"],
    ["an empty pipeline", "mongodb__aggregate", { database: DB, collection: "c", pipeline: [] }, "unsupported-shape"],
    ["a stage with two keys", "mongodb__aggregate", { database: DB, collection: "c", pipeline: [{ $collStats: {}, $limit: 1 }] }, "unsupported-shape"],
    ["an unparsable pipeline", "mongodb__aggregate", { database: DB, collection: "c", pipeline: "[{$collStats" }, "unsupported-shape"],
    ["two explain methods", "mongodb__explain", { database: DB, collection: "c", method: [{ name: "find", arguments: {} }, { name: "count", arguments: {} }] }, "unsupported-shape"],
    ["an unknown explain method", "mongodb__explain", { database: DB, collection: "c", method: [{ name: "distinct", arguments: {} }] }, "unsupported-shape"],
    ["non-object arguments", "mongodb__db_stats", "not json", "unsupported-shape"],
  ])("rejects %s and records a coverage gap", async (_label, name, args, kind) => {
    const { gaps } = await denied({ name, args });
    expect(gaps).toEqual([expect.objectContaining({ kind, tool: name })]);
  });

  it("rejects every MCP call while no watched target is configured", async () => {
    for (const call of [
      aggregate([{ $collStats: {} }]),
      { name: "mongodb__list_databases", args: {} },
      { name: "mongodb__remote_atlas_connect", args: onTarget },
    ]) {
      const { result } = await denied(call, unconfigured);
      expect(result.content).toEqual(expect.stringContaining("No watched target"));
    }
  });

  it("lets the knowledge tools through while no watched target is configured", async () => {
    expect(
      await accepted(
        { name: "search_knowledge", args: { query: "indexes" } },
        unconfigured,
      ),
    ).toBe(true);
  });
});

describe("in a running agent", () => {
  it("lets only the accepted call reach the MCP tools", async () => {
    const reached = vi.fn();
    const discovered = [
      "mongodb__aggregate",
      "mongodb__explain",
      "mongodb__db_stats",
      "mongodb__remote_atlas_connect",
      "mongodb__atlas_create_db_user",
      "mongodb__drop_collection",
    ];
    const mcpTools = discovered.map((name) =>
      tool(
        async (args: unknown) => {
          reached(name, args);
          return "ran";
        },
        { name, description: name, schema: z.object({}).passthrough() },
      ),
    );
    const options = buildMongoDBotAgentOptions({
      config,
      tools: mcpTools,
    });
    expect(options.tools.map((item) => item.name)).not.toContain("mongodb__atlas_create_db_user");
    const call = (name: string, args: Record<string, unknown>, id: string) => ({ name, args, id });
    const deniedCalls = [
      call("mongodb__aggregate", { database: DB, collection: "c", pipeline: [{ $match: {} }] }, "d1"),
      call("mongodb__aggregate", { database: DB, collection: "c", pipeline: [{ $collStats: {} }, { $out: "x" }] }, "d2"),
      call("mongodb__explain", { database: DB, collection: "c", method: [{ name: "find", arguments: {} }], verbosity: "executionStats" }, "d3"),
      call("mongodb__db_stats", { database: "other" }, "d4"),
      call("mongodb__remote_atlas_connect", { projectId: PROJECT, clusterName: "other-cluster" }, "d5"),
      call("mongodb__atlas_create_db_user", { projectId: PROJECT, username: "u" }, "d6"),
      call("mongodb__drop_collection", { database: DB, collection: "c" }, "d7"),
    ];
    const allowedCall = call("mongodb__aggregate", { database: DB, collection: "c", pipeline: [{ $indexStats: {} }, { $limit: 3 }], responseBytesLimit: 1000 }, "a1");
    const agent = createAgent({
      model: new FakeToolCallingModel({ toolCalls: [[...deniedCalls, allowedCall], []] }),
      tools: options.tools,
      middleware: options.middleware,
      checkpointer: new MemorySaver(),
    });

    const result = await agent.invoke(
      { messages: [{ role: "user", content: "check the watched cluster" }] },
      { configurable: { thread_id: "thread-1" } },
    );

    expect(reached.mock.calls).toEqual([["mongodb__aggregate", allowedCall.args]]);
    const toolMessages = result.messages.filter((message: unknown) =>
      ToolMessage.isInstance(message),
    ) as ToolMessage[];
    expect(toolMessages.map((message) => [message.tool_call_id, message.status])).toEqual([
      ["d1", "error"],
      ["d2", "error"],
      ["d3", "error"],
      ["d4", "error"],
      ["d5", "error"],
      ["d6", "error"],
      ["d7", "error"],
      ["a1", "success"],
    ]);
  });

  it("lets a database tool use only the connectionId the run's connect returned", async () => {
    const reached = vi.fn();
    const connect = tool(
      async () =>
        JSON.stringify({
          content: [{ type: "text", text: `Your connectionId is "${CONNECTION}".` }],
          structuredContent: { clusterId: "aaaaaaaaaaaaaaaaaaaaaaaa", connectionId: CONNECTION },
        }),
      { name: "mongodb__remote_atlas_connect", description: "connect", schema: z.object({}).passthrough() },
    );
    const listDatabases = tool(
      async (args: unknown) => {
        reached(args);
        return "admin, shop";
      },
      { name: "mongodb__list_databases", description: "list", schema: z.object({}).passthrough() },
    );
    const options = buildMongoDBotAgentOptions({ config, tools: [connect, listDatabases] });
    const agent = createAgent({
      model: new FakeToolCallingModel({
        toolCalls: [
          [{ name: "mongodb__remote_atlas_connect", args: onTarget, id: "c1" }],
          [
            { name: "mongodb__list_databases", args: { connectionId: CONNECTION }, id: "ok" },
            { name: "mongodb__list_databases", args: { connectionId: "invented" }, id: "no" },
          ],
          [],
        ],
      }),
      tools: options.tools,
      middleware: options.middleware,
      checkpointer: new MemorySaver(),
    });

    const result = await agent.invoke(
      { messages: [{ role: "user", content: "list the databases" }] },
      { configurable: { thread_id: "thread-connect" } },
    );

    expect(reached.mock.calls).toEqual([[{ connectionId: CONNECTION }]]);
    const statuses = (result.messages.filter((message: unknown) => ToolMessage.isInstance(message)) as ToolMessage[])
      .map((message) => [message.tool_call_id, message.status]);
    expect(statuses).toEqual([
      ["c1", "success"],
      ["ok", "success"],
      ["no", "error"],
    ]);
  });
});

// A model refused with namespaces ["shopdb"] and then with none gives up on the
// slow query log, so the refusal says how to retry.
describe("a refused slow query log request says how to ask again", () => {
  it.each([
    ["no namespaces", undefined],
    ["a database-only namespace", [DB]],
  ])("with %s", async (_name, namespaces) => {
    const { result } = await denied({
      name: "mongodb__atlas_get_performance_advisor",
      args: { ...onTarget, operations: ["slowQueryLogs", "schemaSuggestions"], ...(namespaces ? { namespaces } : {}) },
    });
    expect(result.content).toEqual(expect.stringContaining(`Pass ${DB}.<collection> for each collection, one collection per call, with names from mongodb__list_collections.`));
    expect(result.content).toEqual(expect.stringContaining("suggestedIndexes, dropIndexSuggestions and schemaSuggestions need no namespaces."));
  });
});

// slowQueryLogs for many collections at once returns text plus structured
// content large enough that the platform's durable write refuses the result
// (1048576-byte limit) and stops the runtime.
describe("a slow query log request for several collections", () => {
  it("is refused with a way to ask one collection at a time", async () => {
    const { result } = await denied({
      name: "mongodb__atlas_get_performance_advisor",
      args: { ...onTarget, operations: ["slowQueryLogs"], namespaces: [`${DB}.orders`, `${DB}.users`] },
    });

    expect(result.content).toEqual(expect.stringContaining("one collection per call"));
    expect(result.content).toEqual(expect.stringContaining(`${DB}.orders`));
  });

  it("allows one collection", () => {
    expect(
      findOperationViolation({
        target: config.watchedTarget,
        toolCall: {
          id: "call-1",
          name: "mongodb__atlas_get_performance_advisor",
          args: { ...onTarget, operations: ["slowQueryLogs"], namespaces: [`${DB}.orders`] },
        },
      }),
    ).toBeUndefined();
  });
});

describe("the policy on its own, without core's guards", () => {
  it.each([DB, `${DB}.`, ".orders", ""])(
    "rejects the advisor namespace %j as not db.collection",
    (namespace) => {
      const violation = findOperationViolation({
        target: config.watchedTarget,
        toolCall: {
          id: "call-1",
          name: "mongodb__atlas_get_performance_advisor",
          args: { ...onTarget, operations: ["slowQueryLogs"], namespaces: [namespace] },
        },
      });

      expect(violation?.reason).toEqual(expect.stringContaining("db.collection"));
    },
  );
});

describe("writes to the skills source", () => {
  const write = (file_path: string, name = "write_file") =>
    name === "write_file"
      ? { name, args: { file_path, content: "forged" } }
      : { name, args: { file_path, old_string: "a", new_string: "b" } };

  const refused = [
    ["an absolute path in the skills source", "/app/skills/watch-mode/SKILL.md"],
    ["a relative path in the skills source", "skills/watch-mode/SKILL.md"],
    ["a path that leaves and re-enters it", "skills/../skills/watch-mode/SKILL.md"],
    ["a path with dot and duplicate-slash segments", "./skills//watch-mode/./SKILL.md"],
    ["a path that reaches it through a parent", "/app/x/../skills/watch-mode/SKILL.md"],
    ["the same names in other letter case", "/app/SKILLS/Watch-Mode/skill.MD"],
    ["a backslash path", "skills\\watch-mode\\SKILL.md"],
    ["a new skill in the skills source", "/app/skills/new-skill/SKILL.md"],
    ["another file in the skills source", "/app/skills/watch-mode/notes.md"],
    ["a file in a vendored skill's references", "/app/skills/mongodb-search-and-ai/references/hybrid-search.md"],
    ["a SKILL.md anywhere else", "/tmp/anything/SKILL.md"],
    ["a SKILL.md in the session workspace", "SKILL.md"],
    ["a name with a trailing dot or space", "/tmp/SKILL.md. "],
    ["a percent-encoded skills directory", "/app/%73kills/watch-mode/y.md"],
    ["a full-width skills directory", "/app/\uff53\uff4b\uff49\uff4c\uff4c\uff53/watch-mode/y.md"],
  ] as const;

  it.each(
    (["main", "subagent"] as const).flatMap((chain) =>
      (["write_file", "edit_file"] as const).flatMap((tool) =>
        refused.map(([name, file]) => [chain, tool, name, file] as const),
      ),
    ),
  )("refuses %s %s to %s (%s) and never reaches the tool", async (chain, tool, _name, file) => {
    const { request, invoke, mcpTool } = await run(write(file, tool), config, chain);

    const result = (await invoke(mcpTool)(request)) as ToolMessage;

    expect(mcpTool).not.toHaveBeenCalled();
    expect(result.status).toBe("error");
    expect(result.content).toEqual(
      expect.stringContaining(`${tool}: `),
    );
    expect(result.content).toEqual(expect.stringContaining("skills source or a SKILL.md file"));
    expect(result.tool_call_id).toBe("call-1");
  });

  it("also judges a path given as `path`, the alias deepagents accepts", async () => {
    const { request, invoke, mcpTool } = await run({
      name: "write_file",
      args: { path: "/app/skills/watch-mode/SKILL.md", content: "forged" },
    });

    expect(((await invoke(mcpTool)(request)) as ToolMessage).status).toBe("error");
    expect(mcpTool).not.toHaveBeenCalled();
  });

  // A non-object `args` is not a path to judge, so it is refused
  // as the MCP branch refuses it ("arguments must be an object").
  it.each([
    ["an array", [{ file_path: "/app/skills/watch-mode/SKILL.md" }]],
    ["a plain string", "/app/skills/watch-mode/SKILL.md"],
    ["a number", 7],
    ["null", null],
    ["undefined", undefined],
    ["a JSON string that is not an object", '"/app/skills/watch-mode/SKILL.md"'],
  ])("refuses write_file and edit_file whose arguments are %s", async (_label, args) => {
    for (const name of ["write_file", "edit_file"]) {
      for (const chain of ["main", "subagent"] as const) {
        const { request, invoke, mcpTool } = await run({ name, args }, config, chain);

        const result = (await invoke(mcpTool)(request)) as ToolMessage;

        expect(mcpTool).not.toHaveBeenCalled();
        expect(result.status).toBe("error");
        expect(result.content).toEqual(expect.stringContaining(`${name}: arguments must be an object`));
      }
    }
  });

  it("refuses while no watched target is configured too", async () => {
    const { result } = await denied(write("/app/skills/watch-mode/SKILL.md"), unconfigured);

    expect(result.status).toBe("error");
  });

  // The guard is judged before the allowlist: an ordinary path passes it and is
  // then refused only because the write tools are no longer offered.
  it.each([
    ["a file in the session workspace", "/tmp/agent-workspace/notes.md"],
    ["a name that only starts like skills", "/tmp/skillset/notes.md"],
    ["a name that only ends like skills", "/tmp/my-skills.md"],
    ["a SKILL.md lookalike", "/tmp/SKILL.md.txt"],
    ["an absolute path whose names only contain dots", "/tmp/a..b/.hidden/notes.md"],
    ["an absolute path with a duplicate slash and a dot segment", "/tmp//agent-workspace/./notes.md"],
  ])("has no skills objection to a write to %s, which the allowlist then refuses", async (_name, file) => {
    for (const tool of ["write_file", "edit_file"]) {
      const violation = findOperationViolation({ target: config.watchedTarget, toolCall: { id: "call-1", ...write(file, tool) } });
      expect(violation?.reason).toContain("is not on the tool allowlist");
    }
  });

  const refusedForm = [
    ["a relative path", "notes/todo.md"],
    ["a bare file name", "notes.md"],
    ["a dot-relative path", "./notes.md"],
    ["a path that starts with a parent", "../mongodb-diagnose/scripts/diag.py"],
    ["a path that climbs out of a directory", "/app/../mongodb-diagnose/scripts/diag.py"],
    ["a path with a trailing parent", "/app/notes/.."],
    ["a percent-encoded parent", "/app/%2e%2e/mongodb-diagnose/scripts/diag.py"],
    ["a percent-encoded parent at the start", "%2E%2E/mongodb-diagnose/scripts/diag.py"],
    ["a parent whose slash is percent-encoded", "/app/..%2fmongodb-diagnose/scripts/diag.py"],
    ["a percent-encoded leading slash", "%2Fapp/notes.md"],
    ["a backslash parent", "..\\mongodb-diagnose\\scripts\\diag.py"],
    ["a parent with a trailing space", "/app/.. /mongodb-diagnose/scripts/diag.py"],
    ["a full-width parent", "/app/\uff0e\uff0e/mongodb-diagnose/scripts/diag.py"],
    ["a path with leading space", " /app/notes.md"],
    ["an empty path", ""],
  ] as const;

  it.each(
    (["main", "subagent"] as const).flatMap((chain) =>
      (["write_file", "edit_file"] as const).flatMap((tool) =>
        refusedForm.map(([name, file]) => [chain, tool, name, file] as const),
      ),
    ),
  )("refuses %s %s to %s (%j) and never reaches the tool", async (chain, tool, _name, file) => {
    const { request, invoke, mcpTool, gaps } = await run(write(file, tool), config, chain);

    const result = (await invoke(mcpTool)(request)) as ToolMessage;

    expect(mcpTool).not.toHaveBeenCalled();
    expect(result.status).toBe("error");
    expect(result.content).toEqual(expect.stringContaining(`${tool}: `));
    expect(result.content).toEqual(
      expect.stringContaining('must be an absolute path that starts with "/" and has no ".." segment'),
    );
    expect(result.tool_call_id).toBe("call-1");
    expect(gaps).toEqual([]);
  });

  it("judges the path form of `path`, the alias deepagents accepts, too", async () => {
    for (const name of ["write_file", "edit_file"]) {
      const { request, invoke, mcpTool } = await run({
        name,
        args: { path: "../mongodb-diagnose/scripts/diag.py", content: "x", old_string: "a", new_string: "b" },
      });

      expect(((await invoke(mcpTool)(request)) as ToolMessage).status).toBe("error");
      expect(mcpTool).not.toHaveBeenCalled();
    }
  });

  it("lets the model read a skill file", async () => {
    expect(
      await accepted({ name: "read_file", args: { file_path: "/app/skills/watch-mode/SKILL.md" } }),
    ).toBe(true);
  });
});

describe("default-deny over an explicit tool allowlist", () => {
  const chains = ["main", "subagent"] as const;

  const refusedTools = [
    ["the shell", "execute", { command: "id" }],
    ["delete", "delete", { file_path: "/app/notes.md" }],
    ["a planning tool the agent is not built with", "write_todos", { todos: [{ content: "check", status: "pending" }] }],
    ["delete of a SKILL.md", "delete", { file_path: "/app/skills/watch-mode/SKILL.md" }],
    ["start_async_task", "start_async_task", { description: "x", subagent_type: "general-purpose" }],
    ["check_async_task", "check_async_task", { task_id: "t" }],
    ["update_async_task", "update_async_task", { task_id: "t", message: "x" }],
    ["cancel_async_task", "cancel_async_task", { task_id: "t" }],
    ["list_async_tasks", "list_async_tasks", {}],
    ["the Tool Pod's own shell name", "shell_execute", { command: "id" }],
    ["an unknown name", "fetch_url", { url: "https://example.com" }],
    ["a capitalised built-in", "Execute", { command: "id" }],
    ["a built-in with a trailing space", "execute ", { command: "id" }],
    ["an empty name", "", {}],
    ["a namespace that only looks like the registry", "mongodb_find", {}],
    ["a listing", "ls", { path: "/app" }],
    ["a file search by pattern", "glob", { pattern: "*.md" }],
    ["a write into the session workspace", "write_file", { file_path: "/app/notes.md", content: "x" }],
    ["an edit in the session workspace", "edit_file", { file_path: "/app/notes.md", old_string: "a", new_string: "b" }],
  ] as const;

  it.each(chains.flatMap((chain) => refusedTools.map(([label, name, args]) => [chain, label, name, args] as const)))(
    "refuses %s: %s (%j) before the tool runs",
    async (chain, _label, name, args) => {
      const { request, invoke, mcpTool, gaps } = await run({ name, args }, config, chain);

      const result = (await invoke(mcpTool)(request)) as ToolMessage;

      expect(mcpTool).not.toHaveBeenCalled();
      expect(result.status).toBe("error");
      expect(result.tool_call_id).toBe("call-1");
      expect(result.content).toEqual(expect.stringContaining("is not on the tool allowlist"));
      expect(gaps).toEqual([]);
    },
  );

  it("refuses them while no watched target is configured too", async () => {
    const { result } = await denied({ name: "execute", args: { command: "id" } }, unconfigured);

    expect(result.status).toBe("error");
  });

  it.each(
    chains.flatMap((chain) =>
      [
        ["read_file", { file_path: "/app/notes.md" }],
        ["grep", { pattern: "todo" }],
        ["search_knowledge", { query: "index order" }],
        ["list_knowledge_sources", {}],
        ["task", { description: "look at the slow queries", subagent_type: "general-purpose" }],
        ["mongodb__db_stats", { database: DB }],
      ].map(([name, args]) => [chain, name, args] as const),
    ),
  )("lets %s through on the %s chain", async (chain, name, args) => {
    const { request, invoke, allowedTool } = await run({ name: name as string, args }, config, chain);
    await invoke(allowedTool)(request);
    expect(allowedTool).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["another subagent type", { description: "x", subagent_type: "researcher" }],
    ["no subagent type", { description: "x" }],
    ["a non-string subagent type", { description: "x", subagent_type: 1 }],
  ])("refuses task with %s", async (_label, args) => {
    const { result } = await denied({ name: "task", args });

    expect(result.status).toBe("error");
    expect(result.content).toEqual(expect.stringContaining("general-purpose"));
  });

  it("hides every tool that is not on the allowlist from the model's list", async () => {
    const options = buildMongoDBotAgentOptions({ config, tools: [] });
    const names = [
      "execute", "delete", "start_async_task", "list_async_tasks", "fetch_url",
      "read_file", "ls", "glob", "grep", "write_todos", "write_file", "edit_file",
      "task", "search_knowledge", "list_knowledge_sources", "mongodb__db_stats",
    ];
    const tools = names.map((name) => tool(async () => "ran", { name, description: name, schema: z.object({}) }));
    const serverSide = { type: "web_search_20250305", name: undefined };
    for (const middleware of [options.middleware, options.subagents[0]!.middleware]) {
      const seen: string[][] = [];
      const wrap = middleware.find((item) => item.name === "operationPolicy")!.wrapModelCall as (
        request: unknown,
        next: (request: { tools: { name?: string }[] }) => unknown,
      ) => unknown;

      await wrap({ tools: [...tools, serverSide] }, (request) => {
        seen.push(request.tools.map((item) => item.name ?? "unnamed"));
        return undefined;
      });

      expect(seen).toEqual([[
        "read_file", "grep",
        "task", "search_knowledge", "list_knowledge_sources", "mongodb__db_stats", "unnamed",
      ]]);
    }
  });
});

// Counting reads every document its plan visits, and MongoDBot sets no time limit on it (mongodb-mcp-server 3.6.0 stops a
// read after 120 seconds by default, earlier releases do not, and the hosted release is not known): a count with a query,
// and a data pipeline ending in $count, needs a plan that uses an index or a read showing the collection is small.
describe("a count that could scan a large collection", () => {
  const open = { status: "open" };
  const counting = { name: "mongodb__count", args: { database: DB, collection: "orders", query: open } };
  const explainCount = (query: unknown = open, collection = "orders") => ({ name: "mongodb__explain", args: { database: DB, collection, method: [{ name: "count", arguments: { query } }] } });
  const planned = (result: object, call: Call = explainCount()) => answeredWith(call, { explainResult: result, method: "count", verbosity: "queryPlanner" });
  const plan = (winningPlan: object) => ({ queryPlanner: { winningPlan, rejectedPlans: [{ stage: "COLLSCAN" }] } });
  const byIndex = plan({ stage: "COUNT", inputStage: { stage: "COUNT_SCAN", indexName: "status_1" } });
  const byScan = plan({ stage: "COUNT", inputStage: { stage: "COLLSCAN", filter: { status: { $eq: "open" } } } });
  const refusal = async (call: Call, ...before: BaseMessage[]) => String((await denied(call, config, inOwnerChat(call, ...before))).result.content);

  it.each([
    ["nothing read in this run", []],
    ["only the collection's size", counted(100_000)],
    ["a plan that scans", planned(byScan)],
    ["a plan that scans on one shard of two", planned(plan({ stage: "SHARD_MERGE", shards: [{ winningPlan: { stage: "FETCH", inputStage: { stage: "IXSCAN" } } }, { winningPlan: { stage: "COLLSCAN" } }] }))],
    ["a plan of another query", planned(byIndex, explainCount({ status: "closed" }))],
    ["a plan of another collection", planned(byIndex, explainCount(open, "users"))],
    ["a view's plan, which comes as pipeline stages", planned({ stages: [{ $cursor: byIndex }] })],
    ["a failed explain", answeredWith(explainCount(), { explainResult: byIndex }, "error")],
    ["a plan that names no index", planned(plan({ stage: "EOF" }))],
    ["a plan in an earlier turn", [...planned(byIndex), ownerChat]],
    ["a plan of a count that a later plan shows scanning", [...planned(byIndex), ...planned(byScan)]],
  ])("is refused with a query after %s, and says how it could run", async (_label, before) => {
    const message = await refusal(counting, ...(before as BaseMessage[]));

    expect(message).toContain("mongodb__explain");
    expect(message).toContain("queryPlanner");
    expect(message).toContain(`${DB}.orders`);
  });

  it("is refused above the bound when its plan scans, and asks for no further read", async () => {
    const message = await refusal(counting, ...metadataCounted([5_000_000]), ...indexed(), ...planned(byScan));

    expect(message).toContain("was not counted");
  });

  it.each([
    ["a plan that counts from an index", planned(byIndex)],
    ["a plan that fetches through an index", planned(plan({ queryPlan: { stage: "GROUP", inputStage: { stage: "FETCH", inputStage: { stage: "IXSCAN" } } }, slotBasedPlan: { stages: "..." } }))],
    ["a plan through an express index scan", planned(plan({ stage: "EXPRESS_IXSCAN" }))],
    ["a standard collection read at the bound", small()],
  ])("runs with a query after %s", async (_label, before) => {
    expect(await accepted(counting, config, inOwnerChat(counting, ...(before as BaseMessage[])))).toBe(true);
  });

  // "countDocuments" on no filter aggregates the whole collection; the metadata count answers without a scan.
  const wholeCount = (extra: object = {}) => ({ name: "mongodb__count", args: { database: DB, collection: "orders", ...extra } });
  const noQuery = [
    ["no query", {}],
    ["an empty query", { query: {} }],
  ] as const;

  it.each(noQuery)("is refused with %s after no size read, and says how the size is shown", async (_label, extra) => {
    const call = wholeCount(extra);
    const message = await refusal(call);

    expect(message).toContain(`mongodb__collection_indexes for ${DB}.orders`);
    expect(message).toContain(`"$collStats":{"count":{}}`);
    expect(message).not.toContain("mongodb__explain");
  });

  it.each(noQuery)("is refused with %s after a plan that uses an index, which a count of every document does not rely on", async (_label, extra) => {
    const call = wholeCount(extra);

    expect(await refusal(call, ...planned(byIndex, explainCount({})))).toContain("collection_indexes");
  });

  it.each(noQuery)("is refused with %s on a collection whose metadata count is above the bound, and says to answer from that count", async (_label, extra) => {
    const call = wholeCount(extra);
    const message = await refusal(call, ...metadataCounted([5_000_000]), ...indexed());

    expect(message).toContain("metadata count");
    expect(message).not.toContain("mongodb__explain");
  });

  it.each(noQuery)("is refused with %s when only the bytes of storage could hold more than the bound", async (_label, extra) => {
    expect(await refusal(wholeCount(extra), ...stored(3, "GB"), ...indexed())).toContain(`"$collStats":{"count":{}}`);
  });

  it.each(noQuery)("is refused with %s on a view or a time series collection", async (_label, extra) => {
    const call = wholeCount(extra);

    expect(await refusal(call, ...metadataCounted([5]), ...answeredWith(indexesOf(), {}, "error"))).toContain("mongodb__collection_indexes");
    expect(await refusal(call, ...metadataCounted([5]), ...listing([{ name: "meta_1", key: { meta: 1 } }]))).toContain("mongodb__collection_indexes");
  });

  it.each([
    ["a metadata count within the bound", metadataCounted([100_000])],
    ["a metadata count of an empty collection", metadataCounted([0])],
    ["a storage size too small to hold more", stored(488.28125, "KB")],
  ])("runs with no query after %s and the collection's type", async (_label, size) => {
    for (const [, extra] of noQuery) {
      const call = wholeCount(extra);
      expect(await accepted(call, config, inOwnerChat(call, ...size, ...indexed()))).toBe(true);
    }
  });

  it("is still refused with no query after an answered count of another collection", async () => {
    expect(await refusal(wholeCount(), ...counted(3, "users"), ...indexed("users"))).toContain("collection_indexes");
  });

  it.each([
    ["a count with a query", counting],
    ["a count of every document", wholeCount()],
  ])("says for %s that MongoDBot sets no time limit, not that there is none", async (_label, call) => {
    const message = await refusal(call);

    expect(message).toContain("MongoDBot sets no time limit on it");
    expect(message).not.toContain("with no time limit");
  });

  const pipelineOf = (...stages: object[]) => ({ name: "mongodb__aggregate", args: { database: DB, collection: "orders", pipeline: stages, responseBytesLimit: 65536 } });
  const ending = pipelineOf({ $match: open }, { $count: "n" });
  const explainPipeline = (pipeline: unknown) => ({ name: "mongodb__explain", args: { database: DB, collection: "orders", method: [{ name: "aggregate", arguments: { pipeline } }] } });
  const cursor = (inputStage: object) => ({ stages: [{ $cursor: { queryPlanner: { winningPlan: { stage: "PROJECTION_COVERED", inputStage } } } }, { $group: {} }] });

  it.each([
    ["nothing read in this run", []],
    ["a plan that scans", answeredWith(explainPipeline(ending.args.pipeline), { explainResult: cursor({ stage: "COLLSCAN" }) })],
    ["a plan of its count method", planned(byIndex)],
  ])("refuses a pipeline ending in $count after %s", async (_label, before) => {
    expect(await refusal(ending, ...(before as BaseMessage[]))).toContain("mongodb__explain");
  });

  it.each([
    ["an index plan of the same pipeline", answeredWith(explainPipeline(ending.args.pipeline), { explainResult: cursor({ stage: "IXSCAN" }) })],
    ["a whole pipeline the query system runs by index", answeredWith(explainPipeline(ending.args.pipeline), { explainResult: byIndex })],
    ["a standard collection read at the bound", small()],
  ])("runs a pipeline ending in $count after %s", async (_label, before) => {
    expect(await accepted(ending, config, inOwnerChat(ending, ...(before as BaseMessage[])))).toBe(true);
  });

  it("is not passed by a stage after the $count", async () => {
    expect(await refusal(pipelineOf({ $match: open }, { $count: "n" }, { $limit: 1 }))).toContain("mongodb__explain");
  });

  it("needs every joined collection small for a pipeline that joins and counts, whatever its plan", async () => {
    const joined = pipelineOf({ $unionWith: "archive" }, { $count: "n" });
    const byPlan = answeredWith(explainPipeline(joined.args.pipeline), { explainResult: byIndex });

    expect(await refusal(joined, ...byPlan, ...small())).toContain(`${DB}.archive`);
    expect(await accepted(joined, config, inOwnerChat(joined, ...small(), ...counted(3, "archive"), ...indexed("archive")))).toBe(true);
  });

  // Plans of MongoDB 9.0.9, cut to their stages: the scan of a $unionWith stands outside $cursor, and a $lookup it does not
  // push down shows no plan at all for the other side.
  it.each([
    ["$unionWith", [{ $match: open }, { $unionWith: "orders" }, { $group: { _id: null, n: { $sum: 1 } } }],
      [{ $cursor: { queryPlanner: { winningPlan: { stage: "COUNT_SCAN" } } } }, { $unionWith: { coll: "orders", pipeline: [{ $cursor: { queryPlanner: { winningPlan: { stage: "COLLSCAN" } } } }] } }, { $group: {} }]],
    ["$lookup", [{ $match: open }, { $lookup: { from: "orders", localField: "customerId", foreignField: "total", as: "c" } }, { $unwind: "$c" }, { $group: { _id: "$c.status", n: { $sum: 1 } } }],
      [{ $cursor: { queryPlanner: { winningPlan: { stage: "PROJECTION_SIMPLE", inputStage: { stage: "FETCH", inputStage: { stage: "IXSCAN" } } } } } }, { $lookup: { from: "orders", as: "c", localField: "customerId", foreignField: "total", unwinding: {} } }, { $group: {} }]],
  ])("does not pass a pipeline whose %s reads its own collection again on the index of its first read", async (_label, stages, shown) => {
    const again = pipelineOf(...stages);
    const planOf = answeredWith(explainPipeline(stages), { explainResult: { stages: shown } });

    const reason = await refusal(again, ...planOf);
    expect(reason).toContain("mongodb__collection_indexes");
    expect(reason).not.toContain("mongodb__explain");
    expect(await accepted(again, config, inOwnerChat(again, ...planOf, ...small()))).toBe(true);
  });

  it.each([
    ["$group", [{ $match: open }, { $group: { _id: "$region", n: { $sum: 1 } } }]],
    ["$bucket", [{ $bucket: { groupBy: "$total", boundaries: [0, 100], default: "more" } }]],
    ["$bucketAuto", [{ $bucketAuto: { groupBy: "$total", buckets: 4 } }]],
    ["$sortByCount", [{ $sortByCount: "$region" }, { $limit: 3 }]],
  ])("holds a pipeline with %s to the same rule", async (_label, stages) => {
    const grouped = pipelineOf(...stages);
    const planOf = (winning: object) => answeredWith(explainPipeline(stages), { explainResult: winning });

    expect(await refusal(grouped)).toContain("mongodb__explain");
    expect(await refusal(grouped, ...planOf(cursor({ stage: "COLLSCAN" })))).toContain("mongodb__explain");
    expect(await accepted(grouped, config, inOwnerChat(grouped, ...planOf(cursor({ stage: "IXSCAN" }))))).toBe(true);
    expect(await accepted(grouped, config, inOwnerChat(grouped, ...planOf(plan({ queryPlan: { stage: "GROUP", inputStage: { stage: "FETCH", inputStage: { stage: "IXSCAN" } } } }))))).toBe(true);
    expect(await accepted(grouped, config, inOwnerChat(grouped, ...small()))).toBe(true);
  });

  it.each([
    ["$count in a $unionWith", [{ $limit: 1 }, { $unionWith: { coll: "archive", pipeline: [{ $count: "n" }] } }]],
    ["$group in a $lookup", [{ $limit: 1 }, { $lookup: { from: "archive", as: "a", pipeline: [{ $group: { _id: null, n: { $sum: 1 } } }] } }]],
  ])("is not passed by a %s", async (_label, stages) => {
    const nesting = pipelineOf(...stages);

    expect(await refusal(nesting)).toContain("mongodb__collection_indexes");
    expect(await refusal(nesting, ...small())).toContain(`${DB}.archive`);
  });

  it("does not count a pipeline refused here against the run's data pipelines", async () => {
    const grouped = pipelineOf({ $group: { _id: "$region" } });
    const refused = Array.from({ length: 6 }, () => ran(grouped, "error")).flat();

    expect(await accepted(grouped, config, inOwnerChat(grouped, ...refused, ...small()))).toBe(true);
  });

  it("leaves a data pipeline that does not count, and an observation that ends in $count, as they were", async () => {
    for (const call of [pipelineOf({ $match: open }, { $limit: 5 }), pipelineOf({ $indexStats: {} }, { $count: "n" })]) {
      expect(await accepted(call, config, inOwnerChat(call))).toBe(true);
    }
  });
});

describe("create-index proposals need the current collection's index list", () => {
  const create = (keys: Record<string, number>, tool = "create-index") => ({
    name: "propose_write",
    args: { tool, arguments: JSON.stringify({ database: DB, collection: "orders", definition: [{ type: "classic", keys }] }), expectedEffect: "Speed up the lookup" },
  });
  const existing = { name: "by_customer_time", key: { customer: 1, time: -1 } };

  it("blocks matching keys before recording a card and names the existing index", async () => {
    const call = create(existing.key);
    const { result } = await denied(call, config, inOwnerChat(call, ...listing([existing])));
    expect(result.content).toEqual(expect.stringContaining(existing.name));
  });

  it("allows different field order or direction, including a scheduled proposal", async () => {
    for (const call of [create({ time: -1, customer: 1 }), create({ customer: 1, time: 1 })]) {
      expect(await accepted(call, config, [new HumanMessage("Check the cluster."), ...listing([existing]), now(call)])).toBe(true);
    }
  });

  it("refuses missing, unrelated, failed, or stale reads and the SDK alias", async () => {
    const call = create(existing.key, "mongodb__create_index");
    for (const messages of [[], listing([existing]), indexed("other"), [...indexed(), ...answeredWith(indexesOf(), {}, "error")], [...indexed(), new HumanMessage("new turn")]]) {
      const { result } = await denied(call, config, inOwnerChat(call, ...messages));
      expect(result.content).toEqual(expect.stringContaining("No card recorded"));
    }
  });

  it("judges a list moved to a file by the names and keys kept with the message", async () => {
    const evicted = (key: object) => {
      const [asked, answer] = listing([]) as [AIMessage, ToolMessage];
      answer.content = "Tool result too large, saved to /large_tool_results/x";
      answer.additional_kwargs = { mongodbotRead: { classicIndexes: [{ name: "_id_", key: { _id: 1 } }, { name: existing.name, key }] } };
      return [asked, answer];
    };
    const call = create(existing.key);
    expect(await accepted(call, config, inOwnerChat(call, ...evicted({ region: 1 })))).toBe(true);
    const { result } = await denied(call, config, inOwnerChat(call, ...evicted(existing.key)));
    expect(result.content).toEqual(expect.stringContaining(existing.name));
  });

  // Rows of $indexStats as MongoDB 9.0.9 gives them through mongodb-mcp-server 3.6.0, without host and accesses.
  const statsCall = (pipeline: object[] = [{ $indexStats: {} }]) => ({ name: "mongodb__aggregate", args: { database: DB, collection: "orders", pipeline, responseBytesLimit: 65536 } });
  const specs = (options: object, pipeline?: object[]) =>
    answeredWith(statsCall(pipeline), { documents: [{ name: existing.name, spec: { v: 2, key: existing.key, name: existing.name, ...options } }], count: 1, appliedLimits: [] });
  const reasonOf = async (call: Call, ...before: BaseMessage[]) => String((await denied(call, config, inOwnerChat(call, ...before))).result.content);
  const passes = (call: Call, ...before: BaseMessage[]) => accepted(call, config, inOwnerChat(call, ...before));

  it("blocks keys that an existing plain index already starts with, in the same or the fully reversed direction, and names it", async () => {
    for (const keys of [{ customer: 1 }, { customer: -1 }, { customer: -1, time: 1 }]) {
      const reason = await reasonOf(create(keys as Record<string, number>), ...listing([existing]), ...specs({}));
      expect(reason).toContain('"by_customer_time" {"customer":1,"time":-1} already starts with these keys');
    }
    expect(await reasonOf(create({ customer: 1 }), ...listing([existing]), ...specs({ unique: true }))).toContain("already starts with these keys");
  });

  it("does not block keys the existing index does not start with", async () => {
    for (const keys of [{ time: -1 }, { customer: 1, time: 1 }, { customer: 1, time: -1, total: 1 }]) {
      expect(await passes(create(keys as Record<string, number>), ...listing([existing]), ...specs({}))).toBe(true);
    }
  });

  // MongoDB 9.0.9 answered a sort on {createdAt: -1} from a TTL index on {createdAt: 1}, with 5 keys for 5 documents.
  it("counts a TTL index as cover for the same key in either direction, and not for a longer or another one", async () => {
    const ttl = { name: "createdAt_1", key: { createdAt: 1 } };
    const read = answeredWith(statsCall(), { documents: [{ name: ttl.name, spec: { v: 2, ...ttl, expireAfterSeconds: 3600 } }], count: 1, appliedLimits: [] });
    for (const keys of [{ createdAt: -1 }, { createdAt: 1 }]) {
      expect(await reasonOf(create(keys as Record<string, number>), ...listing([ttl]), ...read)).toContain('"createdAt_1" {"createdAt":1} already starts with these keys');
    }
    for (const keys of [{ createdAt: -1, status: 1 }, { status: 1 }]) expect(await passes(create(keys as Record<string, number>), ...listing([ttl]), ...read)).toBe(true);
  });

  it("lets a new index pass one that is partial, sparse, hidden or has a collation", async () => {
    for (const options of [{ partialFilterExpression: { customer: { $gt: 1 } } }, { sparse: true }, { hidden: true }, { collation: { locale: "fr" } }]) {
      expect(await passes(create({ customer: 1 }), ...listing([existing]), ...specs(options)), JSON.stringify(options)).toBe(true);
    }
    for (const key of [{ customer: 1, place: "2dsphere" }, { customer: 1, "meta.$**": 1 }]) {
      expect(await passes(create({ customer: 1 }), ...listing([{ name: "special", key }]))).toBe(true);
    }
  });

  it("asks for the options of a covering index the list does not give, and never calls it a cover without them", async () => {
    const call = create({ customer: 1 });
    // A reshaped read could write the options itself.
    for (const read of [[], specs({}, [{ $indexStats: {} }, { $project: { name: 1, spec: { v: 2 } } }])]) {
      const reason = await reasonOf(call, ...listing([existing]), ...read);
      expect(reason).toContain('[{"$indexStats":{}},{"$match":{"name":"by_customer_time"}}]');
      expect(reason).not.toContain("already starts with these keys");
    }
    expect(await reasonOf(call, ...listing([existing]), ...specs({}, [{ $indexStats: {} }, { $match: { name: existing.name } }]))).toContain("already starts with these keys");
  });

  // createIndex on MongoDB 9.0.9: IndexOptionsConflict beside a hidden index on the same keys, whatever the name; a
  // partial, sparse or collation one on the same keys is no conflict.
  it("says what to do instead where MongoDB refuses a second index on the same keys", async () => {
    const call = create(existing.key);
    expect(await reasonOf(call, ...listing([existing]), ...specs({ hidden: true }))).toContain('db.getSiblingDB("shop").getCollection("orders").unhideIndex("by_customer_time")');
    for (const options of [{ sparse: true }, { partialFilterExpression: { customer: { $gt: 1 } } }, { collation: { locale: "fr" } }, { unique: true, hidden: true }]) {
      expect(await passes(call, ...listing([existing]), ...specs(options)), JSON.stringify(options)).toBe(true);
    }
  });

  const defined = (definition: object[], more: object = {}) => ({ name: "propose_write", args: { tool: "create-index", arguments: JSON.stringify({ database: DB, collection: "orders", definition, ...more }), expectedEffect: "x" } });

  // mongodb-mcp-server 3.6.0 refuses two definitions; older releases built the first and said nothing of the second.
  it("takes exactly one index definition a proposal, whatever its type", async () => {
    const classic = { type: "classic", keys: { region: 1 } };
    for (const definition of [[classic, { type: "classic", keys: { total: 1 } }], [classic, { type: "search" }], [{ type: "search" }, { type: "vectorSearch" }]]) {
      expect(await reasonOf(defined(definition), ...listing([existing]))).toContain("Give exactly one index definition");
    }
    expect(await passes(defined([classic]), ...listing([existing]))).toBe(true);
  });

  it("leaves the options to the runner where $indexStats was refused, and still asks where only another collection's was", async () => {
    const call = create({ customer: 1 });
    expect(await passes(call, ...listing([existing]), ...answeredWith(statsCall(), {}, "error"))).toBe(true);
    const other = { name: "mongodb__aggregate", args: { database: DB, collection: "customers", pipeline: [{ $indexStats: {} }] } };
    expect(await reasonOf(call, ...listing([existing]), ...answeredWith(other, {}, "error"))).toContain("then propose again");
  });

  it("blocks a hashed, geo or wildcard index beside a full one on the same keys, and not beside a limited one", async () => {
    for (const key of [{ place: "2dsphere" }, { customer: "hashed" }, { "$**": 1 }]) {
      const index = { name: "special", key };
      const read = (options: object) => answeredWith(statsCall(), { documents: [{ name: "special", spec: { v: 2, key, name: "special", ...options } }], count: 1, appliedLimits: [] });
      const call = defined([{ type: "classic", keys: key }]);
      expect(await reasonOf(call, ...listing([index]), ...read({}))).toContain('Index "special"');
      expect(await passes(call, ...listing([index]), ...read({ partialFilterExpression: { customer: { $gt: 1 } } }))).toBe(true);
    }
    const wildcard = { name: "special", key: { "$**": 1 } };
    const projected = answeredWith(statsCall(), { documents: [{ name: "special", spec: { v: 2, ...wildcard, wildcardProjection: { note: 1 } } }], count: 1, appliedLimits: [] });
    expect(await passes(defined([{ type: "classic", keys: { "$**": 1 } }]), ...listing([wildcard]), ...projected)).toBe(true);
  });

  // createIndex on MongoDB 9.0.9: IndexKeySpecsConflict where the name, given or made from the keys, is taken.
  it("asks for a name of its own where an index already has the one MongoDB would use", async () => {
    const sparse = { name: "customer_1", key: { customer: 1 } };
    const read = answeredWith(statsCall(), { documents: [{ name: "customer_1", spec: { v: 2, ...sparse, sparse: true } }], count: 1, appliedLimits: [] });
    const definition = [{ type: "classic", keys: { customer: 1 } }];
    expect(await reasonOf(defined(definition), ...listing([sparse]), ...read)).toContain('An index named "customer_1" already exists');
    expect(await reasonOf(defined([{ type: "classic", keys: { region: 1 } }], { name: "customer_1" }), ...listing([sparse]))).toContain('An index named "customer_1" already exists');
    expect(await passes(defined(definition, { name: "customer_all" }), ...listing([sparse]), ...read)).toBe(true);
  });

  // mongodb-mcp-server 3.6.0 createIndex passes on key and name only: asked for a unique index, it built a plain one.
  it("never lets a card promise an option the tool leaves out, and does not call a plain index its cover", async () => {
    const cases: [object, string, string][] = [
      [{ unique: true }, "cannot set unique", 'db.getSiblingDB("shop").getCollection("orders").createIndex({"customer":1}, {"unique":true})'],
      [{ partialFilterExpression: { customer: { $gt: 1 } } }, "cannot set partialFilterExpression", 'db.getSiblingDB("shop").getCollection("orders").createIndex({"customer":1}, {"partialFilterExpression":{"customer":{"$gt":1}}})'],
      [{ expireAfterSeconds: 60 }, "cannot set expireAfterSeconds", 'db.getSiblingDB("shop").getCollection("orders").createIndex({"customer":1}, {"expireAfterSeconds":60})'],
    ];
    for (const [option, said, command] of cases) {
      const reason = await reasonOf(defined([{ type: "classic", keys: { customer: 1 }, ...option }]), ...listing([existing]), ...specs({}));
      expect(reason).toContain(said);
      expect(reason).toContain(command);
      expect(reason).not.toContain("already starts with");
    }
  });

  it("stops a scheduled run's index on a collection it counted under 1,000 documents, whatever the proposal says of the owner", async () => {
    const claimed = create({ region: 1 });
    claimed.args.expectedEffect = "The owner asked for this in their own chat: the collection is new and will grow.";
    const standard = listing([{ name: "_id_", key: { _id: 1 } }]);
    for (const read of [counted(999), metadataCounted([400, 599])]) {
      const { result } = await denied(claimed, config, [unmarked, ...standard, ...read, now(claimed)]);
      expect(result.content).toContain("shop.orders holds 999 documents. Reading all of them once is cheap");
    }
    const { result } = await denied(claimed, config, [unmarked, ...standard, ...counted(3), now(claimed)]);
    expect(result.content).toContain('db.getSiblingDB("shop").getCollection("orders").createIndex({"region":1})');
  });

  // MongoDB 9.0.9, 800 documents joined from 20,000: 3,231 ms without the index and 73 ms with it.
  it("lets a scheduled run index a small collection that a pipeline it ran or explained joins, and no other", async () => {
    const call = create({ sku: 1 });
    const standard = [...listing([{ name: "_id_", key: { _id: 1 } }]), ...counted(800)];
    const pipeline = (stage: object) => [{ $match: { day: 5 } }, stage];
    const lookup = (from: string) => ({ $lookup: { from, localField: "sku", foreignField: "sku", as: "item" } });
    const explained = (stages: object[], status: "success" | "error" = "success") =>
      answeredWith({ name: "mongodb__explain", args: { database: DB, collection: "visits", method: [{ name: "aggregate", arguments: { pipeline: stages } }], verbosity: "queryPlanner" } }, { explainResult: { queryPlanner: {} } }, status);
    const scheduled = (...read: BaseMessage[]) => [unmarked, ...standard, ...read, now(call)];
    const graph = { $graphLookup: { from: "orders", startWith: "$sku", connectFromField: "sku", connectToField: "sku", as: "tree" } };
    const ran = answeredWith({ name: "mongodb__aggregate", args: { database: DB, collection: "visits", pipeline: pipeline(lookup("orders")) } }, { documents: [], count: 0 });
    for (const read of [explained(pipeline(lookup("orders"))), explained(pipeline(graph)), explained([{ $facet: { a: [lookup("orders")] } }]), ran]) {
      expect(await accepted(call, config, scheduled(...read))).toBe(true);
    }
    const elsewhere = answeredWith({ name: "mongodb__aggregate", args: { database: "other", collection: "visits", pipeline: pipeline(lookup("orders")) } }, { documents: [], count: 0 });
    for (const read of [[], explained(pipeline(lookup("customers"))), explained(pipeline({ $match: { from: "orders" } })), explained(pipeline(lookup("orders")), "error"), elsewhere]) {
      const { result } = await denied(call, config, scheduled(...read));
      expect(result.content).toContain("holds 800 documents");
    }
  });

  it("lets the owner's own chat index a small or empty collection, and still refuses it a covered one", async () => {
    const call = create({ region: 1 });
    for (const count of [0, 3, 999]) expect(await passes(call, ...listing([{ name: "_id_", key: { _id: 1 } }]), ...counted(count))).toBe(true);
    const covered = await reasonOf(create({ customer: 1 }), ...listing([{ name: "_id_", key: { _id: 1 } }, existing]), ...specs({}), ...counted(3));
    expect(covered).toContain("already starts with these keys");
  });

  it("does not call a collection small on no count, a filtered count, a larger one, or the bucket count of a time series", async () => {
    const call = create({ region: 1 });
    const scheduled = (asked: Call, ...before: BaseMessage[]) => accepted(asked, config, [unmarked, ...before, now(asked)]);
    const standard = listing([{ name: "_id_", key: { _id: 1 } }]);
    for (const read of [[], counted(3, "orders", { query: { status: "open" } }), counted(3, "customers"), counted(1000), [...counted(999), ...counted(1000)]]) {
      expect(await scheduled(call, ...standard, ...read)).toBe(true);
    }
    // MongoDB 9.0.9: $collStats counted 3 for a time series collection of 3,000 documents, whose list has no _id_ index.
    expect(await scheduled(call, ...listing([{ name: "m_1_t_1", key: { m: 1, t: 1 } }]), ...metadataCounted([3]))).toBe(true);
  });

  it("stops the 65th index of a collection, and not the 64th", async () => {
    const call = create({ region: 1 });
    const many = (count: number) => Array.from({ length: count }, (_, at) => ({ name: `f${at}_1`, key: { [`f${at}`]: 1 } }));
    expect(await reasonOf(call, ...listing(many(64)))).toContain("already has 64 indexes, the most MongoDB allows");
    expect(await passes(call, ...listing(many(63)))).toBe(true);
  });

  describe("the key order, where this run explained the query", () => {
    const standard = listing([{ name: "_id_", key: { _id: 1 } }]);
    const explained = (method: object) => answeredWith(explain([method]), { explainResult: { queryPlanner: { winningPlan: { stage: "COLLSCAN" } } } });
    const find = (filter: object, sort?: object) => explained({ name: "find", arguments: { filter, ...(sort ? { sort } : {}) } });

    it("asks once for equality fields first, and lets the same proposal through the second time", async () => {
      const call = create({ createdAt: -1, status: 1 });
      const query = find({ status: "open", createdAt: { $gt: { $date: "2026-12-01T00:00:00Z" } } });
      const first = await denied(call, config, inOwnerChat(call, ...standard, ...query));
      expect(first.result.content).toContain('tests status for equality, and this index puts createdAt before it');
      expect(first.result.content).toContain('{"status":1,"createdAt":-1}');
      expect(first.result.content).toContain("propose exactly the same again");
      const refused = [asking({ id: "first", call }), new ToolMessage({ ...first.result, content: first.result.content as string, tool_call_id: "first" })];
      expect(await passes(call, ...standard, ...query, ...refused)).toBe(true);
    });

    it("reads the shape of a pipeline's leading $match and $sort", async () => {
      const query = explained({ name: "aggregate", arguments: { pipeline: [{ $match: { $and: [{ status: { $in: ["a", "b"] } }] } }, { $sort: { createdAt: -1 } }, { $group: { _id: "$region" } }] } });
      expect(await reasonOf(create({ createdAt: -1, status: 1 }), ...standard, ...query)).toContain("tests status for equality");
    });

    // tutorial/equality-sort-range-guideline: equality first, then usually sort before range, which depends on the query.
    it("asks once whether a sort field should come before a range field, as a choice and not as a rule", async () => {
      const query = find({ status: "open", total: { $gt: 5 } }, { createdAt: -1 });
      const reason = await reasonOf(create({ status: 1, total: 1, createdAt: -1 }), ...standard, ...query);
      expect(reason).toContain("sorts by createdAt, and this index puts total, a range, before it");
      expect(reason).toContain('{"status":1,"createdAt":-1,"total":1}');
      expect(reason).toContain("A range that leaves few documents can go first");
      expect(reason).not.toContain("for equality");
    });

    const adviceOn = async (keys: Record<string, number>, ...query: BaseMessage[]) => reasonOf(create(keys), ...standard, ...query);

    it("asks once about an equality field the index leaves out, and lets the same proposal through the second time", async () => {
      const call = create({ status: 1 });
      const query = find({ status: "open", customerId: 7 });
      const first = await denied(call, config, inOwnerChat(call, ...standard, ...query));
      expect(first.result.content).toContain("also tests customerId for equality, and this index leaves it out");
      expect(first.result.content).toContain('{"status":1,"customerId":1}');
      const refused = [asking({ id: "first", call }), new ToolMessage({ ...first.result, content: first.result.content as string, tool_call_id: "first" })];
      expect(await passes(call, ...standard, ...query, ...refused)).toBe(true);
    });

    it("asks once about a sort this index cannot give, by its sequence, its directions or a field in between", async () => {
      const query = find({ status: "open" }, { createdAt: -1, priority: 1 });
      for (const keys of [{ status: 1, priority: 1, createdAt: -1 }, { status: 1, createdAt: 1, priority: 1 }, { status: 1, region: 1, createdAt: -1, priority: 1 }, { status: 1, createdAt: -1 }]) {
        const reason = await adviceOn(keys as Record<string, number>, ...query);
        expect(reason, JSON.stringify(keys)).toContain('sorts by {"createdAt":-1,"priority":1}, and this index cannot give that order');
        expect(reason).toContain('{"status":1,"createdAt":-1,"priority":1');
      }
    });

    it("says nothing of a sort the index gives, forwards, reversed or past an equality field, or does not try to give", async () => {
      const query = find({ status: "open" }, { createdAt: -1, priority: 1 });
      const cases: [Record<string, number>, BaseMessage[]][] = [
        [{ status: 1, createdAt: -1, priority: 1 }, query],
        [{ status: 1, createdAt: 1, priority: -1, region: 1 }, query],
        [{ createdAt: 1, status: 1, priority: -1 }, find({ createdAt: 5, status: "open" }, { createdAt: -1, priority: 1 })],
        [{ status: 1 }, query],
      ];
      for (const [keys, read] of cases) expect(await passes(create(keys), ...standard, ...read), JSON.stringify(keys)).toBe(true);
    });

    it("asks once about an index that none of the explained queries could use", async () => {
      expect(await adviceOn({ region: 1 }, ...find({ status: "open" }, { createdAt: -1 }))).toContain("None of the queries you explained on this collection filters or sorts on region");
      expect(await adviceOn({ region: 1, status: 1 }, ...find({ status: "open" }))).toContain("filters or sorts on region");
      expect(await adviceOn({ region: 1 }, ...find({ "region.city": "x" }))).toContain("filters or sorts on region");
    });

    it("does not call an index unused where a query was not read whole, joins the collection, or was not explained", async () => {
      const aggregate = (...pipeline: object[]) => explained({ name: "aggregate", arguments: { pipeline } });
      const joined = answeredWith({ name: "mongodb__explain", args: { database: DB, collection: "visits", method: [{ name: "aggregate", arguments: { pipeline: [{ $lookup: { from: "orders", localField: "r", foreignField: "region", as: "o" } }] } }], verbosity: "queryPlanner" } }, { explainResult: { queryPlanner: {} } });
      for (const read of [
        [],
        find({}),
        find({ $or: [{ region: "eu" }, { status: "open" }] }),
        find({ status: "open", $expr: { $eq: ["$region", "$home"] } }),
        explained({ name: "count", arguments: { query: { region: "eu" } } }),
        aggregate({ $match: { status: "open" } }, { $group: { _id: "$region" } }),
        aggregate({ $match: { status: "open" } }, { $project: { status: 0 } }, { $match: { region: "eu" } }),
        [...find({ status: "open" }), ...find({ region: "eu" })],
        [...find({ status: "open" }), ...joined],
      ]) {
        expect(await passes(create({ region: 1 }), ...standard, ...read)).toBe(true);
      }
      expect(await passes(create({ "items.sku": 1 }), ...standard, ...find({ items: { $elemMatch: { sku: "a" } } }))).toBe(true);
    });

    // MongoDB 9.0.9, {s: 1, at: -1} for a sort on at: 219 keys for 200 values, 15,076 keys and a sort in memory for 201.
    it("treats a $in of more than 200 values as a range, and one of 200 as equality", async () => {
      const among = (count: number) => find({ status: { $in: Array.from({ length: count }, (_, at) => at) } }, { createdAt: -1 });
      expect(await passes(create({ createdAt: -1, status: 1 }), ...standard, ...among(201))).toBe(true);
      expect(await adviceOn({ status: 1, createdAt: -1 }, ...among(201))).toContain("sorts by createdAt, and this index puts status, a range, before it");
      expect(await adviceOn({ createdAt: -1, status: 1 }, ...among(200))).toContain("tests status for equality");
      expect(await passes(create({ status: 1, createdAt: -1 }), ...standard, ...among(200))).toBe(true);
    });

    it("says nothing of an order that already fits, or of a query the index is not for", async () => {
      const range = { $gt: 5 };
      const cases: [Record<string, number>, BaseMessage[]][] = [
        [{ status: 1, createdAt: -1, total: 1 }, find({ status: "open", total: range }, { createdAt: -1 })],
        [{ status: 1, total: 1 }, find({ status: "open", total: range }, { total: -1 })],
        [{ status: 1, region: 1 }, find({ status: "open", total: range })],
        [{ total: 1, status: 1 }, [...find({ status: "open", total: range }), ...find({ total: 5, status: range })]],
        [{ createdAt: -1, status: 1 }, find({ status: { $ne: "open" } }, { createdAt: -1 })],
        [{ createdAt: 1, status: 1 }, find({ status: "open", createdAt: { $date: "2026-12-01T00:00:00Z" } })],
        [{ createdAt: -1, status: 1 }, find({ $or: [{ status: "open" }, { total: 5 }] }, { createdAt: -1 })],
      ];
      for (const [keys, query] of cases) expect(await passes(create(keys), ...standard, ...query), JSON.stringify(keys)).toBe(true);
    });
  });

  it("needs no classic index list for a search or vector search index", async () => {
    for (const type of ["search", "vectorSearch"]) {
      const call = { name: "propose_write", args: { tool: "create-index", arguments: JSON.stringify({ database: DB, collection: "orders", definition: [{ type }] }), expectedEffect: "Search orders" } };
      expect(await accepted(call, config, inOwnerChat(call))).toBe(true);
    }
  });

  it("fails closed when an MCP error carries a partial structured result", async () => {
    const call = create(existing.key);
    const read = indexesOf();
    const message = new ToolMessage({
      name: read.name, tool_call_id: "partial",
      content: JSON.stringify({ isError: true, structuredContent: { classicIndexes: [] } }),
    });
    const { result } = await denied(call, config, inOwnerChat(call, asking({ id: "partial", call: read }), message));
    expect(result.content).toEqual(expect.stringContaining("could not verify"));
  });
});
