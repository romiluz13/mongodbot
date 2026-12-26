"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const gateLib = require("./index");
const { fakeCollection } = require("./testSupport");
const { fixtureAnswer } = require("./suggestedIndexSupport");

const WRAPPER = path.resolve(__dirname, "../../functions/advisor.js");
const GROUP_ID = "32b6e34b3d91647abb20e7b8";
const MB = 1024 * 1024;

function reply(statusCode, body) {
  return { statusCode, headers: {}, body: { text: () => JSON.stringify(body) } };
}

const NOON = Date.parse("2026-11-27T04:45:00Z");

function fixedDate(clock) {
  return class FixedDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(clock.at);
      else super(...args);
    }

    static now() {
      return clock.at;
    }
  };
}

function load(options) {
  const opts = options || {};
  const clock = { at: opts.at === undefined ? NOON : opts.at };
  const collections = {};
  const calls = { get: [], post: [], values: [], services: [], db: [], required: [], collectionNames: [] };
  const state = { captured: null, invoke: null, suggested: opts.suggested || { shapes: [], suggestedIndexes: [] }, body: opts.body || { unusedIndexes: [{ namespace: "forum.posts", name: "body_text", sizeBytes: 841 * MB, accessCount: 0, since: "2026-10-01T00:00:00Z" }], redundantIndexes: [], hiddenIndexes: [] } };
  const values = Object.assign(
    {
      gateConfig: { groupId: GROUP_ID, clusterName: "cluster1", timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" },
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
        if (opts.getStatus) return reply(opts.getStatus, {});
        if (request.url.indexOf("/performanceAdvisor/suggestedIndexes") !== -1) return reply(200, state.suggested);
        return reply(200, state.body);
      },
    },
  };
  const fakeRequire = (name) => {
    calls.required.push(name);
    if (name === "mongodbot-gate") {
      return Object.assign({}, gateLib, {
        runAdvisor(deps) {
          state.captured = deps;
          return gateLib.runAdvisor(deps);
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
    Date: fixedDate(clock),
  };
  vm.runInNewContext(fs.readFileSync(WRAPPER, "utf8"), sandbox, { filename: WRAPPER });
  return { fn: sandbox.exports, collections, calls, state, clock };
}

test("the wrapper exports an async function, reads the mongodbot database only and reads the drop-index suggestions of the configured cluster", async () => {
  const w = load();
  assert.strictEqual(w.fn.constructor.name, "AsyncFunction");
  await w.fn();
  assert.deepStrictEqual(w.calls.services, ["mongodb-atlas"]);
  assert.deepStrictEqual(w.calls.db, ["mongodbot"]);
  assert.deepStrictEqual(Array.from(new Set(w.calls.collectionNames)).sort(), ["advisorTicks", "findings", "gateState", "incidents", "local_requests", "outbox", "pingRecord", "work", "write_approvals"]);
  assert.strictEqual(typeof w.state.captured.clock.setTimeout, "function", "the extra reads of a run are bounded in time");
  assert.strictEqual(w.calls.post[0].url, "https://cloud.mongodb.com/api/oauth/token");
  assert.strictEqual(
    w.calls.get[0].url,
    "https://cloud.mongodb.com/api/atlas/v2/groups/" + GROUP_ID + "/clusters/cluster1/performanceAdvisor/dropIndexSuggestions?envelope=false"
  );
  assert.deepStrictEqual(w.calls.get[0].headers.Accept, ["application/vnd.atlas.2024-08-05+json"]);
  assert.strictEqual(w.collections.ticks, undefined, "the gate's ticks stay the dead-man's signal");
});

test("require happens inside the function body, not at the top of the file", () => {
  const w = load();
  assert.deepStrictEqual(w.calls.required, []);
});

const AWAKE = { groupId: GROUP_ID, clusterName: "cluster1", timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time", quietHours: null };

test("a new finding starts one findings_delta run through the invoke client and binds the execution on the work item", async () => {
  const w = load({ values: { gateConfig: AWAKE } });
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
  assert.strictEqual(w.collections.findings.docs[0].toldCount, 1);
  assert.strictEqual(w.collections.advisorTicks.docs.length, 1);

  const token = await w.state.invoke.deps.getToken();
  assert.strictEqual(token, "tok");
  assert.strictEqual(w.calls.post[w.calls.post.length - 1].url, "https://agentengine.mongodb.com/api/v1/oauth/token");
  await assert.rejects(() => w.state.invoke.deps.bindExecution("work-missing", { executionId: "e", sessionId: "s" }), /work-missing/);
});

test("tokens: a run with nothing to tell mints no Agent Engine token", async () => {
  const w = load({ body: { unusedIndexes: [], redundantIndexes: [], hiddenIndexes: [] } });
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

test("an unreachable Admin API is recorded as unknown and changes no finding", async () => {
  const w = load({ getStatus: 429 });
  const tick = await w.fn();
  assert.strictEqual(tick.cause, "unknown");
  assert.strictEqual(tick.read.kind, "rate_limited");
  assert.strictEqual(w.collections.findings.docs.length, 0);
});

test("quiet hours default to 22:00-07:00 in the gate zone and the size threshold comes from gateConfig", async () => {
  const w = load();
  await w.fn();
  const config = JSON.parse(JSON.stringify(w.state.captured.config));
  assert.deepStrictEqual(config.quietHours, { start: "22:00", end: "07:00" });
  assert.strictEqual(config.timeZone, "Asia/Jerusalem");
  assert.strictEqual(config.utcOffsetMinutes, undefined);

  const custom = load({ values: { gateConfig: { groupId: GROUP_ID, clusterName: "cluster1", timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time", dropIndexWarnBytes: 1 * MB * 1000 } } });
  await custom.fn();
  assert.strictEqual(custom.collections.findings.docs[0].severity, "info");
});

test("an invokeConfig that createInvokeClient rejects records a config_error tick in advisorTicks before reading Atlas", async () => {
  const w = load({ realInvoke: true, values: { invokeConfig: { workspaceId: "w1" } } });
  const tick = await w.fn();
  assert.strictEqual(tick.cause, "config_error");
  assert.match(tick.error, /^invokeConfig: .*projectId/);
  assert.deepStrictEqual(w.collections.advisorTicks.docs.map((t) => t.cause), ["config_error"]);
  assert.strictEqual(w.collections.ticks, undefined);
  assert.strictEqual(w.calls.get.length, 0);
});

test("a missing gateConfig records a config_error tick", async () => {
  const w = load({ at: Date.parse("2026-11-27T06:45:00Z"), values: { gateConfig: undefined } });
  const tick = await w.fn();
  assert.strictEqual(tick.cause, "config_error");
  assert.match(tick.error, /groupId/);
});

test("the wrapper reads the suggested indexes of the last 24 hours with envelope=false and the 2024-08-05 Accept version", async () => {
  const w = load();
  await w.fn();
  assert.strictEqual(
    w.calls.get[1].url,
    "https://cloud.mongodb.com/api/atlas/v2/groups/" +
      GROUP_ID +
      "/clusters/cluster1/performanceAdvisor/suggestedIndexes?envelope=false&since=" +
      (NOON - 24 * 60 * 60 * 1000)
  );
  assert.deepStrictEqual(w.calls.get[1].headers.Accept, ["application/vnd.atlas.2024-08-05+json"]);
});

test("shopcluster's suggestions through the wrapper open the events finding as warn and tell it with the drop-index finding", async () => {
  const w = load({ suggested: fixtureAnswer(1), values: { gateConfig: AWAKE } });
  const tick = await w.fn();
  assert.strictEqual(tick.cause, "wake");
  const byDetector = (name) => w.collections.findings.docs.filter((d) => d.detector === name);
  assert.deepStrictEqual(byDetector("suggested_index").map((d) => d.severity), ["warn", "info", "info", "info"]);
  assert.strictEqual(w.state.started.payload.findings.length, 2);
});

test("the enveloped suggested-index body (the API default) is recorded as unreadable and resolves nothing", async () => {
  const w = load({ suggested: { content: fixtureAnswer(1), status: 200 } });
  const tick = await w.fn();
  assert.strictEqual(tick.detectors.suggested_index.status, "unreadable");
  assert.strictEqual(tick.detectors.suggested_index.read.kind, "bad_response");
  assert.strictEqual(w.collections.findings.docs.filter((d) => d.detector === "suggested_index").length, 0);
});

const at = (iso) => Date.parse(iso);

test("the advisor fires every hour and runs once a day, from 06:45 Israel time: summer 03:45Z, winter 04:45Z", async () => {
  for (const [early, on] of [["2027-07-01T02:45:00Z", "2027-07-01T03:45:00Z"], ["2026-12-01T03:45:00Z", "2026-12-01T04:45:00Z"]]) {
    const w = load({ at: at(early) });
    assert.strictEqual((await w.fn()).skipped, "not_due_yet");
    assert.deepStrictEqual(w.calls.get, []);
    w.clock.at = at(on);
    assert.ok((await w.fn()).cause !== undefined && w.calls.get.length > 0);
    w.clock.at = at(on) + 3600000;
    assert.strictEqual((await w.fn()).skipped, "already_ran");
  }
});

test("an advisor run in which no source answered is tried again at the next firing", async () => {
  const w = load({ getStatus: 429 });
  assert.strictEqual((await w.fn()).cause, "unknown");
  w.clock.at += 3600000;
  assert.strictEqual((await w.fn()).cause, "unknown");
  assert.strictEqual(w.collections.advisorTicks.docs.length, 2);
});

test("both firings of one day read Atlas once and write one advisor tick", async () => {
  for (const order of [["2027-07-01T03:45:00Z", "2027-07-01T04:45:00Z"], ["2026-12-01T03:45:00Z", "2026-12-01T04:45:00Z"]]) {
    const w = load({ at: at(order[0]) });
    await w.fn();
    w.clock.at = at(order[1]);
    await w.fn();
    assert.strictEqual(w.collections.advisorTicks.docs.length, 1);
  }
});

test("under the local runner the advisor's blind spots name values.json and secrets.env", async () => {
  const w = load({ getStatus: 403, values: { agentEngineClientId: "local-stub" } });
  await w.fn();
  const spots = w.collections.gateState.docs.find((d) => d._id === "blind:advisor").spots;
  const unused = spots.find((spot) => spot.source === "Unused index suggestions");
  assert.strictEqual(unused.fix, "grant atlasSignalClientId (values.json) the Project Read Only role; check ATLAS_SIGNAL_CLIENT_SECRET (secrets.env).");
  assert.strictEqual(spots.find((spot) => spot.source === "Slow queries").fix, "set gateConfig.databaseName in values.json in the runner's directory.");
  spots.forEach((spot) => assert.doesNotMatch(String(spot.fix), /signal service account|the engineer/));
});
