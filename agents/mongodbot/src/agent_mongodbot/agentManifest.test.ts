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

/**
 * Adapted from mongodb/agents at 9a5ed12:
 * agents/atlas-explorer/src/agent_atlas_explorer/agentManifest.test.ts and the
 * checks in packages/testing/src/agentManifest.ts and providerManifest.ts.
 * The shared @repo/testing package is private, so the same checks are written
 * here against parsed YAML, with expected values as literals.
 */

import { existsSync, readFileSync } from "node:fs";
import { findPackageJSON } from "node:module";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { makeMcpSdkToolName } from "@mongodb-js/agent-engine-runner-shared";
import { READ_ONLY_MCP_TOOLS } from "@mongodbot/agent";

import { readMongoDBotConfig } from "./config.js";

const agentDir = new URL("../../", import.meta.url);
const rootDir = new URL("../../../../", import.meta.url);

function readManifest(dir: URL, file: string): Record<string, any> {
  return parse(readFileSync(new URL(file, dir), "utf8"));
}

const manifest = readManifest(agentDir, "agent.yaml");
const manifestText = readFileSync(new URL("agent.yaml", agentDir), "utf8");
const canaryText = readFileSync(new URL("agent.canary.yaml", agentDir), "utf8");

describe("agent.yaml identity and features", () => {
  it("names the app, entrypoint, framework and language", () => {
    expect(manifest.name).toBe("mongodbot");
    expect(manifest.entrypoint).toBe("agent_mongodbot.main:app");
    expect(manifest.framework).toBe("langgraph");
    expect(manifest.language).toBe("typescript");
  });

  // Long-term memory is on.
  // The guardrails flag is on too. durable_workflow needs jsonSafeSkills.ts:
  // deepagents' `module: undefined` in skillsMetadata otherwise fails every turn.
  it("is a deep agent with memory, guardrails and durable workflow on", () => {
    expect(manifest.features).toEqual({
      memory: true,
      deep_agent: true,
      durable_workflow: true,
      guardrails: true,
    });
  });

  // Agent contract reference: description up to 500 characters; agent_card summary and
  // capabilities are shown in the UI. They describe this version: a proactive watch, read-only
  // diagnosis, writes only after the owner's approval, and a chat page.
  it("describes itself for the Agent Engine UI as the current agent, with no Telegram and no read-only claim", () => {
    expect(manifest.description).toBe(
      "A proactive MongoDB assistant. It watches one Atlas project (alerts, health, slow queries, security posture), diagnoses what it finds with read-only tools and the MongoDB docs, reports in a chat page, and proposes changes that run only after its owner approves each one.",
    );
    expect(manifest.description.length).toBeLessThanOrEqual(500);
    expect(manifest.agent_card).toEqual({
      summary: "Watches one Atlas project, explains what it finds, and proposes changes its owner approves.",
      capabilities: [
        "Proactive Atlas watch",
        "Read-only diagnosis with MongoDB docs and web search",
        "Approval-gated writes",
        "Chat page",
      ],
    });
    const shown = JSON.stringify([manifest.description, manifest.agent_card]);
    expect(shown).not.toMatch(/telegram/i);
    expect(shown).not.toMatch(/read-only\.|, read-only"/);
  });
});

// The manifest uses the `sandboxes` shape, one network
// policy per sandbox and named secrets. The `secrets` and `tools` selectors are
// inert at runtime as observed on 2026-11-23 (only the network policy was
// enforced; the public docs do not say), so these
// assertions record the declared shape, not enforced isolation.
describe("agent.yaml sandboxes: network policy and named secrets", () => {
  it("drops the legacy top-level network and required_secrets blocks", () => {
    expect(manifest.network).toBeUndefined();
    expect(manifest.required_secrets).toBeUndefined();
    expect(manifestText).not.toContain("\nrequired_secrets:");
  });

  // The docs reader and the web search are local tools, which run in the agent
  // sandbox's process (agent contract reference), so its list carries their two
  // hosts and nothing broader.
  it("allows exactly Atlas, the MCP server, the docs site and Monid from the agent sandbox, allow_list", () => {
    expect(manifest.sandboxes.agent.network).toEqual({
      egress_mode: "allow_list",
      egress: [
        { fqdn: "cloud.mongodb.com", ports: [443] },
        { fqdn: "mcp.mongodb.com", ports: [443] },
        { fqdn: "www.mongodb.com", ports: [443] },
        { fqdn: "api.monid.ai", ports: [443] },
        { fqdn: "generativelanguage.googleapis.com", ports: [443] },
      ],
    });
  });

  it("allows Atlas, MCP, Anthropic and the knowledge base from the tool sandbox, allow_list", () => {
    expect(manifest.sandboxes.tool.network).toEqual({
      egress_mode: "allow_list",
      egress: [
        { fqdn: "cloud.mongodb.com", ports: [443] },
        { fqdn: "mcp.mongodb.com", ports: [443] },
        { fqdn: "api.anthropic.com", ports: [443] },
        { fqdn: "knowledge.mongodb.com", ports: [443] },
        { fqdn: "generativelanguage.googleapis.com", ports: [443] },
      ],
    });
  });

  // The model key is read by the agent runtime and by the tool sandbox's
  // invoke_llm; the Atlas credentials by the agent runtime and the MCP tools.
  // MONGODB_DATABASE names the findings database for the agent-sandbox findings
  // tools; the agent contract offers no plain env field,
  // so it is declared as a secret. The tool sandbox does not need it.
  it("gives each sandbox the model keys and the Atlas MCP credentials by name", () => {
    const expected = [
      "ANTHROPIC_API_KEY",
      "ATLAS_MCP_CLIENT_ID",
      "ATLAS_MCP_CLIENT_SECRET",
      "GEMINI_API_KEY",
      "MONGODBOT_MODEL",
      "MONGODBOT_BACKUP_MODEL",
    ];
    expect(manifest.sandboxes.agent.secrets).toEqual([
      ...expected,
      "MONGODB_DATABASE",
      "MONID_API_KEY",
      ...INSTALL_CONFIG,
    ]);
    expect(manifest.sandboxes.tool.secrets).toEqual(expected);
  });

  // config.ts reads these (a deployed agent receives only secret env vars). They name no
  // deployment: the values are set per install with `agentengine secret set`.
  const INSTALL_CONFIG = [
    "MONGODBOT_PROJECT_ID",
    "MONGODBOT_CLUSTER_NAME",
    "MONGODBOT_DATABASE_NAME",
    "MONGODBOT_OWNER_NAME",
    "MONGODBOT_TIME_ZONE",
    "MONGODBOT_TIME_ZONE_LABEL",
  ];

  // The tool sandbox's invoke_llm builds the model too, so it takes the two names that choose it and no other.
  const MODEL_CONFIG = ["MONGODBOT_MODEL", "MONGODBOT_BACKUP_MODEL"];

  it("gives the agent sandbox every environment name config.ts reads, and the tool sandbox only the model's", () => {
    const read = readFileSync(new URL("config.ts", import.meta.url), "utf8").match(/MONGODBOT_[A-Z_]+/g) ?? [];
    expect([...new Set(read)].sort()).toEqual([...INSTALL_CONFIG, ...MODEL_CONFIG].sort());
    for (const name of MODEL_CONFIG) expect(manifest.sandboxes.agent.secrets).toContain(name);
    for (const name of INSTALL_CONFIG) {
      expect(manifest.sandboxes.agent.secrets).toContain(name);
      expect(manifest.sandboxes.tool.secrets).not.toContain(name);
    }
  });

  // MCP tools are prefixed `mongodb__`; the docs allow a glob selector here
  // (agent.yaml reference: `tools: [search, internal_*]`).
  it("lists the knowledge tools, the MCP tools and invoke_llm in the tool sandbox", () => {
    expect(manifest.sandboxes.tool.tools).toEqual([
      "invoke_llm",
      "search_knowledge",
      "list_knowledge_sources",
      "mongodb__*",
    ]);
  });

  it("names no secret with a wildcard and declares no other provider key or write switch", () => {
    for (const secret of [
      ...manifest.sandboxes.agent.secrets,
      ...manifest.sandboxes.tool.secrets,
    ]) {
      expect(secret).not.toContain("*");
    }
    for (const forbidden of [
      "OPENAI_API_KEY",
      "ALLOW_WRITE_OPERATIONS",
      "ATLAS_ORG_ID",
      "ATLAS_PUBLIC_API_KEY",
      "ATLAS_PRIVATE_API_KEY",
      "GROUP_DATA_ACCESS_READ_WRITE",
    ]) {
      expect(manifestText).not.toContain(forbidden);
    }
  });
});

// The idle TTLs match the chat's 30 idle minutes.
// Ranges from the schema: replicas 1-512, *_idle_ttl_seconds 1-86400.
describe("agent.yaml scaling", () => {
  it("runs two replicas with 1800s agent and tool idle TTLs", () => {
    expect(manifest.scaling).toEqual({
      replicas: 2,
      agent_idle_ttl_seconds: 1800,
      tool_idle_ttl_seconds: 1800,
    });
  });
});

describe("agent.yaml Managed MCP block", () => {
  it("is the Atlas Explorer mongodb server plus the catalogue's read-class allowed_tools", () => {
    expect(manifest.mcp).toEqual({
      servers: {
        mongodb: {
          transport: "streamable_http",
          url: "https://mcp.mongodb.com",
          auth: {
            type: "client_credentials",
            token_url: "https://cloud.mongodb.com/api/oauth/token",
            client_id_env: "ATLAS_MCP_CLIENT_ID",
            client_secret_env: "ATLAS_MCP_CLIENT_SECRET",
          },
          allowed_tools: [
            "aggregate",
            "aggregate-db",
            "atlas-get-performance-advisor",
            "atlas-get-regions",
            "atlas-inspect-access-list",
            "atlas-inspect-cluster",
            "atlas-list-alerts",
            "atlas-list-clusters",
            "atlas-list-db-users",
            "atlas-list-orgs",
            "atlas-list-projects",
            "atlas-streams-discover",
            "collection-indexes",
            "collection-schema",
            "collection-storage-size",
            "count",
            "db-stats",
            "explain",
            "find",
            "list-collections",
            "list-databases",
            "remote-atlas-connect",
          ],
          timeout_seconds: 30,
        },
      },
    });
  });

  // The platform list holds server names and the registry holds the names the
  // SDK gives them, so the SDK's own naming function joins the two.
  it("allows on the platform exactly the MCP tools the registry admits", () => {
    const allowed = manifest.mcp.servers.mongodb.allowed_tools.map(
      (name: string) => makeMcpSdkToolName("mongodb", name),
    );
    const registry = [...READ_ONLY_MCP_TOOLS].filter((name) =>
      name.startsWith("mongodb__"),
    );
    expect(allowed.sort()).toEqual(registry.sort());
  });
});

describe("config.ts agrees with agent.yaml", () => {
  // The shipped default, not this machine's environment: with only a Gemini key in the environment the agent starts on
  // gemini-4-hydrogen (config.test.ts), so the comparison is against an installation that names no model and holds no key.
  it("uses Anthropic claude-haiku-5-5 with room to think and answer", () => {
    expect(readMongoDBotConfig({}).llm).toEqual({
      provider: "anthropic",
      model: "claude-haiku-5-5",
      maxTokens: 64000,
    });
  });
});

describe("agent.canary.yaml", () => {
  // With memory on in agent.yaml, the canary swap (deploy runbook 4.7) must
  // still deploy the same agent, so the two files stay identical.
  it("is the same file as agent.yaml while memory is on in both", () => {
    expect(canaryText).toBe(manifestText);
  });
});

describe("root manifests", () => {
  it("registers the mongodbot workspace at agents/mongodbot", () => {
    const root = readManifest(rootDir, "agent.yaml");
    expect(root.agents).toEqual([
      { name: "mongodbot", path: "agents/mongodbot" },
    ]);
    expect(existsSync(new URL("agents/mongodbot/agent.yaml", rootDir))).toBe(
      true,
    );
  });

  // Extraction names its key secret explicitly (the platform's
  // project-config memory schema, `api_key_secret`), so key lookup order cannot change what extraction uses.
  it("uses Anthropic for memory extraction", () => {
    const project = readManifest(rootDir, "project-config.yaml");
    expect(project.memory.extraction_llm.provider).toBe("anthropic");
    expect(project.memory.extraction_llm.model).toBe("claude-haiku-5-5");
    expect(project.memory.extraction_llm.api_key_secret).toBe("ANTHROPIC_API_KEY");
  });

  // One model key is enough: with only a Gemini key, the three values the configuration page gives replace the shipped
  // block. The key they name must be the one env.sample carries, or that path dies at extraction.
  it("documents a Gemini extraction block whose key env.sample carries", () => {
    const page = readFileSync(new URL("docs/configuration.md", rootDir), "utf8");
    const section = page.slice(page.indexOf("## Memory extraction on Gemini"));
    const block = section.slice(0, section.indexOf("```", section.indexOf("```") + 3));
    expect(block).toMatch(/provider: gemini/);
    expect(block).toMatch(/model: gemini-/);
    expect(block).toMatch(/api_key_secret: GEMINI_API_KEY/);
    expect(readFileSync(new URL("agents/mongodbot/env.sample", rootDir), "utf8")).toMatch(/^GEMINI_API_KEY=/m);
  });

  // The memory server's extraction output was cut off at its 2000-token cap in 27 of 27 failures at 20 messages a snapshot.
  it("hands each memory extraction a snapshot of at most 10 messages", () => {
    const project = readManifest(rootDir, "project-config.yaml");
    expect(project.memory.background_extraction.snapshot.max_messages).toBe(10);
  });

  // Taxonomic memory is shared by every user of the project (add-features/memory-types), so what scheduled runs read
  // off the cluster would reach the owner's recall; procedural extraction kept failing. project-config.yaml says more.
  it("extracts only the semantic and episodic memory types in the background", () => {
    const project = readManifest(rootDir, "project-config.yaml");
    expect(project.memory.extraction.enabled).toEqual(["semantic", "episodic"]);
  });
});

describe("a dependency release is taken only once it is a day old", () => {
  it("sets pnpm's minimumReleaseAge to 1440 minutes, which pnpm then holds strictly", () => {
    expect(parse(readFileSync(new URL("pnpm-workspace.yaml", rootDir), "utf8")).minimumReleaseAge).toBe(1440);
  });
});

// The deployed image installs with npm from this package.json and
// re-resolves anything unpinned, so deepagents (whose version the guards are
// tested on) and the versions pnpm-workspace.yaml pins are pinned here too. The
// tests below name no version: the weekly update job moves the pins, and these
// check that they stay exact and agree. npm's `overrides`
// (docs.npmjs.com/cli/v11/configuring-npm/package-json#overrides):
// a direct dependency's override must share its exact spec, a transitive one
// nests under its parent, and `.` overrides the parent itself.
describe("package.json pins for the deployed image", () => {
  const pkg = JSON.parse(readFileSync(new URL("package.json", agentDir), "utf8"));
  const workspace = readFileSync(new URL("pnpm-workspace.yaml", rootDir), "utf8");
  const exact = /^\d+\.\d+\.\d+$/;

  // `{ deepagents: { ".": v, langsmith: w } }` reads as deepagents and deepagents>langsmith, pnpm's key for it.
  function flatOverrides(overrides: Record<string, string | Record<string, string>>) {
    const flat: Record<string, string> = {};
    for (const [name, value] of Object.entries(overrides)) {
      if (typeof value === "string") {
        flat[name] = value;
        continue;
      }
      for (const [child, version] of Object.entries(value)) flat[child === "." ? name : `${name}>${child}`] = version;
    }
    return flat;
  }

  it("depends on deepagents exactly, at the version it overrides to", () => {
    expect(pkg.dependencies.deepagents).toMatch(exact);
    expect(flatOverrides(pkg.overrides).deepagents).toBe(pkg.dependencies.deepagents);
  });

  it("overrides what the guards rely on with exact versions, as npm documents", () => {
    const flat = flatOverrides(pkg.overrides);
    for (const name of [
      "@langchain/core",
      "@langchain/langgraph",
      "langchain",
      "deepagents",
      "@langchain/anthropic",
      "zod",
      "@mongodb-js/mcp-tools-assistant",
    ]) {
      expect(flat[name], `${name} is not overridden`).toBeDefined();
    }
    for (const [name, version] of Object.entries(flat)) {
      expect(version, `${name} override`).toMatch(exact);
      if (pkg.dependencies[name] !== undefined) {
        expect(pkg.dependencies[name], `${name} dependency and override`).toBe(version);
      }
    }
  });

  it("mirrors the pnpm overrides in pnpm-workspace.yaml, both ways", () => {
    const pnpm: Record<string, string> = parse(workspace).overrides;
    // The agent's own package is linked by pnpm and given a file: path for npm, so it has no version to agree on.
    const linked = Object.keys(pnpm).filter((name) => pnpm[name].startsWith("workspace:"));
    expect(linked).toEqual(["@mongodbot/agent"]);
    const versioned = Object.fromEntries(Object.entries(pnpm).filter(([name]) => !linked.includes(name)));
    expect(versioned).toEqual(flatOverrides(pkg.overrides));
  });
});

describe("Node floor", () => {
  const sdk = findPackageJSON("@mongodb-js/agent-engine-sdk-langgraph", import.meta.url) as string;
  const sdkFloor: string = JSON.parse(readFileSync(sdk, "utf8")).engines.node;
  const floorOf = (range: string) => (/^>=(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(range) as RegExpExecArray).slice(1).map((part) => Number(part ?? 0));
  const atLeast = (version: number[], floor: number[]) => {
    const differs = version.findIndex((part, index) => part !== floor[index]);
    return differs < 0 || version[differs] > floor[differs];
  };

  it("is no lower in any manifest than the pinned Agent Engine SDK requires", () => {
    for (const file of ["package.json", "agents/mongodbot/package.json", "packages/mongodbot-agent/package.json", "packages/mongodbot-local/package.json", "packages/mongodbot-trace/package.json"]) {
      const range: string = JSON.parse(readFileSync(new URL(file, rootDir), "utf8")).engines.node;
      expect(atLeast(floorOf(range), floorOf(sdkFloor)), `${file} says ${range}, the SDK needs ${sdkFloor}`).toBe(true);
    }
  });

  it("is met by the release .nvmrc names", () => {
    const named = readFileSync(new URL(".nvmrc", rootDir), "utf8").trim();
    expect(atLeast(floorOf(`>=${named}`), floorOf(sdkFloor)), `.nvmrc says ${named}, the SDK needs ${sdkFloor}`).toBe(true);
  });
});
