import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { test } from "node:test";

import { loadConfig } from "./config.mjs";
import { createGateway } from "./gateway.mjs";
import { createExportStore } from "./localCalls.mjs";
import { createTelegramStandIn } from "./telegramStandIn.mjs";
import { scratchDir, sleep, sse, startServer } from "./testSupport.mjs";

const dir = () => scratchDir("local-wiring-");

test("the local server's own secrets leave the environment and come back apart", () => {
  const runnerDir = dir();
  const values = JSON.parse(JSON.stringify({ pollConfig: { chatId: "1", userId: "1" }, gateConfig: { projectId: "p", clusterName: "c", database: "d" }, telegramChatId: "1", invokeConfig: {}, agentEngineClientId: "a", agentEngineClientSecret: "b" }));
  writeFileSync(path.join(runnerDir, "values.json"), JSON.stringify(values));
  const env = { MDB_LOCAL_CONNECTION_STRING: "mongodb://owner", MDB_LOCAL_API_CLIENT_ID: "id", MDB_LOCAL_API_CLIENT_SECRET: "secret" };
  const config = loadConfig(env, runnerDir, { needSecrets: false });
  assert.deepEqual(config.localServer, { connectionString: "mongodb://owner", apiClientId: "id", apiClientSecret: "secret" });
  assert.deepEqual(env, {});
  assert.ok(!JSON.stringify([config.secrets, config.values]).includes("secret\""));
});

const post = (port, payload) =>
  new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/api/v1/projects/local/workspaces/mongodbot/invokeStream", headers: { "Content-Type": "application/json" } }, (res) => {
      res.on("data", () => {});
      res.on("end", resolve);
    });
    req.end(JSON.stringify({ user_id: "owner", message: "hi", session_id: "s-1", payload }));
  });

test("the gateway names the work of a chat run in progress, and of no other", async () => {
  const held = [];
  const upstream = await startServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream", "X-Session-ID": "s-1" });
    res.write(sse({ chunk_type: "progress", content: "x", execution_id: "ex-" + (held.length + 1) }));
    held.push(res);
  });
  const gateway = await createGateway({ port: 0, projectId: "live", upstream: upstream.url });
  try {
    const runs = [post(gateway.port, { kind: "chat", workId: "work-chat-7" })];
    while (held.length < 1) await sleep(10);
    const before = gateway.runMark();
    runs.push(post(gateway.port, { kind: "findings_delta", workId: "work-findings-8" }));
    while (held.length < 2) await sleep(10);
    await sleep(100);
    assert.deepEqual(gateway.runsSince(gateway.runMark()), ["work-chat-7", "work-findings-8"]);
    assert.deepEqual([gateway.ownerWork("ex-1"), gateway.ownerWork("ex-2"), gateway.ownerWork("ex-3"), gateway.ownerWork(undefined)], ["work-chat-7", null, null, null]);
    for (const res of held) res.end(sse({ chunk_type: "done", content: "{}" }));
    await Promise.all(runs);
    assert.equal(gateway.ownerWork("ex-1"), null);
    assert.deepEqual([gateway.runsSince(before).sort(), gateway.runsSince(gateway.runMark())], [["work-chat-7", "work-findings-8"], []], "an ended run stays in view for a mark taken before it ended");
  } finally {
    await gateway.close();
    await upstream.close();
  }
});

test("the page lists waiting exports and hands each over once, only with its key and from itself", async () => {
  const store = createExportStore({ runnerDir: dir() });
  const id = store.add({ title: "orders", namespace: "shop.orders", count: 1, body: '[{"n":1}]' });
  const standIn = await createTelegramStandIn({ port: 0, exports: store });
  const call = async (method, at, { token = standIn.token, body, site = "same-origin" } = {}) => {
    const reply = await fetch(standIn.url + at, { method, body, headers: { ...(token ? { "X-MongoDBot-Token": token } : {}), "Content-Type": "application/json", Origin: standIn.url.slice(0, -1), "Sec-Fetch-Site": site } });
    return { status: reply.status, json: await reply.json() };
  };
  try {
    assert.equal((await call("GET", "ui/exports", { token: null })).status, 401);
    assert.equal((await call("POST", "ui/exports/take", { body: JSON.stringify({ id }), site: "cross-site" })).status, 403);
    const listed = await call("GET", "ui/exports");
    assert.deepEqual(listed.json.exports.map((entry) => [entry.id, entry.namespace, entry.body]), [[id, "shop.orders", undefined]]);
    const taken = await call("POST", "ui/exports/take", { body: JSON.stringify({ id }) });
    assert.deepEqual([taken.status, taken.json.body], [200, '[{"n":1}]']);
    assert.equal((await call("POST", "ui/exports/take", { body: JSON.stringify({ id }) })).status, 404);
    assert.deepEqual((await call("GET", "ui/exports")).json.exports, []);
  } finally {
    await standIn.close();
  }
});
