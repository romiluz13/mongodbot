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

// Adapted from mongodb/agents at 9a5ed12:
// packages/atlas-explorer-agent/src/agentOptions.test.ts and agentPolicy.test.ts

import { describe, expect, it } from "vitest";

import {
  HELPER_MIDDLEWARE_NAMES,
  MAIN_MIDDLEWARE_NAMES,
  MONGODBOT_SYSTEM_PROMPT,
  RESULT_CONTRACT_PROMPT,
  buildMongoDBotAgentOptions,
  type CoverageGap,
  type MongoDBotConfig,
} from "./index.js";

const PROJECT = "64a1f3c2e8b94d0012c7a5e1";

const unconfigured: MongoDBotConfig = {
  llm: { provider: "anthropic", model: "test-model" },
  watchedTarget: { projectId: "", clusterName: "", databaseName: "" },
  inputGuard: { mode: "enforce" },
  diagnostics: { logRuntimeLifecycle: false },
};

const configured: MongoDBotConfig = {
  ...unconfigured,
  watchedTarget: {
    projectId: PROJECT,
    clusterName: "watched-cluster",
    databaseName: "shop",
  },
};

const discovered = [
  { name: "mongodb__find" },
  { name: "mongodb__aggregate" },
  { name: "mongodb__aggregate_db" },
  { name: "mongodb__drop_collection" },
  { name: "mongodb__atlas_connect_cluster" },
  { name: "mongodb__atlas_create_db_user" },
  { name: "mongodb__atlas_list_db_users" },
  { name: "mongodb__atlas_list_orgs" },
  { name: "mongodb__atlas_list_projects" },
  { name: "mongodb__atlas_get_regions" },
  { name: "mongodb__remote_atlas_connect" },
  { name: "mongodb__collection_schema" },
  { name: "search_knowledge" },
  { name: "mongodb__future_mutating_operation" },
  { name: "list_knowledge_sources" },
];

const names = (items: readonly { name: string }[]) =>
  items.map((item) => item.name);

describe("buildMongoDBotAgentOptions", () => {
  it("keeps only the knowledge tools while no watched target is configured", () => {
    const options = buildMongoDBotAgentOptions({
      config: unconfigured,
      tools: discovered,
    });

    expect(names(options.tools)).toEqual([
      "search_knowledge",
      "list_knowledge_sources",
    ]);
  });

  it("keeps the registry's tools, in discovery order, once a target is configured", () => {
    const options = buildMongoDBotAgentOptions({
      config: configured,
      tools: discovered,
    });

    expect(names(options.tools)).toEqual([
      "mongodb__find",
      "mongodb__aggregate",
      "mongodb__aggregate_db",
      "mongodb__atlas_list_db_users",
      "mongodb__atlas_list_orgs",
      "mongodb__atlas_list_projects",
      "mongodb__atlas_get_regions",
      "mongodb__remote_atlas_connect",
      "mongodb__collection_schema",
      "search_knowledge",
      "list_knowledge_sources",
    ]);
  });

  it("drops the write-class and removed tools", () => {
    const options = buildMongoDBotAgentOptions({
      config: configured,
      tools: discovered,
    });

    for (const removed of [
      "mongodb__atlas_connect_cluster",
      "mongodb__drop_collection",
      "mongodb__atlas_create_db_user",
    ]) {
      expect(names(options.tools)).not.toContain(removed);
    }
  });

  it("records every unknown MCP tool as a coverage gap instead of exposing it", () => {
    const gaps: CoverageGap[] = [];
    buildMongoDBotAgentOptions({
      config: configured,
      tools: discovered,
      onCoverageGap: (gap) => gaps.push(gap),
    });

    expect(gaps).toContainEqual({
      kind: "unknown-tool",
      tool: "mongodb__future_mutating_operation",
      detail: expect.stringContaining("not in the operation registry"),
    });
    // A write-class tool is not exposed either, but it is a known one: the
    // model proposes it with propose_write, so it is no coverage gap.
    expect(gaps.map((gap) => gap.tool)).not.toContain("mongodb__drop_collection");
    // Nor is the tool the remote server no longer lists.
    expect(gaps.map((gap) => gap.tool)).not.toContain("mongodb__atlas_connect_cluster");
  });

  it("refuses a half-configured watched target", () => {
    expect(() =>
      buildMongoDBotAgentOptions({
        config: {
          ...unconfigured,
          watchedTarget: {
            projectId: PROJECT,
            clusterName: "",
            databaseName: "shop",
          },
        },
        tools: discovered,
      }),
    ).toThrow(/watchedTarget/);
  });

  it("declares one general-purpose subagent with the same tools and the same guards, and a refusal marker of its own", () => {
    const options = buildMongoDBotAgentOptions({
      config: configured,
      tools: discovered,
    });

    expect(options.subagents).toHaveLength(1);
    const [helper] = options.subagents;
    expect(Object.keys(helper)).toEqual([
      "name",
      "description",
      "systemPrompt",
      "skills",
      "tools",
      "middleware",
    ]);
    expect(helper).toMatchObject({
      name: "general-purpose",
      description: expect.stringMatching(/read-only/i),
      systemPrompt: expect.stringContaining(MONGODBOT_SYSTEM_PROMPT),
      skills: ["skills"],
      tools: options.tools,
    });
    // The helper carries what the main agent carries, except the result
    // shaper (its report is for the parent, not a result) and with the
    // refusal marker added: its refusal must reach the parent marked. The
    // chain is written out once, in `HELPER_MIDDLEWARE_NAMES`, so a reorder
    // or an insertion anywhere fails here, not only at the ends.
    expect(helper.middleware.map((item) => item.name)).toEqual([
      ...HELPER_MIDDLEWARE_NAMES,
    ]);
  });

  it("shares every guard instance with the helper, in the same order, except the refusal marker in place of the result shaper", () => {
    const options = buildMongoDBotAgentOptions({
      config: configured,
      tools: discovered,
    });

    // Both chains are pinned in order
    // against the names written out once in agentOptions.ts, and the helper
    // carries the main agent's own middleware instances, so a helper built
    // with differently configured guards fails here.
    expect(options.middleware.map((item) => item.name)).toEqual([
      ...MAIN_MIDDLEWARE_NAMES,
    ]);
    const helper = options.subagents[0]!.middleware;
    expect(helper.map((item) => item.name)).toEqual([...HELPER_MIDDLEWARE_NAMES]);

    const shared = (chain: readonly { name: string }[]) =>
      chain.filter((item) => !["deploymentFacts", "boundedResult", "modelRefusal", "runLimit"].includes(item.name));
    const mainShared = shared(options.middleware);
    const helperShared = shared(helper);
    expect(helperShared).toHaveLength(mainShared.length);
    helperShared.forEach((entry, index) => {
      expect(entry).toBe(mainShared[index]);
    });
    expect(helper.map((item) => item.name)).not.toContain("deploymentFacts");
    expect(helper.find((item) => item.name === "modelRefusal")).toBeDefined();
    expect(options.middleware.find((item) => item.name === "boundedResult")).toBeDefined();
  });

  it("loads skills from the agent directory, on the main agent and on the subagent", () => {
    const options = buildMongoDBotAgentOptions({
      config: configured,
      tools: discovered,
    });

    expect(options.skills).toEqual(["skills"]);
    expect(options.subagents[0]!.skills).toEqual(["skills"]);
  });

  it("describes the watched scope to the main agent and to the helper", () => {
    const options = buildMongoDBotAgentOptions({
      config: configured,
      tools: discovered,
    });

    for (const prompt of [options.systemPrompt, options.subagents[0]!.systemPrompt]) {
      expect(prompt).toContain("## Scope");
      expect(prompt).toContain(PROJECT);
      expect(prompt).toContain("watched-cluster");
    }
  });

  it("records and wraps tool results on the main agent and on the subagent", () => {
    const options = buildMongoDBotAgentOptions({
      config: configured,
      tools: discovered,
    });

    const chain = (middleware: { name: string }[]) =>
      middleware.map((item) => item.name);
    expect(chain(options.middleware)).toContain("evidenceLedger");
    expect(chain(options.subagents[0]!.middleware)).toContain("evidenceLedger");
    expect(
      options.subagents[0]!.middleware.filter(
        (item) => item.name === "evidenceLedger",
      ),
    ).toEqual(
      options.middleware.filter((item) => item.name === "evidenceLedger"),
    );
  });

  it("shapes the final result on the main agent only, not on the helper's report", () => {
    const options = buildMongoDBotAgentOptions({
      config: configured,
      tools: discovered,
    });

    expect(options.middleware.map((item) => item.name)).toContain("boundedResult");
    expect(
      options.subagents[0]!.middleware.map((item) => item.name),
    ).not.toContain("boundedResult");
  });

  it("puts the ledger and the result shaper outside the secret redactor, so they see redacted text", () => {
    const names = buildMongoDBotAgentOptions({
      config: configured,
      tools: discovered,
    }).middleware.map((item) => item.name);

    expect(names.indexOf("evidenceLedger")).toBeLessThan(names.indexOf("redactSecrets"));
    expect(names.indexOf("boundedResult")).toBeLessThan(names.indexOf("redactSecrets"));
  });

  it("recovers a thrown tool error last on the main agent and on the subagent, as Explorer does", () => {
    const options = buildMongoDBotAgentOptions({
      config: configured,
      tools: discovered,
    });

    for (const middleware of [options.middleware, options.subagents[0]!.middleware]) {
      const chain = middleware.map((item) => item.name);
      expect(middleware.filter((item) => item.wrapToolCall !== undefined).at(-1)?.name).toBe("recoverToolErrors");
      expect(chain.filter((name) => name === "recoverToolErrors")).toHaveLength(1);
    }
  });

  it("tells the main agent to end with the result JSON and the helper not to", () => {
    const options = buildMongoDBotAgentOptions({
      config: configured,
      tools: discovered,
    });

    expect(options.systemPrompt).toContain(MONGODBOT_SYSTEM_PROMPT);
    expect(options.systemPrompt).toContain(RESULT_CONTRACT_PROMPT);
    expect(RESULT_CONTRACT_PROMPT).toMatch(/evidence-id/);
    expect(RESULT_CONTRACT_PROMPT).toMatch(/MEASURED.*DOCUMENTED.*INFERRED.*OPERATOR-PROVIDED/s);
    expect(options.subagents[0]!.systemPrompt).not.toContain(RESULT_CONTRACT_PROMPT);
    expect(options.subagents[0]!.systemPrompt).toContain(
      "The main agent alone writes the result JSON",
    );
  });

  it("returns no tools when none were discovered", () => {
    expect(
      buildMongoDBotAgentOptions({ config: configured, tools: [] }).tools,
    ).toEqual([]);
  });
});
