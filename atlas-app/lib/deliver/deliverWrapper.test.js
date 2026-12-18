"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const deliverLib = require("./index");
const gateLib = require("../gate/index");
const telegramLib = require("../telegram/index");
const { fakeCollection, clone } = require("../reconcile/testSupport");

const WRAPPER = path.resolve(__dirname, "../../functions/deliver.js");
const GATE_WRAPPER = path.resolve(__dirname, "../../functions/gate.js");
const RECONCILE_WRAPPER = path.resolve(__dirname, "../../functions/reconcile.js");
const TOKEN = "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11";
const NOW = Date.parse("2026-11-21T12:00:00Z");
const GROUP_ID = "32b6e34b3d91647abb20e7b8";
const QUIET_DEFAULT = 'quietHours: { start: "22:00", end: "07:00" } }';

function fixedDate(at) {
  return class FixedDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(at);
      else super(...args);
    }

    static now() {
      return at;
    }
  };
}

function reply(statusCode, body) {
  return { statusCode, headers: {}, body: { text: () => JSON.stringify(body) } };
}

function load(options) {
  const opts = options || {};
  const collections = {};
  const calls = { post: [], get: [], values: [], services: [], db: [], required: [] };
  const state = { captured: null, sendReply: opts.sendReply, alerts: opts.alerts || [{ id: "al1", status: "OPEN", clusterName: "cluster1" }] };
  const values = Object.assign(
    {
      telegramBotToken: TOKEN,
      telegramChatId: "100000001",
      gateConfig: { groupId: GROUP_ID, clusterName: "cluster1", timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" },
      atlasSignalClientId: "atlas-id",
      atlasSignalClientSecret: "atlas-secret",
    },
    opts.values
  );
  Object.keys(opts.seed || {}).forEach((name) => {
    collections[name] = fakeCollection(name);
    opts.seed[name].forEach((doc) => collections[name].docs.push(clone(doc)));
  });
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
        if (request.url.indexOf("api.telegram.org") !== -1) return state.sendReply || reply(200, { ok: true, result: { message_id: 77 } });
        return reply(200, { access_token: "tok", expires_in: 3600, token_type: "Bearer" });
      },
      async get(request) {
        calls.get.push(request);
        const page = /pageNum=(\d+)/.exec(request.url)[1];
        return reply(200, { links: [], results: page === "1" ? state.alerts : [] });
      },
    },
  };
  const fakeRequire = (name) => {
    calls.required.push(name);
    if (name === "mongodbot-deliver") {
      return Object.assign({}, deliverLib, {
        deliverOne(deps, id) {
          state.captured = deps;
          return deliverLib.deliverOne(deps, id);
        },
      });
    }
    if (name === "mongodbot-gate") return gateLib;
    if (name === "mongodbot-telegram") return telegramLib;
    return require(name);
  };
  const sandbox = { context, require: fakeRequire, EJSON: { parse: JSON.parse }, BSON: { Binary: { fromText: (text) => ({ toBase64: () => Buffer.from(text).toString("base64") }) } }, Date: fixedDate(opts.at === undefined ? NOW : opts.at) };
  vm.runInNewContext(fs.readFileSync(WRAPPER, "utf8"), sandbox, { filename: WRAPPER });
  return { fn: sandbox.exports, collections, calls, state };
}

function result(over) {
  return Object.assign(
    {
      _id: "work-a1",
      kind: "result",
      workId: "work-a1",
      workKind: "alert_delta",
      resultKind: "finding",
      unsolicited: true,
      result: { kind: "finding", workId: "work-a1", summary: "Scans rose.", coverageGaps: [], claims: [{ text: "Scans rose 4x", label: "MEASURED", evidenceIds: ["E1"] }] },
      alertIds: ["al1"],
      observedAt: new Date(NOW - 30 * 60000),
      status: "queued",
      attempts: 0,
      createdAt: new Date(NOW - 20 * 60000),
    },
    over
  );
}

const NOTICE = { _id: "notice:work_uncertain:w1", kind: "notice", cause: "work_uncertain:w1", text: "A notice.", status: "queued", createdAt: new Date(NOW - 60000) };

test("the wrapper exports an async function and requires its modules inside the body", async () => {
  const w = load({ seed: { outbox: [NOTICE] } });
  assert.strictEqual(w.fn.constructor.name, "AsyncFunction");
  assert.deepStrictEqual(w.calls.required, []);
  await w.fn({ operationType: "insert", documentKey: { _id: NOTICE._id } });
  assert.deepStrictEqual(w.calls.required.sort(), ["crypto", "mongodbot-deliver", "mongodbot-gate", "mongodbot-telegram"]);
  assert.deepStrictEqual(w.calls.services, ["mongodb-atlas"]);
  assert.deepStrictEqual(w.calls.db, ["mongodbot"]);
});

test("a trigger event for a notice sends it through sendMessage to the configured chat once, and a duplicate event sends nothing", async () => {
  const w = load({ seed: { outbox: [NOTICE] } });
  const event = { operationType: "insert", documentKey: { _id: NOTICE._id }, fullDocument: NOTICE };
  const first = await w.fn(event);
  const second = await w.fn(event);
  assert.strictEqual(first.outcome, "sent");
  assert.strictEqual(second.outcome, "not_claimed");
  const sends = w.calls.post.filter((r) => r.url.indexOf("api.telegram.org") !== -1);
  assert.strictEqual(sends.length, 1);
  assert.strictEqual(sends[0].url, "https://api.telegram.org/bot" + TOKEN + "/sendMessage");
  assert.deepStrictEqual(JSON.parse(sends[0].body), { chat_id: "100000001", text: "A notice.", link_preview_options: { is_disabled: true } });
  assert.strictEqual(w.collections.outbox.docs[0].status, "sent");
});

test("a findings result is checked against the findings collection, not the Admin API, before sending", async () => {
  const w = load({
    seed: {
      outbox: [result({ workKind: "findings_delta", alertIds: [], alertLine: "Finding: shopcluster hit its autoscale ceiling" })],
      work: [{ _id: "work-a1", kind: "findings_delta", status: "succeeded", candidateIds: ["f1"] }],
      findings: [{ _id: "f1", state: "open" }],
    },
  });
  const out = await w.fn({ operationType: "insert", documentKey: { _id: "work-a1" } });
  assert.strictEqual(out.outcome, "sent");
  assert.strictEqual(w.calls.get.length, 0);
});

test("a finding rechecks the current alerts through the Admin API reader before sending", async () => {
  const w = load({ seed: { outbox: [result()], work: [{ _id: "work-a1", kind: "alert_delta", status: "succeeded" }] } });
  const out = await w.fn({ operationType: "insert", documentKey: { _id: "work-a1" } });
  assert.strictEqual(out.outcome, "sent");
  assert.match(w.calls.get[0].url, new RegExp("^https://cloud.mongodb.com/api/atlas/v2/groups/" + GROUP_ID + "/alerts\\?status=OPEN"));
  assert.strictEqual(w.calls.post[0].url, "https://cloud.mongodb.com/api/oauth/token");
  const cleared = load({ alerts: [], seed: { outbox: [result()], work: [{ _id: "work-a1", kind: "alert_delta", status: "succeeded" }] } });
  assert.strictEqual((await cleared.fn({ documentKey: { _id: "work-a1" } })).reason, "cleared");
  assert.strictEqual(cleared.calls.post.filter((r) => r.url.indexOf("api.telegram.org") !== -1).length, 0);
});

test("quiet hours default to the gate's 22:00-07:00 in the gate zone, from the same literal, and gateConfig can override them", async () => {
  assert.ok(fs.readFileSync(GATE_WRAPPER, "utf8").indexOf(QUIET_DEFAULT) !== -1, "the gate wrapper no longer holds the quiet-hours default");
  assert.ok(fs.readFileSync(WRAPPER, "utf8").indexOf(QUIET_DEFAULT) !== -1, "the deliver wrapper must hold the same quiet-hours default");
  assert.ok(fs.readFileSync(RECONCILE_WRAPPER, "utf8").indexOf(QUIET_DEFAULT) !== -1, "the reconcile wrapper must hold the same quiet-hours default");
  const w = load({ seed: { outbox: [NOTICE] } });
  await w.fn({ documentKey: { _id: NOTICE._id } });
  const config = JSON.parse(JSON.stringify(w.state.captured.config));
  assert.deepStrictEqual(config.quietHours, { start: "22:00", end: "07:00" });
  assert.strictEqual(config.timeZone, "Asia/Jerusalem");
  assert.strictEqual(config.utcOffsetMinutes, undefined);
  assert.strictEqual(config.groupId, GROUP_ID);
  assert.strictEqual(config.clusterName, "cluster1");
  assert.strictEqual(config.chatId, "100000001");
  assert.strictEqual(w.state.captured.isQuiet, gateLib.isQuiet);

  const custom = load({
    seed: { outbox: [NOTICE] },
    values: { gateConfig: { groupId: GROUP_ID, clusterName: "cluster1", quietHours: { start: "23:00", end: "06:00" }, utcOffsetMinutes: 60 }, deliverConfig: { freshnessHours: 6 } },
  });
  await custom.fn({ documentKey: { _id: NOTICE._id } });
  const overridden = JSON.parse(JSON.stringify(custom.state.captured.config));
  assert.deepStrictEqual(overridden.quietHours, { start: "23:00", end: "06:00" });
  assert.strictEqual(overridden.utcOffsetMinutes, 60);
  assert.strictEqual(overridden.freshnessHours, 6);
});

test("default quiet hours follow Israel wall-clock time all year: 07:30 in summer is awake, 22:30 in summer is quiet", async () => {
  const at = (iso) => Date.parse(iso);
  const row = (now) => result({ observedAt: new Date(now - 30 * 60000), createdAt: new Date(now - 20 * 60000) });
  const work = [{ _id: "work-a1", kind: "alert_delta", status: "succeeded" }];
  const morning = at("2027-07-01T04:30:00Z");
  const awake = load({ at: morning, seed: { outbox: [row(morning)], work } });
  assert.strictEqual((await awake.fn({ documentKey: { _id: "work-a1" } })).outcome, "sent");
  const evening = at("2027-07-01T19:30:00Z");
  const asleep = load({ at: evening, seed: { outbox: [row(evening)], work } });
  const held = await asleep.fn({ documentKey: { _id: "work-a1" } });
  assert.deepStrictEqual([held.outcome, held.reason], ["held", "quiet_hours"]);
});

test("emitNotice writes the same document shape the gate and poll write, keyed by cause", async () => {
  const w = load({ seed: { outbox: [NOTICE] } });
  await w.fn({ documentKey: { _id: NOTICE._id } });
  await w.state.captured.emitNotice({ cause: "delivery_failed:work-a1", text: "failed" });
  await w.state.captured.emitNotice({ cause: "delivery_failed:work-a1", text: "failed" });
  const docs = w.collections.outbox.docs.filter((d) => d._id === "notice:delivery_failed:work-a1");
  assert.strictEqual(docs.length, 1);
  assert.deepStrictEqual(Object.keys(docs[0]).sort(), ["_id", "cause", "createdAt", "kind", "status", "text"]);
  assert.strictEqual(docs[0].kind, "notice");
  assert.strictEqual(docs[0].status, "queued");
});

test("a Telegram failure that echoes the token is redacted in the stored failure", async () => {
  const w = load({ seed: { outbox: [NOTICE] }, sendReply: reply(400, { ok: false, error_code: 400, description: "bad token " + TOKEN }) });
  await w.fn({ documentKey: { _id: NOTICE._id } });
  const row = w.collections.outbox.docs[0];
  assert.strictEqual(row.status, "queued");
  assert.doesNotMatch(JSON.stringify(row), new RegExp(TOKEN.replace(/[-]/g, "\\-")));
});

test("the wrapper has no way to start a run or touch the budget", () => {
  const source = fs.readFileSync(WRAPPER, "utf8");
  assert.doesNotMatch(source, /mongodbot-invoke|startRun|gateState|dailyBudget|agentEngine/);
});
