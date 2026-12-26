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
// packages/atlas-explorer-agent/src/agentPolicy.ts (READ_ONLY_MCP_TOOLS,
// HIGH_RISK_MCP_TOOLS, selectAtlasTools). The argument names come from the
// tool sources in mongodb/mongodb-mcp-server at v3.6.0: tools-mongodb/src/tools
// and tools-atlas/src/tools, less collection-schema's `schemaSource` (3.4.0 on),
// which the hosted catalogue does not list. `mongodb__remote_atlas_connect` is
// managed-service only; its `projectId` and `clusterName` come from core's
// clusterAllowlist tests.

import {
  LIST_KNOWLEDGE_SOURCES_TOOL_NAME,
  SEARCH_KNOWLEDGE_TOOL_NAME,
  selectTools,
} from "@mongodb-js/atlas-agents-core";

import { FACT_TOOLS } from "./factTools.js";
import { FINDINGS_TOOLS } from "./findingsTools.js";
import { CLUSTER_METRICS_TOOL, LOCAL_SERVER_TOOL } from "./localTools.js";
import { MEMORY_READ_TOOLS } from "./memoryTools.js";
import { PING_RECORD_TOOLS } from "./pingRecord.js";
import { isRecord, parseJson } from "./serverJavaScript.js";
import { FORGET_PREFERENCE_TOOL, REMEMBER_PREFERENCE_TOOL } from "./preferenceTools.js";
import { MONGODB_DOCS_FETCH_TOOL, WEB_SEARCH_TOOL } from "./docsAndWeb.js";
import { PROPOSE_WRITE_TOOL, WRITE_MCP_SDK_NAMES } from "./writeProposal.js";

export interface CoverageGap {
  readonly kind: "unknown-tool" | "unknown-argument" | "unsupported-shape";
  readonly tool: string;
  readonly detail: string;
}

export type CoverageGapSink = (gap: CoverageGap) => void;

export const MCP_TOOL_PREFIX = "mongodb__";

export const AGGREGATE_DB_TOOL = "mongodb__aggregate_db";
export const LIST_ORGS_TOOL = "mongodb__atlas_list_orgs";
export const LIST_PROJECTS_TOOL = "mongodb__atlas_list_projects";

/** The MCP tools that read through a database connection. */
export const DATABASE_TOOLS: ReadonlySet<string> = new Set([
  "mongodb__aggregate",
  AGGREGATE_DB_TOOL,
  "mongodb__collection_indexes",
  "mongodb__collection_schema",
  "mongodb__collection_storage_size",
  "mongodb__count",
  "mongodb__db_stats",
  "mongodb__explain",
  "mongodb__find",
  "mongodb__list_collections",
  "mongodb__list_databases",
]);

/** Each model-callable MCP tool and the argument names it may be called with. */
export const MCP_TOOL_ARGUMENTS: ReadonlyMap<string, ReadonlySet<string>> =
  new Map(
    Object.entries({
      mongodb__aggregate: ["database", "collection", "pipeline", "responseBytesLimit"],
      mongodb__aggregate_db: ["database", "pipeline", "responseBytesLimit"],
      mongodb__atlas_get_performance_advisor: [
        "projectId",
        "clusterName",
        "operations",
        "since",
        "namespaces",
      ],
      mongodb__atlas_get_regions: ["provider"],
      mongodb__atlas_inspect_access_list: ["projectId"],
      mongodb__atlas_inspect_cluster: ["projectId", "clusterName"],
      mongodb__atlas_list_alerts: [
        "projectId",
        "status",
        "limit",
        "pageNum",
        "includeCount",
      ],
      mongodb__atlas_list_clusters: ["projectId"],
      mongodb__atlas_list_db_users: ["projectId"],
      mongodb__atlas_list_orgs: ["limit", "pageNum", "includeCount"],
      mongodb__atlas_list_projects: ["orgId", "limit", "pageNum", "includeCount"],
      mongodb__atlas_streams_discover: [
        "projectId",
        "action",
        "workspaceName",
        "resourceName",
        "responseFormat",
        "cloudProvider",
        "region",
        "limit",
        "pageNum",
      ],
      mongodb__collection_indexes: ["database", "collection"],
      mongodb__collection_schema: [
        "database",
        "collection",
        "sampleSize",
        "responseBytesLimit",
      ],
      mongodb__collection_storage_size: ["database", "collection"],
      mongodb__count: ["database", "collection", "query"],
      mongodb__db_stats: ["database"],
      mongodb__explain: ["database", "collection", "method", "verbosity"],
      mongodb__find: [
        "database",
        "collection",
        "filter",
        "projection",
        "limit",
        "sort",
        "responseBytesLimit",
      ],
      mongodb__list_collections: ["database"],
      mongodb__list_databases: [],
      mongodb__remote_atlas_connect: ["projectId", "clusterName"],
    }).map(([name, args]) => [
      name,
      // On the Atlas-managed server a database tool names the connection that
      // mongodb__remote_atlas_connect opened (for the watched project and
      // cluster only) by its connectionId.
      new Set(DATABASE_TOOLS.has(name) ? [...args, "connectionId"] : args),
    ]),
  );

/**
 * Tools the registry never admits and refuses without a coverage gap: the ones
 * the live MCP list (mcp-tools.catalogue.json) classes as write, which the model
 * never calls (it proposes them with `propose_write` and the local runner runs
 * one only after the owner approves it), and `atlas_connect_cluster`,
 * which the remote server no longer lists. Every read-class tool in the
 * catalogue is in MCP_TOOL_ARGUMENTS, except the two knowledge tools the agent
 * serves itself as `search_knowledge` and `list_knowledge_sources` (core 0.1.4's
 * database guard would refuse their MCP copies for having no `database`);
 * mcpToolPolicy.test.ts keeps the registry and the catalogue in step.
 */
export const EXCLUDED_MCP_TOOLS: ReadonlySet<string> = new Set([
  "mongodb__atlas_connect_cluster",
  ...WRITE_MCP_SDK_NAMES,
]);

/** The first stages aggregate-db may run, each marked when it runs on `admin` alone. */
export const DATABASE_STAGES: ReadonlyMap<string, { readonly adminOnly: boolean }> = new Map([
  ["$currentOp", { adminOnly: true }],
  ["$queryStats", { adminOnly: true }],
  ["$documents", { adminOnly: false }],
]);

/** Whether a call's result is what the model itself wrote: $documents "Returns literal documents from input values". */
export function returnsTheModelsWords(toolCall: { name: string; args?: unknown }): boolean {
  const args = parseJson(toolCall.args);
  const pipeline = isRecord(args) ? parseJson(args["pipeline"]) : undefined;
  return toolCall.name === AGGREGATE_DB_TOOL && Array.isArray(pipeline) && isRecord(pipeline[0]) && "$documents" in pipeline[0];
}

export const READ_ONLY_MCP_TOOLS: ReadonlySet<string> = new Set([
  LIST_KNOWLEDGE_SOURCES_TOOL_NAME,
  ...MCP_TOOL_ARGUMENTS.keys(),
  SEARCH_KNOWLEDGE_TOOL_NAME,
]);

/** Pilot observation stages. Only the first stage of a pipeline may be one. */
export const OBSERVATION_STAGES: ReadonlySet<string> = new Set([
  "$collStats",
  "$indexStats",
  "$listCatalog",
  "$planCacheStats",
]);

/** The only stages allowed after the observation stage. */
export const SHAPING_STAGES: ReadonlySet<string> = new Set([
  "$match",
  "$project",
  "$group",
  "$sort",
  "$limit",
  "$count",
]);

/**
 * The stages of a data pipeline, at every depth. Each one reads or reshapes
 * documents of the database the call names; `$lookup` and `$unionWith` read
 * another collection of it. `$graphLookup`, `$facet`, `$densify`, `$fill`,
 * `$documents`, `$out`, `$merge` and `$changeStream` are not on it.
 */
export const DATA_STAGES: ReadonlySet<string> = new Set([
  "$match",
  "$project",
  "$addFields",
  "$set",
  "$unset",
  "$group",
  "$sort",
  "$limit",
  "$skip",
  "$count",
  "$unwind",
  "$bucket",
  "$bucketAuto",
  "$sortByCount",
  "$replaceRoot",
  "$replaceWith",
  "$sample",
  "$search",
  "$searchMeta",
  "$vectorSearch",
  "$lookup",
  "$unionWith",
]);

/**
 * Observation stages whose output carries query text, so the stage right after
 * them must be a bounded inclusion `$project` that names none of these fields
 * or any path under them.
 *
 * `$planCacheStats`, from
 * https://www.mongodb.com/docs/manual/reference/operator/aggregation/planCacheStats/
 * (Output): `createdFromQuery` ("the specific query that resulted in this cache
 * entry", with `query`, `sort`, `projection`). `cachedPlan` and
 * `creationExecStats` are refused as well: the page does not say whether the
 * filters in the plan trees keep literal values, so the policy assumes they do.
 */
export const BOUNDED_PROJECTION_REFUSED_FIELDS: ReadonlyMap<
  string,
  ReadonlySet<string>
> = new Map([
  [
    "$planCacheStats",
    new Set(["createdFromQuery", "cachedPlan", "creationExecStats"]),
  ],
]);

/**
 * The registry's tools and, when the runtime discovered them, the read-only
 * memory tools, the three findings tools, the fact sheet, `what_changed`, `incident_file`,
 * `remember_preference` and `forget_preference`.
 */
const SELECTABLE_TOOLS: ReadonlySet<string> = new Set([
  ...READ_ONLY_MCP_TOOLS,
  ...MEMORY_READ_TOOLS,
  ...FINDINGS_TOOLS,
  ...FACT_TOOLS,
  ...PING_RECORD_TOOLS,
  REMEMBER_PREFERENCE_TOOL,
  FORGET_PREFERENCE_TOOL,
  PROPOSE_WRITE_TOOL,
  LOCAL_SERVER_TOOL,
  CLUSTER_METRICS_TOOL,
  MONGODB_DOCS_FETCH_TOOL,
  WEB_SEARCH_TOOL,
]);

export function selectRegistryTools<T extends { name: string }>(
  tools: readonly T[],
  onCoverageGap: CoverageGapSink = () => {},
): T[] {
  const selected = selectTools(tools, SELECTABLE_TOOLS, false);
  for (const tool of tools) {
    if (
      tool.name.startsWith(MCP_TOOL_PREFIX) &&
      !READ_ONLY_MCP_TOOLS.has(tool.name) &&
      !EXCLUDED_MCP_TOOLS.has(tool.name)
    ) {
      onCoverageGap({
        kind: "unknown-tool",
        tool: tool.name,
        detail: "not in the operation registry, so it is not exposed",
      });
    }
  }
  return selected;
}
