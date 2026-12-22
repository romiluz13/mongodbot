// What the owner's chat page can show while a run is busy: the `step` chunks
// the shipped agent emits, read from the same sink the runner journals a turn to.
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph";
import { emitStep, runWithExecutionContext } from "@mongodb-js/agent-engine-runner-shared";
import { createAgentEngineDeepAgent } from "@mongodb-js/agent-engine-sdk-langgraph";
import { assembleDeepAgent, buildMongoDBotAgentOptions } from "@mongodbot/agent";
import { FilesystemBackend } from "deepagents";
import { tool } from "langchain";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";

const PROJECT = "64a1f3c2e8b94d0012c7a5e1";
const HELPER_TASK = "HELPER-TASK";
const SKILLS = path.resolve(import.meta.dirname, "../../skills");
const REPLY = JSON.stringify({ kind: "reply", workId: "w", summary: "done", claims: [], coverageGaps: [] });

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

class Scripted extends BaseChatModel {
  constructor(private readonly script: (messages: BaseMessage[]) => AIMessage) {
    super({});
  }
  _llmType() {
    return "scripted";
  }
  bindTools() {
    return this as never;
  }
  async _generate(messages: BaseMessage[]) {
    const message = this.script(messages);
    return { generations: [{ text: String(message.content), message }] };
  }
}

const fake = (name: string) => tool(async () => "ran", { name, description: name, schema: z.object({}).passthrough() });
const call = (id: string, name: string, args: Record<string, unknown> = {}) => new AIMessage({ content: "", tool_calls: [{ id, name, args }] });

async function run(sink: (event: string, data: string) => Promise<void>) {
  const root = mkdtempSync(path.join(tmpdir(), "progress-"));
  roots.push(root);
  cpSync(SKILLS, path.join(root, "skills"), { recursive: true });
  const options = buildMongoDBotAgentOptions({
    config: { llm: { provider: "anthropic", model: "test-model" }, watchedTarget: { projectId: PROJECT, clusterName: "c", databaseName: "shop" }, inputGuard: { mode: "enforce" }, diagnostics: { logRuntimeLifecycle: false } },
    tools: [fake("search_knowledge"), fake("mongodb__atlas_list_alerts")],
  });
  const assembled = assembleDeepAgent(options, {
    backend: new FilesystemBackend({ rootDir: root, virtualMode: true }),
    skillSources: () => ["/skills/"],
    watchMode: readFileSync(path.join(SKILLS, "watch-mode/SKILL.md"), "utf8"),
    onStep: emitStep,
  });
  const main = [
    call("c1", "mongodb__atlas_list_alerts", { projectId: PROJECT }),
    call("c2", "search_knowledge", { query: "indexes" }),
    call("c3", "read_file", { file_path: "/skills/mongodb-connection/SKILL.md" }),
    call("c4", "mongodb__atlas_list_alerts", { projectId: "0000000000000000000000ff" }),
    call("c5", "task", { description: HELPER_TASK, subagent_type: "general-purpose" }),
  ];
  const model = new Scripted((messages) => {
    const done = messages.filter((message) => ToolMessage.isInstance(message)).length;
    if (messages.some((message) => HumanMessage.isInstance(message) && String(message.content).includes(HELPER_TASK))) {
      return done === 0 ? call("h1", "mongodb__atlas_list_alerts", { projectId: PROJECT }) : new AIMessage("report");
    }
    return main[done] ?? new AIMessage(REPLY);
  });
  const agent = createAgentEngineDeepAgent(model as never, assembled.backend as never, { ...assembled, checkpointer: new MemorySaver() } as never) as unknown as {
    invoke: (input: unknown, run: unknown) => Promise<{ messages: BaseMessage[] }>;
  };
  return runWithExecutionContext({ executionId: "e", wrapper: null, oeUrl: "http://127.0.0.1:9", emitChunk: sink } as never, () =>
    agent.invoke({ messages: [new HumanMessage("go")] }, { configurable: { thread_id: "t" } }),
  );
}

describe("what a busy run says it is doing", () => {
  it("emits a step before each read that can take long, the helper's too, and none for a short or refused call", async () => {
    const chunks: [string, string][] = [];
    await run(async (event, data) => void chunks.push([event, data]));

    expect(chunks).toEqual([
      ["step", "Reading Atlas: atlas_list_alerts"],
      ["step", "Searching the MongoDB knowledge base"],
      ["step", "Reading MongoDB's mongodb-connection skill"],
      ["step", "A helper is observing"],
      ["step", "Reading Atlas: atlas_list_alerts"],
    ]);
  });

  it("finishes the run when a step cannot be delivered", async () => {
    const { messages } = await run(async () => {
      throw new Error("no stream");
    });

    expect(JSON.parse(String(messages.at(-1)!.content))).toMatchObject({ kind: "reply" });
  });
});
