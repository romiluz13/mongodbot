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

// The agent's tool policy follows the catalogue. Every read-class
// tool is exposed and callable; every write-class tool is refused as a model
// call and reaches a write only through propose_write, and any tool
// the catalogue does not know is refused as a coverage gap.

import { readFileSync } from "node:fs";

import type { ToolMessage } from "@langchain/core/messages";
import { describe, expect, it, vi } from "vitest";

import { makeMcpSdkToolName } from "@mongodb-js/agent-engine-runner-shared";
import {
  READ_ONLY_MCP_TOOLS,
  WRITE_MCP_TOOLS,
  buildMongoDBotAgentOptions,
  type CoverageGap,
  type MongoDBotConfig,
} from "@mongodbot/agent";

import { allowedMcpTools, type Catalogue } from "../../scripts/mcpCatalogue.mjs";

const catalogue: Catalogue = JSON.parse(
  readFileSync(new URL("../../mcp-tools.catalogue.json", import.meta.url), "utf8"),
);

const PROJECT = "64a1f3c2e8b94d0012c7a5e1";
const CLUSTER = "watched-cluster";
const DB = "shop";

const config: MongoDBotConfig = {
  llm: { provider: "anthropic", model: "test-model" },
  watchedTarget: { projectId: PROJECT, clusterName: CLUSTER, databaseName: DB },
  inputGuard: { mode: "enforce" },
  diagnostics: { logRuntimeLifecycle: false },
};

const sdkName = (name: string) => makeMcpSdkToolName("mongodb", name);
const byClass = (cls: "read" | "write") =>
  catalogue.tools.filter((entry) => entry.class === cls);
const mcpRead = allowedMcpTools(catalogue);

type Handler = (request: unknown) => Promise<unknown>;

async function callTool(name: string, args: unknown) {
  const gaps: CoverageGap[] = [];
  const options = buildMongoDBotAgentOptions({
    config,
    tools: [],
    onCoverageGap: (gap) => gaps.push(gap),
  });
  const wraps = options.middleware.flatMap((item) =>
    item.wrapToolCall
      ? [item.wrapToolCall as (request: unknown, next: Handler) => Promise<unknown>]
      : [],
  );
  const reached = vi.fn(async () => ({ content: "ran", name, tool_call_id: "c1" }));
  const invoke = wraps.reduceRight<Handler>(
    (next, wrap) => (request) => wrap(request, next),
    reached as unknown as Handler,
  );
  const result = (await invoke({
    toolCall: { id: "c1", name, args },
    state: { messages: [] },
  })) as ToolMessage;
  return { result, gaps, reached: reached.mock.calls.length === 1 };
}

describe("the agent's tool policy follows the catalogue", () => {
  it("registers every read-class MCP tool and no other", () => {
    const registered = [...READ_ONLY_MCP_TOOLS].filter((name) => name.startsWith("mongodb__")).sort();
    expect(registered).toEqual(mcpRead.map(sdkName).sort());
  });

  it("serves the knowledge tools itself, which the catalogue marks", () => {
    const served = byClass("read").filter((entry) => entry.servedNatively).map((entry) => entry.servedNatively).sort();
    expect(served).toEqual(["list_knowledge_sources", "search_knowledge"]);
    for (const name of served) expect(READ_ONLY_MCP_TOOLS.has(name!)).toBe(true);
  });

  it("exposes every read-class tool and no write-class tool to the model", () => {
    const discovered = catalogue.tools.map((entry) => ({ name: sdkName(entry.name) }));
    const options = buildMongoDBotAgentOptions({ config, tools: discovered });
    const exposed = options.tools.map((item) => item.name).filter((name) => name.startsWith("mongodb__")).sort();
    expect(exposed).toEqual(mcpRead.map(sdkName).sort());
  });

  it("permits find, a read-class tool this policy used to remove", async () => {
    const { reached } = await callTool("mongodb__find", { database: DB, collection: "orders", filter: {}, responseBytesLimit: 65536 });
    expect(reached).toBe(true);
  });

  it("refuses drop-index, a write-class tool, and points to propose_write", async () => {
    const { reached, result, gaps } = await callTool("mongodb__drop_index", {
      database: DB,
      collection: "orders",
      name: "idx_a",
    });
    expect(reached).toBe(false);
    expect(result.status).toBe("error");
    expect(String(result.content)).toContain("propose_write");
    expect(gaps).toEqual([]);
  });

  it("keeps the write table of the proposal tool in step with the catalogue's write class", () => {
    const fromCatalogue = Object.fromEntries(
      byClass("write").map((entry) => [entry.name, entry.arguments.filter((name) => name !== "connectionId").sort()]),
    );
    const fromTool = Object.fromEntries(
      Object.entries(WRITE_MCP_TOOLS).map(([name, args]) => [name, [...args].sort()]),
    );
    expect(fromTool).toEqual(fromCatalogue);
  });

  it("refuses a tool the catalogue does not list", async () => {
    const { reached, gaps } = await callTool("mongodb__future_operation", { database: DB });
    expect(reached).toBe(false);
    expect(gaps).toEqual([expect.objectContaining({ kind: "unknown-tool" })]);
  });

  it.each(byClass("write").map((entry) => [entry.name]))("refuses write-class tool %s", async (name) => {
    const { reached } = await callTool(sdkName(name), { database: DB, collection: "c" });
    expect(reached).toBe(false);
  });

  it.each(byClass("read").filter((entry) => mcpRead.includes(entry.name)).map((entry) => [entry.name, entry.arguments] as const))(
    "knows every argument of read-class tool %s and does not remove it",
    async (name, argumentNames) => {
      const args = Object.fromEntries(argumentNames.map((key) => [key, "x"]));
      const { gaps, result } = await callTool(sdkName(name), args);
      expect(gaps.filter((gap) => gap.kind === "unknown-tool" || gap.kind === "unknown-argument")).toEqual([]);
      expect(String(result.content)).not.toContain("removed");
    },
  );
});
