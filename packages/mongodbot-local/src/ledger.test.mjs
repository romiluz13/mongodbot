import assert from "node:assert";
import http from "node:http";
import test, { after, before } from "node:test";

import { createGateway } from "./gateway.mjs";
import { createLedger } from "./ledger.mjs";
import { once, sleep, sse, startServer, openStore, storeSkip } from "./testSupport.mjs";

const skip = await storeSkip();
const options = skip ? { skip } : {};
const INVOKE_PATH = "/api/v1/projects/local/workspaces/mongodbot/invokeStream";

let store;
before(async () => {
  if (!skip) store = await openStore();
});
after(async () => {
  if (store) await store.close();
});

function request(port, method, path, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers: { "Content-Type": "application/json" } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

const readExecution = (port, id) => request(port, "GET", "/api/v1/projects/local/executions/" + id + "?workspace_id=mongodbot");

async function withLedgerGateway(upstreamHandler, gatewayOptions, body) {
  const upstream = await startServer(upstreamHandler);
  const collection = store.db.collection("executions");
  const gateway = await createGateway({ port: 0, projectId: "live", upstream: upstream.url, ledger: createLedger(collection), ...gatewayOptions });
  try {
    return await body({ gateway, collection });
  } finally {
    await gateway.close();
    await upstream.close();
  }
}

const open = (id, ...rest) => (req, res) => {
  res.writeHead(200, { "Content-Type": "text/event-stream", "X-Session-ID": "sess-1" });
  res.write(sse({ chunk_type: "progress", content: "go", execution_id: id }));
  for (const frame of rest) res.write(sse(frame));
  return res;
};

test("the ledger reports running while the stream drains, then completed with the done frame's content", options, async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  await withLedgerGateway(
    async (req, res) => {
      open("led-1")(req, res);
      await gate;
      res.write(sse({ chunk_type: "done", content: '{"kind":"reply"}' }));
      res.end();
    },
    {},
    async ({ gateway }) => {
      const finished = once(gateway.events, "run:end");
      const posted = request(gateway.port, "POST", INVOKE_PATH, JSON.stringify({ user_id: "owner", message: "hi" }));
      let running = await readExecution(gateway.port, "led-1");
      for (let tries = 0; running.status === 404 && tries < 100; tries++) {
        await sleep(20);
        running = await readExecution(gateway.port, "led-1");
      }
      assert.strictEqual(running.status, 200);
      assert.deepStrictEqual(JSON.parse(running.body), { success: true, execution: { execution_id: "led-1", status: "running", session_id: "sess-1" } });
      release();
      await posted;
      await finished;
      const completed = JSON.parse((await readExecution(gateway.port, "led-1")).body);
      assert.deepStrictEqual(completed, { success: true, execution: { execution_id: "led-1", status: "completed", session_id: "sess-1", result: '{"kind":"reply"}' } });
    }
  );
});

test("an error frame ends the run as error and the ledger says so", options, async () => {
  await withLedgerGateway(
    (req, res) => open("led-2", { chunk_type: "error", content: "", error: "model refused" })(req, res).end(),
    {},
    async ({ gateway }) => {
      const finished = once(gateway.events, "run:end");
      await request(gateway.port, "POST", INVOKE_PATH, "{}");
      assert.strictEqual((await finished).outcome, "error");
      const body = JSON.parse((await readExecution(gateway.port, "led-2")).body);
      assert.strictEqual(body.execution.status, "error");
      assert.strictEqual(body.execution.session_id, "sess-1");
    }
  );
});

test("a stream that ends without a done frame is lost: 404, never completed", options, async () => {
  await withLedgerGateway(
    (req, res) => open("led-3", { chunk_type: "text", content: "partial" })(req, res).end(),
    {},
    async ({ gateway, collection }) => {
      const finished = once(gateway.events, "run:end");
      await request(gateway.port, "POST", INVOKE_PATH, "{}");
      assert.strictEqual((await finished).outcome, "unterminated");
      assert.strictEqual((await readExecution(gateway.port, "led-3")).status, 404);
      assert.strictEqual((await collection.findOne({ _id: "led-3" })).status, "lost");
    }
  );
});

test("a stream dropped at the idle bound or the total bound is lost, with the reason kept", options, async () => {
  await withLedgerGateway(
    (req, res) => open("led-4")(req, res),
    { idleMs: 150 },
    async ({ gateway, collection }) => {
      const finished = once(gateway.events, "run:end");
      await request(gateway.port, "POST", INVOKE_PATH, "{}");
      assert.strictEqual((await finished).outcome, "idle");
      assert.strictEqual((await readExecution(gateway.port, "led-4")).status, 404);
      assert.deepStrictEqual(await collection.findOne({ _id: "led-4" }).then((row) => [row.status, row.lostReason]), ["lost", "idle"]);
    }
  );
  await withLedgerGateway(
    (req, res) => {
      open("led-5")(req, res);
      const timer = setInterval(() => res.write(sse({ chunk_type: "text", content: "." })), 30);
      res.on("close", () => clearInterval(timer));
    },
    { idleMs: 1000, totalMs: 250 },
    async ({ gateway, collection }) => {
      const finished = once(gateway.events, "run:end");
      await request(gateway.port, "POST", INVOKE_PATH, "{}");
      assert.strictEqual((await finished).outcome, "cap");
      assert.strictEqual((await collection.findOne({ _id: "led-5" })).lostReason, "cap");
    }
  );
});

test("an unknown execution id is a 404", options, async () => {
  await withLedgerGateway(open("x"), {}, async ({ gateway }) => {
    const reply = await readExecution(gateway.port, "never-seen");
    assert.strictEqual(reply.status, 404);
    assert.strictEqual(JSON.parse(reply.body).success, false);
  });
});

test("rows still running at start are marked lost before the gateway serves anything, and each is reported", options, async () => {
  const collection = store.db.collection("executions");
  await collection.insertMany([
    { _id: "orphan-1", status: "running", sessionId: "s", startedAt: new Date() },
    { _id: "orphan-2", status: "running", sessionId: "s", startedAt: new Date() },
    { _id: "finished-1", status: "completed", sessionId: "s", result: "{}", startedAt: new Date() },
  ]);
  const lost = [];
  const upstream = await startServer(open("unused"));
  const gateway = await createGateway({ port: 0, projectId: "live", upstream: upstream.url, ledger: createLedger(collection), onLost: (entry) => lost.push(entry) });
  try {
    assert.deepStrictEqual(lost.map((entry) => [entry.executionId, entry.reason]).sort(), [["orphan-1", "restart"], ["orphan-2", "restart"]]);
    assert.strictEqual((await readExecution(gateway.port, "orphan-1")).status, 404);
    assert.strictEqual(JSON.parse((await readExecution(gateway.port, "finished-1")).body).execution.status, "completed");
    assert.strictEqual((await collection.findOne({ _id: "orphan-2" })).status, "lost");
  } finally {
    await gateway.close();
    await upstream.close();
  }
});

test("a run the owner stopped reads as cancelled", options, async () => {
  const ledger = createLedger(store.db.collection("cancels"));
  await ledger.start("c-1", "s-1");
  await ledger.cancel("c-1");
  await ledger.lose("c-1", "unterminated");
  assert.strictEqual((await ledger.read("c-1")).execution.status, "cancelled");
});
