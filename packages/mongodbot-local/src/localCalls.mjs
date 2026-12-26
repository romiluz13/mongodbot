import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { dockerInspector, scratchContainer } from "./localGate.mjs";
import { METRICS_REQUEST } from "./clusterMetrics.mjs";
import { LOCAL_OFF, LOCAL_READ_TOOLS, SCRATCH_NAME_RULE, STACK_PORT, isScratchName } from "./localScope.mjs";
import { maskExported, maskText } from "./writeScope.mjs";

// The runner's side of the agent's `local_server` tool (packages/mongodbot-agent localTools.ts): the reads of the
// runner's own MongoDB MCP server. The agent can write the request collection, the run a request names included, so a
// request is answered only for a run the gateway itself holds as one the owner's own chat message started, only while no
// other kind of run could have written it, and every argument is judged here.
export const LOCAL_REQUESTS = "local_requests";
// The one document there that is not a request: whether this runner serves the local chat page.
export const LOCAL_RUNNER_ID = "runner";
export const EXPORTS_DIR = "local-exports";

const MESSAGES = "telegram";
const WORK_PREFIX = "work-chat-";
const ACCEPTED_MESSAGE = ["dispatched", "done"];
const STALE_MS = 2 * 60_000;
const NOT_ONLY_YOURS = "The local server is read only while nothing but your own chat runs are going, and another run (a scheduled check, a stopped run, or one the runner could not end) is going or has just ended. Ask again when it has finished.";
const KEPT_MS = 60 * 60_000;
const BATCH = 5;
const ERROR_LIMIT = 300;
const LOG_LINES = 50;
const LOG_LINES_MOST = 200;
// The server answers with the first lines it is asked for, so all MongoDB keeps in memory is asked for.
const LOG_READ = 1024;
const LOG_BYTES = 32 * 1024;
const EXPORT_DOCS = 1000;
// Whatever format is asked for: relaxed turns a long above 2^53 into a number that has lost its last digits.
const EXPORT_FORMAT = "canonical";
const CANONICAL_NOTE = "written in canonical Extended JSON, which keeps numbers exactly and takes more space";
const EXPORT_BYTES = 5 * 1024 * 1024;
const EXPORT_WAIT_MS = 60_000;
const EXPORT_POLL_MS = 500;
// What the installed server says to a read of an export it no longer holds (mcp-tools-mongodb 3.6.0 common/exportsManager.js
// readExport): "Requested export has either expired or does not exist." A pipeline that fails makes it drop the export at
// once, so this answer is final and nothing is running there. Every other "Error reading" answer keeps the wait and the cut:
// "still being generated" is one, and so is any wording a later release of the server may use for it.
export const EXPORT_GONE = "has either expired or does not exist";
const EXPORTS_KEPT = 5;
const STAGES_KEPT = 20;
// Stages that read nothing but the one collection and write nothing.
const STAGES = new Set(["$addFields", "$bucket", "$bucketAuto", "$count", "$facet", "$group", "$limit", "$match", "$project", "$replaceRoot", "$replaceWith", "$sample", "$set", "$skip", "$sort", "$sortByCount", "$unset", "$unwind"]);
const SYSTEM_DATABASES = ["admin", "config", "local"];

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

class Refused extends Error {}
const refuse = (reason) => {
  throw new Refused(reason);
};
const only = (value, names, what) => {
  if (!isRecord(value)) refuse(what + " must be an object");
  const unknown = Object.keys(value).filter((key) => !names.includes(key));
  if (unknown.length > 0) refuse(what + " takes no " + unknown.join(", "));
  return value;
};
const wholeNumber = (value, most, what) => (Number.isInteger(value) && value >= 1 && value <= most ? value : refuse(what + " must be a whole number from 1 to " + most));
const short = (text) => maskText(String(text)).slice(0, ERROR_LIMIT);
const secretNamed = (key) => maskExported({ [key]: 0 })[key] !== 0;

// maskExported cuts a value nested past what a write may have; an export keeps the whole document, which canonical form
// nests deeper still. The rules for a secret's name and for a password in an address stay writeScope's.
function maskDocuments(value) {
  if (typeof value === "string") return maskText(value);
  if (Array.isArray(value)) return value.map(maskDocuments);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, secretNamed(key) ? "***" : maskDocuments(item)]));
}

// The owner's exports waiting to be downloaded: one file each in the runner directory, served once.
export function createExportStore({ runnerDir, now = () => new Date() }) {
  const dir = path.join(runnerDir, EXPORTS_DIR);
  // Sorts by age: time, then order of arrival within one millisecond.
  const ID = /^x-\d{13}-\d{6}-[0-9a-f]{16}$/;
  let sequence = 0;
  const ids = () => {
    try {
      return readdirSync(dir).map((name) => name.replace(/\.json$/, "")).filter((id) => ID.test(id)).sort().reverse();
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  };
  const fileOf = (id) => path.join(dir, id + ".json");
  const read = (id) => JSON.parse(readFileSync(fileOf(id), "utf8"));
  return {
    add({ title, namespace, count, body }) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const id = ["x", String(now().getTime()).padStart(13, "0"), String(sequence++ % 1_000_000).padStart(6, "0"), randomBytes(8).toString("hex")].join("-");
      writeFileSync(fileOf(id), JSON.stringify({ title, namespace, count, at: now().toISOString(), body }), { flag: "wx", mode: 0o600 });
      for (const old of ids().slice(EXPORTS_KEPT)) unlinkSync(fileOf(old));
      return id;
    },
    list: () => ids().map((id) => {
      const { body, ...shown } = read(id);
      return { id, ...shown, bytes: Buffer.byteLength(body) };
    }),
    take(id) {
      if (typeof id !== "string" || !ID.test(id) || !ids().includes(id)) return null;
      const found = read(id);
      unlinkSync(fileOf(id));
      return found;
    },
  };
}

const LOG_ATTRIBUTES = ["ns", "type", "durationMillis", "planSummary", "keysExamined", "docsExamined", "nreturned", "numYields", "queryHash", "planCacheKey", "workingMillis", "writeConflicts", "waitForWriteConcernDurationMillis", "remoteOpWaitMillis", "appName"];
// What the operation waited for, each a tree of numbers under the server's own names.
const LOG_WAITS = ["queues", "locks", "flowControl"];
const clipped = (value) => (typeof value === "string" ? maskText(value).slice(0, 200) : typeof value === "number" || typeof value === "boolean" ? value : undefined);

function numbersIn(value, depth = 4) {
  if (typeof value === "number") return value;
  if (!isRecord(value) || depth === 0) return undefined;
  const kept = Object.entries(value).map(([name, inner]) => [name, numbersIn(inner, depth - 1)]).filter(([, inner]) => inner !== undefined);
  return kept.length ? Object.fromEntries(kept) : undefined;
}

// MongoDB's structured log line, reduced to named fields: its command, client and error text can hold query literals.
function shownLine(line) {
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(entry)) return null;
  const from = isRecord(entry.attr) ? entry.attr : {};
  const attr = Object.fromEntries([...LOG_ATTRIBUTES.map((name) => [name, clipped(from[name])]), ...LOG_WAITS.map((name) => [name, numbersIn(from[name])])].filter(([, value]) => value !== undefined));
  if (isRecord(from.error)) attr.error = { code: clipped(from.error.code), codeName: clipped(from.error.codeName) };
  return JSON.stringify({ t: clipped(entry.t?.$date), s: clipped(entry.s), c: clipped(entry.c), id: clipped(entry.id), ctx: clipped(entry.ctx), msg: clipped(entry.msg), attr });
}

function stageViolation(pipeline) {
  if (!Array.isArray(pipeline) || pipeline.length > STAGES_KEPT) return "a pipeline must be a list of at most " + STAGES_KEPT + " stages";
  for (const stage of pipeline) {
    const names = isRecord(stage) ? Object.keys(stage) : [];
    if (names.length !== 1) return "each stage must be an object with one stage name";
    if (!STAGES.has(names[0])) return "the stage " + names[0].slice(0, 40) + " is not allowed in an export; allowed are " + [...STAGES].join(", ");
    if (names[0] === "$facet") {
      const facets = isRecord(stage.$facet) ? Object.values(stage.$facet) : [undefined];
      for (const facet of facets) {
        const violation = stageViolation(facet);
        if (violation !== undefined) return violation;
      }
    }
  }
  return undefined;
}

// The one cursor an export reads, with a document limit of the runner's.
function exportTarget(value) {
  if (!Array.isArray(value) || value.length !== 1) refuse("exportTarget must be a list of one entry");
  const { name, arguments: args = {} } = only(value[0], ["name", "arguments"], "exportTarget");
  if (name === "find") {
    const find = only(args, ["filter", "projection", "sort", "limit"], "find");
    for (const key of ["filter", "projection", "sort"]) if (find[key] !== undefined && !isRecord(find[key])) refuse(key + " must be an object");
    return [{ name, arguments: { ...find, limit: wholeNumber(find.limit ?? EXPORT_DOCS, EXPORT_DOCS, "limit") } }];
  }
  if (name !== "aggregate") refuse("exportTarget names find or aggregate");
  const { pipeline } = only(args, ["pipeline"], "aggregate");
  const violation = stageViolation(pipeline);
  if (violation !== undefined) refuse(violation);
  return [{ name, arguments: { pipeline: [...pipeline, { $limit: EXPORT_DOCS }] } }];
}

// The server fences exported data in a warning with a random tag.
const FENCED = /^<untrusted-user-data-([^>\n]+)>\n([\s\S]*?)\n<\/untrusted-user-data-\1>$/m;

const NO_READER = "Cluster metrics need the reader service account and one watched cluster that the agent and the checks agree on: run pnpm run onboard.";

export function createLocalCalls({ db, server, scope, metrics = null, ownerWork, runs, trust, chatId, exportStore = null, inspect = dockerInspector(), protectedPorts = [STACK_PORT], now = () => new Date(), sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), logger = { log() {} } }) {
  const requests = db.collection(LOCAL_REQUESTS);
  const messages = db.collection(MESSAGES);

  // The message behind a run's work must be the owner's own words, as the poll stamped it.
  async function ownWork(workId) {
    if (typeof workId !== "string" || !workId.startsWith(WORK_PREFIX) || trust.stopped(workId)) return false;
    const row = await messages.findOne({ _id: "update:" + workId.slice(WORK_PREFIX.length) });
    if (row?.kind !== "update" || !trust.stamps.verifiedUpdate(row)) return false;
    if (row.forwarded || row.viaBot || row.test || !ACCEPTED_MESSAGE.includes(row.status)) return false;
    return chatId !== undefined && String(row.chatId) === String(chatId) && String(trust.dispatchOf(row._id)?.chatId) === String(chatId);
  }

  // The gateway says which work the run a request names is.
  const ownRun = async (executionId) => typeof executionId === "string" && (await ownWork(ownerWork(executionId)));

  // A request may name any run, so it is answered only when every run that could have written it is the owner's own:
  // those going now, those a restart left unended, and those that ended since the queue was last found empty.
  let emptied = runs.mark();
  async function onlyOwnRuns() {
    for (const workId of new Set([...runs.since(emptied), ...trust.openRuns().map((run) => run.workId)])) {
      if (!(await ownWork(workId))) return false;
    }
    return true;
  }

  async function ask(tool, args) {
    const answer = await server.call(tool, args);
    if (!answer.ok) refuse(short(answer.text));
    return answer;
  }

  async function containerOf(name) {
    const checked = await scratchContainer(inspect, name, protectedPorts);
    if (checked.reason !== undefined) refuse(checked.reason);
    if (!checked.running || !checked.port) refuse(name + " is not running with a published port: start it first");
    return checked;
  }

  async function connectionOf(id) {
    const info = server.connections().get(id) ?? (id === "preconfigured" && server.preconfigured() ? { kind: "preconfigured" } : undefined);
    if (!info) refuse("no connection " + String(id).slice(0, 60) + " was opened in the local server; connect first (connections end when the server restarts)");
    if (info.kind === "scratch" && (await containerOf(info.deploymentName)).port !== info.port) refuse(info.deploymentName + " now listens elsewhere; connect again");
    return info;
  }

  async function connect(tool, args) {
    const { deploymentName: name } = only(args, ["deploymentName"], tool);
    if (!isScratchName(name)) refuse(SCRATCH_NAME_RULE);
    const { port } = await containerOf(name);
    // The model never supplies a connection string: the runner builds it from what Docker publishes.
    const sent = tool === "connect" ? { connectionString: "mongodb://127.0.0.1:" + port + "/?directConnection=true", connectionName: name } : { deploymentName: name };
    const answer = await ask(tool, sent);
    const id = answer.structured?.connectionId;
    if (typeof id !== "string") refuse(short(answer.text));
    server.remember(id, { kind: "scratch", deploymentName: name, port, what: "scratch deployment " + name });
    return "Connected to scratch deployment " + name + ". connectionId: " + id;
  }

  const READS = {
    async "atlas-local-list-deployments"(args) {
      only(args, [], "atlas-local-list-deployments");
      const { structured } = await ask("atlas-local-list-deployments", {});
      const lines = (structured?.deployments ?? []).map(({ name, state, mongodbVersion }) => short(name + ": " + state + ", MongoDB " + mongodbVersion) + (isScratchName(name) ? "" : " (not a scratch deployment: MongoDBot does not connect to or change it)"));
      return lines.join("\n") || "No local deployments.";
    },
    "atlas-local-connect-deployment": (args) => connect("atlas-local-connect-deployment", args),
    connect: (args) => connect("connect", args),
    async "list-connections"(args) {
      only(args, [], "list-connections");
      const { structured } = await ask("list-connections", {});
      const known = server.connections();
      const lines = (structured?.connections ?? []).filter((entry) => known.has(entry.connectionId) || (entry.connectionId === "preconfigured" && server.preconfigured())).map((entry) => entry.connectionId + ": " + (known.get(entry.connectionId)?.what ?? "the connection string the owner gave the server") + ", " + short(entry.state));
      return lines.join("\n") || "No open connections.";
    },
    async disconnect(args) {
      const { connectionId } = only(args, ["connectionId"], "disconnect");
      await connectionOf(connectionId);
      await ask("disconnect", { connectionId });
      server.forget(connectionId);
      return "Disconnected " + connectionId + ".";
    },
    async "mongodb-logs"(args) {
      const { connectionId, type = "global", limit = LOG_LINES } = only(args, ["connectionId", "type", "limit"], "mongodb-logs");
      if (type !== "global" && type !== "startupWarnings") refuse("type is global or startupWarnings");
      wholeNumber(limit, LOG_LINES_MOST, "limit");
      await connectionOf(connectionId);
      const { structured } = await ask("mongodb-logs", { connectionId, type, limit: LOG_READ });
      if (!Array.isArray(structured?.logs)) refuse("the server gave no log lines");
      const kept = [];
      let size = 0;
      for (const line of structured.logs.slice(-limit).reverse()) {
        const shown = shownLine(line);
        if (shown === null) continue;
        size += Buffer.byteLength(shown) + 1;
        if (size > LOG_BYTES) break;
        kept.unshift(shown);
      }
      return kept.length + " of " + structured.logs.length + " lines, newest last. Only named fields are given: commands, client addresses and error texts are left out.\n" + kept.join("\n");
    },
    async export(args) {
      if (!exportStore) refuse("an export is downloaded on the local chat page, which this runner does not serve");
      const { connectionId, database, collection, exportTitle, exportTarget: target, jsonExportFormat = EXPORT_FORMAT } = only(args, ["connectionId", "database", "collection", "exportTitle", "exportTarget", "jsonExportFormat"], "export");
      if (typeof database !== "string" || !/^[^/\\. "$\0]{1,63}$/.test(database) || SYSTEM_DATABASES.includes(database.toLowerCase())) refuse("database must name a database other than admin, config and local");
      if (typeof collection !== "string" || !/^[^$\0]{1,120}$/.test(collection) || collection.startsWith("system.")) refuse("collection must name a collection that is not a system one");
      if (jsonExportFormat !== "relaxed" && jsonExportFormat !== "canonical") refuse("jsonExportFormat is relaxed or canonical");
      const namespace = database + "." + collection;
      const title = typeof exportTitle === "string" && exportTitle !== "" ? short(exportTitle).slice(0, 100) : namespace;
      const cursor = exportTarget(target);
      const { kind } = await connectionOf(connectionId);
      // A connection that is not to a scratch deployment reaches only what MongoDBot watches.
      if (kind !== "scratch" && database !== scope?.target.databaseName && !scope?.scratchDatabases.includes(database)) refuse("on this connection an export reads only the watched database and the scratch databases");
      const answer = await ask("export", { connectionId, database, collection, exportTitle: title, exportTarget: cursor, jsonExportFormat: EXPORT_FORMAT });
      const link = answer.content?.find((part) => part.type === "resource_link");
      if (!link) refuse("the server gave no export");
      let text;
      let waiting = false;
      try {
        const until = now().getTime() + EXPORT_WAIT_MS;
        for (let tries = 0; tries < EXPORT_WAIT_MS / EXPORT_POLL_MS && now().getTime() <= until; tries++) {
          text = await server.readResource(link.uri, connectionId);
          waiting = text.startsWith("Error reading ") && !text.includes(EXPORT_GONE);
          if (!waiting) break;
          await sleep(EXPORT_POLL_MS);
        }
      } finally {
        server.removeExport(link.name);
      }
      if (text !== undefined && text.startsWith("Error reading ") && !waiting) {
        refuse("The export failed on the server, which answered: " + short(text) + " The server drops an export whose pipeline fails, so a stage it refuses or an error while the pipeline runs (a division by zero, for example) ends here. Nothing is running there, and the runner closed no connection. Check the pipeline and ask again.");
      }
      if (text === undefined || waiting) {
        const { how } = await server.cut(connectionId);
        const after = how === "restarted" ? "The server did not take the close, so the runner ended the local server and every connection ended: connect again." : kind === "preconfigured" ? "The connection opens again by itself on the next call." : kind === "atlas" ? "The connection is gone: connect to the cluster again (atlas-connect-cluster, which waits for the owner's Approve) before the next read." : "The connection is gone: connect again before the next read.";
        refuse("The export was not ready after " + EXPORT_WAIT_MS / 1000 + " seconds, so it was cut on the server: the connection " + connectionId + " was closed there, which ends the read. " + after + " Ask for less: a narrower filter, a projection, or a $match before the heavy stages. Last answer: " + short(text));
      }
      const data = FENCED.exec(text)?.[2];
      if (data === undefined) refuse("the export could not be read: " + short(text));
      const tooLarge = "the export is larger than " + EXPORT_BYTES / 1024 / 1024 + " MiB (" + CANONICAL_NOTE + "); narrow the filter or the projection";
      if (Buffer.byteLength(data) > EXPORT_BYTES) refuse(tooLarge);
      const documents = maskDocuments(JSON.parse(data));
      const body = JSON.stringify(documents);
      if (Buffer.byteLength(body) > EXPORT_BYTES) refuse(tooLarge);
      exportStore.add({ title, namespace, count: documents.length, body });
      return "Export ready: " + documents.length + " documents from " + namespace + " (at most " + EXPORT_DOCS + "), " + Buffer.byteLength(body) + " bytes, " + CANONICAL_NOTE + ". The owner downloads it once on the chat page. Its contents are not shown to you.";
    },
  };

  async function answer({ executionId, tool, arguments: args, askedAt }) {
    // The measurements come from the Admin API, so the local server's switch does not cover them.
    const measured = tool === METRICS_REQUEST;
    if (!measured && !server.enabled()) return { ok: false, text: LOCAL_OFF };
    const age = askedAt instanceof Date ? now().getTime() - askedAt.getTime() : Infinity;
    if (!(Math.abs(age) <= STALE_MS)) return { ok: false, text: "The request is too old to run." };
    if (!(await ownRun(executionId))) return { ok: false, text: "Only a run your own message in this chat started can use the local server: not a scheduled run, a forwarded message, a message through a bot or a test message." };
    if (!(await onlyOwnRuns())) return { ok: false, text: NOT_ONLY_YOURS };
    if (measured && !metrics) return { ok: false, text: NO_READER };
    if (!measured && !LOCAL_READ_TOOLS.includes(tool)) return { ok: false, text: "That is not a read of the local server." };
    try {
      if (measured) return await metrics(args);
      return { ok: true, text: await READS[tool](args) };
    } catch (error) {
      if (error instanceof Refused) return { ok: false, text: error.message };
      logger.log("local_call_error", { tool, error: error?.name });
      return { ok: false, text: "The local server call failed: " + short(error?.message) };
    }
  }

  return {
    // Answers what waits, one at a time.
    async serve() {
      if (!server.enabled()) await server.close();
      await requests.deleteMany({ askedAt: { $lt: new Date(now().getTime() - KEPT_MS) } });
      const mark = runs.mark();
      const waiting = await requests.find({ status: "pending" }).sort({ askedAt: 1 }).limit(BATCH).toArray();
      for (const row of waiting) {
        const claimed = await requests.findOneAndUpdate({ _id: row._id, status: "pending" }, { $set: { status: "running" } });
        if (!claimed) continue;
        const { ok, text } = await answer(claimed);
        await requests.updateOne({ _id: row._id }, { $set: { status: ok ? "done" : "refused", result: text } });
      }
      if (waiting.length < BATCH) emptied = mark;
    },
  };
}
