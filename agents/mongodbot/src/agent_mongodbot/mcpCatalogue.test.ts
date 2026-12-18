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

// The MCP tool catalogue, its classification rule and the
// agent.yaml allowed_tools derived from it. The expected hash below was computed
// outside the code under test (shasum -a 256 of the exact canonical JSON text).

import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import {
  allowedMcpTools,
  buildCatalogue,
  classifyTool,
  schemaHash,
  syncAllowedTools,
  type Catalogue,
  type LiveTool,
} from "../../scripts/mcpCatalogue.mjs";

const agentDir = new URL("../../", import.meta.url);
const catalogue: Catalogue = JSON.parse(
  readFileSync(new URL("mcp-tools.catalogue.json", agentDir), "utf8"),
);

const tool = (
  name: string,
  annotations?: LiveTool["annotations"],
): Pick<LiveTool, "name" | "annotations"> => ({ name, annotations });

describe("classifyTool", () => {
  it.each([
    ["a read-only, non-destructive tool", tool("list-databases", { readOnlyHint: true, destructiveHint: false }), "read"],
    ["a read-only tool with no destructive hint", tool("count", { readOnlyHint: true }), "read"],
    ["a connect tool the server marks read-only", tool("remote-atlas-connect", { readOnlyHint: true, destructiveHint: false }), "read"],
    ["a tool the server marks as not read-only", tool("create-index", { readOnlyHint: false, destructiveHint: false }), "write"],
    ["a destructive tool", tool("drop-index", { readOnlyHint: false, destructiveHint: true }), "write"],
    ["a tool with no annotations", tool("find"), "write"],
    ["a tool with empty annotations", tool("find", {}), "write"],
    ["a read-only hint that is not the boolean true", tool("find", { readOnlyHint: "true" }), "write"],
    ["a tool that is read-only and destructive at once", tool("find", { readOnlyHint: true, destructiveHint: true }), "write"],
    ["a mislabelled tool whose name starts with a write verb", tool("drop-index", { readOnlyHint: true, destructiveHint: false }), "write"],
    ["a mislabelled Atlas tool with a write verb inside the name", tool("atlas-create-project", { readOnlyHint: true }), "write"],
    ["a mislabelled tool with a write verb at the end", tool("atlas-streams-manage", { readOnlyHint: true }), "write"],
    ["a tool name that is not lowercase words", tool("Find_All", { readOnlyHint: true }), "write"],
  ])("classes %s as %s", (_label, input, expected) => {
    expect(classifyTool(input)).toBe(expected);
  });
});

describe("schemaHash", () => {
  it("is the sha256 of the key-sorted JSON text", () => {
    expect(schemaHash({ b: [2, { d: 4, c: 3 }], a: 1 })).toBe(
      "88c3cdf568e74603bc9ea42ed03f42ad6dcf46dbfbb56089d8a163f6b84a0c52",
    );
  });

  it("changes when the schema changes", () => {
    expect(schemaHash({ a: 1 })).not.toBe(schemaHash({ a: 2 }));
  });
});

describe("buildCatalogue", () => {
  const live = {
    url: "https://mcp.example",
    tools: [
      { name: "zeta", description: "last", inputSchema: { type: "object", properties: { b: {}, a: {} } }, annotations: { readOnlyHint: false } },
      { name: "alpha", description: "first", inputSchema: { type: "object", properties: { projectId: {} } }, annotations: { readOnlyHint: true, destructiveHint: false } },
    ],
  };

  it("lists tools by name with class, argument names, hash and counts", () => {
    const built = buildCatalogue(live, "2026-12-02");
    expect(built.source).toEqual({ kind: "live", server: "https://mcp.example", retrievedAt: "2026-12-02", verified: true });
    expect(built.counts).toEqual({ total: 2, read: 1, write: 1 });
    expect(built.tools.map((entry) => [entry.name, entry.class, entry.arguments])).toEqual([
      ["alpha", "read", ["projectId"]],
      ["zeta", "write", ["a", "b"]],
    ]);
    expect(built.tools[0]!.schemaHash).toBe(schemaHash(live.tools[1]!.inputSchema));
  });

  it("marks the knowledge tools the agent serves itself and keeps them out of the MCP allowlist", () => {
    const built = buildCatalogue(
      {
        url: "u",
        tools: [
          { name: "search-knowledge", annotations: { readOnlyHint: true } },
          { name: "find", annotations: { readOnlyHint: true } },
          { name: "drop-index", annotations: { readOnlyHint: false } },
        ],
      },
      "2026-12-02",
    );
    expect(built.tools.find((entry) => entry.name === "search-knowledge")?.servedNatively).toBe("search_knowledge");
    expect(built.tools.find((entry) => entry.name === "find")?.servedNatively).toBeUndefined();
    expect(allowedMcpTools(built)).toEqual(["find"]);
  });

  it("refuses a duplicate tool name", () => {
    expect(() => buildCatalogue({ url: "u", tools: [live.tools[0]!, live.tools[0]!] }, "2026-12-02")).toThrow(/duplicate/);
  });
});

describe("syncAllowedTools", () => {
  const yaml = [
    "mcp:",
    "    servers:",
    "        mongodb:",
    "            allowed_tools:",
    "                - old-one",
    "                - old-two",
    "            timeout_seconds: 30",
    "",
  ].join("\n");

  it("replaces only the allowed_tools items", () => {
    expect(syncAllowedTools(yaml, ["b-tool", "a-tool"])).toBe(
      [
        "mcp:",
        "    servers:",
        "        mongodb:",
        "            allowed_tools:",
        "                - a-tool",
        "                - b-tool",
        "            timeout_seconds: 30",
        "",
      ].join("\n"),
    );
  });

  it("refuses a manifest with no allowed_tools block", () => {
    expect(() => syncAllowedTools("name: x\n", ["a"])).toThrow(/allowed_tools/);
  });
});

describe("the checked-in catalogue", () => {
  it("records its source", () => {
    expect(catalogue.source.kind).toBe("live");
    expect(catalogue.source.server).toBe("https://mcp.mongodb.com");
    expect(catalogue.source.verified).toBe(true);
    expect(catalogue.source.retrievedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("holds every tool once with a hash, a class and a description", () => {
    const names = catalogue.tools.map((entry) => entry.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual([...names].sort());
    for (const entry of catalogue.tools) {
      expect(entry.schemaHash).toMatch(/^[0-9a-f]{64}$/);
      expect(["read", "write"]).toContain(entry.class);
      expect(entry.description.length).toBeGreaterThan(0);
    }
  });

  it("agrees with the classification rule on every entry", () => {
    for (const entry of catalogue.tools) {
      expect([entry.name, entry.class]).toEqual([entry.name, classifyTool(entry)]);
    }
  });

  it("counts match the entries", () => {
    const read = catalogue.tools.filter((entry) => entry.class === "read").length;
    expect(catalogue.counts).toEqual({
      total: catalogue.tools.length,
      read,
      write: catalogue.tools.length - read,
    });
  });
});

describe("agent.yaml allowed_tools come from the catalogue", () => {
  const readNames = allowedMcpTools(catalogue);

  it.each(["agent.yaml", "agent.canary.yaml"])("%s allows exactly the read-class tools the agent does not serve itself", (file) => {
    const manifest = parse(readFileSync(new URL(file, agentDir), "utf8"));
    expect([...manifest.mcp.servers.mongodb.allowed_tools].sort()).toEqual(readNames);
  });

  it.each(["agent.yaml", "agent.canary.yaml"])("%s needs no sync", (file) => {
    const text = readFileSync(new URL(file, agentDir), "utf8");
    expect(syncAllowedTools(text, readNames)).toBe(text);
  });

  it("allows no write-class tool", () => {
    const manifest = parse(readFileSync(new URL("agent.yaml", agentDir), "utf8"));
    const writes = new Set(catalogue.tools.filter((entry) => entry.class === "write").map((entry) => entry.name));
    expect(manifest.mcp.servers.mongodb.allowed_tools.filter((name: string) => writes.has(name))).toEqual([]);
  });
});
