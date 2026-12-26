"use strict";

const { builds, hasFix } = require("./fixCards");
const { LINES, LINE_CHARS, masked, cardText, cut, dayText } = require("./incidentText");

const IMPROVEMENTS = 3;
const IMPROVEMENT_CHARS = 280;
const NOTHING = /^no improvement/i;
const CHECKUPS_READ = 2;
const CARDS_READ = 20;

// The improvements a checkup's result holds, whole; none when it found nothing or could not look.
function improvementsOf(row) {
  if (!row.result || row.result.kind !== "finding" || NOTHING.test(row.result.summary.trim())) return [];
  return row.result.summary
    .split("\n")
    .map((text) => text.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "").replace(/\s+/g, " ").trim())
    .filter((text) => text !== "")
    .slice(0, IMPROVEMENTS);
}

// The same for the morning brief, one line each.
const adviceOf = (row) => improvementsOf(row).map((text) => cut(text, IMPROVEMENT_CHARS));

async function earlierAdvice(work, topic, config, at) {
  const rows = await work.find({ checkup: topic, status: "succeeded" }).sort({ succeededAt: -1 }).limit(CHECKUPS_READ).toArray();
  // Masked whole and cut after: a cut can take away the quote that closes a value.
  return rows.reduce((lines, row) => lines.concat(improvementsOf(row).map((text) => cut("On " + dayText(row.succeededAt.getTime(), at, config) + " this checkup advised: " + masked(text), LINE_CHARS))), []);
}

// The slow query time Atlas measured behind a suggested index.
const measuredMs = (finding) => finding.evidence.count * finding.evidence.avgMs;
const seconds = (ms) => (ms / 1000).toFixed(ms < 10000 ? 1 : 0) + " s";
const basisId = (card) => "declined:" + card._id;

function rejectedCards(collections) {
  return collections.writeApprovals.find({ status: "rejected" }).sort({ decidedAt: -1 }).limit(CARDS_READ).toArray();
}

const suggestionOf = (card, findings) => findings.filter((finding) => builds(card, finding))[0];

// What a declined suggestion measured at the first daily review after, kept once with that day: its finding takes new numbers every day.
async function keepDeclinedBasis(collections, at) {
  const findings = (await collections.findings.find({ state: { $ne: "resolved" } }).toArray()).filter(hasFix);
  for (const card of await rejectedCards(collections)) {
    const finding = suggestionOf(card, findings);
    if (finding) await collections.incidents.updateOne({ _id: basisId(card) }, { $setOnInsert: { source: "declined", basisMs: measuredMs(finding), at: new Date(at) } }, { upsert: true });
  }
}

function sinceText(finding, basis, config, at) {
  if (!finding || !basis) return "";
  if (finding.state === "resolved") return " Atlas no longer suggests it.";
  if (basis.at.getTime() === at) return "";
  const now = measuredMs(finding);
  const change = " The slow query time behind it was " + seconds(basis.basisMs) + " on " + dayText(basis.at.getTime(), at, config) + " and is " + seconds(now) + " now";
  return change + (now >= basis.basisMs * 2 ? ", so it can be worth raising again." : ", less than double.");
}

async function declinedCards(collections, config, at) {
  const findings = (await collections.findings.find({}).toArray()).filter(hasFix);
  const cards = [];
  for (const card of await rejectedCards(collections)) {
    const basis = await collections.incidents.findOne({ _id: basisId(card) });
    cards.push({ what: cardText(card), day: dayText(card.decidedAt.getTime(), at, config), since: sinceText(suggestionOf(card, findings), basis, config, at) });
  }
  return cards;
}

const MEASURED_LINES = LINES / 2;
const JOINED_HEAD = "The owner also declined: ";

// As many cards to a line as fit in it, and the ones past the last line counted.
function joinedCards(cards, room) {
  const lines = [];
  cards.forEach((card) => {
    const text = cut(card.what, LINE_CHARS - JOINED_HEAD.length - 20) + " (" + card.day + ")";
    const last = lines[lines.length - 1];
    if (last && JOINED_HEAD.length + last.join(", ").length + text.length + 3 <= LINE_CHARS) last.push(text);
    else lines.push([text]);
  });
  const shown = lines.length > room ? lines.slice(0, room - 1) : lines;
  const left = cards.length - shown.reduce((sum, line) => sum + line.length, 0);
  return shown.map((line) => JOINED_HEAD + line.join(", ") + ".").concat(left > 0 ? "And " + left + " more declined cards, not listed here." : []);
}

// Each on its own line while they fit; else those with a measurement since keep theirs and the others are joined.
function declinedLines(cards) {
  const ownLine = (card) => cut("On " + card.day + " the owner declined " + card.what + "." + card.since, LINE_CHARS);
  if (cards.length <= LINES) return cards.map(ownLine);
  const measured = cards.filter((card) => card.since !== "").slice(0, MEASURED_LINES);
  return measured.map(ownLine).concat(joinedCards(cards.filter((card) => measured.indexOf(card) === -1), LINES - measured.length));
}

// What a checkup is told of its own earlier advice and of what the owner declined. It informs the run and holds nothing back: advice can become right.
async function readLedger(collections, topic, config, at) {
  return { declined: declinedLines(await declinedCards(collections, config, at)), advice: await earlierAdvice(collections.work, topic, config, at) };
}

module.exports = { adviceOf, keepDeclinedBasis, readLedger };
