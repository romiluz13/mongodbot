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

// What the policy does to the three reads that reach past the watched target: aggregate-db's database-level stages and
// the organization and project lists. Page URLs below are under https://www.mongodb.com/docs/manual/reference/.

import type { BaseMessage } from "@langchain/core/messages";
import { ToolMessage } from "langchain";

import { afterLastHumanMessage, textOf, untrustedBodyOf } from "./evidenceLedger.js";
import { AGGREGATE_DB_TOOL, LIST_PROJECTS_TOOL } from "./operationRegistry.js";
import type { Owner } from "./owner.js";
import { isRecord, parseJson } from "./serverJavaScript.js";

type Stage = Record<string, unknown>;

const MAX_OBSERVED = 100;

// Both stages report the whole cluster, so each is matched right after it. $currentOp keeps the watched database and what
// is cluster-wide, with no namespace or in admin or local: its `ns` is "<database>.<collection>"
// (operator/aggregation/currentOp) and a database name holds no "." (reference/limits). $queryStats keeps the watched
// database, named in key.queryShape.cmdNs.db (operator/aggregation/queryStats, Examples).
// $currentOp returns "the full command object" with its literal values, and $queryStats keeps the client's application
// name as sent, so both are projected before any stage the model wrote can read them.
const CLUSTER_WIDE_DATABASES = ["admin", "local"] as const;
const namespace = { $ifNull: ["$ns", ""] };
const watchedOrClusterWide = (database: string): Stage => ({
  $match: { $expr: { $or: [{ $eq: [namespace, ""] }, { $in: [{ $arrayElemAt: [{ $split: [namespace, "."] }, 0] }, [database, ...CLUSTER_WIDE_DATABASES]] }] } },
});

const FORCED_STAGES = new Map<string, (database: string) => readonly Stage[]>([
  [
    "$currentOp",
    (database: string) => [
      { $currentOp: { allUsers: true } },
      watchedOrClusterWide(database),
      { $project: { _id: 0, opid: 1, op: 1, ns: 1, secs_running: 1, active: 1, waitingForLock: 1, planSummary: 1 } },
    ],
  ],
  ["$queryStats", (database: string) => [{ $queryStats: {} }, { $match: { "key.queryShape.cmdNs.db": database } }, { $project: { "key.client": 0 } }]],
]);

// operator/aggregation/currentOp and queryStats: allUsers needs `inprog`, and $queryStats needs M10 or larger and
// `queryStatsRead`; built-in-roles: clusterMonitor.
const RIGHTS: ReadonlyMap<string, string> = new Map([
  ["$currentOp", "$currentOp over all users needs the inprog action"],
  ["$queryStats", "$queryStats needs the queryStatsRead action"],
]);

const firstStage = (pipeline: unknown): string => {
  const stages = parseJson(pipeline);
  return Array.isArray(stages) && isRecord(stages[0]) ? (Object.keys(stages[0])[0] ?? "") : "";
};

/** The arguments of an aggregate-db call the policy accepted, as the server is to receive them. */
export function forcedDatabaseArgs(args: Record<string, unknown>, database: string): Record<string, unknown> {
  const forced = FORCED_STAGES.get(firstStage(args["pipeline"]))?.(database);
  if (forced === undefined) return args;
  const later = (parseJson(args["pipeline"]) as Stage[]).slice(1);
  return { ...args, pipeline: [...forced, ...later, { $limit: MAX_OBSERVED }] };
}

/** A failed $currentOp or $queryStats, with what would let it run and whose act that is. */
export function withOwnerAct<TResult>(result: TResult, pipeline: unknown, owner: Owner): TResult | ToolMessage {
  const rights = RIGHTS.get(firstStage(pipeline));
  if (rights === undefined || !ToolMessage.isInstance(result) || result.status !== "error") return result;
  return new ToolMessage({
    content: `${textOf(result.content)}\n\n${rights} on the database user the MongoDB MCP server reads with, which the built-in clusterMonitor role provides, on an M10 or larger Atlas cluster. Granting that role is ${owner.possessive} act in Atlas; MongoDBot cannot grant it. Say this in the answer.`,
    name: AGGREGATE_DB_TOOL,
    tool_call_id: result.tool_call_id,
    status: "error",
  });
}

/** One page of the largest size the server takes, so one call is likeliest to hold the watched row; the model keeps only the page number. */
export function forcedListArgs(args: Record<string, unknown>): Record<string, unknown> {
  return { limit: 500, ...(args["pageNum"] === undefined ? {} : { pageNum: args["pageNum"] }) };
}

const LISTS = {
  projects: { fields: ["name", "id", "orgId", "created"], what: "project" },
  organizations: { fields: ["name", "id"], what: "project's organization" },
} as const;

function rowsOf(message: ToolMessage, list: keyof typeof LISTS): Stage[] | undefined {
  if (message.status === "error") return undefined;
  const text = textOf(message.content);
  const body = parseJson(untrustedBodyOf(text) ?? text);
  const structured = isRecord(body) && body["isError"] !== true ? body["structuredContent"] : undefined;
  const rows = isRecord(structured) ? structured[list] : undefined;
  return Array.isArray(rows) ? rows.filter(isRecord) : undefined;
}

/** The watched project's organization, as a project list of this run named it. */
export function watchedOrgId(messages: readonly BaseMessage[], projectId: string): string | undefined {
  for (const message of afterLastHumanMessage(messages)) {
    if (!ToolMessage.isInstance(message) || message.name !== LIST_PROJECTS_TOOL) continue;
    const org = rowsOf(message, "projects")?.find((row) => row["id"] === projectId)?.["orgId"];
    if (typeof org === "string") return org;
  }
  return undefined;
}

/**
 * A list result rebuilt from the watched row alone: nothing of the server's text, artifact or count is carried over, and
 * a result that cannot be read is withheld whole.
 */
export function cutList(
  result: unknown,
  { tool, toolCallId, list, id }: { tool: string; toolCallId: string; list: keyof typeof LISTS; id: string },
): ToolMessage {
  const rows = ToolMessage.isInstance(result) ? rowsOf(result, list) : undefined;
  if (rows === undefined) {
    return new ToolMessage({
      content: `${tool}: the list failed or could not be read, so none of it is shown.`,
      name: tool,
      tool_call_id: toolCallId,
      status: "error",
    });
  }
  const { fields, what } = LISTS[list];
  const kept = rows.filter((row) => row["id"] === id).map((row) => Object.fromEntries(fields.map((field) => [field, row[field]])));
  const note = kept.length > 0
    ? `MongoDBot shows only the watched ${what}; every other row was removed before you read this.`
    : `The watched ${what} is not on this page. Ask for the next pageNum.`;
  return new ToolMessage({
    content: JSON.stringify({ content: [{ type: "text", text: note }], isError: false, structuredContent: { [list]: kept } }),
    name: tool,
    tool_call_id: toolCallId,
    status: "success",
  });
}
