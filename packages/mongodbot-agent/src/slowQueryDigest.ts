// The hosted Performance Advisor answers with raw slow query log lines, about 1.8 KB each and twice over (as text and as
// structured content). Read as they come, fifty of them outgrow the context, so the model is given one entry per query
// shape instead.
import { ToolMessage } from "@langchain/core/messages";
import { createMiddleware, type AgentMiddleware } from "langchain";

import { textOf } from "./evidenceLedger.js";

export const ADVISOR_TOOL = "mongodb__atlas_get_performance_advisor";

const SHAPES_SHOWN = 25;
const SUMMARY_CHARS = 15_000;
const COMMAND_CHARS = 1_200;
const APPS_SHOWN = 3;
const LOG_LIMIT = "Since MongoDB 8.0 the log's threshold counts working time, so a query that only waits may be missing here.";
const SUMMARIZED = "[Summarized by query shape in structuredContent.slowQueryShapes; literal values are replaced by their type.]";

// Of the slowest execution, so that the numbers of one shape are numbers that happened together.
const COUNTED = [
  "keysExamined",
  "docsExamined",
  "nreturned",
  "nMatched",
  "nModified",
  "ninserted",
  "ndeleted",
  "keysInserted",
  "keysDeleted",
  "writeConflicts",
  "numYields",
  "planningTimeMicros",
  "reslen",
  "workingMillis",
] as const;
const FLAGGED = ["hasSortStage", "usedDisk", "replanned", "fromMultiPlanner"] as const;

// What belongs to the session and not to the query, at the top of a command.
const SESSION = new Set(["lsid", "$clusterTime", "$db", "$readPreference", "cursor", "signature", "txnNumber", "autocommit", "startTransaction", "readConcern", "writeConcern"]);
const FIELD_PATH = /^\$\$?[A-Za-z_][\w.]*$/;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function typed(value: unknown): string | undefined {
  if (!isObject(value)) return undefined;
  if ("$oid" in value) return "?objectId";
  if ("$date" in value) return "?date";
  if ("$uuid" in value) return "?uuid";
  if ("$binary" in value) return "?binary";
  if ("$numberLong" in value || "$numberInt" in value || "$numberDouble" in value || "$numberDecimal" in value) return "?number";
  const regex = value["$regularExpression"];
  if (isObject(regex)) return String(regex["pattern"]).startsWith("^") ? "?regex(anchored)" : "?regex";
  return undefined;
}

// Every function below reads a value by where it stands in the command, never by what a field happens to be called.
type Reader = (value: unknown) => unknown;

const isLiteral = (value: unknown): boolean => typed(value) !== undefined || (!isObject(value) && !Array.isArray(value) && !(typeof value === "string" && FIELD_PATH.test(value)));

function fields(value: Record<string, unknown>, read: (name: string, child: unknown) => unknown): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).map(([name, child]) => [name, read(name, child)]));
}

/** A list of values folds to its type and length; anything with structure or a field in it keeps each item in its place. */
function list(items: unknown[], read: Reader): unknown[] {
  if (items.length > 3 && items.every(isLiteral)) return [`${read(items[0]) as string} x${items.length}`];
  return items.map(read);
}

const masked: Reader = (value) => {
  if (value === null) return null;
  if (Array.isArray(value)) return list(value, masked);
  const type = typed(value);
  if (type !== undefined) return type;
  if (isObject(value)) return fields(value, (_, child) => masked(child));
  return `?${typeof value}`;
};

const kept: Reader = (value) => {
  if (Array.isArray(value)) return value.map(kept);
  return typed(value) ?? (isObject(value) ? fields(value, (_, child) => kept(child)) : value);
};

const predicate: Reader = (value) => {
  if (Array.isArray(value)) return list(value, predicate);
  if (!isObject(value) || typed(value) !== undefined) return masked(value);
  return fields(value, (name, child) => {
    if (name === "$expr") return expression(child);
    // Which index can serve a predicate turns on these.
    if (name === "$exists" || name === "$type" || name === "$options") return kept(child);
    if (name === "$regex" && typeof child === "string") return child.startsWith("^") ? "?regex(anchored)" : "?regex";
    return predicate(child);
  });
};

const expression: Reader = (value) => {
  if (Array.isArray(value)) return list(value, expression);
  if (typeof value === "string") return FIELD_PATH.test(value) ? value : "?string";
  if (!isObject(value) || typed(value) !== undefined) return masked(value);
  return fields(value, (name, child) => (name === "$literal" ? masked(child) : expression(child)));
};

/** A projection's own numbers and booleans include or exclude a field; what it computes is an expression. */
const projection: Reader = (value) => {
  if (!isObject(value)) return masked(value);
  return fields(value, (name, child) => {
    if (typeof child === "number" || typeof child === "boolean") return child;
    if (name === "$elemMatch") return predicate(child);
    if (name === "$slice" || name === "$meta") return kept(child);
    // Nested fields are still a projection; an operator computes from values, numbers included.
    return isObject(child) && !Object.keys(child).some((key) => key.startsWith("$")) ? projection(child) : expression(child);
  });
};

// Atlas Search names the index and the fields; everything else is what was searched for.
const search: Reader = (value) => {
  if (Array.isArray(value)) return list(value, search);
  if (!isObject(value) || typed(value) !== undefined) return masked(value);
  return fields(value, (name, child) => (name === "path" || name === "index" ? kept(child) : search(child)));
};

const joined = (spec: unknown): unknown => {
  if (!isObject(spec)) return kept(spec);
  return fields(spec, (name, child) => {
    if (name === "pipeline") return pipeline(child);
    if (name === "let" || name === "startWith") return expression(child);
    if (name === "restrictSearchWithMatch") return predicate(child);
    return kept(child);
  });
};

const STAGES: Readonly<Record<string, Reader>> = {
  $match: predicate,
  $sort: kept,
  $limit: kept,
  $skip: kept,
  $sample: kept,
  $count: kept,
  $unset: kept,
  $unwind: kept,
  $out: kept,
  // whenMatched may be a pipeline that sets values.
  $merge: (spec) => (isObject(spec) ? fields(spec, (name, child) => (name === "whenMatched" && Array.isArray(child) ? pipeline(child) : name === "let" ? expression(child) : kept(child))) : kept(spec)),
  $project: projection,
  $lookup: joined,
  $graphLookup: joined,
  $unionWith: joined,
  $search: search,
  $searchMeta: search,
  $vectorSearch: (spec) => (isObject(spec) ? fields(spec, (name, child) => (name === "filter" ? predicate(child) : name === "queryVector" || name === "query" ? masked(child) : kept(child))) : masked(spec)),
  $facet: (spec) => (isObject(spec) ? fields(spec, (_, child) => pipeline(child)) : masked(spec)),
};

function pipeline(value: unknown): unknown {
  if (!Array.isArray(value)) return masked(value);
  return value.map((stage) => (isObject(stage) ? fields(stage, (name, spec) => (STAGES[name] ?? expression)(spec)) : masked(stage)));
}

const change: Reader = (value) => (Array.isArray(value) ? pipeline(value) : predicate(value));

// The parts of a command that are not values a user typed. Anything not named here is masked.
const PARTS: Readonly<Record<string, Reader>> = {
  filter: predicate,
  query: predicate,
  q: predicate,
  u: change,
  pipeline,
  projection,
  fields: projection,
  sort: kept,
  hint: kept,
  collation: kept,
  limit: kept,
  skip: kept,
  batchSize: kept,
  maxTimeMS: kept,
  multi: kept,
  upsert: kept,
  ordered: kept,
  remove: kept,
  new: kept,
  allowDiskUse: kept,
  singleBatch: kept,
};
// Their string is a collection or, for distinct, a field.
const NAMING = new Set(["find", "aggregate", "count", "distinct", "insert", "delete", "findAndModify", "update", "collection", "key"]);

function shaped(value: unknown): unknown {
  if (!isObject(value)) return masked(value);
  return Object.fromEntries(
    Object.entries(value)
      .filter(([name]) => !SESSION.has(name))
      .map(([name, child]) => {
        if (NAMING.has(name) && typeof child === "string") return [name, child];
        if (name === "update") return [name, change(child)];
        if ((name === "updates" || name === "deletes") && Array.isArray(child)) return [name, child.map(shaped)];
        return [name, (PARTS[name] ?? masked)(child)];
      }),
  );
}

function bounded(command: unknown): unknown {
  const text = JSON.stringify(command);
  return text.length <= COMMAND_CHARS ? command : `${text.slice(0, COMMAND_CHARS)}… (${text.length - COMMAND_CHARS} more characters)`;
}

interface Line {
  readonly namespace: string;
  readonly at: string;
  readonly attr: Record<string, unknown>;
  readonly router: boolean;
}

function read(row: unknown): Line | undefined {
  if (!isObject(row) || typeof row["line"] !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(row["line"]);
    if (!isObject(parsed) || !isObject(parsed["attr"])) return undefined;
    const when = isObject(parsed["t"]) ? parsed["t"]["$date"] : undefined;
    const attr = parsed["attr"];
    return { namespace: String(row["namespace"] ?? attr["ns"] ?? ""), at: typeof when === "string" && !Number.isNaN(Date.parse(when)) ? when : "", attr, router: parsed["svc"] === "R" };
  } catch {
    return undefined;
  }
}

// The same rules as the scheduled checks' slowQueryDetector.js, which runs on Node.js 10 in Atlas and cannot share this module.
const OWN_APPS = /^(mongot\b|MongoDB (Automation|Monitoring|CPS|MCP Server)\b)/;

/** MongoDB's own agents, Atlas Search, the MCP server this answer came through, and the server's internal commands. */
function isOwnTraffic({ attr }: Line): boolean {
  if (typeof attr["appName"] === "string" && OWN_APPS.test(attr["appName"])) return true;
  return attr["isFromUserConnection"] === false && isObject(attr["command"]) && (Object.keys(attr["command"])[0] ?? "").startsWith("_");
}

const amount = (value: unknown): number => (typeof value === "number" && value > 0 ? value : 0);
const childrenOf = (value: unknown): unknown[] => (isObject(value) ? Object.values(value) : []);
const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);
const micros = (value: unknown, field: string): number => (isObject(value) ? amount(value[field]) / 1000 : 0);
const queued = (queues: unknown, name: string): number => (isObject(queues) ? micros(queues[name], "totalTimeQueuedMicros") : 0);

const WAITS = {
  tickets: "waiting for an execution ticket",
  locks: "waiting for a lock",
  flowControl: "waiting for flow control",
  writeConcern: "waiting for write concern",
  entry: "waiting for entry to the server",
  shards: "waiting for other shards",
} as const;
type Wait = keyof typeof WAITS;

// The server takes tickets, locks and flow control out of workingMillis and leaves the other three in, so those are added to the waiting.
function waitsOf(attr: Record<string, unknown>): Record<Wait, number> {
  return {
    tickets: queued(attr["queues"], "execution"),
    locks: sum(childrenOf(attr["locks"]).flatMap((type) => (isObject(type) ? childrenOf(type["timeAcquiringMicros"]).map(amount) : []))) / 1000,
    flowControl: micros(attr["flowControl"], "timeAcquiringMicros"),
    writeConcern: amount(attr["waitForWriteConcernDurationMillis"]),
    entry: queued(attr["queues"], "ingress"),
    shards: amount(attr["remoteOpWaitMillis"]),
  };
}

interface Spent {
  keys: number;
  timed: number;
  working: number;
  waiting: number;
  conflicted: number;
  docs: number;
  returned: number;
  scanDocs: number;
  largestScan: number;
  readonly waits: Record<Wait, number>;
}

const unspent = (): Spent => ({ keys: 0, timed: 0, working: 0, waiting: 0, conflicted: 0, docs: 0, returned: 0, scanDocs: 0, largestScan: 0, waits: { tickets: 0, locks: 0, flowControl: 0, writeConcern: 0, entry: 0, shards: 0 } });

function spend(spent: Spent, attr: Record<string, unknown>, millis: number): void {
  const docs = amount(attr["docsExamined"]);
  spent.docs += docs;
  spent.keys += amount(attr["keysExamined"]);
  spent.returned += amount(attr["nreturned"]);
  if (/\bCOLLSCAN\b/.test(String(attr["planSummary"] ?? ""))) {
    spent.scanDocs += docs;
    spent.largestScan = Math.max(spent.largestScan, docs);
  }
  if (amount(attr["writeConflicts"]) > 0) spent.conflicted += millis;
  const working = attr["workingMillis"];
  if (typeof working !== "number") return;
  const waits = waitsOf(attr);
  spent.timed += 1;
  spent.working += working;
  spent.waiting += Math.min(millis, amount(millis - working) + waits.writeConcern + waits.entry + waits.shards);
  for (const name of Object.keys(waits) as Wait[]) spent.waits[name] += waits[name];
}

function readingOf(spent: Spent, total: number, runs: number): string | undefined {
  // workingMillis is in whole milliseconds, so one lost millisecond a run is no waiting.
  if ((spent.waiting - runs) * 2 >= total) {
    const [cause] = (Object.keys(WAITS) as Wait[]).sort((a, b) => spent.waits[b] - spent.waits[a]);
    const waited = cause !== undefined && spent.waits[cause] * 2 >= spent.waiting ? WAITS[cause] : "waiting, the log does not say for what";
    const scans = spent.scanDocs >= 100 * runs && spent.largestScan >= 1000;
    const examined = Math.max(spent.docs, spent.keys);
    const readsFar = examined >= 1000 * runs && examined >= 100 * Math.max(spent.returned, 1);
    if (scans || readsFar) return `heavy, and also ${waited}: it can wait behind copies of itself, so the waiting does not clear it`;
    return waited === WAITS.shards ? "time mostly spent on other shards: they did that work, so look at this query's plan there first" : `mostly ${waited}: look for the work it waits behind first`;
  }
  if (spent.conflicted * 2 >= total) return "mostly in runs that hit write conflicts: their retries count as working, so it may be waiting for other writes";
  return (total - spent.waiting) * 2 > total && spent.working > 0 ? "mostly working" : undefined;
}

/** Where the shape's time went, or nothing unless every line carries working time: before MongoDB 8.0 its absence says nothing. */
function timeOf({ spent, count, totalMillis }: Shape): Record<string, unknown> | undefined {
  if (spent.timed < count || totalMillis === 0) return undefined;
  const waitedFor = Object.fromEntries(Object.entries(spent.waits).filter(([, millis]) => millis >= 1).map(([name, millis]) => [name, Math.round(millis)]));
  const reading = readingOf(spent, totalMillis, count);
  return {
    workingMillis: spent.working,
    waitingMillis: Math.round(spent.waiting),
    waitingPercent: Math.round((spent.waiting * 100) / totalMillis),
    waitedForMillis: waitedFor,
    ...(reading === undefined ? {} : { reading }),
  };
}

const isString = (value: unknown): value is string => typeof value === "string";

/** The server's hash of the query: a shard's line has it inside the command its router sent. */
function queryShapeHashOf(attr: Record<string, unknown>): string | undefined {
  const sent = [attr["originatingCommand"], attr["command"]].map((command) => (isObject(command) ? command["originalQueryShapeHash"] : undefined));
  return [attr["queryShapeHash"], ...sent].find(isString);
}

/** The lines without those a router (mongos) wrote for work the shards' own lines show: at least half of its time, for a few of many runs do not show it. */
function withoutRepeats(lines: readonly Line[]): Line[] {
  const hashed = ({ namespace, attr }: Line) => `${namespace}#${queryShapeHashOf(attr) ?? ""}`;
  // Only for shards whose lines do not name the query.
  const planned = ({ namespace, attr }: Line) => `${namespace}#plan ${String(attr["planCacheShapeHash"] ?? "")}`;
  const named = ({ attr }: Line) => queryShapeHashOf(attr) !== undefined;
  const total = (some: readonly Line[], nameOf: (line: Line) => string) => {
    const millis = new Map<string, number>();
    for (const line of some) millis.set(nameOf(line), (millis.get(nameOf(line)) ?? 0) + amount(line.attr["durationMillis"]));
    return (name: string) => millis.get(name) ?? 0;
  };
  const shards = lines.filter((line) => !line.router);
  const byHash = total(shards.filter(named), hashed);
  const byPlan = total(shards.filter((line) => !named(line) && line.attr["planCacheShapeHash"] !== undefined), planned);
  const ofRouters = total(lines.filter((line) => line.router && named(line)), hashed);
  return lines.filter((line) => !line.router || !named(line) || (byHash(hashed(line)) + byPlan(planned(line))) * 2 < ofRouters(hashed(line)));
}

interface Shape {
  readonly spent: Spent;
  readonly described: Record<string, unknown>;
  readonly apps: Set<string>;
  readonly flags: Set<string>;
  count: number;
  untimed: number;
  totalMillis: number;
  slowest?: { millis: number } & Record<string, number>;
  first?: string;
  last?: string;
}

function added(shape: Shape, { at, attr }: Line): void {
  shape.count += 1;
  if (typeof attr["appName"] === "string") shape.apps.add(attr["appName"]);
  for (const flag of FLAGGED) if (attr[flag]) shape.flags.add(flag);
  if (at !== "") {
    if (shape.first === undefined || Date.parse(at) < Date.parse(shape.first)) shape.first = at;
    if (shape.last === undefined || Date.parse(at) > Date.parse(shape.last)) shape.last = at;
  }
  const millis = attr["durationMillis"];
  if (typeof millis !== "number") {
    shape.untimed += 1;
    return;
  }
  shape.totalMillis += millis;
  spend(shape.spent, attr, millis);
  if (shape.slowest !== undefined && millis <= shape.slowest.millis) return;
  const counters = COUNTED.flatMap((field) => (typeof attr[field] === "number" ? [[field, attr[field]]] : []));
  shape.slowest = { millis, ...(Object.fromEntries(counters) as Record<string, number>) };
}

function reported(shape: Shape): Record<string, unknown> {
  const { described, apps, flags, count, untimed, totalMillis, slowest, first, last } = shape;
  const time = timeOf(shape);
  const names = [...apps].slice(0, APPS_SHOWN);
  return {
    ...described,
    ...(names.length === 0 ? {} : { appName: names.length === 1 ? names[0] : names }),
    count,
    ...(untimed === 0 ? {} : { untimed }),
    ...(slowest === undefined ? {} : { maxMillis: slowest.millis, totalMillis, slowest }),
    ...(time === undefined ? {} : { time }),
    ...Object.fromEntries([...flags].map((flag) => [flag, true])),
    ...(first === undefined ? {} : { first, last }),
  };
}

function summarize(lines: readonly Line[]): { shapes: Record<string, unknown>[]; omittedShapes: number } {
  const shapes = new Map<string, Shape>();
  for (const line of lines) {
    const { namespace, attr } = line;
    const command = shaped(attr["originatingCommand"] ?? attr["command"] ?? {});
    // A find, the same find with a limit and a count can share a planCacheShapeHash; only queryShapeHash, absent before MongoDB 8.0, tells them apart.
    const queryShapeHash = queryShapeHashOf(attr);
    const planCacheShapeHash = attr["planCacheShapeHash"] ?? attr["queryHash"];
    const options = isObject(command) ? [command["hint"], command["collation"]] : [];
    const key = JSON.stringify([namespace, attr["type"], queryShapeHash ?? planCacheShapeHash ?? command, planCacheShapeHash, attr["planSummary"], attr["errName"], ...options]);
    let shape = shapes.get(key);
    if (shape === undefined) {
      const described = {
        namespace,
        ...(attr["type"] === undefined ? {} : { operation: attr["type"] }),
        ...(attr["planSummary"] === undefined ? {} : { planSummary: attr["planSummary"] }),
        ...(attr["errName"] === undefined ? {} : { errName: attr["errName"] }),
        ...(queryShapeHash === undefined ? {} : { queryShapeHash }),
        ...(planCacheShapeHash === undefined ? {} : { planCacheShapeHash }),
        command: bounded(command),
      };
      shape = { spent: unspent(), described, apps: new Set(), flags: new Set(), count: 0, untimed: 0, totalMillis: 0 };
      shapes.set(key, shape);
    }
    added(shape, line);
  }
  const shown: Record<string, unknown>[] = [];
  let length = 0;
  for (const shape of [...shapes.values()].sort((a, b) => b.totalMillis - a.totalMillis).slice(0, SHAPES_SHOWN)) {
    const entry = reported(shape);
    length += JSON.stringify(entry).length;
    if (length > SUMMARY_CHARS && shown.length > 0) break;
    shown.push(entry);
  }
  return { shapes: shown, omittedShapes: shapes.size - shown.length };
}

/** The advisor's answer with its slow query log lines summarized, or nothing when there is no line it can read. */
export function digestSlowQueries(answer: string): string | undefined {
  let body: unknown;
  try {
    body = JSON.parse(answer);
  } catch {
    return undefined;
  }
  if (!isObject(body) || !isObject(body["structuredContent"])) return undefined;
  const { slowQueryLogs, ...structured } = body["structuredContent"];
  if (!Array.isArray(slowQueryLogs)) return undefined;
  const lines = slowQueryLogs.map(read).filter((line): line is Line => line !== undefined);
  // Lines that cannot be read cannot be masked either: they are dropped and counted.
  if (slowQueryLogs.length === 0) return undefined;
  const unread = slowQueryLogs.length - lines.length;
  const others = lines.filter((line) => !isOwnTraffic(line));
  const own = lines.length - others.length;
  const owners = withoutRepeats(others);
  const routers = others.length - owners.length;
  const newer = lines.some(({ attr }) => typeof attr["workingMillis"] === "number");
  const content = Array.isArray(body["content"])
    ? body["content"].map((block) =>
        isObject(block) && typeof block["text"] === "string"
          ? { ...block, text: block["text"].replace(/(## Slow Query Logs)[\s\S]*?(?=\n<\/untrusted-user-data-|\n## |$)/, `$1\n${SUMMARIZED}`) }
          : block,
      )
    : body["content"];
  return JSON.stringify({
    ...body,
    content,
    structuredContent: {
      ...structured,
      slowQueryShapes: { linesRead: lines.length, ...(unread === 0 ? {} : { linesNotRead: unread }), ...(own === 0 ? {} : { linesOfMongoDBsOwnTools: own }), ...(routers === 0 ? {} : { linesOfRoutersLeftOut: routers }), ...(newer ? { limit: LOG_LIMIT } : {}), ...summarize(owners) },
    },
  });
}

export function slowQueryDigestMiddleware(): AgentMiddleware {
  return createMiddleware({
    name: "slowQueryDigest",
    wrapToolCall: async (request, handler) => {
      const result = await handler(request);
      if (request.toolCall.name !== ADVISOR_TOOL || !ToolMessage.isInstance(result) || result.status === "error") return result;
      const digest = digestSlowQueries(textOf(result.content));
      if (digest !== undefined) result.content = digest;
      return result;
    },
  }) as unknown as AgentMiddleware;
}
