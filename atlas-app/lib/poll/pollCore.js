"use strict";

const { localStamp } = require("./zoneTime");
const { markAfter, runsBefore, STAMP_MAX_AGE_MS } = require("./stamp");

const DEFAULT_AGENT_USER_ID = "owner";
const DEFAULT_TEST_USER_ID = "mongodbot-test";
// The gate's WATCH_USER_ID (lib/gate/wake.js), a separate App Services dependency that this one cannot require.
const WATCH_USER_ID = "watch";

// Who a run is: the owner (gateConfig.agentUserId, which the watch runs read too) or the test user. Long-term memory is kept per user.
function pollIdentity(gateConfig, pollConfig) {
  const gate = gateConfig || {};
  const poll = pollConfig || {};
  const agentUserId = gate.agentUserId === undefined ? DEFAULT_AGENT_USER_ID : gate.agentUserId;
  const testUserId = poll.testUserId === undefined ? DEFAULT_TEST_USER_ID : poll.testUserId;
  if (typeof agentUserId !== "string" || agentUserId === "") throw new Error("gate config: agentUserId must be a non-empty string");
  if (poll.agentUserId !== undefined && poll.agentUserId !== agentUserId) {
    throw new Error('poll config: agentUserId differs from the gate\'s "' + agentUserId + '"; set gateConfig.agentUserId and leave it out of pollConfig');
  }
  if (typeof testUserId !== "string" || testUserId === "") throw new Error("poll config: testUserId must be a non-empty string");
  if (testUserId === agentUserId) throw new Error("poll config: testUserId must differ from agentUserId, or test messages reach the owner's memory");
  if (agentUserId === WATCH_USER_ID) throw new Error('gate config: agentUserId must not be "' + WATCH_USER_ID + '", the user id of the scheduled runs');
  if (testUserId === WATCH_USER_ID) throw new Error('poll config: testUserId must not be "' + WATCH_USER_ID + '", the user id of the scheduled runs');
  return { agentUserId, testUserId };
}

function normalizeConfig(raw) {
  const config = raw || {};
  if (config.chatId === undefined || config.chatId === null) throw new Error("poll config: chatId is required");
  if (config.userId === undefined || config.userId === null) throw new Error("poll config: userId is required");
  const identity = pollIdentity(config, config);
  return {
    chatId: String(config.chatId),
    userId: String(config.userId),
    agentUserId: identity.agentUserId,
    testUserId: identity.testUserId,
    leaseSeconds: config.leaseSeconds === undefined ? 300 : config.leaseSeconds,
    timeZone: config.timeZone,
    utcOffsetMinutes: config.utcOffsetMinutes,
    timeZoneLabel: config.timeZoneLabel,
    chatTurnDeadlineMinutes: config.chatTurnDeadlineMinutes === undefined ? 15 : config.chatTurnDeadlineMinutes,
    chatIdleMinutes: config.chatIdleMinutes === undefined ? 30 : config.chatIdleMinutes,
    chatMaxTurns: config.chatMaxTurns === undefined ? 40 : config.chatMaxTurns,
    offsetIdleHours: config.offsetIdleHours === undefined || config.offsetIdleHours > 24 ? 24 : config.offsetIdleHours,
  };
}

const REPLY_CONTEXT_LIMIT = 4096;
const NO_SESSION = { sessionId: null, sessionTurns: 0, lastTurnEndedAt: null };
const RECAP_EXCHANGES = 3;
const NEW_CONVERSATION_COMMAND = "/new";

function classify(update, config) {
  const message = update.message;
  if (!message) return { status: "ignored", reason: "not_a_message" };
  const chat = message.chat;
  const from = message.from;
  if (!chat || chat.type !== "private" || String(chat.id) !== config.chatId) {
    return { status: "rejected", reason: "foreign_chat", chatId: chat ? chat.id : null, chatType: chat ? chat.type : null };
  }
  if (!from || from.is_bot === true || String(from.id) !== config.userId) {
    return { status: "rejected", reason: "foreign_sender", chatId: chat.id, fromId: from ? from.id : null };
  }
  if (typeof message.text !== "string" || message.text === "") return { status: "ignored", reason: "no_text" };
  const staged = { status: "staged", chatId: chat.id, fromId: from.id, messageId: message.message_id, date: message.date, text: message.text };
  if (message.forward_origin) staged.forwarded = true;
  if (message.via_bot) staged.viaBot = true;
  // Only the local stand-in page sets this; the Bot API's Message has no such field.
  if (message.test === true) staged.test = true;
  return staged;
}

function startFailureText(outcome) {
  if (outcome.reason === "connect_failed") return "MongoDBot could not connect to Agent Engine";
  if (outcome.reason === "http_status") return "Agent Engine answered with an error" + (outcome.status ? " (HTTP " + outcome.status + ")" : "");
  if (outcome.reason === "request_failed") return "the request to Agent Engine failed";
  return "MongoDBot could not send its request to Agent Engine";
}

// The local runner issues the token itself and sends none to the stack, so there is no key to replace.
function localRefusalText(outcome) {
  const what = outcome.reason === "token_failed" ? "the local runner gave no Agent Engine token" : "the local agent stack refused the request (HTTP " + outcome.status + ")";
  return (
    what +
    ". There is no key to replace locally: check with `docker ps` that the stack runs, check invokeConfig.workspaceId in values.json in the runner's directory (MONGODBOT_LOCAL_DIR) against the Invoke URL that `pnpm run local:stack` prints, and restart the runner."
  );
}

function notAdmittedText(outcome, localRunner) {
  const lead = "Your message did not reach MongoDBot's agent: ";
  if (!isKeyFailure(outcome)) return lead + startFailureText(outcome) + ". It was not answered and will not be retried. Please send it again.";
  if (localRunner) return lead + localRefusalText(outcome) + " Then send your message again. It was not answered and will not be retried.";
  return lead + "the agent invoker key was refused by Agent Engine. Replace it using the rotation step in the deploy runbook, then send your message again. It was not answered and will not be retried.";
}

function uncertainText(outcome, reason, localRunner) {
  // The local gateway answers 502 when the playground cannot be reached.
  const cause = localRunner && reason === "http_status_unconfirmed" && outcome.status === 502 ? "the local agent could not be reached" : uncertainCauseText(reason);
  const next = localRunner
    ? "Check the stack with `docker ps` and, if it is down, start it with `pnpm run local:stack` in MongoDBot's folder, then send your message again if you still need an answer."
    : "Please send it again if you still need an answer.";
  return "MongoDBot could not confirm that your message reached its agent (" + cause + "), so it will not resend it. If an answer arrives later it is kept for inspection and not sent. " + next;
}

function uncertainCauseText(reason) {
  const timedOut = ["idle_timeout", "absolute_timeout", "stream_ended", "response_aborted", "response_error", "response_closed"];
  if (timedOut.indexOf(reason) !== -1) return "Agent Engine did not answer in time or the connection dropped";
  if (reason === "bind_failed" || reason === "no_session_id") return "MongoDBot could not record the run it started";
  return "an unexpected problem occurred";
}

function isKeyFailure(outcome) {
  return outcome.reason === "token_failed" || (outcome.reason === "http_status" && (outcome.status === 401 || outcome.status === 403));
}

// Bot API Message.reply_to_message holds the replied-to message; its `from` is a User with `is_bot`, and `text` is set for text messages.
function replyCandidate(message) {
  const quoted = message.reply_to_message;
  if (!quoted || typeof quoted !== "object" || !quoted.from || quoted.from.is_bot !== true) return null;
  if (typeof quoted.text !== "string" || quoted.text === "") return null;
  if (quoted.chat && String(quoted.chat.id) !== String(message.chat.id)) return null;
  return { botId: quoted.from.id, text: quoted.text.slice(0, REPLY_CONTEXT_LIMIT) };
}

function turnKey(update) {
  const message = update.message;
  const hasIdentity = message && message.chat && message.chat.id !== undefined && typeof message.message_id === "number";
  return hasIdentity ? message.chat.id + ":" + update.update_id + ":" + message.message_id : null;
}

const TERMINAL = ["succeeded", "failed", "uncertain"];
const IN_FLIGHT = ["pending", "invoked"];

function isLastTurn(config, chat) {
  return (chat.sessionTurns || 0) + 1 >= config.chatMaxTurns;
}

function conversationAfter(config, at, chat, active) {
  if (!active || active.status === "uncertain" || active.retireSession) return NO_SESSION;
  const succeeded = active.status === "succeeded";
  // A turn with no execution never ran: its work row can still name a session that was ended before the turn was claimed.
  const ran = succeeded || Boolean(active.executionId);
  const sessionId = ran ? active.sessionId || chat.sessionId : chat.sessionId;
  // A last turn that ran asked the platform to finish its session, whatever became of its answer.
  if (!sessionId || (ran && isLastTurn(config, chat))) return NO_SESSION;
  const lastTurnEndedAt = ran ? new Date(at) : chat.lastTurnEndedAt || null;
  return { sessionId, sessionTurns: (chat.sessionTurns || 0) + (ran ? 1 : 0), lastTurnEndedAt };
}

async function answeredExchange(deps, chat, active) {
  if (!active || active.status !== "succeeded" || active.retireSession || active.replyAllowed === false) return null;
  if (!active.result || active.result.kind !== "reply") return null;
  const asked = await deps.collections.telegram.findOne({ _id: chat.activeUpdateKey });
  if (!asked) return null;
  const exchange = { owner: asked.text, reply: active.result.summary };
  if (asked.forwarded) exchange.forwarded = true;
  if (asked.viaBot) exchange.viaBot = true;
  return exchange;
}

// Turn notices speak of "your message", and a test turn's message was not the owner's.
function markedForTest(row, notice) {
  return row.test ? Object.assign({}, notice, { text: "Test run, not your message. " + notice.text }) : notice;
}

async function release(deps, config, at, chat, active) {
  const { telegram } = deps.collections;
  const conversation = Object.assign({}, conversationAfter(config, at, chat, active));
  const exchange = await answeredExchange(deps, chat, active);
  if (exchange) conversation.recap = (chat.recap || []).concat([exchange]).slice(-RECAP_EXCHANGES);
  if (active && active.notice) await deps.emitNotice(markedForTest(active, active.notice));
  await telegram.updateOne({ _id: chat.activeUpdateKey }, { $set: { status: "done" } });
  await telegram.updateOne(
    { _id: "chat:" + config.chatId, activeWorkId: chat.activeWorkId },
    { $set: Object.assign({ activeWorkId: null, activeUpdateKey: null, activeSince: null }, conversation) }
  );
  if (deps.trust) await recordsOf(deps).turnEnded(chat.activeUpdateKey);
}

// With a runner's trust, a running turn is one it dispatched and has not ended. Anything else in the chat row was put
// there by something else, and would hold the owner's messages for as long as it likes.
async function ownTurn(deps, chat) {
  const entry = await recordsOf(deps).dispatchOf(chat.activeUpdateKey);
  return entry && !entry.ended && entry.workId === chat.activeWorkId ? entry : null;
}

async function dropForeignTurn(deps, config, chat) {
  await recordsOf(deps).notice(
    "foreign_turn:" + String(chat.activeWorkId).slice(0, 200),
    "Runner notice: MongoDBot released a running turn it did not start, which was holding your waiting messages. A turn left over from before an update of MongoDBot is released this way too. If you are still waiting for an answer, send your message again."
  );
  await deps.collections.telegram.updateOne(
    { _id: "chat:" + config.chatId, activeWorkId: chat.activeWorkId },
    { $set: Object.assign({ activeWorkId: null, activeUpdateKey: null, activeSince: null }, NO_SESSION) }
  );
}

async function timeOut(deps, config, at, chat) {
  const { telegram, work } = deps.collections;
  const message = await telegram.findOne({ _id: chat.activeUpdateKey });
  const sent = message ? "Your message from " + localStamp(message.date * 1000, config) : "Your message";
  await work.updateOne(
    { _id: chat.activeWorkId, status: { $in: IN_FLIGHT } },
    {
      $set: {
        status: "uncertain",
        reason: "chat_turn_timeout",
        replyAllowed: false,
        retireSession: true,
        timedOutAt: new Date(at),
        notice: {
          cause: "chat_turn_timeout:" + chat.activeWorkId,
          text:
            sent +
            " got no answer within " +
            config.chatTurnDeadlineMinutes +
            " minutes, so MongoDBot closed that conversation. If an answer arrives later it is kept for inspection and not sent. Your next message starts a new conversation.",
        },
      },
    }
  );
  const row = await work.findOne({ _id: chat.activeWorkId });
  if (row && row.reason === "chat_turn_timeout") await releaseRun(deps, at, row);
  return row;
}

// The turn is closed, so its run may not go on unseen: its cards are released where the runner decides them, and the
// platform is asked to cancel it. Without that confirmation a late answer is still read for inspection.
async function releaseRun(deps, at, row) {
  if (deps.trust && deps.trust.records) await deps.trust.records.release(row._id);
  if (!deps.cancelRun || !row.executionId || row.reconcileDone) return;
  if (await deps.cancelRun(row.executionId)) {
    await deps.collections.work.updateOne({ _id: row._id, reconcileDone: null }, { $set: { reconcileDone: new Date(at), reconcileOutcome: "released" } });
  }
}

async function recordLateRun(deps, config, at, workId, claimed, outcome, notice) {
  const { work } = deps.collections;
  const current = await work.findOne({ _id: workId });
  if (!current || current.status === "invoked") return "waiting";
  if (current.status === "succeeded") {
    await release(deps, config, at, claimed, current);
    return "released";
  }
  const late = { replyAllowed: false, retireSession: true, lateRunAt: new Date(at), notice };
  if (outcome.executionId) late.lateExecutionId = outcome.executionId;
  if (outcome.sessionId) late.lateSessionId = outcome.sessionId;
  await work.updateOne({ _id: workId }, { $set: late });
  await release(deps, config, at, claimed, await work.findOne({ _id: workId }));
  return "lost";
}

async function persistNotStarted(work, workId, row) {
  if (row.status !== "failed" && row.status !== "uncertain") return;
  await work.updateOne(
    { _id: workId, notice: null },
    {
      $set: {
        notice: {
          cause: "chat_turn_not_started:" + workId,
          text: "Your message was not sent to MongoDBot's agent because MongoDBot had already closed that turn. Please send it again.",
        },
      },
    }
  );
}

async function endIdleConversation(deps, config, at, chat) {
  if (!chat.sessionId || !chat.lastTurnEndedAt || at - chat.lastTurnEndedAt.getTime() <= config.chatIdleMinutes * 60000) return chat;
  await deps.collections.telegram.updateOne({ _id: "chat:" + config.chatId, activeWorkId: null }, { $set: NO_SESSION });
  return Object.assign({}, chat, NO_SESSION);
}

// There is one chat document, and its session and recap hold what one user said: neither may travel into another user's run.
// A document written before it recorded a user is the owner's.
async function conversationFor(deps, config, chat, userId) {
  if ((chat.userId || config.agentUserId) === userId) return chat;
  const cleared = Object.assign({ recap: [] }, NO_SESSION);
  await deps.collections.telegram.updateOne({ _id: "chat:" + config.chatId, activeWorkId: null }, { $set: cleared });
  return Object.assign({}, chat, cleared);
}

function isNewConversationCommand(update) {
  return update.text === NEW_CONVERSATION_COMMAND && !update.forwarded && !update.viaBot;
}

// The local runner's own notices go through its queue, never the outbox, where a planted row would swallow one. They quote
// only what the runner recorded itself or just received, never a stored row.
function runnerNoticeText(config, message, why) {
  const sent = typeof message.date === "number" ? " sent " + localStamp(message.date * 1000, config) : "";
  const words = typeof message.text === "string" && message.text !== "" ? ' ("' + message.text.slice(0, 80) + '")' : "";
  return "Runner notice: MongoDBot did not run a waiting message" + sent + words + ", because " + why + ". If you sent it and still want it, please send it again.";
}

async function dropMessage(deps, config, id, message, why) {
  const records = deps.trust.records;
  await records.notice("message:" + id, runnerNoticeText(config, message, why));
  await records.settle(id);
}

// With a runner's trust everything the poll decides on is the runner's: without its records it does not poll at all.
function recordsOf(deps) {
  if (!deps.trust) return null;
  if (!deps.trust.records) throw new Error("poll: a runner's trust without its records");
  return deps.trust.records;
}

// A message the runner staged and has not run: gone, or no longer waiting, without the runner having moved it.
async function checkPending(deps, config, replied) {
  const records = deps.trust.records;
  for (const entry of await records.pending()) {
    // Its row may not be written yet: Telegram has not been told it arrived, and sends it again.
    if (entry.state === "writing" && !replied) continue;
    const row = await deps.collections.telegram.findOne({ _id: entry.id });
    if (!row) await dropMessage(deps, config, entry.id, entry, "its record disappeared before it ran");
    else if (row.status !== "staged") {
      const handOff = await records.dispatchState(entry.id);
      // A hand-off is settled before the agent is called, so one that only began ran nothing. A new-conversation
      // command is recorded after it took effect.
      if (handOff === "done" || (handOff && entry.text === NEW_CONVERSATION_COMMAND)) await records.settle(entry.id);
      else await dropMessage(deps, config, entry.id, entry, handOff ? "its hand-off to the agent began and did not finish, and its record has changed since" : "its record was changed before it ran");
    }
  }
}

// Whether the row under this id is the message that just arrived.
function sameMessage(row, doc) {
  return ["updateId", "chatId", "date", "text", "forwarded", "viaBot", "test"].every((field) => row[field] === doc[field]);
}

// A message Telegram sends again after an update of the runner finds the row the earlier version stored.
async function keepStaged(deps, config, id, doc, inserted) {
  const { stamps, mark, records } = deps.trust;
  if (inserted) return records.staged(id);
  const stored = await deps.collections.telegram.findOne({ _id: id });
  const early = Boolean(stored) && stamps.stampedBeforeSlots(stored) && sameMessage(stored, doc);
  if (early && stamps.ran(mark, stored)) return records.settle(id);
  if (early || (Boolean(stored) && stamps.verifiedUpdate(stored) && sameMessage(stored, doc))) return records.staged(id);
  await dropMessage(deps, config, id, doc, "a different record was already stored under its number");
  return deps.collections.telegram.updateOne({ _id: id, status: "staged" }, { $set: { status: "refused", reason: "planted_row" } });
}

const REFUSED_BECAUSE = {
  unstamped: "it carries no stamp from this runner",
  altered: "it was changed after it arrived",
  expired: "it is more than 30 days old",
  other_chat: "it belongs to another chat",
  replayed: "it was already run once",
};
const STAGED_READ = 50;

const waitedThroughUpdate = (trust, config, at, row) =>
  trust.stamps.stampedBeforeSlots(row) && String(row.chatId) === config.chatId && at - row.stamp.issuedAt <= STAMP_MAX_AGE_MS && !trust.stamps.ran(trust.mark, row);

// With a runner's trust, only a row whose stamp holds and that was never dispatched may be next. The notice goes first,
// so a crash on the way repeats it (keyed by its cause).
async function nextStaged(deps, config, at) {
  const { telegram } = deps.collections;
  const trust = deps.trust;
  const rows = await telegram.find({ kind: "update", status: "staged" }).sort({ stagedAt: 1, updateId: 1 }).limit(trust ? STAGED_READ : 1).toArray();
  if (!trust) return rows[0];
  const refused = [];
  let next;
  rows.forEach((row) => {
    const reason = trust.stamps.updateRefusal(row, config.chatId, at, trust.mark);
    if (reason) refused.push({ row, reason });
    else if (!next || runsBefore(row, next)) next = row;
  });
  if (refused.length === 0) return next;
  const because = (reason) => REFUSED_BECAUSE[reason] + (reason === "altered" ? " (a change of bot, or between the chat page and Telegram, does this too)" : "");
  const unknown = [];
  for (const item of refused) {
    const waiting = await trust.records.pendingOf(item.row._id);
    if (waitedThroughUpdate(trust, config, at, item.row)) await dropMessage(deps, config, item.row._id, item.row, "it was waiting when MongoDBot was updated, and this version cannot run it as it was stored");
    else if (waiting) await dropMessage(deps, config, item.row._id, waiting, "it could not verify it as a new message of yours: " + because(item.reason));
    else unknown.push(item);
  }
  // Rows the runner has no waiting record of are announced together, so planting many does not fill the chat.
  if (unknown.length > 0) {
    const [one, them] = unknown.length === 1 ? ["a waiting message", "it as a new message"] : [unknown.length + " waiting messages", "them as new messages"];
    await trust.records.notice(
      "unverified_update:" + unknown[0].row._id,
      "Runner notice: MongoDBot did not run " + one + ", because it could not verify " + them + " of yours: " + because(unknown[0].reason) + ". If you sent it and still want it, please send it again."
    );
    for (const item of unknown) await trust.records.settle(item.row._id);
  }
  for (const item of refused) await telegram.updateOne({ _id: item.row._id, status: "staged" }, { $set: { status: "refused", reason: item.reason } });
  return next;
}

// Kept as soon as a run may exist, so a failure after that point cannot let the message run again.
async function keepMark(deps, row) {
  if (!deps.trust) return;
  deps.trust.mark = markAfter(deps.trust.mark, row);
  await deps.trust.keepMark(deps.trust.mark);
}

// The update is marked done last, so a crash on the way repeats the clearing and the notice (keyed by its cause).
async function startNewConversation(deps, config, at, command) {
  const { telegram } = deps.collections;
  const cleared = await telegram.updateOne({ _id: "chat:" + config.chatId, activeWorkId: null }, { $set: Object.assign({ recap: [] }, NO_SESSION) });
  if (cleared.matchedCount !== 1) return "waiting";
  await deps.emitNotice({ cause: "new_conversation:" + command.turnKey, text: "Started a new conversation." });
  const records = recordsOf(deps);
  if (records) await records.dispatching(command._id, { chatId: command.chatId, updateId: command.updateId });
  await telegram.updateOne({ _id: command._id }, { $set: { status: "done" } });
  if (records) await records.settle(command._id);
  await keepMark(deps, command);
  return dispatchNext(deps, config, at, await telegram.findOne({ _id: "chat:" + config.chatId }));
}

async function dispatchNext(deps, config, at, stored) {
  const { telegram, work } = deps.collections;
  if (!deps.startRun) return "paused";
  const next = await nextStaged(deps, config, at);
  if (!next) return "idle";
  if (isNewConversationCommand(next)) return startNewConversation(deps, config, at, next);
  const userId = next.test ? config.testUserId : config.agentUserId;
  const mark = next.test ? { test: true } : {};
  const chat = await conversationFor(deps, config, await endIdleConversation(deps, config, at, stored), userId);
  const workId = "work-chat-" + next.turnKey;
  // The chat page reads this to say that a conversation starts here; sessionId is overwritten once the run is bound.
  const starts = chat.sessionId ? {} : { newConversation: { recap: (chat.recap || []).length } };
  const records = recordsOf(deps);
  const earlier = records ? await records.dispatchState(next._id) : false;
  const planted = async () => {
    await dropMessage(deps, config, next._id, next, "a work item for it existed before the runner made one");
    await telegram.updateOne({ _id: next._id }, { $set: { status: "refused", reason: "planted_work" } });
    return "refused";
  };
  if (earlier === "done") {
    await dropMessage(deps, config, next._id, next, REFUSED_BECAUSE.replayed);
    await telegram.updateOne({ _id: next._id }, { $set: { status: "refused", reason: "replayed" } });
    return "refused";
  }
  if (records) {
    if (!earlier && (await work.findOne({ _id: workId }))) return planted();
    // Written before the work item and the row are, so a crash between them is not taken for someone else's change.
    await records.dispatching(next._id, { chatId: next.chatId, updateId: next.updateId, workId });
  }
  const made = await work.updateOne(
    { _id: workId },
    { $setOnInsert: Object.assign({ kind: "chat", status: "pending", userId, sessionId: chat.sessionId, createdAt: new Date(at) }, starts, mark) },
    { upsert: true }
  );
  if (records && !earlier && !made.upsertedId) {
    await records.undispatch(next._id);
    return planted();
  }
  const preclosed = await work.findOne({ _id: workId });
  if (preclosed.status !== "pending") await persistNotStarted(work, workId, preclosed);
  else if (preclosed.userId !== userId) await work.updateOne({ _id: workId, status: "pending" }, { $set: Object.assign({ userId, sessionId: chat.sessionId }, starts, mark) });
  const claimed = await telegram.findOneAndUpdate(
    { _id: "chat:" + config.chatId, activeWorkId: null },
    { $set: { activeWorkId: workId, activeUpdateKey: next._id, activeSince: new Date(at), userId } },
    { returnNewDocument: true }
  );
  if (!claimed) return "waiting";
  await telegram.updateOne({ _id: next._id }, { $set: { status: "dispatched", workId } });
  if (records) await records.settle(next._id);
  const existing = await work.findOne({ _id: workId });
  if (existing.status !== "pending") {
    if (existing.status === "invoked" || existing.status === "succeeded") await keepMark(deps, next);
    if (existing.status === "invoked") return "waiting";
    await persistNotStarted(work, workId, existing);
    await release(deps, config, at, claimed, await work.findOne({ _id: workId }));
    return existing.status === "succeeded" ? "released" : "not_started";
  }
  const payload = { kind: "chat", workId };
  if (next.test) payload.test = true;
  if (next.forwarded) payload.forwarded = true;
  if (next.viaBot) payload.viaBot = true;
  if (next.replyTo && typeof next.replyTo.text === "string") payload.replyTo = { text: next.replyTo.text };
  if (isLastTurn(config, chat)) payload.lastTurn = true;
  if (!chat.sessionId && chat.recap && chat.recap.length > 0) payload.recap = chat.recap;
  let outcome;
  try {
    outcome = await deps.startRun({
      workId,
      sessionId: chat.sessionId || undefined,
      userId,
      message: next.text,
      payload,
    });
  } catch (err) {
    outcome = { state: "uncertain", reason: "startRun threw: " + String(err && err.message).slice(0, 200) };
  }
  if (outcome.state !== "not_admitted") await keepMark(deps, next);
  if (outcome.state === "started") {
    const bound = await work.updateOne(
      { _id: workId, status: "pending" },
      { $set: { status: "invoked", executionId: outcome.executionId, sessionId: outcome.sessionId, invokedAt: new Date(at) } }
    );
    if (bound.matchedCount === 1) return "started";
    const lost = await recordLateRun(deps, config, at, workId, claimed, outcome, {
      cause: "chat_turn_lost:" + workId,
      text: "MongoDBot started working on your message but lost track of the run, so an answer will not be sent. Please send your message again.",
    });
    return lost === "waiting" ? "started" : lost;
  }
  const failed = outcome.state === "not_admitted";
  const reason = outcome.state === "not_admitted" || outcome.state === "uncertain" ? outcome.reason : "unrecognised startRun outcome";
  const ended = { status: failed ? "failed" : "uncertain", reason, replyAllowed: false, endedAt: new Date(at) };
  if (!failed) ended.retireSession = true;
  if (outcome.executionId) ended.executionId = outcome.executionId;
  if (outcome.sessionId) ended.sessionId = outcome.sessionId;
  ended.notice = failed
    ? { cause: "chat_turn_not_admitted:" + workId, text: notAdmittedText(outcome, deps.localRunner) }
    : { cause: "chat_turn_uncertain:" + workId, text: uncertainText(outcome, reason, deps.localRunner) };
  const marked = await work.updateOne({ _id: workId, status: "pending" }, { $set: ended });
  if (marked.matchedCount !== 1) return recordLateRun(deps, config, at, workId, claimed, outcome, ended.notice);
  await release(deps, config, at, claimed, await work.findOne({ _id: workId }));
  return failed ? "failed" : "uncertain";
}

async function advanceTurn(deps, config, at) {
  const { telegram, work } = deps.collections;
  await telegram.updateOne(
    { _id: "chat:" + config.chatId },
    { $setOnInsert: { kind: "chat", chatId: config.chatId, activeWorkId: null, activeUpdateKey: null, activeSince: null, sessionId: null } },
    { upsert: true }
  );
  let chat = await telegram.findOne({ _id: "chat:" + config.chatId });
  if (chat.activeWorkId) {
    let active = await work.findOne({ _id: chat.activeWorkId });
    const own = deps.trust ? await ownTurn(deps, chat) : null;
    // A finished turn is released below whoever put it there. Any other holds the owner's messages.
    if (deps.trust && !own && !(active && TERMINAL.indexOf(active.status) !== -1)) {
      await dropForeignTurn(deps, config, chat);
      return dispatchNext(deps, config, at, await telegram.findOne({ _id: "chat:" + config.chatId }));
    }
    // The runner's own clock, where there is a runner: the chat row's start time can be written by the agent.
    const since = own ? own.at : chat.activeSince ? chat.activeSince.getTime() : 0;
    const overdue = at - since >= config.chatTurnDeadlineMinutes * 60000;
    if (active && IN_FLIGHT.indexOf(active.status) !== -1 && overdue) active = await timeOut(deps, config, at, chat);
    // A deadline that stopped after closing the turn left its run neither released nor cancelled.
    else if (active && active.reason === "chat_turn_timeout") await releaseRun(deps, at, active);
    if (active && TERMINAL.indexOf(active.status) === -1) return "waiting";
    if (!active && !overdue) return "waiting";
    await release(deps, config, at, chat, active);
    chat = await telegram.findOne({ _id: "chat:" + config.chatId });
  }
  return dispatchNext(deps, config, at, chat);
}

// The local runner runs one poll at a time and holds the offset itself, so nothing in the poller row decides for it.
const ownPoller = (deps, holderId) => (deps.trust ? { _id: "poller" } : { _id: "poller", leaseHolder: holderId });

async function knownBotId(deps, holderId) {
  const { telegram } = deps.collections;
  const poller = await telegram.findOne({ _id: "poller" });
  if (poller && poller.botId) return poller.botId;
  const me = await deps.telegramApi.getMe();
  if (!me.ok) return null;
  await telegram.updateOne(ownPoller(deps, holderId), { $set: { botId: me.bot.id } });
  return me.bot.id;
}

async function stageUpdates(deps, config, holderId, at, updates, summary) {
  const { telegram } = deps.collections;
  let highest = null;
  for (const item of updates) {
    const verdict = classify(item, config);
    const candidate = verdict.status === "staged" ? replyCandidate(item.message) : null;
    if (candidate) {
      const botId = await knownBotId(deps, holderId);
      if (botId !== null && String(candidate.botId) === String(botId)) verdict.replyTo = { text: candidate.text };
      else verdict.replyToUnverified = botId === null ? "bot_id_unavailable" : "not_this_bot";
    }
    const key = turnKey(item);
    if (highest === null || item.update_id > highest) highest = item.update_id;
    summary[verdict.status] += 1;
    const doc = Object.assign({ kind: "update", updateId: item.update_id, stagedAt: new Date(at) }, verdict);
    if (key !== null) doc.turnKey = key;
    const id = "update:" + (key !== null ? key : item.update_id);
    if (deps.trust && doc.status === "staged") doc.stamp = deps.trust.stamps.stampUpdate(Object.assign({ _id: id }, doc), at);
    const records = doc.status === "staged" ? recordsOf(deps) : null;
    const dispatched = records ? await records.staging(id, { updateId: doc.updateId, date: doc.date, text: doc.text }) : false;
    const written = await telegram.updateOne({ _id: id }, { $setOnInsert: doc }, { upsert: true });
    if (records && !dispatched) await keepStaged(deps, config, id, doc, Boolean(written.upsertedId));
    if (verdict.reason === "no_text") {
      await deps.emitNotice({
        cause: "unsupported_message:" + key,
        text: "MongoDBot reads text messages only, so it could not read that one. Please send it as text.",
      });
    }
  }
  if (highest === null) return true;
  if (deps.trust) {
    await deps.trust.records.keepPoll({ offset: highest + 1, offsetAt: at });
    return true;
  }
  const advanced = await telegram.updateOne(
    { _id: "poller", leaseHolder: holderId },
    { $set: { offset: highest + 1, offsetAt: new Date(at) } }
  );
  return advanced.matchedCount === 1;
}

// Past the largest integer a double holds exactly there is no "next one"; App Services Functions lack the safe-integer test.
const LARGEST_EXACT_INTEGER = 9007199254740991;
const countable = (id) => typeof id === "number" && id % 1 === 0 && id >= 0 && id < LARGEST_EXACT_INTEGER;

async function pollerState(deps) {
  if (!deps.trust) return deps.collections.telegram.findOne({ _id: "poller" });
  const kept = await deps.trust.records.pollState();
  const date = (ms) => (ms === null ? null : new Date(ms));
  return { offset: kept.offset, offsetAt: date(kept.offsetAt), notBefore: date(kept.notBefore) };
}

async function pollOnce(deps, config, holderId, at) {
  const { telegram } = deps.collections;
  const records = recordsOf(deps);
  const poller = await pollerState(deps);
  let replied = false;
  const summary = { at, cause: "polled", staged: 0, rejected: 0, ignored: 0 };
  if (deps.configError) summary.configError = deps.configError;
  if (poller.notBefore !== null && poller.notBefore.getTime() > at) {
    summary.cause = "backoff";
  } else {
    const params = { limit: 100, timeout: 0, allowed_updates: ["message"] };
    const idle = poller.offsetAt ? at - poller.offsetAt.getTime() >= config.offsetIdleHours * 3600000 : true;
    if (poller.offset !== null && !idle) params.offset = poller.offset;
    if (poller.offset !== null && idle) summary.offsetDropped = true;
    const reply = await deps.telegramApi.getUpdates(params);
    if (!reply.ok) {
      summary.cause = "updates_unavailable";
      summary.kind = reply.kind;
      if (reply.retryAfterSeconds !== undefined) {
        summary.retryAfterSeconds = reply.retryAfterSeconds;
        // Bot API, ResponseParameters.retry_after is an Integer.
        if (records) await records.keepPoll({ notBefore: at + reply.retryAfterSeconds * 1000 });
        else await telegram.updateOne({ _id: "poller", leaseHolder: holderId }, { $set: { notBefore: new Date(at + reply.retryAfterSeconds * 1000) } });
      }
    } else {
      replied = true;
      // An id that is not a safe integer cannot be counted past.
      const updates = reply.updates.filter((item) => countable(item.update_id));
      if (!(await stageUpdates(deps, config, holderId, at, updates, summary))) return { at, cause: "lease_lost" };
    }
  }
  if (records) await checkPending(deps, config, replied);
  const owner = await telegram.updateOne(ownPoller(deps, holderId), { $set: { leaseCheckedAt: new Date(at) } });
  if (owner.matchedCount !== 1) return { at, cause: "lease_lost" };
  summary.turn = await advanceTurn(deps, config, at);
  await telegram.updateOne(ownPoller(deps, holderId), { $set: { lastRun: Object.assign({}, summary, { at: new Date(at) }) } });
  return summary;
}

async function runPoll(deps) {
  const config = normalizeConfig(deps.config);
  const { telegram } = deps.collections;
  const at = deps.now();
  await telegram.updateOne(
    { _id: "poller" },
    { $setOnInsert: { offset: null, offsetAt: null, notBefore: null, leaseHolder: null, leaseExpiresAt: new Date(0) } },
    { upsert: true }
  );
  if (recordsOf(deps)) return pollOnce(deps, config, deps.holderId, at);
  const held = await telegram.findOneAndUpdate(
    { _id: "poller", leaseExpiresAt: { $lt: new Date(at) } },
    { $set: { leaseHolder: deps.holderId, leaseExpiresAt: new Date(at + config.leaseSeconds * 1000) } },
    { returnNewDocument: true }
  );
  if (!held) return { at, cause: "lease_held" };
  try {
    return await pollOnce(deps, config, deps.holderId, at);
  } finally {
    await telegram.updateOne({ _id: "poller", leaseHolder: deps.holderId }, { $set: { leaseExpiresAt: new Date(0) } });
  }
}

module.exports = { runPoll, pollIdentity };
