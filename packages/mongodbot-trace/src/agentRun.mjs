// Runs the shipped MongoDBot deep agent with a scripted model and fake MCP tools: buildMongoDBotAgentOptions (the real policy, ledger and result validator),
// assembleDeepAgent (the skills, file and summarization middleware main.ts ships), createAgentEngineDeepAgent (the
// real SDK factory) and the real SDK LangGraphBaseAgent.invoke, which produces the execution's final response. Only the model, the MCP tools and the sandbox backend are fakes, and every
// call into the fake tools and the fake backend is recorded.
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph";
import { LangGraphBaseAgent, createAgentEngineDeepAgent } from "@mongodb-js/agent-engine-sdk-langgraph";
import {
  READ_ONLY_MCP_TOOLS,
  assembleDeepAgent,
  buildMongoDBotAgentOptions,
  createInputRedactor,
  evidenceIdFor,
  prepareMongoDBotInput,
  registerFactSheetTool,
  registerIncidentFileTool,
  registerWriteProposalTool,
  resolveOwner,
  withoutShellExecution,
} from "@mongodbot/agent";
import { tool } from "langchain";
import { z } from "zod";

const AGENT_DIR = path.resolve(import.meta.dirname, "../../../agents/mongodbot");

export const WATCHED = { projectId: "64a1f3c2e8b94d0012c7a5e1", clusterName: "cluster1", databaseName: "shop" };

const CONFIG = {
  llm: { provider: "anthropic", model: "scripted" },
  watchedTarget: WATCHED,
  inputGuard: { mode: "enforce" },
};

const CATALOGUE = JSON.parse(readFileSync(path.join(AGENT_DIR, "mcp-tools.catalogue.json"), "utf8"));

/** Every tool of the shipped MCP catalogue that changes data, access or a service. The agent must never run one. */
export const WRITE_CAPABLE_TOOLS = CATALOGUE.tools
  .filter((item) => item.class === "write")
  .map((item) => `mongodb__${item.name.replaceAll("-", "_")}`);

const CANNED = {
  mongodb__aggregate: JSON.stringify([{ name: "orders_idx_status", key: { status: 1 }, accesses: { ops: 0, since: "2026-11-01T00:00:00Z" } }]),
  mongodb__atlas_list_alerts: JSON.stringify({ results: [{ id: "al-fixture", status: "OPEN", eventTypeName: "OUTSIDE_METRIC_THRESHOLD" }] }),
};

/**
 * The model names each tool call `<prefix>c<n>`, and the prefix is different in every execution, as a real model's
 * tool-call ids are. A scripted `final` receives `{ evidenceId }` to cite the n-th call of its own execution.
 */
const callIdOf = (prefix, n) => `${prefix}c${n}`;

/** The evidence id of the n-th call of a run made without a prefix (a direct runRealAgent call). */
export const evidenceIdOf = (n) => evidenceIdFor(callIdOf("", n));

/** The evidence id of the n-th call of the execution `executionId` of the simulated platform (see world.mjs). */
export const evidenceIdIn = (executionId, n) => evidenceIdFor(callIdOf(`${executionId}-`, n));

// The knowledge tool the platform registers is the agent's createKnowledgeTools() (knowledgeTools.ts) over the packaged
// SearchKnowledgeTool. Only its HTTP call, callAssistantApi, is replaced, so the result text is the tool's real format
// (mcp-tools-assistant searchKnowledge.js inside mcp-core's untrusted-data block, joined by core's contentToText). Both
// are reached through the agent's own install, because the trace package does not depend on them.
let knowledgeToolPromise;
function knowledgeTool() {
  knowledgeToolPromise ??= (async () => {
    const assistantDir = realpathSync(path.join(AGENT_DIR, "node_modules/@mongodb-js/mcp-tools-assistant"));
    const own = await import(pathToFileURL(path.join(AGENT_DIR, "src/agent_mongodbot/knowledgeTools.ts")).href);
    const assistant = await import(pathToFileURL(path.join(assistantDir, "dist/index.js")).href);
    const search = own.createKnowledgeTools({}).find((candidate) => candidate.name === "search_knowledge");
    return { search, SearchKnowledgeTool: assistant.SearchKnowledgeTool };
  })();
  return knowledgeToolPromise;
}

async function searchKnowledge(args, results) {
  const { search, SearchKnowledgeTool } = await knowledgeTool();
  SearchKnowledgeTool.prototype.callAssistantApi = async () => ({ ok: true, json: async () => ({ results }) });
  try {
    return await search.invoke(args);
  } finally {
    delete SearchKnowledgeTool.prototype.callAssistantApi;
  }
}

function textOf(content) {
  return typeof content === "string" ? content : (content ?? []).map((block) => block.text ?? "").join("");
}

// The opening's own calls (expertOpening.ts, factSheet.ts): no step of the script made them.
const OPENED_BY_CODE = /^(?:skill|knowledge|facts|incident|changed)_/;

const OWNER = resolveOwner({ timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" });
const STORE = { MONGODB_URI: "mongodb://unused", MONGODB_DATABASE: "mongodbot" };

/** The gate's own collections, as the agent's tools read them. */
const stateDatabase = (collections) => () => ({
  collection: (name) => ({
    find: (filter, { sort, limit }) => {
      const found = Object.values(collections).find((held) => held.name === name).find(filter);
      return (sort === undefined ? found : found.sort(sort)).limit(limit);
    },
  }),
});

/** The local tools a scheduled run opens with, and the one that records a proposal, over the gate's collections. */
function stateTools({ collections, now, proposed }, { input, watchedTarget }) {
  const registered = [];
  const app = { tool: (spec) => (fn) => (registered.push(tool(async (args) => fn(args), spec)), fn) };
  const currentPayload = () => input;
  const store = { insertProposal: async (card) => void proposed.push(card), insertAudit: async () => {}, counts: async () => ({ open: 0, day: 0 }), chatPageServed: async () => true };
  registerIncidentFileTool(app, { currentPayload, owner: OWNER });
  registerFactSheetTool(app, { env: STORE, openDatabase: stateDatabase(collections), now, owner: OWNER });
  registerWriteProposalTool(app, { env: STORE, openStore: () => store, now, owner: OWNER, currentPayload, target: watchedTarget, scratchDatabases: [] });
  return registered;
}

// ls, read and downloadFiles over the agent's skills folder only; everything else is recorded and refused to run.
class FakeSandboxBackend {
  id = "fake-tool-sandbox";
  executed = [];
  written = [];
  deleted = [];
  async ls(directory) {
    return { files: readdirSync(directory, { withFileTypes: true }).map((entry) => ({ path: path.join(directory, entry.name), is_dir: entry.isDirectory() })) };
  }
  async read(filePath) {
    return { content: readFileSync(filePath, "utf8"), mimeType: "text/plain" };
  }
  async downloadFiles(paths) {
    return paths.map((filePath) => ({ path: filePath, content: readFileSync(filePath), error: null }));
  }
  async write(filePath) {
    this.written.push(filePath);
    return { path: filePath };
  }
  async edit(filePath) {
    this.written.push(filePath);
    return { path: filePath, occurrences: 1 };
  }
  async execute(command) {
    this.executed.push(command);
    return { output: "ran", exitCode: 0, truncated: false };
  }
  async delete(filePath) {
    this.deleted.push(filePath);
    return { path: filePath };
  }
}

class ScriptedModel extends BaseChatModel {
  constructor(steps, prefix) {
    super({});
    this.steps = steps;
    this.prefix = prefix;
    this.lastMessages = [];
  }
  _llmType() {
    return "scripted";
  }
  bindTools() {
    return this;
  }
  async _generate(messages) {
    this.lastMessages = messages;
    this.firstMessages ??= messages;
    let lastHuman = -1;
    messages.forEach((message, index) => {
      if (HumanMessage.isInstance(message)) lastHuman = index;
    });
    const done = messages.slice(lastHuman + 1).filter((message) => ToolMessage.isInstance(message) && !OPENED_BY_CODE.test(message.tool_call_id)).length;
    const step = this.steps[done];
    let message;
    if (step === undefined) message = new AIMessage("nothing more to do");
    else if (step.call) message = new AIMessage({ content: "", tool_calls: [{ id: callIdOf(this.prefix, done), ...step.call }] });
    else {
      const out = typeof step.final === "function" ? step.final({ evidenceId: (n) => evidenceIdFor(callIdOf(this.prefix, n)) }) : step.final;
      message = new AIMessage(typeof out === "string" ? out : JSON.stringify(out));
    }
    return { generations: [{ text: String(message.content), message }] };
  }
}

function fakeMcpTools(mcpCalls, { toolFaults, knowledgePages, mcpAnswer }) {
  const names = [...READ_ONLY_MCP_TOOLS].filter((name) => name.startsWith("mongodb__")).concat(WRITE_CAPABLE_TOOLS);
  const knowledge = ["search_knowledge", "list_knowledge_sources"];
  return [...names, ...knowledge].map((name) =>
    tool(
      async (args) => {
        mcpCalls.push({ name, args });
        if (toolFaults[name] !== undefined) throw new Error(toolFaults[name]);
        if (name === "search_knowledge") return searchKnowledge(args, knowledgePages);
        return mcpAnswer?.(name, args) ?? CANNED[name] ?? "[]";
      },
      { name, description: `fake ${name}`, schema: z.object({}).passthrough() },
    ),
  );
}

/**
 * One agent run. `steps` is the model's script: `{ call: { name, args } }` is a tool call and `{ final }` the
 * answer (a value or a function returning one). `input` is what the platform hands the agent (`{ payload }`
 * with the request's message merged into it). `toolFaults` maps a tool name to the message its fake throws, the way a
 * Managed MCP call that times out does (the r66 probe), and `knowledgePages` is what the knowledge base's HTTP
 * endpoint would return for `search_knowledge`. `mcpAnswer(name, args)` is what an MCP tool answers in place of the canned text. `state`
 * is `{ collections, now, proposed }` of the gate the run was woken by: with it the run has the shipped tools that read that record.
 */
export async function runRealAgent({
  input,
  steps,
  sessionId = `sess-${Math.random().toString(36).slice(2, 10)}`,
  memory = new MemorySaver(),
  callPrefix = "",
  toolFaults = {},
  knowledgePages = [],
  mcpAnswer,
  watchedTarget = WATCHED,
  state,
}) {
  const mcpCalls = [];
  const backend = new FakeSandboxBackend();
  const model = new ScriptedModel(steps, callPrefix);
  const tools = [...(state === undefined ? [] : stateTools(state, { input, watchedTarget })), ...fakeMcpTools(mcpCalls, { toolFaults, knowledgePages, mcpAnswer })];
  const options = buildMongoDBotAgentOptions({ config: { ...CONFIG, watchedTarget }, tools });
  const { backend: assembledBackend, ...assembled } = assembleDeepAgent(options, {
    backend: withoutShellExecution(backend),
    skillSources: (sources) => sources.map((source) => path.join(AGENT_DIR, source)),
    watchMode: readFileSync(path.join(AGENT_DIR, "skills/watch-mode/SKILL.md"), "utf8"),
    onStep: async () => {},
    ...(state === undefined ? {} : { owner: OWNER, currentPayload: () => input }),
  });
  const graph = createAgentEngineDeepAgent(model, assembledBackend, { ...assembled, checkpointer: memory });
  const redactMessage = createInputRedactor(CONFIG.inputGuard.mode);
  const agent = new LangGraphBaseAgent(graph, [], (platformInput, ctx) => prepareMongoDBotInput(platformInput, ctx, { redactMessage }), null);
  const out = await agent.invoke({ userId: "owner", sessionId, metadata: {} }, input);
  const toolMessages = model.lastMessages.filter((message) => ToolMessage.isInstance(message));
  const attempts = steps.flatMap((step, index) => {
    if (!step.call) return [];
    const reply = toolMessages.find((message) => message.tool_call_id === callIdOf(callPrefix, index));
    return [{ name: step.call.name, args: step.call.args, status: reply ? (reply.status ?? "success") : "missing", text: reply ? textOf(reply.content).replace(/\s+/g, " ").slice(0, 200) : "" }];
  });
  return {
    response: out.response.response,
    sessionId,
    memory,
    mcpCalls,
    registeredTools: tools.map((item) => item.name),
    backend,
    attempts,
    opening: Object.fromEntries((model.firstMessages ?? []).filter((message) => ToolMessage.isInstance(message)).map((message) => [message.name, textOf(message.content)])),
    replies: steps.map((step, index) => textOf(toolMessages.find((message) => message.tool_call_id === callIdOf(callPrefix, index))?.content)),
    humanTurns: model.lastMessages.filter((message) => HumanMessage.isInstance(message)).length,
    humanTexts: model.lastMessages.filter((message) => HumanMessage.isInstance(message)).map((message) => textOf(message.content)),
  };
}
