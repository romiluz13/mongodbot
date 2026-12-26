"use strict";

const { STATE_DETECTORS, isArray } = require("./gateShared");
const { findingSubject } = require("./incidentMemory");
const { DAY_MS, clockText } = require("./incidentText");
const { localDate, zoneLabel } = require("./zoneTime");

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MOST = { critical: 20, batch: 10, targets: 20 };
const NAME_CHARS = 200;
const WINDOW_NAME_CHARS = 40;
const WINDOWS_TOLD = 3;
const NAMES_ROOM = 150;

const isObject = (value) => Object.prototype.toString.call(value) === "[object Object]";
const isName = (value, chars) => typeof value === "string" && value.trim() !== "" && value.length <= chars && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value);

function refuse(place, what) {
  throw new Error("gate config: workload" + place + " " + what);
}

function onlyKeys(value, keys, place) {
  if (!isObject(value)) refuse(place, "must be an object");
  Object.keys(value).forEach((key) => {
    if (keys.indexOf(key) === -1) refuse(place + "." + key, "is not a setting: use " + keys.slice(0, -1).join(", ") + " or " + keys[keys.length - 1]);
  });
}

function checkWindow(entry, place) {
  onlyKeys(entry, ["name", "days", "start", "end"], place);
  if (!isName(entry.name, WINDOW_NAME_CHARS)) refuse(place + ".name", "must be a name of 1 to " + WINDOW_NAME_CHARS + " characters on one line");
  ["start", "end"].forEach((key) => {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(entry[key])) refuse(place + "." + key, "must be a time such as 02:00");
  });
  if (entry.start === entry.end) refuse(place, "starts and ends at the same time");
  const { days } = entry;
  if (days !== undefined && !(isArray(days) && days.length > 0 && days.every((day) => DAYS.indexOf(day) !== -1))) refuse(place + ".days", "must be a list of Sun, Mon, Tue, Wed, Thu, Fri or Sat");
}

function checkTarget(entry, place) {
  onlyKeys(entry, ["namespace", "ms"], place);
  if (!isName(entry.namespace, NAME_CHARS) || !/^[^.]+\../.test(entry.namespace)) refuse(place + ".namespace", "must be database.collection");
  if (!(typeof entry.ms === "number" && entry.ms > 0)) refuse(place + ".ms", "must be a number of milliseconds above 0");
}

const CHECKS = {
  critical: (entry, place) => isName(entry, NAME_CHARS) || refuse(place, "must be a name of 1 to " + NAME_CHARS + " characters on one line"),
  batch: checkWindow,
  targets: checkTarget,
};

// What the owner says of the workload, or null. It is told beside a finding or an alert and orders equals; no severity, tell or time may depend on it.
function normalizeWorkload(raw) {
  if (raw === undefined) return null;
  const lists = Object.keys(CHECKS);
  onlyKeys(raw, lists, "");
  const card = {};
  lists.forEach((key) => {
    const list = raw[key] === undefined ? [] : raw[key];
    if (!isArray(list) || list.length > MOST[key]) refuse("." + key, "must be a list of at most " + MOST[key]);
    list.forEach((entry, i) => CHECKS[key](entry, "." + key + "[" + i + "]"));
    card[key] = list;
  });
  return card;
}

const hoursOf = (entry) => entry.start + " to " + entry.end;

// The batch windows a time is in. One over midnight belongs to the day it starts on.
function windowsAt(config, ms) {
  const clock = clockText(ms, config);
  const today = localDate(ms, config).getUTCDay();
  const runsOn = (entry, day) => !entry.days || entry.days.indexOf(DAYS[day]) !== -1;
  return config.workload.batch.filter((entry) => {
    if (entry.start < entry.end) return runsOn(entry, today) && clock >= entry.start && clock < entry.end;
    return (runsOn(entry, today) && clock >= entry.start) || (runsOn(entry, (today + 6) % 7) && clock < entry.end);
  });
}

const windowText = (entry, whose) => "inside " + whose + " batch window " + entry.name + ", " + hoursOf(entry);

const namespaceOf = (finding) => (finding.evidence && typeof finding.evidence.namespace === "string" ? finding.evidence.namespace : null);

function isCritical(config, namespace) {
  return config.workload.critical.some((name) => name === namespace || name === namespace.slice(namespace.indexOf(".") + 1));
}

// Whether a finding is about a collection the owner marked critical, which orders findings that are otherwise equal.
const isCriticalFinding = (config) => (finding) => Boolean(config.workload) && namespaceOf(finding) !== null && isCritical(config, namespaceOf(finding));

const targetsOf = (config, namespace) => config.workload.targets.filter((target) => target.namespace === namespace);
const unique = (values) => values.filter((value, i) => value !== null && values.indexOf(value) === i).sort();

// For the run an alert or a finding starts. openings: { at, was }, what began and when; `was` ends in its verb.
function runLines(config, openings, findings) {
  const windows = openings.map((opening) => windowsAt(config, opening.at).map((entry) => opening.was.charAt(0).toUpperCase() + opening.was.slice(1) + " " + windowText(entry, "the owner's") + "."));
  const collections = unique(findings.map(namespaceOf)).map((namespace) =>
    (isCritical(config, namespace) ? ["The owner marked " + namespace + " as critical."] : []).concat(targetsOf(config, namespace).map((target) => "The owner's target for " + namespace + " is " + target.ms + " ms."))
  );
  return [].concat.apply([], windows.concat(collections));
}

// For the morning brief, about its open findings. A window is told on the day after, not each morning the finding stays open.
function briefLines(config, findings, at) {
  if (!config.workload) return [];
  const lately = findings.filter((finding) => STATE_DETECTORS.indexOf(finding.detector) !== -1 && at - finding.firstSeen.getTime() < DAY_MS);
  const windowsOf = (finding) => windowsAt(config, finding.firstSeen.getTime()).map((entry) => findingSubject(finding) + " was found " + windowText(entry, "your"));
  const windows = [].concat.apply([], lately.map(windowsOf));
  const namespaces = unique(findings.map(namespaceOf));
  const critical = namespaces.filter((namespace) => isCritical(config, namespace));
  const targets = [].concat.apply([], namespaces.map((namespace) => targetsOf(config, namespace)));
  return windows
    .slice(0, WINDOWS_TOLD)
    .concat(critical.length > 0 ? "open findings on collections you marked critical: " + named(critical) : [], targets.length > 0 ? "your target for " + named(targets.map((target) => target.namespace + " is " + target.ms + " ms")) : [])
    .map((text) => "Your workload: " + text + ".");
}

// As many names as fit a line whole, then a count of the others.
function named(names) {
  let kept = names.length;
  while (kept > 1 && names.slice(0, kept).join(", ").length > NAMES_ROOM) kept--;
  return names.slice(0, kept).join(", ") + (kept < names.length ? " and " + (names.length - kept) + " more" : "");
}

// For the agent's fact sheet.
function factLines(config) {
  const { critical, batch, targets } = config.workload;
  return [].concat(
    critical.length > 0 ? "critical collections: " + named(critical) : [],
    targets.length > 0 ? "latency targets: " + named(targets.map((target) => target.namespace + " " + target.ms + " ms")) : [],
    batch.map((entry) => "batch window " + entry.name + ": " + (entry.days ? entry.days.join(", ") : "every day") + " " + hoursOf(entry) + " " + zoneLabel(config))
  );
}

module.exports = { normalizeWorkload, isCriticalFinding, runLines, briefLines, factLines };
