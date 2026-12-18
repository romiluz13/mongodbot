"use strict";

const { localStamp } = require("./zoneTime");

const STALE_MINUTES = 15;
const MAX_PENDING = 10;
const STATE_ID = "deadman";
const EXPLAIN = "Nothing else is known: this check reads only the tick record.";

function minutesAgo(at, newest) {
  const age = at - newest.at.getTime();
  return (age - (age % 60000)) / 60000;
}

const FAILED = ["error", "config_error"];

function failureCategory(cause) {
  return cause === "config_error" ? "configuration error" : "check error";
}

// A tick that records a failure says the schedule ran at that time, not that anything was checked. Never echo raw error text.
function failureText(at, failure, zone) {
  if (!failure || !failure.at) return "";
  const stamp = localStamp(failure.at.getTime(), zone);
  const category = failureCategory(failure.cause);
  const recent = at - failure.at.getTime() <= STALE_MINUTES * 60000;
  return recent
    ? " The checks still ran as of " + stamp + " but ended in a " + category + "."
    : " The last recorded tick at " + stamp + " ended in a " + category + ".";
}

function outageText(at, newest, zone) {
  if (!newest) return "MongoDBot: no gate tick has been recorded yet. " + EXPLAIN;
  return (
    "MongoDBot: gate ticks have stopped. The newest tick was recorded at " +
    localStamp(newest.at.getTime(), zone) +
    " (" +
    minutesAgo(at, newest) +
    " minutes ago). " +
    EXPLAIN
  );
}

function stoppedAgainText(at, newest, zone) {
  return (
    "MongoDBot: gate ticks had stopped, resumed, and have stopped again. The newest tick was recorded at " +
    localStamp(newest.at.getTime(), zone) +
    " (" +
    minutesAgo(at, newest) +
    " minutes ago). " +
    EXPLAIN
  );
}

function resumedText(baseline, newest, zone) {
  const newestAt = localStamp(newest.at.getTime(), zone);
  if (!baseline.newestTickAt) return "MongoDBot: a gate tick has now been recorded. The newest tick was recorded at " + newestAt + ".";
  return "MongoDBot: gate ticks have resumed. The newest tick was recorded at " + newestAt + ".";
}

function overflowText(count) {
  return "MongoDBot: " + count + " earlier dead-man notices were dropped from the queue before they could be confirmed as sent.";
}

// Compares this observation with the stored baseline and returns the notice
// texts it implies. The texts are final: delivery sends them as stored.
function detect(baseline, at, newest, stale, zone, failure) {
  if (!baseline || !baseline.stale) return stale ? [outageText(at, newest, zone) + failureText(at, failure, zone)] : [];
  if (!stale) return [resumedText(baseline, newest, zone)];
  const ticksResumed = newest && (!baseline.newestTickAt || newest.at.getTime() > baseline.newestTickAt.getTime());
  if (!ticksResumed) return [];
  return [(baseline.newestTickAt ? stoppedAgainText(at, newest, zone) : outageText(at, newest, zone)) + failureText(at, failure, zone)];
}

async function runDeadman(deps) {
  const { collections, now, send } = deps;
  const at = now();
  const newest = await collections.ticks.find({ cause: { $nin: FAILED } }).sort({ at: -1 }).next();
  const latest = await collections.ticks.find({}).sort({ at: -1 }).next();
  const failure = latest && FAILED.indexOf(latest.cause) !== -1 ? latest : null;
  const stale = !newest || at - newest.at.getTime() > STALE_MINUTES * 60000;
  const state = (await collections.gateState.findOne({ _id: STATE_ID })) || {};
  let pending = state.pending || [];
  let overflowCount = state.overflowCount || 0;

  const texts = detect(state.baseline, at, newest, stale, { timeZone: deps.timeZone, utcOffsetMinutes: deps.utcOffsetMinutes, timeZoneLabel: deps.timeZoneLabel }, failure);
  if (texts.length > 0) {
    // When an overflow notice is stored it is pending[0] and takes one of the MAX_PENDING slots.
    let real = (overflowCount > 0 ? pending.slice(1) : pending).concat(texts);
    if ((overflowCount > 0 || real.length > MAX_PENDING) && real.length > MAX_PENDING - 1) {
      overflowCount += real.length - (MAX_PENDING - 1);
      real = real.slice(real.length - (MAX_PENDING - 1));
    }
    pending = overflowCount > 0 ? [overflowText(overflowCount)].concat(real) : real;
    await collections.gateState.updateOne(
      { _id: STATE_ID },
      { $set: { baseline: { stale, newestTickAt: newest ? newest.at : null }, pending, overflowCount } },
      { upsert: true }
    );
  }

  if (pending.length === 0) return { cause: stale ? "still_stale" : "fresh" };
  for (let i = 0; i < pending.length; i++) {
    await send(pending[i]);
    const noteSent = i === 0 && overflowCount > 0;
    if (noteSent) overflowCount = 0;
    await collections.gateState.updateOne({ _id: STATE_ID }, { $set: { pending: pending.slice(i + 1), overflowCount } });
  }
  return { cause: stale ? "outage_notified" : "recovered" };
}

module.exports = { runDeadman };
