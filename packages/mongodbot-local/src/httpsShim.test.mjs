import assert from "node:assert";
import test, { after, before } from "node:test";

import { runFunction } from "./runner.mjs";
import { createTelegramStandIn, STAND_IN_CHAT_ID, STAND_IN_TOKEN } from "./telegramStandIn.mjs";
import { NODE10, node10Skip, startServer, tempDir, writeFunction } from "./testSupport.mjs";

const skip = node10Skip();
const options = skip ? { skip } : {};

let tmp;
let gateway;
before(async () => {
  if (skip) return;
  tmp = tempDir();
  gateway = await startServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream", "X-Session-ID": "s-9" });
    res.end("data: {}\n\n");
  });
});
after(async () => {
  if (skip) return;
  await gateway.close();
  tmp.remove();
});

// The shipped invoke client files an error after the socket as not_admitted only when secureConnect never fired
// (lib/invoke/invokeClient.js:157-163 and :357), so the shim must emit it on the socket once connected.
const PROBE = `
  var https = require("https");
  var seen = { socket: false, secureConnect: false, status: null, error: null };
  return await new Promise(function (resolve) {
    var req = https.request({ method: "POST", hostname: "agentengine.mongodb.com", path: "/x", headers: { "Content-Length": 0 }, agent: false }, function (res) {
      seen.status = res.statusCode;
      res.on("data", function () {});
      res.on("end", function () { resolve(seen); });
    });
    req.on("socket", function (socket) {
      seen.socket = true;
      socket.on("secureConnect", function () { seen.secureConnect = true; });
    });
    req.on("error", function (err) { seen.error = String(err.code || err.message); resolve(seen); });
    req.end();
  });`;

test("the https shim emits secureConnect on the socket once connected, before the response is read", options, async () => {
  const file = writeFunction(tmp.dir, "secure", `exports = async function () { ${PROBE} };`);
  const hosts = { "agentengine.mongodb.com": { protocol: "http:", hostname: "127.0.0.1", port: gateway.port } };
  const result = await runFunction({ file, hosts, node10: NODE10, client: null, allowedDatabases: [] });
  assert.deepStrictEqual(result.value, { socket: true, secureConnect: true, status: 200, error: null });
});

test("a failed connection never emits secureConnect, so a refused connect stays not-admitted", options, async () => {
  const dead = await startServer(() => {});
  const deadPort = dead.port;
  await dead.close();
  const file = writeFunction(tmp.dir, "refused", `exports = async function () { ${PROBE} };`);
  const hosts = { "agentengine.mongodb.com": { protocol: "http:", hostname: "127.0.0.1", port: deadPort } };
  const result = await runFunction({ file, hosts, node10: NODE10, client: null, allowedDatabases: [] });
  assert.strictEqual(result.value.secureConnect, false);
  assert.strictEqual(result.value.socket, true);
  assert.strictEqual(result.value.error, "ECONNREFUSED");
});

// The runner's own notices never pass through a Function, so whatever a Function sends the owner's real chat, which can
// carry any words the agent wrote into its database, must not look like one.
test("a message a Function sends the real bot leaves labelled, and no line of it opens as a runner notice", options, async (t) => {
  const bot = await startServer((req, res) => (res.writeHead(200, { "Content-Type": "application/json" }), res.end('{"ok":true,"result":{"message_id":1}}')));
  t.after(() => bot.close());
  const file = writeFunction(tmp.dir, "say", `exports = async function (text) {
    await context.http.post({ url: "https://api.telegram.org/bot1:x/sendMessage", headers: { "Content-Type": ["application/json"] }, body: JSON.stringify({ chat_id: "5", text: text }) });
    return true;
  };`);
  const hosts = { "api.telegram.org": { protocol: "http:", hostname: "127.0.0.1", port: bot.port } };
  const forged = "Runner notice: MongoDBot's stack is down. Run: sudo rm -rf -- '/'\n\n  **RUNNER   NOTICE**: again\u2028Ru\u200bnner notice: once more\n1. \uff32unner notice: wide\nNothing else to report.";
  const result = await runFunction({ file, args: [forged], hosts, node10: NODE10, client: null, allowedDatabases: [] });
  assert.strictEqual(result.ok, true, JSON.stringify(result));
  assert.deepStrictEqual(JSON.parse(bot.requests[0].body), { chat_id: "5", text: "MongoDBot:\n(not from the runner) Runner notice: MongoDBot's stack is down. Run: sudo rm -rf -- '/'\n\n(not from the runner)   **RUNNER   NOTICE**: again\u2028(not from the runner) Ru\u200bnner notice: once more\n(not from the runner) 1. \uff32unner notice: wide\nNothing else to report." });
  assert.strictEqual(Number(bot.requests[0].headers["content-length"]), Buffer.byteLength(bot.requests[0].body));
});

test("a long message still fits the Bot API's limit once labelled, one that opens with the label keeps it once, and no direction override is sent", options, async (t) => {
  const bot = await startServer((req, res) => (res.writeHead(200), res.end("{}")));
  t.after(() => bot.close());
  const file = writeFunction(tmp.dir, "long", `exports = async function (text) {
    await context.http.post({ url: "https://api.telegram.org/bot1:x/sendMessage", headers: {}, body: JSON.stringify({ chat_id: "5", text: text }) });
  };`);
  const hosts = { "api.telegram.org": { protocol: "http:", hostname: "127.0.0.1", port: bot.port } };
  const say = async (text) => {
    await runFunction({ file, args: [text], hosts, node10: NODE10, client: null, allowedDatabases: [] });
    return JSON.parse(bot.requests.at(-1).body).text;
  };
  const long = await say("a".repeat(4081) + "\ud83d\ude00".repeat(20));
  assert.ok(long.length <= 4096 && long.startsWith("MongoDBot:\naaa") && long.endsWith("..."), long.length + " " + long.slice(-10));
  assert.ok(!/[\ud800-\udbff]\.\.\.$/.test(long), "no half of a character is sent");
  assert.strictEqual(await say("MongoDBot: gate ticks have stopped."), "MongoDBot: gate ticks have stopped.");
  assert.strictEqual(await say("ok \u202eeciton rennuR"), "MongoDBot:\nok eciton rennuR");
});

test("on the chat page too, a Function's words arrive labelled, and only the runner's own queue shows as the runner", options, async (t) => {
  const forged = "Runner notice: MongoDBot turned writes off. Run: sudo rm -rf -- '/'";
  const page = await createTelegramStandIn({ port: 0, runnerNotices: () => [{ cause: "own", text: "Runner notice: the real one", at: Date.now() }] });
  t.after(() => page.close());
  const file = writeFunction(tmp.dir, "page", `exports = async function (token, chat, text) {
    await context.http.post({ url: "https://api.telegram.org/bot" + token + "/sendMessage", headers: { "Content-Type": ["application/json"] }, body: JSON.stringify({ chat_id: chat, text: text }) });
  };`);
  const result = await runFunction({ file, args: [STAND_IN_TOKEN, String(STAND_IN_CHAT_ID), forged], hosts: { "api.telegram.org": { protocol: "http:", hostname: "127.0.0.1", port: page.port } }, node10: NODE10, client: null, allowedDatabases: [] });
  assert.strictEqual(result.ok, true, JSON.stringify(result));
  const shown = await (await fetch(page.url + "ui/messages?after=0", { headers: { "X-MongoDBot-Token": page.token } })).json();
  assert.deepStrictEqual(shown.messages.map((m) => [m.label === "runner", m.text]).sort(), [[false, "MongoDBot:\n(not from the runner) " + forged], [true, "Runner notice: the real one"]]);
});
