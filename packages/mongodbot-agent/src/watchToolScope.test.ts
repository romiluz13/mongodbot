import { readFileSync } from "node:fs";

import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { describe, expect, it } from "vitest";

import { SEARCH_KNOWLEDGE_TOOL_NAME } from "@mongodb-js/atlas-agents-core";

import { MONGODB_DOCS_FETCH_TOOL, WEB_SEARCH_TOOL } from "./docsAndWeb.js";
import { DEPLOYMENT_FACTS_TOOL, WHAT_CHANGED_TOOL } from "./factSheet.js";
import { INCIDENT_FILE_TOOL } from "./factTools.js";
import { FINDINGS_TOOLS } from "./findingsTools.js";
import { LOCAL_SERVER_TOOL } from "./localTools.js";
import { MEMORY_CONTEXT_TOOL, MEMORY_EPISODES_TOOL, RECENTLY_TOLD_TOOL } from "./memoryTools.js";
import { READ_ONLY_MCP_TOOLS } from "./operationRegistry.js";
import { PING_RECORD_TOOLS } from "./pingRecord.js";
import { FORGET_PREFERENCE_TOOL, REMEMBER_PREFERENCE_TOOL, SAVED_PREFERENCES_TOOL } from "./preferenceTools.js";
import { forScheduledRun } from "./systemMessage.js";
import { PROPOSE_WRITE_TOOL } from "./writeProposal.js";
import { WATCH_RUN_TOOLS, watchToolScopeMiddleware } from "./watchToolScope.js";

const ALL_KNOWN_TOOLS = new Set<string>([
  ...READ_ONLY_MCP_TOOLS,
  SEARCH_KNOWLEDGE_TOOL_NAME,
  "list_knowledge_sources",
  MONGODB_DOCS_FETCH_TOOL,
  WEB_SEARCH_TOOL,
  DEPLOYMENT_FACTS_TOOL,
  WHAT_CHANGED_TOOL,
  INCIDENT_FILE_TOOL,
  ...FINDINGS_TOOLS,
  PROPOSE_WRITE_TOOL,
  LOCAL_SERVER_TOOL,
  ...PING_RECORD_TOOLS,
  MEMORY_CONTEXT_TOOL,
  MEMORY_EPISODES_TOOL,
  RECENTLY_TOLD_TOOL,
  REMEMBER_PREFERENCE_TOOL,
  SAVED_PREFERENCES_TOOL,
  FORGET_PREFERENCE_TOOL,
  "read_file",
  "grep",
  "task",
]);

const CHAT_ONLY_TOOLS = [
  "mongodb__find",
  "mongodb__count",
  MEMORY_CONTEXT_TOOL,
  MEMORY_EPISODES_TOOL,
  RECENTLY_TOLD_TOOL,
  ...PING_RECORD_TOOLS,
  REMEMBER_PREFERENCE_TOOL,
  FORGET_PREFERENCE_TOOL,
  WEB_SEARCH_TOOL,
  LOCAL_SERVER_TOOL,
];

describe("watchToolScope", () => {
  it("lists only tools that actually exist in the agent's tool set, with no duplicates", () => {
    expect(new Set(WATCH_RUN_TOOLS).size).toBe(WATCH_RUN_TOOLS.length);
    const missing = WATCH_RUN_TOOLS.filter((name) => !ALL_KNOWN_TOOLS.has(name));
    expect(missing).toEqual([]);
  });

  it("gives a scheduled run every tool the watch-mode skill names to it, and none of the chat-only ones", () => {
    const skill = forScheduledRun(readFileSync(new URL("../../../agents/mongodbot/skills/watch-mode/SKILL.md", import.meta.url), "utf8"));
    const named = new Set([...skill.matchAll(/`([a-z][a-z0-9_]*)`/g)].map((match) => match[1]!));
    const told = [...ALL_KNOWN_TOOLS].filter((name) => named.has(name));
    expect(told).toContain("mongodb__explain");
    expect(told.filter((name) => !new Set<string>(WATCH_RUN_TOOLS).has(name))).toEqual([]);
  });

  it("takes the chat-only part out of a scheduled run's system message, a helper's too, and leaves a chat turn's whole", async () => {
    const text = "Rules.\n\n## Chat runs only\n\n- web_search\n\n## Scope\n\nshop\n";
    const seenIn = async (line: string, currentPayload: (() => unknown) | undefined, content: unknown) => {
      const request = { state: { messages: [new HumanMessage(line)] }, tools: [], systemMessage: new SystemMessage({ content: content as string }) };
      const { wrapModelCall } = watchToolScopeMiddleware(currentPayload ? { currentPayload } : {});
      return (await (wrapModelCall as unknown as (req: unknown, handler: (r: typeof request) => unknown) => Promise<typeof request>)(request, (given) => given)).systemMessage;
    };
    const watch = "[scheduled watch run: end with a finding or unavailable]\nAlert";
    const chat = "[chat message: end with a reply or unavailable]\nHello";
    const blocks = [{ type: "text", text }, { type: "text", text: "Skills.", cache_control: { type: "ephemeral" } }];

    expect((await seenIn(watch, undefined, text)).content).toBe("Rules.\n\n## Scope\n\nshop\n");
    expect((await seenIn(watch, undefined, blocks)).content).toEqual([{ type: "text", text: "Rules.\n\n## Scope\n\nshop\n" }, blocks[1]]);
    expect((await seenIn("Read the indexes of orders.", () => ({ kind: "alert_delta", workId: "w1" }), text)).content).toBe("Rules.\n\n## Scope\n\nshop\n");
    expect((await seenIn(chat, undefined, text)).content).toBe(text);
  });

  it("binds only the typed WATCH_RUN_TOOLS on a scheduled watch run, never chat-only or unlisted tools", async () => {
    const scope = watchToolScopeMiddleware({});
    const offered = [...ALL_KNOWN_TOOLS, "some_new_tool"].map((name) => ({ name }));
    const request = {
      state: { messages: [new HumanMessage("[scheduled watch run: end with a finding or unavailable]\nAlert")] },
      tools: offered,
      systemMessage: new SystemMessage("Rules."),
    };

    const seen = (await (scope.wrapModelCall as unknown as (req: unknown, handler: (r: typeof request) => unknown) => Promise<typeof request>)(request, (given) => given));
    const bound = seen.tools.map((tool) => tool.name);

    expect(bound.sort()).toEqual([...WATCH_RUN_TOOLS].sort());
    for (const chatOnly of CHAT_ONLY_TOOLS) expect(bound).not.toContain(chatOnly);
    expect(bound).not.toContain("some_new_tool");
  });

  it("leaves every tool bound on a chat turn but the incident file, which only a scheduled run has", async () => {
    const scope = watchToolScopeMiddleware({});
    const offered = [...ALL_KNOWN_TOOLS].map((name) => ({ name }));
    const request = {
      state: { messages: [new HumanMessage("[chat message: end with a reply or unavailable]\nHello")] },
      tools: offered,
      systemMessage: new SystemMessage("Rules."),
    };

    const seen = (await (scope.wrapModelCall as unknown as (req: unknown, handler: (r: typeof request) => unknown) => Promise<typeof request>)(request, (given) => given));

    expect(seen.tools.map((tool) => tool.name).sort()).toEqual([...ALL_KNOWN_TOOLS].filter((name) => name !== INCIDENT_FILE_TOOL).sort());
  });
});
