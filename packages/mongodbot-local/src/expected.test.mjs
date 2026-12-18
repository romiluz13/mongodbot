import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";

import { createExpected } from "./expected.mjs";
import { createRuntime } from "./runtime.mjs";
import { APP, NODE10, node10Skip, once, sse, startServer, tempDir, writeFunction } from "./testSupport.mjs";
import { createTrust } from "./trust.mjs";

const MINUTE = 60000;
const HOUR = 60 * MINUTE;
const at = (stamp) => Date.parse("2026-12-" + stamp + "Z");

// One runner directory, its clock, and the runner's own queue of notices.
function setup(t, { from = "05T06:00:00", gateConfig } = {}) {
  const tmp = tempDir();
  t.after(() => tmp.remove());
  const env = { now: at(from), trust: createTrust({ key: "0".repeat(64) }), lines: [] };
  env.boot = () => (env.expected = createExpected({ dir: tmp.dir, trust: env.trust, gateConfig, now: () => env.now, logger: { log: (...line) => env.lines.push(line) } }));
  // The runner looks once a minute.
  env.run = (ms) => {
    for (const end = env.now + ms; env.now < end; ) {
      env.now = Math.min(end, env.now + MINUTE);
      env.expected.tick();
    }
  };
  env.until = (stamp) => env.run(at(stamp) - env.now);
  env.told = () => env.trust.notices().map((notice) => notice.cause);
  env.text = () => env.trust.notices().at(-1).text;
  // What the runner sees its own Functions do to the queue of messages.
  env.made = (id, text) => env.expected.observe({ coll: "outbox", method: "updateOne", args: [{ _id: id }, { $setOnInsert: text === undefined ? { kind: "result" } : { kind: "notice", text } }, { upsert: true }] }, { matchedCount: 0, modifiedCount: 0, upsertedId: id });
  env.sent = (id, text) => {
    env.expected.observe({ coll: "outbox", method: "findOneAndUpdate", args: [{ _id: id }, { $set: { status: "claimed" } }, { returnNewDocument: true }] }, { _id: id, ...(text === undefined ? {} : { text }) });
    env.expected.observe({ coll: "outbox", method: "updateOne", args: [{ _id: id, status: "claimed" }, { $set: { status: "sent" } }] }, { matchedCount: 1, modifiedCount: 1 });
  };
  env.reviewed = (value = { cause: "no_change", candidateCount: 0 }) => env.expected.returned("advisor", value);
  env.boot();
  env.expected.tick();
  return env;
}

test("a missing morning brief is told by the runner once, by its time plus two hours", (t) => {
  const env = setup(t);
  env.until("05T06:46:00");
  env.reviewed();
  env.until("05T07:00:00");
  // A lease planted in the database reads to the Function as a date that has had its run.
  env.expected.returned("brief", { skipped: "already_ran", date: "2026-12-05" });
  env.until("05T08:59:00");
  assert.deepStrictEqual(env.told(), []);
  env.until("05T09:02:00");
  assert.deepStrictEqual(env.told(), ["expected_brief:2026-12-05"]);
  assert.match(env.text(), /^Runner notice: MongoDBot has not sent the morning brief of 2026-12-05, which was due at 07:00 \(UTC\)\./);
  env.trust.noticeSent("expected_brief:2026-12-05");
  env.until("05T20:00:00");
  assert.strictEqual(env.told().length, 1);
});

test("only a brief the runner saw written and saw sent, with the same words, counts as delivered", (t) => {
  const cases = {
    delivered: [(env) => (env.made("notice:brief:2026-12-05", "all quiet"), env.sent("notice:brief:2026-12-05", "all quiet")), 0],
    "removed before it was sent": [(env) => env.made("notice:brief:2026-12-05", "all quiet"), 1],
    "rewritten before it was sent": [(env) => (env.made("notice:brief:2026-12-05", "two criticals"), env.sent("notice:brief:2026-12-05", "all quiet")), 1],
    "planted by someone else": [(env) => env.sent("notice:brief:2026-12-05", "all quiet"), 1],
    "yesterday's": [(env) => (env.made("notice:brief:2026-12-04", "x"), env.sent("notice:brief:2026-12-04", "x")), 1],
    "skipped for quiet hours, which the Function tells": [(env) => env.expected.returned("brief", { skipped: "quiet_hours_began", date: "2026-12-05" }), 0],
  };
  for (const [what, [happens, notices]] of Object.entries(cases)) {
    const env = setup(t);
    env.reviewed({ cause: "quiet_hold", candidateCount: 1 });
    env.until("05T06:46:00");
    env.reviewed({ cause: "quiet_hold", candidateCount: 1 });
    env.until("05T07:01:00");
    happens(env);
    env.until("05T12:00:00");
    assert.strictEqual(env.told().length, notices, what + ": " + env.told());
  }
});

test("a daily review is expected to have run, and one that woke the agent to have sent something of it", (t) => {
  const woke = { cause: "wake", outcome: "started", workId: "work-advisor-2026-12-05", candidateCount: 2 };
  const cases = {
    "read and found nothing": [(env) => env.reviewed(), null],
    "never ran": [() => {}, /daily review of 2026-12-05, due at 06:45 \(UTC\), has not been done/],
    "nothing could be read": [(env) => env.reviewed({ cause: "unknown" }), /has not been done/],
    "a config the Function refused": [(env) => env.reviewed({ cause: "config_error" }), /has not been done/],
    "a planted lease": [(env) => env.reviewed({ skipped: "already_ran", date: "2026-12-05" }), /has not been done/],
    "its run's answer was never sent": [(env) => env.reviewed(woke), /daily review of 2026-12-05 woke the agent, and nothing of that run has been sent/],
    "its answer was sent": [(env) => (env.reviewed(woke), env.made(woke.workId), env.sent(woke.workId)), null],
    "its run's failure was told": [(env) => (env.reviewed(woke), env.made("notice:execution_failed:" + woke.workId, "failed"), env.sent("notice:execution_failed:" + woke.workId, "failed")), null],
    "a wake the Function tells of itself": [(env) => env.reviewed({ cause: "budget_exhausted", workId: woke.workId, candidateCount: 2 }), null],
  };
  for (const [what, [happens, notice]] of Object.entries(cases)) {
    const env = setup(t);
    env.until("05T06:46:00");
    happens(env);
    env.until("05T07:01:00");
    env.made("notice:brief:2026-12-05", "b");
    env.sent("notice:brief:2026-12-05", "b");
    env.until("05T10:00:00");
    if (notice === null) assert.deepStrictEqual(env.told(), [], what);
    else {
      assert.deepStrictEqual(env.told(), ["expected_review:2026-12-05"], what);
      assert.match(env.text(), notice, what);
    }
  }
});

test("quiet hours are not counted, in the owner's zone", (t) => {
  const env = setup(t, { gateConfig: { timeZone: "Asia/Jerusalem", quietHours: { start: "22:00", end: "09:00" } }, from: "05T03:00:00" });
  env.until("05T08:58:00");
  assert.deepStrictEqual(env.told(), [], "two hours after quiet hours ended at 07:00 UTC have not passed");
  env.until("05T09:05:00");
  assert.deepStrictEqual(env.told().sort(), ["expected_brief:2026-12-05", "expected_review:2026-12-05"]);
  assert.match(env.text(), /Asia\/Jerusalem/);
});

test("a stop or a sleep starts the wait over, and a day that passed in it is not called missing", (t) => {
  const slept = setup(t);
  slept.until("05T08:30:00");
  slept.now = at("05T15:00:00");
  slept.expected.tick();
  slept.until("05T16:59:00");
  assert.deepStrictEqual(slept.told(), [], "two hours from the catch-up have not passed");
  slept.until("05T17:02:00");
  assert.strictEqual(slept.told().length, 2);

  const stopped = setup(t);
  stopped.until("05T08:30:00");
  stopped.now += 4 * MINUTE;
  stopped.boot();
  stopped.expected.tick();
  stopped.until("05T10:30:00");
  assert.deepStrictEqual(stopped.told(), [], "a stop of four minutes is more than one stretch of running");
  stopped.until("05T10:40:00");
  assert.strictEqual(stopped.told().length, 2);

  const overnight = setup(t);
  overnight.until("05T08:00:00");
  overnight.now = at("07T05:00:00");
  overnight.boot();
  overnight.expected.tick();
  overnight.until("07T06:00:00");
  assert.deepStrictEqual(overnight.told(), [], "neither the 5th, left open, nor the 6th, never seen");
});

test("a restart within three minutes keeps the wait, so a runner that is restarted often still tells what is missing, once", (t) => {
  const once = setup(t);
  once.until("05T08:30:00");
  once.now += MINUTE;
  once.boot();
  once.expected.tick();
  once.until("05T08:58:00");
  assert.deepStrictEqual(once.told(), []);
  once.until("05T09:03:00");
  assert.deepStrictEqual(once.told().sort(), ["expected_brief:2026-12-05", "expected_review:2026-12-05"]);

  // As a health timer restarts a hung runner: every 90 minutes, back within a minute, from before the brief's time.
  const often = setup(t);
  for (let minute = 1; minute <= 10 * 60; minute++) {
    often.run(MINUTE);
    if (minute % 90 === 0) {
      often.now += MINUTE;
      often.boot();
      often.expected.tick();
    }
  }
  assert.deepStrictEqual(often.told().sort(), ["expected_brief:2026-12-05", "expected_review:2026-12-05"]);
  often.until("05T20:00:00");
  assert.strictEqual(often.told().length, 2, "told once each");
});

test("a runner directory with no record yet does not call today's passed jobs missing", (t) => {
  const env = setup(t, { from: "05T12:00:00" });
  env.until("05T20:00:00");
  assert.deepStrictEqual(env.told(), []);
  env.until("06T09:05:00");
  assert.deepStrictEqual(env.told().sort(), ["expected_brief:2026-12-06", "expected_review:2026-12-06"]);
});

test("a message given to the agent with no reply and no word of why is told once, after the run's time limit", (t) => {
  const cases = {
    "nothing came": [() => {}, 1],
    "the reply was sent": [(env) => (env.made("w-1"), env.sent("w-1")), 0],
    "the turn's end was told": [(env) => (env.made("notice:chat_turn_timeout:w-1", "t"), env.sent("notice:chat_turn_timeout:w-1", "t")), 0],
    "another turn's reply": [(env) => (env.made("w-11"), env.sent("w-11")), 1],
    "the owner stopped it": [(env) => env.trust.stop("w-1"), 0],
    "the runner released it, which it tells": [(env) => env.trust.release("w-1"), 0],
    "it was never given": [(env) => env.expected.undispatched("update:1"), 0],
  };
  for (const [what, [happens, notices]] of Object.entries(cases)) {
    const env = setup(t, { from: "05T12:00:00" });
    env.expected.dispatched("update:1", "w-1");
    happens(env);
    env.run(74 * MINUTE);
    assert.deepStrictEqual(env.told(), [], what);
    env.run(3 * HOUR);
    assert.deepStrictEqual(env.told(), notices ? ["expected_reply:w-1"] : [], what);
    if (notices) assert.match(env.text(), /^Runner notice: MongoDBot has sent neither a reply nor a word of why to the message it gave the agent at 2026-12-05 12:00 \(UTC\)\./);
  }
});

test("a reply waits through a sleep too, and the record of it outlives the runner", (t) => {
  const env = setup(t, { from: "05T12:00:00" });
  env.expected.dispatched("update:1", "w-1");
  env.run(30 * MINUTE);
  env.now += 5 * HOUR;
  env.boot();
  env.expected.tick();
  env.run(74 * MINUTE);
  assert.deepStrictEqual(env.told(), []);
  env.run(2 * MINUTE);
  assert.deepStrictEqual(env.told(), ["expected_reply:w-1"]);
});

// The collections the stand-in Functions below write: enough of the driver for the runner's database proxy.
function outboxOnly() {
  const rows = new Map();
  const collection = {
    find: () => ({ toArray: async () => [] }),
    async updateOne(filter, update) {
      const row = rows.get(filter._id);
      if (!row && update.$setOnInsert) return (rows.set(filter._id, { _id: filter._id, ...update.$setOnInsert }), { matchedCount: 0, modifiedCount: 0, upsertedId: filter._id });
      if (!row) return { matchedCount: 0, modifiedCount: 0, upsertedId: null };
      Object.assign(row, update.$set);
      return { matchedCount: 1, modifiedCount: 1, upsertedId: null };
    },
    async findOneAndUpdate(filter, update) {
      const row = rows.get(filter._id);
      return row ? { ...Object.assign(row, update.$set) } : null;
    },
  };
  return { rows, client: { db: () => ({ collection: () => collection }) } };
}

test("a deleted morning brief is told by the runner, from what its own Functions did on Node 10", { skip: node10Skip() }, async (t) => {
  const outbox = '(context.services.get("mongodb-atlas").db("mongodbot").collection("outbox"))';
  for (const deleted of [true, false]) {
    const env = setup(t);
    const app = tempDir();
    t.after(() => app.remove());
    for (const name of ["functions", "triggers"]) mkdirSync(path.join(app.dir, name));
    const write = (name, body) => writeFunction(path.join(app.dir, "functions"), name, "exports = async function(id) { " + body + " };");
    write("brief", "await " + outbox + '.updateOne({ _id: "notice:brief:2026-12-05" }, { $setOnInsert: { kind: "notice", text: "all quiet", status: "queued" } }, { upsert: true }); return { cause: "sent" };');
    write("advisor", 'return { cause: "no_change", candidateCount: 0 };');
    write("deliver", "const row = await " + outbox + '.findOneAndUpdate({ _id: id }, { $set: { status: "claimed" } }, { returnNewDocument: true }); if (row) await ' + outbox + '.updateOne({ _id: id, status: "claimed" }, { $set: { status: "sent" } }); return null;');
    write("telegramPoll", 'await context.runner.records.dispatching("update:1", { chatId: "1", updateId: 1, workId: "w-1" }); await context.runner.records.dispatching("update:2", { chatId: "1", updateId: 2, workId: "w-2" }); await context.runner.records.undispatch("update:2"); return { cause: "polled" };');
    const store = outboxOnly();
    const runtime = await createRuntime({ client: store.client, node10: NODE10, appDir: app.dir, nodeModules: path.join(app.dir, "none"), values: {}, secrets: {}, trust: env.trust, slot: "stand-in", gateway: { port: 0, projectId: "p" }, logger: { log() {} }, expected: env.expected });
    try {
      env.until("05T06:46:00");
      assert.strictEqual((await runtime.invoke("advisor")).ok, true);
      env.until("05T07:00:00");
      const brief = await runtime.invoke("brief");
      assert.strictEqual(brief.ok, true, JSON.stringify(brief.error));
      if (deleted) store.rows.clear();
      assert.strictEqual((await runtime.invoke("deliver", ["notice:brief:2026-12-05"])).ok, true);
      assert.strictEqual((await runtime.invoke("telegramPoll")).ok, true);
      env.until("05T12:00:00");
      assert.deepStrictEqual(env.told().sort(), deleted ? ["expected_brief:2026-12-05", "expected_reply:w-1"] : ["expected_reply:w-1"]);
    } finally {
      await runtime.stop();
    }
  }
});

// The atlas-app tests' own in-memory collections, under the driver names the runner's proxy calls.
function memoryStore() {
  const { fakeCollection } = createRequire(import.meta.url)("../../../atlas-app/lib/gate/testSupport.js");
  const held = new Map();
  const collection = (name) => {
    if (!held.has(name)) {
      const fake = fakeCollection(name);
      held.set(name, { ...fake, findOneAndUpdate: (filter, update, options) => fake.findOneAndUpdate(filter, update, { returnNewDocument: options?.returnDocument === "after" }) });
    }
    return held.get(name);
  };
  return { collection, client: { db: (db) => ({ collection: (name) => collection(db + "." + name) }) } };
}

test("the shipped brief, poll, reconcile and delivery are seen by the runner as sent: nothing is called missing, and what never went out is", { skip: node10Skip(), timeout: 120000 }, async (t) => {
  const tmp = tempDir();
  t.after(() => tmp.remove());
  const nodeModules = path.join(tmp.dir, "node_modules");
  const assembled = spawnSync(process.execPath, [path.join(APP, "scripts/assembleNodeModules.js"), "--out", nodeModules], { encoding: "utf8" });
  assert.strictEqual(assembled.status, 0, assembled.stderr);
  const answer = (res, result) => (res.writeHead(200, { "Content-Type": "application/json" }), res.end(JSON.stringify({ ok: true, result })));
  let updates = 0;
  let refusing = false;
  const telegram = await startServer((req, res) => {
    if (req.url.endsWith("/getMe")) return answer(res, { id: 99, is_bot: true, first_name: "MongoDBot", username: "mongodbot_test_bot" });
    if (req.url.endsWith("/getUpdates")) return answer(res, updates++ ? [] : [{ update_id: 1000, message: { message_id: 5, date: Math.floor(Date.now() / 1000), from: { id: 4242, is_bot: false, first_name: "Owner" }, chat: { id: 4242, type: "private" }, text: "how is my cluster" } }]);
    if (refusing) return (res.writeHead(400, { "Content-Type": "application/json" }), res.end(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request" })));
    return answer(res, { message_id: 7 });
  });
  const atlas = await startServer((req, res) => (res.writeHead(500), res.end()));
  const playground = await startServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream", "X-Session-ID": "sess-expected" });
    res.write(sse({ chunk_type: "progress", content: "starting", execution_id: "expected-exec-1" }));
    setTimeout(() => res.end(sse({ chunk_type: "done", content: '{"kind":"reply","workId":"unknown","summary":"Quiet.","coverageGaps":[],"claims":[]}' })), 200);
  });
  t.after(() => Promise.all([telegram.close(), atlas.close(), playground.close()]));
  // The Functions read the machine's clock, so the zone is chosen to make it 10:00 for the owner now.
  const started = Date.now();
  const minute = Math.floor(started / 60000) % 1440;
  const gateConfig = { groupId: "g1", clusterName: "c1", utcOffsetMinutes: 600 - minute };
  const date = new Date(started + gateConfig.utcOffsetMinutes * 60000).toISOString().slice(0, 10);

  for (const lost of [false, true]) {
    updates = 0;
    // A brief removed from the database, and a reply that Telegram never takes.
    refusing = lost;
    const env = setup(t, { gateConfig });
    env.now = started - 4 * HOUR;
    env.expected.tick();
    env.now = started;
    env.expected.tick();
    const store = memoryStore();
    const runtime = await createRuntime({
      client: store.client, node10: NODE10, appDir: APP, nodeModules, trust: env.trust, slot: "stand-in", expected: env.expected,
      values: { pollConfig: { chatId: "4242", userId: "4242", leaseSeconds: 330 }, gateConfig, telegramChatId: "4242", invokeConfig: { projectId: "local", workspaceId: "mongodbot", apiVersion: "2026-09-20-preview", idleTimeoutMs: 30000, absoluteTimeoutMs: 60000, maxBytes: 262144 }, agentEngineClientId: "local-stub", agentEngineClientSecret: "local-stub" },
      secrets: { telegramBotToken: "1:token", atlasSignalClientSecret: "s" },
      gateway: { port: 0, upstream: playground.url, projectId: "live-expected" },
      hostsOverride: { "api.telegram.org": { protocol: "http:", hostname: "127.0.0.1", port: telegram.port }, "cloud.mongodb.com": { protocol: "http:", hostname: "127.0.0.1", port: atlas.port } },
      logger: { log() {} },
    });
    const run = async (name, args) => {
      const result = await runtime.invoke(name, args);
      assert.strictEqual(result.ok, true, name + ": " + JSON.stringify(result.error));
      return result.value;
    };
    const outbox = store.collection("mongodbot.outbox");
    try {
      const brief = await run("brief");
      assert.strictEqual(brief.cause, "sent", JSON.stringify(brief));
      if (lost) outbox.docs.length = 0;
      const ended = once(runtime.gateway.events, "run:end", () => true, 30000);
      assert.strictEqual((await run("telegramPoll")).turn, "started");
      await ended;
      await run("reconcile");
      // Reconcile also recovers the queue; what it left untried is delivered as an insert would be.
      for (const row of outbox.docs.filter((found) => found.status === "queued" && !found.nextAttemptAt)) await run("deliver", [{ operationType: "insert", documentKey: { _id: row._id } }]);
      assert.ok(outbox.docs.some((row) => row.kind === "result") && outbox.docs.every((row) => (row.status === "sent") !== lost), JSON.stringify(outbox.docs.map((row) => [row._id, row.status])));
      env.run(4 * HOUR);
      // The review is not run here, so it is the one thing missing when nothing was removed.
      const told = env.told().map((cause) => cause.replace(/^(expected_reply):.*/, "$1")).sort();
      assert.deepStrictEqual(told, lost ? ["expected_brief:" + date, "expected_reply", "expected_review:" + date] : ["expected_review:" + date]);
    } finally {
      await runtime.stop();
    }
  }
});

test("a record that cannot be read or an operation of an unexpected shape stops nothing", (t) => {
  const env = setup(t);
  for (const message of [{ coll: "outbox", method: "updateOne", args: [] }, { coll: "outbox", method: "findOneAndUpdate", args: [null, null] }, { coll: "outbox", method: "updateOne", args: [{ _id: { $oid: "0".repeat(24) } }, { $set: { status: "sent" } }] }]) env.expected.observe(message, null);
  env.expected.returned("brief", null);
  env.expected.returned("gate", { cause: "wake" });
  assert.deepStrictEqual(env.lines, []);
});

test("a damaged record of what is owed is told, and kept aside", (t) => {
  const tmp = tempDir();
  t.after(tmp.remove);
  writeFileSync(path.join(tmp.dir, "expected.json"), "{ half");
  const notices = [];
  createExpected({ dir: tmp.dir, trust: { notice: (cause, text) => notices.push([cause, text]) }, now: () => at("05T06:00:00"), logger: { log() {} } });
  assert.match(notices[0][0], /^expected_damaged:2026-12-05$/);
  assert.match(notices[0][1], /was damaged/);
  assert.strictEqual(readFileSync(path.join(tmp.dir, "expected.json.damaged"), "utf8"), "{ half");
});

test("an unreadable record or valid JSON with a broken shape also tells the owner", (t) => {
  for (const [label, prepare] of [
    ["directory instead of file", (dir) => mkdirSync(path.join(dir, "expected.json"))],
    ["array JSON", (dir) => writeFileSync(path.join(dir, "expected.json"), "[]")],
    ["a reply with no work id", (dir) => writeFileSync(path.join(dir, "expected.json"), JSON.stringify({ at: null, days: {}, replies: { m1: { at: 1, waited: 0 } }, rows: {} }))],
    ["a reply with no waiting time", (dir) => writeFileSync(path.join(dir, "expected.json"), JSON.stringify({ at: null, days: {}, replies: { m1: { workId: "w", at: 1 } }, rows: {} }))],
    ["null days field", (dir) => writeFileSync(path.join(dir, "expected.json"), JSON.stringify({ at: null, days: null, replies: {}, rows: {} }))],
  ]) {
    const tmp = tempDir();
    t.after(tmp.remove);
    prepare(tmp.dir);
    const notices = [];
    createExpected({ dir: tmp.dir, trust: { notice: (cause, text) => notices.push([cause, text]) }, now: () => at("05T06:00:00"), logger: { log() {} } });
    assert.strictEqual(notices.length, 1, label);
    assert.match(notices[0][0], /^expected_damaged:2026-12-05$/, label);
  }
});

test("a folder that cannot take the notice either does not stop the runner", (t) => {
  const tmp = tempDir();
  t.after(tmp.remove);
  let now = at("05T06:00:00");
  const lines = [];
  const trust = { notice: () => { throw Object.assign(new Error("read-only"), { code: "EROFS" }); } };
  const expected = createExpected({ dir: tmp.dir, trust, now: () => now, logger: { log: (...line) => lines.push(line) } });
  mkdirSync(path.join(tmp.dir, "expected.json.tmp"));
  now += MINUTE;
  assert.doesNotThrow(() => expected.tick());
  assert.ok(lines.some(([, fields]) => fields.error === "Error"), "the failed notice is logged");
});
