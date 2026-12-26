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
// packages/atlas-explorer-agent/src/agentOptions.ts and agentPolicy.ts
// (selectAtlasTools); `recoverToolErrorsMiddleware` last as there (without it one thrown tool error ends the run with an exception).
// `skills: ["skills"]` is Explorer's: a path relative to the
// directory that holds agent.yaml, which App.deepAgent resolves. HITL, resume
// stamping and tool-echo stripping are not attached: there are no approvals or
// resumes, and the model is not OpenAI.

import { AIMessage } from "@langchain/core/messages";
import { createMiddleware, type AgentMiddleware } from "langchain";

import {
  clusterAllowlistMiddleware,
  databaseAllowlistMiddleware,
  type DataAccessConfig,
  recoverToolErrorsMiddleware,
  redactSecretsMiddleware,
  rejectAggregateWritesMiddleware,
} from "@mongodb-js/atlas-agents-core";

import type { MongoDBotConfig } from "./agentConfig.js";
import { evidenceLedgerMiddleware } from "./evidenceLedger.js";
import { resolveOwner } from "./owner.js";
import { deploymentFactsMiddleware } from "./factSheet.js";
import { DEPLOYMENT_FACTS_TOOL, FACT_TOOLS } from "./factTools.js";
import { FINDINGS_WRITE_TOOLS, LIST_FINDINGS_TOOL } from "./findingsTools.js";
import { PING_RECORD_TOOLS } from "./pingRecord.js";
import { FORGET_PREFERENCE_TOOL, REMEMBER_PREFERENCE_TOOL } from "./preferenceTools.js";
import { PROPOSE_WRITE_TOOL } from "./writeProposal.js";
import { CLUSTER_METRICS_TOOL, LOCAL_SERVER_TOOL } from "./localTools.js";
import { operationPolicyMiddleware } from "./operationPolicy.js";
import {
  AGGREGATE_DB_TOOL,
  MCP_TOOL_ARGUMENTS,
  MCP_TOOL_PREFIX,
  selectRegistryTools,
  type CoverageGapSink,
} from "./operationRegistry.js";
import {
  boundedResultMiddleware,
  modelRefusalMiddleware,
  inputRefusalMiddleware,
  runLimitAnswer,
} from "./resultValidator.js";
import { RUN_LIMIT_WORDS, runLimitMiddleware } from "./runLimit.js";
import { dataAccessFor, resolveWatchedTarget } from "./watchedTarget.js";
import { buildHelperSystemPrompt, buildSystemPrompt } from "./systemMessage.js";

/**
 * The registry MCP tools whose successful result is a measurement. A
 * connection status is not one. Of the local tools,
 * `list_findings`, `deployment_facts`, `what_changed` and `incident_file` are: their
 * results are MongoDBot's own record of what its earlier checks found,
 * citable for what the record says and not for the deployment's present
 * condition (systemMessage.ts says so). The two tools
 * that change a finding are not: a changed state is not a reading.
 * propose_write's result is MongoDBot's own record that a proposal waits for
 * The owner, citable for that and never for the change having run.
 */
export const OBSERVATION_RESULT_TOOLS: ReadonlySet<string> = new Set([
  ...[...MCP_TOOL_ARGUMENTS.keys()].filter(
    (name) => name !== "mongodb__remote_atlas_connect",
  ),
  LIST_FINDINGS_TOOL,
  ...FACT_TOOLS,
  PROPOSE_WRITE_TOOL,
  LOCAL_SERVER_TOOL,
  CLUSTER_METRICS_TOOL,
  ...PING_RECORD_TOOLS,
]);

// aggregate-db needs `admin`, which core's guard would refuse: $currentOp and $queryStats run only there, and $documents
// may. The operation policy keeps every other tool off that database.
function databaseGuard(databaseNames: NonNullable<DataAccessConfig["databaseNames"]>): AgentMiddleware {
  const listed = databaseAllowlistMiddleware(databaseNames);
  const withAdmin = databaseAllowlistMiddleware(databaseNames.length === 0 ? [] : [...databaseNames, "admin"]);
  return createMiddleware({
    name: listed.name,
    wrapToolCall: (request, handler) => (request.toolCall.name === AGGREGATE_DB_TOOL ? withAdmin : listed).wrapToolCall!(request, handler),
  });
}

export interface MongoDBotAgentOptionsInput<Tool extends { name: string }> {
  readonly config: MongoDBotConfig;
  /** Every tool the runtime discovered, before the agent's tool policy. */
  readonly tools: readonly Tool[];
  /** Called for each unknown tool, argument or shape the registry drops. */
  readonly onCoverageGap?: CoverageGapSink;
  /** What is degraded in this install, named under every answer's coverage gaps. */
  readonly standingGaps?: readonly string[];
}

/**
 * The `general-purpose` subagent. deepagents adds one with every tool and none
 * of the agent's middleware unless a subagent of this name is declared, so
 * this one carries the same tools (but for the two that change a finding, the
 * two that show and clear the ping record and the one that saves a preference) and
 * the same middleware chain. A declared
 * subagent also drops the skills the main agent loads (deepagents 1.16.2,
 * createDeepAgent buildSubagentMiddleware: a declared subagent resolves only
 * its own `skills`), so it names the same source.
 */
export interface MongoDBotSubagent<Tool extends { name: string }> {
  readonly name: "general-purpose";
  readonly description: string;
  readonly systemPrompt: string;
  readonly skills: string[];
  readonly tools: Tool[];
  readonly middleware: AgentMiddleware[];
}

export interface MongoDBotAgentOptions<Tool extends { name: string }> {
  readonly tools: Tool[];
  readonly systemPrompt: string;
  readonly skills: string[];
  readonly middleware: AgentMiddleware[];
  readonly subagents: MongoDBotSubagent<Tool>[];
}

/**
 * The middleware chain the main agent ships, written out in order: the tests pin the built chains against these names, so a reorder or an
 * insertion anywhere fails, not only at the ends.
 */
export const MAIN_MIDDLEWARE_NAMES = [
  "inputRefusal",
  "deploymentFacts",
  "boundedResult",
  "evidenceLedger",
  "redactSecrets",
  "operationPolicy",
  "clusterAllowlist",
  "rejectAggregateWrites",
  "databaseAllowlist",
  "recoverToolErrors",
  "runLimit",
] as const;

/**
 * The helper subagent's chain: the main agent's without the opening fact sheet
 * and with the result shaper swapped for the refusal marker, so its refusal
 * reaches the parent marked.
 */
export const HELPER_MIDDLEWARE_NAMES = MAIN_MIDDLEWARE_NAMES.filter((name) => name !== "deploymentFacts").map(
  (name) => (name === "boundedResult" ? "modelRefusal" : name),
);

/**
 * The prompt, tools and middleware of the MongoDBot deep agent. Runtime
 * plumbing (model, backend, checkpointer) is not part of it: `main.ts`
 * supplies the Agent Engine ones.
 */
export function buildMongoDBotAgentOptions<Tool extends { name: string }>({
  config,
  tools,
  onCoverageGap,
  standingGaps,
}: MongoDBotAgentOptionsInput<Tool>): MongoDBotAgentOptions<Tool> {
  const target = resolveWatchedTarget(config.watchedTarget);
  const owner = resolveOwner(config);
  const dataAccess = dataAccessFor(target);
  const scratchDatabases = config.writeGate?.scratchDatabases ?? [];
  const registered = selectRegistryTools(tools, onCoverageGap);
  const agentTools = target
    ? registered
    : registered.filter((tool) => !tool.name.startsWith(MCP_TOOL_PREFIX));
  // The ledger and the result shaper sit before redactSecrets: the first
  // middleware is the outermost, so they see tool results and the final answer
  // after redaction. Only the main agent shapes a result; the helper subagent
  // reports to its parent in prose.
  const guards: AgentMiddleware[] = [
    evidenceLedgerMiddleware({
      observationTools: OBSERVATION_RESULT_TOOLS,
    }),
    redactSecretsMiddleware,
    operationPolicyMiddleware({ target, scratchDatabases, onCoverageGap, owner }),
    clusterAllowlistMiddleware(dataAccess),
    rejectAggregateWritesMiddleware,
    databaseGuard(dataAccessFor(target, scratchDatabases).databaseNames ?? []),
    // Last guard, so innermost: it catches what the tool throws and nothing a guard
    // above it does. A refusal is already an error ToolMessage and never
    // reaches the tool; a thrown error becomes one, and the ledger above sees
    // both as non-citable errors. Core rethrows only a graph interrupt (none is
    // raised here: no approvals) and a call with no id.
    recoverToolErrorsMiddleware,
  ];
  const inputRefusal = inputRefusalMiddleware(config.inputGuard.mode);
  const middleware: AgentMiddleware[] = [
    inputRefusal,
    deploymentFactsMiddleware({ offered: agentTools.some((tool) => tool.name === DEPLOYMENT_FACTS_TOOL) }),
    boundedResultMiddleware(owner, standingGaps),
    ...guards,
    // Innermost on the model call, so what it sends has been through every other middleware.
    runLimitMiddleware({ unanswered: () => runLimitAnswer(RUN_LIMIT_WORDS) }),
  ];
  return {
    tools: agentTools,
    systemPrompt: buildSystemPrompt({ dataAccess, scratchDatabases: config.writeGate?.scratchDatabases, owner }),
    skills: ["skills"],
    middleware,
    subagents: [
      {
        name: "general-purpose",
        description:
          "Read-only helper for multi-step observation tasks. It has the main agent's tools except the two that change a finding, the two that show and clear the ping record, the two that save and remove a preference, the one that proposes a write and the one that asks the local server, and the same guards. It has no tool that writes a file or runs a command, and it cannot change MongoDB, Atlas or MongoDBot's record of findings, pings and preferences.",
        systemPrompt: buildHelperSystemPrompt({ dataAccess, owner }),
        skills: ["skills"],
        // Read-only: it may list findings but not acknowledge or snooze one,
        // it may not see or clear the ping record, it may not save or remove a
        // preference and it may not propose a write.
        tools: agentTools.filter(
          (tool) =>
            !FINDINGS_WRITE_TOOLS.includes(tool.name) &&
            !PING_RECORD_TOOLS.includes(tool.name) &&
            tool.name !== REMEMBER_PREFERENCE_TOOL &&
            tool.name !== FORGET_PREFERENCE_TOOL &&
            tool.name !== PROPOSE_WRITE_TOOL &&
            tool.name !== LOCAL_SERVER_TOOL &&
            tool.name !== CLUSTER_METRICS_TOOL,
        ),
        // The refusal marker before the guards, so a refusal (thrown
        // ModelRefusalError or refusal block) becomes the subagent's report to
        // its parent whatever the layers inside it do with it.
        middleware: [
          inputRefusal,
          modelRefusalMiddleware(),
          ...guards,
          runLimitMiddleware({ unanswered: () => new AIMessage(`The helper reached its limit before it could report (${RUN_LIMIT_WORDS}). Treat its task as not done.`) }),
        ],
      },
    ],
  };
}
