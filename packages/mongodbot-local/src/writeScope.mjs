import { createHash } from "node:crypto";
import { isIPv4, isIPv6 } from "node:net";

import { maskAddressPasswords } from "./addressMask.mjs";
import { GATED_WRITE_TOOLS, scopeGatedWrite } from "./gatedScope.mjs";
import { LOCAL_WRITE_TOOLS, scopeLocalWrite } from "./localScope.mjs";

// The runner's copy of the write policy that packages/mongodbot-agent/src/writeProposal.ts applies when a proposal is
// made, plus the allow lists only the runner holds: it must not trust the collection the agent can write to.
// writeScope.test.mjs holds a parity test against the agent package's build, so the runner cannot become looser unseen.
// The tool's allowed arguments come from its catalogue entry (minus connectionId, which the runner opens itself).

const CREDENTIAL_ARGUMENTS = {
  "atlas-create-db-user": ["password"],
  "atlas-streams-build": ["connectionConfig"],
  "atlas-streams-manage": ["connectionConfig"],
};
const SECRET_KEY = /pass(word|wd)?|secret|token|api[-_]?key|private[-_]?key|credential/i;
const SERVER_JAVASCRIPT_OPERATORS = ["$where", "$function", "$accumulator"];
const SERVER_JAVASCRIPT_REASON = "server-side JavaScript ($where, $function, $accumulator and every $_internal operator) is not allowed at any depth.";
const QUERY_ARGUMENTS = ["filter", "update", "documents"];
// MongoDB nests a document at most 100 levels (manual, reference/limits), and the list of documents adds one.
const MAX_WRITE_DEPTH = 101;
const USER_ROLES = ["read", "readWrite"];
const ROLE_KEYS = ["roleName", "databaseName", "collectionName"];
// This project's own limits on how wide an access list entry may open the cluster; Atlas itself accepts any prefix.
const WIDEST_PREFIX = { 4: 16, 6: 48 };

function hideSecretKeys(value, depth = 0) {
  if (depth > 20) return "[too deep]";
  if (Array.isArray(value)) return value.map((item) => hideSecretKeys(item, depth + 1));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, SECRET_KEY.test(key) ? "***" : hideSecretKeys(item, depth + 1)]));
  return value;
}

function hideConnectionPasswords(value, depth = 0) {
  if (depth > MAX_WRITE_DEPTH + 1) return "[too deep]";
  if (typeof value === "string") return maskAddressPasswords(value);
  if (Array.isArray(value)) return value.map((item) => hideConnectionPasswords(item, depth + 1));
  if (value !== null && typeof value === "object" && !(value instanceof Date)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, hideConnectionPasswords(item, depth + 1)]));
  return value;
}

// What the card, the Sentinel and the audit show. Only a credential argument of a credential tool and the password
// inside a connection string are hidden, and a write whose other arguments hold such a password is refused
// (hiddenArgument), so nobody approves what the card showed in part.
export function maskForDisplay(tool, args) {
  const hidden = new Set(CREDENTIAL_ARGUMENTS[tool] ?? []);
  const shown = Object.fromEntries(Object.entries(args ?? {}).map(([key, value]) => [key, !hidden.has(key) ? value : key === "connectionConfig" ? hideSecretKeys(value) : "***"]));
  return hideConnectionPasswords(shown);
}

const HIDDEN_TEXT_REASON = "holds a password inside an address (scheme://name:password@host), or is nested too deep to show. The card would hide that, and nothing is approved half-read: leave it out, or make this change yourself";

// The first argument, credential arguments aside, that the card could not show as the write sends it.
function hiddenArgument(tool, args) {
  const credentials = CREDENTIAL_ARGUMENTS[tool] ?? [];
  return Object.entries(args).find(([name, value]) => !credentials.includes(name) && JSON.stringify(hideConnectionPasswords(value, 1)) !== JSON.stringify(value))?.[0];
}

// For free text a proposer wrote or is quoted in: an expected effect, a refusal's reason.
export const maskText = (text) => hideConnectionPasswords(text);

// For documents exported to a file: secret-named fields and passwords in connection strings.
export const maskExported = (value) => hideConnectionPasswords(hideSecretKeys(value));

// The digest of what was proposed, with key order as given.
export function proposalDigestOf({ tool, arguments: args, target, expectedEffect }) {
  return createHash("sha256").update(JSON.stringify({ tool, arguments: args, target, expectedEffect })).digest("hex");
}

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// A write argument, or one stage or document of it, may arrive as a JSON string.
function parseJson(value) {
  if (typeof value !== "string" || !/^[[{"]/.test(value.trim())) return value;
  try {
    return parseJson(JSON.parse(value.trim()));
  } catch {
    return value;
  }
}

// A value nested deeper than MongoDB stores counts, because it was not read.
function usesServerJavaScript(value, depth = 0) {
  if (depth > MAX_WRITE_DEPTH) return true;
  if (Array.isArray(value)) return value.some((item) => usesServerJavaScript(item, depth + 1));
  if (!isPlainObject(value)) return false;
  return Object.entries(value).some(([name, child]) => SERVER_JAVASCRIPT_OPERATORS.includes(name) || name.startsWith("$_internal") || usesServerJavaScript(child, depth + 1));
}

function writeUsesServerJavaScript(argument) {
  const value = parseJson(argument);
  return usesServerJavaScript(Array.isArray(value) ? value.map(parseJson) : value);
}

const watchedDatabase = (name, scope) => name === scope.target.databaseName || scope.scratchDatabases.includes(name);

function userViolation(args, scope) {
  if (Object.hasOwn(args, "password")) return "a password may not be proposed: leave it out, so the server generates one and it is shown once when you approve";
  const allowed = (role) => isPlainObject(role) && Object.keys(role).every((key) => ROLE_KEYS.includes(key)) && USER_ROLES.includes(role.roleName) && watchedDatabase(role.databaseName, scope);
  if (!Array.isArray(args.roles) || args.roles.length === 0 || !args.roles.every(allowed)) {
    return "roles must each be " + USER_ROLES.join(" or ") + " on the watched database " + scope.target.databaseName + " or a scratch database";
  }
  return undefined;
}

// The address as one number, so a block is judged by the network it names, however it was written.
export function addressNumber(address, version) {
  if (version === 4) return address.split(".").reduce((number, part) => (number << 8n) | BigInt(part), 0n);
  // The URL parser writes every form of an IPv6 address, a dotted IPv4 tail included, as hexadecimal groups.
  const [head, tail] = new URL("http://[" + address + "]").hostname.slice(1, -1).split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const end = tail ? tail.split(":") : [];
    groups.push(...Array(8 - groups.length - end.length).fill("0"), ...end);
  }
  return groups.reduce((number, group) => (number << 16n) | BigInt("0x" + group), 0n);
}

function addressViolation(value, isBlock) {
  const kind = isBlock ? "a CIDR block" : "an IP address";
  if (typeof value !== "string") return "an entry is not " + kind;
  const [address, prefix, ...rest] = value.split("/");
  const version = isIPv4(address) ? 4 : isIPv6(address) && !address.includes("%") ? 6 : 0;
  if (!version || rest.length > 0 || (isBlock ? !/^\d{1,3}$/.test(prefix ?? "") || Number(prefix) > (version === 4 ? 32 : 128) : prefix !== undefined)) return value + " is not " + kind;
  const bits = version === 4 ? 32 : 128;
  const length = isBlock ? Number(prefix) : bits;
  const hostBits = BigInt(bits - length);
  const network = (addressNumber(address, version) >> hostBits) << hostBits;
  if (network === 0n) return value + " names the all-addresses " + (isBlock ? "network" : "address") + ", which is refused";
  // Global unicast is 2000::/3 (RFC 4291 2.4; IANA assigns global unicast only from it): a block is inside it when its network is and its prefix is no shorter.
  if (version === 6 && network >> 125n !== 1n) return value + " is outside the IPv6 global unicast range 2000::/3, the only IPv6 range allowed here; for an IPv4 client give the IPv4 address or block";
  if (isBlock && Number(prefix) < WIDEST_PREFIX[version]) return value + " is broader than /" + WIDEST_PREFIX[version] + ", this project's limit for IPv" + version;
  return undefined;
}

function accessViolation(args) {
  const entries = [];
  for (const [name, isBlock] of [["ipAddresses", false], ["cidrBlocks", true]]) {
    if (args[name] === undefined) continue;
    if (!Array.isArray(args[name])) return name + " must be a list";
    entries.push(...args[name].map((value) => [value, isBlock]));
  }
  if (entries.length === 0) return "name at least one entry in ipAddresses or cidrBlocks";
  for (const [value, isBlock] of entries) {
    const violation = addressViolation(value, isBlock);
    if (violation !== undefined) return violation;
  }
  return undefined;
}

// A removal narrows what may connect, so any width may go; the value must still read as an address or a block.
function entryRemovalViolation(args) {
  const value = args.entryValue;
  const [address, prefix, ...rest] = typeof value === "string" ? value.split("/") : [""];
  const version = isIPv4(address) ? 4 : isIPv6(address) && !address.includes("%") ? 6 : 0;
  if (!version || rest.length > 0 || (prefix !== undefined && (!/^\d{1,3}$/.test(prefix) || Number(prefix) > (version === 4 ? 32 : 128)))) return "entryValue must be one IP address or CIDR block, exactly as the access list shows it";
  return undefined;
}

function userRemovalViolation(args) {
  if (args.databaseName !== "admin" && args.databaseName !== "$external") return "databaseName must be admin or $external";
  const name = args.username;
  // "." and ".." would change which resource the request path names.
  if (typeof name !== "string" || name === "" || name === "." || name === "..") return "username must name one database user";
  // mongodb-mcp-server names the temporary users it creates mcpUser<uuid> (tools-atlas connectCluster).
  if (/^mcpuser/i.test(name)) return name + " is a temporary user the Atlas MCP server created; it expires by itself";
  return undefined;
}

const TOOL_RULES = {
  "atlas-create-db-user": userViolation,
  "atlas-create-access-list": accessViolation,
  "atlas-delete-access-list-entry": entryRemovalViolation,
  "atlas-delete-db-user": userRemovalViolation,
};

const FILTERED_WRITES = ["delete-many", "update-many"];
const NO_CONDITION_KEYS = ["$comment", "__proto__"];
const NO_CONDITION_REASON = "filter is required and must set a condition: a missing or empty filter selects every document in the collection. Pass a filter object that selects only the documents meant";

// countDocuments refuses these (mongod 8.3.3, Location5626500) while deleteMany and updateMany run them, so a filter that
// holds one could change every document without anyone having seen a number.
const UNCOUNTABLE_OPERATORS = ["$near", "$nearSphere", "$geoNear"];
const UNCOUNTABLE_REASON = "filter: $near, $nearSphere and $geoNear are not allowed in a filtered write: the count cannot evaluate them, so how many documents it would change cannot be shown. Use $geoWithin, or name the documents by their ids";

function usesUncountable(value, depth = 0) {
  if (depth > MAX_WRITE_DEPTH) return true;
  if (Array.isArray(value)) return value.some((item) => usesUncountable(item, depth + 1));
  if (!isPlainObject(value)) return false;
  return Object.entries(value).some(([name, child]) => UNCOUNTABLE_OPERATORS.includes(name) || usesUncountable(child, depth + 1));
}

// What a filtered bulk write's filter may use. It is counted before the owner approves and again before it runs, so only
// operators that select the same documents both times are listed; the agent's filterOperators.ts holds the same lists.
const LOGICAL = ["$and", "$or", "$nor"];
const DATA_ONLY = ["$comment", "$text", "$jsonSchema"];
const FIELD_OPERATORS = ["$eq", "$ne", "$gt", "$gte", "$lt", "$lte", "$in", "$nin", "$exists", "$type", "$mod", "$regex", "$options", "$size", "$bitsAllClear", "$bitsAllSet", "$bitsAnyClear", "$bitsAnySet"];
const GEO = ["$geoWithin", "$geoIntersects"];
const GEO_SHAPES = ["$geometry", "$box", "$polygon", "$center", "$centerSphere"];
const EXTENDED_JSON = ["$oid", "$date", "$numberInt", "$numberLong", "$numberDouble", "$numberDecimal", "$binary", "$type", "$uuid", "$regularExpression", "$timestamp", "$minKey", "$maxKey", "$undefined", "$symbol", "$dbPointer", "$ref", "$id", "$db"];
const EXTENDED_JSON_MARKS = ["$oid", "$date", "$numberInt", "$numberLong", "$numberDouble", "$numberDecimal", "$binary", "$uuid", "$regularExpression", "$timestamp", "$minKey", "$maxKey", "$undefined", "$symbol", "$dbPointer", "$ref"];
const EXPRESSION_OPERATORS = (
  "abs acos acosh add allElementsTrue and anyElementTrue arrayElemAt arrayToObject asin asinh atan atan2 atanh avg binarySize bitAnd bitNot bitOr bitXor bsonSize ceil cmp concat concatArrays cond convert cos cosh " +
  "dateAdd dateDiff dateFromParts dateFromString dateSubtract dateToParts dateToString dateTrunc dayOfMonth dayOfWeek dayOfYear degreesToRadians divide eq exp filter first firstN floor getField gt gte hour ifNull in " +
  "indexOfArray indexOfBytes indexOfCP isArray isNumber isoDayOfWeek isoWeek isoWeekYear last lastN let ln log log10 lt lte ltrim map max maxN median mergeObjects millisecond min minN minute mod month multiply ne not " +
  "objectToArray or percentile pow radiansToDegrees range reduce regexFind regexFindAll regexMatch replaceAll replaceOne reverseArray round rtrim second setDifference setEquals setField setIntersection setIsSubset " +
  "setUnion sin sinh size slice sortArray split sqrt stdDevPop stdDevSamp strcasecmp strLenBytes strLenCP substr substrBytes substrCP subtract sum switch tan tanh toBool toDate toDecimal toDouble toHashedIndexKey " +
  "toInt toLong toLower toObjectId toString toUpper toUUID trim trunc tsIncrement tsSecond type week year zip"
)
  .split(" ")
  .map((name) => "$" + name);
// $$NOW and $$CLUSTER_TIME are read when the command runs.
const CHANGING_VARIABLES = /^\$\$(NOW|CLUSTER_TIME)\b/;
const NOT_THE_SAME_TWICE = ["$rand", "$sampleRate", "$createObjectId", "$meta"];

const isOperatorObject = (value) => value !== null && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const twice = (what) => `${what} cannot give the same count twice, so how many documents the write would change cannot be shown. Name the values or the ids instead`;
const unlisted = (what) => `${what} is not on the list of operators a filtered write may use`;
const refusal = (name) => (NOT_THE_SAME_TWICE.includes(name) ? twice(name) : unlisted(name));

const firstFound = (items, find) => {
  for (const item of items) {
    const found = find(item);
    if (found !== undefined) return found;
  }
  return undefined;
};

function expressionViolation(value, depth) {
  if (depth > MAX_WRITE_DEPTH) return unlisted("a filter nested this deep");
  if (typeof value === "string") return CHANGING_VARIABLES.test(value) ? twice(value.split(".")[0]) : undefined;
  if (Array.isArray(value)) return firstFound(value, (item) => expressionViolation(item, depth + 1));
  if (!isOperatorObject(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.some((key) => EXTENDED_JSON_MARKS.includes(key))) return keys.every((key) => EXTENDED_JSON.includes(key)) ? undefined : unlisted(keys.join(", "));
  return firstFound(Object.entries(value), ([key, child]) => {
    if (key.startsWith("$") && !EXPRESSION_OPERATORS.includes(key) && key !== "$literal") return refusal(key);
    return key === "$literal" ? undefined : expressionViolation(child, depth + 1);
  });
}

// What stands against one field: a plain value to equal, or operators.
function conditionViolation(value, depth) {
  if (depth > MAX_WRITE_DEPTH) return unlisted("a filter nested this deep");
  if (!isOperatorObject(value)) return undefined;
  const keys = Object.keys(value);
  if (!keys.some((key) => key.startsWith("$"))) return undefined;
  if (keys.some((key) => EXTENDED_JSON_MARKS.includes(key)) && keys.every((key) => EXTENDED_JSON.includes(key))) return undefined;
  return firstFound(Object.entries(value), ([key, child]) => {
    if (FIELD_OPERATORS.includes(key)) return undefined;
    if (key === "$not") return conditionViolation(child, depth + 1);
    if (key === "$all") return Array.isArray(child) ? firstFound(child, (item) => (isOperatorObject(item) && "$elemMatch" in item ? conditionViolation(item, depth + 1) : undefined)) : undefined;
    if (key === "$elemMatch") {
      if (!isOperatorObject(child)) return undefined;
      const onValues = Object.keys(child).every((name) => name.startsWith("$") && !LOGICAL.includes(name) && name !== "$expr");
      return onValues ? conditionViolation(child, depth + 1) : filterViolation(child, depth + 1);
    }
    if (GEO.includes(key)) return isOperatorObject(child) ? firstFound(Object.keys(child), (name) => (GEO_SHAPES.includes(name) ? undefined : unlisted(name))) : undefined;
    return refusal(key);
  });
}

function filterViolation(filter, depth = 0) {
  if (depth > MAX_WRITE_DEPTH) return unlisted("a filter nested this deep");
  if (!isOperatorObject(filter)) return undefined;
  return firstFound(Object.entries(filter), ([key, value]) => {
    if (!key.startsWith("$")) return conditionViolation(value, depth + 1);
    if (LOGICAL.includes(key)) return Array.isArray(value) ? firstFound(value, (item) => filterViolation(item, depth + 1)) : undefined;
    if (key === "$expr") return expressionViolation(value, depth + 1);
    return DATA_ONLY.includes(key) ? undefined : refusal(key);
  });
}

const setsCondition = (filter) => isPlainObject(filter) && Object.entries(filter).some(([name, value]) => !NO_CONDITION_KEYS.includes(name) && value !== undefined);

// Returns { tool, arguments, target } with the watched project and cluster filled in where the arguments left them out,
// or { reason }. `scope` is { target: { projectId, clusterName, databaseName }, scratchDatabases }.
export function scopeWrite(scope, entry, tool, args) {
  const scoped = scopeByRules(scope, entry, tool, args);
  const hidden = "reason" in scoped ? undefined : hiddenArgument(tool, scoped.arguments);
  return hidden === undefined ? scoped : { reason: tool + ": " + hidden + " " + HIDDEN_TEXT_REASON };
}

function scopeByRules(scope, entry, tool, args) {
  const allowed = entry.arguments.filter((name) => name !== "connectionId");
  const unknown = Object.keys(args).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) return { reason: tool + ": arguments " + unknown.join(", ") + " are not in the catalogue entry" };
  if (GATED_WRITE_TOOLS.has(tool)) return scopeGatedWrite(scope, tool, args);
  if (LOCAL_WRITE_TOOLS.has(tool)) return scopeLocalWrite(scope, tool, args);
  // The gate counts a bulk write's filter on the watched cluster before the Sentinel or the owner has seen the proposal.
  const script = QUERY_ARGUMENTS.find((name) => writeUsesServerJavaScript(args[name]));
  if (script !== undefined) return { reason: tool + ": " + script + ": " + SERVER_JAVASCRIPT_REASON };
  if (FILTERED_WRITES.includes(tool) && !setsCondition(args.filter)) return { reason: tool + ": " + NO_CONDITION_REASON };
  if (FILTERED_WRITES.includes(tool) && usesUncountable(args.filter)) return { reason: tool + ": " + UNCOUNTABLE_REASON };
  const operator = FILTERED_WRITES.includes(tool) ? filterViolation(args.filter) : undefined;
  if (operator !== undefined) return { reason: tool + ": filter: " + operator };
  const { target } = scope;
  const filled = { ...args };
  const hasProject = allowed.includes("projectId");
  const hasDatabase = allowed.includes("database");
  if (!hasProject && !hasDatabase) return { reason: tool + " is not scoped to the watched project " + target.projectId + ", so it cannot be run" };
  if (hasProject) {
    if (filled.projectId === undefined) filled.projectId = target.projectId;
    if (filled.projectId !== target.projectId) return { reason: tool + ": project " + String(filled.projectId) + " is not the watched project " + target.projectId };
  }
  if (allowed.includes("clusterName")) {
    if (filled.clusterName === undefined) filled.clusterName = target.clusterName;
    if (filled.clusterName !== target.clusterName) return { reason: tool + ": cluster " + String(filled.clusterName) + " is not the watched cluster " + target.clusterName };
  }
  if (tool === "atlas-create-db-user") {
    const clusters = filled.clusters;
    if (!Array.isArray(clusters) || clusters.length === 0 || clusters.some((cluster) => cluster !== target.clusterName)) {
      return { reason: tool + ": clusters is required and must list only the watched cluster " + target.clusterName + ", so the user cannot reach the project's other clusters" };
    }
  }
  const violation = TOOL_RULES[tool]?.(filled, scope);
  if (violation !== undefined) return { reason: tool + ": " + violation };
  let database;
  if (hasDatabase) {
    const named = filled.database;
    if (typeof named !== "string" || named === "") return { reason: tool + " needs a database: the watched " + target.databaseName };
    if (named !== target.databaseName && !scope.scratchDatabases.includes(named)) return { reason: tool + ": database " + named + " is not the watched database " + target.databaseName };
    database = named;
  }
  return { tool, arguments: filled, target: { projectId: target.projectId, clusterName: target.clusterName, ...(database === undefined ? {} : { database }) } };
}
