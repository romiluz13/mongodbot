"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { EventEmitter } = require("events");
const reconcileLib = require("./index");
const deliverLib = require("../deliver/index");
const gateLib = require("../gate/index");
const telegramLib = require("../telegram/index");
const { fakeCollection, clone } = require("./testSupport");

const WRAPPER = path.resolve(__dirname, "../../functions/reconcile.js");
const TOKEN = "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11";
const NOW = Date.parse("2026-11-21T12:00:00Z");
const GROUP_ID = "32b6e34b3d91647abb20e7b8";

class FixedDate extends Date {
  constructor(...args) {
    if (args.length === 0) super(NOW);
    else super(...args);
  }

  static now() {
    return NOW;
  }
}

function reply(statusCode, body) {
  return { statusCode, headers: {}, body: { text: () => JSON.stringify(body) } };
}

function row(over) {
  return Object.assign(
    {
      _id: "work-a1",
      kind: "alert_delta",
      status: "invoked",
      userId: "owner",
      sessionId: "session-a1",
      executionId: "exec-a1",
      alertIds: ["al1"],
      createdAt: new Date(NOW - 10 * 60000),
      invokedAt: new Date(NOW - 9 * 60000),
    },
    over
  );
}

function load(options) {
  const opts = options || {};
  const collections = {};
  const calls = { post: [], get: [], values: [], required: [], https: [] };
  const state = { executions: opts.executions || {}, captured: null };
  Object.keys(opts.seed || {}).forEach((name) => {
    collections[name] = fakeCollection(name);
    opts.seed[name].forEach((doc) => collections[name].docs.push(clone(doc)));
  });
  const values = Object.assign(
    {
      invokeConfig: { projectId: "p1", workspaceId: "w1", apiVersion: "2026-01-01", idleTimeoutMs: 1000, absoluteTimeoutMs: 5000, maxBytes: 65536 },
      telegramBotToken: TOKEN,
      telegramChatId: "100000001",
      gateConfig: { groupId: GROUP_ID, clusterName: "cluster1", timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" },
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
      get() {
        return {
          db() {
            return {
              collection(name) {
                if (!collections[name]) collections[name] = fakeCollection(name);
                return collections[name];
              },
            };
          },
        };
      },
    },
    http: {
      async post(request) {
        calls.post.push(request);
        if (request.url.indexOf("api.telegram.org") !== -1) return reply(200, { ok: true, result: { message_id: 5 } });
        return reply(200, { access_token: "tok", expires_in: 3600, token_type: "Bearer" });
      },
      async get(request) {
        calls.get.push(request);
        const page = /pageNum=(\d+)/.exec(request.url)[1];
        return reply(200, { links: [], results: page === "1" ? [{ id: "al1", status: "OPEN", clusterName: "cluster1" }] : [] });
      },
    },
  };
  const fakeHttps = {
    request(options2, callback) {
      calls.https.push(options2);
      const req = new EventEmitter();
      req.abort = () => {};
      req.end = () => {
        const id = decodeURIComponent(/executions\/([^?]+)\?/.exec(options2.path)[1]);
        const found = state.executions[id];
        const res = new EventEmitter();
        res.statusCode = found ? 200 : 404;
        res.headers = {};
        callback(res);
        if (found) res.emit("data", Buffer.from(JSON.stringify(found)));
        res.emit("end");
      };
      return req;
    },
  };
  const fakeRequire = (name) => {
    calls.required.push(name);
    if (name === "mongodbot-reconcile") return reconcileLib;
    if (name === "mongodbot-deliver") return deliverLib;
    if (name === "mongodbot-gate") return gateLib;
    if (name === "mongodbot-telegram") return telegramLib;
    if (name === "https") return fakeHttps;
    return require(name);
  };
  const sandbox = { context, require: fakeRequire, EJSON: { parse: JSON.parse }, BSON: { Binary: { fromText: (text) => ({ toBase64: () => Buffer.from(text).toString("base64") }) } }, Date: FixedDate };
  vm.runInNewContext(fs.readFileSync(WRAPPER, "utf8"), sandbox, { filename: WRAPPER });
  return { fn: sandbox.exports, collections, calls, state };
}

const FINDING = { kind: "finding", workId: "unknown", summary: "Scans rose.", coverageGaps: [], claims: [{ text: "Scans rose 4x", label: "MEASURED", evidenceIds: ["E1"] }] };
const COMPLETED = { success: true, execution: { execution_id: "exec-a1", status: "completed", session_id: "session-a1", result: FINDING } };

test("the wrapper exports an async function and requires its modules inside the body", async () => {
  const w = load();
  assert.strictEqual(w.fn.constructor.name, "AsyncFunction");
  assert.deepStrictEqual(w.calls.required, []);
  await w.fn();
  assert.ok(w.calls.required.indexOf("mongodbot-reconcile") !== -1 && w.calls.required.indexOf("mongodbot-deliver") !== -1);
});

test("one minute run reads the stored execution id through the pinned endpoint, queues the result and delivers it", async () => {
  const payload = { kind: "alert_delta", alerts: [{ id: "al1", eventTypeName: "OUTSIDE_METRIC_THRESHOLD", metricName: "CONNECTIONS", clusterName: "cluster1" }] };
  const w = load({ seed: { work: [row({ payload })] }, executions: { "exec-a1": COMPLETED } });
  const out = await w.fn();
  assert.strictEqual(out.reconcile.succeeded, 1);
  assert.deepStrictEqual(w.collections.incidents.docs.map((doc) => [doc._id, doc.cause.text, doc.cause.inferred]), [["alert:OUTSIDE_METRIC_THRESHOLD:CONNECTIONS:cluster1", "Scans rose.", false]]);
  assert.strictEqual(w.calls.https.length, 1);
  const request = w.calls.https[0];
  assert.strictEqual(request.hostname, "agentengine.mongodb.com");
  assert.strictEqual(request.path, "/api/v1/projects/p1/executions/exec-a1?workspace_id=w1");
  assert.strictEqual(request.headers.Accept, "application/vnd.agent-engine-2026-01-01+json");
  assert.strictEqual(request.headers.Authorization, "Bearer tok");
  assert.strictEqual(w.calls.post[0].url, "https://agentengine.mongodb.com/api/v1/oauth/token");
  assert.strictEqual(out.deliver.outcomes.sent, 1);
  const sends = w.calls.post.filter((r) => r.url.indexOf("api.telegram.org") !== -1);
  assert.strictEqual(sends.length, 1);
  assert.match(JSON.parse(sends[0].body).text, /^MongoDBot finding/);
  assert.strictEqual(w.collections.outbox.docs[0].status, "sent");
  assert.strictEqual(w.collections.work.docs[0].status, "succeeded");
  const again = await w.fn();
  assert.strictEqual(again.deliver.attempted, 0);
  assert.strictEqual(w.calls.post.filter((r) => r.url.indexOf("api.telegram.org") !== -1).length, 1);
});

test("savedpreference: the minute run reads the saved preferences when it gives up on a chat run", async () => {
  const chat = row({ _id: "work-chat-1", kind: "chat" });
  const w = load({
    seed: { work: [chat], ownerPreferences: [{ _id: "preference-a:owner", userId: "owner", workId: "work-chat-1", text: "Remember: keep answers short." }] },
    executions: { "exec-a1": { success: true, execution: { execution_id: "exec-a1", status: "error", session_id: "session-a1" } } },
  });
  await w.fn();
  assert.match(w.collections.outbox.docs[0].text, /Your preference was saved before that.*Remember: keep answers short\./);
});

test("the minute loop sends a held findings result by checking the findings collection", async () => {
  const held = {
    _id: "work-f1",
    kind: "result",
    workId: "work-f1",
    workKind: "findings_delta",
    resultKind: "finding",
    unsolicited: true,
    result: { kind: "finding", workId: "work-f1", summary: "The cluster hit its autoscale ceiling.", coverageGaps: [], claims: [{ text: "Scans rose 4x", label: "MEASURED", evidenceIds: ["E1"] }] },
    alertIds: [],
    alertLine: "Finding: The cluster hit its autoscale ceiling",
    observedAt: new Date(NOW - 30 * 60000),
    status: "held",
    heldReason: "finding_read_incomplete",
    nextAttemptAt: new Date(NOW - 60000),
    attempts: 0,
    createdAt: new Date(NOW - 20 * 60000),
  };
  const w = load({
    seed: {
      outbox: [held],
      work: [{ _id: "work-f1", kind: "findings_delta", status: "succeeded", candidateIds: ["f1"] }],
      findings: [{ _id: "f1", state: "open" }],
    },
  });
  const out = await w.fn();
  assert.deepStrictEqual([out.deliver.outcomes, w.collections.outbox.docs[0].status, w.collections.outbox.docs[0].heldReason], [{ sent: 1 }, "sent", "finding_read_incomplete"]);
  assert.strictEqual(w.calls.get.length, 0);
});

function agentEngineTokenPosts(w) {
  return w.calls.post.filter((r) => r.url === "https://agentengine.mongodb.com/api/v1/oauth/token").length;
}

test("tokens: a run with no open execution mints no Agent Engine token, and several reads in one run share one", async () => {
  const idle = load();
  await idle.fn();
  assert.strictEqual(agentEngineTokenPosts(idle), 0);
  const rows = [row(), row({ _id: "work-a2", executionId: "exec-a2", sessionId: "session-a2" }), row({ _id: "work-a3", executionId: "exec-a3", sessionId: "session-a3" })];
  const executions = {};
  rows.forEach((r) => {
    executions[r.executionId] = { success: true, execution: { execution_id: r.executionId, status: "running", session_id: r.sessionId } };
  });
  const busy = load({ seed: { work: rows }, executions });
  await busy.fn();
  assert.strictEqual(busy.calls.https.length, 3);
  assert.strictEqual(agentEngineTokenPosts(busy), 1);
});

test("an invokeConfig the reader rejects is recorded, nothing is read, and the delivery recovery still runs", async () => {
  const notice = { _id: "notice:work_uncertain:w1", kind: "notice", cause: "work_uncertain:w1", text: "A notice.", status: "queued", createdAt: new Date(NOW - 60000) };
  for (const invokeConfig of [undefined, { workspaceId: "w1" }, { projectId: "p1", workspaceId: "w1" }]) {
    const w = load({ seed: { work: [row()], outbox: [clone(notice)] }, values: { invokeConfig } });
    const out = await w.fn();
    assert.match(out.reconcile.configError, /^invokeConfig: /);
    assert.strictEqual(w.calls.https.length, 0);
    assert.strictEqual(out.deliver.outcomes.sent, 1);
    const state = w.collections.gateState.docs.find((d) => d._id === "reconcile");
    assert.match(state.lastRun.configError, /^invokeConfig: /);
  }
});

test("reconcileConfig overrides the read budget but never the project, workspace or version", async () => {
  const w = load({ seed: { work: [row()] }, executions: { "exec-a1": COMPLETED }, values: { reconcileConfig: { attempts: 1, projectId: "evil" } } });
  await w.fn();
  assert.match(w.calls.https[0].path, /^\/api\/v1\/projects\/p1\//);
});

test("the wrapper has no way to start a run", () => {
  const source = fs.readFileSync(WRAPPER, "utf8");
  assert.doesNotMatch(source, /mongodbot-invoke|startRun|dailyBudget/);
});
