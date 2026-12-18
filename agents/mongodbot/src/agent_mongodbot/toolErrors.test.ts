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

// langchain 1.5.14 rethrows a tool's exception out of the whole
// run when a middleware has a `wrapToolCall` and `handleToolErrors` is not
// `true` (ToolNode.js:152, :283-287), so one MCP timeout ended a diagnosis with
// an exception instead of a result. Core's `recoverToolErrorsMiddleware`, last
// on the chain as in Explorer, turns it into an error ToolMessage.

import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { ModelRefusalError } from "@langchain/core/errors";
import {
  AIMessage,
  AIMessageChunk,
  HumanMessage,
  ToolMessage,
  type BaseMessage,
  type MessageContent,
} from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph";
import { createAgentEngineDeepAgent } from "@mongodb-js/agent-engine-sdk-langgraph";
import { buildMongoDBotAgentOptions, evidenceIdFor } from "@mongodbot/agent";
import { tool } from "langchain";
import { describe, expect, it } from "vitest";
import { z } from "zod";

const PROJECT = "64a1f3c2e8b94d0012c7a5e1";
const config = {
  llm: { provider: "anthropic", model: "test-model" },
  watchedTarget: {
    projectId: PROJECT,
    clusterName: "watched-cluster",
    databaseName: "shop",
  },
  inputGuard: { mode: "enforce" },
  diagnostics: { logRuntimeLifecycle: false },
} as const;

const textOf = (content: MessageContent): string =>
  typeof content === "string"
    ? content
    : content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");

const pipeline = (stage: Record<string, unknown>) => [stage, { $limit: 3 }];

const CALLS = [
  { id: "ok", name: "mongodb__aggregate", args: { database: "shop", collection: "orders", pipeline: pipeline({ $indexStats: {} }), responseBytesLimit: 1000 } },
  { id: "boom", name: "mongodb__aggregate", args: { database: "shop", collection: "boom", pipeline: pipeline({ $indexStats: {} }), responseBytesLimit: 1000 } },
  { id: "refused", name: "mongodb__aggregate", args: { database: "shop", collection: "orders", pipeline: [{ $match: {} }, { $out: "stolen" }] } },
];

const finalResult = () =>
  JSON.stringify({
    kind: "finding",
    workId: "unknown",
    summary: "The index read for boom timed out.",
    claims: CALLS.map((call) => ({
      text: `claim from ${call.id}`,
      label: "MEASURED",
      evidenceIds: [evidenceIdFor(call.id)],
    })),
    coverageGaps: ["mongodb__aggregate on boom failed"],
  });

interface Seen {
  toolMessages: ToolMessage[];
}

/**
 * Sends the three calls once, from the main agent or from a `task` subagent,
 * then answers from whatever came back.
 */
class ScriptedModel extends BaseChatModel {
  readonly main: Seen = { toolMessages: [] };
  readonly helper: Seen = { toolMessages: [] };

  constructor(private readonly via: "main" | "subagent") {
    super({});
  }

  _llmType() {
    return "scripted";
  }

  bindTools() {
    return this as never;
  }

  async _generate(messages: BaseMessage[]) {
    const inSubagent = messages.some(
      (message) =>
        HumanMessage.isInstance(message) &&
        String(message.content).includes("SUBAGENT-TASK"),
    );
    const results = messages.filter((message) => ToolMessage.isInstance(message));
    (inSubagent ? this.helper : this.main).toolMessages = results;
    const calling = (tool_calls: typeof CALLS) =>
      new AIMessage({ content: "", tool_calls });
    let message: AIMessage;
    if (this.via === "main") {
      message = results.length > 0 ? new AIMessage(finalResult()) : calling(CALLS);
    } else if (inSubagent) {
      message = results.length > 0 ? new AIMessage("subagent done") : calling(CALLS);
    } else {
      message =
        results.length > 0
          ? new AIMessage(finalResult())
          : new AIMessage({
              content: "",
              tool_calls: [
                {
                  id: "t1",
                  name: "task",
                  args: { description: "SUBAGENT-TASK read the indexes", subagent_type: "general-purpose" },
                },
              ],
            });
    }
    return { generations: [{ text: String(message.content), message }] };
  }
}

async function runDeepAgent(via: "main" | "subagent") {
  const tools = ["mongodb__aggregate", "search_knowledge", "list_knowledge_sources"].map((name) =>
    tool(
      async (args: { collection?: string }) => {
        if (args.collection === "boom") throw new Error("simulated MCP timeout");
        return "[]";
      },
      { name, description: name, schema: z.object({}).passthrough() },
    ),
  );
  const model = new ScriptedModel(via);
  const options = buildMongoDBotAgentOptions({ config, tools });
  const agent = createAgentEngineDeepAgent(
    model as never,
    undefined as never,
    { ...options, checkpointer: new MemorySaver() } as never,
  );
  const out = (await (agent as { invoke: (...args: unknown[]) => Promise<{ messages: BaseMessage[] }> }).invoke(
    { messages: [new HumanMessage("[scheduled watch run: end with a finding or unavailable]\nalert opened")] },
    { configurable: { thread_id: `thread-${via}` } },
  ));
  const last = out.messages.at(-1)!;
  return { model, result: JSON.parse(textOf(last.content)) as Record<string, unknown> };
}

function expectErrorsNeverCitable(toolMessages: ToolMessage[]) {
  const byId = new Map(toolMessages.map((message) => [message.tool_call_id, message]));
  const boom = byId.get("boom")!;
  expect(boom.status).toBe("error");
  expect(textOf(boom.content)).toContain("simulated MCP timeout");
  expect(textOf(boom.content)).toContain('status="error"');
  expect(textOf(boom.content)).not.toContain("evidence-id");
  const refused = byId.get("refused")!;
  expect(refused.status).toBe("error");
  expect(textOf(refused.content)).not.toContain("evidence-id");
  expect(textOf(byId.get("ok")!.content)).toContain(`evidence-id="${evidenceIdFor("ok")}"`);
}

describe("a tool that throws, in the deep agent MongoDBot ships", () => {
  it("ends the main agent's run with a result that names the gap, and never lets the failed or refused call be cited", async () => {
    const { model, result } = await runDeepAgent("main");

    expectErrorsNeverCitable(model.main.toolMessages);
    expect(result["kind"]).toBe("finding");
    expect((result["claims"] as { text: string }[]).map((claim) => claim.text)).toEqual([
      "claim from ok",
    ]);
    expect(result["summary"]).toBe("claim from ok");
    expect(result["coverageGaps"]).toEqual([
      "2 claims removed: not supported by the evidence this run recorded",
      "the headline was replaced with a claim from this answer: a claim was removed from the answer, or the headline holds a figure no read shows",
      "mongodb__aggregate on boom failed",
    ]);
  });

  it("lets the general-purpose subagent's run end, with the same error messages", async () => {
    const { model, result } = await runDeepAgent("subagent");

    expectErrorsNeverCitable(model.helper.toolMessages);
    // The helper's results are not in the main agent's messages, so the main
    // agent's claims that cite them are removed and the result is `unavailable`.
    expect(result["kind"]).toBe("unavailable");
    expect(result["claims"]).toEqual([]);
    expect(result["coverageGaps"]).toContain("mongodb__aggregate on boom failed");
  });
});

// A refusal arrives the way Claude reports it: `stop_reason:
// "refusal"`, which @langchain/anthropic 1.6.6 puts into response_metadata
// (utils/message_outputs.js:162-178) and from which @langchain/core 1.5.0
// derives a refusal block inside message.contentBlocks
// (messages/block_translators/anthropic.js:337-364). The OpenAI-style raw
// refusal content block (core compat.js:114) and a thrown ModelRefusalError
// (anthropic output_parsers.js:49, 53-54) stay covered too; the thrown one is
// defensive, as nothing in the installed stack throws it for this agent's
// calls. In the subagent a thrown error is caught by recoverToolErrors as a
// `task` tool error, and a refusal answer becomes the subagent's report text:
// deepagents 1.16.2 returnCommandWithStateUpdate returns the text of the
// subagent's last AIMessage that carries one, walking back over empty
// answers, so the marked refusal line is that report, and "Task completed"
// appears only when none of them carries text
// (dist/langsmith-BsXCKa99.js:4482-4506). The evidence ledger wraps that text
// in its untrusted envelope, so the parent's boundary sees the marker on the
// first line of the `task` result's body.
const REFUSAL_TEXT = "I cannot help with that.";

const refusalError = () =>
  ModelRefusalError.fromRefusal(
    { type: "refusal", refusal: REFUSAL_TEXT } as never,
    new AIMessage({ content: [{ type: "refusal", refusal: REFUSAL_TEXT }] }),
  );

// What `anthropicResponseToChatMessages` builds for stop_reason "refusal"
// (message_outputs.js:162-178): text content, the raw stop_reason in
// additional_kwargs, and response_metadata spreading additionalKwargs, adding
// model_provider and the finish-reason fields (finish_reason.js:7). The
// package entry exports no conversion (dist/index.cjs exports only
// ChatAnthropic, ChatAnthropicMessages, convertPromptToAnthropic and `tools`),
// so the shape is built by hand from those lines.
const claudeRefusal = (provider?: string) =>
  new AIMessage({
    content: REFUSAL_TEXT,
    additional_kwargs: { stop_reason: "refusal", stop_sequence: null },
    response_metadata:
      provider === undefined
        ? { stop_reason: "refusal", finish_reason: "refusal" }
        : {
            stop_reason: "refusal",
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
            model_provider: provider,
            finish_reason: "refusal",
            normalized_finish_reason: "refusal",
            finish_state: "complete",
          },
  });

// The other metadata shapes a refusal
// can arrive in. A complete answer carries both stop_reason and finish_reason
// in response_metadata, but detection must not need both, and a streamed
// answer carries no stop_reason there at all: merging message_start, text and
// message_delta chunks in order (utils/message_outputs.js:28-46) leaves
// stop_reason only in additional_kwargs, while response_metadata gets
// model_provider and the finish-reason fields.
const metadataStopReasonRefusal = () =>
  new AIMessage({
    content: REFUSAL_TEXT,
    additional_kwargs: { stop_reason: "refusal", stop_sequence: null },
    response_metadata: { stop_reason: "refusal" },
  });

const metadataFinishReasonRefusal = () =>
  new AIMessage({
    content: REFUSAL_TEXT,
    additional_kwargs: { stop_reason: "refusal", stop_sequence: null },
    response_metadata: { finish_reason: "refusal", normalized_finish_reason: "refusal" },
  });

// The streamed answer is merged from message_start, text and
// message_delta chunks in order with `concat`, the way the stream produces
// it (utils/message_outputs.js:28-46), not hand-written. The merge leaves
// stop_reason only in additional_kwargs, while response_metadata gets
// model_provider and the finish-reason fields.
const streamedRefusal = () => {
  const start = new AIMessageChunk({
    content: [],
    additional_kwargs: { id: "msg-refusal", model: "claude", type: "message", role: "assistant" },
    response_metadata: { model_provider: "anthropic" },
    id: "msg-refusal",
  });
  const text = new AIMessageChunk({
    content: [{ index: 0, type: "text", text: REFUSAL_TEXT }],
    response_metadata: { model_provider: "anthropic" },
  });
  const delta = new AIMessageChunk({
    content: [],
    additional_kwargs: { stop_reason: "refusal", stop_sequence: null },
    response_metadata: { finish_reason: "refusal", normalized_finish_reason: "refusal", finish_state: "complete" },
  });
  const merged = start.concat(text).concat(delta);
  return new AIMessage({
    content: merged.content,
    additional_kwargs: merged.additional_kwargs,
    response_metadata: merged.response_metadata,
  });
};

const successReply = () =>
  new AIMessage(
    JSON.stringify({
      kind: "reply",
      workId: "unknown",
      summary: "The check finished.",
      claims: [],
      coverageGaps: [],
    }),
  );

/**
 * Does one tool round, then refuses: in the main agent's own answer, or inside
 * the `general-purpose` subagent, where the main agent is scripted to answer a
 * success-shaped reply from whatever the `task` tool returned.
 */
class RefusingModel extends BaseChatModel {
  constructor(
    private readonly via: "main" | "subagent",
    private readonly shape:
      | "thrown"
      | "block"
      | "stop_reason"
      | "stop_reason_only"
      | "metadata_stop_reason"
      | "metadata_finish_reason"
      | "streamed",
  ) {
    super({});
  }

  _llmType() {
    return "scripted-refusing";
  }

  bindTools() {
    return this as never;
  }

  async _generate(messages: BaseMessage[]) {
    const inSubagent = messages.some(
      (message) =>
        HumanMessage.isInstance(message) &&
        String(message.content).includes("SUBAGENT-TASK"),
    );
    const answered = messages.some((message) => ToolMessage.isInstance(message));
    const refuse = (): AIMessage => {
      if (this.shape === "thrown") throw refusalError();
      if (this.shape === "block")
        return new AIMessage({ content: [{ type: "refusal", refusal: REFUSAL_TEXT }] });
      if (this.shape === "stop_reason") return claudeRefusal("anthropic");
      if (this.shape === "metadata_stop_reason") return metadataStopReasonRefusal();
      if (this.shape === "metadata_finish_reason") return metadataFinishReasonRefusal();
      if (this.shape === "streamed") return streamedRefusal();
      return claudeRefusal();
    };
    const calling = (name: string, args: Record<string, unknown>) =>
      new AIMessage({ content: "", tool_calls: [{ id: "r1", name, args }] });
    let message: AIMessage;
    if (this.via === "main") {
      message = answered ? refuse() : calling("mongodb__aggregate", { database: "shop", collection: "orders", pipeline: pipeline({ $indexStats: {} }), responseBytesLimit: 1000 });
    } else if (inSubagent) {
      message = answered ? refuse() : calling("mongodb__aggregate", { database: "shop", collection: "orders", pipeline: pipeline({ $indexStats: {} }), responseBytesLimit: 1000 });
    } else {
      message = answered
        ? successReply()
        : calling("task", { description: "SUBAGENT-TASK read the indexes", subagent_type: "general-purpose" });
    }
    return { generations: [{ text: String(message.content), message }] };
  }
}

async function refusingDeepAgent(via: "main" | "subagent", shape: RefusingModel["shape"]) {
  const tools = ["mongodb__aggregate", "search_knowledge", "list_knowledge_sources"].map((name) =>
    tool(
      async () => "[]",
      { name, description: name, schema: z.object({}).passthrough() },
    ),
  );
  const model = new RefusingModel(via, shape);
  const options = buildMongoDBotAgentOptions({ config, tools });
  const agent = createAgentEngineDeepAgent(
    model as never,
    undefined as never,
    { ...options, checkpointer: new MemorySaver() } as never,
  );
  return (agent as unknown) as {
    invoke: (
      input: unknown,
      options: unknown,
    ) => Promise<{ messages: BaseMessage[] }>;
  };
}

async function invokeAgent(
  agent: Awaited<ReturnType<typeof refusingDeepAgent>>,
  threadId: string,
  text: string,
): Promise<Record<string, unknown>> {
  const out = await agent.invoke(
    { messages: [new HumanMessage(text)] },
    { configurable: { thread_id: threadId } },
  );
  const last = out.messages.at(-1)!;
  return JSON.parse(textOf(last.content)) as Record<string, unknown>;
}

describe("a model that refuses, in the deep agent MongoDBot ships", () => {
  it.each(
    [
      "thrown",
      "block",
      "stop_reason",
      "stop_reason_only",
      "metadata_stop_reason",
      "metadata_finish_reason",
      "streamed",
    ] as const,
  )(
    "ends the main agent's run with an unavailable result with the fixed summary (%s shape)",
    async (shape) => {
      const agent = await refusingDeepAgent("main", shape);
      const result = await invokeAgent(
        agent,
        `thread-refusal-main-${shape}`,
        "[scheduled watch run: end with a finding or unavailable]\nalert opened",
      );

      expect(result["kind"]).toBe("unavailable");
      expect(result["claims"]).toEqual([]);
      expect(result["summary"]).toBe("The model declined to answer this request.");
      expect(JSON.stringify(result)).not.toContain(REFUSAL_TEXT);
    },
  );

  it.each(
    [
      "thrown",
      "block",
      "stop_reason",
      "stop_reason_only",
      "metadata_stop_reason",
      "metadata_finish_reason",
      "streamed",
    ] as const,
  )(
    "ends the run with an unavailable result with the fixed summary, when the subagent refused (%s shape)",
    async (shape) => {
      const agent = await refusingDeepAgent("subagent", shape);
      const result = await invokeAgent(
        agent,
        `thread-refusal-subagent-${shape}`,
        "[scheduled watch run: end with a finding or unavailable]\nalert opened",
      );

      expect(result["kind"]).toBe("unavailable");
      expect(result["claims"]).toEqual([]);
      expect(result["summary"]).toBe("The model declined part of this request.");
      expect(JSON.stringify(result)).not.toContain(REFUSAL_TEXT);
    },
  );

  it("answers the next turn normally on the same thread after a refusing turn", async () => {
    const agent = await refusingDeepAgent("subagent", "stop_reason");
    const threadId = "thread-refusal-then-answer";

    const first = await invokeAgent(
      agent,
      threadId,
      "[scheduled watch run: end with a finding or unavailable]\nalert opened",
    );
    expect(first["kind"]).toBe("unavailable");
    expect(first["summary"]).toBe("The model declined part of this request.");

    // The chat session is reused, so this second turn must reach the model:
    // one refusal ends only the turn it happened in.
    const second = await invokeAgent(agent, threadId, "what is the status now?");
    expect(second["kind"]).toBe("reply");
    expect(second["summary"]).toBe("The check finished.");
  });

  it("keeps the refusal stop_reason across the SDK invoke_llm message wire", async () => {
    // agent-engine-sdk-langgraph 0.11.15 serialises an AIMessage's
    // response_metadata onto the wire as responseMetadata
    // (dist/messages.js:283, lcToPlatformMessage) and rebuilds
    // response_metadata from it (dist/messages.js:364-376,
    // platformToLcMessage). The converters are exported from dist/messages.js
    // (lcMessagesToPlatform :427, platformMessagesToLc :436) but not from the
    // package index, so this reaches the module through the installed
    // package's own file.
    const entry = import.meta.resolve("@mongodb-js/agent-engine-sdk-langgraph");
    // Resolved the way checkpointIntegrity.test.ts reaches the checkpointer
    // (new URL("./x.js", entry)): the entry is already a file URL, so going
    // through pathname + pathToFileURL would double-encode any percent
    // escapes in the path.
    const messagesUrl = new URL("./messages.js", entry).href;
    const converters = (await import(messagesUrl)) as {
      lcMessagesToPlatform: (messages: unknown[]) => unknown[];
      platformMessagesToLc: (messages: unknown[]) => BaseMessage[];
    };

    for (const message of [claudeRefusal("anthropic"), claudeRefusal()]) {
      const wire = converters.lcMessagesToPlatform([message]);
      const meta = (wire[0] as { responseMetadata?: Record<string, unknown> })
        .responseMetadata;
      expect(meta?.["stop_reason"]).toBe("refusal");
      const back = converters.platformMessagesToLc(wire)[0] as AIMessage;
      expect(back.response_metadata["stop_reason"]).toBe("refusal");
    }

    // With model_provider surviving the wire, core derives the refusal into
    // contentBlocks (ai.js:96-98, anthropic.js:337-364); without a provider,
    // the derived blocks show no refusal and stop_reason is what detection
    // has. Both routes are covered above.
    const roundTrip = (message: AIMessage) =>
      converters.platformMessagesToLc(converters.lcMessagesToPlatform([message]))[0] as AIMessage;
    expect(
      roundTrip(claudeRefusal("anthropic")).contentBlocks.map((block) => block.type),
    ).toContain("refusal");
    expect(roundTrip(claudeRefusal()).contentBlocks.map((block) => block.type)).not.toContain(
      "refusal",
    );
  });
});
