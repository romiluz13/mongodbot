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
// packages/atlas-explorer-agent/src/index.ts (core re-exports).

export {
  INPUT_GUARD_TOO_LONG,
  buildLLM,
  createInputRedactor,
  startRuntimeDiagnostics,
  surfaceTokenMintFailures,
  withRequesterMetadata,
  withoutShellExecution,
} from "@mongodb-js/atlas-agents-core";
export {
  RUN_KIND_LINES,
  RUN_MARKER,
  finishesSession,
  prepareMongoDBotInput,
} from "./chatRun.js";
export type { MongoDBotConfig, WatchedTargetConfig } from "./agentConfig.js";
export {
  HELPER_MIDDLEWARE_NAMES,
  MAIN_MIDDLEWARE_NAMES,
  buildMongoDBotAgentOptions,
  type MongoDBotAgentOptions,
  type MongoDBotSubagent,
  type MongoDBotAgentOptionsInput,
} from "./agentOptions.js";
export { RUN_LIMITS } from "./runLimit.js";
export { CONTEXT_EDITING_BETA, CONTEXT_EDIT_TRIGGER_TOKENS, enableContextEditing } from "./contextManagement.js";
export { SUMMARY_KEEP_TOKENS, SUMMARY_TRIGGER_TOKENS, assembleDeepAgent, type AssembledDeepAgent, type DeepAgentAssemblyInput } from "./deepAgentAssembly.js";
export { jsonSafeSkillsMiddleware } from "./jsonSafeSkills.js";
export { backupModelMiddleware } from "./backupModel.js";
export { jsonSafeSummarizationMiddleware } from "./jsonSafeSummarization.js";
export {
  MONGODBOT_SYSTEM_PROMPT,
  buildHelperSystemPrompt,
  buildSystemPrompt,
  forScheduledRun,
  type SystemPromptOptions,
} from "./systemMessage.js";
export {
  EXCLUDED_MCP_TOOLS,
  DATA_STAGES,
  OBSERVATION_STAGES,
  READ_ONLY_MCP_TOOLS,
  SHAPING_STAGES,
  selectRegistryTools,
  type CoverageGap,
  type CoverageGapSink,
} from "./operationRegistry.js";
export { findOperationViolation } from "./operationPolicy.js";
export {
  MEMORY_READ_TOOLS,
  registerMemoryTools,
  type MemoryToolHost,
} from "./memoryTools.js";
export {
  FINDINGS_TOOLS,
  registerFindingsTools,
  type FindingsCollection,
  type FindingsToolHost,
  type FindingsToolOptions,
} from "./findingsTools.js";
export {
  DEPLOYMENT_FACTS_TOOL,
  WHAT_CHANGED_TOOL,
  registerFactSheetTool,
  type FactSheetOptions,
  type FactsDatabase,
} from "./factSheet.js";
export { registerIncidentFileTool, type IncidentFileOptions } from "./incidentFile.js";
export {
  FORGET_PING_RECORD_TOOL,
  LIST_PING_RECORD_TOOL,
  PING_RECORD_TOOLS,
  type PingRecordCollection,
} from "./pingRecord.js";
export { registerPingRecordTools, type PingRecordToolOptions } from "./pingRecordTools.js";
export {
  FORGET_PREFERENCE_TOOL,
  REMEMBER_PREFERENCE_TOOL,
  registerPreferenceTool,
  withOwnerMessage,
  type PreferenceToolHost,
} from "./preferenceTools.js";
export {
  PROPOSE_WRITE_TOOL,
  WRITE_APPROVALS_COLLECTION,
  WRITE_AUDIT_COLLECTION,
  MAX_OPEN_PROPOSALS,
  MAX_PROPOSALS_PER_DAY,
  REMOVAL_TOOLS,
  WRITE_MCP_TOOLS,
  canonicalWriteTool,
  maskForDisplay,
  proposalDigestOf,
  registerWriteProposalTool,
  scopeWrite,
  type WriteProposalHost,
  type WriteProposalOptions,
  type WriteProposalStore,
  type WriteScope,
} from "./writeProposal.js";
export { GATED_WRITE_TOOLS, gatedSwitchNote } from "./gatedWrites.js";
export {
  CLUSTER_METRICS_TOOL,
  LOCAL_REQUESTS_COLLECTION,
  LOCAL_SERVER_TOOL,
  LOCAL_WRITE_TOOLS,
  registerClusterMetricsTool,
  registerLocalServerTool,
  type LocalRequestStore,
  type LocalToolHost,
  type LocalToolOptions,
} from "./localTools.js";
export {
  DOCS_FETCH_CAP_CHARS,
  DOCS_LLMS_URL,
  MONGODB_DOCS_FETCH_TOOL,
  MONID_RUN_URL,
  MONID_SEARCH,
  WEB_SEARCH_TOOL,
  checkDocsUrl,
  registerDocsAndWebTools,
  type CallInterrupt,
  type DocsAndWebHost,
  type DocsAndWebOptions,
} from "./docsAndWeb.js";
export { DEFAULT_OWNER_NAME, DEFAULT_TIME_ZONE, localStamp, resolveOwner, type Owner, type OwnerSettings } from "./owner.js";
export { resolveWatchedTarget, type WatchedTarget } from "./watchedTarget.js";
export {
  EVIDENCE_ID_PATTERN,
  evidenceFromMessages,
  evidenceIdFor,
  enveloped,
  evidenceLedgerMiddleware,
  type EvidenceRecord,
  type EvidenceView,
  type KnowledgePage,
} from "./evidenceLedger.js";
export {
  EVIDENCE_LABELS,
  KNOWLEDGE_BASE_BASIS,
  RESULT_CONTRACT_PROMPT,
  RESULT_JSON_SCHEMA,
  RESULT_LIMITS,
  resultSchema,
  unavailableResult,
  type EvidenceLabel,
  type MongoDBotClaim,
  type MongoDBotClaimSource,
  type MongoDBotResult,
} from "./resultContract.js";
export {
  UNKNOWN_WORK_ID,
  boundedResultMiddleware,
  validateResult,
} from "./resultValidator.js";
