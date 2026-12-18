import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

const FILE = "expected.json";
const MINUTE = 60000;
// Looks further apart than this are not one stretch of running: the runner was stopped, or the computer slept.
const GAP_MS = 3 * MINUTE;
const DAILY_MS = 120 * MINUTE;
// The gateway ends a run at this age; the poll may be set to wait longer for a turn.
const RUN_LIMIT_MINUTES = 60;
const REPLY_MARGIN_MINUTES = 15;
const KEPT_MS = 7 * 24 * 60 * MINUTE;
// The times and quiet hours of functions/advisor.js and functions/brief.js.
const DAILY = { advisor: { job: "review", due: "06:45" }, brief: { job: "brief", due: "07:00" } };
const QUIET = { start: "22:00", end: "07:00" };

const minuteOf = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));

function localClock(config, at) {
  let offset = config.utcOffsetMinutes;
  if (typeof offset !== "number") {
    const format = new Intl.DateTimeFormat("en-US", { timeZone: config.timeZone ?? "UTC", hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" });
    const part = Object.fromEntries(format.formatToParts(at).map(({ type, value }) => [type, Number(value)]));
    offset = Math.round((Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute) - Math.floor(at / MINUTE) * MINUTE) / MINUTE);
  }
  const local = new Date(at + offset * MINUTE).toISOString();
  const abs = Math.abs(offset);
  const shifted = offset ? "UTC" + (offset > 0 ? "+" : "-") + Math.floor(abs / 60) + (abs % 60 ? ":" + String(abs % 60).padStart(2, "0") : "") : "UTC";
  const named = config.timeZoneLabel ?? config.timeZone ?? shifted;
  return { date: local.slice(0, 10), minute: minuteOf(local.slice(11, 16)), stamp: local.slice(0, 16).replace("T", " "), zone: named };
}

function isQuiet({ minute }, quiet) {
  if (!quiet) return false;
  const start = minuteOf(quiet.start);
  const end = minuteOf(quiet.end);
  return start < end ? minute >= start && minute < end : start > end && (minute >= start || minute < end);
}

const digest = (text) => createHash("sha256").update(String(text ?? "")).digest("hex");

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const waiting = (entries) => isPlainObject(entries) && Object.values(entries).every((entry) => isPlainObject(entry) && typeof entry.waited === "number");
const isValidState = (value) =>
  isPlainObject(value) &&
  (value.at === null || typeof value.at === "number") &&
  waiting(value.days) &&
  waiting(value.replies) &&
  Object.values(value.replies).every((entry) => typeof entry.workId === "string") &&
  isPlainObject(value.rows);

// What must follow what the runner started, kept in its own directory: the day's review and brief, and an answer to each
// message it gave the agent. The agent can change or remove anything in the database, so what counts as sent is only what
// the runner's own Functions were seen to write and then to send, and what is missing is told by the runner itself.
// The wait counts only time the runner was running, so a stop or a sleep starts it over. A restart that is back within the
// gap below is one stretch of running, so a runner that is restarted often still reaches the end of a wait.
export function createExpected({ dir, trust, gateConfig, pollConfig, now = Date.now, logger }) {
  const config = { quietHours: QUIET, ...gateConfig };
  const replyMs = (Math.max(RUN_LIMIT_MINUTES, pollConfig?.chatTurnDeadlineMinutes ?? 15) + REPLY_MARGIN_MINUTES) * MINUTE;
  const file = path.join(dir, FILE);
  const tellDamaged = (keepAside) => {
    let copied = false;
    if (keepAside) {
      try {
        copyFileSync(file, file + ".damaged");
        copied = true;
      } catch {
        // unreadable path (for example a directory); still notify the owner
      }
    }
    trust.notice(
      "expected_damaged:" + new Date(now()).toISOString().slice(0, 10),
      "Runner notice: MongoDBot's record of the answers and daily messages it still owes you was damaged or could not be read and has been started again. A reply, review or brief that was due before now may be missing without another notice." +
        (copied ? " The old file is kept beside it as expected.json.damaged." : ""),
    );
  };
  let state = null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (isValidState(parsed)) state = parsed;
    else {
      logger.log("expected_error", { error: "InvalidState" });
      tellDamaged(true);
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      logger.log("expected_error", { error: error.name });
      // What was owed is lost with the record, so the owner is told that a missing answer may now go unnoticed.
      tellDamaged(error instanceof SyntaxError);
    }
  }
  let first = state === null;
  state = { at: null, days: {}, replies: {}, rows: {}, ...state };
  let timer = null;

  function save() {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file + ".tmp", JSON.stringify(state) + "\n", { mode: 0o600 });
    renameSync(file + ".tmp", file);
  }

  const safely =
    (work) =>
    (...given) => {
      try {
        work(...given);
      } catch (error) {
        logger.log("expected_error", { error: error.name });
        // The notice is written to the same folder, which may be what failed.
        try {
          trust.notice(
            "expected_error:" + new Date(now()).toISOString().slice(0, 10),
            "Runner notice: MongoDBot could not update its record of expected replies and daily messages. A missing reply, review or brief may go unnoticed until the runner directory is writable again.",
          );
        } catch (failed) {
          logger.log("expected_error", { error: failed.name });
        }
      }
    };

  const day = (job, date) => (state.days[job + ":" + date] ??= { job, date, at: now(), waited: 0, over: false, runs: [] });

  const delivered = (id) => {
    const row = state.rows[id];
    return row !== undefined && row.sent === true && row.made !== undefined && row.made === row.claimed;
  };
  // The run's own answer, or a notice about it: lib/poll, lib/reconcile and lib/gate end such a notice's cause with the work id.
  const answered = (workId) => delivered(workId) || Object.keys(state.rows).some((id) => id.startsWith("notice:") && id.endsWith(":" + workId) && delivered(id));

  function missing({ job, date, runs }, zone) {
    const name = job === "brief" ? "morning brief" : "daily review";
    const due = ", which was due at " + (job === "brief" ? DAILY.brief.due : DAILY.advisor.due) + " (" + zone + ")";
    if (runs.length > 0) return "Runner notice: MongoDBot's " + name + " of " + date + " woke the agent, and nothing of that run has been sent: neither an answer nor a word of why. The runner's log says what the runs did.";
    const what = job === "brief" ? "MongoDBot has not sent the morning brief of " + date + due : "MongoDBot's daily review of " + date + ", due at " + DAILY.advisor.due + " (" + zone + "), has not been done";
    return "Runner notice: " + what + ". The runner goes by its own record, so this can mean that the run keeps failing, or that something changed or removed what it needed in the database. The runner's log says what the runs did.";
  }

  function look() {
    const at = now();
    const local = localClock(config, at);
    const passed = at - state.at;
    const gap = state.at !== null && !(passed >= 0 && passed <= GAP_MS);
    for (const [key, entry] of Object.entries(state.days)) {
      if ((gap && entry.date !== local.date && !entry.over) || at - entry.at > KEPT_MS) delete state.days[key];
    }
    if (gap) for (const entry of [...Object.values(state.days), ...Object.values(state.replies)]) entry.waited = 0;
    else {
      if (!isQuiet(local, config.quietHours)) for (const entry of Object.values(state.days)) entry.waited += passed;
      for (const entry of Object.values(state.replies)) entry.waited += passed;
    }
    state.at = at;
    for (const { job, due } of Object.values(DAILY)) {
      if (local.minute < minuteOf(due) || state.days[job + ":" + local.date]) continue;
      // With no record yet, what was due before now may have been done before there was anyone to see it.
      day(job, local.date).over = first;
    }
    first = false;
    for (const entry of Object.values(state.days)) {
      if (entry.over) continue;
      if (entry.job === "brief" ? delivered("notice:brief:" + entry.date) : entry.runs.some(answered)) entry.over = true;
      else if (entry.waited >= DAILY_MS) {
        trust.notice("expected_" + entry.job + ":" + entry.date, missing(entry, local.zone));
        entry.over = true;
      }
    }
    for (const [id, reply] of Object.entries(state.replies)) {
      // A run the owner stopped, or the runner released, is told where that happens.
      if (!answered(reply.workId) && !trust.stopReason(reply.workId)) {
        if (reply.waited < replyMs) continue;
        const given = localClock(config, reply.at);
        trust.notice("expected_reply:" + reply.workId, "Runner notice: MongoDBot has sent neither a reply nor a word of why to the message it gave the agent at " + given.stamp + " (" + given.zone + "). Send it again if you still need the answer.");
      }
      delete state.replies[id];
    }
    for (const [id, row] of Object.entries(state.rows)) if (at - row.at > KEPT_MS) delete state.rows[id];
    save();
  }

  // One database call a Function of this runner made, and what the database answered.
  function observe({ coll, method, args }, value) {
    const id = args?.[0]?._id;
    if (coll !== "outbox" || typeof id !== "string" || !value) return;
    const change = args[1];
    let seen = null;
    if (method === "updateOne" && change?.$setOnInsert && value.upsertedId !== undefined && value.upsertedId !== null) seen = { made: digest(change.$setOnInsert.text) };
    else if (method === "findOneAndUpdate" && change?.$set?.status === "claimed") seen = { claimed: digest(value.text) };
    else if (method === "updateOne" && change?.$set?.status === "sent" && value.matchedCount === 1) seen = { sent: true };
    if (!seen) return;
    state.rows[id] = { ...state.rows[id], ...seen, at: now() };
    save();
  }

  // What the advisor or the brief answered.
  function returned(name, value) {
    if (!Object.hasOwn(DAILY, name) || !value) return;
    const { job } = DAILY[name];
    const date = typeof value.date === "string" ? value.date : localClock(config, now()).date;
    // The Function told the owner itself that it skipped the day.
    if (value.skipped === "quiet_hours_began") day(job, date).over = true;
    // A brief is done when it has been sent. These outcomes of a review are dailyJob's for a day not done.
    else if (job === "review" && !value.skipped && value.cause && value.cause !== "config_error" && !(value.cause === "unknown" && value.candidateCount === undefined)) {
      const entry = day(job, date);
      if (value.cause === "wake" && value.outcome === "started" && value.workId) {
        if (!entry.runs.includes(value.workId)) entry.runs.push(value.workId);
      } else entry.over = true;
    } else return;
    save();
  }

  const tick = safely(look);
  return {
    observe: safely(observe),
    returned: safely(returned),
    dispatched: safely((id, workId) => {
      state.replies[id] = { workId: String(workId), at: now(), waited: 0 };
      save();
    }),
    undispatched: safely((id) => {
      delete state.replies[id];
      save();
    }),
    tick,
    start() {
      tick();
      timer = setInterval(tick, MINUTE);
      timer.unref();
    },
    stop() {
      clearInterval(timer);
    },
  };
}
