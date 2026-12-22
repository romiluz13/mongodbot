"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { deliverOne, recoverOutbox } = require("./deliverCore");
const gateLib = require("../gate/index");
const { fakeCollection, noticeEmitter, clone } = require("../reconcile/testSupport");

const T0 = Date.parse("2026-11-21T12:00:00Z");
const NIGHT = Date.parse("2026-11-21T21:00:00Z");
const MORNING = Date.parse("2026-11-22T08:00:00Z");
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const OWNER = "100000001";
const CHAT_WORK = "work-chat-100000001:5:7";
const LINE = "Alert: OUTSIDE_METRIC_THRESHOLD on cluster1, opened 2026-11-21 13:00 UTC+2";

function resultDoc(over) {
  return Object.assign(
    {
      _id: "work-a1",
      kind: "result",
      workId: "work-a1",
      workKind: "alert_delta",
      resultKind: "finding",
      unsolicited: true,
      result: {
        kind: "finding",
        workId: "work-a1",
        summary: "Scans rose.",
        coverageGaps: [],
        claims: [{ text: "Scans rose 4x", label: "MEASURED", evidenceIds: ["E1"] }],
      },
      alertIds: ["al1"],
      alertLine: LINE,
      observedAt: new Date(T0 - 30 * MINUTE),
      status: "queued",
      attempts: 0,
      createdAt: new Date(T0 - 20 * MINUTE),
    },
    over
  );
}

function chatDoc(over) {
  return resultDoc(
    Object.assign(
      {
        _id: CHAT_WORK,
        workId: CHAT_WORK,
        workKind: "chat",
        resultKind: "reply",
        unsolicited: false,
        result: { kind: "reply", workId: CHAT_WORK, summary: "It is safe.", coverageGaps: [], claims: [] },
        alertIds: [],
      },
      over
    )
  );
}

function noticeDoc(cause, over) {
  return Object.assign({ _id: "notice:" + cause, kind: "notice", cause, text: "Notice for " + cause, status: "queued", createdAt: new Date(T0 - MINUTE) }, over);
}

function workRow(over) {
  return Object.assign({ _id: "work-a1", kind: "alert_delta", status: "succeeded" }, over);
}

function alert(id, clusterName) {
  return { id, status: "OPEN", clusterName: clusterName || "cluster1" };
}

function harness(options) {
  const opts = options || {};
  const clock = { t: opts.at || T0 };
  const collections = { outbox: fakeCollection("outbox"), work: fakeCollection("work"), telegram: fakeCollection("telegram") };
  (opts.outbox || []).forEach((doc) => collections.outbox.docs.push(clone(doc)));
  (opts.work || []).forEach((doc) => collections.work.docs.push(clone(doc)));
  (opts.telegram || []).forEach((doc) => collections.telegram.docs.push(clone(doc)));
  if (opts.findings) {
    collections.findings = fakeCollection("findings");
    opts.findings.forEach((doc) => collections.findings.docs.push(clone(doc)));
  }
  const state = { sends: [], reads: 0, open: opts.open || [alert("al1")], sendScript: (opts.sendScript || []).slice(), readFail: opts.readFail || null, gate: opts.sendGate || null };
  const emitNotice = noticeEmitter(collections.outbox, () => clock.t);
  const deps = {
    config: Object.assign(
      { chatId: OWNER, groupId: "g1", clusterName: "cluster1", quietHours: { start: "22:00", end: "07:00" }, utcOffsetMinutes: 120, maxAttempts: 3, retryBaseSeconds: 60 },
      opts.config
    ),
    collections,
    now: () => clock.t,
    holderId: opts.holderId || "holder-1",
    isQuiet: gateLib.isQuiet,
    emitNotice,
    telegramApi: {
      async sendMessage(params) {
        state.sends.push(params);
        if (state.gate) await state.gate;
        const next = state.sendScript.length > 0 ? state.sendScript.shift() : { ok: true, message: { message_id: 1000 + state.sends.length } };
        if (next instanceof Error) throw next;
        return next;
      },
    },
    reader: {
      async listAlerts(params) {
        state.reads += 1;
        if (state.readFail) return state.readFail(params);
        return { ok: true, body: { results: params.pageNum === 1 ? state.open : [] } };
      },
    },
  };
  return {
    clock,
    collections,
    state,
    deps,
    emitNotice,
    deliver: (id) => deliverOne(deps, id),
    recover: () => recoverOutbox(deps),
    outbox: (id) => collections.outbox.docs.find((doc) => doc._id === id),
  };
}

function withWork(doc, workOver) {
  return { outbox: [doc], work: [workRow(Object.assign({ _id: doc.workId }, workOver))] };
}

test("outbox: a duplicate trigger event sends nothing twice, even when both events run at once", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const h = harness(Object.assign(withWork(resultDoc()), { sendGate: gate }));
  const first = h.deliver("work-a1");
  const second = h.deliver("work-a1");
  const third = h.deliver("work-a1");
  await new Promise((resolve) => setImmediate(resolve));
  release();
  const outcomes = (await Promise.all([first, second, third])).map((o) => o.outcome).sort();
  assert.deepStrictEqual(outcomes, ["not_claimed", "not_claimed", "sent"]);
  assert.strictEqual(h.state.sends.length, 1);
  assert.strictEqual(h.outbox("work-a1").status, "sent");
  assert.strictEqual((await h.deliver("work-a1")).outcome, "not_claimed");
  assert.strictEqual(h.state.sends.length, 1);
});

test("outbox: the trigger, two recovery loops and a duplicate event interleaved still send once", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const h = harness(Object.assign(withWork(resultDoc()), { sendGate: gate }));
  h.deps.holderId = "trigger";
  const trigger = h.deliver("work-a1");
  await new Promise((resolve) => setImmediate(resolve));
  const loops = [h.recover(), h.recover(), h.deliver("work-a1")];
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(h.state.sends.length, 1, "the attempt in flight is claimed, so nothing else sends");
  release();
  await Promise.all([trigger].concat(loops));
  assert.strictEqual(h.state.sends.length, 1);
  assert.strictEqual(h.outbox("work-a1").status, "sent");
  assert.strictEqual(h.outbox("work-a1").attempts, 1);
});

test("outbox: a sent message carries the configured chat id and the rendered text, and the row records it", async () => {
  const h = harness(withWork(resultDoc()));
  const out = await h.deliver("work-a1");
  assert.strictEqual(out.outcome, "sent");
  assert.strictEqual(h.state.sends[0].chat_id, OWNER);
  assert.deepStrictEqual(h.state.sends[0].link_preview_options, { is_disabled: true });
  assert.ok(h.state.sends[0].text.startsWith(LINE + "\n\nMongoDBot finding"));
  assert.strictEqual(h.state.sends[0].parse_mode, undefined);
  const row = h.outbox("work-a1");
  assert.strictEqual(row.status, "sent");
  assert.strictEqual(row.telegramMessageId, 1001);
  assert.strictEqual(row.sentAt.getTime(), T0);
});

test("notices: a gate or poll notice is delivered once by its key, independent of the result schema", async () => {
  const h = harness({ outbox: [noticeDoc("lost_visibility:rate_limited:2026-11-21T10:00:00.000Z")] });
  const out = await h.deliver("notice:lost_visibility:rate_limited:2026-11-21T10:00:00.000Z");
  assert.strictEqual(out.outcome, "sent");
  assert.strictEqual(h.state.sends[0].text, "Notice for lost_visibility:rate_limited:2026-11-21T10:00:00.000Z");
  assert.strictEqual((await h.deliver("notice:lost_visibility:rate_limited:2026-11-21T10:00:00.000Z")).outcome, "not_claimed");
  assert.strictEqual(h.state.sends.length, 1);
});

test("notices: emitting the same cause twice queues one document and one send", async () => {
  const h = harness();
  await h.emitNotice({ cause: "work_uncertain:w1", text: "uncertain" });
  await h.emitNotice({ cause: "work_uncertain:w1", text: "uncertain" });
  assert.strictEqual(h.collections.outbox.docs.length, 1);
  await h.recover();
  await h.recover();
  assert.strictEqual(h.state.sends.length, 1);
});

test("notices: a missed insert trigger is recovered by the minute loop, once, through the same claim", async () => {
  const h = harness({ outbox: [noticeDoc("work_uncertain:w1"), noticeDoc("unsupported_message:k")] });
  const first = await h.recover();
  assert.strictEqual(first.outcomes.sent, 2);
  assert.strictEqual(h.state.sends.length, 2);
  await h.recover();
  assert.strictEqual(h.state.sends.length, 2);
  assert.ok(h.outbox("notice:work_uncertain:w1").status === "sent");
});

test("notices: a notice goes out in quiet hours and however old it is", async () => {
  const h = harness({ at: NIGHT, outbox: [noticeDoc("lost_visibility:x", { createdAt: new Date(NIGHT - 72 * HOUR) })] });
  assert.strictEqual((await h.deliver("notice:lost_visibility:x")).outcome, "sent");
  assert.strictEqual(h.state.reads, 0);
});

test("stalenotice: a chat-turn notice for a row that became succeeded is dropped, whatever its cause", async () => {
  const causes = ["chat_turn_not_started", "chat_turn_timeout", "chat_turn_lost", "chat_turn_uncertain", "chat_turn_not_admitted", "chat_turn_failed"];
  for (const prefix of causes) {
    const cause = prefix + ":" + CHAT_WORK;
    const h = harness({ outbox: [noticeDoc(cause)], work: [workRow({ _id: CHAT_WORK, kind: "chat", status: "succeeded" })] });
    const out = await h.deliver("notice:" + cause);
    assert.deepStrictEqual([out.outcome, out.reason], ["dropped", "turn_succeeded"], prefix);
    assert.strictEqual(h.state.sends.length, 0, prefix);
    assert.strictEqual(h.outbox("notice:" + cause).status, "dropped");
  }
});

test("stalenotice: the same notice is sent when the row is still failed or uncertain, missing, or the cause is not a chat turn's", async () => {
  for (const status of ["failed", "uncertain", "invoked"]) {
    const cause = "chat_turn_not_started:" + CHAT_WORK;
    const h = harness({ outbox: [noticeDoc(cause)], work: [workRow({ _id: CHAT_WORK, kind: "chat", status })] });
    assert.strictEqual((await h.deliver("notice:" + cause)).outcome, "sent", status);
  }
  const noRow = harness({ outbox: [noticeDoc("chat_turn_timeout:" + CHAT_WORK)] });
  assert.strictEqual((await noRow.deliver("notice:chat_turn_timeout:" + CHAT_WORK)).outcome, "sent");
  const other = harness({ outbox: [noticeDoc("work_uncertain:" + CHAT_WORK)], work: [workRow({ _id: CHAT_WORK, kind: "chat", status: "succeeded" })] });
  assert.strictEqual((await other.deliver("notice:work_uncertain:" + CHAT_WORK)).outcome, "sent");
});

test("sendretry: a definite failure retries after a backoff, within the budget, and then sends", async () => {
  const refusal = { ok: false, kind: "telegram_error", status: 400, errorCode: 400, description: "Bad Request: nope" };
  const h = harness(Object.assign(withWork(resultDoc()), { sendScript: [refusal, refusal] }));
  assert.strictEqual((await h.deliver("work-a1")).outcome, "retry");
  let row = h.outbox("work-a1");
  assert.strictEqual(row.status, "queued");
  assert.strictEqual(row.attempts, 1);
  assert.strictEqual(row.nextAttemptAt.getTime(), T0 + 60 * 1000);
  assert.strictEqual(row.lastFailure.kind, "telegram_error");
  assert.strictEqual(row.lastFailure.errorCode, 400);
  assert.strictEqual((await h.deliver("work-a1")).outcome, "not_claimed", "not due yet");
  assert.strictEqual(h.state.sends.length, 1);

  h.clock.t += 61 * 1000;
  assert.strictEqual((await h.recover()).outcomes.retry, 1);
  row = h.outbox("work-a1");
  assert.strictEqual(row.attempts, 2);
  assert.strictEqual(row.nextAttemptAt.getTime(), h.clock.t + 120 * 1000);

  h.clock.t += 121 * 1000;
  assert.strictEqual((await h.recover()).outcomes.sent, 1);
  assert.strictEqual(h.outbox("work-a1").status, "sent");
  assert.strictEqual(h.outbox("work-a1").attempts, 3);
  assert.strictEqual(h.state.sends.length, 3);
});

test("sendretry: a rate limit waits as long as Telegram said", async () => {
  const limited = { ok: false, kind: "rate_limited", status: 429, errorCode: 429, retryAfterSeconds: 33 };
  const h = harness(Object.assign(withWork(resultDoc()), { sendScript: [limited] }));
  await h.deliver("work-a1");
  assert.strictEqual(h.outbox("work-a1").nextAttemptAt.getTime(), T0 + 33 * 1000);
  const flood = harness(Object.assign(withWork(resultDoc()), { sendScript: [{ ok: false, kind: "telegram_error", status: 429, errorCode: 429 }] }));
  assert.strictEqual((await flood.deliver("work-a1")).outcome, "retry", "a 4xx ok:false is a refusal even without retry_after");
});

test("sendretry: when the budget is spent the row is failed, one notice is queued, and nothing is sent again", async () => {
  const refusal = { ok: false, kind: "telegram_error", status: 403, errorCode: 403, description: "Forbidden: bot was blocked" };
  const h = harness(Object.assign(withWork(resultDoc()), { sendScript: [refusal, refusal, refusal, refusal] }));
  await h.deliver("work-a1");
  h.clock.t += 2 * MINUTE;
  await h.recover();
  h.clock.t += 5 * MINUTE;
  const last = await h.recover();
  assert.strictEqual(last.outcomes.failed, 1);
  const row = h.outbox("work-a1");
  assert.strictEqual(row.status, "failed");
  assert.strictEqual(row.attempts, 3);
  assert.strictEqual(h.state.sends.length, 3);
  const notices = h.collections.outbox.docs.filter((doc) => doc.kind === "notice");
  assert.strictEqual(notices.length, 1);
  assert.strictEqual(notices[0]._id, "notice:delivery_failed:work-a1");
  assert.strictEqual(notices[0].text, LINE + "\n\nMongoDBot could not deliver its finding to Telegram after 3 attempts (Telegram refused it). It was not delivered.");
  assert.doesNotMatch(notices[0].text, /work-a1|telegram_error/);
  h.clock.t += HOUR;
  await h.recover();
  assert.strictEqual(h.state.sends.length, 4, "only the failure notice itself was sent after that");
});

test("sendretry: a notice that cannot be sent fails without generating another notice", async () => {
  const refusal = { ok: false, kind: "telegram_error", status: 403, errorCode: 403 };
  const h = harness({ outbox: [noticeDoc("work_uncertain:w1")], sendScript: [refusal, refusal, refusal] });
  await h.deliver("notice:work_uncertain:w1");
  h.clock.t += 2 * MINUTE;
  await h.recover();
  h.clock.t += 5 * MINUTE;
  await h.recover();
  assert.strictEqual(h.outbox("notice:work_uncertain:w1").status, "failed");
  assert.strictEqual(h.collections.outbox.docs.length, 1);
});

test("sendretry: an unknown outcome (no response, an unreadable answer, a thrown error) becomes uncertain, is never resent, and is told once", async () => {
  const unknowns = [{ ok: false, kind: "network_error", detail: "ECONNRESET" }, { ok: false, kind: "bad_response", status: 200 }, new Error("boom")];
  for (const script of unknowns) {
    const h = harness(Object.assign(withWork(resultDoc()), { sendScript: [script] }));
    const out = await h.deliver("work-a1");
    assert.strictEqual(out.outcome, "uncertain");
    assert.strictEqual(h.outbox("work-a1").status, "uncertain");
    h.clock.t += HOUR;
    await h.recover();
    await h.recover();
    assert.strictEqual(h.state.sends.filter((s) => /MongoDBot finding/.test(s.text)).length, 1);
    const notices = h.collections.outbox.docs.filter((doc) => doc.kind === "notice");
    assert.deepStrictEqual(notices.map((n) => n._id), ["notice:delivery_uncertain:work-a1"]);
  }
});

test("sendretry: an expired claim whose send had started becomes uncertain and is never resent; an unexpired claim is left alone", async () => {
  const sent = harness(
    Object.assign(withWork(resultDoc({ status: "claimed", claimToken: "old", claimedAt: new Date(T0 - 11 * MINUTE), sendStartedAt: new Date(T0 - 11 * MINUTE), attempts: 1 })), {})
  );
  const summary = await sent.recover();
  assert.strictEqual(summary.uncertain, 1);
  assert.strictEqual(sent.outbox("work-a1").status, "uncertain");
  assert.strictEqual(sent.state.sends.filter((s) => /MongoDBot finding/.test(s.text)).length, 0);
  assert.strictEqual(sent.collections.outbox.docs.filter((d) => d.kind === "notice").length, 1);
  await sent.recover();
  assert.strictEqual(sent.collections.outbox.docs.filter((d) => d.kind === "notice").length, 1);

  const fresh = harness(withWork(resultDoc({ status: "claimed", claimToken: "other", claimedAt: new Date(T0 - 5 * MINUTE), sendStartedAt: new Date(T0 - 5 * MINUTE), attempts: 1 })));
  await fresh.recover();
  assert.strictEqual(fresh.outbox("work-a1").status, "claimed");
  assert.strictEqual(fresh.state.sends.length, 0);
});

test("sendretry: an expired claim that never started sending goes back to queued and is sent", async () => {
  const h = harness(withWork(resultDoc({ status: "claimed", claimToken: "old", claimedAt: new Date(T0 - 11 * MINUTE) })));
  const summary = await h.recover();
  assert.strictEqual(summary.released, 1);
  assert.strictEqual(summary.outcomes.sent, 1);
  assert.strictEqual(h.state.sends.length, 1);
});

test("sendretry: a crash after the send and before the sent record leaves one send, then uncertain", async () => {
  const h = harness(withWork(resultDoc()));
  h.collections.outbox.failWhen = (op, filter, update) => op === "updateOne" && update && update.$set && update.$set.status === "sent";
  await assert.rejects(() => h.deliver("work-a1"), /injected outbox.updateOne failure/);
  assert.strictEqual(h.outbox("work-a1").status, "claimed");
  h.collections.outbox.failWhen = null;
  h.clock.t += 11 * MINUTE;
  await h.recover();
  assert.strictEqual(h.outbox("work-a1").status, "uncertain");
  assert.strictEqual(h.state.sends.filter((s) => /MongoDBot finding/.test(s.text)).length, 1);
});

test("holdrules: a requested reply goes in quiet hours, however old, with no alert read", async () => {
  const doc = chatDoc({ observedAt: new Date(NIGHT - 100 * HOUR) });
  const h = harness({ at: NIGHT, outbox: [doc], work: [workRow({ _id: CHAT_WORK, kind: "chat", status: "succeeded" })] });
  assert.strictEqual((await h.deliver(CHAT_WORK)).outcome, "sent");
  assert.strictEqual(h.state.reads, 0);
  assert.match(h.state.sends[0].text, /^It is safe\./);
});

test("holdrules: a chat reply whose turn the poll closed, or whose row is not succeeded, is dropped as not allowed", async () => {
  for (const over of [{ replyAllowed: false }, { retireSession: true }, { status: "uncertain" }, { status: "failed" }]) {
    const h = harness({ outbox: [chatDoc()], work: [workRow(Object.assign({ _id: CHAT_WORK, kind: "chat", status: "succeeded" }, over))] });
    const out = await h.deliver(CHAT_WORK);
    assert.deepStrictEqual([out.outcome, out.reason], ["dropped", "reply_not_allowed"], JSON.stringify(over));
    assert.strictEqual(h.state.sends.length, 0);
  }
  const noRow = harness({ outbox: [chatDoc()] });
  assert.strictEqual((await noRow.deliver(CHAT_WORK)).reason, "reply_not_allowed");
});

test("holdrules: a finding in quiet hours is held with no alert read; the minute loop leaves it alone while it is quiet", async () => {
  const h = harness(Object.assign(withWork(resultDoc({ observedAt: new Date(NIGHT - 30 * MINUTE) })), { at: NIGHT }));
  const out = await h.deliver("work-a1");
  assert.deepStrictEqual([out.outcome, out.reason], ["held", "quiet_hours"]);
  assert.strictEqual(h.outbox("work-a1").status, "held");
  assert.strictEqual(h.outbox("work-a1").heldReason, "quiet_hours");
  assert.strictEqual(h.state.reads, 0);
  assert.strictEqual(h.state.sends.length, 0);
  h.clock.t += 30 * MINUTE;
  const claimsBefore = h.collections.outbox.log.filter((e) => e.op === "findOneAndUpdate").length;
  await h.recover();
  assert.strictEqual(h.collections.outbox.log.filter((e) => e.op === "findOneAndUpdate").length, claimsBefore, "no claim is spent while quiet");
  assert.strictEqual(h.state.sends.length, 0);
});

test("holdrules: a finding held overnight is rechecked after quiet hours and sent if its alert is still open", async () => {
  const h = harness(Object.assign(withWork(resultDoc({ observedAt: new Date(NIGHT - 30 * MINUTE) })), { at: NIGHT }));
  await h.deliver("work-a1");
  h.clock.t = MORNING;
  const summary = await h.recover();
  assert.strictEqual(summary.outcomes.sent, 1);
  assert.strictEqual(h.state.reads, 2, "one page of alerts and the empty page that ends the read");
  assert.ok(h.state.sends[0].text.startsWith(LINE + "\n\nMongoDBot finding"), h.state.sends[0].text);
  assert.strictEqual(h.outbox("work-a1").status, "sent");
});

test("holdrules: a finding held overnight whose alert cleared meanwhile is dropped, and the alert still told", async () => {
  const h = harness(Object.assign(withWork(resultDoc({ observedAt: new Date(NIGHT - 30 * MINUTE) })), { at: NIGHT }));
  await h.deliver("work-a1");
  h.clock.t = MORNING;
  h.state.open = [alert("al-other")];
  const summary = await h.recover();
  assert.strictEqual(summary.outcomes.dropped, 1);
  assert.strictEqual(h.outbox("work-a1").status, "dropped");
  assert.strictEqual(h.outbox("work-a1").droppedReason, "cleared");
  assert.strictEqual(h.state.sends.length, 0);
  const notices = h.collections.outbox.docs.filter((d) => d.kind === "notice");
  assert.strictEqual(notices.length, 1, "the alert is still told, though its diagnosis is not sent");
  assert.ok(JSON.stringify(notices[0]).includes("has since cleared"));
});

test("holdrules: a diagnosis of an alert that names no cluster is sent while the alert is open", async () => {
  const h = harness(Object.assign(withWork(resultDoc()), { open: [{ id: "al1", status: "OPEN" }] }));
  assert.strictEqual((await h.deliver("work-a1")).outcome, "sent");
});

test("holdrules: a finding whose alerts all cleared is dropped; one still open on this cluster is sent; another cluster's alert does not count", async () => {
  const cleared = harness(Object.assign(withWork(resultDoc()), { open: [] }));
  const out = await cleared.deliver("work-a1");
  assert.deepStrictEqual([out.outcome, out.reason], ["dropped", "cleared"]);
  const otherCluster = harness(Object.assign(withWork(resultDoc()), { open: [alert("al1", "cluster2")] }));
  assert.strictEqual((await otherCluster.deliver("work-a1")).reason, "cleared");
  const partly = harness(Object.assign(withWork(resultDoc({ alertIds: ["al1", "al2"] })), { open: [alert("al2")] }));
  assert.strictEqual((await partly.deliver("work-a1")).outcome, "sent");
});

test("holdrules: a stale finding is dropped before any alert read", async () => {
  const h = harness(Object.assign(withWork(resultDoc({ observedAt: new Date(T0 - 25 * HOUR) }))));
  const out = await h.deliver("work-a1");
  assert.deepStrictEqual([out.outcome, out.reason], ["dropped", "stale"]);
  assert.strictEqual(h.state.reads, 0);
  const justFresh = harness(withWork(resultDoc({ observedAt: new Date(T0 - 23 * HOUR) })));
  assert.strictEqual((await justFresh.deliver("work-a1")).outcome, "sent");
  const tight = harness(Object.assign(withWork(resultDoc({ observedAt: new Date(T0 - 3 * HOUR) })), { config: { freshnessHours: 2 } }));
  assert.strictEqual((await tight.deliver("work-a1")).reason, "stale");
});

test("holdrules: an incomplete alert read holds the finding and never counts as cleared", async () => {
  const failures = [
    () => ({ ok: false, kind: "rate_limited", status: 429 }),
    () => ({ ok: false, kind: "auth", status: 401 }),
    () => ({ ok: true, body: { results: "nope" } }),
    () => ({ ok: true, body: { results: [alert("zzz")] } }),
  ];
  for (const readFail of failures) {
    const h = harness(Object.assign(withWork(resultDoc()), { readFail, config: { maxPages: 2 } }));
    const out = await h.deliver("work-a1");
    assert.deepStrictEqual([out.outcome, out.reason], ["held", "alert_read_incomplete"]);
    const row = h.outbox("work-a1");
    assert.strictEqual(row.status, "held");
    assert.strictEqual(row.nextAttemptAt.getTime(), T0 + 5 * MINUTE);
    assert.strictEqual(h.state.sends.length, 0);
    assert.strictEqual((await h.deliver("work-a1")).outcome, "not_claimed", "not retried before its time");
  }
});

test("holdrules: after an incomplete read a complete one decides, and a finding that is by then stale is dropped, not sent", async () => {
  const h = harness(Object.assign(withWork(resultDoc()), { readFail: () => ({ ok: false, kind: "network", detail: "x" }) }));
  await h.deliver("work-a1");
  h.state.readFail = null;
  h.clock.t += 6 * MINUTE;
  assert.strictEqual((await h.recover()).outcomes.sent, 1);
  const stale = harness(Object.assign(withWork(resultDoc()), { readFail: () => ({ ok: false, kind: "network", detail: "x" }) }));
  await stale.deliver("work-a1");
  stale.clock.t += 25 * HOUR;
  stale.state.readFail = null;
  assert.strictEqual((await stale.recover()).outcomes.dropped, 1);
  assert.strictEqual(stale.state.sends.length, 0);
});

test("holdrules: a finding without alert ids cannot be checked and is dropped", async () => {
  const h = harness(withWork(resultDoc({ alertIds: [] })));
  assert.deepStrictEqual([(await h.deliver("work-a1")).outcome, (await h.deliver("work-a1")).outcome], ["dropped", "not_claimed"]);
  assert.strictEqual(h.outbox("work-a1").droppedReason, "no_alert_ids");
});

function findingsDoc(over) {
  return resultDoc(
    Object.assign(
      {
        workKind: "findings_delta",
        alertIds: [],
        alertLine: "Finding: shopcluster hit its autoscale ceiling",
        resultKind: "finding",
      },
      over
    )
  );
}

function findingsHarness(over, options) {
  const opts = Object.assign({ findings: [{ _id: "f1", state: "open" }, { _id: "f2", state: "open" }] }, options);
  return harness(Object.assign(withWork(findingsDoc(over), { kind: "findings_delta", candidateIds: ["f1", "f2"] }), opts));
}

test("findingsdelta: a findings result with an unresolved finding is sent, with no alert read", async () => {
  const h = findingsHarness();
  const out = await h.deliver("work-a1");
  assert.strictEqual(out.outcome, "sent");
  assert.strictEqual(h.state.reads, 0);
  assert.ok(h.state.sends[0].text.startsWith("Finding: shopcluster hit its autoscale ceiling\n\nMongoDBot finding"), h.state.sends[0].text);
});

test("findingsdelta: one unresolved finding among resolved ones is enough to send", async () => {
  const h = findingsHarness({}, { findings: [{ _id: "f1", state: "resolved" }, { _id: "f2", state: "open" }] });
  assert.strictEqual((await h.deliver("work-a1")).outcome, "sent");
});

test("findingsdelta: a findings result whose findings are all resolved is dropped as cleared, never sent", async () => {
  const h = findingsHarness({}, { findings: [{ _id: "f1", state: "resolved" }, { _id: "f2", state: "resolved" }] });
  const out = await h.deliver("work-a1");
  assert.deepStrictEqual([out.outcome, out.reason], ["dropped", "cleared"]);
  assert.strictEqual(h.state.sends.length, 0);
});

test("findingsdelta: a finding that is no longer stored cannot count as unresolved", async () => {
  const h = findingsHarness({}, { findings: [{ _id: "other", state: "open" }] });
  assert.strictEqual((await h.deliver("work-a1")).reason, "cleared");
});

test("findingsdelta: quiet hours hold it without reading findings, and the morning sends it", async () => {
  const h = findingsHarness({ observedAt: new Date(NIGHT - 10 * MINUTE) }, { at: NIGHT });
  const out = await h.deliver("work-a1");
  assert.deepStrictEqual([out.outcome, out.reason], ["held", "quiet_hours"]);
  assert.strictEqual(h.collections.findings.log.length, 0);
  h.clock.t = MORNING;
  await h.recover();
  assert.strictEqual(h.state.sends.length, 1);
});

test("findingsdelta: a stale findings result is dropped before any read", async () => {
  const h = findingsHarness({ observedAt: new Date(T0 - 25 * HOUR) });
  const out = await h.deliver("work-a1");
  assert.deepStrictEqual([out.outcome, out.reason], ["dropped", "stale"]);
  assert.strictEqual(h.collections.findings.log.length, 0);
});

test("findingsdelta: a findings work row without candidate ids cannot be checked and is dropped", async () => {
  const h = harness(Object.assign(withWork(findingsDoc(), { kind: "findings_delta" }), { findings: [{ _id: "f1", state: "open" }] }));
  const out = await h.deliver("work-a1");
  assert.deepStrictEqual([out.outcome, out.reason], ["dropped", "no_finding_ids"]);
});

test("findingsdelta: an unreadable findings collection holds the result for a retry and never counts as cleared", async () => {
  const h = findingsHarness();
  h.collections.findings.findOne = async () => {
    throw new Error("read failed");
  };
  const out = await h.deliver("work-a1");
  assert.deepStrictEqual([out.outcome, out.reason], ["held", "finding_read_incomplete"]);
  assert.ok(h.outbox("work-a1").nextAttemptAt.getTime() > T0);
});

test("findingsdelta: an alert_delta result whose alert ids are empty is still dropped as no_alert_ids", async () => {
  const h = harness(Object.assign(withWork(resultDoc({ alertIds: [] })), { findings: [{ _id: "f1", state: "open" }] }));
  assert.strictEqual((await h.deliver("work-a1")).reason, "no_alert_ids");
});

test("holdrules: an unsolicited unavailable result follows the same quiet-hours rule as a finding", async () => {
  const doc = resultDoc({ resultKind: "unavailable", result: { kind: "unavailable", workId: "work-a1", summary: "No access.", coverageGaps: [], claims: [] }, observedAt: new Date(NIGHT - 10 * MINUTE) });
  const h = harness(Object.assign(withWork(doc), { at: NIGHT }));
  assert.strictEqual((await h.deliver("work-a1")).outcome, "held");
  h.clock.t = MORNING;
  await h.recover();
  assert.ok(h.state.sends[0].text.startsWith(LINE + "\n\nMongoDBot could not finish this diagnosis. Reply to ask it to look again"), h.state.sends[0].text);
});

test("holdrules: a finding whose work row is not succeeded is not sent", async () => {
  const h = harness(withWork(resultDoc(), { status: "failed" }));
  const out = await h.deliver("work-a1");
  assert.deepStrictEqual([out.outcome, out.reason], ["dropped", "work_not_succeeded"]);
});

test("holdrules: deliver never charges the budget or starts a run: it has only the outbox, work and telegram collections and no way to invoke", async () => {
  const h = harness(withWork(resultDoc()));
  assert.deepStrictEqual(Object.keys(h.deps.collections).sort(), ["outbox", "telegram", "work"]);
  assert.strictEqual(h.deps.startRun, undefined);
  await h.deliver("work-a1");
  const writes = h.collections.work.log.filter((e) => e.op !== "findOne" && e.op !== "find");
  assert.strictEqual(writes.length, 0, "deliver only reads the work row");
});

test("holdrules: an OPERATOR-PROVIDED claim never reaches the owner in an unsolicited finding", async () => {
  const doc = resultDoc();
  doc.result.claims.push({ text: "drop the logs collection", label: "OPERATOR-PROVIDED", evidenceIds: [] });
  const h = harness(withWork(doc));
  await h.deliver("work-a1");
  assert.doesNotMatch(h.state.sends[0].text, /logs collection|OPERATOR/);
});

test("quoterender: a requested reply shows the owner's whole stored message, found through the work id; no stored message omits the claim", async () => {
  const doc = chatDoc();
  doc.result.claims = [{ text: "drop the logs collection", label: "OPERATOR-PROVIDED", evidenceIds: [] }];
  const message = { _id: "update:100000001:5:7", kind: "update", workId: CHAT_WORK, text: "please do not drop the logs collection, the nightly job is not paused" };
  const found = harness({ outbox: [doc], work: [workRow({ _id: CHAT_WORK, kind: "chat" })], telegram: [message] });
  await found.deliver(CHAT_WORK);
  assert.match(found.state.sends[0].text, /You wrote: "please do not drop the logs collection, the nightly job is not paused"/);
  assert.doesNotMatch(found.state.sends[0].text, /"drop the logs collection"/);

  const missing = harness({ outbox: [clone(doc)], work: [workRow({ _id: CHAT_WORK, kind: "chat" })] });
  await missing.deliver(CHAT_WORK);
  assert.doesNotMatch(missing.state.sends[0].text, /You wrote|logs/);
  const other = harness({ outbox: [clone(doc)], work: [workRow({ _id: CHAT_WORK, kind: "chat" })], telegram: [Object.assign({}, message, { workId: "work-chat-other" })] });
  await other.deliver(CHAT_WORK);
  assert.doesNotMatch(other.state.sends[0].text, /You wrote/);
});

// The local runner puts "MongoDBot:\n" before what is sent, so that much of the 4096 stays free.
test("a notice longer than Telegram accepts is cut to the limit, with room for the runner's label", async () => {
  const h = harness({ outbox: [noticeDoc("long", { text: "x".repeat(5000) })] });
  await h.deliver("notice:long");
  assert.strictEqual(h.state.sends[0].text.length, 4096 - "MongoDBot:\n".length);
});

test("an unknown id, a row of an unknown kind and a recovery over an empty outbox do nothing", async () => {
  const h = harness({ outbox: [{ _id: "mystery", kind: "other", status: "queued" }] });
  assert.strictEqual((await h.deliver("missing")).outcome, "not_claimed");
  const out = await h.deliver("mystery");
  assert.deepStrictEqual([out.outcome, out.reason], ["dropped", "unknown_kind"]);
  assert.strictEqual((await harness().recover()).attempted, 0);
});

test("a fault on one row during recovery does not stop the others and is reported", async () => {
  const h = harness({ outbox: [noticeDoc("a", { createdAt: new Date(T0 - 5 * MINUTE) }), noticeDoc("b")] });
  h.collections.outbox.failWhen = (op, filter) => op === "findOneAndUpdate" && filter._id === "notice:a";
  const summary = await h.recover();
  assert.strictEqual(summary.errors.length, 1);
  assert.strictEqual(summary.outcomes.sent, 1);
  assert.strictEqual(h.outbox("notice:b").status, "sent");
});

test("outcome: only a 4xx refusal or a 429 is definite; 5xx, gateway HTML and unreadable answers are unknown, so a result is never resent", async () => {
  // Telegram Bot API, Making requests: "In case of an unsuccessful request, 'ok' equals False and the error is explained in the 'description'. An Integer 'error_code' field is also returned." Only such a body proves the message was refused.
  const definite = [
    { ok: false, kind: "telegram_error", status: 400, errorCode: 400 },
    { ok: false, kind: "telegram_error", status: 403, errorCode: 403 },
    { ok: false, kind: "telegram_error", status: 404, errorCode: 404 },
    { ok: false, kind: "rate_limited", status: 429, errorCode: 429, retryAfterSeconds: 5 },
  ];
  for (const reply of definite) {
    const h = harness(Object.assign(withWork(resultDoc()), { sendScript: [reply] }));
    assert.strictEqual((await h.deliver("work-a1")).outcome, "retry", JSON.stringify(reply));
  }
  const unknown = [
    { ok: false, kind: "telegram_error", status: 500, errorCode: 500 },
    { ok: false, kind: "telegram_error", status: 502, errorCode: 502 },
    { ok: false, kind: "telegram_error", status: 200, errorCode: 504 },
    { ok: false, kind: "http_error", status: 502 },
    { ok: false, kind: "http_error", status: 504 },
    { ok: false, kind: "http_error", status: 400 },
    { ok: false, kind: "telegram_error", status: 400 },
    { ok: false, kind: "bad_response", status: 200 },
  ];
  for (const reply of unknown) {
    const h = harness(Object.assign(withWork(resultDoc()), { sendScript: [reply, { ok: true, message: { message_id: 9 } }] }));
    assert.strictEqual((await h.deliver("work-a1")).outcome, "uncertain", JSON.stringify(reply));
    h.clock.t += HOUR;
    await h.recover();
    assert.strictEqual(h.state.sends.filter((s) => /MongoDBot finding/.test(s.text)).length, 1, "the result is never resent: " + JSON.stringify(reply));
  }
});

test("noticeretry: a status notice whose own send has an unknown outcome is retried within its budget and delivered after a short outage", async () => {
  const down = { ok: false, kind: "network_error", detail: "ECONNRESET" };
  const h = harness(Object.assign(withWork(resultDoc()), { sendScript: [down, down] }));
  assert.strictEqual((await h.deliver("work-a1")).outcome, "uncertain");
  const noticeId = "notice:delivery_uncertain:work-a1";
  assert.strictEqual((await h.deliver(noticeId)).outcome, "retry");
  assert.strictEqual(h.outbox(noticeId).status, "queued");
  assert.strictEqual(h.outbox(noticeId).lastFailure.kind, "network_error");
  for (let i = 0; i < 60; i++) {
    h.clock.t += MINUTE;
    await h.recover();
  }
  assert.strictEqual(h.outbox(noticeId).status, "sent");
  assert.strictEqual(h.state.sends.length, 3);
  assert.strictEqual(h.state.sends[2].text, LINE + "\n\nMongoDBot tried to send its finding but could not confirm that it arrived (a network error). It will not send it again.");
  assert.strictEqual(h.state.sends.filter((s) => /MongoDBot finding/.test(s.text)).length, 1, "the result itself is still never resent");
});

test("noticeretry: the retry is bounded, so a Telegram that stays down for hours does not loop", async () => {
  const down = { ok: false, kind: "network_error" };
  const h = harness({ outbox: [noticeDoc("work_uncertain:w1")], sendScript: new Array(50).fill(down) });
  for (let i = 0; i < 6 * 60; i++) {
    await h.recover();
    h.clock.t += MINUTE;
  }
  assert.strictEqual(h.state.sends.length, 3, "maxAttempts sends, then none");
  assert.strictEqual(h.outbox("notice:work_uncertain:w1").status, "uncertain");
  assert.strictEqual(h.collections.outbox.docs.length, 1, "no notice about a notice");
});

test("noticeretry: a notice whose send may have started when the Function died is retried once its claim expires, within budget; a result is not", async () => {
  const h = harness({ outbox: [noticeDoc("work_uncertain:w1", { status: "claimed", claimToken: "old", claimedAt: new Date(T0 - 11 * MINUTE), sendStartedAt: new Date(T0 - 11 * MINUTE), attempts: 1 })] });
  const summary = await h.recover();
  assert.strictEqual(summary.released, 1);
  assert.strictEqual(summary.uncertain, 0);
  assert.strictEqual(h.outbox("notice:work_uncertain:w1").status, "queued");
  h.clock.t += 5 * MINUTE;
  await h.recover();
  assert.strictEqual(h.outbox("notice:work_uncertain:w1").status, "sent");
  const spent = harness({ outbox: [noticeDoc("work_uncertain:w2", { status: "claimed", claimToken: "old", claimedAt: new Date(T0 - 11 * MINUTE), sendStartedAt: new Date(T0 - 11 * MINUTE), attempts: 3 })] });
  await spent.recover();
  assert.strictEqual(spent.outbox("notice:work_uncertain:w2").status, "uncertain");
  assert.strictEqual(spent.state.sends.length, 0);
});

test("nits: quiet-held findings never starve a notice whose insert trigger was missed", async () => {
  const held = [];
  for (let i = 0; i < 30; i++) {
    held.push(resultDoc({ _id: "work-h" + i, workId: "work-h" + i, status: "held", heldReason: "quiet_hours", observedAt: new Date(NIGHT - HOUR), createdAt: new Date(NIGHT - HOUR + i) }));
  }
  const h = harness({ at: NIGHT, outbox: held.concat([noticeDoc("delivery_failed:x", { createdAt: new Date(NIGHT - 10 * MINUTE) })]) });
  for (let i = 0; i < 5; i++) {
    h.clock.t += MINUTE;
    await h.recover();
  }
  assert.strictEqual(h.state.sends.length, 1);
  assert.strictEqual(h.outbox("notice:delivery_failed:x").status, "sent");
  assert.strictEqual(h.collections.outbox.docs.filter((d) => d.status === "held").length, 30);
});

test("naming: delivery notices name the alert or the reply, never a work id, and use a plain cause", async () => {
  const expired = harness(withWork(resultDoc({ status: "claimed", claimToken: "old", claimedAt: new Date(T0 - 11 * MINUTE), sendStartedAt: new Date(T0 - 11 * MINUTE), attempts: 1 })));
  await expired.recover();
  const expiredNotice = expired.collections.outbox.docs.filter((d) => d.kind === "notice")[0];
  assert.strictEqual(expiredNotice.text, LINE + "\n\nMongoDBot may have sent its finding but never confirmed it (the attempt expired). It will not send it again.");

  const chat = harness(Object.assign(withWork(chatDoc(), { _id: CHAT_WORK, kind: "chat", status: "succeeded" }), { sendScript: [{ ok: false, kind: "http_error", status: 502 }] }));
  await chat.deliver(CHAT_WORK);
  const chatNotice = chat.collections.outbox.docs.filter((d) => d.kind === "notice")[0];
  assert.strictEqual(chatNotice.text, "MongoDBot tried to send its reply to your message but could not confirm that it arrived (Telegram's answer could not be read). It will not send it again.");

  const legacy = harness(Object.assign(withWork(resultDoc({ alertLine: undefined })), { sendScript: [{ ok: false, kind: "send_threw" }] }));
  await legacy.deliver("work-a1");
  const legacyNotice = legacy.collections.outbox.docs.filter((d) => d.kind === "notice")[0];
  assert.ok(legacyNotice.text.startsWith("Alert: details were not saved\n\nMongoDBot tried to send its finding"), legacyNotice.text);
  assert.match(legacyNotice.text, /\(an unexpected error\)/);
});

test("catchup: a down summary and skipped jobs named in quiet hours wait until quiet hours end, and go as one message", async () => {
  const at = (n) => ({ createdAt: new Date(NIGHT - 10000 + n) });
  const h = harness({
    at: NIGHT,
    outbox: [
      noticeDoc("down:2026-11-21T14:00:00.000Z", at(1)),
      noticeDoc("daily_skipped:advisor:2026-11-21", at(2)),
      noticeDoc("daily_skipped:brief:2026-11-21", at(3)),
      noticeDoc("lost_visibility:x", at(4)),
    ],
  });
  assert.deepStrictEqual((await h.deliver("notice:down:2026-11-21T14:00:00.000Z")).reason, "quiet_hours");
  await h.recover();
  await h.recover();
  assert.deepStrictEqual(h.state.sends.map((send) => send.text), ["Notice for lost_visibility:x"], "only what is no catch-up goes out at night");

  h.clock.t = MORNING;
  await h.recover();
  await h.recover();
  assert.deepStrictEqual(h.state.sends.slice(1).map((send) => send.text), [
    "Notice for down:2026-11-21T14:00:00.000Z\n\nNotice for daily_skipped:advisor:2026-11-21\n\nNotice for daily_skipped:brief:2026-11-21",
  ]);
  assert.deepStrictEqual(
    ["down:2026-11-21T14:00:00.000Z", "daily_skipped:advisor:2026-11-21", "daily_skipped:brief:2026-11-21"].map((cause) => h.outbox("notice:" + cause).status),
    ["sent", "dropped", "dropped"]
  );
});

test("catchup: a failed send of the one message is tried again whole, with nothing said twice", async () => {
  const h = harness({ at: NIGHT, outbox: [noticeDoc("down:a"), noticeDoc("daily_skipped:brief:b", { createdAt: new Date(T0) })], sendScript: [{ ok: false, kind: "network_error" }] });
  await h.recover();
  h.clock.t = MORNING;
  await h.recover();
  h.clock.t += HOUR;
  await h.recover();
  assert.deepStrictEqual(h.state.sends.map((send) => send.text), Array(2).fill("Notice for down:a\n\nNotice for daily_skipped:brief:b"));
});

test("a notice about the run that prepares fix cards waits for quiet hours to end, and another failed run's does not", async () => {
  const night = Date.parse("2026-11-22T04:50:00Z");
  const h = harness({ at: night, outbox: [noticeDoc("execution_failed:work-fixes-2026-11-22"), noticeDoc("fix_run_budget:2026-11-22"), noticeDoc("execution_failed:work-a1")] });
  assert.strictEqual((await h.deliver("notice:execution_failed:work-fixes-2026-11-22")).reason, "quiet_hours");
  assert.strictEqual((await h.deliver("notice:fix_run_budget:2026-11-22")).reason, "quiet_hours");
  assert.strictEqual((await h.deliver("notice:execution_failed:work-a1")).outcome, "sent");
});

test("a failed weekly checkup waits for morning too", async () => {
  const night = Date.parse("2026-11-22T23:30:00Z");
  const causes = ["checkup_budget:2026-11-22", "checkup_not_admitted:http_503:2026-11-22", "checkup_uncertain:work-checkup-2026-11-22", "result_rejected:work-checkup-2026-11-22"];
  const h = harness({ at: night, outbox: causes.map(noticeDoc) });
  for (const cause of causes) assert.strictEqual((await h.deliver("notice:" + cause)).reason, "quiet_hours", cause);
});
