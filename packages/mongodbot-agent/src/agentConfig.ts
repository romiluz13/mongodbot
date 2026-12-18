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
// packages/atlas-explorer-agent/src/agentConfig.ts. `inputGuard` and
// `diagnostics` are Explorer's blocks; `watchedTarget` replaces Explorer's `dataAccess` with the one
// project, cluster and database MongoDBot may observe.

import type {
  InputGuardConfig,
  LlmConfig,
} from "@mongodb-js/atlas-agents-core";

/**
 * The target MongoDBot watches. The operation policy binds every MCP call to
 * it; the model never supplies it. All three are `""` until the install's
 * config sets them: no MCP tool is exposed or callable until then.
 */
export interface WatchedTargetConfig {
  /** 24-hex Atlas project id. */
  readonly projectId: string;
  readonly clusterName: string;
  readonly databaseName: string;
}

/** The shape of `mongodbotConfig` in the agent's `config.ts`. */
export interface MongoDBotConfig {
  /** How prompts, tool descriptions and policy messages name the person MongoDBot works for; "the owner" when unset. */
  readonly ownerName?: string;
  /** IANA zone (Node's Intl knows it) every time shown to the owner is written in; UTC when unset. */
  readonly timeZone?: string;
  /** What a time stamp calls the zone; the zone's own name when unset. */
  readonly timeZoneLabel?: string;
  /** `maxTokens` caps each model response, thinking included. */
  readonly llm: LlmConfig & { readonly maxTokens?: number };
  /** Answers a model call the main model failed; none when unset. */
  readonly backupLlm?: LlmConfig & { readonly maxTokens?: number };
  /** Why a backup that was named is not there. */
  readonly backupProblem?: string;
  readonly watchedTarget: WatchedTargetConfig;
  /** Where an approved write may land besides the watched database. */
  readonly writeGate?: { readonly scratchDatabases: readonly string[] };
  readonly inputGuard: InputGuardConfig;
  readonly diagnostics: {
    /** Log `[runtime-diag]` lines: which process serves each execution, and when one caches a new Atlas MCP token. */
    readonly logRuntimeLifecycle: boolean;
  };
}
