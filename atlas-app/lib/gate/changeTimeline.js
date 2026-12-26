"use strict";

const { isArray, within } = require("./gateShared");
const { readFound } = require("./shapeDigest");
const { DAY_MS, LINES, LINE_CHARS, oneLine, cardText, cut, nodeLabel, dayText, clockText, localDay, spanText, wholeOf } = require("./incidentText");

const HOUR_MS = 3600000;
const WINDOW_HOURS = 6;
const WINDOW_MS = WINDOW_HOURS * HOUR_MS;
const PAGE_SIZE = 500;
const QUERY_LINES = 4;
const CARDS_READ = 100;
// Atlas gets half of the time a run gives its extra reads, so that what the store holds is told when Atlas does not answer.
const EVENTS_MS = 10000;
// How far back the owner's changes to a finding's own collection, or to the whole cluster, are told.
const OWN_DAYS = 7;
const OWN_MS = OWN_DAYS * DAY_MS;

// Changes someone or something made to the cluster, by the Admin API's eventTypeName. They are context for a run and never findings:
// gateConfig.eventSeverities alone decides what is told.
const CHANGES = {
  PRIMARY_ELECTED: "primary election",
  CLUSTER_INSTANCE_RESTARTED: "node restarted",
  CLUSTER_UPDATE_SUBMITTED: "cluster configuration change submitted",
  CLUSTER_UPDATE_STARTED: "cluster configuration change started",
  CLUSTER_UPDATE_COMPLETED: "cluster configuration change completed",
  CLUSTER_MONGODB_VERSION_UPDATED: "MongoDB version updated",
  CLUSTER_PROCESS_ARGS_UPDATE_SUBMITTED: "advanced configuration change submitted",
  CLUSTER_OPLOG_RESIZED: "oplog resized",
  COMPUTE_AUTO_SCALE_INITIATED_BASE: "automatic tier change started",
  DISK_AUTO_SCALE_INITIATED: "automatic disk growth started",
  MAINTENANCE_STARTED: "Atlas maintenance started",
  INDEX_FAILED_INDEX_BUILD: "index build failed",
  MONGODB_USER_ADDED: "database user added",
  MONGODB_USER_UPDATED: "database user changed",
  MONGODB_USER_DELETED: "database user deleted",
};

// The changes that came before an opening, each with the first one that `counts` it.
function beforeOpening(changes, openings, counts) {
  return changes.map((change) => ({ change, opening: openings.filter((opening) => opening.at > change.at && counts(opening, change))[0] })).filter((entry) => entry.opening);
}

const inTime = (a, b) => a.change.at - b.change.at;

function lineOf(change, opening, several, at, config) {
  const day = localDay(change.at, config) === localDay(opening.at, config) ? "" : dayText(change.at, at, config) + " ";
  const before = opening.at - change.at;
  const span = before >= 2 * DAY_MS ? wholeOf(before / DAY_MS) + " days" : spanText(before);
  return cut(day + clockText(change.at, config) + " " + change.text + " (" + span + " before " + (several ? opening.name : opening.short) + ").", LINE_CHARS);
}

function eventChanges(events, config) {
  return events
    .filter((event) => event && CHANGES.hasOwnProperty(event.eventTypeName) && (!event.clusterName || event.clusterName === config.clusterName))
    .map((event) => ({
      at: Date.parse(event.created),
      text: CHANGES[event.eventTypeName] + (event.hostname ? " on " + oneLine(nodeLabel(event.hostname)) : "") + (event.clusterName ? "" : ", Atlas names no cluster for it"),
    }))
    .filter((change) => !isNaN(change.at));
}

// Whether a card is about the collection of a finding (null for one of the whole cluster), its database or the cluster.
function concerns(card, namespace) {
  const { database, collection } = card.arguments || {};
  if (!database) return true;
  if (!collection) return namespace === null || namespace.indexOf(database + ".") === 0;
  return namespace === database + "." + collection;
}

const isAbout = (opening) => opening.namespace !== undefined;

// What the owner approved on the chat page and MongoDBot sent to run, by the time of the approval: one that still runs or whose end is not known may have
// begun to change the cluster.
async function ownChanges(writeApprovals, openings) {
  const since = openings.map((opening) => opening.at - (isAbout(opening) ? OWN_MS : opening.windowMs)).sort((a, b) => a - b)[0];
  const until = openings[openings.length - 1].at;
  const cards = await writeApprovals.find({ status: { $in: ["executing", "executed", "unconfirmed"] }, approvedAt: { $gt: new Date(since), $lt: new Date(until) } }).sort({ approvedAt: -1 }).limit(CARDS_READ).toArray();
  return cards.map((card) => ({ card, at: card.approvedAt.getTime(), text: "you approved " + cardText(card) }));
}

function countsOwn(opening, { card, at }) {
  const before = opening.at - at;
  return (opening.anyCard && before <= opening.windowMs) || (isAbout(opening) && before <= OWN_MS && concerns(card, opening.namespace));
}

// What the owner declined in the same days. Nothing changed then, so it is a record of earlier times and not one of the changes.
async function declinedLines(writeApprovals, namespaces, at, config) {
  const cards = await writeApprovals.find({ status: "rejected", decidedAt: { $gt: new Date(at - OWN_MS) } }).sort({ decidedAt: -1 }).limit(CARDS_READ).toArray();
  return cards
    .filter((card) => namespaces.some((namespace) => concerns(card, namespace)))
    .map((card) => cut("On " + dayText(card.decidedAt.getTime(), at, config) + " the owner declined " + cardText(card) + ".", LINE_CHARS));
}

// The daily review's new and heavier queries. They are looked for once a day, so the six hours of the other changes do not hold for them.
async function queryChanges(deps, config, openings, at) {
  const read = openings.length > 0 ? await readFound(deps.collections, config, at) : null;
  if (!read) return { entries: [], more: 0, unread: null };
  const entries = beforeOpening(read.found.map((found) => ({ at: found.at.getTime(), text: oneLine(found.text) })), openings, () => true);
  const after = openings.some((opening) => opening.at > read.reviewedAt);
  const unread = read.why ? ": not compared (" + read.why + ")." : after ? " since " + dayText(read.reviewedAt, at, config) + " " + clockText(read.reviewedAt, config) + ": not compared before the next daily review." : null;
  return { entries: entries.slice(0, QUERY_LINES).sort(inTime), more: entries.length - QUERY_LINES, unread: unread && "New or heavier queries" + unread };
}

async function readEvents(deps, config, openings) {
  const since = openings.map((opening) => opening.at - opening.windowMs).sort((a, b) => a - b)[0];
  const read = await within(deps.clock, EVENTS_MS, () =>
    deps.reader.listEvents({ groupId: config.groupId, eventType: Object.keys(CHANGES), minDate: new Date(since).toISOString(), pageNum: 1, itemsPerPage: PAGE_SIZE, includeCount: false })
  ).catch((failure) => failure);
  if (!read.ok) return { events: [], failure: read };
  const events = read.body && read.body.results;
  return isArray(events) ? { events, partial: events.length >= PAGE_SIZE } : { events: [], failure: { kind: "bad_response" } };
}

// With more than there is room for, the owner's own changes stay before Atlas's events, and the latest of each before the earlier.
function shownOf(listed, room) {
  if (listed.length <= room) return listed;
  const own = listed.filter((entry) => entry.change.card);
  const others = listed.filter((entry) => !entry.change.card);
  const kept = others.concat(own).slice(1 - room);
  return listed.filter((entry) => kept.indexOf(entry) !== -1);
}

// Each opening of the run is { at, short, name } with: windowMs, how long before it Atlas's events count, 0 for none; anyCard, whether every approval in that
// time counts; queries, whether new and heavier queries do; namespace, for a finding, the collection it is about or null.
// Only what came before one of them is listed: a later change cannot have led to it, and being earlier is all a line says.
async function readChanges(deps, config, openings, at) {
  if (openings.length === 0) return { lines: [] };
  const inOrder = openings.slice().sort((a, b) => a.at - b.at);
  const dated = inOrder.filter((opening) => opening.windowMs > 0);
  const [own, atlas, queries] = await Promise.all([
    ownChanges(deps.collections.writeApprovals, inOrder),
    dated.length > 0 && deps.reader ? readEvents(deps, config, dated) : { events: [] },
    queryChanges(deps, config, inOrder.filter((opening) => opening.queries), at),
  ]);
  const listed = beforeOpening(eventChanges(atlas.events, config), dated, (opening, change) => opening.at - change.at <= opening.windowMs)
    .concat(beforeOpening(own, inOrder, countsOwn))
    .sort(inTime);
  const toLines = (entries) => entries.map((entry) => lineOf(entry.change, entry.opening, openings.length > 1, at, config));
  const queryLines = toLines(queries.entries).concat(queries.more > 0 ? "And " + queries.more + " more new or heavier queries, not listed here." : []);
  const shown = shownOf(listed, LINES - queryLines.length);
  const left = listed.length - shown.length;
  const more = left === 0 ? [] : "And " + left + (openings.some(isAbout) ? " more before it" : " earlier in the " + WINDOW_HOURS + " hours before") + ", not listed here.";
  return { lines: queryLines.concat(more, toLines(shown)), queriesUnread: queries.unread, failure: atlas.failure, partial: atlas.partial, dated: dated.length > 0 };
}

module.exports = { readChanges, declinedLines, WINDOW_MS };
