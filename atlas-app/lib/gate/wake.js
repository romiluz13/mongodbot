"use strict";

function startFailureText(outcome) {
  if (outcome.reason === "connect_failed") return "MongoDBot could not connect to Agent Engine";
  if (outcome.reason === "http_status") return "Agent Engine answered with an error" + (outcome.status ? " (HTTP " + outcome.status + ")" : "");
  if (outcome.reason === "request_failed") return "the request to Agent Engine failed";
  return "MongoDBot could not send its request to Agent Engine";
}

function isKeyFailure(outcome) {
  return outcome.reason === "token_failed" || (outcome.reason === "http_status" && (outcome.status === 401 || outcome.status === 403));
}

// The local runner issues the token itself and sends none to the stack, so there is no key to replace.
function localRefusalText(outcome) {
  const what = outcome.reason === "token_failed" ? "the local runner gave no Agent Engine token" : "the local agent stack refused the request (HTTP " + outcome.status + ")";
  return (
    what +
    ". There is no key to replace locally: check with `docker ps` that the stack runs, check invokeConfig.workspaceId in values.json in the runner's directory (MONGODBOT_LOCAL_DIR) against the Invoke URL that `pnpm run local:stack` prints, and restart the runner."
  );
}

function uncertainCauseText(reason) {
  const timedOut = ["idle_timeout", "absolute_timeout", "stream_ended", "response_aborted", "response_error", "response_closed"];
  if (timedOut.indexOf(reason) !== -1) return "Agent Engine did not answer in time or the connection dropped";
  if (reason === "bind_failed" || reason === "no_session_id") return "MongoDBot could not record the run it started";
  return "an unexpected problem occurred";
}

function notAdmittedReasonKey(outcome) {
  return outcome.reason === "http_status" && outcome.status ? "http_status:" + outcome.status : String(outcome.reason).slice(0, 40);
}

// Scheduled runs are their own user: what the platform records of them, read off the watched cluster, must not become
// the owner's long-term memory. The payload names the owner, whose saved preferences such a run lists and never writes.
const WATCH_USER_ID = "watch";

// One agent run for a pending work item: charge the daily budget, call startRun, and record how it went on the work item.
// `wake.notices` builds the texts for the three failure paths; the caller owns what the notices say.
async function startWake(deps, config, wake) {
  const { collections } = deps;
  const { workId, sessionId, day, message, payload, notices, at } = wake;

  const budgetId = "budget:" + day;
  await collections.gateState.updateOne({ _id: budgetId }, { $setOnInsert: { used: 0 } }, { upsert: true });
  // The local runner counts the day in its own directory; the row then only shows the count.
  let charged;
  if (deps.runner) {
    charged = await deps.runner.charge(day, config.dailyBudget);
    if (charged) await collections.gateState.updateOne({ _id: budgetId }, { $inc: { used: 1 } });
  } else {
    charged = await collections.gateState.findOneAndUpdate({ _id: budgetId, used: { $lt: config.dailyBudget } }, { $inc: { used: 1 } }, { returnNewDocument: true });
  }
  if (!charged) {
    // Told first: a notice that cannot be written leaves the alert owed, not dropped.
    await deps.emitNotice(notices.budgetExhausted());
    await collections.work.updateOne(
      { _id: workId },
      { $set: { status: "failed", failure: { reason: "budget_exhausted", at: new Date(at) } } }
    );
    return { cause: "budget_exhausted", workId };
  }

  let outcome;
  try {
    const ownerNamed = Object.assign({}, payload, { ownerUserId: config.agentUserId });
    outcome = await deps.startRun({ workId, sessionId, userId: WATCH_USER_ID, message, payload: ownerNamed });
  } catch (err) {
    outcome = { state: "uncertain", reason: "startRun threw: " + err.message };
  }

  if (outcome.state === "started") {
    await collections.work.updateOne(
      { _id: workId },
      {
        $set: {
          status: "invoked",
          executionId: outcome.executionId,
          sessionId: outcome.sessionId,
          invokedAt: new Date(at),
        },
      }
    );
    return { cause: "wake", workId, outcome: "started" };
  }
  if (outcome.state === "not_admitted") {
    // Told first: if the notice cannot be written the work stays pending, and the stale sweep tells the owner later.
    await deps.emitNotice(notices.notAdmitted(outcome));
    await collections.work.updateOne(
      { _id: workId },
      { $set: { status: "failed", failure: { reason: outcome.reason, at: new Date(at) } } }
    );
    return { cause: "wake", workId, outcome: "not_admitted" };
  }
  const reason = outcome.state === "uncertain" ? outcome.reason : "unrecognised startRun outcome";
  await deps.emitNotice(notices.uncertain(reason, outcome));
  const uncertain = { status: "uncertain", uncertainReason: reason, uncertainAt: new Date(at) };
  if (outcome.executionId) uncertain.executionId = outcome.executionId;
  if (outcome.sessionId) uncertain.sessionId = outcome.sessionId;
  await collections.work.updateOne({ _id: workId, status: "pending" }, { $set: uncertain });
  return { cause: "wake", workId, outcome: "uncertain", executionId: outcome.executionId };
}

module.exports = { WATCH_USER_ID, startWake, startFailureText, isKeyFailure, localRefusalText, uncertainCauseText, notAdmittedReasonKey };
