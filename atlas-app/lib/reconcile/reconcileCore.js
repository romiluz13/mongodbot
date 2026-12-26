"use strict";

const schema = require("./result.schema");
const { createValidator } = require("./resultValidator");

const validator = createValidator(schema);

// runner-shared models.ts:44-52 (ExecutionStatusSchema), in the order the client lists them.
const STATUSES = ["pending", "running", "suspended", "resuming", "completed", "error", "cancelled"];
const WAITING = ["pending", "running", "suspended", "resuming"];
const IN_FLIGHT = ["pending", "invoked"];
const OPEN_STATUSES = ["pending", "invoked", "uncertain", "failed"];
const HOUR = 3600 * 1000;
const STATE_ID = "reconcile";

function isObject(value) {
  return value !== null && typeof value === "object" && Object.prototype.toString.call(value) !== "[object Array]";
}

function normalizeConfig(raw) {
  const config = raw || {};
  return {
    horizonHours: config.horizonHours === undefined ? 24 : config.horizonHours,
    maxRows: config.maxRows === undefined ? 50 : config.maxRows,
    tickBudgetMs: config.tickBudgetMs === undefined ? 150000 : config.tickBudgetMs,
  };
}

// A row whose reply may still be sent: an unsolicited row that is not retired, or a chat turn the poll has not closed.
function isLive(row) {
  if (row.retireSession === true) return false;
  if (row.kind === "chat") return IN_FLIGHT.indexOf(row.status) !== -1 && row.replyAllowed !== false;
  return IN_FLIGHT.concat("uncertain").indexOf(row.status) !== -1;
}

// The same condition as isLive, written as the filter of the update that moves the row, so a row the poll closed in between does not match.
// reconcileDone: null matches only a row no run has settled, so an overlapping run cannot write it a second time.
function liveFilter(row) {
  if (row.kind === "chat") return { _id: row._id, status: { $in: IN_FLIGHT }, replyAllowed: { $ne: false }, retireSession: { $ne: true }, reconcileDone: null };
  return { _id: row._id, status: { $in: IN_FLIGHT.concat("uncertain") }, retireSession: { $ne: true }, reconcileDone: null };
}

function targetsOf(row) {
  const targets = [];
  if (row.executionId && !row.reconcileDone) {
    targets.push({ executionId: row.executionId, sessionId: row.sessionId, doneField: "reconcileDone", late: !isLive(row) });
  }
  if (row.lateExecutionId && !row.lateReconcileDone && row.lateExecutionId !== row.executionId) {
    targets.push({ executionId: row.lateExecutionId, sessionId: row.lateSessionId, doneField: "lateReconcileDone", late: true });
  }
  return targets;
}

function unwrap(body) {
  // The public example wraps the status under `execution` and may omit `result`; the runner model is flat.
  const execution = isObject(body.execution) ? body.execution : body;
  return {
    executionId: execution.execution_id,
    sessionId: execution.session_id,
    status: execution.status,
    result: execution.result !== undefined ? execution.result : body.result,
  };
}

function reject(reason, detail) {
  return { rejected: { reason, detail: detail ? String(detail).slice(0, 300) : undefined } };
}

function readResult(raw, row) {
  if (raw === undefined || raw === null) return reject("no_result");
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch (err) {
      return reject("result_unreadable");
    }
  } else if (!isObject(raw)) {
    return reject("result_unreadable");
  }
  const verdict = validator.validate(value);
  if (!verdict.ok) return reject("schema", verdict.error);
  if (value.workId !== "unknown" && value.workId !== row._id) {
    return reject("foreign_work_id", "the result named work item " + value.workId);
  }
  const isChat = row.kind === "chat";
  if (value.kind !== "unavailable" && value.kind !== (isChat ? "reply" : "finding")) {
    return reject("kind_mismatch", "a " + value.kind + " cannot answer a " + (isChat ? "chat" : "unsolicited") + " work item");
  }
  if (!isChat && value.kind === "finding" && value.claims.filter((claim) => claim.label !== "OPERATOR-PROVIDED").length === 0) {
    return reject("no_evidence_claims");
  }
  return { result: Object.assign({}, value, { workId: row._id }) };
}

function alertLineOf(row) {
  return typeof row.alertLine === "string" && row.alertLine !== "" ? row.alertLine : "Alert: details were not saved";
}

function isArrayLike(value) {
  return Object.prototype.toString.call(value) === "[object Array]";
}

function endedText(status) {
  if (status === "error") return "ended with an error";
  if (status === "cancelled") return "was cancelled before it finished";
  return "ended before it finished";
}

// A run that gave up may already have saved a preference; unless the notice says so, the owner sends it again.
function nextStep(saved) {
  if (saved.texts.length === 0) return "Please send your message again.";
  return "Your preference was saved before that, so you do not need to send it again: " + saved.texts.map((text) => "\"" + text + "\"").join(", ") + saved.replacing;
}

// The ending that asks a saving message to remove preferences, read as the agent's preferenceTools.ts reads it.
const NUMBER = "#?[1-9][0-9]{0,3}";
const REPLACE_CLAUSE = new RegExp("\\(\\s*(?:instead of|\\u05d1\\u05de\\u05e7\\u05d5\\u05dd)\\s*(" + NUMBER + "(?:\\s*(?:,|and|\\u05d5-?)\\s*" + NUMBER + ")*)\\s*\\)\\s*[.!]?\\s*$", "i");
const BIDI_CONTROLS = /[\u202a-\u202e\u2066-\u2069]/g;

function replacedNumbers(text) {
  const found = REPLACE_CLAUSE.exec(text.replace(BIDI_CONTROLS, "").normalize("NFKC").trim());
  const numbers = found ? found[1].match(/[0-9]+/g).map(Number) : [];
  return numbers.filter((number, i) => numbers.indexOf(number) === i);
}

function listed(numbers) {
  const marked = numbers.map((number) => "#" + number);
  return marked.length === 1 ? marked[0] : marked.slice(0, -1).join(", ") + " and " + marked[marked.length - 1];
}

// The save comes before the removal, so a run can end with the new preference saved and an old one it replaces still held.
async function stillHeld(deps, row, doc, summary) {
  const numbers = replacedNumbers(doc.text);
  if (numbers.length === 0) return "";
  const these = (list) => (list.length === 1 ? "The preference it was to replace, " : "The preferences it was to replace, ") + listed(list);
  try {
    const found = await deps.collections.ownerPreferences.find({ userId: doc.userId, number: { $in: numbers } }).limit(numbers.length + 1).toArray();
    const held = numbers.filter((number) => found.some((old) => old.number === number && old._id !== doc._id));
    if (held.length === 0) return "";
    return "\n" + these(held) + (held.length === 1 ? ", was" : ", were") + " not removed. To remove " + (held.length === 1 ? "it" : "them") + ", send: Forget: " + held.join(", ");
  } catch (err) {
    summary.errors.push({ workId: row._id, message: "replaced preferences unreadable: " + String(err && err.message).slice(0, 150) });
    return "\nMongoDBot could not check whether " + these(numbers).replace(/^The/, "the") + (numbers.length === 1 ? ", was" : ", were") + " removed. Ask for your saved preferences to see.";
  }
}

async function savedBy(deps, row, summary) {
  const nothing = { texts: [], replacing: "" };
  const preferences = deps.collections.ownerPreferences;
  if (row.kind !== "chat" || !preferences) return nothing;
  let found;
  try {
    found = await preferences.find({ workId: row._id }).limit(5).toArray();
  } catch (err) {
    summary.errors.push({ workId: row._id, message: "saved preferences unreadable: " + String(err && err.message).slice(0, 150) });
    return nothing;
  }
  const saved = found.filter((doc) => typeof doc.text === "string" && doc.text !== "");
  let replacing = "";
  for (const doc of saved) replacing += await stillHeld(deps, row, doc, summary);
  return { texts: saved.map((doc) => doc.text), replacing };
}

function whereToLook(row) {
  if (row.checkup) return "It changed nothing, and this topic comes round again next week.";
  return row.fixCards ? "A card it had already prepared is on the chat page; for another, ask me in chat." : "Look at the alert in Atlas.";
}

// Only a daily review's run carries dayRunsAgain, and only a run that ended empty releases its date.
function afterAnEndedRun(row) {
  if (row.fixCards || row.checkup) return whereToLook(row);
  if (row.dayRunsAgain === true) return "The daily review runs again at a later check today, before quiet hours.";
  if (row.dayRunsAgain === false) return "It will not run again today. Look at the alert in Atlas.";
  return "It will not retry. Look at the alert in Atlas.";
}

function noticeFor(row, kind, detail, saved) {
  const chat = row.kind === "chat";
  const line = alertLineOf(row) + "\n\n";
  if (kind === "failed") {
    return chat
      ? {
          cause: "chat_turn_failed:" + row._id,
          text: "MongoDBot's agent " + endedText(detail) + " while answering your message, so no answer will be sent. " + nextStep(saved),
        }
      : {
          cause: "execution_failed:" + row._id,
          text: line + "MongoDBot's diagnosis run " + endedText(detail) + ", so no finding was produced. " + afterAnEndedRun(row),
        };
  }
  if (kind === "rejected") {
    return chat
      ? {
          cause: "chat_turn_rejected:" + row._id,
          text: "MongoDBot's agent answered your message, but the answer failed MongoDBot's checks, so it was not sent. " + nextStep(saved),
        }
      : {
          cause: "result_rejected:" + row._id,
          text: line + "MongoDBot's diagnosis finished, but its result failed MongoDBot's checks, so nothing was sent. " + whereToLook(row),
        };
  }
  return chat
    ? {
        cause: "chat_turn_unresolved:" + row._id,
        text: "MongoDBot never received an answer to your message within " + detail + " hours, so no answer will be sent. " + nextStep(saved),
      }
    : {
        cause: "execution_unresolved:" + row._id,
        text: line + "MongoDBot never received a result within " + detail + " hours. It will not wait longer, and nothing will be sent. " + whereToLook(row),
      };
}

async function noteRead(deps, row, kind, at) {
  if (row.lastRead && row.lastRead.kind === kind) return;
  await deps.collections.work.updateOne({ _id: row._id }, { $set: { lastRead: { kind, at: new Date(at) } } });
}

async function queueNotice(deps, row, notice, at) {
  await deps.emitNotice(row.test ? Object.assign({}, notice, { text: "Test run, not your message. " + notice.text }) : notice);
  await deps.collections.work.updateOne({ _id: row._id }, { $set: { noticeQueuedAt: new Date(at) } });
}

async function queueResult(deps, row, result, at) {
  const doc = {
    kind: "result",
    workId: row._id,
    workKind: row.kind,
    resultKind: result.kind,
    unsolicited: row.kind !== "chat",
    result,
    alertIds: isArrayLike(row.alertIds) ? row.alertIds : [],
    observedAt: row.invokedAt || row.createdAt,
    executionId: row.executionId,
    status: "queued",
    attempts: 0,
    createdAt: new Date(at),
  };
  if (typeof row.alertLine === "string") doc.alertLine = row.alertLine;
  await deps.collections.outbox.updateOne({ _id: row._id }, { $setOnInsert: doc }, { upsert: true });
  await deps.collections.work.updateOne({ _id: row._id }, { $set: { outboxQueuedAt: new Date(at) } });
}

async function recordLate(deps, row, target, record, at) {
  const set = {};
  set[target.doneField] = new Date(at);
  if (record.rejected) set.lateRejected = Object.assign({ at: new Date(at) }, record.rejected);
  else set.lateResult = Object.assign({ at: new Date(at) }, record);
  await deps.collections.work.updateOne({ _id: row._id }, { $set: set });
}

// The live row moved to a terminal failure with its own notice in the same update, so the poll that releases the chat turn always finds it.
async function failLive(deps, row, record, summary, at) {
  const rejected = record.rejected;
  const saved = await savedBy(deps, row, summary);
  const notice = rejected ? noticeFor(row, "rejected", rejected.reason, saved) : noticeFor(row, "failed", record.status, saved);
  const set = {
    status: "failed",
    failure: { reason: rejected ? "result_rejected" : "execution_" + record.status, at: new Date(at) },
    reconcileDone: new Date(at),
    reconcileOutcome: rejected ? "rejected" : "failed",
    notice,
    noticeBy: "reconcile",
    noticeQueuedAt: null,
  };
  if (rejected) set.rejected = Object.assign({ at: new Date(at) }, rejected);
  else set.executionStatus = record.status;
  const moved = await deps.collections.work.updateOne(liveFilter(row), { $set: set });
  if (moved.matchedCount !== 1) return lostRace(deps, row, { doneField: "reconcileDone" }, record, summary, at);
  if (rejected) summary.rejected += 1;
  else summary.failed += 1;
  await queueNotice(deps, row, notice, at);
}

async function succeedLive(deps, row, record, summary, at) {
  const moved = await deps.collections.work.updateOne(liveFilter(row), {
    $set: {
      status: "succeeded",
      result: record.result,
      resultKind: record.result.kind,
      executionStatus: "completed",
      succeededAt: new Date(at),
      reconcileDone: new Date(at),
      reconcileOutcome: "result",
      // A checkup's result waits for the morning brief (gate/expertCheckup.js), so it is no message of its own.
      ...(row.checkup ? { outboxQueuedAt: new Date(at) } : {}),
    },
  });
  if (moved.matchedCount !== 1) return lostRace(deps, row, { doneField: "reconcileDone" }, { status: "completed", result: record.result }, summary, at);
  summary.succeeded += 1;
  if (!row.checkup) await queueResult(deps, row, record.result, at);
  await remember(deps, row, record.result, summary, at);
}

// The answer is already on its way to the owner; what later runs may learn from it can fail without holding it.
async function remember(deps, row, result, summary, at) {
  if (!deps.rememberResult) return;
  try {
    await deps.rememberResult(row, result, at);
  } catch (err) {
    summary.errors.push({ workId: row._id, message: "result not remembered: " + String(err && err.message).slice(0, 150) });
  }
}

// The row changed between the read and the update. If a concurrent run already settled it there is nothing to do; otherwise the outcome is inspect-only.
async function lostRace(deps, row, target, record, summary, at) {
  const current = await deps.collections.work.findOne({ _id: row._id });
  if (!current || current[target.doneField]) return;
  await recordLate(deps, row, target, lateRecord(record), at);
  summary.late += 1;
}

function lateRecord(record) {
  if (record.rejected) return { rejected: record.rejected };
  if (record.result) return { status: "completed", resultKind: record.result.kind, result: record.result };
  return { status: record.status };
}

async function settleHorizon(deps, config, row, target, summary, at) {
  summary.horizon += 1;
  const done = { reconcileDone: new Date(at), reconcileOutcome: "horizon" };
  if (target.late) {
    const set = {};
    set[target.doneField] = new Date(at);
    if (target.doneField === "reconcileDone") set.reconcileOutcome = "horizon";
    await deps.collections.work.updateOne({ _id: row._id }, { $set: set });
    return;
  }
  const notice = noticeFor(row, "unresolved", config.horizonHours, await savedBy(deps, row, summary));
  const set = Object.assign({ notice, noticeBy: "reconcile", noticeQueuedAt: null }, done);
  if (row.kind === "chat") Object.assign(set, { status: "uncertain", reason: "chat_turn_unresolved", replyAllowed: false, retireSession: true });
  else Object.assign(set, { status: "uncertain", uncertainReason: "execution_unresolved" });
  const moved = await deps.collections.work.updateOne(liveFilter(row), { $set: set });
  if (moved.matchedCount !== 1) return;
  await queueNotice(deps, row, notice, at);
}

async function reconcileTarget(deps, config, row, target, summary, at) {
  const base = row.invokedAt || row.createdAt;
  if (base instanceof Date && at - base.getTime() >= config.horizonHours * HOUR) {
    await settleHorizon(deps, config, row, target, summary, at);
    return;
  }
  summary.polled += 1;
  const read = await deps.readExecution(target.executionId);
  if (!read.ok) {
    summary.readFailures += 1;
    await noteRead(deps, row, read.kind, at);
    return;
  }
  const execution = unwrap(read.body);
  if (STATUSES.indexOf(execution.status) === -1) {
    await noteRead(deps, row, "unknown_status", at);
    return;
  }
  if (WAITING.indexOf(execution.status) !== -1) {
    summary.waiting += 1;
    await noteRead(deps, row, execution.status, at);
    return;
  }

  let record;
  if (execution.executionId !== target.executionId) record = reject("execution_mismatch", "the execution answered as " + execution.executionId);
  else if (typeof target.sessionId !== "string" || execution.sessionId !== target.sessionId) record = reject("session_mismatch", "the execution's session is not the work item's");
  else if (execution.status === "completed") record = readResult(execution.result, row);
  else record = { status: execution.status };

  if (target.late) {
    await recordLate(deps, row, target, lateRecord(record), at);
    summary.late += 1;
  } else if (record.rejected || record.status) {
    await failLive(deps, row, record, summary, at);
  } else {
    await succeedLive(deps, row, record, summary, at);
  }
}

async function repair(deps, summary, at) {
  const { work } = deps.collections;
  const unqueued = await work.find({ status: "succeeded", outboxQueuedAt: null, result: { $ne: null } }).limit(50).toArray();
  for (const row of unqueued) {
    await queueResult(deps, row, row.result, at);
    summary.requeued += 1;
  }
  const unnoticed = await work.find({ noticeBy: "reconcile", noticeQueuedAt: null }).limit(50).toArray();
  for (const row of unnoticed) {
    await queueNotice(deps, row, row.notice, at);
    summary.requeued += 1;
  }
}

async function runReconcile(deps) {
  const config = normalizeConfig(deps.config);
  const { work, gateState } = deps.collections;
  const at = deps.now();
  const summary = { at: new Date(at), polled: 0, waiting: 0, succeeded: 0, failed: 0, rejected: 0, late: 0, horizon: 0, readFailures: 0, requeued: 0, errors: [] };

  try {
    await repair(deps, summary, at);
  } catch (err) {
    summary.errors.push({ workId: null, message: String(err && err.message).slice(0, 200) });
  }

  const rows = await work
    .find({
      status: { $in: OPEN_STATUSES },
      $or: [
        { executionId: { $ne: null }, reconcileDone: null },
        { lateExecutionId: { $ne: null }, lateReconcileDone: null },
      ],
    })
    .sort({ createdAt: 1 })
    .limit(config.maxRows)
    .toArray();

  for (const row of rows) {
    if (deps.now() - at > config.tickBudgetMs) {
      summary.budgetStopped = true;
      break;
    }
    for (const target of targetsOf(row)) {
      try {
        await reconcileTarget(deps, config, row, target, summary, deps.now());
      } catch (err) {
        summary.errors.push({ workId: row._id, message: String(err && err.message).slice(0, 200) });
      }
    }
  }

  await gateState.updateOne({ _id: STATE_ID }, { $set: { lastRun: summary } }, { upsert: true });
  return summary;
}

module.exports = { runReconcile };
