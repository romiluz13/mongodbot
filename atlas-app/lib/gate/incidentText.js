"use strict";

const { localDate } = require("./zoneTime");

const LINE_CHARS = 240;
const LINES = 8;
const DAY_MS = 86400000;
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function oneLine(text) {
  return String(text).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\s]+/g, " ").trim();
}

const FILTER_PART = /("[^"]*"|'[^']*'|\w+\([^)]*\)|[^\s{}[\],:"']+(?::\d[^\s{}[\],]*)?)(\s*:)?/g;
const FIELD = /^["']?[$A-Za-z_][\w$.]*["']?$/;
// The directions and kinds of an index's keys, which are part of the index.
const INDEX_KEY = /^["']?(?:-?1|text|hashed|2d|2dsphere)["']?$/;

function maskedFilter(filter) {
  return filter.replace(FILTER_PART, (whole, part, colon) => (INDEX_KEY.test(part) || (colon && FIELD.test(part)) ? whole : "<value>" + (colon || "")));
}

// A quoted collection, dotted field or index name says what an advice is about; any other quoted text can be a value.
const QUOTED_NAME = /^(?:[\w$-]+(?:\.[\w$-]+)+|[\w$.-]+_(?:-?1|text|hashed|2dsphere))$/;
const unlessName = (whole, before, inside) => (QUOTED_NAME.test(inside) || whole === '"' || whole === "“" ? whole : before + "<value>");
const MEASURED = /^\s*(?:%|(?:ms|s|min|h|[KMGT]i?B|bytes)\b)/;
const COUNTED = /^\s*(?:(?:index|matching|scanned|examined|returned|slow|more|extra) )?(?:documents|docs|keys|entries|rows|queries|scans|reads|writes|operations|runs|times|ops)\b/;
// One number or a range of two; 054-1234567 is neither.
const FIGURE = /^(?:0|[1-9]\d*)(?:-[1-9]\d*)?$/;
const THOUSANDS = /^[1-9]\d{0,2}(?: \d{3})+$/;
// A number right after one of these names a person or a thing, whatever word follows it.
const SEPARATOR = "[\"']?\\s*(?:(?:no\\.?|nr\\.?|number|is|[#:=])\\s*)*$";
const ID_WORD = new RegExp("\\b(?:id|account|acct|customer|client|user|member|patient|order|invoice|card|phone|tel|mobile|passport|ssn)" + SEPARATOR, "i");
const ID_FIELD = new RegExp("(?:[a-z]I[dD]|_id)" + SEPARATOR);
const LONG_NUMBER = 7;
const ID_NUMBER = 4;
// "Documents per customer: 12000" counts something for each of them.
const FOR_EACH = /\b(?:per|each|every)\s+[\w."']+\s*[:=]\s*$/i;

function maskedNumber(digits, offset, text) {
  const rest = text.slice(offset + digits.length);
  if (/^\d{4}-\d\d(?:-\d\d)?$/.test(digits) || (FIGURE.test(digits) && MEASURED.test(rest))) return digits;
  const before = text.slice(offset > 40 ? offset - 40 : 0, offset);
  if ((ID_WORD.test(before) || ID_FIELD.test(before)) && !FOR_EACH.test(before)) return digits.length < ID_NUMBER ? digits : "<number>";
  return digits.length < LONG_NUMBER || (FIGURE.test(digits) && COUNTED.test(rest)) ? digits : "<number>";
}

// The groups of a payment card's number, which are 13 to 19 digits together.
function maskedCard(groups, offset, text) {
  const length = groups.replace(/\D/g, "").length;
  const rest = text.slice(offset + groups.length);
  return length < 13 || length > 19 || (THOUSANDS.test(groups) && (MEASURED.test(rest) || COUNTED.test(rest))) ? groups : "<number>";
}

function maskedProse(text) {
  return text
    .replace(/()"([^"]*)(?:"|$)/g, unlessName)
    .replace(/(^|[\s([=:,])'(.+?)'(?=$|[\s)\],.;:])/g, unlessName)
    .replace(/()[“‘]([^”’]*)(?:[”’]|$)/g, unlessName)
    .replace(/`([^`]*)`/g, (whole, inside) => (/^[\w$.-]+$/.test(inside) ? whole : "<value>"))
    .replace(/\b(?=\d*[a-f])(?=[a-f]*\d)[0-9a-f]{16,}\b|\b[0-9a-f]{24,}\b/gi, "<id>")
    .replace(/\+\d[\d\s().-]{6,}\d/g, (phone) => (/^\+\d+$/.test(phone) ? phone : "<number>"))
    .replace(/\b(?:0\d{1,3}[ -]\d{3}[ -]?\d{3,4}|\d{3}[ .-]\d{3}[ .-]\d{4})\b/g, "<number>")
    .replace(/\b\d{3,6}(?:[ -]\d{2,7}){2,5}\b/g, maskedCard)
    .replace(/\b\d(?:[\d-]*\d)?\b/g, maskedNumber);
}

// An IPv6 address, short or whole; a time of day has two colons and none side by side.
function maskedAddress(part, offset, text) {
  const beside = (text[offset - 1] || " ") + (text[offset + part.length] || " ");
  const colons = part.split(":").length - 1;
  if (/\w/.test(beside) || !/[0-9a-f]/i.test(part) || (part.indexOf("::") === -1 && colons < 5)) return part;
  return "<address>" + (/[^:]:$/.test(part) ? ":" : "");
}

const mixed = (part) => /\d/.test(part) && /[A-Za-z]/.test(part);
// Keys of the services an app uses, by the prefixes they are issued with; pk_status_1 is an index.
const prefixedKey = (whole) => (whole.split(/[-_]/).some((part) => part.length >= 10 && mixed(part)) ? "<token>" : whole);
// A word after "token" can be the name of an index or a plain word; a value mixes letters and digits in one long part.
const bearerKey = (whole, scheme, value) => (/\d/.test(value) || /[a-z][A-Z]/.test(value) ? scheme + " <token>" : whole);
const namedKey = (whole, name, value) => (value.split(/[-_]/).some((part) => part.length >= 10 && mixed(part)) ? name + " <value>" : whole);
const randomKey = (whole) => (/[a-z]/.test(whole) && /[A-Z]/.test(whole) && whole.split(/\d+/).length > 3 ? "<token>" : whole);

function maskedSecrets(text) {
  return text
    .replace(/\b((?:password|passwd|pwd|secret|token|api[ _-]?key)["']?\s*[:=]\s*)(?!-?1\b|["']?(?:text|hashed)\b)(?:"[^"]*"|'[^']*'|[^\s,;)}\]]+)/gi, "$1<value>")
    .replace(/\b(password|passwd|pwd)\s+(?=[^\s\d]*\d)(?=[^\sA-Za-z]*[A-Za-z])[^\s,;)}\]]+/gi, "$1 <value>")
    .replace(/\b(Bearer|Basic)\s+([\w.~+/=-]{8,})/gi, bearerKey)
    .replace(/\b(secret|token|api[ _-]?key)\s+([\w-]{10,})/gi, namedKey)
    .replace(/\beyJ[\w-]{8,}(?:\.[\w-]+)*/g, "<token>")
    .replace(/\b(?:gh[a-z]_|github_pat_|glpat-|xox[a-z]-|mdb_sa_)[\w-]{8,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "<token>")
    .replace(/\b(?:sk|pk|rk|pa|al)[-_][\w-]{8,}/g, prefixedKey)
    .replace(/\b[A-Za-z0-9]{20,}\b/g, randomKey);
}

// Everything from an opening brace to the one that closes it, or to the end of a cut text, is a filter; the rest is prose.
function maskedParts(text) {
  let out = "";
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "{" && depth++ === 0) {
      out += maskedProse(text.slice(start, i));
      start = i;
    } else if (text[i] === "}" && depth > 0 && --depth === 0) {
      out += maskedFilter(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  return out + (depth > 0 ? maskedFilter : maskedProse)(text.slice(start));
}

// What a run wrote can repeat a value it read, and these lines are kept and read again by later runs. A value written as plain words is not recognised.
function masked(text) {
  return maskedParts(
    maskedSecrets(oneLine(text).replace(/\bmongodb(?:\+srv)?:\/\/\S+/gi, "<address>"))
      .replace(/[^\s@<>"',;:()]+@[^\s@<>"',;:()]+/g, "<email>")
      .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, "<id>")
      .replace(/[0-9a-f:]{3,}(?:(?:\.\d{1,3}){3})?/gi, maskedAddress)
      .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "<address>")
  );
}

// "create-index on shop.orders"
function cardText(card) {
  const target = card.arguments && card.arguments.database ? " on " + [card.arguments.database, card.arguments.collection].filter(Boolean).join(".") : "";
  return oneLine(card.tool + target);
}

function cut(text, chars) {
  return text.length > chars ? text.slice(0, chars - 3) + "..." : text;
}

// "shard-00-01" of a host name or a node label; a name of another form keeps its first part.
function nodeLabel(name) {
  const host = String(name).split(".")[0];
  const label = /(?:shard|config)-\d+-\d+$/.exec(host);
  return label ? label[0] : host;
}

// "3 Dec", with the year only when it is not the year of `at`.
function dayText(ms, at, config) {
  const day = localDate(ms, config);
  const year = day.getUTCFullYear();
  return day.getUTCDate() + " " + MONTHS[day.getUTCMonth()] + (year === localDate(at, config).getUTCFullYear() ? "" : " " + year);
}

function clockText(ms, config) {
  return localDate(ms, config).toISOString().slice(11, 16);
}

function weekdayText(ms, config) {
  return WEEKDAYS[localDate(ms, config).getUTCDay()];
}

function wholeOf(value) {
  return value - (value % 1);
}

function spanText(ms) {
  const minutes = wholeOf(ms / 60000);
  if (minutes < 1) return "under a minute";
  const hours = wholeOf(minutes / 60);
  const rest = minutes % 60;
  return [hours > 0 ? hours + " h" : "", rest > 0 ? rest + " min" : ""].filter(Boolean).join(" ");
}

// The owner's calendar day, as 2026-12-26.
const localDay = (ms, config) => localDate(ms, config).toISOString().slice(0, 10);

module.exports = { localDay, LINE_CHARS, LINES, DAY_MS, oneLine, masked, cardText, cut, nodeLabel, dayText, clockText, weekdayText, wholeOf, spanText };
