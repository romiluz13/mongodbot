"use strict";

// Telegram sendMessage text is 1-4096 characters (core.telegram.org/bots/api#sendmessage). The local runner puts its
// label before the text as it leaves (packages/mongodbot-local child/chatText.cjs), so that much stays free.
const TELEGRAM_LIMIT = 4096 - "MongoDBot:\n".length;
const NOTE_ROOM = 80;
const QUOTE_LIMIT = 500;
const DOCUMENTED_SOURCE = "MongoDB knowledge base";
const MAX_SOURCES = 3;
const LABEL_LIMIT = 100;
const URL_LIMIT = 500;
// The coverage gap the agent's validator writes when it cuts a claim's evidence ids (mongodbot-agent resultValidator.ts cutNote).
// Its numbers count the result's claims; a long message drops the gaps and an omitted claim renumbers the lines, so the warning moves onto the claim.
const CUT_NOTE = /^claims? (\d+(?:, \d+)*(?: and \d+)?) cited more than \d+ results; only \d+ are listed/;
const CUT_MARK = "cites more results than are listed, so a figure may rest on one not listed";

function normalise(text) {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function unquote(text) {
  return text.trim().replace(/^(?:"([^"]*)"|“([^”]*)”)$/, (match, plain, curly) => (plain !== undefined ? plain : curly));
}

// A claim is only a span of the owner's message, and showing the span could drop a "not". So the claim renders as his whole
// stored message when that message contains the span and is short enough to quote; otherwise the claim is omitted.
// No sentence heuristic: each one tried cut at some boundary it should not have.
function ownerMessageContaining(message, claimText) {
  if (typeof message !== "string" || typeof claimText !== "string") return null;
  if (message.length > QUOTE_LIMIT) return null;
  const span = normalise(unquote(claimText));
  if (span === "") return null;
  return normalise(message).indexOf(span) !== -1 ? message : null;
}

// A title comes from a knowledge-base page, so it is data: control and direction characters go, whitespace collapses, length is capped.
function cleanLabel(value) {
  const text = String(value)
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > LABEL_LIMIT ? text.slice(0, LABEL_LIMIT - 3) + "..." : text;
}

function sourceLabel(source) {
  const title = typeof source.title === "string" ? cleanLabel(source.title) : "";
  const url = typeof source.url === "string" && /^https?:\/\/\S+$/.test(source.url) && source.url.length <= URL_LIMIT ? source.url : "";
  if (title && url) return title + " - " + url;
  if (title || url) return title || url;
  return cleanLabel(source.tool);
}

// One entry a page: a search result and a fetch of the same page differ by a title and a trailing slash.
function sourcesPart(sources) {
  const labels = [];
  const pages = [];
  sources.forEach((source) => {
    const label = sourceLabel(source);
    if (label === "") return;
    const page = typeof source.url === "string" && source.url !== "" ? source.url.replace(/\/+$/, "") : label;
    const at = pages.indexOf(page);
    if (at === -1) {
      pages.push(page);
      labels.push(label);
    } else if (source.title) {
      labels[at] = label;
    }
  });
  if (labels.length === 0) return null;
  const more = labels.length > MAX_SOURCES ? " and " + (labels.length - MAX_SOURCES) + " more" : "";
  return "from " + labels.slice(0, MAX_SOURCES).join(", ") + more;
}

function cutSources(result) {
  const marked = {};
  const gaps = result.coverageGaps.filter((gap) => {
    const note = CUT_NOTE.exec(gap);
    if (note === null) return true;
    const numbers = note[1].split(/, | and /).map(Number);
    if (!numbers.every((n) => n >= 1 && n <= result.claims.length)) return true;
    numbers.forEach((n) => {
      marked[n - 1] = true;
    });
    return false;
  });
  return { marked, gaps };
}

function claimLines(row, context, marked) {
  const lines = [];
  const quoted = [];
  row.result.claims.forEach((claim, index) => {
    if (claim.label === "OPERATOR-PROVIDED") {
      if (row.unsolicited) return;
      const wrote = ownerMessageContaining(context.ownerMessage, claim.text);
      if (wrote === null || quoted.indexOf(wrote) !== -1) return;
      quoted.push(wrote);
      lines.push("[OPERATOR-PROVIDED] You wrote: \"" + wrote + "\"");
      return;
    }
    const parts = [];
    const sourced = isArray(claim.sources) && claim.sources.length > 0 ? sourcesPart(claim.sources) : null;
    if (sourced !== null) {
      parts.push(sourced);
    } else {
      if (claim.evidenceIds.length > 0) parts.push("evidence: " + claim.evidenceIds.join(", "));
      if (claim.basis === "knowledge-base") parts.push("source: " + DOCUMENTED_SOURCE);
    }
    if (parts.length === 0) parts.push("no evidence ids cited");
    if (marked[index]) parts.push(CUT_MARK);
    lines.push("[" + claim.label + "] " + claim.text + " (" + parts.join("; ") + ")");
  });
  return lines.map((line, i) => i + 1 + ". " + line);
}

// The agent's validator writes the names from the files the run read, never the model.
function skillsLine(names) {
  if (!isArray(names) || names.length === 0) return "";
  const words = names.map((name) => cleanLabel(name === "mongodb" ? "MongoDB basics" : name.replace(/^mongodb-/, "").replace(/-/g, " ")));
  return "\n\nMongoDB skill" + (words.length === 1 ? "" : "s") + " used: " + words.join(", ");
}

function isArray(value) {
  return Object.prototype.toString.call(value) === "[object Array]";
}

function renderResult(row, context) {
  const result = row.result;
  if (result === null || typeof result !== "object") throw new Error("renderResult: row.result is missing");
  const line = typeof row.alertLine === "string" && row.alertLine !== "" ? row.alertLine + "\n\n" : "";
  let head;
  if (row.resultKind === "finding") {
    head = line + "MongoDBot finding\n\nSummary: " + result.summary;
  } else if (row.resultKind === "unavailable") {
    let lead = "MongoDBot could not answer this.";
    if (row.unsolicited) {
      lead =
        row.workKind === "findings_delta"
          ? "MongoDBot could not finish explaining this finding. It stays open and will appear in the morning brief."
          : "MongoDBot could not finish this diagnosis. Reply to ask it to look again, or check the alert in Atlas.";
    }
    head = (row.unsolicited ? line : "") + lead + "\n\nSummary: " + result.summary;
  } else {
    head = result.summary;
  }

  let text = head;
  const cut = cutSources(result);
  const claims = claimLines(row, context, cut.marked);
  if (claims.length > 0) {
    let shown = 0;
    let block = "\n\nClaims:";
    while (shown < claims.length && text.length + block.length + claims[shown].length + 1 + NOTE_ROOM <= TELEGRAM_LIMIT) {
      block += "\n" + claims[shown];
      shown += 1;
    }
    text += block;
    if (shown < claims.length) {
      const hidden = claims.length - shown;
      text += "\n(" + hidden + " more claim" + (hidden === 1 ? "" : "s") + " not shown)";
    }
  }
  if (cut.gaps.length > 0) {
    const block = "\n\nNot covered:\n" + cut.gaps.map((gap) => "- " + gap).join("\n");
    text += text.length + block.length + NOTE_ROOM <= TELEGRAM_LIMIT ? block : "\n\n(coverage gaps not shown)";
  }
  if (result.handoff) {
    const block = "\n\nMongoDBot's suggestion: " + result.handoff;
    text += text.length + block.length + NOTE_ROOM <= TELEGRAM_LIMIT ? block : "\n\n(suggestion not shown)";
  }
  const skills = skillsLine(result.skillsUsed);
  return text.length + skills.length <= TELEGRAM_LIMIT ? text + skills : text;
}

function capText(text) {
  const value = String(text);
  return value.length > TELEGRAM_LIMIT ? value.slice(0, TELEGRAM_LIMIT - 3) + "..." : value;
}

module.exports = { renderResult, ownerMessageContaining, capText, TELEGRAM_LIMIT };
