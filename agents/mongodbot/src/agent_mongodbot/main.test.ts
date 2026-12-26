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

// Adapted from mongodb/agents at 9a5ed12:
// agents/atlas-explorer/src/agent_atlas_explorer/main.test.ts

import { AIMessage, HumanMessage as HumanMessageValue, SystemMessage, type HumanMessage } from "@langchain/core/messages";
import { runWithCallAbortSignal, runWithExecutionContext } from "@mongodb-js/agent-engine-runner-shared";
import {
  MemorySaver,
  emptyCheckpoint,
  type BaseCheckpointSaver,
} from "@langchain/langgraph";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";

import {
  HELPER_MIDDLEWARE_NAMES,
  MAIN_MIDDLEWARE_NAMES,
  MONGODBOT_SYSTEM_PROMPT,
  prepareMongoDBotInput,
} from "@mongodbot/agent";

import { mongodbotConfig } from "./config.js";

type ToolBody = ((input?: unknown) => Promise<string>) & { supportsCallInterrupt?: boolean };

const harness = vi.hoisted(() => {
  const tools = [
    { name: "mongodb__find" },
    { name: "mongodb__aggregate" },
    { name: "mongodb__drop_collection" },
    { name: "mongodb__atlas_create_db_user" },
    { name: "mongodb__list_databases" },
    { name: "mongodb__future_mutating_operation" },
  ];
  const config = {
    llm: { provider: "anthropic", model: "claude-sonnet-5-5", maxTokens: 64000 },
    backupLlm: undefined as { provider: string; model: string; maxTokens: number } | undefined,
    watchedTarget: { projectId: "", clusterName: "", databaseName: "" },
    writeGate: { scratchDatabases: ["mongodbot_scratch"] },
    inputGuard: { mode: "enforce" },
    diagnostics: { logRuntimeLifecycle: true },
  };
  const model: { id: string; maxTokens?: number } = { id: "stub-model" };
  const graph = { id: "mongodbot-graph" };

  return {
    tools,
    config,
    model,
    checkpointer: undefined as unknown,
    graph,
    memoryFeature: false as boolean | null,
    mcpServers: { mongodb: { url: "https://mcp.mongodb.com" } } as Record<string, unknown>,
    diagnostics: {
      recordExecution: vi.fn(),
      recordGraphBuild: vi.fn(),
    },
    startRuntimeDiagnostics: vi.fn(),
    proposalOptions: undefined as { currentPayload?: unknown } | undefined,
    preferenceOptions: undefined as { currentUser?: unknown } | undefined,
    registeredTools: [] as Array<{
      name?: string;
      isLocal?: boolean;
      network?: readonly string[];
    }>,
    startupEvents: [] as string[],
    sessionFinishRequests: [] as string[],
    bodies: new Map<string, ToolBody>(),
    finishSessionStatus: "requested" as string,
    agentWorkdirAtAppConstruction: undefined as string | undefined,
    appName: undefined as string | undefined,
    builder: undefined as (() => unknown) | undefined,
    prepareAgentInput: undefined as ((...args: never[]) => unknown) | undefined,
    buildLLM: vi.fn((_options: unknown) => model),
    deepAgent: vi.fn((_model: unknown, _options: unknown) => graph),
    run: vi.fn(),
  };
});

vi.mock("@mongodb-js/agent-engine-sdk-langgraph", () => ({
  // As the SDK's own: it brands the tool it is given (dist/call_interrupt.js).
  withCallInterruptSupport: (tool: { supportsCallInterrupt?: boolean }) => Object.assign(tool, { supportsCallInterrupt: true }),
  AgentEngineToolSandboxBackend: class {
    readonly id = "agent-engine-toolpod";

    execute(): void {}
  },
  App: class {
    constructor(options: { appName: string }) {
      harness.startupEvents.push("app");
      harness.agentWorkdirAtAppConstruction = process.env.AGENTIC_AGENT_WORKDIR;
      harness.appName = options.appName;
    }

    get agentConfig(): {
      mcp: { servers: Record<string, unknown> };
      features: { memory: boolean | null };
    } {
      return { mcp: { servers: harness.mcpServers }, features: { memory: harness.memoryFeature } };
    }

    ready(): Promise<void> {
      return Promise.resolve();
    }

    tool(options: {
      name?: string;
      isLocal?: boolean;
      network?: readonly string[];
    } = {}) {
      harness.registeredTools.push(options);
      return (fn: unknown) => {
        if (options.name !== undefined) harness.bodies.set(options.name, fn as ToolBody);
        return fn;
      };
    }

    entrypoint(fn: () => unknown): () => unknown {
      harness.builder = fn;
      return fn;
    }

    prepareAgentInput(fn: (...args: never[]) => unknown): (...args: never[]) => unknown {
      harness.prepareAgentInput = fn;
      return fn;
    }

    finishSession(): string {
      harness.sessionFinishRequests.push(harness.finishSessionStatus);
      return harness.finishSessionStatus;
    }

    getTools(): readonly { name: string }[] {
      const registered = harness.registeredTools.flatMap((tool) =>
        tool.name === undefined ? [] : [{ name: tool.name }],
      );
      return [...harness.tools, ...registered];
    }

    checkpointer(): unknown {
      return harness.checkpointer;
    }

    deepAgent(_model: unknown, options: unknown): unknown {
      return harness.deepAgent(_model, options);
    }

    run(): unknown {
      return harness.run();
    }

    llm(model: unknown): unknown {
      return model;
    }
  },
}));

vi.mock("./config.js", () => ({ mongodbotConfig: harness.config }));

vi.mock("@mongodbot/agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@mongodbot/agent")>();
  return {
    ...actual,
    buildLLM: harness.buildLLM,
    startRuntimeDiagnostics: harness.startRuntimeDiagnostics,
    registerPreferenceTool: (...args: Parameters<typeof actual.registerPreferenceTool>) => {
      harness.preferenceOptions = args[1];
      return actual.registerPreferenceTool(...args);
    },
    registerWriteProposalTool: (...args: Parameters<typeof actual.registerWriteProposalTool>) => {
      harness.proposalOptions = args[1];
      actual.registerWriteProposalTool(...args);
    },
  };
});

async function loadBuilder(): Promise<() => unknown> {
  if (harness.builder === undefined) {
    await import("./main.js");
  }
  if (harness.builder === undefined) {
    throw new Error("agent builder was not registered");
  }
  return harness.builder;
}

function deepAgentOptions(): Record<string, unknown> {
  return harness.deepAgent.mock.calls[0]?.[1] as Record<string, unknown>;
}

describe("MongoDBot graph assembly", () => {
  const previousAgentWorkdir = process.env.AGENTIC_AGENT_WORKDIR;
  const networkCalls: unknown[] = [];

  beforeEach(() => {
    harness.buildLLM.mockClear();
    harness.deepAgent.mockClear();
    harness.startRuntimeDiagnostics.mockReset();
    harness.startRuntimeDiagnostics.mockReturnValue(harness.diagnostics);
    harness.diagnostics.recordExecution.mockClear();
    harness.diagnostics.recordGraphBuild.mockClear();
    harness.checkpointer = new MemorySaver();
    harness.config.watchedTarget = {
      projectId: "",
      clusterName: "",
      databaseName: "",
    };
    networkCalls.length = 0;
    harness.sessionFinishRequests.length = 0;
    harness.finishSessionStatus = "requested";
    vi.stubGlobal("fetch", (...args: unknown[]) => {
      networkCalls.push(args);
      return Promise.reject(new Error("network is not allowed in this test"));
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (previousAgentWorkdir === undefined) {
      delete process.env.AGENTIC_AGENT_WORKDIR;
    } else {
      process.env.AGENTIC_AGENT_WORKDIR = previousAgentWorkdir;
    }
  });

  it("builds a single deep agent with the knowledge tools and platform checkpoints", async () => {
    delete process.env.AGENTIC_AGENT_WORKDIR;

    const { app } = await import("./main.js");

    expect(app).toBeDefined();
    expect(harness.appName).toBe("mongodbot");
    expect(harness.agentWorkdirAtAppConstruction).toBe(process.cwd());
    expect(harness.startupEvents).toEqual(["app"]);
    expect(harness.builder).toBeTypeOf("function");

    harness.builder!();

    expect(harness.buildLLM).toHaveBeenCalledWith({
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      logPrefix: "mongodbot",
    });
    expect(harness.deepAgent).toHaveBeenCalledWith(
      harness.model,
      expect.objectContaining({
        tools: [
          { name: "search_knowledge" },
          { name: "list_knowledge_sources" },
          { name: "list_findings" },
          { name: "acknowledge_finding" },
          { name: "snooze_finding" },
          { name: "deployment_facts" },
          { name: "recently_told" },
          { name: "what_changed" },
          { name: "incident_file" },
          { name: "list_ping_record" },
          { name: "forget_ping_record" },
          { name: "propose_write" },
          { name: "mongodb_docs_fetch" },
          { name: "web_search" },
          { name: "local_server" },
          { name: "cluster_metrics" },
        ],
        systemPrompt: expect.stringContaining(MONGODBOT_SYSTEM_PROMPT),
        checkpointer: harness.checkpointer,
        // The chain is written out once, in MAIN_MIDDLEWARE_NAMES, so a
        // reorder or an insertion anywhere fails here, not only at the ends.
        // The three assembleDeepAgent builds come first, in the slots of the
        // ones deepagents would build.
        middleware: ["SkillsMiddleware", "FilesystemMiddleware", "SummarizationMiddleware", "requestView", "watchToolScope", ...MAIN_MIDDLEWARE_NAMES, "slowQueryDigest", "progressSteps"].map((name) =>
          expect.objectContaining({ name }),
        ),
      }),
    );
    const [helper] = deepAgentOptions().subagents as Record<string, unknown>[];
    expect(deepAgentOptions().subagents).toHaveLength(1);
    expect(Object.keys(helper)).toEqual([
      "name",
      "description",
      "systemPrompt",
      "tools",
      "middleware",
    ]);
    // Skills reach deepagents as a middleware, not as `skills:`, which would
    // make deepagents build its own SkillsMiddleware with `module: undefined`.
    expect("skills" in deepAgentOptions()).toBe(false);
    // The helper is read-only, so it has
    // the main agent's tools minus the two that change a finding and what was sent unasked.
    expect(helper).toMatchObject({
      name: "general-purpose",
      tools: (deepAgentOptions().tools as { name: string }[]).filter(
        (tool) => !["acknowledge_finding", "snooze_finding", "list_ping_record", "forget_ping_record", "propose_write", "recently_told", "local_server", "cluster_metrics"].includes(tool.name),
      ),
    });
    expect((helper["tools"] as { name: string }[]).map((tool) => tool.name)).toContain("list_findings");
    // The helper carries what the main agent carries, except the result
    // shaper and with the refusal marker added: its refusal must reach the
    // parent marked, not as a success-shaped report. The chain is written
    // out once, in HELPER_MIDDLEWARE_NAMES, so a reorder or an insertion
    // anywhere fails here.
    const helperMiddleware = helper["middleware"] as { name: string }[];
    expect(helperMiddleware.map((item) => item.name)).toEqual([
      "SkillsMiddleware",
      "FilesystemMiddleware",
      "SummarizationMiddleware",
      "requestView",
      "watchToolScope",
      ...HELPER_MIDDLEWARE_NAMES,
      "helperRecords",
      "slowQueryDigest",
      "progressSteps",
    ]);
    // The helper carries the main
    // agent's own middleware instances, so a helper built with differently
    // configured guards fails here.
    const shared = (chain: { name: string }[]) =>
      chain.filter((item) => !["deploymentFacts", "boundedResult", "modelRefusal", "runLimit", "helperRecords"].includes(item.name));
    const mainShared = shared(deepAgentOptions()["middleware"] as { name: string }[]);
    const helperShared = shared(helperMiddleware);
    expect(helperShared).toHaveLength(mainShared.length);
    helperShared.forEach((entry, index) => {
      expect(entry).toBe(mainShared[index]);
    });
    expect(networkCalls).toEqual([]);
  });

  // The helper's messages name no run kind, so it reads the running execution's payload, as the runner shares it.
  it("narrows the helper of a scheduled run by the payload of the running execution", async () => {
    const builder = await loadBuilder();
    builder();
    const [helper] = deepAgentOptions().subagents as { middleware: { name: string; wrapModelCall: (request: unknown, handler: (request: { tools: { name: string }[] }) => unknown) => unknown }[] }[];
    const scope = helper!.middleware.find((item) => item.name === "watchToolScope")!;
    const bound = (kind: string) =>
      runWithExecutionContext({ executionId: "e", payload: { payload: { kind } } } as never, () =>
        scope.wrapModelCall({ state: { messages: [new HumanMessageValue("HELPER look")] }, systemMessage: new SystemMessage("Rules."), tools: [{ name: "mongodb__find" }, { name: "read_file" }] }, (request) => request.tools.map((tool) => tool.name)),
      );

    expect(bound("alert_delta")).toEqual(["read_file"]);
    expect(bound("chat")).toEqual(["mongodb__find", "read_file"]);
  });

  it("lets a per-call Stop abort the docs read and web search, with the SDK's brand and the runner's call signal", async () => {
    await loadBuilder();
    const call = new AbortController();
    call.abort();
    const signals: boolean[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      signals.push(init.signal!.aborted);
      throw new DOMException("stopped", "AbortError");
    });

    await runWithCallAbortSignal(call.signal, () => harness.bodies.get("mongodb_docs_fetch")!({ url: "https://www.mongodb.com/docs/llms.txt" }));
    vi.unstubAllGlobals();

    expect(["mongodb_docs_fetch", "web_search"].map((name) => harness.bodies.get(name)!.supportsCallInterrupt)).toEqual([true, true]);
    expect(signals).toEqual([true]);
  });

  it("uses the configured provider and model", async () => {
    const builder = await loadBuilder();
    builder();

    expect(harness.buildLLM).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: mongodbotConfig.llm.provider,
        model: mongodbotConfig.llm.model,
      }),
    );
    // @langchain/anthropic 1.6.6 has no default for
    // claude-haiku-5-5 and falls back to 4096 output tokens; Haiku 5.5 thinks by
    // default and can spend all 4096 thinking, never writing the result JSON.
    expect(harness.model.maxTokens).toBe(mongodbotConfig.llm.maxTokens);
  });

  it("starts on the healthy model when the named backup has no key, and every answer says the backup is off", async () => {
    vi.stubEnv("GEMINI_API_KEY", "none");
    harness.config.backupLlm = { provider: "google", model: "gemini-4-hydrogen", maxTokens: 64000 };
    try {
      const builder = await loadBuilder();
      expect(builder).not.toThrow();
    } finally {
      delete harness.config.backupLlm;
      vi.unstubAllEnvs();
    }

    expect(harness.deepAgent).toHaveBeenCalledWith(harness.model, expect.anything());
    const chain = deepAgentOptions()["middleware"] as { name: string; wrapModelCall?: (request: unknown, next: () => Promise<unknown>) => Promise<{ content: string }> }[];
    expect(chain.map((item) => item.name)).not.toContain("backupModel");
    const answered = await chain.find((item) => item.name === "boundedResult")!.wrapModelCall!(
      { state: { messages: [new HumanMessageValue("hello")] }, messages: [], runtime: {} },
      async () => new AIMessage(JSON.stringify({ kind: "reply", workId: "unknown", summary: "Hello.", claims: [], coverageGaps: [] })),
    );
    expect(JSON.parse(answered.content).coverageGaps).toEqual(["there is no backup model: the model google/gemini-4-hydrogen needs GEMINI_API_KEY, which is not set"]);
  });

  it("exposes no MCP tool, write or read, while no watched target is configured", async () => {
    const builder = await loadBuilder();
    builder();

    const names = (deepAgentOptions().tools as { name: string }[]).map(
      (tool) => tool.name,
    );
    expect(names).toEqual([
      "search_knowledge",
      "list_knowledge_sources",
      "list_findings",
      "acknowledge_finding",
      "snooze_finding",
      "deployment_facts",
      "recently_told",
      "what_changed",
      "incident_file",
      "list_ping_record",
      "forget_ping_record",
      "propose_write",
      "mongodb_docs_fetch",
      "web_search",
      "local_server",
      "cluster_metrics",
    ]);
  });

  it("exposes only the registry's MCP tools once a watched target is configured", async () => {
    harness.config.watchedTarget = {
      projectId: "64a1f3c2e8b94d0012c7a5e1",
      clusterName: "watched-cluster",
      databaseName: "shop",
    };
    const builder = await loadBuilder();
    builder();

    const names = (deepAgentOptions().tools as { name: string }[]).map(
      (tool) => tool.name,
    );
    expect(names).toEqual([
      "mongodb__find",
      "mongodb__aggregate",
      "mongodb__list_databases",
      "search_knowledge",
      "list_knowledge_sources",
      "list_findings",
      "acknowledge_finding",
      "snooze_finding",
      "deployment_facts",
      "recently_told",
      "what_changed",
      "incident_file",
      "list_ping_record",
      "forget_ping_record",
      "propose_write",
      "mongodb_docs_fetch",
      "web_search",
      "local_server",
      "cluster_metrics",
    ]);
  });

  it("logs each unknown MCP tool as a coverage gap", async () => {
    harness.config.watchedTarget = {
      projectId: "64a1f3c2e8b94d0012c7a5e1",
      clusterName: "watched-cluster",
      databaseName: "shop",
    };
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const builder = await loadBuilder();
    builder();

    const lines = log.mock.calls.map((call) => String(call[0]));
    log.mockRestore();
    expect(
      lines.filter((line) => line.includes("coverage gap")),
    ).toEqual([
      expect.stringContaining("mongodb__future_mutating_operation"),
    ]);
  });

  it("keeps the shipped config's watched target empty and the input guard on", async () => {
    const actual = await vi.importActual<typeof import("./config.js")>(
      "./config.js",
    );

    expect(actual.mongodbotConfig.watchedTarget).toEqual({
      projectId: "",
      clusterName: "",
      databaseName: "",
    });
    expect(actual.mongodbotConfig.inputGuard).toEqual({ mode: "enforce" });
  });

  it("removes shell execution from the tool sandbox backend", async () => {
    const builder = await loadBuilder();
    builder();

    const backend = deepAgentOptions().backend as {
      id?: string;
      execute?: unknown;
    };
    expect(backend.id).toBe("agent-engine-toolpod");
    expect(backend.execute).toBeUndefined();
  });

  it("registers the knowledge tools as remote tools on the knowledge host", async () => {
    await loadBuilder();

    const knowledge = harness.registeredTools.filter((tool) =>
      ["list_knowledge_sources", "search_knowledge"].includes(String(tool.name)),
    );
    expect(knowledge.map((tool) => tool.name).sort()).toEqual([
      "list_knowledge_sources",
      "search_knowledge",
    ]);
    expect(knowledge.every((tool) => tool.isLocal === false)).toBe(true);
    expect(
      knowledge.every((tool) => tool.network?.includes("knowledge.mongodb.com")),
    ).toBe(true);
  });

  // Explorer's main.ts starts the runtime diagnostics.
  it("starts the runtime diagnostics as Explorer does and records each build and each execution", async () => {
    vi.resetModules();
    harness.builder = undefined;
    harness.registeredTools.length = 0;
    const builder = await loadBuilder();
    vi.resetModules();

    expect(harness.config.diagnostics.logRuntimeLifecycle).toBe(true);
    expect(harness.startRuntimeDiagnostics).toHaveBeenCalledTimes(1);
    const options = harness.startRuntimeDiagnostics.mock.calls[0]![0] as {
      mcpServers: unknown;
      log: (message: string) => void;
    };
    expect(options.mcpServers).toBe(harness.mcpServers);
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    options.log("[runtime-diag] pid=1");
    spy.mockRestore();
    expect(lines[0]).toMatch(/\| INFO\s+\| \[runtime-diag\] pid=1$/);

    builder();
    expect(harness.diagnostics.recordGraphBuild).toHaveBeenCalledTimes(1);
    harness.prepareAgentInput!({ payload: { message: "hi" } } as never, { userId: "owner", sessionId: "s-9" } as never);
    expect(harness.diagnostics.recordExecution).toHaveBeenCalledWith("s-9");
    harness.builder = undefined;
    harness.registeredTools.length = 0;
  });

  // Memory read tools only when the manifest enables memory.
  it("registers no memory tool for the default manifest, where memory is off", async () => {
    harness.memoryFeature = false;
    await loadBuilder();

    expect(harness.registeredTools.map((tool) => tool.name).sort()).toEqual([
      "acknowledge_finding",
      "cluster_metrics",
      "deployment_facts",
      "forget_ping_record",
      "incident_file",
      "list_findings",
      "list_knowledge_sources",
      "list_ping_record",
      "local_server",
      "mongodb_docs_fetch",
      "propose_write",
      "recently_told",
      "search_knowledge",
      "snooze_finding",
      "web_search",
      "what_changed",
    ]);
  });

  // The one tool that reaches a write, as a proposal only. A local
  // tool, so the tool sandbox's list (and so MCP's allowed_tools) never gets a
  // write-class tool.
  it("gives propose_write the platform's own request payload, so a proposal can say which message asked for it", async () => {
    await loadBuilder();

    const { getCurrentPayload } = await import("@mongodb-js/agent-engine-runner-shared");
    expect(harness.proposalOptions?.currentPayload).toBe(getCurrentPayload);
  });

  it("gives the preference tools the SDK's own user of the run", async () => {
    await loadBuilder();

    const { getCurrentUserId } = await import("@mongodb-js/agent-engine-runner-shared");
    expect(harness.preferenceOptions?.currentUser).toBe(getCurrentUserId);
  });

  it("registers propose_write as a local tool, and the manifest names no write-class MCP tool", async () => {
    await loadBuilder();

    expect(harness.registeredTools.map((tool) => tool.name)).toContain("propose_write");
    const manifest = await import("node:fs").then((fs) =>
      fs.readFileSync(new URL("../../agent.yaml", import.meta.url), "utf8"),
    );
    expect(manifest).not.toContain("propose_write");
    const { WRITE_MCP_TOOLS } = await import("@mongodbot/agent");
    for (const name of Object.keys(WRITE_MCP_TOOLS)) {
      expect(manifest).not.toMatch(new RegExp(`^\\s+- ${name}$`, "m"));
    }
  });

  // The docs reader and the web search are local tools, so their
  // egress and MONID_API_KEY are the agent sandbox's (agent contract reference).
  it("registers mongodb_docs_fetch and web_search as local tools, and no sandbox's tool list names them", async () => {
    await loadBuilder();

    expect(harness.registeredTools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["mongodb_docs_fetch", "web_search"]),
    );
    const manifest = await import("node:fs").then((fs) =>
      fs.readFileSync(new URL("../../agent.yaml", import.meta.url), "utf8"),
    );
    expect(manifest).not.toContain("mongodb_docs_fetch");
    expect(manifest).not.toContain("web_search");
  });

  // Three local tools over the findings collection, registered
  // whatever the memory setting. They are agent-sandbox local tools because
  // agent.yaml lists them under no `sandboxes.*.tools` (agent contract reference).
  it("registers the three findings tools as local tools, and the tool sandbox's list does not name them", async () => {
    await loadBuilder();

    const findings = harness.registeredTools.filter((tool) => /_findings?$/.test(String(tool.name)));
    expect(findings.map((tool) => tool.name).sort()).toEqual(["acknowledge_finding", "list_findings", "snooze_finding"]);
    const manifest = await import("node:fs").then((fs) =>
      fs.readFileSync(new URL("../../agent.yaml", import.meta.url), "utf8"),
    );
    for (const name of ["list_findings", "acknowledge_finding", "snooze_finding"]) {
      expect(manifest).not.toContain(name);
    }
  });

  it("registers deployment_facts as a local tool the tool sandbox's list does not name", async () => {
    await loadBuilder();

    expect(harness.registeredTools.map((tool) => tool.name)).toContain("deployment_facts");
    const manifest = await import("node:fs").then((fs) =>
      fs.readFileSync(new URL("../../agent.yaml", import.meta.url), "utf8"),
    );
    expect(manifest).not.toContain("deployment_facts");
  });

  // The record of what the owner does with findings, and its erasure, are
  // local tools over MongoDBot's own collection, and no sandbox's list names them.
  it("registers list_ping_record and forget_ping_record as local tools, and the tool sandbox's list does not name them", async () => {
    await loadBuilder();

    expect(harness.registeredTools.map((tool) => tool.name)).toEqual(expect.arrayContaining(["list_ping_record", "forget_ping_record"]));
    const manifest = await import("node:fs").then((fs) =>
      fs.readFileSync(new URL("../../agent.yaml", import.meta.url), "utf8"),
    );
    expect(manifest).not.toContain("ping_record");
  });

  it("registers the two memory read tools and the preference tools as local tools when the manifest enables memory, and the tool sandbox's list does not name them", async () => {
    vi.resetModules();
    harness.builder = undefined;
    harness.registeredTools.length = 0;
    harness.memoryFeature = true;
    try {
      await loadBuilder();

      expect(harness.registeredTools.map((tool) => tool.name).sort()).toEqual([
        "acknowledge_finding",
        "cluster_metrics",
        "deployment_facts",
        "forget_ping_record",
        "forget_preference",
        "incident_file",
        "list_findings",
        "list_knowledge_sources",
        "list_ping_record",
        "local_server",
        "mongodb_docs_fetch",
        "propose_write",
        "recall_episodes",
        "recall_memory",
        "recall_preferences",
        "recently_told",
        "remember_preference",
        "search_knowledge",
        "snooze_finding",
        "web_search",
        "what_changed",
      ]);
      const manifest = await import("node:fs").then((fs) =>
        fs.readFileSync(new URL("../../agent.yaml", import.meta.url), "utf8"),
      );
      expect(manifest).not.toContain("remember_preference");
      expect(manifest).not.toContain("forget_preference");
      // A tool that no `sandboxes.*.tools` selector matches is a local tool and
      // runs in the agent sandbox's own process (agent contract reference).
      const selectors = (parseYaml(manifest) as { sandboxes: { tool: { tools: string[] } } }).sandboxes.tool.tools;
      const matches = (selector: string) =>
        ["remember_preference", "forget_preference"].some((name) => (selector.endsWith("*") ? name.startsWith(selector.slice(0, -1)) : selector === name));
      expect(selectors.filter(matches)).toEqual([]);
    } finally {
      harness.memoryFeature = false;
      vi.resetModules();
      harness.builder = undefined;
      harness.registeredTools.length = 0;
    }
  });

  it("prepares each run's input like Explorer, redacting pasted secrets", async () => {
    await loadBuilder();

    const hook = harness.prepareAgentInput as typeof prepareMongoDBotInput;
    const agentInput = { payload: { message: "Why is it slow?" } };
    const requestContext = { userId: "owner", sessionId: "session-1" };
    expect(hook(agentInput, requestContext)).toEqual(
      prepareMongoDBotInput(agentInput, requestContext),
    );
    const withSecret = {
      payload: { message: "use mongodb://admin:hunter2@db.example.com/test" },
    };
    const [message] = hook(withSecret, requestContext).messages as HumanMessage[];
    expect(message?.content).not.toContain("hunter2");
  });

  it("hands the model a forwarded or via-bot message marked, not as the owner's own words", async () => {
    await loadBuilder();

    const hook = harness.prepareAgentInput as typeof prepareMongoDBotInput;
    const requestContext = { userId: "owner", sessionId: "session-1" };
    for (const [flags, header] of [
      [{ forwarded: true }, "[forwarded message, not the owner's own words]"],
      [{ viaBot: true }, "[message sent through a bot, not the owner's own words]"],
    ] as const) {
      const [message] = hook(
        { payload: { message: "the job is paused", kind: "chat", ...flags } },
        requestContext,
      ).messages as HumanMessage[];

      expect(message?.content).toBe(
        `${header}\n[chat message: end with a reply or unavailable]\nthe job is paused`,
      );
      expect(message?.additional_kwargs).not.toHaveProperty("mongodbotRun");
    }
  });

  // The release is an allowlist. Only a watch run (kind exactly "alert_delta")
  // asks the platform to finish its session, once, at the start of its turn,
  // so the session's compute is released when the turn ends. A chat run, a
  // run with no kind (the runbook's smoke probe) and any unknown kind never
  // do: they keep their session, and a future kind must opt in.
  it("asks the platform to finish the session of a watch run only", async () => {
    await loadBuilder();

    const hook = harness.prepareAgentInput as typeof prepareMongoDBotInput;
    const requestContext = { userId: "owner", sessionId: "session-1" };
    hook({ payload: { message: "cpu is high", kind: "alert_delta" } }, requestContext);
    expect(harness.sessionFinishRequests).toHaveLength(1);

    // Each payload is a concrete literal: a chat run, the runbook's smoke
    // probe with no kind, and an unknown kind added later.
    hook({ payload: { message: "hi", kind: "chat" } }, requestContext);
    hook({ payload: { message: "smoke probe, no kind" } }, requestContext);
    hook({ payload: { message: "weekly summary", kind: "weekly_digest" } }, requestContext);
    expect(harness.sessionFinishRequests).toHaveLength(1);
  });

  it("asks the platform to finish the session of a chat's last turn", async () => {
    await loadBuilder();

    const hook = harness.prepareAgentInput as typeof prepareMongoDBotInput;
    hook({ payload: { message: "and now?", kind: "chat", lastTurn: true } }, { userId: "owner", sessionId: "session-1" });
    expect(harness.sessionFinishRequests).toHaveLength(1);
  });

  it.each([
    ["unavailable", ["unavailable"]],
    ["already_requested", []],
    ["requested", []],
  ] as const)("warns only when the platform cannot hear the session release (%s)", async (status, warned) => {
    // SDK 0.11.15 runtime.d.ts:439-447: "unavailable" means nothing is
    // listening, so the release will never happen and the sandbox waits for
    // its idle TTL; "already_requested" means a release is already pending.
    await loadBuilder();
    harness.finishSessionStatus = status;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const hook = harness.prepareAgentInput as typeof prepareMongoDBotInput;
    const requestContext = { userId: "owner", sessionId: "session-1" };
    hook({ payload: { message: "cpu is high", kind: "alert_delta" } }, requestContext);
    const lines = log.mock.calls.map((call) => String(call[0]));
    log.mockRestore();

    expect(lines.filter((line) => line.includes("WARN"))).toEqual(
      warned.map((name) => expect.stringContaining(name)),
    );
  });

  it("hands the deep agent a checkpointer that records the requester the input stamped", async () => {
    const builder = await loadBuilder();
    builder();

    const hook = harness.prepareAgentInput as typeof prepareMongoDBotInput;
    const ada = { id: "5551234", username: "ada", actor_id: "telegram:5551234" };
    const { messages } = hook(
      { payload: { message: "hi", client: "telegram", user: ada } },
      { userId: "owner", sessionId: "session-1" },
    );
    const { checkpointer } = deepAgentOptions() as {
      checkpointer: BaseCheckpointSaver;
    };
    const config = { configurable: { thread_id: "thread-1" } };
    await checkpointer.put(
      config,
      {
        ...emptyCheckpoint(),
        channel_values: { messages },
      },
      { source: "loop", step: 1, parents: {} },
      {},
    );

    const tuple = await checkpointer.getTuple(config);
    expect(tuple?.metadata).toMatchObject({
      source: "loop",
      requester: { client: "telegram", user: ada, message_type: "human" },
    });
  });
});

describe("direct invocation", () => {
  it("reports a startup the SDK rejects once and exits nonzero", async () => {
    const argv = process.argv[1]!;
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const logged = vi.spyOn(console, "log").mockImplementation(() => undefined);
    harness.run.mockImplementationOnce(() => Promise.reject(new Error("startup failed in this test")));
    harness.startRuntimeDiagnostics.mockReturnValue(harness.diagnostics);
    process.argv[1] = "/opt/agent/main.js";
    try {
      vi.resetModules();
      await import("./main.js");

      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      expect(logged.mock.calls.filter(([line]) => String(line).includes("| ERROR") && String(line).includes("startup failed in this test"))).toHaveLength(1);
    } finally {
      process.argv[1] = argv;
      exit.mockRestore();
      logged.mockRestore();
    }
  });
});
