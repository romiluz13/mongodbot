"use strict";

const { namespaceOf } = require("./gateShared");
const { localDate } = require("./zoneTime");
const { shortTitle } = require("./learnedPing");
const { LINE_CHARS, DAY_MS, oneLine, masked, cardText, cut, nodeLabel, dayText, wholeOf } = require("./incidentText");

const EPISODES_KEPT = 20;
const IDS_KEPT = 20;
const TRIES = 3;
const CARDS_READ = 100;
const CAUSE_CHARS = 140;
const SUBJECT_CHARS = 90;
const INDEX_TOOLS = ["create-index", "drop-index"];
const DAY_MINUTES = 1440;
const SAME_TIME_MINUTES = 60;
const SAME_TIME_EPISODES = 3;

// The same trouble is the same alert type, metric and node, or the same finding: never one that only looks alike.
function alertKey(alert) {
  const where = alert.hostnameAndPort || alert.replicaSetName || alert.clusterName || "project";
  return ["alert", alert.eventTypeName, alert.metricName || "-", where].join(":");
}

function findingKey(id) {
  return "finding:" + id;
}

function alertSubject(alert) {
  const where = alert.hostnameAndPort ? nodeLabel(alert.hostnameAndPort) : alert.replicaSetName || alert.clusterName || "the project";
  return cut(oneLine((alert.metricName || alert.eventTypeName || "An alert") + " on " + where), SUBJECT_CHARS);
}

function findingSubject(finding) {
  return cut(oneLine(shortTitle(finding.title)), SUBJECT_CHARS);
}

function timeOf(value) {
  return value instanceof Date ? value.getTime() : null;
}

function parsedOr(text, fallback) {
  const parsed = Date.parse(text);
  return isNaN(parsed) ? fallback : parsed;
}

// The gate and the delivery of a run's result can write the same incident at once, so a write counts only on the version it read.
async function editIncident(incidents, key, source, edit) {
  for (let i = 0; i < TRIES; i++) {
    const stored = await incidents.findOne({ _id: key });
    const next = edit(stored || { source, open: false, first: null, total: 0, episodes: [], cause: null, rev: 0 });
    const fields = { source, open: next.open, first: next.first, total: next.total, episodes: next.episodes.slice(-EPISODES_KEPT), cause: next.cause, rev: next.rev + 1 };
    const wrote = stored
      ? await incidents.updateOne({ _id: key, rev: stored.rev }, { $set: fields })
      : await incidents.updateOne({ _id: key }, { $setOnInsert: fields }, { upsert: true });
    if (stored ? wrote.matchedCount === 1 : wrote.upsertedId) return;
  }
  throw new Error("the incident memory of " + key + " kept changing");
}

function lastOf(doc) {
  return doc.episodes[doc.episodes.length - 1] || null;
}

function closed(doc, at) {
  const last = lastOf(doc);
  if (!last || last.closedAt) return Object.assign({}, doc, { open: false });
  return Object.assign({}, doc, { open: false, episodes: doc.episodes.slice(0, -1).concat(Object.assign({}, last, { closedAt: new Date(at) })) });
}

function withEpisode(doc, episode) {
  const opened = timeOf(episode.openedAt);
  return Object.assign({}, doc, {
    open: episode.closedAt === null,
    first: doc.first && timeOf(doc.first) < opened ? doc.first : episode.openedAt,
    total: doc.total + 1,
    episodes: doc.episodes.concat(episode),
  });
}

// An alert that joins one still open is the same episode; one that opens after it cleared is the next.
function openedAlerts(doc, alerts, at) {
  const ids = alerts.map((alert) => alert.id);
  const last = lastOf(doc);
  if (last && ids.some((id) => last.ids.indexOf(id) !== -1)) {
    const joined = last.ids.concat(ids.filter((id) => last.ids.indexOf(id) === -1)).slice(-IDS_KEPT);
    return Object.assign({}, doc, { open: true, episodes: doc.episodes.slice(0, -1).concat(Object.assign({}, last, { ids: joined, closedAt: null })) });
  }
  const openedAt = alerts.map((alert) => parsedOr(alert.created, at)).sort((a, b) => a - b)[0];
  return withEpisode(closed(doc, at), { openedAt: new Date(openedAt), closedAt: null, ids });
}

// Every complete read of the open alerts lands here, also the ones held in quiet hours and those no run is started for.
async function recordAlerts(incidents, openAlerts, at) {
  const byKey = {};
  openAlerts.forEach((alert) => {
    const key = alertKey(alert);
    byKey[key] = (byKey[key] || []).concat(alert);
  });
  const tracked = {};
  (await incidents.find({ source: "alert", open: true }).toArray()).forEach((doc) => {
    tracked[doc._id] = doc;
  });
  for (const key of Object.keys(byKey)) {
    const last = tracked[key] && lastOf(tracked[key]);
    if (last && byKey[key].every((alert) => last.ids.indexOf(alert.id) !== -1)) continue;
    await editIncident(incidents, key, "alert", (doc) => openedAlerts(doc, byKey[key], at));
  }
  for (const key of Object.keys(tracked)) {
    if (!byKey[key]) await editIncident(incidents, key, "alert", (doc) => closed(doc, at));
  }
}

// Reopening a finding erases when it last opened and closed, so the episode is kept here first.
async function recordPastEpisode(incidents, finding) {
  const episode = { openedAt: finding.firstSeen, closedAt: finding.resolvedAt, ids: [] };
  await editIncident(incidents, findingKey(finding._id), "finding", (doc) => {
    const last = lastOf(doc);
    // The reopening it was written for can have failed, and come again.
    return last && timeOf(last.openedAt) === timeOf(episode.openedAt) ? doc : withEpisode(doc, episode);
  });
}

// What a run marked as inferred is kept whole and as inferred: which of it is the cause, if any, its answer does not say. Without an inference
// only what it said first is kept.
function causeIn(result) {
  const claims = result.claims.filter((item) => item.label === "INFERRED").map((item, i, all) => (i < all.length - 1 ? sentence(item.text) : item.text));
  const first = /^[\s\S]*?[.!?](?=\s|$)/.exec(result.summary);
  return { text: cut(masked(claims.length > 0 ? claims.join(" ") : first ? first[0] : result.summary), CAUSE_CHARS), inferred: claims.length > 0 };
}

const sentence = (text) => (/[.!?]\s*$/.test(text) ? text : text + ".");

// What a settled run is about: every alert it was given, or its finding when it was given only one, because its answer does not say which finding a claim is of.
function subjectsOf(row) {
  const payload = row.payload || {};
  if (payload.kind === "alert_delta") return payload.alerts.map(alertKey).filter((key, i, all) => all.indexOf(key) === i);
  return payload.kind === "findings_delta" && payload.findings.length === 1 ? [findingKey(payload.findings[0].id)] : [];
}

// Called with each result that settled a work row, so the next time the same trouble opens its run starts from this one's answer.
async function rememberResult(incidents, row, result, at) {
  if (row.test || result.kind !== "finding") return;
  const keys = subjectsOf(row);
  const cause = Object.assign(causeIn(result), { at: new Date(at), workId: row._id, shared: keys.length });
  for (const key of keys) await editIncident(incidents, key, key.slice(0, key.indexOf(":")), (doc) => Object.assign({}, doc, { cause }));
}

function ordinal(n) {
  const tens = n % 100;
  const suffix = tens > 10 && tens < 14 ? "th" : { 1: "st", 2: "nd", 3: "rd" }[n % 10] || "th";
  return n + suffix;
}

function hhmm(minute) {
  const hours = wholeOf(minute / 60);
  const minutes = minute % 60;
  return (hours < 10 ? "0" : "") + hours + ":" + (minutes < 10 ? "0" : "") + minutes;
}

// The shortest stretch of the day that holds every opening, or null when they are few or spread over more than an hour.
function sameTime(episodes, config) {
  if (episodes.length < SAME_TIME_EPISODES) return null;
  const minutes = episodes
    .map((episode) => localDate(episode.openedAt, config))
    .map((local) => local.getUTCHours() * 60 + local.getUTCMinutes())
    .sort((a, b) => a - b);
  let gap = -1;
  let start = 0;
  minutes.forEach((minute, i) => {
    const before = i === 0 ? minutes[minutes.length - 1] - DAY_MINUTES : minutes[i - 1];
    if (minute - before > gap) {
      gap = minute - before;
      start = i;
    }
  });
  if (DAY_MINUTES - gap > SAME_TIME_MINUTES) return null;
  const from = hhmm(minutes[start]);
  const to = hhmm(minutes[(start + minutes.length - 1) % minutes.length]);
  return from === to ? "at " + from : from + " to " + to;
}

function recurrenceText(memory, at, config) {
  if (memory.total < 2) return null;
  const time = memory.timed ? sameTime(memory.episodes, config) : null;
  const which = memory.episodes.length < memory.total ? "the last " + memory.episodes.length + " opened " : "always opened ";
  return (memory.atLeast ? "at least the " : "") + ordinal(memory.total) + " time since " + dayText(memory.first, at, config) + (time ? ", " + which + time : "") + ".";
}

function causeText(cause, at, config) {
  if (!cause) return null;
  const run = "The run of " + dayText(timeOf(cause.at), at, config) + (cause.shared > 1 ? ", on " + cause.shared + " alerts," : "");
  return run + (cause.inferred ? " inferred: " : " said: ") + sentence(cause.text);
}

// One line when it fits, else one per part, each naming what it is about.
function linesOf(subject, parts) {
  const lines = [];
  parts.filter(Boolean).forEach((part) => {
    const last = lines.length - 1;
    if (last >= 0 && lines[last].length + 1 + part.length <= LINE_CHARS) lines[last] += " " + part;
    else lines.push(cut(subject + ": " + part, LINE_CHARS));
  });
  return lines;
}

// Atlas's closed alerts of the same key that this memory did not see, such as those from before it began or between two checks.
function unseen(doc, closedAlerts, key) {
  const ids = doc.episodes.reduce((all, episode) => all.concat(episode.ids), []);
  const oldestKept = doc.episodes.length > 0 ? timeOf(doc.episodes[0].openedAt) : null;
  return closedAlerts
    .filter((alert) => alert.status === "CLOSED" && alertKey(alert) === key && ids.indexOf(alert.id) === -1)
    .map((alert) => ({ openedAt: Date.parse(alert.created), closedAt: Date.parse(alert.resolved) }))
    .filter((episode) => !isNaN(episode.openedAt) && !isNaN(episode.closedAt))
    // The kept episodes are not all there were: what lies between the first and the oldest kept is already counted.
    .filter((episode) => oldestKept === null || episode.openedAt < timeOf(doc.first) || episode.openedAt >= oldestKept);
}

// Two alerts of one key that overlap, such as a warning and a critical one, are one episode.
function mergedEpisodes(episodes) {
  const out = [];
  episodes
    .slice()
    .sort((a, b) => a.openedAt - b.openedAt)
    .forEach((episode) => {
      const last = out[out.length - 1];
      if (last && (last.closedAt === null || episode.openedAt <= last.closedAt)) {
        if (episode.closedAt === null || (last.closedAt !== null && episode.closedAt > last.closedAt)) last.closedAt = episode.closedAt;
      } else out.push(Object.assign({}, episode));
    });
  return out;
}

// When Atlas closed every alert of an episode, or null when it did not list them all. A check sees an end only at the next check.
function endedAt(episode, closedAlerts) {
  const ends = closedAlerts.filter((alert) => episode.ids.indexOf(alert.id) !== -1).map((alert) => Date.parse(alert.resolved)).filter((end) => !isNaN(end));
  return episode.ids.length > 0 && ends.length === episode.ids.length ? ends.sort((a, b) => b - a)[0] : null;
}

function mergedMemory(doc, key, past) {
  const own = doc.episodes.map((episode) => ({ openedAt: timeOf(episode.openedAt), closedAt: episode.closedAt && (endedAt(episode, past.alerts) || timeOf(episode.closedAt)) }));
  const episodes = mergedEpisodes(own.concat(unseen(doc, past.alerts, key)));
  const first = [timeOf(doc.first), episodes[0].openedAt].sort((a, b) => a - b)[0];
  return { timed: true, episodes, total: doc.total - own.length + episodes.length, first, atLeast: past.more };
}

function indexCards(writeApprovals) {
  return writeApprovals.find({ status: "executed", tool: { $in: INDEX_TOOLS } }).sort({ approvedAt: -1 }).limit(CARDS_READ).toArray();
}

// The newest index change the owner approved between the last opening and this one. That it helped is not known, only how long it was.
function indexText(cards, lastOpening, opening, at, config) {
  const card = cards.filter((item) => item.approvedAt && item.approvedAt.getTime() >= lastOpening && item.approvedAt.getTime() < opening)[0];
  if (!card) return null;
  const days = wholeOf((opening - card.approvedAt.getTime()) / DAY_MS);
  const before = days === 0 ? "less than a day" : days === 1 ? "1 day" : days + " days";
  return "Index change approved since the last opening: " + cardText(card) + " on " + dayText(card.approvedAt.getTime(), at, config) + ", " + before + " before this one.";
}

// What the gate recorded, apart from what a run wrote: `said` is a model's words, and nothing else may be read as a record.
function historyLines(subject, recurrence, index, cause) {
  return { history: linesOf(subject, [recurrence, index]), said: linesOf(subject, [cause]) };
}

const joined = (parts) => ({ history: parts.reduce((all, part) => all.concat(part.history), []), said: parts.reduce((all, part) => all.concat(part.said), []) });

// past: { alerts, more } - the closed alerts Atlas listed, and whether it may hold more.
async function alertHistory(collections, alerts, past, config, at) {
  const parts = [];
  const told = {};
  const cards = await indexCards(collections.writeApprovals);
  for (const alert of alerts) {
    const key = alertKey(alert);
    if (told[key]) continue;
    told[key] = true;
    const doc = await collections.incidents.findOne({ _id: key });
    if (!doc || doc.episodes.length === 0) continue;
    const memory = mergedMemory(doc, key, past);
    const [last, current] = memory.episodes.slice(-2);
    const index = current ? indexText(cards, last.openedAt, current.openedAt, at, config) : null;
    parts.push(historyLines(alertSubject(alert), recurrenceText(memory, at, config), index, causeText(doc.cause, at, config)));
  }
  return joined(parts);
}

function ofNamespace(cards, namespace) {
  return cards.filter((card) => card.arguments.database + "." + card.arguments.collection === namespace);
}

async function findingHistory(collections, findings, config, at) {
  const parts = [];
  const cards = await indexCards(collections.writeApprovals);
  for (const finding of findings) {
    const doc = await collections.incidents.findOne({ _id: findingKey(finding._id) });
    if (!doc) continue;
    // A finding opens at a check, not when the trouble began, so its times of day are the schedule's own and are not told.
    const memory = { timed: false, episodes: doc.episodes, total: doc.total + 1, first: timeOf(doc.first), atLeast: false };
    const last = lastOf(doc);
    const index = last ? indexText(ofNamespace(cards, namespaceOf(finding)), timeOf(last.openedAt), timeOf(finding.firstSeen), at, config) : null;
    parts.push(historyLines(findingSubject(finding), recurrenceText(memory, at, config), index, causeText(doc.cause, at, config)));
  }
  return joined(parts);
}

module.exports = { alertSubject, findingSubject, recordAlerts, alertHistory, recordPastEpisode, findingHistory, rememberResult };
