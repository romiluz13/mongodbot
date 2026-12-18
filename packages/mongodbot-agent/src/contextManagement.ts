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

// Context editing, https://platform.claude.com/docs/en/build-with-claude/context-editing (beta): the provider replaces
// old tool results with placeholder text before the model reads them. ChatAnthropic 1.6.9 has a public `contextManagement`
// field (chat_models.js:669, 722) but sends it as it is on every request (`context_management: this.contextManagement`,
// :825). It cannot name only the tools a request declares, and a request with no tools would carry the edit too. The
// page says nothing of an `exclude_tools` name the request does not declare, so none is sent: the edits are built per
// request in `invocationParams`, where the request's tools are known, on the model the tool pod builds from main.ts.
// contextEditing.test.ts holds what goes on the wire.

import { SEARCH_KNOWLEDGE_TOOL_NAME } from "@mongodb-js/atlas-agents-core";

import { OBSERVATION_RESULT_TOOLS } from "./agentOptions.js";
import { MONGODB_DOCS_FETCH_TOOL } from "./docsAndWeb.js";
import { SAVED_PREFERENCES_TOOL } from "./preferenceTools.js";

export const CONTEXT_EDITING_BETA = "context-management-2025-06-27";

// A backstop only: summarization, which copies every evidence id into its summary, triggers far below this.
export const CONTEXT_EDIT_TRIGGER_TOKENS = 110_000;
const KEPT_TOOL_USES = 6;
const CLEARED_AT_LEAST_TOKENS = 5_000;

// The model can only cite an id it still sees. read_file pages show a saved result's id, and a helper's report lists the
// ids of its reads, so neither is cleared either. The preferences read at the start of a run are the owner's rules for
// the whole run, and small, so they stay too.
const NEVER_CLEARED: readonly string[] = [...OBSERVATION_RESULT_TOOLS, SEARCH_KNOWLEDGE_TOOL_NAME, MONGODB_DOCS_FETCH_TOOL, "read_file", "task", SAVED_PREFERENCES_TOOL];

/** The edits for a request that holds these tools: the provider is never given a name the request does not declare. */
function editsFor(tools: readonly string[]) {
  const excluded = NEVER_CLEARED.filter((name) => tools.includes(name));
  return {
    edits: [
      {
        type: "clear_tool_uses_20250919" as const,
        trigger: { type: "input_tokens" as const, value: CONTEXT_EDIT_TRIGGER_TOKENS },
        keep: { type: "tool_uses" as const, value: KEPT_TOOL_USES },
        clear_at_least: { type: "input_tokens" as const, value: CLEARED_AT_LEAST_TOKENS },
        ...(excluded.length === 0 ? {} : { exclude_tools: excluded }),
      },
    ],
  };
}

/** The parts of a ChatAnthropic context editing goes through. */
interface AnthropicModel {
  betas?: string[];
  formatStructuredToolToAnthropic?: unknown;
  invocationParams?: (...args: unknown[]) => { tools?: readonly { name?: string }[] } & Record<string, unknown>;
}

/**
 * Turns context editing on for a ChatAnthropic, keeping the betas it already names; any other model is left as it is.
 * Each request's body is built by `invocationParams`, so the edits are added there, to the tools that request holds. A
 * request with no tools asks for none.
 */
export function enableContextEditing(llm: object): void {
  const model = llm as AnthropicModel;
  const params = model.invocationParams?.bind(model);
  if (params === undefined || model.formatStructuredToolToAnthropic === undefined) return;
  Object.assign(model, {
    betas: [...new Set([...(model.betas ?? []), CONTEXT_EDITING_BETA])],
    invocationParams: (...args: unknown[]) => {
      const built = params(...args);
      const tools = (built.tools ?? []).flatMap((tool) => (tool.name === undefined ? [] : [tool.name]));
      return tools.length === 0 ? built : { ...built, context_management: editsFor(tools) };
    },
  });
}
