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

// Agent Engine SDK 0.11.16, runtime.d.ts (App.tool options): `onUnknownOutcome` is what a retry does when the platform
// lost the runner while the tool was running in a durable workflow. "rerun" is at-least-once and is declared only for a
// tool that is safe to run twice; "fail" refuses the retry, so the tool never runs twice.

import { describe, expect, it } from "vitest";

import { registerDocsAndWebTools } from "./docsAndWeb.js";
import { registerFactSheetTool } from "./factSheet.js";
import { registerFindingsTools } from "./findingsTools.js";
import { registerIncidentFileTool } from "./incidentFile.js";
import { registerMemoryTools } from "./memoryTools.js";
import { registerPingRecordTools } from "./pingRecordTools.js";
import { registerPreferenceTool } from "./preferenceTools.js";
import { registerWriteProposalTool } from "./writeProposal.js";

function recordingApp() {
  const outcomes = new Map<string, unknown>();
  const app = {
    agentConfig: { features: { memory: true } },
    memory: {},
    tool(options?: { name?: string; onUnknownOutcome?: unknown }) {
      outcomes.set(String(options?.name), options?.onUnknownOutcome);
      return <F>(fn: F): F => fn;
    },
  };
  return { app, outcomes };
}

describe("onUnknownOutcome on every local tool", () => {
  const { app, outcomes } = recordingApp();
  registerFindingsTools(app);
  registerFactSheetTool(app);
  registerIncidentFileTool(app, { currentPayload: () => undefined });
  registerPingRecordTools(app);
  registerMemoryTools(app as never);
  registerPreferenceTool(app as never);
  registerWriteProposalTool(app, { target: undefined, scratchDatabases: [] });
  registerDocsAndWebTools(app);

  it("fails propose_write, which inserts a proposal and an audit row that a rerun would duplicate", () => {
    expect(outcomes.get("propose_write")).toBe("fail");
  });

  it("fails web_search, which spends Monid credit that a rerun would spend again", () => {
    expect(outcomes.get("web_search")).toBe("fail");
  });

  it("reruns every tool that is a read or an idempotent write of MongoDBot's own record", () => {
    for (const name of [
      "deployment_facts",
      "what_changed",
      "incident_file",
      "list_findings",
      "acknowledge_finding",
      "snooze_finding",
      "list_ping_record",
      "forget_ping_record",
      "recall_memory",
      "recall_episodes",
      "recently_told",
      "remember_preference",
      "recall_preferences",
      "forget_preference",
      "mongodb_docs_fetch",
    ]) {
      expect(outcomes.get(name), name).toBe("rerun");
    }
  });

  it("leaves no local tool on the platform default", () => {
    expect(outcomes.size).toBe(17);
    for (const [name, outcome] of outcomes) expect(["rerun", "fail"], name).toContain(outcome);
  });
});
