import assert from "node:assert";
import http from "node:http";
import net from "node:net";
import test from "node:test";

import { createGateway, framesOf, MAX_FRAME_CHARS } from "./gateway.mjs";
import { lanAddress, once, sleep, sse, startServer, tryConnect } from "./testSupport.mjs";

const LIVE = "live-project-1";
const INVOKE_PATH = "/api/v1/projects/local/workspaces/mongodbot/invokeStream";
const BODY = JSON.stringify({ user_id: "owner", message: "hi", session_id: "s-1" });

function post(port, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: "POST", path, headers: { "Content-Type": "application/json", ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function withGateway(options, body) {
  const gateway = await createGateway({ port: 0, projectId: LIVE, ...options });
  try {
    return await body(gateway);
  } finally {
    await gateway.close();
  }
}

const streamOf = (...frames) => (req, res) => {
  res.writeHead(200, { "Content-Type": "text/event-stream", "X-Session-ID": "s-1" });
  for (const frame of frames) res.write(sse(frame));
  res.end();
};

test("a second gateway on a taken port is refused before it reads or marks any run", async () => {
  const holder = net.createServer();
  await new Promise((resolve) => holder.listen(0, "127.0.0.1", resolve));
  const asked = [];
  const ledger = { recoverOrphans: async () => (asked.push("recoverOrphans"), []) };
  const runs = { open: () => (asked.push("open"), []), started() {}, ended() {} };
  try {
    await assert.rejects(createGateway({ port: holder.address().port, projectId: "p", upstream: "http://127.0.0.1:9", ledger, runs }), /port_in_use/);
    assert.deepStrictEqual(asked, []);
  } finally {
    holder.close();
  }
});

test("the token stub answers a token-shaped body and never reaches the upstream", async () => {
  const upstream = await startServer(streamOf());
  try {
    await withGateway({ upstream: upstream.url }, async (gateway) => {
      const reply = await post(gateway.port, "/api/v1/oauth/token", "grant_type=client_credentials", { Authorization: "Basic bG9jYWw6c3R1Yg==", "Content-Type": "application/x-www-form-urlencoded" });
      const body = JSON.parse(reply.body);
      assert.strictEqual(reply.status, 200);
      assert.strictEqual(typeof body.access_token, "string");
      assert.ok(body.access_token.length > 0);
      assert.strictEqual(body.token_type, "Bearer");
      assert.ok(body.expires_in > 60);
    });
    assert.strictEqual(upstream.requests.length, 0);
  } finally {
    await upstream.close();
  }
});

test("invokeStream is forwarded to the playground on the same path with the live project id, and the stream is teed back", async () => {
  const upstream = await startServer(streamOf({ chunk_type: "progress", content: "x", execution_id: "ex-1" }, { chunk_type: "done", content: "{}" }));
  try {
    await withGateway({ upstream: upstream.url }, async (gateway) => {
      const reply = await post(gateway.port, INVOKE_PATH, BODY, { Authorization: "Bearer local-stub", Accept: "text/event-stream, application/vnd.agent-engine-2026-09-20-preview+json", "X-Session-ID": "s-1" });
      assert.strictEqual(reply.status, 200);
      assert.match(reply.headers["content-type"], /^text\/event-stream/);
      assert.strictEqual(reply.headers["x-session-id"], "s-1");
      assert.strictEqual(reply.body, sse({ chunk_type: "progress", content: "x", execution_id: "ex-1" }) + sse({ chunk_type: "done", content: "{}" }));
    });
    assert.strictEqual(upstream.requests.length, 1);
    const seen = upstream.requests[0];
    assert.strictEqual(seen.method, "POST");
    assert.strictEqual(seen.url, "/api/v1/projects/" + LIVE + "/workspaces/mongodbot/invokeStream");
    assert.strictEqual(seen.body, BODY);
    assert.strictEqual(seen.headers["x-session-id"], "s-1");
    assert.strictEqual(seen.headers.authorization, undefined, "the stub token never goes upstream");
  } finally {
    await upstream.close();
  }
});

test("with streamRoute invoke-stream the same request goes to /invoke/stream", async () => {
  const upstream = await startServer(streamOf({ chunk_type: "done", content: "{}", execution_id: "ex-2" }));
  try {
    await withGateway({ upstream: upstream.url, streamRoute: "invoke-stream" }, async (gateway) => {
      const reply = await post(gateway.port, INVOKE_PATH, BODY);
      assert.strictEqual(reply.status, 200);
    });
    assert.strictEqual(upstream.requests[0].url, "/invoke/stream");
    assert.strictEqual(upstream.requests[0].body, BODY);
  } finally {
    await upstream.close();
  }
});

test("a non-2xx upstream answer passes through with its status and body", async () => {
  const upstream = await startServer((req, res) => {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end('{"detail":"nope"}');
  });
  try {
    await withGateway({ upstream: upstream.url }, async (gateway) => {
      const finished = once(gateway.events, "run:end");
      const reply = await post(gateway.port, INVOKE_PATH, BODY);
      assert.deepStrictEqual([reply.status, reply.body], [404, '{"detail":"nope"}']);
      assert.strictEqual((await finished).outcome, "rejected");
    });
  } finally {
    await upstream.close();
  }
});

test("an unreachable upstream answers 502 and the run ends as upstream_unreachable", async () => {
  const closed = await startServer(streamOf());
  const url = closed.url;
  await closed.close();
  await withGateway({ upstream: url }, async (gateway) => {
    const finished = once(gateway.events, "run:end");
    const reply = await post(gateway.port, INVOKE_PATH, BODY);
    assert.strictEqual(reply.status, 502);
    assert.strictEqual((await finished).outcome, "upstream_unreachable");
  });
});

test("the gateway keeps draining to the terminal frame after the child disconnects", async () => {
  let upstreamEnded = false;
  let upstreamAborted = false;
  const upstream = await startServer(async (req, res) => {
    res.on("close", () => {
      if (!res.writableFinished) upstreamAborted = true;
    });
    res.writeHead(200, { "Content-Type": "text/event-stream", "X-Session-ID": "s-1" });
    res.write(sse({ chunk_type: "progress", content: "go", execution_id: "ex-3" }));
    await sleep(150);
    res.write(sse({ chunk_type: "text", content: "working" }));
    await sleep(150);
    res.write(sse({ chunk_type: "done", content: "{\"ok\":true}" }));
    upstreamEnded = true;
    res.end();
  });
  try {
    await withGateway({ upstream: upstream.url }, async (gateway) => {
      const finished = once(gateway.events, "run:end");
      await new Promise((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port: gateway.port, method: "POST", path: INVOKE_PATH, headers: { "Content-Type": "application/json" } }, (res) => {
          res.once("data", () => {
            req.destroy();
            resolve();
          });
        });
        req.on("error", () => {});
        req.end(BODY);
      });
      const end = await finished;
      assert.deepStrictEqual([end.outcome, end.executionId], ["done", "ex-3"]);
    });
    assert.strictEqual(upstreamEnded, true);
    assert.strictEqual(upstreamAborted, false, "the upstream stream was read to its end, not dropped");
  } finally {
    await upstream.close();
  }
});

test("a stream with no frame for the idle bound is dropped and recorded as idle", async () => {
  let upstreamClosed = false;
  const upstream = await startServer((req, res) => {
    res.on("close", () => (upstreamClosed = true));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(sse({ chunk_type: "progress", content: "go", execution_id: "ex-4" }));
  });
  try {
    await withGateway({ upstream: upstream.url, idleMs: 200, totalMs: 10000 }, async (gateway) => {
      const finished = once(gateway.events, "run:end");
      const reply = await post(gateway.port, INVOKE_PATH, BODY);
      assert.strictEqual(reply.status, 200);
      const end = await finished;
      assert.deepStrictEqual([end.outcome, end.executionId], ["idle", "ex-4"]);
    });
    await sleep(50);
    assert.strictEqual(upstreamClosed, true);
  } finally {
    await upstream.close();
  }
});

test("a stream that keeps talking is dropped at the total bound and recorded as cap", async () => {
  const upstream = await startServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(sse({ chunk_type: "progress", content: "go", execution_id: "ex-5" }));
    const timer = setInterval(() => res.write(sse({ chunk_type: "text", content: "." })), 40);
    res.on("close", () => clearInterval(timer));
  });
  try {
    await withGateway({ upstream: upstream.url, idleMs: 1000, totalMs: 400 }, async (gateway) => {
      const finished = once(gateway.events, "run:end");
      await post(gateway.port, INVOKE_PATH, BODY);
      const end = await finished;
      assert.deepStrictEqual([end.outcome, end.executionId], ["cap", "ex-5"]);
    });
  } finally {
    await upstream.close();
  }
});

test("the gateway listens on 127.0.0.1 only", async () => {
  await withGateway({ upstream: "http://127.0.0.1:9" }, async (gateway) => {
    assert.strictEqual(gateway.address, "127.0.0.1");
    assert.strictEqual(await tryConnect("127.0.0.1", gateway.port), true);
    const lan = lanAddress();
    if (lan) assert.strictEqual(await tryConnect(lan, gateway.port), false, "not reachable on " + lan);
  });
});

test("it refuses to start when the port is busy", async () => {
  const holder = net.createServer();
  await new Promise((resolve) => holder.listen(0, "127.0.0.1", resolve));
  try {
    await assert.rejects(createGateway({ port: holder.address().port, projectId: LIVE, upstream: "http://127.0.0.1:9" }), /port_in_use/);
  } finally {
    await new Promise((resolve) => holder.close(resolve));
  }
});

test("it refuses to start without a live project id, and never forwards to the OE port 8000", async () => {
  await assert.rejects(createGateway({ port: 0, projectId: "", upstream: "http://127.0.0.1:3000" }), /projectId/);
  await assert.rejects(createGateway({ port: 0, projectId: LIVE, upstream: "http://127.0.0.1:8000" }), /8000/);
});

test("an unknown route answers 404", async () => {
  await withGateway({ upstream: "http://127.0.0.1:9" }, async (gateway) => {
    assert.strictEqual((await post(gateway.port, "/api/v1/other", "{}")).status, 404);
  });
});

function get(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: "GET", path, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("an execution read with no record answers 404 and is reported, so the runner can log each 404 read", async () => {
  await withGateway({ upstream: "http://127.0.0.1:9" }, async (gateway) => {
    const missed = once(gateway.events, "read:miss");
    const reply = await get(gateway.port, "/api/v1/projects/local/executions/ex-none?workspace_id=mongodbot");
    assert.strictEqual(reply.status, 404);
    assert.deepStrictEqual(await missed, { executionId: "ex-none" });
  });
});

test("a malformed percent-encoding in a path answers 400 and the gateway keeps serving", async () => {
  await withGateway({ upstream: "http://127.0.0.1:9" }, async (gateway) => {
    assert.strictEqual((await get(gateway.port, "/api/v1/projects/local/executions/%E0%A4%A")).status, 400);
    assert.strictEqual((await post(gateway.port, "/api/v1/projects/local/workspaces/%ZZ/invokeStream", BODY)).status, 400);
    assert.strictEqual((await post(gateway.port, "/api/v1/oauth/token", "grant_type=client_credentials")).status, 200);
  });
});

test("any frame from the upstream re-arms the idle bound, including a comment or a frame that is not JSON", async () => {
  const upstream = await startServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(sse({ chunk_type: "progress", content: "go", execution_id: "ex-6" }));
    let n = 0;
    const timer = setInterval(() => {
      n += 1;
      if (n < 8) return void res.write(n % 2 ? ": keepalive\n\n" : "data: not json\n\n");
      clearInterval(timer);
      res.end(sse({ chunk_type: "done", content: "{}" }));
    }, 60);
    res.on("close", () => clearInterval(timer));
  });
  try {
    await withGateway({ upstream: upstream.url, idleMs: 200, totalMs: 10000 }, async (gateway) => {
      const finished = once(gateway.events, "run:end");
      await post(gateway.port, INVOKE_PATH, BODY);
      assert.deepStrictEqual([(await finished).outcome], ["done"]);
    });
  } finally {
    await upstream.close();
  }
});

test("it refuses to start with an upstream that is not loopback", async () => {
  for (const upstream of ["http://example.com:3000", "http://10.0.0.1:3000", "http://127.0.0.1.evil.example:3000"]) {
    await assert.rejects(createGateway({ port: 0, projectId: LIVE, upstream }), /loopback/, upstream);
  }
});

test("a request whose Host is not the gateway's own loopback address is refused with 403", async () => {
  await withGateway({ upstream: "http://127.0.0.1:9" }, async (gateway) => {
    assert.strictEqual((await post(gateway.port, "/api/v1/oauth/token", "", { Host: "evil.example:" + gateway.port })).status, 403);
    assert.strictEqual((await post(gateway.port, "/api/v1/oauth/token", "", { Host: "127.0.0.1" })).status, 403);
    assert.strictEqual((await post(gateway.port, "/api/v1/oauth/token", "", { Host: "localhost:" + gateway.port })).status, 200);
    assert.strictEqual((await post(gateway.port, "/api/v1/oauth/token", "")).status, 200);
  });
});

test("a request a web browser made, carrying Origin or Sec-Fetch-Site, is refused with 403 before it reaches the playground", async () => {
  const upstream = await startServer(streamOf({ chunk_type: "done", content: "{}" }));
  try {
    await withGateway({ upstream: upstream.url }, async (gateway) => {
      const browser = { "Content-Type": "text/plain;charset=UTF-8" };
      assert.strictEqual((await post(gateway.port, INVOKE_PATH, BODY, { ...browser, Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" })).status, 403);
      assert.strictEqual((await post(gateway.port, INVOKE_PATH, BODY, { ...browser, Origin: "null" })).status, 403);
      assert.strictEqual((await get(gateway.port, "/api/v1/projects/local/executions/ex-1", { "Sec-Fetch-Site": "cross-site" })).status, 403);
      assert.strictEqual((await post(gateway.port, INVOKE_PATH, BODY)).status, 200, "the child sends neither header");
    });
    assert.strictEqual(upstream.requests.length, 1);
  } finally {
    await upstream.close();
  }
});

test("a request body over 1 MB is refused with 413 and the gateway keeps serving", async () => {
  const upstream = await startServer(streamOf({ chunk_type: "done", content: "{}" }));
  try {
    await withGateway({ upstream: upstream.url }, async (gateway) => {
      const big = "x".repeat(1024 * 1024 + 1);
      assert.strictEqual((await post(gateway.port, INVOKE_PATH, big).catch((err) => ({ status: err.code }))).status, 413);
      assert.strictEqual((await post(gateway.port, "/nope", big).catch((err) => ({ status: err.code }))).status, 413);
      assert.strictEqual((await post(gateway.port, "/api/v1/oauth/token", "grant_type=client_credentials")).status, 200);
    });
    assert.strictEqual(upstream.requests.length, 0);
  } finally {
    await upstream.close();
  }
});

test("progress: a running turn shows when it started and the last step a tool reported, clipped and masked, and nothing once it ended", async () => {
  let send;
  let end;
  const upstream = await startServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream", "X-Session-ID": "s-1" });
    send = (frame) => res.write(sse(frame));
    end = () => res.end(sse({ chunk_type: "done", content: "{}", execution_id: "ex-9" }));
    send({ chunk_type: "text", content: "private model words", execution_id: "ex-9" });
  });
  try {
    await withGateway({ upstream: upstream.url }, async (gateway) => {
      assert.deepStrictEqual(gateway.running(), []);
      const finished = once(gateway.events, "run:end");
      const reply = post(gateway.port, INVOKE_PATH, BODY);
      const until = async (check) => {
        for (let i = 0; i < 200 && !check(); i += 1) await sleep(10);
        assert.ok(check(), JSON.stringify(gateway.running()));
        return gateway.running();
      };
      const [started] = await until(() => upstream.requests.length === 1 && send);
      assert.ok(started.startedAt instanceof Date);
      assert.strictEqual(started.step, null);
      send({ chunk_type: "step", content: "Reading indexes\n of shop.orders", metadata: {} });
      let [run] = await until(() => gateway.running()[0]?.step);
      assert.strictEqual(run.step.text, "Reading indexes of shop.orders");
      assert.ok(run.step.at instanceof Date);
      send({ chunk_type: "step", content: { not: "text" } });
      send({ chunk_type: "step", content: "   " });
      send({ chunk_type: "step", content: "connecting to mongodb+srv://u:hunter2@c.mongodb.net " + "z".repeat(500) });
      [run] = await until(() => gateway.running()[0]?.step?.text.startsWith("connecting"));
      assert.doesNotMatch(run.step.text, /hunter2/);
      assert.strictEqual(run.step.text.length, 200);
      end();
      await reply;
      await finished;
      assert.deepStrictEqual(gateway.running(), []);
    });
  } finally {
    await upstream.close();
  }
});

test("progress: a run that never answers is no longer shown as running", async () => {
  const closed = await startServer(streamOf());
  const url = closed.url;
  await closed.close();
  await withGateway({ upstream: url }, async (gateway) => {
    const finished = once(gateway.events, "run:end");
    await post(gateway.port, INVOKE_PATH, BODY);
    await finished;
    assert.deepStrictEqual(gateway.running(), []);
  });
});

// The frame reader searched the whole growing text again for each piece, so a frame of 32 MiB without a blank line took
// 2.4 s on one machine and 5.4 s on another, and the text it held had no bound.
const PIECE = 65536;
const feed = (read, text, size = PIECE) => {
  for (let at = 0; at < text.length; at += size) read(text.slice(at, at + size));
};

test("frames: the reader gives the frames a whole-text search gives, however the stream is cut into pieces", () => {
  const whole = (text) => {
    const found = [];
    let buffer = text;
    for (;;) {
      const match = /\r?\n\r?\n/.exec(buffer);
      if (!match) return found;
      found.push(buffer.slice(0, match.index));
      buffer = buffer.slice(match.index + match[0].length);
    }
  };
  const parts = ["data: {\"n\":1}", "\n", "\r\n", "\n\n", "\r\n\r\n", "x", "data: {\"n\":2}", "\r", " "];
  let seed = 7;
  const next = (to) => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed % to);
  for (let round = 0; round < 400; round++) {
    let text = "";
    for (let count = next(12) + 1; count > 0; count--) text += parts[next(parts.length)];
    const wanted = whole(text).map((block) => block.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n")).filter((data) => data !== "" && data !== "[DONE]").flatMap((data) => { try { return [JSON.parse(data)]; } catch { return []; } });
    for (const size of [1, 2, 3, 4, 5, 7, text.length + 1]) {
      const seen = [];
      feed(framesOf((frame) => seen.push(frame)), text, size);
      assert.deepStrictEqual(seen, wanted, JSON.stringify(text) + " in pieces of " + size);
    }
  }
});

test("frames: a frame as large as the gateway accepts, in pieces of 64 KiB, is read in well under a second", () => {
  const seen = [];
  const read = framesOf((frame) => seen.push(frame));
  const content = "x".repeat(MAX_FRAME_CHARS - 100);
  const text = 'data: {"chunk_type":"done","content":"' + content + '"}\n\n';
  assert.ok(text.length - 2 <= MAX_FRAME_CHARS);
  const started = performance.now();
  feed(read, text);
  const ms = performance.now() - started;
  assert.deepStrictEqual(seen.map((frame) => [frame.chunk_type, frame.content.length]), [["done", content.length]]);
  assert.ok(ms < 1000, "the largest accepted frame took " + Math.round(ms) + " ms");
});

test("frames: a frame over the largest the gateway accepts is refused once, in well under a second, and nothing after it is read", () => {
  const seen = [];
  let refused = 0;
  const read = framesOf((frame) => seen.push(frame), () => refused++);
  const started = performance.now();
  read('data: {"chunk_type":"done","content":"');
  feed(read, "x".repeat(2 * MAX_FRAME_CHARS));
  read('"}\n\ndata: {"chunk_type":"done"}\n\n');
  const ms = performance.now() - started;
  assert.deepStrictEqual([seen.length, refused], [0, 1]);
  assert.ok(ms < 1000, "refusing a frame twice the largest accepted took " + Math.round(ms) + " ms");
});

test("frames: a frame one character over the bound is refused wherever its blank line falls, and one that ends at the bound is read", () => {
  const head = 'data:{"chunk_type":"text","content":"';
  for (const [over, frames, refusals] of [[0, 1, 0], [1, 0, 1]]) {
    for (const last of [0, 1, 2]) {
      const seen = [];
      let refused = 0;
      const read = framesOf((frame) => seen.push(frame), () => refused++);
      const text = head + "y".repeat(MAX_FRAME_CHARS + over - head.length - 2) + '"}';
      assert.strictEqual(text.length, MAX_FRAME_CHARS + over);
      feed(read, text.slice(0, text.length - last));
      read(text.slice(text.length - last) + "\n\n");
      assert.deepStrictEqual([seen.length, refused], [frames, refusals], over + " over, " + last + " characters in the piece with the blank line");
    }
  }
});

// What the playground answers to the cancel the gateway sends when it ends a run: a confirmed cancel makes the outcome
// "cancelled", as for a run past its idle or total bound, and the reason is kept beside it.
for (const [answer, outcome, recorded] of [["confirms the cancel", "cancelled", "cancel"], ["has no such cancel route", "frame_too_large", "lose"]]) {
  test("a stream that sends a frame over the bound without a blank line is ended in under a second with the reason frame_too_large (the playground " + answer + ")", async () => {
    const calls = [];
    const ledger = { recoverOrphans: async () => [], start: async () => {}, lose: async (id, why) => calls.push(["lose", id, why]), complete: async () => {}, fail: async () => {}, cancel: async (id) => calls.push(["cancel", id]), read: async () => null };
    const upstream = await startServer(async (req, res) => {
      if (req.url.endsWith("/cancel")) {
        res.writeHead(answer === "confirms the cancel" ? 200 : 404, { "Content-Type": "application/json" });
        return res.end('{"cancelled":true}');
      }
      res.writeHead(200, { "Content-Type": "text/event-stream", "X-Session-ID": "s-1" });
      res.write(sse({ chunk_type: "progress", content: "go", execution_id: "ex-big" }));
      res.write('data: {"chunk_type":"text","content":"');
      let closed = false;
      res.on("close", () => (closed = true));
      const piece = "z".repeat(PIECE);
      for (let sent = 0; sent < 2 * MAX_FRAME_CHARS && !closed; sent += PIECE) if (!res.write(piece)) await once(res, "drain").catch(() => {});
    });
    try {
      await withGateway({ upstream: upstream.url, ledger }, async (gateway) => {
        const finished = once(gateway.events, "run:end", () => true, 10000);
        const started = performance.now();
        post(gateway.port, INVOKE_PATH, BODY).catch(() => {});
        const end = await finished;
        const ms = performance.now() - started;
        assert.deepStrictEqual([end.outcome, end.reason, end.executionId], [outcome, "frame_too_large", "ex-big"]);
        assert.ok(ms < 1000, "the run took " + Math.round(ms) + " ms to end");
        // A confirmed cancel is written twice, by the run's ending and by the correction that follows an answer to the cancel: the same row.
        assert.deepStrictEqual([...new Set(calls.map((call) => JSON.stringify(call)))].map((call) => JSON.parse(call)), [recorded === "cancel" ? ["cancel", "ex-big"] : ["lose", "ex-big", "frame_too_large"]]);
      });
    } finally {
      await upstream.close();
    }
  });
}

test("a frame over the bound after the done frame does not undo the run: it ends as done", async () => {
  const upstream = await startServer(async (req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream", "X-Session-ID": "s-1" });
    res.write(sse({ chunk_type: "done", content: "{}", execution_id: "ex-late" }));
    res.write('data: {"chunk_type":"text","content":"');
    const piece = "z".repeat(PIECE);
    for (let sent = 0; sent <= MAX_FRAME_CHARS; sent += PIECE) if (!res.write(piece)) await once(res, "drain").catch(() => {});
    res.end();
  });
  try {
    await withGateway({ upstream: upstream.url }, async (gateway) => {
      const finished = once(gateway.events, "run:end", () => true, 10000);
      post(gateway.port, INVOKE_PATH, BODY).catch(() => {});
      const end = await finished;
      assert.deepStrictEqual([end.outcome, end.reason], ["done", undefined]);
    });
  } finally {
    await upstream.close();
  }
});

// The bound is on the frame without its blank line, whatever the pieces. A reader that counted the
// first characters of a blank line cut across two pieces refused a frame of 16,777,214 to 16,777,216 characters that arrived whole.
test("frames: a frame exactly at the bound is read and one over is refused, with its blank line cut into pieces at every point", () => {
  const head = 'data:{"chunk_type":"text","content":"';
  for (const [over, frames, refusals] of [[0, 2, 0], [1, 0, 1]]) {
    const frame = head + "y".repeat(MAX_FRAME_CHARS + over - head.length - 2) + '"}';
    assert.strictEqual(frame.length, MAX_FRAME_CHARS + over);
    for (const delimiter of ["\n\n", "\r\n\n", "\n\r\n", "\r\n\r\n"]) {
      for (let cuts = 0; cuts < 1 << (delimiter.length - 1); cuts++) {
        const pieces = [];
        let from = 0;
        for (let at = 1; at < delimiter.length; at++) {
          if (!(cuts & (1 << (at - 1)))) continue;
          pieces.push(delimiter.slice(from, at));
          from = at;
        }
        pieces.push(delimiter.slice(from));
        for (const last of [0, 1]) {
          const seen = [];
          let refused = 0;
          const read = framesOf((found) => seen.push(found), () => refused++);
          feed(read, frame.slice(0, frame.length - last));
          read(frame.slice(frame.length - last) + pieces[0]);
          for (const piece of pieces.slice(1)) read(piece);
          read('data:{"chunk_type":"done"}\n\n');
          assert.deepStrictEqual([seen.length, refused], [frames, refusals], over + " over, blank line " + JSON.stringify(pieces) + ", " + last + " characters of the frame in the first piece");
        }
      }
    }
  }
});

// 313 INFO 2: after a refusal the gateway reads nothing more, and does not hand the caller what follows either.
test("a stream that sends a frame over the bound is not passed on to the caller after the refusal", async () => {
  const upstream = await startServer(async (req, res) => {
    if (req.url.endsWith("/cancel")) return res.writeHead(404).end();
    res.writeHead(200, { "Content-Type": "text/event-stream", "X-Session-ID": "s-1" });
    res.write(sse({ chunk_type: "progress", content: "go", execution_id: "ex-pass" }));
    res.write('data: {"chunk_type":"text","content":"');
    let closed = false;
    res.on("close", () => (closed = true));
    const piece = "z".repeat(PIECE);
    for (let sent = 0; sent < 2 * MAX_FRAME_CHARS && !closed; sent += PIECE) if (!res.write(piece)) await once(res, "drain").catch(() => {});
  });
  try {
    await withGateway({ upstream: upstream.url }, async (gateway) => {
      const finished = once(gateway.events, "run:end", () => true, 10000);
      const answered = post(gateway.port, INVOKE_PATH, BODY).catch(() => ({ body: "" }));
      const end = await finished;
      assert.deepStrictEqual([end.outcome, end.reason], ["frame_too_large", "frame_too_large"]);
      const reply = await answered;
      assert.ok(reply.body.length <= MAX_FRAME_CHARS + 1024, "the caller was handed " + reply.body.length + " characters");
    });
  } finally {
    await upstream.close();
  }
});

// A stream ended at the idle or the total bound whose cancel the playground confirms ends as "cancelled", and the bound
// that ended it is still the reason. The tests above read only the outcome.
for (const [bound, options, keepsTalking] of [["idle", { idleMs: 200, totalMs: 10000 }, false], ["cap", { idleMs: 1000, totalMs: 400 }, true]]) {
  test("a run past its " + bound + " bound whose cancel the playground confirms ends as cancelled, with the reason " + bound, async () => {
    const upstream = await startServer((req, res) => {
      if (req.url.endsWith("/cancel")) return res.writeHead(200, { "Content-Type": "application/json" }).end('{"cancelled":true}');
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(sse({ chunk_type: "progress", content: "go", execution_id: "ex-" + bound }));
      if (!keepsTalking) return;
      const timer = setInterval(() => res.write(sse({ chunk_type: "text", content: "." })), 40);
      res.on("close", () => clearInterval(timer));
    });
    try {
      await withGateway({ upstream: upstream.url, ...options }, async (gateway) => {
        const finished = once(gateway.events, "run:end");
        post(gateway.port, INVOKE_PATH, BODY).catch(() => {});
        const end = await finished;
        assert.deepStrictEqual([end.outcome, end.reason, end.executionId], ["cancelled", bound, "ex-" + bound]);
      });
    } finally {
      await upstream.close();
    }
  });
}

// The gateway keeps about 1 MiB of what the playground answers with a status outside 200 to 299, and of its answer to a cancel.
const MIB = 1024 * 1024;
test("a non-2xx upstream answer longer than 1 MiB passes through cut to about 1 MiB", async () => {
  const upstream = await startServer(async (req, res) => {
    res.writeHead(500, { "Content-Type": "text/plain" });
    const piece = "e".repeat(16 * 1024);
    for (let sent = 0; sent < 3 * MIB; sent += piece.length) if (!res.write(piece)) await once(res, "drain").catch(() => {});
    res.end();
  });
  try {
    await withGateway({ upstream: upstream.url }, async (gateway) => {
      const finished = once(gateway.events, "run:end");
      const reply = await post(gateway.port, INVOKE_PATH, BODY);
      assert.strictEqual(reply.status, 500);
      assert.ok(reply.body.length >= MIB && reply.body.length <= MIB + 64 * 1024, "the caller was handed " + reply.body.length + " characters");
      assert.strictEqual((await finished).outcome, "rejected");
    });
  } finally {
    await upstream.close();
  }
});

for (const [size, outcome] of [[512 * 1024, "cancelled"], [2 * MIB, "idle"]]) {
  test("an answer to the cancel of " + size + " characters is " + (outcome === "cancelled" ? "read" : "not believed: it is longer than 1 MiB"), async () => {
    const upstream = await startServer((req, res) => {
      if (req.url.endsWith("/cancel")) return res.writeHead(200, { "Content-Type": "application/json" }).end('{"cancelled":true,"pad":"' + "p".repeat(size - 40) + '"}');
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(sse({ chunk_type: "progress", content: "go", execution_id: "ex-big-answer" }));
    });
    try {
      await withGateway({ upstream: upstream.url, idleMs: 200, totalMs: 10000 }, async (gateway) => {
        const finished = once(gateway.events, "run:end");
        post(gateway.port, INVOKE_PATH, BODY).catch(() => {});
        assert.strictEqual((await finished).outcome, outcome);
      });
    } finally {
      await upstream.close();
    }
  });
}
