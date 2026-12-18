// The runner's side of the agent's `cluster_metrics` tool: Atlas measurements of the watched cluster's nodes, read with
// the signal reader's service account. The agent names only the window; the project and the cluster are the runner's own.
import reading from "../../../atlas-app/lib/gate/adminReader.js";
import vitals from "../../../atlas-app/lib/gate/vitalsDetector.js";

const { createAdminReader } = reading;
const { listClusterProcesses } = vitals;

export const METRICS_REQUEST = "cluster_metrics";

const WINDOWS = {
  "1h": { granularity: "PT1M", period: "PT1H" },
  "24h": { granularity: "PT5M", period: "PT24H" },
  "7d": { granularity: "PT1H", period: "P7D" },
};
const PROCESS_METRICS = [
  "SYSTEM_NORMALIZED_CPU_USER",
  "SYSTEM_NORMALIZED_CPU_KERNEL",
  "SYSTEM_MEMORY_USED",
  "SYSTEM_MEMORY_AVAILABLE",
  "CACHE_USED_BYTES",
  "CACHE_FILL_RATIO",
  "CONNECTIONS",
  "OPCOUNTER_QUERY",
  "OPCOUNTER_INSERT",
  "OPCOUNTER_UPDATE",
  "OPCOUNTER_DELETE",
  "OPCOUNTER_CMD",
  "OP_EXECUTION_TIME_READS",
  "OP_EXECUTION_TIME_WRITES",
  "OP_EXECUTION_TIME_COMMANDS",
  "QUERY_TARGETING_SCANNED_PER_RETURNED",
  "QUERY_TARGETING_SCANNED_OBJECTS_PER_RETURNED",
];
// Atlas has this series on a secondary only.
const SECONDARY_METRIC = "OPLOG_REPLICATION_LAG_TIME";
const DISK_METRICS = ["DISK_PARTITION_SPACE_PERCENT_USED", "DISK_PARTITION_IOPS_TOTAL", "DISK_PARTITION_LATENCY_READ", "DISK_PARTITION_LATENCY_WRITE"];
const NODES_READ = 9;
const TIMEOUT_MS = 15000;

function httpOver(fetch) {
  const send = async (method, { url, headers, body }) => {
    const response = await fetch(url, {
      method,
      headers: Object.fromEntries(Object.entries(headers).map(([name, values]) => [name, values[0]])),
      ...(body === undefined ? {} : { body }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return { statusCode: response.status, headers: Object.fromEntries(response.headers), body: await response.text() };
  };
  return { get: (request) => send("GET", request), post: (request) => send("POST", request) };
}

function why(failure) {
  if (failure.kind === "auth") return "Atlas refuses the reader's service account (HTTP " + failure.status + "): its secret may have expired. See docs/operating.md.";
  if (failure.kind === "ip_not_allowed") return "Atlas refuses this computer's address " + (failure.address ?? "") + " for the reader's service account: it is not on that account's access list.";
  if (failure.kind === "rate_limited") return "Atlas asks MongoDBot to slow down" + (failure.retryAfterSeconds ? ": try again in " + failure.retryAfterSeconds + " seconds." : ".");
  if (failure.status) return "Atlas answered HTTP " + failure.status + ".";
  return "Atlas did not answer (" + failure.kind + ").";
}

const round = (value) => Math.round(value * 100) / 100;

// Atlas reports sizes in bytes or kilobytes, which reads as millions.
const PER_GIGABYTE = { BYTES: 1024 ** 3, KILOBYTES: 1024 ** 2, MEGABYTES: 1024 };

function summarized(measurements) {
  const metrics = {};
  const noData = [];
  for (const { name, units, dataPoints } of measurements) {
    const points = (dataPoints ?? []).filter((point) => typeof point?.value === "number");
    if (points.length === 0) {
      noData.push(name);
      continue;
    }
    const last = points.at(-1);
    const size = PER_GIGABYTE[units];
    const shown = (value) => round(value / (size ?? 1));
    metrics[name] = {
      units: size ? "GIGABYTES" : units,
      latest: shown(last.value),
      at: last.timestamp,
      average: shown(points.reduce((sum, point) => sum + point.value, 0) / points.length),
      max: shown(Math.max(...points.map((point) => point.value))),
    };
  }
  return { metrics, ...(noData.length === 0 ? {} : { noData }) };
}

export function createClusterMetrics({ clientId, clientSecret, target, fetch = globalThis.fetch, now = () => Date.now() }) {
  const reader = createAdminReader({
    http: httpOver(fetch),
    decodeBody: (response) => JSON.parse(response.body),
    base64: (text) => Buffer.from(text).toString("base64"),
    clientId,
    clientSecret,
    now,
  });

  async function readNode(entry, window) {
    const identity = { node: entry.userAlias.split(".")[0], role: entry.typeName };
    const where = { groupId: target.projectId, processId: entry.id, ...window };
    const [process, disk] = await Promise.all([
      reader.getProcessMeasurements({ ...where, metrics: /PRIMARY/.test(entry.typeName) ? PROCESS_METRICS : [...PROCESS_METRICS, SECONDARY_METRIC] }),
      reader.getProcessDiskMeasurements({ ...where, partitionName: "data", metrics: DISK_METRICS }),
    ]);
    if (!process.ok) return { ...identity, unread: why(process) };
    const read = summarized([...(process.body.measurements ?? []), ...(disk.ok ? (disk.body.measurements ?? []) : [])]);
    return { ...identity, ...read, ...(disk.ok ? {} : { diskUnread: why(disk) }) };
  }

  return async function read({ period = "1h" } = {}) {
    if (!Object.hasOwn(WINDOWS, period)) return { ok: false, text: "period must be 1h, 24h or 7d." };
    const listed = await listClusterProcesses({ reader }, { groupId: target.projectId, clusterName: target.clusterName });
    if (!listed.ok) return { ok: false, text: why(listed) };
    if (listed.processes.length === 0) return { ok: false, text: "Atlas lists no node of the watched cluster " + target.clusterName + ". Free and Flex clusters have no measurements." };
    const chosen = [...listed.processes].sort((a, b) => a.userAlias.localeCompare(b.userAlias)).slice(0, NODES_READ);
    const nodes = await Promise.all(chosen.map((entry) => readNode(entry, WINDOWS[period])));
    const nodesRead = nodes.filter((entry) => entry.unread === undefined).length;
    if (nodesRead === 0) return { ok: false, text: nodes[0].unread };
    return {
      ok: true,
      text: JSON.stringify({ cluster: target.clusterName, period, granularity: WINDOWS[period].granularity, readAt: new Date(now()).toISOString(), nodesFound: listed.processes.length, nodesRead, nodes }),
    };
  };
}
