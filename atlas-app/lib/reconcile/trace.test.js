"use strict";

const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const gateLib = require("../gate/index");
const pollLib = require("../poll/index");
const reconcileLib = require("./index");
const deliverLib = require("../deliver/index");
const { fakeCollection, noticeEmitter, clone } = require("./testSupport");

const T0 = Date.parse("2026-11-21T12:00:00Z");
const MINUTE = 60 * 1000;
const OWNER = 100000001;

function alert(id) {
  return { id, status: "OPEN", clusterName: "cluster1", eventTypeName: "OUTSIDE_METRIC_THRESHOLD" };
}

function world() {
  const clock = { t: T0 };
  const collections = {
    gateState: fakeCollection("gateState"),
    ticks: fakeCollection("ticks"),
    work: fakeCollection("work"),
    telegram: fakeCollection("telegram"),
    outbox: fakeCollection("outbox"),
  };
  const sent = [];
  const emitNotice = noticeEmitter(collections.outbox, () => clock.t);
  const executions = {};
  const open = [];
  const deps = {
    clock,
    collections,
    sent,
    executions,
    open,
    emitNotice,
    runDeliver: () =>
      deliverLib.recoverOutbox({
        config: { chatId: String(OWNER), groupId: "g1", clusterName: "cluster1" },
        collections: { outbox: collections.outbox, work: collections.work, telegram: collections.telegram },
        now: () => clock.t,
        holderId: "h-deliver",
        isQuiet: gateLib.isQuiet,
        telegramApi: {
          async sendMessage(params) {
            sent.push(params.text);
            return { ok: true, message: { message_id: sent.length } };
          },
        },
        reader: { listAlerts: async (p) => ({ ok: true, body: { results: p.pageNum === 1 ? open : [] } }) },
        emitNotice,
      }),
    runReconcile: () =>
      reconcileLib.runReconcile({
        collections,
        now: () => clock.t,
        emitNotice,
        readExecution: async (id) => (executions[id] ? { ok: true, body: executions[id] } : { ok: false, kind: "not_found", status: 404 }),
      }),
  };
  return deps;
}

test("trace: gate wake, agent finding, reconcile, deliver: the real gate's work row is read, bound, queued and sent once", async () => {
  const w = world();
  const gateDeps = (alerts) => ({
    config: { groupId: "g1", clusterName: "cluster1" },
    reader: { listAlerts: async (p) => ({ ok: true, body: { results: p.pageNum === 1 ? alerts : [] } }) },
    collections: { gateState: w.collections.gateState, ticks: w.collections.ticks, work: w.collections.work },
    now: () => w.clock.t,
    sha256Hex: (text) => crypto.createHash("sha256").update(text).digest("hex"),
    startRun: async (input) => ({ state: "started", executionId: "exec-t1", sessionId: input.sessionId }),
    emitNotice: w.emitNotice,
  });
  w.open.push(alert("al1"));
  assert.strictEqual((await gateLib.runGate(gateDeps([alert("al1")]))).cause, "baseline");
  w.clock.t += 5 * MINUTE;
  w.open.push(alert("al2"));
  const wake = await gateLib.runGate(gateDeps([alert("al1"), alert("al2")]));
  assert.strictEqual(wake.cause, "wake");
  const workId = wake.workId;
  assert.strictEqual(w.collections.work.docs[0].status, "invoked");

  w.clock.t += MINUTE;
  assert.strictEqual((await w.runReconcile()).waiting, 0, "no execution is readable yet: nothing is delivered");
  assert.strictEqual(w.collections.outbox.docs.length, 0);

  w.executions["exec-t1"] = {
    success: true,
    execution: {
      execution_id: "exec-t1",
      status: "completed",
      session_id: w.collections.work.docs[0].sessionId,
      result: { kind: "finding", workId: "unknown", summary: "Scans rose.", coverageGaps: [], claims: [{ text: "Scans rose 4x", label: "MEASURED", evidenceIds: ["E1"] }] },
    },
  };
  w.clock.t += MINUTE;
  const reconciled = await w.runReconcile();
  assert.strictEqual(reconciled.succeeded, 1);
  assert.strictEqual(w.collections.outbox.docs.length, 1);
  assert.strictEqual(w.collections.outbox.docs[0]._id, workId);
  assert.deepStrictEqual(w.collections.outbox.docs[0].alertIds, ["al2"]);
  const delivered = await w.runDeliver();
  assert.strictEqual(delivered.outcomes.sent, 1);
  assert.strictEqual(w.sent.length, 1);
  assert.match(w.sent[0], /Scans rose 4x/);
  w.clock.t += MINUTE;
  await w.runReconcile();
  await w.runDeliver();
  assert.strictEqual(w.sent.length, 1);
});

test("trace: the owner's message, poll dispatch, agent reply quoting him, reconcile, deliver, then the poll releases the turn", async () => {
  const w = world();
  const update = {
    update_id: 700,
    message: { message_id: 7, from: { id: OWNER, is_bot: false, first_name: "Dana" }, chat: { id: OWNER, type: "private" }, date: 1732147200, text: "please do not drop the logs collection. Is it safe?" },
  };
  let delivered = false;
  const pollDeps = () => ({
    config: { chatId: OWNER, userId: OWNER },
    collections: { telegram: w.collections.telegram, work: w.collections.work },
    now: () => w.clock.t,
    holderId: "h-poll-" + w.clock.t,
    telegramApi: {
      async getUpdates() {
        const updates = delivered ? [] : [update];
        delivered = true;
        return { ok: true, updates };
      },
    },
    startRun: async (input) => ({ state: "started", executionId: "exec-c1", sessionId: "sess-c1" }),
    emitNotice: w.emitNotice,
  });
  const first = await pollLib.runPoll(pollDeps());
  assert.strictEqual(first.turn, "started");
  const workRow = w.collections.work.docs[0];
  assert.strictEqual(workRow.kind, "chat");
  assert.strictEqual(workRow.status, "invoked");
  assert.strictEqual(workRow.executionId, "exec-c1");

  w.executions["exec-c1"] = {
    success: true,
    execution: {
      execution_id: "exec-c1",
      status: "completed",
      session_id: "sess-c1",
      result: JSON.stringify({
        kind: "reply",
        workId: workRow._id,
        summary: "Dropping a collection is a write, which MongoDBot never does.",
        coverageGaps: [],
        claims: [{ text: "drop the logs collection", label: "OPERATOR-PROVIDED", evidenceIds: [] }],
      }),
    },
  };
  w.clock.t += MINUTE;
  assert.strictEqual((await w.runReconcile()).succeeded, 1);
  await w.runDeliver();
  assert.strictEqual(w.sent.length, 1);
  assert.match(w.sent[0], /You wrote: "please do not drop the logs collection\. Is it safe\?"/);
  assert.doesNotMatch(w.sent[0], /"drop the logs collection"/);

  w.clock.t += MINUTE;
  const second = await pollLib.runPoll(pollDeps());
  const chat = w.collections.telegram.docs.find((d) => d._id === "chat:" + OWNER);
  assert.strictEqual(chat.activeWorkId, null, "the turn is released");
  assert.strictEqual(chat.sessionId, "sess-c1");
  assert.ok(second.cause === "polled");
});

test("trace: a chat turn that timed out is told once by the poll; the late result is kept and never sent", async () => {
  const w = world();
  const update = {
    update_id: 800,
    message: { message_id: 9, from: { id: OWNER, is_bot: false, first_name: "Dana" }, chat: { id: OWNER, type: "private" }, date: 1732147200, text: "How is the cluster?" },
  };
  let delivered = false;
  const pollDeps = () => ({
    config: { chatId: OWNER, userId: OWNER },
    collections: { telegram: w.collections.telegram, work: w.collections.work },
    now: () => w.clock.t,
    holderId: "h-poll-" + w.clock.t,
    telegramApi: {
      async getUpdates() {
        const updates = delivered ? [] : [update];
        delivered = true;
        return { ok: true, updates };
      },
    },
    startRun: async () => ({ state: "started", executionId: "exec-c2", sessionId: "sess-c2" }),
    emitNotice: w.emitNotice,
  });
  await pollLib.runPoll(pollDeps());
  w.clock.t += 16 * MINUTE;
  await pollLib.runPoll(pollDeps());
  assert.strictEqual(w.collections.work.docs[0].status, "uncertain");
  assert.strictEqual(w.collections.work.docs[0].retireSession, true);
  const chat = w.collections.telegram.docs.find((d) => d._id === "chat:" + OWNER);
  assert.strictEqual(chat.sessionId, null, "the retired session is not reused");

  w.executions["exec-c2"] = {
    execution: { execution_id: "exec-c2", status: "completed", session_id: "sess-c2", result: { kind: "reply", workId: "unknown", summary: "Fine.", coverageGaps: [], claims: [] } },
  };
  w.clock.t += MINUTE;
  assert.strictEqual((await w.runReconcile()).late, 1);
  await w.runDeliver();
  assert.deepStrictEqual(w.sent.map((t) => t.slice(0, 40)), [w.sent[0].slice(0, 40)], "only the poll's timeout notice was sent");
  assert.match(w.sent[0], /got no answer within 15 minutes/);
  assert.strictEqual(w.collections.work.docs[0].lateResult.resultKind, "reply");
  assert.strictEqual(w.collections.outbox.docs.filter((d) => d.kind === "result").length, 0);
});
