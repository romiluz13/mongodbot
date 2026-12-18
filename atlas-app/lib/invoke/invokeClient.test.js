"use strict";

var test = require("node:test");
var assert = require("node:assert");
var EventEmitter = require("events").EventEmitter;
var invokeClient = require("./invokeClient");

var API_VERSION = "2026-09-20-preview";

function makeClock() {
  var now = 0;
  var timers = [];
  var nextId = 1;
  return {
    now: function () {
      return now;
    },
    setTimeout: function (fn, ms) {
      var timer = { id: nextId++, at: now + ms, fn: fn };
      timers.push(timer);
      return timer.id;
    },
    clearTimeout: function (id) {
      timers = timers.filter(function (t) {
        return t.id !== id;
      });
    },
    pending: function () {
      return timers.length;
    },
    advance: function (ms) {
      var target = now + ms;
      for (;;) {
        var due = timers
          .filter(function (t) {
            return t.at <= target;
          })
          .sort(function (a, b) {
            return a.at - b.at;
          })[0];
        if (!due) break;
        timers = timers.filter(function (t) {
          return t !== due;
        });
        now = due.at;
        due.fn();
      }
      now = target;
    },
  };
}

function makeHarness(overrides) {
  overrides = overrides || {};
  var h = {
    clock: makeClock(),
    requests: [],
    binds: [],
    tokenCalls: 0,
    req: null,
    res: null,
    socket: null,
  };
  var sentResolve;
  h.sent = new Promise(function (resolve) {
    sentResolve = resolve;
  });

  h.deps = {
    clock: h.clock,
    request: function (options, callback) {
      if (overrides.requestThrows) throw overrides.requestThrows;
      var req = new EventEmitter();
      req.options = options;
      req.written = [];
      req.aborted = 0;
      req.write = function (chunk) {
        req.written.push(chunk);
      };
      req.end = function (chunk) {
        if (chunk !== undefined) req.written.push(chunk);
        sentResolve();
      };
      req.abort = function () {
        req.aborted += 1;
      };
      req.callback = callback;
      h.req = req;
      h.requests.push(req);
      return req;
    },
    getToken:
      overrides.getToken ||
      function () {
        h.tokenCalls += 1;
        return Promise.resolve("tok-123");
      },
    bindExecution:
      overrides.bindExecution ||
      function (workId, ids) {
        h.binds.push({ workId: workId, ids: ids });
        return Promise.resolve();
      },
  };

  h.connect = function () {
    h.socket = new EventEmitter();
    h.req.emit("socket", h.socket);
    h.socket.emit("secureConnect");
  };
  h.open = function (status, headers) {
    if (!h.socket) h.connect();
    var res = new EventEmitter();
    res.statusCode = status;
    res.headers = headers;
    h.res = res;
    h.req.callback(res);
    return res;
  };
  h.openSSE = function (headers) {
    var merged = { "content-type": "text/event-stream", "x-session-id": "sess-1" };
    Object.keys(headers || {}).forEach(function (k) {
      merged[k] = headers[k];
    });
    return h.open(200, merged);
  };
  h.data = function (chunk) {
    h.res.emit("data", Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8"));
  };
  h.end = function () {
    h.res.emit("end");
    h.res.emit("close");
  };
  h.tick = function () {
    return new Promise(function (resolve) {
      setImmediate(resolve);
    });
  };
  return h;
}

function makeClient(h, configOverrides) {
  var config = {
    projectId: "proj-1",
    workspaceId: "ws-1",
    apiVersion: API_VERSION,
    idleTimeoutMs: 1000,
    absoluteTimeoutMs: 5000,
    maxBytes: 4096,
  };
  Object.keys(configOverrides || {}).forEach(function (k) {
    config[k] = configOverrides[k];
  });
  return invokeClient.createInvokeClient(h.deps, config);
}

var INPUT = {
  workId: "work-1",
  sessionId: "sess-1",
  userId: "owner",
  payload: { delta: "alert-1" },
};

function frame(obj) {
  return "data: " + JSON.stringify(obj) + "\n\n";
}

function started(h, client, input) {
  var promise = client.startRun(input || INPUT);
  return h.sent.then(function () {
    return promise;
  });
}

test("streams: starts a run from the first frame carrying execution_id", async function () {
  var h = makeHarness();
  var client = makeClient(h);
  var promise = client.startRun(INPUT);
  await h.sent;
  h.openSSE();
  h.data(frame({ chunk_type: "text", content: "hi", metadata: {}, execution_id: "exec-9" }));
  var result = await promise;
  assert.deepStrictEqual(result, { state: "started", executionId: "exec-9", sessionId: "sess-1" });
  assert.deepStrictEqual(h.binds, [
    { workId: "work-1", ids: { executionId: "exec-9", sessionId: "sess-1" } },
  ]);
  assert.strictEqual(h.req.aborted, 1, "request is torn down on purpose after the bind");
});

test("streams: request follows invokeStream URL, headers and body of the docs and official client", async function () {
  var h = makeHarness();
  var client = makeClient(h);
  var promise = client.startRun({
    workId: "work-1",
    sessionId: "sess-1",
    userId: "owner",
    payload: { delta: "alert-1" },
    message: "diagnose",
  });
  await h.sent;
  var o = h.req.options;
  assert.strictEqual(o.method, "POST");
  assert.strictEqual(o.hostname, "agentengine.mongodb.com");
  assert.strictEqual(o.path, "/api/v1/projects/proj-1/workspaces/ws-1/invokeStream");
  assert.strictEqual(o.headers["Authorization"], "Bearer tok-123");
  assert.strictEqual(o.headers["Content-Type"], "application/json");
  assert.strictEqual(
    o.headers["Accept"],
    "text/event-stream, application/vnd.agent-engine-" + API_VERSION + "+json"
  );
  assert.strictEqual(o.headers["X-Session-ID"], "sess-1");
  var body = h.req.written.join("");
  assert.strictEqual(o.headers["Content-Length"], Buffer.byteLength(body));
  assert.deepStrictEqual(JSON.parse(body), {
    message: "diagnose",
    session_id: "sess-1",
    user_id: "owner",
    payload: { workId: "work-1", delta: "alert-1" },
  });
  h.openSSE();
  h.data(frame({ chunk_type: "text", content: "", metadata: {}, execution_id: "e" }));
  await promise;
});

test("streams: takes the id from metadata.execution_id and keeps the response X-Session-ID", async function () {
  var h = makeHarness();
  var client = makeClient(h);
  var promise = client.startRun({ workId: "w", userId: "owner", payload: {} });
  await h.sent;
  h.openSSE({ "x-session-id": "platform-sess" });
  h.data(frame({ chunk_type: "step", content: "", metadata: { execution_id: "exec-meta" } }));
  var result = await promise;
  assert.deepStrictEqual(result, {
    state: "started",
    executionId: "exec-meta",
    sessionId: "platform-sess",
  });
  assert.strictEqual(h.req.options.headers["X-Session-ID"], undefined);
});

function runChunks(chunks, headers) {
  var h = makeHarness();
  var client = makeClient(h);
  var promise = client.startRun(INPUT);
  return h.sent.then(function () {
    h.openSSE(headers);
    chunks.forEach(function (c) {
      h.data(c);
    });
    return promise.then(function (result) {
      return { result: result, h: h };
    });
  });
}

var MULTI_BYTE_STREAM = Buffer.from(
  ": keep-alive\n\n" +
    frame({ chunk_type: "text", content: "שלום 🙂 café", metadata: {} }) +
    frame({ chunk_type: "text", content: "x", metadata: { execution_id: "exec-é-🙂" } }),
  "utf8"
);

test("sse: an event split at every byte boundary, inside multi-byte characters, still yields the exact id", async function () {
  for (var i = 1; i < MULTI_BYTE_STREAM.length; i++) {
    var out = await runChunks([MULTI_BYTE_STREAM.slice(0, i), MULTI_BYTE_STREAM.slice(i)]);
    assert.strictEqual(out.result.state, "started", "split at " + i);
    assert.strictEqual(out.result.executionId, "exec-é-🙂", "split at " + i);
  }
});

test("sse: one byte per chunk yields the exact id", async function () {
  var chunks = [];
  for (var i = 0; i < MULTI_BYTE_STREAM.length; i++) chunks.push(MULTI_BYTE_STREAM.slice(i, i + 1));
  var out = await runChunks(chunks);
  assert.strictEqual(out.result.executionId, "exec-é-🙂");
});

test("sse: CRLF, lone CR and a CR/LF pair split across chunks all terminate lines", async function () {
  var json = JSON.stringify({ chunk_type: "text", execution_id: "exec-crlf" });
  var variants = [
    ["data: " + json + "\r\n\r\n"],
    ["data: " + json + "\r\r"],
    ["data: " + json + "\r", "\n\r", "\n"],
    ["data: " + json + "\r\n", "\r\n"],
  ];
  for (var i = 0; i < variants.length; i++) {
    var out = await runChunks(variants[i]);
    assert.strictEqual(out.result.executionId, "exec-crlf", "variant " + i);
  }
});

test("sse: comments, other fields, a leading BOM, no-space data, multi-line data and [DONE] are handled per the event-stream rules", async function () {
  var out = await runChunks([
    "﻿: comment\n" +
      "event: message\nid: 7\nretry: 100\n" +
      "data:[DONE]\n\n" +
      "data:\n\n" +
      'data: {"chunk_type":"text",\n' +
      'data: "execution_id":"exec-multi"}\n\n',
  ]);
  assert.strictEqual(out.result.executionId, "exec-multi");
});

test("sse: a CR at the end of a chunk followed by LF at the start of the next is one line break", async function () {
  var out = await runChunks([
    'data: {"chunk_type":"text",\r',
    '\ndata: "execution_id":"exec-carry"}\r\n\r\n',
  ]);
  assert.strictEqual(out.result.executionId, "exec-carry");
});

test("sse: only a stream's last, unterminated event is discarded at end of stream", async function () {
  var h = makeHarness();
  var client = makeClient(h);
  var promise = client.startRun(INPUT);
  await h.sent;
  h.openSSE();
  h.data('data: {"chunk_type":"text","execution_id":"exec-unterminated"}');
  h.end();
  var result = await promise;
  assert.strictEqual(result.state, "uncertain");
  assert.strictEqual(result.reason, "stream_ended");
});

test("not_admitted: only the confirmed-rejection statuses 400, 401, 403, 404 and 422, with no bind and the request torn down", async function () {
  var statuses = [400, 401, 403, 404, 422];
  for (var i = 0; i < statuses.length; i++) {
    var h = makeHarness();
    var client = makeClient(h);
    var promise = client.startRun(INPUT);
    await h.sent;
    h.open(statuses[i], { "content-type": "application/json" });
    var result = await promise;
    assert.deepStrictEqual(result, {
      state: "not_admitted",
      reason: "http_status",
      status: statuses[i],
    });
    assert.strictEqual(h.binds.length, 0);
    assert.strictEqual(h.req.aborted, 1);
  }
});

test("uncertain: every other non-2xx status may follow an admitted run", async function () {
  var statuses = [300, 304, 406, 408, 409, 429, 500, 502, 503, 504];
  for (var i = 0; i < statuses.length; i++) {
    var h = makeHarness();
    var client = makeClient(h);
    var promise = client.startRun(INPUT);
    await h.sent;
    h.open(statuses[i], { "content-type": "application/json" });
    var result = await promise;
    assert.deepStrictEqual(result, {
      state: "uncertain",
      reason: "http_status_unconfirmed",
      status: statuses[i],
    });
    assert.strictEqual(h.binds.length, 0);
    assert.strictEqual(h.req.aborted, 1);
    assert.strictEqual(h.requests.length, 1, "no re-POST");
  }
});

test("uncertain: a 2xx with the wrong media type; text/event-stream parameters and case are accepted", async function () {
  var h = makeHarness();
  var client = makeClient(h);
  var promise = client.startRun(INPUT);
  await h.sent;
  h.open(200, { "content-type": "application/json; charset=utf-8" });
  var result = await promise;
  assert.deepStrictEqual(result, {
    state: "uncertain",
    reason: "wrong_media_type",
    mediaType: "application/json",
  });
  assert.strictEqual(h.binds.length, 0);
  assert.strictEqual(h.req.aborted, 1);

  var ok = await runChunks(
    [frame({ chunk_type: "text", execution_id: "e1" })],
    { "content-type": "Text/Event-Stream; charset=utf-8" }
  );
  assert.strictEqual(ok.result.state, "started");
});

test("uncertain: a missing content-type is the wrong media type", async function () {
  var h = makeHarness();
  var client = makeClient(h);
  var promise = client.startRun(INPUT);
  await h.sent;
  h.open(200, {});
  var result = await promise;
  assert.strictEqual(result.state, "uncertain");
  assert.strictEqual(result.reason, "wrong_media_type");
});

test("not_admitted: no token means no request is written", async function () {
  var failures = [
    function () {
      return Promise.reject(new Error("oauth down"));
    },
    function () {
      throw new Error("sync boom");
    },
    function () {
      return Promise.resolve("");
    },
  ];
  for (var i = 0; i < failures.length; i++) {
    var h = makeHarness({ getToken: failures[i] });
    var client = makeClient(h);
    var result = await client.startRun(INPUT);
    assert.strictEqual(result.state, "not_admitted", "failure " + i);
    assert.strictEqual(result.reason, "token_failed", "failure " + i);
    assert.strictEqual(h.requests.length, 0, "failure " + i);
  }
});

test("not_admitted: invalid input is refused before any token or request", async function () {
  var bad = [
    { workId: "w", sessionId: "has space", userId: "owner", payload: {} },
    { workId: "w", sessionId: new Array(130).join("a"), userId: "owner", payload: {} },
    { workId: "", sessionId: "s", userId: "owner", payload: {} },
    { workId: "w", sessionId: "s", userId: "", payload: {} },
    { workId: "w", sessionId: "s", userId: "owner", payload: "text" },
  ];
  for (var i = 0; i < bad.length; i++) {
    var h = makeHarness();
    var result = await makeClient(h).startRun(bad[i]);
    assert.strictEqual(result.state, "not_admitted", "input " + i);
    assert.strictEqual(result.reason, "invalid_input", "input " + i);
    assert.strictEqual(h.tokenCalls, 0);
    assert.strictEqual(h.requests.length, 0);
  }
});

test("not_admitted: a failure before the TLS handshake completes (nothing could be written)", async function () {
  var h = makeHarness();
  var promise = makeClient(h).startRun(INPUT);
  await h.sent;
  h.socket = new EventEmitter();
  h.req.emit("socket", h.socket);
  var err = new Error("connect ECONNREFUSED");
  err.code = "ECONNREFUSED";
  h.req.emit("error", err);
  var result = await promise;
  assert.deepStrictEqual(result, {
    state: "not_admitted",
    reason: "connect_failed",
    detail: "connect ECONNREFUSED",
  });
  assert.strictEqual(h.req.aborted, 1);
});

test("not_admitted: a synchronous failure creating the request", async function () {
  var h = makeHarness({ requestThrows: new Error("bad header") });
  var result = await makeClient(h).startRun(INPUT);
  assert.strictEqual(result.state, "not_admitted");
  assert.strictEqual(result.reason, "request_failed");
});

test("uncertain: a connection error after the handshake, before any response, may have reached the gateway", async function () {
  var h = makeHarness();
  var promise = makeClient(h).startRun(INPUT);
  await h.sent;
  h.connect();
  var err = new Error("socket hang up");
  err.code = "ECONNRESET";
  h.req.emit("error", err);
  var result = await promise;
  assert.strictEqual(result.state, "uncertain");
  assert.strictEqual(result.reason, "request_error");
  assert.strictEqual(h.binds.length, 0);
});

function deferred() {
  var d = {};
  d.promise = new Promise(function (resolve, reject) {
    d.resolve = resolve;
    d.reject = reject;
  });
  return d;
}

async function openStream(overrides, configOverrides) {
  var h = makeHarness(overrides);
  var promise = makeClient(h, configOverrides).startRun(INPUT);
  await h.sent;
  h.openSSE();
  return { h: h, promise: promise };
}

test("uncertain: idle deadline with no frame, and every chunk resets it", async function () {
  var s = await openStream();
  s.h.clock.advance(999);
  s.h.data(": keep-alive\n\n");
  s.h.clock.advance(999);
  s.h.data(": keep-alive\n\n");
  s.h.clock.advance(1000);
  var result = await s.promise;
  assert.deepStrictEqual(result, { state: "uncertain", reason: "idle_timeout" });
  assert.strictEqual(s.h.req.aborted, 1);
  assert.strictEqual(s.h.clock.pending(), 0, "no timer outlives the settled attempt");
  assert.strictEqual(s.h.requests.length, 1);
});

test("uncertain: the absolute deadline bounds a stream that keeps the idle timer fed", async function () {
  var s = await openStream();
  for (var i = 0; i < 5; i++) {
    s.h.clock.advance(900);
    s.h.data(": keep-alive\n\n");
  }
  s.h.clock.advance(500);
  var result = await s.promise;
  assert.deepStrictEqual(result, { state: "uncertain", reason: "absolute_timeout" });
  assert.strictEqual(s.h.binds.length, 0);
});

test("uncertain: the byte cap, counted on raw bytes across chunks", async function () {
  var s = await openStream({}, { maxBytes: 100 });
  s.h.data(Buffer.alloc(60, 0x3a));
  s.h.data(Buffer.alloc(41, 0x3a));
  var result = await s.promise;
  assert.deepStrictEqual(result, { state: "uncertain", reason: "byte_cap" });
  var exact = await openStream({}, { maxBytes: 100 });
  exact.h.data(Buffer.alloc(99, 0x3a));
  exact.h.data(Buffer.from("\n", "utf8"));
  exact.h.end();
  assert.strictEqual((await exact.promise).reason, "stream_ended", "exactly maxBytes is allowed");
});

test("uncertain: an abrupt end of stream, an aborted response and a close without end", async function () {
  var cases = [
    ["stream_ended", function (h) { h.end(); }],
    ["response_aborted", function (h) { h.res.emit("aborted"); }],
    ["response_error", function (h) { h.res.emit("error", new Error("boom")); }],
    ["response_closed", function (h) { h.res.emit("close"); }],
  ];
  for (var i = 0; i < cases.length; i++) {
    var s = await openStream();
    cases[i][1](s.h);
    var result = await s.promise;
    assert.strictEqual(result.state, "uncertain", cases[i][0]);
    assert.strictEqual(result.reason, cases[i][0]);
  }
});

test("uncertain: a malformed frame (bad JSON, non-object, bad chunk_type or id type)", async function () {
  var bad = [
    "data: {not json}\n\n",
    "data: [1,2]\n\n",
    "data: null\n\n",
    'data: {"content":"no chunk_type"}\n\n',
    'data: {"chunk_type":"text","execution_id":42}\n\n',
    'data: {"chunk_type":"text","metadata":"x"}\n\n',
    'data: {"chunk_type":"text","metadata":{"execution_id":7}}\n\n',
  ];
  for (var i = 0; i < bad.length; i++) {
    var s = await openStream();
    s.h.data(bad[i]);
    var result = await s.promise;
    assert.deepStrictEqual(result, { state: "uncertain", reason: "malformed_frame" }, bad[i]);
    assert.strictEqual(s.h.binds.length, 0);
  }
});

test("uncertain: an error frame without an id; an error frame that carries the id is still bound", async function () {
  var s = await openStream();
  s.h.data(frame({ chunk_type: "error", content: "", metadata: {}, error: "pool full" }));
  assert.deepStrictEqual(await s.promise, { state: "uncertain", reason: "stream_error" });

  var t = await openStream();
  t.h.data(frame({ chunk_type: "error", metadata: {}, error: "failed", execution_id: "exec-err" }));
  var result = await t.promise;
  assert.strictEqual(result.state, "started");
  assert.strictEqual(result.executionId, "exec-err");
});

test("uncertain: a bindExecution failure after the id was seen, with the id kept and no re-POST", async function () {
  var rejects = await openStream({
    bindExecution: function () {
      return Promise.reject(new Error("write conflict"));
    },
  });
  rejects.h.data(frame({ chunk_type: "text", execution_id: "exec-lost" }));
  assert.deepStrictEqual(await rejects.promise, {
    state: "uncertain",
    reason: "bind_failed",
    executionId: "exec-lost",
    detail: "write conflict",
  });
  assert.strictEqual(rejects.h.requests.length, 1);
  assert.strictEqual(rejects.h.req.aborted, 1);

  var throws = await openStream({
    bindExecution: function () {
      throw new Error("sync write failure");
    },
  });
  throws.h.data(frame({ chunk_type: "text", execution_id: "exec-lost-2" }));
  var result = await throws.promise;
  assert.strictEqual(result.state, "uncertain");
  assert.strictEqual(result.reason, "bind_failed");
  assert.strictEqual(result.executionId, "exec-lost-2");
  assert.strictEqual(throws.h.requests.length, 1);
});

test("uncertain: an id with no session id from the response or the caller cannot be bound", async function () {
  var h = makeHarness();
  var promise = makeClient(h).startRun({ workId: "w", userId: "owner", payload: {} });
  await h.sent;
  h.open(200, { "content-type": "text/event-stream" });
  h.data(frame({ chunk_type: "text", execution_id: "exec-nosess" }));
  assert.deepStrictEqual(await promise, {
    state: "uncertain",
    reason: "no_session_id",
    executionId: "exec-nosess",
  });
  assert.strictEqual(h.binds.length, 0);
});

test("failure after the id was seen: the pending bind, not the stream, decides the outcome", async function () {
  var bind = deferred();
  var s = await openStream({
    bindExecution: function () {
      return bind.promise;
    },
  });
  s.h.data(frame({ chunk_type: "text", execution_id: "exec-1" }));
  s.h.data(frame({ chunk_type: "text", execution_id: "exec-2" }));
  s.h.res.emit("error", new Error("stream broke"));
  s.h.req.emit("error", new Error("socket hang up"));
  s.h.end();
  s.h.clock.advance(1500);
  bind.resolve();
  assert.deepStrictEqual(await s.promise, { state: "started", executionId: "exec-1", sessionId: "sess-1" });
});

test("failure after the id was seen: the absolute deadline still bounds a hung bind", async function () {
  var bind = deferred();
  var s = await openStream({
    bindExecution: function () {
      return bind.promise;
    },
  });
  s.h.data(frame({ chunk_type: "text", execution_id: "exec-hung" }));
  s.h.clock.advance(5000);
  assert.deepStrictEqual(await s.promise, {
    state: "uncertain",
    reason: "absolute_timeout",
    executionId: "exec-hung",
  });
  bind.resolve();
  await s.h.tick();
});

test("deadlines before the TLS handshake are not_admitted, once the handshake is done they are uncertain", async function () {
  var h = makeHarness();
  var promise = makeClient(h).startRun(INPUT);
  await h.sent;
  h.socket = new EventEmitter();
  h.req.emit("socket", h.socket);
  h.clock.advance(1000);
  var result = await promise;
  assert.strictEqual(result.state, "not_admitted");
  assert.strictEqual(result.reason, "connect_failed");
  assert.strictEqual(result.detail, "idle_timeout");

  var g = makeHarness();
  var p2 = makeClient(g).startRun(INPUT);
  await g.sent;
  g.connect();
  g.clock.advance(1000);
  assert.deepStrictEqual(await p2, { state: "uncertain", reason: "idle_timeout" });
});

test("not_admitted: a token fetch that outlives the absolute deadline never wrote a request", async function () {
  var never = new Promise(function () {});
  var h = makeHarness({ getToken: function () { return never; } });
  var promise = makeClient(h).startRun(INPUT);
  await h.tick();
  h.clock.advance(5000);
  var result = await promise;
  assert.strictEqual(result.state, "not_admitted");
  assert.strictEqual(result.reason, "token_failed");
  assert.strictEqual(h.requests.length, 0);
});

test("settle once: late events, a second id and later timers change nothing and leave no timer behind", async function () {
  var s = await openStream();
  s.h.data(frame({ chunk_type: "text", execution_id: "exec-once" }));
  var first = await s.promise;
  s.h.data(frame({ chunk_type: "text", execution_id: "exec-twice" }));
  s.h.end();
  s.h.res.emit("error", new Error("late"));
  s.h.req.emit("error", new Error("late"));
  s.h.clock.advance(100000);
  assert.deepStrictEqual(first, { state: "started", executionId: "exec-once", sessionId: "sess-1" });
  assert.strictEqual(s.h.binds.length, 1);
  assert.strictEqual(s.h.req.aborted, 1);
  assert.strictEqual(s.h.clock.pending(), 0);
});

test("settle once: two ids in one chunk bind once; a request without abort falls back to destroy", async function () {
  var h = makeHarness();
  var destroyed = 0;
  var original = h.deps.request;
  h.deps.request = function (options, cb) {
    var req = original(options, cb);
    req.abort = undefined;
    req.destroy = function () {
      destroyed += 1;
    };
    return req;
  };
  var promise = makeClient(h).startRun(INPUT);
  await h.sent;
  h.openSSE();
  h.data(frame({ chunk_type: "text", execution_id: "a" }) + frame({ chunk_type: "text", execution_id: "b" }));
  var result = await promise;
  assert.strictEqual(result.executionId, "a");
  assert.strictEqual(h.binds.length, 1);
  assert.strictEqual(destroyed, 1);
});

test("not_admitted: a payload that cannot be serialised is refused before the request is written", async function () {
  var circular = {};
  circular.self = circular;
  var h = makeHarness();
  var result = await makeClient(h).startRun({ workId: "w", userId: "owner", payload: circular });
  assert.strictEqual(result.state, "not_admitted");
  assert.strictEqual(result.reason, "request_failed");
  assert.strictEqual(h.requests.length, 0);
});

test("config: missing project, workspace, version, deadlines or byte cap fail loudly at creation", function () {
  var good = {
    projectId: "p",
    workspaceId: "w",
    apiVersion: API_VERSION,
    idleTimeoutMs: 1,
    absoluteTimeoutMs: 2,
    maxBytes: 3,
  };
  var h = makeHarness();
  Object.keys(good).forEach(function (key) {
    var bad = Object.assign({}, good);
    delete bad[key];
    assert.throws(function () {
      invokeClient.createInvokeClient(h.deps, bad);
    }, TypeError, key);
  });
  assert.throws(function () {
    invokeClient.createInvokeClient(h.deps, Object.assign({}, good, { maxBytes: 0 }));
  }, TypeError);
  assert.throws(function () {
    invokeClient.createInvokeClient({}, good);
  }, TypeError);
});

test("blocking: off by default; only blocking === true selects invoke", async function () {
  var variants = [undefined, false, "true", 1];
  for (var i = 0; i < variants.length; i++) {
    var h = makeHarness();
    var promise = makeClient(h, { blocking: variants[i] }).startRun(INPUT);
    await h.sent;
    assert.ok(/\/invokeStream$/.test(h.req.options.path), String(variants[i]));
    h.openSSE();
    h.data(frame({ chunk_type: "text", execution_id: "e" }));
    await promise;
  }
});

async function openBlocking(overrides, configOverrides, headers) {
  var h = makeHarness(overrides);
  var config = { blocking: true };
  Object.keys(configOverrides || {}).forEach(function (k) {
    config[k] = configOverrides[k];
  });
  var promise = makeClient(h, config).startRun(INPUT);
  await h.sent;
  h.open(200, headers || { "content-type": "application/json", "x-session-id": "sess-1" });
  return { h: h, promise: promise };
}

var BLOCKING_BODY = JSON.stringify({
  success: true,
  response: "שלום 🙂",
  execution_id: "exec-block-é",
  status: "completed",
});

test("blocking: posts to invoke with the pinned version, reads the whole body across chunks and UTF-8 boundaries, binds, then tears down", async function () {
  var h = makeHarness();
  var promise = makeClient(h, { blocking: true }).startRun(INPUT);
  await h.sent;
  assert.strictEqual(h.req.options.path, "/api/v1/projects/proj-1/workspaces/ws-1/invoke");
  assert.strictEqual(h.req.options.headers["Accept"], "application/vnd.agent-engine-" + API_VERSION + "+json");
  h.open(200, {
    "content-type": "application/vnd.agent-engine-" + API_VERSION + "+json; charset=utf-8",
    "x-session-id": "sess-b",
  });
  var bytes = Buffer.from(BLOCKING_BODY, "utf8");
  for (var i = 0; i < bytes.length; i++) h.data(bytes.slice(i, i + 1));
  assert.strictEqual(h.binds.length, 0, "nothing is bound before the body is complete");
  h.end();
  assert.deepStrictEqual(await promise, { state: "started", executionId: "exec-block-é", sessionId: "sess-b" });
  assert.strictEqual(h.binds.length, 1);
  assert.strictEqual(h.req.aborted, 1);
});

test("blocking: the same admission rule: confirmed rejections are not_admitted, other statuses and a wrong media type are uncertain", async function () {
  var cases = [
    [400, "application/json", { state: "not_admitted", reason: "http_status", status: 400 }],
    [422, "application/json", { state: "not_admitted", reason: "http_status", status: 422 }],
    [429, "application/json", { state: "uncertain", reason: "http_status_unconfirmed", status: 429 }],
    [500, "application/json", { state: "uncertain", reason: "http_status_unconfirmed", status: 500 }],
    [503, "application/json", { state: "uncertain", reason: "http_status_unconfirmed", status: 503 }],
    [200, "text/html", { state: "uncertain", reason: "wrong_media_type", mediaType: "text/html" }],
  ];
  for (var i = 0; i < cases.length; i++) {
    var h = makeHarness();
    var promise = makeClient(h, { blocking: true }).startRun(INPUT);
    await h.sent;
    h.open(cases[i][0], { "content-type": cases[i][1] });
    assert.deepStrictEqual(await promise, cases[i][2], String(cases[i][0]));
    assert.strictEqual(h.binds.length, 0);
    assert.strictEqual(h.requests.length, 1);
  }
});

test("blocking: malformed body, missing id, idle, absolute, byte cap and an abrupt end are uncertain", async function () {
  var b = await openBlocking();
  b.h.data("{not json");
  b.h.end();
  assert.deepStrictEqual(await b.promise, { state: "uncertain", reason: "malformed_frame" });

  var n = await openBlocking();
  n.h.data(JSON.stringify({ success: false, error: "pool full" }));
  n.h.end();
  assert.deepStrictEqual(await n.promise, { state: "uncertain", reason: "no_execution_id" });

  var i = await openBlocking();
  i.h.clock.advance(1000);
  assert.deepStrictEqual(await i.promise, { state: "uncertain", reason: "idle_timeout" });

  var a = await openBlocking();
  for (var k = 0; k < 5; k++) {
    a.h.clock.advance(900);
    a.h.data(" ");
  }
  a.h.clock.advance(500);
  assert.deepStrictEqual(await a.promise, { state: "uncertain", reason: "absolute_timeout" });

  var c = await openBlocking({}, { maxBytes: 10 });
  c.h.data(Buffer.alloc(11, 0x20));
  assert.deepStrictEqual(await c.promise, { state: "uncertain", reason: "byte_cap" });

  var e = await openBlocking();
  e.h.data('{"execution_id":"x"');
  e.h.res.emit("aborted");
  assert.deepStrictEqual(await e.promise, { state: "uncertain", reason: "response_aborted" });
});

test("blocking: a bind failure is uncertain with the id and no re-POST; settle once", async function () {
  var b = await openBlocking({
    bindExecution: function () {
      return Promise.reject(new Error("write conflict"));
    },
  });
  b.h.data(BLOCKING_BODY);
  b.h.end();
  var result = await b.promise;
  assert.strictEqual(result.state, "uncertain");
  assert.strictEqual(result.reason, "bind_failed");
  assert.strictEqual(result.executionId, "exec-block-é");
  b.h.res.emit("error", new Error("late"));
  b.h.clock.advance(100000);
  assert.strictEqual(b.h.requests.length, 1);
  assert.strictEqual(b.h.clock.pending(), 0);
});

test("settle once: after a failure, later events and timers do not settle or tear down again", async function () {
  var s = await openStream();
  s.h.data("data: {bad}\n\n");
  var first = await s.promise;
  s.h.data(frame({ chunk_type: "text", execution_id: "late" }));
  s.h.end();
  s.h.res.emit("aborted");
  s.h.res.emit("error", new Error("late"));
  s.h.req.emit("error", new Error("late"));
  s.h.clock.advance(100000);
  assert.deepStrictEqual(first, { state: "uncertain", reason: "malformed_frame" });
  assert.strictEqual(s.h.req.aborted, 1);
  assert.strictEqual(s.h.binds.length, 0);
  assert.strictEqual(s.h.clock.pending(), 0);
});

// Atlas Functions JavaScript support page, tables "Syntax", "Built-In Objects",
// "Built-In Methods & Properties" (read 2026-11-21): rows marked "No".
var UNSUPPORTED = [
  ["Array static methods", /\bArray\s*\.\s*[A-Za-z_]/],
  ["Number static methods", /\bNumber\s*\.\s*[A-Za-z_]/],
  ["Math methods", /\bMath\b/],
  ["Reflect", /\bReflect\b/],
  ["Proxy", /\bProxy\b/],
  ["WeakSet", /\bWeakSet\b/],
  ["BigInt", /\bBigInt\b/],
  ["BigInt literal", /\b\d+n\b/],
  ["RegExp -y and -u flags", /\/[gimsy]*[yu][gimsuy]*\s*[.;,)]/],
  [
    "RegExp.prototype properties",
    /\.\s*(source|flags|global|ignoreCase|multiline|sticky|unicode|dotAll|lastIndex)\b/,
  ],
  [
    "global Buffer",
    {
      test: function (code) {
        return /\bBuffer\b/.test(code) && !/require\("buffer"\)/.test(code);
      },
    },
  ],
];

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

function unsupportedUses(source) {
  var code = stripComments(source);
  return UNSUPPORTED.filter(function (entry) {
    return entry[1].test(code);
  }).map(function (entry) {
    return entry[0];
  });
}

var fs = require("fs");
var path = require("path");
var vm = require("vm");
var MODULE_SOURCE = fs.readFileSync(path.join(__dirname, "invokeClient.js"), "utf8");

test("runtime scan: the scanner flags every construct the support page marks unsupported", function () {
  var samples = {
    "Array static methods": "if (Array.isArray(x)) {}",
    "Number static methods": "Number.isInteger(1);",
    "Math methods": "Math.floor(1.5);",
    Reflect: "Reflect.ownKeys({});",
    Proxy: "new Proxy({}, {});",
    WeakSet: "new WeakSet();",
    BigInt: "BigInt(1);",
    "BigInt literal": "var a = 10n;",
    "RegExp -y and -u flags": "var re = /a/u;",
    "RegExp.prototype properties": "re.flags;",
    "global Buffer": "Buffer.byteLength(json);",
  };
  UNSUPPORTED.forEach(function (entry) {
    assert.ok(unsupportedUses(samples[entry[0]]).indexOf(entry[0]) !== -1, entry[0]);
  });
  assert.deepStrictEqual(unsupportedUses("// Array.isArray in a comment\nvar a = Object.prototype.toString.call(x);"), []);
  assert.deepStrictEqual(unsupportedUses('var Buffer = require("buffer").Buffer;\nBuffer.byteLength(s);'), []);
});

test("runtime scan: invokeClient.js uses no API the Atlas Functions support page marks unsupported", function () {
  assert.deepStrictEqual(unsupportedUses(MODULE_SOURCE), []);
});

test("runtime scan: invokeClient.js is pure ASCII (the BOM is the escape sequence, not a literal)", function () {
  var offenders = [];
  MODULE_SOURCE.split("\n").forEach(function (line, i) {
    if (/[^\x00-\x7f]/.test(line)) offenders.push(i + 1);
  });
  assert.deepStrictEqual(offenders, []);
  assert.ok(MODULE_SOURCE.indexOf('"\\uFEFF"') !== -1);
});

function loadRestricted() {
  var sandbox = { module: { exports: {} }, require: require };
  vm.createContext(sandbox);
  vm.runInContext(
    [
      "delete Array.isArray; delete Array.from; delete Array.of;",
      "Object.getOwnPropertyNames(Number).forEach(function (k) {",
      "  if (typeof Number[k] === 'function' && k !== 'prototype') delete Number[k];",
      "});",
      "Math = undefined; Reflect = undefined; Proxy = undefined; WeakSet = undefined; BigInt = undefined;",
    ].join("\n"),
    sandbox
  );
  vm.runInContext("typeof Buffer === 'undefined' || (function(){ throw new Error('Buffer global present'); })()", sandbox);
  vm.runInContext(MODULE_SOURCE, sandbox, { filename: "invokeClient.js" });
  return sandbox.module.exports;
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

test("runtime: with the unsupported statics and the global Buffer removed, the stream path and the blocking path still work", async function () {
  var restricted = loadRestricted();
  var h = makeHarness();
  var config = {
    projectId: "p",
    workspaceId: "w",
    apiVersion: API_VERSION,
    idleTimeoutMs: 1000,
    absoluteTimeoutMs: 5000,
    maxBytes: 4096,
  };
  var promise = restricted.createInvokeClient(h.deps, config).startRun(INPUT);
  await h.sent;
  assert.strictEqual(h.req.options.headers["Content-Length"], Buffer.byteLength(h.req.written.join("")));
  h.openSSE();
  h.data(": keep-alive\n\n" + frame({ chunk_type: "text", content: "x", metadata: {}, execution_id: "exec-r" }));
  assert.deepStrictEqual(plain(await promise), { state: "started", executionId: "exec-r", sessionId: "sess-1" });

  var g = makeHarness();
  var blockingConfig = Object.assign({}, config, { blocking: true });
  var p2 = restricted.createInvokeClient(g.deps, blockingConfig).startRun(INPUT);
  await g.sent;
  g.open(200, { "content-type": "application/json", "x-session-id": "sess-1" });
  g.data(BLOCKING_BODY);
  g.end();
  assert.deepStrictEqual(plain(await p2), { state: "started", executionId: "exec-block-é", sessionId: "sess-1" });

  var m = makeHarness();
  var p3 = restricted.createInvokeClient(m.deps, config).startRun(INPUT);
  await m.sent;
  m.openSSE();
  m.data("data: [1,2]\n\n");
  assert.deepStrictEqual(plain(await p3), { state: "uncertain", reason: "malformed_frame" });
});

test("cancel: posts the documented route with the token and no body, and says whether the run was cancelled", async function () {
  var answers = [
    [200, '{"execution_id":"ex 1","cancelled":true,"status":"cancelled"}', true],
    [200, '{"execution_id":"ex 1","cancelled":false,"status":"completed"}', false],
    [404, '{"detail":"Execution not found"}', false],
  ];
  for (var i = 0; i < answers.length; i++) {
    var h = makeHarness();
    var result = makeClient(h).cancel("ex 1");
    await h.sent;
    assert.deepStrictEqual(
      [h.req.options.method, h.req.options.hostname, h.req.options.path, h.req.options.headers.Authorization, h.req.options.headers["Content-Length"], h.req.written],
      ["POST", "agentengine.mongodb.com", "/api/v1/projects/proj-1/executions/ex%201/cancel?workspace_id=ws-1", "Bearer tok-123", 0, []]
    );
    h.open(answers[i][0], { "content-type": "application/json" });
    h.data(answers[i][1]);
    h.end();
    assert.strictEqual(await result, answers[i][2], answers[i][1]);
  }
});

test("cancel: no token, no answer in time or a broken connection say that nothing was cancelled", async function () {
  var h = makeHarness({ getToken: function () { return Promise.reject(new Error("no token")); } });
  assert.strictEqual(await makeClient(h).cancel("ex-1"), false);
  var slow = makeHarness();
  var waiting = makeClient(slow).cancel("ex-1");
  await slow.sent;
  slow.clock.advance(1000);
  assert.strictEqual(await waiting, false);
  var broken = makeHarness();
  var gone = makeClient(broken).cancel("ex-1");
  await broken.sent;
  broken.req.emit("error", new Error("reset"));
  assert.strictEqual(await gone, false);
});
