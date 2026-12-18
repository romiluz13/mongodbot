"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("events");
const { createExecutionReader } = require("./executionReader");

const CONFIG = { projectId: "proj 1", workspaceId: "ws-1", apiVersion: "2026-01-01", timeoutMs: 1000, maxBytes: 4096, attempts: 3 };

function makeClock() {
  const timers = [];
  return {
    timers,
    setTimeout(fn, ms) {
      const timer = { fn, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) {
      if (timer) timer.cleared = true;
    },
    fireLast() {
      const live = timers.filter((t) => !t.cleared);
      const timer = live[live.length - 1];
      timer.cleared = true;
      timer.fn();
    },
  };
}

// script: one entry per request, each (req, ctx) => void, called after req.end()
function harness(script, options) {
  const opts = options || {};
  const clock = makeClock();
  const state = { requests: [], tokens: 0 };
  const deps = {
    clock,
    request(options2, callback) {
      const req = new EventEmitter();
      req.options = options2;
      req.aborted = 0;
      req.abort = () => {
        req.aborted += 1;
      };
      req.end = () => {
        const step = script[state.requests.length - 1];
        if (!step) throw new Error("unscripted request " + state.requests.length);
        step(req, callback);
      };
      state.requests.push(req);
      if (opts.requestThrows && state.requests.length === 1) throw new Error("socket exploded");
      return req;
    },
    getToken:
      opts.getToken ||
      (async () => {
        state.tokens += 1;
        return "tok-123";
      }),
  };
  return { deps, clock, state, reader: createExecutionReader(deps, Object.assign({}, CONFIG, opts.config)) };
}

function respond(status, body, headers) {
  return (req, callback) => {
    const res = new EventEmitter();
    res.statusCode = status;
    res.headers = headers || { "content-type": "application/vnd.agent-engine-2026-01-01+json" };
    callback(res);
    const chunks = typeof body === "string" ? [body] : body;
    chunks.forEach((chunk) => res.emit("data", Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    res.emit("end");
  };
}

const COMPLETED = JSON.stringify({ success: true, execution: { execution_id: "e1", status: "completed", session_id: "s1" } });

test("it reads GET executions/{id} with workspace_id, the bearer token and the versioned Accept header", async () => {
  const h = harness([respond(200, COMPLETED)]);
  const out = await h.reader.read("exec/1");
  assert.strictEqual(out.ok, true);
  assert.deepStrictEqual(out.body, JSON.parse(COMPLETED));
  const options = h.state.requests[0].options;
  assert.strictEqual(options.method, "GET");
  assert.strictEqual(options.hostname, "agentengine.mongodb.com");
  assert.strictEqual(options.path, "/api/v1/projects/proj%201/executions/exec%2F1?workspace_id=ws-1");
  assert.strictEqual(options.headers.Authorization, "Bearer tok-123");
  assert.strictEqual(options.headers.Accept, "application/vnd.agent-engine-2026-01-01+json");
  assert.strictEqual(h.state.tokens, 1);
});

test("a host in the config overrides the default host", async () => {
  const h = harness([respond(200, COMPLETED)], { config: { host: "example.test" } });
  await h.reader.read("e1");
  assert.strictEqual(h.state.requests[0].options.hostname, "example.test");
});

test("404 is not_found and is not retried; 401 and 403 are auth and are not retried; other 4xx is request_rejected", async () => {
  const a = harness([respond(404, "{}")]);
  assert.deepStrictEqual(await a.reader.read("e1"), { ok: false, kind: "not_found", status: 404 });
  assert.strictEqual(a.state.requests.length, 1);
  for (const status of [401, 403]) {
    const b = harness([respond(status, "{}")]);
    assert.deepStrictEqual(await b.reader.read("e1"), { ok: false, kind: "auth", status });
    assert.strictEqual(b.state.requests.length, 1);
  }
  const c = harness([respond(422, "{}")]);
  assert.deepStrictEqual(await c.reader.read("e1"), { ok: false, kind: "request_rejected", status: 422 });
  assert.strictEqual(c.state.requests.length, 1);
});

test("a 500, 429 or malformed body is retried and a later success wins", async () => {
  const h = harness([respond(500, "oops"), respond(429, "{}"), respond(200, "not json"), respond(200, COMPLETED)], { config: { attempts: 4 } });
  const out = await h.reader.read("e1");
  assert.strictEqual(out.ok, true);
  assert.strictEqual(h.state.requests.length, 4);
});

test("the retry budget is bounded: after the attempts the read is reported transient", async () => {
  const h = harness([respond(503, "x"), respond(503, "x"), respond(503, "x"), respond(200, COMPLETED)]);
  const out = await h.reader.read("e1");
  assert.deepStrictEqual(out, { ok: false, kind: "transient", reason: "http_status", status: 503 });
  assert.strictEqual(h.state.requests.length, 3);
});

test("a read that never answers is aborted at the timeout and retried within the budget", async () => {
  const h = harness([() => {}, respond(200, COMPLETED)]);
  const pending = h.reader.read("e1");
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(h.clock.timers[0].ms, 1000);
  h.clock.fireLast();
  const out = await pending;
  assert.strictEqual(out.ok, true);
  assert.strictEqual(h.state.requests[0].aborted, 1);
  assert.strictEqual(h.state.requests.length, 2);
});

test("a request error, a synchronous request failure and an aborted response are transient", async () => {
  const a = harness([(req) => req.emit("error", new Error("ECONNRESET")), (req) => req.emit("error", new Error("ECONNRESET")), (req) => req.emit("error", new Error("ECONNRESET"))]);
  assert.deepStrictEqual(await a.reader.read("e1"), { ok: false, kind: "transient", reason: "request_error", detail: "ECONNRESET" });
  const b = harness([null, respond(200, COMPLETED)], { requestThrows: true });
  assert.strictEqual((await b.reader.read("e1")).ok, true);
  const dropped = (req, callback) => {
    const res = new EventEmitter();
    res.statusCode = 200;
    res.headers = {};
    callback(res);
    res.emit("aborted");
  };
  const c = harness([dropped, dropped, dropped]);
  assert.deepStrictEqual(await c.reader.read("e1"), { ok: false, kind: "transient", reason: "response_aborted" });
});

test("a response over the byte cap is too_large and is not retried", async () => {
  const h = harness([respond(200, ["x".repeat(3000), "y".repeat(3000)])]);
  assert.deepStrictEqual(await h.reader.read("e1"), { ok: false, kind: "too_large" });
  assert.strictEqual(h.state.requests.length, 1);
  assert.strictEqual(h.state.requests[0].aborted, 1);
});

test("a JSON body that is not an object is transient, never a result", async () => {
  const h = harness([respond(200, "[1]"), respond(200, "null"), respond(200, '"completed"')]);
  const out = await h.reader.read("e1");
  assert.strictEqual(out.kind, "transient");
  assert.strictEqual(out.reason, "bad_body");
});

test("a multi-byte character split across chunks is decoded whole", async () => {
  const bytes = Buffer.from(JSON.stringify({ execution: { status: "completed", note: "é" } }));
  const split = bytes.indexOf(0xc3) + 1;
  const h = harness([respond(200, [bytes.slice(0, split), bytes.slice(split)])]);
  const out = await h.reader.read("e1");
  assert.strictEqual(out.body.execution.note, "é");
});

test("a token failure is retried and then reported as token_failed without leaking the message", async () => {
  let calls = 0;
  const h = harness([], {
    getToken: async () => {
      calls += 1;
      throw new Error("Agent Engine token request failed: auth");
    },
  });
  const out = await h.reader.read("e1");
  assert.deepStrictEqual(out, { ok: false, kind: "transient", reason: "token_failed", detail: "Agent Engine token request failed: auth" });
  assert.strictEqual(calls, 3);
  assert.strictEqual(h.state.requests.length, 0);
});

test("an empty token is a token failure", async () => {
  const h = harness([], { getToken: async () => "" });
  assert.strictEqual((await h.reader.read("e1")).reason, "token_failed");
});

test("the configuration is checked when the reader is created", () => {
  const deps = { request() {}, getToken() {}, clock: { setTimeout() {}, clearTimeout() {} } };
  assert.throws(() => createExecutionReader(deps, Object.assign({}, CONFIG, { projectId: "" })), /projectId/);
  assert.throws(() => createExecutionReader(deps, Object.assign({}, CONFIG, { workspaceId: undefined })), /workspaceId/);
  assert.throws(() => createExecutionReader(deps, Object.assign({}, CONFIG, { apiVersion: undefined })), /apiVersion/);
  assert.throws(() => createExecutionReader(deps, Object.assign({}, CONFIG, { timeoutMs: 0 })), /timeoutMs/);
  assert.throws(() => createExecutionReader(deps, Object.assign({}, CONFIG, { maxBytes: -1 })), /maxBytes/);
  assert.throws(() => createExecutionReader(deps, Object.assign({}, CONFIG, { attempts: 0 })), /attempts/);
  assert.throws(() => createExecutionReader({}, CONFIG), /deps.request/);
  assert.throws(() => createExecutionReader({ request() {}, getToken() {} }, CONFIG), /deps.clock/);
});
