"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { runReconcile } = require("./reconcileCore");
const { runPoll } = require("../poll/index");
const { fakeCollection, noticeEmitter, clone } = require("./testSupport");

const T0 = Date.parse("2026-11-21T12:00:00Z");
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const OWNER = 100000001;
const LINE = "Alert: OUTSIDE_METRIC_THRESHOLD on cluster1, opened 2026-11-21 11:00 UTC+2";

function alertRow(over) {
  return Object.assign(
    {
      _id: "work-a1",
      kind: "alert_delta",
      status: "invoked",
      userId: "owner",
      sessionId: "session-a1",
      executionId: "exec-a1",
      candidateIds: ["al1"],
      alertIds: ["al1"],
      alertLine: LINE,
      createdAt: new Date(T0 - 10 * MINUTE),
      invokedAt: new Date(T0 - 9 * MINUTE),
    },
    over
  );
}

function chatRow(over) {
  return Object.assign(
    {
      _id: "work-chat-100000001:5:7",
      kind: "chat",
      status: "invoked",
      userId: "owner",
      sessionId: "sess-c1",
      executionId: "exec-c1",
      createdAt: new Date(T0 - 3 * MINUTE),
      invokedAt: new Date(T0 - 2 * MINUTE),
    },
    over
  );
}

function finding(over) {
  return Object.assign(
    {
      kind: "finding",
      workId: "unknown",
      summary: "Scans rose.",
      coverageGaps: [],
      claims: [{ text: "Scans rose 4x", label: "MEASURED", evidenceIds: ["E0123456789ab"] }],
    },
    over
  );
}

function reply(over) {
  return Object.assign({ kind: "reply", workId: "unknown", summary: "Yes.", coverageGaps: [], claims: [] }, over);
}

function execution(over) {
  return { ok: true, body: { success: true, execution: Object.assign({ execution_id: "exec-a1", status: "completed", session_id: "session-a1" }, over) } };
}

function harness(options) {
  const opts = options || {};
  const clock = { t: T0 };
  const collections = { work: fakeCollection("work"), outbox: fakeCollection("outbox"), gateState: fakeCollection("gateState"), telegram: fakeCollection("telegram") };
  (opts.rows || []).forEach((row) => collections.work.docs.push(clone(row)));
  const reads = [];
  const answers = Object.assign({}, opts.answers);
  const emitNotice = noticeEmitter(collections.outbox, () => clock.t);
  const deps = {
    config: opts.config,
    collections,
    now: () => clock.t,
    emitNotice,
    readExecution: async (executionId) => {
      reads.push(executionId);
      if (opts.onRead) await opts.onRead(executionId, collections);
      const answer = answers[executionId];
      return typeof answer === "function" ? answer() : answer || { ok: false, kind: "not_found", status: 404 };
    },
  };
  return {
    clock,
    collections,
    reads,
    answers,
    emitNotice,
    deps,
    run: () => runReconcile(deps),
    work: (id) => collections.work.docs.find((doc) => doc._id === id),
    outbox: () => collections.outbox.docs,
  };
}

test("polling: only execution ids stored on a work row are read", async () => {
  const h = harness({
    rows: [
      alertRow(),
      alertRow({ _id: "work-a2", executionId: undefined }),
      alertRow({ _id: "work-a3", status: "succeeded", executionId: "exec-done" }),
      alertRow({ _id: "work-a4", status: "failed", executionId: undefined }),
      alertRow({ _id: "work-a5", status: "pending", executionId: undefined }),
    ],
    answers: { "exec-a1": execution({ status: "running" }) },
  });
  const summary = await h.run();
  assert.deepStrictEqual(h.reads, ["exec-a1"]);
  assert.strictEqual(summary.polled, 1);
  assert.strictEqual(h.work("work-a1").status, "invoked");
  assert.strictEqual(h.outbox().length, 0);
});

test("polling: pending, running and resuming wait; suspended and missing never become a finding, a notice or a new invoke", async () => {
  for (const status of ["pending", "running", "resuming", "suspended"]) {
    const h = harness({ rows: [alertRow()], answers: { "exec-a1": execution({ status, result: finding() }) } });
    await h.run();
    assert.strictEqual(h.work("work-a1").status, "invoked", status);
    assert.strictEqual(h.outbox().length, 0, status);
    assert.strictEqual(h.emitNotice.calls.length, 0, status);
    assert.strictEqual(h.work("work-a1").reconcileDone, undefined, status);
  }
  const missing = harness({ rows: [alertRow()] });
  await missing.run();
  assert.strictEqual(missing.work("work-a1").status, "invoked");
  assert.strictEqual(missing.work("work-a1").lastRead.kind, "not_found");
  assert.strictEqual(missing.outbox().length, 0);
  const unknownStatus = harness({ rows: [alertRow()], answers: { "exec-a1": execution({ status: "exploded" }) } });
  await unknownStatus.run();
  assert.strictEqual(unknownStatus.work("work-a1").lastRead.kind, "unknown_status");
  assert.strictEqual(unknownStatus.outbox().length, 0);
});

test("polling: a transient read failure keeps the row open and the next tick reads it again", async () => {
  const h = harness({ rows: [alertRow()], answers: { "exec-a1": { ok: false, kind: "transient", reason: "http_status", status: 503 } } });
  const first = await h.run();
  assert.strictEqual(first.readFailures, 1);
  assert.strictEqual(h.work("work-a1").status, "invoked");
  assert.strictEqual(h.work("work-a1").lastRead.kind, "transient");
  h.answers["exec-a1"] = execution({ result: finding() });
  h.clock.t += MINUTE;
  await h.run();
  assert.deepStrictEqual(h.reads, ["exec-a1", "exec-a1"]);
  assert.strictEqual(h.work("work-a1").status, "succeeded");
});

test("polling: error and cancelled become failed with exactly one notice, and a second tick adds nothing", async () => {
  for (const status of ["error", "cancelled"]) {
    const h = harness({ rows: [alertRow()], answers: { "exec-a1": execution({ status, error: "boom" }) } });
    await h.run();
    const row = h.work("work-a1");
    assert.strictEqual(row.status, "failed", status);
    assert.strictEqual(row.failure.reason, "execution_" + status);
    assert.ok(row.reconcileDone instanceof Date);
    assert.strictEqual(h.outbox().length, 1);
    assert.strictEqual(h.outbox()[0]._id, "notice:execution_failed:work-a1");
    const text = h.outbox()[0].text;
    assert.ok(text.startsWith(LINE + "\n\nMongoDBot's diagnosis run "), text);
    assert.match(text, status === "error" ? /ended with an error, so no finding was produced\. It will not retry\. Look at the alert in Atlas\./ : /was cancelled before it finished, so no finding was produced\./);
    assert.doesNotMatch(text, /boom|work-a1|al1|status|execution_/);
    h.clock.t += MINUTE;
    await h.run();
    assert.strictEqual(h.outbox().length, 1);
    assert.strictEqual(h.reads.length, 1, "a finished row is not polled again");
  }
});

test("polling: an execution unresolved after 24 hours becomes uncertain with one notice and is not read again", async () => {
  const h = harness({ rows: [alertRow({ invokedAt: new Date(T0 - 24 * HOUR - MINUTE) })], answers: { "exec-a1": execution({ status: "running" }) } });
  await h.run();
  const row = h.work("work-a1");
  assert.strictEqual(row.status, "uncertain");
  assert.strictEqual(row.reconcileOutcome, "horizon");
  assert.deepStrictEqual(h.reads, []);
  assert.strictEqual(h.outbox().length, 1);
  assert.strictEqual(h.outbox()[0]._id, "notice:execution_unresolved:work-a1");
  assert.strictEqual(h.outbox()[0].text, LINE + "\n\nMongoDBot never received a result within 24 hours. It will not wait longer, and nothing will be sent. Look at the alert in Atlas.");
  h.clock.t += MINUTE;
  await h.run();
  assert.strictEqual(h.outbox().length, 1);
  assert.deepStrictEqual(h.reads, []);
  const justUnder = harness({ rows: [alertRow({ invokedAt: new Date(T0 - 24 * HOUR + MINUTE) })], answers: { "exec-a1": execution({ status: "running" }) } });
  await justUnder.run();
  assert.strictEqual(justUnder.work("work-a1").status, "invoked");
  assert.deepStrictEqual(justUnder.reads, ["exec-a1"]);
});

test("polling: a chat row past the horizon becomes uncertain, retires its session and carries its own notice", async () => {
  const h = harness({ rows: [chatRow({ invokedAt: new Date(T0 - 25 * HOUR) })] });
  await h.run();
  const row = h.work("work-chat-100000001:5:7");
  assert.strictEqual(row.status, "uncertain");
  assert.strictEqual(row.replyAllowed, false);
  assert.strictEqual(row.retireSession, true);
  assert.match(row.notice.cause, /^chat_turn_unresolved:/);
});

test("polling: a row past the horizon that the poll already closed gets no second notice", async () => {
  const h = harness({
    rows: [chatRow({ status: "uncertain", replyAllowed: false, retireSession: true, notice: { cause: "chat_turn_timeout:x", text: "t" }, invokedAt: new Date(T0 - 25 * HOUR) })],
  });
  await h.run();
  assert.strictEqual(h.outbox().length, 0);
  assert.strictEqual(h.work("work-chat-100000001:5:7").status, "uncertain");
  assert.strictEqual(h.work("work-chat-100000001:5:7").reconcileOutcome, "horizon");
});

test("outbox: a valid finding queues exactly one outbox document keyed by the work id and stamps the row's work id", async () => {
  const h = harness({ rows: [alertRow({ payload: { clusterName: "cluster1" } })], answers: { "exec-a1": execution({ result: finding() }) } });
  const summary = await h.run();
  assert.strictEqual(summary.succeeded, 1);
  assert.strictEqual(h.outbox().length, 1);
  const doc = h.outbox()[0];
  assert.strictEqual(doc._id, "work-a1");
  assert.strictEqual(doc.kind, "result");
  assert.strictEqual(doc.workId, "work-a1");
  assert.strictEqual(doc.workKind, "alert_delta");
  assert.strictEqual(doc.resultKind, "finding");
  assert.strictEqual(doc.unsolicited, true);
  assert.strictEqual(doc.status, "queued");
  assert.deepStrictEqual(doc.alertIds, ["al1"]);
  assert.strictEqual(doc.result.workId, "work-a1");
  assert.strictEqual(doc.result.summary, "Scans rose.");
  assert.strictEqual(doc.observedAt.getTime(), T0 - 9 * MINUTE);
  assert.strictEqual(doc.alertLine, LINE);
  const row = h.work("work-a1");
  assert.strictEqual(row.status, "succeeded");
  assert.strictEqual(row.result.workId, "work-a1");
  assert.ok(row.outboxQueuedAt instanceof Date);
  h.clock.t += MINUTE;
  await h.run();
  assert.strictEqual(h.outbox().length, 1);
});

test("outbox: the result may be an object, a JSON string, or sit beside the wrapped execution", async () => {
  const asString = harness({ rows: [alertRow()], answers: { "exec-a1": execution({ result: JSON.stringify(finding()) }) } });
  await asString.run();
  assert.strictEqual(asString.work("work-a1").status, "succeeded");
  const flat = harness({
    rows: [alertRow()],
    answers: { "exec-a1": { ok: true, body: { execution_id: "exec-a1", status: "completed", session_id: "session-a1", result: finding() } } },
  });
  await flat.run();
  assert.strictEqual(flat.work("work-a1").status, "succeeded");
  const beside = harness({
    rows: [alertRow()],
    answers: { "exec-a1": { ok: true, body: { execution: { execution_id: "exec-a1", status: "completed", session_id: "session-a1" }, result: finding() } } },
  });
  await beside.run();
  assert.strictEqual(beside.work("work-a1").status, "succeeded");
});

test("outbox: two overlapping reconcile runs queue one document and move the row to succeeded once", async () => {
  const h = harness({ rows: [alertRow()], answers: { "exec-a1": execution({ result: finding() }) } });
  const results = await Promise.all([h.run(), h.run()]);
  assert.strictEqual(h.outbox().length, 1);
  assert.strictEqual(results[0].succeeded + results[1].succeeded, 1);
});

test("outbox: a crash after the row succeeded and before the outbox insert is repaired on the next tick, once", async () => {
  const h = harness({ rows: [alertRow()], answers: { "exec-a1": execution({ result: finding() }) } });
  let failures = 1;
  h.collections.outbox.failWhen = (op) => {
    if (op === "updateOne" && failures > 0) {
      failures -= 1;
      return true;
    }
    return false;
  };
  const first = await h.run();
  assert.strictEqual(first.errors.length, 1);
  assert.strictEqual(h.work("work-a1").status, "succeeded");
  assert.strictEqual(h.outbox().length, 0);
  h.clock.t += MINUTE;
  const second = await h.run();
  assert.strictEqual(second.requeued, 1);
  assert.strictEqual(h.outbox().length, 1);
  assert.deepStrictEqual(h.reads, ["exec-a1"], "the repair needs no second read");
  h.clock.t += MINUTE;
  assert.strictEqual((await h.run()).requeued, 0);
  assert.strictEqual(h.outbox().length, 1);
});

test("outbox: a valid reply on a chat row is queued as requested, not unsolicited, and an unavailable result is terminal and actionable", async () => {
  const h = harness({ rows: [chatRow()], answers: { "exec-c1": execution({ execution_id: "exec-c1", session_id: "sess-c1", result: reply({ workId: "work-chat-100000001:5:7" }) }) } });
  await h.run();
  const doc = h.outbox()[0];
  assert.strictEqual(doc._id, "work-chat-100000001:5:7");
  assert.strictEqual(doc.unsolicited, false);
  assert.strictEqual(doc.resultKind, "reply");
  assert.strictEqual(h.work("work-chat-100000001:5:7").status, "succeeded");

  const unavailable = harness({
    rows: [alertRow()],
    answers: { "exec-a1": execution({ result: { kind: "unavailable", workId: "work-a1", summary: "No access.", claims: [], coverageGaps: ["metrics"] } }) },
  });
  await unavailable.run();
  assert.strictEqual(unavailable.outbox()[0].resultKind, "unavailable");
  assert.strictEqual(unavailable.work("work-a1").status, "succeeded");
  assert.strictEqual(unavailable.work("work-a1").resultKind, "unavailable");
});

test("outbox: a gate row the gate marked uncertain still delivers a result that arrives", async () => {
  const h = harness({ rows: [alertRow({ status: "uncertain", uncertainReason: "absolute_timeout" })], answers: { "exec-a1": execution({ result: finding() }) } });
  await h.run();
  assert.strictEqual(h.work("work-a1").status, "succeeded");
  assert.strictEqual(h.outbox().length, 1);
});

function rejected(h, id, reason) {
  const row = h.work(id);
  assert.strictEqual(row.status, "failed", reason);
  assert.strictEqual(row.rejected.reason, reason);
  assert.ok(row.reconcileDone instanceof Date);
  assert.ok(row.notice && row.notice.cause);
  assert.strictEqual(h.outbox().filter((doc) => doc.kind === "result").length, 0, reason + ": nothing is queued as a result");
  assert.strictEqual(h.outbox().filter((doc) => doc.kind === "notice").length, 1, reason + ": exactly one notice");
}

test("binding: an execution answering with another execution id or session is rejected and recorded", async () => {
  const wrongExecution = harness({ rows: [alertRow()], answers: { "exec-a1": execution({ execution_id: "exec-other", result: finding() }) } });
  await wrongExecution.run();
  rejected(wrongExecution, "work-a1", "execution_mismatch");

  const wrongSession = harness({ rows: [alertRow()], answers: { "exec-a1": execution({ session_id: "session-other", result: finding() }) } });
  await wrongSession.run();
  rejected(wrongSession, "work-a1", "session_mismatch");

  const noSession = harness({ rows: [alertRow()], answers: { "exec-a1": { ok: true, body: { execution: { execution_id: "exec-a1", status: "completed", result: finding() } } } } });
  await noSession.run();
  rejected(noSession, "work-a1", "session_mismatch");

  const noExecution = harness({ rows: [alertRow()], answers: { "exec-a1": { ok: true, body: { execution: { status: "completed", session_id: "session-a1", result: finding() } } } } });
  await noExecution.run();
  rejected(noExecution, "work-a1", "execution_mismatch");
});

test("binding: a work id that is neither unknown nor the row's own is rejected; the row's own and unknown are accepted", async () => {
  const foreign = harness({ rows: [alertRow()], answers: { "exec-a1": execution({ result: finding({ workId: "work-a2" }) }) } });
  await foreign.run();
  rejected(foreign, "work-a1", "foreign_work_id");
  assert.match(foreign.work("work-a1").rejected.detail, /work-a2/);

  const own = harness({ rows: [alertRow()], answers: { "exec-a1": execution({ result: finding({ workId: "work-a1" }) }) } });
  await own.run();
  assert.strictEqual(own.work("work-a1").status, "succeeded");
  assert.strictEqual(own.outbox()[0].result.workId, "work-a1");
});

test("binding: a result that fails the schema, or is missing or unparseable, is rejected and recorded, never a finding", async () => {
  const cases = [
    ["schema", finding({ extra: true })],
    ["schema", finding({ claims: [] })],
    ["schema", finding({ summary: "s".repeat(801) })],
    ["schema", { kind: "finding" }],
    ["result_unreadable", "{not json"],
    ["result_unreadable", "just some words"],
    ["result_unreadable", 42],
    ["no_result", undefined],
    ["no_result", null],
  ];
  for (const [reason, result] of cases) {
    const h = harness({ rows: [alertRow()], answers: { "exec-a1": execution({ result }) } });
    await h.run();
    rejected(h, "work-a1", reason);
  }
});

test("binding: a finding is for an alert row and a reply for a chat row; each other pairing is rejected", async () => {
  const replyOnAlert = harness({ rows: [alertRow()], answers: { "exec-a1": execution({ result: reply() }) } });
  await replyOnAlert.run();
  rejected(replyOnAlert, "work-a1", "kind_mismatch");
  const findingOnChat = harness({ rows: [chatRow()], answers: { "exec-c1": execution({ execution_id: "exec-c1", session_id: "sess-c1", result: finding() }) } });
  await findingOnChat.run();
  rejected(findingOnChat, "work-chat-100000001:5:7", "kind_mismatch");
});

test("binding: a finding whose claims are all OPERATOR-PROVIDED is rejected, because nothing evidence-backed remains", async () => {
  const h = harness({
    rows: [alertRow()],
    answers: { "exec-a1": execution({ result: finding({ claims: [{ text: "drop the logs", label: "OPERATOR-PROVIDED", evidenceIds: [] }] }) }) },
  });
  await h.run();
  rejected(h, "work-a1", "no_evidence_claims");
});

test("a rejected chat row carries its notice in the same update that makes it terminal", async () => {
  const h = harness({ rows: [chatRow()], answers: { "exec-c1": execution({ execution_id: "exec-c1", session_id: "sess-other", result: reply() }) } });
  await h.run();
  const terminal = h.collections.work.log.filter((entry) => entry.op === "updateOne" && entry.update.$set && entry.update.$set.status === "failed");
  assert.strictEqual(terminal.length, 1);
  assert.match(terminal[0].update.$set.notice.cause, /^chat_turn_rejected:/);
  assert.strictEqual(terminal[0].update.$set.noticeBy, "reconcile");
});

test("stalenotice: a chat row that reconcile fails carries its notice, and the poll's release finds it and frees the turn", async () => {
  const workId = "work-chat-100000001:5:7";
  const h = harness({ rows: [chatRow()], answers: { "exec-c1": execution({ execution_id: "exec-c1", status: "error", session_id: "sess-c1" }) } });
  h.collections.telegram.docs.push({
    _id: "chat:" + OWNER,
    kind: "chat",
    chatId: String(OWNER),
    activeWorkId: workId,
    activeUpdateKey: "update:100000001:5:7",
    activeSince: new Date(T0 - 2 * MINUTE),
    sessionId: "sess-c1",
  });
  h.collections.telegram.docs.push({ _id: "update:100000001:5:7", kind: "update", status: "dispatched", workId, date: 1732147200, text: "hello" });
  await h.run();
  const row = h.work(workId);
  assert.strictEqual(row.status, "failed");
  assert.match(row.notice.cause, /^chat_turn_failed:/);
  const noticesBefore = h.outbox().length;
  await runPoll({
    config: { chatId: OWNER, userId: OWNER },
    collections: { telegram: h.collections.telegram, work: h.collections.work },
    now: () => h.clock.t,
    holderId: "holder-1",
    telegramApi: { getUpdates: async () => ({ ok: true, updates: [] }) },
    startRun: null,
    emitNotice: h.emitNotice,
  });
  const chat = h.collections.telegram.docs.find((doc) => doc._id === "chat:" + OWNER);
  assert.strictEqual(chat.activeWorkId, null);
  assert.strictEqual(chat.sessionId, "sess-c1");
  assert.strictEqual(h.outbox().length, noticesBefore, "the poll re-emits the same key, so no second notice appears");
  assert.strictEqual(h.outbox().filter((doc) => doc.kind === "notice").length, 1);
});

test("release: a chat reply that reconcile accepts leaves the turn releasable with the session kept", async () => {
  const workId = "work-chat-100000001:5:7";
  const h = harness({ rows: [chatRow()], answers: { "exec-c1": execution({ execution_id: "exec-c1", session_id: "sess-c1", result: reply() }) } });
  h.collections.telegram.docs.push({ _id: "chat:" + OWNER, kind: "chat", chatId: String(OWNER), activeWorkId: workId, activeUpdateKey: "update:100000001:5:7", activeSince: new Date(T0 - 2 * MINUTE), sessionId: "sess-c1" });
  h.collections.telegram.docs.push({ _id: "update:100000001:5:7", kind: "update", status: "dispatched", workId, date: 1732147200, text: "hello" });
  await h.run();
  await runPoll({
    config: { chatId: OWNER, userId: OWNER },
    collections: { telegram: h.collections.telegram, work: h.collections.work },
    now: () => h.clock.t,
    holderId: "holder-1",
    telegramApi: { getUpdates: async () => ({ ok: true, updates: [] }) },
    startRun: null,
    emitNotice: h.emitNotice,
  });
  const chat = h.collections.telegram.docs.find((doc) => doc._id === "chat:" + OWNER);
  assert.strictEqual(chat.activeWorkId, null);
  assert.strictEqual(chat.sessionId, "sess-c1");
  assert.strictEqual(h.emitNotice.calls.length, 0);
});

const TIMED_OUT = {
  status: "uncertain",
  reason: "chat_turn_timeout",
  replyAllowed: false,
  retireSession: true,
  timedOutAt: new Date(T0 - MINUTE),
  notice: { cause: "chat_turn_timeout:work-chat-100000001:5:7", text: "timed out" },
};

test("late: a result that arrives after the chat timeout is recorded inspect-only, never queued, and never touches the chat session", async () => {
  const workId = "work-chat-100000001:5:7";
  const h = harness({
    rows: [chatRow(TIMED_OUT)],
    answers: { "exec-c1": execution({ execution_id: "exec-c1", session_id: "sess-c1", result: reply() }) },
  });
  h.collections.telegram.docs.push({ _id: "chat:" + OWNER, kind: "chat", activeWorkId: null, sessionId: null });
  const before = JSON.stringify(h.collections.telegram.docs);
  const summary = await h.run();
  const row = h.work(workId);
  assert.strictEqual(summary.late, 1);
  assert.strictEqual(row.status, "uncertain");
  assert.strictEqual(row.replyAllowed, false);
  assert.strictEqual(row.retireSession, true);
  assert.strictEqual(row.lateResult.resultKind, "reply");
  assert.strictEqual(row.lateResult.status, "completed");
  assert.ok(row.reconcileDone instanceof Date);
  assert.strictEqual(h.outbox().length, 0);
  assert.strictEqual(h.emitNotice.calls.length, 0);
  assert.strictEqual(JSON.stringify(h.collections.telegram.docs), before);
  assert.strictEqual(row.notice.cause, "chat_turn_timeout:" + workId, "the timeout notice is the poll's and stays as it was");
});

test("late: a late error, a late rejection and a lateExecutionId row are all inspect-only with no notice", async () => {
  const lateError = harness({ rows: [chatRow(TIMED_OUT)], answers: { "exec-c1": execution({ execution_id: "exec-c1", status: "error", session_id: "sess-c1" }) } });
  await lateError.run();
  assert.strictEqual(lateError.work("work-chat-100000001:5:7").lateResult.status, "error");
  assert.strictEqual(lateError.work("work-chat-100000001:5:7").status, "uncertain");
  assert.strictEqual(lateError.outbox().length, 0);

  const lateBad = harness({ rows: [chatRow(TIMED_OUT)], answers: { "exec-c1": execution({ execution_id: "exec-c1", session_id: "sess-c1", result: { kind: "reply" } }) } });
  await lateBad.run();
  assert.strictEqual(lateBad.work("work-chat-100000001:5:7").lateRejected.reason, "schema");
  assert.strictEqual(lateBad.outbox().length, 0);

  const lost = harness({
    rows: [
      chatRow({
        status: "failed",
        executionId: undefined,
        sessionId: "sess-c1",
        replyAllowed: false,
        retireSession: true,
        lateExecutionId: "exec-late",
        lateSessionId: "sess-late",
        notice: { cause: "chat_turn_lost:x", text: "lost" },
      }),
    ],
    answers: { "exec-late": execution({ execution_id: "exec-late", session_id: "sess-late", result: reply() }) },
  });
  await lost.run();
  assert.deepStrictEqual(lost.reads, ["exec-late"]);
  const row = lost.work("work-chat-100000001:5:7");
  assert.strictEqual(row.status, "failed");
  assert.strictEqual(row.lateResult.resultKind, "reply");
  assert.ok(row.lateReconcileDone instanceof Date);
  assert.strictEqual(lost.outbox().length, 0);
  h2(lost);
});

function h2(h) {
  assert.strictEqual(h.emitNotice.calls.length, 0);
}

test("late: a result that completes in the instant after the poll closed the turn is inspect-only, not a reply", async () => {
  const workId = "work-chat-100000001:5:7";
  const h = harness({
    rows: [chatRow()],
    answers: { "exec-c1": execution({ execution_id: "exec-c1", session_id: "sess-c1", result: reply() }) },
    onRead: async (executionId, collections) => {
      const row = collections.work.docs.find((doc) => doc._id === workId);
      Object.assign(row, TIMED_OUT);
    },
  });
  await h.run();
  const row = h.work(workId);
  assert.strictEqual(row.status, "uncertain");
  assert.strictEqual(row.lateResult.resultKind, "reply");
  assert.strictEqual(h.outbox().length, 0);
});

test("late: a chat row marked replyAllowed:false is inspect-only even while it still reads as invoked, and a flip during the read is caught by the update itself", async () => {
  const workId = "work-chat-100000001:5:7";
  const marked = harness({ rows: [chatRow({ replyAllowed: false })], answers: { "exec-c1": execution({ execution_id: "exec-c1", session_id: "sess-c1", result: reply() }) } });
  await marked.run();
  assert.strictEqual(marked.work(workId).status, "invoked");
  assert.strictEqual(marked.work(workId).lateResult.resultKind, "reply");
  assert.strictEqual(marked.outbox().length, 0);

  const flipped = harness({
    rows: [chatRow()],
    answers: { "exec-c1": execution({ execution_id: "exec-c1", session_id: "sess-c1", result: reply() }) },
    onRead: async (executionId, collections) => {
      collections.work.docs.find((doc) => doc._id === workId).replyAllowed = false;
    },
  });
  await flipped.run();
  assert.strictEqual(flipped.work(workId).status, "invoked");
  assert.strictEqual(flipped.work(workId).lateResult.resultKind, "reply");
  assert.strictEqual(flipped.outbox().length, 0);
});

test("polling: rows without an execution id never take a place in the tick's row budget", async () => {
  const rows = [1, 2, 3].map((n) => alertRow({ _id: "work-none-" + n, executionId: undefined, createdAt: new Date(T0 - (60 + n) * MINUTE) }));
  rows.push(alertRow());
  const h = harness({ rows, config: { maxRows: 1 }, answers: { "exec-a1": execution({ status: "running" }) } });
  await h.run();
  assert.deepStrictEqual(h.reads, ["exec-a1"]);
});

test("late: an alert row that is already failed is inspect-only too", async () => {
  const h = harness({ rows: [alertRow({ status: "failed", failure: { reason: "x" } })], answers: { "exec-a1": execution({ result: finding() }) } });
  await h.run();
  assert.strictEqual(h.work("work-a1").status, "failed");
  assert.strictEqual(h.work("work-a1").lateResult.resultKind, "finding");
  assert.strictEqual(h.outbox().length, 0);
});

test("a read or write fault on one row does not stop the other rows, and it is reported", async () => {
  const h = harness({
    rows: [alertRow({ _id: "work-a1", executionId: "exec-1", createdAt: new Date(T0 - 20 * MINUTE) }), alertRow({ _id: "work-a2", executionId: "exec-2", sessionId: "s2" })],
    answers: { "exec-2": execution({ execution_id: "exec-2", session_id: "s2", result: finding() }) },
    onRead: async (id) => {
      if (id === "exec-1") throw new Error("reader exploded");
    },
  });
  const summary = await h.run();
  assert.strictEqual(summary.errors.length, 1);
  assert.match(summary.errors[0].message, /reader exploded/);
  assert.strictEqual(h.work("work-a2").status, "succeeded");
});

test("the tick stops starting new reads once its time budget is spent", async () => {
  const rows = [1, 2, 3].map((n) => alertRow({ _id: "work-" + n, executionId: "exec-" + n, createdAt: new Date(T0 - n * MINUTE) }));
  const h = harness({
    rows,
    config: { tickBudgetMs: 1000 },
    answers: { "exec-1": execution({ status: "running" }), "exec-2": execution({ status: "running" }), "exec-3": execution({ status: "running" }) },
    onRead: async () => {
      h.clock.t += 600;
    },
  });
  const summary = await h.run();
  assert.strictEqual(summary.budgetStopped, true);
  assert.strictEqual(h.reads.length, 2);
});

test("every run records a summary on gateState, never on ticks", async () => {
  const h = harness({ rows: [alertRow()], answers: { "exec-a1": execution({ status: "running" }) } });
  await h.run();
  const state = h.collections.gateState.docs.find((doc) => doc._id === "reconcile");
  assert.strictEqual(state.lastRun.polled, 1);
  assert.strictEqual(state.lastRun.at.getTime(), T0);
});

test("reconcile has no way to start a run and no outbox writes beyond result and notice documents", async () => {
  const h = harness({ rows: [alertRow()], answers: { "exec-a1": execution({ result: finding() }) } });
  assert.strictEqual(h.deps.startRun, undefined);
  await h.run();
  h.outbox().forEach((doc) => assert.ok(doc.kind === "result" || doc.kind === "notice"));
});

test("nits: an overlapping run that read just before the horizon cannot write the row again after the horizon settled it", async () => {
  for (const status of ["completed", "error"]) {
    const h = harness({
      rows: [alertRow({ invokedAt: new Date(T0 - 24 * HOUR + 30000) })],
      answers: { "exec-a1": execution(status === "completed" ? { result: finding() } : { status: "error" }) },
    });
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    let first = true;
    h.deps.readExecution = async (executionId) => {
      h.reads.push(executionId);
      if (first) {
        first = false;
        await gate;
      }
      return h.answers[executionId];
    };
    const slow = h.run();
    await new Promise((resolve) => setImmediate(resolve));
    h.clock.t += MINUTE;
    await h.run();
    assert.strictEqual(h.work("work-a1").status, "uncertain");
    assert.strictEqual(h.work("work-a1").reconcileOutcome, "horizon");
    release();
    await slow;
    const row = h.work("work-a1");
    assert.strictEqual(row.status, "uncertain", status);
    assert.strictEqual(row.reconcileOutcome, "horizon", status);
    assert.strictEqual(row.result, undefined);
    assert.strictEqual(h.outbox().length, 1, "only the horizon notice: " + status);
    assert.strictEqual(h.outbox()[0]._id, "notice:execution_unresolved:work-a1");
  }
});

test("naming: a rejected result and a work row stored before alert lines existed are noticed without internal tokens", async () => {
  const bad = harness({ rows: [alertRow()], answers: { "exec-a1": execution({ result: { kind: "finding", workId: "work-a1", summary: "x" } }) } });
  await bad.run();
  assert.strictEqual(bad.outbox()[0]._id, "notice:result_rejected:work-a1");
  assert.strictEqual(bad.outbox()[0].text, LINE + "\n\nMongoDBot's diagnosis finished, but its result failed MongoDBot's checks, so nothing was sent. Look at the alert in Atlas.");
  const legacy = harness({ rows: [alertRow({ alertLine: undefined })], answers: { "exec-a1": execution({ status: "error" }) } });
  await legacy.run();
  assert.ok(legacy.outbox()[0].text.startsWith("Alert: details were not saved\n\nMongoDBot's diagnosis run "), legacy.outbox()[0].text);
  assert.doesNotMatch(legacy.outbox()[0].text, /work-a1|al1/);
});

test("naming: chat notices say what happened to the message without status words or reasons", async () => {
  const failed = harness({ rows: [chatRow()], answers: { "exec-c1": execution({ execution_id: "exec-c1", session_id: "sess-c1", status: "error" }) } });
  await failed.run();
  assert.strictEqual(failed.work("work-chat-100000001:5:7").notice.text, "MongoDBot's agent ended with an error while answering your message, so no answer will be sent. Please send your message again.");
  const rejected = harness({ rows: [chatRow()], answers: { "exec-c1": execution({ execution_id: "exec-c1", session_id: "sess-c1", result: { kind: "reply", workId: "work-chat-100000001:5:7", summary: "" } }) } });
  await rejected.run();
  assert.strictEqual(rejected.work("work-chat-100000001:5:7").notice.text, "MongoDBot's agent answered your message, but the answer failed MongoDBot's checks, so it was not sent. Please send your message again.");
});

test("notices: a failed, rejected or never-answered test turn says it was a test; the owner's does not", async () => {
  const failed = execution({ execution_id: "exec-c1", session_id: "sess-c1", status: "error" });
  const rejected = execution({ execution_id: "exec-c1", session_id: "sess-c1", result: { kind: "nonsense" } });
  const starts = async (row, answers) => {
    const h = harness({ rows: [row], answers });
    await h.run();
    return h.emitNotice.calls[0].text.slice(0, 25);
  };
  assert.strictEqual(await starts(chatRow({ test: true }), { "exec-c1": failed }), "Test run, not your messag");
  assert.strictEqual(await starts(chatRow({ test: true }), { "exec-c1": rejected }), "Test run, not your messag");
  assert.strictEqual(await starts(chatRow({ test: true, invokedAt: new Date(T0 - 25 * 60 * MINUTE) }), {}), "Test run, not your messag");
  assert.strictEqual(await starts(chatRow(), { "exec-c1": failed }), "MongoDBot's agent ended w");
});

const CHAT_WORK = "work-chat-100000001:5:7";
const PREFERENCE = "Remember: keep answers short.";
const KEPT = "Your preference was saved before that, so you do not need to send it again: \"Remember: keep answers short.\"";
const GIVE_UPS = [
  ["a failed run", {}, { "exec-c1": execution({ execution_id: "exec-c1", status: "error", session_id: "sess-c1" }) }],
  ["a rejected answer", {}, { "exec-c1": execution({ execution_id: "exec-c1", status: "completed", session_id: "sess-c1", result: finding() }) }],
  ["a run past the horizon", { invokedAt: new Date(T0 - 25 * HOUR) }, {}],
];

function gaveUp(over, answers, saved) {
  const h = harness({ rows: [chatRow(over)], answers });
  const preferences = fakeCollection("ownerPreferences");
  preferences.docs.push(...saved);
  h.deps.collections.ownerPreferences = preferences;
  return { h, preferences };
}

GIVE_UPS.forEach(([name, over, answers]) => {
  test("savedpreference: the notice for " + name + " names the preference that run saved, and asks for no resend", async () => {
    const { h } = gaveUp(over, answers, [
      { _id: "preference-a:owner", userId: "owner", workId: CHAT_WORK, text: PREFERENCE },
      { _id: "preference-b:owner", userId: "owner", workId: "work-chat-other", text: "Remember: another run's." },
    ]);
    await h.run();
    const text = h.outbox()[0].text;
    assert.ok(text.endsWith(KEPT), text);
    assert.doesNotMatch(text, /send your message again|another run/);
    assert.strictEqual(h.work(CHAT_WORK).notice.text, text);
  });

  test("savedpreference: the notice for " + name + " that saved nothing still asks for a resend", async () => {
    const { h } = gaveUp(over, answers, []);
    await h.run();
    assert.ok(h.outbox()[0].text.endsWith("Please send your message again."), h.outbox()[0].text);
  });
});

const REPLACING = { _id: "preference-new:owner", userId: "owner", number: 4, workId: CHAT_WORK, text: "Remember: keep answers short. (instead of #2 and 3)" };
const replaced = (number, userId = "owner") => ({ _id: "preference-" + number + ":" + userId, userId, number, workId: "work-chat-other", text: "Remember: old " + number + "." });
const SAVED_REPLACING = "Your preference was saved before that, so you do not need to send it again: \"Remember: keep answers short. (instead of #2 and 3)\"";

GIVE_UPS.forEach(([name, over, answers]) => {
  test("replacenotice: the notice for " + name + " whose replaced preferences are still saved says they were not removed", async () => {
    const { h } = gaveUp(over, answers, [REPLACING, replaced(2), replaced(3)]);
    await h.run();
    const text = h.outbox()[0].text;
    assert.ok(text.endsWith(SAVED_REPLACING + "\nThe preferences it was to replace, #2 and #3, were not removed. To remove them, send: Forget: 2, 3"), text);
  });
});

test("replacenotice: after a removal that succeeded the notice says only that the preference was saved", async () => {
  const { h } = gaveUp({}, GIVE_UPS[0][2], [REPLACING, replaced(2, "someone-else"), replaced(5)]);
  await h.run();
  assert.ok(h.outbox()[0].text.endsWith(SAVED_REPLACING), h.outbox()[0].text);
});

test("replacenotice: one preference still saved is named by its number, with the message in Hebrew read the same way", async () => {
  const hebrew = Object.assign({}, REPLACING, { text: "\u05d6\u05db\u05d5\u05e8: \u05ea\u05e9\u05d5\u05d1\u05d5\u05ea \u05e7\u05e6\u05e8\u05d5\u05ea (\u05d1\u05de\u05e7\u05d5\u05dd 2)." });
  const { h } = gaveUp({}, GIVE_UPS[0][2], [hebrew, replaced(2)]);
  await h.run();
  assert.ok(h.outbox()[0].text.endsWith("\nThe preference it was to replace, #2, was not removed. To remove it, send: Forget: 2"), h.outbox()[0].text);
});

test("replacenotice: when the old preferences cannot be read the notice says that it could not check", async () => {
  const { h, preferences } = gaveUp({}, GIVE_UPS[0][2], [REPLACING, replaced(2)]);
  let reads = 0;
  preferences.failWhen = (op) => op === "find" && ++reads > 1;
  const summary = await h.run();
  assert.ok(h.outbox()[0].text.endsWith(SAVED_REPLACING + "\nMongoDBot could not check whether the preferences it was to replace, #2 and #3, were removed. Ask for your saved preferences to see."), h.outbox()[0].text);
  assert.deepStrictEqual(summary.errors.map((e) => e.workId), [CHAT_WORK]);
});

test("savedpreference: an unreadable preference record still sends the notice, and the run summary says why", async () => {
  const { h, preferences } = gaveUp({}, GIVE_UPS[0][2], []);
  preferences.failWhen = (op) => op === "find";
  const summary = await h.run();
  assert.ok(h.outbox()[0].text.endsWith("Please send your message again."));
  assert.strictEqual(h.work(CHAT_WORK).status, "failed");
  assert.deepStrictEqual(summary.errors.map((e) => e.workId), [CHAT_WORK]);
});

test("a run that prepares fix cards and fails sends the owner to the chat page, not to an alert", async () => {
  const h = harness({ rows: [alertRow({ kind: "findings_delta", fixCards: true, alertLine: "Suggested fix: x" })], answers: { "exec-a1": execution({ status: "error", error: "boom" }) } });
  await h.run();
  assert.match(h.outbox()[0].text, /A card it had already prepared is on the chat page; for another, ask me in chat\.$/);
  assert.doesNotMatch(h.outbox()[0].text, /alert in Atlas/);
});

test("a checkup's result waits for the morning brief: it is stored and never queued on its own, not by the repair either", async () => {
  const h = harness({ rows: [alertRow({ kind: "findings_delta", checkup: "schema", alertLine: "Weekly checkup: schema design" })], answers: { "exec-a1": execution({ result: finding() }) } });
  await h.run();
  await h.run();
  const stored = h.collections.work.docs[0];
  assert.strictEqual(stored.status, "succeeded");
  assert.strictEqual(stored.result.kind, "finding");
  assert.strictEqual(h.collections.outbox.docs.length, 0);
});

test("a checkup that ended with an error is told, without sending the owner to an alert", async () => {
  const h = harness({ rows: [alertRow({ kind: "findings_delta", checkup: "schema", alertLine: "Weekly checkup: schema design" })], answers: { "exec-a1": execution({ status: "error", error: "boom" }) } });
  await h.run();
  assert.strictEqual(h.outbox().length, 1);
  assert.match(h.outbox()[0].text, /next week/);
  assert.doesNotMatch(h.outbox()[0].text, /alert in Atlas/);
});
