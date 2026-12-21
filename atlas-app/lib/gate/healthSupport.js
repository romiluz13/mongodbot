"use strict";

const fs = require("fs");
const path = require("path");
const { clone } = require("./testSupport");
const { GROUP_ID } = require("./eventsSupport");
const { vitalsReader, vitalsEnv } = require("./vitalsSupport");

function fixture(name) {
  return JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "health", name), "utf8"));
}

// listGroupClusterBackupSnapshots and getGroupClusterBackupSchedule as the Atlas CLI returned them for shopcluster, with every id replaced.
// The newest completed snapshot is 2026-12-02T07:26:59Z and the policy takes one every 6 hours.
function snapshotsBody() {
  return fixture("snapshots.json");
}

function scheduleBody() {
  return fixture("schedule.json");
}

const NEWEST_SNAPSHOT = Date.parse("2026-12-02T07:26:59Z");

function databasesBody(names) {
  const results = names.map((databaseName) => ({ databaseName, links: [] }));
  return { links: [], results, totalCount: results.length };
}

// getGroupProcessDatabaseMeasurements: hourly points, oldest first, one series per metric name. values[name] is the list of points.
function databaseMeasurementsBody(processId, databaseName, names, values) {
  return {
    databaseName,
    end: "2026-12-02T08:00:00Z",
    granularity: "PT1H",
    groupId: GROUP_ID,
    hostId: processId,
    links: [],
    measurements: names.map((name) => ({
      name,
      units: name === "DATABASE_INDEX_SIZE" ? "BYTES" : "SCALAR",
      dataPoints: ((values && values[name]) || []).map((value, i, all) => ({ timestamp: new Date(Date.parse("2026-12-02T08:00:00Z") - (all.length - 1 - i) * 3600000).toISOString(), value })),
    })),
    processId,
    start: "2026-12-01T08:00:00Z",
  };
}

function flat(count, value) {
  const out = [];
  for (let i = 0; i < count; i++) out.push(value);
  return out;
}

// A reader that answers the vitals calls and the backup and database calls. env.snapshots, env.schedule, env.databases and env.dbSeries[name] are the answers,
// env.failure[operation] makes one operation fail, and env.calls records every call.
function healthReader(env, clock) {
  const reader = vitalsReader(env.vitals, clock);
  const calls = [];
  env.calls = calls;
  const failed = (operation) => (env.failure && env.failure[operation] ? clone(env.failure[operation]) : null);
  return Object.assign(reader, {
    async listBackupSnapshots(params) {
      calls.push(Object.assign({ operation: "listBackupSnapshots" }, clone(params)));
      return failed("listBackupSnapshots") || { ok: true, body: clone(env.snapshots) };
    },
    async getBackupSchedule(params) {
      calls.push(Object.assign({ operation: "getBackupSchedule" }, clone(params)));
      return failed("getBackupSchedule") || { ok: true, body: clone(env.schedule) };
    },
    async listProcessDatabases(params) {
      calls.push(Object.assign({ operation: "listProcessDatabases" }, clone(params)));
      return failed("listProcessDatabases") || { ok: true, body: databasesBody(env.databases) };
    },
    async getProcessDatabaseMeasurements(params) {
      calls.push(Object.assign({ operation: "getProcessDatabaseMeasurements" }, clone(params)));
      return failed("getProcessDatabaseMeasurements") || { ok: true, body: databaseMeasurementsBody(params.processId, params.databaseName, params.metrics, (env.dbSeries || {})[params.databaseName]) };
    },
  });
}

function healthEnv(overrides) {
  return Object.assign(
    {
      vitals: vitalsEnv(),
      snapshots: snapshotsBody(),
      schedule: scheduleBody(),
      databases: ["__mdb_internal_search", "admin", "config", "local", "shopdb"],
      // 25 hourly points: a quiet database, 325k objects and 170 MB of indexes, both flat.
      dbSeries: { shopdb: { DATABASE_OBJECT_COUNT: flat(25, 325902), DATABASE_INDEX_SIZE: flat(25, 169671340) } },
      failure: {},
    },
    overrides || {}
  );
}

// Existing sweep harnesses: nodes that pinged two minutes before clock.t and a completed snapshot 90 minutes before it, so the new detectors read and find nothing.
// The reader keeps its own answers for everything else.
function withHealthyNodes(reader, clock) {
  withQuietCredentials(reader);
  const ago = (minutes) => new Date(clock.t - minutes * 60000).toISOString().slice(0, 19) + "Z";
  const listed = reader.listGroupProcesses;
  reader.listGroupProcesses = async (params) => {
    const got = await listed(params);
    if (got.ok) got.body.results.forEach((process) => (process.lastPing = ago(2)));
    return got;
  };
  reader.getBackupSchedule = async () => ({ ok: true, body: scheduleBody() });
  reader.listBackupSnapshots = async () => {
    const body = snapshotsBody();
    body.results[0].createdAt = ago(90);
    return { ok: true, body };
  };
  return reader;
}

// Harnesses written before the expiry check: no accounts and no MCP configurations, so it reads and finds nothing.
function withQuietCredentials(reader) {
  const none = async () => ({ ok: true, body: { results: [], totalCount: 0 } });
  for (const read of ["listServiceAccounts", "listMcpConfigs", "listMcpSecrets"]) if (!reader[read]) reader[read] = none;
}

// Existing advisor harnesses: one node, no databases, so the data-size detector reads and finds nothing.
function withQuietDatabases(reader, clusterName) {
  withQuietCredentials(reader);
  if (!reader.listGroupProcesses) {
    const process = { id: clusterName + "-shard-00-00.example.mongodb.net:27017", userAlias: clusterName + "-shard-00-00.example.mongodb.net", typeName: "REPLICA_PRIMARY" };
    reader.listGroupProcesses = async () => ({ ok: true, body: { links: [], results: [process], totalCount: 1 } });
  }
  reader.listProcessDatabases = async () => ({ ok: true, body: databasesBody([]) });
  reader.getProcessDatabaseMeasurements = async () => ({ ok: true, body: { measurements: [] } });
  reader.getQueryShapeSummaries = async () => ({ ok: true, body: { summaries: [] } });
  reader.getRankedNamespaces = async () => ({ ok: true, body: { rankedNamespaces: [] } });
  reader.listAlertConfigs = async () => ({ ok: true, body: { results: [{ enabled: true, eventTypeName: "NO_PRIMARY", notifications: [{ typeName: "GROUP" }] }] } });
  return reader;
}

module.exports = { withQuietCredentials, withHealthyNodes, withQuietDatabases, NEWEST_SNAPSHOT, snapshotsBody, scheduleBody, databasesBody, databaseMeasurementsBody, healthReader, healthEnv, flat };
