"use strict";

const { readSlowQueries, median, sortedNumbers } = require("./slowQueryDetector");
const { isArray, recordFacts } = require("./gateShared");
const { localStamp } = require("./zoneTime");

const HOUR_MS = 60 * 60 * 1000;
// readSlowQueries reads the 24 hours before the time it is given.
const DAY_MS = 24 * HOUR_MS;
const BASELINE_WAIT_MS = 6 * HOUR_MS;
// How long after a build that could not be measured in time the owner is still told so.
const MISSED_TOLD_MS = 3 * DAY_MS;
const FACTS_KEPT_MS = 7 * DAY_MS;
const READS_PER_CHECK = 2;
const FEWEST_BEFORE = 5;
const TEXT_CHARS = 120;

const short = (text) => (text.length > TEXT_CHARS ? text.slice(0, TEXT_CHARS - 3) + "..." : text);

// The keys of the first classic index a card built, or null.
function builtKeys(card) {
  const definition = card.arguments && card.arguments.definition;
  const entry = isArray(definition) && definition.filter((item) => item && item.keys && item.type !== "search" && item.type !== "vectorSearch")[0];
  return entry && Object.keys(entry.keys).length > 0 ? entry.keys : null;
}

// An index serves a query through its first field, so only queries that filter or sort on that field are counted.
async function measure(reader, config, namespace, field, end) {
  const read = await readSlowQueries(reader, config, end);
  if (!read.ok) return null;
  const body = read.body;
  if (body.cappedWindows > 0 || body.outsideWindowLines > 0 || body.unread[""] || body.unread[namespace]) return { partial: true };
  const used = body.patterns.filter((pattern) => pattern.namespace === namespace && pattern.asks.split(/[^\w.$-]+/).indexOf(field) !== -1);
  const all = (name) => sortedNumbers(used.reduce((values, pattern) => values.concat(pattern[name]), []));
  return { count: all("ms").length, medianMs: median(all("ms")), docsMedian: median(all("docs")) };
}

function verdictOf(row, after, changedAgain) {
  const before = row.before;
  const subject = "Index follow-up, " + row.index + ": ";
  if (!after) return subject + "I could not read the slow query log for the 24 h after it was built, so I cannot say whether it helped.";
  if (before.partial || after.partial) return subject + "Atlas did not return the whole slow query log, so I cannot compare before and after.";
  if (before.count < FEWEST_BEFORE && after.count < FEWEST_BEFORE) {
    return subject + "only " + before.count + (before.count === 1 ? " slow query" : " slow queries") + " on " + row.field + " in the 24 h before, too few to compare.";
  }
  const docs = before.docsMedian === null || after.docsMedian === null ? "" : ", median documents examined " + before.docsMedian + " to " + after.docsMedian;
  const change = "slow queries on " + row.field + " went from " + before.count + " in the 24 h before to " + after.count + " in the 24 h after" + docs + ". ";
  const meaning =
    after.count * 2 <= before.count
      ? "That fits the index helping; less traffic would look the same"
      : after.count * 2 >= before.count * 3
        ? "The index shows no benefit here. Ask me to look into it"
        : "No clear change yet. Ask me to check whether the query uses the index";
  return subject + change + meaning + " (Atlas slow query log, sampled)." + (changedAgain ? " Another approved change to this collection ran in that time." : "");
}

const sameCollection = (card, row) => Boolean(card.arguments) && card.arguments.database + "." + card.arguments.collection === row.namespace;

async function openNew(deps, config, at) {
  const { collections, reader } = deps;
  const cards = await collections.writeApprovals.find({ tool: "create-index", status: "executed", decidedAt: { $gt: new Date(at - MISSED_TOLD_MS) } }).toArray();
  let reads = 0;
  for (const card of cards) {
    const keys = builtKeys(card);
    if (!keys || card.arguments.database !== config.databaseName) continue;
    if (await collections.followUps.findOne({ _id: card._id })) continue;
    const builtAt = card.decidedAt.getTime();
    const namespace = card.arguments.database + "." + card.arguments.collection;
    const field = Object.keys(keys)[0];
    const index = short(namespace + " {" + Object.keys(keys).map((key) => key + ": " + keys[key]).join(", ") + "}");
    const row = { status: "waiting", namespace, field, index, before: null, builtAt: card.decidedAt, dueAt: new Date(builtAt + DAY_MS) };
    if (at - builtAt >= BASELINE_WAIT_MS) {
      Object.assign(row, { status: "done", after: null, doneAt: new Date(at), text: "Index follow-up, " + index + ": I could not read the slow query log within 6 h of building it, so I cannot say whether it helped." });
    } else {
      if (reads >= READS_PER_CHECK) continue;
      reads++;
      row.before = await measure(reader, config, namespace, field, builtAt);
      if (!row.before) continue;
    }
    await collections.followUps.updateOne({ _id: card._id }, { $setOnInsert: row }, { upsert: true });
  }
  return READS_PER_CHECK - reads;
}

async function closeDue(deps, config, at, readsLeft) {
  const { collections, reader } = deps;
  const waiting = await collections.followUps.find({ status: "waiting" }).toArray();
  const due = waiting.filter((row) => row.dueAt.getTime() <= at).slice(0, readsLeft);
  for (const row of due) {
    const after = await measure(reader, config, row.namespace, row.field, row.dueAt.getTime());
    if (!after && at < row.dueAt.getTime() + DAY_MS) continue;
    const ran = await collections.writeApprovals.find({ status: "executed", decidedAt: { $gt: row.builtAt } }).toArray();
    const changedAgain = ran.some((card) => card._id !== row._id && sameCollection(card, row) && card.decidedAt.getTime() <= row.dueAt.getTime());
    await collections.followUps.updateOne({ _id: row._id, status: "waiting" }, { $set: { status: "done", after, text: verdictOf(row, after, changedAgain), doneAt: new Date(at) } });
  }
}

const slowCount = (count) => count + (count === 1 ? " slow query" : " slow queries");

function factOf(row, config) {
  if (!row.before) return row.index + ": the log before could not be read, no comparison";
  const before = row.before.partial ? "the log before was incomplete" : slowCount(row.before.count) + " in the 24 h before";
  if (row.status === "waiting") return row.index + ": result due " + localStamp(row.dueAt.getTime(), config) + "; " + before;
  const after = !row.after ? "the log after could not be read" : row.after.partial ? "the log after was incomplete" : row.after.count + " in the 24 h after";
  return row.index + ": " + before + ", " + after;
}

// Whether an index the owner approved helped: its collection's slow queries in the day before it was built against the day
// after. Reads only, with no model run. The numbers come from a sampled log, so the text never claims a cause.
async function checkFollowUps(deps, config, at) {
  const { collections } = deps;
  if (!deps.localRunner || !config.databaseName || !collections.followUps || !collections.writeApprovals) return;
  const readsLeft = await openNew(deps, config, at);
  await closeDue(deps, config, at, readsLeft);
  const rows = await collections.followUps.find({}).toArray();
  const recent = rows.filter((row) => row.status === "waiting" || at - row.doneAt.getTime() < FACTS_KEPT_MS).sort((a, b) => b.builtAt.getTime() - a.builtAt.getTime());
  if (rows.length > 0) await recordFacts(collections, "follow_ups", at, recent.map((row) => factOf(row, config)));
}

async function readFollowUps(collections) {
  if (!collections.followUps) return [];
  const done = await collections.followUps.find({ status: "done" }).toArray();
  return done.filter((row) => !row.toldAt).map((row) => ({ id: row._id, text: row.text }));
}

async function markFollowUpsTold(collections, ids, at) {
  for (const id of ids) await collections.followUps.updateOne({ _id: id }, { $set: { toldAt: new Date(at) } });
}

module.exports = { checkFollowUps, readFollowUps, markFollowUpsTold };
