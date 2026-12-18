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
// agents/atlas-explorer/src/agent_atlas_explorer/config.ts

import type { MongoDBotConfig } from "@mongodbot/agent";

type Env = Readonly<Record<string, string | undefined>>;

// Haiku 5.5 thinks by default and allows 128K output; @langchain/anthropic 1.6.9 has no entry for it and would cap a
// response at 4096 tokens, which thinking alone can use up. 64000 is the streaming default the Claude API guidance
// gives. A Google model gets the same cap.
const MAX_TOKENS = 64000;
// The model an installation starts on when it names none: the one for the key it has.
const DEFAULT_ANTHROPIC_MODEL = "anthropic/claude-haiku-5-5";
const DEFAULT_GOOGLE_MODEL = "google/gemini-4-hydrogen";

function parsedModel(value: string) {
  const [, provider, model] = /^(anthropic|google)\/([\w.-]+)$/.exec(value) ?? [];
  return provider === undefined || model === undefined ? undefined : { provider, model, maxTokens: MAX_TOKENS };
}

// A stranger may have only one model key, and `env.sample` writes a provider that is not in use as `none`, so that
// `agentengine dev up` starts: that word is not a key.
function modelKey(name: "ANTHROPIC_API_KEY" | "GEMINI_API_KEY", env: Env): string | undefined {
  const value = env[name]?.trim() ?? "";
  return value === "" || value.toLowerCase() === "none" ? undefined : value;
}

function modelSetting(name: string, value: string) {
  const setting = parsedModel(value);
  if (setting === undefined) throw new Error(`${name} "${value}" is not a model this agent builds: write anthropic/<model> or google/<model>`);
  return setting;
}

// An optional backup never keeps the main model from starting; the value is not repeated, since it may be a pasted key.
// It is offered only with its own provider's key: a Gemini backup cannot answer with an Anthropic key.
function backupSetting(value: string, env: Env) {
  if (!value || value === "none") return {};
  const setting = parsedModel(value);
  if (setting === undefined) return { backupProblem: "MONGODBOT_BACKUP_MODEL is not written anthropic/<model> or google/<model>" };
  const key = setting.provider === "google" ? "GEMINI_API_KEY" : "ANTHROPIC_API_KEY";
  return modelKey(key, env) === undefined
    ? { backupProblem: `MONGODBOT_BACKUP_MODEL is ${setting.provider}/${setting.model}, which needs ${key}, and it is not set` }
    : { backupLlm: setting };
}

/**
 * Non-secret MongoDBot settings. The runner imports this file directly (Node strips its types), so it keeps to type imports.
 *
 * `MONGODBOT_MODEL` is `provider/model` (`anthropic` or `google`; when it
 * names none, the model of the key the installation has: `anthropic/claude-haiku-5-5`
 * with an Anthropic key, `google/gemini-4-hydrogen` with only a Gemini key) and
 * `MONGODBOT_BACKUP_MODEL` is the same, or
 * `none`: the model that answers a call the first one failed. Agent Engine only
 * injects secret env vars, so both are listed as secrets. A provider also needs
 * its key in the sandboxes' `secrets` lists and its host under their
 * `network.egress` in agent.yaml and agent.canary.yaml.
 *
 * What names one install comes from the environment and nothing is shipped:
 * locally from `.env` (main.ts loads it first) or the runner's environment,
 * deployed as secrets of the same names (agent.yaml `sandboxes.agent.secrets`).
 * - `MONGODBOT_PROJECT_ID`, `MONGODBOT_CLUSTER_NAME`, `MONGODBOT_DATABASE_NAME`:
 *   the one Atlas project (24-hex id), cluster and database the agent may
 *   observe. The operation policy binds every MCP call to them and the model
 *   never supplies them. While any is unset (`""`), no MCP tool is exposed or
 *   callable.
 * - `MONGODBOT_OWNER_NAME`: how prompts and tool descriptions name the person
 *   MongoDBot works for. Default "the owner".
 * - `MONGODBOT_TIME_ZONE`: the IANA zone every time shown to the owner is
 *   written in. Default "UTC". `MONGODBOT_TIME_ZONE_LABEL` is what a stamp calls
 *   it (default, also when it is `none`: the zone's own name).
 *
 * `diagnostics.logRuntimeLifecycle` logs `[runtime-diag]` lines showing which
 * process serves each execution and when each process caches a new Atlas MCP
 * access token. Token values are never logged.
 *
 * `inputGuard` screens each user message before the model sees it, as in
 * Atlas Explorer: it redacts pasted secrets and refuses messages that are too
 * long to screen. `mode` is "enforce", "monitor" (log only) or "off".
 */
export function readMongoDBotConfig(env: Env = process.env): MongoDBotConfig {
  const read = (name: string): string => env[name]?.trim() ?? "";
  // `agentengine dev up` refuses an empty listed secret, so "not set" has to be written.
  const label = read("MONGODBOT_TIME_ZONE_LABEL");
  const timeZoneLabel = label === "none" ? "" : label;
  const backup = read("MONGODBOT_BACKUP_MODEL");
  const model = read("MONGODBOT_MODEL");
  const defaultModel = modelKey("ANTHROPIC_API_KEY", env) === undefined && modelKey("GEMINI_API_KEY", env) !== undefined ? DEFAULT_GOOGLE_MODEL : DEFAULT_ANTHROPIC_MODEL;
  const config: MongoDBotConfig = {
    llm: modelSetting("MONGODBOT_MODEL", model && model !== "none" ? model : defaultModel),
    ...backupSetting(backup, env),
    ownerName: read("MONGODBOT_OWNER_NAME") || "the owner",
    timeZone: read("MONGODBOT_TIME_ZONE") || "UTC",
    ...(timeZoneLabel === "" ? {} : { timeZoneLabel }),
    watchedTarget: {
      projectId: read("MONGODBOT_PROJECT_ID"),
      clusterName: read("MONGODBOT_CLUSTER_NAME"),
      databaseName: read("MONGODBOT_DATABASE_NAME"),
    },
    // Databases besides the watched one that an approved write may name. The
    // owner approves each write on the chat page whatever the database; this
    // only keeps a proposal inside the watched cluster and these databases.
    writeGate: {
      scratchDatabases: ["mongodbot_scratch"],
    },
    diagnostics: {
      logRuntimeLifecycle: true,
    },
    inputGuard: {
      mode: "enforce",
    },
  };
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: config.timeZone });
  } catch {
    throw new Error(`MONGODBOT_TIME_ZONE "${config.timeZone}" is not a time zone this runtime knows`);
  }
  return config;
}

export const mongodbotConfig = readMongoDBotConfig();
