import { tmpdir } from "node:os";

import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { assembleDeepAgent, buildMongoDBotAgentOptions } from "@mongodbot/agent";
import { createDeepAgent, FilesystemBackend } from "deepagents";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { buildModel } from "./models.js";

const GOOGLE = { provider: "google", model: "gemini-4-hydrogen", maxTokens: 64000 } as const;

describe("buildModel", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("builds Claude with its output cap", () => {
    // buildLLM reads the process's environment itself.
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    const llm = buildModel({ provider: "anthropic", model: "claude-haiku-5-5", maxTokens: 64000 }, { ANTHROPIC_API_KEY: "test-key" });
    expect(llm).toMatchObject({ model: "claude-haiku-5-5", maxTokens: 64000 });
  });

  // The history summary calls `invoke`, not `stream`.
  it("sends a plain Claude call at that cap, which the Anthropic SDK refuses unless it streams", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    const llm = buildModel({ provider: "anthropic", model: "claude-haiku-5-5", maxTokens: 64000 }, {});
    const sent: unknown[] = [];
    Object.assign(llm, {
      clientOptions: {
        fetch: async (_url: unknown, init: { body: string }) => {
          sent.push(JSON.parse(init.body));
          return new Response("{}", { status: 400, headers: { "content-type": "application/json" } });
        },
      },
    });
    await expect(llm.invoke("hi")).rejects.toThrow(/400/);
    expect(sent).toMatchObject([{ stream: true, max_tokens: 64000 }]);
  });

  it("says which key is missing for a Google model, and takes none as not set", () => {
    for (const env of [{}, { GEMINI_API_KEY: "none" }]) expect(() => buildModel(GOOGLE, env)).toThrow(/GEMINI_API_KEY/);
  });

  // A stranger may have only a Gemini key, and `env.sample` writes the other provider as `none`: handing that word to
  // the Anthropic client makes a key that is not one, so the call fails at the provider instead of here. An empty
  // value is left to the client, which already says the key is missing.
  it("refuses the placeholder none as a Claude key", () => {
    const claude = { provider: "anthropic", model: "claude-haiku-5-5", maxTokens: 64000 } as const;
    for (const placeholder of ["none", "NONE"]) {
      vi.stubEnv("ANTHROPIC_API_KEY", placeholder);
      expect(() => buildModel(claude, {})).toThrow(/ANTHROPIC_API_KEY/);
    }
  });

  const seen = async (call: AIMessage) => {
    const sent: string[] = [];
    const llm = buildModel(GOOGLE, { GEMINI_API_KEY: "test-key" }, {
      hasApiKey: () => true,
      getProjectId: async () => "test-project",
      fetch: async (request: Request) => {
        sent.push(await request.text());
        return new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "7" }] }, finishReason: "STOP" }] }), { headers: { "content-type": "application/json" } });
      },
    });
    const find = tool(async () => "ok", { name: "find", description: "Reads.", schema: z.object({ filter: z.record(z.string(), z.unknown()).optional() }) });
    await llm.bindTools!([find]).invoke([new HumanMessage("count"), call, new ToolMessage({ content: "7", tool_call_id: "toolu_1", name: "find" })]);
    return { text: sent[0]!, body: JSON.parse(sent[0]!) };
  };
  const calls = [{ id: "toolu_1", name: "find", args: {} }];

  it("sends Google a tool schema it accepts and its output cap", async () => {
    const { text, body } = await seen(new AIMessage({ content: "", tool_calls: calls }));
    expect(text).not.toContain("propertyNames");
    expect(body.generationConfig.maxOutputTokens).toBe(64000);
  });

  // The backup takes over in the middle of a run, so the history holds the other model's calls.
  it.each([
    ["with no text", new AIMessage({ content: "", tool_calls: calls })],
    [
      "as Claude writes them",
      new AIMessage({
        content: [{ type: "thinking", thinking: "hm", signature: "c2ln" }, { type: "text", text: "Looking." }, { type: "tool_use", id: "toolu_1", name: "find", input: {} }],
        tool_calls: calls,
        response_metadata: { model_provider: "anthropic" },
      }),
    ],
  ])("sends Google another model's tool call %s as a function call", async (_how, call) => {
    const { text, body } = await seen(call);
    const turn = body.contents.find((content: { role: string }) => content.role === "model");
    expect(turn.parts.filter((part: object) => "functionCall" in part)).toHaveLength(1);
    expect(text).toContain("thoughtSignature");
    expect(text).not.toContain("tool_use");
    expect(text).not.toContain('"thinking"');
  });
});

describe("the backup in the assembled agent", () => {
  const options = buildMongoDBotAgentOptions({
    config: { llm: { provider: "anthropic", model: "test-model" }, watchedTarget: { projectId: "", clusterName: "", databaseName: "" }, inputGuard: { mode: "enforce" }, diagnostics: { logRuntimeLifecycle: false } },
    tools: [],
  });
  const assemble = (backupModel?: Parameters<typeof assembleDeepAgent>[1]["backupModel"]) =>
    assembleDeepAgent(options, {
      backend: new FilesystemBackend({ rootDir: tmpdir(), virtualMode: true }),
      skillSources: () => ["/skills/"],
      watchMode: "watch",
      onStep: async () => {},
      ...(backupModel ? { backupModel } : {}),
    });
  const chains = (assembled: ReturnType<typeof assemble>) => [assembled.middleware, ...assembled.subagents.map((helper) => helper.middleware)].map((chain) => chain.map((item) => item.name));

  it("is not there unless a backup is named", () => {
    for (const names of chains(assemble())) expect(names).not.toContain("backupModel");
  });

  it("is last, so innermost on the model call, for the agent and its helper", () => {
    const all = chains(assemble(buildModel(GOOGLE, { GEMINI_API_KEY: "test-key" })));
    expect(all.length).toBeGreaterThan(1);
    for (const names of all) expect(names.at(-1)).toBe("backupModel");
  });
});

class Scripted extends BaseChatModel {
  calls = 0;

  constructor(private readonly answer: () => AIMessage) {
    super({ maxRetries: 0 });
  }
  _llmType() {
    return "scripted";
  }
  bindTools() {
    return this as never;
  }
  async _generate() {
    this.calls += 1;
    const message = this.answer();
    return { generations: [{ text: message.text, message }] };
  }
}

// The whole deep agent, so the backup sits where the real one does among deepagents' own middleware.
describe("which failures go to the backup", () => {
  const ask = async (primary: Scripted) => {
    const backup = new Scripted(() => new AIMessage("from the backup"));
    const { backend, ...assembled } = assembleDeepAgent(
      buildMongoDBotAgentOptions({
        config: { llm: { provider: "anthropic", model: "test-model" }, watchedTarget: { projectId: "", clusterName: "", databaseName: "" }, inputGuard: { mode: "enforce" }, diagnostics: { logRuntimeLifecycle: false } },
        tools: [],
      }),
      { backend: new FilesystemBackend({ rootDir: tmpdir(), virtualMode: true }), skillSources: () => ["/skills/"], watchMode: "watch", onStep: async () => {}, backupModel: backup },
    );
    const agent = createDeepAgent({ ...assembled, model: primary, backend } as never);
    const result = (await agent.invoke({ messages: [{ role: "user", content: "hello" }] }).catch((error: unknown) => error)) as unknown;
    return { backup, result: JSON.stringify(result) };
  };

  it("a call that failed", async () => {
    const primary = new Scripted(() => {
      throw new Error("You have reached your specified API usage limits.");
    });
    const { backup } = await ask(primary);
    expect(backup.calls).toBeGreaterThan(0);
  });

  it("never a refusal: what Claude will not do is not asked of another model", async () => {
    const primary = new Scripted(
      () => new AIMessage({ content: "I cannot help with that.", response_metadata: { model_provider: "anthropic", stop_reason: "refusal" } }),
    );
    const { backup, result } = await ask(primary);
    expect(primary.calls).toBeGreaterThan(0);
    expect(backup.calls).toBe(0);
    expect(result).toContain("The model declined to answer this request");
  });

  it("never a call the platform's policy blocked", async () => {
    const primary = new Scripted(() => {
      throw Object.assign(new Error("blocked by policy"), { name: "PolicyDeniedException" });
    });
    const { backup } = await ask(primary);
    expect(backup.calls).toBe(0);
  });
});

