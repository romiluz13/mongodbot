"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const pollLib = require("./index");
const telegramLib = require("../telegram/index");
const gateLib = require("../gate/index");
const { fakeCollection } = require("./pollTestSupport");
const { createTrust } = require("../../../packages/mongodbot-local/src/trust.mjs");

const WRAPPER = path.resolve(__dirname, "../../functions/telegramPoll.js");
const OWNER = 100000001;
const TOKEN = "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11";
const T0 = Date.parse("2026-11-21T10:00:00Z");

function reply(statusCode, body) {
  return { statusCode, headers: {}, body: { text: () => JSON.stringify(body) } };
}

function ownerMessage(id, text) {
  return {
    update_id: id,
    message: {
      message_id: 7,
      from: { id: OWNER, is_bot: false, first_name: "Dana" },
      chat: { id: OWNER, type: "private", first_name: "Dana" },
      date: 1732147200,
      text,
    },
  };
}

function load(options) {
  const opts = options || {};
  const collections = {};
  const clock = { t: T0 };
  const calls = { post: [], values: [], services: [], db: [], required: [], startRun: [] };
  const state = { updates: opts.updates || [], invokeDeps: null, invokeConfig: null, invokeThrows: opts.invokeThrows || false };
  const values = Object.assign(
    {
      pollConfig: { chatId: OWNER, userId: OWNER },
      invokeConfig: { projectId: "p1", workspaceId: "w1", apiVersion: "2026-01-01", idleTimeoutMs: 1000, absoluteTimeoutMs: 5000, maxBytes: 65536 },
      telegramBotToken: TOKEN,
      gateConfig: { groupId: "g", clusterName: "c", timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" },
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
        if (request.url === "https://agentengine.mongodb.com/api/v1/oauth/token") {
          return reply(200, { access_token: "tok", expires_in: 3600, token_type: "Bearer" });
        }
        const body = JSON.parse(request.body);
        const rest = state.updates.filter((item) => body.offset === undefined || item.update_id >= body.offset);
        return reply(200, { ok: true, result: rest });
      },
    },
  };
  const fakeRequire = (name) => {
    calls.required.push(name);
    if (name === "mongodbot-poll") return pollLib;
    if (name === "mongodbot-telegram") return telegramLib;
    if (name === "mongodbot-gate") return gateLib;
    if (name === "mongodbot-invoke") {
      return {
        createInvokeClient(deps, config) {
          if (state.invokeThrows) throw new TypeError("config.workspaceId is required");
          state.invokeDeps = deps;
          state.invokeConfig = config;
          return {
            async startRun(input) {
              calls.startRun.push(input);
              if (opts.startOutcome) return opts.startOutcome;
              await deps.bindExecution(input.workId, { executionId: "exec-9", sessionId: input.sessionId || "plat-1" });
              return { state: "started", executionId: "exec-9", sessionId: input.sessionId || "plat-1" };
            },
          };
        },
      };
    }
    return require(name);
  };
  class FakeDate extends Date {
    static now() {
      return clock.t;
    }
  }
  const sandbox = {
    context,
    require: fakeRequire,
    EJSON: { parse: JSON.parse },
    BSON: { Binary: { fromText: (text) => ({ toBase64: () => Buffer.from(text).toString("base64") }) } },
    Date: FakeDate,
  };
  if (opts.runner) context.runner = opts.runner;
  vm.runInNewContext(fs.readFileSync(WRAPPER, "utf8"), sandbox, { filename: WRAPPER });
  return { fn: sandbox.exports, collections, calls, state, clock };
}

test("the wrapper exports an async function, requires inside its body and reads everything through context", async () => {
  const w = load({ updates: [ownerMessage(100000300, "hello")] });
  assert.strictEqual(w.fn.constructor.name, "AsyncFunction");
  assert.deepStrictEqual(w.calls.required, []);
  const result = await w.fn();
  assert.strictEqual(result.cause, "polled");
  assert.deepStrictEqual(w.calls.required.sort(), ["https", "crypto", "mongodbot-gate", "mongodbot-invoke", "mongodbot-poll", "mongodbot-telegram", "timers"].sort());
  assert.deepStrictEqual(w.calls.services, ["mongodb-atlas"]);
  assert.deepStrictEqual(w.calls.db, ["mongodbot"]);
  assert.strictEqual(w.calls.post[0].url, "https://api.telegram.org/bot" + TOKEN + "/getUpdates");
});

test("the owner's message reaches startRun with the default agentUserId, and the secret stays out of every stored document", async () => {
  const w = load({ updates: [ownerMessage(100000310, "how is the cluster?")] });
  await w.fn();
  assert.strictEqual(w.calls.startRun.length, 1);
  assert.strictEqual(w.calls.startRun[0].message, "how is the cluster?");
  assert.strictEqual(w.calls.startRun[0].userId, "owner");
  const work = w.collections.work.docs.find((item) => item._id === "work-chat-100000001:100000310:7");
  assert.strictEqual(work.status, "invoked");
  assert.strictEqual(work.executionId, "exec-9");
  const stored = JSON.stringify([w.collections.telegram.docs, w.collections.work.docs, (w.collections.outbox || { docs: [] }).docs]);
  assert.strictEqual(stored.indexOf(TOKEN), -1);
  assert.strictEqual(stored.indexOf("ae_sa_secret_y"), -1);
});

test("a timeout notice goes to the outbox once, however many runs repeat it", async () => {
  const w = load({ updates: [ownerMessage(100000320, "slow one")] });
  await w.fn();
  w.clock.t += 15 * 60 * 1000;
  await w.fn();
  w.clock.t += 60 * 1000;
  await w.fn();
  const notices = w.collections.outbox.docs;
  assert.strictEqual(notices.length, 1);
  assert.strictEqual(notices[0]._id, "notice:chat_turn_timeout:work-chat-100000001:100000320:7");
  assert.strictEqual(notices[0].kind, "notice");
  assert.strictEqual(notices[0].status, "queued");
  assert.match(notices[0].text, /15 minutes/);
});

test("the timeout notice names the message's time in the gate's zone and label, and in its explicit offset when one is configured", async () => {
  const w = load({ updates: [ownerMessage(100000321, "slow")] });
  await w.fn();
  w.clock.t += 15 * 60 * 1000;
  await w.fn();
  assert.match(w.collections.outbox.docs[0].text, /^Your message from 2024-11-21 02:00 Israel time got no answer/);
  const shifted = load({ updates: [ownerMessage(100000322, "slow")], values: { gateConfig: { groupId: "g", clusterName: "c", utcOffsetMinutes: -300 } } });
  await shifted.fn();
  shifted.clock.t += 15 * 60 * 1000;
  await shifted.fn();
  assert.match(shifted.collections.outbox.docs[0].text, /^Your message from 2024-11-20 19:00 UTC-5 got no answer/);
});

test("tokens: the poll wrapper never mints an Agent Engine token itself, with or without a message to start", async () => {
  const idle = load({ updates: [] });
  await idle.fn();
  assert.strictEqual(idle.calls.post.filter((r) => r.url === "https://agentengine.mongodb.com/api/v1/oauth/token").length, 0);
  const busy = load({ updates: [ownerMessage(100000323, "start")] });
  await busy.fn();
  assert.strictEqual(busy.calls.startRun.length, 1);
  assert.strictEqual(busy.calls.post.filter((r) => r.url === "https://agentengine.mongodb.com/api/v1/oauth/token").length, 0, "the stub invoke client never asks for a token; the wrapper itself does not mint one eagerly");
});

test("two runs started together: the second is refused by the lease", async () => {
  const w = load({ updates: [ownerMessage(100000330, "once")] });
  const results = await Promise.all([w.fn(), w.fn()]);
  assert.deepStrictEqual(results.map((r) => r.cause).sort(), ["lease_held", "polled"]);
  assert.strictEqual(w.calls.startRun.length, 1);
});

test("an invalid invokeConfig is recorded, nothing is lost, and updates are still staged and rejected", async () => {
  const w = load({ updates: [ownerMessage(100000340, "while misconfigured")], invokeThrows: true });
  const result = await w.fn();
  assert.strictEqual(result.cause, "polled");
  assert.match(result.configError, /^invokeConfig: config.workspaceId is required/);
  assert.strictEqual(result.turn, "paused");
  const poller = w.collections.telegram.docs.find((item) => item._id === "poller");
  assert.match(poller.lastRun.configError, /invokeConfig/);
  assert.strictEqual(poller.offset, 100000341);
  assert.strictEqual(w.collections.telegram.docs.find((item) => item._id === "update:100000001:100000340:7").status, "staged");
  assert.strictEqual(w.calls.startRun.length, 0);

  w.state.invokeThrows = false;
  w.clock.t += 60 * 1000;
  const fixed = await w.fn();
  assert.strictEqual(fixed.turn, "started");
  assert.strictEqual(w.calls.startRun[0].message, "while misconfigured");
});

test("pollConfig sets chatMaxTurns, and /new puts one notice in the outbox without a run", async () => {
  const w = load({ updates: [ownerMessage(100000350, "one turn each")], values: { pollConfig: { chatId: OWNER, userId: OWNER, chatMaxTurns: 1 } } });
  await w.fn();
  assert.strictEqual(w.calls.startRun[0].payload.lastTurn, true);
  assert.strictEqual(w.calls.startRun[0].sessionId, undefined);
  await w.collections.work.updateOne({ _id: w.calls.startRun[0].workId }, { $set: { status: "succeeded" } });
  w.state.updates.push(Object.assign(ownerMessage(100000351, "/new")));
  w.clock.t += 60 * 1000;
  await w.fn();
  assert.strictEqual(w.calls.startRun.length, 1);
  assert.deepStrictEqual(w.collections.outbox.docs.map((doc) => [doc._id, doc.kind, doc.status, doc.text]), [
    ["notice:new_conversation:100000001:100000351:7", "notice", "queued", "Started a new conversation."],
  ]);
});

const gateWith = (extra) => Object.assign({ groupId: "g", clusterName: "c", timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" }, extra);
const pollWith = (extra) => Object.assign({ chatId: OWNER, userId: OWNER }, extra);

test("identity: the poll takes agentUserId from gateConfig, and a poll config that repeats the same value is accepted", async () => {
  for (const pollConfig of [pollWith(), pollWith({ agentUserId: "dana" })]) {
    const w = load({ updates: [ownerMessage(100000350, "who am I?")], values: { gateConfig: gateWith({ agentUserId: "dana" }), pollConfig } });
    await w.fn();
    assert.strictEqual(w.calls.startRun[0].userId, "dana");
    assert.strictEqual(w.collections.work.docs[0].userId, "dana");
  }
});

test("identity: a poll config agentUserId that differs from the gate's, the gate's default included, is a config error and nothing runs", async () => {
  const cases = [
    { gateConfig: gateWith({ agentUserId: "dana" }), pollConfig: pollWith({ agentUserId: "lee" }) },
    { gateConfig: gateWith(), pollConfig: pollWith({ agentUserId: "dana" }) },
  ];
  for (const values of cases) {
    const w = load({ updates: [ownerMessage(100000351, "hello")], values });
    await assert.rejects(w.fn(), /agentUserId differs from the gate's/);
    assert.deepStrictEqual([w.calls.startRun, w.calls.post], [[], []]);
  }
});

test("identity: the poll Function refuses an empty gateConfig.agentUserId and a testUserId equal to it", async () => {
  const empty = load({ values: { gateConfig: gateWith({ agentUserId: "" }) } });
  await assert.rejects(empty.fn(), /agentUserId must be a non-empty string/);
  const equal = load({ values: { gateConfig: gateWith({ agentUserId: "dana" }), pollConfig: pollWith({ testUserId: "dana" }) } });
  await assert.rejects(equal.fn(), /testUserId must differ from agentUserId/);
});

test("the wrapper knows the local runner by its stub client id, and words a refused turn for it", async () => {
  const w = load({ updates: [ownerMessage(100000360, "hello")], values: { agentEngineClientId: "local-stub" }, startOutcome: { state: "not_admitted", reason: "http_status", status: 401 } });
  await w.fn();
  const text = w.collections.outbox.docs[0].text;
  assert.match(text, /values\.json in the runner's directory \(MONGODBOT_LOCAL_DIR\)/);
  assert.doesNotMatch(text, /runbook/);
  const cloud = load({ updates: [ownerMessage(100000361, "hello")], startOutcome: { state: "not_admitted", reason: "http_status", status: 401 } });
  await cloud.fn();
  assert.match(cloud.collections.outbox.docs[0].text, /rotation step in the deploy runbook/);
});

test("with a runner beside the values, the wrapper stamps what it stages and keeps the mark through it", async () => {
  const kept = [];
  const w = load({ updates: [ownerMessage(100000400, "hello")], runner: { stampKey: "k".repeat(64), dispatchMark: null, keepMark: async (mark) => kept.push(mark), records: createTrust({ key: "k".repeat(64) }) } });
  const result = await w.fn();
  assert.strictEqual(result.turn, "started");
  const row = w.collections.telegram.docs.find((doc) => doc.kind === "update");
  assert.match(row.stamp.mac, /^[0-9a-f]{64}$/);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(kept)), [{ updateId: 100000400, date: 1732147200 }]);
  assert.ok(!w.calls.values.includes("stampKey"), "the key is no Value of the app");
});

test("a runner without a key stops the poll: it never falls back to running unverified rows", async () => {
  const w = load({ updates: [ownerMessage(100000401, "hello")], runner: { dispatchMark: null } });
  await assert.rejects(w.fn(), /stamp: no key/);
  assert.strictEqual(w.calls.startRun.length, 0);
});
