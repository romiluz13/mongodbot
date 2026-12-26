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
// packages/atlas-agents-core/src/databaseAllowlist.ts (findDatabaseViolation,
// guardDatabaseCall and databaseAllowlistMiddleware) and clusterAllowlist.ts
// (rejectToolCall, toolArgs). Core 0.1.4 does not export those two helpers, so
// the small ones are written again here. The call shapes of the pipeline and explain
// rules come from mongodb-mcp-server at v3.6.0
// (tools-mongodb/src/tools/read/aggregate*.ts and read/explain.ts).

import type { BaseMessage } from "@langchain/core/messages";
import { AIMessage, ToolMessage, createMiddleware, type AgentMiddleware } from "langchain";

import { aggregatePipelineWrites } from "@mongodb-js/atlas-agents-core";

import { afterLastHumanMessage, evidenceFromMessages, textOf, untrustedBodyOf } from "./evidenceLedger.js";
import { FACT_TOOLS } from "./factTools.js";
import { cutList, forcedDatabaseArgs, forcedListArgs, watchedOrgId, withOwnerAct } from "./databaseReads.js";
import { FINDINGS_TOOLS, FINDINGS_WRITE_TOOLS } from "./findingsTools.js";
import { MEMORY_CONTEXT_TOOL, MEMORY_EPISODES_TOOL, MEMORY_READ_TOOLS } from "./memoryTools.js";
import { PING_RECORD_TOOLS } from "./pingRecord.js";
import { FORGET_PREFERENCE_TOOL, REMEMBER_PREFERENCE_TOOL, SAVED_PREFERENCES_TOOL, withOwnerMessage, withPreferencesOf } from "./preferenceTools.js";
import {
  AGGREGATE_DB_TOOL,
  DATABASE_STAGES,
  DATABASE_TOOLS,
  DATA_STAGES,
  BOUNDED_PROJECTION_REFUSED_FIELDS,
  EXCLUDED_MCP_TOOLS,
  LIST_ORGS_TOOL,
  LIST_PROJECTS_TOOL,
  MCP_TOOL_ARGUMENTS,
  MCP_TOOL_PREFIX,
  OBSERVATION_STAGES,
  READ_ONLY_MCP_TOOLS,
  SHAPING_STAGES,
  type CoverageGap,
  type CoverageGapSink,
} from "./operationRegistry.js";
import { resolveOwner, type Owner } from "./owner.js";
import { SERVER_JAVASCRIPT_REASON, hasKeyWhere, isRecord, parseJson, usesServerJavaScript } from "./serverJavaScript.js";
import type { WatchedTarget } from "./watchedTarget.js";
import { MONGODB_DOCS_FETCH_TOOL, WEB_SEARCH_TOOL } from "./docsAndWeb.js";
import { GATED_WRITE_TOOLS } from "./gatedWrites.js";
import { CLUSTER_METRICS_TOOL, LOCAL_SERVER_TOOL, LOCAL_WRITE_TOOLS } from "./localTools.js";
import { PROPOSE_WRITE_TOOL, REMOVAL_TOOLS, WRITE_MCP_SDK_NAMES, canonicalWriteTool, withJoinSeen } from "./writeProposal.js";

export interface OperationViolation {
  readonly reason: string;
  /** Set when the call is outside what the registry knows, not just forbidden. */
  readonly gap?: CoverageGap;
}

interface ToolCall {
  id?: string;
  name: string;
  args?: unknown;
}

type Stage = Record<string, unknown>;

const EXPLAIN_METHOD_ARGUMENTS: ReadonlyMap<string, ReadonlySet<string>> =
  new Map([
    ["aggregate", new Set(["pipeline"])],
    ["find", new Set(["filter", "projection", "limit", "sort"])],
    ["count", new Set(["query"])],
  ]);

const MAX_DEPTH = 20;
const EXPLAIN_TOOL = "mongodb__explain";
// The explain tool has no maxTimeMS argument, and executionStats runs the winning plan: 3.6.0 stops it after 120 seconds by
// default, earlier releases let it run to completion, and the hosted release is not known.
const MAX_MEASUREMENTS_PER_RUN = 3;
const AGGREGATE_TOOL = "mongodb__aggregate";
// The server runs each pipeline a second time to count its documents, so the byte cap bounds the result and this bounds the load.
const MAX_DATA_PIPELINES_PER_RUN = 6;
// A result over the platform's 1048576-byte durable write stops the runtime, and the server reads 0 or less as no limit.
// The cap counts BSON bytes; the result, sent as text and again as structured content, measured about six times larger
// for dates and strings full of quotes and up to thirteen times larger for strings of control characters.
const MAX_RESPONSE_BYTES = 65_536;

function deny(reason: string): OperationViolation {
  return { reason };
}

function gap(
  kind: CoverageGap["kind"],
  tool: string,
  detail: string,
): OperationViolation {
  return { reason: `${tool}: ${detail}`, gap: { kind, tool, detail } };
}

const hasKey = (value: unknown, keys: readonly string[]): boolean => hasKeyWhere(value, (name) => keys.includes(name));

function forbiddenStage(pipeline: unknown): string | undefined {
  if (aggregatePipelineWrites(pipeline)) return "$out or $merge";
  if (hasKey(parseJson(pipeline), ["$changeStream"])) return "$changeStream";
  return undefined;
}

/** The first refused field a projection names, or `undefined`. */
function refusedProjectionField(
  spec: Record<string, unknown>,
  refused: ReadonlySet<string>,
): string | undefined {
  return Object.keys(spec).find((path) => refused.has(path.split(".")[0]!));
}

function isInclusionProjection(spec: unknown): spec is Record<string, unknown> {
  if (!isRecord(spec)) return false;
  const entries = Object.entries(spec);
  return (
    entries.length > 0 &&
    entries.every(([field, value]) =>
      field === "_id"
        ? value === 0 || value === 1 || value === false || value === true
        : value === 1 || value === true,
    )
  );
}

function capViolation(tool: string, limit: unknown): OperationViolation | undefined {
  return typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= MAX_RESPONSE_BYTES
    ? undefined
    : deny(`${tool}: needs a responseBytesLimit from 1 to ${MAX_RESPONSE_BYTES}; at the server's default a result can pass the platform's size limit and stop the run.`);
}

interface CheckedPipeline {
  /** A pipeline that reads documents rather than observing the deployment. */
  readonly data: boolean;
}

/** A pipeline's stages, once none writes, opens a change stream or runs server-side JavaScript. */
function readStages(tool: string, value: unknown): Stage[] | OperationViolation {
  const pipeline = parseJson(value);
  if (!Array.isArray(pipeline) || pipeline.length === 0) {
    return gap(
      "unsupported-shape",
      tool,
      "pipeline must be a non-empty array of stages",
    );
  }
  if (!pipeline.every((stage) => isRecord(stage) && Object.keys(stage).length === 1)) {
    return gap(
      "unsupported-shape",
      tool,
      "every pipeline stage must be an object with one stage key",
    );
  }
  const forbidden = forbiddenStage(pipeline);
  if (forbidden) {
    return deny(`${tool}: ${forbidden} writes data or opens a change stream, so it is not allowed anywhere in a pipeline.`);
  }
  if (usesServerJavaScript(pipeline)) {
    return deny(`${tool}: ${SERVER_JAVASCRIPT_REASON}`);
  }
  return pipeline as Stage[];
}

function laterStageViolation(tool: string, later: readonly string[]): OperationViolation | undefined {
  const key = later.find((stage) => !SHAPING_STAGES.has(stage));
  return key === undefined ? undefined : deny(`${tool}: ${key} is not a shaping stage. Stages after the first must be one of ${[...SHAPING_STAGES].join(", ")}.`);
}

function checkDatabasePipeline(tool: string, args: Record<string, unknown>, scope: ReadScope): OperationViolation | undefined {
  const pipeline = readStages(tool, args["pipeline"]);
  if (!Array.isArray(pipeline)) return pipeline;
  const [first, ...later] = pipeline.map((stage) => Object.keys(stage)[0]!) as [string, ...string[]];
  const stage = DATABASE_STAGES.get(first);
  if (stage === undefined) {
    return deny(`${tool}: ${first} is not allowed. The first stage must be one of ${[...DATABASE_STAGES.keys()].join(", ")}.`);
  }
  if (stage.adminOnly && args["database"] !== "admin") {
    return deny(`${tool}: ${first} runs only on the admin database, so pass database "admin".`);
  }
  const database = args["database"] === "admin" ? undefined : databaseViolation(tool, args["database"], scope);
  return laterStageViolation(tool, later) ?? database ?? capViolation(tool, args["responseBytesLimit"]);
}

function databaseViolation(tool: string, database: unknown, scope: ReadScope): OperationViolation | undefined {
  if (typeof database !== "string" || database === "") {
    return deny(`${tool} needs the watched database ${scope.watched} from the config.`);
  }
  if (isReadable(database, scope)) return undefined;
  return scope.scratch.includes(database) ? unreadable(tool, database, scope) : deny(`Database ${database} is not the watched database ${scope.watched}.`);
}

function checkAggregatePipeline(
  tool: string,
  args: Record<string, unknown>,
  fromOwnerChat: boolean,
  owner: Owner,
): CheckedPipeline | OperationViolation {
  const pipeline = readStages(tool, args["pipeline"]);
  if (!Array.isArray(pipeline)) return pipeline;
  const keys = pipeline.map((stage) => Object.keys(stage)[0]!);
  const [first, ...later] = keys as [string, ...string[]];
  if (!OBSERVATION_STAGES.has(first)) {
    if (!fromOwnerChat) {
      return deny(
        `${tool}: ${first} is not an approved observation stage. The first stage must be one of ${[...OBSERVATION_STAGES].join(", ")}. Other pipelines run only in ${owner.possessive} own chat.`,
      );
    }
    const violation = dataStageViolation(tool, pipeline);
    return violation ?? capViolation(tool, args["responseBytesLimit"]) ?? { data: true };
  }
  for (const key of later) {
    if (OBSERVATION_STAGES.has(key)) {
      return deny(`${tool}: ${key} is an observation stage and only the first stage may be one.`);
    }
    const violation = laterStageViolation(tool, [key]);
    if (violation) return violation;
  }
  const refusedFields = BOUNDED_PROJECTION_REFUSED_FIELDS.get(first);
  if (refusedFields) {
    const projection = (pipeline as Stage[])[1]?.["$project"];
    if (!isInclusionProjection(projection)) {
      return deny(
        `${tool}: ${first} must be followed right after by a bounded $project stage that lists the fields to keep.`,
      );
    }
    const refused = refusedProjectionField(projection, refusedFields);
    if (refused) {
      return deny(
        `${tool}: ${first} projection field ${refused} carries query text or client data, so it is not allowed.`,
      );
    }
  }
  return capViolation(tool, args["responseBytesLimit"]) ?? { data: false };
}

/** The first stage, at any depth, that a data pipeline may not use, as a refusal. */
function dataStageViolation(
  tool: string,
  stages: unknown,
  depth = 0,
): OperationViolation | undefined {
  if (depth > MAX_DEPTH) return deny(`${tool}: the pipeline nests deeper than ${MAX_DEPTH} sub-pipelines.`);
  if (!Array.isArray(stages) || !stages.every((stage) => isRecord(stage) && Object.keys(stage).length === 1)) {
    return deny(`${tool}: every pipeline and sub-pipeline must be an array of stages with one stage key each.`);
  }
  for (const stage of stages as Stage[]) {
    const [key, spec] = Object.entries(stage)[0]!;
    if (!DATA_STAGES.has(key)) {
      return deny(
        `${tool}: ${key} is not allowed in a data pipeline. Every stage at every depth must be one of ${[...DATA_STAGES].join(", ")}.`,
      );
    }
    if (key !== "$lookup" && key !== "$unionWith") continue;
    const source = key === "$lookup" ? "from" : "coll";
    const collection = key === "$unionWith" && typeof spec === "string" ? spec : isRecord(spec) ? spec[source] : undefined;
    if (typeof collection !== "string" || collection === "") {
      return deny(`${tool}: ${key} must name a collection of the same database as a string ${source}.`);
    }
    if (hasKey(spec, ["db", "$db"])) {
      return deny(`${tool}: ${key} may not hold a db key anywhere, so it cannot name another database.`);
    }
    if (isRecord(spec) && spec["pipeline"] !== undefined) {
      const violation = dataStageViolation(tool, spec["pipeline"], depth + 1);
      if (violation) return violation;
    }
  }
  return undefined;
}

interface ExplainedMethod {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

function checkExplainMethod(
  tool: string,
  value: unknown,
): ExplainedMethod | OperationViolation {
  const methods = parseJson(value);
  if (!Array.isArray(methods) || methods.length !== 1 || !isRecord(methods[0])) {
    return gap("unsupported-shape", tool, "method must be an array with one method");
  }
  const method = methods[0];
  const name = typeof method["name"] === "string" ? method["name"] : "";
  const allowed = EXPLAIN_METHOD_ARGUMENTS.get(name);
  const methodArgs = parseJson(method["arguments"]);
  if (!allowed || !isRecord(methodArgs)) {
    return gap("unsupported-shape", tool, "method must be aggregate, find or count with arguments");
  }
  const unknown = Object.keys(methodArgs).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    return gap("unknown-argument", tool, `${name} arguments ${unknown.join(", ")} are not in the registry`);
  }
  if (usesServerJavaScript(Object.values(methodArgs).map(parseJson))) {
    return deny(`${tool}: ${SERVER_JAVASCRIPT_REASON}`);
  }
  if (name === "aggregate") {
    const forbidden = forbiddenStage(methodArgs["pipeline"]);
    if (forbidden) {
      return deny(`${tool}: ${forbidden} writes data or opens a change stream, so it is not allowed anywhere in a pipeline.`);
    }
  }
  return { name, arguments: methodArgs };
}

/** What a measurement runs: refused when an aggregate holds a stage that data pipelines may not use. */
function checkMeasuredMethod(
  tool: string,
  value: unknown,
): ExplainedMethod | OperationViolation {
  const method = checkExplainMethod(tool, value);
  if ("reason" in method || method.name !== "aggregate") return method;
  return dataStageViolation(tool, parseJson(method.arguments["pipeline"])) ?? method;
}

// Argument names may come in any order; inside a value, such as a sort, the order of keys changes the query.
function explainedQuery(args: Record<string, unknown>, method: ExplainedMethod): string {
  return JSON.stringify([
    args["database"],
    args["collection"],
    method.name,
    Object.keys(method.arguments).sort().map((key) => [key, parseJson(method.arguments[key])]),
  ]);
}

interface AskedCall {
  readonly call: ToolCall;
  /** What this run had received when the model asked for the call. */
  readonly answered: readonly BaseMessage[];
}

/** This run's tool calls before `callId`, in the order the model asked for them. */
function callsBefore(
  messages: readonly BaseMessage[],
  callId: string | undefined,
): { earlier: AskedCall[]; answered: readonly BaseMessage[] } {
  const run = afterLastHumanMessage(messages);
  const earlier: AskedCall[] = [];
  for (const [index, message] of run.entries()) {
    if (!AIMessage.isInstance(message)) continue;
    const answered = run.slice(0, index);
    for (const call of message.tool_calls ?? []) {
      if (call.id !== undefined && call.id === callId) return { earlier, answered };
      earlier.push({ call, answered });
    }
  }
  return { earlier, answered: run };
}

const isPlanVerbosity = (verbosity: unknown): boolean => verbosity === undefined || verbosity === "queryPlanner";

function hasPlan(answered: readonly BaseMessage[], query: string): boolean {
  const succeeded = new Set(
    answered.flatMap((message) => (ToolMessage.isInstance(message) && message.status !== "error" ? [message.tool_call_id] : [])),
  );
  return callsBefore(answered, undefined).earlier.some(({ call }) => {
    const args = parseJson(call.args);
    if (call.name !== EXPLAIN_TOOL || call.id === undefined || !succeeded.has(call.id)) return false;
    if (!isRecord(args) || !isPlanVerbosity(args["verbosity"])) return false;
    const method = checkExplainMethod(call.name, args["method"]);
    return !("reason" in method) && explainedQuery(args, method) === query;
  });
}

const COUNT_TOOL = "mongodb__count";
const STORAGE_SIZE_TOOL = "mongodb__collection_storage_size";
const INDEXES_TOOL = "mongodb__collection_indexes";
const MAX_MEASURED_DOCUMENTS = 100_000;
// The smallest BSON document is 5 bytes, so a collection no larger than this cannot hold more documents than the bound.
const MAX_MEASURED_BYTES = MAX_MEASURED_DOCUMENTS * 5;
const UNIT_BYTES: Readonly<Record<string, number>> = { bytes: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 };

/** The collections a measured method reads: the one it names, and each one its pipeline joins or unites at any depth. */
function collectionsRead(args: Record<string, unknown>, method: ExplainedMethod): string[] {
  const read = new Set([String(args["collection"])]);
  const walk = (stages: unknown): void => {
    if (!Array.isArray(stages)) return;
    for (const stage of stages as Stage[]) {
      const [key, spec] = Object.entries(stage)[0]!;
      if (key !== "$lookup" && key !== "$unionWith") continue;
      const named = typeof spec === "string" ? spec : isRecord(spec) ? spec[key === "$lookup" ? "from" : "coll"] : undefined;
      if (typeof named === "string") read.add(named);
      if (isRecord(spec)) walk(spec["pipeline"]);
    }
  };
  if (method.name === "aggregate") walk(parseJson(method.arguments["pipeline"]));
  return [...read];
}

const KEPT_READ = "mongodbotRead";

function structuredContentOf(result: ToolMessage): Record<string, unknown> | undefined {
  const text = textOf(result.content);
  const body = parseJson(untrustedBodyOf(text) ?? text);
  const read = isRecord(body) && body["isError"] !== true ? body["structuredContent"] : undefined;
  return isRecord(read) ? read : undefined;
}

const planSkeleton = (explained: unknown) =>
  isRecord(explained) && isRecord(explained["queryPlanner"]) ? { queryPlanner: { winningPlan: planStages(explained["queryPlanner"]["winningPlan"]).map((stage) => ({ stage })) } } : undefined;

/**
 * Keeps what a later call is judged by with the message: deepagents moves a large result's text to a file, and leaves
 * only a notice in the message (createFilesystemMiddleware, deepagents 1.17.3).
 */
function keepRead(tool: string, result: unknown): void {
  if (!ToolMessage.isInstance(result) || result.status === "error") return;
  const read = structuredContentOf(result);
  if (read === undefined) return;
  if (tool === INDEXES_TOOL) {
    const indexes = read["classicIndexes"];
    if (!Array.isArray(indexes)) return;
    result.additional_kwargs[KEPT_READ] = { classicIndexes: indexes.map((index) => (isRecord(index) ? { name: index["name"], key: index["key"] } : {})) };
    return;
  }
  const explained = read["explainResult"];
  const first = isRecord(explained) && Array.isArray(explained["stages"]) ? (explained["stages"] as unknown[])[0] : undefined;
  const cursor = isRecord(first) ? planSkeleton(first["$cursor"]) : undefined;
  result.additional_kwargs[KEPT_READ] = { explainResult: { ...planSkeleton(explained), ...(cursor === undefined ? {} : { stages: [{ $cursor: cursor }] }) } };
}

/** This run's answered calls that name one collection. */
function* readsOf(answered: readonly BaseMessage[], database: unknown, collection: string) {
  for (const { call } of callsBefore(answered, undefined).earlier) {
    const args = parseJson(call.args);
    if (!isRecord(args) || args["database"] !== database || args["collection"] !== collection) continue;
    const result = answered.find((message): message is ToolMessage => ToolMessage.isInstance(message) && message.tool_call_id === call.id);
    if (result === undefined) continue;
    const kept: unknown = result.additional_kwargs?.[KEPT_READ];
    const read = result.status === "error" ? undefined : (kept ?? structuredContentOf(result));
    yield { tool: call.name, args, result, failed: result.status === "error", read: isRecord(read) ? read : undefined };
  }
}

type IndexKeys = Record<string, unknown>;

// JavaScript enumerates array-index properties first, regardless of their order in the original JSON.
const losesOrder = (keys: IndexKeys): boolean => {
  const fields = Object.keys(keys);
  return fields.length > 1 && fields.some((field) => String(Number(field) >>> 0) === field && Number(field) < 4294967295);
};

/**
 * Whether the longer keys start with the shorter ones, all in the same direction or all reversed. Hashed, text and geo
 * keys match only themselves. Ported from mongodb-diagnose at ca545e5 (gateway/referee.py covers), as is `servesEveryQuery`.
 */
function covers(longer: IndexKeys, shorter: IndexKeys): boolean {
  const have = Object.entries(longer);
  const want = Object.entries(shorter);
  if (have.length < want.length || losesOrder(longer)) return false;
  const reversed = new Set<boolean>();
  for (const [at, [field, direction]] of want.entries()) {
    const [name, other] = have[at]!;
    if (name !== field) return false;
    if (typeof direction === "number" && typeof other === "number") reversed.add(direction * other < 0);
    else if (direction !== other) return false;
  }
  return reversed.size <= 1;
}

const isSpecialKey = (keys: IndexKeys): boolean => Object.entries(keys).some(([field, direction]) => typeof direction !== "number" || field.includes("$**"));

/** No option that makes the index hold less, or order differently, than its keys say. A TTL index holds every document. */
const servesEveryQuery = (spec: Record<string, unknown>): boolean =>
  !spec["sparse"] && !spec["hidden"] && ["partialFilterExpression", "collation", "wildcardProjection"].every((option) => spec[option] === undefined);

/**
 * createIndex fails with IndexOptionsConflict beside an index on the same keys that differs only in being hidden,
 * whatever the name; one that is unique, sparse, partial or has a collation or a wildcard projection is another index to it (MongoDB 9.0.9).
 */
const refusesTwin = (spec: Record<string, unknown>): boolean =>
  !spec["unique"] && !spec["sparse"] && ["partialFilterExpression", "collation", "wildcardProjection"].every((option) => spec[option] === undefined);

const readsIndexStats = (tool: string, args: Record<string, unknown>): boolean => {
  const pipeline = parseJson(args["pipeline"]);
  return tool === AGGREGATE_TOOL && Array.isArray(pipeline) && isRecord(pipeline[0]) && "$indexStats" in pipeline[0];
};

/** The options of each index by name, from this run's $indexStats reads that no later stage could have written itself. */
function indexSpecs(answered: readonly BaseMessage[], database: string, collection: string): ReadonlyMap<string, Record<string, unknown>> {
  const specs = new Map<string, Record<string, unknown>>();
  for (const { tool, args, read } of readsOf(answered, database, collection)) {
    if (!readsIndexStats(tool, args)) continue;
    if (!(parseJson(args["pipeline"]) as unknown[]).slice(1).every((stage) => isRecord(stage) && ["$match", "$sort", "$limit"].includes(Object.keys(stage)[0]!))) continue;
    for (const row of Array.isArray(read?.["documents"]) ? read["documents"] : []) {
      if (isRecord(row) && typeof row["name"] === "string" && isRecord(row["spec"])) specs.set(row["name"], row["spec"]);
    }
  }
  return specs;
}

interface ListedIndex {
  readonly name: string;
  readonly key: IndexKeys;
}

const inMongosh = (database: string, collection: string): string => `db.getSiblingDB(${JSON.stringify(database)}).getCollection(${JSON.stringify(collection)})`;

/** Why an index the collection already has leaves nothing for one on these keys to do, or `undefined`. An index whose options were not read is no cover. */
function coveredReason(keys: IndexKeys, existing: readonly ListedIndex[], specs: ReadonlyMap<string, Record<string, unknown>>, shell: string, refusedStats: boolean): string | undefined {
  let unread: string | undefined;
  for (const { name, key } of existing) {
    if (!covers(key, keys)) continue;
    const same = JSON.stringify(key) === JSON.stringify(keys);
    const index = `Index ${JSON.stringify(name)} ${JSON.stringify(key)}`;
    if (isSpecialKey(key) && !same) continue;
    const spec = specs.get(name);
    if (spec === undefined) {
      unread ??= `${index} starts with these keys, but the index list does not say whether it is partial, sparse, hidden or has a collation, and such an index would not replace the new one. Read that with mongodb__aggregate, pipeline ${JSON.stringify([{ $indexStats: {} }, { $match: { name } }])}, wait for its answer, then propose again.`;
    } else if (servesEveryQuery(spec)) {
      return `${index} already starts with these keys, so it can serve the same queries. If one of them still scans, explain it: a missing index is not the cause.`;
    } else if (!same || !refusesTwin(spec)) {
      continue;
    } else if (spec["hidden"]) {
      return `${index} has the same keys and is hidden, and MongoDB refuses a second one. To use it again, the owner can run ${shell}.unhideIndex(${JSON.stringify(name)}) in mongosh. Ask why it was hidden first.`;
    }
  }
  return refusedStats ? undefined : unread;
}

// Under this many documents a scan is already cheap, as mongodb-diagnose judges it (gateway/referee.py create).
const SMALL_COLLECTION = 1000;
// "A single collection can have no more than 64 indexes" (reference/limits).
const MAX_INDEXES = 64;

/** The documents this run last counted in a standard collection. A time series collection counts its buckets, and has no _id index. */
function countedDocuments(answered: readonly BaseMessage[], database: string, collection: string, existing: readonly ListedIndex[]): number | undefined {
  if (!existing.some(({ name }) => name === "_id_")) return undefined;
  return [...readsOf(answered, database, collection)].flatMap(({ tool, args, read }) => (read === undefined ? [] : (wholeCount(tool, args, read) ?? []))).at(-1);
}

/** Whether a pipeline joins the collection, at any depth. */
function joinsFrom(value: unknown, collection: string): boolean {
  if (Array.isArray(value)) return value.some((item) => joinsFrom(item, collection));
  if (!isRecord(value)) return false;
  return Object.entries(value).some(([key, spec]) => ((key === "$lookup" || key === "$graphLookup") && isRecord(spec) && spec["from"] === collection) || joinsFrom(spec, collection));
}

/** Whether a pipeline this run ran or explained reads the collection once for each document of another one. */
function joinedInRun(answered: readonly BaseMessage[], database: string, collection: string): boolean {
  return callsBefore(answered, undefined).earlier.some(({ call }) => {
    const args = parseJson(call.args);
    if ((call.name !== AGGREGATE_TOOL && call.name !== EXPLAIN_TOOL) || !isRecord(args) || args["database"] !== database) return false;
    const result = answered.find((message) => ToolMessage.isInstance(message) && message.tool_call_id === call.id) as ToolMessage | undefined;
    if (result === undefined || result.status === "error") return false;
    if (call.name === AGGREGATE_TOOL) return joinsFrom(parseJson(args["pipeline"]), collection);
    const method = checkExplainMethod(call.name, args["method"]);
    return !("reason" in method) && joinsFrom(parseJson(method.arguments["pipeline"]), collection);
  });
}

/** Whether a call proposes an index on a collection that `joinedInRun` holds for. */
function proposesJoinedIndex({ id, name, args }: ToolCall, messages: readonly BaseMessage[]): boolean {
  const proposal = name === PROPOSE_WRITE_TOOL ? parseJson(args) : undefined;
  if (!isRecord(proposal) || typeof proposal["tool"] !== "string" || canonicalWriteTool(proposal["tool"]) !== "create-index") return false;
  const index = parseJson(proposal["arguments"]);
  return isRecord(index) && joinedInRun(callsBefore(messages, id).answered, String(index["database"]), String(index["collection"]));
}

interface QueryShape {
  readonly equal: Set<string>;
  /** The fields it sorts by, in order, with their directions. */
  readonly sort: Map<string, unknown>;
  readonly range: Set<string>;
  /** False where a part that was not read could use an index too. */
  whole: boolean;
}

const RANGE_OPERATORS: ReadonlySet<string> = new Set(["$gt", "$gte", "$lt", "$lte", "$regex", "$ne", "$nin", "$not", "$exists", "$type", "$elemMatch", "$all", "$size", "$mod"]);
// Up to this many values MongoDB merges the parts of a $in in sort order; one more and it sorts in memory (MongoDB 9.0.9, tutorial/equality-sort-range-guideline).
const MAX_EQUALITY_VALUES = 200;

/** Sorts a filter's fields into those tested for equality and the others, as mongodb-diagnose does at ca545e5 (gateway/shapes.py). */
function readFilter(filter: unknown, shape: QueryShape): void {
  if (!isRecord(filter)) return;
  for (const [field, test] of Object.entries(filter)) {
    if (field === "$and" && Array.isArray(test)) for (const part of test) readFilter(part, shape);
    else if (field.startsWith("$")) shape.whole &&= field === "$comment";
    else {
      // A value may be an Extended JSON object, such as {"$date": ...}, which is no operator.
      const among = isRecord(test) && Array.isArray(test["$in"]) ? test["$in"].length : 0;
      const ranged = among > MAX_EQUALITY_VALUES || (isRecord(test) && Object.keys(test).some((name) => RANGE_OPERATORS.has(name)));
      (ranged ? shape.range : shape.equal).add(field);
    }
  }
}

// Stages after the leading $match and $sort that no index of the collection could serve instead.
const NEUTRAL_STAGES: ReadonlySet<string> = new Set(["$limit", "$skip", "$project", "$unset", "$addFields", "$set", "$count", "$lookup", "$unwind"]);

/** The shape of an explained find or count, or of a pipeline's leading $match and $sort stages. */
function queryShape({ name, arguments: args }: ExplainedMethod): QueryShape {
  const shape: QueryShape = { equal: new Set(), sort: new Map(), range: new Set(), whole: true };
  const sortBy = (sort: unknown) => isRecord(sort) && Object.entries(sort).forEach(([field, direction]) => shape.sort.set(field, direction));
  if (name === "find") {
    readFilter(parseJson(args["filter"]), shape);
    sortBy(parseJson(args["sort"]));
  } else if (name === "count") {
    readFilter(parseJson(args["query"]), shape);
  } else {
    const pipeline = parseJson(args["pipeline"]);
    const stages = Array.isArray(pipeline) ? (pipeline as Stage[]) : [];
    const end = stages.findIndex((stage) => stage["$match"] === undefined);
    const rest = end === -1 ? [] : stages.slice(end);
    for (const stage of stages.slice(0, stages.length - rest.length)) readFilter(stage["$match"], shape);
    sortBy(rest[0]?.["$sort"]);
    shape.whole &&= rest.slice(rest[0]?.["$sort"] === undefined ? 0 : 1).every((stage) => NEUTRAL_STAGES.has(Object.keys(stage)[0]!));
  }
  return shape;
}

const ORDER_ADVICE = "If this index is for another query, propose exactly the same again.";

/**
 * What to change in the keys for one query, or `undefined` when they fit: every equality field, then the sort in its own
 * sequence, then the ranges (tutorial/equality-sort-range-guideline; mongodb-diagnose at ca545e5, gateway/referee.py create).
 */
function betterKeys(keys: IndexKeys, { equal, sort, range }: QueryShape): string | undefined {
  const fields = Object.keys(keys);
  const place = (field: string): number => (equal.has(field) ? 0 : sort.has(field) ? 1 : range.has(field) ? 2 : 3);
  const sorted = [...sort].filter(([field, direction]) => !equal.has(field) && typeof direction === "number");
  const sorts = sorted.some(([field]) => field in keys);
  const at = (rank: number) => fields.filter((field) => place(field) === rank).map((field) => [field, keys[field]]);
  const absent = [...equal].filter((field) => !(field in keys));
  const better = JSON.stringify(Object.fromEntries([...at(0), ...absent.map((field) => [field, 1]), ...(sorts ? sorted : []), ...at(2), ...at(3)]));
  if (absent.length) return `A query you explained also tests ${absent.join(", ")} for equality, and this index leaves it out. With it: ${better}.`;
  const early = fields.findIndex((field, index) => place(field) < 3 && fields.slice(index + 1).some((later) => place(later) < place(field)));
  if (early !== -1) {
    const first = fields[early]!;
    const late = fields.slice(early + 1).filter((field) => place(field) < place(first));
    const equality = late.filter((field) => equal.has(field));
    if (equality.length) return `A query you explained tests ${equality.join(", ")} for equality, and this index puts ${first} before it. Equality fields must come first, then usually the sort and the range fields: ${better}.`;
    return `A query you explained sorts by ${late.join(", ")}, and this index puts ${first}, a range, before it, so the sort is done in memory. The usual order is equality, sort, range: ${better}. A range that leaves few documents can go first.`;
  }
  const after = Object.fromEntries(Object.entries(keys).filter(([field]) => !equal.has(field)));
  if (!sorts || covers(after, Object.fromEntries(sorted))) return undefined;
  return `A query you explained sorts by ${JSON.stringify(Object.fromEntries(sort))}, and this index cannot give that order, so the sort is done in memory. An index gives a sort in its own sequence and directions, or fully reversed: ${better}.`;
}

/** Whether this run was already given such advice on exactly this proposal. */
function alreadyAdvised(input: unknown, answered: readonly BaseMessage[]): boolean {
  return callsBefore(answered, undefined).earlier.some(({ call }) => {
    const args = parseJson(call.args);
    if (call.name !== PROPOSE_WRITE_TOOL || !isRecord(args) || JSON.stringify(parseJson(args["arguments"])) !== JSON.stringify(input)) return false;
    return answered.some((message) => ToolMessage.isInstance(message) && message.tool_call_id === call.id && textOf(message.content).includes(ORDER_ADVICE));
  });
}

/** Advice on the keys when they fit none of the queries this run explained on the collection. Given once, since the index may be for another query. */
function keyAdvice(keys: IndexKeys, input: unknown, answered: readonly BaseMessage[], database: string, collection: string): string | undefined {
  // What a text, geo, hashed or wildcard index serves does not show in the fields of a query.
  if (isSpecialKey(keys)) return undefined;
  const first = Object.keys(keys)[0]!;
  const shapes = [...readsOf(answered, database, collection)].flatMap(({ tool, args, read }) => {
    const method = tool === EXPLAIN_TOOL && read !== undefined ? checkExplainMethod(tool, args["method"]) : undefined;
    return method === undefined || "reason" in method ? [] : [queryShape(method)];
  });
  const fieldsOf = ({ equal, sort, range }: QueryShape) => [...equal, ...sort.keys(), ...range];
  // A test on an array of documents, such as $elemMatch, can use an index on a field inside them.
  const uses = (field: string) => field === first || first.startsWith(`${field}.`);
  const served = shapes.filter((shape) => fieldsOf(shape).some(uses));
  let advice: string | undefined;
  for (const shape of served) {
    advice = betterKeys(keys, shape);
    if (advice === undefined) return undefined;
  }
  if (!served.length && shapes.some((shape) => fieldsOf(shape).length) && shapes.every(({ whole }) => whole) && !joinedInRun(answered, database, collection)) {
    advice = `None of the queries you explained on this collection filters or sorts on ${first}, the first key of this index, so none of them would use it.`;
  }
  return advice === undefined || alreadyAdvised(input, answered) ? undefined : `${advice} ${ORDER_ADVICE}`;
}

/** A unique or TTL index does its work whether or not a query uses it, so no usage count can make a scheduled run drop one. */
function dropProposalViolation(input: unknown, answered: readonly BaseMessage[]): OperationViolation | undefined {
  const args = parseJson(input);
  if (!isRecord(args)) return undefined;
  const { database, collection, indexName } = args as Record<string, string>;
  const spec = indexSpecs(answered, database!, collection!).get(indexName!);
  const work = spec?.["unique"] ? "unique: it refuses duplicate values" : spec?.["expireAfterSeconds"] !== undefined ? "a TTL index: it deletes expired documents" : undefined;
  return work && deny(`No card recorded. Index ${JSON.stringify(indexName)} is ${work} whether or not a query uses it. Keep it unless the owner asks to drop it.`);
}

function indexProposalViolation(input: unknown, answered: readonly BaseMessage[], fromOwnerChat: boolean): OperationViolation | undefined {
  const args = parseJson(input);
  if (!isRecord(args) || typeof args["collection"] !== "string" || typeof args["database"] !== "string") return deny("Name the database and collection for create-index.");
  const { database, collection } = args as { database: string; collection: string };
  const definitions = args["definition"];
  // The tool refuses two (mongodb-mcp-server 3.6.0); older releases built the first and said nothing of the second.
  if (!Array.isArray(definitions) || definitions.length !== 1) return deny("Give exactly one index definition for create-index, with its keys in order. Propose each index on its own.");
  if (definitions.every((definition) => isRecord(definition) && (definition["type"] === "search" || definition["type"] === "vectorSearch"))) return undefined;
  const latest = [...readsOf(answered, database, collection)].filter(({ tool }) => tool === INDEXES_TOOL).at(-1);
  const indexes = latest?.read?.["classicIndexes"];
  const missing = "No card recorded. I could not verify existing indexes. Call mongodb__collection_indexes for this database and collection in this turn and wait for a complete result before proposing create-index.";
  if (!Array.isArray(indexes)) return deny(missing);
  const existing: ListedIndex[] = [];
  for (const index of indexes) {
    if (!isRecord(index) || typeof index["name"] !== "string" || !index["name"] || !isRecord(index["key"]) || !Object.keys(index["key"]).length) return deny(missing);
    existing.push({ name: index["name"], key: index["key"] });
  }
  const specs = indexSpecs(answered, database, collection);
  // Where the server refuses $indexStats, only the runner's own read can tell, and its card says when it could not.
  const refusedStats = [...readsOf(answered, database, collection)].some(({ tool, args: asked, failed }) => failed && readsIndexStats(tool, asked));
  const shell = inMongosh(database, collection);
  for (const definition of definitions) {
    if (!isRecord(definition)) return deny("No card recorded. Give an index definition.");
    if (definition["type"] === "search" || definition["type"] === "vectorSearch") continue;
    const keys = definition["keys"];
    if (!isRecord(keys) || !Object.keys(keys).length) return deny("No card recorded. Give the ordered keys for this classic index.");
    if (losesOrder(keys)) return deny("No card recorded. I cannot verify the order of numeric field names in a compound index.");
    // The create-index tool passes on the keys and the name and drops the rest without a word (mongodb-mcp-server 3.6.0).
    const { type: _type, keys: _keys, ...options } = definition;
    if (Object.keys(options).length) {
      return deny(`No card recorded. The create-index tool cannot set ${Object.keys(options).join(", ")}: it would build a plain index without a word. Give the owner the command to run in mongosh: ${shell}.createIndex(${JSON.stringify(keys)}, ${JSON.stringify(options)})`);
    }
    const covered = coveredReason(keys, existing, specs, shell, refusedStats);
    if (covered) return deny("No card recorded. " + covered);
    const name = args["name"] ?? Object.entries(keys).map(([field, kind]) => `${field}_${String(kind)}`).join("_");
    if (existing.some((index) => index.name === name)) return deny(`No card recorded. An index named ${JSON.stringify(name)} already exists, so MongoDB would build nothing under that name. Propose it again with another "name".`);
    if (existing.length >= MAX_INDEXES) return deny(`No card recorded. ${database}.${collection} already has ${existing.length} indexes, the most MongoDB allows. One must go first: look for an unused or redundant one.`);
    const documents = countedDocuments(answered, database, collection, existing);
    // An owner who designs a collection creates its indexes while it is empty; the runner's card says what that gains today.
    if (!fromOwnerChat && documents !== undefined && documents < SMALL_COLLECTION && !joinedInRun(answered, database, collection)) {
      return deny(`No card recorded. ${database}.${collection} holds ${documents} documents. Reading all of them once is cheap, and every index costs work on writes. If a $lookup or $graphLookup reads it for each document of another collection, explain that pipeline and propose the index again. Otherwise propose it if the collection grows to ${SMALL_COLLECTION.toLocaleString("en-US")} or more. An owner who wants it now can run ${shell}.createIndex(${JSON.stringify(keys)}) in mongosh.`);
    }
    const advice = keyAdvice(keys, args, answered, database, collection);
    if (advice) return deny("No card recorded. " + advice);
  }
  return undefined;
}

// MongoDB creates no _id index for a time series collection, and a standard view's general indexes cannot be listed
// (core/timeseries/timeseries-limitations, core/views). Neither is bounded by a size read: a view's count says nothing
// of what it scans, and a time series collection's size is that of compressed buckets.
function kindRead(answered: readonly BaseMessage[], database: unknown, collection: string): "standard" | "no-id-index" | "unreadable" | "unread" {
  let found: "no-id-index" | "unreadable" | "unread" = "unread";
  for (const { tool, failed, read } of readsOf(answered, database, collection)) {
    if (tool !== INDEXES_TOOL) continue;
    if (failed) {
      if (found === "unread") found = "unreadable";
      continue;
    }
    const indexes = read?.["classicIndexes"];
    if (!Array.isArray(indexes)) continue;
    if (indexes.some((index) => isRecord(index) && index["name"] === "_id_")) return "standard";
    found = "no-id-index";
  }
  return found;
}

// $collStats with count: "The count is based on the collection's metadata", one document, or one per shard
// (operator/aggregation/collStats). No stage may follow it, since one could write the number itself.
const METADATA_COUNT = '[{"$collStats":{"count":{}}}]';

/** The documents a metadata count of this run found, when its result is whole. */
function metadataCount(args: Record<string, unknown>, read: Record<string, unknown>): number | undefined {
  if (JSON.stringify(parseJson(args["pipeline"])) !== METADATA_COUNT) return undefined;
  const { documents, count, appliedLimits } = read;
  if (!Array.isArray(documents) || documents.length === 0 || count !== documents.length) return undefined;
  if (!Array.isArray(appliedLimits) || appliedLimits.length > 0) return undefined;
  const namespace = `${String(args["database"])}.${String(args["collection"])}`;
  let total = 0;
  for (const document of documents) {
    if (!isRecord(document) || document["ns"] !== namespace) return undefined;
    // The server writes a long over the 32-bit range as canonical Extended JSON.
    const shard = isRecord(document["count"]) ? Number(document["count"]["$numberLong"]) : document["count"];
    if (typeof shard !== "number" || !Number.isFinite(shard)) return undefined;
    total += shard;
  }
  return total;
}

type SizeRead = "within" | "counted-above" | "stored-above" | "unread";

/** The documents a read of the whole collection counted, or `undefined` for any other read. */
function wholeCount(tool: string, args: Record<string, unknown>, read: Record<string, unknown>): number | undefined {
  const query = parseJson(args["query"]);
  const whole = query === undefined || (isRecord(query) && Object.keys(query).length === 0);
  const documents = tool === COUNT_TOOL && whole ? read["count"] : tool === AGGREGATE_TOOL ? metadataCount(args, read) : undefined;
  return typeof documents === "number" ? documents : undefined;
}

/** Whether a read of this run puts the collection within the bound, counts it above, or only its bytes do not settle it. */
function sizeRead(answered: readonly BaseMessage[], database: unknown, collection: string): SizeRead {
  let found: Exclude<SizeRead, "within"> = "unread";
  for (const { tool, args, read } of readsOf(answered, database, collection)) {
    if (read === undefined) continue;
    if (tool === STORAGE_SIZE_TOOL) {
      const size = read["size"];
      if (typeof size !== "number") continue;
      if (size * (UNIT_BYTES[String(read["units"])] ?? Number.POSITIVE_INFINITY) <= MAX_MEASURED_BYTES) return "within";
      if (found === "unread") found = "stored-above";
      continue;
    }
    const documents = wholeCount(tool, args, read);
    if (documents === undefined) continue;
    if (documents <= MAX_MEASURED_DOCUMENTS) return "within";
    found = "counted-above";
  }
  return found;
}

// The kind comes first: counting a view runs its pipeline, and a count with no query scans, so no refusal asks for one.
function boundViolation(tool: string, args: Record<string, unknown>, method: ExplainedMethod, answered: readonly BaseMessage[]): OperationViolation | undefined {
  const database = args["database"];
  for (const collection of collectionsRead(args, method)) {
    const violation = kindViolation(tool, database, collection, kindRead(answered, database, collection));
    if (violation) return violation;
    const size = sizeRead(answered, database, collection);
    if (size === "within") continue;
    const bound = MAX_MEASURED_DOCUMENTS.toLocaleString("en-US");
    const unshown = `does not show ${String(database)}.${collection} holds at most ${bound} documents`;
    if (size === "counted-above") {
      return deny(`${tool}: executionStats runs the query, and the count read ${unshown}. Answer from the queryPlanner explain and say the query was not measured.`);
    }
    const read = size === "stored-above" ? `and the storage size read ${unshown}` : `and it runs only on collections of at most ${bound} documents`;
    return deny(
      `${tool}: executionStats runs the query, ${read}. Read the metadata count: call mongodb__aggregate with database "${String(database)}", collection "${collection}", pipeline ${METADATA_COUNT} and responseBytesLimit ${MAX_RESPONSE_BYTES}, wait for its answer, then ask again.`,
    );
  }
  return undefined;
}

function kindViolation(tool: string, database: unknown, collection: string, kind: ReturnType<typeof kindRead>): OperationViolation | undefined {
  const name = `${String(database)}.${collection}`;
  const unmeasured = "Answer from the queryPlanner explain and say the query was not measured.";
  if (kind === "standard") return undefined;
  if (kind === "unread") {
    return deny(
      `${tool}: executionStats runs the query, so show first that ${name} is a standard collection: call mongodb__collection_indexes with database "${String(database)}", collection "${collection}", wait for its answer, then ask again.`,
    );
  }
  if (kind === "unreadable") {
    return deny(`${tool}: executionStats runs the query, and the index list of ${name} could not be read, as a view's cannot, so it is not measured. ${unmeasured}`);
  }
  return deny(`${tool}: executionStats runs the query, and ${name} lists no _id_ index, as a time series collection does not, so it is not measured. ${unmeasured}`);
}

// A count reads every document its plan visits, and MongoDBot sets no time limit on it. It runs when the same read was explained at
// queryPlanner, which runs nothing, and the winning plan reaches its documents through an index, or when every
// collection it reads is a standard one within the bound. Stage names: reference/explain-results.
const INDEX_STAGES: ReadonlySet<string> = new Set(["IXSCAN", "COUNT_SCAN", "EXPRESS_IXSCAN", "EXPRESS_CLUSTERED_IXSCAN", "CLUSTERED_IXSCAN"]);
// Parts of a plan that hold the query's own words, where a field may be called "stage".
const PLAN_VALUES: ReadonlySet<string> = new Set(["filter", "parsedQuery", "indexBounds", "keyPattern", "slotBasedPlan"]);

function planStages(plan: unknown, depth = 0, found: string[] = []): string[] {
  // Too deep to read whole is read as a scan.
  if (depth > MAX_DEPTH * 2) return [...found, "COLLSCAN"];
  if (Array.isArray(plan)) for (const part of plan) planStages(part, depth + 1, found);
  else if (isRecord(plan)) {
    if (typeof plan["stage"] === "string") found.push(plan["stage"]);
    for (const [key, part] of Object.entries(plan)) if (!PLAN_VALUES.has(key)) planStages(part, depth + 1, found);
  }
  return found;
}

const winningPlanOf = (explained: unknown): unknown => (isRecord(explained) && isRecord(explained["queryPlanner"]) ? explained["queryPlanner"]["winningPlan"] : undefined);

function usesAnIndex(method: ExplainedMethod, explained: unknown): boolean {
  // A pipeline the query system does not run whole explains as stages with its plan in $cursor; so does a view's count,
  // whose plan says nothing of what the view then does, so a count is read from the top alone.
  const first = isRecord(explained) && Array.isArray(explained["stages"]) ? (explained["stages"] as unknown[])[0] : undefined;
  const plan = winningPlanOf(explained) ?? (method.name === "aggregate" && isRecord(first) ? winningPlanOf(first["$cursor"]) : undefined);
  const stages = planStages(plan);
  return !stages.includes("COLLSCAN") && stages.some((stage) => INDEX_STAGES.has(stage));
}

/** Whether the latest queryPlanner explain of exactly this read, in this run, reaches it through an index. */
function explainedByIndex(answered: readonly BaseMessage[], database: unknown, collection: string, method: ExplainedMethod): boolean {
  const wanted = explainedQuery({ database, collection }, method);
  let found = false;
  for (const { tool, args, read } of readsOf(answered, database, collection)) {
    if (tool !== EXPLAIN_TOOL || read === undefined || !isPlanVerbosity(args["verbosity"])) continue;
    const explained = checkExplainMethod(tool, args["method"]);
    if (!("reason" in explained) && explainedQuery(args, explained) === wanted) found = usesAnIndex(explained, read["explainResult"]);
  }
  return found;
}

const COUNTING_STAGES: ReadonlySet<string> = new Set(["$count", "$group", "$bucket", "$bucketAuto", "$sortByCount"]);

/** Whether a pipeline counts or groups what it reads, in any sub-pipeline too. */
function countsRows(stages: unknown): boolean {
  return (
    Array.isArray(stages) &&
    (stages as Stage[]).some((stage) =>
      Object.entries(stage).some(([key, spec]) => COUNTING_STAGES.has(key) || ((key === "$lookup" || key === "$unionWith") && isRecord(spec) && countsRows(spec["pipeline"]))),
    )
  );
}

/** Whether a call to the count tool names no query, so that it counts every document. */
const countsEveryDocument = (args: Record<string, unknown>): boolean => {
  const query = parseJson(args["query"]);
  return query === undefined || (isRecord(query) && Object.keys(query).length === 0);
};

/** The method that explains a call which counts what it reads: a count, or a data pipeline that counts or groups. */
function countingMethod(name: string, args: Record<string, unknown>, data: boolean): ExplainedMethod | undefined {
  if (name === COUNT_TOOL) return { name: "count", arguments: { query: countsEveryDocument(args) ? {} : parseJson(args["query"]) } };
  const pipeline = parseJson(args["pipeline"]);
  return data && countsRows(pipeline) ? { name: "aggregate", arguments: { pipeline } } : undefined;
}

function countViolation(tool: string, args: Record<string, unknown>, method: ExplainedMethod, answered: readonly BaseMessage[]): OperationViolation | undefined {
  const database = args["database"];
  const collection = String(args["collection"]);
  const collections = collectionsRead(args, method);
  // A count of every document visits every document whatever its plan, so only the size can show it is small. The plan
  // of a pipeline that joins or unites says nothing sure of the other side's reads, also where that is the same collection.
  const every = tool === COUNT_TOOL && countsEveryDocument(args);
  const planShows = !hasKey(method.arguments["pipeline"], ["$lookup", "$unionWith"]);
  if (!every && planShows && explainedByIndex(answered, database, collection, method)) return undefined;
  const unbounded = collections.find((name) => kindRead(answered, database, name) !== "standard" || sizeRead(answered, database, name) !== "within");
  if (unbounded === undefined) return undefined;
  const namespace = `${String(database)}.${unbounded}`;
  const bound = MAX_MEASURED_DOCUMENTS.toLocaleString("en-US");
  if (every) {
    const refusedEvery = `${tool}: this counts every document and MongoDBot sets no time limit on it, so it needs a read of this run showing ${namespace} is a standard collection of at most ${bound} documents.`;
    if (sizeRead(answered, database, unbounded) === "counted-above") {
      return deny(`${refusedEvery} It is larger, so answer with the metadata count already read and say it is the collection's metadata count, which can differ from the documents it holds, not a count of them.`);
    }
    return deny(
      `${refusedEvery} Show the size: call mongodb__collection_indexes for ${namespace}, and mongodb__aggregate on it with pipeline ${METADATA_COUNT} and responseBytesLimit ${MAX_RESPONSE_BYTES}. If it holds more, answer with that metadata count and say it is the collection's metadata count.`,
    );
  }
  const refused = `${tool}: this counts or groups what it reads and MongoDBot sets no time limit on it, so it needs a plan that uses an index or a read of this run showing ${namespace} is a standard collection of at most ${bound} documents.`;
  if (sizeRead(answered, database, unbounded) === "counted-above") {
    return deny(`${refused} The count read does not show that, so unless a queryPlanner explain of this same read (mongodb__explain) shows an index, say it was not counted.`);
  }
  const explain = planShows ? `Call mongodb__explain with database "${String(database)}", collection "${collection}", method ${JSON.stringify([method])} and verbosity "queryPlanner", wait for its answer, then ask again if the winning plan uses an index. Otherwise show` : "Show";
  return deny(
    `${refused} ${explain} the size: call mongodb__collection_indexes for ${namespace}, and mongodb__aggregate on it with pipeline ${METADATA_COUNT} and responseBytesLimit ${MAX_RESPONSE_BYTES}. If neither allows it, say it was not counted.`,
  );
}

/** Whether an earlier call was a measurement that could run, and so counts against the run's bound. */
function isMeasurement({ call, answered }: AskedCall): boolean {
  const args = parseJson(call.args);
  if (call.name !== EXPLAIN_TOOL || !isRecord(args) || args["verbosity"] !== "executionStats") return false;
  const method = checkMeasuredMethod(call.name, args["method"]);
  return !("reason" in method) && hasPlan(answered, explainedQuery(args, method)) && boundViolation(call.name, args, method, answered) === undefined;
}

function checkExplain(
  tool: string,
  args: Record<string, unknown>,
  run: RunView,
): OperationViolation | undefined {
  const verbosity = args["verbosity"];
  if (isPlanVerbosity(verbosity)) {
    const method = checkExplainMethod(tool, args["method"]);
    return "reason" in method ? method : undefined;
  }
  if (verbosity !== "executionStats") {
    return deny(
      `${tool}: verbosity ${JSON.stringify(verbosity)} is not allowed. Use queryPlanner or executionStats (executionStats only in ${run.owner.possessive} own chat).`,
    );
  }
  if (!run.fromOwnerChat) {
    return deny(
      `${tool}: executionStats runs the query, so it runs only in ${run.owner.possessive} own chat. Use queryPlanner here.`,
    );
  }
  const method = checkMeasuredMethod(tool, args["method"]);
  if ("reason" in method) return method;
  const { earlier, answered } = callsBefore(run.messages, run.callId);
  if (!hasPlan(answered, explainedQuery(args, method))) {
    return deny(
      `${tool}: run the same explain at queryPlanner first (same database, collection, method and arguments), read its plan, then ask for executionStats only if the question is about speed.`,
    );
  }
  const unbounded = boundViolation(tool, args, method, answered);
  if (unbounded) return unbounded;
  if (earlier.filter(isMeasurement).length >= MAX_MEASUREMENTS_PER_RUN) {
    return deny(
      `${tool}: at most ${MAX_MEASUREMENTS_PER_RUN} executionStats explains in a run. Answer from what was measured, or say what was not.`,
    );
  }
  return undefined;
}

/** What the policy needs to know about the run a call comes from. */
interface RunView {
  readonly messages: readonly BaseMessage[];
  readonly callId: string | undefined;
  readonly fromOwnerChat: boolean;
  readonly owner: Owner;
}

const ADVISOR_OPERATIONS = ["suggestedIndexes", "dropIndexSuggestions", "slowQueryLogs", "schemaSuggestions"];

/**
 * These four Performance Advisor operations are read-only advice for the watched
 * cluster, so all are allowed. Omitted `operations` means these four (mongodb-mcp-server at
 * v3.6.0, tools-atlas/src/tools/read/getPerformanceAdvisor.ts:29-34, 58-63).
 * Of them `namespaces` filters only `slowQueryLogs` (69-74, 115-124), so the
 * watched-database namespaces are still required whenever the slow query log
 * is asked for. 3.6.0 adds `queryShapeInsights`, refused here: without
 * `namespaces` it covers every database.
 */
function checkAdvisorOperations(
  tool: string,
  value: unknown,
): { operations: string[] } | OperationViolation {
  if (value === undefined) return { operations: ADVISOR_OPERATIONS };
  const operations = parseJson(value);
  if (
    Array.isArray(operations) &&
    operations.length > 0 &&
    operations.every((item) => typeof item === "string" && ADVISOR_OPERATIONS.includes(item))
  ) {
    return { operations: operations as string[] };
  }
  return deny(
    `${tool}: operations must be a non-empty list of ${ADVISOR_OPERATIONS.join(", ")}.`,
  );
}

/** The databases a read tool may name in this run. */
interface ReadScope {
  readonly watched: string;
  readonly scratch: readonly string[];
  readonly fromOwnerChat: boolean;
  readonly owner: Owner;
}

const isReadable = (database: unknown, scope: ReadScope): boolean =>
  database === scope.watched || (scope.fromOwnerChat && scope.scratch.includes(database as string));

function unreadable(subject: string, database: string, scope: ReadScope): OperationViolation {
  return scope.scratch.includes(database)
    ? deny(`${subject}: the scratch database ${database} is readable only in ${scope.owner.possessive} own chat.`)
    : deny(`${subject} is not in the watched database ${scope.watched}.`);
}

function checkNamespaces(
  tool: string,
  value: unknown,
  scope: ReadScope,
): OperationViolation | undefined {
  const namespaces = parseJson(value);
  const retry = `Pass ${scope.watched}.<collection> for each collection, one collection per call, with names from mongodb__list_collections. suggestedIndexes, dropIndexSuggestions and schemaSuggestions need no namespaces.`;
  if (namespaces === undefined || (Array.isArray(namespaces) && namespaces.length === 0)) {
    return deny(
      `${tool}: needs namespaces in the watched database ${scope.watched}. Without them the slow query log covers every database. ${retry}`,
    );
  }
  if (!Array.isArray(namespaces) || !namespaces.every((item) => typeof item === "string")) {
    return gap("unsupported-shape", tool, "namespaces must be an array of db.collection strings");
  }
  const malformed = (namespaces as string[]).find((namespace) => {
    const dot = namespace.indexOf(".");
    return dot <= 0 || dot === namespace.length - 1;
  });
  if (malformed !== undefined) {
    return deny(`${tool}: namespace ${JSON.stringify(malformed)} must be db.collection with a non-empty database and collection. ${retry}`);
  }
  const outside = (namespaces as string[]).find(
    (namespace) => !isReadable(namespace.split(".")[0], scope),
  );
  if (outside !== undefined) {
    return unreadable(`${tool}: namespace ${outside}`, outside.split(".")[0]!, scope);
  }
  // Each collection adds up to about 50 log lines, and a result over the
  // platform's 1048576-byte durable write stops the runtime.
  if (namespaces.length > 1) {
    return deny(
      `${tool}: ask for the slow query log of one collection per call, so the result stays under the platform's size limit. Call it again for each of ${(namespaces as string[]).join(", ")}.`,
    );
  }
  return undefined;
}

const SKILL_WRITE_TOOLS: ReadonlySet<string> = new Set(["write_file", "edit_file"]);

const GENERAL_PURPOSE_SUBAGENT = "general-purpose";

/**
 * A subset of the deepagents 1.16.2 tools the agent may call
 * (BUILTIN_TOOL_NAMES, dist/langsmith-BsXCKa99.js:8518-8522: the
 * filesystem, async-task and `task` names). Besides the read-only
 * registry and the knowledge tools. `execute`, `delete` and the
 * `*_async_task` tools are left out on purpose, as is `write_todos`, which
 * deepagents 1.17.1 binds only for its Codex profiles, and so is every name this
 * list does not know; `ls`, `glob`, `write_file` and `edit_file` are not
 * built at all (deepAgentAssembly.ts); `task` is judged below.
 */
const DEEPAGENTS_TOOLS: ReadonlySet<string> = new Set([
  "read_file",
  "grep",
  "task",
]);

/**
 * Whether the model may be offered, and may call, a tool of this name. A
 * `mongodb__` name passes here and is judged call by call against the registry.
 * The three findings tools, the fact sheet, `what_changed`, `incident_file`, the two ping-record tools,
 * `remember_preference` and `forget_preference` are allowed by exact name.
 */
function isAllowedToolName(name: string): boolean {
  return (
    DEEPAGENTS_TOOLS.has(name) ||
    READ_ONLY_MCP_TOOLS.has(name) ||
    MEMORY_READ_TOOLS.includes(name) ||
    FINDINGS_TOOLS.includes(name) ||
    FACT_TOOLS.includes(name) ||
    PING_RECORD_TOOLS.includes(name) ||
    name === REMEMBER_PREFERENCE_TOOL ||
    name === FORGET_PREFERENCE_TOOL ||
    name === PROPOSE_WRITE_TOOL ||
    name === LOCAL_SERVER_TOOL ||
    name === CLUSTER_METRICS_TOOL ||
    name === MONGODB_DOCS_FETCH_TOOL ||
    name === WEB_SEARCH_TOOL ||
    name.startsWith(MCP_TOOL_PREFIX)
  );
}

/**
 * The segments of `raw` as a filesystem would resolve them: backslashes are
 * slashes, `.` and empty segments go, `..` removes the segment before it, and
 * letter case, full-width forms and trailing dots and spaces do not matter.
 */
function pathSegments(raw: string, resolve: boolean): string[] {
  const segments: string[] = [];
  for (const part of raw.normalize("NFKC").replace(/\\/g, "/").split("/")) {
    if (part.trim() === "" || part.trim() === ".") continue;
    if (part.trim() === "..") {
      if (resolve) segments.pop();
      else segments.push("..");
      continue;
    }
    segments.push(part.replace(/[. ]+$/, "").toLowerCase());
  }
  return segments;
}

function decoded(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Whether a model's write to `raw` would touch the skills source (a directory
 * named `skills`) or a file named SKILL.md, anywhere. The raw segments and the
 * resolved ones are both judged, and so is the percent-decoded form, because
 * the path reaches the backend as the model wrote it (deepagents 1.16.2
 * checkPermission returns the path unchanged when no rules are set; the Tool
 * Pod's skills directory may be writable).
 */
function touchesSkills(raw: string): boolean {
  return [raw, decoded(raw)].some((form) =>
    [true, false].some((resolve) => {
      const segments = pathSegments(form, resolve);
      return segments.includes("skills") || segments.at(-1) === "skill.md";
    }),
  );
}

/**
 * Whether a write path is absolute and free of `..` segments, in its raw and
 * its percent-decoded form. deepagents 1.16.2 tells the model to use absolute
 * paths (its tool schema: "Must be absolute, not relative") and its permission
 * validatePath refuses a non-absolute path and any `..` segment. The backend
 * does not, so a relative or climbing path would reach it as written and could
 * land outside the session workspace, in a directory such as a vendored
 * skill's scripts that has no `skills` segment.
 */
function isAbsoluteWithoutParent(raw: string): boolean {
  return [raw, decoded(raw)].every((form) => {
    const slashed = form.normalize("NFKC").replace(/\\/g, "/");
    return slashed.startsWith("/") && !slashed.split("/").some((part) => part.trim() === "..");
  });
}

function checkSkillWrite(
  tool: string,
  args: Record<string, unknown>,
): OperationViolation | undefined {
  for (const key of ["file_path", "path"]) {
    const value = args[key];
    if (typeof value !== "string") continue;
    if (touchesSkills(value)) {
      return deny(
        `${tool}: ${JSON.stringify(value)} is in the skills source or a SKILL.md file, which the model may not write.`,
      );
    }
    if (!isAbsoluteWithoutParent(value)) {
      return deny(
        `${tool}: ${JSON.stringify(value)} must be an absolute path that starts with "/" and has no ".." segment, so retry with an absolute path.`,
      );
    }
  }
  return undefined;
}

/**
 * Why an MCP call is outside the read-only registry or the watched target, or
 * `undefined` when it may run. Only `mongodb__` calls are judged, as in core's
 * cluster and database guards. Cluster and project binding stays with core's
 * clusterAllowlistMiddleware; this checks the registry, argument shapes,
 * pipelines, explain verbosity and the database.
 */
// The runner runs these only when the owner's whole message is this line, and judges a drop-index against the live index list.
export const NAMED_BY_OWNER_TOOLS: ReadonlyMap<string, string> = new Map([
  ["atlas-pause-resume-cluster", '<action> cluster "<clusterName>"'],
  ["atlas-upgrade-cluster", 'upgrade cluster "<clusterName>" to <targetTier>'],
  ["delete-many", 'delete documents in "<database>"."<collection>"'],
  ["drop-collection", 'drop collection "<database>"."<collection>"'],
  ["drop-database", 'drop database "<database>"'],
  ["rename-collection", 'rename collection "<database>"."<collection>" to "<database>"."<newName>"'],
  ["update-many", 'update documents in "<database>"."<collection>"'],
]);

const CONNECT_TOOL = "mongodb__remote_atlas_connect";
const CONNECTION_ID = /"connectionId"\s*:\s*"([^"\\]+)"/g;

/**
 * The connectionIds that successful mongodb__remote_atlas_connect results of
 * this turn returned (structuredContent.connectionId). Core's cluster guard
 * holds that tool to the watched project and cluster and lets database tools
 * through on the assumption that their connection came from it, so a database
 * tool may name only one of these.
 */
function openedConnectionIds(messages: readonly BaseMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const message of afterLastHumanMessage(messages)) {
    if (!ToolMessage.isInstance(message) || message.name !== CONNECT_TOOL) continue;
    if (message.status === "error") continue;
    for (const match of textOf(message.content).matchAll(CONNECTION_ID)) ids.add(match[1]!);
  }
  return ids;
}

const LONG_TERM_RECALL_TOOLS: ReadonlySet<string> = new Set([MEMORY_CONTEXT_TOOL, MEMORY_EPISODES_TOOL]);

/** The tools that act on what is the owner's: their findings, what was learned about pings, their preferences and their approval cards. */
const REFUSED_IN_TEST_TURNS: ReadonlySet<string> = new Set([
  ...FINDINGS_WRITE_TOOLS,
  ...PING_RECORD_TOOLS,
  REMEMBER_PREFERENCE_TOOL,
  FORGET_PREFERENCE_TOOL,
  PROPOSE_WRITE_TOOL,
  LOCAL_SERVER_TOOL,
  CLUSTER_METRICS_TOOL,
]);

export function findOperationViolation({
  target,
  toolCall,
  openedConnections = new Set(),
  fromOwnerChat = false,
  testTurn = false,
  messages = [],
  scratchDatabases = [],
  owner = resolveOwner(),
}: {
  target: WatchedTarget | undefined;
  toolCall: ToolCall;
  openedConnections?: ReadonlySet<string>;
  /** The conversation so far; the per-run bounds are counted from it. */
  messages?: readonly BaseMessage[];
  /** Databases besides the watched one that reads may name in the owner's own chat. */
  scratchDatabases?: readonly string[];
  /** Whether the run's latest message is the owner's own chat message (the marker chatRun.ts stamps). */
  fromOwnerChat?: boolean;
  testTurn?: boolean;
  /** Who the refusals name; the generic owner when unset. */
  owner?: Owner;
}): OperationViolation | undefined {
  const { name } = toolCall;
  // Judged before the allowlist, which leaves the write tools out today: a later change that offers one again still
  // cannot reach a skill.
  if (SKILL_WRITE_TOOLS.has(name)) {
    const args = parseJson(toolCall.args);
    if (!isRecord(args)) return deny(`${name}: arguments must be an object`);
    const violation = checkSkillWrite(name, args);
    if (violation !== undefined) return violation;
  }
  if (!isAllowedToolName(name)) {
    return deny(`${JSON.stringify(name)} is not on the tool allowlist, so it cannot be called.`);
  }
  if (testTurn && REFUSED_IN_TEST_TURNS.has(name)) {
    return deny(
      `${name}: this is a test turn, which cannot acknowledge or snooze findings, see or clear what was learned about pings, save or forget preferences, or propose writes. Say so in the answer.`,
    );
  }
  // A watch run, a forwarded message and the helper subagent (whose opener is the
  // main agent's task text) carry no chat marker, so none of them may change a finding.
  if (FINDINGS_WRITE_TOOLS.includes(name) && !fromOwnerChat) {
    return deny(`${name}: only ${owner.name} can acknowledge or snooze, from chat.`);
  }
  // The record of what the owner does with findings, and its erasure, are the owner's to see and clear.
  if (PING_RECORD_TOOLS.includes(name) && !fromOwnerChat) {
    return deny(`${name}: only ${owner.name} can see or clear what MongoDBot learned, from chat.`);
  }
  // What the platform extracts can derive from text read off the watched cluster, so no run but the owner's own chat reads it.
  if (LONG_TERM_RECALL_TOOLS.has(name) && !fromOwnerChat) {
    return deny(`${name}: long-term memory is read only in ${owner.possessive} own chat.`);
  }
  if (name === REMEMBER_PREFERENCE_TOOL && !fromOwnerChat) {
    return deny(`${name}: only ${owner.name} can ask to save a preference, from chat.`);
  }
  if (name === FORGET_PREFERENCE_TOOL && !fromOwnerChat) {
    return deny(`${name}: only ${owner.name} can ask to remove a saved preference, from chat.`);
  }
  // A search query leaves for a third party, so text planted in a tool result during a watch run must not be able to write one.
  if (name === WEB_SEARCH_TOOL && !fromOwnerChat) {
    return deny(`${name}: only ${owner.possessive} own chat may search the web.`);
  }
  // Its logs and exports are the owner's data on the owner's machine.
  if (name === LOCAL_SERVER_TOOL && !fromOwnerChat) {
    return deny(`${name}: only ${owner.possessive} own chat may ask the local server.`);
  }
  // The runner answers only the owner's own run.
  if (name === CLUSTER_METRICS_TOOL && !fromOwnerChat) {
    return deny(`${name}: only ${owner.possessive} own chat may ask for live metrics. A scheduled run has the vitals findings.`);
  }
  if (name === PROPOSE_WRITE_TOOL) {
    const args = parseJson(toolCall.args);
    const proposed = isRecord(args) && typeof args["tool"] === "string" ? canonicalWriteTool(args["tool"]) : undefined;
    if (proposed === "create-index" && isRecord(args)) {
      return indexProposalViolation(args["arguments"], callsBefore(messages, toolCall.id).answered, fromOwnerChat);
    }
    if (fromOwnerChat) return undefined;
    if (proposed === "drop-index" && isRecord(args)) return dropProposalViolation(args["arguments"], callsBefore(messages, toolCall.id).answered);
    if (proposed !== undefined && NAMED_BY_OWNER_TOOLS.has(proposed)) {
      const why = GATED_WRITE_TOOLS.has(proposed) ? "spends money or changes the cluster" : proposed === "update-many" ? "changes data" : "removes or moves data";
      return deny(`${name}: only ${owner.name} can ask for ${proposed}, because it ${why}, and it runs only when ${owner.possessive} own chat message is nothing but: ${NAMED_BY_OWNER_TOOLS.get(proposed)}. Report what you found, what you would propose and that line with the real names.`);
    }
    if (proposed !== undefined && Object.hasOwn(REMOVAL_TOOLS, proposed)) {
      return deny(`${name}: only ${owner.name} can ask for ${proposed}, in ${owner.possessive} own chat message. Report what you found and why the entry or user looks removable.`);
    }
    if (proposed !== undefined && GATED_WRITE_TOOLS.has(proposed)) {
      return deny(`${name}: only ${owner.name} can ask for ${proposed}, in ${owner.possessive} own chat message, because it spends money, creates resources or changes the cluster. Report what you found and what you would propose.`);
    }
    if (proposed !== undefined && Object.hasOwn(LOCAL_WRITE_TOOLS, proposed)) {
      return deny(`${name}: only ${owner.name} can ask for ${proposed}, in ${owner.possessive} own chat message. Report what you found and what you would propose.`);
    }
  }
  if (name === "task") {
    const args = parseJson(toolCall.args);
    return isRecord(args) && args["subagent_type"] === GENERAL_PURPOSE_SUBAGENT
      ? undefined
      : deny(`task: only the ${GENERAL_PURPOSE_SUBAGENT} subagent may be started.`);
  }
  if (!name.startsWith(MCP_TOOL_PREFIX)) return undefined;
  if (target === undefined) {
    return deny(`No watched target is configured, so ${name} is unavailable.`);
  }
  if (WRITE_MCP_SDK_NAMES.has(name)) {
    return deny(
      `${name} is a write-class tool and never runs from a model call. Call ${PROPOSE_WRITE_TOOL} to propose it: a checker model reviews it and it runs only after ${owner.name} approves it on the chat page.`,
    );
  }
  if (EXCLUDED_MCP_TOOLS.has(name)) {
    return deny(`${name} is removed in the read-only pilot.`);
  }
  const allowedArguments = MCP_TOOL_ARGUMENTS.get(name);
  if (!allowedArguments) {
    return gap("unknown-tool", name, "not in the operation registry, so it cannot be called");
  }
  const args = parseJson(toolCall.args);
  if (!isRecord(args)) {
    return gap("unsupported-shape", name, "arguments must be an object");
  }
  const unknown = Object.keys(args).filter((key) => !allowedArguments.has(key));
  if (unknown.length > 0) {
    return gap("unknown-argument", name, `arguments ${unknown.join(", ")} are not in the registry`);
  }
  const connectionId = args["connectionId"];
  if (
    DATABASE_TOOLS.has(name) &&
    connectionId !== undefined &&
    !(typeof connectionId === "string" && openedConnections.has(connectionId))
  ) {
    return deny(
      `${name}: connectionId must be one that ${CONNECT_TOOL} returned in this run for the watched cluster. Connect first, then pass its connectionId.`,
    );
  }

  if (usesServerJavaScript(["filter", "projection", "sort", "query"].map((key) => parseJson(args[key])))) {
    return deny(`${name}: ${SERVER_JAVASCRIPT_REASON}`);
  }
  const scope: ReadScope = { watched: target.databaseName, scratch: scratchDatabases, fromOwnerChat, owner };
  if (name === AGGREGATE_DB_TOOL) return checkDatabasePipeline(name, args, scope);
  if (name === LIST_ORGS_TOOL && watchedOrgId(messages, target.projectId) === undefined) {
    return deny(`${name}: only the watched project's organization is shown, and this run has not read which it is. Call ${LIST_PROJECTS_TOOL} first, wait for its answer, then ask again.`);
  }
  let pipeline: CheckedPipeline | undefined;
  if (allowedArguments.has("pipeline")) {
    const checked = checkAggregatePipeline(name, args, fromOwnerChat, owner);
    if ("reason" in checked) return checked;
    pipeline = checked;
  }
  if (name === EXPLAIN_TOOL) {
    const violation = checkExplain(name, args, { messages, callId: toolCall.id, fromOwnerChat, owner });
    if (violation) return violation;
  }
  if (name === "mongodb__atlas_get_performance_advisor") {
    const checked = checkAdvisorOperations(name, args["operations"]);
    if ("reason" in checked) return checked;
    if (checked.operations.includes("slowQueryLogs") || args["namespaces"] !== undefined) {
      const violation = checkNamespaces(name, args["namespaces"], scope);
      if (violation) return violation;
    }
  }
  if (allowedArguments.has("database")) {
    const violation = databaseViolation(name, args["database"], scope);
    if (violation) return violation;
  }
  const counting = name === COUNT_TOOL || name === AGGREGATE_TOOL ? countingMethod(name, args, pipeline?.data === true) : undefined;
  if (counting) {
    const violation = countViolation(name, args, counting, callsBefore(messages, toolCall.id).answered);
    if (violation) return violation;
  }
  if (name === "mongodb__find") {
    const violation = capViolation(name, args["responseBytesLimit"]);
    if (violation) return violation;
  }
  if (pipeline?.data) {
    const earlier = callsBefore(messages, toolCall.id).earlier.filter(({ call, answered }) => {
      const earlierArgs = parseJson(call.args);
      if (call.name !== AGGREGATE_TOOL || !isRecord(earlierArgs) || !isReadable(earlierArgs["database"], scope)) return false;
      const checked = checkAggregatePipeline(call.name, earlierArgs, fromOwnerChat, owner);
      if ("reason" in checked || !checked.data) return false;
      const counting = countingMethod(call.name, earlierArgs, true);
      return counting === undefined || countViolation(call.name, earlierArgs, counting, answered) === undefined;
    });
    if (earlier.length >= MAX_DATA_PIPELINES_PER_RUN) {
      return deny(
        `${name}: at most ${MAX_DATA_PIPELINES_PER_RUN} data pipelines in a run. Answer from what was read, or say what was not.`,
      );
    }
  }
  return undefined;
}

async function guardOperationCall<
  TRequest extends { toolCall?: ToolCall; state?: unknown },
  TResult,
>({
  target,
  scratchDatabases,
  onCoverageGap,
  owner,
  request,
  handler,
}: {
  target: WatchedTarget | undefined;
  scratchDatabases: readonly string[];
  onCoverageGap: CoverageGapSink;
  owner?: Owner;
  request: TRequest;
  handler: (request: TRequest) => TResult | Promise<TResult>;
}): Promise<TResult | ToolMessage> {
  const toolCall = request.toolCall;
  if (!toolCall) return handler(request);
  const messages = (request.state as { messages?: BaseMessage[] } | undefined)?.messages ?? [];
  const { runResultKind, ownerInput, testTurn, workId, preferencesOf } = evidenceFromMessages(messages);
  const violation = findOperationViolation({
    target,
    toolCall,
    openedConnections: openedConnectionIds(messages),
    fromOwnerChat: runResultKind === "reply",
    testTurn: testTurn === true,
    messages,
    scratchDatabases,
    ...(owner === undefined ? {} : { owner }),
  });
  if (!violation) {
    if (toolCall.name === REMEMBER_PREFERENCE_TOOL || toolCall.name === FORGET_PREFERENCE_TOOL) {
      return withOwnerMessage(ownerInput, () => handler(request), workId);
    }
    if (toolCall.name === SAVED_PREFERENCES_TOOL && preferencesOf !== undefined) {
      return withPreferencesOf(preferencesOf, () => handler(request));
    }
    if (proposesJoinedIndex(toolCall, messages)) return withJoinSeen(() => handler(request));
    const rewritten = (args: Record<string, unknown>) => handler({ ...request, toolCall: { ...toolCall, args } });
    if (toolCall.name === AGGREGATE_DB_TOOL) {
      const args = parseJson(toolCall.args) as Record<string, unknown>;
      return withOwnerAct(await rewritten(forcedDatabaseArgs(args, target!.databaseName)), args["pipeline"], owner ?? resolveOwner());
    }
    if (target !== undefined && (toolCall.name === LIST_PROJECTS_TOOL || toolCall.name === LIST_ORGS_TOOL)) {
      const projects = toolCall.name === LIST_PROJECTS_TOOL;
      return cutList(await rewritten(forcedListArgs(parseJson(toolCall.args) as Record<string, unknown>)), {
        tool: toolCall.name,
        toolCallId: toolCall.id!,
        list: projects ? "projects" : "organizations",
        id: projects ? target.projectId : watchedOrgId(messages, target.projectId)!,
      });
    }
    const result = await handler(request);
    if (toolCall.name === INDEXES_TOOL || toolCall.name === EXPLAIN_TOOL) keepRead(toolCall.name, result);
    return result;
  }
  if (violation.gap) onCoverageGap(violation.gap);
  if (!toolCall.id) {
    throw new Error(`Cannot reject "${toolCall.name}" without a tool call id.`);
  }
  return new ToolMessage({
    content: violation.reason,
    name: toolCall.name,
    tool_call_id: toolCall.id,
    status: "error",
  });
}

/**
 * Rejects MCP calls outside the operation registry before they reach the
 * tool, and records the unknown ones as coverage gaps. It also refuses a
 * `write_file` or `edit_file` aimed at the skills source or a SKILL.md file.
 */
export function operationPolicyMiddleware({
  target,
  scratchDatabases = [],
  onCoverageGap = () => {},
  owner,
}: {
  target: WatchedTarget | undefined;
  scratchDatabases?: readonly string[];
  onCoverageGap?: CoverageGapSink;
  owner?: Owner;
}): AgentMiddleware {
  return createMiddleware({
    name: "operationPolicy",
    wrapModelCall: (request, handler) =>
      handler({
        ...request,
        tools: request.tools.filter(
          (item) => typeof item.name !== "string" || isAllowedToolName(item.name),
        ),
      }),
    wrapToolCall: (request, handler) =>
      guardOperationCall({ target, scratchDatabases, onCoverageGap, ...(owner === undefined ? {} : { owner }), request, handler }),
  });
}
