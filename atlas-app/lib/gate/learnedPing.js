"use strict";

const { SEVERITY_RANK } = require("./gateShared");

const DAY_MS = 86400000;
// How many dismissals or responses make a habit, and how many days decide "resolved" and "ignored".
// packages/mongodbot-agent/src/pingRecordTools.ts states the same stance rule for the chat tool.
const LEARN_MIN = 3;
const RESOLUTION_DAYS = 3;
const IGNORE_DAYS = 3;
const SHORT_TITLE_CHARS = 100;
const EVENTS = ["acknowledged", "snoozed", "resolved", "ignored"];

const LAST_SEGMENT = { vitals: true, backups: true, data_size: true, events: true };
const SECOND_SEGMENT = { access_list: true, db_users: true, auditing: true, query_shapes: true };

// A kind is the detector and the finding type, so "access_list:open" and "access_list:temporary" are learned apart, and a cluster, database, address or event id never splits one.
function kindOf(finding) {
  if (typeof finding.kind === "string" && finding.kind !== "") return finding.kind;
  const detector = finding.detector;
  const segments = String(finding._id).split(":");
  if (detector.indexOf("sweep:") === 0) return "sweep:rate_limited";
  if (LAST_SEGMENT[detector]) return detector + ":" + segments[segments.length - 1];
  if (SECOND_SEGMENT[detector] && segments.length > 1) return detector + ":" + segments[1];
  return detector;
}

function count(record, field) {
  return record && typeof record[field] === "number" ? record[field] : 0;
}

// Dismissals are ignored and snoozed; responses are acknowledgements. A habit needs LEARN_MIN of its side, and more than the other side.
function stanceOf(record) {
  const ignored = count(record, "ignored");
  const snoozed = count(record, "snoozed");
  const dismissals = ignored + snoozed;
  const responses = count(record, "acknowledged");
  if (dismissals >= LEARN_MIN && dismissals > responses) return { stance: "quiet", reason: snoozed > ignored ? "you usually snooze this" : "you usually ignore this" };
  if (responses >= LEARN_MIN && responses > dismissals) return { stance: "valued", reason: "you usually acknowledge this" };
  return { stance: "neutral", reason: null };
}

// The first sentence, which is where every title states the finding; what follows is the fix and the caveats.
function shortTitle(title) {
  let text = title;
  const sentence = text.indexOf(". ");
  if (sentence >= 0) text = text.slice(0, sentence);
  else if (text.indexOf(" Fix:") >= 0) text = text.slice(0, text.indexOf(" Fix:"));
  if (text.charAt(text.length - 1) === ".") text = text.slice(0, -1);
  if (text.length > SHORT_TITLE_CHARS) {
    const cut = text.slice(0, SHORT_TITLE_CHARS);
    const space = cut.lastIndexOf(" ");
    text = (space > SHORT_TITLE_CHARS / 2 ? cut.slice(0, space) : cut) + "...";
  }
  return text;
}

function timeOf(value) {
  return value instanceof Date ? value.getTime() : 0;
}

// A total order, so the result does not depend on how the runtime sorts equal elements.
function byUrgency(a, b) {
  return SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || timeOf(a.firstSeen) - timeOf(b.firstSeen) || (a._id < b._id ? -1 : a._id > b._id ? 1 : 0);
}

const STANCE_ORDER = { valued: 0, neutral: 1, quiet: 2 };

function stanceFor(item, records) {
  // A critical finding is never ranked, shortened or annotated by a habit: it can be the one that matters this time.
  return item.severity === "critical" ? { stance: "neutral", reason: null } : stanceOf(records[kindOf(item)]);
}

// The lines for one list of findings: the order and the wording a habit gives them, each changed line saying why. Severity always decides first.
function arrange(items, records) {
  const known = records || {};
  const defaultIndex = {};
  items.slice().sort(byUrgency).forEach((item, index) => {
    defaultIndex[item._id] = index;
  });
  const stances = {};
  items.forEach((item) => {
    stances[item._id] = stanceFor(item, known);
  });
  const learned = items.slice().sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || STANCE_ORDER[stances[a._id].stance] - STANCE_ORDER[stances[b._id].stance] || byUrgency(a, b));
  return learned.map((item, index) => {
    const { stance, reason } = stances[item._id];
    let text = item.title;
    let changed = false;
    if (stance === "quiet") {
      text = shortTitle(item.title);
      changed = text !== item.title || index > defaultIndex[item._id];
    } else if (stance === "valued") {
      changed = index < defaultIndex[item._id];
    }
    const title = stance === "quiet" ? text : item.title;
    return { item, stance, title, note: changed ? reason : null, text: changed ? title + " (" + reason + ")" : title };
  });
}

// Among the first `shown` lines, a favoured item goes before others equal in severity, habit and time. Only there: past a cut it would take another's place.
function favour(lines, isFavoured, shown) {
  const equals = (a, b) => a.item.severity === b.item.severity && a.stance === b.stance && a.item.firstSeen.getTime() === b.item.firstSeen.getTime();
  const head = [];
  lines.slice(0, shown).forEach((line) => {
    let place = head.length;
    while (isFavoured(line.item) && place > 0 && equals(head[place - 1], line) && !isFavoured(head[place - 1].item)) place--;
    head.splice(place, 0, line);
  });
  return head.concat(lines.slice(shown));
}

// The tell must never wait on the record: a read that fails leaves the default order.
async function loadRecords(collections) {
  const records = {};
  if (!collections.pingRecord) return records;
  try {
    const docs = await collections.pingRecord.find({}).toArray();
    docs.forEach((doc) => {
      records[doc._id] = doc;
    });
  } catch (err) {
    return {};
  }
  return records;
}

// One document per kind, created by the first event; $inc creates a missing counter. A race between two first events ends in a duplicate key error on _id, so one retry applies the event to the document the other created.
async function recordEvent(collections, kind, event, at, days) {
  if (!collections.pingRecord || EVENTS.indexOf(event) === -1) return false;
  const inc = { [event]: 1 };
  if (event === "snoozed") inc.snoozedDays = days;
  const update = { $inc: inc, $set: { lastEvent: event, lastAt: new Date(at) }, $setOnInsert: { firstAt: new Date(at) } };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await collections.pingRecord.updateOne({ _id: kind }, update, { upsert: true });
      return true;
    } catch (err) {
      if (!err || err.code !== 11000) return false;
    }
  }
  return false;
}

// A resolution shows the condition cleared. Its cause is unknown.
async function recordResolution(deps, finding, at) {
  if (!(finding.firstToldAt instanceof Date) || !(finding.lastToldAt instanceof Date) || finding.ignoredRecordedAt instanceof Date) return false;
  if (at - finding.lastToldAt.getTime() > RESOLUTION_DAYS * DAY_MS) return false;
  return recordEvent(deps.collections, kindOf(finding), "resolved", at);
}

// Ignored: told, still open IGNORE_DAYS after the first telling of this episode, and the owner neither acknowledged nor snoozed it. The claim on the finding makes an episode count once.
async function recordIgnored(deps, findings, at) {
  const { collections } = deps;
  for (const finding of findings) {
    if (finding.state !== "open" || !(finding.firstToldAt instanceof Date) || finding.respondedAt instanceof Date || finding.ignoredRecordedAt instanceof Date) continue;
    if (at - finding.firstToldAt.getTime() < IGNORE_DAYS * DAY_MS) continue;
    try {
      const claim = await collections.findings.updateOne({ _id: finding._id, ignoredRecordedAt: null }, { $set: { ignoredRecordedAt: new Date(at) } });
      if (claim.matchedCount === 1) await recordEvent(collections, kindOf(finding), "ignored", at);
    } catch (err) {
      // the record is a convenience; the brief goes on
    }
  }
}

module.exports = { kindOf, stanceOf, shortTitle, arrange, favour, loadRecords, recordEvent, recordResolution, recordIgnored, LEARN_MIN, RESOLUTION_DAYS, IGNORE_DAYS };
