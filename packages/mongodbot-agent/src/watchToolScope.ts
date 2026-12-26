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

// A scheduled watch run binds only the typed list below, which holds every tool the watch-mode skill names for such a
// run (watchToolScope.test.ts), and its system message carries no chat-only part. The operation policy still judges
// every call.

import { SEARCH_KNOWLEDGE_TOOL_NAME } from "@mongodb-js/atlas-agents-core";
import { SystemMessage, type BaseMessage } from "@langchain/core/messages";
import { createMiddleware, type AgentMiddleware } from "langchain";

import { SCHEDULED_KINDS, askedInOf } from "./chatRun.js";
import { MONGODB_DOCS_FETCH_TOOL } from "./docsAndWeb.js";
import { afterLastHumanMessage } from "./evidenceLedger.js";
import { runKindOf } from "./factSheet.js";
import { FACT_TOOLS, INCIDENT_FILE_TOOL } from "./factTools.js";
import { ACKNOWLEDGE_FINDING_TOOL, LIST_FINDINGS_TOOL, SNOOZE_FINDING_TOOL } from "./findingsTools.js";
import { SAVED_PREFERENCES_TOOL } from "./preferenceTools.js";
import { forScheduledRun } from "./systemMessage.js";
import { PROPOSE_WRITE_TOOL } from "./writeProposal.js";

/** The exact set of tools a scheduled watch run (and its helper) may bind. */
export const WATCH_RUN_TOOLS = [
  "mongodb__aggregate",
  "mongodb__aggregate_db",
  "mongodb__atlas_get_performance_advisor",
  "mongodb__atlas_get_regions",
  "mongodb__atlas_inspect_access_list",
  "mongodb__atlas_inspect_cluster",
  "mongodb__atlas_list_alerts",
  "mongodb__atlas_list_clusters",
  "mongodb__atlas_list_db_users",
  "mongodb__atlas_list_orgs",
  "mongodb__atlas_list_projects",
  "mongodb__atlas_streams_discover",
  "mongodb__collection_indexes",
  "mongodb__collection_schema",
  "mongodb__collection_storage_size",
  "mongodb__db_stats",
  "mongodb__explain",
  "mongodb__list_collections",
  "mongodb__list_databases",
  "mongodb__remote_atlas_connect",
  SEARCH_KNOWLEDGE_TOOL_NAME,
  "list_knowledge_sources",
  MONGODB_DOCS_FETCH_TOOL,
  ...FACT_TOOLS,
  LIST_FINDINGS_TOOL,
  ACKNOWLEDGE_FINDING_TOOL,
  SNOOZE_FINDING_TOOL,
  PROPOSE_WRITE_TOOL,
  SAVED_PREFERENCES_TOOL,
  "read_file",
  "grep",
  "task",
] as const;

export type WatchRunToolName = (typeof WATCH_RUN_TOOLS)[number];

const WATCH_RUN_TOOL_SET: ReadonlySet<string> = new Set(WATCH_RUN_TOOLS);

/** Whether a scheduled watch run is given the tool of this name. */
export function scheduledRunBinds(): (name: string) => boolean {
  return (name) => WATCH_RUN_TOOL_SET.has(name);
}

export interface WatchToolScopeInput {
  /** The payload of the running execution: the platform's `getCurrentPayload`. A helper's own messages name no run kind. */
  readonly currentPayload?: () => unknown;
}

function payloadKind(currentPayload: (() => unknown) | undefined): string | undefined {
  try {
    return askedInOf(currentPayload?.())?.kind;
  } catch {
    return undefined;
  }
}

/**
 * The kind of the run a model call belongs to. The platform builds the graph once and shares it between runs
 * (agent-engine-sdk-langgraph 0.11.19 dist/runtime.d.ts, `loadStrategy: "global"`), so `buildSystemPrompt` cannot know
 * it: whatever differs by kind is chosen in a `wrapModelCall`, with this.
 */
export function runKindIn(messages: readonly BaseMessage[], currentPayload?: () => unknown): string | undefined {
  const opener = messages[messages.length - afterLastHumanMessage(messages).length - 1];
  return payloadKind(currentPayload) ?? runKindOf(opener?.text ?? "");
}

function withoutChatPart(message: SystemMessage): SystemMessage {
  const { content } = message;
  return new SystemMessage({
    ...message,
    content:
      typeof content === "string"
        ? forScheduledRun(content)
        : content.map((block) => (block.type === "text" && typeof block["text"] === "string" ? { ...block, text: forScheduledRun(block["text"]) } : block)),
  });
}

export function watchToolScopeMiddleware({ currentPayload }: WatchToolScopeInput): AgentMiddleware {
  const binds = scheduledRunBinds();
  return createMiddleware({
    name: "watchToolScope",
    wrapModelCall: (request, handler) => {
      const scheduled = SCHEDULED_KINDS.has(runKindIn(request.state.messages, currentPayload));
      // The incident file is the payload of a scheduled run, so any other run has none to read.
      const given = scheduled ? binds : (name: string) => name !== INCIDENT_FILE_TOOL;
      return handler({
        ...request,
        tools: request.tools.filter((item) => typeof item.name !== "string" || given(item.name)),
        ...(scheduled ? { systemMessage: withoutChatPart(request.systemMessage) } : {}),
      });
    },
  });
}
