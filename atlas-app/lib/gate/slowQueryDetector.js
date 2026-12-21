"use strict";

const { isArray } = require("./gateShared");
const { listClusterProcesses } = require("./vitalsDetector");
const { localStamp } = require("./zoneTime");

const DETECTOR = "slow_query";
const HOUR_MS = 60 * 60 * 1000;
const WINDOW_HOURS = 24;
// An App Services Function holds 350 MB and 300 s (https://www.mongodb.com/docs/atlas/app-services/functions.md, Constraints). A 20000-line answer can run to tens of MB,
// so each process is read in 4 h slices and every slice is folded into the counters before the next one is asked for.
const SLICE_HOURS = 4;
// The operation's documented maximum for nLogs.
const MAX_LINES = 20000;
const MAX_APP_CHARS = 60;
const SOURCE =
  "seen in the Atlas slow query log, which is a sample: Atlas chooses the threshold and may drop lines, so the counts are what Atlas kept, not a census";

function failureOf(read) {
  const out = { ok: false, kind: read.kind };
  if (read.status !== undefined) out.status = read.status;
  if (read.address !== undefined) out.address = read.address;
  if (read.retryAfterSeconds !== undefined) out.retryAfterSeconds = read.retryAfterSeconds;
  if (read.detail !== undefined) out.detail = read.detail;
  return out;
}

function firstKey(value) {
  return value !== null && typeof value === "object" && !isArray(value) ? Object.keys(value)[0] : undefined;
}

const isDocument = (value) => Object.prototype.toString.call(value) === "[object Object]";

// The fields a filter asks about and the operators on them, never a value. A sub-document without operators is a value.
function filterShape(filter) {
  if (!isDocument(filter)) return "";
  return Object.keys(filter)
    .sort()
    .map((key) => {
      const value = filter[key];
      if (key === "$and" || key === "$or" || key === "$nor") return key + "[" + (isArray(value) ? value.map(filterShape).sort().join("|") : "") + "]";
      if (key === "$elemMatch" || key === "$not") return key + "(" + filterShape(value) + ")";
      return isDocument(value) && Object.keys(value).every((name) => name.charAt(0) === "$") ? key + "{" + filterShape(value) + "}" : key;
    })
    .join(",");
}

function sortShape(sort) {
  return isDocument(sort) ? Object.keys(sort).map((key) => (typeof sort[key] === "number" ? key + ":" + sort[key] : key)).join(",") : "";
}

function commandShape(command) {
  const statement = (list) => (isArray(list) && list[0] ? list[0].q : undefined);
  const parts = [filterShape(command.filter || command.query || command.q || statement(command.updates) || statement(command.deletes)), sortShape(command.sort)];
  if (typeof command.key === "string") parts.push(command.key);
  const pipeline = isArray(command.pipeline) ? command.pipeline : [];
  pipeline.forEach((stage) => {
    const name = firstKey(stage);
    if (name === "$match") parts.push(name + "(" + filterShape(stage[name]) + ")");
    else if (name === "$sort") parts.push(name + "(" + sortShape(stage[name]) + ")");
    else if (pipeline.length > 1) parts.push(name);
  });
  return parts.filter(Boolean).join(";");
}

// djb2: the Functions scan rejects Math, and the id only has to be short and the same for the same shape.
function shortHash(text) {
  let hash = 5381;
  for (let i = 0; i < text.length; i++) hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
  return ("0000000" + hash.toString(16)).slice(-8);
}

// What the finding calls the operation: the command name, the first pipeline stage and an id of the query shape, never a value (a getMore is named after the command it continues).
// The id is the server's queryShapeHash where the line has one, else a hash of the fields and operators asked for.
function shapeOf(attr) {
  let command = attr.command;
  let prefix = "";
  if (firstKey(command) === "getMore" && attr.originatingCommand) {
    command = attr.originatingCommand;
    prefix = "getMore of ";
  }
  const kind = firstKey(command);
  if (!kind) return { label: "unknown command", stages: [], asks: "" };
  const stages = [];
  if (kind === "aggregate" && isArray(command.pipeline)) {
    command.pipeline.forEach((stage) => {
      const name = firstKey(stage);
      if (name) stages.push(name);
    });
  }
  const text = commandShape(command);
  const id = typeof attr.queryShapeHash === "string" ? attr.queryShapeHash.slice(0, 8).toLowerCase() : text ? shortHash(text) : "";
  return { label: prefix + kind + (stages.length > 0 ? " " + stages[0] : "") + (id ? " shape " + id : ""), stages, asks: text };
}

// The Automation Agent names itself with a version and a git hash; a new release must not start a new pattern.
function appOf(attr) {
  const name = typeof attr.appName === "string" ? attr.appName : "";
  return name.replace(/\s+\(.*$/, "").replace(/\s+v\d[\w.]*$/, "").slice(0, MAX_APP_CHARS);
}

function parseEntry(entry) {
  if (!entry || typeof entry.line !== "string") return null;
  let log;
  try {
    log = JSON.parse(entry.line);
  } catch (err) {
    return null;
  }
  const attr = log && log.attr;
  if (!attr || typeof attr.durationMillis !== "number") return null;
  const ns = typeof attr.ns === "string" ? attr.ns : entry.namespace;
  const t = log.t && typeof log.t.$date === "string" ? Date.parse(log.t.$date) : NaN;
  if (typeof ns !== "string" || isNaN(t)) return null;
  const shape = shapeOf(attr);
  return {
    ns,
    t,
    ms: attr.durationMillis,
    docs: typeof attr.docsExamined === "number" ? attr.docsExamined : null,
    returned: typeof attr.nreturned === "number" ? attr.nreturned : null,
    label: shape.label,
    stages: shape.stages,
    asks: shape.asks,
    app: appOf(attr),
    ctx: log.ctx,
    opid: attr.opid,
  };
}

function addLine(patterns, line, processId) {
  const key = line.ns + "|" + line.label + "|" + line.app;
  let pattern = patterns[key];
  if (!pattern) {
    pattern = { key, namespace: line.ns, command: line.label, stages: line.stages, asks: line.asks, app: line.app, ms: [], docs: [], returned: [], slowest: null, first: null, last: null };
    patterns[key] = pattern;
  }
  const sample = { t: line.t, process: processId, ms: line.ms };
  pattern.ms.push(line.ms);
  if (line.docs !== null) pattern.docs.push(line.docs);
  if (line.returned !== null) pattern.returned.push(line.returned);
  if (!pattern.slowest || sample.ms > pattern.slowest.ms) pattern.slowest = sample;
  if (!pattern.first || sample.t < pattern.first.t) pattern.first = sample;
  if (!pattern.last || sample.t >= pattern.last.t) pattern.last = sample;
}

// A line has an operation id in every real log seen; without one, process, time, namespace and duration stand in for it.
function dedupeKey(processId, line) {
  return line.opid === undefined ? processId + "|" + line.t + "|" + line.ns + "|" + line.ms : processId + "|" + line.t + "|" + line.ctx + "|" + line.opid;
}

// Reads every process of the watched cluster for the last 24 hours and folds the lines of the watched database into one counter per pattern.
// A slice asks for since and duration together; the Atlas CLI help for this API says "If you specify the since option, the duration starts at the date and time specified", and the operation page does not describe the pair.
// So a line outside its own slice is dropped and counted. The documentation does not say whether a slice's end is open, so a line seen twice counts once.
async function readSlowQueries(reader, config, at) {
  try {
    const listed = await listClusterProcesses({ reader }, config);
    if (!listed.ok) return failureOf(listed);
    if (listed.processes.length === 0) return { ok: false, kind: "no_processes" };
    const prefix = config.databaseName + ".";
    const start = at - WINDOW_HOURS * HOUR_MS;
    const patterns = {};
    const seen = {};
    const counts = { lineCount: 0, otherDatabaseLines: 0, unparsedLines: 0, outsideWindowLines: 0, cappedWindows: 0 };
    // Lines of the watched database that did not parse, by namespace; "" holds those that name none.
    const unread = {};
    for (const proc of listed.processes) {
      for (let slice = 0; slice < WINDOW_HOURS / SLICE_HOURS; slice++) {
        const since = start + slice * SLICE_HOURS * HOUR_MS;
        const until = since + SLICE_HOURS * HOUR_MS;
        const got = await reader.listSlowQueryLogs({ groupId: config.groupId, processId: proc.id, since, duration: SLICE_HOURS * HOUR_MS, nLogs: MAX_LINES });
        if (!got.ok) return failureOf(got);
        const entries = got.body && got.body.slowQueries;
        if (!isArray(entries)) return { ok: false, kind: "bad_response" };
        if (entries.length >= MAX_LINES) counts.cappedWindows++;
        entries.forEach((entry) => {
          const line = parseEntry(entry);
          if (!line) {
            counts.unparsedLines++;
            const ns = entry && typeof entry.namespace === "string" ? entry.namespace : "";
            if (ns === "" || ns.indexOf(prefix) === 0) unread[ns] = (unread[ns] || 0) + 1;
            return;
          }
          if (line.t < since || line.t > until) {
            counts.outsideWindowLines++;
            return;
          }
          const id = dedupeKey(proc.id, line);
          if (seen[id]) return;
          seen[id] = true;
          counts.lineCount++;
          if (line.ns.indexOf(prefix) !== 0) {
            counts.otherDatabaseLines++;
            return;
          }
          addLine(patterns, line, proc.id);
        });
      }
    }
    return { ok: true, body: Object.assign({ patterns: Object.keys(patterns).map((key) => patterns[key]), processCount: listed.processes.length, unread }, counts) };
  } catch (err) {
    return { ok: false, kind: "error", detail: err.message };
  }
}

function sortedNumbers(values) {
  return values.slice().sort((a, b) => a - b);
}

// The Functions scan rejects Math, so rounding half up is a remainder computation (values here are never negative).
function rounded(value) {
  const shifted = value + 0.5;
  return shifted - (shifted % 1);
}

function median(sorted) {
  const n = sorted.length;
  if (n === 0) return null;
  return rounded(n % 2 === 1 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2);
}

// Nearest rank: the smallest value that at least 95% of the lines are at or below.
function p95(sorted) {
  const rank = sorted.length * 95;
  return sorted[(rank - (rank % 100)) / 100 + (rank % 100 === 0 ? 0 : 1) - 1];
}

function sum(values) {
  let total = 0;
  values.forEach((value) => {
    total += value;
  });
  return total;
}

function summarize(pattern, config) {
  const ms = sortedNumbers(pattern.ms);
  const count = ms.length;
  const picked = [pattern.slowest, pattern.last === pattern.slowest ? pattern.first : pattern.last];
  const samples = [];
  picked.forEach((sample) => {
    if (sample && samples.indexOf(sample) === -1) samples.push(sample);
  });
  return {
    fingerprint: DETECTOR + ":" + pattern.namespace + ":" + pattern.command + ":" + pattern.app,
    count,
    totalMs: sum(ms),
    p95Ms: p95(ms),
    lastSeen: new Date(pattern.last.t),
    title:
      "Slow query pattern on " + pattern.namespace + ": " + pattern.command + ", " + count + " in " + WINDOW_HOURS + " h, median " + median(ms) + " ms, max " + ms[count - 1] + " ms" +
      " (" + (pattern.app ? "app " + pattern.app + ", " : "") + "Atlas slow query log, sampled)",
    evidence: {
      namespace: pattern.namespace,
      command: pattern.command,
      stages: pattern.stages,
      app: pattern.app,
      count,
      totalMs: sum(ms),
      medianMs: median(ms),
      p95Ms: p95(ms),
      maxMs: ms[count - 1],
      docsExaminedMedian: median(sortedNumbers(pattern.docs)),
      returnedMedian: median(sortedNumbers(pattern.returned)),
      docsExaminedObserved: pattern.docs.length,
      returnedObserved: pattern.returned.length,
      firstSeen: localStamp(pattern.first.t, config),
      lastSeen: localStamp(pattern.last.t, config),
      windowHours: WINDOW_HOURS,
      samples: samples.map((sample) => ({ at: localStamp(sample.t, config), process: sample.process, ms: sample.ms })),
      source: SOURCE,
    },
  };
}

const SHARE_MIN_LINES = 20;
const operationOf = (row) => row.evidence.command.replace(/ shape \w+$/, "");

// The one call, whatever its collection or query shape, that makes up at least half of the database's slow query lines.
function mostOf(rows) {
  const of = sum(rows.map((row) => row.count));
  if (of < SHARE_MIN_LINES) return null;
  const counts = {};
  rows.forEach((row) => {
    const key = operationOf(row) + "|" + row.evidence.app;
    counts[key] = counts[key] || { operation: operationOf(row), app: row.evidence.app, count: 0, of };
    counts[key].count += row.count;
  });
  const first = Object.keys(counts).map((key) => counts[key]).sort((a, b) => b.count - a.count)[0];
  return first.count * 2 >= of ? first : null;
}

// Raised: the top slowQueryTopN patterns by total time that reach slowQueryMinTotalMs, and any pattern with at least slowQueryP95MinLines lines whose p95 reaches slowQueryP95Ms.
// Atlas sets the log's threshold itself (and does not support its managed threshold on Search clusters), so no fixed number is assumed here.
// sustain holds every other pattern still in the log: a finding already raised for one stays open with these numbers, because only a pattern with no lines left is out of the log.
// A read that hit the 20000-line cap in some slice, or saw a line outside its slice, may have missed lines of any pattern, so it raises what it read and resolves nothing.
function detectSlowQueries(body, config) {
  if (!body || !isArray(body.patterns)) return { complete: false, candidates: [] };
  const rows = body.patterns
    .filter((pattern) => pattern.ms.length > 0)
    .map((pattern) => summarize(pattern, config))
    .sort((a, b) => b.totalMs - a.totalMs || (a.fingerprint < b.fingerprint ? -1 : 1));
  const most = mostOf(rows);
  if (most) rows.filter((row) => operationOf(row) === most.operation && row.evidence.app === most.app).forEach((row) => { row.evidence.mostOf = most; });
  const topIds = {};
  rows
    .filter((row) => row.totalMs >= config.slowQueryMinTotalMs)
    .slice(0, config.slowQueryTopN)
    .forEach((row) => {
      topIds[row.fingerprint] = true;
    });
  const raised = (row) => topIds[row.fingerprint] || (row.count >= config.slowQueryP95MinLines && row.p95Ms >= config.slowQueryP95Ms);
  const asCandidate = (row) => ({ fingerprint: row.fingerprint, severity: "info", title: row.title, evidence: row.evidence, lastSeen: row.lastSeen });
  const held = body.cappedWindows > 0 ? "capped slice: a slice returned all " + MAX_LINES + " lines" : body.outsideWindowLines > 0 ? "lines outside their slice window" : undefined;
  const stats = { lineCount: body.lineCount, otherDatabaseLines: body.otherDatabaseLines, unparsedLines: body.unparsedLines, outsideWindowLines: body.outsideWindowLines, cappedWindows: body.cappedWindows, processCount: body.processCount };
  if (held) stats.held = held;
  const unread = body.unread || {};
  const unreadCount = sum(Object.keys(unread).map((namespace) => unread[namespace]));
  const partial = [held, unreadCount > 0 ? unreadCount + (unreadCount === 1 ? " line" : " lines") + " could not be read and may be of " + config.databaseName : null].filter(Boolean).join("; ");
  const resolution = (finding) => (unread[""] || unread[finding.evidence.namespace] ? null : describeSlowQueryResolution(finding, null, config));
  return { complete: true, resolveAbsent: !held, resolution, candidates: rows.filter(raised).map(asCandidate), sustain: rows.filter((row) => !raised(row)).map(asCandidate), stats, facts: shapeLines(rows, partial).concat(most ? "most of them are one call: " + most.operation + (most.app ? " (app " + most.app + ")" : "") + ", " + most.count + " of " + most.of + " slow queries on " + config.databaseName : []) };
}

const SHAPES_KEPT = 5;

// The costliest shapes by total time, whether or not any of them is a finding.
function shapeLines(rows, gaps) {
  const partial = gaps ? "; partial read: " + gaps : "";
  if (rows.length === 0) return [(gaps ? "no readable" : "no") + " slow query lines in the last " + WINDOW_HOURS + " h (Atlas slow query log, sampled)" + partial];
  const seconds = (ms) => {
    const shifted = ms / 100 + 0.5;
    return (shifted - (shifted % 1)) / 10;
  };
  const head = rows.length + (rows.length === 1 ? " shape" : " shapes") + " in the last " + WINDOW_HOURS + " h, top " + (rows.length < SHAPES_KEPT ? rows.length : SHAPES_KEPT) + " by total time (Atlas slow query log, sampled)" + partial;
  return [head].concat(
    rows.slice(0, SHAPES_KEPT).map((row) => {
      const seen = row.evidence;
      const examined = seen.docsExaminedMedian === null ? "docs examined not reported" : "median " + seen.docsExaminedMedian + " docs examined";
      const returned = seen.returnedMedian === null ? "returned not reported" : (seen.docsExaminedMedian === null ? "median " : "") + seen.returnedMedian + " returned";
      return (
        seen.namespace + " " + seen.command + (seen.app ? " (app " + seen.app + ")" : "") + ": " + row.count + (row.count === 1 ? " time" : " times") + ", total " + seconds(row.totalMs) +
        " s, p95 " + row.p95Ms + " ms, max " + seen.maxMs + " ms, " + examined + ", " + returned
      );
    })
  );
}

// lastSeen is the time of the pattern's last log line, so the text says how long the pattern has been out of the log.
function describeSlowQueryResolution(finding, at, config) {
  const since = finding.lastSeen instanceof Date ? localStamp(finding.lastSeen, config) : null;
  return { observed: since ? "not in the slow query log since " + since : "not in the slow query log in the last " + WINDOW_HOURS + " h" };
}

module.exports = { DETECTOR, median, sortedNumbers, readSlowQueries, detectSlowQueries, describeSlowQueryResolution };
