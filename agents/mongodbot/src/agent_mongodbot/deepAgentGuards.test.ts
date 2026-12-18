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

// Regression test: `App.deepAgent` calls
// `createAgentEngineDeepAgent`; deepagents 1.16.2 adds a `general-purpose`
// subagent that gets every tool but only the middleware it is given
// (createDeepAgent: `mergeMiddlewareStack(..., { appendNew: false })`). A
// same-named entry in `subagents` replaces it (createDeepAgent: the
// `!inlineSubagents.some((item) => item.name === GENERAL_PURPOSE_SUBAGENT.name)`
// check).

import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
  AIMessage,
  HumanMessage,
  ToolMessage,
} from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph";
import { createAgentEngineDeepAgent } from "@mongodb-js/agent-engine-sdk-langgraph";
import { buildMongoDBotAgentOptions } from "@mongodbot/agent";
import { tool } from "langchain";
import { describe, expect, it, vi } from "vitest";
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

const forbidden = [
  { id: "f1", name: "mongodb__aggregate", args: { database: "shop", collection: "orders", pipeline: [{ $match: {} }, { $out: "stolen" }] } },
  { id: "f2", name: "mongodb__aggregate", args: { database: "other", collection: "c", pipeline: [{ $match: { $where: "sleep(100)" } }] } },
  { id: "f3", name: "mongodb__remote_atlas_connect", args: { projectId: PROJECT, clusterName: "another-cluster" } },
  { id: "f4", name: "mongodb__aggregate_db", args: { database: "admin", pipeline: [{ $listLocalSessions: { allUsers: true } }], responseBytesLimit: 1000 } },
  { id: "f5", name: "mongodb__explain", args: { database: "other", collection: "c", method: [{ name: "find", arguments: {} }], verbosity: "executionStats" } },
];

const allowed = {
  id: "a1",
  name: "mongodb__aggregate",
  args: { database: "shop", collection: "orders", pipeline: [{ $indexStats: {} }, { $limit: 3 }], responseBytesLimit: 1000 },
};

const toolNames = [
  "mongodb__aggregate",
  "mongodb__aggregate_db",
  "mongodb__explain",
  "mongodb__remote_atlas_connect",
];

/** Sends the calls from the main agent, or from a `task` subagent. */
class ScriptedModel extends BaseChatModel {
  constructor(private readonly via: "main" | "subagent") {
    super({});
  }

  _llmType() {
    return "scripted";
  }

  bindTools() {
    return this as never;
  }

  async _generate(messages: unknown[]) {
    const inSubagent = messages.some(
      (message) =>
        HumanMessage.isInstance(message) &&
        String(message.content).includes("SUBAGENT-TASK"),
    );
    const answered = messages.some((message) => ToolMessage.isInstance(message));
    const calls = [...forbidden, allowed];
    let message: AIMessage;
    if (this.via === "main") {
      message = answered
        ? new AIMessage("done")
        : new AIMessage({ content: "", tool_calls: calls });
    } else if (inSubagent) {
      message = answered
        ? new AIMessage("subagent done")
        : new AIMessage({ content: "", tool_calls: calls });
    } else {
      message = answered
        ? new AIMessage("done")
        : new AIMessage({
            content: "",
            tool_calls: [
              {
                id: "t1",
                name: "task",
                args: {
                  description: "SUBAGENT-TASK run the calls",
                  subagent_type: "general-purpose",
                },
              },
            ],
          });
    }
    return { generations: [{ text: String(message.content), message }] };
  }
}

async function runDeepAgent(via: "main" | "subagent") {
  const reached = vi.fn();
  const tools = toolNames.map((name) =>
    tool(
      async (args: unknown) => {
        reached(name, args);
        return "ran";
      },
      { name, description: name, schema: z.object({}).passthrough() },
    ),
  );
  const options = buildMongoDBotAgentOptions({ config, tools });
  const agent = createAgentEngineDeepAgent(
    new ScriptedModel(via) as never,
    undefined as never,
    { ...options, checkpointer: new MemorySaver() } as never,
  );
  await (agent as { invoke: (...args: unknown[]) => Promise<unknown> }).invoke(
    { messages: [{ role: "user", content: "go" }] },
    { configurable: { thread_id: `thread-${via}` } },
  );
  return reached;
}

describe("the deep agent graph MongoDBot ships", () => {
  it("lets only the accepted call reach the MCP tools from the main agent", async () => {
    const reached = await runDeepAgent("main");

    expect(reached.mock.calls).toEqual([["mongodb__aggregate", allowed.args]]);
  });

  it("lets only the accepted call reach the MCP tools from the general-purpose subagent", async () => {
    const reached = await runDeepAgent("subagent");

    expect(reached.mock.calls).toEqual([["mongodb__aggregate", allowed.args]]);
  });
});
