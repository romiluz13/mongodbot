"use strict";

const { renderResult, capText } = require("./render");

const HOUR = 3600 * 1000;
const PAGE_SIZE = 500;

// Telegram Bot API, Making requests: "In case of an unsuccessful request, 'ok' equals False and the error is explained
// in the 'description'. An Integer 'error_code' field is also returned." Only such a body with a 4xx error_code, or flood
// control ("retry_after", error_code 429), proves Telegram refused the message, so a retry is safe. A 5xx, a gateway
// page, no response, or an unreadable answer may follow a send that happened, so it is an unknown outcome.
function isDefiniteFailure(reply) {
  if (reply.kind !== "telegram_error" && reply.kind !== "rate_limited") return false;
  return typeof reply.errorCode === "number" && reply.errorCode >= 400 && reply.errorCode <= 499;
}
const CHAT_TURN_CAUSE = /^chat_turn_/;
// The run that prepares fix cards and the weekly checkup may start in quiet hours, and nothing about them is worth waking the owner for.
const MORNING_RUN_CAUSE = /^(fix_run|checkup)_|:work-(fixes|checkup)-/;
// What MongoDBot says after the fact about time it missed: it can wait for morning, and belongs together.
const CATCH_UP_CAUSE = /^(down|daily_skipped):/;

function isArray(value) {
  return Object.prototype.toString.call(value) === "[object Array]";
}

function normalizeConfig(raw) {
  const config = raw || {};
  if (config.chatId === undefined || config.chatId === null) throw new Error("deliver config: chatId is required");
  return {
    chatId: String(config.chatId),
    groupId: config.groupId || null,
    clusterName: config.clusterName || null,
    quietHours: config.quietHours || null,
    timeZone: config.timeZone,
    utcOffsetMinutes: config.utcOffsetMinutes,
    timeZoneLabel: config.timeZoneLabel,
    freshnessHours: config.freshnessHours === undefined ? 24 : config.freshnessHours,
    maxAttempts: config.maxAttempts === undefined ? 5 : config.maxAttempts,
    retryBaseSeconds: config.retryBaseSeconds === undefined ? 60 : config.retryBaseSeconds,
    claimExpirySeconds: config.claimExpirySeconds === undefined ? 600 : config.claimExpirySeconds,
    readRetrySeconds: config.readRetrySeconds === undefined ? 300 : config.readRetrySeconds,
    maxPages: config.maxPages === undefined ? 20 : config.maxPages,
    maxRows: config.maxRows === undefined ? 25 : config.maxRows,
  };
}

function quiet(deps, config, at) {
  return deps.isQuiet(at, { quietHours: config.quietHours, timeZone: config.timeZone, utcOffsetMinutes: config.utcOffsetMinutes, timeZoneLabel: config.timeZoneLabel });
}

// A read-only current-alert read. null means the read was incomplete, which is never evidence that an alert cleared.
async function readOpenAlertIds(deps, config) {
  if (!config.groupId || !config.clusterName) return null;
  const open = {};
  for (let pageNum = 1; pageNum <= config.maxPages; pageNum++) {
    let page;
    try {
      page = await deps.reader.listAlerts({ groupId: config.groupId, status: "OPEN", pageNum, itemsPerPage: PAGE_SIZE, includeCount: false });
    } catch (err) {
      return null;
    }
    if (!page.ok) return null;
    const results = page.body && page.body.results;
    if (!isArray(results)) return null;
    if (results.length === 0) return open;
    results.forEach((item) => {
      // An alert that names no cluster is about the whole project.
      if (item.status === "OPEN" && (!item.clusterName || item.clusterName === config.clusterName)) open[item.id] = true;
    });
  }
  return null;
}

function hasOperatorClaim(result) {
  return result.claims.some((claim) => claim.label === "OPERATOR-PROVIDED");
}

// One message for every catch-up notice waiting. The others' words are saved in this row before their own are dropped,
// so a run that stops in between loses none of them.
async function catchUp(deps, config, claim, at) {
  const { outbox } = deps.collections;
  const waiting = await outbox.find({ kind: "notice", status: { $in: ["queued", "held"] } }).sort({ createdAt: 1 }).limit(config.maxRows).toArray();
  const others = waiting.filter((row) => CATCH_UP_CAUSE.test(row.cause || ""));
  let text = claim.text;
  others.forEach((row) => {
    if (text.indexOf(row.text) === -1) text += "\n\n" + row.text;
  });
  if (text !== claim.text) await outbox.updateOne({ _id: claim._id, claimToken: deps.holderId }, { $set: { text } });
  for (const row of others) {
    await outbox.updateOne({ _id: row._id, status: { $in: ["queued", "held"] } }, { $set: { status: "dropped", droppedReason: "merged", droppedAt: new Date(at) } });
  }
  return { send: capText(text) };
}

async function planNotice(deps, config, claim, at) {
  if (CATCH_UP_CAUSE.test(claim.cause || "")) return quiet(deps, config, at) ? { hold: "quiet_hours" } : catchUp(deps, config, claim, at);
  if (MORNING_RUN_CAUSE.test(claim.cause || "") && quiet(deps, config, at)) return { hold: "quiet_hours" };
  if (CHAT_TURN_CAUSE.test(claim.cause || "")) {
    // lib/poll's chat-turn notices name the work row after the first colon; reconcile may have made it succeeded since.
    const workId = claim.cause.slice(claim.cause.indexOf(":") + 1);
    const row = await deps.collections.work.findOne({ _id: workId });
    if (row && row.status === "succeeded") return { drop: "turn_succeeded" };
  }
  return { send: capText(claim.text) };
}

async function planRequested(deps, claim, work) {
  if (!work || work.status !== "succeeded" || work.replyAllowed === false || work.retireSession === true) return { drop: "reply_not_allowed" };
  let ownerMessage = null;
  if (hasOperatorClaim(claim.result)) {
    const update = await deps.collections.telegram.findOne({ kind: "update", workId: claim.workId });
    ownerMessage = update ? update.text : null;
  }
  return { send: renderResult(claim, { ownerMessage }) };
}

// A findings run has no alerts; its work row names the findings it explains. null means the read failed, never that they cleared.
async function hasUnresolvedFinding(deps, ids) {
  try {
    return (await deps.collections.findings.findOne({ _id: { $in: ids }, state: { $ne: "resolved" } })) !== null;
  } catch (err) {
    return null;
  }
}

async function planUnsolicited(deps, config, claim, work, at) {
  if (!work || work.status !== "succeeded") return { drop: "work_not_succeeded" };
  const observed = claim.observedAt || claim.createdAt;
  if (observed && at - new Date(observed).getTime() > config.freshnessHours * HOUR) return { drop: "stale" };
  const findingsRun = work.kind === "findings_delta";
  const ids = findingsRun ? work.candidateIds : claim.alertIds;
  if (!isArray(ids) || ids.length === 0) return { drop: findingsRun ? "no_finding_ids" : "no_alert_ids" };
  if (quiet(deps, config, at)) return { hold: "quiet_hours" };
  if (findingsRun) {
    const unresolved = await hasUnresolvedFinding(deps, ids);
    if (unresolved === null) return { hold: "finding_read_incomplete", retryAt: at + config.readRetrySeconds * 1000 };
    return unresolved ? { send: renderResult(claim, {}) } : { drop: "cleared" };
  }
  const open = await readOpenAlertIds(deps, config);
  if (open === null) return { hold: "alert_read_incomplete", retryAt: at + config.readRetrySeconds * 1000 };
  if (!ids.some((id) => open[id] === true)) {
    await deps.emitNotice({ cause: "cleared_result:" + claim._id, text: lineOf(claim) + ". It has since cleared, so its diagnosis was not sent." });
    return { drop: "cleared" };
  }
  return { send: renderResult(claim, {}) };
}

async function plan(deps, config, claim, at) {
  if (claim.kind === "notice") return planNotice(deps, config, claim, at);
  if (claim.kind !== "result") return { drop: "unknown_kind" };
  if (!claim.result) return { drop: "result_missing" };
  const work = await deps.collections.work.findOne({ _id: claim.workId });
  return claim.unsolicited ? planUnsolicited(deps, config, claim, work, at) : planRequested(deps, claim, work);
}

function failureOf(reply, at) {
  const failure = { kind: reply.kind, at: new Date(at) };
  if (reply.status !== undefined) failure.status = reply.status;
  if (reply.errorCode !== undefined) failure.errorCode = reply.errorCode;
  if (reply.description !== undefined) failure.description = String(reply.description).slice(0, 200);
  return failure;
}

function backoffMs(config, attempts) {
  let seconds = config.retryBaseSeconds;
  for (let i = 1; i < attempts; i++) seconds *= 2;
  return seconds * 1000;
}

async function noteProblem(deps, claim, cause, text) {
  // Telling the owner about a notice that cannot be delivered would loop, so a notice is only recorded.
  if (claim.kind !== "result") return;
  await deps.emitNotice({ cause: cause + ":" + claim._id, text });
}

function lineOf(claim) {
  return typeof claim.alertLine === "string" && claim.alertLine !== "" ? claim.alertLine : "Alert: details were not saved";
}

function sendCauseText(kind) {
  if (kind === "network_error") return "a network error";
  if (kind === "http_error" || kind === "bad_response") return "Telegram's answer could not be read";
  if (kind === "telegram_error") return "Telegram refused it";
  if (kind === "rate_limited") return "Telegram was limiting requests";
  return "an unexpected error";
}

// A finding names its alert; a chat reply names the message it answers.
function subjectOf(claim) {
  return claim.unsolicited ? { lead: lineOf(claim) + "\n\nMongoDBot", what: "finding" } : { lead: "MongoDBot", what: "reply to your message" };
}

async function attempt(deps, config, id) {
  const { outbox } = deps.collections;
  const at = deps.now();
  const claim = await outbox.findOneAndUpdate(
    {
      _id: id,
      status: { $in: ["queued", "held"] },
      $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: new Date(at) } }],
    },
    { $set: { status: "claimed", claimedAt: new Date(at), claimToken: deps.holderId, sendStartedAt: null } },
    { returnNewDocument: true }
  );
  if (!claim) return { outcome: "not_claimed" };
  const mine = { _id: id, claimToken: deps.holderId, status: "claimed" };

  const verdict = await plan(deps, config, claim, at);
  if (verdict.drop) {
    await outbox.updateOne(mine, { $set: { status: "dropped", droppedReason: verdict.drop, droppedAt: new Date(at), claimToken: null } });
    return { outcome: "dropped", reason: verdict.drop };
  }
  if (verdict.hold) {
    await outbox.updateOne(mine, {
      $set: {
        status: "held",
        heldReason: verdict.hold,
        heldAt: new Date(at),
        nextAttemptAt: verdict.retryAt ? new Date(verdict.retryAt) : null,
        claimToken: null,
      },
    });
    return { outcome: "held", reason: verdict.hold };
  }

  const started = await outbox.updateOne(mine, { $set: { sendStartedAt: new Date(at) }, $inc: { attempts: 1 } });
  if (started.matchedCount !== 1) return { outcome: "lost" };
  const attempts = (claim.attempts || 0) + 1;
  let reply;
  try {
    // Bot API LinkPreviewOptions.is_disabled: no link preview for text the model wrote.
    reply = await deps.telegramApi.sendMessage({ chat_id: config.chatId, text: verdict.send, link_preview_options: { is_disabled: true } });
  } catch (err) {
    reply = { ok: false, kind: "send_threw" };
  }

  if (reply.ok) {
    await outbox.updateOne(mine, { $set: { status: "sent", sentAt: new Date(deps.now()), telegramMessageId: reply.message.message_id } });
    return { outcome: "sent" };
  }
  const definite = isDefiniteFailure(reply);
  // A result is never resent after an unknown outcome. A status notice is: a duplicate notice is acceptable, a lost one is not.
  if (!definite && claim.kind === "result") {
    await outbox.updateOne(mine, { $set: { status: "uncertain", uncertainReason: reply.kind, uncertainAt: new Date(at), claimToken: null } });
    await noteProblem(
      deps,
      claim,
      "delivery_uncertain",
      subjectOf(claim).lead + " tried to send its " + subjectOf(claim).what + " but could not confirm that it arrived (" + sendCauseText(reply.kind) + "). It will not send it again."
    );
    return { outcome: "uncertain", reason: reply.kind };
  }
  const failure = failureOf(reply, at);
  if (attempts >= config.maxAttempts) {
    if (!definite) {
      await outbox.updateOne(mine, { $set: { status: "uncertain", uncertainReason: reply.kind, uncertainAt: new Date(at), lastFailure: failure, claimToken: null } });
      return { outcome: "uncertain", reason: reply.kind };
    }
    await outbox.updateOne(mine, { $set: { status: "failed", failedAt: new Date(at), lastFailure: failure, claimToken: null } });
    await noteProblem(
      deps,
      claim,
      "delivery_failed",
      subjectOf(claim).lead + " could not deliver its " + subjectOf(claim).what + " to Telegram after " + attempts + " attempts (" + sendCauseText(reply.kind) + "). It was not delivered."
    );
    return { outcome: "failed", reason: reply.kind };
  }
  const wait = definite && reply.kind === "rate_limited" && reply.retryAfterSeconds !== undefined ? reply.retryAfterSeconds * 1000 : backoffMs(config, attempts);
  await outbox.updateOne(mine, { $set: { status: "queued", nextAttemptAt: new Date(at + wait), lastFailure: failure, claimToken: null } });
  return { outcome: "retry", reason: reply.kind };
}

// An attempt whose claim has outlived any Function run either never started sending (so it goes back to the queue)
// or may have sent (so it becomes uncertain and is never repeated automatically).
async function expireClaims(deps, config, summary, at) {
  const { outbox } = deps.collections;
  const cutoff = new Date(at - config.claimExpirySeconds * 1000);
  const stale = await outbox.find({ status: "claimed", claimedAt: { $lt: cutoff } }).limit(config.maxRows).toArray();
  for (const row of stale) {
    const mine = { _id: row._id, status: "claimed", claimToken: row.claimToken };
    if (row.sendStartedAt && row.kind === "notice" && (row.attempts || 0) < config.maxAttempts) {
      const retryAt = new Date(at + backoffMs(config, row.attempts || 1));
      const moved = await outbox.updateOne(mine, { $set: { status: "queued", nextAttemptAt: retryAt, claimToken: null, claimedAt: null } });
      if (moved.matchedCount === 1) summary.released += 1;
    } else if (row.sendStartedAt) {
      const moved = await outbox.updateOne(mine, { $set: { status: "uncertain", uncertainReason: "claim_expired", uncertainAt: new Date(at), claimToken: null } });
      if (moved.matchedCount !== 1) continue;
      summary.uncertain += 1;
      await noteProblem(
        deps,
        row,
        "delivery_uncertain",
        subjectOf(row).lead + " may have sent its " + subjectOf(row).what + " but never confirmed it (the attempt expired). It will not send it again."
      );
    } else {
      const moved = await outbox.updateOne(mine, { $set: { status: "queued", claimToken: null, claimedAt: null } });
      if (moved.matchedCount === 1) summary.released += 1;
    }
  }
}

async function deliverOne(deps, id) {
  return attempt(deps, normalizeConfig(deps.config), id);
}

async function recoverOutbox(deps) {
  const config = normalizeConfig(deps.config);
  const at = deps.now();
  const summary = { at: new Date(at), uncertain: 0, released: 0, attempted: 0, outcomes: {}, errors: [] };
  try {
    await expireClaims(deps, config, summary, at);
  } catch (err) {
    summary.errors.push({ id: null, message: String(err && err.message).slice(0, 200) });
  }
  const isQuietNow = quiet(deps, config, at);
  const due = {
    status: { $in: ["queued", "held"] },
    $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: new Date(at) } }],
  };
  // Rows held for quiet hours cannot be sent now, so they must not fill the page and starve a notice behind them.
  if (isQuietNow) due.heldReason = { $ne: "quiet_hours" };
  const rows = await deps.collections.outbox
    .find(due)
    .sort({ createdAt: 1 })
    .limit(config.maxRows)
    .toArray();
  for (const row of rows) {
    summary.attempted += 1;
    try {
      const out = await attempt(deps, config, row._id);
      summary.outcomes[out.outcome] = (summary.outcomes[out.outcome] || 0) + 1;
    } catch (err) {
      summary.errors.push({ id: row._id, message: String(err && err.message).slice(0, 200) });
    }
  }
  return summary;
}

module.exports = { deliverOne, recoverOutbox };
