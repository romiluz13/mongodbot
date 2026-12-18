"use strict";

const { localDate, localStamp } = require("./zoneTime");

// Longer than the 300 s Function limit, so a lease never expires under a Function that is still running.
const LEASE_MS = 6 * 60000;
const LATE_MINUTES = 60;
const NAMES = { advisor: "daily review", brief: "morning brief" };
// A tick with one of these causes did not do the day's job.
const NOT_DONE = ["config_error", "quiet_hold_brief", "unread"];
// An agent run that ended this way produced nothing, so the day's job is not done. A run that was refused or never
// started is told to the owner as such and keeps its day.
const ENDED = ["execution_cancelled", "execution_error"];
// How many agent runs one local date may take.
const ATTEMPTS = 3;

function minuteOf(hhmm) {
  const parts = hhmm.split(":");
  return parseInt(parts[0], 10) * 60 + parseInt(parts[1], 10);
}

function outcomeOf(job, tick) {
  if (!tick) return "unread";
  if (job === "brief" && tick.cause === "quiet_hold") return "quiet_hold_brief";
  // An advisor run in which no source answered has reviewed nothing.
  if (job === "advisor" && tick.cause === "unknown" && tick.candidateCount === undefined) return "unread";
  return tick.cause;
}

// Whether quiet hours have begun on this local date after the job's own time.
function quietBegan(quietHours, startMinute, minute) {
  if (!quietHours || quietHours.start === quietHours.end) return false;
  const quiet = minuteOf(quietHours.start);
  return quiet > startMinute && minute >= quiet;
}

// The owner's local date and minute at `at`, beside the time the job is due. A config the zone helper refuses has no date.
function runWindow(at, config, due) {
  let local;
  try {
    local = localDate(at, config);
  } catch (err) {
    return { at, due, date: null };
  }
  return { at, due, date: local.toISOString().slice(0, 10), minute: local.getUTCHours() * 60 + local.getUTCMinutes() };
}

// The name of a daily run after its job: the date, and from the second run of that date on, which one it is.
const runName = (job, date, attempt) => job + "-" + date + (attempt > 1 ? "-" + attempt : "");

// The date's agent runs so far, and the last of them.
async function runsOf(work, job, date) {
  let last = null;
  let count = 0;
  while (count < ATTEMPTS) {
    const row = await work.findOne({ _id: "work-" + runName(job, date, count + 1) });
    if (!row) break;
    last = row;
    count += 1;
  }
  return { count, last };
}

const endedEmpty = (row) => row.status === "failed" && Boolean(row.failure) && ENDED.indexOf(row.failure.reason) !== -1;

const UNSETTLED = ["pending", "invoked", "uncertain"];
// The local runner ends a run at this age.
const RUN_LIMIT_MS = 60 * 60000;
const RETRY_GAP_MS = 60 * 60000;

// A run the runner released without the platform confirming the cancel reads as running for a day. Past its time limit
// it is closed here, as a run that ended empty and is retired, so a late answer is kept and never sent.
async function closeLost(deps, row, at) {
  const began = row.invokedAt || row.createdAt;
  if (!deps.runner || UNSETTLED.indexOf(row.status) === -1 || row.reconcileDone || !(began instanceof Date) || at - began.getTime() < RUN_LIMIT_MS) return null;
  if ((await deps.runner.stopReason(row._id)) !== "released") return null;
  const lost = { status: "failed", failure: { reason: "execution_cancelled", at: new Date(at) }, retireSession: true };
  const moved = await deps.collections.work.updateOne({ _id: row._id, status: row.status, reconcileDone: null }, { $set: lost });
  return moved.matchedCount === 1 ? Object.assign({}, row, lost) : null;
}

// Opens the date again once for each run that ended empty, and hands that run's findings back to be told.
async function reopen(collections, lease, last) {
  const held = await collections.gateState.findOne({ _id: lease });
  if (!held || held.reopenedFor === last._id) return;
  // One at a time: the local runner's database proxy offers no updateMany.
  for (const id of last.candidateIds || []) await collections.findings.updateOne({ _id: id, state: "open" }, { $set: { tellPending: true } });
  await collections.gateState.updateOne({ _id: lease, reopenedFor: { $ne: last._id } }, { $set: { doneAt: null, leaseUntil: new Date(0), reopenedFor: last._id } });
}

// Scheduled triggers fire on UTC when the CRON fields match (scheduled-triggers.md "CRON Expressions"). Zone offsets are
// whole quarter hours, so a daily job fires every quarter hour and runs once per local date, at or after its time. The
// claim is a lease on the date; the work item work-<job>-<date>, where the job starts an agent run, is never made twice.
// A run that ended empty releases the date, and the next one has a work item of its own.
// With no date the job runs at once, so that its own config check records the error.
async function runDailyJob(job, slot, deps, run) {
  const { collections, config, emitNotice } = deps;
  const { at, due: start, date, minute } = slot;
  const name = NAMES[job];
  if (date === null) return run({ date: null, late: null });
  const startMinute = minuteOf(start);
  if (minute < startMinute) return { skipped: "not_due_yet", now: localStamp(at, config) };
  const lease = "daily:" + job + ":" + date;
  const runs = await runsOf(collections.work, job, date);
  const late = quietBegan(config.quietHours, startMinute, minute);
  const lost = runs.last ? await closeLost(deps, runs.last, at) : null;
  if (lost) {
    runs.last = lost;
    const next = runs.count < ATTEMPTS && !late ? "It runs again within the hour." : "It will not run again today.";
    await emitNotice({
      cause: "execution_released:" + lost._id,
      text: "MongoDBot's " + name + " run of " + date + " did not finish within its time limit: the runner released it and could not confirm that it was cancelled, so nothing of it will be sent. " + next,
    });
  }
  // The brief's run only explains its held findings. Whether the brief itself is done is the lease's to say.
  const brief = job === "brief";
  if (runs.last) {
    // The triggers fire every 15 minutes: without the gap one short outage would spend every attempt.
    if (endedEmpty(runs.last) && runs.count < ATTEMPTS && !late && !(at - new Date(runs.last.createdAt).getTime() < RETRY_GAP_MS)) await reopen(collections, lease, runs.last);
    // A date that has had a run is never announced as skipped: its run's own notice told the owner what happened.
    else if (!brief) return { skipped: "already_ran", date };
  }
  await collections.gateState.updateOne({ _id: lease }, { $setOnInsert: { leaseUntil: new Date(0), doneAt: null } }, { upsert: true });
  const claimed = await collections.gateState.findOneAndUpdate(
    { _id: lease, doneAt: null, leaseUntil: { $lt: new Date(at) } },
    { $set: { leaseUntil: new Date(at + LEASE_MS) } },
    { returnNewDocument: true }
  );
  if (!claimed) return { skipped: "already_ran", date };
  const done = () => collections.gateState.updateOne({ _id: lease }, { $set: { doneAt: new Date(deps.now()) } });
  const release = () => collections.gateState.updateOne({ _id: lease }, { $set: { leaseUntil: new Date(0) } });
  if (late) {
    // A queued brief was not skipped, whatever was left to write after it.
    if (brief && (await collections.outbox.findOne({ _id: "notice:brief:" + date }))) {
      await done();
      return { skipped: "already_ran", date };
    }
    await emitNotice({
      cause: "daily_skipped:" + job + ":" + date,
      text: "MongoDBot skipped the " + name + " of " + date + ": it could first run after that day's quiet hours began at " + config.quietHours.start + ".",
    });
    await done();
    return { skipped: "quiet_hours_began", date };
  }
  let tick;
  try {
    const attempt = runs.count + 1;
    tick = await run({ date, late: minute >= startMinute + LATE_MINUTES ? start : null, attempt, again: attempt < ATTEMPTS });
  } catch (err) {
    await release();
    throw err;
  }
  if (NOT_DONE.indexOf(outcomeOf(job, tick)) === -1) await done();
  else await release();
  return tick;
}

// The agent run of a daily job is named after the job and its date: findingsTell derives the work id from this hash.
function dailyHash(job, daily, sha256Hex) {
  return daily.date === null ? sha256Hex : () => runName(job, daily.date, daily.attempt);
}

module.exports = { runWindow, runDailyJob, dailyHash };
