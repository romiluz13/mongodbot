"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const gateLib = require("./index");
const { fakeCollection } = require("./testSupport");
const { liveEventsBody } = require("./eventsSupport");
const { DEFAULT_EVENT_SEVERITIES } = require("./eventsDetector");
const { PRIMARY, SECONDARY_A, SECONDARY_B, clusterBody, processesBody, measurementsBody } = require("./vitalsSupport");
const { scheduleBody, snapshotsBody } = require("./healthSupport");

const WRAPPER = path.resolve(__dirname, "../../functions/sweep.js");
const GROUP_ID = "32b6e34b3d91647abb20e7b8";

function reply(statusCode, body) {
  return { statusCode, headers: {}, body: { text: () => JSON.stringify(body) } };
}

const NOON = Date.parse("2026-11-27T12:00:00Z");

class FixedDate extends Date {
  constructor(...args) {
    if (args.length === 0) super(NOON);
    else super(...args);
  }

  static now() {
    return NOON;
  }
}

// What the Admin API answers for the sweep's vitals reads, by URL; every node sits well under each threshold.
function vitalsAnswer(url) {
  const parsed = new URL(url);
  const calm = { SYSTEM_MEMORY_USED: [2000000], SYSTEM_MEMORY_AVAILABLE: [3099458], CACHE_USED_BYTES: [1378000000], CONNECTIONS: [162], SYSTEM_NORMALIZED_CPU_USER: [7.5], DISK_PARTITION_SPACE_PERCENT_USED: [52.9] };
  const names = parsed.searchParams.getAll("m");
  const disk = /\/processes\/([^/]+)\/disks\/data\/measurements$/.exec(parsed.pathname);
  if (disk) return measurementsBody(decodeURIComponent(disk[1]), names, calm, "data");
  const measured = /\/processes\/([^/]+)\/measurements$/.exec(parsed.pathname);
  if (measured) return measurementsBody(decodeURIComponent(measured[1]), names, calm);
  if (/\/processes$/.test(parsed.pathname)) return processesBody();
  if (/\/(serviceAccounts|mcpConfigs)$/.test(parsed.pathname)) return { results: [], totalCount: 0 };
  if (/\/dbAccessHistory\/clusters\/[^/]+$/.test(parsed.pathname)) return { accessLogs: [] };
  if (/\/backup\/schedule$/.test(parsed.pathname)) return scheduleBody();
  if (/\/backup\/snapshots$/.test(parsed.pathname)) {
    const snapshots = snapshotsBody();
    snapshots.results[0].createdAt = new Date(NOON - 90 * 60000).toISOString().slice(0, 19) + "Z";
    return snapshots;
  }
  return clusterBody();
}

function load(options) {
  const opts = options || {};
  const collections = {};
  const calls = { get: [], post: [], values: [], services: [], db: [], required: [], collectionNames: [] };
  const state = { captured: null, invoke: null, body: opts.body || liveEventsBody(NOON) };
  const values = Object.assign(
    {
      gateConfig: { groupId: GROUP_ID, clusterName: "shopcluster", timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" },
      invokeConfig: { projectId: "p1", workspaceId: "w1", apiVersion: "2026-01-01", idleTimeoutMs: 1000, absoluteTimeoutMs: 5000, maxBytes: 65536 },
      atlasSignalClientId: "atlas-id",
      atlasSignalClientSecret: "atlas-secret",
      agentEngineClientId: "ae_sa_id_x",
      agentEngineClientSecret: "ae_sa_secret_y",
    },
    opts.values
  );
  const context = {
    values: {
      get(name) {
        calls.values.push(name);
        return values[name];
      },
    },
    services: {
      get(name) {
        calls.services.push(name);
        return {
          db(dbName) {
            calls.db.push(dbName);
            return {
              collection(collectionName) {
                calls.collectionNames.push(collectionName);
                if (!collections[collectionName]) collections[collectionName] = fakeCollection(collectionName);
                return collections[collectionName];
              },
            };
          },
        };
      },
    },
    http: {
      async post(request) {
        calls.post.push(request);
        return reply(200, { access_token: "tok", expires_in: 3600, token_type: "Bearer" });
      },
      async get(request) {
        calls.get.push(request);
        // getStatus and body describe the events read; the vitals reads answer from vitalsAnswer unless vitalsStatus says otherwise.
        if (!/\/events\?/.test(request.url)) return opts.vitalsStatus ? reply(opts.vitalsStatus, {}) : reply(200, vitalsAnswer(request.url));
        if (opts.getStatus) return reply(opts.getStatus, {});
        return reply(200, state.body);
      },
    },
  };
  const fakeRequire = (name) => {
    calls.required.push(name);
    if (name === "mongodbot-gate") {
      return Object.assign({}, gateLib, {
        runSweep(deps) {
          state.captured = deps;
          return gateLib.runSweep(deps);
        },
      });
    }
    if (name === "mongodbot-invoke" && opts.realInvoke) return require("../invoke/invokeClient");
    if (name === "mongodbot-invoke") {
      return {
        createInvokeClient(deps, config) {
          state.invoke = { deps, config };
          return {
            async startRun(input) {
              await deps.bindExecution(input.workId, { executionId: "exec-9", sessionId: input.sessionId });
              state.started = input;
              return { state: "started", executionId: "exec-9", sessionId: input.sessionId };
            },
          };
        },
      };
    }
    return require(name);
  };
  const sandbox = {
    context,
    require: fakeRequire,
    EJSON: { parse: JSON.parse },
    BSON: { Binary: { fromText: (text) => ({ toBase64: () => Buffer.from(text).toString("base64") }) } },
    Date: FixedDate,
  };
  vm.runInNewContext(fs.readFileSync(WRAPPER, "utf8"), sandbox, { filename: WRAPPER });
  return { fn: sandbox.exports, collections, calls, state };
}

test("the wrapper exports an async function, reads the mongodbot database only and reads the project events through the documented operation", async () => {
  const w = load();
  assert.strictEqual(w.fn.constructor.name, "AsyncFunction");
  await w.fn();
  assert.deepStrictEqual(w.calls.services, ["mongodb-atlas"]);
  assert.deepStrictEqual(w.calls.db, ["mongodbot"]);
  assert.deepStrictEqual(Array.from(new Set(w.calls.collectionNames)).sort(), ["findings", "follow_ups", "gateState", "incidents", "outbox", "pingRecord", "sweepTicks", "work", "write_approvals"]);
  assert.strictEqual(typeof w.state.captured.clock.setTimeout, "function", "the extra reads of a run are bounded in time");
  assert.strictEqual(w.calls.post[0].url, "https://cloud.mongodb.com/api/oauth/token");
  assert.strictEqual(
    w.calls.get[0].url,
    "https://cloud.mongodb.com/api/atlas/v2/groups/" +
      GROUP_ID +
      "/events?" +
      Object.keys(DEFAULT_EVENT_SEVERITIES).map((type) => "eventType=" + type).join("&") +
      "&minDate=" +
      encodeURIComponent(new Date(NOON - 7 * 24 * 60 * 60 * 1000).toISOString()) +
      "&pageNum=1&itemsPerPage=500&includeCount=false"
  );
  assert.deepStrictEqual(w.calls.get[0].headers.Accept, ["application/vnd.atlas.2023-01-01+json"]);
  assert.strictEqual(w.collections.ticks, undefined, "the gate's ticks stay the dead-man's signal");
});

test("require happens inside the function body, not at the top of the file", () => {
  const w = load();
  assert.deepStrictEqual(w.calls.required, []);
});

test("a new finding starts one findings_delta run through the invoke client and binds the execution on the work item", async () => {
  const w = load();
  const tick = await w.fn();
  assert.strictEqual(tick.cause, "wake");
  assert.strictEqual(w.state.started.payload.kind, "findings_delta");
  assert.strictEqual(w.state.started.userId, "watch");
  assert.strictEqual(w.state.started.payload.ownerUserId, "owner");
  const work = w.collections.work.docs[0];
  assert.strictEqual(work.kind, "findings_delta");
  assert.strictEqual(work.status, "invoked");
  assert.strictEqual(work.executionId, "exec-9");
  assert.strictEqual(w.state.invoke.config.workspaceId, "w1");
  assert.deepStrictEqual(w.collections.findings.docs.filter((d) => d.toldCount === 1).map((d) => d._id).sort(), [
    "event:project:GROUP_SERVICE_ACCOUNT_SECRETS_EXPIRING",
    "event:shopcluster:COMPUTE_AUTO_SCALE_MAX_INSTANCE_SIZE_FAIL_BASE",
  ]);
  assert.strictEqual(w.collections.sweepTicks.docs.length, 1);

  const token = await w.state.invoke.deps.getToken();
  assert.strictEqual(token, "tok");
  assert.strictEqual(w.calls.post[w.calls.post.length - 1].url, "https://agentengine.mongodb.com/api/v1/oauth/token");
  await assert.rejects(() => w.state.invoke.deps.bindExecution("work-missing", { executionId: "e", sessionId: "s" }), /work-missing/);
});

test("tokens: a run with nothing to tell mints no Agent Engine token", async () => {
  const w = load({ body: { links: [], results: [], totalCount: 0 } });
  const tick = await w.fn();
  assert.strictEqual(tick.cause, "no_change");
  assert.strictEqual(w.calls.post.filter((r) => r.url === "https://agentengine.mongodb.com/api/v1/oauth/token").length, 0);
});

test("emitNotice writes one outbox document keyed by the cause, however often it is called", async () => {
  const w = load();
  await w.fn();
  const notice = { cause: "findings_budget_exhausted:2026-11-27", text: "budget" };
  await w.state.captured.emitNotice(notice);
  await w.state.captured.emitNotice(notice);
  const outbox = w.collections.outbox.docs;
  assert.strictEqual(outbox.length, 1);
  assert.strictEqual(outbox[0]._id, "notice:" + notice.cause);
  assert.strictEqual(outbox[0].kind, "notice");
  assert.strictEqual(outbox[0].status, "queued");
});

test("a 429 from the Admin API skips the events read with one warn line and changes no finding", async () => {
  const w = load({ getStatus: 429 });
  const tick = await w.fn();
  assert.strictEqual(tick.cause, "no_change");
  assert.strictEqual(tick.detectors.events.status, "skipped");
  const warns = w.collections.sweepTicks.docs.filter((t) => t.level === "warn");
  assert.strictEqual(warns.length, 1);
  assert.strictEqual(warns[0].read.kind, "rate_limited");
  assert.strictEqual(w.collections.findings.docs.length, 0);
});

test("quiet hours default to 22:00-07:00 in Israel time and the allow list and windows come from gateConfig", async () => {
  const w = load();
  await w.fn();
  const config = JSON.parse(JSON.stringify(w.state.captured.config));
  assert.deepStrictEqual(config.quietHours, { start: "22:00", end: "07:00" });
  assert.strictEqual(config.timeZone, "Asia/Jerusalem");
  assert.strictEqual(config.utcOffsetMinutes, undefined);

  const custom = load({ values: { gateConfig: { groupId: GROUP_ID, clusterName: "shopcluster", eventSeverities: { COMPUTE_AUTO_SCALE_MAX_INSTANCE_SIZE_FAIL_BASE: "info" }, eventFirstLookbackDays: 1 } } });
  await custom.fn();
  assert.deepStrictEqual(custom.collections.findings.docs.map((d) => [d._id, d.severity]), [["event:shopcluster:COMPUTE_AUTO_SCALE_MAX_INSTANCE_SIZE_FAIL_BASE", "info"]]);
  assert.match(custom.calls.get[0].url, /eventType=COMPUTE_AUTO_SCALE_MAX_INSTANCE_SIZE_FAIL_BASE&minDate=2026-11-26T12%3A00%3A00.000Z&/);
});

test("an invokeConfig that createInvokeClient rejects records a config_error tick in sweepTicks before reading Atlas", async () => {
  const w = load({ realInvoke: true, values: { invokeConfig: { workspaceId: "w1" } } });
  const tick = await w.fn();
  assert.strictEqual(tick.cause, "config_error");
  assert.match(tick.error, /^invokeConfig: .*projectId/);
  assert.deepStrictEqual(w.collections.sweepTicks.docs.map((t) => t.cause), ["config_error"]);
  assert.strictEqual(w.collections.ticks, undefined);
  assert.strictEqual(w.calls.get.length, 0);
});

test("a missing gateConfig records a config_error tick", async () => {
  const w = load({ values: { gateConfig: undefined } });
  const tick = await w.fn();
  assert.strictEqual(tick.cause, "config_error");
  assert.match(tick.error, /groupId/);
});

test("the wrapper reads the cluster, the processes and each of the cluster's nodes through the documented operations, with their Accept versions", async () => {
  const w = load();
  await w.fn();
  const base = "https://cloud.mongodb.com/api/atlas/v2/groups/" + GROUP_ID;
  const measures = "?granularity=PT5M&period=PT4H&m=SYSTEM_MEMORY_USED&m=SYSTEM_MEMORY_AVAILABLE&m=CACHE_USED_BYTES&m=CONNECTIONS&m=SYSTEM_NORMALIZED_CPU_USER&m=QUERY_TARGETING_SCANNED_PER_RETURNED&m=QUERY_TARGETING_SCANNED_OBJECTS_PER_RETURNED&m=OPLOG_MASTER_TIME&m=CACHE_FILL_RATIO";
  const withLag = (id) => (id === PRIMARY ? measures : measures + "&m=OPLOG_REPLICATION_LAG_TIME");
  const urls = w.calls.get.slice(1).map((request) => [request.url, request.headers.Accept[0]]);
  const node = (id) => base + "/processes/" + id.replace(":", "%3A");
  assert.deepStrictEqual(urls, [
    [base + "/clusters/shopcluster", "application/vnd.atlas.2024-08-05+json"],
    [base + "/processes?pageNum=1&itemsPerPage=500&includeCount=false", "application/vnd.atlas.2023-01-01+json"],
    ...[SECONDARY_A, PRIMARY, SECONDARY_B].flatMap((id) => [
      [node(id) + "/measurements" + withLag(id), "application/vnd.atlas.2023-01-01+json"],
      [node(id) + "/disks/data/measurements?granularity=PT5M&period=PT4H&m=DISK_PARTITION_SPACE_PERCENT_USED", "application/vnd.atlas.2023-01-01+json"],
    ]),
    [base + "/clusters/shopcluster/backup/schedule", "application/vnd.atlas.2024-08-05+json"],
    [base + "/clusters/shopcluster/backup/snapshots?pageNum=1&itemsPerPage=100&includeCount=false", "application/vnd.atlas.2023-01-01+json"],
    [base + "/processes?pageNum=1&itemsPerPage=500&includeCount=false", "application/vnd.atlas.2023-01-01+json"],
    [base + "/dbAccessHistory/clusters/shopcluster?authResult=false&start=" + (NOON - 24 * 3600000) + "&end=" + NOON + "&nLogs=20000", "application/vnd.atlas.2023-01-01+json"],
    [base + "/serviceAccounts?pageNum=1&itemsPerPage=500", "application/vnd.atlas.2024-08-05+json"],
    [base + "/mcpConfigs?pageNum=1&itemsPerPage=500", "application/vnd.atlas.2025-03-12+json"],
  ]);
  const vitals = w.collections.gateState.docs.find((d) => d._id === "vitals");
  assert.strictEqual(vitals.tier, "M30");
  assert.strictEqual(vitals.at.getTime(), NOON);
});

test("a 429 on every read after the events skips the vitals, backups, hosts and failed-login detectors, one warn line each, and the events detector still reads", async () => {
  const w = load({ vitalsStatus: 429 });
  const tick = await w.fn();
  assert.strictEqual(tick.detectors.events.status, "read");
  assert.strictEqual(tick.detectors.vitals.status, "skipped");
  const warns = w.collections.sweepTicks.docs.filter((t) => t.level === "warn");
  assert.deepStrictEqual(warns.map((t) => [t.detector, t.cause]), [["vitals", "rate_limited"], ["backups", "rate_limited"], ["hosts", "rate_limited"], ["failed_logins", "rate_limited"], ["credentials", "rate_limited"], ["mcp_credentials", "rate_limited"]]);
  assert.strictEqual(w.collections.gateState.docs.find((d) => d._id === "vitals"), undefined);
});

test("under the local runner the sweep's blind spots send nobody to an engineer", async () => {
  const w = load({ getStatus: 500, values: { agentEngineClientId: "local-stub" } });
  await w.fn();
  const events = w.collections.gateState.docs.find((d) => d._id === "blind:sweep").spots.find((spot) => spot.source === "Atlas events");
  assert.strictEqual(events.fix, "if it lasts, read the newest entry in ticks, sweepTicks or advisorTicks in the local mongodbot database.");
});
