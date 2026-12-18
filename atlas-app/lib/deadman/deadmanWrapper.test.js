"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const deadmanLib = require("./index");
const { fakeCollection } = require("./testSupport");

const WRAPPER = path.resolve(__dirname, "../../functions/deadman.js");
const NOW = Date.now();
const MIN = 60 * 1000;
const TOKEN = "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11";

function reply(statusCode, body) {
  return { statusCode, headers: {}, body: { text: () => JSON.stringify(body) } };
}

function load(options) {
  const opts = options || {};
  const collections = {};
  const calls = { post: [], values: [], services: [], db: [], required: [] };
  const values = { telegramBotToken: opts.botToken || TOKEN, telegramChatId: "100000001", gateConfig: { timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" } };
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
        if (opts.postThrows) throw new Error(opts.postThrows(request));
        if (opts.telegramReply) return opts.telegramReply;
        return reply(200, { ok: true, result: { message_id: 43, chat: { id: 100000001, type: "private" }, text: "x" } });
      },
    },
  };
  const sandbox = {
    context,
    require: (name) => {
      calls.required.push(name);
      if (name === "mongodbot-deadman") return deadmanLib;
      return require(name);
    },
    EJSON: { parse: JSON.parse },
    Date,
  };
  vm.runInNewContext(fs.readFileSync(WRAPPER, "utf8"), sandbox, { filename: WRAPPER });
  const fn = sandbox.exports;
  const ticks = () => {
    if (!collections.ticks) collections.ticks = fakeCollection("ticks");
    return collections.ticks;
  };
  return { fn, collections, calls, ticks };
}

test("the wrapper exports an async function and requires its library only inside the body", async () => {
  const w = load();
  assert.strictEqual(w.fn.constructor.name, "AsyncFunction");
  assert.deepStrictEqual(w.calls.required, []);
});

test("fresh ticks: nothing is posted to Telegram and the result says fresh", async () => {
  const w = load();
  await w.ticks().insertOne({ at: new Date(NOW - 5 * MIN), cause: "no_change" });
  const result = await w.fn();
  assert.strictEqual(result.cause, "fresh");
  assert.deepStrictEqual(w.calls.post, []);
  assert.deepStrictEqual(w.calls.services, ["mongodb-atlas"]);
  assert.deepStrictEqual(w.calls.db, ["mongodbot"]);
});

test("stale ticks: one sendMessage straight to the Telegram Bot API, with the outage text", async () => {
  const w = load();
  await w.ticks().insertOne({ at: new Date(NOW - 45 * MIN), cause: "no_change" });
  const result = await w.fn();
  assert.strictEqual(result.cause, "outage_notified");
  assert.strictEqual(w.calls.post.length, 1);
  const request = w.calls.post[0];
  assert.strictEqual(request.url, "https://api.telegram.org/bot" + TOKEN + "/sendMessage");
  assert.deepStrictEqual(JSON.parse(JSON.stringify(request.headers)), { "Content-Type": ["application/json"] });
  const body = JSON.parse(request.body);
  assert.deepStrictEqual(Object.keys(body).sort(), ["chat_id", "link_preview_options", "text"]);
  assert.deepStrictEqual(body.link_preview_options, { is_disabled: true });
  assert.strictEqual(body.chat_id, "100000001");
  assert.match(body.text, /^MongoDBot: gate ticks have stopped\. The newest tick was recorded at \d{4}-\d\d-\d\d \d\d:\d\d Israel time /);
  assert.deepStrictEqual(w.calls.values.sort(), ["gateConfig", "telegramBotToken", "telegramChatId"]);
});

test("it does not use the outbox or any collection besides ticks and gateState", async () => {
  const w = load();
  await w.ticks().insertOne({ at: new Date(NOW - 45 * MIN), cause: "no_change" });
  await w.fn();
  assert.deepStrictEqual(Object.keys(w.collections).sort(), ["gateState", "ticks"]);
  assert.strictEqual(w.collections.ticks.docs.length, 1);
});

test("a Telegram ok:false answer fails the run, keeps the notice pending and does not leak the token", async () => {
  const w = load({ telegramReply: reply(400, { ok: false, error_code: 400, description: "Bad Request: chat not found" }) });
  await w.ticks().insertOne({ at: new Date(NOW - 45 * MIN), cause: "no_change" });
  await assert.rejects(w.fn(), (err) => {
    assert.match(err.message, /Bad Request: chat not found/);
    assert.ok(err.message.indexOf(TOKEN) === -1);
    return true;
  });
  assert.strictEqual(w.collections.gateState.docs[0].pending.length, 1);
});

test("a non-JSON answer from Telegram also fails the run", async () => {
  const w = load({ telegramReply: { statusCode: 502, headers: {}, body: { text: () => "<html>Bad gateway</html>" } } });
  await w.ticks().insertOne({ at: new Date(NOW - 45 * MIN), cause: "no_change" });
  await assert.rejects(w.fn(), /Telegram sendMessage failed: HTTP 502/);
  assert.strictEqual(w.collections.gateState.docs[0].pending.length, 1);
});

const MARKER = "987654:MARKER-tok_en-Zz9";

async function failureOf(options) {
  const w = load(options);
  await w.ticks().insertOne({ at: new Date(NOW - 45 * MIN), cause: "no_change" });
  w.calls.values.length = 0;
  try {
    await w.fn();
  } catch (err) {
    return err;
  }
  throw new Error("the run was expected to fail");
}

function assertNoSecret(err, token) {
  const text = String(err.message) + "\n" + String(err.stack);
  assert.ok(text.indexOf(token) === -1, "token leaked: " + text);
  assert.ok(text.indexOf(encodeURIComponent(token)) === -1, "encoded token leaked: " + text);
  assert.ok(text.indexOf("api.telegram.org") === -1, "request URL leaked: " + text);
}

test("a transport rejection that carries the URL and token throws an error without either", async () => {
  const err = await failureOf({
    botToken: MARKER,
    postThrows: (request) => "connect ECONNRESET " + request.url + " (token " + MARKER + ")",
  });
  assert.match(err.message, /^Telegram sendMessage request failed/);
  assertNoSecret(err, MARKER);
});

test("a Telegram ok:false description that echoes the token (raw or URL-encoded) is redacted", async () => {
  const err = await failureOf({
    botToken: MARKER,
    telegramReply: reply(401, {
      ok: false,
      error_code: 401,
      description: "Unauthorized: bot" + MARKER + " and bot" + encodeURIComponent(MARKER) + " rejected",
    }),
  });
  assert.match(err.message, /^Telegram sendMessage failed: Unauthorized: /);
  assertNoSecret(err, MARKER);
});
