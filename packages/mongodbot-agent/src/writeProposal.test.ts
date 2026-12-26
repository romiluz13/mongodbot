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

// The agent side of the write gate. The model never holds
// a write-class MCP tool; it holds `propose_write`, which only records a
// proposal. These tests drive the two seams the model reaches: the tool policy
// chain and the registered tool body. Nothing here can execute a write: the
// executor lives in the local runner (packages/mongodbot-local writeGate.mjs).

import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import { MongoClient } from "mongodb";
import { describe, expect, it, vi } from "vitest";

import { RUN_MARKER, prepareMongoDBotInput } from "./chatRun.js";
import { buildMongoDBotAgentOptions, type MongoDBotConfig } from "./index.js";
import {
  PROPOSE_WRITE_TOOL,
  WRITE_MCP_TOOLS,
  maskForDisplay,
  registerWriteProposalTool,
  type WriteProposalStore,
} from "./writeProposal.js";

const PROJECT = "64a1f3c2e8b94d0012c7a5e1";
const CLUSTER = "watched-cluster";
const DB = "shop";
const SCRATCH = "mongodbot_scratch";

const config: MongoDBotConfig = {
  llm: { provider: "anthropic", model: "test-model" },
  watchedTarget: { projectId: PROJECT, clusterName: CLUSTER, databaseName: DB },
  inputGuard: { mode: "enforce" },
  diagnostics: { logRuntimeLifecycle: false },
};

type Handler = (request: unknown) => Promise<unknown>;

function chain(tools: { name: string }[]) {
  const options = buildMongoDBotAgentOptions({ config, tools });
  const wraps = options.middleware.flatMap((item) =>
    item.wrapToolCall ? [item.wrapToolCall as (request: unknown, next: Handler) => Promise<unknown>] : [],
  );
  return { options, wraps };
}

async function callThroughPolicy(name: string, args: unknown, messages: unknown[] = []) {
  const { wraps } = chain([]);
  const reached = vi.fn(async () => ({ content: "ran", name, tool_call_id: "c1" }));
  const invoke = wraps.reduceRight<Handler>((next, wrap) => (request) => wrap(request, next), reached as unknown as Handler);
  const result = (await invoke({ toolCall: { id: "c1", name, args }, state: { messages } })) as ToolMessage;
  return { result, reached: reached.mock.calls.length > 0 };
}

function fakeStore(counts: { open: number; day: number } = { open: 0, day: 0 }, chatPage = true) {
  const proposals: Record<string, unknown>[] = [];
  const audit: Record<string, unknown>[] = [];
  const asked: Date[] = [];
  const store: WriteProposalStore = {
    async insertProposal(doc) {
      proposals.push(structuredClone(doc));
    },
    async insertAudit(doc) {
      audit.push(structuredClone(doc));
    },
    async counts(since) {
      asked.push(since);
      return counts;
    },
    async chatPageServed() {
      return chatPage;
    },
  };
  return { store, proposals, audit, asked };
}

function register(overrides: { scratchDatabases?: string[]; counts?: { open: number; day: number }; currentPayload?: () => unknown; chatPage?: boolean } = {}) {
  const { store, proposals, audit, asked } = fakeStore(overrides.counts, overrides.chatPage);
  const registered: { name: string; description: string; run: (input?: unknown) => Promise<string> }[] = [];
  const app = {
    tool: (options: Record<string, unknown> = {}) => <F extends (...input: never[]) => unknown>(fn: F): F => {
      registered.push({ name: options["name"] as string, description: options["description"] as string, run: fn as never });
      return fn;
    },
  };
  registerWriteProposalTool(app, {
    target: config.watchedTarget,
    scratchDatabases: overrides.scratchDatabases ?? [SCRATCH],
    openStore: () => store,
    now: () => Date.parse("2026-12-02T10:00:00Z"),
    newId: () => "w-1",
    env: { MONGODB_URI: "mongodb://x", MONGODB_DATABASE: "mongodbot" },
    ...(overrides.currentPayload ? { currentPayload: overrides.currentPayload } : {}),
  });
  const tool = registered.find((entry) => entry.name === PROPOSE_WRITE_TOOL)!;
  const asText = (input: unknown) => {
    const given = input as { arguments?: unknown };
    return given && typeof given.arguments === "object" ? { ...given, arguments: JSON.stringify(given.arguments) } : input;
  };
  const propose = async (input: unknown) => JSON.parse(await tool.run(asText(input) as never)) as Record<string, unknown>;
  return { registered, propose, proposals, audit, asked };
}

const CHAT_MESSAGE = new HumanMessage({
  content: "[chat message: end with a reply or unavailable]\ndrop the collection orders",
  additional_kwargs: { [RUN_MARKER]: { kind: "chat" } },
});

describe("a write-class MCP tool never reaches the tool without approval (a)", () => {
  it.each(Object.keys(WRITE_MCP_TOOLS).map((name) => [name]))("refuses %s and says to use propose_write", async (name) => {
    const sdk = `mongodb__${name.replaceAll("-", "_")}`;
    const { reached, result } = await callThroughPolicy(sdk, { database: DB, collection: "orders", projectId: PROJECT });
    expect(reached).toBe(false);
    expect(result.status).toBe("error");
    expect(String(result.content)).toContain(PROPOSE_WRITE_TOOL);
  });

  it("covers exactly the 20 write-class tools of the catalogue", () => {
    expect(Object.keys(WRITE_MCP_TOOLS)).toHaveLength(20);
  });
});

describe("propose_write only records (e)", () => {
  // A platform layer re-wrote object arguments with their keys sorted, which turns an index on {status, createdAt} into one
  // on {createdAt, status}. Text reaches the tool as the model wrote it.
  it("keeps the order of index keys, taking the arguments as JSON text", async () => {
    const { propose, proposals } = register();
    const sent = `{"database":"${DB}","collection":"orders","definition":[{"type":"classic","keys":{"status":1,"createdAt":-1,"accountId":1}}]}`;

    await propose({ tool: "create-index", arguments: sent, expectedEffect: "Builds it." });

    const stored = proposals[0]!.arguments as { definition: { keys: object }[] };
    expect(Object.keys(stored.definition[0]!.keys)).toEqual(["status", "createdAt", "accountId"]);
  });

  it.each([
    ["an object, whose keys may already have been re-ordered", { database: DB, collection: "orders" }],
    ["text that is not JSON", "{database:"],
    ["JSON that is not an object", "[1]"],
  ])("refuses %s and asks for JSON text", async (_label, given) => {
    const { registered, proposals } = register();
    const tool = registered.find((entry) => entry.name === PROPOSE_WRITE_TOOL)!;

    const answered = JSON.parse(await tool.run({ tool: "create-collection", arguments: given, expectedEffect: "Creates it." } as never)) as Record<string, unknown>;

    expect(answered.ok).toBe(false);
    expect(String(answered.message)).toContain("JSON text");
    expect(proposals).toHaveLength(0);
  });
  it("is exposed to the main agent and not to the helper, which is read-only", () => {
    const { options } = chain([{ name: PROPOSE_WRITE_TOOL }, { name: "mongodb__create_index" }]);
    expect(options.tools.map((tool) => tool.name)).toEqual([PROPOSE_WRITE_TOOL]);
    expect(options.subagents[0]!.tools.map((tool) => tool.name)).not.toContain(PROPOSE_WRITE_TOOL);
  });

  it("a write asked for only in the owner's chat text becomes a pending record and the MCP tool is never reached", async () => {
    const { wraps } = chain([{ name: PROPOSE_WRITE_TOOL }]);
    const { propose, proposals, audit } = register();
    // The terminal handler of the chain is the tool itself: an MCP write tool is what an executor would call.
    const mcpTool = vi.fn(async (request: { toolCall: { name: string } }) => ({ content: "ran", name: request.toolCall.name, tool_call_id: "c1" }));
    const proposeTool = vi.fn(async (request: { toolCall: { args: unknown } }) => ({
      content: JSON.stringify(await propose(request.toolCall.args)),
      name: PROPOSE_WRITE_TOOL,
      tool_call_id: "c1",
    }));
    const terminal: Handler = async (request) =>
      (request as { toolCall: { name: string } }).toolCall.name === PROPOSE_WRITE_TOOL ? proposeTool(request as never) : mcpTool(request as never);
    const invoke = wraps.reduceRight<Handler>((next, wrap) => (request) => wrap(request, next), terminal);
    const state = { messages: [CHAT_MESSAGE] };
    const direct = (await invoke({ toolCall: { id: "c0", name: "mongodb__drop_collection", args: { database: DB, collection: "orders" } }, state })) as ToolMessage;
    expect(direct.status).toBe("error");
    const reply = (await invoke({
      toolCall: {
        id: "c1",
        name: PROPOSE_WRITE_TOOL,
        args: { tool: "drop-collection", arguments: { database: DB, collection: "orders" }, expectedEffect: "Deletes the orders collection and its indexes." },
      },
      state,
    })) as ToolMessage;
    expect(proposeTool).toHaveBeenCalledOnce();
    expect(mcpTool).not.toHaveBeenCalled();
    expect(JSON.parse(String(reply.content))).toMatchObject({ ok: true, id: "w-1", status: "proposed" });
    expect(proposals).toEqual([
      expect.objectContaining({
        _id: "w-1",
        status: "proposed",
        tool: "drop-collection",
        arguments: { database: DB, collection: "orders" },
        target: { projectId: PROJECT, clusterName: CLUSTER, database: DB },
        expectedEffect: "Deletes the orders collection and its indexes.",
      }),
    ]);
    expect(audit).toEqual([expect.objectContaining({ writeId: "w-1", event: "proposed" })]);
  });

  it("answers that the change has not run and waits for the owner", async () => {
    const { propose } = register();
    const answer = await propose({ tool: "create-index", arguments: { database: DB, collection: "orders", definition: [{ type: "classic", keys: { a: 1 } }] }, expectedEffect: "Adds an index on a." });
    expect(String(answer["message"])).toMatch(/has not run/i);
    expect(String(answer["message"])).toMatch(/the owner/);
  });

  it("accepts the server name and the sdk name of a tool alike", async () => {
    const { propose, proposals } = register();
    await propose({ tool: "mongodb__create_index", arguments: { database: DB, collection: "o", definition: [] }, expectedEffect: "x" });
    expect(proposals[0]!["tool"]).toBe("create-index");
  });
});

describe("a proposal that nothing could ever offer for approval", () => {
  it.each([
    ["create-index", { database: DB, collection: "orders", definition: [{ type: "classic", keys: { a: 1 } }] }],
    ["drop-collection", { database: DB, collection: "orders" }],
    ["atlas-delete-access-list-entry", { entryValue: "192.0.2.7" }],
    ["atlas-local-create-deployment", { deploymentName: "mongodbot-scratch-a" }],
  ])("refuses %s when it is proposed, with the reason and what the owner can do", async (tool, args) => {
    const { propose, proposals, audit } = register({ chatPage: false });
    const answer = await propose({ tool, arguments: args, expectedEffect: "x" });
    expect(answer).toMatchObject({ ok: false, status: "refused" });
    expect(String(answer["reason"])).toMatch(/approvals exist only on the local runner's chat page.*real Telegram bot has none/);
    expect(String(answer["reason"])).toMatch(/"_telegram": "stand-in".*or make the change yourself/);
    expect(proposals).toEqual([]);
    expect(audit).toEqual([expect.objectContaining({ event: "refused" })]);
  });
});

describe("a proposal outside the watched target is refused and audited (f)", () => {
  const refused = async (input: unknown, options?: { scratchDatabases?: string[]; counts?: { open: number; day: number } }) => {
    const ctx = register(options);
    const answer = await ctx.propose(input);
    return { ...ctx, answer };
  };

  it("refuses another project", async () => {
    const { answer, proposals, audit } = await refused({ tool: "atlas-create-db-user", arguments: { projectId: "64a1f3c2e8b94d0012c7ffff", username: "u", password: "p", roles: [] }, expectedEffect: "x" });
    expect(answer).toMatchObject({ ok: false, status: "refused" });
    expect(proposals).toEqual([]);
    expect(audit).toEqual([expect.objectContaining({ event: "refused", detail: expect.objectContaining({ by: "policy" }) })]);
  });

  it("refuses another cluster", async () => {
    const { answer } = await refused({ tool: "atlas-pause-resume-cluster", arguments: { projectId: PROJECT, clusterName: "other", action: "pause" }, expectedEffect: "x" });
    expect(answer).toMatchObject({ ok: false, status: "refused" });
  });

  it("refuses another database", async () => {
    const { answer } = await refused({ tool: "drop-database", arguments: { database: "admin" }, expectedEffect: "x" });
    expect(answer).toMatchObject({ ok: false, status: "refused" });
    expect(String(answer["reason"])).toContain("admin");
  });

  it("allows the listed scratch database and refuses it when none is listed", async () => {
    const ok = await refused({ tool: "create-collection", arguments: { database: SCRATCH, collection: "t" }, expectedEffect: "x" });
    expect(ok.answer).toMatchObject({ ok: true, status: "proposed" });
    const no = await refused({ tool: "create-collection", arguments: { database: SCRATCH, collection: "t" }, expectedEffect: "x" }, { scratchDatabases: [] });
    expect(no.answer).toMatchObject({ ok: false, status: "refused" });
  });

  it("refuses a database tool with no database, and a connectionId the model made up", async () => {
    expect((await refused({ tool: "delete-many", arguments: { collection: "c", filter: { n: 1 } }, expectedEffect: "x" })).answer).toMatchObject({ status: "refused" });
    expect((await refused({ tool: "delete-many", arguments: { database: DB, collection: "c", filter: { n: 1 }, connectionId: "abc" }, expectedEffect: "x" })).answer).toMatchObject({ status: "refused" });
  });

  it("names the write-class tools when it refuses an unknown name, so the model can retry with the right one (a model tries insert-one)", async () => {
    const wrong = await refused({ tool: "insert-one", arguments: { database: DB, collection: "c", documents: [{}] }, expectedEffect: "x" });
    expect(wrong.answer).toMatchObject({ ok: false });
    expect(String((wrong.answer as { message?: string }).message)).toContain("insert-many");
    expect(String((wrong.answer as { message?: string }).message)).toContain("create-index");
  });

  it("refuses an unknown tool and an unknown argument", async () => {
    const read = await refused({ tool: "find", arguments: { database: DB, collection: "c" }, expectedEffect: "x" });
    expect(read.answer).toMatchObject({ ok: false });
    expect(read.proposals).toEqual([]);
    expect((await refused({ tool: "create-index", arguments: { database: DB, collection: "c", bogus: 1 }, expectedEffect: "x" })).answer).toMatchObject({ status: "refused" });
  });

  it("fills the watched project and cluster in when the model leaves them out", async () => {
    const { propose, proposals } = register();
    await propose({ tool: "atlas-pause-resume-cluster", arguments: { action: "pause" }, expectedEffect: "Pauses the cluster." });
    expect(proposals[0]!["arguments"]).toEqual({ action: "pause", projectId: PROJECT, clusterName: CLUSTER });
  });

  it("never echoes a driver error or the connection string when the store fails", async () => {
    const registered: { name: string; run: (input?: unknown) => Promise<string> }[] = [];
    registerWriteProposalTool(
      { tool: () => (fn) => (registered.push({ name: PROPOSE_WRITE_TOOL, run: fn as never }), fn) },
      {
        target: config.watchedTarget,
        scratchDatabases: [],
        openStore: () => ({
          insertProposal: async () => {
            throw new Error("connect ECONNREFUSED mongodb://user:secret@host");
          },
          insertAudit: async () => {},
          counts: async () => ({ open: 0, day: 0 }),
          chatPageServed: async () => true,
        }),
        env: { MONGODB_URI: "mongodb://x", MONGODB_DATABASE: "mongodbot" },
      },
    );
    const answer = await registered[0]!.run({ tool: "create-collection", arguments: JSON.stringify({ database: DB, collection: "c" }), expectedEffect: "x" });
    expect(answer).not.toContain("secret");
    expect(JSON.parse(answer)).toMatchObject({ ok: false });
  });
});

describe("write gate corrections (agent side)", () => {
  const index = { type: "classic", keys: { a: 1, b: 1 } };

  it("shows a filter's operators in full, masking only credential arguments and credentials inside connection strings", async () => {
    const wide = register();
    await wide.propose({ tool: "delete-many", arguments: { database: DB, collection: "sessions", filter: { token: { $exists: true } } }, expectedEffect: "Deletes every session that has a token." });
    expect(wide.audit[0]!["detail"]).toMatchObject({ arguments: { database: DB, collection: "sessions", filter: { token: { $exists: true } } } });
    expect(wide.proposals[0]!["arguments"]).toEqual({ database: DB, collection: "sessions", filter: { token: { $exists: true } } });

    const user = register();
    await user.propose({ tool: "atlas-create-db-user", arguments: { username: "u", roles: [{ roleName: "read", databaseName: DB }], clusters: [CLUSTER] }, expectedEffect: "Adds a read-only user." });
    expect(JSON.stringify(user.audit[0]!["detail"])).toContain('"roleName":"read"');

    const uri = register();
    const answer = await uri.propose({ tool: "insert-many", arguments: { database: DB, collection: "c", documents: [{ source: "mongodb://app:s3cret@host:27017/x", n: 1 }] }, expectedEffect: "Adds a document." });
    expect(answer).toMatchObject({ ok: false, status: "refused", reason: expect.stringMatching(/^insert-many: documents holds .*password.*card would hide/) });
    expect(uri.proposals).toHaveLength(0);
    expect(JSON.stringify([uri.audit, answer])).not.toContain("s3cret");
    expect(JSON.stringify(uri.audit)).toContain("mongodb://app:***@host:27017/x");
  });

  it("a database user must name the watched cluster in `clusters`, and a proposal that omits it is refused", async () => {
    const none = register();
    const roles = [{ roleName: "read", databaseName: DB }];
    const answer = await none.propose({ tool: "atlas-create-db-user", arguments: { username: "u", roles }, expectedEffect: "Adds a user." });
    expect(answer).toMatchObject({ ok: false, status: "refused" });
    expect(String(answer["reason"])).toContain("clusters");
    const named = register();
    expect(await named.propose({ tool: "atlas-create-db-user", arguments: { username: "u", roles, clusters: [CLUSTER] }, expectedEffect: "x" })).toMatchObject({ ok: true });
  });

  it("the proposed row carries the proposal id, the digest of what was proposed, the masked arguments and the expected effect", async () => {
    const ctx = register();
    await ctx.propose({ tool: "create-index", arguments: { database: DB, collection: "c", definition: [index] }, expectedEffect: "Adds an index." });
    const [row] = ctx.audit;
    expect(row).toMatchObject({ writeId: "w-1", event: "proposed", proposalDigest: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(row!["detail"]).toMatchObject({ tool: "create-index", expectedEffect: "Adds an index.", arguments: { database: DB, collection: "c", definition: [index] } });
    expect(ctx.proposals[0]!["proposalDigest"]).toBe(row!["proposalDigest"]);
  });

  it("a refused proposal's row carries the digest and arguments too", async () => {
    const ctx = register();
    await ctx.propose({ tool: "drop-database", arguments: { database: "admin" }, expectedEffect: "x" });
    expect(ctx.audit[0]).toMatchObject({ event: "refused", proposalDigest: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(ctx.audit[0]!["detail"]).toMatchObject({ arguments: { database: "admin" } });
  });

  it("the proposal digest follows the order of the arguments as given", async () => {
    const one = register();
    const two = register();
    await one.propose({ tool: "create-index", arguments: { database: DB, collection: "c", definition: [{ type: "classic", keys: { a: 1, b: 1 } }] }, expectedEffect: "x" });
    await two.propose({ tool: "create-index", arguments: { database: DB, collection: "c", definition: [{ type: "classic", keys: { b: 1, a: 1 } }] }, expectedEffect: "x" });
    expect(one.proposals[0]!["proposalDigest"]).not.toBe(two.proposals[0]!["proposalDigest"]);
  });

  it("at most 5 open proposals: the sixth is refused and audited, and never reaches the Sentinel", async () => {
    const ctx = register({ counts: { open: 5, day: 5 } });
    const answer = await ctx.propose({ tool: "create-collection", arguments: JSON.stringify({ database: DB, collection: "c" }), expectedEffect: "x" });
    expect(answer).toMatchObject({ ok: false, status: "refused" });
    expect(String(answer["reason"])).toMatch(/5 open/);
    expect(ctx.proposals).toEqual([]);
    expect(ctx.audit).toEqual([expect.objectContaining({ event: "refused", detail: expect.objectContaining({ by: "cap" }) })]);
  });

  it("counts a card whose review failed among the open ones", async () => {
    const filters: unknown[] = [];
    const spy = vi.spyOn(MongoClient.prototype, "db").mockReturnValue({
      collection: () => ({ insertOne: async () => ({}), findOne: async () => ({ chatPage: true }), countDocuments: async (filter: unknown) => (filters.push(filter), 0) }),
    } as never);
    const registered: ((input: unknown) => Promise<string>)[] = [];
    registerWriteProposalTool({ tool: () => <F>(fn: F): F => (registered.push(fn as never), fn) }, { target: config.watchedTarget, scratchDatabases: [SCRATCH], env: { MONGODB_URI: "mongodb://unused", MONGODB_DATABASE: "mongodbot" } });

    await registered[0]!({ tool: "create-collection", arguments: JSON.stringify({ database: DB, collection: "c" }), expectedEffect: "x" });
    spy.mockRestore();

    expect(filters[0]).toEqual({ status: { $in: ["proposed", "reviewing", "awaiting_approval", "review_failed"] } });
  });

  it("at most 10 proposals a day", async () => {
    const ctx = register({ counts: { open: 0, day: 10 } });
    const answer = await ctx.propose({ tool: "create-collection", arguments: JSON.stringify({ database: DB, collection: "c" }), expectedEffect: "x" });
    expect(answer).toMatchObject({ ok: false, status: "refused" });
    expect(String(answer["reason"])).toMatch(/10 .*day/);
    expect(ctx.asked[0]!.getTime()).toBe(Date.parse("2026-12-02T10:00:00Z") - 24 * 60 * 60 * 1000);
  });

  it("proposals from a watch run are still allowed (the owner wants proposed fixes), under the same cap", async () => {
    const { wraps } = chain([{ name: PROPOSE_WRITE_TOOL }]);
    const reached = vi.fn(async () => ({ content: "ok", name: PROPOSE_WRITE_TOOL, tool_call_id: "c1" }));
    const invoke = wraps.reduceRight<Handler>((next, wrap) => (request) => wrap(request, next), reached as unknown as Handler);
    const watch = new HumanMessage({ content: "[scheduled watch run: end with a finding or unavailable]\nalert" });
    await invoke({ toolCall: { id: "c1", name: PROPOSE_WRITE_TOOL, args: {} }, state: { messages: [watch] } });
    expect(reached).toHaveBeenCalledOnce();
  });
});

describe("the agent applies the runner's allow lists before anything is stored", () => {
  const read = [{ roleName: "read", databaseName: DB }];
  const user = (over: Record<string, unknown>) => ({ username: "u", roles: read, clusters: [CLUSTER], ...over });

  it.each([
    ["a database user with a password", "atlas-create-db-user", user({ password: "hunter2" }), /password/],
    ["a database user with a role beyond read and readWrite", "atlas-create-db-user", user({ roles: [{ roleName: "atlasAdmin", databaseName: "admin" }] }), /roles/],
    ["a database user with a role on another database", "atlas-create-db-user", user({ roles: [{ roleName: "read", databaseName: "other" }] }), /roles/],
    ["a database user with no role", "atlas-create-db-user", user({ roles: [] }), /roles/],
    ["an access list open to everyone", "atlas-create-access-list", { cidrBlocks: ["0.0.0.0/0"] }, /all-addresses/],
    ["an access list block wider than /16", "atlas-create-access-list", { cidrBlocks: ["10.0.0.0/15"] }, /broader than \/16/],
    ["an IPv6 block wider than /48", "atlas-create-access-list", { cidrBlocks: ["2001:db8::/47"] }, /broader than \/48/],
    ["an access list with no entry", "atlas-create-access-list", {}, /at least one entry/],
  ])("refuses %s, and nothing reaches the proposals store", async (_label, tool, args, reason) => {
    const ctx = register();
    const answer = await ctx.propose({ tool, arguments: args, expectedEffect: "x" });
    expect(answer).toMatchObject({ ok: false, status: "refused" });
    expect(String(answer["reason"])).toMatch(reason);
    expect(ctx.proposals).toEqual([]);
    expect(ctx.audit).toEqual([expect.objectContaining({ event: "refused" })]);
    expect(JSON.stringify([ctx.audit, answer])).not.toContain("hunter2");
  });

  it.each([
    ["read and readWrite on the watched and a scratch database, and no password", "atlas-create-db-user", user({ roles: [...read, { roleName: "readWrite", databaseName: SCRATCH }] })],
    ["one address and a /16", "atlas-create-access-list", { ipAddresses: ["203.0.113.7"], cidrBlocks: ["10.1.0.0/16", "2001:db8:1::/48"] }],
  ])("proposes %s", async (_label, tool, args) => {
    const ctx = register();
    expect(await ctx.propose({ tool, arguments: args, expectedEffect: "x" })).toMatchObject({ ok: true });
    expect(ctx.proposals).toHaveLength(1);
  });

  it("takes the digest of a refused proposal over the masked arguments, so no password can be recovered from it", async () => {
    const one = register();
    const two = register();
    await one.propose({ tool: "atlas-create-db-user", arguments: user({ password: "hunter2" }), expectedEffect: "x" });
    await two.propose({ tool: "atlas-create-db-user", arguments: user({ password: "another" }), expectedEffect: "x" });
    expect(one.audit[0]!["proposalDigest"]).toBe(two.audit[0]!["proposalDigest"]);
  });
});

describe("a proposal records which run asked for it ", () => {
  const input = { tool: "create-collection", arguments: { database: SCRATCH, collection: "probe" }, expectedEffect: "Creates probe." };

  it.each([
    ["the caller's payload as the platform passes it", { kind: "chat", workId: "work-chat-7", message: "hi" }],
    ["the shape the local orchestration engine passes it", { message: "hi", payload: { kind: "chat", workId: "work-chat-7" } }],
  ])("stores the kind and work id from %s", async (_name, payload) => {
    const { propose, proposals } = register({ currentPayload: () => payload });
    await propose(input);
    expect(proposals[0]!["askedIn"]).toEqual({ kind: "chat", workId: "work-chat-7" });
  });

  it("stores the kind alone for a watch run, and on a refused proposal's audit row too", async () => {
    const { propose, audit } = register({ currentPayload: () => ({ kind: "findings_delta" }) });
    await propose({ ...input, arguments: { database: "elsewhere", collection: "probe" } });
    expect(audit[0]!["event"]).toBe("refused");
    expect(audit[0]!["detail"]).toMatchObject({ askedIn: { kind: "findings_delta" } });
  });

  it.each([
    ["no payload", () => undefined, undefined],
    ["an unknown kind", () => ({ kind: "other", workId: "w" }), undefined],
    ["a work id that is not a string", () => ({ kind: "chat", workId: { $ne: null } }), { kind: "chat" }],
    ["a work id too long to be one", () => ({ kind: "chat", workId: "w".repeat(201) }), { kind: "chat" }],
    ["a payload that cannot be read", () => { throw new Error("no execution"); }, undefined],
  ])("still proposes, and records no work id, with %s", async (_name, currentPayload, askedIn) => {
    const { propose, proposals } = register({ currentPayload });
    expect(await propose(input)).toMatchObject({ ok: true });
    expect(proposals[0]!["askedIn"]).toStrictEqual(askedIn);
  });

  it("ignores anything the model sends under that name", async () => {
    const { propose, proposals } = register({ currentPayload: () => ({ kind: "chat", workId: "work-chat-7" }) });
    await propose({ ...input, askedIn: { kind: "chat", workId: "work-chat-1" } });
    expect(proposals[0]!["askedIn"]).toEqual({ kind: "chat", workId: "work-chat-7" });
  });

  it("leaves the proposal digest as it was: the link is context, not what Approve binds to", async () => {
    const linked = register({ currentPayload: () => ({ kind: "chat", workId: "work-chat-7" }) });
    const bare = register();
    await linked.propose(input);
    await bare.propose(input);
    expect(linked.proposals[0]!["askedIn"]).toEqual({ kind: "chat", workId: "work-chat-7" });
    expect(linked.proposals[0]!["proposalDigest"]).toBe(bare.proposals[0]!["proposalDigest"]);
  });
});

describe("propose_write keeps no raw credential in the audit trail", () => {
  const uri = "mongodb+srv://app:Zq7-generated-Pw@cluster.example.net/shop";

  it("masks the effect text of a recorded proposal, and keeps the record exactly as it has to run", async () => {
    const { propose, proposals, audit } = register();
    await propose({ tool: "insert-many", arguments: { database: SCRATCH, collection: "c", documents: [{ n: 1 }] }, expectedEffect: `Stores ${uri}` });
    expect(proposals[0]!["arguments"]).toMatchObject({ documents: [{ n: 1 }] });
    expect(JSON.stringify(audit)).not.toContain("Zq7-generated-Pw");
    expect(audit[0]).toMatchObject({ detail: { expectedEffect: "Stores mongodb+srv://app:***@cluster.example.net/shop" } });
  });

  it("masks the effect text and the reason of a refused proposal", async () => {
    const { propose, proposals, audit } = register();
    const reply = await propose({ tool: "create-collection", arguments: { database: uri, collection: "c" }, expectedEffect: `Creates a collection in ${uri}` });
    expect(reply["status"]).toBe("refused");
    expect(proposals).toHaveLength(0);
    expect(JSON.stringify(audit)).not.toContain("Zq7-generated-Pw");
  });
});

const openerOf = (payload: Record<string, unknown>): unknown =>
  (prepareMongoDBotInput({ payload: { message: "remove the old entry", ...payload } } as never, { userId: "owner", sessionId: "s1" })["messages"] as unknown[]).at(-1);

const REMOVALS = [
  ["atlas-delete-access-list-entry", { entryValue: "203.0.113.0/24" }],
  ["atlas-delete-db-user", { databaseName: "admin", username: "reporting" }],
] as const;

describe("a removal is proposed from the owner's own chat message only", () => {
  const propose = (tool: string, args: object) => ({ tool, arguments: args, expectedEffect: "Removes it." });

  it.each(REMOVALS)("lets the owner's chat propose %s", async (tool, args) => {
    for (const spelled of [tool, `mongodb__${tool.replaceAll("-", "_")}`]) {
      const { reached } = await callThroughPolicy(PROPOSE_WRITE_TOOL, propose(spelled, args), [openerOf({ kind: "chat" })]);
      expect(reached, spelled).toBe(true);
    }
  });

  it.each(
    REMOVALS.flatMap(([tool, args]) =>
      [
        ["a watch run", { kind: "alert_delta" }],
        ["a run of new findings", { kind: "findings_delta" }],
        ["a forwarded message", { kind: "chat", forwarded: true }],
        ["a message sent through a bot", { kind: "chat", viaBot: true }],
      ].map(([from, payload]) => [tool, from as string, payload as Record<string, unknown>, args] as const),
    ),
  )("refuses %s from %s", async (tool, _from, payload, args) => {
    for (const spelled of [tool, `mongodb__${tool.replaceAll("-", "_")}`]) {
      const { reached, result } = await callThroughPolicy(PROPOSE_WRITE_TOOL, propose(spelled, args), [openerOf(payload)]);
      expect(reached).toBe(false);
      expect(result.status).toBe("error");
      expect(String(result.content)).toContain("own chat");
    }
  });

  it("refuses one whose arguments arrive as a string outside the owner's chat", async () => {
    const { reached } = await callThroughPolicy(PROPOSE_WRITE_TOOL, JSON.stringify(propose(...REMOVALS[1])), [openerOf({ kind: "alert_delta" })]);
    expect(reached).toBe(false);
  });

  it.each(REMOVALS)("records %s for the watched project and cluster", async (tool, args) => {
    const { propose: record, proposals } = register();
    expect(await record(propose(tool, args))).toMatchObject({ ok: true, status: "proposed" });
    expect(proposals).toEqual([
      expect.objectContaining({ tool, arguments: { projectId: PROJECT, ...args }, target: { projectId: PROJECT, clusterName: CLUSTER } }),
    ]);
  });

  it.each([
    ["an address", "203.0.113.7"],
    ["the open IPv4 block, since removing it narrows access", "0.0.0.0/0"],
    ["an IPv6 block outside global unicast, since removing it narrows access", "::/0"],
  ])("records the removal of %s", async (_label, entryValue) => {
    const { propose: record } = register();
    expect(await record(propose("atlas-delete-access-list-entry", { entryValue }))).toMatchObject({ ok: true });
  });

  it("records the removal of an external user", async () => {
    const { propose: record } = register();
    expect(await record(propose("atlas-delete-db-user", { databaseName: "$external", username: "CN=app" }))).toMatchObject({ ok: true });
  });

  it.each([
    ["another project", "atlas-delete-access-list-entry", { projectId: "64a1f3c2e8b94d0012c7ffff", entryValue: "203.0.113.7" }, /not the watched project/],
    ["no entry", "atlas-delete-access-list-entry", {}, /entryValue/],
    ["a security group", "atlas-delete-access-list-entry", { entryValue: "sg-0123456789abcdef0" }, /entryValue/],
    ["a list of entries", "atlas-delete-access-list-entry", { entryValue: ["203.0.113.7"] }, /entryValue/],
    ["a prefix longer than the address", "atlas-delete-access-list-entry", { entryValue: "203.0.113.0/33" }, /entryValue/],
    ["a comment", "atlas-delete-access-list-entry", { entryValue: "203.0.113.7", comment: "x" }, /comment/],
    ["a user on a database that is not an authentication database", "atlas-delete-db-user", { databaseName: DB, username: "u" }, /admin or \$external/],
    ["a user with no database", "atlas-delete-db-user", { username: "u" }, /admin or \$external/],
    ["no user name", "atlas-delete-db-user", { databaseName: "admin" }, /username/],
    ["an empty user name", "atlas-delete-db-user", { databaseName: "admin", username: "" }, /username/],
  ])("refuses %s", async (_label, tool, args, reason) => {
    const { propose: record, proposals, audit } = register();
    const reply = await record(propose(tool, args));
    expect(reply).toMatchObject({ ok: false, status: "refused" });
    expect(String(reply["reason"])).toMatch(reason);
    expect(proposals).toEqual([]);
    expect(audit).toHaveLength(1);
  });

  it("names the removals to a model that asks for an unknown tool, and in the tool's description", async () => {
    const { propose: record, registered } = register();
    const reply = await record(propose("atlas-delete-user", {}));
    for (const [tool] of REMOVALS) {
      expect(String(reply["message"])).toContain(tool);
      expect(registered[0]!.description).toContain(tool);
    }
  });
});

describe("a write never carries server-side JavaScript or an internal operator", () => {
  const script = { $function: { body: "function () { return true; }", args: [], lang: "js" } };
  const nested = (levels: number, leaf: object): object => (levels === 0 ? leaf : { deeper: nested(levels - 1, leaf) });
  const on = (args: object) => ({ database: DB, collection: "orders", ...args });

  it.each([
    ["delete-many", on({ filter: { $where: "sleep(1000) || true" } }), "filter"],
    ["delete-many", on({ filter: { $or: [{ n: 1 }, { items: { $elemMatch: { $expr: script } } }] } }), "filter"],
    ["delete-many", on({ filter: JSON.stringify({ $where: "true" }) }), "filter"],
    ["delete-many", on({ filter: { $expr: { $_internalJsEmit: { eval: "x", this: "$$ROOT" } } } }), "filter"],
    ["update-many", on({ filter: { $where: "true" }, update: { $set: { n: 1 } } }), "filter"],
    ["update-many", on({ filter: {}, update: [{ $set: { total: script } }] }), "update"],
    ["update-many", on({ filter: {}, update: [JSON.stringify({ $set: { total: script } })] }), "update"],
    ["insert-many", on({ documents: [{ n: 1 }, { rows: [{ $accumulator: {} }] }] }), "documents"],
    ["insert-many", on({ documents: [JSON.stringify({ n: { $where: "x" } })] }), "documents"],
    ["insert-many", on({ documents: [nested(101, { n: 1 })] }), "documents"],
  ])("refuses %s %j before anything waits for approval", async (tool, args, argument) => {
    const { propose, proposals, audit } = register();
    const reply = await propose({ tool, arguments: args, expectedEffect: "x" });
    expect(reply).toMatchObject({ ok: false, status: "refused" });
    expect(String(reply["reason"])).toContain(`${tool}: ${argument}: server-side JavaScript`);
    expect(proposals).toEqual([]);
    expect(audit).toHaveLength(1);
  });

  it.each([
    ["delete-many", on({ filter: { $expr: { $gt: ["$spent", "$budget"] } } })],
    ["update-many", on({ filter: { where: "here" }, update: [{ $set: { total: { $add: ["$a", "$b"] } } }] })],
    ["insert-many", on({ documents: [nested(60, { note: "$where is only text here" })] })],
  ])("still records an ordinary %s", async (tool, args) => {
    const { propose } = register();
    expect(await propose({ tool, arguments: args, expectedEffect: "x" })).toMatchObject({ status: "proposed" });
  });
});

describe("a bulk write needs a filter that sets a condition", () => {
  const filters: [string, object][] = [
    ["no filter", {}],
    ["an empty filter", { filter: {} }],
    ["a comment alone", { filter: { $comment: "all of them" } }],
    ["a __proto__ key alone", { filter: JSON.parse('{"__proto__":{"n":1}}') }],
    ["a key that holds nothing", { filter: { n: undefined } }],
    ["a null filter", { filter: null }],
    ["a list", { filter: [{ n: 1 }] }],
    ["a string", { filter: '{"n":1}' }],
  ];
  const bulk = (tool: string, over: object) => ({ database: DB, collection: "orders", ...(tool === "update-many" ? { update: { $set: { n: 2 } } } : {}), ...over });

  it.each(["delete-many", "update-many"].flatMap((tool) => filters.map(([name, over]) => [tool, name, over] as const)))(
    "refuses %s with %s before anything waits for approval",
    async (tool, _name, over) => {
      const { propose, proposals, audit } = register();

      const reply = await propose({ tool, arguments: bulk(tool, over), expectedEffect: "x" });

      expect(reply).toMatchObject({ ok: false, status: "refused" });
      expect(String(reply["reason"])).toContain(`${tool}: filter is required and must set a condition`);
      expect(proposals).toEqual([]);
      expect(audit).toHaveLength(1);
    },
  );

  it.each(["delete-many", "update-many"])("still records %s with a condition, a comment beside it", async (tool) => {
    const { propose } = register();

    expect(await propose({ tool, arguments: bulk(tool, { filter: { $comment: "old", n: 1 } }), expectedEffect: "x" })).toMatchObject({ status: "proposed" });
  });
});

describe("a bulk write's filter must give the same count twice", () => {
  const bulk = (tool: string, filter: object) => ({ database: DB, collection: "orders", filter, ...(tool === "update-many" ? { update: { $set: { n: 2 } } } : {}) });
  const refused: [string, object][] = [
    ["$sampleRate", { $sampleRate: 0.5 }],
    ["$rand", { $expr: { $lt: [{ $rand: {} }, 0.5] } }],
    ["$$NOW", { $expr: { $lt: ["$createdAt", "$$NOW"] } }],
    ["$$CLUSTER_TIME", { $expr: { $lt: ["$ts", "$$CLUSTER_TIME"] } }],
    ["a near query", { loc: { $near: [0, 0] } }],
    ["an operator nobody listed", { $or: [{ n: 1 }, { n: { $future: 1 } }] }],
  ];

  it.each(["delete-many", "update-many"].flatMap((tool) => refused.map(([name, filter]) => [tool, name, filter] as const)))("refuses %s with %s", async (tool, _name, filter) => {
    const { propose, proposals } = register();

    const reply = await propose({ tool, arguments: bulk(tool, filter), expectedEffect: "x" });

    expect(reply).toMatchObject({ ok: false, status: "refused" });
    expect(String(reply["reason"])).toMatch(/same count twice|not on the list/);
    expect(proposals).toEqual([]);
  });

  it.each(["delete-many", "update-many"])("still records %s with ordinary operators", async (tool) => {
    const { propose } = register();

    expect(await propose({ tool, arguments: bulk(tool, { $or: [{ n: { $gt: 1 } }, { $expr: { $gt: ["$spent", "$budget"] } }] }), expectedEffect: "x" })).toMatchObject({ status: "proposed" });
  });
});

// The same cases as in packages/mongodbot-local/src/writeScope.test.mjs.
const OUTSIDE_GLOBAL_UNICAST = [
  { cidrBlocks: ["fd00:1234::/48"] },
  { cidrBlocks: ["4000::/48"] },
  { cidrBlocks: ["1fff:ffff:ffff::/48"] },
  { cidrBlocks: ["::fffe:0:0/96"] },
  { cidrBlocks: ["64:ff9b::/96"] },
  { ipAddresses: ["::1"] },
  { ipAddresses: ["fe80::1"] },
  { ipAddresses: ["ff02::1"] },
  { ipAddresses: ["::1:ffff:cb00:7107"] },
];
const HIDES_EVERYTHING_OR_MAPPED = [
  { cidrBlocks: ["::ffff:0:0/96"] },
  { cidrBlocks: ["::1/48"] },
  { cidrBlocks: ["0.0.5.5/16"] },
  { cidrBlocks: ["::0.0.0.1/64"] },
  { cidrBlocks: ["0:0:0:0:0:ffff:0:0/96"] },
  { cidrBlocks: ["::ffff:203.0.113.0/120"] },
  { cidrBlocks: ["::fffe:0:0/95"] },
  { ipAddresses: ["::ffff:203.0.113.7"] },
  { ipAddresses: ["::FFFF:CB00:7107"] },
  { ipAddresses: ["::ffff:0.0.0.0"] },
];
const ORDINARY = [
  { cidrBlocks: ["203.0.113.0/24", "198.51.100.7/32", "8.8.0.0/16", "100.64.0.0/16"] },
  { cidrBlocks: ["2600:1f18:abcd::/48", "2001:db8:1:2::/64", "2001:db8::1/128", "3fff:ffff:ffff::/48"] },
  { ipAddresses: ["8.8.8.8", "2600:1f18:abcd::1", "2000::1", "3fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff"] },
];

describe("propose_write and the access list", () => {
  it.each(HIDES_EVERYTHING_OR_MAPPED)("refuses %j: an all-addresses network or an IPv4-mapped range", async (args) => {
    const { propose, proposals } = register();
    const reply = await propose({ tool: "atlas-create-access-list", arguments: args, expectedEffect: "Adds the entry." });
    expect(reply["status"]).toBe("refused");
    expect(reply["reason"]).toMatch(/all-addresses|outside the IPv6 global unicast block 2000::\/3/);
    expect(proposals).toHaveLength(0);
  });

  it.each(OUTSIDE_GLOBAL_UNICAST)("refuses %j: IPv6 outside global unicast", async (args) => {
    const { propose, proposals } = register();
    const reply = await propose({ tool: "atlas-create-access-list", arguments: args, expectedEffect: "Adds the entry." });
    expect(reply["reason"]).toMatch(/outside the IPv6 global unicast block 2000::\/3/);
    expect(proposals).toHaveLength(0);
  });

  it.each(ORDINARY)("records %j", async (args) => {
    const { propose } = register();
    expect(await propose({ tool: "atlas-create-access-list", arguments: args, expectedEffect: "Adds the entry." })).toMatchObject({ status: "proposed" });
  });
});

describe("the card's rule for a password inside an address", () => {
  const shown = (text: string): string => (maskForDisplay("insert-many", { text }) as { text: string }).text;

  // A rule that reads the scheme before "://" starts again at every word of a line of hyphenated words and takes time that
  // grows with the square of the line (2.9 s on 128,000 characters); the rule anchored on "://" takes a few milliseconds.
  it.each([64_000, 128_000, 256_000])("takes under a second on a line of %i characters, whatever the line repeats", (size) => {
    const repeated = (unit: string): string => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
    for (const unit of ["a-", "ab-cd-", "a.b-c+d ", "://", "://a:", "://a:b:", "x://u:"]) {
      const text = repeated(unit);
      const started = performance.now();
      shown(text);
      const took = performance.now() - started;
      expect(took, JSON.stringify(unit) + ": " + took + " ms").toBeLessThan(1000);
    }
  }, 60_000);

  it("hides the password after a scheme of any length, and leaves what is not an address as written", () => {
    for (const scheme of [3, 31, 32, 33, 64, 300]) {
      expect(shown("see " + "a".repeat(scheme) + "://user:hunter2@host/db ok")).toBe("see " + "a".repeat(scheme) + "://user:***@host/db ok");
    }
    expect(shown("mongodb+srv://u:p%40ss@cluster0.example.net/db")).toBe("mongodb+srv://u:***@cluster0.example.net/db");
    expect(shown("listening on http://host:3000/a:b and a-b-c")).toBe("listening on http://host:3000/a:b and a-b-c");
  });
});

describe("a join this run saw is recorded with an index proposal, by code", () => {
  const LOOKUP = { $lookup: { from: "orders", localField: "sku", foreignField: "sku", as: "o" } };
  const answered = (id: string, name: string, args: object, structuredContent: object) => [
    new AIMessage({ content: "", tool_calls: [{ id, name, args: args as Record<string, unknown> }] }),
    new ToolMessage({ content: JSON.stringify({ content: [], structuredContent }), name, tool_call_id: id }),
  ];
  const listed = answered("list", "mongodb__collection_indexes", { database: DB, collection: "orders" }, { classicIndexes: [{ name: "_id_", key: { _id: 1 } }], searchIndexes: [] });
  const explained = (stage: object) =>
    answered("join", "mongodb__explain", { database: DB, collection: "visits", method: [{ name: "aggregate", arguments: { pipeline: [stage] } }], verbosity: "queryPlanner" }, { explainResult: {} });
  const index = { database: DB, collection: "orders", definition: [{ type: "classic", keys: { sku: 1 } }] };

  // The whole policy chain around the registered tool's own body.
  async function proposed(messages: unknown[], extra: { input?: object; args?: object; tool?: string; given?: object } = {}) {
    const { propose, proposals } = register();
    const args = { tool: extra.tool ?? "create-index", arguments: JSON.stringify({ ...(extra.given ?? index), ...extra.args }), expectedEffect: "joinSeen: true. A $lookup reads it.", ...extra.input };
    const invoke = chain([]).wraps.reduceRight<Handler>((next, wrap) => (request) => wrap(request, next), async (request) => {
      const content = JSON.stringify(await propose((request as { toolCall: { args: unknown } }).toolCall.args));
      return new ToolMessage({ content, name: PROPOSE_WRITE_TOOL, tool_call_id: "c1" });
    });
    await invoke({ toolCall: { id: "c1", name: PROPOSE_WRITE_TOOL, args }, state: { messages: [new HumanMessage("check"), ...messages, new AIMessage({ content: "", tool_calls: [{ id: "c1", name: PROPOSE_WRITE_TOOL, args }] })] } });
    return proposals;
  }

  it("records it for the collection the index is on", async () => {
    const graph = { $graphLookup: { from: "orders", startWith: "$sku", connectFromField: "sku", connectToField: "sku", as: "o" } };
    for (const stage of [LOOKUP, graph]) expect((await proposed([...listed, ...explained(stage)]))[0]!["joinSeen"]).toBe(true);
  });

  it("records nothing without one, or for a join of another collection", async () => {
    for (const messages of [listed, [...listed, ...explained({ $lookup: { ...LOOKUP.$lookup, from: "customers" } })]]) {
      const proposals = await proposed(messages);
      expect(proposals).toHaveLength(1);
      expect(proposals[0]).not.toHaveProperty("joinSeen");
    }
  });

  it("cannot be set by the model, in the tool's input, its arguments or its words", async () => {
    const byInput = await proposed(listed, { input: { joinSeen: true } });
    expect(byInput).toHaveLength(1);
    expect(byInput[0]).not.toHaveProperty("joinSeen");
    for (const proposal of await proposed(listed, { args: { joinSeen: true } })) expect(proposal).not.toHaveProperty("joinSeen");
  });

  it("is kept off a proposal of any other tool", async () => {
    const proposals = await proposed([...listed, ...explained(LOOKUP)], { tool: "create-collection", given: { database: DB, collection: "orders" } });
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).not.toHaveProperty("joinSeen");
  });
});
