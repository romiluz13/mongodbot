"use strict";

const { normalizeConfig, localDate, isQuiet } = require("./gateCore");
const { markBriefed } = require("./findingsCore");
const { tellFindings } = require("./findingsTell");
const { localStamp } = require("./zoneTime");
const { arrange, favour, shortTitle, loadRecords, recordIgnored } = require("./learnedPing");
const { readBlindSpots, blindSpotLine, readMemoryTrouble, memoryLine, memoryHeadline } = require("./blindSpots");
const { readLastUpdate, recordUpdateFacts, greenLine, redLine } = require("./maintenanceLine");
const { readFollowUps, markFollowUpsTold } = require("./followUps");
const { hasFix, readFixes } = require("./fixCards");
const { oneLine } = require("./incidentText");
const { readCheckup } = require("./expertCheckup");
const { nextStep } = require("./nextStep");
const { isToldNews } = require("./shapeDigest");
const { isCriticalFinding, briefLines } = require("./workload");
const { sizeText, isArray, byUrgency } = require("./gateShared");

const STATE_ID = "brief";

function isoOrNull(value) {
  return value instanceof Date ? value.toISOString() : value === undefined ? null : value;
}

function newItemOf(finding) {
  return {
    id: finding._id,
    detector: finding.detector,
    severity: finding.severity,
    title: finding.title,
    evidence: finding.evidence,
    firstSeen: isoOrNull(finding.firstSeen),
  };
}

const DAY_MS = 86400000;

function timeOf(value) {
  return value instanceof Date ? value.getTime() : null;
}

function effectiveState(finding, at) {
  const until = timeOf(finding.snoozedUntil);
  return finding.state === "snoozed" && (until === null || until <= at) ? "open" : finding.state;
}

// Told in this episode: a finding that reopened after it was told has a firstSeen later than its lastToldAt.
function toldThisEpisode(finding) {
  const told = timeOf(finding.lastToldAt);
  return told !== null && told >= timeOf(finding.firstSeen);
}

// The unsupported-API scan in lib/layout/packaging.test.js rejects Math, so whole days come from the remainder.
function wholeDays(ms) {
  return ms <= 0 ? 0 : (ms - (ms % DAY_MS)) / DAY_MS;
}

function openItemOf(finding, state, at) {
  return Object.assign(newItemOf(finding), {
    state,
    told: toldThisEpisode(finding),
    ageDays: wholeDays(at - timeOf(finding.firstSeen)),
  });
}

const OLDER_DAYS = 2;

// An older finding that is not critical was told in full on earlier days, so it keeps one short line.
function isOlder(finding, at) {
  return finding.severity !== "critical" && wholeDays(at - timeOf(finding.firstSeen)) >= OLDER_DAYS;
}

const REPEATS_SHOWN = 3;

// Told often enough since it last changed, with no answer: it is counted, not named, so that it hides nothing newer.
function isRepeated(finding) {
  return finding.severity !== "critical" && finding.state === "open" && (finding.episodeTold || 0) >= REPEATS_SHOWN;
}

// A run that prepared nothing, or a card the check refused, is news in one brief; what waits for the owner stays in each.
const FIX_NEWS_MS = DAY_MS + 2 * 60 * 60 * 1000;

const FIX_ORDER = ["ready", "unchecked", "checking", "preparing", "failed", "refused", "available"];

function showsFix(finding, state, fix, at) {
  if (state !== "open" && state !== "acknowledged") return false;
  if (["ready", "unchecked", "checking"].indexOf(fix.kind) !== -1) return true;
  if (state !== "open") return false;
  if (fix.kind === "available") return !toldThisEpisode(finding);
  if (fix.kind === "refused") return at - new Date(fix.card.proposedAt).getTime() < FIX_NEWS_MS;
  return (fix.kind === "preparing" || fix.kind === "failed") && at - finding.fixRun.at.getTime() < FIX_NEWS_MS;
}

// Whether the brief has yet to say where this fix stands: a run counts its findings as told before its card exists.
function isFixNews(finding, fix, lastBriefAt) {
  if (!toldThisEpisode(finding) || lastBriefAt === null) return true;
  const since = fix.card ? fix.card.proposedAt : finding.fixRun && finding.fixRun.at;
  return Boolean(since) && new Date(since).getTime() > lastBriefAt;
}

function resolvedItemOf(finding) {
  return Object.assign(newItemOf(finding), { resolvedAt: isoOrNull(finding.resolvedAt), resolution: finding.resolution });
}

// What a cap left out yesterday goes first today, so that it is not left out again.
function unshownFirst(lines) {
  return lines.filter((line) => !toldThisEpisode(line.item)).concat(lines.filter((line) => toldThisEpisode(line.item)));
}

// What a habit changed about a line, with the reason, so the owner can see why it is where it is or why it is short.
function itemOfLine(line, make) {
  return Object.assign(make(line.item), { title: line.title, note: line.note });
}

function buildBrief(findings, resolved, lastBriefAt, at, records, fixStates, isFavoured) {
  const critical = [];
  const fixes = [];
  const fresh = [];
  const open = [];
  const repeated = [];
  const isNew = {};
  let snoozedCount = 0;
  findings.forEach((finding) => {
    const state = effectiveState(finding, at);
    isNew[finding._id] = state === "open" && !toldThisEpisode(finding) && (lastBriefAt === null || timeOf(finding.firstSeen) > lastBriefAt);
    if (state === "snoozed") snoozedCount++;
    else if (state === "open" && finding.severity === "critical") critical.push(finding);
    else if (hasFix(finding) && showsFix(finding, state, fixStates[finding._id], at)) fixes.push(finding);
    else if (isNew[finding._id]) fresh.push(finding);
    else if (isRepeated(finding)) repeated.push(finding);
    else if (state === "open" || state === "acknowledged") open.push(finding);
  });
  const shownOrder = (lines) => favour(lines, isFavoured, SECTION_LINES);
  const openItem = (finding) => openItemOf(finding, effectiveState(finding, at), at);
  const criticals = arrange(critical, records).map((line) =>
    itemOfLine(line, (finding) => Object.assign(openItem(finding), { isNew: isNew[finding._id] }))
  );
  return {
    // Those not yet told first, so that what a too-long message leaves out is something already told.
    critical: criticals.filter((item) => !item.told).concat(criticals.filter((item) => item.told)),
    fixes: arrange(fixes, records)
      .map((line) => itemOfLine(line, (finding) => Object.assign(openItem(finding), { isNew: isNew[finding._id], fix: fixStates[finding._id], fixNews: isFixNews(finding, fixStates[finding._id], lastBriefAt) })))
      .sort((a, b) => FIX_ORDER.indexOf(a.fix.kind) - FIX_ORDER.indexOf(b.fix.kind)),
    new: shownOrder(arrange(fresh, records)).map((line) => itemOfLine(line, newItemOf)),
    open: shownOrder(unshownFirst(arrange(open.filter((finding) => !isOlder(finding, at)), records))).map((line) => itemOfLine(line, openItem)),
    older: shownOrder(unshownFirst(arrange(open.filter((finding) => isOlder(finding, at)), records))).map((line) => itemOfLine(line, openItem)),
    repeated,
    resolved: resolved.slice().sort(byUrgency).map(resolvedItemOf),
    snoozedCount,
  };
}

const SECTION_LINES = 5;
const NO_LONGER_SUGGESTED = "no longer suggested by Performance Advisor";

// bytesFreed is what resolutions stored before the wording changed carry: it was only the last size seen, so it reads as that.
function resolutionText(resolution) {
  if (resolution && typeof resolution.lastSeenSizeBytes === "number") return (resolution.observed || NO_LONGER_SUGGESTED) + "; was " + sizeText(resolution.lastSeenSizeBytes);
  if (resolution && typeof resolution.bytesFreed === "number") return NO_LONGER_SUGGESTED + "; was " + sizeText(resolution.bytesFreed);
  return resolution && resolution.observed ? resolution.observed : "no longer reported";
}

function plural(count, word) {
  return count + " " + word + (count === 1 ? "" : "s");
}

function ageText(days) {
  return days === 0 ? "open under a day" : "open " + plural(days, "day");
}

const GROUP_NAMES = 3;

function groupKeyOf(item) {
  const seen = item.evidence;
  if (item.detector !== "slow_query" || !seen || typeof seen.namespace !== "string" || typeof seen.command !== "string") return null;
  return item.severity + "|" + seen.namespace.slice(0, seen.namespace.indexOf(".")) + "|" + seen.command + "|" + seen.app + "|" + (seen.spends || "");
}

// Those the owner has not been told of come first, so that a group too long to name whole names each in turn.
function namedFirst(items) {
  return items.slice().sort((a, b) => Number(Boolean(a.told)) - Number(Boolean(b.told)) || (a.evidence.namespace < b.evidence.namespace ? -1 : 1));
}

function groupText(items) {
  const seen = items.map((item) => item.evidence);
  const medians = seen.map((e) => e.medianMs).sort((a, b) => a - b);
  const low = medians[0];
  const high = medians[medians.length - 1];
  const names = seen.map((e) => e.namespace.slice(e.namespace.indexOf(".") + 1));
  const shown = names.slice(0, GROUP_NAMES).join(", ") + (names.length > GROUP_NAMES ? " and " + (names.length - GROUP_NAMES) + " more" : "");
  return (
    "Slow query pattern on " + items.length + " collections of " + seen[0].namespace.slice(0, seen[0].namespace.indexOf(".")) + ": " + seen[0].command + ", " +
    seen.reduce((sum, e) => sum + e.count, 0) + " in " + seen[0].windowHours + " h, median " + (low === high ? low : low + " to " + high) + " ms, max " +
    seen.map((e) => e.maxMs).sort((a, b) => b - a)[0] + " ms" + (seen[0].spends ? ", " + seen[0].spends : "") + " (" + (seen[0].app ? "app " + seen[0].app + ", " : "") + "Atlas slow query log, sampled): " + shown
  );
}

// A title ends with its own full stop, which an age or outcome after it would turn into ".," or ".:". An ellipsis stays.
function joined(text, suffix) {
  return (/^[,:]/.test(suffix) ? text.replace(/([^.])\.$/, "$1") : text) + suffix;
}

// One line per item, except that one slow command repeated over a database's collections is one line, where its first item stood.
function collapse(items, textOf, suffixOf, apart) {
  const groups = {};
  const order = [];
  items.forEach((item) => {
    let key = groupKeyOf(item);
    if (key !== null && apart) key += "|" + apart(item);
    if (key === null) order.push([item]);
    else if (groups[key]) groups[key].push(item);
    else order.push((groups[key] = [item]));
  });
  let shareTold = Boolean(apart);
  const share = (item) => {
    const most = !shareTold && item.evidence && item.evidence.mostOf;
    if (!most) return "";
    shareTold = true;
    return " That one call is " + most.count + " of the " + most.of + " slow queries logged on " + item.evidence.namespace.split(".")[0] + " (" + wholePercent((most.count * 100) / most.of) + ").";
  };
  return order.map((group) => {
    if (group.length === 1) return { text: withNote(joined(textOf(group[0]), suffixOf(group[0])) + share(group[0]), group[0]), ids: [group[0].id] };
    const named = namedFirst(group);
    const ids = named.slice(0, GROUP_NAMES).map((item) => item.id);
    const oldest = group.slice().sort((a, b) => (b.ageDays || 0) - (a.ageDays || 0))[0];
    return { text: withNote(groupText(named) + suffixOf(oldest) + share(group[0]), group[0]), ids };
  });
}

function section(label, lines) {
  const shown = lines.slice(0, SECTION_LINES).map((line) => ({ text: label + ": " + line.text, ids: line.ids }));
  if (lines.length > SECTION_LINES) shown.push({ text: label + ": and " + (lines.length - SECTION_LINES) + " more", ids: [] });
  return shown;
}

// Whole percent; the Functions scan rejects Math, so rounding is a remainder computation.
function wholePercent(value) {
  const shifted = value + 0.5;
  return shifted - (shifted % 1) + "%";
}

// The sweep averages memory and CPU over the period it reads (vitalsDetector.js PERIOD), so neither is the value of this moment.
const AVERAGED = " (4 h average)";
const VITALS_MAX_AGE_MS = 2 * 60 * 60 * 1000;

// The sweep's latest vitals, when they are fresh: the brief must not report yesterday's memory as this morning's.
function recentCheck(stamp, at) {
  const age = at - timeOf(stamp);
  return stamp instanceof Date && age >= 0 && age < VITALS_MAX_AGE_MS;
}

function vitalsLine(vitals, at) {
  if (!vitals || !recentCheck(vitals.at, at)) return null;
  const parts = [vitals.tier];
  if (typeof vitals.memoryPercent === "number") parts.push("memory " + wholePercent(vitals.memoryPercent) + AVERAGED);
  if (typeof vitals.projectedPercent === "number") parts.push("projected " + wholePercent(vitals.projectedPercent) + " at " + vitals.lowerTier);
  if (typeof vitals.connections === "number") parts.push("connections " + vitals.connections + (typeof vitals.maxConnections === "number" ? " of " + vitals.maxConnections : ""));
  if (typeof vitals.diskPercent === "number") parts.push("disk " + wholePercent(vitals.diskPercent));
  if (typeof vitals.cpuPercent === "number") parts.push("CPU " + wholePercent(vitals.cpuPercent) + AVERAGED);
  return "Vitals: " + parts.join(", ");
}

const CHECK_SOURCES = ["vitals", "backups", "hosts"];

// What the sweep's checks read and found fine, from the same freshness rule as the vitals: a source that stopped reading has stored no items, and an old one is left out.
function checkedLine(stored, at) {
  const items = [];
  CHECK_SOURCES.forEach((name) => {
    const entry = stored ? stored[name] : null;
    if (!entry || !recentCheck(entry.at, at) || !isArray(entry.items)) return;
    entry.items.forEach((item) => items.push(item.label + " " + item.value));
  });
  return items.length === 0 ? null : "Checked, found fine: " + items.join("; ");
}

function withNote(text, item) {
  return item.note ? text + " (" + item.note + ")" : text;
}

// Telegram sendMessage text is 1-4096 characters (core.telegram.org/bots/api#sendmessage), less the label the local
// runner puts before it. The delivery cuts what is longer, and the gate package cannot require the delivery one.
const MESSAGE_CHARS = 4096 - "MongoDBot:\n".length;

// The brief is one message, and a name in it adds no line. The greeting, checks that stopped, the first step, what could not be read and a failed
// update always fit; lines are left out from the vitals first, then the other sections from the bottom, and criticals only when they alone are too long.
function fitMessage(head, critical, sections, trouble, extras) {
  let criticals = critical.length;
  let others = sections.length;
  let tail = extras.length;
  for (;;) {
    const lines = head.concat(critical.slice(0, criticals));
    if (criticals < critical.length) lines.push("Critical: and " + (critical.length - criticals) + " more, left out to fit one message. Ask me for the open critical findings.");
    Array.prototype.push.apply(lines, sections.slice(0, others).map((line) => line.text));
    if (others < sections.length) lines.push(plural(sections.length - others, "more line") + " left out to fit one message. Ask me for the open findings.");
    Array.prototype.push.apply(lines, trouble.concat(extras.slice(0, tail)));
    const text = lines.map(oneLine).join("\n");
    if (text.length <= MESSAGE_CHARS || tail + others + criticals === 0) return { text, criticalShown: criticals, sectionsShown: others };
    if (tail > 0) tail--;
    else if (others > 0) others--;
    else criticals--;
  }
}

function inWords(items) {
  return items.length < 3 ? items.join(" and ") : items.slice(0, -1).join(", ") + " and " + items[items.length - 1];
}

// The alert check runs every 5 minutes, so a list an hour old says nothing about now.
const ALERTS_FRESH_MS = 60 * 60 * 1000;

// What the last alert read says about now. Only a recent read that found none open lets the brief say all quiet.
function alertsNow(state, at, config, blind) {
  if (!state) return { troubles: ["Atlas alerts have not been checked"], lines: [], types: [] };
  const last = timeOf(state.readAt);
  if (state.unknown || !last || last > at || at - last > ALERTS_FRESH_MS || !isArray(state.open)) {
    const when = last && last <= at ? "last successful check " + localStamp(last, config) : "no reliable check time";
    return { troubles: blind.some((spot) => spot.source === "Alerts") ? [] : ["Atlas alerts are not current"], lines: ["Atlas alerts: " + when + "."], types: [] };
  }
  if (state.open.length === 0) return { troubles: [], lines: [], types: [] };
  const counts = {};
  state.open.forEach((alert) => (counts[alert.type] = (counts[alert.type] || 0) + 1));
  const names = Object.keys(counts).sort().map((type) => (counts[type] > 1 ? type + " (" + counts[type] + ")" : type));
  return { troubles: [state.open.length === 1 ? "1 Atlas alert is open" : state.open.length + " Atlas alerts are open"], lines: ["Open Atlas alerts: " + names.join(", ")], types: Object.keys(counts) };
}

// The database checks run every 30 minutes, so two hours without one means they stopped, whatever the last one found.
function checksStopped(swept, config, at) {
  if (!swept || !(swept.ranAt instanceof Date)) {
    return { headline: "the database checks have not run yet", line: "Database checks: have not run yet." };
  }
  if (at - swept.ranAt.getTime() <= VITALS_MAX_AGE_MS) return null;
  const stamp = localStamp(swept.ranAt.getTime(), config);
  return { headline: "the database checks have not run since " + stamp, line: "Database checks: have not run since " + stamp + "." };
}

const EFFECT_CHARS = 300;

// The card's own words, kept to one line: they are the agent's, and only the page shows the card whole.
function effectOf(card) {
  const text = String(card.expectedEffect || "").replace(/\s+/g, " ").trim();
  return text.length > EFFECT_CHARS ? text.slice(0, EFFECT_CHARS - 3) + "..." : text;
}

const FIX_WORDS = {
  ready: ["Fix ready", "It waits for your Approve or Reject on the chat page."],
  unchecked: ["Fix not checked yet", "Its check did not finish: press Retry on the chat page."],
  checking: ["Fix being checked", "Its card opens on the chat page when the check ends."],
  preparing: ["Fix being prepared", "The card is not ready yet."],
  failed: ["Fix not ready", "The run that prepares it did not finish. Ask me to prepare it."],
  refused: ["Fix refused", "The reason is on the chat page."],
  available: ["Fix available", "Ask me to prepare it."],
};

function fixLines(items) {
  const lines = items.map((item) => {
    const words = FIX_WORDS[item.fix.kind];
    const effect = item.fix.kind === "ready" ? effectOf(item.fix.card) : "";
    const sentences = [item.title, effect].filter(Boolean).map((text) => text.replace(/([^.])\.$/, "$1") + ".");
    return { text: withNote(words[0] + ": " + sentences.concat(words[1]).join(" "), item), ids: [item.id] };
  });
  const more = lines.length - SECTION_LINES;
  const news = lines.filter((line, i) => items[i].fixNews);
  const kept = news.concat(lines.filter((line, i) => !items[i].fixNews)).slice(0, SECTION_LINES);
  return more > 0 ? lines.filter((line) => kept.indexOf(line) !== -1).concat({ text: "And " + plural(more, "more finding") + " with a fix. Ask me for the open findings.", ids: [] }) : lines;
}

function repeatedLine(findings) {
  const warnings = findings.filter((finding) => finding.severity === "warn").length;
  return "Also still open: " + plural(findings.length, "finding") + " I have told you about at least " + REPEATS_SHOWN + " times" + (warnings > 0 ? " (" + plural(warnings, "warning") + ")" : "") + ". Ask me for the open findings to see " + (findings.length === 1 ? "it" : "them") + ".";
}

function describeBrief(config, parts, lastBriefAt, vitals, blind, at, checks, update, memory, localRunner, late, alerts, stopped) {
  const quiet = parts.critical.length + parts.followUps.length + parts.fixes.length + parts.repeated.length + parts.new.length + parts.open.length + parts.older.length + parts.resolved.length + (parts.checkup ? 1 : 0) === 0;
  const since = lastBriefAt === null ? "" : " since " + localDate(lastBriefAt, config).toISOString().slice(0, 10);
  const red = Boolean(update) && update.outcome === "red";
  const troubles = alerts.troubles.slice();
  const staleVitals = vitals && (!recentCheck(vitals.at, at) || blind.some((spot) => spot.source === "Cluster vitals"));
  if (staleVitals) troubles.push("vitals are not current");
  if (stopped) troubles.push(stopped.headline);
  if (blind.length > 0) troubles.push(plural(blind.length, "source") + " could not be read");
  if (red) troubles.push("the weekly update failed");
  if (memory) troubles.push(memoryHeadline(memory));
  const quietText = troubles.length === 0 ? " all quiet. Nothing new, open or resolved" + since + "." : " nothing new, open or resolved" + since + ", but " + inWords(troubles) + ".";
  const header = "Morning brief, " + (late ? "late (due " + late + "), " : "") + config.clusterName + ":" + (quiet ? quietText : "");
  // Never cut to a section's length: the one that matters must not sit behind "and N more".
  const critical = parts.critical.map((item) => "Critical, " + (item.isNew ? "new" : ageText(item.ageDays)) + ": " + item.title);
  const title = (item) => item.title;
  const outcome = (item) => ": " + resolutionText(item.resolution);
  const sections = parts.followUps.slice(0, SECTION_LINES).map((row) => ({ text: row.text, ids: [row.id] })).concat(
    fixLines(parts.fixes),
    section("New", collapse(parts.new, title, () => "")),
    parts.checkup ? section("Checkup of " + parts.checkup.name, parts.checkup.lines.map((text) => ({ text, ids: [] }))) : [],
    section("Still open", collapse(parts.open, title, (item) => ", " + ageText(item.ageDays))),
    section("Older, still open", collapse(parts.older, (item) => shortTitle(item.title), (item) => " (" + plural(item.ageDays, "day") + ")")),
    parts.repeated.length > 0 ? [{ text: repeatedLine(parts.repeated), ids: [] }] : [],
    section("Resolved since yesterday", collapse(parts.resolved, title, outcome, outcome))
  );
  if (parts.snoozedCount > 0) sections.push({ text: "Snoozed: " + parts.snoozedCount, ids: [] });
  const trouble = alerts.lines.concat(blind.map(blindSpotLine));
  if (staleVitals) {
    const last = timeOf(vitals.at);
    trouble.push(last && last <= at ? "Vitals: last successful check " + localStamp(last, config) + "." : "Vitals: no reliable check time.");
  }
  if (red) trouble.push(redLine(update, config, localRunner));
  if (memory) trouble.push(memoryLine(memory, config, localRunner));
  const extras = [update && update.outcome === "green" ? greenLine(update, config, at) : null, staleVitals ? null : vitalsLine(vitals, at), checkedLine(checks, at)].filter(Boolean).concat(parts.workload);
  const message = fitMessage([header, stopped && stopped.line, parts.step].filter(Boolean), critical, sections, trouble, extras);
  // Only what the message holds was told: not what a section's cap or the message's length left out.
  const shownIds = sections.slice(0, message.sectionsShown).reduce((ids, line) => ids.concat(line.ids), parts.critical.slice(0, message.criticalShown).map((item) => item.id));
  return { text: message.text, shownIds, cut: message.criticalShown < parts.critical.length || message.sectionsShown < sections.length };
}

// Findings held in quiet hours are told in full before the brief is built; the brief then lists them as still open.
// Only an open one: the owner's acknowledge and snooze change only state, so a held finding he dealt with still carries tellPending.
async function flushHeld(deps, config, at) {
  const held = await deps.collections.findings.find({ tellPending: true, state: "open" }).toArray();
  if (held.length === 0) return null;
  // A daily review still running tells its own findings when it ends.
  const review = await deps.collections.gateState.findOne({ _id: "daily:advisor:" + localDate(at, config).toISOString().slice(0, 10) });
  if (review && !review.doneAt && review.leaseUntil.getTime() > at) return null;
  const woke = await tellFindings(deps, config, at, held);
  const flush = { cause: woke.cause, count: held.length };
  if (woke.outcome) flush.outcome = woke.outcome;
  return flush;
}

// What has to be written once a brief is in the outbox. Each finding is counted from the number the message was built
// with, so a second pass over the same brief adds nothing.
async function finishBrief(deps, config, day, queued) {
  const { collections } = deps;
  const state = await collections.gateState.findOne({ _id: STATE_ID });
  if (state && state.lastBriefAt && localDate(timeOf(state.lastBriefAt), config).toISOString().slice(0, 10) === day) return;
  const shown = [];
  for (const entry of (queued.told || []).filter((item) => !item.followUp)) {
    const finding = await collections.findings.findOne({ _id: entry.id });
    if (finding && (finding.toldCount || 0) === entry.toldCount) shown.push(finding);
  }
  await markBriefed(deps, shown);
  await markFollowUpsTold(collections, (queued.told || []).filter((entry) => entry.followUp).map((entry) => entry.id), timeOf(queued.createdAt));
  await collections.gateState.updateOne({ _id: STATE_ID }, { $set: { lastBriefAt: queued.createdAt } }, { upsert: true });
}

async function recordBriefConfigError(collections, at, message) {
  const tick = { at: new Date(at), cause: "config_error", error: message };
  await collections.briefTicks.insertOne(tick);
  return tick;
}

const SWEPT = ["vitals", "hosts", "backups"];
// The daily review's forecast, with half a day for one that runs late.
const FORECAST_FRESH_MS = 1.5 * DAY_MS;

// Whether the last check saw the finding again. One that only stays open, because its reading was missing or its source was not read, says nothing of now.
function isCurrent(finding, seen, at) {
  const last = timeOf(finding.lastSeen);
  if (SWEPT.indexOf(finding.detector) !== -1) return seen.swept !== null && last >= seen.swept;
  if (finding.detector === "disk_forecast") return !seen.forecastBlind && at - last <= FORECAST_FRESH_MS && (seen.forecast === null || last >= seen.forecast);
  return true;
}

function stepOf(alerts, findings, fixStates, seen, at) {
  const current = findings.map((finding) => Object.assign({}, finding, { state: effectiveState(finding, at) }));
  return nextStep({ alerts, open: current.filter((finding) => finding.state === "open" && isCurrent(finding, seen, at)), suggestions: current.filter(hasFix), fixStates, at });
}

async function runOnce(deps) {
  const { collections } = deps;
  let config;
  try {
    config = normalizeConfig(deps.config);
  } catch (err) {
    return recordBriefConfigError(collections, deps.now(), err.message);
  }
  const at = deps.now();
  if (isQuiet(at, config)) {
    const tick = { at: new Date(at), cause: "quiet_hold" };
    await collections.briefTicks.insertOne(tick);
    return tick;
  }
  const flush = await flushHeld(deps, config, at);
  const day = localDate(at, config).toISOString().slice(0, 10);
  // Only the Function hands over the outbox it writes to; a caller without one has no row to finish from.
  const queued = collections.outbox ? await collections.outbox.findOne({ _id: "notice:brief:" + day }) : null;
  if (queued) {
    await finishBrief(deps, config, day, queued);
    const again = { at: new Date(at), cause: "already_queued" };
    if (flush) again.flush = flush;
    await collections.briefTicks.insertOne(again);
    return again;
  }
  const state = await collections.gateState.findOne({ _id: STATE_ID });
  const lastBriefAt = state && state.lastBriefAt ? timeOf(state.lastBriefAt) : null;
  const all = (await collections.findings.find({ state: { $ne: "resolved" } }).toArray()).filter((finding) => !isToldNews(finding));
  const resolvedFilter = lastBriefAt === null ? { state: "resolved" } : { state: "resolved", resolvedAt: { $gt: new Date(lastBriefAt) } };
  const resolved = (await collections.findings.find(resolvedFilter).toArray()).filter((finding) => !(finding.resolution && finding.resolution.quiet));
  // Ignored is judged here, once a day, before the order is learned from the record.
  await recordIgnored(deps, all, at);
  const records = await loadRecords(collections);
  const { states: fixStates } = await readFixes(collections, all, at);
  const listsBy = (isFavoured) => buildBrief(all, resolved, lastBriefAt, at, records, fixStates, isFavoured);
  const parts = Object.assign(listsBy(isCriticalFinding(config)), { followUps: await readFollowUps(collections), checkup: await readCheckup(collections, lastBriefAt === null ? at - DAY_MS : lastBriefAt) });
  // The write comes first: a brief that never reached the outbox tells nothing and moves no clock.
  const vitals = await collections.gateState.findOne({ _id: "vitals" });
  const blind = await readBlindSpots(collections);
  const update = await readLastUpdate(collections);
  await recordUpdateFacts(collections, update, config, at);
  const checks = await collections.gateState.findOne({ _id: "checks" });
  const memory = await readMemoryTrouble(collections, at);
  const alertState = await collections.gateState.findOne({ _id: "alerts" });
  const alerts = alertsNow(alertState, at, config, blind);
  parts.workload = briefLines(config, all.filter((finding) => effectiveState(finding, at) !== "snoozed"), at);
  const cleared = alertState && alertState.overnightCleared;
  const clearedAt = cleared && timeOf(cleared.at);
  if (clearedAt && clearedAt > lastBriefAt && clearedAt > at - DAY_MS && clearedAt <= at) {
    const line = plural(cleared.count, "alert") + " opened and cleared during quiet hours";
    alerts.troubles.push("there was overnight activity");
    alerts.lines.push("Overnight: " + line + ". No diagnosis ran.");
  }
  const sweep = await collections.gateState.findOne({ _id: "sweep" });
  const stopped = checksStopped(sweep, config, at);
  const forecast = await collections.gateState.findOne({ _id: "facts:disk_forecast" });
  const seen = { swept: stopped ? null : timeOf(sweep.ranAt), forecast: forecast && timeOf(forecast.at), forecastBlind: blind.some((spot) => spot.source === "Disk forecast") };
  parts.step = stepOf(alerts.types, all, fixStates, seen, at);
  const describe = (lists) => describeBrief(config, lists, lastBriefAt, vitals, blind, at, checks, update, memory, deps.localRunner, deps.daily ? deps.daily.late : null, alerts, stopped);
  const ordered = describe(parts);
  // A message too long for every line would leave out others than without the owner's workload, so then it orders nothing.
  const brief = ordered.cut && config.workload ? describe(Object.assign({}, parts, listsBy(() => false))) : ordered;
  const listed = {};
  brief.shownIds.forEach((id) => {
    listed[id] = true;
  });
  const shown = all.concat(resolved).filter((finding) => listed[finding._id]);
  const followed = parts.followUps.map((row) => row.id).filter((id) => listed[id]);
  const told = shown.map((finding) => ({ id: finding._id, toldCount: finding.toldCount || 0 })).concat(followed.map((id) => ({ id, followUp: true })));
  await deps.emitNotice({ cause: "brief:" + day, text: brief.text, told });
  await markBriefed(deps, shown);
  await markFollowUpsTold(collections, followed, at);
  await collections.gateState.updateOne({ _id: STATE_ID }, { $set: { lastBriefAt: new Date(at) } }, { upsert: true });
  const newCount = parts.new.length + parts.critical.concat(parts.fixes).filter((item) => item.isNew).length;
  const openCount = parts.critical.length + parts.fixes.length + parts.new.length + parts.open.length + parts.older.length + parts.repeated.length - newCount;
  const tick = { at: new Date(at), cause: "sent", newCount, openCount, resolvedCount: parts.resolved.length };
  if (flush) tick.flush = flush;
  await collections.briefTicks.insertOne(tick);
  return tick;
}

async function runBrief(deps) {
  try {
    return await runOnce(deps);
  } catch (err) {
    try {
      await deps.collections.briefTicks.insertOne({ at: new Date(deps.now()), cause: "error", error: err.message });
    } catch (recordErr) {
      // the original error is the one to surface
    }
    throw err;
  }
}

module.exports = { runBrief, recordBriefConfigError };
