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

// The agent process never calls Anthropic: the tool pod runs main.ts' entrypoint to build the registered ChatAnthropic
// and calls it through the SDK's LangChainLLMAdapter (runner-shared 0.11.17 server/tool.js resolveLlmForRequest,
// sdk-langgraph 0.11.17 llm_adapter.js). This sends one request that way to a stub provider on loopback.

import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from "@langchain/core/messages";
import { LLMPodInvokeRequestSchema, SecureLLMProxy, serializeInvokeLLMRequestArguments } from "@mongodb-js/agent-engine-runner-shared";
import { READ_ONLY_MCP_TOOLS } from "@mongodbot/agent";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  builder: undefined as (() => unknown) | undefined,
  built: undefined as { llm: unknown; options: Record<string, unknown> } | undefined,
  discovered: [] as string[],
}));

vi.mock("@mongodb-js/agent-engine-sdk-langgraph", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    AgentEngineToolSandboxBackend: class {
      readonly id = "agent-engine-toolpod";
    },
    App: class {
      private readonly registered: string[] = [];
      get agentConfig() {
        return { mcp: { servers: {} }, features: { memory: false } };
      }
      ready() {
        return Promise.resolve();
      }
      tool(options: { name?: string } = {}) {
        return (fn: { name: string }) => {
          this.registered.push(options.name ?? fn.name);
          return fn;
        };
      }
      entrypoint(fn: () => unknown) {
        harness.builder = fn;
        return fn;
      }
      prepareAgentInput(fn: unknown) {
        return fn;
      }
      getTools() {
        return [...new Set([...harness.discovered, ...this.registered])].map((name) => ({ name }));
      }
      checkpointer() {
        return null;
      }
      deepAgent(llm: unknown, options: Record<string, unknown>) {
        harness.built = { llm, options };
        return {};
      }
    },
  };
});

interface Captured {
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
}

const captured: Captured[] = [];
let server: Server;
const environment = { ...process.env };

const sse = (events: [string, Record<string, unknown>][]) => events.map(([type, data]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`).join("");

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      captured.push({ headers: request.headers, body: parsed });
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        sse([
          ["message_start", { message: { id: "msg_stub", type: "message", role: "assistant", model: parsed["model"], content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }],
          ["content_block_start", { index: 0, content_block: { type: "text", text: "" } }],
          ["content_block_delta", { index: 0, delta: { type: "text_delta", text: "ok" } }],
          ["content_block_stop", { index: 0 }],
          ["message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }],
          ["message_stop", {}],
        ]),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env["ANTHROPIC_API_KEY"] = "stub-not-a-key";
  process.env["ANTHROPIC_API_URL"] = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env["MONGODBOT_PROJECT_ID"] = "64a1f3c2e8b94d0012c7a5e1";
  process.env["MONGODBOT_CLUSTER_NAME"] = "watched-cluster";
  process.env["MONGODBOT_DATABASE_NAME"] = "shop";
  vi.spyOn(console, "log").mockImplementation(() => {});
  harness.discovered = [...READ_ONLY_MCP_TOOLS, "recall_memory", "recall_episodes", "recall_preferences"];
  await import("./main.js");
  harness.builder!();
});

afterAll(async () => {
  vi.restoreAllMocks();
  process.env = environment;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

type Middleware = { name: string; wrapToolCall?: (request: unknown, handler: () => Promise<ToolMessage>) => Promise<ToolMessage> };

// What a successful result of each tool looks like to the ledger: a docs page for the docs reader, text for the rest.
const resultOf = (name: string) =>
  name === "mongodb_docs_fetch" ? JSON.stringify({ ok: true, url: "https://www.mongodb.com/docs/manual/indexes/", text: "Indexes" }) : `reading of ${name}`;

async function ledgered(name: string, id: string): Promise<ToolMessage> {
  const ledger = (harness.built!.options["middleware"] as Middleware[]).find((item) => item.name === "evidenceLedger")!;
  return ledger.wrapToolCall!({ toolCall: { name, id, args: {} }, state: { messages: [] } }, async () => new ToolMessage({ content: resultOf(name), name, tool_call_id: id }));
}

async function sendAsTheToolPod(messages: unknown[], tools: string[]): Promise<Captured> {
  const dist = path.resolve(import.meta.dirname, "../../node_modules/@mongodb-js/agent-engine-sdk-langgraph/dist");
  const { LangChainLLMAdapter } = await import(pathToFileURL(path.join(dist, "llm_adapter.js")).href);
  const { lcMessagesToPlatform } = await import(pathToFileURL(path.join(dist, "messages.js")).href);
  const declared = tools.map((name) => ({ type: "function", function: { name, description: name, parameters: { type: "object", properties: {} } } }));
  const proxy = new SecureLLMProxy({
    oeUrl: "http://127.0.0.1:9",
    executionId: "stub",
    modelName: "claude-haiku-5-5",
    llmId: "__default__",
    boundTools: declared,
    boundToolChoice: undefined,
    operationalSteps: { observeAtLeast() {} },
    durableMemory: null,
    guardrailReviewProtocol: true,
  } as never);
  const wire = JSON.parse(JSON.stringify(serializeInvokeLLMRequestArguments(proxy["buildInvokeRequest"](lcMessagesToPlatform(messages), null, null, true))));
  const pod = LLMPodInvokeRequestSchema.parse({ execution_id: "stub", arguments: wire });
  const adapter = new LangChainLLMAdapter(harness.built!.llm, pod.arguments.tools, pod.arguments.tool_choice);
  for await (const _chunk of adapter.stream(pod.arguments.messages, {})) void _chunk;
  return captured.at(-1)!;
}

describe("context editing on the request the tool pod sends", () => {
  it("clears nothing a claim can cite, no read_file page and no helper report, and only past a backstop trigger", async () => {
    const offered = [...new Set([...(harness.built!.options["tools"] as { name: string }[]).map((tool) => tool.name), "read_file", "grep", "task"])];
    const results = await Promise.all(offered.map((name, index) => ledgered(name, `toolu_${index}`)));
    const citable = results.filter((result) => String(result.content).includes('evidence-id="E')).map((result) => result.name!);
    expect(citable).toEqual(expect.arrayContaining(["mongodb__find", "mongodb__aggregate", "search_knowledge", "mongodb_docs_fetch", "deployment_facts", "what_changed", "list_findings", "propose_write"]));

    const request = await sendAsTheToolPod(
      [
        new HumanMessage("[chat message: end with a reply or unavailable]\nwhy is it slow?"),
        new AIMessage({ content: "", tool_calls: offered.map((name, index) => ({ id: `toolu_${index}`, name, args: {} })) }),
        ...results,
      ],
      offered,
    );

    expect(String(request.headers["anthropic-beta"]).split(",")).toContain("context-management-2025-06-27");
    const edits = (request.body["context_management"] as { edits: Record<string, unknown>[] } | undefined)?.edits;
    expect(edits).toHaveLength(1);
    expect(edits![0]).toMatchObject({
      type: "clear_tool_uses_20250919",
      trigger: { type: "input_tokens", value: 110_000 },
      keep: { type: "tool_uses", value: 6 },
      clear_at_least: { type: "input_tokens", value: 5_000 },
    });
    const excluded = edits![0]!["exclude_tools"] as string[];
    expect(excluded).toEqual(expect.arrayContaining([...citable, "read_file", "task", "recall_preferences"]));
    for (const clearable of ["web_search", "recall_memory", "recall_episodes", "grep"]) expect(excluded).not.toContain(clearable);

    // The client sends the whole history: the editing is the provider's, past the trigger.
    const sent = JSON.stringify(request.body["messages"]);
    for (const result of results.filter((item) => citable.includes(item.name!))) expect(sent).toContain(/evidence-id=\\"(E[0-9a-f]{12})/.exec(JSON.stringify(result.content))![1]);
    expect(request.body["max_tokens"]).toBe(64_000);
  });

  const offeredTools = () => [...new Set([...(harness.built!.options["tools"] as { name: string }[]).map((tool) => tool.name), "read_file", "grep", "task"])];
  const namesSent = (request: Captured) => ((request.body["tools"] ?? []) as { name: string }[]).map((tool) => tool.name);
  const excludedIn = (request: Captured) => (request.body["context_management"] as { edits: { exclude_tools?: string[] }[] }).edits[0]!.exclude_tools ?? [];
  const NEVER = ["deployment_facts", "list_findings", "mongodb__aggregate", "mongodb__find", "mongodb_docs_fetch", "read_file", "search_knowledge", "task"];

  /** The tools the shipped middleware leaves a run of this kind. */
  async function boundFor(kind: string): Promise<string[]> {
    const scope = (harness.built!.options["middleware"] as { name: string; wrapModelCall: (request: unknown, handler: (request: { tools: { name: string }[] }) => unknown) => unknown }[]).find((item) => item.name === "watchToolScope")!;
    const opener = kind === "chat" ? "[chat message: end with a reply or unavailable]" : "[scheduled watch run: end with a finding or unavailable]";
    const request = { state: { messages: [new HumanMessage(`${opener}\nlook`)] }, systemMessage: new SystemMessage("Rules."), tools: offeredTools().map((name) => ({ name })) };
    return (await scope.wrapModelCall(request, (given) => given.tools.map((tool) => tool.name))) as string[];
  }

  it.each(["chat", "alert_delta"])("names in a %s request's exclude list only tools that request holds", async (kind) => {
    const bound = await boundFor(kind);

    const request = await sendAsTheToolPod([new HumanMessage("look")], bound);

    expect(namesSent(request).sort()).toEqual([...bound].sort());
    expect(excludedIn(request).filter((name) => !bound.includes(name))).toEqual([]);
    expect(excludedIn(request)).toEqual(expect.arrayContaining(NEVER.filter((name) => bound.includes(name))));
    expect(bound.includes("mongodb__find")).toBe(kind === "chat");
  });

  it("cuts the list to a request of few tools, and leaves it out when none of them is cited", async () => {
    expect(excludedIn(await sendAsTheToolPod([new HumanMessage("look")], ["grep", "deployment_facts", "read_file"])).sort()).toEqual(["deployment_facts", "read_file"]);

    const uncited = await sendAsTheToolPod([new HumanMessage("look")], ["grep", "web_search"]);
    expect((uncited.body["context_management"] as { edits: object[] }).edits[0]).not.toHaveProperty("exclude_tools");
  });

  it("asks for no editing on a request with no tools", async () => {
    const request = await sendAsTheToolPod([new HumanMessage("summarize this")], []);

    expect(request.body).not.toHaveProperty("context_management");
  });
});
