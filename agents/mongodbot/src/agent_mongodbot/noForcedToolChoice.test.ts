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

import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// The Anthropic provider rejects forced tool choice, so no source
// or manifest may configure it. withStructuredOutput is included because the
// function-calling method forces a tool choice.
const FORCED_TOOL_CHOICE = /tool_choice|toolChoice|withStructuredOutput/;

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const SCANNED_DIRS = ["agents/mongodbot", "packages/mongodbot-agent"];
const SKIPPED_DIRS = new Set(["node_modules", "dist", ".agentengine"]);

function scannedFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return SKIPPED_DIRS.has(entry.name) ? [] : scannedFiles(path);
    }
    const isSource = /\.(ts|js|yaml|json)$/.test(entry.name);
    const isTest = /\.test\.ts$/.test(entry.name);
    const isGenerated = /main\.bundle\.js/.test(entry.name);
    const isLock = entry.name === "package-lock.json";
    return isSource && !isTest && !isGenerated && !isLock ? [path] : [];
  });
}

describe("no forced tool choice", () => {
  const files = SCANNED_DIRS.flatMap((dir) => scannedFiles(join(repoRoot, dir)));
  const names = files.map((file) => relative(repoRoot, file));

  it("scans the agent entrypoint, options builder and both manifests", () => {
    expect(names).toEqual(
      expect.arrayContaining([
        "agents/mongodbot/src/agent_mongodbot/main.ts",
        "agents/mongodbot/src/agent_mongodbot/config.ts",
        "agents/mongodbot/agent.yaml",
        "agents/mongodbot/agent.canary.yaml",
        "packages/mongodbot-agent/src/agentOptions.ts",
      ]),
    );
  });

  it("detects forced tool choice in the spellings providers use", () => {
    for (const forced of [
      "tool_choice: { type: 'tool', name: 'x' }",
      "model.bindTools(tools, { toolChoice: 'any' })",
      "model.withStructuredOutput(schema)",
    ]) {
      expect(FORCED_TOOL_CHOICE.test(forced)).toBe(true);
    }
  });

  it("configures no forced tool choice anywhere", () => {
    const offenders = files
      .filter((file) => FORCED_TOOL_CHOICE.test(readFileSync(file, "utf8")))
      .map((file) => relative(repoRoot, file));

    expect(offenders).toEqual([]);
  });
});
