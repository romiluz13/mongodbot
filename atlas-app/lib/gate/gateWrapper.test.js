"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const gateLib = require("./index");
const { fakeCollection } = require("./testSupport");

const WRAPPER = path.resolve(__dirname, "../../functions/gate.js");
const GROUP_ID = "32b6e34b3d91647abb20e7b8";

function reply(statusCode, body) {
  return { statusCode, headers: {}, body: { text: () => JSON.stringify(body) } };
}

function alert(id) {
  return { id, status: "OPEN", clusterName: "cluster1", eventTypeName: "OUTSIDE_METRIC_THRESHOLD", severity: "ERROR" };
}

const NOW = Date.parse("2026-11-21T12:00:00Z");

class FixedDate extends Date {
  constructor(...args) {
    if (args.length === 0) super(NOW);
    else super(...args);
  }

  static now() {
    return NOW;
  }
}

function load(options) {
  const opts = options || {};
  const collections = {};
  const calls = { get: [], post: [], values: [], services: [], db: [], required: [] };
  const state = { alerts: opts.alerts || [], captured: null, invoke: null, startRunOutcome: null };
  const values = Object.assign({
    gateConfig: { groupId: GROUP_ID, clusterName: "cluster1", timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" },
    invokeConfig: { projectId: "p1", workspaceId: "w1", apiVersion: "2026-01-01", idleTimeoutMs: 1000, absoluteTimeoutMs: 5000, maxBytes: 65536 },
    atlasSignalClientId: "atlas-id",
    atlasSignalClientSecret: "atlas-secret",
    agentEngineClientId: "ae_sa_id_x",
    agentEngineClientSecret: "ae_sa_secret_y",
  }, opts.values);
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
        const page = /pageNum=(\d+)/.exec(request.url)[1];
        return reply(200, { links: [], results: page === "1" ? state.alerts : [] });
      },
    },
  };
  const fakeRequire = (name) => {
    calls.required.push(name);
    if (name === "mongodbot-gate") {
      return Object.assign({}, gateLib, {
        runGate(deps) {
          state.captured = deps;
          return gateLib.runGate(deps);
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

test("the wrapper exports an async function and reads config only through context", async () => {
  const w = load({ alerts: [alert("a1")] });
  assert.strictEqual(w.fn.constructor.name, "AsyncFunction");
  const tick = await w.fn();
  assert.strictEqual(tick.cause, "baseline");
  assert.deepStrictEqual(w.calls.services, ["mongodb-atlas"]);
  assert.deepStrictEqual(w.calls.db, ["mongodbot"]);
  assert.strictEqual(w.collections.ticks.docs.length, 1);
  assert.strictEqual(w.calls.post[0].url, "https://cloud.mongodb.com/api/oauth/token");
  assert.match(w.calls.get[0].url, /^https:\/\/cloud\.mongodb\.com\/api\/atlas\/v2\/groups\/32b6e34b3d91647abb20e7b8\/alerts\?status=OPEN/);
});

test("tokens: ticks that start no run mint no Agent Engine token", async () => {
  const w = load({ alerts: [alert("a1")] });
  await w.fn();
  await w.fn();
  assert.strictEqual(w.calls.post.filter((r) => r.url === "https://agentengine.mongodb.com/api/v1/oauth/token").length, 0);
});

test("require happens inside the function body, not at the top of the file", () => {
  const w = load();
  assert.deepStrictEqual(w.calls.required, []);
});

test("a wake starts the run through the invoke client and binds the execution on the work item", async () => {
  const w = load({ alerts: [alert("a1")] });
  await w.fn();
  w.state.alerts.push(alert("a2"));
  const tick = await w.fn();
  assert.strictEqual(tick.cause, "wake");
  const work = w.collections.work.docs[0];
  assert.strictEqual(work.status, "invoked");
  assert.strictEqual(work.executionId, "exec-9");
  assert.strictEqual(work.userId, "watch");
  assert.strictEqual(w.state.invoke.config.workspaceId, "w1");
  assert.deepStrictEqual(Object.keys(work.payload.incident), ["readAt", "baseline", "changes", "history", "said", "unread"]);
  assert.strictEqual(typeof w.state.captured.clock.setTimeout, "function", "the extra reads of a run are bounded in time");
  assert.strictEqual(w.collections.incidents.docs.filter((doc) => doc.open).length, 1, "both alerts are of one kind, so they are one incident");

  const token = await w.state.invoke.deps.getToken();
  assert.strictEqual(token, "tok");
  const agentTokenRequest = w.calls.post[w.calls.post.length - 1];
  assert.strictEqual(agentTokenRequest.url, "https://agentengine.mongodb.com/api/v1/oauth/token");
  await assert.rejects(() => w.state.invoke.deps.bindExecution("work-missing", { executionId: "e", sessionId: "s" }), /work-missing/);
});

test("emitNotice writes one outbox document keyed by the cause, however often it is called", async () => {
  const w = load({ alerts: [alert("a1")] });
  await w.fn();
  const notice = { cause: "lost_visibility:rate_limited:2026-11-21T10:00:00.000Z", text: "lost visibility" };
  await w.state.captured.emitNotice(notice);
  await w.state.captured.emitNotice(notice);
  const outbox = w.collections.outbox.docs;
  assert.strictEqual(outbox.length, 1);
  assert.strictEqual(outbox[0]._id, "notice:" + notice.cause);
  assert.strictEqual(outbox[0].kind, "notice");
  assert.strictEqual(outbox[0].status, "queued");
  assert.strictEqual(outbox[0].text, "lost visibility");
});

test("an unreachable Admin API records unknown and queues one lost-visibility notice", async () => {
  const w = load({ alerts: [alert("a1")], getStatus: 429 });
  const first = await w.fn();
  const second = await w.fn();
  assert.strictEqual(first.cause, "unknown");
  assert.strictEqual(second.cause, "unknown");
  assert.strictEqual(w.collections.outbox.docs.length, 1);
  assert.match(w.collections.outbox.docs[0]._id, /^notice:lost_visibility:rate_limited:/);
});

test("a late bind cannot overwrite a work item that is no longer pending", async () => {
  const w = load({ alerts: [alert("a1")] });
  await w.fn();
  w.state.alerts.push(alert("a2"));
  await w.fn();
  const work = w.collections.work.docs[0];
  work.status = "uncertain";
  work.uncertainReason = "absolute_timeout";
  await assert.rejects(
    () => w.state.invoke.deps.bindExecution(work._id, { executionId: "late", sessionId: "s" }),
    new RegExp(work._id)
  );
  assert.strictEqual(work.status, "uncertain");
  assert.strictEqual(work.executionId, "exec-9");
});

test("quiet hours default to 22:00-07:00 in the gate zone, and gateConfig can override them", async () => {
  const w = load({ alerts: [alert("a1")] });
  await w.fn();
  const config = JSON.parse(JSON.stringify(w.state.captured.config));
  assert.deepStrictEqual(config.quietHours, { start: "22:00", end: "07:00" });
  assert.strictEqual(config.timeZone, "Asia/Jerusalem");
  assert.strictEqual(config.timeZoneLabel, "Israel time");
  assert.strictEqual(config.utcOffsetMinutes, undefined);
  assert.strictEqual(config.groupId, GROUP_ID);

  const custom = load({
    alerts: [alert("a1")],
    values: { gateConfig: { groupId: GROUP_ID, clusterName: "cluster1", quietHours: { start: "23:00", end: "06:00" }, utcOffsetMinutes: 60 } },
  });
  await custom.fn();
  const overridden = JSON.parse(JSON.stringify(custom.state.captured.config));
  assert.deepStrictEqual(overridden.quietHours, { start: "23:00", end: "06:00" });
  assert.strictEqual(overridden.utcOffsetMinutes, 60);
});

test("an invokeConfig that createInvokeClient rejects records a config_error tick before returning, without reading Atlas", async () => {
  const good = { projectId: "p1", workspaceId: "w1", apiVersion: "2026-01-01", idleTimeoutMs: 1000, absoluteTimeoutMs: 5000, maxBytes: 65536 };
  const cases = [
    [undefined, /projectId/],
    [{ workspaceId: "w1" }, /projectId/],
    ["oops", /projectId/],
    [Object.assign({}, good, { idleTimeoutMs: 0 }), /idleTimeoutMs/],
    [Object.assign({}, good, { absoluteTimeoutMs: -1 }), /absoluteTimeoutMs/],
  ];
  for (const [invokeConfig, pattern] of cases) {
    const w = load({ alerts: [alert("a1")], realInvoke: true, values: { invokeConfig } });
    const tick = await w.fn();
    assert.strictEqual(tick.cause, "config_error");
    assert.match(tick.error, /^invokeConfig: /);
    assert.match(tick.error, pattern);
    assert.deepStrictEqual(
      w.collections.ticks.docs.map((t) => t.cause),
      ["config_error"]
    );
    assert.strictEqual(w.calls.get.length, 0);
    assert.strictEqual(w.calls.post.length, 0);
  }
});

test("the gate no longer carries its own copy of the invoke config rules", () => {
  assert.strictEqual(gateLib.invokeConfigProblem, undefined);
});

test("a missing gateConfig records a config_error tick", async () => {
  const w = load({ alerts: [alert("a1")], values: { gateConfig: undefined } });
  const tick = await w.fn();
  assert.strictEqual(tick.cause, "config_error");
  assert.match(tick.error, /groupId/);
  assert.strictEqual(w.collections.ticks.docs.length, 1);
});

test("a gateConfig that sets both timeZone and utcOffsetMinutes records a config_error tick that says so", async () => {
  const w = load({ alerts: [alert("a1")], values: { gateConfig: { groupId: GROUP_ID, clusterName: "cluster1", timeZone: "Asia/Jerusalem", utcOffsetMinutes: 120 } } });
  const tick = await w.fn();
  assert.strictEqual(tick.cause, "config_error");
  assert.match(tick.error, /set timeZone or utcOffsetMinutes, not both/);
});

test("under the local runner a refused Atlas read names the variable and the files, not the deploy runbook", async () => {
  const w = load({ getStatus: 401, values: { agentEngineClientId: "local-stub" } });
  await w.fn();
  const text = w.collections.outbox.docs[0].text;
  assert.ok(
    text.includes(
      "The service account secret may have expired or been revoked; put a current one in ATLAS_SIGNAL_CLIENT_SECRET in secrets.env in the runner's directory (MONGODBOT_LOCAL_DIR), check atlasSignalClientId in values.json there, and restart the runner."
    ),
    text
  );
  assert.ok(!/runbook/.test(text), text);
  assert.deepStrictEqual(
    w.collections.gateState.docs.find((d) => d._id === "blind:gate").spots.map((spot) => spot.fix),
    ["grant atlasSignalClientId (values.json) the Project Read Only role; check ATLAS_SIGNAL_CLIENT_SECRET (secrets.env)."]
  );
});
