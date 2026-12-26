"use strict";

const { inWatchedDatabase } = require("./gateShared");
const { appOf, isOwnProgram } = require("./slowQueryDetector");
const { MAX_SUMMARIES, FEWEST_RUNS, DOCS_NOISE, MS_NOISE, collectedAs, restartsSince, plain } = require("./queryStatistics");
const { DAY_MS, dayText, localDay, oneLine, wholeOf } = require("./incidentText");
const { localStamp } = require("./zoneTime");

// A week and a day, so that a query that runs once a week is not new each time.
const KEPT_DAYS = 8;
const COMPARED_DAYS = 3;
// Atlas shows at most the last seven days of a query shape, and does not say whether its first-seen time depends on the range asked for.
const FIRST_SEEN_DAYS = 7;
const NAMESPACE_CHARS = 90;
const NEW = "query_shapes:new:";
const HEAVIER = "query_shapes:heavier:";
const TIMES_HEAVIER = 3;
// A heavier query is a warning only from a quarter of the listed work on.
const LARGE_SHARE_PERCENT = 25;
// The review is daily; an older one says nothing about what came before an alert now.
const REVIEW_FRESH_MS = 1.5 * DAY_MS;
const SHOWN = 5;
const LOOKUPS = 10;

const stateId = (config) => "shapes:" + config.groupId + ":" + config.clusterName;
const rowIn = (day, hash) => day.shapes.filter((row) => row.hash === hash)[0];
const idOf = (kind, row) => kind + row.hash.slice(0, 16).toLowerCase();
// That a query is new is news: once told it is over, whatever later reviews can read.
const isToldNews = (finding) => finding._id.indexOf(NEW) === 0 && Boolean(finding.lastToldAt) && finding.lastToldAt >= finding.firstSeen;
const enough = (row) => row.runs >= FEWEST_RUNS;

// slowQueryDetector.js median rounds, which a query of 1 or 2 ms cannot bear.
function middleOf(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const half = wholeOf(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
}

function rowOf(summary) {
  const runs = typeof summary.execCount === "number" ? summary.execCount : 0;
  const perRun = (total) => (runs > 0 && typeof total === "number" ? total / runs : null);
  return { hash: summary.queryShapeHash, namespace: summary.namespace, command: summary.command, runs, docsPerRun: perRun(summary.docsExamined), msPerRun: perRun(summary.totalWorkingMillis) };
}

// The days since the last change in how Atlas collects the statistics, today's way being the last.
function collectedAlike(earlier, today) {
  let from = earlier.length;
  while (from > 0 && earlier[from - 1].collected === today.collected) from--;
  return earlier.slice(from);
}

// The earlier days whose numbers mean the same as today's, or why there are too few of them.
async function comparableDays(reader, config, today, earlier) {
  const needed = (days, what) => days.length + " of the " + COMPARED_DAYS + " " + what + " are kept";
  if (today.collected === null) return { days: [], why: "Atlas did not say how it collected the statistics" };
  const alike = collectedAlike(earlier, today);
  if (alike.length < COMPARED_DAYS) {
    return { days: [], why: alike.length < earlier.length ? "Atlas changed how it collects the statistics, and " + needed(alike, "days needed since") : needed(alike, "days needed") };
  }
  const restarts = await restartsSince(reader, config, alike[0].at.getTime() - DAY_MS);
  if (restarts === null) return { days: [], why: "Atlas events could not be read, so a restart cannot be ruled out" };
  const restart = restarts[0] || null;
  const whole = alike.filter((day) => restart === null || day.at.getTime() - DAY_MS >= restart);
  if (whole.length < COMPARED_DAYS) return { days: [], why: "Atlas listed a server restart on " + dayText(restart, today.at.getTime(), config) + ", and " + needed(whole, "full days needed since") };
  return { days: whole, why: null };
}

// Who sent a query and when Atlas first saw it, each null when Atlas does not say.
async function lookUp(reader, config, at, hash) {
  const read = await reader.getQueryShapeDetails({ groupId: config.groupId, clusterName: config.clusterName, queryShapeHash: hash, since: at - FIRST_SEEN_DAYS * DAY_MS });
  const { firstSeen, lastSeen } = (read.ok && read.body) || {};
  const nameIn = (seen) => (typeof seen.applicationName === "string" && seen.applicationName !== "unknown" ? seen.applicationName : "");
  // Atlas sets both names to unknown for MongoDB's own queries; an application that gives no name still has a driver.
  const isInternal = (seen) => seen.applicationName === "unknown" && seen.driverName === "unknown";
  const hasDriver = (seen) => typeof seen.driverName === "string" && seen.driverName !== "" && seen.driverName !== "unknown";
  const told = [firstSeen, lastSeen].filter((seen) => seen && (nameIn(seen) !== "" || isInternal(seen) || hasDriver(seen)));
  return {
    own: told.length > 0 && told.every((seen) => isInternal(seen) || isOwnProgram(nameIn(seen))),
    app: told.map(nameIn).filter((name) => name !== "" && !isOwnProgram(name)).map((name) => oneLine(appOf(name)))[0] || null,
    firstSeen: firstSeen && typeof firstSeen.timestamp === "number" ? firstSeen.timestamp : null,
  };
}

// The costliest of the entries that hold up when Atlas is asked about each, and how many were not asked about.
async function confirmed(entries, ask, holds) {
  const found = [];
  let asked = 0;
  while (asked < entries.length && asked < LOOKUPS && found.length < SHOWN) {
    const entry = entries[asked];
    const seen = await ask(entry.row);
    if (!seen.own && holds(entry, seen)) found.push(Object.assign({ seen }, entry));
    asked++;
  }
  return { found, left: entries.length - asked };
}

// `lost` is how much of the number each run may have lost to rounding.
const rose = (now, before, noise, lost) => now - before >= noise && now >= TIMES_HEAVIER * (before + lost);
const docsRose = (now, before) => now !== null && before !== null && rose(now, before, DOCS_NOISE, 0);
const msRose = (now, before) => now !== null && before !== null && rose(now, before, MS_NOISE, 1);

// What a query shape does more of per run than its median on the earlier days it ran often enough, or null.
function riseOf(row, days) {
  const ran = days.map((day) => rowIn(day, row.hash)).filter((other) => other && enough(other));
  const usual = (field) => {
    const values = ran.map((other) => other[field]).filter((value) => value !== null);
    return values.length < COMPARED_DAYS ? null : middleOf(values);
  };
  const docs = usual("docsPerRun");
  const ms = usual("msPerRun");
  const rise = { docs: docsRose(row.docsPerRun, docs) ? { now: row.docsPerRun, before: docs } : null, ms: msRose(row.msPerRun, ms) ? { now: row.msPerRun, before: ms } : null, days: ran.length };
  return rise.docs || rise.ms ? rise : null;
}

// The same against the numbers an open finding began with: after some heavy days the median itself is heavy, and the query is no better.
function riseSince(row, finding) {
  const { docsPerRunBefore, workingMsPerRunBefore, comparedDays } = finding.evidence;
  const docs = docsRose(row.docsPerRun, docsPerRunBefore) ? { now: row.docsPerRun, before: docsPerRunBefore } : null;
  const ms = msRose(row.msPerRun, workingMsPerRunBefore) ? { now: row.msPerRun, before: workingMsPerRunBefore } : null;
  return docs || ms ? { docs, ms, days: comparedDays } : null;
}

// The open heavier findings of queries that ran enough today and are still heavy, with what each rose by since it began.
function stillHeavier(changes) {
  return changes.open
    .filter((finding) => finding.evidence.collected === changes.today.collected)
    .map((finding) => ({ finding, row: rowIn(changes.today, finding.evidence.queryShapeHash) }))
    .filter((entry) => entry.row && enough(entry.row))
    .map((entry) => ({ row: entry.row, rise: riseSince(entry.row, entry.finding), seen: { app: entry.finding.evidence.application } }))
    .filter((entry) => entry.rise);
}

// How new a query is, or null when an earlier day holds it. A day with too few runs to tell counts as its beginning, or a query deployed
// shortly before a review would never be found.
function beginningOf(row, changes) {
  const { earlier, days, at } = changes;
  let from = earlier.length;
  while (from > 0 && rowIn(earlier[from - 1], row.hash) && !enough(rowIn(earlier[from - 1], row.hash))) from--;
  const absent = days.filter((day) => !rowIn(day, row.hash)).length;
  // Every kept day counts here, the ones that cannot be compared too: a query that was there before a restart is not new.
  if (absent < COMPARED_DAYS || earlier.slice(0, from).some((day) => rowIn(day, row.hash))) return null;
  return { absent, begun: from < earlier.length, since: (from < earlier.length ? earlier[from].at.getTime() : at) - DAY_MS };
}

// The shapes the owner was already told of as new, however long ago.
async function toldAsNew(findings, rows) {
  const stored = await findings.find({ _id: { $in: rows.map((row) => idOf(NEW, row)) } }).toArray();
  return stored.filter(isToldNews).map((finding) => finding._id);
}

// What the daily review keeps of each query shape Atlas lists, and what is new or much heavier against the days before.
async function readShapeChanges(reader, config, at, answer, summaries, collections) {
  const stored = await collections.gateState.findOne({ _id: stateId(config) });
  const date = localDay(at, config);
  const oldest = localDay(at - KEPT_DAYS * DAY_MS, config);
  const earlier = (stored ? stored.days : []).filter((day) => day.date < date && day.date >= oldest);
  const today = { date, at: new Date(at), collected: collectedAs(answer), full: answer.summaries.length >= MAX_SUMMARIES, shapes: summaries.filter((summary) => typeof summary.queryShapeHash === "string").map(rowOf) };
  today.shapes.forEach((row) => {
    const before = earlier.map((day) => rowIn(day, row.hash)).filter(Boolean)[0];
    row.firstSeen = before ? before.firstSeen : today.at;
  });
  const { days, why } = await comparableDays(reader, config, today, earlier);
  const changes = { at, today, sampleRate: answer.queryStatsCollection && answer.queryStatsCollection.sampleRate, earlier, days, why, fresh: [], heavier: [], sustained: [], left: 0, totalMs: summaries.reduce((ms, summary) => ms + summary.totalWorkingMillis, 0) };
  if (why) return changes;
  const watched = today.shapes.filter((row) => enough(row) && inWatchedDatabase(config, row.namespace));
  const ask = (row) => lookUp(reader, config, at, row.hash);
  const full = days.some((day) => day.full);
  const beginnings = watched.map((row) => ({ row, beginning: beginningOf(row, changes) })).filter((entry) => entry.beginning);
  const told = await toldAsNew(collections.findings, beginnings.map((entry) => entry.row));
  // Atlas lists the costliest shapes, so absence from a full list proves nothing: then only Atlas's own time can say that a query is new.
  const isNew = (entry, seen) => (seen.firstSeen === null ? !full : seen.firstSeen >= entry.beginning.since);
  const fresh = await confirmed(beginnings.filter((entry) => told.indexOf(idOf(NEW, entry.row)) === -1), ask, isNew);
  fresh.found.filter(({ seen }) => seen.firstSeen !== null).forEach(({ row, seen }) => {
    row.firstSeen = new Date(seen.firstSeen);
  });
  const open = await collections.findings.find({ detector: "query_shapes", state: { $ne: "resolved" } }).toArray();
  changes.open = open.filter((finding) => finding._id.indexOf(HEAVIER) === 0);
  const still = stillHeavier(changes);
  const heavier = await confirmed(watched.map((row) => ({ row, rise: riseOf(row, days) })).filter((entry) => entry.rise), ask, () => true);
  const sinceItBegan = (entry) => still.filter((other) => other.row === entry.row)[0] || {};
  const found = heavier.found.map((entry) => Object.assign({}, entry, { rise: sinceItBegan(entry).rise || entry.rise }));
  return Object.assign(changes, { fresh: fresh.found, heavier: found, sustained: still, full, left: fresh.left + heavier.left });
}

const shareOf = (row, changes) => (changes.totalMs === 0 ? 0 : wholeOf((row.runs * row.msPerRun * 100) / changes.totalMs + 0.5));
// The id a slow query finding gives the same shape.
const labelOf = (row) => row.command + " shape " + row.hash.slice(0, 8).toLowerCase();

const namespaceOf = (row) => row.namespace.slice(0, NAMESPACE_CHARS);
const senderOf = (seen) => (seen.app ? " from " + seen.app : "");

const shareText = (share) => (share < 1 ? "under 1" : share) + "% of the working time Atlas lists for 24 h";

function evidenceOf(entry, share) {
  const { row, seen } = entry;
  return { namespace: row.namespace, command: row.command, queryShapeHash: row.hash, application: seen.app, recordedRuns: row.runs, docsPerRun: row.docsPerRun, workingMsPerRun: row.msPerRun, sharePercent: share };
}

function unsaid(seen) {
  const parts = [seen.app ? "" : "who sent it", seen.firstSeen === null ? "when it was first seen" : ""].filter(Boolean);
  return parts.length > 0 ? " Atlas did not say " + parts.join(" or ") + "." : "";
}

function freshCandidate(entry, changes, config) {
  const { row, seen, beginning } = entry;
  const share = shareOf(row, changes);
  const apart = beginning.begun ? ", apart from a start with fewer than " + FEWEST_RUNS + " recorded runs" : "";
  return {
    fingerprint: idOf(NEW, row),
    severity: "info",
    title:
      "New query on " + namespaceOf(row) + ": " + labelOf(row) + senderOf(seen) + (seen.firstSeen === null ? "" : ", first seen " + localStamp(seen.firstSeen, config)) + ", " + row.runs + " recorded runs, " +
      shareText(share) + ". It was " + (changes.full ? "not among the " + MAX_SUMMARIES + " costliest on the " : "on none of the ") + beginning.absent +
      " earlier days compared" + apart + ". It may be a deploy, or a job that runs rarely." + unsaid(seen),
    evidence: Object.assign(evidenceOf(entry, share), { firstSeen: seen.firstSeen === null ? null : new Date(seen.firstSeen).toISOString(), comparedDays: beginning.absent }),
  };
}

function risesText(rise) {
  return [rise.docs ? "examined " + plain(rise.docs.now) + " documents per run, " + plain(rise.docs.before) + " before" : "", rise.ms ? "took " + plain(rise.ms.now) + " ms of working time per run, " + plain(rise.ms.before) + " before" : ""].filter(Boolean).join(", and ");
}

function heavierCandidate(entry, changes, config) {
  const { row, seen, rise } = entry;
  const share = shareOf(row, changes);
  // Dividing by the sample rate estimates the true total (Atlas Administration API, QueryStatsCollectionSampledResponse).
  const workedMs = (row.runs * row.msPerRun) / (changes.sampleRate || 1);
  return {
    fingerprint: idOf(HEAVIER, row),
    severity: share >= LARGE_SHARE_PERCENT && workedMs >= config.slowQueryMinTotalMs ? "warn" : "info",
    title:
      "Heavier query on " + namespaceOf(row) + ": " + labelOf(row) + senderOf(seen) + " " + risesText(rise) + " (24 h to " + dayText(changes.at, changes.at, config) + ", against the median of " + rise.days + " earlier days). It was " + shareText(share) +
      ". A deploy, a lost index or more data can each look like this.",
    evidence: Object.assign(evidenceOf(entry, share), { docsPerRunBefore: rise.docs && rise.docs.before, workingMsPerRunBefore: rise.ms && rise.ms.before, comparedDays: rise.days, collected: changes.today.collected, inDigestsSince: row.firstSeen.toISOString() }),
  };
}

// Open findings of queries still as heavy take today's numbers, and are not resolved.
const changeSustain = (changes, config) => changes.sustained.map((entry) => heavierCandidate(entry, changes, config));

function changeCandidates(changes, config) {
  return changes.fresh.map((entry) => freshCandidate(entry, changes, config)).concat(changes.heavier.map((entry) => heavierCandidate(entry, changes, config)));
}

// Null keeps the finding open. `quiet` keeps the end of news out of the brief.
function changeResolution(finding, changes, at, config) {
  if (finding._id.indexOf(NEW) === 0) return isToldNews(finding) ? { observed: "a known query", quiet: true } : null;
  if (!changes || changes.why) return null;
  const hash = finding.evidence.queryShapeHash;
  const ran = (day) => Boolean(rowIn(day, hash)) && enough(rowIn(day, hash));
  const now = rowIn(changes.today, hash);
  const numbers = ran(changes.today) ? " (now " + (now.docsPerRun === null ? "" : plain(now.docsPerRun) + " documents and ") + plain(now.msPerRun) + " ms per run)" : "";
  if (finding.evidence.collected !== changes.today.collected) return { observed: "closed without a verdict, because Atlas changed how it collects the statistics" + numbers, subjectGone: true };
  if (ran(changes.today)) return { observed: "no longer three times heavier than before it was found" + numbers };
  // A pause of a few days, a weekend for one, is no recovery.
  const oldest = changes.days[0].at.getTime();
  if (changes.days.some(ran) || at - oldest < (KEPT_DAYS - 1) * DAY_MS) return null;
  return { observed: "Atlas has listed fewer than " + FEWEST_RUNS + " recorded runs a day of it since " + dayText(oldest, at, config) };
}

function changeLine(changes) {
  if (changes.why) return "Cannot compare queries with earlier days: " + changes.why + ".";
  const fresh = changes.fresh.length;
  const heavier = changes.heavier.length;
  const counts = fresh + heavier === 0 ? "no new query found and none much heavier" : fresh + (fresh === 1 ? " new query, " : " new queries, ") + heavier + " much heavier";
  return "Against " + changes.days.length + " earlier days: " + counts + (changes.left > 0 ? ", " + changes.left + " more not looked at one by one" : "") + "." + (fresh + heavier > 0 ? " See the findings." : "");
}

// What an alert's run is told of the review, the costliest query first. Only Atlas's own time dates a new query; the rest is dated by the review that found it.
function foundOf(changes) {
  const fresh = changes.fresh.map(({ row, seen }) => {
    const what = labelOf(row) + " on " + namespaceOf(row) + senderOf(seen);
    return { row, at: new Date(seen.firstSeen === null ? changes.at : seen.firstSeen), text: (seen.firstSeen === null ? "daily review found a new query: " : "new query first seen: ") + what };
  });
  const heavier = changes.heavier.map(({ row, rise }) => ({ row, at: new Date(changes.at), text: "daily review found a heavier query: " + labelOf(row) + " on " + namespaceOf(row) + " " + risesText(rise) }));
  return fresh.concat(heavier).sort((a, b) => b.row.runs * b.row.msPerRun - a.row.runs * a.row.msPerRun).map(({ at, text }) => ({ at, text }));
}

async function keepShapes(collections, changes, config) {
  if (!changes) return;
  const days = changes.earlier.concat(changes.today).slice(-KEPT_DAYS);
  await collections.gateState.updateOne({ _id: stateId(config) }, { $set: { days, last: { at: new Date(changes.at), why: changes.why, found: foundOf(changes) } } }, { upsert: true });
}

// The latest review's new and heavier queries, when it was, and why it compared nothing; null where no review has kept any query.
async function readFound(collections, config, at) {
  const stored = await collections.gateState.findOne({ _id: stateId(config) });
  if (!stored) return null;
  const { at: reviewedAt, why, found } = stored.last;
  return { reviewedAt: reviewedAt.getTime(), why, found: at - reviewedAt.getTime() > REVIEW_FRESH_MS ? [] : found };
}

module.exports = { readShapeChanges, changeCandidates, changeSustain, changeResolution, changeLine, keepShapes, readFound, isToldNews };
