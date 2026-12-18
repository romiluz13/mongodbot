// Without jsonSafeSummarization, right after deepagents'
// SummarizationMiddleware writes its "Conversation summary", the durable workflow
// fails with "LangGraph application state must be a JSON object". deepagents
// 1.16.2 keeps `_summarizationEvent.summaryMessage` as a HumanMessage instance
// (SummarizationEventSchema, z.instanceof(HumanMessage)); the SDK's
// workflow_state.js channelValuesToStateSnapshot runs requireJsonObject over
// every non-message channel. This drives the real summarization through that
// same SDK code.
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, HumanMessage, type BaseMessage } from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph";
import { createAgentEngineDeepAgent } from "@mongodb-js/agent-engine-sdk-langgraph";
import { backupModelMiddleware, buildMongoDBotAgentOptions, jsonSafeSummarizationMiddleware } from "@mongodbot/agent";
import { FilesystemBackend } from "deepagents";
import { createAgent } from "langchain";
import { afterAll, describe, expect, it } from "vitest";

// The SDK's package exports do not list its workflow files; resolve them next to its index.
const sdkIndex = import.meta.resolve("@mongodb-js/agent-engine-sdk-langgraph");
const { requireJsonObject } = (await import(new URL("./workflow_json.js", sdkIndex).href)) as {
  requireJsonObject: (value: unknown, path: string) => Record<string, unknown>;
};
const { channelValuesToStateSnapshot, stateSnapshotToChannelValues } = (await import(
  new URL("./workflow_state.js", sdkIndex).href
)) as {
  channelValuesToStateSnapshot: (values: Record<string, unknown>) => { properties: Record<string, unknown> };
  stateSnapshotToChannelValues: (snapshot: unknown) => Record<string, unknown>;
};

const SUMMARY_TEXT = "SUMMARY-OF-THE-EARLY-CHAT";

class ChatModel extends BaseChatModel {
  readonly seen: BaseMessage[][] = [];
  private turn = 0;

  constructor() {
    super({});
  }

  _llmType() {
    return "scripted";
  }

  bindTools() {
    return this as never;
  }

  async _generate(messages: BaseMessage[]) {
    const isSummarizing = messages.some((message) => String(message.content).includes("conversation summarizer"));
    if (!isSummarizing) this.seen.push(messages);
    const message = new AIMessage(isSummarizing ? SUMMARY_TEXT : `answer-${++this.turn}`);
    return { generations: [{ text: String(message.content), message }] };
  }
}

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function build(model: ChatModel, triggerMessages = 4) {
  const root = mkdtempSync(path.join(tmpdir(), "summarization-"));
  roots.push(root);
  return createAgent({
    model: model as never,
    middleware: [
      jsonSafeSummarizationMiddleware({
        backend: new FilesystemBackend({ rootDir: root, virtualMode: true }),
        trigger: { type: "messages", value: triggerMessages },
        keep: { type: "messages", value: 2 },
      }),
    ],
    checkpointer: new MemorySaver(),
  });
}

async function chatUntilSummarized() {
  const model = new ChatModel();
  const agent = build(model);
  const config = { configurable: { thread_id: "long-chat" } };
  for (const question of ["q1", "q2", "q3"]) {
    await agent.invoke({ messages: [{ role: "user", content: question }] }, config);
  }
  const { values } = await agent.getState(config);
  return { model, values: values as Record<string, unknown> };
}

describe("a chat long enough for deepagents to summarize it", () => {
  it("leaves application state the durable workflow accepts", async () => {
    const { values } = await chatUntilSummarized();

    expect(values["_summarizationEvent"]).toBeDefined();
    expect(() => channelValuesToStateSnapshot(values)).not.toThrow();
    const { messages: _messages, ...application } = values;
    expect(() => requireJsonObject(application, "LangGraph application state")).not.toThrow();
  });

  it("keeps the summary message across a JSON round trip", async () => {
    const { values } = await chatUntilSummarized();
    const event = values["_summarizationEvent"] as { summaryMessage: unknown };

    const stored = JSON.parse(JSON.stringify(channelValuesToStateSnapshot(values).properties)) as Record<string, unknown>;

    expect(stored["_summarizationEvent"]).toEqual(JSON.parse(JSON.stringify(event)));
    expect(JSON.stringify(stored["_summarizationEvent"])).toContain(SUMMARY_TEXT);
  });

  it("answers the next turn from the summary plus the messages after the cutoff", async () => {
    const { values } = await chatUntilSummarized();
    const restored = stateSnapshotToChannelValues(channelValuesToStateSnapshot(values));
    const messages = restored["messages"] as BaseMessage[];
    const { cutoffIndex } = restored["_summarizationEvent"] as { cutoffIndex: number };

    const model = new ChatModel();
    const agent = build(model, 100);
    const config = { configurable: { thread_id: "resumed-chat" } };
    await agent.updateState(config, restored, "model_request");
    await agent.invoke({ messages: [new HumanMessage("q4")] }, config);

    const sent = model.seen.at(-1) ?? [];
    expect(HumanMessage.isInstance(sent[0])).toBe(true);
    expect(sent[0]?.additional_kwargs?.["lc_source"]).toBe("summarization");
    expect(String(sent[0]?.content)).toContain(SUMMARY_TEXT);
    expect(sent.slice(1).map((message) => message.content)).toEqual([
      ...messages.slice(cutoffIndex).map((message) => message.content),
      "q4",
    ]);
    expect(sent.slice(1).map((message) => message.content)).toEqual(["answer-2", "q3", "answer-3", "q4"]);
  });
});

describe("a chat whose history file could not be written", () => {
  it("keeps that in durable state, so a later summary starts the file afresh", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "summarization-failed-"));
    roots.push(root);
    class UnwritableBackend extends FilesystemBackend {
      override async write() {
        return { error: "disk full" };
      }
    }
    const agent = createAgent({
      model: new ChatModel() as never,
      middleware: [
        jsonSafeSummarizationMiddleware({
          backend: new UnwritableBackend({ rootDir: root, virtualMode: true }),
          trigger: { type: "messages", value: 4 },
          keep: { type: "messages", value: 2 },
        }),
      ],
      checkpointer: new MemorySaver(),
    });
    const config = { configurable: { thread_id: "unwritable" } };

    for (const question of ["q1", "q2", "q3"]) {
      await agent.invoke({ messages: [{ role: "user", content: question }] }, config);
    }

    const { values } = await agent.getState(config);
    expect((values as Record<string, unknown>)["_summarizationEvent"]).toMatchObject({
      filePath: null,
      historyWritten: false,
    });
  });
});

describe("two chats that are both summarized", () => {
  it("write their histories to separate files", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "summarization-names-"));
    roots.push(root);
    const agent = createAgent({
      model: new ChatModel() as never,
      middleware: [
        jsonSafeSummarizationMiddleware({
          backend: new FilesystemBackend({ rootDir: root, virtualMode: true }),
          trigger: { type: "messages", value: 4 },
          keep: { type: "messages", value: 2 },
        }),
      ],
      checkpointer: new MemorySaver(),
    });

    for (const thread of ["one", "two"]) {
      for (const question of ["q1", "q2", "q3"]) {
        await agent.invoke({ messages: [{ role: "user", content: question }] }, { configurable: { thread_id: thread } });
      }
    }

    expect(readdirSync(path.join(root, "conversation_history"))).toHaveLength(2);
  });
});

describe("the deep agent MongoDBot ships", () => {
  it("summarizes a long chat with its own middleware in place of the default and keeps durable state JSON", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "summarization-deep-"));
    roots.push(root);
    const model = new ChatModel();
    // A profile makes deepagents trigger at a fraction of maxInputTokens (computeSummarizationDefaults).
    Object.defineProperty(model, "profile", { value: { maxInputTokens: 30000 } });
    const options = buildMongoDBotAgentOptions({
      config: {
        llm: { provider: "anthropic", model: "test-model" },
        watchedTarget: { projectId: "64a1f3c2e8b94d0012c7a5e1", clusterName: "c", databaseName: "d" },
        inputGuard: { mode: "enforce" },
        diagnostics: { logRuntimeLifecycle: false },
      },
      tools: [],
    });
    const summarization = jsonSafeSummarizationMiddleware({
      backend: new FilesystemBackend({ rootDir: root, virtualMode: true }),
    });
    const agent = createAgentEngineDeepAgent(model as never, undefined as never, {
      ...options,
      middleware: [summarization, ...options.middleware],
      subagents: options.subagents.map((helper) => ({ ...helper, middleware: [summarization, ...helper.middleware] })),
      checkpointer: new MemorySaver(),
    } as never) as unknown as ReturnType<typeof build>;
    const config = { configurable: { thread_id: "long-deep-chat" } };

    for (const turn of ["a", "b", "c", "d"]) {
      await agent.invoke({ messages: [{ role: "user", content: `${turn} ${"long chat text ".repeat(2500)}` }] }, config);
    }

    const { values } = await agent.getState(config);
    expect((values as Record<string, unknown>)["_summarizationEvent"]).toBeDefined();
    expect(() => channelValuesToStateSnapshot(values as Record<string, unknown>)).not.toThrow();
  });
});

class RefusingModel extends ChatModel {
  calls = 0;

  override async _generate(): Promise<never> {
    this.calls += 1;
    throw new Error("You have reached your specified API usage limits.");
  }
}

// The summary is a model call of its own, outside the fallback that wraps the agent's call.
describe("a long chat whose model refuses", () => {
  it("is summarized and answered by the backup", async () => {
    const primary = new RefusingModel();
    const backup = new ChatModel();
    const root = mkdtempSync(path.join(tmpdir(), "summarization-"));
    roots.push(root);
    const agent = createAgent({
      model: primary as never,
      middleware: [
        jsonSafeSummarizationMiddleware(
          { backend: new FilesystemBackend({ rootDir: root, virtualMode: true }), trigger: { type: "messages", value: 4 }, keep: { type: "messages", value: 2 } },
          backup as never,
        ),
        backupModelMiddleware(backup as never),
      ],
      checkpointer: new MemorySaver(),
    });
    const config = { configurable: { thread_id: "long-chat-on-backup" } };
    let last: { messages: BaseMessage[] } | undefined;
    for (const question of ["q1", "q2", "q3"]) {
      last = (await agent.invoke({ messages: [{ role: "user", content: question }] }, config)) as { messages: BaseMessage[] };
    }
    const { values } = await agent.getState(config);

    expect((values as Record<string, unknown>)["_summarizationEvent"]).toBeDefined();
    expect(last!.messages.at(-1)!.content).toBe("answer-3");
    expect(primary.calls).toBeGreaterThan(0);
  });
});
