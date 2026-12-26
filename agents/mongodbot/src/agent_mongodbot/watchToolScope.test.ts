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

// Which tools the model is given on each call of a run, through the deep agent as main.ts ships it: a scheduled watch
// run and its helper get the tools the watch-mode skill uses in a scheduled run, a chat run keeps every tool.

import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, HumanMessage, type BaseMessage } from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph";
import { createAgentEngineDeepAgent } from "@mongodb-js/agent-engine-sdk-langgraph";
import { READ_ONLY_MCP_TOOLS, assembleDeepAgent, buildMongoDBotAgentOptions, forScheduledRun, prepareMongoDBotInput } from "@mongodbot/agent";
import { FilesystemBackend } from "deepagents";
import { tool } from "langchain";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";

const SKILLS = path.resolve(import.meta.dirname, "../../skills");
const SKILL = readFileSync(path.join(SKILLS, "watch-mode/SKILL.md"), "utf8");

const OWN_TOOLS = [
  "deployment_facts",
  "what_changed",
  "incident_file",
  "list_findings",
  "acknowledge_finding",
  "snooze_finding",
  "list_ping_record",
  "forget_ping_record",
  "remember_preference",
  "recall_preferences",
  "forget_preference",
  "recall_memory",
  "recall_episodes",
  "recently_told",
  "propose_write",
  "local_server",
  "cluster_metrics",
  "mongodb_docs_fetch",
  "web_search",
];
const OFFERED = [...READ_ONLY_MCP_TOOLS, ...OWN_TOOLS];
const FILE_AND_HELPER_TOOLS = ["read_file", "grep", "task"];

// Answered only in the owner's own chat, or a query against user data, which the skill says a scheduled run never makes.
const WITHHELD = [
  "mongodb__find",
  "mongodb__count",
  "recall_memory",
  "recall_episodes",
  "recently_told",
  "list_ping_record",
  "forget_ping_record",
  "remember_preference",
  "forget_preference",
  "web_search",
  "local_server",
  "cluster_metrics",
];

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

interface ModelCall {
  readonly helper: boolean;
  readonly tools: string[];
}

class Recording extends BaseChatModel {
  private bound: string[] = [];
  readonly calls: ModelCall[] = [];
  constructor() {
    super({});
  }
  _llmType() {
    return "recording";
  }
  bindTools(tools: { name: string }[]) {
    this.bound = tools.map((item) => item.name);
    return this as never;
  }
  async _generate(messages: BaseMessage[]) {
    const helper = messages.some((message) => HumanMessage.isInstance(message) && String(message.content).startsWith("HELPER "));
    this.calls.push({ helper, tools: [...this.bound].sort() });
    const delegated = messages.some((message) => AIMessage.isInstance(message) && message.tool_calls?.some((call) => call.name === "task"));
    const message = !helper && !delegated ? new AIMessage({ content: "", tool_calls: [{ id: "t1", name: "task", args: { description: "HELPER look", subagent_type: "general-purpose" } }] }) : new AIMessage("done");
    return { generations: [{ text: String(message.content), message }] };
  }
}

async function run(payload: Record<string, unknown>, { withPayload = true } = {}): Promise<{ main: string[]; helper: string[] }> {
  const root = mkdtempSync(path.join(tmpdir(), "watch-scope-"));
  roots.push(root);
  cpSync(SKILLS, path.join(root, "skills"), { recursive: true });
  const options = buildMongoDBotAgentOptions({
    config: { llm: { provider: "anthropic", model: "test-model" }, watchedTarget: { projectId: "64a1f3c2e8b94d0012c7a5e1", clusterName: "c", databaseName: "shop" }, inputGuard: { mode: "enforce" }, diagnostics: { logRuntimeLifecycle: false } },
    tools: OFFERED.map((name) => tool(async () => "ran", { name, description: name, schema: z.object({}).passthrough() })),
  });
  const request = { message: "Look at the shop database.", ...payload };
  const assembled = assembleDeepAgent(options, {
    backend: new FilesystemBackend({ rootDir: root, virtualMode: true }),
    skillSources: () => ["/skills/"],
    watchMode: SKILL,
    onStep: async () => {},
    ...(withPayload ? { currentPayload: () => request } : {}),
  });
  const model = new Recording();
  const agent = createAgentEngineDeepAgent(model as never, assembled.backend as never, { ...assembled, checkpointer: new MemorySaver() } as never) as unknown as {
    invoke: (input: unknown, run: unknown) => Promise<unknown>;
  };
  await agent.invoke(prepareMongoDBotInput({ payload: request } as never, { userId: "owner", sessionId: "s1" }), { configurable: { thread_id: "t" } });
  const of = (helper: boolean) => {
    const made = model.calls.filter((call) => call.helper === helper);
    expect(made.length).toBeGreaterThan(0);
    expect(new Set(made.map((call) => call.tools.join())).size).toBe(1);
    return made[0]!.tools;
  };
  return { main: of(false), helper: of(true) };
}

const expectedWatchTools = [...OFFERED.filter((name) => !WITHHELD.includes(name) && name !== "local_server"), ...FILE_AND_HELPER_TOOLS].sort();

describe("the tools a run binds", () => {
  it.each(["alert_delta", "findings_delta"])("gives a %s run only the tools the skill uses in a scheduled run", async (kind) => {
    const { main } = await run({ kind, workId: "w" });

    expect(main).toEqual(expectedWatchTools);
    for (const kept of ["incident_file", "deployment_facts", "what_changed", "list_findings", "propose_write", "read_file", "grep", "task", "recall_preferences", "mongodb__explain", "mongodb__aggregate", "search_knowledge"]) {
      expect(main, kept).toContain(kept);
    }
  });

  it("narrows the helper of a scheduled run too", async () => {
    const { helper } = await run({ kind: "alert_delta", workId: "w" });

    for (const name of [...WITHHELD, "local_server"]) expect(helper, name).not.toContain(name);
    expect(helper).toEqual(expect.arrayContaining(["deployment_facts", "list_findings", "read_file", "grep", "mongodb__aggregate"]));
  });

  it("keeps every tool but the incident file in a chat run and in its helper", async () => {
    const { main, helper } = await run({ kind: "chat", workId: "w" });

    expect(main).toEqual([...OFFERED.filter((name) => name !== "incident_file"), ...FILE_AND_HELPER_TOOLS].sort());
    expect(helper).not.toContain("incident_file");
    expect(helper).toEqual(expect.arrayContaining(["mongodb__find", "mongodb__count", "web_search", "recall_memory"]));
  });

  it("narrows a scheduled run by its first line when the payload cannot be read", async () => {
    const { main } = await run({ kind: "alert_delta", workId: "w" }, { withPayload: false });

    expect(main).toEqual(expectedWatchTools);
  });

  // `incident_file` is the incident file's own tool: until the agent registers it, this names it as missing.
  it("binds in a scheduled run every tool the skill names to it, and offers the chat-only ones to a chat run", async () => {
    // Words the skill writes in backticks that name a field, not a tool.
    const fields = ["secs_running"];
    const namedIn = (text: string) => [...new Set([...text.matchAll(/`(mongodb__[a-z_]+|[a-z]+(?:_[a-z]+)+|grep|task)`/g)].map((match) => match[1]!))].filter((name) => !fields.includes(name));
    const scheduled = await run({ kind: "alert_delta", workId: "w" });
    const chat = await run({ kind: "chat", workId: "w" });

    expect(namedIn(SKILL)).toEqual(expect.arrayContaining(["mongodb__find", "mongodb__count"]));
    expect(namedIn(SKILL).filter((name) => name !== "incident_file" && !chat.main.includes(name))).toEqual([]);
    expect(namedIn(forScheduledRun(SKILL)).filter((name) => !scheduled.main.includes(name))).toEqual([]);
  });
});
