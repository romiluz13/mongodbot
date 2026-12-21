"use strict";

const { clone } = require("./testSupport");
const { GROUP_ID } = require("./eventsSupport");

const PRIMARY = "atlas-ab12cd-shard-00-01.xy9z0.mongodb.net:27017";
const SECONDARY_A = "atlas-ab12cd-shard-00-00.xy9z0.mongodb.net:27017";
const SECONDARY_B = "atlas-ab12cd-shard-00-02.xy9z0.mongodb.net:27017";
const OTHER_CLUSTER_PROCESS = "atlas-b11x9-shard-00-00.abc12.mongodb.net:27017";

// The measurement names and units the Admin API accepts; Atlas fails a whole request that names anything else.
const UNITS = {
  SYSTEM_MEMORY_USED: "KILOBYTES",
  SYSTEM_MEMORY_AVAILABLE: "KILOBYTES",
  CACHE_USED_BYTES: "BYTES",
  CONNECTIONS: "SCALAR",
  SYSTEM_NORMALIZED_CPU_USER: "PERCENT",
  DISK_PARTITION_SPACE_PERCENT_USED: "PERCENT",
  QUERY_TARGETING_SCANNED_PER_RETURNED: "SCALAR",
  QUERY_TARGETING_SCANNED_OBJECTS_PER_RETURNED: "SCALAR",
  OPLOG_REPLICATION_LAG_TIME: "SECONDS",
  OPLOG_MASTER_TIME: "SECONDS",
  CACHE_FILL_RATIO: "PERCENT",
};

// Sample readings of shopcluster's primary, one value per name: 4777846 KB used, 3099458 KB available, 162 connections, 7.5% CPU, 52.9% disk. The cache is the worked example's 1.378 GB.
const LIVE_VALUES = {
  SYSTEM_MEMORY_USED: [4777846],
  SYSTEM_MEMORY_AVAILABLE: [3099458],
  CACHE_USED_BYTES: [1378000000],
  CONNECTIONS: [162],
  SYSTEM_NORMALIZED_CPU_USER: [7.5],
  DISK_PARTITION_SPACE_PERCENT_USED: [52.9],
  QUERY_TARGETING_SCANNED_PER_RETURNED: [12],
  QUERY_TARGETING_SCANNED_OBJECTS_PER_RETURNED: [8],
  OPLOG_REPLICATION_LAG_TIME: [0],
  OPLOG_MASTER_TIME: [405000],
  CACHE_FILL_RATIO: [36.3],
};

// What getCluster returns for shopcluster: GCP, M30, compute autoscale on with scale-down allowed down to M10 (ClusterDescription20240805).
function clusterBody(overrides) {
  const o = overrides || {};
  const tier = o.instanceSize || "M30";
  const compute = Object.assign({ enabled: true, scaleDownEnabled: true, minInstanceSize: "M10", maxInstanceSize: "M30" }, o.compute || {});
  const regionConfig = {
    providerName: o.providerName || "GCP",
    regionName: "WESTERN_EUROPE",
    priority: 7,
    electableSpecs: { instanceSize: tier, nodeCount: 3 },
    autoScaling: { compute },
  };
  return { name: "shopcluster", groupId: GROUP_ID, replicationSpecs: [{ regionConfigs: [regionConfig] }] };
}

// Two minutes before the clock the vitals tests run on (2026-11-27T12:00:00Z), the way a live ping is a minute or two old.
const FRESH_PING = "2026-11-27T11:58:00Z";

function processView(id, userAlias, typeName, lastPing) {
  return { id, userAlias, hostname: id.split(":")[0], port: 27017, typeName, replicaSetName: "atlas-ab12cd-shard-0", groupId: GROUP_ID, lastPing: lastPing || FRESH_PING, links: [] };
}

// listGroupProcesses, not enveloped: shopcluster's three nodes and another cluster's node that shares the project. pings[processId] overrides a node's lastPing.
function processesBody(pings) {
  const ping = (id) => (pings && pings[id]) || undefined;
  const results = [
    processView(SECONDARY_A, "shopcluster-shard-00-00.xy9z0.mongodb.net", "REPLICA_SECONDARY", ping(SECONDARY_A)),
    processView(PRIMARY, "shopcluster-shard-00-01.xy9z0.mongodb.net", "REPLICA_PRIMARY", ping(PRIMARY)),
    processView(SECONDARY_B, "shopcluster-shard-00-02.xy9z0.mongodb.net", "REPLICA_SECONDARY", ping(SECONDARY_B)),
    processView(OTHER_CLUSTER_PROCESS, "othercluster-shard-00-00.abc12.mongodb.net", "REPLICA_PRIMARY", ping(OTHER_CLUSTER_PROCESS)),
  ];
  return { links: [], results, totalCount: results.length };
}

function measurementsBody(processId, names, valuesByName, partitionName, end = Date.parse("2026-11-27T12:00:00Z")) {
  const body = {
    end: new Date(end).toISOString(),
    granularity: "PT5M",
    groupId: GROUP_ID,
    hostId: processId,
    links: [],
    // A series given as one value is that reading held over the last three points; a longer list ends at "end".
    measurements: names.map((name) => {
      const given = valuesByName[name] || [];
      const values = given.length === 1 ? [given[0], given[0], given[0]] : given;
      return {
        name,
        units: UNITS[name],
        dataPoints: values.map((value, i) => ({ timestamp: new Date(end - (values.length - 1 - i) * 300000).toISOString(), value })),
      };
    }),
    processId,
    start: new Date(end - 14400000).toISOString(),
  };
  if (partitionName) body.partitionName = partitionName;
  return body;
}

// A reader with the five vitals operations. env.cluster and env.processes are the bodies, env.values[processId] overrides LIVE_VALUES per name,
// env.failure[operationName] makes that operation answer a failure, and env.unit[name] changes a unit. env.calls records each call.
function vitalsReader(env, clock = {}) {
  const calls = [];
  env.calls = calls;
  const failed = (operation) => (env.failure && env.failure[operation] ? clone(env.failure[operation]) : null);
  const valuesOf = (processId) => Object.assign({}, LIVE_VALUES, (env.values && env.values[processId]) || {});
  const withUnits = (body) => {
    body.measurements.forEach((m) => {
      if (env.unit && env.unit[m.name]) m.units = env.unit[m.name];
    });
    return body;
  };
  return {
    async getCluster(params) {
      calls.push(Object.assign({ operation: "getCluster" }, clone(params)));
      return failed("getCluster") || { ok: true, body: clone(env.cluster) };
    },
    async listGroupProcesses(params) {
      calls.push(Object.assign({ operation: "listGroupProcesses" }, clone(params)));
      return failed("listGroupProcesses") || { ok: true, body: clone(env.processes) };
    },
    async getProcessMeasurements(params) {
      calls.push(Object.assign({ operation: "getProcessMeasurements" }, clone(params)));
      if (failed("getProcessMeasurements")) return failed("getProcessMeasurements");
      // The primary's answer to "all metrics" has no replication lag series, so asking it for one is taken as a name Atlas rejects.
      const notOnPrimary = params.processId === PRIMARY && params.metrics.indexOf("OPLOG_REPLICATION_LAG_TIME") !== -1;
      if (notOnPrimary || params.metrics.some((name) => !UNITS[name] || name === "DISK_PARTITION_SPACE_PERCENT_USED")) {
        return { ok: false, kind: "invalid_metric", status: 400, detail: "Invalid measurement name" };
      }
      return { ok: true, body: withUnits(measurementsBody(params.processId, params.metrics, valuesOf(params.processId), undefined, clock.t)) };
    },
    async getProcessDiskMeasurements(params) {
      calls.push(Object.assign({ operation: "getProcessDiskMeasurements" }, clone(params)));
      if (failed("getProcessDiskMeasurements")) return failed("getProcessDiskMeasurements");
      return { ok: true, body: withUnits(measurementsBody(params.processId, params.metrics, valuesOf(params.processId), params.partitionName, clock.t)) };
    },
  };
}

function vitalsEnv(overrides) {
  return Object.assign({ cluster: clusterBody(), processes: processesBody(), values: {}, failure: {}, unit: {} }, overrides || {});
}

module.exports = { FRESH_PING, UNITS, PRIMARY, SECONDARY_A, SECONDARY_B, OTHER_CLUSTER_PROCESS, LIVE_VALUES, clusterBody, processesBody, measurementsBody, vitalsReader, vitalsEnv };
