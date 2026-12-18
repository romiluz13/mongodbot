// Send wakes the poll, a run's end wakes the reconciler, and Stop cancels the run on the playground.
import assert from "node:assert";
import { EventEmitter } from "node:events";
import http from "node:http";
import test from "node:test";

import { createGateway } from "./gateway.mjs";
import { wakeOnRunEnd } from "./runtime.mjs";
import { once, sleep, sse, startServer } from "./testSupport.mjs";
import { createTelegramStandIn } from "./telegramStandIn.mjs";

const INVOKE_PATH = "/api/v1/projects/local/workspaces/mongodbot/invokeStream";
const WORK = "work-chat-1000001:1:1";
const BODY = JSON.stringify({ user_id: "owner", message: "hi", session_id: "s-1", payload: { kind: "chat", workId: WORK } });

function post(port, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: "POST", path, headers: { "Content-Type": "application/json", ...headers }, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("close", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", () => {});
    });
    req.on("error", reject);
    req.end(body);
  });
}

function fakeLedger() {
  const calls = [];
  const keep = (name) => async (...args) => void calls.push([name, ...args]);
  return { calls, recoverOrphans: async () => [], start: keep("start"), complete: keep("complete"), fail: keep("fail"), cancel: keep("cancel"), lose: keep("lose"), read: async () => null };
}

// A playground whose run stays open until the test, or a cancel, ends it.
async function playground({ cancel = { status: 200, cancelled: true }, id = true } = {}) {
  const p = { stream: null };
  p.server = await startServer((req, res) => {
    if (req.url.endsWith("/cancel")) {
      res.writeHead(cancel.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: cancel.status === 200, execution_id: "ex-1", cancelled: cancel.cancelled, status: cancel.cancelled ? "cancelled" : "completed" }));
      if (cancel.cancelled) p.stream.end();
      return;
    }
    p.stream = res;
    res.writeHead(200, { "Content-Type": "text/event-stream", "X-Session-ID": "s-1" });
    res.flushHeaders();
    if (id) p.frame({ chunk_type: "step", content: "reading", execution_id: "ex-1" });
  });
  p.frame = (frame) => p.stream.write(sse(frame));
  p.cancels = () => p.server.requests.filter((r) => r.url.endsWith("/cancel"));
  return p;
}

async function running(options, body) {
  const upstream = await playground(options);
  const ledger = fakeLedger();
  const stopped = [];
  const gateway = await createGateway({ port: 0, projectId: "live-1", upstream: upstream.server.url, ledger, onStop: async (workId) => void stopped.push(workId) });
  const ends = [];
  gateway.events.on("run:end", (end) => ends.push(end));
  const reply = post(gateway.port, INVOKE_PATH, BODY);
  try {
    for (let i = 0; i < 100 && !(upstream.stream && (options?.id === false || gateway.running()[0]?.step)); i++) await sleep(10);
    await body({ upstream, gateway, ledger, stopped, ends, reply });
  } finally {
    await gateway.close();
    await upstream.server.close();
    await reply.catch(() => {});
  }
}

test("Stop posts to the playground's cancel route with no body, records the run as stopped and ends it as cancelled", async () => {
  await running(undefined, async ({ upstream, gateway, ledger, stopped, ends, reply }) => {
    const ended = once(gateway.events, "run:end");
    assert.deepStrictEqual(await gateway.stop(), { runs: 1, failed: 0 });
    await ended;
    await reply;
    assert.deepStrictEqual(upstream.cancels().map((r) => [r.method, r.url, r.body]), [["POST", "/api/v1/executions/ex-1/cancel", ""]]);
    assert.deepStrictEqual(stopped, [WORK]);
    assert.deepStrictEqual(ends.map((e) => e.outcome), ["cancelled"]);
    assert.deepStrictEqual(ledger.calls.map((c) => c[0]), ["start", "cancel"]);
    assert.deepStrictEqual(gateway.running(), []);
    assert.deepStrictEqual(await gateway.stop(), { runs: 0, failed: 0 });
  });
});

test("Stop before the run has an id shows it as stopping and cancels as soon as the id arrives", async () => {
  await running({ id: false }, async ({ upstream, gateway, ends }) => {
    assert.deepStrictEqual(await gateway.stop(), { runs: 1, failed: 0 });
    assert.strictEqual(gateway.running()[0].stopping, true);
    assert.deepStrictEqual(upstream.cancels(), []);
    const ended = once(gateway.events, "run:end");
    upstream.frame({ chunk_type: "step", content: "reading", execution_id: "ex-1" });
    await ended;
    assert.strictEqual(upstream.cancels().length, 1);
    assert.deepStrictEqual(ends.map((e) => e.outcome), ["cancelled"]);
  });
});

test("a cancel the playground refuses leaves the run running and says so; a second Stop tries again", async () => {
  await running({ cancel: { status: 500, cancelled: false } }, async ({ upstream, gateway, ends }) => {
    assert.deepStrictEqual(await gateway.stop(), { runs: 1, failed: 1 });
    assert.strictEqual(gateway.running()[0].stopping, false);
    await gateway.stop();
    assert.strictEqual(upstream.cancels().length, 2);
    assert.deepStrictEqual(ends, []);
  });
});

test("a cancel of a run that had already finished leaves its own outcome", async () => {
  await running({ cancel: { status: 200, cancelled: false } }, async ({ upstream, gateway, ends }) => {
    await gateway.stop();
    const ended = once(gateway.events, "run:end");
    upstream.frame({ chunk_type: "done", content: "{}" });
    upstream.stream.end();
    await ended;
    assert.deepStrictEqual(ends.map((e) => e.outcome), ["done"]);
  });
});

test("a run's end runs the reconciler and then the poll, so the answer goes out and the next message goes in", async () => {
  const events = new EventEmitter();
  const woken = [];
  let release;
  const scheduler = { wake: (name) => (woken.push(name), name === "reconcile" ? new Promise((resolve) => (release = resolve)) : Promise.resolve()) };
  wakeOnRunEnd(events, scheduler);
  events.emit("run:end", { outcome: "done" });
  assert.deepStrictEqual(woken, ["reconcile"]);
  release();
  await sleep(0);
  assert.deepStrictEqual(woken, ["reconcile", "telegramPoll"]);
});

test("Send wakes the poll once the message is queued, and the Stop route needs the page's key and origin", async () => {
  const sent = [];
  let stops = 0;
  const standIn = await createTelegramStandIn({ port: 0, onSend: () => sent.push("woken"), stop: async () => (stops++, { runs: 1, failed: 0 }), progress: () => [{ startedAt: new Date(0), step: null, stopping: true }, { startedAt: new Date(0), step: null, stopping: false, scheduled: true }] });
  const own = { "X-MongoDBot-Token": standIn.token, Origin: "http://127.0.0.1:" + standIn.port };
  try {
    assert.strictEqual((await post(standIn.port, "/ui/send", JSON.stringify({ text: "" }), own)).status, 400);
    assert.strictEqual((await post(standIn.port, "/ui/send", JSON.stringify({ text: "hi" }), own)).status, 200);
    assert.deepStrictEqual(sent, ["woken"]);
    assert.strictEqual((await post(standIn.port, "/ui/stop", "{}", { Origin: own.Origin })).status, 401);
    assert.strictEqual((await post(standIn.port, "/ui/stop", "{}", { ...own, Origin: "http://evil.example" })).status, 403);
    const reply = await post(standIn.port, "/ui/stop", "{}", own);
    assert.deepStrictEqual([reply.status, JSON.parse(reply.body), stops], [200, { ok: true, runs: 1, failed: 0 }, 1]);
    const view = await new Promise((resolve) => http.get({ host: "127.0.0.1", port: standIn.port, path: "/ui/messages?after=0", headers: own, agent: false }, (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => resolve(JSON.parse(text)));
    }));
    assert.deepStrictEqual(view.progress.map((run) => [run.stopping === true, run.scheduled === true]), [[true, false], [false, true]]);
  } finally {
    await standIn.close();
  }
});

// A playground that keeps one stream per run, named after the run's work id.
async function manyRuns() {
  const streams = new Map();
  const cancels = [];
  const server = await startServer((req, res, body) => {
    const cancel = /^\/api\/v1\/executions\/([^/]+)\/cancel$/.exec(req.url);
    if (cancel) {
      const asked = decodeURIComponent(cancel[1]);
      cancels.push(asked);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, execution_id: asked, cancelled: true, status: "cancelled" }));
      streams.get(asked)?.end();
      return;
    }
    const id = "ex-" + JSON.parse(body).payload.workId;
    streams.set(id, res);
    res.writeHead(200, { "Content-Type": "text/event-stream", "X-Session-ID": "s-1" });
    res.flushHeaders();
    res.write(sse({ chunk_type: "step", content: "reading", execution_id: id }));
  });
  return { server, streams, cancels };
}

const invoked = (port, workId, kind) => post(port, INVOKE_PATH, JSON.stringify({ user_id: "u", message: "m", payload: { kind, workId } }));

test("Stop cancels only the runs the owner started: a scheduled check is named as such and keeps running", async () => {
  const upstream = await manyRuns();
  const stopped = [];
  const gateway = await createGateway({ port: 0, projectId: "live-1", upstream: upstream.server.url, onStop: async (workId) => void stopped.push(workId) });
  const ends = [];
  gateway.events.on("run:end", (end) => ends.push([end.outcome, end.executionId]));
  const replies = [invoked(gateway.port, WORK, "chat"), invoked(gateway.port, "work-advisor-2026-12-08", "findings_delta")];
  try {
    for (let i = 0; i < 200 && gateway.running().filter((run) => run.step).length < 2; i++) await sleep(10);
    assert.deepStrictEqual(gateway.running().map((run) => run.scheduled === true).sort(), [false, true]);
    assert.deepStrictEqual(await gateway.stop(), { runs: 1, failed: 0 });
    await replies[0];
    assert.deepStrictEqual(upstream.cancels, ["ex-" + WORK]);
    assert.deepStrictEqual(stopped, [WORK]);
    assert.deepStrictEqual(ends, [["cancelled", "ex-" + WORK]]);
    assert.deepStrictEqual(gateway.running().map((run) => [run.scheduled, run.stopping]), [[true, false]]);
    assert.deepStrictEqual(await gateway.stop(), { runs: 0, failed: 0 });
  } finally {
    await gateway.close();
    await upstream.server.close();
    await Promise.allSettled(replies);
  }
});

function runRecords(open = []) {
  const runs = new Map(open.map((run) => [run.workId, run.executionId]));
  return { started: (workId, executionId) => void runs.set(workId, executionId), ended: (workId) => void runs.delete(workId), open: () => [...runs].map(([workId, executionId]) => ({ workId, executionId })) };
}

test("a run the runner restarted out of is cancelled upstream at the next start and its cards are released", async () => {
  const upstream = await manyRuns();
  const records = runRecords();
  const first = await createGateway({ port: 0, projectId: "live-1", upstream: upstream.server.url, runs: records });
  const reply = invoked(first.port, WORK, "chat");
  for (let i = 0; i < 200 && !first.running()[0]?.step; i++) await sleep(10);
  await first.close();
  await reply.catch(() => {});
  assert.deepStrictEqual(records.open(), [{ workId: WORK, executionId: "ex-" + WORK }], "closing the runner is no end of the run");
  const released = [];
  const ledger = fakeLedger();
  const second = await createGateway({ port: 0, projectId: "live-1", upstream: upstream.server.url, runs: records, ledger, onStop: async (...args) => void released.push(args) });
  try {
    assert.deepStrictEqual(upstream.cancels, ["ex-" + WORK]);
    assert.deepStrictEqual(released, [[WORK, "released"]]);
    assert.deepStrictEqual(ledger.calls.map((call) => call.slice(0, 2)), [["cancel", "ex-" + WORK]]);
    assert.deepStrictEqual(records.open(), []);
  } finally {
    await second.close();
    await upstream.server.close();
  }
});

test("a run over its time limit is cancelled upstream and its cards are released", async () => {
  for (const limit of [{ idleMs: 150 }, { totalMs: 150 }]) {
    const upstream = await manyRuns();
    const released = [];
    const records = runRecords();
    const gateway = await createGateway({ port: 0, projectId: "live-1", upstream: upstream.server.url, runs: records, onStop: async (...args) => void released.push(args), ...limit });
    const ended = once(gateway.events, "run:end");
    const reply = invoked(gateway.port, WORK, "chat");
    try {
      const end = await ended;
      await reply;
      assert.deepStrictEqual([end.outcome, upstream.cancels, released], ["cancelled", ["ex-" + WORK], [[WORK, "released"]]], JSON.stringify(limit));
      assert.deepStrictEqual(records.open(), []);
    } finally {
      await gateway.close();
      await upstream.server.close();
    }
  }
});

test("the platform's cancel route, which a Function calls at a deadline, cancels the run on the playground", async () => {
  const upstream = await manyRuns();
  const ledger = fakeLedger();
  const gateway = await createGateway({ port: 0, projectId: "live-1", upstream: upstream.server.url, ledger });
  const ends = [];
  gateway.events.on("run:end", (end) => ends.push(end.outcome));
  const reply = invoked(gateway.port, WORK, "chat");
  try {
    for (let i = 0; i < 200 && !gateway.running()[0]?.step; i++) await sleep(10);
    const answered = await post(gateway.port, "/api/v1/projects/p/executions/" + encodeURIComponent("ex-" + WORK) + "/cancel?workspace_id=w", "");
    await reply;
    assert.deepStrictEqual([answered.status, JSON.parse(answered.body)], [200, { execution_id: "ex-" + WORK, cancelled: true, status: "cancelled" }]);
    assert.deepStrictEqual([upstream.cancels, ends, ledger.calls.at(-1).slice(0, 2)], [["ex-" + WORK], ["cancelled"], ["cancel", "ex-" + WORK]]);
    const late = await post(gateway.port, "/api/v1/projects/p/executions/ex-gone/cancel?workspace_id=w", "");
    assert.strictEqual(late.status, 200);
  } finally {
    await gateway.close();
    await upstream.server.close();
  }
});

test("a restart whose cancel the playground answers with no run to cancel asks once, not at every start", async () => {
  const upstream = await startServer((req, res) => (res.writeHead(404, { "Content-Type": "application/json" }), res.end('{"detail":"Execution not found"}')));
  const records = runRecords([{ workId: WORK, executionId: "ex-gone" }]);
  try {
    const gateway = await createGateway({ port: 0, projectId: "live-1", upstream: upstream.url, runs: records });
    await gateway.close();
    assert.deepStrictEqual(records.open(), []);
  } finally {
    await upstream.close();
  }
});

test("a restart that cannot reach the playground still releases the cards, and asks to cancel again at the next start", async () => {
  const records = runRecords([{ workId: WORK, executionId: "ex-left" }]);
  const released = [];
  const gateway = await createGateway({ port: 0, projectId: "live-1", upstream: "http://127.0.0.1:9", runs: records, onStop: async (...args) => void released.push(args) });
  await gateway.close();
  assert.deepStrictEqual([released, records.open()], [[[WORK, "released"]], [{ workId: WORK, executionId: "ex-left" }]]);
});
