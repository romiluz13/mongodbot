"use strict";

const { STATE_DETECTORS, isArray, namespaceOf, within } = require("./gateShared");
const { DAY_MS, LINES, nodeLabel, oneLine } = require("./incidentText");
const { recordAlerts, alertHistory, alertSubject, findingHistory, findingSubject, recordPastEpisode } = require("./incidentMemory");
const { readBaseline, alertReadings, findingReadings } = require("./baseline");
const { WINDOW_MS, readChanges, declinedLines } = require("./changeTimeline");
const { runLines } = require("./workload");

const PAGE_SIZE = 500;
// All the extra reads of a run together: the run starts when this is over, with whatever they brought.
const READ_MS = 20000;

const REASONS = {
  rate_limited: "Atlas is limiting requests",
  auth: "Atlas refused the credentials",
  forbidden: "Atlas refused access",
  network: "Atlas could not be reached",
  timeout: "no answer in time",
};

const reasonOf = (read) => REASONS[read.kind] || (read.status ? "Atlas answered HTTP " + read.status : "the answer could not be used");
const unread = (what, read) => what + ": not read (" + reasonOf(read) + ").";

// A part that fails or is late is named as unread; it never fails or holds the run it is for.
function bounded(clock, what, read) {
  return within(clock, READ_MS, read).catch((err) => ({ lines: [], unread: [unread(what, err)] }));
}

function capped(all) {
  const lines = all.map(oneLine).filter((line, i, every) => every.indexOf(line) === i);
  return lines.length > LINES ? lines.slice(0, LINES - 1).concat("And " + (lines.length - LINES + 1) + " more, not listed here.") : lines;
}

async function readPastAlerts(deps, config) {
  const page = await deps.reader.listAlerts({ groupId: config.groupId, status: "CLOSED", pageNum: 1, itemsPerPage: PAGE_SIZE, includeCount: false });
  if (!page.ok) return { alerts: [], more: false, failure: page };
  const results = page.body && page.body.results;
  if (!isArray(results)) return { alerts: [], more: false, failure: { kind: "bad_response" } };
  return { alerts: results, more: results.length >= PAGE_SIZE };
}

// Atlas's list only adds to what the store holds, so it gets half the time and the store is read either way.
async function historyOfAlerts(deps, config, alerts, at) {
  const past = await within(deps.clock, READ_MS / 2, () => readPastAlerts(deps, config)).catch((failure) => ({ alerts: [], more: false, failure }));
  const { history, said } = await alertHistory(deps.collections, alerts, past, config, at);
  return { lines: history, said, unread: past.failure ? [unread("Atlas's closed alerts", past.failure)] : [] };
}

async function baselineOf(deps, config, readings) {
  const read = await readBaseline(deps, config, readings);
  const left = read.leftOut > 0 ? ["Same-hour baseline: not read for " + read.leftOut + " more node" + (read.leftOut === 1 ? "." : "s.")] : [];
  return { lines: read.lines, unread: read.failures.map((failure) => unread("Same-hour baseline", failure)).concat(left) };
}

const OFFLINE = "not read (the morning brief does not read Atlas).";

function unreadEvents(deps, openings, read) {
  if (openings.length === 0) return [];
  if (!read.dated) return ["Atlas events: not looked up, because no finding here has a time it began."];
  if (!deps.reader) return ["Atlas events: " + OFFLINE];
  if (read.failure) return [unread("Atlas events", read.failure)];
  return read.partial ? ["Atlas events: only the first " + PAGE_SIZE + " were read, so a change can be missing."] : [];
}

async function changesOf(deps, config, openings, at) {
  const read = await readChanges(deps, config, openings, at);
  return { lines: read.lines, unread: unreadEvents(deps, openings, read).concat(read.queriesUnread || []) };
}

function alertOpenings(alerts) {
  return alerts.map((alert) => ({ at: Date.parse(alert.created), short: "the alert opened", name: alertSubject(alert) + " opened", windowMs: WINDOW_MS, anyCard: true, queries: true })).filter((opening) => !isNaN(opening.at));
}

// The parts of payload.incident together, each a function that reads { lines, unread }.
async function assemble(deps, at, parts) {
  const [baseline, changes, history] = await Promise.all([
    bounded(deps.clock, "Same-hour baseline", parts.baseline),
    bounded(deps.clock, "Atlas events", parts.changes),
    bounded(deps.clock, "Earlier times", parts.history),
  ]);
  return {
    readAt: new Date(at).toISOString(),
    baseline: capped(baseline.lines),
    changes: capped(changes.lines),
    history: capped(history.lines),
    said: capped(history.said || []),
    unread: capped(baseline.unread.concat(changes.unread, history.unread)),
  };
}

// Added only where the owner wrote a card, so that a run without one is told nothing of it.
async function withWorkload(config, incident, readLines) {
  const read = await incident;
  return config.workload ? Object.assign(read, { workload: capped(readLines()) }) : read;
}

// What the gate knows about the alerts a run is for, as finished lines.
function alertIncident(deps, config, alerts, at) {
  const incident = assemble(deps, at, {
    baseline: () => baselineOf(deps, config, alertReadings(alerts)),
    changes: () => changesOf(deps, config, alertOpenings(alerts), at),
    history: () => historyOfAlerts(deps, config, alerts, at),
  });
  return withWorkload(config, incident, () => runLines(config, alertOpenings(alerts).map(({ at: opened, name }) => ({ at: opened, was: name })), []));
}

// A node was already gone at its last ping, so what came after that ping can be what its silence led to.
function findingOpening(finding) {
  const ping = finding.detector === "hosts" ? Date.parse(finding.evidence.lastPing) : NaN;
  if (!isNaN(ping)) return { at: ping, short: "the node's last sign of life", name: "the last sign of life of " + nodeLabel(finding.evidence.node) };
  return { at: finding.firstSeen.getTime(), short: "the check that found it", name: "the check that found " + findingSubject(finding) };
}

const isState = (finding) => STATE_DETECTORS.indexOf(finding.detector) !== -1;
const findingOpenings = (findings) => findings.filter(isState).map(findingOpening);

// The daily review compares a query with the day before, so what led to a slow or heavier one lies in the time since the review before it.
const QUERY_DETECTORS = ["slow_query", "query_shapes"];
const LONGEST_MS = 7 * DAY_MS;

async function sinceLastReview(collections, at) {
  const ticks = collections.advisorTicks ? await collections.advisorTicks.find({ at: { $lt: new Date(at) } }).sort({ at: -1 }).limit(10).toArray() : [];
  const last = ticks.filter((tick) => ["error", "config_error", "unknown"].indexOf(tick.cause) === -1)[0];
  const span = last ? at - last.at.getTime() : DAY_MS;
  return span < LONGEST_MS ? span : LONGEST_MS;
}

async function changeOpening(collections, finding) {
  const opening = Object.assign(findingOpening(finding), { namespace: namespaceOf(finding), windowMs: 0 });
  if (isState(finding)) return Object.assign(opening, { windowMs: WINDOW_MS, anyCard: true, queries: true });
  if (QUERY_DETECTORS.indexOf(finding.detector) === -1) return opening;
  return Object.assign(opening, { windowMs: await sinceLastReview(collections, opening.at), queries: finding.detector === "slow_query" });
}

const notRead = (what, why) => ({ lines: [], unread: [what + ": " + why] });

function baselineOfFindings(deps, config, findings) {
  const readings = findingReadings(findings);
  return readings.length > 0 && !deps.reader ? notRead("Same-hour baseline", OFFLINE) : baselineOf(deps, config, readings);
}

async function changesOfFindings(deps, config, findings, at) {
  return changesOf(deps, config, await Promise.all(findings.map((finding) => changeOpening(deps.collections, finding))), at);
}

async function historyOfFindings(deps, config, findings, at) {
  const { history, said } = await findingHistory(deps.collections, findings, config, at);
  return { lines: history.concat(await declinedLines(deps.collections.writeApprovals, findings.map(namespaceOf), at, config)), said, unread: [] };
}

// The same for findings. The morning brief has no reader: it reads the store, never Atlas.
function findingIncident(deps, config, findings, at) {
  const incident = assemble(deps, at, {
    baseline: () => baselineOfFindings(deps, config, findings),
    changes: () => changesOfFindings(deps, config, findings, at),
    history: () => historyOfFindings(deps, config, findings, at),
  });
  return withWorkload(config, incident, () => runLines(config, findingOpenings(findings).map(({ at: found, name }) => ({ at: found, was: name + " was" })), findings));
}

// For a checkup, which is about no alert and no finding: only what was advised and declined before.
function ledgerIncident(deps, readLedger, at) {
  const why = "not looked up, because a checkup starts from no alert and no finding.";
  const history = async () => {
    const { declined, advice } = await readLedger();
    return { lines: declined, said: advice, unread: [] };
  };
  return assemble(deps, at, { baseline: () => notRead("Same-hour baseline", why), changes: () => notRead("Atlas events", why), history });
}

const WRITE_MS = 5000;

// The memory serves later runs, so a write that fails or hangs is noted on the tick and stops nothing.
async function rememberAlerts(deps, openAlerts, at) {
  try {
    await within(deps.clock, WRITE_MS, () => recordAlerts(deps.collections.incidents, openAlerts, at));
    return null;
  } catch (err) {
    return err.message;
  }
}

// A finding opens again whether or not its last episode could be kept: the count of earlier times then starts later.
async function keepEpisode(deps, finding) {
  try {
    await within(deps.clock, WRITE_MS, () => recordPastEpisode(deps.collections.incidents, finding));
  } catch (err) {
    // The same collection's failure is on the alert check's tick (rememberAlerts).
  }
}

module.exports = { alertIncident, findingIncident, ledgerIncident, rememberAlerts, keepEpisode };
