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


// The config's ownerName and timeZone reach the prompt, the tool descriptions, the policy refusals and the stamps.

import { describe, expect, it } from "vitest";

import { buildMongoDBotAgentOptions, type MongoDBotConfig } from "./index.js";
import { registerFindingsTools } from "./findingsTools.js";
import { findOperationViolation } from "./operationPolicy.js";
import { resolveOwner } from "./owner.js";
import { registerWriteProposalTool } from "./writeProposal.js";

const dana = resolveOwner({ ownerName: "Dana", timeZone: "Europe/Paris", timeZoneLabel: "Paris time" });

const config: MongoDBotConfig = {
  llm: { provider: "anthropic", model: "stub" },
  ownerName: "Dana",
  timeZone: "Europe/Paris",
  timeZoneLabel: "Paris time",
  watchedTarget: { projectId: "", clusterName: "", databaseName: "" },
  inputGuard: { mode: "enforce" },
  diagnostics: { logRuntimeLifecycle: false },
};

describe("ownerName and timeZone from the config", () => {
  it("name the owner and the zone in the main agent's and the helper's system prompt", () => {
    const { systemPrompt, subagents } = buildMongoDBotAgentOptions({ config, tools: [] });

    for (const prompt of [systemPrompt, subagents[0]!.systemPrompt]) {
      expect(prompt).toContain("for Dana and reports what it finds");
      expect(prompt).toContain("in the zone Europe/Paris, in the form YYYY-MM-DD HH:MM Paris time");
    }
  });

  it("name the owner in a tool description", () => {
    const descriptions: string[] = [];
    const app = {
      tool: (options?: { description?: string }) => {
        descriptions.push(options?.description ?? "");
        return <F>(fn: F): F => fn;
      },
    };

    registerFindingsTools(app, { owner: dana });
    registerWriteProposalTool(app, { target: undefined, scratchDatabases: [], owner: dana });

    expect(descriptions.filter((text) => text.includes("Use only when Dana asks."))).toHaveLength(2);
    expect(descriptions.join("\n")).toContain("for Dana to approve");
    expect(descriptions.join("\n")).not.toContain("the owner");
  });

  it("name the owner in a policy refusal", () => {
    const violation = findOperationViolation({
      target: undefined,
      toolCall: { name: "snooze_finding", args: { id: "x", days: 1 }, id: "1" },
      owner: dana,
    });

    expect(violation?.reason).toBe("snooze_finding: only Dana can acknowledge or snooze, from chat.");
  });
});
