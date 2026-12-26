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
// agents/atlas-explorer/src/agent_atlas_explorer/main.ts. The runtime
// diagnostics block is Explorer's; the write-operations switch
// is not: MongoDBot's only write path is propose_write, a record that the local
// runner runs after the owner approves it.

/** MongoDBot agent for Agent Engine. */

import "dotenv/config";

import { readFileSync } from "node:fs";
import path from "node:path";

import { emitStep, getCallAbortSignal, getCurrentExecutionId, getCurrentPayload, getCurrentUserId } from "@mongodb-js/agent-engine-runner-shared";
import {
  App,
  AgentEngineToolSandboxBackend,
  withCallInterruptSupport,
  type DeepAgentOptions,
} from "@mongodb-js/agent-engine-sdk-langgraph";
import {
  assembleDeepAgent,
  buildMongoDBotAgentOptions,
  createInputRedactor,
  finishesSession,
  prepareMongoDBotInput,
  registerDocsAndWebTools,
  registerFactSheetTool,
  registerFindingsTools,
  registerIncidentFileTool,
  registerClusterMetricsTool,
  registerLocalServerTool,
  registerMemoryTools,
  registerPingRecordTools,
  registerPreferenceTool,
  registerWriteProposalTool,
  resolveOwner,
  resolveWatchedTarget,
  startRuntimeDiagnostics,
  surfaceTokenMintFailures,
  withRequesterMetadata,
  withoutShellExecution,
} from "@mongodbot/agent";

import { mongodbotConfig } from "./config.js";
import { buildModel } from "./models.js";
import { registerKnowledgeTools } from "./knowledgeTools.js";

function log(level: "INFO" | "WARN" | "ERROR", msg: string): void {
  const t = new Date().toISOString().slice(11, 19);
  console.log(`${t} | ${level.padEnd(8)} | ${msg}`);
}

process.env.AGENTIC_AGENT_WORKDIR ||= process.cwd();

const owner = resolveOwner(mongodbotConfig);

export const app = new App({ appName: "mongodbot" });
surfaceTokenMintFailures(app);
registerKnowledgeTools(app);
if (registerMemoryTools(app, { owner })) {
  log("INFO", "Long-term memory is enabled: read-only recall tools registered");
}
registerFindingsTools(app, { owner });
registerFactSheetTool(app, { owner });
registerIncidentFileTool(app, { owner, currentPayload: getCurrentPayload });
registerPingRecordTools(app, { owner });
registerWriteProposalTool(app, {
  target: resolveWatchedTarget(mongodbotConfig.watchedTarget),
  scratchDatabases: mongodbotConfig.writeGate?.scratchDatabases ?? [],
  owner,
  currentPayload: getCurrentPayload,
});
registerDocsAndWebTools(app, {
  interrupt: { support: withCallInterruptSupport, signal: getCallAbortSignal },
  privateTerms: Object.values(mongodbotConfig.watchedTarget),
});
registerLocalServerTool(app, { currentExecutionId: getCurrentExecutionId, owner });
registerClusterMetricsTool(app, { currentExecutionId: getCurrentExecutionId, owner });
if (registerPreferenceTool(app, { owner, currentUser: getCurrentUserId })) {
  log("INFO", "Long-term memory is enabled: remember_preference, recall_preferences and forget_preference registered");
}
const diagnostics = mongodbotConfig.diagnostics.logRuntimeLifecycle
  ? startRuntimeDiagnostics({
      mcpServers: app.agentConfig.mcp.servers,
      log: (msg) => log("INFO", msg),
    })
  : undefined;
const redactMessage = createInputRedactor(mongodbotConfig.inputGuard.mode);
app.prepareAgentInput((input, ctx) => {
  diagnostics?.recordExecution(ctx.sessionId);
  const prepared = prepareMongoDBotInput(input, ctx, { redactMessage });
  // A scheduled run's session ends with its turn, and so does the last turn of
  // a chat conversation (chatRun.js `finishesSession`); the request reaches the
  // platform because this hook runs inside the AER's execution frame. Any other
  // chat turn keeps the session for the chat's next turn.
  if (finishesSession(input)) {
    const status = app.finishSession();
    // "unavailable" means nothing is listening, so the release never happens
    // and the tool sandbox waits for its idle TTL; "already_requested" is a
    // release already pending (SDK 0.11.18 runtime.d.ts finishSession).
    if (status === "unavailable") {
      log("WARN", `the run's session release was not accepted: ${status}`);
    }
  }
  return prepared;
});
log("INFO", "App created; Atlas MCP tools will be discovered from agent.yaml");

function backup(): { model?: ReturnType<typeof buildModel>; problem?: string } {
  const { backupLlm, backupProblem } = mongodbotConfig;
  if (backupLlm === undefined) return backupProblem === undefined ? {} : { problem: backupProblem };
  try {
    return { model: buildModel(backupLlm) };
  } catch (error) {
    return { problem: (error as Error).message };
  }
}

export const buildAgent = app.entrypoint((): unknown => {
  log("INFO", "Building mongodbot deep agent");
  diagnostics?.recordGraphBuild();

  const { model: backupLlm, problem } = backup();
  if (problem !== undefined) log("WARN", `there is no backup model: ${problem}`);
  const options = buildMongoDBotAgentOptions({
    config: mongodbotConfig,
    tools: app.getTools(),
    ...(problem === undefined ? {} : { standingGaps: [`there is no backup model: ${problem}`] }),
    onCoverageGap: (gap) =>
      log("WARN", `coverage gap: ${gap.kind} ${gap.tool}: ${gap.detail}`),
  });
  const platformSaver = app.checkpointer();
  const saver =
    platformSaver === null
      ? null
      : withRequesterMetadata(platformSaver);

  const assembled = assembleDeepAgent(options, {
    backend: withoutShellExecution(new AgentEngineToolSandboxBackend()),
    skillSources,
    watchMode: readFileSync(path.join(skillSources(options.skills)[0]!, "watch-mode", "SKILL.md"), "utf8"),
    owner,
    onStep: emitStep,
    currentPayload: getCurrentPayload,
    // Registered, so its calls go through the platform's audited, durable invoke_llm like the model's own.
    ...(backupLlm === undefined ? {} : { backupModel: app.llm(backupLlm, "backup") }),
  });

  const llm = buildModel(mongodbotConfig.llm);
  return app.deepAgent(
    llm,
    {
      ...assembled,
      // PlatformCheckpointer versions checkpoints as string | number. deepAgent
      // types the saver as BaseCheckpointSaver<number>.
      checkpointer: (saver ?? false) as DeepAgentOptions["checkpointer"],
    },
  );
});

/**
 * The skill sources as the SDK resolves `skills:` (App.resolveSkillsBaseDir,
 * agent-engine-sdk-langgraph 0.11.18): relative to the folder holding
 * agent.yaml, or AGENTIC_SKILLS_DIR inside it.
 */
function skillSources(sources: string[]): string[] {
  const configPath = app.agentConfig.path;
  if (configPath == null) return [...sources];
  const agentDir = path.dirname(path.resolve(configPath));
  const configured = process.env["AGENTIC_SKILLS_DIR"];
  const baseDir = configured ? path.resolve(agentDir, configured) : agentDir;
  return sources.map((source) => (path.isAbsolute(source) ? source : path.join(baseDir, source)));
}

export async function main(): Promise<void> {
  await app.run();
}

const isDirectInvocation =
  typeof process !== "undefined" &&
  process.argv[1] &&
  (process.argv[1].endsWith("main.ts") || process.argv[1].endsWith("main.js"));

if (isDirectInvocation) {
  main().catch((err: unknown) => {
    const e = err as Error;
    log("ERROR", e.stack ?? e.message);
    process.exit(1);
  });
}
