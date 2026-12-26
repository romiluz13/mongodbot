"use strict";

const { readSlowQueries, isDocument, median, sortedNumbers } = require("./slowQueryDetector");
const { isArray, recordFacts } = require("./gateShared");
const { safely } = require("./securityDetectors");
const { dayText } = require("./incidentText");
const { localStamp } = require("./zoneTime");
const { MAX_SUMMARIES, FEWEST_RUNS, DOCS_NOISE, MS_NOISE, collectedAs, restartsSince, plain } = require("./queryStatistics");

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
// The API's maximum for queryShapeHashes in one call.
const MAX_HASHES = 10;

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

// Whether a filter has a condition on the field, or one that passes the test. An $or can use the index only when each of its branches can.
function asksFor(filter, field, test) {
  return (
    isDocument(filter) &&
    Object.keys(filter).some((key) => {
      const parts = filter[key];
      if (key === "$and") return isArray(parts) && parts.some((part) => asksFor(part, field, test));
      if (key === "$or") return isArray(parts) && parts.length > 0 && parts.every((part) => asksFor(part, field, test));
      return key === field && (!test || test(parts));
    })
  );
}

const holdsOnly = (condition, operators) => isDocument(condition) && Object.keys(condition).every((operator) => operators.indexOf(operator) !== -1);
const isOneValue = (condition) => holdsOnly(condition, ["$eq"]);
// The server can merge the sorted entries of each listed value.
const isListed = (condition) => holdsOnly(condition, ["$eq", "$in"]);

// What a query shape asks of an index: its filter and its sort, which in a pipeline are the $match stages it starts with and a $sort right after them.
function filterAndSortOf(text) {
  let shape;
  try {
    shape = JSON.parse(text);
  } catch (err) {
    return {};
  }
  if (!isDocument(shape)) return {};
  const filters = [shape.filter || shape.query || shape.q];
  for (const stage of isArray(shape.pipeline) ? shape.pipeline : []) {
    if (!isDocument(stage) || !stage.$match) return { filter: { $and: filters }, sort: isDocument(stage) ? stage.$sort : undefined };
    filters.push(stage.$match);
  }
  return { filter: { $and: filters }, sort: shape.sort };
}

// How many of the index's keys the query can use, in their order. The sort counts only when the index gives all of it, which a range on a key before it prevents.
function keysUsed(filter, sort, keys) {
  let used = 0;
  let sorted = 0;
  let sameWay;
  for (const [field, direction] of keys) {
    const next = sort[sorted];
    if (next && next[0] === field && (sorted === 0 || (next[1] === direction) === sameWay)) {
      sameWay = next[1] === direction;
      sorted++;
    } else if (!asksFor(filter, field) || (next && !asksFor(filter, field, isListed))) break;
    used++;
  }
  return sorted < sort.length ? keysUsed(filter, [], keys) : used;
}

// 0 for a query the index cannot serve through its first key.
function keysMatched({ filter, sort }, keys) {
  const fields = isDocument(sort) ? Object.keys(sort) : [];
  if (!asksFor(filter, keys[0][0]) && fields[0] !== keys[0][0]) return 0;
  // A field held to one value is already in order.
  const order = fields.filter((field) => !asksFor(filter, field, isOneValue)).map((field) => [field, sort[field]]);
  return keysUsed(filter, order, keys) || 1;
}

const joined = (lists) => lists.reduce((all, list) => all.concat(list), []);

function fieldsIn(filter) {
  const lists = (isDocument(filter) ? Object.keys(filter) : []).map((key) => (key[0] !== "$" ? [key] : isArray(filter[key]) ? joined(filter[key].map(fieldsIn)) : []));
  return joined(lists).filter((name, i, all) => all.indexOf(name) === i);
}

// Such as "find on customerId, region, sorted by createdAt".
function nameOf(command, { filter, sort }) {
  const fields = fieldsIn(filter);
  const on = fields.length > 0 ? " on " + fields.join(", ") : "";
  const sorted = isDocument(sort) ? (on ? "," : "") + " sorted by " + Object.keys(sort).join(", ") : "";
  return short(command + on + sorted);
}

const totalsOf = (summary) => ({ hash: summary.queryShapeHash, command: summary.command, runs: summary.execCount, docs: summary.docsExamined, workingMs: summary.totalWorkingMillis });
const byDocs = (a, b) => (b.docs || 0) - (a.docs || 0) || (a.hash < b.hash ? -1 : 1);

// The query that uses the most of the index's keys, then the others on its first field, those that examined the most documents first.
function chooseShapes(summaries, keys) {
  const served = summaries
    .map((summary) => {
      const asked = filterAndSortOf(summary.queryShape);
      return Object.assign(totalsOf(summary), { name: nameOf(summary.command, asked), matched: keysMatched(asked, keys) });
    })
    .filter((shape) => shape.matched > 0)
    .sort((a, b) => b.matched - a.matched || byDocs(a, b));
  const others = served.slice(1).sort(byDocs);
  return { shapes: served.slice(0, 1).concat(others).slice(0, MAX_HASHES), otherReadMore: others.some((shape) => shape.docs > served[0].docs) };
}

// The day's totals of each query shape that can use the index, or null when Atlas did not answer.
// Before the build the shapes are chosen by the index's keys; after it the same shapes are asked for by hash.
async function readStatistics(reader, config, row, since, hashes) {
  const read = await safely(() =>
    reader.getQueryShapeSummaries({ groupId: config.groupId, clusterName: config.clusterName, since, until: since + DAY_MS, nSummaries: MAX_SUMMARIES, namespaces: [row.namespace], queryShapeHashes: hashes })
  );
  const answer = read.ok ? read.body : null;
  if (!answer || !isArray(answer.summaries)) return null;
  const wanted = (summary) => isDocument(summary) && summary.namespace === row.namespace && typeof summary.queryShapeHash === "string" && (!hashes || hashes.indexOf(summary.queryShapeHash) !== -1);
  const summaries = answer.summaries.filter(wanted);
  // A row kept by an earlier version has no keys.
  const chosen = hashes ? { shapes: summaries.map(totalsOf) } : chooseShapes(summaries, row.keys || [[row.field, 1]]);
  return Object.assign({ collected: collectedAs(answer) }, chosen);
}

const isMeasured = (shape) => [shape.runs, shape.docs, shape.workingMs].every((value) => typeof value === "number");
const perRun = (total, shape) => total / shape.runs;

function changeOf(before, after, noise) {
  if (before - after >= noise && after * 2 <= before) return "less";
  if (after - before >= noise && after * 2 >= before * 3) return "more";
  return "same";
}

// A rise of a fifth is too small to call worse on its own, and too large to pass beside a gain.
const rises = ([before, after], noise) => after - before >= noise && after * 5 > before * 6;

// One shape's work per run, a day before against a day after: the count of runs, which is traffic, decides nothing.
function compareShape(before, after) {
  const docs = [perRun(before.docs, before), perRun(after.docs, after)];
  const ms = [perRun(before.workingMs, before), perRun(after.workingMs, after)];
  const changes = [changeOf(docs[0], docs[1], DOCS_NOISE), changeOf(ms[0], ms[1], MS_NOISE)];
  const less = changes.indexOf("less") !== -1;
  const more = changes.indexOf("more") !== -1 || (less && (rises(docs, DOCS_NOISE) || rises(ms, MS_NOISE)));
  return { docs: docs.map(plain), ms: ms.map(plain), outcome: less && more ? "mixed" : less ? "less" : more ? "more" : "same" };
}

// The other queries of the index whose work per run clearly went one way, with the numbers of the first.
function othersText(field, pairs, outcome) {
  const changed = pairs.map(([shape, now]) => Object.assign({ name: shape.name }, compareShape(shape, now))).filter((other) => other.outcome === outcome);
  if (changed.length === 0) return "";
  const { name, docs, ms } = changed[0];
  const numbers = docs.join(" to ") + " documents, " + ms.join(" to ") + " ms.";
  return changed.length === 1
    ? " Another query (" + name + ") does " + outcome + " work per run than before: " + numbers
    : " " + changed.length + " other queries on " + field + " do " + outcome + " work per run than before, one of them (" + name + ") from " + numbers;
}

// The score of the index on the query it matches best, or why there is none.
function scoreOf(field, before, after) {
  if (!before) return { why: "Atlas query statistics for the 24 h before could not be read." };
  if (before.shapes.length === 0) return { why: "Atlas returned no statistics of a query on " + field + " for the 24 h before." };
  if (!after) return { why: "Atlas query statistics for the 24 h after could not be read." };
  if (before.collected === null || (after.collected === null && after.shapes.length > 0)) return { why: "Atlas did not say how it collected the query statistics." };
  if (after.collected !== null && before.collected !== after.collected) return { why: "Atlas changed how it collects query statistics in between." };
  const later = (shape) => after.shapes.filter((other) => other.hash === shape.hash)[0] || { runs: 0, docs: 0, workingMs: 0 };
  const main = before.shapes[0];
  const now = later(main);
  const enough = (shape) => isMeasured(shape) && shape.runs >= FEWEST_RUNS;
  const pairs = before.shapes.slice(1).map((shape) => [shape, later(shape)]).filter((pair) => pair.every(enough));
  const others = othersText(field, pairs, "more") + othersText(field, pairs, "less");
  if (!isMeasured(main) || !isMeasured(now)) return { others, why: "Atlas left out some of the numbers." };
  const query = main.command + " on " + field + (before.otherReadMore ? " that matches the index best" : " that read the most");
  if (main.runs < FEWEST_RUNS || now.runs < FEWEST_RUNS) {
    return { others, why: "The " + query + " has " + main.runs + " recorded runs before and " + now.runs + " after; " + FEWEST_RUNS + " are needed each time." };
  }
  return Object.assign({ query, runs: [main.runs, now.runs], others }, compareShape(main, now));
}

const MEANINGS = {
  less: "That fits the index helping; other changes that day would look the same",
  more: "The index shows no benefit here, though larger answers would look the same. Ask me to look into it",
  same: "No clear change yet. Ask me to check whether the query uses the index",
};

const LATE_START = " The 24 h after start at your approval, so a long build counts in them.";

function scoreText(row, score) {
  if (score.outcome === "mixed") {
    return (
      "inconclusive. The " + score.query + " examined fewer documents per run but worked longer, or the reverse: " + score.docs.join(" to ") + " documents, " + score.ms.join(" to ") + " ms. Ask me to look into it." + LATE_START
    );
  }
  return (
    "the " + score.query + " examined " + score.docs[1] + " documents per run in the 24 h after, " + score.docs[0] + " before, and worked " + score.ms[1] + " ms per run, " + score.ms[0] + " before (" +
    score.runs[0] + " runs before, " + score.runs[1] + " after). " + MEANINGS[score.outcome] + " (Atlas query statistics, not every run is recorded)." + (score.outcome === "less" ? "" : LATE_START)
  );
}

// The weaker check: the slow query log counts traffic as well as work.
function logText(row, after) {
  const before = row.before;
  if (!before) return "I could not read the slow query log for the 24 h before it was built, so I cannot say whether it helped.";
  if (!after) return "I could not read the slow query log for the 24 h after it was built, so I cannot say whether it helped.";
  if (before.partial || after.partial) return "Atlas did not return the whole slow query log, so I cannot compare before and after.";
  if (before.count < FEWEST_BEFORE && after.count < FEWEST_BEFORE) {
    return "The slow query log has only " + before.count + (before.count === 1 ? " slow query" : " slow queries") + " on " + row.field + " in the 24 h before, too few to compare.";
  }
  const docs = before.docsMedian === null || after.docsMedian === null ? "" : ", median documents examined " + before.docsMedian + " to " + after.docsMedian;
  const change = "The weaker check: slow queries on " + row.field + " went from " + before.count + " in the 24 h before to " + after.count + " in the 24 h after" + docs + ". ";
  const meaning =
    after.count * 2 <= before.count
      ? "That fits the index helping; less traffic would look the same"
      : after.count * 2 >= before.count * 3
        ? "That shows no benefit, but more traffic would look the same. Ask me to look into it"
        : "No clear change yet. Ask me to check whether the query uses the index";
  return change + meaning + " (Atlas slow query log, sampled).";
}

const restartText = (restart, at, config) => "Atlas listed a server restart on " + dayText(restart, at, config) + ", inside the two days compared, and a restart empties the query statistics.";

function resultText(row, score, after, restartUnread) {
  const others = score.others ? score.others + (score.outcome === "less" ? "" : " Other changes in those two days would look the same.") : "";
  const notes = others + (restartUnread ? " Atlas events could not be read, so a server restart in those two days cannot be ruled out." : "");
  const result = score.why ? "inconclusive. " + score.why + notes + " " + logText(row, after) : scoreText(row, score) + notes;
  return "Index follow-up, " + row.index + ": " + result;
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
    const row = { status: "waiting", namespace, field, keys: Object.keys(keys).map((key) => [key, keys[key]]), index, before: null, queries: null, builtAt: card.decidedAt, dueAt: new Date(builtAt + DAY_MS) };
    if (at - builtAt >= BASELINE_WAIT_MS) {
      Object.assign(row, { status: "done", after: null, doneAt: new Date(at), text: "Index follow-up, " + index + ": I could not read the slow query log within 6 h of building it, so I cannot say whether it helped." });
    } else {
      if (reads >= READS_PER_CHECK) continue;
      reads++;
      row.before = await measure(reader, config, namespace, field, builtAt);
      row.queries = await readStatistics(reader, config, row, builtAt - DAY_MS);
      if (!row.before && !(row.queries && row.queries.shapes.length > 0)) continue;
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
    const retry = at < row.dueAt.getTime() + DAY_MS;
    const queries = row.queries || (await readStatistics(reader, config, row, row.builtAt.getTime() - DAY_MS));
    const counted = Boolean(queries) && queries.shapes.length > 0;
    const queriesAfter = counted ? await readStatistics(reader, config, row, row.builtAt.getTime(), queries.shapes.map((shape) => shape.hash)) : null;
    if (counted && !queriesAfter && retry) continue;
    const restarts = queries ? await restartsSince(reader, config, row.builtAt.getTime() - DAY_MS) : [];
    if (!restarts && retry) continue;
    const restart = (restarts || []).filter((time) => time <= row.dueAt.getTime())[0];
    const score = restart ? { why: restartText(restart, at, config) } : scoreOf(row.field, queries, queriesAfter);
    const after = score.why && row.before ? await measure(reader, config, row.namespace, row.field, row.dueAt.getTime()) : null;
    if (score.why && row.before && !after && retry) continue;
    const ran = await collections.writeApprovals.find({ status: "executed", decidedAt: { $gt: row.builtAt } }).toArray();
    const changedAgain = ran.some((card) => card._id !== row._id && sameCollection(card, row) && card.decidedAt.getTime() <= row.dueAt.getTime());
    const text = resultText(row, score, after, !restarts) + (changedAgain ? " Another approved change to this collection ran in that time." : "");
    const outcome = score.why || score.outcome === "mixed" ? "inconclusive" : score.outcome;
    await collections.followUps.updateOne({ _id: row._id, status: "waiting" }, { $set: { status: "done", after, queries, queriesAfter, restartUnread: !restarts, score, outcome, text, doneAt: new Date(at) } });
  }
}

const slowCount = (count) => count + (count === 1 ? " slow query" : " slow queries");

function factOf(row, config) {
  if (row.score && !row.score.why) {
    const { docs, ms } = row.score;
    return row.index + ": " + (row.outcome === "inconclusive" ? "inconclusive; " : "") + "no proof of cause" + (row.restartUnread ? ", restart not ruled out" : "") + "; its main query went from " + docs.join(" to ") + " documents examined per run, " + ms.join(" to ") + " ms working";
  }
  const known = row.outcome === "inconclusive" ? "inconclusive; " : "";
  if (!row.before && row.queries) return row.index + ": " + (row.status === "waiting" ? "result due " + localStamp(row.dueAt.getTime(), config) + "; its query statistics of the 24 h before are kept" : known + "no comparison");
  if (!row.before) return row.index + ": the log before could not be read, no comparison";
  const before = row.before.partial ? "the log before was incomplete" : slowCount(row.before.count) + " in the 24 h before";
  if (row.status === "waiting") return row.index + ": result due " + localStamp(row.dueAt.getTime(), config) + "; " + before;
  const after = !row.after ? "the log after could not be read" : row.after.partial ? "the log after was incomplete" : row.after.count + " in the 24 h after";
  return row.index + ": " + known + before + ", " + after;
}

// Whether an index the owner approved helped: the work per run of the queries that can use it, in the 24 hours before it was built against the same hours after.
// Where Atlas has no statistics to compare, the slow query log is compared instead and the result stays inconclusive. Reads only, with no model run, and the text never claims a cause.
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
