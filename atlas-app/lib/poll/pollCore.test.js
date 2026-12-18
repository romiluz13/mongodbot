"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { runPoll } = require("./pollCore");
const { clone, fakeCollection } = require("./pollTestSupport");

const OWNER = 100000001;
const BOT = 8000000001;
const T0 = Date.parse("2026-11-21T10:00:00Z");
const MINUTE = 60 * 1000;
const CONFIG = { chatId: OWNER, userId: OWNER };
const ZONE = { timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" };

function update(id, text, overrides) {
  const base = {
    update_id: id,
    message: {
      message_id: id - 100000000,
      from: { id: OWNER, is_bot: false, first_name: "Dana", username: "dana" },
      chat: { id: OWNER, type: "private", first_name: "Dana", username: "dana" },
      date: 1732147200,
      text,
    },
  };
  return Object.assign(base, overrides || {});
}

function harness(options) {
  const opts = options || {};
  const clock = { t: T0 };
  const collections = { telegram: fakeCollection("telegram"), work: fakeCollection("work") };
  const notices = [];
  const server = {
    queue: [],
    calls: [],
    failure: null,
    getMeCalls: 0,
    getMeReply: null,
    holdNext: null,
    push() {
      Array.prototype.slice.call(arguments).forEach((item) => server.queue.push(clone(item)));
    },
    expireAll() {
      server.queue = [];
    },
  };
  const sent = [];
  const telegramApi = {
    async getUpdates(params) {
      server.calls.push(clone(params));
      let reply;
      if (server.failure) reply = clone(server.failure);
      else {
        if (params.offset !== undefined) server.queue = server.queue.filter((item) => item.update_id >= params.offset);
        reply = { ok: true, updates: clone(server.queue.slice(0, params.limit || 100)) };
      }
      if (server.holdNext) {
        const gate = server.holdNext;
        server.holdNext = null;
        await gate;
      }
      return reply;
    },
    async sendMessage(params) {
      sent.push(clone(params));
      return { ok: true, message: { message_id: 1 } };
    },
    async getMe() {
      server.getMeCalls += 1;
      return server.getMeReply ? clone(server.getMeReply) : { ok: true, bot: { id: BOT, is_bot: true, first_name: "MongoDBot", username: "mongodbot_bot" } };
    },
  };
  const startRunCalls = [];
  const env = {
    during: null,
    noticeFailures: 0,
    outcome(input, n) {
      return { state: "started", executionId: "exec-" + n, sessionId: input.sessionId || "plat-" + n };
    },
  };
  async function startRun(input) {
    if (env.during) await env.during(input);
    const call = clone(input);
    call.workAtCall = await collections.work.findOne({ _id: input.workId });
    call.chatAtCall = await collections.telegram.findOne({ _id: "chat:" + OWNER });
    startRunCalls.push(call);
    const outcome = env.outcome(input, startRunCalls.length);
    if (outcome.state === "started") {
      await collections.work.updateOne(
        { _id: input.workId, status: "pending" },
        { $set: { status: "invoked", executionId: outcome.executionId, sessionId: outcome.sessionId } }
      );
    }
    return outcome;
  }
  const noticeCalls = [];
  async function emitNotice(notice) {
    noticeCalls.push(clone(notice));
    if (env.noticeFailures > 0) {
      env.noticeFailures -= 1;
      throw new Error("injected notice failure");
    }
    if (!notices.some((item) => item.cause === notice.cause)) notices.push(clone(notice));
  }
  function run(holderId, extra) {
    return runPoll(
      Object.assign(
        {
          config: Object.assign({}, CONFIG, opts.config && opts.config.utcOffsetMinutes !== undefined ? {} : ZONE, opts.config),
          collections,
          now: () => clock.t,
          holderId: holderId || "run-1",
          telegramApi,
          startRun,
          emitNotice,
        },
        extra
      )
    );
  }
  async function finish(workId, status, extra) {
    await collections.work.updateOne({ _id: workId }, { $set: Object.assign({ status }, extra || {}) });
  }
  function doc(id) {
    return collections.telegram.docs.find((item) => item._id === id) || null;
  }
  return { clock, collections, notices, noticeCalls, server, sent, startRunCalls, env, run, finish, doc, telegramApi };
}

test("foreign chat or sender ids are rejected and recorded, never invoked", async () => {
  const h = harness();
  h.server.push(
    update(100000010, "hi from a stranger", {
      message: { message_id: 1, from: { id: 555, is_bot: false }, chat: { id: 555, type: "private" }, date: 1, text: "hi from a stranger" },
    }),
    update(100000011, "owner id in a group", {
      message: { message_id: 2, from: { id: OWNER, is_bot: false }, chat: { id: -100123, type: "group" }, date: 1, text: "owner id in a group" },
    }),
    update(100000012, "right chat, other sender", {
      message: { message_id: 3, from: { id: 777, is_bot: false }, chat: { id: OWNER, type: "private" }, date: 1, text: "right chat, other sender" },
    }),
    update(100000013, "bot with owner ids", {
      message: { message_id: 4, from: { id: OWNER, is_bot: true }, chat: { id: OWNER, type: "private" }, date: 1, text: "bot with owner ids" },
    }),
    { update_id: 100000014, edited_message: { message_id: 5, chat: { id: OWNER, type: "private" }, date: 1, text: "edit" } },
    update(100000015, "", { message: { message_id: 6, from: { id: OWNER, is_bot: false }, chat: { id: OWNER, type: "private" }, date: 1 } })
  );
  const result = await h.run();
  assert.strictEqual(h.startRunCalls.length, 0);
  assert.strictEqual(h.sent.length, 0);
  assert.strictEqual(result.rejected, 4);
  assert.strictEqual(result.ignored, 2);
  const reasons = ["update:555:100000010:1", "update:-100123:100000011:2", "update:100000001:100000012:3", "update:100000001:100000013:4", "update:100000014", "update:100000001:100000015:6"].map((key) => {
    const d = h.doc(key);
    return [d.status, d.reason];
  });
  assert.deepStrictEqual(reasons, [
    ["rejected", "foreign_chat"],
    ["rejected", "foreign_chat"],
    ["rejected", "foreign_sender"],
    ["rejected", "foreign_sender"],
    ["ignored", "not_a_message"],
    ["ignored", "no_text"],
  ]);
  assert.strictEqual(h.doc("update:555:100000010:1").chatId, 555);
  assert.strictEqual(h.doc("update:100000001:100000012:3").fromId, 777);
  assert.strictEqual(JSON.stringify(h.collections.telegram.docs).indexOf("hi from a stranger"), -1);
});

test("a message from the owner's private chat and sender is staged and invoked", async () => {
  const h = harness();
  h.server.push(update(100000020, "what is wrong with my cluster?"));
  const result = await h.run();
  assert.strictEqual(result.staged, 1);
  assert.strictEqual(h.startRunCalls.length, 1);
  assert.strictEqual(h.startRunCalls[0].message, "what is wrong with my cluster?");
  assert.strictEqual(h.startRunCalls[0].userId, "owner");
});

test("the offset advances to the highest update_id plus one, and the next fetch uses it", async () => {
  const h = harness();
  h.server.push(update(100000030, "one"), update(100000031, "two"));
  await h.run();
  assert.strictEqual(h.server.calls[0].offset, undefined);
  assert.strictEqual(h.doc("poller").offset, 100000032);
  h.clock.t += MINUTE;
  await h.run("run-2");
  assert.strictEqual(h.server.calls[1].offset, 100000032);
});

test("a crash between fetch and staging leaves the offset alone; the re-fetch loses and duplicates nothing", async () => {
  const h = harness();
  h.server.push(update(100000040, "first"), update(100000041, "second"));
  h.collections.telegram.failWhen = (op, filter) => op === "updateOne" && filter._id === "update:100000001:100000041:41";
  await assert.rejects(h.run(), /injected telegram\.updateOne failure/);
  assert.notStrictEqual(h.doc("poller").offset, 100000042);
  assert.strictEqual(h.startRunCalls.length, 0);

  h.collections.telegram.failWhen = null;
  h.clock.t += 6 * MINUTE;
  await h.run("run-2");
  assert.strictEqual(h.server.calls[1].offset, undefined);
  const staged = h.collections.telegram.docs.filter((item) => item.kind === "update");
  assert.deepStrictEqual(staged.map((item) => item._id).sort(), ["update:100000001:100000040:40", "update:100000001:100000041:41"]);
  assert.strictEqual(h.doc("poller").offset, 100000042);
});

test("a crash after staging but before the offset write re-fetches and neither duplicates nor re-invokes", async () => {
  const h = harness();
  h.server.push(update(100000050, "only one"));
  h.collections.telegram.failWhen = (op, filter, upd) => op === "updateOne" && upd.$set && upd.$set.offset !== undefined;
  await assert.rejects(h.run(), /injected telegram\.updateOne failure/);
  assert.strictEqual(h.startRunCalls.length, 0);

  h.collections.telegram.failWhen = null;
  h.clock.t += 6 * MINUTE;
  await h.run("run-2");
  assert.strictEqual(h.collections.telegram.docs.filter((item) => item.kind === "update").length, 1);
  assert.strictEqual(h.startRunCalls.length, 1);
  assert.strictEqual(h.doc("poller").offset, 100000051);
});

function deferred() {
  let release;
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

test("two overlapping runs: only the lease holder polls", async () => {
  const h = harness();
  h.server.push(update(100000060, "hello"));
  const gate = deferred();
  h.server.holdNext = gate.promise;
  const first = h.run("run-A");
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(h.server.calls.length, 1);

  h.clock.t += MINUTE;
  const second = await h.run("run-B");
  assert.strictEqual(second.cause, "lease_held");
  assert.strictEqual(h.server.calls.length, 1);
  assert.strictEqual(h.startRunCalls.length, 0);

  gate.release();
  const firstResult = await first;
  assert.strictEqual(firstResult.staged, 1);
  assert.strictEqual(h.startRunCalls.length, 1);
});

test("a finished run frees the lease; a crashed holder's lease blocks others only until it expires", async () => {
  const h = harness();
  await h.run("run-A");
  h.clock.t += MINUTE;
  const next = await h.run("run-B");
  assert.notStrictEqual(next.cause, "lease_held");

  await h.collections.telegram.updateOne(
    { _id: "poller" },
    { $set: { leaseHolder: "dead", leaseExpiresAt: new Date(h.clock.t + 300 * 1000) } }
  );
  h.clock.t += MINUTE;
  assert.strictEqual((await h.run("run-C")).cause, "lease_held");
  h.clock.t += 300 * 1000;
  assert.notStrictEqual((await h.run("run-D")).cause, "lease_held");
});

test("a run whose lease expired and was taken over cannot advance the offset or invoke", async () => {
  const h = harness();
  h.server.push(update(100000070, "late"));
  const gate = deferred();
  h.server.holdNext = gate.promise;
  const stale = h.run("run-A");
  await new Promise((resolve) => setImmediate(resolve));

  h.clock.t += 6 * MINUTE;
  await h.run("run-B");
  assert.strictEqual(h.startRunCalls.length, 1);
  assert.strictEqual(h.doc("poller").offset, 100000071);

  h.server.push(update(100000072, "after the takeover"));
  h.clock.t += MINUTE;
  await h.run("run-C");
  assert.strictEqual(h.doc("poller").offset, 100000073);

  gate.release();
  const result = await stale;
  assert.strictEqual(result.cause, "lease_lost");
  assert.strictEqual(h.startRunCalls.length, 1);
  assert.strictEqual(h.doc("poller").offset, 100000073);
});

test("a second message waits for the first turn to finish", async () => {
  const h = harness();
  h.server.push(update(100000080, "first"), update(100000081, "second"));
  await h.run("run-1");
  assert.deepStrictEqual(h.startRunCalls.map((call) => call.message), ["first"]);
  assert.strictEqual(h.doc("update:100000001:100000081:81").status, "staged");

  for (let i = 2; i <= 4; i++) {
    h.clock.t += MINUTE;
    const result = await h.run("run-" + i);
    assert.strictEqual(result.turn, "waiting");
  }
  assert.deepStrictEqual(h.startRunCalls.map((call) => call.message), ["first"]);

  await h.finish("work-chat-100000001:100000080:80", "succeeded");
  h.clock.t += MINUTE;
  await h.run("run-5");
  assert.deepStrictEqual(h.startRunCalls.map((call) => call.message), ["first", "second"]);
  assert.strictEqual(h.doc("update:100000001:100000080:80").status, "done");
});

test("the turn is claimed and the work item exists before the run is started", async () => {
  const h = harness();
  h.server.push(update(100000090, "ping"));
  await h.run();
  const call = h.startRunCalls[0];
  assert.strictEqual(call.workId, "work-chat-100000001:100000090:90");
  assert.strictEqual(call.workAtCall.status, "pending");
  assert.strictEqual(call.chatAtCall.activeWorkId, "work-chat-100000001:100000090:90");
  assert.strictEqual(h.doc("update:100000001:100000090:90").status, "dispatched");
});

test("a finished message is never invoked again, and a failed or uncertain turn is released too", async () => {
  const h = harness();
  h.server.push(update(100000100, "a"), update(100000101, "b"), update(100000102, "c"));
  await h.run("run-1");
  await h.finish("work-chat-100000001:100000100:100", "failed");
  h.clock.t += MINUTE;
  await h.run("run-2");
  await h.finish("work-chat-100000001:100000101:101", "uncertain", { reason: "stale_pending" });
  h.clock.t += MINUTE;
  await h.run("run-3");
  h.clock.t += MINUTE;
  await h.run("run-4");
  assert.deepStrictEqual(h.startRunCalls.map((call) => call.message), ["a", "b", "c"]);
});

test("the first turn sends no session id; the platform-returned one is reused by the next turn", async () => {
  const h = harness();
  h.server.push(update(100000110, "one"), update(100000111, "two"), update(100000112, "three"));
  await h.run("run-1");
  assert.strictEqual(h.startRunCalls[0].sessionId, undefined);

  await h.finish("work-chat-100000001:100000110:110", "succeeded");
  h.clock.t += MINUTE;
  await h.run("run-2");
  assert.strictEqual(h.startRunCalls[1].sessionId, "plat-1");
  assert.strictEqual(h.collections.work.docs.find((item) => item._id === "work-chat-100000001:100000111:111").sessionId, "plat-1");

  const original = h.env.outcome;
  h.env.outcome = () => ({ state: "started", executionId: "exec-x", sessionId: "plat-renewed" });
  await h.finish("work-chat-100000001:100000111:111", "succeeded");
  h.clock.t += MINUTE;
  await h.run("run-3");
  h.env.outcome = original;
  assert.strictEqual(h.startRunCalls[2].sessionId, "plat-1");
  await h.finish("work-chat-100000001:100000112:112", "succeeded");
  h.server.push(update(100000113, "four"));
  h.clock.t += MINUTE;
  await h.run("run-4");
  assert.strictEqual(h.startRunCalls[3].sessionId, "plat-renewed");
});

test("a failed turn keeps the session; an uncertain turn retires it", async () => {
  const h = harness();
  h.server.push(update(100000120, "a"), update(100000121, "b"), update(100000122, "c"));
  await h.run("run-1");
  await h.finish("work-chat-100000001:100000120:120", "failed");
  h.clock.t += MINUTE;
  await h.run("run-2");
  assert.strictEqual(h.startRunCalls[1].sessionId, "plat-1");
  await h.finish("work-chat-100000001:100000121:121", "uncertain", { reason: "stale_pending" });
  h.clock.t += MINUTE;
  await h.run("run-3");
  assert.strictEqual(h.startRunCalls[2].sessionId, undefined);
});

const DEADLINE = 15 * MINUTE;

test("a turn unresolved at the deadline records one visible timeout, retires the session and releases the next turn fresh", async () => {
  const h = harness();
  h.server.push(update(100000130, "first"));
  await h.run("run-1");
  h.server.push(update(100000131, "second"));
  h.clock.t += DEADLINE - MINUTE;
  assert.strictEqual((await h.run("run-2")).turn, "waiting");
  assert.strictEqual(h.noticeCalls.length, 0);
  assert.strictEqual(h.startRunCalls.length, 1);

  h.clock.t += MINUTE;
  const result = await h.run("run-3");
  assert.strictEqual(result.turn, "started");
  assert.deepStrictEqual(h.startRunCalls.map((call) => call.message), ["first", "second"]);
  assert.strictEqual(h.startRunCalls[1].sessionId, undefined);
  assert.strictEqual(h.noticeCalls.length, 1);
  assert.strictEqual(h.noticeCalls[0].cause, "chat_turn_timeout:work-chat-100000001:100000130:130");
  assert.match(h.noticeCalls[0].text, /Your message from 2024-11-21 02:00 Israel time got no answer/);
  assert.match(h.noticeCalls[0].text, /15 minutes/);
  const timedOut = h.collections.work.docs.find((item) => item._id === "work-chat-100000001:100000130:130");
  assert.strictEqual(timedOut.status, "uncertain");
  assert.strictEqual(timedOut.reason, "chat_turn_timeout");
  assert.strictEqual(timedOut.replyAllowed, false);

  for (let i = 4; i <= 6; i++) {
    h.clock.t += MINUTE;
    await h.run("run-" + i);
  }
  assert.strictEqual(h.noticeCalls.length, 1);
  assert.strictEqual(h.startRunCalls.filter((call) => call.workId === "work-chat-100000001:100000130:130").length, 1);
  assert.strictEqual(h.sent.length, 0);
});

test("a late result is kept for inspection only: never sent, never written back to the chat session", async () => {
  const h = harness();
  h.server.push(update(100000140, "slow"), update(100000141, "next"), update(100000142, "after"));
  await h.run("run-1");
  h.clock.t += DEADLINE;
  await h.run("run-2");
  assert.strictEqual(h.startRunCalls[1].sessionId, undefined);

  await h.finish("work-chat-100000001:100000140:140", "succeeded", { sessionId: "late-session", result: { kind: "reply", summary: "late" } });
  await h.finish("work-chat-100000001:100000141:141", "succeeded");
  h.clock.t += MINUTE;
  await h.run("run-3");
  assert.strictEqual(h.startRunCalls[2].message, "after");
  assert.strictEqual(h.startRunCalls[2].sessionId, "plat-2");
  assert.strictEqual(h.sent.length, 0);
});

test("a claimed turn whose run never started also times out, and is not re-POSTed", async () => {
  const h = harness();
  h.server.push(update(100000150, "lost"), update(100000151, "next"));
  h.collections.telegram.failWhen = (op, filter, upd) => op === "updateOne" && filter._id === "update:100000001:100000150:150" && upd.$set && upd.$set.status === "dispatched";
  await assert.rejects(h.run("run-1"), /injected/);
  h.collections.telegram.failWhen = null;
  assert.strictEqual(h.startRunCalls.length, 0);

  h.clock.t += 6 * MINUTE;
  assert.strictEqual((await h.run("run-2")).turn, "waiting");
  h.clock.t += DEADLINE;
  await h.run("run-3");
  assert.deepStrictEqual(h.startRunCalls.map((call) => call.message), ["next"]);
  assert.strictEqual(h.noticeCalls.length, 1);
  assert.strictEqual(h.collections.work.docs.find((item) => item._id === "work-chat-100000001:100000150:150").status, "uncertain");
});

test("a result that lands just as the deadline passes wins: no timeout, session kept", async () => {
  const h = harness();
  h.server.push(update(100000160, "photo finish"), update(100000161, "next"));
  await h.run("run-1");
  h.clock.t += DEADLINE;
  const realFindOne = h.collections.work.findOne;
  h.collections.work.findOne = async function (filter) {
    const found = await realFindOne.call(h.collections.work, filter);
    h.collections.work.findOne = realFindOne;
    await h.finish("work-chat-100000001:100000160:160", "succeeded");
    return found;
  };
  await h.run("run-2");
  assert.strictEqual(h.noticeCalls.length, 0);
  assert.strictEqual(h.startRunCalls[1].message, "next");
  assert.strictEqual(h.startRunCalls[1].sessionId, "plat-1");
  assert.strictEqual(h.collections.work.docs.find((item) => item._id === "work-chat-100000001:100000160:160").status, "succeeded");
});

test("the deadline is configurable through chatTurnDeadlineMinutes", async () => {
  const h = harness({ config: { chatTurnDeadlineMinutes: 2 } });
  h.server.push(update(100000170, "quick"), update(100000171, "next"));
  await h.run("run-1");
  h.clock.t += 2 * MINUTE - 1;
  assert.strictEqual((await h.run("run-2")).turn, "waiting");
  h.clock.t += 1;
  assert.strictEqual((await h.run("run-3")).turn, "started");
});

test("a run the gateway did not admit is failed, noticed once and its turn released; the message is not retried", async () => {
  const h = harness();
  h.env.outcome = () => ({ state: "not_admitted", reason: "http_status", status: 503 });
  h.server.push(update(100000180, "lost one"), update(100000181, "next"));
  const first = await h.run("run-1");
  assert.strictEqual(first.turn, "failed");
  const failed = h.collections.work.docs.find((item) => item._id === "work-chat-100000001:100000180:180");
  assert.strictEqual(failed.status, "failed");
  assert.strictEqual(failed.reason, "http_status");
  assert.strictEqual(failed.replyAllowed, false);
  assert.strictEqual(h.noticeCalls.length, 1);
  assert.strictEqual(h.noticeCalls[0].cause, "chat_turn_not_admitted:work-chat-100000001:100000180:180");
  assert.strictEqual(
    h.noticeCalls[0].text,
    "Your message did not reach MongoDBot's agent: Agent Engine answered with an error (HTTP 503). It was not answered and will not be retried. Please send it again."
  );

  h.env.outcome = (input) => ({ state: "started", executionId: "exec-ok", sessionId: "plat-ok" });
  h.clock.t += MINUTE;
  await h.run("run-2");
  h.clock.t += MINUTE;
  await h.run("run-3");
  assert.deepStrictEqual(h.startRunCalls.map((call) => call.message), ["lost one", "next"]);
  assert.strictEqual(h.noticeCalls.length, 1);
});

test("an uncertain or thrown start is noticed once, retires the session, releases the turn and is never re-POSTed", async () => {
  const h = harness();
  h.server.push(update(100000190, "a"), update(100000191, "b"), update(100000192, "c"));
  await h.run("run-1");
  await h.finish("work-chat-100000001:100000190:190", "succeeded");
  h.env.outcome = () => ({ state: "uncertain", reason: "idle_timeout", executionId: "exec-maybe" });
  h.clock.t += MINUTE;
  const second = await h.run("run-2");
  assert.strictEqual(second.turn, "uncertain");
  const maybe = h.collections.work.docs.find((item) => item._id === "work-chat-100000001:100000191:191");
  assert.strictEqual(maybe.status, "uncertain");
  assert.strictEqual(maybe.reason, "idle_timeout");
  assert.strictEqual(maybe.executionId, "exec-maybe");
  assert.strictEqual(maybe.replyAllowed, false);
  assert.strictEqual(h.noticeCalls.length, 1);
  assert.strictEqual(h.noticeCalls[0].cause, "chat_turn_uncertain:work-chat-100000001:100000191:191");

  h.env.outcome = () => {
    throw new Error("socket exploded");
  };
  h.clock.t += MINUTE;
  const third = await h.run("run-3");
  assert.strictEqual(third.turn, "uncertain");
  assert.strictEqual(h.startRunCalls[2].sessionId, undefined);
  assert.match(h.collections.work.docs.find((item) => item._id === "work-chat-100000001:100000192:192").reason, /socket exploded/);

  h.clock.t += MINUTE;
  await h.run("run-4");
  assert.strictEqual(h.startRunCalls.length, 3);
  assert.strictEqual(h.noticeCalls.length, 2);
});

test("when Telegram is unreachable the deadline and releases still run", async () => {
  const h = harness();
  h.server.push(update(100000200, "waiting"), update(100000201, "next"));
  await h.run("run-1");
  h.server.failure = { ok: false, kind: "network_error", detail: "down" };
  h.clock.t += DEADLINE;
  const result = await h.run("run-2");
  assert.strictEqual(result.cause, "updates_unavailable");
  assert.strictEqual(result.kind, "network_error");
  assert.strictEqual(result.turn, "started");
  assert.strictEqual(h.noticeCalls.length, 1);
  assert.strictEqual(h.doc("poller").offset, 100000202);
});

test("a rate-limited fetch waits for retry_after before asking Telegram again", async () => {
  const h = harness();
  h.server.failure = { ok: false, kind: "rate_limited", status: 429, errorCode: 429, retryAfterSeconds: 90 };
  const limited = await h.run("run-1");
  assert.strictEqual(limited.cause, "updates_unavailable");
  assert.strictEqual(limited.retryAfterSeconds, 90);
  h.server.failure = null;

  h.clock.t += MINUTE;
  const waiting = await h.run("run-2");
  assert.strictEqual(waiting.cause, "backoff");
  assert.strictEqual(h.server.calls.length, 1);

  h.clock.t += MINUTE;
  const polled = await h.run("run-3");
  assert.strictEqual(polled.cause, "polled");
  assert.strictEqual(h.server.calls.length, 2);
});

test("the last run is recorded on the poller document", async () => {
  const h = harness();
  h.server.push(update(100000210, "hi"));
  await h.run("run-1");
  const last = h.doc("poller").lastRun;
  assert.strictEqual(last.cause, "polled");
  assert.strictEqual(last.staged, 1);
  assert.strictEqual(last.turn, "started");
  assert.strictEqual(last.at.getTime(), T0);
});

test("the turn claim is atomic: a stale view of an idle chat cannot start a second turn", async () => {
  const h = harness();
  h.server.push(update(100000220, "first"), update(100000221, "second"));
  await h.run("run-1");
  const realFindOne = h.collections.telegram.findOne;
  h.collections.telegram.findOne = async function (filter) {
    const found = await realFindOne.call(h.collections.telegram, filter);
    if (filter._id === "chat:" + OWNER) {
      h.collections.telegram.findOne = realFindOne;
      return Object.assign({}, found, { activeWorkId: null, activeUpdateId: null, activeSince: null });
    }
    return found;
  };
  h.clock.t += MINUTE;
  const result = await h.run("run-2");
  assert.strictEqual(result.turn, "waiting");
  assert.deepStrictEqual(h.startRunCalls.map((call) => call.message), ["first"]);
});

test("the run carries the chat kind and its work id in the payload", async () => {
  const h = harness();
  h.server.push(update(100000230, "who am I talking to?"));
  await h.run();
  assert.deepStrictEqual(h.startRunCalls[0].payload, { kind: "chat", workId: "work-chat-100000001:100000230:230" });
});

function withMessageId(item, messageId) {
  const copy = clone(item);
  copy.message.message_id = messageId;
  return copy;
}

const WEEK_AND_A_DAY = 8 * 24 * 60 * MINUTE;

test("a run is never started for a work item that is no longer pending; the lost turn is noticed once", async () => {
  const h = harness();
  h.server.push(update(100000400, "orphan"), update(100000401, "after"));
  h.collections.telegram.failWhen = (op, filter) => op === "findOneAndUpdate" && filter._id === "chat:" + OWNER && filter.activeWorkId === null;
  await assert.rejects(h.run("run-1"), /injected/);
  h.collections.telegram.failWhen = null;
  await h.finish("work-chat-100000001:100000400:400", "failed", { failure: { reason: "no_claims" } });

  h.clock.t += MINUTE;
  const result = await h.run("run-2");
  assert.strictEqual(result.turn, "not_started");
  assert.strictEqual(h.startRunCalls.length, 0);
  assert.strictEqual(h.noticeCalls.length, 1);
  assert.strictEqual(h.noticeCalls[0].cause, "chat_turn_not_started:work-chat-100000001:100000400:400");
  assert.strictEqual(h.doc("update:100000001:100000400:400").status, "done");
  assert.strictEqual(h.doc("chat:" + OWNER).activeWorkId, null);

  h.clock.t += MINUTE;
  await h.run("run-3");
  assert.deepStrictEqual(h.startRunCalls.map((call) => call.message), ["after"]);
});

test("an item already bound to an execution is waited on, not started again", async () => {
  const h = harness();
  h.server.push(update(100000410, "bound elsewhere"));
  h.collections.telegram.failWhen = (op, filter) => op === "findOneAndUpdate" && filter._id === "chat:" + OWNER && filter.activeWorkId === null;
  await assert.rejects(h.run("run-1"), /injected/);
  h.collections.telegram.failWhen = null;
  await h.finish("work-chat-100000001:100000410:410", "invoked", { executionId: "exec-elsewhere" });
  h.clock.t += MINUTE;
  const result = await h.run("run-2");
  assert.strictEqual(result.turn, "waiting");
  assert.strictEqual(h.startRunCalls.length, 0);
  assert.strictEqual(h.noticeCalls.length, 0);
});

test("a started run whose work item was failed meanwhile keeps its execution id and session, is noticed once and retires the session", async () => {
  const h = harness();
  h.server.push(update(100000420, "first"), update(100000421, "second"));
  await h.run("run-1");
  await h.finish("work-chat-100000001:100000420:420", "succeeded");
  h.env.during = (input) => h.finish(input.workId, "failed", { failure: { reason: "no_claims" } });
  h.clock.t += MINUTE;
  const result = await h.run("run-2");
  h.env.during = null;
  assert.strictEqual(result.turn, "lost");
  const lost = h.collections.work.docs.find((item) => item._id === "work-chat-100000001:100000421:421");
  assert.strictEqual(lost.status, "failed");
  assert.strictEqual(lost.lateExecutionId, "exec-2");
  assert.strictEqual(lost.lateSessionId, "plat-1");
  assert.strictEqual(lost.replyAllowed, false);
  assert.strictEqual(h.noticeCalls.length, 1);
  assert.strictEqual(h.noticeCalls[0].cause, "chat_turn_lost:work-chat-100000001:100000421:421");
  assert.strictEqual(h.doc("chat:" + OWNER).activeWorkId, null);
  assert.strictEqual(h.doc("chat:" + OWNER).sessionId, null);
});

test("an uncertain start that returned an execution id keeps it when the work item is no longer pending", async () => {
  const h = harness();
  h.server.push(update(100000430, "maybe"));
  h.env.during = (input) => h.finish(input.workId, "failed", { failure: { reason: "no_claims" } });
  h.env.outcome = () => ({ state: "uncertain", reason: "bind_failed", executionId: "exec-bound-nowhere" });
  const result = await h.run("run-1");
  assert.strictEqual(result.turn, "lost");
  const doc = h.collections.work.docs.find((item) => item._id === "work-chat-100000001:100000430:430");
  assert.strictEqual(doc.lateExecutionId, "exec-bound-nowhere");
  assert.strictEqual(h.noticeCalls.length, 1);
  assert.strictEqual(h.startRunCalls.length, 1);
});

test("after a quiet week the stored offset is dropped, so a random lower update_id is not skipped (modelled: the fake confirms by the documented offset rule)", async () => {
  const h = harness();
  h.server.push(update(100000500, "before"));
  await h.run("run-1");
  assert.strictEqual(h.doc("poller").offset, 100000501);
  await h.finish("work-chat-100000001:100000500:500", "succeeded");

  h.server.expireAll();
  h.server.push(update(5000, "after the quiet week"));
  h.clock.t += WEEK_AND_A_DAY;
  const result = await h.run("run-2");
  assert.strictEqual(result.offsetDropped, true);
  assert.strictEqual(h.server.calls[1].offset, undefined);
  assert.strictEqual(h.startRunCalls[1].message, "after the quiet week");
  assert.strictEqual(h.doc("poller").offset, 5001);
});

test("the offset is kept just under the idle limit and dropped at it; the limit is configurable", async () => {
  const h = harness();
  h.server.push(update(100000510, "x"));
  await h.run("run-1");
  h.clock.t += 24 * 60 * MINUTE - 1;
  const kept = await h.run("run-2");
  assert.strictEqual(kept.offsetDropped, undefined);
  assert.strictEqual(h.server.calls[1].offset, 100000511);
  h.clock.t += 1;
  const dropped = await h.run("run-3");
  assert.strictEqual(dropped.offsetDropped, true);

  const short = harness({ config: { offsetIdleHours: 1 } });
  short.server.push(update(100000511, "y"));
  await short.run("run-1");
  short.clock.t += 60 * MINUTE;
  assert.strictEqual((await short.run("run-2")).offsetDropped, true);
});

test("a new message whose update_id equals an old one is still staged and invoked", async () => {
  const h = harness();
  h.server.push(update(100000520, "old"));
  await h.run("run-1");
  await h.finish("work-chat-100000001:100000520:520", "succeeded");
  h.server.expireAll();
  h.server.push(withMessageId(update(100000520, "new, same update_id"), 999));
  h.clock.t += WEEK_AND_A_DAY;
  await h.run("run-2");
  assert.deepStrictEqual(h.startRunCalls.map((call) => call.message), ["old", "new, same update_id"]);
  assert.strictEqual(h.startRunCalls[1].workId, "work-chat-100000001:100000520:999");
});

test("forwarded and via_bot text is marked in the payload, not passed off as the owner's own words", async () => {
  const h = harness();
  const forwarded = update(100000530, "text written by someone else");
  forwarded.message.forward_origin = { type: "user", date: 1732147100, sender_user: { id: 42, is_bot: false, first_name: "Other" } };
  const viaBot = update(100000531, "text from an inline bot");
  viaBot.message.via_bot = { id: 77, is_bot: true, first_name: "InlineBot" };
  h.server.push(forwarded, viaBot);
  await h.run("run-1");
  assert.deepStrictEqual(h.startRunCalls[0].payload, { kind: "chat", workId: "work-chat-100000001:100000530:530", forwarded: true });
  assert.strictEqual(h.doc("update:100000001:100000530:530").forwarded, true);
  await h.finish("work-chat-100000001:100000530:530", "succeeded");
  h.clock.t += MINUTE;
  await h.run("run-2");
  assert.deepStrictEqual(h.startRunCalls[1].payload, { kind: "chat", workId: "work-chat-100000001:100000531:531", viaBot: true });
});

test("a non-text message from the owner gets one short reply that only text is supported; a stranger's gets nothing", async () => {
  const h = harness();
  const photo = update(100000540, "", {});
  delete photo.message.text;
  photo.message.photo = [{ file_id: "x", width: 1, height: 1 }];
  const strangerPhoto = clone(photo);
  strangerPhoto.update_id = 100000541;
  strangerPhoto.message.chat = { id: 555, type: "private" };
  strangerPhoto.message.from = { id: 555, is_bot: false };
  h.server.push(photo, strangerPhoto);
  await h.run("run-1");
  assert.strictEqual(h.startRunCalls.length, 0);
  assert.strictEqual(h.sent.length, 0);
  assert.strictEqual(h.noticeCalls.length, 1);
  assert.strictEqual(h.noticeCalls[0].cause, "unsupported_message:100000001:100000540:" + (100000540 - 100000000));
  assert.match(h.noticeCalls[0].text, /text/);
  assert.ok(h.noticeCalls[0].text.length < 200);

});

test("the unsupported-message reply is not lost to a crash before the offset write and is not repeated by the re-fetch", async () => {
  const h = harness();
  const photo = update(100000550, "");
  delete photo.message.text;
  h.server.push(photo);
  h.collections.telegram.failWhen = (op, filter, upd) => op === "updateOne" && upd.$set && upd.$set.offset !== undefined;
  await assert.rejects(h.run("run-1"), /injected/);
  assert.strictEqual(h.noticeCalls.length, 1);
  h.collections.telegram.failWhen = null;
  h.clock.t += 6 * MINUTE;
  await h.run("run-2");
  assert.deepStrictEqual(h.notices.map((item) => item.cause), ["unsupported_message:100000001:100000550:550"]);
});

test("with no start function the owner's messages are staged and kept, nothing is dispatched, and the configError is recorded", async () => {
  const h = harness();
  h.server.push(update(100000560, "kept for later"));
  const result = await h.run("run-1", { startRun: null, configError: "invokeConfig: bad" });
  assert.strictEqual(result.turn, "paused");
  assert.strictEqual(result.configError, "invokeConfig: bad");
  assert.strictEqual(h.startRunCalls.length, 0);
  assert.strictEqual(h.doc("update:100000001:100000560:560").status, "staged");
  assert.strictEqual(h.doc("chat:" + OWNER).activeWorkId, null);
  assert.strictEqual(h.noticeCalls.length, 0);
});

function seedWork(h, id, fields) {
  return h.collections.work.updateOne({ _id: id }, { $set: Object.assign({ kind: "chat", userId: "owner", sessionId: null }, fields) }, { upsert: true });
}

test("an older message staged while paused is started before a newer one whose update_id restarted lower", async () => {
  const h = harness();
  h.server.push(update(100009000, "older"));
  const paused = await h.run("run-1", { startRun: null, configError: "invokeConfig: bad" });
  assert.strictEqual(paused.turn, "paused");
  assert.strictEqual(h.startRunCalls.length, 0);

  h.server.expireAll();
  h.server.push(update(5000, "newer, after the sequence reset"));
  h.clock.t += 8 * 24 * 60 * MINUTE;
  const first = await h.run("run-2");
  assert.strictEqual(first.turn, "started");
  assert.deepStrictEqual(h.startRunCalls.map((call) => call.message), ["older"]);

  h.clock.t += MINUTE;
  assert.strictEqual((await h.run("run-3")).turn, "waiting");
  assert.deepStrictEqual(h.startRunCalls.map((call) => call.message), ["older"]);
  await h.finish("work-chat-100000001:100009000:9000", "succeeded");
  h.clock.t += MINUTE;
  await h.run("run-4");
  assert.deepStrictEqual(h.startRunCalls.map((call) => call.message), ["older", "newer, after the sequence reset"]);
});

test("within one batch the order is the update_id order", async () => {
  const h = harness();
  h.server.push(update(100000601, "a"), update(100000602, "b"));
  await h.run("run-1");
  await h.finish("work-chat-100000001:100000601:601", "succeeded");
  h.clock.t += MINUTE;
  await h.run("run-2");
  assert.deepStrictEqual(h.startRunCalls.map((call) => call.message), ["a", "b"]);
});

test("a failed row without a notice gets one written before the update is marked done, and it survives a failed enqueue", async () => {
  const h = harness();
  await seedWork(h, "work-chat-100000001:100000610:610", { status: "failed", reason: "no_claims" });
  h.server.push(update(100000610, "preclosed"));
  h.env.noticeFailures = 1;
  await assert.rejects(h.run("run-1"), /injected notice failure/);
  assert.notStrictEqual(h.doc("update:100000001:100000610:610").status, "done");
  assert.strictEqual(h.collections.work.docs.find((item) => item._id === "work-chat-100000001:100000610:610").notice.cause, "chat_turn_not_started:work-chat-100000001:100000610:610");

  h.clock.t += 6 * MINUTE;
  await h.run("run-2");
  assert.deepStrictEqual(h.notices.map((item) => item.cause), ["chat_turn_not_started:work-chat-100000001:100000610:610"]);
  assert.strictEqual(h.doc("update:100000001:100000610:610").status, "done");
  assert.strictEqual(h.startRunCalls.length, 0);
});

test("a seeded succeeded row is released with no 'was not sent' notice", async () => {
  const h = harness();
  await seedWork(h, "work-chat-100000001:100000620:620", { status: "succeeded", sessionId: "plat-s" });
  h.server.push(update(100000620, "already answered"));
  const result = await h.run("run-1");
  assert.strictEqual(result.turn, "released");
  assert.strictEqual(h.noticeCalls.length, 0);
  assert.strictEqual(h.startRunCalls.length, 0);
  assert.strictEqual(h.doc("update:100000001:100000620:620").status, "done");
  assert.strictEqual(h.doc("chat:" + OWNER).sessionId, "plat-s");
});

test("a foreign row with the same update_id and message_id cannot shadow an authorized update", async () => {
  const h = harness();
  const foreign = update(100000630, "from a stranger");
  foreign.message.chat = { id: 555, type: "private" };
  foreign.message.from = { id: 555, is_bot: false };
  h.server.push(foreign);
  await h.run("run-1");
  assert.strictEqual(h.doc("update:555:100000630:630").status, "rejected");
  h.server.expireAll();
  h.server.push(update(100000630, "the owner, same ids"));
  h.clock.t += 8 * 24 * 60 * MINUTE;
  await h.run("run-2");
  assert.deepStrictEqual(h.startRunCalls.map((call) => call.message), ["the owner, same ids"]);
  assert.strictEqual(h.doc("update:555:100000630:630").status, "rejected");
});

test("an offset with no offsetAt is treated as expired and is not sent", async () => {
  const h = harness();
  await h.collections.telegram.updateOne({ _id: "poller" }, { $set: { offset: 100000700, offsetAt: null, leaseHolder: null, leaseExpiresAt: new Date(0), notBefore: null } }, { upsert: true });
  h.server.push(update(5001, "below the undated offset"));
  const result = await h.run("run-1");
  assert.strictEqual(result.offsetDropped, true);
  assert.strictEqual(h.server.calls[0].offset, undefined);
  assert.deepStrictEqual(h.startRunCalls.map((call) => call.message), ["below the undated offset"]);
});

test("offsetIdleHours cannot exceed 24: Telegram keeps updates at most 24 hours", async () => {
  const h = harness({ config: { offsetIdleHours: 240 } });
  h.server.push(update(100000710, "x"));
  await h.run("run-1");
  h.clock.t += 24 * 60 * MINUTE;
  const result = await h.run("run-2");
  assert.strictEqual(result.offsetDropped, true);
  assert.strictEqual(h.server.calls[1].offset, undefined);
});

test("a timed-out turn marks retireSession, so a later succeeded write cannot make release reuse its session", async () => {
  const h = harness();
  h.server.push(update(100000720, "slow"), update(100000721, "next"));
  await h.run("run-1");
  h.clock.t += DEADLINE;
  h.env.noticeFailures = 1;
  await assert.rejects(h.run("run-2"), /injected notice failure/);
  const marked = h.collections.work.docs.find((item) => item._id === "work-chat-100000001:100000720:720");
  assert.strictEqual(marked.retireSession, true);
  await h.finish("work-chat-100000001:100000720:720", "succeeded", { sessionId: "late-session" });

  h.clock.t += 6 * MINUTE;
  await h.run("run-3");
  assert.strictEqual(h.startRunCalls[1].message, "next");
  assert.strictEqual(h.startRunCalls[1].sessionId, undefined);
});

test("an uncertain start also marks retireSession", async () => {
  const h = harness();
  h.env.outcome = () => ({ state: "uncertain", reason: "idle_timeout" });
  h.server.push(update(100000730, "maybe"));
  await h.run("run-1");
  assert.strictEqual(h.collections.work.docs.find((item) => item._id === "work-chat-100000001:100000730:730").retireSession, true);
});

test("a run whose lease was lost during an empty batch does not dispatch", async () => {
  const h = harness();
  h.server.push(update(100000740, "staged while paused"));
  await h.run("run-1", { startRun: null });
  const gate = deferred();
  h.server.holdNext = gate.promise;
  const stale = h.run("run-A");
  await new Promise((resolve) => setImmediate(resolve));
  h.clock.t += 6 * MINUTE;
  const other = await h.run("run-B", { startRun: null });
  assert.strictEqual(other.turn, "paused");
  gate.release();
  const result = await stale;
  assert.strictEqual(result.cause, "lease_lost");
  assert.strictEqual(h.startRunCalls.length, 0);
});

test("a row closed between the first look and the claim also gets its notice persisted before release", async () => {
  const h = harness();
  await seedWork(h, "work-chat-100000001:100000800:800", { status: "pending" });
  h.server.push(update(100000800, "closes meanwhile"));
  const realFindOne = h.collections.work.findOne;
  h.collections.work.findOne = async function (filter) {
    const found = await realFindOne.call(h.collections.work, filter);
    h.collections.work.findOne = realFindOne;
    await h.finish("work-chat-100000001:100000800:800", "failed", { reason: "no_claims" });
    return found;
  };
  h.env.noticeFailures = 1;
  await assert.rejects(h.run("run-1"), /injected notice failure/);
  h.clock.t += 6 * MINUTE;
  await h.run("run-2");
  assert.deepStrictEqual(h.notices.map((item) => item.cause), ["chat_turn_not_started:work-chat-100000001:100000800:800"]);
  assert.strictEqual(h.startRunCalls.length, 0);
});

test("a crash right after the claim still leaves the persisted notice to be delivered by the next release", async () => {
  const h = harness();
  await seedWork(h, "work-chat-100000001:100000810:810", { status: "failed", reason: "no_claims" });
  h.server.push(update(100000810, "claimed then crashed"));
  h.collections.telegram.failWhen = (op, filter, upd) => op === "updateOne" && upd.$set && upd.$set.status === "dispatched";
  await assert.rejects(h.run("run-1"), /injected/);
  h.collections.telegram.failWhen = null;
  h.clock.t += 6 * MINUTE;
  await h.run("run-2");
  assert.deepStrictEqual(h.notices.map((item) => item.cause), ["chat_turn_not_started:work-chat-100000001:100000810:810"]);
  assert.strictEqual(h.startRunCalls.length, 0);
});

function botMessage(id, text, extra) {
  return Object.assign({ message_id: id, from: { id: BOT, is_bot: true, first_name: "MongoDBot", username: "mongodbot_bot" }, chat: { id: OWNER, type: "private" }, date: 1732147000, text }, extra || {});
}

test("replystage: a reply to a message the bot sent is staged and passed as payload.replyTo, never as payload.message", async () => {
  const h = harness();
  const reply = update(100000600, "why?");
  reply.message.reply_to_message = botMessage(41, "MongoDBot finding\n\nSummary: Scans rose.");
  h.server.push(reply);
  await h.run("run-1");
  assert.deepStrictEqual(h.doc("update:100000001:100000600:600").replyTo, { text: "MongoDBot finding\n\nSummary: Scans rose." });
  const call = h.startRunCalls[0];
  assert.strictEqual(call.message, "why?");
  assert.deepStrictEqual(call.payload, { kind: "chat", workId: "work-chat-100000001:100000600:600", replyTo: { text: "MongoDBot finding\n\nSummary: Scans rose." } });
  assert.strictEqual("message" in call.payload, false);
});

test("replystage: replies to the owner's own message, to another bot, with no text, or with a foreign id carry no replyTo", async () => {
  const h = harness();
  const own = update(100000601, "own");
  own.message.reply_to_message = { message_id: 3, from: { id: OWNER, is_bot: false, first_name: "Dana" }, chat: { id: OWNER, type: "private" }, date: 1, text: "my earlier words" };
  const other = update(100000602, "other bot");
  other.message.reply_to_message = botMessage(42, "from someone else", { from: { id: 999, is_bot: true, first_name: "Other" } });
  const photo = update(100000603, "photo");
  photo.message.reply_to_message = botMessage(43, undefined);
  delete photo.message.reply_to_message.text;
  const spoof = update(100000604, "spoof");
  spoof.message.reply_to_message = botMessage(44, "claims to be a bot", { from: { id: BOT, is_bot: false, first_name: "x" } });
  h.server.push(own, other, photo, spoof);
  for (let i = 1; i <= 4; i++) {
    await h.run("run-" + i);
    h.clock.t += MINUTE;
    const open = h.collections.work.docs.find((item) => item.status === "invoked");
    if (open) await h.finish(open._id, "succeeded");
  }
  assert.strictEqual(h.startRunCalls.length, 4);
  h.startRunCalls.forEach((call) => assert.strictEqual("replyTo" in call.payload, false, JSON.stringify(call.payload)));
  assert.strictEqual(h.server.getMeCalls, 1, "only the update from another bot needed the bot's identity, and it is not this bot");
});

test("replystage: the bot's identity is asked for once and remembered; when it cannot be confirmed the reply is passed without context", async () => {
  const h = harness();
  const a = update(100000610, "a");
  a.message.reply_to_message = botMessage(51, "first");
  const b = update(100000611, "b");
  b.message.reply_to_message = botMessage(52, "second");
  h.server.push(a, b);
  await h.run("run-1");
  assert.strictEqual(h.server.getMeCalls, 1);
  assert.strictEqual(h.doc("poller").botId, BOT);
  h.clock.t += MINUTE;
  const later = update(100000612, "c");
  later.message.reply_to_message = botMessage(53, "third");
  h.server.push(later);
  await h.run("run-2");
  assert.strictEqual(h.server.getMeCalls, 1, "remembered");

  const down = harness();
  down.server.getMeReply = { ok: false, kind: "network_error" };
  const lost = update(100000620, "d");
  lost.message.reply_to_message = botMessage(61, "unverifiable");
  down.server.push(lost);
  await down.run("run-1");
  assert.strictEqual("replyTo" in down.startRunCalls[0].payload, false);
  assert.strictEqual(down.doc("update:100000001:100000620:620").replyToUnverified, "bot_id_unavailable");
  assert.strictEqual(down.doc("update:100000001:100000620:620").replyTo, undefined);
});

test("replystage: the staged context is capped at 4096 characters", async () => {
  const h = harness();
  const long = update(100000630, "why?");
  long.message.reply_to_message = botMessage(71, "x".repeat(5000));
  h.server.push(long);
  await h.run("run-1");
  assert.strictEqual(h.startRunCalls[0].payload.replyTo.text.length, 4096);
});

test("wording: a timed-out turn names the message's time in the configured local offset", async () => {
  const h = harness({ config: { utcOffsetMinutes: 120 } });
  h.server.push(update(100000130, "first"));
  await h.run("run-1");
  h.clock.t += 16 * MINUTE;
  h.server.push(update(100000131, "second"));
  await h.run("run-2");
  assert.match(h.noticeCalls[0].text, /^Your message from 2024-11-21 02:00 UTC\+2 got no answer within 15 minutes/);
});

test("wording: a timed-out turn from a summer message names its time at UTC+3, not at the winter offset", async () => {
  const h = harness();
  h.server.push(update(100000130, "first", { message: { message_id: 130, from: { id: 100000001, is_bot: false }, chat: { id: 100000001, type: "private" }, date: Date.parse("2027-07-01T04:30:00Z") / 1000, text: "first" } }));
  await h.run("run-1");
  h.clock.t += 16 * MINUTE;
  h.server.push(update(100000131, "second"));
  await h.run("run-2");
  assert.match(h.noticeCalls[0].text, /^Your message from 2027-07-01 07:30 Israel time got no answer within 15 minutes/);
});

test("wording: failure notices to the owner carry no internal reasons; a key failure points to the rotation step", async () => {
  const cases = [
    [{ state: "not_admitted", reason: "token_failed", detail: "Agent Engine token request failed: auth" }, "Your message did not reach MongoDBot's agent: the agent invoker key was refused by Agent Engine. Replace it using the rotation step in the deploy runbook, then send your message again. It was not answered and will not be retried."],
    [{ state: "not_admitted", reason: "connect_failed" }, "Your message did not reach MongoDBot's agent: MongoDBot could not connect to Agent Engine. It was not answered and will not be retried. Please send it again."],
    [{ state: "uncertain", reason: "absolute_timeout" }, "MongoDBot could not confirm that your message reached its agent (Agent Engine did not answer in time or the connection dropped), so it will not resend it. If an answer arrives later it is kept for inspection and not sent. Please send it again if you still need an answer."],
  ];
  for (const [outcome, expected] of cases) {
    const h = harness();
    h.env.outcome = () => outcome;
    h.server.push(update(100000700, "hello"));
    await h.run("run-1");
    assert.strictEqual(h.noticeCalls[0].text, expected);
  }
});

test("wording: a message whose work item was already closed is told without the status word", async () => {
  const h = harness();
  h.server.push(update(100000710, "hello"));
  await h.collections.work.updateOne(
    { _id: "work-chat-100000001:100000710:710" },
    { $setOnInsert: { kind: "chat", status: "failed", userId: "owner", createdAt: new Date(T0) } },
    { upsert: true }
  );
  await h.run("run-1");
  const text = h.noticeCalls.map((n) => n.text).filter((t) => /not sent to MongoDBot's agent/.test(t))[0];
  assert.strictEqual(text, "Your message was not sent to MongoDBot's agent because MongoDBot had already closed that turn. Please send it again.");
});

const workIdOf = (id) => "work-chat-" + OWNER + ":" + id + ":" + (id - 100000000);

async function turn(h, id, text, overrides) {
  const item = update(id, text);
  Object.assign(item.message, overrides || {});
  h.server.push(item);
  h.clock.t += MINUTE;
  await h.run("run-" + id);
  return h.startRunCalls[h.startRunCalls.length - 1];
}

async function endTurn(h, id, status, extra) {
  await h.finish(workIdOf(id), status || "succeeded", extra);
  h.clock.t += MINUTE;
  await h.run("release-" + id);
}

test("conversation: more than 30 idle minutes after the previous turn ended, the next run carries no session id", async () => {
  const h = harness();
  await turn(h, 100000500, "one");
  await endTurn(h, 100000500);
  h.clock.t += 29 * MINUTE;
  assert.strictEqual((await turn(h, 100000501, "two")).sessionId, "plat-1");
  await endTurn(h, 100000501);
  h.clock.t += 30 * MINUTE;
  assert.strictEqual((await turn(h, 100000502, "three")).sessionId, undefined);
});

test("conversation: the idle limit is chatIdleMinutes, and a turn exactly at it still continues", async () => {
  const h = harness({ config: { chatIdleMinutes: 5 } });
  await turn(h, 100000510, "one");
  await endTurn(h, 100000510);
  h.clock.t += 4 * MINUTE;
  assert.strictEqual((await turn(h, 100000511, "two")).sessionId, "plat-1");
  await endTurn(h, 100000511);
  h.clock.t += 4 * MINUTE + 1000;
  assert.strictEqual((await turn(h, 100000512, "three")).sessionId, undefined);
});

const shape = (call) => [call.sessionId === undefined ? "new" : call.sessionId, call.payload.lastTurn === true];

test("conversation: the 40th turn carries lastTurn and its success clears the session, so the 41st run has no session id", async () => {
  const h = harness();
  for (let i = 0; i < 41; i++) {
    await turn(h, 100000600 + i, "message " + i);
    await endTurn(h, 100000600 + i);
  }
  assert.deepStrictEqual(h.startRunCalls.map(shape), [["new", false]].concat(Array(38).fill(["plat-1", false]), [["plat-1", true], ["new", false]]));
  assert.strictEqual("lastTurn" in h.startRunCalls[0].payload, false);
  // The chat page says "New conversation starts here" above a message whose turn carries this mark.
  assert.deepStrictEqual(h.collections.work.docs.flatMap((row, i) => (row.newConversation ? [i + 1] : [])), [1, 41]);
});

test("conversation: with chatMaxTurns 1 every turn is a last turn in a run of its own", async () => {
  const h = harness({ config: { chatMaxTurns: 1 } });
  for (let i = 0; i < 3; i++) {
    await turn(h, 100000620 + i, "message " + i);
    await endTurn(h, 100000620 + i);
  }
  assert.deepStrictEqual(h.startRunCalls.map(shape), [["new", true], ["new", true], ["new", true]]);
  assert.strictEqual(h.doc("chat:" + OWNER).sessionId, null);
});

test("conversation: clearing the session for any reason resets the turn count and the end time", async () => {
  const cleared = async (name, run) => {
    const h = harness({ config: { chatMaxTurns: 3 } });
    await turn(h, 100000630, "one");
    await endTurn(h, 100000630);
    await run(h);
    const chat = h.doc("chat:" + OWNER);
    assert.deepStrictEqual([chat.sessionId, chat.sessionTurns, chat.lastTurnEndedAt], [null, 0, null], name);
    await turn(h, 100000638, "after");
    await endTurn(h, 100000638);
    assert.deepStrictEqual(shape(h.startRunCalls[h.startRunCalls.length - 1]), ["new", false], name);
    assert.strictEqual(h.doc("chat:" + OWNER).sessionTurns, 1, name);
  };
  await cleared("uncertain", async (h) => {
    await turn(h, 100000631, "two");
    await endTurn(h, 100000631, "uncertain", { reason: "stale_pending" });
  });
  await cleared("timed out", async (h) => {
    await turn(h, 100000632, "two");
    h.clock.t += DEADLINE;
    await h.run("deadline");
  });
  await cleared("last turn", async (h) => {
    for (const id of [100000633, 100000634]) {
      await turn(h, id, "more");
      await endTurn(h, id);
    }
  });
});

test("conversation: a turn the platform never admitted leaves the idle clock where the last turn that ran left it", async () => {
  const h = harness();
  await turn(h, 100000670, "one");
  await endTurn(h, 100000670, "succeeded", { resultKind: "reply", result: { kind: "reply", summary: "a1", claims: [] } });
  h.clock.t += 24 * MINUTE;
  const admitted = h.env.outcome;
  h.env.outcome = () => ({ state: "not_admitted", reason: "http_status", status: 503 });
  await turn(h, 100000671, "two");
  h.env.outcome = admitted;
  h.clock.t += 8 * MINUTE;
  const later = await turn(h, 100000672, "three");
  assert.deepStrictEqual([later.sessionId, later.payload.recap], [undefined, [{ owner: "one", reply: "a1" }]]);
});

test("conversation: a turn that ran and failed counts, one the platform never admitted does not", async () => {
  const ran = harness({ config: { chatMaxTurns: 3 } });
  await turn(ran, 100000640, "one");
  await endTurn(ran, 100000640);
  await turn(ran, 100000641, "two");
  await endTurn(ran, 100000641, "failed");
  await turn(ran, 100000642, "three");
  await endTurn(ran, 100000642, "failed");
  await turn(ran, 100000643, "four");
  await endTurn(ran, 100000643);
  await turn(ran, 100000644, "five");
  // The third turn asked the platform to finish its session, so its failed answer still ends the conversation.
  assert.deepStrictEqual(ran.startRunCalls.map(shape), [["new", false], ["plat-1", false], ["plat-1", true], ["new", false], ["plat-4", false]]);

  const refused = harness({ config: { chatMaxTurns: 2 } });
  await turn(refused, 100000650, "one");
  await endTurn(refused, 100000650);
  const admitted = refused.env.outcome;
  refused.env.outcome = () => ({ state: "not_admitted", reason: "http_status", status: 429 });
  await turn(refused, 100000651, "two");
  refused.env.outcome = admitted;
  await turn(refused, 100000652, "three");
  assert.deepStrictEqual(refused.startRunCalls.map(shape), [["new", false], ["plat-1", true], ["plat-1", true]]);
});

test("conversation: a session ended for idling stays ended when the poll crashed before claiming the turn and the retry is refused", async () => {
  const h = harness();
  await turn(h, 100000660, "one");
  await endTurn(h, 100000660);
  h.clock.t += 29 * MINUTE;
  h.collections.telegram.failWhen = (op) => op === "findOneAndUpdate" && h.collections.work.docs.length === 2;
  await assert.rejects(turn(h, 100000661, "two"), /injected telegram\.findOneAndUpdate failure/);
  h.collections.telegram.failWhen = null;
  h.clock.t += 6 * MINUTE;
  const admitted = h.env.outcome;
  h.env.outcome = () => ({ state: "not_admitted", reason: "http_status", status: 429 });
  await h.run("retry");
  h.env.outcome = admitted;
  assert.strictEqual((await turn(h, 100000662, "three")).sessionId, undefined);
});

const answered = (summary, kind) => ({ resultKind: kind || "reply", result: { kind: kind || "reply", summary, claims: [] } });
const recapOf = (call) => call.payload.recap;

test("recap: a run with no session id carries the answered exchanges; a run that continues the session carries none", async () => {
  const h = harness();
  const long = "q".repeat(3000);
  await turn(h, 100000700, long);
  assert.strictEqual("recap" in h.startRunCalls[0].payload, false);
  await endTurn(h, 100000700, "succeeded", answered("answer one"));
  assert.strictEqual(recapOf(await turn(h, 100000701, "two")), undefined);
  await endTurn(h, 100000701, "succeeded", answered("answer two"));
  h.clock.t += 31 * MINUTE;
  const fresh = await turn(h, 100000702, "three");
  assert.strictEqual(fresh.sessionId, undefined);
  assert.deepStrictEqual(recapOf(fresh), [
    { owner: long, reply: "answer one" },
    { owner: "two", reply: "answer two" },
  ]);
});

test("recap: only the last 3 answered exchanges are kept, with their forwarded and via-bot flags", async () => {
  const h = harness({ config: { chatMaxTurns: 1 } });
  await turn(h, 100000710, "one");
  await endTurn(h, 100000710, "succeeded", answered("a1"));
  await turn(h, 100000711, "two", { forward_origin: { type: "user" } });
  await endTurn(h, 100000711, "succeeded", answered("a2"));
  await turn(h, 100000712, "three", { via_bot: { id: 5 } });
  await endTurn(h, 100000712, "succeeded", answered("a3"));
  await turn(h, 100000713, "four");
  await endTurn(h, 100000713, "succeeded", answered("a4"));
  assert.deepStrictEqual(recapOf(await turn(h, 100000714, "five")), [
    { owner: "two", reply: "a2", forwarded: true },
    { owner: "three", reply: "a3", viaBot: true },
    { owner: "four", reply: "a4" },
  ]);
});

test("recap: failed, uncertain, timed-out and unanswered turns add nothing, and every run without a session id still sends it", async () => {
  const h = harness();
  await turn(h, 100000720, "kept");
  await endTurn(h, 100000720, "succeeded", answered("a1"));
  await turn(h, 100000721, "failed");
  await endTurn(h, 100000721, "failed");
  await turn(h, 100000722, "no answer");
  await endTurn(h, 100000722, "succeeded", answered("The agent could not answer.", "unavailable"));
  await turn(h, 100000723, "uncertain");
  await endTurn(h, 100000723, "uncertain", { reason: "stale_pending" });
  const expected = [{ owner: "kept", reply: "a1" }];

  const afterUncertain = await turn(h, 100000724, "timed out");
  assert.deepStrictEqual([afterUncertain.sessionId, recapOf(afterUncertain)], [undefined, expected]);
  h.clock.t += DEADLINE;
  await h.run("deadline");
  await h.finish(workIdOf(100000724), "succeeded", answered("late"));

  const admitted = h.env.outcome;
  h.env.outcome = () => ({ state: "not_admitted", reason: "http_status", status: 429 });
  const refused = await turn(h, 100000725, "refused");
  h.env.outcome = admitted;
  const next = await turn(h, 100000726, "next");
  assert.deepStrictEqual([refused.sessionId, recapOf(refused), next.sessionId, recapOf(next)], [undefined, expected, undefined, expected]);
});

const NEW_NOTICE = "Started a new conversation.";

test("/new: ends the conversation and its recap, posts one notice and starts no run", async () => {
  const h = harness({ config: { chatMaxTurns: 3 } });
  await turn(h, 100000800, "one");
  await endTurn(h, 100000800, "succeeded", answered("a1"));
  h.server.push(update(100000801, "/new"));
  h.clock.t += MINUTE;
  assert.strictEqual((await h.run("new")).turn, "idle");
  h.clock.t += MINUTE;
  await h.run("again");

  assert.strictEqual(h.startRunCalls.length, 1);
  assert.strictEqual(h.collections.work.docs.length, 1);
  assert.deepStrictEqual(h.noticeCalls, [{ cause: "new_conversation:100000001:100000801:801", text: NEW_NOTICE }]);
  assert.strictEqual(h.doc("update:100000001:100000801:801").status, "done");
  const chat = h.doc("chat:" + OWNER);
  assert.deepStrictEqual([chat.sessionId, chat.sessionTurns, chat.lastTurnEndedAt, chat.recap], [null, 0, null, []]);

  const fresh = await turn(h, 100000802, "two");
  assert.deepStrictEqual([fresh.sessionId, recapOf(fresh), fresh.payload.lastTurn], [undefined, undefined, undefined]);
});

test("/new: waits its turn in the queue, and the message behind it starts in the same poll", async () => {
  const h = harness();
  h.server.push(update(100000810, "one"), update(100000811, "/new"), update(100000812, "two"));
  await h.run("run-1");
  h.clock.t += MINUTE;
  assert.strictEqual((await h.run("run-2")).turn, "waiting");
  assert.strictEqual(h.noticeCalls.length, 0);

  await endTurn(h, 100000810, "succeeded", answered("a1"));
  assert.deepStrictEqual(h.startRunCalls.map((call) => [call.message, call.sessionId, recapOf(call)]), [
    ["one", undefined, undefined],
    ["two", undefined, undefined],
  ]);
  assert.deepStrictEqual(h.noticeCalls.map((notice) => notice.text), [NEW_NOTICE]);
});

test("/new: only the owner's own exact text is the command", async () => {
  const cases = [
    ["/new", { forward_origin: { type: "user" } }],
    ["/new", { via_bot: { id: 5 } }],
    ["/New", {}],
    ["/new ", {}],
    ["/new topic", {}],
    ["please /new", {}],
  ];
  const h = harness();
  for (let i = 0; i < cases.length; i++) {
    await turn(h, 100000820 + i, cases[i][0], cases[i][1]);
    await endTurn(h, 100000820 + i);
  }
  assert.deepStrictEqual(h.startRunCalls.map((call) => call.message), cases.map((item) => item[0]));
  assert.strictEqual(h.noticeCalls.length, 0);
});

test("/new: a notice that cannot be queued keeps the command for the next poll, ahead of the messages behind it", async () => {
  const h = harness();
  h.server.push(update(100000830, "/new"), update(100000831, "after"));
  h.env.noticeFailures = 1;
  await assert.rejects(h.run("run-1"), /injected notice failure/);
  assert.strictEqual(h.doc("update:100000001:100000830:830").status, "staged");
  assert.strictEqual(h.startRunCalls.length, 0);
  h.clock.t += MINUTE;
  await h.run("run-2");
  assert.deepStrictEqual(h.notices.map((notice) => notice.text), [NEW_NOTICE]);
  assert.deepStrictEqual(h.startRunCalls.map((call) => call.message), ["after"]);
});

const asTest = { test: true };
const chatDoc = (h) => h.doc("chat:" + OWNER);
const workOf = (h, id) => h.collections.work.docs.find((item) => item._id === workIdOf(id));
const userShape = (call) => [call.userId, call.sessionId === undefined ? "new" : call.sessionId, call.payload.recap === undefined ? 0 : call.payload.recap.length];

test("identity: the owner's message runs as agentUserId and a test message as testUserId, on the work item and the run alike", async () => {
  const h = harness();
  const mine = await turn(h, 100000800, "mine");
  await endTurn(h, 100000800);
  const probe = await turn(h, 100000801, "probe", asTest);
  assert.deepStrictEqual([mine.userId, probe.userId], ["owner", "mongodbot-test"]);
  assert.deepStrictEqual([workOf(h, 100000800).userId, workOf(h, 100000801).userId], ["owner", "mongodbot-test"]);
  assert.strictEqual(h.doc("update:100000001:100000801:801").test, true);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(h.doc("update:100000001:100000800:800"), "test"), false);
});

test("identity: the run of a test message is told it is one, so the agent refuses it the owner's records; the owner's run carries no mark", async () => {
  const h = harness();
  const mine = await turn(h, 100000800, "mine");
  await endTurn(h, 100000800);
  const probe = await turn(h, 100000801, "probe", asTest);
  assert.strictEqual(probe.payload.test, true);
  assert.strictEqual("test" in mine.payload, false);
});

test("identity: configured agentUserId and testUserId are the two users", async () => {
  const h = harness({ config: { agentUserId: "dana", testUserId: "probe-user" } });
  const mine = await turn(h, 100000802, "mine");
  await endTurn(h, 100000802);
  assert.deepStrictEqual([mine.userId, (await turn(h, 100000803, "probe", asTest)).userId], ["dana", "probe-user"]);
});

test("identity: an owner message after a test message starts with no session and no recap, and the reverse", async () => {
  const h = harness();
  await turn(h, 100000810, "mine");
  await endTurn(h, 100000810, "succeeded", answered("reply to mine"));
  assert.deepStrictEqual(userShape(await turn(h, 100000811, "probe", asTest)), ["mongodbot-test", "new", 0]);
  assert.strictEqual(chatDoc(h).userId, "mongodbot-test");
  assert.strictEqual(workOf(h, 100000811).sessionId, "plat-2");
  await endTurn(h, 100000811, "succeeded", answered("reply to probe"));
  assert.deepStrictEqual(userShape(await turn(h, 100000812, "mine again")), ["owner", "new", 0]);
  await endTurn(h, 100000812, "succeeded", answered("reply to mine again"));
  assert.deepStrictEqual(userShape(await turn(h, 100000813, "mine, same conversation")), ["owner", "plat-3", 0]);
});

test("identity: a second test message continues the test conversation", async () => {
  const h = harness();
  await turn(h, 100000814, "probe one", asTest);
  await endTurn(h, 100000814, "succeeded", answered("one"));
  assert.deepStrictEqual(userShape(await turn(h, 100000815, "probe two", asTest)), ["mongodbot-test", "plat-1", 0]);
});

test("identity: the other user's turns do not make this one a last turn", async () => {
  const h = harness({ config: { chatMaxTurns: 2 } });
  await turn(h, 100000816, "mine");
  await endTurn(h, 100000816);
  const probe = await turn(h, 100000817, "probe", asTest);
  assert.deepStrictEqual([probe.sessionId, probe.payload.lastTurn], [undefined, undefined]);
});

test("identity: the claim writes the turn's user with the active work item, so a crash right after it keeps them together", async () => {
  const h = harness();
  await turn(h, 100000818, "mine");
  await endTurn(h, 100000818, "succeeded", answered("owner words"));
  h.collections.telegram.failWhen = (op, filter, upd) => op === "updateOne" && upd.$set && upd.$set.status === "dispatched";
  await assert.rejects(turn(h, 100000819, "probe", asTest), /injected/);
  h.collections.telegram.failWhen = null;
  const chat = chatDoc(h);
  assert.deepStrictEqual([chat.activeWorkId, chat.userId, chat.sessionId, chat.sessionTurns, chat.lastTurnEndedAt, chat.recap], [workIdOf(100000819), "mongodbot-test", null, 0, null, []]);
});

test("identity: a recap left alone after an idle end stays with its user", async () => {
  const h = harness();
  await turn(h, 100000820, "mine");
  await endTurn(h, 100000820, "succeeded", answered("owner words"));
  h.clock.t += 31 * MINUTE;
  assert.deepStrictEqual(userShape(await turn(h, 100000821, "probe", asTest)), ["mongodbot-test", "new", 0]);
  await endTurn(h, 100000821, "succeeded", answered("probe words"));
  h.clock.t += 31 * MINUTE;
  assert.deepStrictEqual(userShape(await turn(h, 100000822, "mine later")), ["owner", "new", 0]);
});

test("identity: a recap after an idle end still reaches the same user", async () => {
  const h = harness();
  await turn(h, 100000823, "mine");
  await endTurn(h, 100000823, "succeeded", answered("owner words"));
  h.clock.t += 31 * MINUTE;
  assert.deepStrictEqual(userShape(await turn(h, 100000824, "mine later")), ["owner", "new", 1]);
});

test("identity: a changed agentUserId starts with no session and no recap", async () => {
  const h = harness();
  await turn(h, 100000825, "before the change");
  await endTurn(h, 100000825, "succeeded", answered("old user words"));
  const after = h.run;
  h.run = (holderId) => after(holderId, { config: Object.assign({}, CONFIG, ZONE, { agentUserId: "dana" }) });
  assert.deepStrictEqual(userShape(await turn(h, 100000826, "after the change")), ["dana", "new", 0]);
});

test("identity: a chat document that records no user belongs to agentUserId", async () => {
  const h = harness({ config: { agentUserId: "dana" } });
  await h.collections.telegram.updateOne(
    { _id: "chat:" + OWNER },
    { $set: { kind: "chat", chatId: String(OWNER), activeWorkId: null, activeUpdateKey: null, activeSince: null, sessionId: "plat-before", sessionTurns: 1, lastTurnEndedAt: new Date(T0) } },
    { upsert: true }
  );
  assert.deepStrictEqual(userShape(await turn(h, 100000827, "mine")), ["dana", "plat-before", 0]);
});

test("identity: a work item left by a crash before the claim gets the user and session of the run that is started", async () => {
  const h = harness();
  await turn(h, 100000828, "mine");
  await endTurn(h, 100000828, "succeeded", answered("owner words"));
  h.collections.telegram.failWhen = (op, filter) => op === "findOneAndUpdate" && filter._id === "chat:" + OWNER && filter.activeWorkId === null;
  await assert.rejects(turn(h, 100000829, "mine again"), /injected/);
  assert.deepStrictEqual([workOf(h, 100000829).userId, workOf(h, 100000829).sessionId], ["owner", "plat-1"]);
  h.collections.telegram.failWhen = null;
  h.clock.t += 6 * MINUTE;
  await h.run("retry", { config: Object.assign({}, CONFIG, ZONE, { agentUserId: "dana" }) });
  const call = h.startRunCalls[h.startRunCalls.length - 1];
  assert.deepStrictEqual(userShape(call), ["dana", "new", 0]);
  assert.deepStrictEqual([call.workAtCall.userId, call.workAtCall.sessionId], ["dana", null]);
});

test("identity: an empty id, or a testUserId equal to agentUserId, is refused before anything is read or written", async () => {
  const cases = [
    [{ agentUserId: "" }, /agentUserId must be a non-empty string/],
    [{ testUserId: "" }, /testUserId must be a non-empty string/],
    [{ agentUserId: 7 }, /agentUserId must be a non-empty string/],
    [{ testUserId: "owner" }, /testUserId must differ from agentUserId/],
    [{ agentUserId: "mongodbot-test" }, /testUserId must differ from agentUserId/],
    [{ agentUserId: "dana", testUserId: "dana" }, /testUserId must differ from agentUserId/],
    [{ agentUserId: "watch" }, /agentUserId must not be "watch", the user id of the scheduled runs/],
    [{ testUserId: "watch" }, /testUserId must not be "watch", the user id of the scheduled runs/],
  ];
  for (const [config, message] of cases) {
    const h = harness({ config });
    h.server.push(update(100000830, "hello"));
    await assert.rejects(h.run(), message, JSON.stringify(config));
    assert.deepStrictEqual([h.collections.telegram.docs, h.collections.work.docs, h.server.calls], [[], [], []]);
  }
});

test("a notice about a test turn says it was a test, so a failed eval never reads as the owner's lost message", async () => {
  const h = harness();
  h.env.outcome = () => ({ state: "not_admitted", reason: "http_status", status: 503 });
  const probe = update(100000990, "probe");
  probe.message.test = true;
  h.server.push(probe, update(100000991, "mine"));
  await h.run("run-1");
  h.clock.t += MINUTE;
  await h.run("run-2");
  assert.deepStrictEqual(
    h.noticeCalls.map((notice) => notice.text.slice(0, 25)),
    ["Test run, not your messag", "Your message did not reac"]
  );
});

test("identity: a test turn's work row says it is a test, which is how reconcile knows", async () => {
  const h = harness();
  const probe = update(100000995, "probe");
  probe.message.test = true;
  h.server.push(probe, update(100000996, "mine"));
  await h.run("run-1");
  await h.finish(h.collections.work.docs[0]._id, "succeeded");
  h.clock.t += MINUTE;
  await h.run("run-2");
  assert.deepStrictEqual(h.collections.work.docs.map((row) => row.test), [true, undefined]);
});

test("wording under the local runner: a refused or unreachable agent says what to check, with no key and no runbook", async () => {
  const cases = [
    [
      { state: "not_admitted", reason: "http_status", status: 403 },
      "Your message did not reach MongoDBot's agent: the local agent stack refused the request (HTTP 403). There is no key to replace locally: check with `docker ps` that the stack runs, check invokeConfig.workspaceId in values.json in the runner's directory (MONGODBOT_LOCAL_DIR) against the Invoke URL that `pnpm run local:stack` prints, and restart the runner. Then send your message again. It was not answered and will not be retried.",
    ],
    [
      { state: "uncertain", reason: "http_status_unconfirmed", status: 502 },
      "MongoDBot could not confirm that your message reached its agent (the local agent could not be reached), so it will not resend it. If an answer arrives later it is kept for inspection and not sent. Check the stack with `docker ps` and, if it is down, start it with `pnpm run local:stack` in MongoDBot's folder, then send your message again if you still need an answer.",
    ],
    [
      { state: "uncertain", reason: "absolute_timeout" },
      "MongoDBot could not confirm that your message reached its agent (Agent Engine did not answer in time or the connection dropped), so it will not resend it. If an answer arrives later it is kept for inspection and not sent. Check the stack with `docker ps` and, if it is down, start it with `pnpm run local:stack` in MongoDBot's folder, then send your message again if you still need an answer.",
    ],
  ];
  for (const [outcome, expected] of cases) {
    const h = harness();
    h.env.outcome = () => outcome;
    h.server.push(update(100000700, "hello"));
    await h.run("run-1", { localRunner: true });
    assert.strictEqual(h.noticeCalls[0].text, expected);
  }
});

test("new conversation mark: a turn that starts one records how much recap it gets, and a turn that continues records nothing", async () => {
  const h = harness();
  await turn(h, 100000900, "one");
  await endTurn(h, 100000900, "succeeded", answered("a1"));
  await turn(h, 100000901, "two");
  await endTurn(h, 100000901, "succeeded", answered("a2"));
  h.clock.t += 31 * MINUTE;
  await turn(h, 100000902, "three");
  const marks = h.collections.work.docs.map((row) => row.newConversation);
  assert.deepStrictEqual(marks, [{ recap: 0 }, undefined, { recap: 2 }]);
});
