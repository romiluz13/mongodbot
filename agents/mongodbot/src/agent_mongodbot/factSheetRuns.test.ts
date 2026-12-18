// The deployment fact sheet through the graph MongoDBot ships: every main-agent
// run of `createAgentEngineDeepAgent` starts with one injected
// `deployment_facts` call, driven here with a scripted model, the real tool
// body and an in-memory record. langchain 1.6.1 dist/agents/ReactAgent.js
// routes a `beforeAgent` `jumpTo: "tools"` to the tool node, whose run returns
// to the loop entry, so any `beforeAgent` placed after the jumping one would be
// skipped: the last test pins that there is none.

import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
  AIMessage,
  HumanMessage,
  ToolMessage,
  type BaseMessage,
} from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph";
import { INPUT_GUARD_PLACEHOLDER, INPUT_GUARD_TOO_LONG } from "@mongodb-js/atlas-agents-core";
import { createAgentEngineDeepAgent } from "@mongodb-js/agent-engine-sdk-langgraph";
import {
  buildMongoDBotAgentOptions,
  evidenceIdFor,
  registerFactSheetTool,
  type FactSheetOptions,
} from "@mongodbot/agent";
import { createAgent, tool } from "langchain";
import { describe, expect, it, vi } from "vitest";

const config = {
  llm: { provider: "anthropic", model: "test-model" },
  watchedTarget: {
    projectId: "64a1f3c2e8b94d0012c7a5e1",
    clusterName: "watched-cluster",
    databaseName: "shop",
  },
  inputGuard: { mode: "enforce" },
  diagnostics: { logRuntimeLifecycle: false },
} as const;

const record = {
  findings: [
    { _id: "vitals:watched-cluster:disk", detector: "vitals", severity: "warn", state: "open", title: "watched-cluster disk 84% full", firstSeen: new Date("2026-12-01T08:00:00Z") },
  ],
};

const reading: NonNullable<FactSheetOptions["openDatabase"]> = () => ({
  collection: (name) => ({
    find: (filter) => ({
      toArray: async () => (name === "findings" && "state" in filter ? record.findings : []),
    }),
  }),
});

const unreadable: NonNullable<FactSheetOptions["openDatabase"]> = () => ({
  collection: () => ({ find: () => ({ toArray: async () => Promise.reject(new Error("no primary")) }) }),
});

function factSheetTool(openDatabase: NonNullable<FactSheetOptions["openDatabase"]>, ran: () => void) {
  let built: unknown;
  registerFactSheetTool(
    {
      tool: (spec) => (fn) => {
        const body = fn as unknown as () => Promise<string>;
        if (spec!.name !== "deployment_facts") return fn;
        built = tool(
          async () => {
            ran();
            return body();
          },
          { name: spec!.name!, description: spec!.description!, schema: spec!.schema as never },
        );
        return fn;
      },
    },
    { env: { MONGODB_URI: "mongodb://unused", MONGODB_DATABASE: "mongodbot" }, openDatabase },
  );
  return built as { name: string };
}

const SUBAGENT = "SUBAGENT-TASK";
const sheetsIn = (messages: BaseMessage[]) =>
  messages.filter((m): m is ToolMessage => ToolMessage.isInstance(m) && m.name === "deployment_facts");
const inSubagent = (messages: BaseMessage[]) =>
  messages.some((m) => HumanMessage.isInstance(m) && String(m.content).includes(SUBAGENT));
const turnOf = (messages: BaseMessage[]) =>
  messages.slice(messages.map((m) => HumanMessage.isInstance(m)).lastIndexOf(true) + 1);

const result = (evidenceId: string) =>
  JSON.stringify({
    kind: "reply",
    workId: "unknown",
    summary: "The disk is filling.",
    claims: [{ text: "The watch found the disk 84% full.", label: "MEASURED", evidenceIds: [evidenceId] }],
    coverageGaps: [],
  });

/** Answers each main turn with a claim citing the sheet it was shown; `delegate` first sends one `task`. */
class SheetCitingModel extends BaseChatModel {
  readonly seen: BaseMessage[][] = [];

  constructor(private readonly delegate = false) {
    super({});
  }

  _llmType() {
    return "scripted";
  }

  bindTools() {
    return this as never;
  }

  async _generate(messages: BaseMessage[]) {
    this.seen.push(messages);
    const turn = turnOf(messages);
    let message: AIMessage;
    if (inSubagent(messages)) {
      message = new AIMessage("subagent done");
    } else if (this.delegate && !turn.some((m) => ToolMessage.isInstance(m) && m.name === "task")) {
      message = new AIMessage({
        content: "",
        tool_calls: [{ id: "t1", name: "task", args: { description: `${SUBAGENT} look`, subagent_type: "general-purpose" } }],
      });
    } else {
      const sheet = sheetsIn(turn)[0];
      const cited = /evidence-id="(E[0-9a-f]{12})"/.exec(String(sheet?.content))?.[1];
      message = new AIMessage(result(cited ?? evidenceIdFor(sheet?.tool_call_id ?? "none")));
    }
    return { generations: [{ text: String(message.content), message }] };
  }
}

type Run = { messages: BaseMessage[] };
type Invocable = { invoke: (input: unknown, config: unknown) => Promise<Run> };

function build(model: BaseChatModel, openDatabase = reading) {
  const ran = vi.fn();
  const options = buildMongoDBotAgentOptions({ config, tools: [factSheetTool(openDatabase, ran)] });
  const agent = createAgentEngineDeepAgent(
    model as never,
    undefined as never,
    { ...options, checkpointer: new MemorySaver() } as never,
  ) as unknown as Invocable;
  const send = (content: string, thread = "thread", id?: string) =>
    agent.invoke(
      { messages: [new HumanMessage({ content, ...(id ? { id } : {}) })] },
      { configurable: { thread_id: thread } },
    );
  return { agent, send, ran };
}

const finalOf = (run: Run) => JSON.parse(String(run.messages.at(-1)!.content)) as { kind: string; claims: { label: string; sources?: { tool: string }[] }[]; coverageGaps: string[] };

describe("a run of the deep agent starts with the fact sheet", () => {
  it("shows the first model call its own deployment_facts call and the sheet, and a claim citing it survives", async () => {
    const model = new SheetCitingModel();
    const { send, ran } = build(model);

    const run = await send("how is the cluster?");

    const first = model.seen[0]!;
    const call = first.at(-2) as AIMessage;
    const sheet = first.at(-1) as ToolMessage;
    expect(call.tool_calls).toEqual([expect.objectContaining({ name: "deployment_facts", args: {} })]);
    expect(sheet.tool_call_id).toBe(call.tool_calls![0]!.id);
    expect(String(sheet.content)).toContain(`<untrusted-tool-result evidence-id="${evidenceIdFor(sheet.tool_call_id)}" tool="deployment_facts" status="success">`);
    expect(String(sheet.content)).toContain("- warn, open: watched-cluster disk 84% full");
    expect(ran).toHaveBeenCalledTimes(1);
    expect(model.seen).toHaveLength(1);
    expect(finalOf(run).claims).toEqual([expect.objectContaining({ label: "MEASURED", sources: [{ evidenceId: evidenceIdFor(sheet.tool_call_id), tool: "deployment_facts" }] })]);
  });

  it("gives each turn of a thread its own call, and the same opener the same call id", async () => {
    const model = new SheetCitingModel();
    const { send, ran } = build(model);

    await send("one", "chat", "durable-input:exec-1:0");
    const second = await send("two", "chat", "durable-input:exec-2:0");
    await send("one again", "replay", "durable-input:exec-1:0");

    const ids = sheetsIn(second.messages).map((m) => m.tool_call_id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(sheetsIn(model.seen.at(-1)!).map((m) => m.tool_call_id)).toEqual([ids[0]]);
    expect(ran).toHaveBeenCalledTimes(3);
    expect(finalOf(second).claims[0]!.label).toBe("MEASURED");
  });

  it("gives a subagent none", async () => {
    const model = new SheetCitingModel(true);
    const { send, ran } = build(model);

    await send("delegate it");

    const helper = model.seen.filter(inSubagent);
    expect(helper).toHaveLength(1);
    expect(sheetsIn(helper[0]!)).toEqual([]);
    expect(helper[0]!.some((m) => AIMessage.isInstance(m) && (m.tool_calls?.length ?? 0) > 0)).toBe(false);
    expect(ran).toHaveBeenCalledTimes(1);
  });

  it("runs none for an input the guard refuses", async () => {
    const model = new SheetCitingModel();
    const { send, ran } = build(model);

    const run = await send(INPUT_GUARD_PLACEHOLDER);

    expect(JSON.parse(String(run.messages.at(-1)!.content))).toMatchObject({ kind: "unavailable", summary: INPUT_GUARD_TOO_LONG });
    expect(ran).not.toHaveBeenCalled();
    expect(model.seen).toHaveLength(0);
  });

  it("goes on when the record cannot be read, and the failed sheet is not citable", async () => {
    const model = new SheetCitingModel();
    const { send } = build(model, unreadable);

    const run = await send("how is the cluster?");

    const sheet = sheetsIn(model.seen[0]!)[0]!;
    expect(String(sheet.content)).toContain('tool="deployment_facts" status="error"');
    expect(String(sheet.content)).not.toContain("evidence-id=");
    expect(String(sheet.content)).toContain('{"ok":false,');
    expect(finalOf(run).claims.filter((claim) => claim.label === "MEASURED")).toEqual([]);
  });

  it("has no beforeAgent step after the jump, which the jump would skip", async () => {
    const { agent } = build(new SheetCitingModel());

    const graph = (agent as unknown as { graph: { getGraph: () => { edges: { source: string; target: string }[]; nodes: Record<string, unknown> } } }).graph.getGraph();
    const before = Object.keys(graph.nodes).filter((name) => name.endsWith(".before_agent"));
    const after = graph.edges.filter((edge) => edge.source === "deploymentFacts.before_agent").map((edge) => edge.target);

    expect(before).toContain("deploymentFacts.before_agent");
    expect(after.length).toBeGreaterThan(0);
    expect(after.filter((target) => target.endsWith(".before_agent"))).toEqual([]);
  });

  it("works the same in a plain createAgent", async () => {
    const model = new SheetCitingModel();
    const options = buildMongoDBotAgentOptions({ config, tools: [factSheetTool(reading, () => undefined)] });
    const agent = createAgent({ model: model as never, tools: options.tools as never, middleware: options.middleware as never }) as unknown as Invocable;

    const run = await agent.invoke({ messages: [new HumanMessage({ content: "how is the cluster?", id: "m1" })] }, {});

    expect(sheetsIn(model.seen[0]!)).toHaveLength(1);
    expect(finalOf(run).claims[0]!.label).toBe("MEASURED");
  });
});
