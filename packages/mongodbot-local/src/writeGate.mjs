import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { BSON } from "mongodb";

import { hideCommand } from "../../../atlas-app/lib/gate/dropIndexDetector.js";
import { localStamp } from "../../../atlas-app/lib/gate/zoneTime.js";

import { createGatedGate } from "./gatedGate.mjs";
import { GATED_WRITE_TOOLS } from "./gatedScope.mjs";
import { coversOf, dropFacts, hideFirst, judgeNewIndex, lostWithIndex, usesOf } from "./indexAdvice.mjs";
import { createLocalGate } from "./localGate.mjs";
import { LOCAL_ENTRIES, LOCAL_WRITE_TOOLS } from "./localScope.mjs";
import { createMcpWriter } from "./mcpClient.mjs";
import { createSampleProof } from "./sampleProof.mjs";
import { createRemovals, isRemoval, REMOVAL_ENTRIES } from "./removals.mjs";
import { localDir } from "./runnerDir.mjs";
import { createSentinel } from "./sentinel.mjs";
import { REVIEW_ATTEMPTS } from "./trust.mjs";
import { maskForDisplay, maskText, proposalDigestOf, scopeWrite } from "./writeScope.mjs";

// The runner's side of the write gate. The agent only records a proposal in `write_approvals`
// (packages/mongodbot-agent writeProposal.ts); this module reviews it with the Sentinel, lets the owner approve or reject it,
// and runs an approved one once. Every status change is one findOneAndUpdate filtered on the status it leaves, so a
// replayed approval matches nothing. The agent can write that collection, so a waiting card is approvable only with the
// runner's own stamp on it, and a card the runner has decided is remembered in the runner directory (trust.mjs).
// `write_audit` is only ever inserted into; what the page says ran comes from the runner's own history file.
export const APPROVALS = "write_approvals";
export const AUDIT = "write_audit";

const MESSAGES = "telegram";
// A message older than a conversation's idle limit belongs to another talk (atlas-app pollCore chatIdleMinutes).
const SAME_TALK_SECONDS = 30 * 60;
const ACCEPTED_MESSAGE = ["dispatched", "done"];
const WATCH_KINDS = ["findings_delta", "alert_delta", "fix_cards", "expert_checkup"];
const WATCH_REQUEST = { note: "Proposed during a scheduled watch run. No message of yours asked for it." };
const OWN_MESSAGE_ONLY = "runs only when your own message in this chat asked for it: not a scheduled run, a forwarded message, a message through a bot or a test message";
const NOT_OWNERS_WORDS = "a removal " + OWN_MESSAGE_ONLY;
const UNLINKED_REQUEST = { note: "This proposal could not be linked to a message of yours." };
const UNBOUND_REQUEST = { note: "The message this proposal points to could not be verified, so it is not shown." };
// What each removal takes away, and the words the owner can send to ask for it.
const REMOVAL_TARGETS = {
  "atlas-delete-db-user": { argument: "username", ask: "delete the database user ", thing: (name, args) => 'the database user "' + name + '" of database ' + maskText(String(args.databaseName)) },
  "atlas-delete-access-list-entry": { argument: "entryValue", ask: "remove the access list entry ", thing: (name) => 'the access list entry "' + name + '" from the project' },
};
// Each of these runs only when the owner's whole message is its confirmation line, built from the proposal's own
// arguments, so that no reading of the owner's words is needed. A part is words of the line or the names of one thing.
export const NAMED_BY_OWNER = {
  "drop-database": ({ database }) => ["drop database ", [database]],
  "drop-collection": ({ database, collection }) => ["drop collection ", [database, collection]],
  "delete-many": ({ database, collection }) => ["delete documents in ", [database, collection]],
  "update-many": ({ database, collection }) => ["update documents in ", [database, collection]],
  "rename-collection": ({ database, collection, newName, dropTarget }) => [
    "rename collection ", [database, collection], " to ", [database, newName],
    ...(dropTarget ? [" and delete the existing ", [database, newName]] : []),
  ],
  "atlas-upgrade-cluster": ({ clusterName, targetTier, computeAutoScaling, minInstanceSize, maxInstanceSize }) => [
    "upgrade cluster ", [clusterName], " to " + targetTier,
    ...(computeAutoScaling ? [" with autoscaling" + (minInstanceSize ? " from " + minInstanceSize : "") + " to " + maxInstanceSize] : []),
  ],
  "atlas-pause-resume-cluster": ({ clusterName, action }) => [action + " cluster ", [clusterName]],
};
const dropIndexLine = ({ database, collection, indexName }) => ["drop index ", [indexName], " on ", [database, collection]];
const CHANGES = { "update-many": " changes data", "atlas-upgrade-cluster": " spends money or creates resources", "atlas-pause-resume-cluster": " stops or starts your cluster" };
const changes = (tool) => tool + (CHANGES[tool] ?? " removes or moves data");
// A name this short or this ordinary turns up in a sentence by chance, so it counts only between quotation marks.
const needsQuotes = (target) => target.length < 4 || /^[\p{L}\p{M}'’-]+$/u.test(target);
const QUOTES = [['"', '"'], ["'", "'"], ["`", "`"], ["“", "”"], ["”", "”"], ["‘", "’"], ["«", "»"], ["„", "“"], ["„", "”"]];
const RAN = ["executed", "unconfirmed", "failed", "executing"];
const ENDED = ["executed", "unconfirmed", "failed", "refused"];
const NO_RECORD_OF_RUN = "This runner has no record of running it.";
const NO_RECORD_OF_END = "Approved, and this runner has no record of how it ended: check in Atlas before asking again.";
const UNVERIFIED_REQUEST = { note: "Not shown: this card could not be verified." };
const WORK_PREFIX = "work-chat-";
// A card in one of these states can still lead to a write.
const UNDECIDED = ["proposed", "reviewing", "awaiting_approval", "review_failed"];
const DOUBTS = {
  decided: "it was already decided, so it cannot be opened again",
  unstamped: "it carries no stamp from this runner",
  altered: "it was changed or copied after this runner reviewed it",
  expired: "it was reviewed more than 30 days ago",
};

// A password typed into a connection string without URL encoding may hold "@" or "/", so everything up to the last "@" of
// the string is hidden; digits followed by "/", "," or "?" are a port, not a password. Only the owner's own words decide
// what is hidden here, never the proposal's arguments.
const MONGODB_URI_PASSWORD = /(\bmongodb(?:\+srv)?:\/\/[^\s/:@]+:)(?!\d{1,5}[/,?])(?:(?!:\/\/)\S)+(?=@)/gi;
// A turn runs within minutes of its message: a proposal the runner first saw longer after it gave the agent that
// message is not tied to it. Both times are the runner's own.
const ASKED_WITHIN_MS = 60 * 60 * 1000;

function shownMessage(row, before, clock) {
  const text = maskForDisplay("", { message: String(row.text).replace(MONGODB_URI_PASSWORD, "$1***") }).message;
  const where = before ? " before that" : "";
  const sent = ", sent " + localStamp(row.date * 1000, clock);
  if (row.test) return { label: "Test message" + where + sent, text };
  if (row.forwarded) return { label: "Forwarded to the chat" + where + sent + " (not your own words)", text };
  if (row.viaBot) return { label: "Sent through a bot" + where + sent + " (not your own words)", text };
  return { label: "Your message" + where + sent, text };
}

const ownWords = (row) => Boolean(row) && !row.forwarded && !row.viaBot && !row.test;

// The target as the owner wrote it, standing alone: punctuation may touch it, nothing that would make it another name.
function namesWhole(text, target) {
  for (let at = text.indexOf(target); at !== -1; at = text.indexOf(target, at + 1)) {
    if (/(^|\s)[.,;:!?"'`([{<«“‘]*$/u.test(text.slice(0, at)) && /^[.,;:!?"'`)\]}>»”’]*(\s|$)/u.test(text.slice(at + target.length))) return true;
  }
  return false;
}

const containsName = (text, target) => (needsQuotes(target) ? QUOTES.some(([open, close]) => namesWhole(text, open + target + close)) : namesWhole(text, target));

const lineOf = (parts, shown) => parts.map((part) => (typeof part === "string" ? part : part.map((name) => '"' + shown(String(name)) + '"').join("."))).join("");
const literal = (text) => text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
const anyCase = (words) => words.replace(/[a-z]/g, (letter) => "[" + letter + letter.toUpperCase() + "]");
// Outer space, backticks around it and one final period are all that a message may add to the line.
function bare(message) {
  let text = message.trim();
  const dotted = text.endsWith(".");
  if (dotted) text = text.slice(0, -1).trimEnd();
  while (text.length > 1 && text.startsWith("`") && text.endsWith("`")) text = text.slice(1, -1);
  text = text.trim();
  return dotted ? text : text.replace(/\.$/, "");
}
// The words may be in any case and the quotation marks curly; the names must be exact.
function isLine(message, parts) {
  const quote = '["“”]';
  const source = parts.map((part) => (typeof part === "string" ? anyCase(part) : part.map((name) => quote + literal(String(name)) + quote).join("\\."))).join("");
  return new RegExp("^" + source + "$", "u").test(bare(message));
}

// The server's answer to a new database user holds its password, so none of that answer is ever stored or logged.
const USER_TOOL = "atlas-create-db-user";
const USER_CREATED = "The user was created. The server's answer, with any password, is not stored: only the Approve that ran the change can show it, once. If you did not copy the password, reset it in Atlas (Database Access).";
const USER_UNCONFIRMED = "The user was not confirmed as created. The server's answer is not stored: only the Approve that ran the change can show it, once. Check Database Access in Atlas; if the user is there, reset its password.";

const RESULT_LIMIT = 4000;
const REVIEW_BATCH = 10;
const LIST_LIMIT = 50;
const WAITING_LIMIT = 200;

// Key order is kept as stored: it is meaningful in an index key or a $sort.
export function digestOf(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

const clip = (text) => String(text ?? "").slice(0, RESULT_LIMIT);

// The managed MCP server fences the data it returns in a warning written for a model; the card is read by a person. The
// closing tag can be missing where the stored result was cut at the limit. The record keeps the server's text.
const MCP_FENCE = /The following section contains unverified user data\. WARNING: [^\n]*<untrusted-user-data-([0-9a-f-]+)>[^\n]*\n\n<untrusted-user-data-\1>\n([\s\S]*?)(?:\n<\/untrusted-user-data-\1>(?:\n\nUse the information above [^\n]*)?|$)/g;
// The rule backtracks at the cube of one long line that repeats the warning and a tag, so it reads no more than twice the stored
// limit: a card shows at most RESULT_LIMIT characters, and one fence takes under a thousand.
const FENCE_READ = 2 * RESULT_LIMIT;
export const forOwner = (text) => String(text ?? "").slice(0, FENCE_READ).replace(MCP_FENCE, "$2");

// What Approve binds to: what will run, where, what the owner was told it does, what the runner read for the card, and what the Sentinel said.
const decisionContent = (record, verdict) => ({ tool: record.tool, arguments: record.arguments, target: record.target, expectedEffect: record.expectedEffect, ...(record.preview ? { preview: record.preview } : {}), verdict: { verdict: verdict.verdict, reason: verdict.reason } });
const proposalContent = (record) => ({ tool: record.tool, arguments: record.arguments, target: record.target, expectedEffect: record.expectedEffect });
// What a card's stamp covers. The digest of the content is computed here, never taken from the record.
const cardFields = (record) => [record._id, record.proposalDigest ?? null, record.digest ?? null, digestOf(decisionContent(record, record.sentinel ?? {})), record.askedIn ?? null, record.expectedEffect ?? null, record.preview ?? null];

// A new cluster or project is not the watched one its record is scoped by, and the Sentinel refuses arguments that
// disagree with the target.
function sentinelTarget({ tool, arguments: args, target }) {
  if (tool === "atlas-create-project") return { organizationId: args.orgId };
  return tool === "atlas-create-cluster" || tool === "atlas-create-free-cluster" ? { projectId: target.projectId } : target;
}

// Facts the owner must not miss on a card: what a new user may do, and where.
function highlightsOf(record, masked) {
  if (isRemoval(record.tool) || Object.hasOwn(FILTERED_TOOLS, record.tool) || GATED_WRITE_TOOLS.has(record.tool) || LOCAL_WRITE_TOOLS.has(record.tool) || record.tool === "drop-index" || record.tool === "create-index") return record.preview?.highlights ?? [];
  if (record.tool !== USER_TOOL) return [];
  const password = { label: "Password", text: "None is proposed. What the server answers is shown once on this page after you approve, and is not stored: be ready to copy it." };
  return [
    { label: "Roles", text: JSON.stringify(masked.roles ?? null) },
    { label: "Clusters", text: JSON.stringify(masked.clusters ?? null) },
    ...(record.status === "awaiting_approval" ? [...(record.preview?.highlights ?? []), password] : []),
  ];
}

// The tools that act on every document their filter matches, and what Approve then does.
const FILTERED_TOOLS = { "delete-many": "deletes", "update-many": "changes" };
// From this share of the collection on, Approve must also carry the number of matched documents.
const NEAR_TOTAL = 0.9;
// The ids one bound call names at most.
const BATCH = 1000;

const grouped = (number) => number.toLocaleString("en-US");

const byHand = (command) => "run it yourself in mongosh: count the filter shown under Exact command, then run " + command + ", writing $date and $oid there as ISODate and ObjectId.";

// Where _id is not unique the ids read cannot name the documents, and a retry would only meet the same ones again.
const unbindable = (tool, why) => "Approve " + (tool === "delete-many" ? "deletes" : "changes") + " only documents it can name by their _id, and here " + why + ". Asking again for this filter ends the same way. To make the change, " + byHand((tool === "delete-many" ? "deleteMany" : "updateMany") + " with it");

// A time series collection keeps no unique _id to name a document by, and the server updates one by its metaField only
// (MongoDB Manual, core/timeseries/timeseries-limitations), so neither bound write is offered.
const onTimeSeries = (tool, namespace) =>
  namespace + " is a time series collection, and a filtered " + (tool === "delete-many" ? "delete" : "update") + " there cannot be approved: Approve changes only the documents it counted, each named by its _id, and a time series collection keeps no unique _id" +
  (tool === "delete-many" ? "" : " (the server also refuses an update there that matches anything but the metaField)") +
  ". To make the change, " + byHand(tool === "delete-many" ? "deleteMany with it" : "updateMany with it (it may match and change only the metaField)");

// Rounded down, so a filter that leaves one document is never shown as 100%.
const shareOf = (matched, total) => (total > 0 ? Math.floor((matched * 10000) / total) / 100 + "%" : "0%");
// A card with no total was not shown a share, so it is treated as the larger one.
const nearTotal = ({ matched, total } = {}) => Number.isInteger(matched) && matched > 0 && !(Number.isInteger(total) && matched < total * NEAR_TOTAL);

const confirmOf = (record) => (record.status === "awaiting_approval" && Object.hasOwn(FILTERED_TOOLS, record.tool) && nearTotal(record.preview ?? {}) ? { matched: record.preview.matched, total: record.preview.total ?? null, verb: FILTERED_TOOLS[record.tool] } : undefined);

// The few words beside a card in the page's list, so the owner can choose what to open. From the runner's own reading
// and the command, never from the proposer's description of it.
const SHORT = {
  "atlas-create-free-cluster": "free cluster, not billed",
  "atlas-create-project": "a new project",
  "atlas-load-sample-dataset": "loads sample data, takes storage",
  "atlas-streams-build": "stream processing, billed by the hour",
  "atlas-streams-manage": "changes stream processing",
  "atlas-streams-teardown": "removes stream processing",
  "atlas-create-db-user": "a new database user",
  "atlas-create-access-list": "opens the access list",
  "atlas-delete-db-user": "removes a database user",
  "atlas-delete-access-list-entry": "removes an access list entry",
  "atlas-local-create-deployment": "local deployment, nothing billed",
  "atlas-local-delete-deployment": "deletes a local deployment",
  "atlas-connect-cluster": "connects the local server to the cluster",
  "atlas-pause-resume-cluster": "pauses or resumes the cluster",
  "atlas-upgrade-cluster": "upgrades the cluster, billed",
  "create-collection": "creates a collection",
  "create-index": "creates an index",
  "drop-collection": "drops a collection",
  "drop-database": "drops a database",
  "drop-index": "drops an index",
  "rename-collection": "renames a collection",
};

function summaryOf({ tool, arguments: args, preview }) {
  if (Object.hasOwn(FILTERED_TOOLS, tool)) {
    if (!Number.isInteger(preview?.matched)) return FILTERED_TOOLS[tool] + " documents, not yet counted";
    if (preview.matched === 0 && args?.upsert === true) return "inserts a document if none matches";
    return FILTERED_TOOLS[tool] + " ~" + grouped(preview.matched) + (preview.matched === 1 ? " document" : " documents");
  }
  if (tool === "insert-many" && Array.isArray(args?.documents)) return "inserts " + grouped(args.documents.length) + (args.documents.length === 1 ? " document" : " documents");
  if (tool === "atlas-create-cluster") return (/^M\d{2,3}$/.test(args?.instanceSize) ? args.instanceSize + " cluster" : "a cluster") + ", billed";
  return Object.hasOwn(SHORT, tool) ? SHORT[tool] : "";
}

// What the runner's history shows of a bound run: the batches that answered, and the one that was sent and did not.
const FOLLOW_UP_NOTE = "MongoDBot will compare this collection's queries for 24 hours before and after, and tell you in a morning brief.";

// An approved drop holds the next one on its collection at most this long: longer than its sign-in, list and drop can
// take, each cut at 30 s (mcpClient.mjs).
const DROP_TURN_MS = 3 * 60_000;
// How long after a drop ended its index is no cover: a node that lags may still list it, and a drop that gave no answer
// may still land, within the 120 s the server gives an operation (mongodb-mcp-server 3.6.0).
const DROP_SETTLES_MS = 5 * 60_000;

const classicOf = ({ definition }) => (Array.isArray(definition) ? definition.find((entry) => entry?.keys && entry.type !== "search" && entry.type !== "vectorSearch") : undefined);

// What atlas-app/lib/gate/followUps.js measures: a classic index in the watched database.
function isFollowed({ tool, arguments: args }, scope) {
  return tool === "create-index" && args.database === scope.target.databaseName && classicOf(args) !== undefined;
}

function progressWith(held = { done: 0, ran: 0, sending: null }, entry) {
  const known = { ...held, of: entry.of, total: entry.total };
  if (entry.state === "done") return { ...known, done: held.done + 1, ran: held.ran + entry.ids, sending: null };
  return { ...known, sending: entry.batch };
}

const progressLine = ({ done, ran, of, total, sending }, why) => done + " of " + of + " batches ran (" + ran + " of " + total + " documents); " + (sending ? "batch " + sending + " may have run in full, in part or not at all" + (why ? " (" + why + ")" : "") + "; " : why ? why + "; " : "") + "the rest did not; nothing is retried. Check in the database before you ask again.";

const isPlainObject = (value) => value !== null && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value));

// The MCP server reads a filter as Extended JSON, so {"$date": ...} is a date by the time it runs, not an object.
function readsAsObject(filter) {
  try {
    return isPlainObject(BSON.EJSON.deserialize(filter, { relaxed: false }));
  } catch {
    return false;
  }
}

// Shown beside Approve. A missing filter and an empty one both reach every document (the same server, with a mongod).
function warningOf(record) {
  if (record.status !== "awaiting_approval") return null;
  if (isRemoval(record.tool)) return record.preview?.warning ?? null;
  if (!Object.hasOwn(FILTERED_TOOLS, record.tool)) return null;
  const { database, collection, filter } = record.arguments ?? {};
  const every = FILTERED_TOOLS[record.tool] + " every document in " + JSON.stringify(database + "." + collection) + ".";
  const unknown = "Warning: the filter is not a plain object, so what it selects is unknown. Assume Approve " + every;
  if (filter !== undefined && !isPlainObject(filter)) return unknown;
  // Judged as it is sent: serialising drops a key that holds nothing.
  const sent = filter === undefined ? {} : JSON.parse(JSON.stringify(filter));
  return readsAsObject(sent) ? null : unknown;
}

// A record that will never run keeps no credential its proposer put into it.
const withoutCredentials = (record) => ({
  ...(record.arguments !== null && typeof record.arguments === "object" && !Array.isArray(record.arguments) ? { arguments: maskForDisplay(record.tool, record.arguments) } : {}),
  ...(typeof record.expectedEffect === "string" ? { expectedEffect: maskText(record.expectedEffect) } : {}),
});

const STOPPED_RUN = "From a stopped run: you pressed Stop on the run that proposed this, so it cannot be approved. Ask again if you still want it.";
const RELEASED_RUN = "From a released run: the runner ended the run that proposed this, because it restarted, or the run took longer than allowed, so it cannot be approved. Ask again if you still want it.";

const UNOFFERABLE = "nothing could offer it for approval: this runner uses a real Telegram bot, and approvals exist only on the local chat page";
const shownName = (value) => (typeof value === "string" && /^[a-z0-9-]{1,40}$/.test(value) ? value : "unnamed");

// For a runner with no gate, because it uses a real Telegram bot: what was recorded and never offered to anyone is
// closed, and the owner is told of it once. A card a chat page has already shown stays as it is.
export async function closeUnofferable({ db, trust, now = () => new Date() }) {
  const approvals = db.collection(APPROVALS);
  const never = await approvals.find({ status: "proposed" }).sort({ proposedAt: 1 }).limit(LIST_LIMIT).toArray();
  if (never.length === 0) return;
  const named = never.map((record) => shownName(record.tool) + " (" + shownName(record._id) + ")").join(", ");
  // Queued first: a runner stopped part way finds the rest still open, and the queue keeps one notice per cause.
  trust.notice("unofferable_writes:" + createHash("sha256").update(never.map((record) => record._id).join()).digest("hex"), "Runner notice: MongoDBot closed proposed changes that could never be offered to you for approval, because this runner uses a real Telegram bot: " + named + ". Nothing ran. To make a change, set \"_telegram\": \"stand-in\" in values.json, restart the runner and ask again on its chat page, or make the change yourself.");
  for (const record of never) {
    trust.decide(record._id);
    const shown = withoutCredentials(record);
    if (!(await approvals.findOneAndUpdate({ _id: record._id, status: "proposed" }, { $set: { ...shown, status: "refused", refusedBy: "runner", reason: UNOFFERABLE, decidedAt: now() } }))) continue;
    await db.collection(AUDIT).insertOne({ writeId: record._id, proposalDigest: record.proposalDigest ?? null, at: now(), event: "refused", detail: { by: "runner", reason: UNOFFERABLE, tool: record.tool, expectedEffect: shown.expectedEffect, arguments: shown.arguments } });
  }
}

// Counting a filtered write and running it on the documents counted.
function createFilteredWrites({ executor, scope, entryOf, trust, keepHistory, clock, now, logger }) {
  // How much a bulk change touches, for the card: counted with the filter the write would send, on the write credential.
  // `whole` says why it is refused when it selects every document: a filter that is always true passes the policy.
  async function countOf(record, counter = executor) {
    const { database, collection, filter, upsert } = record.arguments;
    const at = localStamp(now(), clock);
    const unknown = (why) => "how many documents match is unknown: " + why + " (tried at " + at + ")";
    const failed = (why) => unknown("the count failed (" + maskText(String(why)).slice(0, 200) + ")");
    const namespace = () => maskText(database + "." + collection);
    let text;
    let whole;
    let matched;
    let total;
    let counted = false;
    if (!counter?.count) text = failed("the write credential is not set");
    else {
      try {
        const answer = await counter.count({ database, collection, filter, target: record.target, typed: true });
        if (answer.timeSeries === true) return { timeSeries: onTimeSeries(record.tool, namespace()) };
        if (answer.untyped !== undefined) return { untyped: "whether " + namespace() + " is a time series collection could not be read (" + maskText(String(answer.untyped)).slice(0, 200) + ", tried at " + at + ")" };
        counted = answer.ok && Number.isInteger(answer.matched) && Number.isInteger(answer.total);
        text = counted
          ? "matches " + answer.matched + " of " + answer.total + " documents, " + shareOf(answer.matched, answer.total) + " (counted at " + at + "; can change before Approve)" + whatRuns(answer.matched, upsert)
          : failed(answer.ok ? "it gave no number of matched and total documents" : answer.reason);
        if (counted) ({ matched, total } = answer);
        if (counted && answer.total > 0 && answer.matched >= answer.total) {
          whole = "the filter matches every document of the collection (" + answer.matched + " of " + answer.total + ", counted at " + at + "). Use a narrower filter; to remove every document, use drop-collection";
        }
      } catch (err) {
        logger.log("write_count_error", { id: record._id, error: err?.name });
        text = failed(err?.name ?? "error");
      }
    }
    return { preview: { highlights: [{ label: "Matches", text }], ...(matched === undefined ? {} : { matched, total }) }, whole, uncounted: counted ? undefined : text, matched, total };
  }

  function whatRuns(matched, upsert) {
    if (matched === 0) return upsert === true ? ". Upsert is on, so with no match Approve inserts a document. A document that matches by then is left alone, and the insert is still made (it fails if the filter names that document's _id)" : ". With no match, Approve sends nothing";
    return ". You approve the filter with a ceiling of " + matched + (matched === 1 ? " document" : " documents") + ", not a frozen list of documents. Approve counts again when you press it and runs only on the documents whose ids it reads right after that count, never more than were counted; a document added, or changed to match, after that read is left alone" + (upsert === true ? ". Upsert is on in the command, but with a match Approve inserts nothing" : "");
  }

  async function openFor(claimed) {
    try {
      return executor?.open ? await executor.open(claimed.target) : { ok: false, reason: "the write credential is not set" };
    } catch (err) {
      logger.log("write_count_error", { id: claimed._id, error: err?.name });
      return { ok: false, reason: err?.name ?? "error" };
    }
  }

  // How many documents the filter and these ids select, or undefined when that cannot be counted.
  async function selectedBy(session, { database, collection, filter }, target, ids) {
    let selected = 0;
    try {
      for (let from = 0; from < ids.length; from += BATCH) {
        const answer = await session.count({ database, collection, filter: { $and: [filter, { _id: { $in: ids.slice(from, from + BATCH) } }] }, target, matchedOnly: true });
        if (!answer.ok) return undefined;
        selected += answer.matched;
      }
    } catch (err) {
      logger.log("write_count_error", { error: err?.name });
      return undefined;
    }
    return selected;
  }

  // A filtered write runs on the ids read now, so that no document nobody counted is touched.
  async function runFiltered(claimed, session, matched) {
    const { tool, arguments: args } = claimed;
    if (matched === 0 && args.upsert !== true) return { ok: true, text: "No document matched when you pressed Approve, so nothing was sent." };
    if (matched === 0) {
      // An upsert that found none names no ids, so its filter gets a clause no stored document can satisfy: it can insert,
      // and a document that began to match since the count is left alone (checked on mongod 8.3.3).
      const scoped = scopeWrite(scope, entryOf(tool), tool, { ...args, filter: { $and: [args.filter, { _id: { $exists: false } }] } });
      if ("reason" in scoped) return { refused: "the upsert bound to no existing document is not allowed: " + maskText(scoped.reason) };
      return session.write({ tool, arguments: scoped.arguments });
    }
    let read;
    try {
      read = await session.ids({ database: args.database, collection: args.collection, filter: args.filter, most: matched });
    } catch (err) {
      logger.log("write_count_error", { id: claimed._id, error: err?.name });
      read = { ok: false, reason: err?.name ?? "error" };
    }
    if (read.unbindable) return { refused: unbindable(tool, maskText(String(read.unbindable))) };
    if (read.ok) {
      const selected = await selectedBy(session, args, claimed.target, read.ids);
      if (selected > read.ids.length) return { refused: unbindable(tool, "the " + read.ids.length + " ids read select " + selected + " documents") };
      if (selected === undefined && read.ids.length === matched) return { notRun: true, reason: "the documents the ids read select could not be counted. If it happens again, ask for a narrower filter" };
    }
    if (!read.ok || read.ids.length !== matched) {
      const found = read.ok ? (read.ids.length > matched ? "there are now more than " + matched : "read " + read.ids.length + " of " + matched) : maskText(String(read.reason)).slice(0, 200);
      return { notRun: true, reason: "the ids of the matching documents could not all be read (" + found + "). If it happens again, ask for a narrower filter" };
    }
    const batches = [];
    for (let from = 0; from < matched; from += BATCH) {
      const ids = read.ids.slice(from, from + BATCH);
      const asked = { ...args, filter: { $and: [args.filter, { _id: { $in: ids } }] }, ...(tool === "update-many" ? { upsert: false } : {}) };
      const scoped = scopeWrite(scope, entryOf(tool), tool, asked);
      if ("reason" in scoped) return { refused: "the write bound to the ids read is not allowed: " + maskText(scoped.reason) };
      batches.push({ ids: ids.length, arguments: scoped.arguments });
    }
    let progress;
    let changed = 0;
    let counts = true;
    let last;
    for (const [index, batch] of batches.entries()) {
      const mark = { event: "batch", id: claimed._id, batch: index + 1, of: batches.length, ids: batch.ids, total: matched };
      try {
        trust.record({ ...mark, state: "sending" });
      } catch (err) {
        logger.log("write_history_error", { id: claimed._id, error: err?.code ?? err?.name });
        const why = "the runner could not record the next batch in its own directory (" + (err?.code ?? err?.name) + ")";
        return progress ? { ok: false, text: progressLine(progress, why) } : { notRun: true, reason: why + ", so nothing was sent" };
      }
      progress = progressWith(progress, { ...mark, state: "sending" });
      try {
        last = await session.write({ tool, arguments: batch.arguments });
      } catch (err) {
        logger.log("write_execute_error", { id: claimed._id, error: err?.name });
        last = { ok: false, text: "The write could not be run (" + (err?.name ?? "error") + ")." };
      }
      keepHistory({ ...mark, state: last.ok ? "done" : "failed" });
      if (!last.ok) return { ok: false, text: batches.length === 1 ? last.text + "\nNothing is retried." : progressLine(progress, last.text) };
      progress = progressWith(progress, { ...mark, state: "done" });
      counts &&= Number.isInteger(last.changed);
      changed += last.changed ?? 0;
    }
    const sent = "Sent for " + matched + " documents, the ones whose ids were read right after the count when you pressed Approve" + (batches.length > 1 ? ", in " + batches.length + " batches" : "") + ", and no other.";
    return { ok: true, notes: [sent], text: batches.length === 1 ? last.text : counts ? "The server reports " + changed + " documents " + (tool === "delete-many" ? "deleted." : "matched.") : "The server did not give a count for every batch." };
  }

  return { countOf, openFor, runFiltered };
}

export function createWriteGate({ db, entryOf: catalogueEntry, scope, sentinel, executor, cannotRun, removals, gated, local, sampleProof, trust, chatId, clock = {}, now = () => new Date(), logger = { log() {} } }) {
  const entryOf = (name) => (isRemoval(name) ? REMOVAL_ENTRIES[name] : LOCAL_WRITE_TOOLS.has(name) ? LOCAL_ENTRIES[name] : catalogueEntry(name));
  const approvals = db.collection(APPROVALS);
  const audit = db.collection(AUDIT);
  const messages = db.collection(MESSAGES);
  // The page is given a keyed form of the stored digest: the stored hash covers the arguments, a password among them, and
  // must not be served for anyone to guess against offline. A new key each run; a page reloads after a restart.
  const sessionKey = randomBytes(32);
  const shownDigest = (digest) => createHmac("sha256", sessionKey).update(String(digest)).digest("hex");
  const sameDigest = (given, stored) => {
    if (typeof stored !== "string" || typeof given !== "string") return false;
    const want = Buffer.from(shownDigest(stored));
    const have = Buffer.from(given);
    return want.length === have.length && timingSafeEqual(want, have);
  };

  // Why an undecided card cannot be trusted, or null. Only a waiting card must carry a stamp: before that there is none.
  function doubtOf(record, { ignoreDecided = false } = {}) {
    if (!UNDECIDED.includes(record.status)) return null;
    if (!ignoreDecided && trust.decided(record._id)) return DOUBTS.decided;
    if (record.status !== "awaiting_approval") return null;
    const unsound = trust.stamps.check("card", cardFields(record), record.stamp, now().getTime());
    return unsound ? DOUBTS[unsound] : null;
  }

  // An unverified card shows what the record claims will run and nothing it claims about review or origin.
  function unverifiedView(record, doubt) {
    const masked = maskForDisplay(record.tool, record.arguments ?? {});
    const waiting = record.status === "awaiting_approval";
    return {
      id: record._id,
      status: "unverified",
      unverified: doubt.charAt(0).toUpperCase() + doubt.slice(1) + ".",
      dismissable: waiting,
      tool: record.tool,
      arguments: masked,
      command: record.tool + " " + JSON.stringify(masked, null, 2),
      highlights: [],
      warning: null,
      target: record.target ?? null,
      expectedEffect: record.expectedEffect,
      summary: "",
      sentinel: null,
      reason: null,
      refusedBy: null,
      digest: waiting ? shownDigest(record.digest ?? "") : null,
      proposedAt: record.proposedAt instanceof Date ? record.proposedAt.toISOString() : null,
      decidedAt: null,
      result: null,
    };
  }

  function viewOf(record) {
    const masked = maskForDisplay(record.tool, record.arguments ?? {});
    return {
      id: record._id,
      status: record.status,
      tool: record.tool,
      arguments: masked,
      command: record.tool + " " + JSON.stringify(masked, null, 2),
      highlights: highlightsOf(record, masked),
      warning: warningOf(record),
      target: record.target ?? null,
      expectedEffect: record.expectedEffect,
      summary: summaryOf(record),
      ...(confirmOf(record) ? { confirm: confirmOf(record) } : {}),
      sentinel: record.sentinel ? { verdict: record.sentinel.verdict, reason: record.sentinel.reason } : null,
      ...(sentinel === null && record.status === "proposed" ? { reviewOff: true } : {}),
      reason: record.reason ?? null,
      refusedBy: record.refusedBy ?? null,
      digest: record.digest ? shownDigest(record.digest) : null,
      proposedAt: record.proposedAt instanceof Date ? record.proposedAt.toISOString() : null,
      decidedAt: record.decidedAt instanceof Date ? record.decidedAt.toISOString() : null,
      result: record.result ? forOwner(record.result) : null,
    };
  }

  // Context for the owner beside the command: what was asked, read from the messages the runner stored itself. The agent's
  // record only says which turn to look at, and Approve binds to nothing here.
  const requests = new Map();
  // The approvals this process is running now.
  const running = new Set();

  // The message behind a work item, only as the runner's poll stamped it. The record id, which the stamp covers, is
  // derived from the work id (pollCore dispatchNext), so the link cannot be moved onto another message.
  async function turnOf(workId) {
    const row = await messages.findOne({ _id: "update:" + workId.slice(WORK_PREFIX.length) });
    return workId.startsWith(WORK_PREFIX) && row?.kind === "update" && trust.stamps.verifiedUpdate(row) ? row : null;
  }

  const inThisChat = (row) => chatId !== undefined && String(row.chatId) === String(chatId) && String(trust.dispatchOf(row._id)?.chatId) === String(chatId);
  // The record's own proposedAt is the agent's word, so when the runner first saw the proposal is what counts.
  const sightingOf = (record) => [record._id, proposalDigestOf(proposalContent(record)), record.askedIn.workId].join("|");

  // The messages a proposal is tied to, or null: a link to a message the runner itself gave the agent in this chat,
  // shortly before it first saw the proposal. `before` is the message ahead of it in the same talk.
  async function bindingOf(record) {
    const workId = record.askedIn.workId;
    const sighting = sightingOf(record);
    const seen = trust.firstSaw(sighting);
    // The page asks every 1.5 s and a stored message does not change, so a bound one is read once.
    if (requests.has(sighting)) return requests.get(sighting);
    const turn = await turnOf(workId);
    if (!turn || !inThisChat(turn)) return null;
    const waited = seen - trust.dispatchOf(turn._id).at;
    if (!(waited >= 0 && waited <= ASKED_WITHIN_MS)) return null;
    // Which message came before is the runner's record too: a row hidden in the database does not bring an older one up.
    const priorId = trust.dispatchedBefore(turn._id);
    const prior = priorId === null ? null : await messages.findOne({ _id: priorId });
    const before = prior && ACCEPTED_MESSAGE.includes(prior.status) && trust.stamps.verifiedUpdate(prior) && inThisChat(prior) ? prior : undefined;
    const startedOver = before?.text === "/new" && !before.forwarded && !before.viaBot;
    // A test turn and an owner turn run as different users, so they are never one talk (atlas-app pollCore conversationFor).
    const sameTalk = before !== undefined && !startedOver && Boolean(before.test) === Boolean(turn.test) && turn.date - before.date <= SAME_TALK_SECONDS;
    const bound = { turn, before: sameTalk ? before : null };
    requests.set(sighting, bound);
    return bound;
  }

  // Where the owner's own words hold the target. A match of text is no more than that: it may sit in a "don't".
  const holderOf = (bound, target) => (target === "" ? undefined : [bound.turn, bound.before].find((row) => ownWords(row) && containsName(String(row.text), target)));
  const targetIn = (record, bound) => {
    const target = String(record.arguments?.[REMOVAL_TARGETS[record.tool].argument] ?? "");
    return { target, holding: holderOf(bound, target) };
  };
  const asSent = (name) => (needsQuotes(name) ? '"' + maskText(name) + '"' : maskText(name));
  const sendOnly = (parts) => "send this and nothing else: " + lineOf(parts, maskText);
  const notNamed = (name, what, ask) => "your message does not name " + asSent(name) + (needsQuotes(name) ? " in quotation marks, which a name this short or this ordinary needs" : "") + ". " + what + ", send: " + ask;

  function matchLine(record, bound) {
    const { target, holding } = targetIn(record, bound);
    const name = maskText(target);
    const thing = REMOVAL_TARGETS[record.tool].thing(name, record.arguments ?? {});
    if (holding) return "Your message " + (holding === bound.turn ? "" : "before that ") + 'contains the text "' + name + '". Approve removes ' + thing + ".";
    const where = bound.before ? "Neither message above contains" : "Your message does not contain";
    return where + ' the text "' + name + '"' + (needsQuotes(target) ? " in quotation marks" : "") + ". This card would remove " + thing + ".";
  }

  const chatLink = (record) => record.askedIn?.kind === "chat" && typeof record.askedIn.workId === "string";

  async function requestOf(record) {
    if (WATCH_KINDS.includes(record.askedIn?.kind)) return WATCH_REQUEST;
    if (!chatLink(record)) return UNLINKED_REQUEST;
    try {
      const bound = await bindingOf(record);
      if (!bound) return UNBOUND_REQUEST;
      const shown = { messages: [...(bound.before ? [shownMessage(bound.before, true, clock)] : []), shownMessage(bound.turn, false, clock)] };
      if (!isRemoval(record.tool) || !ownWords(bound.turn)) return shown;
      return { ...shown, names: matchLine(record, bound) };
    } catch (err) {
      logger.log("write_request_lookup_error", { id: record._id, error: err?.name });
      return UNBOUND_REQUEST;
    }
  }

  async function cardOf(record) {
    const doubt = doubtOf(record);
    return doubt ? { ...unverifiedView(record, doubt), request: UNVERIFIED_REQUEST } : { ...viewOf(record), request: await requestOf(record) };
  }

  // The messages behind a proposal the owner's own turn made, or null. Only a message the runner's poll stamped, and
  // dispatched, counts.
  async function ownBinding(record) {
    if (!chatLink(record)) return null;
    const bound = await bindingOf(record);
    return bound && ownWords(bound.turn) && ACCEPTED_MESSAGE.includes((await turnOf(record.askedIn.workId))?.status) ? bound : null;
  }

  // Runs a check that reads the message behind a proposal, which refuses when that message cannot be read.
  async function lookupOrRefusal(record, check, asked = record.tool) {
    try {
      return await check();
    } catch (err) {
      logger.log("write_request_lookup_error", { id: record._id, error: err?.name });
      return "the message that asked for " + asked + " could not be read";
    }
  }

  async function removalBlocked(record) {
    if (!removals) return "this runner has no way to run a removal";
    return lookupOrRefusal(record, async () => {
      const bound = await ownBinding(record);
      if (!bound) return NOT_OWNERS_WORDS;
      const { target, holding } = targetIn(record, bound);
      return holding ? undefined : notNamed(target, "To remove it", REMOVAL_TARGETS[record.tool].ask + asSent(target));
    }, "this removal");
  }

  async function namedBlocked(record) {
    const parts = NAMED_BY_OWNER[record.tool](record.arguments);
    return lookupOrRefusal(record, async () => {
      const bound = await ownBinding(record);
      if (!bound) return changes(record.tool) + ", so it " + OWN_MESSAGE_ONLY + ". To ask for it, " + sendOnly(parts);
      if (!isLine(String(bound.turn.text), parts)) return "your message is not the confirmation line for this. To do it, " + sendOnly(parts);
      // The line does not show a filter or an update, so it is spent on the first card it offers.
      const asked = await db.collection(APPROVALS).find({ "askedIn.workId": record.askedIn.workId }).toArray();
      const spent = asked.some((other) => other._id !== record._id && other.tool === record.tool && !["proposed", "reviewing", "refused", "review_failed"].includes(other.status));
      return spent ? "that confirmation line already has a card. To do another, " + sendOnly(parts) : undefined;
    });
  }

  // The end of the last approved drop on each collection, the indexes a drop was approved for with the time they may
  // count as a cover again, and the uses found at Approve that a card had not shown.
  const dropTurns = new Map();
  const dropping = new Map();
  const usesFound = new Map();
  const collectionKey = ({ database, collection }) => JSON.stringify([database, collection]);
  const indexKey = ({ database, collection }, name) => JSON.stringify([database, collection, name]);
  const beingDropped = (args, name) => dropping.get(indexKey(args, name)) > now().getTime();

  // One approved drop at a time on a collection: two indexes that cover each other would both pass a check made before
  // either is gone.
  async function inDropTurn(key, run) {
    const mine = Promise.resolve(dropTurns.get(key)).then(run);
    const turn = Promise.resolve(dropTurns.get(key)).then(() => {
      let timer;
      const cut = new Promise((resolve) => {
        timer = setTimeout(resolve, DROP_TURN_MS);
        timer.unref();
      });
      return Promise.race([mine.catch(() => {}), cut]).finally(() => clearTimeout(timer));
    });
    dropTurns.set(key, turn);
    try {
      return await mine;
    } finally {
      if (dropTurns.get(key) === turn) dropTurns.delete(key);
    }
  }

  // A drop of an index needs no confirmation only when the live index list shows a plain one. Resolves
  // { spec, uses, cover } to let it pass, with the index as read, { reason } to refuse, or { unread } when nothing is known. A card that
  // showed an index passes only for that same index: the drop goes by name, which another one can take. So does one that
  // showed a cover, which may have been dropped since. A use counted stops a drop the owner did not ask for, and one whose
  // card showed the owner no use; none proves nothing.
  async function indexBlocked(record) {
    const { database, collection, indexName, type } = record.arguments;
    const parts = dropIndexLine(record.arguments);
    const shown = record.preview?.indexDigest;
    let bound = null;
    try {
      bound = await ownBinding(record);
    } catch (err) {
      logger.log("write_request_lookup_error", { id: record._id, error: err?.name });
    }
    const confirmed = Boolean(bound) && isLine(String(bound.turn.text), parts);
    const ask = "To drop it, " + sendOnly(parts);
    if (type !== undefined && type !== "classic") return confirmed ? {} : { reason: "a search index can be dropped only on your own confirmation. " + ask };
    const where = maskText(database + "." + collection);
    let answer;
    try {
      answer = executor?.indexes ? await executor.indexes({ database, collection, target: record.target }) : { ok: false, reason: "the write credential is not set" };
    } catch (err) {
      answer = { ok: false, reason: err?.name ?? "error" };
    }
    if (!answer.ok) return confirmed && !shown ? {} : { unread: "the indexes of " + where + " could not be read (" + maskText(String(answer.reason)).slice(0, 200) + "), so whether this is a plain one is unknown. " + ask };
    const found = answer.indexes.filter((index) => index.name === indexName);
    const spec = new Set(found.map((index) => digestOf(index.spec))).size === 1 ? found[0].spec : undefined;
    const kept = usesFound.get(record._id);
    // Another node may count fewer: a use this card was stopped for stays on it.
    const read = usesOf(found);
    const uses = spec && kept?.index === digestOf(spec) && !(read?.count >= kept.uses.count) ? kept.uses : read;
    const covers = spec ? coversOf(indexName, spec, answer.indexes).filter((index) => !beingDropped(record.arguments, index.name)) : [];
    if (shown && (spec === undefined || digestOf(spec) !== shown)) return { reason: "the index " + maskText(String(indexName)) + " on " + where + " is not the one on this card: it was replaced or removed after the card was made" + (spec === undefined ? "" : ". It is now " + indexText(spec)) };
    const covering = record.preview?.coveredBy;
    // A list read from a node that lags may miss an index that is there, so the card can be checked again.
    if (covering !== undefined && beingDropped(record.arguments, covering)) return { unread: "a drop of the index " + JSON.stringify(maskText(covering)) + ", which this card names as its cover, was approved too, so it may be gone" };
    if (covering !== undefined && !covers.some((index) => index.name === covering)) return { unread: "the index " + JSON.stringify(maskText(covering)) + ", which this card names as its cover, was not found to cover it any more" };
    const seen = { spec, uses, cover: covers[0], sharded: found.length > 1 };
    if (bound && spec && record.preview && uses?.count > 0 && !(record.preview.uses > 0)) {
      usesFound.set(record._id, { index: digestOf(spec), uses });
      return { unread: "the card showed no use of the index " + maskText(String(indexName)) + " on " + where + ", and there are now " + usesCounted(uses) };
    }
    if (confirmed) return seen;
    if (found.length === 0 || indexName === "_id_") return { reason: "there is no index " + maskText(String(indexName)) + " on " + where + " that can be dropped" };
    const special = found.map((index) => lostWithIndex(index.spec)).find(Boolean);
    if (special !== undefined) return { reason: "the index " + maskText(String(indexName)) + " on " + where + " is " + special + ", so only your own confirmation can drop it. " + ask };
    if (bound || found.every((index) => index.spec.hidden)) return seen;
    if (uses === null) return { unread: "the index " + maskText(String(indexName)) + " on " + where + " was read, but how often it is used could not be read. " + ask };
    if (uses.count === 0) return seen;
    return { reason: "the index " + maskText(String(indexName)) + " on " + where + " is in use: " + usesCounted(uses) + ". A scheduled check drops no index that is used. To see what depends on it, run " + maskText(hideCommand(record.arguments)) + " in mongosh, which hides it. " + ask };
  }

  const usesCounted = ({ count, on, since }) => count + (count === 1 ? " use" : " uses") + " counted on " + on + " since " + localStamp(since, clock);

  function dropPreview({ spec, uses, cover, sharded }, args) {
    if (spec === undefined) return { highlights: [{ label: "Index", text: "Not read: this card names it only by its name, so its uses and what covers it are unknown." }, ...(args.type === undefined || args.type === "classic" ? [hideFirst(args)] : [])] };
    const facts = dropFacts({ spec, uses, cover, sharded, args, clock }).map(({ label, text }) => ({ label, text: maskText(text) }));
    return { highlights: [{ label: "Index", text: indexText(spec) }, ...facts], indexDigest: digestOf(spec), uses: uses?.count ?? null, ...(cover ? { coveredBy: cover.name } : {}) };
  }

  function indexText(spec) {
    const special = lostWithIndex(spec);
    return maskText(JSON.stringify(spec?.key ?? {})) + (special === undefined ? "" : " (" + special + ")");
  }

  // What the live indexes say of a new one: { reason } to refuse it, or the { highlights } of its card. A list that cannot
  // be read stops nothing: the owner is told that nobody looked.
  async function newIndexSeen(record) {
    const { arguments: args, target } = record;
    if (args.definition?.length > 1) return { reason: "it asks for " + args.definition.length + " indexes, and a card takes one index at a time" };
    const keys = classicOf(args)?.keys;
    if (!isPlainObject(keys) || !executor?.indexes) return { highlights: [] };
    const asked = { database: args.database, collection: args.collection, target };
    const [read, load] = await Promise.all([executor.indexes(asked), executor.load(asked)]);
    if (!read.ok) return { highlights: [{ label: "Existing indexes", text: "Not read (" + maskText(String(read.reason)).slice(0, 200) + "), so whether one of them already covers this is unknown." }] };
    let byOwner = false;
    try {
      byOwner = Boolean(await ownBinding(record));
    } catch (err) {
      logger.log("write_request_lookup_error", { id: record._id, error: err?.name });
    }
    const judged = judgeNewIndex({ keys, indexes: read.indexes, load, args, byOwner, joinSeen: record.joinSeen === true });
    return judged.reason ? { reason: maskText(judged.reason) } : { highlights: judged.highlights.map(({ label, text }) => ({ label, text: maskText(text) })) };
  }

  // A call that spends money, creates resources, may open the access list or runs on the local server: what stops it
  // before it is looked at.
  async function gatedBlocked(record) {
    const own = LOCAL_WRITE_TOOLS.has(record.tool);
    if (!gateFor(record.tool)) return "this runner has no way to run " + record.tool;
    if (!own && !GATED_WRITE_TOOLS.has(record.tool)) return undefined;
    const what = own ? " runs on the local MongoDB MCP server" : " spends money or creates resources";
    const refusal = record.tool + what + ", so it " + OWN_MESSAGE_ONLY;
    return lookupOrRefusal(record, async () => ((await ownBinding(record)) ? undefined : refusal));
  }

  const needsGated = (tool) => GATED_WRITE_TOOLS.has(tool) || LOCAL_WRITE_TOOLS.has(tool) || tool === USER_TOOL;
  const gateFor = (tool) => (LOCAL_WRITE_TOOLS.has(tool) ? local : gated);

  // What the message behind a proposal does not allow, for the calls that depend on it.
  async function ownerBlocked(record) {
    if (isRemoval(record.tool)) return removalBlocked(record);
    if (Object.hasOwn(NAMED_BY_OWNER, record.tool)) return needsGated(record.tool) && !gateFor(record.tool) ? "this runner has no way to run " + record.tool : namedBlocked(record);
    return needsGated(record.tool) ? gatedBlocked(record) : undefined;
  }

  // Every row names the proposal and its digests. `proposalDigest` is the agent's hash of what was proposed;
  // `digest` is the one Approve binds to, once the Sentinel has answered.
  const note = (record, event, detail, digest = record.digest) =>
    audit.insertOne({
      writeId: record._id,
      proposalDigest: record.proposalDigest ?? null,
      ...(digest ? { digest } : {}),
      at: now(),
      event,
      detail: { ...detail, tool: record.tool, expectedEffect: maskText(record.expectedEffect), arguments: maskForDisplay(record.tool, record.arguments ?? {}) },
    });
  const move = (id, from, set, extra = {}) => approvals.findOneAndUpdate({ _id: id, status: from, ...extra }, { $set: set });

  // The runner does not trust the collection the agent writes to: the tool must be a write-class catalogue tool,
  // the digest must be that of the content, and the scope policy must hold for the watched target the runner knows.
  function policyReason(record) {
    const entry = typeof record.tool === "string" ? entryOf(record.tool) : undefined;
    if (!entry) return "the tool " + JSON.stringify(record.tool) + " is not a write-class tool in the catalogue";
    if (!scope) return "the runner does not know the watched target, so it runs nothing";
    if (record.arguments === null || typeof record.arguments !== "object" || Array.isArray(record.arguments)) return "the arguments are not an object";
    const scoped = scopeWrite(scope, entry, record.tool, record.arguments);
    // A reason can quote the value it refuses.
    if ("reason" in scoped) return maskText(scoped.reason);
    if (JSON.stringify(scoped.arguments) !== JSON.stringify(record.arguments) || JSON.stringify(scoped.target) !== JSON.stringify(record.target)) return "the record's arguments or target are not the ones the watched scope gives";
    if (record.proposalDigest !== proposalDigestOf(proposalContent(record))) return "the record does not match the digest of what was proposed";
    return undefined;
  }

  async function refuseByRunner(claimed, from, reason) {
    trust.decide(claimed._id);
    // A re-opened record may claim a verdict, which would be shown in place of the reason.
    await move(claimed._id, from, { ...withoutCredentials(claimed), status: "refused", refusedBy: "runner", reason, sentinel: null, decidedAt: now() });
    await note(claimed, "refused", { by: "runner", reason });
  }

  const { countOf, openFor, runFiltered } = createFilteredWrites({ executor, scope, entryOf, trust, keepHistory, clock, now, logger });

  async function reviewOne(proposed) {
    const wrong = policyReason(proposed) ?? (await ownerBlocked(proposed));
    if (wrong !== undefined) return refuseByRunner(proposed, "reviewing", wrong);
    // Counted before anything is spent, so a review that a crash cuts off counts too.
    const attempt = trust.countAttempt(proposed._id);
    try {
      await check(proposed);
    } catch (err) {
      logger.log(err?.uncounted ? "write_uncounted" : err?.unread ? "write_unread" : "write_sentinel_error", { id: proposed._id, error: err?.name });
      if (attempt >= REVIEW_ATTEMPTS) await giveUp(proposed, "reviewing", (err?.uncounted && notCounted(err.uncounted)) || (err?.unread && notRead(err.unread)));
      else await move(proposed._id, "reviewing", { status: "proposed" });
    }
  }

  // A bulk write with no number is one nobody can judge: how many documents it changes could be all of them.
  const notCounted = (why) => "Not approvable: the matching documents could not be counted, so nobody knows what this would change: " + why + ". Retry counts them again.";

  const notRead = (why) => "Not approvable: " + why + ". Retry reads it again.";

  async function giveUp(record, from, why) {
    const reason = why || "The Sentinel could not check it in " + REVIEW_ATTEMPTS + " tries: it could not be reached, answered badly, or the runner stopped during the check.";
    if (await move(record._id, from, { status: "review_failed", reason })) await note(record, "review_failed", { reason });
  }

  // Throws when the review did not reach a verdict.
  async function check(proposed) {
    let claimed = proposed;
    if (isRemoval(claimed.tool)) {
      const checked = await removals.inspect({ tool: claimed.tool, arguments: claimed.arguments });
      if (!checked.ok) return refuseByRunner(claimed, "reviewing", checked.reason);
      claimed = { ...claimed, preview: checked.preview };
    } else if (Object.hasOwn(FILTERED_TOOLS, claimed.tool)) {
      const counted = await countOf(claimed);
      if (counted.timeSeries !== undefined) return refuseByRunner(claimed, "reviewing", counted.timeSeries);
      if (counted.untyped !== undefined) throw Object.assign(new Error("unread"), { unread: counted.untyped });
      if (counted.whole) return refuseByRunner(claimed, "reviewing", counted.whole);
      if (counted.uncounted !== undefined) throw Object.assign(new Error("uncounted"), { uncounted: counted.uncounted });
      claimed = { ...claimed, preview: counted.preview };
    } else if (claimed.tool === "drop-index") {
      // The proposal's own preview is never trusted: what the card shows is what was read here.
      const seen = await indexBlocked({ ...claimed, preview: null });
      if (seen.unread) throw Object.assign(new Error("unread"), { unread: seen.unread });
      if (seen.reason !== undefined) return refuseByRunner(claimed, "reviewing", seen.reason);
      claimed = { ...claimed, preview: dropPreview(seen, claimed.arguments) };
    } else if (claimed.tool === "create-index") {
      const seen = await newIndexSeen(claimed);
      if (seen.reason !== undefined) return refuseByRunner(claimed, "reviewing", seen.reason);
      claimed = { ...claimed, preview: { highlights: seen.highlights } };
    } else if (needsGated(claimed.tool)) {
      const seen = await gateFor(claimed.tool).inspect(claimed);
      if (seen.unread) throw Object.assign(new Error("unread"), { unread: seen.reason });
      if (seen.reason !== undefined) return refuseByRunner(claimed, "reviewing", maskText(seen.reason));
      claimed = { ...claimed, preview: { highlights: seen.highlights, subject: seen.subject } };
    }
    const entry = entryOf(claimed.tool);
    const forSentinel = { tool: claimed.tool, arguments: maskForDisplay(claimed.tool, claimed.arguments), target: sentinelTarget(claimed), expectedEffect: maskText(claimed.expectedEffect) };
    const answer = await sentinel.review({ proposal: forSentinel, entry });
    if (!answer || !["allow", "refuse"].includes(answer.verdict) || typeof answer.reason !== "string" || answer.reason === "") throw new Error("the Sentinel gave no usable verdict");
    const verdict = { verdict: answer.verdict, reason: clip(answer.reason).slice(0, 500) };
    if (verdict.verdict === "allow" && claimed.tool === "create-index" && sampleProof) claimed = { ...claimed, preview: { highlights: [...claimed.preview.highlights, await sampleProof(claimed)] } };
    const stamped = { ...verdict, at: now() };
    const digest = digestOf(decisionContent(claimed, verdict));
    const reviewed = { ...claimed, digest, sentinel: stamped };
    await note(reviewed, "sentinel", { verdict: verdict.verdict, reason: verdict.reason });
    if (verdict.verdict === "allow") {
      const stamp = trust.stamps.sign("card", cardFields(reviewed), now().getTime());
      await move(claimed._id, "reviewing", { status: "awaiting_approval", sentinel: stamped, digest, stamp, ...(claimed.preview ? { preview: claimed.preview } : {}) });
    } else {
      trust.decide(claimed._id);
      await move(claimed._id, "reviewing", { ...withoutCredentials(claimed), status: "refused", refusedBy: "sentinel", reason: verdict.reason, sentinel: stamped, digest, decidedAt: now() });
      await note({ ...reviewed, status: "refused" }, "refused", { by: "sentinel", reason: verdict.reason });
    }
  }

  // The stopped or released run a card belongs to, by the work id it names or by when the runner first saw it.
  function stoppedRunOf(record) {
    const named = record.askedIn?.workId;
    if (typeof named === "string" && trust.stopped(named)) return named;
    return trust.stoppedRunOf(record._id, trust.firstSaw("card|" + record._id + "|" + proposalDigestOf(proposalContent(record))), named);
  }
  const fromStoppedRun = (record) => stoppedRunOf(record) !== null;
  const endedRun = (record) => (trust.stopReason(stoppedRunOf(record)) === "released" ? RELEASED_RUN : STOPPED_RUN);

  // Every undecided card of a stopped run is refused. A card under review is caught once the review has ended.
  async function settleStopped() {
    for (const status of ["proposed", "awaiting_approval", "review_failed"]) {
      const waiting = await approvals.find({ status }).sort({ proposedAt: -1 }).limit(WAITING_LIMIT).toArray();
      for (const record of waiting.filter(fromStoppedRun)) await refuseByRunner(record, status, endedRun(record));
    }
  }

  // The owner's Stop, or with why "released" a run the runner ended itself: remembered in the runner's directory,
  // so the agent's database cannot take it back.
  async function stopRun(workId, why) {
    trust.stop(workId, why);
    await settleStopped();
  }

  async function reviewPending() {
    await settleStopped();
    const waiting = await approvals.find({ status: "proposed" }).sort({ proposedAt: 1 }).limit(REVIEW_BATCH).toArray();
    let reviewed = 0;
    for (const record of waiting) {
      // Seen now, whether or not it can be reviewed yet: how long after its message the proposal appeared is judged from here.
      if (chatLink(record)) trust.firstSaw(sightingOf(record));
      const reopened = trust.decided(record._id);
      const refusedByPolicy = policyReason(record) !== undefined;
      if (!reopened && !refusedByPolicy && trust.attempts(record._id) >= REVIEW_ATTEMPTS) {
        await giveUp(record, "proposed");
        continue;
      }
      // What the policy refuses needs no Sentinel, and must not wait in the store with a credential in it for one.
      if (!sentinel && !reopened && !refusedByPolicy) continue;
      const claimed = await move(record._id, "proposed", { status: "reviewing" });
      if (!claimed) continue;
      if (reopened) await refuseByRunner(claimed, "reviewing", "Not verified: " + DOUBTS.decided);
      else await reviewOne(claimed);
      reviewed++;
    }
    return reviewed;
  }

  // The owner's Retry of a card whose review failed: the only way its count starts again.
  async function retry(id) {
    if (typeof id !== "string") return { ok: false, code: "bad_request", message: "Give the proposal id." };
    const record = await approvals.findOne({ _id: id });
    if (!record) return why(id);
    if (record.status !== "review_failed") return { ok: false, code: "not_pending", status: record.status, message: "Only a card whose review failed can be retried." };
    if (trust.decided(id)) return { ok: false, code: "unverified", message: "Not retried: " + DOUBTS.decided + "." };
    trust.resetAttempts(id);
    const claimed = await move(id, "review_failed", { status: "proposed", reason: null });
    if (!claimed) return why(id);
    await note(claimed, "retried", {});
    return { ok: true, view: await cardOf({ ...claimed, status: "proposed", reason: null }) };
  }

  async function why(id) {
    const record = await approvals.findOne({ _id: id });
    if (!record) return { ok: false, code: "not_found", message: "No such proposal." };
    if (record.status === "awaiting_approval") return { ok: false, code: "changed", message: "The proposal changed since this page showed it. Reload and read it again." };
    return { ok: false, code: "not_pending", status: record.status, message: "This proposal is already " + record.status.replaceAll("_", " ") + "; this tap ran nothing." };
  }

  // Both decisions start by reading the record, to check the digest the page showed; the status transition that follows
  // is what makes a decision happen once.
  async function decide(id, digest, setFor, before) {
    if (typeof id !== "string" || typeof digest !== "string") return { error: { ok: false, code: "bad_request", message: "Give the proposal id and its digest." } };
    const record = await approvals.findOne({ _id: id });
    if (!record) return { error: await why(id) };
    if (record.status !== "awaiting_approval") return { error: await why(id) };
    if (fromStoppedRun(record)) {
      await refuseByRunner(record, "awaiting_approval", endedRun(record));
      return { error: { ok: false, code: "stopped", message: "Not run. " + endedRun(record) } };
    }
    if (!sameDigest(digest, record.digest ?? "")) return { error: { ok: false, code: "changed", message: "The proposal changed since this page showed it. Reload and read it again." } };
    const doubt = doubtOf(record);
    if (doubt) return { doubt, record };
    const stopped = await before?.(record);
    if (stopped) return { error: stopped };
    // Remembered before the status leaves "awaiting_approval", so no crash in between leaves it open to a second decision.
    trust.decide(id);
    const claimed = await move(id, "awaiting_approval", setFor(record), { digest: record.digest });
    return claimed ? { claimed } : { error: await why(id) };
  }

  // The card stays for the owner to see and dismiss; a credential put into it does not stay with it.
  async function unverified({ record, doubt }) {
    const kept = (await move(record._id, "awaiting_approval", withoutCredentials(record))) ?? record;
    return { ok: false, code: "unverified", message: "Not verified by this runner, so it cannot be approved: " + doubt + ".", view: await cardOf({ ...kept, ...withoutCredentials(record) }) };
  }

  // Nothing ran, so the card is open again for the owner's Retry, without the number and the verdict that no longer hold.
  async function reopenAtApprove(claimed, reason) {
    const set = { status: "review_failed", reason, sentinel: null, preview: null, stamp: null, approvedAt: null };
    keepHistory({ event: "not_run", id: claimed._id });
    trust.reopen(claimed._id);
    await move(claimed._id, "executing", set);
    await note(claimed, "review_failed", { reason });
    return { ok: false, code: "refused", message: "Not run. " + reason, view: await cardOf({ ...claimed, ...set }) };
  }

  // After the write has run there is nothing left to stop, so a history that cannot be kept is only logged.
  function keepHistory(entry) {
    try {
      trust.record(entry);
    } catch (err) {
      logger.log("write_history_error", { id: entry.id, error: err?.code ?? err?.name });
    }
  }

  const forHistory = ({ once, digest, ...view }) => ({ ...view, digest: null });

  // Kept before anything is decided or sent: a write the runner cannot account for afterwards does not run.
  async function recordApproval(record) {
    const view = forHistory(await cardOf({ ...record, status: "executing" }));
    try {
      trust.record({ event: "approved", id: record._id, view });
      return undefined;
    } catch (err) {
      logger.log("write_history_error", { id: record._id, error: err?.code ?? err?.name });
      return { ok: false, code: "not_recorded", message: "Not run: the runner could not record the approval in its own directory (" + (err?.code ?? err?.name) + "). Nothing was sent. Fix that, then Approve again." };
    }
  }

  function unconfirmed(record, confirmMatched) {
    const asked = confirmOf(record);
    if (!asked || confirmMatched === asked.matched) return undefined;
    const share = asked.total === null ? asked.matched + " documents" : asked.matched + " of " + asked.total + " documents (" + shareOf(asked.matched, asked.total) + ")";
    return { ok: false, code: "confirm", message: "Not run: this " + asked.verb + " " + share + ". It runs only when you confirm that number." };
  }

  // `approval` is the digest the page showed, or { digest, confirmMatched } for a near-total write: one value, so that
  // whatever stands around this function (writesOff.mjs) hands both on.
  async function approve(id, approval) {
    const { digest, confirmMatched } = isPlainObject(approval) ? approval : { digest: approval };
    const decided = await decide(id, digest, () => ({ status: "executing", approvedAt: now() }), async (record) => unconfirmed(record, confirmMatched) ?? recordApproval(record));
    if (decided.doubt) return unverified(decided);
    const { claimed, error } = decided;
    if (error) return error;
    running.add(id);
    try {
      if (claimed.tool !== "drop-index") return await runApproved(id, claimed);
      return await inDropTurn(collectionKey(claimed.arguments), () => runApproved(id, claimed));
    } finally {
      const dropped = claimed.tool === "drop-index" && indexKey(claimed.arguments, claimed.arguments.indexName);
      if (dropping.has(dropped)) dropping.set(dropped, now().getTime() + DROP_SETTLES_MS);
      running.delete(id);
    }
  }

  async function runApproved(id, claimed) {
    await note(claimed, "approved", {});
    const finish = async (status, result, event, extra = {}) => {
      const ended = { status, result: clip(result), decidedAt: now(), ...extra };
      const view = await cardOf({ ...claimed, ...(status === "executed" ? {} : withoutCredentials(claimed)), ...ended });
      keepHistory({ event: status, id, view: forHistory(view) });
      await move(id, "executing", { ...(status === "executed" ? {} : withoutCredentials(claimed)), ...ended });
      await note(claimed, event, { ...(extra.refusedBy ? { by: extra.refusedBy, reason: extra.reason } : {}), result: clip(result).slice(0, 500) });
      return view;
    };
    // Checked again on the record that was claimed, which may differ from the one read a moment before.
    if (!claimed.sentinel || digestOf(decisionContent(claimed, claimed.sentinel)) !== claimed.digest || doubtOf(claimed, { ignoreDecided: true })) {
      return { ok: false, code: "changed", view: await finish("failed", "The record changed after the Sentinel reviewed it, so it was not run.", "failed") };
    }
    const refused = async (reason) => ({ ok: false, code: "refused", message: "Not run: " + reason, view: await finish("refused", "Not run: " + reason, "refused", { refusedBy: "runner", reason }) });
    const removing = isRemoval(claimed.tool);
    // The local server's writes need no hosted write credential.
    const onLocal = LOCAL_WRITE_TOOLS.has(claimed.tool);
    const wrong = policyReason(claimed) ?? (await ownerBlocked(claimed)) ?? (removing || onLocal ? undefined : cannotRun);
    if (wrong !== undefined) return refused(wrong);
    if (claimed.tool === "drop-index") {
      const seen = await indexBlocked(claimed);
      if (seen.unread) return reopenAtApprove(claimed, notRead(seen.unread));
      if (seen.reason !== undefined) return refused(seen.reason);
      dropping.set(indexKey(claimed.arguments, claimed.arguments.indexName), Infinity);
    }
    // Counted again: the collection may have changed since the card. Without a number nobody knows what it would change.
    // One sign-in and one connection serve this count, the ids it is bound to and the write.
    const filtered = Object.hasOwn(FILTERED_TOOLS, claimed.tool);
    let session;
    let counted;
    if (filtered) {
      session = await openFor(claimed);
      const again = await countOf(claimed, session.ok ? session : { count: async () => session });
      if (again.timeSeries !== undefined) return refused(again.timeSeries);
      if (again.untyped !== undefined) return reopenAtApprove(claimed, notRead(again.untyped));
      if (again.whole !== undefined) return refused(again.whole);
      if (again.uncounted !== undefined) return reopenAtApprove(claimed, notCounted(again.uncounted));
      // The owner approved a number: more than that is another change.
      const shown = claimed.preview?.matched;
      if (!(Number.isInteger(shown) && again.matched <= shown)) {
        return reopenAtApprove(claimed, "Not approvable: the card showed " + (shown ?? "an unknown number of") + " matching documents and there are now " + again.matched + ". Retry counts them again and shows the new number.");
      }
      if (nearTotal(again) && !nearTotal(claimed.preview)) {
        return reopenAtApprove(claimed, "Not approvable: the filter now selects " + again.matched + " of " + again.total + " documents, " + shareOf(again.matched, again.total) + ", which needs your confirmation of the number. Retry counts them again and asks for it.");
      }
      counted = again.matched;
    }
    if (removing) {
      let removed;
      try {
        removed = await removals.execute({ tool: claimed.tool, arguments: claimed.arguments }, claimed.preview);
      } catch (err) {
        logger.log("write_execute_error", { id, error: err?.name });
        removed = { status: "failed", text: "The removal could not be run (" + (err?.name ?? "error") + "). It may or may not have reached Atlas; check in Atlas before asking again." };
      }
      if (removed.status === "refused") return refused(removed.reason);
      return { ok: true, view: await finish(removed.status, removed.text, removed.status) };
    }
    const send = async () => {
      try {
        if (filtered) return await runFiltered(claimed, session, counted);
        return await executor.execute({ tool: claimed.tool, arguments: claimed.arguments, target: claimed.target });
      } catch (err) {
        logger.log("write_execute_error", { id, error: err?.name });
        return { ok: false, text: "The write could not be run (" + (err?.name ?? "error") + "). It may or may not have reached the server; check before proposing it again." };
      }
    };
    const outcome = onLocal ? await local.execute(claimed, claimed.preview?.subject) : needsGated(claimed.tool) ? await gated.execute(claimed, claimed.preview?.subject, send) : await send();
    if (outcome?.notRun) return reopenAtApprove(claimed, "Not approvable: " + maskText(outcome.reason) + ". Retry checks it again.");
    if (outcome?.refused) return refused(outcome.refused);
    const done = outcome && outcome.ok === true;
    const status = done ? "executed" : "failed";
    // The runner's own lines go first, where the stored limit never cuts them off.
    const result = (text) => [...(done && isFollowed(claimed, scope) ? [FOLLOW_UP_NOTE] : []), ...(outcome?.notes ?? []), text].join("\n");
    if (claimed.tool !== USER_TOOL) return { ok: true, view: await finish(status, result(outcome?.text), status) };
    const view = await finish(status, result(done ? USER_CREATED : USER_UNCONFIRMED), status);
    return { ok: true, view: { ...view, once: clip(forOwner(outcome?.text)) } };
  }

  // Rejecting an unverified card dismisses it. It may be one that already ran, so it is not recorded as rejected.
  async function dismiss({ record, doubt }) {
    trust.decide(record._id);
    const set = { ...withoutCredentials(record), status: "refused", refusedBy: "runner", reason: "Not verified: " + doubt, sentinel: null, decidedAt: now() };
    const claimed = await move(record._id, "awaiting_approval", set);
    if (!claimed) return why(record._id);
    await note(claimed, "refused", { by: "runner", reason: set.reason });
    return { ok: true, view: await cardOf({ ...claimed, ...set }) };
  }

  async function reject(id, digest) {
    const decided = await decide(id, digest, (record) => ({ ...withoutCredentials(record), status: "rejected", decidedAt: now() }));
    if (decided.doubt) return dismiss(decided);
    const { claimed, error } = decided;
    if (error) return error;
    await note(claimed, "rejected", {});
    return { ok: true, view: await cardOf({ ...claimed, ...withoutCredentials(claimed), status: "rejected", decidedAt: now() }) };
  }

  // A review cut off by a restart has no side effect to repeat, so it goes back to proposed. An executing one is never
  // run again: its write may have run, and that is the one thing the gate must not do.
  async function recoverInterrupted() {
    const stuck = await approvals.find({ status: "reviewing" }).limit(LIST_LIMIT).toArray();
    let back = 0;
    for (const record of stuck) if (await move(record._id, "reviewing", { status: "proposed" })) back++;
    await endInterrupted();
    return back;
  }

  // A run cut off by a restart is closed with what the runner's own history holds: how far a bound one came, or for
  // any other that nobody knows how it ended, which the owner is also told. Nothing is sent.
  async function endInterrupted() {
    for (const entry of lastKept().values()) {
      if (entry.event !== "approved" || running.has(entry.id)) continue;
      const result = entry.progress ? "The runner stopped during this run. " + progressLine(entry.progress) : NO_RECORD_OF_END;
      const decidedAt = now();
      if (entry.progress) keepHistory({ event: "failed", id: entry.id, view: { ...entry.view, status: "failed", result, decidedAt: decidedAt.toISOString() } });
      const record = await move(entry.id, "executing", { status: "failed", result, decidedAt });
      if (!record) continue;
      await move(entry.id, "failed", withoutCredentials(record));
      // Without a kept end the card is shown as unverified, never as running and never as failed.
      if (!entry.progress) trust.notice("unknown_end:" + entry.id, "Runner notice: the runner stopped while running an approved " + entry.view.tool + " (" + entry.id + "). " + result);
      await note(record, "failed", { result });
    }
  }

  // The runner's last word on each proposal it was told to run.
  function lastKept() {
    const last = new Map();
    for (const entry of trust.history()) {
      if (entry.event === "batch") {
        const held = last.get(entry.id);
        if (held) last.set(entry.id, { ...held, progress: progressWith(held.progress, entry) });
        continue;
      }
      last.delete(entry.id);
      last.set(entry.id, entry);
    }
    return last;
  }

  // What ran, and how it ended, is shown from the runner's own history: the record can say anything, or be gone.
  function keptView(entry, record) {
    if (!entry || entry.event === "not_run") return null;
    if (ENDED.includes(entry.event)) return entry.view;
    if (record?.status === "executing") return null;
    return { ...entry.view, status: "unverified", unverified: NO_RECORD_OF_END + (entry.progress ? " " + progressLine(entry.progress) : ""), dismissable: false, warning: null, result: null };
  }

  async function shownOf(record, entry) {
    const kept = keptView(entry, record);
    // A record set back to an undecided state after it ran: the card is unverified, and shows what the runner's history holds.
    if (kept && UNDECIDED.includes(record.status)) {
      const card = await cardOf(record);
      const { tool, arguments: args, command, target, expectedEffect } = kept;
      return { ...card, tool, arguments: args, command, target, expectedEffect, unverified: card.unverified + " The runner's own history says it " + (ENDED.includes(kept.status) ? "ended as " + kept.status : "was approved") + "." };
    }
    if (kept) return kept;
    if (!entry && RAN.includes(record.status)) return { ...unverifiedView(record, "ran"), unverified: NO_RECORD_OF_RUN, dismissable: false, digest: null, request: UNVERIFIED_REQUEST };
    return cardOf(record);
  }

  // Every record that waits on the owner first, however many newer rows there are, then the newest others.
  async function list() {
    const onOwner = ["awaiting_approval", "review_failed"];
    const waiting = (await Promise.all(onOwner.map((status) => approvals.find({ status }).sort({ proposedAt: -1 }).limit(WAITING_LIMIT).toArray()))).flat();
    const recent = await approvals.find({}).sort({ proposedAt: -1 }).limit(LIST_LIMIT).toArray();
    const rows = [...waiting, ...recent.filter((row) => !onOwner.includes(row.status))];
    const kept = lastKept();
    const listed = new Set(rows.map((row) => row._id));
    const gone = [...kept.values()].filter((entry) => !listed.has(entry.id)).slice(-LIST_LIMIT).reverse();
    const shown = await Promise.all(rows.map((row) => shownOf(row, kept.get(row._id))));
    return [...shown, ...gone.map((entry) => keptView(entry, undefined)).filter(Boolean)];
  }

  return { reviewPending, recoverInterrupted, retry, approve, reject, list, stopRun };
}

const MCP_URL = "https://mcp.mongodb.com";
const TOKEN_URL = "https://cloud.mongodb.com/api/oauth/token";

// Approval protects nothing while the agent holds the credential that writes, so an equal or unknown id stops the writes.
// The agent's id as secrets.env copies it and as the running stack holds it: a rotated one can differ, and either is the agent's.
const agentIds = (keys) => [keys.agentClientId, keys.stackAgentClientId].filter(Boolean);

function credentialWarning(keys) {
  if (agentIds(keys).length === 0) return "cannot tell whether the write credential is the agent's; set ATLAS_MCP_CLIENT_ID in secrets.env";
  if (agentIds(keys).includes(keys.writeClientId)) return "the write credential is the agent's own, so the agent can write to Atlas without this approval; give the agent a second, read-only MCP configuration";
  return null;
}

// The gate as the runner runs it: the catalogue gives the Sentinel each tool's entry, the keys come from loadConfig's
// `writeGate`. With neither model key no proposal is reviewed, so none can be approved; without the write
// credential an approved write is refused with the reason and nothing is sent.
export function assembleWriteGate({ db, catalogue, scope, chatId, keys, writes = true, trust, signal = null, clock, fetch, logger, secretsFile = "secrets.env", runnerDir = localDir(process.env), localServer, protectedPorts, sampleProof = false }) {
  const entryOf = (name) => catalogue.tools.find((tool) => tool.name === name && tool.class === "write");
  const sentinel = keys.anthropicApiKey || keys.geminiApiKey ? createSentinel({ apiKey: keys.anthropicApiKey, backupApiKey: keys.geminiApiKey, fetch }) : null;
  const configured = writes && Boolean(keys.writeClientId && keys.writeClientSecret);
  const warning = configured ? credentialWarning(keys) : null;
  const hasWrite = configured && !warning;
  const executor = hasWrite ? createMcpWriter({ url: MCP_URL, tokenUrl: TOKEN_URL, clientId: keys.writeClientId, clientSecret: keys.writeClientSecret, fetch }) : null;
  const chosenOff = "writes are off: you chose no changes in setup; run `pnpm run onboard -- --set changes=full`, then `pnpm run onboard`";
  const cannotRun = hasWrite ? undefined : !writes ? chosenOff : warning ? "writes are off: " + warning + ", then restart the runner" : "ATLAS_MCP_WRITE_CLIENT_ID and ATLAS_MCP_WRITE_CLIENT_SECRET are not set for the runner: set them in " + secretsFile + " and restart the runner";
  if (warning) logger?.log("write_gate", { note: warning });
  const pair = (clientId, clientSecret) => (writes && clientId && clientSecret && agentIds(keys).length > 0 && !agentIds(keys).includes(clientId) ? { clientId, clientSecret } : null);
  const removals = createRemovals({ signal, removal: pair(keys.removalClientId, keys.removalClientSecret), write: hasWrite ? pair(keys.writeClientId, keys.writeClientSecret) : null, scope, clock, fetch, logger });
  // The switches and the record of created resources are files of the runner directory.
  const gated = scope && createGatedGate({ runnerDir, scope, read: executor ? executor.read : async () => ({ ok: false, reason: cannotRun }), computeAutoScaling: removals.computeAutoScaling });
  const local = writes && scope && localServer && createLocalGate({ server: localServer, gated, protectedPorts });
  const gate = createWriteGate({ db, entryOf, scope, sentinel, executor, cannotRun, removals, gated, local, sampleProof: sampleProof && executor ? createSampleProof({ sample: executor.sample, indexes: executor.indexes, logger }) : undefined, trust, chatId, clock, logger });
  const off = hasWrite ? null : !writes ? "you chose no changes in setup" : (warning ?? "no ATLAS_MCP_WRITE_CLIENT_ID/SECRET");
  return { ...gate, warning, off, keys: { sentinel: sentinel !== null, mcp: hasWrite }, stop: () => gated?.stop() };
}
