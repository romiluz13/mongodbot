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
// packages/atlas-agents-core/src/dataAccess.ts (DataAccessConfig and
// validateDataAccess). The watched target is the one project, cluster and
// database Explorer's `dataAccess` would allow.

import {
  validateDataAccess,
  type DataAccessConfig,
} from "@mongodb-js/atlas-agents-core";

import type { WatchedTargetConfig } from "./agentConfig.js";

export type WatchedTarget = WatchedTargetConfig;

/**
 * The target from `config.ts`, or `undefined` while all three fields are
 * empty. A partly filled or malformed target throws, so a typo cannot widen
 * what the agent may reach.
 */
export function resolveWatchedTarget(
  config: WatchedTargetConfig,
): WatchedTarget | undefined {
  const fields = [config.projectId, config.clusterName, config.databaseName];
  if (fields.every((field) => field === "")) return undefined;
  if (fields.some((field) => field === "")) {
    throw new Error(
      "watchedTarget needs projectId, clusterName and databaseName, or all three empty.",
    );
  }
  validateDataAccess(dataAccessFor(config));
  return config;
}

/**
 * The `dataAccess` that core's cluster and database guards enforce for this
 * target. With no target, `[]` allows no database. Core's guard runs for every
 * run, so a caller that passes `scratchDatabases` relies on the operation policy
 * to keep them to the owner's chat.
 */
export function dataAccessFor(
  target: WatchedTarget | undefined,
  scratchDatabases: readonly string[] = [],
): DataAccessConfig {
  if (target === undefined) return { databaseNames: [] };
  return {
    projects: { [target.projectId]: { clusterNames: [target.clusterName] } },
    databaseNames: [target.databaseName, ...scratchDatabases],
  };
}
