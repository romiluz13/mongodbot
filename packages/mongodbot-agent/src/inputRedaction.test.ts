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

// Adapted from mongodb/agents at 9a5ed12 (Apache-2.0):
// packages/atlas-agents-core/src/inputGuard.test.ts ("input redaction before
// the graph") and userRun.test.ts. The agent is built from MongoDBot's own
// middleware chain instead of the bare input refusal middleware.

import { AIMessage, HumanMessage, createAgent, type BaseMessage } from "langchain";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { MemorySaver } from "@langchain/langgraph";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  INPUT_GUARD_TOO_LONG,
  buildMongoDBotAgentOptions,
  createInputRedactor,
  prepareMongoDBotInput,
  type MongoDBotConfig,
} from "./index.js";

const MODEL_REPLY = "Here you go.";
const INPUT_GUARD_MAX_SCREEN_CHARS = 100_000;
const API_KEY = "sk-abcdefghijklmnopqrstuvwxyz123456";
const MONGODB_URI = "mongodb://admin:hunter2@db.example.com/test";
const SECRETS_MESSAGE = `use ${API_KEY} and ${MONGODB_URI}`;

const config: MongoDBotConfig = {
  llm: { provider: "anthropic", model: "test-model" },
  watchedTarget: { projectId: "", clusterName: "", databaseName: "" },
  inputGuard: { mode: "enforce" },
  diagnostics: { logRuntimeLifecycle: false },
};

const ada = {
  id: "5551234",
  username: "ada",
  actor_id: "telegram:5551234",
};

describe("prepareMongoDBotInput", () => {
  it("stamps the requester on the root human message", () => {
    const input = prepareMongoDBotInput(
      {
        payload: {
          message: "Why is the cluster slow?",
          client: "telegram",
          user: ada,
        },
      },
      { userId: "owner", sessionId: "session-1" },
    );

    expect(input.user_id).toBe("owner");
    expect(input.session_id).toBe("session-1");
    const [message] = input.messages as HumanMessage[];
    expect(message).toBeInstanceOf(HumanMessage);
    expect(message.content).toBe("Why is the cluster slow?");
    expect(message.additional_kwargs).toEqual({ client: "telegram", user: ada });
  });

  it("keeps the default human message when the payload names no requester", () => {
    const input = prepareMongoDBotInput({ payload: { message: "hi" } }, {});

    const [message] = input.messages as HumanMessage[];
    expect(message.additional_kwargs).toEqual({});
  });

  it("passes the message through redactMessage before building it", () => {
    const input = prepareMongoDBotInput(
      { payload: { message: "token abc123" } },
      {},
      { redactMessage: (text) => text.replace("abc123", "[redacted]") },
    );

    const [message] = input.messages as HumanMessage[];
    expect(message.content).toBe("token [redacted]");
  });
});

describe("input redaction before the graph", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function runAndCheckpoint(
    message: string,
    redactMessage?: (text: string) => string,
    payload: Record<string, unknown> = {},
  ) {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const saver = new MemorySaver();
    const { middleware } = buildMongoDBotAgentOptions({ config, tools: [] });
    const agent = createAgent({
      model: new FakeListChatModel({ responses: [MODEL_REPLY] }),
      tools: [],
      middleware,
      checkpointer: saver,
    });
    const threadConfig = { configurable: { thread_id: "thread-1" } };

    const input = prepareMongoDBotInput({ payload: { ...payload, message } }, {}, { redactMessage });
    const result = await agent.invoke(input as never, threadConfig);

    const checkpoints: string[] = [];
    for await (const tuple of saver.list(threadConfig)) {
      checkpoints.push(
        JSON.stringify({
          values: tuple.checkpoint.channel_values,
          pendingWrites: tuple.pendingWrites,
        }),
      );
    }
    return { messages: result.messages as BaseMessage[], checkpoints };
  }

  const modelAnswers = (messages: BaseMessage[]) =>
    messages.filter(
      (message) => AIMessage.isInstance(message) && message.content === MODEL_REPLY,
    ).length;

  it("keeps secrets out of every checkpoint of the thread", async () => {
    const { checkpoints } = await runAndCheckpoint(
      SECRETS_MESSAGE,
      createInputRedactor(config.inputGuard.mode),
    );

    expect(checkpoints.length).toBeGreaterThanOrEqual(4);
    for (const checkpoint of checkpoints) {
      expect(checkpoint).not.toContain(API_KEY);
      expect(checkpoint).not.toContain("hunter2");
    }
  });

  it("refuses a message too long to screen, without calling the model", async () => {
    const padding = "a".repeat(INPUT_GUARD_MAX_SCREEN_CHARS + 1);

    const { messages, checkpoints } = await runAndCheckpoint(
      `${padding} ${MONGODB_URI}`,
      createInputRedactor(config.inputGuard.mode),
    );

    expect(modelAnswers(messages)).toBe(0);
    expect(messages).toHaveLength(2);
    expect(JSON.parse(String(messages.at(-1)?.content))).toMatchObject({ kind: "unavailable", summary: INPUT_GUARD_TOO_LONG });
    for (const checkpoint of checkpoints) {
      expect(checkpoint).not.toContain("hunter2");
    }
  });

  it.each(["chat", "alert_delta"])("refuses it on a %s run too, whose message carries a run-kind line", async (kind) => {
    const padding = "a".repeat(INPUT_GUARD_MAX_SCREEN_CHARS + 1);

    const { messages } = await runAndCheckpoint(padding, createInputRedactor(config.inputGuard.mode), { kind });

    expect(messages).toHaveLength(2);
    expect(JSON.parse(String(messages.at(-1)?.content))).toMatchObject({ kind: "unavailable", summary: INPUT_GUARD_TOO_LONG });
  });

  it("leaves the secret in the first checkpoints without the redactor", async () => {
    const { checkpoints } = await runAndCheckpoint(SECRETS_MESSAGE);

    expect(checkpoints.some((checkpoint) => checkpoint.includes(API_KEY))).toBe(true);
  });
});
