// The watch after a stop: the real scheduler on a fake clock runs the shipped advisor, brief and sweep Functions
// over one set of in-memory collections.
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

import { createScheduler, loadScheduledTriggers } from "./schedule.mjs";
import { APP, sleep } from "./testSupport.mjs";
import { zonedGateConfig } from "./zones.mjs";

const require = createRequire(import.meta.url);
const gate = require(path.join(APP, "lib/gate/index.js"));
const { fakeCollection } = require(path.join(APP, "lib/gate/testSupport.js"));
const { runReconcile } = require(path.join(APP, "lib/reconcile/reconcileCore.js"));

const GROUP = "32b6e34b3d91647abb20e7b8";
const MB = 1024 * 1024;
const DAY = 86400000;
const at = (iso) => Date.parse(iso);

function world(gateConfig = {}) {
  const w = { now: 0, collections: {}, started: [], events: [], ran: [] };
  w.collection = (name) => (w.collections[name] ??= fakeCollection(name));
  w.docs = (name) => w.collection(name).docs;
  w.config = { groupId: GROUP, clusterName: "cluster1", ...gateConfig };
  const reply = (statusCode, body) => ({ statusCode, headers: {}, body: { text: () => JSON.stringify(body) } });
  const context = {
    // The local runner's records, for a test that gives it some.
    get runner() {
      return w.runner;
    },
    values: {
      get: (name) =>
        ({
          gateConfig: zonedGateConfig(w.config, w.now),
          invokeConfig: { projectId: "p", workspaceId: "w", apiVersion: "v", idleTimeoutMs: 1000, absoluteTimeoutMs: 5000, maxBytes: 65536 },
          agentEngineClientId: "local-stub",
          agentEngineClientSecret: "local-stub",
          atlasSignalClientId: "id",
          atlasSignalClientSecret: "secret",
        })[name],
    },
    services: { get: () => ({ db: () => ({ collection: w.collection }) }) },
    http: {
      post: async () => reply(200, { access_token: "t", expires_in: 3600, token_type: "Bearer" }),
      get: async (request) => {
        if (request.url.includes("/events")) return reply(200, { results: w.events, totalCount: w.events.length });
        if (request.url.includes("/dropIndexSuggestions")) {
          return reply(200, { unusedIndexes: [{ namespace: "forum.posts", name: "body_text", sizeBytes: 841 * MB, accessCount: 0, since: "2026-10-01T00:00:00Z" }], redundantIndexes: [], hiddenIndexes: [] });
        }
        if (request.url.includes("/suggestedIndexes")) return reply(200, { shapes: [], suggestedIndexes: [] });
        return reply(500, {});
      },
    },
  };
  const invoke = {
    createInvokeClient: (deps) => ({
      async startRun(input) {
        w.started.push(input);
        await deps.bindExecution(input.workId, { executionId: "exec-" + w.started.length, sessionId: input.sessionId ?? "s" });
        return { state: "started", executionId: "exec-" + w.started.length, sessionId: input.sessionId ?? "s" };
      },
    }),
  };
  const Clocked = class extends Date {
    constructor(...args) {
      if (args.length === 0) super(w.now);
      else super(...args);
    }
    static now() {
      return w.now;
    }
  };
  w.run = async (name) => {
    const file = path.join(APP, "functions", name + ".js");
    const sandbox = {
      context,
      Date: Clocked,
      require: (id) => (id === "mongodbot-gate" ? gate : id === "mongodbot-invoke" ? invoke : require(id)),
      EJSON: { parse: JSON.parse },
      BSON: { Binary: { fromText: (text) => ({ toBase64: () => Buffer.from(text).toString("base64") }) } },
    };
    vm.runInNewContext(readFileSync(file, "utf8"), sandbox, { filename: file });
    const value = await sandbox.exports();
    w.ran.push(name);
    return { ok: true, value };
  };
  // One life of the runner: it starts at `iso`, catches up, and is stopped by the caller.
  w.start = async (iso) => {
    w.now = at(iso);
    const timers = [];
    const clock = { now: () => w.now, setTimeout: (fn, ms) => (timers.push({ fn, ms }), timers.length), clearTimeout: () => {} };
    const triggers = loadScheduledTriggers(APP + "/triggers").filter((t) => ["advisor", "brief", "sweep"].includes(t.name));
    const scheduler = createScheduler({ triggers, run: w.run, clock });
    const failures = [];
    scheduler.events.on("end", (end) => end.ok || failures.push(end));
    await scheduler.start();
    assert.deepStrictEqual(failures, []);
    return {
      scheduler,
      async wake(nextIso) {
        w.now = at(nextIso);
        timers.shift().fn();
        for (let i = 0; i < 20; i++) await sleep(0);
        assert.deepStrictEqual(failures, []);
      },
      stop: () => scheduler.stop(),
    };
  };
  w.notices = (prefix) => w.docs("outbox").filter((d) => d._id.startsWith("notice:" + prefix));
  w.work = (id) => w.docs("work").filter((d) => d._id === id);
  return w;
}

test("stopped at 06:40 and started at 07:30: the daily review and the brief run once, the review first, and not again that day", async () => {
  const w = world();
  (await w.start("2026-12-08T06:39:00Z")).stop();
  assert.deepStrictEqual(w.notices("brief:"), [], "nothing is due before 06:45");
  assert.strictEqual(w.docs("advisorTicks").length, 0);
  w.ran.length = 0;

  const life = await w.start("2026-12-08T07:30:00Z");
  assert.deepStrictEqual(w.ran, ["sweep", "advisor", "brief"]);
  assert.strictEqual(w.docs("advisorTicks").length, 1);
  assert.deepStrictEqual(w.notices("brief:").map((d) => d._id), ["notice:brief:2026-12-08"]);
  assert.strictEqual(w.work("work-advisor-2026-12-08").length, 1);
  assert.strictEqual(w.work("work-advisor-2026-12-08")[0].status, "invoked");
  assert.doesNotMatch(w.work("work-advisor-2026-12-08")[0].alertLine, /^Late/, "under an hour, as the first firing of a half-hour zone is");
  assert.deepStrictEqual(w.notices("down:"), [], "fifty minutes is no long gap");
  for (const iso of ["2026-12-08T07:45:00Z", "2026-12-08T08:00:00Z", "2026-12-08T08:45:00Z"]) await life.wake(iso);
  life.stop();
  assert.strictEqual(w.docs("advisorTicks").length, 1);
  assert.strictEqual(w.docs("briefTicks").length, 1);
});

test("a daily review an hour or more late says so above its result, and so does the brief", async () => {
  const w = world();
  (await w.start("2026-12-08T06:40:00Z")).stop();
  (await w.start("2026-12-08T09:00:00Z")).stop();
  assert.match(w.work("work-advisor-2026-12-08")[0].alertLine, /^Late daily review \(due 06:45\)\. /);
  assert.match(w.notices("brief:")[0].text, /^Morning brief, late \(due 07:00\), cluster1:/);
});

test("a three day gap sends one summary and today's two jobs once, and a second restart sends nothing", async () => {
  const w = world();
  (await w.start("2026-12-05T10:00:00Z")).stop();
  const before = w.notices("").length;
  const briefs = w.notices("brief:").length;
  w.events = [{ id: "ev-1", created: "2026-12-06T12:00:00Z", eventTypeName: "CLUSTER_DELETED", clusterName: "cluster1" }];

  (await w.start("2026-12-08T10:00:00Z")).stop();
  const down = w.notices("down:");
  assert.deepStrictEqual(down.map((d) => d._id), ["notice:down:2026-12-05T10:00:00.000Z"]);
  assert.match(down[0].text, /^Down from 2026-12-05 10:00 UTC to 2026-12-08 10:00 UTC; 1 finding while down\./);
  assert.deepStrictEqual(w.notices("brief:").map((d) => d._id).slice(briefs), ["notice:brief:2026-12-08"], "no brief for the missed days");
  assert.match(w.notices("brief:2026-12-08")[0].text, /^Morning brief, late \(due 07:00\), cluster1:/);
  assert.ok(w.notices("").length - before <= 3, "no message storm: " + w.notices("").map((d) => d._id).join(" "));
  const diagnosis = w.started.filter((run) => run.payload.findings?.some((f) => f.detector === "events"));
  assert.strictEqual(diagnosis.length, 1);
  assert.strictEqual(diagnosis[0].payload.findings[0].severity, "critical", "the most severe is first in the budgeted run");

  const notices = w.notices("").length;
  const runs = w.started.length;
  (await w.start("2026-12-08T10:05:00Z")).stop();
  assert.strictEqual(w.notices("").length, notices);
  assert.strictEqual(w.started.length, runs);
});

test("a clock gap in a running runner catches up the same way", async () => {
  const w = world();
  const life = await w.start("2026-12-08T06:39:00Z");
  w.ran.length = 0;
  await life.wake("2026-12-08T07:31:00Z");
  life.stop();
  assert.deepStrictEqual(w.ran, ["sweep", "advisor", "brief"]);
  assert.strictEqual(w.notices("brief:").length, 1);
});

test("a daily job caught up after that day's quiet hours began is skipped and named, once", async () => {
  const w = world();
  (await w.start("2026-12-08T22:30:00Z")).stop();
  (await w.start("2026-12-08T22:50:00Z")).stop();
  assert.deepStrictEqual(w.notices("daily_skipped:").map((d) => d._id).sort(), ["notice:daily_skipped:advisor:2026-12-08", "notice:daily_skipped:brief:2026-12-08"]);
  assert.match(w.notices("daily_skipped:brief")[0].text, /morning brief of 2026-12-08/);
  assert.deepStrictEqual(w.notices("brief:"), []);
  assert.strictEqual(w.docs("advisorTicks").length, 0);
});

test("daylight saving: one review and one brief on the day the clock jumps forward and on the day it repeats an hour", async () => {
  // America/New_York is not written out in the Functions: the runner passes the offset in force. 2027-03-14 jumps from 02:00 to 03:00,
  // 2027-11-07 repeats 01:00 to 02:00. Asia/Jerusalem is written out: 2027-03-26 jumps forward.
  for (const [timeZone, date, stopped, started, label] of [
    ["America/New_York", "2027-03-14", "2027-03-14T05:00:00Z", "2027-03-14T11:00:00Z", /^Morning brief, cluster1:/],
    ["America/New_York", "2027-11-07", "2027-11-07T04:30:00Z", "2027-11-07T13:00:00Z", /^Morning brief, late \(due 07:00\), cluster1:/],
    ["Asia/Jerusalem", "2027-03-26", "2027-03-25T22:30:00Z", "2027-03-26T04:00:00Z", /^Morning brief, cluster1:/],
  ]) {
    const w = world({ timeZone });
    (await w.start(stopped)).stop();
    const life = await w.start(started);
    assert.strictEqual(w.notices("brief:" + date).length, 1, timeZone + " " + date + ": sent at the start, which is 07:00 local or later");
    for (let hour = 1; hour <= 20; hour++) await life.wake(new Date(at(started) + hour * 3600000).toISOString());
    life.stop();
    assert.deepStrictEqual(w.notices("brief:" + date).length, 1, timeZone + " " + date);
    assert.match(w.notices("brief:" + date)[0].text, label, timeZone + " " + date);
    assert.strictEqual(w.docs("advisorTicks").filter((t) => t.at >= new Date(at(stopped)) && t.at < new Date(at(started) + DAY / 2)).length, 1, timeZone + " " + date);
  }
});

test("a job that failed before it made its work item is tried again; one that made it is not", async () => {
  const w = world();
  const collection = w.collection;
  let broken = true;
  w.collection("findings").find = ((find) => (filter) => {
    if (broken) throw new Error("store unreachable");
    return find(filter);
  })(collection("findings").find);
  w.now = at("2026-12-08T07:30:00Z");
  await assert.rejects(() => w.run("brief"), /store unreachable/);
  broken = false;
  w.now = at("2026-12-08T08:00:00Z");
  assert.strictEqual((await w.run("brief")).value.cause, "sent");
  assert.strictEqual((await w.run("brief")).value.skipped, "already_ran");

  const other = world();
  other.collection("work").docs.push({ _id: "work-advisor-2026-12-08", kind: "findings_delta", status: "pending" });
  other.now = at("2026-12-08T07:30:00Z");
  assert.strictEqual((await other.run("advisor")).value.skipped, "already_ran");
  assert.strictEqual(other.started.length, 0);
});

test("daylight saving: a runner that stays up over the change sends each brief at 07:00 local", async () => {
  const w = world({ timeZone: "America/New_York" });
  const life = await w.start("2027-03-13T11:00:00Z");
  for (let quarter = 1; quarter <= 4 * 26; quarter++) await life.wake(new Date(at("2027-03-13T11:00:00Z") + quarter * 900000).toISOString());
  life.stop();
  // 07:00 is 12:00 UTC before the clock jumps forward and 11:00 UTC after it.
  assert.deepStrictEqual(
    ["2027-03-13", "2027-03-14"].map((date) => w.notices("brief:" + date).map((notice) => notice.createdAt.toISOString())),
    [["2027-03-13T12:00:00.000Z"], ["2027-03-14T11:00:00.000Z"]]
  );
});

const runnerRecords = (alive) => ({ records: { charge: async () => true, claimOf: async () => null, claim: async () => true, stopReason: async () => null, lastAlive: async () => alive() } });

test("the down summary counts from the runner's last heartbeat, not from its last check", async () => {
  const w = world();
  let alive = null;
  w.runner = runnerRecords(() => alive);
  (await w.start("2026-12-08T06:02:00Z")).stop();
  alive = at("2026-12-08T06:31:00Z");
  (await w.start("2026-12-08T07:05:00Z")).stop();
  assert.deepStrictEqual(w.notices("down:"), [], "34 minutes down is no long gap, whenever the last check was");
  alive = at("2026-12-08T07:30:00Z");
  (await w.start("2026-12-08T10:00:00Z")).stop();
  assert.deepStrictEqual(w.notices("down:").map((d) => d.text.split(";")[0]), ["Down from 2026-12-08 07:30 UTC to 2026-12-08 10:00 UTC"]);
});

test("a daily review whose run ends cancelled or failed releases its day: the next check runs it again, three times at most", async () => {
  const w = world();
  const collections = { work: w.collection("work"), outbox: w.collection("outbox"), gateState: w.collection("gateState"), telegram: w.collection("telegram") };
  const emitNotice = async (notice) => collections.outbox.updateOne({ _id: "notice:" + notice.cause }, { $setOnInsert: { kind: "notice", cause: notice.cause, text: notice.text } }, { upsert: true });
  const review = async (iso) => ((w.now = at(iso)), (await w.run("advisor")).value);
  const ends = async (status) => {
    const row = w.docs("work").filter((d) => d.kind === "findings_delta" && d.status === "invoked").at(-1);
    await runReconcile({ config: {}, collections, now: () => w.now, emitNotice, readExecution: async (id) => ({ ok: true, body: { execution: { execution_id: id, status, session_id: row.sessionId } } }) });
    return w.notices("execution_failed:" + row._id)[0].text;
  };
  await review("2026-12-08T07:45:00Z");
  assert.match(await ends("cancelled"), /was cancelled before it finished, so no finding was produced\. The daily review runs again at a later check today, before quiet hours\./);
  await review("2026-12-08T08:45:00Z");
  await ends("error");
  await review("2026-12-08T09:45:00Z");
  assert.match(await ends("cancelled"), /It will not run again today/);
  assert.strictEqual((await review("2026-12-08T10:45:00Z")).skipped, "already_ran");
  assert.deepStrictEqual(w.started.map((run) => run.workId), ["work-advisor-2026-12-08", "work-advisor-2026-12-08-2", "work-advisor-2026-12-08-3"]);
  assert.deepStrictEqual(w.started.map((run) => run.payload.findings.length), [1, 1, 1], "the findings the lost run was to explain are told again");

  const late = world();
  const lateReview = async (iso) => ((late.now = at(iso)), (await late.run("advisor")).value);
  await lateReview("2026-12-08T21:45:00Z");
  late.docs("work")[0].status = "failed";
  late.docs("work")[0].failure = { reason: "execution_cancelled" };
  assert.strictEqual((await lateReview("2026-12-08T22:45:00Z")).skipped, "already_ran", "not again once quiet hours began");
  assert.deepStrictEqual(late.notices("daily_skipped:"), []);
});
