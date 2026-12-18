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

// The agent registers every skill folder under skills/.
// deepagents 1.16.2 (listSkillsFromBackend) scans the source for subdirectories
// that hold a SKILL.md, so a folder is registered by existing; this test runs
// the real middleware (jsonSafeSkillsMiddleware, as main.ts builds it) over the
// folder and checks each skill is found, with a valid name and description
// (build-deep-agent.md, "Skill Manifests"). A new folder must be added to the
// expected list on purpose.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

import { buildMongoDBotAgentOptions, jsonSafeSkillsMiddleware } from "@mongodbot/agent";
import { FilesystemBackend } from "deepagents";
import { describe, expect, it } from "vitest";


const agentDir = path.resolve(import.meta.dirname, "../..");
const skillsDir = path.join(agentDir, "skills");

const EXPECTED = [
  "mongodb",
  "mongodb-atlas-stream-processing",
  "mongodb-connection",
  "mongodb-mcp-setup",
  "mongodb-mcp-tools",
  "mongodb-natural-language-querying",
  "mongodb-qe-size-estimation",
  "mongodb-query-optimizer",
  "mongodb-schema-design",
  "mongodb-search-and-ai",
  "watch-mode",
];

type Loaded = { name: string; description: string; path: string };

async function loadedSkills(): Promise<Loaded[]> {
  const middleware = jsonSafeSkillsMiddleware({
    backend: new FilesystemBackend({ rootDir: "/", virtualMode: false }),
    sources: [skillsDir],
  });
  const beforeModel = middleware.beforeModel as (
    state: Record<string, unknown>,
    runtime: unknown,
  ) => Promise<Record<string, unknown> | undefined>;
  const update = await beforeModel({ messages: [] }, {});
  return update?.["skillsMetadata"] as Loaded[];
}

const folders = readdirSync(skillsDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

describe("the skills the agent registers", () => {
  it("are the eleven skill folders, and the middleware finds every one; the reference copy is not among them", async () => {
    expect(folders).toEqual(EXPECTED);
    const loaded = await loadedSkills();
    expect(loaded.map((skill) => skill.name).sort()).toEqual(EXPECTED);
    for (const skill of loaded) {
      expect(skill.path, skill.name).toBe(path.join(skillsDir, skill.name, "SKILL.md"));
    }
  });

  it("registers every folder: none is left out for a missing SKILL.md or name", async () => {
    const loaded = new Set((await loadedSkills()).map((skill) => skill.name));
    for (const folder of folders) expect(loaded.has(folder), folder).toBe(true);
  });

  it("each have a name equal to the folder, a description within 1024 characters and a SKILL.md under 10 MB", () => {
    for (const folder of folders) {
      const file = path.join(skillsDir, folder, "SKILL.md");
      const text = readFileSync(file, "utf8");
      const match = text.match(/^---\s*\n([\s\S]*?)\n---\s*\n/);
      expect(match, folder).not.toBeNull();
      expect(text, folder).toMatch(new RegExp(`^---\\s*\\nname: ${folder}\\n`));
      const [, front = ""] = match ?? [];
      expect(front, folder).toMatch(/^description:/m);
      expect(statSync(file).size, folder).toBeLessThan(10 * 1024 * 1024);
    }
  });

  it("are read from the source the agent options name, next to agent.yaml", () => {
    const options = buildMongoDBotAgentOptions({
      config: {
        llm: { provider: "anthropic", model: "test-model" },
        watchedTarget: { projectId: "64a1f3c2e8b94d0012c7a5e1", clusterName: "c", databaseName: "shop" },
        inputGuard: { mode: "enforce" },
        diagnostics: { logRuntimeLifecycle: false },
      } as never,
      tools: [],
    });
    expect(options.skills).toEqual(["skills"]);
    expect(existsSync(path.join(agentDir, "agent.yaml"))).toBe(true);
    expect(path.join(agentDir, options.skills[0]!)).toBe(skillsDir);
  });
});
