// list_ping_record and forget_ping_record must give the reply's claim an evidence-id to cite, or the claim is removed;
// and a question about MongoDBot's own record must not draw the out-of-scope refusal.
import { HumanMessage, ToolMessage } from "@langchain/core/messages";
import { describe, expect, it, vi } from "vitest";

import { buildMongoDBotAgentOptions, buildSystemPrompt, type MongoDBotConfig } from "./index.js";
import { evidenceIdFor } from "./evidenceLedger.js";
import { FORGET_PING_RECORD_TOOL, LIST_PING_RECORD_TOOL } from "./pingRecord.js";

type Handler = (request: unknown) => Promise<unknown>;

const options = (names: string[]) =>
  buildMongoDBotAgentOptions({
    config: {
      llm: { provider: "anthropic", model: "test-model" },
      watchedTarget: { projectId: "64a1f3c2e8b94d0012c7a5e1", clusterName: "c", databaseName: "d" },
      inputGuard: { mode: "enforce" },
      diagnostics: { logRuntimeLifecycle: false },
    } satisfies MongoDBotConfig,
    tools: names.map((name) => ({ name })),
  });

const chat = new HumanMessage({ content: "show the ping record", additional_kwargs: { mongodbotRun: { kind: "chat" } } });

describe("ping record tools as evidence", () => {
  it.each([LIST_PING_RECORD_TOOL, FORGET_PING_RECORD_TOOL])("gives a %s result an evidence-id a claim may cite", async (name) => {
    const wraps = options([name]).middleware.flatMap((item) =>
      item.wrapToolCall ? [item.wrapToolCall as (request: unknown, next: Handler) => Promise<unknown>] : [],
    );
    const reached = vi.fn(async () => new ToolMessage({ content: JSON.stringify({ ok: true, kinds: [] }), name, tool_call_id: "p1" }));
    const invoke = wraps.reduceRight<Handler>((next, wrap) => (request) => wrap(request, next), reached as unknown as Handler);
    const message = (await invoke({ toolCall: { id: "p1", name, args: {} }, state: { messages: [chat] } })) as ToolMessage;

    expect(reached).toHaveBeenCalled();
    expect(String(message.content)).toContain(`evidence-id="${evidenceIdFor("p1")}"`);
  });

  it("tells the model questions about MongoDBot itself are in scope", () => {
    expect(buildSystemPrompt()).toMatch(/Questions about MongoDBot itself .* are in scope: answer them, never with the out-of-scope refusal/);
  });

  it("limits what a ping record citation supports", () => {
    expect(buildSystemPrompt()).toMatch(/A result of list_ping_record or forget_ping_record is MongoDBot's own record of how the owner responds to findings/);
  });
});
