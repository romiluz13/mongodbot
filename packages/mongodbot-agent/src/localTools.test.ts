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

// The runner's own MongoDB MCP server, as the model reaches it: three writes it can only propose, and local_server,
// which leaves a request for the runner and waits for its answer. Nothing here starts a server.

import { HumanMessage, type ToolMessage } from "@langchain/core/messages";
import { describe, expect, it, vi } from "vitest";

import { RUN_MARKER } from "./chatRun.js";
import { buildMongoDBotAgentOptions, type MongoDBotConfig } from "./index.js";
import { CLUSTER_METRICS_TOOL, LOCAL_SERVER_TOOL, LOCAL_WRITE_TOOLS, localSwitchNote, registerClusterMetricsTool, registerLocalServerTool, type LocalRequestStore } from "./localTools.js";
import { PROPOSE_WRITE_TOOL, registerWriteProposalTool, scopeWrite, type WriteProposalStore } from "./writeProposal.js";

const PROJECT = "64a1f3c2e8b94d0012c7a5e1";
const CLUSTER = "watched-cluster";
const DB = "shop";
const SCOPE = { target: { projectId: PROJECT, clusterName: CLUSTER, databaseName: DB }, scratchDatabases: [] };
const THREE = ["atlas-connect-cluster", "atlas-local-create-deployment", "atlas-local-delete-deployment"];

interface Registered {
  schema: { safeParse(value: unknown): { success: boolean } };
  run: (input: unknown) => Promise<string>;
  options: { name?: string; onUnknownOutcome?: string; description?: string };
}

function host() {
  const tools = new Map<string, Registered>();
  const app = {
    tool(options: any) {
      return <F extends (...input: never[]) => unknown>(fn: F): F => {
        tools.set(options.name, { schema: options.schema, run: fn as never, options });
        return fn;
      };
    },
  };
  return { app, tools };
}

function localTool(rows: Map<string, Record<string, unknown>>, answerWith?: (doc: Record<string, unknown>) => Record<string, unknown> | undefined, executionId: string | null = "exec-1", register = registerLocalServerTool, name = LOCAL_SERVER_TOOL) {
  const { app, tools } = host();
  let clock = 1_000_000;
  const store: LocalRequestStore = {
    async insert(doc) {
      rows.set(doc._id, { ...doc });
    },
    async read(id) {
      const doc = rows.get(id);
      const answered = doc && answerWith?.(doc);
      return (answered ? { ...doc, ...answered } : doc) as never;
    },
    async remove(id) {
      rows.delete(id);
    },
  };
  register(app, {
    currentExecutionId: () => executionId,
    env: { MONGODB_URI: "mongodb://unused", MONGODB_DATABASE: "mongodbot" },
    openStore: () => store,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    newId: () => "l-1",
  });
  return tools.get(name)!;
}

describe("local_server", () => {
  it("leaves a request naming the run and returns the runner's answer, then removes both", async () => {
    const rows = new Map<string, Record<string, unknown>>();
    let seen: Record<string, unknown> | undefined;
    const tool = localTool(rows, (doc) => {
      seen = { ...doc };
      return { status: "done", result: "mongodbot-scratch-a (running)" };
    });
    const answer = JSON.parse(await tool.run({ tool: "atlas-local-list-deployments" }));
    expect(seen).toMatchObject({ _id: "l-1", executionId: "exec-1", tool: "atlas-local-list-deployments", arguments: {}, status: "pending" });
    expect(seen!["askedAt"]).toBeInstanceOf(Date);
    expect(answer).toEqual({ ok: true, tool: "atlas-local-list-deployments", result: "mongodbot-scratch-a (running)" });
    expect(rows.size).toBe(0);
    expect(tool.options.onUnknownOutcome).toBe("fail");
  });

  it("returns a refusal of the runner as a failed result", async () => {
    const tool = localTool(new Map(), () => ({ status: "refused", result: "The local MongoDB MCP server is off." }));
    expect(JSON.parse(await tool.run({ tool: "mongodb-logs", arguments: { connectionId: "x" } }))).toEqual({ ok: false, tool: "mongodb-logs", message: "The local MongoDB MCP server is off." });
  });

  it("gives up when the runner does not answer, and takes the request back", async () => {
    const rows = new Map<string, Record<string, unknown>>();
    const answer = JSON.parse(await localTool(rows).run({ tool: "list-connections" }));
    expect(answer.ok).toBe(false);
    expect(answer.message).toMatch(/did not answer/);
    expect(rows.size).toBe(0);
  });

  it("asks nothing when the run has no execution id", async () => {
    const rows = new Map<string, Record<string, unknown>>();
    const answer = JSON.parse(await localTool(rows, undefined, null).run({ tool: "list-connections" }));
    expect(answer.ok).toBe(false);
    expect(rows.size).toBe(0);
  });

  it("takes only the local server's reads: no write, no hosted tool and no connection string", async () => {
    const tool = localTool(new Map(), () => ({ status: "done", result: "" }));
    for (const name of [...THREE, "find", "insert-many"]) expect(tool.schema.safeParse({ tool: name }).success).toBe(false);
    const answer = JSON.parse(await tool.run({ tool: "connect", arguments: { connectionString: "mongodb://elsewhere" } }));
    expect(answer.ok).toBe(false);
    expect(answer.message).toMatch(/connection string/);
  });
});

describe("the local server's writes", () => {
  it("are the three, with scratch names and the pinned image filled in", () => {
    expect(Object.keys(LOCAL_WRITE_TOOLS).sort()).toEqual(THREE);
    expect(scopeWrite(SCOPE, "atlas-local-create-deployment", { deploymentName: "mongodbot-scratch-a" })).toEqual({
      tool: "atlas-local-create-deployment",
      arguments: { deploymentName: "mongodbot-scratch-a", imageTag: "9.0.9", loadSampleData: false },
      target: { deploymentName: "mongodbot-scratch-a" },
    });
    expect(scopeWrite(SCOPE, "atlas-local-delete-deployment", { deploymentName: "mongodbot-mongodb-1" })).toMatchObject({ reason: expect.stringMatching(/mongodbot-scratch-/) });
  });

  it("are recorded as proposals that name the switch", async () => {
    const { app, tools } = host();
    const inserted: Record<string, unknown>[] = [];
    const store: WriteProposalStore = {
      insertProposal: async (doc) => void inserted.push(doc),
      insertAudit: async () => {},
      counts: async () => ({ open: 0, day: 0 }),
      chatPageServed: async () => true,
    };
    registerWriteProposalTool(app, { target: SCOPE.target, scratchDatabases: [], env: { MONGODB_URI: "mongodb://unused", MONGODB_DATABASE: "mongodbot" }, openStore: () => store });
    const answer = JSON.parse(await tools.get(PROPOSE_WRITE_TOOL)!.run({ tool: "mongodb__atlas_local_create_deployment", arguments: JSON.stringify({ deploymentName: "mongodbot-scratch-a" }), expectedEffect: "A scratch deployment." }));
    expect(answer.ok).toBe(true);
    expect(answer.message).toContain("_localServer.enabled");
    expect(inserted[0]).toMatchObject({ tool: "atlas-local-create-deployment", target: { deploymentName: "mongodbot-scratch-a" } });
  });
});

describe("the connect's cost note", () => {
  it("says the temporary user can only read", () => {
    expect(localSwitchNote("atlas-connect-cluster")).toMatch(/temporary database user that may only read the databases/);
  });
});

describe("the delete's cost note", () => {
  it("says when the volumes the deployment was made with go with it, and when they stay", () => {
    const note = localSwitchNote("atlas-local-delete-deployment");

    expect(note).toMatch(/two Docker volumes it was made with are removed too, with their data, once the delete answers as done and Docker no longer shows the container/);
    expect(note).toMatch(/All volumes stay when the container is not exactly such a deployment, when the delete does not answer as done, or when Docker still shows the container or cannot say/);
    expect(note).toMatch(/a volume Docker will not remove, one still in use for instance, stays too/);
  });
});

describe("the tool policy", () => {
  const config: MongoDBotConfig = {
    llm: { provider: "anthropic", model: "test-model" },
    watchedTarget: SCOPE.target,
    inputGuard: { mode: "enforce" },
    diagnostics: { logRuntimeLifecycle: false },
  };
  const marked = (marker?: Record<string, unknown>) => new HumanMessage({ content: "show the local logs", ...(marker ? { additional_kwargs: { [RUN_MARKER]: marker } } : {}) });
  const ownerChat = marked({ kind: "chat" });
  const watch = marked();
  const testTurn = marked({ test: true });

  type Handler = (request: unknown) => Promise<unknown>;
  async function call(message: HumanMessage, name: string, args: Record<string, unknown>): Promise<string> {
    const options = buildMongoDBotAgentOptions({ config, tools: [] });
    const wraps = options.middleware.flatMap((item) => (item.wrapToolCall ? [item.wrapToolCall as (request: unknown, next: Handler) => Promise<unknown>] : []));
    const reached = vi.fn(async () => ({ content: "ran", name, tool_call_id: "c1" }));
    const invoke = wraps.reduceRight<Handler>((next, wrap) => (request) => wrap(request, next), reached as unknown as Handler);
    const result = (await invoke({ toolCall: { id: "c1", name, args }, state: { messages: [message] } })) as ToolMessage;
    return reached.mock.calls.length > 0 ? "ran" : String(result.content);
  }

  it("offers local_server to the main agent and not to the helper", () => {
    const options = buildMongoDBotAgentOptions({ config, tools: [{ name: LOCAL_SERVER_TOOL }] });
    expect(options.tools.map((tool) => tool.name)).toContain(LOCAL_SERVER_TOOL);
    expect(options.subagents[0]!.tools!.map((tool: { name: string }) => tool.name)).not.toContain(LOCAL_SERVER_TOOL);
  });

  it("lets local_server run only on the owner's own chat message", async () => {
    expect(await call(ownerChat, LOCAL_SERVER_TOOL, { tool: "list-connections" })).toBe("ran");
    expect(await call(watch, LOCAL_SERVER_TOOL, { tool: "list-connections" })).toMatch(/own chat/);
    expect(await call(testTurn, LOCAL_SERVER_TOOL, { tool: "list-connections" })).toMatch(/test turn/);
  });

  it.each(THREE)("lets only the owner's own chat message propose %s", async (tool) => {
    const args = { tool, arguments: {}, expectedEffect: "x" };
    expect(await call(ownerChat, PROPOSE_WRITE_TOOL, args)).toBe("ran");
    expect(await call(watch, PROPOSE_WRITE_TOOL, args)).toMatch(new RegExp(`only .* can ask for ${tool}`));
  });
});

describe("cluster_metrics", () => {
  const metrics = (rows: Map<string, Record<string, unknown>>, answerWith: (doc: Record<string, unknown>) => Record<string, unknown>) =>
    localTool(rows, answerWith, "exec-1", registerClusterMetricsTool, CLUSTER_METRICS_TOOL);

  it("asks the runner for one window and returns its numbers", async () => {
    const asked: Record<string, unknown>[] = [];
    const tool = metrics(new Map(), (doc) => {
      asked.push({ tool: doc["tool"], arguments: doc["arguments"], executionId: doc["executionId"] });
      return { status: "done", result: '{"nodesRead":3}' };
    });

    expect(JSON.parse(await tool.run({ period: "24h" }))).toEqual({ ok: true, tool: "cluster_metrics", result: '{"nodesRead":3}' });
    expect(asked).toEqual([{ tool: "cluster_metrics", arguments: { period: "24h" }, executionId: "exec-1" }]);
  });

  it("asks for the last hour when none is named, and takes no other argument", async () => {
    let asked: unknown;
    const tool = metrics(new Map(), (doc) => ((asked = doc["arguments"]), { status: "done", result: "" }));
    await tool.run({});

    expect(asked).toEqual({ period: "1h" });
    expect(tool.schema.safeParse({ period: "PT1H" }).success).toBe(false);
    expect(tool.schema.safeParse({ clusterName: "other" }).success).toBe(false);
  });

  it("reports the runner's refusal as a failed call", async () => {
    const tool = metrics(new Map(), () => ({ status: "refused", result: "Atlas answered HTTP 500." }));

    expect(JSON.parse(await tool.run({}))).toEqual({ ok: false, tool: "cluster_metrics", message: "Atlas answered HTTP 500." });
  });

  it("is offered to the main agent only, and runs only on the owner's own chat message", async () => {
    const config: MongoDBotConfig = { llm: { provider: "anthropic", model: "test-model" }, watchedTarget: SCOPE.target, inputGuard: { mode: "enforce" }, diagnostics: { logRuntimeLifecycle: false } };
    const options = buildMongoDBotAgentOptions({ config, tools: [{ name: CLUSTER_METRICS_TOOL }] });
    expect(options.tools.map((tool) => tool.name)).toContain(CLUSTER_METRICS_TOOL);
    expect(options.subagents[0]!.tools!.map((tool: { name: string }) => tool.name)).not.toContain(CLUSTER_METRICS_TOOL);

    const run = async (marker?: Record<string, unknown>) => {
      const wraps = options.middleware.flatMap((item) => (item.wrapToolCall ? [item.wrapToolCall as (request: unknown, next: (r: unknown) => Promise<unknown>) => Promise<unknown>] : []));
      const reached = vi.fn(async () => ({ content: "ran", name: CLUSTER_METRICS_TOOL, tool_call_id: "c1" }));
      const invoke = wraps.reduceRight<(r: unknown) => Promise<unknown>>((next, wrap) => (request) => wrap(request, next), reached);
      const message = new HumanMessage({ content: "how busy is the cluster?", ...(marker ? { additional_kwargs: { [RUN_MARKER]: marker } } : {}) });
      const result = (await invoke({ toolCall: { id: "c1", name: CLUSTER_METRICS_TOOL, args: {} }, state: { messages: [message] } })) as ToolMessage;
      return reached.mock.calls.length > 0 ? "ran" : String(result.content);
    };
    expect(await run({ kind: "chat" })).toBe("ran");
    expect(await run()).toMatch(/own chat/);
  });
});
