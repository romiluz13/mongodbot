"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { createTelegramApi } = require("./telegramApi");

// Shapes of https://core.telegram.org/bots/api (getUpdates, sendMessage, "Making requests"), built from the documented objects.
const FIXTURES = path.join(__dirname, "fixtures");

function fixture(name) {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES, name), "utf8"));
}

const TOKEN = "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11";

function harness(reply) {
  const calls = [];
  const http = {
    async post(request) {
      calls.push(request);
      if (reply instanceof Error) throw reply;
      return typeof reply === "function" ? reply(request) : reply;
    },
  };
  const decodeBody = (response) => JSON.parse(response.text);
  return { calls, api: createTelegramApi({ http, decodeBody, token: TOKEN }) };
}

function respond(statusCode, body) {
  return { statusCode, text: typeof body === "string" ? body : JSON.stringify(body) };
}

test("getUpdates posts JSON to the bot URL and returns the updates array", async () => {
  const body = fixture("telegram-getUpdates.json");
  const h = harness(respond(200, body));
  const result = await h.api.getUpdates({ offset: 100000002, limit: 100, timeout: 0, allowed_updates: ["message"] });
  assert.deepStrictEqual(result, { ok: true, updates: body.result });
  assert.strictEqual(h.calls.length, 1);
  assert.strictEqual(h.calls[0].url, "https://api.telegram.org/bot" + TOKEN + "/getUpdates");
  assert.deepStrictEqual(h.calls[0].headers, { "Content-Type": ["application/json"] });
  assert.deepStrictEqual(JSON.parse(h.calls[0].body), {
    offset: 100000002,
    limit: 100,
    timeout: 0,
    allowed_updates: ["message"],
  });
});

test("getUpdates sends only the parameters it was given", async () => {
  const h = harness(respond(200, { ok: true, result: [] }));
  await h.api.getUpdates({ allowed_updates: ["message"] });
  assert.deepStrictEqual(JSON.parse(h.calls[0].body), { allowed_updates: ["message"] });
});

test("sendMessage posts the fixture request body and returns the sent Message", async () => {
  const request = fixture("telegram-sendMessage-request.json");
  const success = fixture("telegram-sendMessage.json");
  const h = harness(respond(200, success));
  const result = await h.api.sendMessage(request);
  assert.deepStrictEqual(result, { ok: true, message: success.result });
  assert.strictEqual(h.calls[0].url, "https://api.telegram.org/bot" + TOKEN + "/sendMessage");
  assert.deepStrictEqual(JSON.parse(h.calls[0].body), request);
});

test("an ok:false envelope is a telegram_error carrying error_code and description", async () => {
  const h = harness(respond(400, fixture("telegram-sendMessage-error.json")));
  const result = await h.api.sendMessage({ chat_id: 1, text: "x" });
  assert.deepStrictEqual(result, {
    ok: false,
    kind: "telegram_error",
    status: 400,
    errorCode: 400,
    description: "Bad Request: chat not found",
  });
});

test("parameters.retry_after makes the failure rate_limited, whatever the error_code says", async () => {
  const h = harness(respond(429, fixture("telegram-sendMessage-error-429.json")));
  const result = await h.api.getUpdates({});
  assert.deepStrictEqual(result, {
    ok: false,
    kind: "rate_limited",
    status: 429,
    errorCode: 429,
    description: "Too Many Requests: retry after 30",
    retryAfterSeconds: 30,
  });
  const renumbered = harness(respond(200, { ok: false, error_code: 999, description: "later", parameters: { retry_after: 7 } }));
  assert.strictEqual((await renumbered.api.getUpdates({})).retryAfterSeconds, 7);
});

test("a failed HTTP call, a non-JSON body and a malformed result are distinct kinds", async () => {
  const thrown = await harness(new Error("connect ECONNREFUSED")).api.getUpdates({});
  assert.strictEqual(thrown.ok, false);
  assert.strictEqual(thrown.kind, "network_error");

  const html = await harness(respond(502, "<html>Bad gateway</html>")).api.getUpdates({});
  assert.deepStrictEqual(html, { ok: false, kind: "http_error", status: 502 });

  const garbled = await harness(respond(200, "not json")).api.getUpdates({});
  assert.deepStrictEqual(garbled, { ok: false, kind: "bad_response", status: 200 });

  const notArray = await harness(respond(200, { ok: true, result: { update_id: 1 } })).api.getUpdates({});
  assert.deepStrictEqual(notArray, { ok: false, kind: "bad_response", status: 200 });

  const noId = await harness(respond(200, { ok: true, result: [{ message: {} }] })).api.getUpdates({});
  assert.deepStrictEqual(noId, { ok: false, kind: "bad_response", status: 200 });

  const noMessage = await harness(respond(200, { ok: true, result: true })).api.sendMessage({ chat_id: 1, text: "x" });
  assert.deepStrictEqual(noMessage, { ok: false, kind: "bad_response", status: 200 });
});

test("the bot token never appears in a failure result", async () => {
  const leaky = await harness(new Error("getaddrinfo ENOTFOUND api.telegram.org/bot" + TOKEN + "/getUpdates")).api.getUpdates({});
  assert.strictEqual(JSON.stringify(leaky).indexOf(TOKEN), -1);
  assert.match(leaky.detail, /<redacted>/);
  const echoed = await harness(respond(401, { ok: false, error_code: 401, description: "Unauthorized " + TOKEN })).api.getUpdates({});
  assert.strictEqual(JSON.stringify(echoed).indexOf(TOKEN), -1);
});

test("sendMessage forwards only the documented parameters it was given", async () => {
  const h = harness(respond(200, { ok: true, result: { message_id: 1 } }));
  await h.api.sendMessage({ chat_id: 5, text: "hi", reply_markup: { force_reply: true } });
  assert.deepStrictEqual(JSON.parse(h.calls[0].body), { chat_id: 5, text: "hi" });
});

test("getMe posts an empty JSON body and returns the bot's User", async () => {
  const bot = { id: 8000000001, is_bot: true, first_name: "MongoDBot", username: "mongodbot_bot" };
  const h = harness(respond(200, { ok: true, result: bot }));
  assert.deepStrictEqual(await h.api.getMe(), { ok: true, bot });
  assert.strictEqual(h.calls[0].url, "https://api.telegram.org/bot" + TOKEN + "/getMe");
  assert.strictEqual(h.calls[0].body, "{}");
  const malformed = harness(respond(200, { ok: true, result: { first_name: "x" } }));
  assert.strictEqual((await malformed.api.getMe()).kind, "bad_response");
});
