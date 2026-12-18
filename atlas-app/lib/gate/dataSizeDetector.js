"use strict";

const { isArray, failureOf, sizeText } = require("./gateShared");
const { READ_ONLY } = require("./blindSpots");
const { listClusterProcesses } = require("./vitalsDetector");

const DETECTOR = "data_size";
const PAGE_SIZE = 500;
const MAX_PAGES = 5;
const MAX_DATABASES = 25;
// Hourly points can lag the hour they describe; older than this and the series says nothing about now.
const STALE_HOURS = 3;
// A comparison over less of the day than this can show a change, but cannot say the day was quiet.
const MOST_OF_THE_DAY_HOURS = 20;
const HOUR_MS = 3600000;
const METRICS = ["DATABASE_OBJECT_COUNT", "DATABASE_INDEX_SIZE"];
// MongoDB's own databases and the Atlas-internal __mdb_internal_* ones (docs: "ignore these namespaces in administrative tools").
const SYSTEM_DATABASES = ["admin", "local", "config"];
const INTERNAL_PREFIX = "__mdb_internal_";

async function safely(work) {
  try {
    return await work();
  } catch (err) {
    return { ok: false, kind: "error", detail: err.message };
  }
}

function numericPoints(measurements, name, end) {
  const found = (isArray(measurements) ? measurements : []).filter((m) => m && m.name === name)[0];
  const points = [];
  (found && isArray(found.dataPoints) ? found.dataPoints : []).forEach((point) => {
    if (point && typeof point.value === "number") points.push({ t: Date.parse(point.timestamp), value: point.value });
  });
  return points.length > 0 && end - points[points.length - 1].t <= STALE_HOURS * HOUR_MS ? points : [];
}

async function listDatabaseNames(reader, config, processId) {
  const names = [];
  for (let pageNum = 1; pageNum <= MAX_PAGES; pageNum++) {
    const page = await reader.listProcessDatabases({ groupId: config.groupId, processId, pageNum, itemsPerPage: PAGE_SIZE, includeCount: false });
    if (!page.ok) return failureOf(page);
    const results = page.body && page.body.results;
    if (!isArray(results)) return { ok: false, kind: "bad_response" };
    results.forEach((result) => {
      if (result && typeof result.databaseName === "string") names.push(result.databaseName);
    });
    if (results.length < PAGE_SIZE) return { ok: true, names };
  }
  return { ok: false, kind: "page_cap" };
}

// The cluster's primary (any node when none is named) answers for the databases; each database's hourly points over one day give before and after.
function read(reader, config, at) {
  return safely(async () => {
    const listed = await listClusterProcesses({ reader }, config);
    if (!listed.ok) return failureOf(listed);
    if (listed.processes.length === 0) return { ok: false, kind: "no_processes" };
    const atlasHost = listed.processes.filter((p) => p.typeName === "REPLICA_PRIMARY")[0] || listed.processes[0];
    const all = await listDatabaseNames(reader, config, atlasHost.id);
    if (!all.ok) return all;
    const names = all.names.filter((name) => SYSTEM_DATABASES.indexOf(name) === -1 && name.indexOf(INTERNAL_PREFIX) !== 0).sort();
    // The watched database goes first, so the cap never leaves it out.
    const watched = names.indexOf(config.databaseName);
    if (watched > 0) names.unshift(names.splice(watched, 1)[0]);
    const databases = [];
    for (const databaseName of names.slice(0, MAX_DATABASES)) {
      const got = await reader.getProcessDatabaseMeasurements({ groupId: config.groupId, processId: atlasHost.id, databaseName, granularity: "PT1H", period: "P1D", metrics: METRICS });
      if (!got.ok) return failureOf(got);
      const measurements = got.body && got.body.measurements;
      if (!isArray(measurements)) return { ok: false, kind: "bad_response" };
      const end = Date.parse(got.body.end) || at;
      databases.push({ name: databaseName, objects: numericPoints(measurements, "DATABASE_OBJECT_COUNT", end), index: numericPoints(measurements, "DATABASE_INDEX_SIZE", end) });
    }
    return { ok: true, body: { databases, listed: names, skipped: names.length > MAX_DATABASES ? names.length - MAX_DATABASES : 0 } };
  });
}

function withCommas(value) {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

// The Functions scan rejects Math, so rounding is a remainder computation.
function rounded(value, places) {
  const scale = places === 0 ? 1 : 10;
  const shifted = value * scale + 0.5;
  return (shifted - (shifted % 1)) / scale;
}

const KINDS = { objects: "dataSwingMinObjects", index: "dataSwingMinIndexBytes" };

// What one database's series says about one metric, or null when it cannot be compared.
function compared(points, floor, config) {
  if (points.length < 2) return null;
  const before = points[0].value;
  const after = points[points.length - 1].value;
  const hours = rounded((points[points.length - 1].t - points[0].t) / HOUR_MS, 0);
  if (before < floor && after < floor) return { small: true, hours };
  if (before === 0) return null;
  const change = ((after - before) * 100) / before;
  const share = change < 0 ? -change : change;
  return { before, after, hours, fell: change < 0, share, swung: share > config.dataSwingPercent };
}

function candidateOf(database, kind, found, config) {
  const objects = kind === "objects";
  const text = (value) => (objects ? withCommas(value) : sizeText(value));
  const verb = found.fell ? "fell" : "grew";
  const reason = objects
    ? found.fell
      ? "a large delete or purge, or a collection dropped"
      : "a bulk load or a runaway insert"
    : found.fell
      ? "indexes were dropped or rebuilt smaller"
      : "indexes were added";
  const metric = objects ? "object count" : "index size";
  return {
    fingerprint: "size_swing:" + database + ":" + kind,
    severity: "info",
    title:
      "Database " + database + ": " + metric + " " + verb + " " + rounded(found.share, 0) + "% in " + found.hours + " h (" + text(found.before) + " to " + text(found.after) +
      (objects ? " objects" : "") + "). A note, not an alarm: " + reason + ".",
    evidence: {
      database,
      metric,
      before: found.before,
      after: found.after,
      changePercent: (found.fell ? -1 : 1) * rounded(found.share, 1),
      windowHours: found.hours,
      sharePercent: config.dataSwingPercent,
    },
  };
}

function detect(body, config) {
  if (!body || !isArray(body.databases)) return { complete: false, candidates: [] };
  const candidates = [];
  body.databases.forEach((database) => {
    Object.keys(KINDS).forEach((kind) => {
      const found = compared(database[kind], config[KINDS[kind]], config);
      if (found && found.swung) candidates.push(candidateOf(database.name, kind, found, config));
    });
  });
  return { complete: true, candidates, resolution: resolutionFrom(body, config), facts: sizeLines(body), stats: { databasesChecked: body.databases.length, databasesSkipped: body.skipped || 0 } };
}

// Null holds the finding: its database is listed, and this read holds no comparison for it.
function resolutionFrom(body, config) {
  return (finding) => {
    const id = finding._id;
    const name = id.slice(id.indexOf(":") + 1, id.lastIndexOf(":"));
    const kind = id.slice(id.lastIndexOf(":") + 1);
    if (body.listed.indexOf(name) === -1) return { observed: "the database is no longer listed", subjectGone: true };
    const database = body.databases.filter((entry) => entry.name === name)[0];
    const found = database ? compared(database[kind], config[KINDS[kind]], config) : null;
    if (!found || found.hours < MOST_OF_THE_DAY_HOURS) return null;
    if (found.small) return { observed: "now too small to compare" };
    return { observed: "within " + config.dataSwingPercent + "% over the last " + found.hours + " h" };
  };
}

function latest(points) {
  return points.length === 0 ? null : points[points.length - 1].value;
}

// The latest object count and index size of each database read, largest indexes first.
function sizeLines(body) {
  const skipped = body.skipped || 0;
  const rows = body.databases.map((database) => ({ name: database.name, objects: latest(database.objects), index: latest(database.index) }));
  rows.sort((a, b) => (b.index === null ? -1 : b.index) - (a.index === null ? -1 : a.index) || (a.name < b.name ? -1 : 1));
  const head = rows.length + " of " + (rows.length + skipped) + " databases read" + (skipped > 0 ? " (" + skipped + " not read)" : "") + "; data size is not read";
  return [head].concat(
    rows.map((row) => row.name + ": " + (row.objects === null ? "objects no data" : withCommas(row.objects) + " objects") + ", indexes " + (row.index === null ? "no data" : sizeText(row.index)))
  );
}

const dataSizeDetector = { name: DETECTOR, source: "Database sizes", role: READ_ONLY, optional: true, unreadableStatus: "unavailable", read, detect };

module.exports = { dataSizeDetector };
