"use strict";

const crypto = require("crypto");
const { runGate } = require("./gateCore");
const { clone, fakeCollection } = require("./testSupport");
const { PRIMARY, SECONDARY_A, UNITS, processesBody } = require("./vitalsSupport");

const GROUP_ID = "32b6e34b3d91647abb20e7b8";
const HOUR = 3600000;
const DAY = 24 * HOUR;

// A Friday, 02:12 in the owner's zone (UTC+2). No quiet hours, so that an alert at night wakes a run.
const FRIDAY_0212 = Date.parse("2026-12-18T00:12:00Z");

const iso = (ms) => new Date(ms).toISOString();

// A host metric alert as listGroupAlerts returns it (RawMetricAlertView: units RAW).
function cpuAlert(id, created, overrides) {
  return Object.assign(
    {
      id,
      alertConfigId: "32b6e34b3d91647abb20e7b1",
      groupId: GROUP_ID,
      eventTypeName: "OUTSIDE_METRIC_THRESHOLD",
      status: "OPEN",
      clusterName: "shopcluster",
      replicaSetName: "atlas-ab12cd-shard-0",
      hostnameAndPort: PRIMARY,
      metricName: "NORMALIZED_SYSTEM_CPU_USER",
      currentValue: { number: 91.2, units: "RAW" },
      created: iso(created),
      updated: iso(created),
      links: [],
    },
    overrides || {}
  );
}

// Hourly points for the 29 days before `end`: valueAt(name, t) is the reading of the hour that starts at t, or null for none.
function hourlyBody(processId, names, valueAt, end) {
  const last = end - (end % HOUR);
  const units = Object.assign({ MAX_SYSTEM_NORMALIZED_CPU_USER: "PERCENT" }, UNITS);
  return {
    end: iso(end),
    granularity: "PT1H",
    groupId: GROUP_ID,
    hostId: processId,
    processId,
    links: [],
    measurements: names.map((name) => {
      const dataPoints = [];
      for (let t = last - 29 * DAY; t <= last; t += HOUR) dataPoints.push({ timestamp: iso(t), value: valueAt(name, t) });
      return { name, units: units[name], dataPoints };
    }),
  };
}

const quietHour = (name) => ({ SYSTEM_NORMALIZED_CPU_USER: 36, MAX_SYSTEM_NORMALIZED_CPU_USER: 44, SYSTEM_MEMORY_USED: 5000000, SYSTEM_MEMORY_AVAILABLE: 3000000, CONNECTIONS: 200 }[name]);

function gateHarness(options) {
  const opts = options || {};
  const clock = { t: opts.at || FRIDAY_0212 };
  const env = { open: [], closed: opts.closed || [], events: opts.events || [], valueAt: opts.valueAt || quietHour, fail: {}, hang: {}, calls: [] };
  const collections = {};
  ["gateState", "ticks", "work", "incidents", "writeApprovals"].forEach((name) => {
    collections[name] = fakeCollection(name);
  });
  const answer = async (name, params, body) => {
    env.calls.push(Object.assign({ operation: name }, clone(params)));
    if (env.hang[name]) return new Promise(() => {});
    if (env.fail[name]) return clone(env.fail[name]);
    return { ok: true, body: clone(body()) };
  };
  const page = (params, items) => ({ links: [], results: params.pageNum === 1 ? items : [] });
  const reader = {
    listAlerts: (params) => (params.status === "OPEN" ? answer("listAlerts", params, () => page(params, env.open)) : answer("listClosedAlerts", params, () => page(params, env.closed))),
    listEvents: (params) => answer("listEvents", params, () => page(params, env.events.filter((event) => Date.parse(event.created) >= Date.parse(params.minDate)))),
    listGroupProcesses: (params) => answer("listGroupProcesses", params, () => processesBody()),
    getProcessMeasurements: (params) => answer("getProcessMeasurements", params, () => hourlyBody(params.processId, params.metrics, env.valueAt, clock.t)),
  };
  const calls = [];
  const deps = {
    config: Object.assign({ groupId: GROUP_ID, clusterName: "shopcluster", utcOffsetMinutes: 120 }, opts.config || {}),
    reader,
    collections,
    now: () => clock.t,
    sha256Hex: (text) => crypto.createHash("sha256").update(text).digest("hex"),
    emitNotice: async () => {},
    startRun: async (request) => {
      calls.push(clone(request));
      return { state: "started", executionId: "exec-" + calls.length, sessionId: request.sessionId };
    },
    // Seconds pass as milliseconds: a read that never answers loses to the timer soon; one that answers wins it.
    clock: { setTimeout: (fn, ms) => setTimeout(fn, ms / 1000), clearTimeout },
  };
  return {
    clock,
    env,
    collections,
    deps,
    calls,
    async tick(at) {
      if (at !== undefined) clock.t = at;
      return runGate(deps);
    },
    // Adds the alert to those Atlas lists as open, checks once, and returns what the run it woke was told.
    async open(alert) {
      env.open.push(alert);
      const before = calls.length;
      await runGate(deps);
      return calls.length > before ? calls[calls.length - 1].payload.incident : null;
    },
    async clear(at) {
      env.open = [];
      clock.t = at;
      await runGate(deps);
    },
  };
}

module.exports = { GROUP_ID, HOUR, DAY, FRIDAY_0212, PRIMARY, SECONDARY_A, iso, cpuAlert, hourlyBody, quietHour, gateHarness };
