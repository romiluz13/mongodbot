"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const gateLib = require("./index");
const { fakeCollection } = require("./testSupport");

const WRAPPER = path.resolve(__dirname, "../../functions/brief.js");
const GROUP_ID = "32b6e34b3d91647abb20e7b8";
const MB = 1024 * 1024;

function reply(statusCode, body) {
  return { statusCode, headers: {}, body: { text: () => JSON.stringify(body) } };
}

const NOON = Date.parse("2026-11-27T05:00:00Z");

function fixedDate(clock) {
  return class FixedDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(clock.at);
      else super(...args);
    }

    static now() {
      return clock.at;
    }
  };
}

function load(options) {
  const opts = options || {};
  const clock = { at: opts.at === undefined ? NOON : opts.at };
  const collections = {};
  const calls = { get: [], post: [], values: [], services: [], db: [], required: [], collectionNames: [] };
  (opts.seed || []).forEach((doc) => {
    if (!collections.findings) collections.findings = fakeCollection("findings");
    collections.findings.docs.push(doc);
  });
  const state = { captured: null, invoke: null };
  const values = Object.assign(
    {
      gateConfig: { groupId: GROUP_ID, clusterName: "cluster1", timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" },
      invokeConfig: { projectId: "p1", workspaceId: "w1", apiVersion: "2026-01-01", idleTimeoutMs: 1000, absoluteTimeoutMs: 5000, maxBytes: 65536 },
      atlasSignalClientId: "atlas-id",
      atlasSignalClientSecret: "atlas-secret",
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
                calls.collectionNames.push(collectionName);
                if (!collections[collectionName]) {
                  collections[collectionName] = fakeCollection(collectionName);
                  // The gate has just read the alerts and found none open.
                  // And the database checks have just run.
                  if (collectionName === "gateState") collections[collectionName].docs.push({ _id: "alerts", readAt: new Date(clock.at - 60000), unknown: null, open: [] }, { _id: "sweep", ranAt: new Date(clock.at - 60000) });
                }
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
        return reply(200, { access_token: "tok", expires_in: 3600, token_type: "Bearer" });
      },
      async get(request) {
        calls.get.push(request);
        return reply(200, {});
      },
    },
  };
  const fakeRequire = (name) => {
    calls.required.push(name);
    if (name === "mongodbot-gate") {
      return Object.assign({}, gateLib, {
        runBrief(deps) {
          state.captured = deps;
          return gateLib.runBrief(deps);
        },
      });
    }
    if (name === "mongodbot-invoke" && opts.realInvoke) return require("../invoke/invokeClient");
    if (name === "mongodbot-invoke") {
      return {
        createInvokeClient(deps, config) {
          state.invoke = { deps, config };
          return {
            async startRun(input) {
              await deps.bindExecution(input.workId, { executionId: "exec-9", sessionId: input.sessionId });
              state.started = input;
              return { state: "started", executionId: "exec-9", sessionId: input.sessionId };
            },
          };
        },
      };
    }
    return require(name);
  };
  const sandbox = {
    context,
    require: fakeRequire,
    EJSON: { parse: JSON.parse },
    BSON: { Binary: { fromText: (text) => ({ toBase64: () => Buffer.from(text).toString("base64") }) } },
    Date: fixedDate(clock),
  };
  vm.runInNewContext(fs.readFileSync(WRAPPER, "utf8"), sandbox, { filename: WRAPPER });
  return { fn: sandbox.exports, collections, calls, state, clock };
}

const WARN = {
  _id: "drop_index:forum.posts:body_text",
  detector: "drop_index",
  severity: "warn",
  state: "open",
  snoozedUntil: null,
  firstSeen: new Date(NOON - 12 * 24 * 3600000),
  lastSeen: new Date(NOON - 3600000),
  lastToldAt: new Date(NOON - 12 * 24 * 3600000),
  toldCount: 1,
  evidence: { sizeBytes: 841 * MB, accessCount: 0 },
  title: "Unused index body_text on forum.posts",
  resolvedAt: null,
  resolution: null,
  tellPending: false,
};

test("the wrapper exports an async function, reads the mongodbot database only and makes no Atlas request", async () => {
  const w = load();
  assert.strictEqual(w.fn.constructor.name, "AsyncFunction");
  await w.fn();
  assert.deepStrictEqual(w.calls.services, ["mongodb-atlas"]);
  assert.deepStrictEqual(w.calls.db, ["mongodbot"]);
  assert.deepStrictEqual(Array.from(new Set(w.calls.collectionNames)).sort(), ["briefTicks", "findings", "follow_ups", "gateState", "incidents", "maintenance_runs", "memory_health", "outbox", "pingRecord", "work", "write_approvals"]);
  assert.strictEqual(typeof w.state.captured.clock.setTimeout, "function", "the extra reads of a run are bounded in time");
  assert.deepStrictEqual(w.calls.get, [], "the brief reads the findings store, never Atlas");
  assert.ok(!w.calls.values.includes("atlasSignalClientId") && !w.calls.values.includes("atlasSignalClientSecret"));
  assert.strictEqual(w.collections.ticks, undefined, "the gate's ticks stay the dead-man's signal");
  assert.strictEqual(w.collections.advisorTicks, undefined);
});

test("require happens inside the function body, not at the top of the file", () => {
  const w = load();
  assert.deepStrictEqual(w.calls.required, []);
});

test("an empty store writes the all-quiet brief to the outbox and starts no agent run, mints no token and makes no work item", async () => {
  const w = load();
  const tick = await w.fn();
  assert.strictEqual(tick.cause, "sent");
  assert.strictEqual(w.state.started, undefined);
  assert.deepStrictEqual(w.calls.post, []);
  assert.strictEqual(w.collections.work.docs.length, 0);
  const outbox = w.collections.outbox.docs;
  assert.strictEqual(outbox.length, 1);
  assert.strictEqual(outbox[0]._id, "notice:brief:2026-11-27");
  assert.strictEqual(outbox[0].kind, "notice");
  assert.strictEqual(outbox[0].status, "queued");
  assert.strictEqual(outbox[0].text, "Morning brief, cluster1: all quiet. Nothing new, open or resolved.");
  assert.strictEqual(w.collections.briefTicks.docs.length, 1);
  assert.strictEqual(w.collections.gateState.docs.find((d) => d._id === "brief").lastBriefAt.getTime(), NOON);
});

test("the brief reads memory_health, so a memory search the runner found not working is named, with the owner's clock", async () => {
  const w = load();
  w.collections.memory_health = fakeCollection("memory_health");
  w.collections.memory_health.docs.push({ _id: "memory_search", status: "not_working", checkedAt: new Date(NOON - 60000), since: new Date(NOON - 3600000), reason: "unreachable" });
  await w.fn();
  assert.strictEqual(
    w.collections.outbox.docs[0].text,
    "Morning brief, cluster1: nothing new, open or resolved, but memory search is not working.\nMemory search: not working since 2026-11-27 06:00 Israel time: the memory server cannot be reached. Fix: check VOYAGE_API_KEY (and VOYAGE_URL if the key starts with al-) in agents/mongodbot/.env and restart the stack."
  );
});

test("a seeded finding is listed in the outbox text with its age and marked told", async () => {
  const w = load({ seed: [WARN] });
  await w.fn();
  assert.strictEqual(
    w.collections.outbox.docs[0].text,
    "Morning brief, cluster1:\nOlder, still open: Unused index body_text on forum.posts (12 days)"
  );
  assert.strictEqual(w.collections.findings.docs[0].toldCount, 2);
});

test("a finding held in quiet hours is flushed first through the invoke client, which then needs its token; the brief follows in the outbox", async () => {
  const w = load({ seed: [Object.assign({}, WARN, { tellPending: true, toldCount: 0, lastToldAt: null, firstSeen: new Date(NOON - 3600000) })] });
  const tick = await w.fn();
  assert.strictEqual(tick.flush.outcome, "started");
  assert.strictEqual(w.state.started.payload.kind, "findings_delta");
  const work = w.collections.work.docs[0];
  assert.strictEqual(work.kind, "findings_delta");
  assert.strictEqual(work.executionId, "exec-9");
  assert.strictEqual(w.state.invoke.config.workspaceId, "w1");
  assert.match(w.collections.outbox.docs[0].text, /Still open: Unused index body_text on forum\.posts, open under a day/);

  const token = await w.state.invoke.deps.getToken();
  assert.strictEqual(token, "tok");
  assert.strictEqual(w.calls.post[w.calls.post.length - 1].url, "https://agentengine.mongodb.com/api/v1/oauth/token");
  await assert.rejects(() => w.state.invoke.deps.bindExecution("work-missing", { executionId: "e", sessionId: "s" }), /work-missing/);
});

test("emitNotice writes one outbox document keyed by the cause, however often it is called", async () => {
  const w = load();
  await w.fn();
  const notice = { cause: "findings_budget_exhausted:2026-11-27", text: "budget" };
  await w.state.captured.emitNotice(notice);
  await w.state.captured.emitNotice(notice);
  const outbox = w.collections.outbox.docs.filter((d) => d._id === "notice:" + notice.cause);
  assert.strictEqual(outbox.length, 1);
  assert.strictEqual(outbox[0].kind, "notice");
  assert.strictEqual(outbox[0].status, "queued");
});

test("quiet hours default to 22:00-07:00 in the gate zone, so 05:00Z is the first moment the brief may run", async () => {
  const w = load();
  await w.fn();
  const config = JSON.parse(JSON.stringify(w.state.captured.config));
  assert.deepStrictEqual(config.quietHours, { start: "22:00", end: "07:00" });
  assert.strictEqual(config.timeZone, "Asia/Jerusalem");
  assert.strictEqual(config.utcOffsetMinutes, undefined);
});

test("an invokeConfig that createInvokeClient rejects records a config_error tick in briefTicks", async () => {
  const w = load({ realInvoke: true, values: { invokeConfig: { workspaceId: "w1" } } });
  const tick = await w.fn();
  assert.strictEqual(tick.cause, "config_error");
  assert.match(tick.error, /^invokeConfig: .*projectId/);
  assert.deepStrictEqual(w.collections.briefTicks.docs.map((t) => t.cause), ["config_error"]);
  assert.strictEqual(w.collections.ticks, undefined);
});

test("a missing gateConfig records a config_error tick", async () => {
  const w = load({ at: Date.parse("2026-11-27T07:00:00Z"), values: { gateConfig: undefined } });
  const tick = await w.fn();
  assert.strictEqual(tick.cause, "config_error");
  assert.match(tick.error, /groupId/);
});

const at = (iso) => Date.parse(iso);

function untouched(w) {
  assert.deepStrictEqual(w.calls.services, [], "no database handle was opened");
  assert.deepStrictEqual(w.calls.get, []);
  assert.deepStrictEqual(w.calls.post, []);
  assert.deepStrictEqual(Object.keys(w.collections), []);
  assert.strictEqual(w.state.captured, null);
}

test("the brief fires through the day and runs once, from 07:00 Israel time: summer 04:00Z, winter 05:00Z", async () => {
  for (const [early, on, day] of [["2027-07-01T03:00:00Z", "2027-07-01T04:00:00Z", "2027-07-01"], ["2026-12-01T04:00:00Z", "2026-12-01T05:00:00Z", "2026-12-01"]]) {
    const w = load({ at: at(early) });
    assert.strictEqual((await w.fn()).skipped, "not_due_yet");
    assert.deepStrictEqual(w.calls.get, []);
    assert.strictEqual(w.state.captured, null);
    w.clock.at = at(on);
    assert.strictEqual((await w.fn()).cause, "sent");
    assert.strictEqual(w.collections.outbox.docs[0]._id, "notice:brief:" + day);
    w.clock.at = at(on) + 3600000;
    assert.strictEqual((await w.fn()).skipped, "already_ran");
  }
});

test("both firings of one day produce one brief notice, one tick and one lastBriefAt, in summer and in winter", async () => {
  for (const [first, second, day] of [["2027-07-01T04:00:00Z", "2027-07-01T05:00:00Z", "2027-07-01"], ["2026-12-01T04:00:00Z", "2026-12-01T05:00:00Z", "2026-12-01"]]) {
    for (const order of [[first, second], [second, first]]) {
      const w = load({ at: at(order[0]), seed: [Object.assign({}, WARN, { toldCount: 1 })] });
      await w.fn();
      w.clock.at = at(order[1]);
      await w.fn();
      assert.deepStrictEqual(w.collections.outbox.docs.map((d) => d._id), ["notice:brief:" + day]);
      assert.strictEqual(w.collections.briefTicks.docs.length, 1);
      assert.strictEqual(w.collections.findings.docs[0].toldCount, 2);
    }
  }
});

test("the brief is due from 07:00 on, and is labelled late from an hour after", async () => {
  for (const [iso, header] of [["2027-07-01T04:05:00Z", /^Morning brief, [a-z0-9]+:/], ["2027-07-01T04:59:00Z", /^Morning brief, [a-z0-9]+:/], ["2027-07-01T05:00:00Z", /^Morning brief, late \(due 07:00\), /]]) {
    const w = load({ at: at(iso) });
    assert.strictEqual((await w.fn()).cause, "sent", iso);
    assert.match(w.collections.outbox.docs[0].text, header, iso);
  }
  assert.strictEqual((await load({ at: at("2027-07-01T03:59:00Z") }).fn()).skipped, "not_due_yet");
});

test("quiet hours that end after 07:00 delay the brief to the next firing instead of losing the day", async () => {
  const w = load({ at: at("2027-07-01T04:00:00Z"), values: { gateConfig: { groupId: GROUP_ID, clusterName: "cluster1", timeZone: "Asia/Jerusalem", quietHours: { start: "22:00", end: "08:00" } } } });
  assert.strictEqual((await w.fn()).cause, "quiet_hold");
  w.clock.at = at("2027-07-01T05:00:00Z");
  assert.strictEqual((await w.fn()).cause, "sent");
});

test("a gateConfig with both timeZone and utcOffsetMinutes still reaches the core, which records its config_error tick", async () => {
  const w = load({ at: at("2026-12-01T05:00:00Z"), values: { gateConfig: { groupId: GROUP_ID, clusterName: "cluster1", timeZone: "Asia/Jerusalem", utcOffsetMinutes: 120 } } });
  const tick = await w.fn();
  assert.strictEqual(tick.cause, "config_error");
});

test("under the local runner the brief names the maintenance folder, and the key behind a failed memory search", async () => {
  const w = load({ values: { agentEngineClientId: "local-stub" } });
  const db = w.collections;
  const { fakeCollection } = require("./testSupport");
  db.maintenance_runs = fakeCollection("maintenance_runs");
  db.maintenance_runs.docs.push({ _id: "run-1", started: new Date(NOON - 3600000), finished: new Date(NOON - 3000000), outcome: "red", applied: true, failedStep: "health", rollback: { ok: false, failedStep: "install" } });
  db.memory_health = fakeCollection("memory_health");
  db.memory_health.docs.push({ _id: "memory_search", status: "not_working", reason: "canary not found", since: new Date(NOON - 3600000), checkedAt: new Date(NOON - 60000) });
  await w.fn();
  const text = db.outbox.docs[0].text;
  assert.ok(text.includes("Fix: restore from the newest folder in maintenance/ in the runner's directory (MONGODBOT_LOCAL_DIR) and restart mongodbot-runner."), text);
  assert.ok(text.includes("read the memory server log (docker logs mongodbot-memory-server 2>&1 | cat -v) and check the key that memory.extraction_llm in project-config.yaml names, in agents/mongodbot/.env."), text);
  assert.ok(!/\.local-run/.test(text), text);
});

const HOUR = 3600000;
const warn = () => Object.assign({}, WARN, { toldCount: 1, lastToldAt: new Date(NOON - 12 * 24 * HOUR), tellPending: false });
const held = () => Object.assign(warn(), { _id: "drop_index:forum.posts:held", title: "Unused index held on forum.posts", tellPending: true, toldCount: 0, lastToldAt: null, firstSeen: new Date(NOON - HOUR) });

// The write fails the first time the filter says so, and works from then on.
function failOnce(w, collectionName, method, when) {
  const collection = w.collections[collectionName] || (w.collections[collectionName] = fakeCollection(collectionName));
  const real = collection[method].bind(collection);
  let failed = false;
  collection[method] = async (...args) => {
    if (!failed && when(...args)) {
      failed = true;
      throw new Error(collectionName + " is down");
    }
    return real(...args);
  };
}

const briefs = (w) => (w.collections.outbox ? w.collections.outbox.docs.filter((d) => /^notice:brief:/.test(d._id)) : []);
const findingOf = (w, id) => w.collections.findings.docs.find((d) => d._id === id);
const lastBriefAt = (w) => {
  const state = w.collections.gateState.docs.find((d) => d._id === "brief");
  return state ? state.lastBriefAt.getTime() : null;
};

test("an explanation that succeeded does not stand for a brief that never reached the outbox: the next firing sends it", async () => {
  const w = load({ seed: [held()] });
  failOnce(w, "outbox", "updateOne", (filter) => filter._id === "notice:brief:2026-11-27");
  await assert.rejects(() => w.fn(), /outbox is down/);
  w.collections.work.docs[0].status = "succeeded";
  w.clock.at = NOON + HOUR;
  assert.strictEqual((await w.fn()).cause, "sent");
  assert.strictEqual(briefs(w).length, 1);
  assert.match(briefs(w)[0].text, /Unused index held on forum\.posts/);
  assert.strictEqual(w.collections.work.docs.length, 1, "the explanation is not started again");
  assert.strictEqual((await w.fn()).skipped, "already_ran");
});

test("an explanation that ended empty is not started again within the hour, so three attempts are not spent on one outage", async () => {
  const w = load({ seed: [held()] });
  await w.fn();
  Object.assign(w.collections.work.docs[0], { status: "failed", failure: { reason: "execution_error" } });
  w.clock.at = NOON + HOUR / 4;
  await w.fn();
  assert.strictEqual(w.collections.work.docs.length, 1);
  w.clock.at = NOON + HOUR;
  await w.fn();
  assert.strictEqual(w.collections.work.docs.length, 2);
});

test("a finding the daily review is still working on is not explained a second time by the brief", async () => {
  const w = load({ seed: [held()] });
  w.collections.gateState = fakeCollection("gateState");
  await w.collections.gateState.insertOne({ _id: "daily:advisor:2026-11-27", leaseUntil: new Date(NOON + HOUR / 6), doneAt: null });
  await w.fn();
  assert.strictEqual(w.collections.work.docs.length, 0);
  assert.strictEqual(briefs(w).length, 1);
});

test("an explanation that ended empty is started again without repeating the bookkeeping of a queued brief", async () => {
  const w = load({ seed: [held(), warn()] });
  await w.fn();
  const sent = briefs(w)[0].text;
  const toldBefore = findingOf(w, WARN._id).toldCount;
  const [run] = w.collections.work.docs;
  Object.assign(run, { status: "failed", failure: { reason: "execution_error" } });
  w.clock.at = NOON + HOUR;
  const tick = await w.fn();
  assert.strictEqual(tick.flush.outcome, "started");
  assert.strictEqual(w.collections.work.docs.length, 2);
  assert.strictEqual(briefs(w).length, 1);
  assert.strictEqual(briefs(w)[0].text, sent);
  assert.strictEqual(findingOf(w, WARN._id).toldCount, toldBefore);
  assert.strictEqual(lastBriefAt(w), NOON);
});

[
  ["while the findings were being marked told", "findings", (filter) => filter._id === WARN._id],
  ["before the last brief's time was written", "gateState", (filter) => filter._id === "brief"],
].forEach(([label, collectionName, when]) => {
  test("a brief that failed " + label + " finishes its bookkeeping at the next firing, once, and only for what it showed", async () => {
    const first = Object.assign({}, WARN, { _id: "drop_index:forum.posts:first", title: "Unused index first", toldCount: 0, lastToldAt: null });
    const w = load({ seed: [first, warn()] });
    failOnce(w, collectionName, "updateOne", when);
    await assert.rejects(() => w.fn(), /is down/);
    assert.strictEqual(briefs(w).length, 1);
    const later = Object.assign({}, WARN, { _id: "drop_index:forum.posts:later", title: "Unused index later", toldCount: 0, lastToldAt: null, firstSeen: new Date(NOON + 1000) });
    w.collections.findings.docs.push(later);
    w.clock.at = NOON + HOUR;
    await w.fn();
    assert.strictEqual(briefs(w).length, 1);
    assert.strictEqual(findingOf(w, first._id).toldCount, 1);
    assert.strictEqual(findingOf(w, WARN._id).toldCount, 2);
    assert.strictEqual(findingOf(w, later._id).toldCount, 0, "it was not in the message");
    assert.strictEqual(lastBriefAt(w), NOON);
    assert.strictEqual((await w.fn()).skipped, "already_ran");
  });
});

test("a brief that never reached the outbox before quiet hours is announced as skipped, even after its explanation ran", async () => {
  const w = load({ seed: [held()] });
  failOnce(w, "outbox", "updateOne", (filter) => filter._id === "notice:brief:2026-11-27");
  await assert.rejects(() => w.fn(), /outbox is down/);
  w.clock.at = at("2026-11-27T21:00:00Z");
  assert.strictEqual((await w.fn()).skipped, "quiet_hours_began");
  assert.ok(w.collections.outbox.docs.some((d) => d._id === "notice:daily_skipped:brief:2026-11-27"));
});

test("a brief that is queued is never announced as skipped", async () => {
  const w = load({ seed: [warn()] });
  failOnce(w, "gateState", "updateOne", (filter) => filter._id === "brief");
  await assert.rejects(() => w.fn(), /is down/);
  w.clock.at = at("2026-11-27T21:00:00Z");
  assert.strictEqual((await w.fn()).skipped, "already_ran");
  assert.deepStrictEqual(w.collections.outbox.docs.map((d) => d._id), ["notice:brief:2026-11-27"]);
});
