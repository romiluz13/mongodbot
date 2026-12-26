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

// The agent's whole part in a write: one local tool
// that records a proposal. Agent Engine runs a local tool body in the agent
// sandbox's own process, and a tool listed in no `sandboxes.*.tools` is local
// by default (Agent Engine docs, agent contract reference), as for the findings tools. The
// Sentinel check, the approval and the execution belong to the local runner
// (packages/mongodbot-local writeGate.mjs); nothing here can reach an MCP write
// tool.

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import { isIPv4, isIPv6 } from "node:net";

import { MongoClient } from "mongodb";
import { z } from "zod";

import { askedInOf, type AskedIn } from "./chatRun.js";
import { resolveOwner, type Owner } from "./owner.js";
import { filterViolation } from "./filterOperators.js";
import { GATED_WRITE_TOOLS, gatedSwitchNote, scopeGatedWrite } from "./gatedWrites.js";
import { LOCAL_REQUESTS_COLLECTION, LOCAL_WRITE_TOOLS, localSwitchNote, scopeLocalWrite } from "./localTools.js";
import { MAX_WRITE_DEPTH, SERVER_JAVASCRIPT_REASON, writeUsesServerJavaScript } from "./serverJavaScript.js";
import type { WatchedTarget } from "./watchedTarget.js";

export const PROPOSE_WRITE_TOOL = "propose_write";
export const WRITE_APPROVALS_COLLECTION = "write_approvals";
export const WRITE_AUDIT_COLLECTION = "write_audit";

/**
 * The 20 write-class tools of agents/mongodbot/mcp-tools.catalogue.json, by
 * server name, with the arguments the model may give.
 * `connectionId` is not one of them: the runner opens the connection itself.
 * agents/mongodbot's mcpToolPolicy.test.ts keeps this table in step with the
 * catalogue.
 */
export const WRITE_MCP_TOOLS: Readonly<Record<string, readonly string[]>> = {
  "atlas-create-access-list": ["cidrBlocks", "comment", "ipAddresses", "projectId"],
  "atlas-create-cluster": ["backup", "clusterName", "clusterType", "computeAutoScaling", "diskSizeGB", "encryptionAtRestProvider", "instanceSize", "mongoDBVersion", "projectId", "provider", "regions", "terminationProtectionEnabled"],
  "atlas-create-db-user": ["clusters", "password", "projectId", "roles", "username"],
  "atlas-create-free-cluster": ["name", "projectId", "region"],
  "atlas-create-project": ["orgId", "projectName"],
  "atlas-load-sample-dataset": ["clusterName", "jobId", "projectId"],
  "atlas-pause-resume-cluster": ["action", "clusterName", "projectId"],
  "atlas-streams-build": ["autoStart", "autoscaling", "cloudProvider", "connectionConfig", "connectionName", "connectionType", "dlq", "includeSampleData", "pipeline", "privateLinkConfig", "processorName", "processorTier", "projectId", "region", "resource", "tier", "workspaceName"],
  "atlas-streams-manage": ["action", "autoscaling", "connectionConfig", "dlq", "newName", "newRegion", "newTier", "peeringId", "pipeline", "projectId", "requesterAccountId", "requesterVpcId", "resourceName", "resumeFromCheckpoint", "startAtOperationTime", "tier", "workspaceName"],
  "atlas-streams-teardown": ["projectId", "resource", "resourceName", "workspaceName"],
  "atlas-upgrade-cluster": ["clusterName", "computeAutoScaling", "maxInstanceSize", "minInstanceSize", "projectId", "provider", "region", "targetTier"],
  "create-collection": ["collection", "database"],
  "create-index": ["collection", "database", "definition", "name"],
  "delete-many": ["collection", "database", "filter"],
  "drop-collection": ["collection", "database"],
  "drop-database": ["database"],
  "drop-index": ["collection", "database", "indexName", "type"],
  "insert-many": ["collection", "database", "documents"],
  "rename-collection": ["collection", "database", "dropTarget", "newName"],
  "update-many": ["collection", "database", "filter", "update", "upsert"],
};

/**
 * The two removals the runner makes through the Atlas Administration API. They
 * are not MCP tools, so they are not in the catalogue, and the operation policy
 * lets only the owner's own chat message propose one.
 */
export const REMOVAL_TOOLS: Readonly<Record<string, readonly string[]>> = {
  "atlas-delete-access-list-entry": ["entryValue", "projectId"],
  "atlas-delete-db-user": ["databaseName", "projectId", "username"],
};

const proposable = (tool: string): readonly string[] => WRITE_MCP_TOOLS[tool] ?? REMOVAL_TOOLS[tool]!;

const sdkName = (name: string): string => `mongodb__${name.replaceAll("-", "_")}`;

/** The write-class tools as the agent sees them, `mongodb__<name with underscores>`. */
export const WRITE_MCP_SDK_NAMES: ReadonlySet<string> = new Set(Object.keys(WRITE_MCP_TOOLS).map(sdkName));

export function canonicalWriteTool(name: string): string | undefined {
  const server = name.startsWith("mongodb__") ? name.slice("mongodb__".length).replaceAll("_", "-") : name;
  return Object.hasOwn(WRITE_MCP_TOOLS, server) || Object.hasOwn(REMOVAL_TOOLS, server) || Object.hasOwn(LOCAL_WRITE_TOOLS, server) ? server : undefined;
}

// What the page, the Sentinel and the audit show of a proposal. Only a credential argument of a credential tool, and the password inside a connection string, are hidden, and a write whose other
// arguments hold such a password is refused (hiddenArgument), so nobody approves what the card showed in part.
// writeScope.mjs in packages/mongodbot-local holds the same rules for the runner; its parity test keeps the two in step.
const CREDENTIAL_ARGUMENTS: Readonly<Record<string, readonly string[]>> = {
  "atlas-create-db-user": ["password"],
  "atlas-streams-build": ["connectionConfig"],
  "atlas-streams-manage": ["connectionConfig"],
};
const SECRET_KEY = /pass(word|wd)?|secret|token|api[-_]?key|private[-_]?key|credential/i;
// Anchored on "://", not on the scheme before it: a rule that reads the scheme takes time that grows with the square of a line of hyphenated words (2.9 s on 128,000 characters).
const CONNECTION_STRING_PASSWORD = /(:\/\/[^\s/:@]*:)([^\s@/]+)(@)/g;

function hideSecretKeys(value: unknown, depth = 0): unknown {
  if (depth > 20) return "[too deep]";
  if (Array.isArray(value)) return value.map((item) => hideSecretKeys(item, depth + 1));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, SECRET_KEY.test(key) ? "***" : hideSecretKeys(item, depth + 1)]),
    );
  }
  return value;
}

function hideConnectionPasswords(value: unknown, depth = 0): unknown {
  if (depth > MAX_WRITE_DEPTH + 1) return "[too deep]";
  if (typeof value === "string") return value.replace(CONNECTION_STRING_PASSWORD, "$1***$3");
  if (Array.isArray(value)) return value.map((item) => hideConnectionPasswords(item, depth + 1));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, hideConnectionPasswords(item, depth + 1)]));
  }
  return value;
}

export function maskForDisplay(tool: string, args: Record<string, unknown>): Record<string, unknown> {
  const hidden = new Set(CREDENTIAL_ARGUMENTS[tool] ?? []);
  const shown = Object.fromEntries(
    Object.entries(args).map(([key, value]) => [
      key,
      !hidden.has(key) ? value : key === "connectionConfig" ? hideSecretKeys(value) : "***",
    ]),
  );
  return hideConnectionPasswords(shown) as Record<string, unknown>;
}

const HIDDEN_TEXT_REASON = "holds a password inside an address (scheme://name:password@host), or is nested too deep to show. The card would hide that, and nothing is approved half-read: leave it out, or make this change yourself";

// The first argument, credential arguments aside, that the card could not show as the write sends it.
function hiddenArgument(tool: string, args: Record<string, unknown>): string | undefined {
  const credentials = CREDENTIAL_ARGUMENTS[tool] ?? [];
  return Object.entries(args).find(([name, value]) => !credentials.includes(name) && JSON.stringify(hideConnectionPasswords(value, 1)) !== JSON.stringify(value))?.[0];
}

// For free text a proposer wrote or is quoted in: an expected effect, a refusal's reason.
const maskText = (text: string): string => hideConnectionPasswords(text) as string;

/** The digest of what was proposed. Key order is kept as given: it is meaningful in an index key or a $sort. */
export function proposalDigestOf(content: { tool: string; arguments: unknown; target: unknown; expectedEffect: string }): string {
  return createHash("sha256")
    .update(JSON.stringify({ tool: content.tool, arguments: content.arguments, target: content.target, expectedEffect: content.expectedEffect }))
    .digest("hex");
}

// The allow lists of the runner's writeScope.mjs, applied here too so that a write the runner would refuse, or a
// password, never reaches the proposals store; writeScope.test.mjs compares the two.
// The runner counts a bulk write's filter on the watched cluster before anyone has seen the proposal.
const QUERY_ARGUMENTS: readonly string[] = ["filter", "update", "documents"];
const USER_ROLES: readonly string[] = ["read", "readWrite"];
const ROLE_KEYS: readonly string[] = ["roleName", "databaseName", "collectionName"];
// This project's own limits on how wide an access list entry may open the cluster; Atlas itself accepts any prefix.
const WIDEST_PREFIX = { 4: 16, 6: 48 } as const;

const watchedDatabase = (name: unknown, scope: WriteScope): boolean => name === scope.target.databaseName || scope.scratchDatabases.includes(name as string);

function userViolation(args: Record<string, unknown>, scope: WriteScope): string | undefined {
  if (Object.hasOwn(args, "password")) return "a password may not be proposed: leave it out, so the server generates one and it is shown once when you approve";
  const allowed = (role: unknown): boolean => {
    if (role === null || typeof role !== "object" || Array.isArray(role)) return false;
    const { roleName, databaseName } = role as Record<string, unknown>;
    return Object.keys(role).every((key) => ROLE_KEYS.includes(key)) && USER_ROLES.includes(roleName as string) && watchedDatabase(databaseName, scope);
  };
  const roles = args["roles"];
  if (!Array.isArray(roles) || roles.length === 0 || !roles.every(allowed)) {
    return `roles must each be ${USER_ROLES.join(" or ")} on the watched database ${scope.target.databaseName} or a scratch database`;
  }
  return undefined;
}

// The address as one number, so a block is judged by the network it names, however it was written.
function addressNumber(address: string, version: 4 | 6): bigint {
  if (version === 4) return address.split(".").reduce((number, part) => (number << 8n) | BigInt(part), 0n);
  // The URL parser writes every form of an IPv6 address, a dotted IPv4 tail included, as hexadecimal groups.
  const [head, tail] = new URL(`http://[${address}]`).hostname.slice(1, -1).split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const end = tail ? tail.split(":") : [];
    groups.push(...Array<string>(8 - groups.length - end.length).fill("0"), ...end);
  }
  return groups.reduce((number, group) => (number << 16n) | BigInt(`0x${group}`), 0n);
}

function addressViolation(value: unknown, isBlock: boolean): string | undefined {
  const kind = isBlock ? "a CIDR block" : "an IP address";
  if (typeof value !== "string") return `an entry is not ${kind}`;
  const [address = "", prefix, ...rest] = value.split("/");
  const version = isIPv4(address) ? 4 : isIPv6(address) && !address.includes("%") ? 6 : 0;
  if (!version || rest.length > 0 || (isBlock ? !/^\d{1,3}$/.test(prefix ?? "") || Number(prefix) > (version === 4 ? 32 : 128) : prefix !== undefined)) return `${value} is not ${kind}`;
  const bits = version === 4 ? 32 : 128;
  const length = isBlock ? Number(prefix) : bits;
  const hostBits = BigInt(bits - length);
  const network = (addressNumber(address, version) >> hostBits) << hostBits;
  if (network === 0n) return `${value} names the all-addresses ${isBlock ? "network" : "address"}, which is refused`;
  // Global unicast is 2000::/3, the network whose first three bits are 001 (RFC 4291 2.4 and the IANA IPv6 address space registry).
  if (version === 6 && network >> 125n !== 1n) return `${value} is outside the IPv6 global unicast block 2000::/3`;
  if (isBlock && Number(prefix) < WIDEST_PREFIX[version]) return `${value} is broader than /${WIDEST_PREFIX[version]}, this project's limit for IPv${version}`;
  return undefined;
}

function accessViolation(args: Record<string, unknown>): string | undefined {
  const entries: [unknown, boolean][] = [];
  for (const [name, isBlock] of [["ipAddresses", false], ["cidrBlocks", true]] as const) {
    const given = args[name];
    if (given === undefined) continue;
    if (!Array.isArray(given)) return `${name} must be a list`;
    entries.push(...given.map((value: unknown): [unknown, boolean] => [value, isBlock]));
  }
  if (entries.length === 0) return "name at least one entry in ipAddresses or cidrBlocks";
  for (const [value, isBlock] of entries) {
    const violation = addressViolation(value, isBlock);
    if (violation !== undefined) return violation;
  }
  return undefined;
}

// A removal narrows access, so any address or block already listed may be named; the runner matches it against the list.
function isAccessEntry(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const [address = "", prefix, ...rest] = value.split("/");
  const bits = isIPv4(address) ? 32 : isIPv6(address) && !address.includes("%") ? 128 : 0;
  return bits > 0 && rest.length === 0 && (prefix === undefined || (/^\d{1,3}$/.test(prefix) && Number(prefix) <= bits));
}

const AUTHENTICATION_DATABASES: readonly string[] = ["admin", "$external"];

function userRemovalViolation(args: Record<string, unknown>): string | undefined {
  if (!AUTHENTICATION_DATABASES.includes(args["databaseName"] as string)) return `databaseName must be ${AUTHENTICATION_DATABASES.join(" or ")}`;
  const username = args["username"];
  return typeof username === "string" && username !== "" ? undefined : "username must name the user to delete";
}

const TOOL_RULES: Readonly<Record<string, (args: Record<string, unknown>, scope: WriteScope) => string | undefined>> = {
  "atlas-delete-access-list-entry": (args) => (isAccessEntry(args["entryValue"]) ? undefined : "entryValue must be the IP address or CIDR block of an existing entry"),
  "atlas-delete-db-user": userRemovalViolation,
  "atlas-create-db-user": userViolation,
  "atlas-create-access-list": accessViolation,
};

export interface WriteScope {
  readonly target: WatchedTarget;
  /** Databases besides the watched one that a database write may name. */
  readonly scratchDatabases: readonly string[];
}

export interface ScopedWrite {
  readonly tool: string;
  readonly arguments: Record<string, unknown>;
  readonly target: { projectId: string; clusterName: string; database?: string } | { deploymentName: string };
}

const FILTERED_WRITES = new Set(["delete-many", "update-many"]);
const NO_CONDITION_KEYS = ["$comment", "__proto__"];
const NO_CONDITION_REASON = "filter is required and must set a condition: a missing or empty filter selects every document in the collection. Pass a filter object that selects only the documents meant";

function setsCondition(filter: unknown): boolean {
  if (filter === null || typeof filter !== "object" || Array.isArray(filter)) return false;
  return Object.entries(filter).some(([name, value]) => !NO_CONDITION_KEYS.includes(name) && value !== undefined);
}

/**
 * Why a proposed write is refused, or the proposal with the watched project and
 * cluster filled in where the model left them out. The model never supplies the
 * target (the same rule as for the read tools).
 */
export function scopeWrite(
  scope: WriteScope,
  tool: string,
  args: Record<string, unknown>,
): ScopedWrite | { reason: string } {
  const scoped = scopeByRules(scope, tool, args);
  if ("reason" in scoped) return scoped;
  const hidden = hiddenArgument(scoped.tool, scoped.arguments);
  return hidden === undefined ? scoped : { reason: `${tool}: ${hidden} ${HIDDEN_TEXT_REASON}` };
}

function scopeByRules(
  scope: WriteScope,
  tool: string,
  args: Record<string, unknown>,
): ScopedWrite | { reason: string } {
  if (Object.hasOwn(LOCAL_WRITE_TOOLS, tool)) return scopeLocalWrite(scope, tool, args);
  const allowed = proposable(tool);
  const unknown = Object.keys(args).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    return { reason: `${tool}: arguments ${unknown.join(", ")} are not in the catalogue entry` };
  }
  if (GATED_WRITE_TOOLS.has(tool)) return scopeGatedWrite(scope, tool, args);
  const script = QUERY_ARGUMENTS.find((name) => writeUsesServerJavaScript(args[name]));
  if (script !== undefined) return { reason: `${tool}: ${script}: ${SERVER_JAVASCRIPT_REASON}` };
  if (FILTERED_WRITES.has(tool) && !setsCondition(args["filter"])) return { reason: `${tool}: ${NO_CONDITION_REASON}` };
  const operator = FILTERED_WRITES.has(tool) ? filterViolation(args["filter"]) : undefined;
  if (operator !== undefined) return { reason: `${tool}: filter: ${operator}` };
  const { target } = scope;
  const filled: Record<string, unknown> = { ...args };
  const hasProject = allowed.includes("projectId");
  const hasDatabase = allowed.includes("database");
  if (!hasProject && !hasDatabase) {
    return { reason: `${tool} is not scoped to the watched project ${target.projectId}, so it cannot be proposed` };
  }
  if (hasProject) {
    if (filled["projectId"] === undefined) filled["projectId"] = target.projectId;
    if (filled["projectId"] !== target.projectId) {
      return { reason: `${tool}: project ${String(filled["projectId"])} is not the watched project ${target.projectId}` };
    }
  }
  if (allowed.includes("clusterName")) {
    if (filled["clusterName"] === undefined) filled["clusterName"] = target.clusterName;
    if (filled["clusterName"] !== target.clusterName) {
      return { reason: `${tool}: cluster ${String(filled["clusterName"])} is not the watched cluster ${target.clusterName}` };
    }
  }
  if (tool === "atlas-create-db-user") {
    const clusters = filled["clusters"];
    if (!Array.isArray(clusters) || clusters.length === 0 || clusters.some((cluster) => cluster !== target.clusterName)) {
      return { reason: `${tool}: clusters is required and must list only the watched cluster ${target.clusterName}, so the user cannot reach the project's other clusters` };
    }
  }
  const violation = TOOL_RULES[tool]?.(filled, scope);
  if (violation !== undefined) return { reason: `${tool}: ${violation}` };
  let database: string | undefined;
  if (hasDatabase) {
    const named = filled["database"];
    if (typeof named !== "string" || named === "") {
      return { reason: `${tool} needs a database: the watched ${target.databaseName}` };
    }
    if (named !== target.databaseName && !scope.scratchDatabases.includes(named)) {
      return { reason: `${tool}: database ${named} is not the watched database ${target.databaseName}` };
    }
    database = named;
  }
  return {
    tool,
    arguments: filled,
    target: { projectId: target.projectId, clusterName: target.clusterName, ...(database === undefined ? {} : { database }) },
  };
}

/** The two inserts the tool makes, and no others: a refused proposal gets only the audit row, and the audit trail is append-only from here. */
export interface WriteProposalStore {
  insertProposal(doc: Record<string, unknown>): Promise<void>;
  insertAudit(doc: Record<string, unknown>): Promise<void>;
  /** Proposals still open, and proposals made since `since` (not counting those the cap itself refused). */
  counts(since: Date): Promise<{ open: number; day: number }>;
  /** True once a local runner has said it serves the chat page, the only place a proposal is ever offered for approval. */
  chatPageServed(): Promise<boolean>;
}

export const MAX_OPEN_PROPOSALS = 5;
export const MAX_PROPOSALS_PER_DAY = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface WriteProposalHost {
  tool(options?: {
    name?: string;
    description?: string;
    schema?: z.ZodType;
    onUnknownOutcome?: "rerun" | "fail";
  }): <F extends (...input: never[]) => unknown>(fn: F) => F;
}

export interface WriteProposalOptions {
  readonly target: WatchedTarget | undefined;
  readonly scratchDatabases: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly openStore?: (uri: string, database: string) => WriteProposalStore;
  readonly now?: () => number;
  readonly newId?: () => string;
  /** Who the proposal waits for; the generic owner when unset. */
  readonly owner?: Owner;
  /** The request payload of the run the tool is called in, so the card can show what was asked. */
  readonly currentPayload?: () => unknown;
}

const schema = z.object({
  tool: z.string().min(1).max(100),
  // Text, not an object: a layer between the model and the tool can re-write an object with its keys sorted, and key order
  // decides what an index or a sort does.
  arguments: z.string().describe("A JSON object, as text."),
  expectedEffect: z.string().trim().min(1).max(1000),
});

const NOT_TEXT = "Give tool, arguments (the tool's arguments as one JSON object written as JSON text) and expectedEffect (one plain sentence).";

function objectOf(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function openDriverStore(uri: string, database: string): WriteProposalStore {
  const db = new MongoClient(uri, { serverSelectionTimeoutMS: 2000 }).db(database);
  return {
    async insertProposal(doc) {
      await db.collection(WRITE_APPROVALS_COLLECTION).insertOne(doc as never);
    },
    async insertAudit(doc) {
      await db.collection(WRITE_AUDIT_COLLECTION).insertOne(doc as never);
    },
    async counts(since) {
      const approvals = db.collection(WRITE_APPROVALS_COLLECTION);
      const [open, day] = await Promise.all([
        approvals.countDocuments({ status: { $in: ["proposed", "reviewing", "awaiting_approval", "review_failed"] } }),
        approvals.countDocuments({ proposedAt: { $gte: since }, refusedBy: { $ne: "cap" } }),
      ]);
      return { open, day };
    },
    async chatPageServed() {
      return (await db.collection(LOCAL_REQUESTS_COLLECTION).findOne({ _id: "runner" } as never))?.["chatPage"] === true;
    },
  };
}

const answer = (body: Record<string, unknown>): string => JSON.stringify(body);

// The model has no field for this: the operation policy runs the call inside it when the run's own calls show a join from
// the collection the index is on, as `withOwnerMessage` does for a preference. The runner lets a scheduled index on a
// small collection open a card for exactly `joinSeen: true`.
const joinSeen = new AsyncLocalStorage<true>();

export function withJoinSeen<Result>(run: () => Result): Result {
  return joinSeen.run(true, run);
}

// Context for the card only: a run that cannot say who asked still records its proposal.
function readAskedIn(currentPayload: (() => unknown) | undefined): AskedIn | undefined {
  try {
    return askedInOf(currentPayload?.());
  } catch {
    return undefined;
  }
}

export function registerWriteProposalTool(app: WriteProposalHost, options: WriteProposalOptions): void {
  const env = options.env ?? process.env;
  const owner = options.owner ?? resolveOwner();
  const now = options.now ?? Date.now;
  const newId = options.newId ?? (() => `w-${randomBytes(6).toString("hex")}`);
  let store: WriteProposalStore | undefined;

  app.tool({
    name: PROPOSE_WRITE_TOOL,
    // A rerun after a lost runner would insert a second proposal and audit row.
    onUnknownOutcome: "fail",
    description:
      `Propose one MongoDB or Atlas change (a write-class tool such as create-index, update-many, drop-collection or atlas-pause-resume-cluster) for ${owner.name} to approve. This only records the proposal: nothing runs until a separate checker model has reviewed it and ${owner.name} taps Approve on the chat page. \`tool\` is the MongoDB MCP tool name, \`arguments\` its arguments (the watched project and cluster are filled in; never pass connectionId or a password), and \`expectedEffect\` says in plain words what the change will do. Stream processing changes, new clusters, new projects, sample data, a cluster upgrade and pausing or resuming the cluster cost money, create resources or change the cluster: propose them only when ${owner.name} asks in their own chat message, and each runs only if ${owner.name} has switched its family on. An upgrade needs targetTier and keeps the cluster's provider and region. An upgrade, a pause and a resume run only when ${owner.name}'s whole chat message is its confirmation line: upgrade cluster "name" to M20 (with autoscaling on, add: with autoscaling to M40, or with autoscaling from M20 to M40 when you set a minimum); pause cluster "name"; resume cluster "name". drop-database, drop-collection, delete-many, update-many and every rename-collection run only when ${owner.name}'s whole chat message is the confirmation line for that action and target: drop database "db"; drop collection "db"."coll"; delete documents in "db"."coll"; update documents in "db"."coll"; rename collection "db"."coll" to "db"."coll2". So does drop-index on an index that is not plain: drop index "name" on "db"."coll". Nothing else may be in the message. Propose it anyway and give ${owner.name} the line to send; when ${owner.name}'s message is the line, propose exactly that. A scheduled check may propose drop-index only for a plain index (not unique, TTL, text, geospatial, search, partial, sparse, wildcard or with a collation). Two removals are proposed here too, only when ${owner.name} asks in their own chat message: atlas-delete-access-list-entry {entryValue} with the IP address or CIDR block exactly as listed, and atlas-delete-db-user {databaseName: admin or $external, username}. The writes of the runner's own MongoDB MCP server are proposed here too, only when ${owner.name} asks in their own chat message: atlas-local-create-deployment {deploymentName starting mongodbot-scratch-, loadSampleData only if asked}, atlas-local-delete-deployment {deploymentName starting mongodbot-scratch-} and atlas-connect-cluster {}. Before create-index, read mongodb__collection_indexes for the same database and collection in this turn. If a listed index starts with the same keys, also read its options with $indexStats. Propose one index at a time. Use this tool only when ${owner.name} asks for a change or a finding calls for one. Never say a proposed change has run.`,
    schema,
  })(async function propose_write(input?: unknown): Promise<string> {
    try {
      const parsed = schema.safeParse(input);
      const given = parsed.success ? objectOf(parsed.data.arguments) : undefined;
      if (!parsed.success || given === undefined) return answer({ ok: false, message: NOT_TEXT });
      const uri = env["MONGODB_URI"] ?? "";
      const database = env["MONGODB_DATABASE"] ?? "";
      if (uri === "" || database === "") return answer({ ok: false, message: "Proposals are unavailable: the store is not configured." });
      const target = options.target;
      if (target === undefined) return answer({ ok: false, message: "No watched target is configured, so nothing can be proposed." });

      const tool = canonicalWriteTool(parsed.data.tool);
      if (tool === undefined) {
        return answer({ ok: false, message: `${parsed.data.tool} is not a write-class MongoDB MCP tool. Read tools run directly; propose only changes. The write-class tools are: ${Object.keys(WRITE_MCP_TOOLS).sort().join(", ")}. The removals are: ${Object.keys(REMOVAL_TOOLS).join(", ")}. The local server's writes are: ${Object.keys(LOCAL_WRITE_TOOLS).join(", ")}.` });
      }
      store ??= (options.openStore ?? openDriverStore)(uri, database);
      const id = newId();
      const at = new Date(now());
      const scoped = scopeWrite({ target, scratchDatabases: options.scratchDatabases }, tool, given);
      const content = "reason" in scoped ? { tool, arguments: maskForDisplay(tool, given), target: null } : { tool: scoped.tool, arguments: scoped.arguments, target: scoped.target };
      const proposalDigest = proposalDigestOf({ ...content, expectedEffect: parsed.data.expectedEffect });
      const askedIn = readAskedIn(options.currentPayload);
      const link = askedIn === undefined ? {} : { askedIn };
      const refuse = async (by: "policy" | "cap", reason: string): Promise<string> => {
        await store!.insertAudit({
          writeId: id,
          proposalDigest,
          at,
          event: "refused",
          detail: { by, reason: maskText(reason), tool, arguments: maskForDisplay(tool, content.arguments), expectedEffect: maskText(parsed.data.expectedEffect), ...link },
        });
        return answer({ ok: false, id, status: "refused", reason, message: `Refused by the write ${by === "cap" ? "limits" : "policy"} and noted in the write audit: ${reason}. It is not waiting for ${owner.name} and will not run.` });
      };
      if ("reason" in scoped) return await refuse("policy", scoped.reason);
      if (!(await store.chatPageServed())) {
        return await refuse("policy", `${scoped.tool} cannot be approved here: approvals exist only on the local runner's chat page, which nothing here serves (a runner with a real Telegram bot has none). To make the change, set "_telegram": "stand-in" in the runner's values.json, restart the runner and ask again on that page, or make the change yourself`);
      }
      const counts = await store.counts(new Date(at.getTime() - DAY_MS));
      if (counts.open >= MAX_OPEN_PROPOSALS) {
        return await refuse("cap", `${MAX_OPEN_PROPOSALS} open proposals are already waiting for ${owner.name}; none more are accepted until some are decided`);
      }
      if (counts.day >= MAX_PROPOSALS_PER_DAY) {
        return await refuse("cap", `${MAX_PROPOSALS_PER_DAY} proposals were made in the last day, the most MongoDBot may make`);
      }
      await store.insertProposal({
        _id: id,
        status: "proposed",
        tool: scoped.tool,
        arguments: scoped.arguments,
        target: scoped.target,
        expectedEffect: parsed.data.expectedEffect,
        proposalDigest,
        proposedAt: at,
        ...link,
        ...(joinSeen.getStore() === true ? { joinSeen: true } : {}),
      });
      await store.insertAudit({
        writeId: id,
        proposalDigest,
        at,
        event: "proposed",
        detail: { tool: scoped.tool, target: scoped.target, expectedEffect: maskText(parsed.data.expectedEffect), arguments: maskForDisplay(scoped.tool, scoped.arguments) },
      });
      const note = gatedSwitchNote(scoped.tool) ?? localSwitchNote(scoped.tool);
      return answer({
        ok: true,
        id,
        status: "proposed",
        message: `Proposal ${id} is recorded. It has not run: a checker model reviews it, then ${owner.name} must approve it on the chat page. Tell ${owner.name} it is waiting for approval.${note === undefined ? "" : ` Tell ${owner.name} too: ${note}`}`,
      });
    } catch {
      // A driver error can carry the connection string, so none is echoed.
      return answer({ ok: false, message: "Proposals are unavailable right now. Nothing was proposed." });
    }
  });
}
