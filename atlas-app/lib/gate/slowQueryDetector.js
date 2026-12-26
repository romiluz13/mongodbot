"use strict";

const { isArray } = require("./gateShared");
const { listClusterProcesses } = require("./vitalsDetector");
const { localStamp } = require("./zoneTime");
const { oneLine } = require("./incidentText");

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
  "seen in the Atlas slow query log, which is a sample: Atlas chooses the threshold and may drop lines, so the counts are what Atlas kept, not a census; since MongoDB 8.0 the threshold counts working time, so a query that only waits may be missing";
// MongoDB's own agents, Atlas Search, and the MCP server the agent reads through. Their work is real, but it is not the owner's query to fix.
const OWN_APPS = /^(mongot\b|MongoDB (Automation|Monitoring|CPS|MCP Server)\b)/;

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
// The id is the server's queryShapeHash where the line has one, else a hash of the fields and operators asked for. A shard's line has it inside the command its router sent.
function shapeOf(attr) {
  let command = attr.command;
  let prefix = "";
  if (firstKey(command) === "getMore" && attr.originatingCommand) {
    command = attr.originatingCommand;
    prefix = "getMore of ";
  }
  const kind = firstKey(command);
  if (!kind) return { label: "unknown command", stages: [], asks: "", hash: null, formerLabel: null };
  const stages = [];
  if (kind === "aggregate" && isArray(command.pipeline)) {
    command.pipeline.forEach((stage) => {
      const name = firstKey(stage);
      if (name) stages.push(name);
    });
  }
  const text = commandShape(command);
  const hash = [attr.queryShapeHash, command.originalQueryShapeHash].filter((value) => typeof value === "string")[0] || null;
  const id = hash ? hash.slice(0, 8).toLowerCase() : text ? shortHash(text) : "";
  const labelled = (shape) => prefix + kind + (stages.length > 0 ? " " + stages[0] : "") + (shape ? " shape " + shape : "");
  // A shard's line was named by its fields before its router's hash was read.
  const formerLabel = hash && typeof attr.queryShapeHash !== "string" ? labelled(text ? shortHash(text) : "") : null;
  return { label: labelled(id), stages, asks: text, hash, formerLabel };
}

// The Automation Agent names itself with a version and a git hash; a new release must not start a new pattern.
function appOf(name) {
  return (typeof name === "string" ? name : "").replace(/\s+\(.*$/, "").replace(/\s+v\d[\w.]*$/, "").slice(0, MAX_APP_CHARS);
}

const childrenOf = (value) => (isDocument(value) ? Object.keys(value).map((key) => value[key]) : []);
const amount = (value) => (typeof value === "number" && value > 0 ? value : 0);
const queuedMs = (queues, name) => (isDocument(queues) && isDocument(queues[name]) ? amount(queues[name].totalTimeQueuedMicros) / 1000 : 0);

const WAITS = {
  tickets: "waiting for an execution ticket",
  locks: "waiting for a lock",
  flowControl: "waiting for flow control",
  writeConcern: "waiting for write concern",
  entry: "waiting for entry to the server",
  shards: "waiting for other shards",
};

// Where the time of one run went, in ms, or null before MongoDB 8.0, whose lines carry no workingMillis: its absence says nothing.
// The server takes tickets, locks and flow control out of workingMillis and leaves the other three in (src/mongo/db/curop.cpp, _sumBlockedTimeTotal), so those are added here.
function timeOf(attr) {
  if (typeof attr.workingMillis !== "number") return null;
  const waits = {
    tickets: queuedMs(attr.queues, "execution"),
    locks: sum(childrenOf(attr.locks).map((type) => sum(childrenOf(type && type.timeAcquiringMicros).map(amount)))) / 1000,
    flowControl: isDocument(attr.flowControl) ? amount(attr.flowControl.timeAcquiringMicros) / 1000 : 0,
    writeConcern: amount(attr.waitForWriteConcernDurationMillis),
    entry: queuedMs(attr.queues, "ingress"),
    shards: amount(attr.remoteOpWaitMillis),
  };
  const waiting = amount(attr.durationMillis - attr.workingMillis) + waits.writeConcern + waits.entry + waits.shards;
  return { working: attr.workingMillis, waiting: waiting < attr.durationMillis ? waiting : attr.durationMillis, waits };
}

const isOwnProgram = (appName) => OWN_APPS.test(appName);

function isOwnTraffic(attr) {
  const command = firstKey(attr.command);
  return isOwnProgram(attr.appName) || (attr.isFromUserConnection === false && typeof command === "string" && command.charAt(0) === "_");
}

// A router (mongos) logs the same query as its shards, with their work as its own waiting. svc is on the lines of MongoDB 8.0 and later.
const isRouter = (log, proc) => log.svc === "R" || proc.typeName === "SHARD_MONGOS";

function parseEntry(entry, proc) {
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
    keys: typeof attr.keysExamined === "number" ? attr.keysExamined : null,
    returned: typeof attr.nreturned === "number" ? attr.nreturned : null,
    own: isOwnTraffic(attr),
    router: isRouter(log, proc),
    time: timeOf(attr),
    disk: isDocument(attr.storage) && isDocument(attr.storage.data) ? attr.storage.data : {},
    scan: typeof attr.planSummary === "string" && /\bCOLLSCAN\b/.test(attr.planSummary),
    conflicted: amount(attr.writeConflicts) > 0,
    label: shape.label,
    formerLabel: shape.formerLabel,
    stages: shape.stages,
    asks: shape.asks,
    hash: shape.hash,
    app: appOf(attr.appName),
    ctx: log.ctx,
    opid: attr.opid,
  };
}

function addLine(patterns, line, processId) {
  const key = line.ns + "|" + line.label + "|" + line.app;
  const slot = (line.own ? "own|" : "") + (line.router ? "router|" : "") + key;
  let pattern = patterns[slot];
  if (!pattern) {
    pattern = { key, namespace: line.ns, command: line.label, formerCommand: line.formerLabel, stages: line.stages, asks: line.asks, hash: line.hash, app: line.app, own: line.own, router: line.router, ms: [], docs: [], keys: [], returned: [], times: [], scans: 0, scanDocs: [], conflictMs: 0, diskReadMs: 0, diskReadBytes: 0, slowest: null, first: null, last: null };
    patterns[slot] = pattern;
  }
  const sample = { t: line.t, process: processId, ms: line.ms };
  pattern.ms.push(line.ms);
  if (line.docs !== null) pattern.docs.push(line.docs);
  if (line.keys !== null) pattern.keys.push(line.keys);
  if (line.returned !== null) pattern.returned.push(line.returned);
  if (line.time !== null) pattern.times.push(line.time);
  if (line.scan) {
    pattern.scans++;
    pattern.scanDocs.push(amount(line.docs));
  }
  pattern.diskReadMs += amount(line.disk.timeReadingMicros) / 1000;
  pattern.diskReadBytes += amount(line.disk.bytesRead);
  if (line.conflicted) pattern.conflictMs += line.ms;
  if (!pattern.slowest || sample.ms > pattern.slowest.ms) pattern.slowest = sample;
  if (!pattern.first || sample.t < pattern.first.t) pattern.first = sample;
  if (!pattern.last || sample.t >= pattern.last.t) pattern.last = sample;
}

// The operation without its shape id; a shard logs an update or a delete by its statement, whose first field is q.
const operationIn = (pattern) => pattern.command.replace(/ shape \w+$/, "").replace(/^getMore of /, "").replace(/^(update|delete|q)$/, "write");

// A shard of MongoDB 9.0.9 names the query as its router does; without that name, the same operation on the same fields stands in for it.
function sameQuery(a, b) {
  if (a.namespace !== b.namespace || a.app !== b.app) return false;
  return a.hash && b.hash ? a.hash === b.hash : operationIn(a) === operationIn(b) && a.asks === b.asks;
}

const fingerprintOf = (pattern, command) => DETECTOR + ":" + pattern.namespace + ":" + command + ":" + pattern.app;

// The router's own counts of documents, keys and scans are 0: the shards' lines hold them, and their time is already in the router's.
function carryWork(router, shards) {
  ["docs", "keys", "scanDocs"].forEach((name) => {
    if (shards.some((shard) => shard[name].length > 0)) router[name] = shards.reduce((all, shard) => all.concat(shard[name]), []);
  });
  ["scans", "diskReadMs", "diskReadBytes"].forEach((name) => {
    router[name] = sum(shards.map((shard) => shard[name]));
  });
  router.shardRuns = sum(shards.map((shard) => shard.ms.length));
}

// The shards' share of the router's time, in percent, from which their lines stand for the query. A share near half crosses it from day to day,
// so a name whose finding is not resolved keeps the query until the share is clearly past.
const SHARDS_FROM = 50;
const ROUTER_HELD_TO = 60;
const SHARDS_HELD_FROM = 40;

function shardsStandFor(routers, shards, isHeld) {
  if (shards.length === 0) return false;
  const held = (some) => some.some((pattern) => [pattern.command, pattern.formerCommand].some((command) => command && isHeld(fingerprintOf(pattern, command))));
  const timeOfAll = (some) => sum(some.map((pattern) => sum(pattern.ms)));
  const share = (timeOfAll(shards) * 100) / timeOfAll(routers);
  if (held(routers) === held(shards)) return share >= SHARDS_FROM;
  return held(routers) ? share > ROUTER_HELD_TO : share >= SHARDS_HELD_FROM;
}

// Each query once. The shards' lines stand for it when they hold about half of the router's time or more; a few of many runs do not show the work,
// so then the router's do, with what the shards logged. moved says where the findings on the names left out are listed now.
function onceEach(patterns, isHeld) {
  const groups = [];
  const byTime = patterns.filter((pattern) => pattern.router).sort((a, b) => sum(b.ms) - sum(a.ms));
  byTime.forEach((router) => {
    const group = groups.filter((one) => sameQuery(one.routers[0], router))[0];
    if (group) group.routers.push(router);
    else groups.push({ routers: [router], shards: [] });
  });
  let kept = [];
  const moved = {};
  const move = (from, command, to, observed) => (moved[fingerprintOf(from, command)] = { to: to.map((pattern) => fingerprintOf(pattern, pattern.command)), observed });
  patterns.filter((pattern) => !pattern.router).forEach((shard) => {
    const group = groups.filter((one) => sameQuery(one.routers[0], shard))[0];
    if (group) group.shards.push(shard);
    else kept.push(shard);
  });
  let routerLines = 0;
  groups.forEach(({ routers, shards }) => {
    if (shardsStandFor(routers, shards, isHeld)) {
      routerLines += sum(routers.map((router) => router.ms.length));
      routers.forEach((router) => move(router, router.command, shards, "now listed under the shards' own lines"));
      kept = kept.concat(shards);
      return;
    }
    if (shards.length > 0) carryWork(routers[0], shards);
    shards.forEach((shard) => [shard.command, shard.formerCommand].filter(Boolean).forEach((command) => move(shard, command, [routers[0]], "now listed under the router's lines")));
    kept = kept.concat(routers);
  });
  kept.filter((pattern) => pattern.formerCommand).forEach((pattern) => move(pattern, pattern.formerCommand, [pattern], "now listed under the server's own name for the query"));
  return { patterns: kept, routerLines, moved };
}

// A line has an operation id in every real log seen; without one, process, time, namespace and duration stand in for it.
function dedupeKey(processId, line) {
  return line.opid === undefined ? processId + "|" + line.t + "|" + line.ns + "|" + line.ms : processId + "|" + line.t + "|" + line.ctx + "|" + line.opid;
}

// Reads every process of the watched cluster for the last 24 hours and folds the lines of the watched database into one counter per pattern.
// A slice asks for since and duration together; the Atlas CLI help for this API says "If you specify the since option, the duration starts at the date and time specified", and the operation page does not describe the pair.
// So a line outside its own slice is dropped and counted. The documentation does not say whether a slice's end is open, so a line seen twice counts once.
async function readSlowQueries(reader, config, at, collections) {
  try {
    const listed = await listClusterProcesses({ reader }, config);
    if (!listed.ok) return failureOf(listed);
    if (listed.processes.length === 0) return { ok: false, kind: "no_processes" };
    const prefix = config.databaseName + ".";
    const start = at - WINDOW_HOURS * HOUR_MS;
    const patterns = {};
    const seen = {};
    const counts = { lineCount: 0, otherDatabaseLines: 0, unparsedLines: 0, outsideWindowLines: 0, cappedWindows: 0, ownLines: 0 };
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
          const line = parseEntry(entry, proc);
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
          if (line.own) counts.ownLines++;
          addLine(patterns, line, proc.id);
        });
      }
    }
    const all = Object.keys(patterns).map((slot) => patterns[slot]);
    const unresolved = collections ? await collections.findings.find({ detector: DETECTOR, state: { $ne: "resolved" } }).toArray() : [];
    const heldIds = unresolved.map((finding) => finding._id);
    const isHeld = (id) => heldIds.indexOf(id) !== -1;
    const owners = onceEach(all.filter((pattern) => !pattern.own), isHeld);
    const own = onceEach(all.filter((pattern) => pattern.own), isHeld).patterns;
    return { ok: true, body: Object.assign({ patterns: owners.patterns, routerLines: owners.routerLines, moved: owners.moved, heldIds, own, processCount: listed.processes.length, unread }, counts) };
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

const percent = (part, whole) => rounded((part * 100) / whole);

// Far more documents or index keys examined than the answer needed.
function readsFar(examined, returned, runs) {
  return examined >= 1000 * runs && examined >= 100 * (returned > 1 ? returned : 1);
}

// The larger of the two counts: a count over an index examines keys and no document.
function examinedBy(pattern) {
  const docs = sum(pattern.docs);
  const keys = sum(pattern.keys);
  return keys > docs ? { count: keys, unit: "index keys" } : { count: docs, unit: "documents" };
}

// Whether the pattern does enough work to be the thing others wait behind. A few scans among many runs explain nothing.
function isHeavy(pattern) {
  const runs = pattern.ms.length;
  const scans = sum(pattern.scanDocs) >= 100 * runs && pattern.scanDocs.some((docs) => docs >= 1000);
  return scans || readsFar(examinedBy(pattern).count, sum(pattern.returned), runs);
}

const FEW_SCANS = 10;
const byShards = (runs) => "in the " + runs + (runs === 1 ? " run" : " runs") + " the shards logged";

// The verdict on where the time went, short for the title and with its reason for the evidence, or nothing when the counters show neither.
// workingMillis is in whole milliseconds, so waiting has to outweigh one lost millisecond a run as well.
function verdictOf(pattern, totalMs, waitingMs, waited) {
  const runs = pattern.ms.length;
  const waitingShare = percent(waitingMs, totalMs) + "% of the logged time was waiting.";
  const onShards = percent(waitingMs, totalMs) + "% of the logged time was waiting for other shards to answer. They did that work, so look at this query's plan there first.";
  if ((waitingMs - runs) * 2 >= totalMs && isHeavy(pattern)) {
    const examined = examinedBy(pattern);
    const perRun = rounded(examined.count / (pattern.shardRuns || runs)) + " " + examined.unit + " per ";
    return {
      spends: "heavy, and also " + waited,
      reading:
        "It examined " + perRun + (pattern.shardRuns ? "run " + byShards(pattern.shardRuns) : "logged run") + ", and " +
        (waited === WAITS.shards ? onShards : waitingShare + " A query this heavy can wait behind copies of itself, so the waiting does not clear it."),
    };
  }
  if ((waitingMs - runs) * 2 >= totalMs && waited === WAITS.shards) {
    return {
      spends: "time mostly spent on other shards",
      reading: onShards,
    };
  }
  if ((waitingMs - runs) * 2 >= totalMs) {
    const stray = !pattern.shardRuns && pattern.scans > 0 && pattern.scans * FEW_SCANS <= runs;
    return {
      spends: "mostly " + waited,
      reading: waitingShare + " Look for the work it waits behind first." + (stray ? " " + pattern.scans + " of " + runs + " logged runs scanned the collection, too few to explain it." : ""),
    };
  }
  if (pattern.conflictMs * 2 >= totalMs) {
    return {
      spends: "mostly in runs that hit write conflicts",
      reading: percent(pattern.conflictMs, totalMs) + "% of the logged time was in runs that hit write conflicts. The log counts their retries as working, so this query may be waiting for other writes.",
    };
  }
  if ((totalMs - waitingMs) * 2 <= totalMs || pattern.times.every((time) => time.working === 0)) return {};
  const disk = pattern.diskReadMs * 2 >= totalMs ? " " + percent(pattern.diskReadMs, totalMs) + "% of the logged time was reading from disk." : "";
  return { spends: "mostly working", reading: "The server counted " + percent(totalMs - waitingMs, totalMs) + "% of the logged time as working." + disk };
}

// What the pattern spends its time on. Only a pattern whose every line carries working time is judged.
function spendingOf(pattern) {
  const totalMs = sum(pattern.ms);
  if (pattern.times.length < pattern.ms.length || totalMs === 0) return {};
  const waitingMs = sum(pattern.times.map((time) => time.waiting));
  const causes = Object.keys(WAITS)
    .map((name) => ({ name, ms: sum(pattern.times.map((time) => time.waits[name])) }))
    .filter((cause) => cause.ms >= 1)
    .sort((a, b) => b.ms - a.ms);
  const waitedForMs = {};
  causes.forEach((cause) => {
    waitedForMs[cause.name] = rounded(cause.ms);
  });
  const waited = causes.length > 0 && causes[0].ms * 2 >= waitingMs ? WAITS[causes[0].name] : "waiting, the log does not say for what";
  return Object.assign(
    { workingMs: sum(pattern.times.map((time) => time.working)), waitingMs: rounded(waitingMs), waitingPercent: percent(waitingMs, totalMs), waitedForMs },
    verdictOf(pattern, totalMs, waitingMs, waited)
  );
}

function summarize(pattern, config) {
  const ms = sortedNumbers(pattern.ms);
  const count = ms.length;
  const spending = spendingOf(pattern);
  // Any client names itself, so its name must not add lines to a text; the fingerprint keeps the name as it was logged.
  const app = oneLine(pattern.app);
  const picked = [pattern.slowest, pattern.last === pattern.slowest ? pattern.first : pattern.last];
  const samples = [];
  picked.forEach((sample) => {
    if (sample && samples.indexOf(sample) === -1) samples.push(sample);
  });
  return {
    fingerprint: fingerprintOf(pattern, pattern.command),
    count,
    totalMs: sum(ms),
    p95Ms: p95(ms),
    lastSeen: new Date(pattern.last.t),
    title:
      "Slow query pattern on " + pattern.namespace + ": " + pattern.command + ", " + count + " in " + WINDOW_HOURS + " h, median " + median(ms) + " ms, max " + ms[count - 1] + " ms" + (spending.spends ? ", " + spending.spends : "") +
      " (" + (app ? "app " + app + ", " : "") + "Atlas slow query log, sampled)",
    evidence: Object.assign({
      namespace: pattern.namespace,
      command: pattern.command,
      stages: pattern.stages,
      app,
      count,
      totalMs: sum(ms),
      medianMs: median(ms),
      p95Ms: p95(ms),
      maxMs: ms[count - 1],
      docsExaminedMedian: median(sortedNumbers(pattern.docs)),
      keysExaminedMedian: median(sortedNumbers(pattern.keys)),
      returnedMedian: median(sortedNumbers(pattern.returned)),
      docsExaminedObserved: pattern.docs.length,
      returnedObserved: pattern.returned.length,
      collectionScans: pattern.scans,
      diskReadMs: rounded(pattern.diskReadMs),
      diskReadBytes: pattern.diskReadBytes,
      firstSeen: localStamp(pattern.first.t, config),
      lastSeen: localStamp(pattern.last.t, config),
      windowHours: WINDOW_HOURS,
      samples: samples.map((sample) => ({ at: localStamp(sample.t, config), process: sample.process, ms: sample.ms })),
      source: SOURCE,
    }, pattern.shardRuns ? { shardRunsLogged: pattern.shardRuns } : {}, spending),
  };
}

const LEFT_OUT = DETECTOR + ":left_out:";
const LEFT_OUT_SHARE = 4;
const APPS_NAMED = 3;
const APP_NAMED_CHARS = 40;

// Why the time left out is not worth a finding, or null when it is.
function leftOutCleared(ms, total, config) {
  const subject = "slow queries under the names of MongoDB's own tools";
  if (ms === 0) return "no " + subject + " in the last " + WINDOW_HOURS + " h";
  if (ms * LEFT_OUT_SHARE < total) return subject + " hold less than a quarter of the logged time";
  if (ms < config.slowQueryMinTotalMs) return subject + " took " + (ms / 1000).toFixed(1) + " s in the last " + WINDOW_HOURS + " h, less than the " + (config.slowQueryMinTotalMs / 1000).toFixed(1) + " s this check asks for";
  return null;
}

// Any client can take the name of one of MongoDB's own tools, so a large share of the time left out under such names is said, not only counted.
function leftOutFinding(own, rows, config) {
  const ms = sum(own.map((pattern) => sum(pattern.ms)));
  const total = ms + sum(rows.map((row) => row.totalMs));
  if (leftOutCleared(ms, total, config) !== null) return [];
  const byApp = {};
  own.forEach((pattern) => {
    const app = oneLine(pattern.app).slice(0, APP_NAMED_CHARS) || "none (internal commands)";
    byApp[app] = (byApp[app] || 0) + sum(pattern.ms);
  });
  const apps = Object.keys(byApp).sort((a, b) => byApp[b] - byApp[a]);
  const lines = sum(own.map((pattern) => pattern.ms.length));
  const last = own.reduce((t, pattern) => (pattern.last.t > t ? pattern.last.t : t), 0);
  return [{
    fingerprint: LEFT_OUT + config.databaseName,
    severity: "info",
    title:
      percent(ms, total) + "% of the slow query time on " + config.databaseName + " in " + WINDOW_HOURS + " h is not ranked: " + lines + " lines, " + (ms / 1000).toFixed(1) + " s, from apps named " + apps.slice(0, APPS_NAMED).join(", ") +
      (apps.length > APPS_NAMED ? " and " + (apps.length - APPS_NAMED) + " more" : "") + ". MongoDB's own tools use such names, but any client can: check them if you did not expect this (Atlas slow query log, sampled)",
    // totalMs is the time that is ranked, which is what the load shares of the owner's queries are taken from.
    evidence: { leftOutPercent: percent(ms, total), leftOutMs: ms, lines, apps, windowHours: WINDOW_HOURS, totalMs: 0, source: SOURCE },
    lastSeen: new Date(last),
  }];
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
  const stats = { lineCount: body.lineCount, otherDatabaseLines: body.otherDatabaseLines, unparsedLines: body.unparsedLines, outsideWindowLines: body.outsideWindowLines, cappedWindows: body.cappedWindows, ownLines: body.ownLines, routerLines: body.routerLines, processCount: body.processCount };
  if (held) stats.held = held;
  const unread = body.unread || {};
  const unreadCount = sum(Object.keys(unread).map((namespace) => unread[namespace]));
  const partial = [held, unreadCount > 0 ? unreadCount + (unreadCount === 1 ? " line" : " lines") + " could not be read and may be of " + config.databaseName : null].filter(Boolean).join("; ");
  const candidates = rows.filter(raised).map(asCandidate);
  const isOpen = (id) => candidates.some((row) => row.fingerprint === id) || (body.heldIds || []).indexOf(id) !== -1;
  const resolution = (finding) => {
    if (finding._id === LEFT_OUT + config.databaseName) {
      const ms = sum((body.own || []).map((pattern) => sum(pattern.ms)));
      return unreadCount > 0 ? null : { observed: leftOutCleared(ms, ms + sum(rows.map((row) => row.totalMs)), config) };
    }
    if (unread[""] || unread[finding.evidence.namespace]) return null;
    const moved = (body.moved || {})[finding._id];
    if (moved) return Object.assign({ observed: moved.observed }, moved.to.some(isOpen) ? { quiet: true } : {});
    return describeSlowQueryResolution(finding, null, config);
  };
  return { complete: true, resolveAbsent: !held, resolution, candidates: candidates.concat(leftOutFinding(body.own || [], rows, config)), sustain: rows.filter((row) => !raised(row)).map(asCandidate), stats, facts: shapeLines(rows, partial, body).concat(most ? "most of them are one call: " + most.operation + (most.app ? " (app " + most.app + ")" : "") + ", " + most.count + " of " + most.of + " slow queries on " + config.databaseName : []) };
}

const SHAPES_KEPT = 5;

// The costliest shapes by total time, whether or not any of them is a finding.
function shapeLines(rows, gaps, { ownLines, routerLines }) {
  // An older server's lines carry no working time, and there the threshold counts the whole duration.
  const newer = rows.length === 0 || rows.some((row) => row.evidence.workingMs !== undefined);
  const limits =
    (gaps ? "; partial read: " + gaps : "") + (newer ? "; on 8.0+ a query that only waits may be missing" : "") +
    (ownLines > 0 ? "; " + ownLines + (ownLines === 1 ? " line" : " lines") + " of MongoDB's own tools left out" : "");
  if (rows.length === 0) return [(gaps ? "no readable" : "no") + " slow query lines in the last " + WINDOW_HOURS + " h (Atlas slow query log, sampled)" + limits];
  const seconds = (ms) => {
    const shifted = ms / 100 + 0.5;
    return (shifted - (shifted % 1)) / 10;
  };
  const head = rows.length + (rows.length === 1 ? " shape" : " shapes") + " in the last " + WINDOW_HOURS + " h, top " + (rows.length < SHAPES_KEPT ? rows.length : SHAPES_KEPT) + " by total time (Atlas slow query log, sampled)" + limits;
  const routers = routerLines > 0 ? routerLines + (routerLines === 1 ? " line" : " lines") + " of the cluster's routers (mongos) left out: the shards' own lines show the same work" : [];
  return [head].concat(
    routers,
    rows.slice(0, SHAPES_KEPT).map((row) => {
      const seen = row.evidence;
      const keys = seen.keysExaminedMedian > seen.docsExaminedMedian ? " and " + seen.keysExaminedMedian + " index keys" : "";
      const examined = seen.docsExaminedMedian === null ? "docs examined not reported" : "median " + seen.docsExaminedMedian + " docs" + keys + " examined" + (seen.shardRunsLogged ? " " + byShards(seen.shardRunsLogged) : "");
      const returned = seen.returnedMedian === null ? "returned not reported" : (seen.docsExaminedMedian === null ? "median " : "") + seen.returnedMedian + " returned";
      return (
        seen.namespace + " " + seen.command + (seen.app ? " (app " + seen.app + ")" : "") + ": " + row.count + (row.count === 1 ? " time" : " times") + (seen.spends ? ", " + seen.spends : "") + ", total " + seconds(row.totalMs) +
        " s, p95 " + row.p95Ms + " ms, max " + seen.maxMs + " ms, " + examined + ", " + returned
      );
    })
  );
}

// lastSeen is the time of the pattern's last log line, so the text says how long the pattern has been out of the log.
function describeSlowQueryResolution(finding, at, config) {
  if (OWN_APPS.test(finding.evidence.app)) return { observed: "a query of MongoDB's own tools, which are no longer listed as yours" };
  const since = finding.lastSeen instanceof Date ? localStamp(finding.lastSeen, config) : null;
  return { observed: since ? "not in the slow query log since " + since : "not in the slow query log in the last " + WINDOW_HOURS + " h" };
}

module.exports = { DETECTOR, appOf, isOwnProgram, isDocument, median, sortedNumbers, readsFar, readSlowQueries, detectSlowQueries, describeSlowQueryResolution };
