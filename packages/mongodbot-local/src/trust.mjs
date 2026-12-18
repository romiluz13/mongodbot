import crypto, { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import stamping from "../../../atlas-app/lib/poll/stamp.js";

// What the runner trusts, kept in its own directory and never in the database the agent can write (docs/adr/0002):
// the stamp key, trust-state.json with everything a decision of the runner depends on, and history.jsonl with every
// approval and execution.
export const KEY_FILE = "stamp-key";
export const HISTORY_FILE = "history.jsonl";
const STATE_FILE = "trust-state.json";
const NOTICE_LIMIT = 200;
const KEYS_ROTATED = "Runner notice: the runner's own records were missing, so it made a new stamp key. Messages that were waiting and cards from before now show as unverified and will not run. Send again what you still need.";
export const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
export const REVIEW_ATTEMPTS = 3;
const KEY = /^[0-9a-f]{64}$/;

// The path with every link in its existing part resolved: the directory may not exist yet.
function resolved(target) {
  let head = path.resolve(target);
  const tail = [];
  while (!existsSync(head)) {
    tail.unshift(path.basename(head));
    head = path.dirname(head);
  }
  return path.join(realpathSync.native(head), ...tail);
}

// The stack's containers mount a part of the repository, so a key kept inside it could be read from one.
function assertOutsideRepository(dir, root) {
  const from = path.relative(resolved(root), resolved(dir));
  if (from !== ".." && !from.startsWith(".." + path.sep) && !path.isAbsolute(from)) {
    throw new Error("the runner directory " + path.resolve(dir) + " is inside the repository " + root + ": set MONGODBOT_LOCAL_DIR to a directory outside it");
  }
}

export const markSlot = (mode, botToken) => (mode === "real" ? "real:" + String(botToken).split(":")[0] : mode);

const isMark = (mark) => mark !== null && typeof mark === "object" && Number.isFinite(mark.updateId) && Number.isFinite(mark.date) && (mark.since === undefined || Number.isFinite(mark.since));

// How long after a run has ended a card that appears can still be one it wrote.
const AFTER_RUN_MS = 60 * 1000;

export function createTrust({ key, slot = "stand-in", state = {}, save = () => {}, history = [], append = () => {}, now = Date.now }) {
  const mapOf = (name) => new Map(Object.entries(state[name] ?? {}));
  const marks = mapOf("marks");
  const decided = mapOf("decided");
  const reviews = mapOf("reviews");
  const stops = mapOf("stops");
  const runs = mapOf("runs");
  const ties = mapOf("ties");
  const dispatches = mapOf("dispatches");
  const pending = mapOf("pending");
  const seen = mapOf("seen");
  const polls = mapOf("polls");
  const budget = mapOf("budget");
  const claims = mapOf("claims");
  const notices = [...(state.notices ?? [])];
  let lastUpdateId = state.lastUpdateId ?? 0;
  let alerts = state.alerts ?? null;
  const inSlot = (id) => slot + "|" + String(id);
  // A card's stamp is older than its decision, so once this has passed the stamp is refused for its age.
  const prune = () => {
    const oldest = now() - stamping.STAMP_MAX_AGE_MS;
    for (const [id, at] of decided) if (at < oldest) decided.delete(id);
    for (const [id, review] of reviews) if (review.at < oldest) reviews.delete(id);
    for (const [id, stop] of stops) if ((stop.at ?? stop) < oldest) stops.delete(id);
    for (const [id, run] of runs) if (run.at < oldest) runs.delete(id);
    for (const [id, tie] of ties) if (tie.at < oldest) ties.delete(id);
    for (const [id, entry] of dispatches) if (entry.at < oldest) dispatches.delete(id);
    for (const [id, at] of seen) if (at < oldest) seen.delete(id);
    for (const [id, entry] of claims) if (entry.at < oldest) claims.delete(id);
    for (const [day] of budget) if (Date.parse(day + "T00:00:00Z") < oldest) budget.delete(day);
  };
  const write = () => {
    prune();
    const maps = { marks, decided, reviews, stops, runs, ties, dispatches, pending, seen, polls, budget, claims };
    save({ ...Object.fromEntries(Object.entries(maps).map(([name, map]) => [name, Object.fromEntries(map)])), notices, lastUpdateId, alerts });
  };
  const notice = (cause, text) => {
    if (notices.some((entry) => entry.cause === cause)) return false;
    notices.push({ cause: String(cause), text: String(text), at: now(), sent: false });
    notices.splice(0, notices.length - NOTICE_LIMIT);
    write();
    return true;
  };
  const dispatchState = (id) => {
    const entry = dispatches.get(inSlot(id));
    return entry ? (entry.done ? "done" : "started") : false;
  };
  const settle = (id) => {
    const entry = dispatches.get(inSlot(id));
    if (entry) entry.done = true;
    if (pending.delete(inSlot(id)) || entry) write();
  };
  return {
    key,
    slot,
    stamps: stamping.createStamps(crypto, key, slot),
    mark: (slot) => marks.get(slot) ?? null,
    keepMark(slot, mark) {
      if (!isMark(mark)) throw new Error("that is not a dispatch mark");
      marks.set(slot, { updateId: mark.updateId, date: mark.date, ...(mark.since === undefined ? {} : { since: mark.since }) });
      write();
    },
    // The poll's own offset: getUpdates forgets every update below the offset it is given.
    pollState: () => ({ offset: null, offsetAt: null, notBefore: null, ...polls.get(slot) }),
    keepPoll(fields) {
      for (const name of ["offset", "offsetAt", "notBefore"]) {
        if (fields[name] !== undefined && fields[name] !== null && !Number.isSafeInteger(fields[name])) throw new Error("that is not a poll " + name);
      }
      polls.set(slot, { ...polls.get(slot), ...fields });
      write();
    },
    // Written before the row is: a message the runner is about to stage. Returns its dispatch state, if it has one.
    staging(id, info) {
      const dispatched = dispatchState(id);
      if (!dispatched && !pending.has(inSlot(id))) {
        pending.set(inSlot(id), { id: String(id), updateId: info.updateId, date: info.date, text: String(info.text ?? "").slice(0, 80), state: "writing" });
        write();
      }
      return dispatched;
    },
    staged(id) {
      const entry = pending.get(inSlot(id));
      if (!entry || entry.state === "staged") return;
      entry.state = "staged";
      write();
    },
    pending: () => [...pending].filter(([key]) => key.startsWith(slot + "|")).map(([, entry]) => ({ ...entry })),
    // A message waiting under the slot before a change of bot is still the runner's own record of it.
    pendingOf: (id) => pending.get(inSlot(id)) ?? [...pending.values()].find((entry) => entry.id === String(id)) ?? null,
    // Written before the run is: when the runner, by its own clock, gave this message to the agent.
    dispatching(id, { chatId, updateId, workId } = {}) {
      dispatches.set(inSlot(id), { chatId: String(chatId), updateId: updateId ?? null, at: now(), ...(workId ? { workId: String(workId) } : {}) });
      write();
    },
    dispatchState,
    dispatchOf: (id) => dispatches.get(inSlot(id)) ?? null,
    turnEnded(id) {
      const entry = dispatches.get(inSlot(id));
      if (!entry || entry.ended) return;
      entry.ended = true;
      write();
    },
    // The message the runner gave the agent in this chat just ahead of this one: the log keeps the order they ran in.
    dispatchedBefore(id) {
      const chat = dispatches.get(inSlot(id))?.chatId;
      let last = null;
      for (const [key, entry] of dispatches) {
        if (key === inSlot(id)) return last;
        if (key.startsWith(slot + "|") && entry.chatId === chat) last = key.slice(slot.length + 1);
      }
      return null;
    },
    undispatch(id) {
      if (dispatches.delete(inSlot(id))) write();
    },
    settle,
    notice,
    notices: () => notices.map((entry) => ({ ...entry })),
    noticeSent(cause) {
      const entry = notices.find((item) => item.cause === cause);
      if (!entry) return;
      entry.sent = true;
      write();
    },
    firstSaw(proposal) {
      if (!seen.has(proposal)) {
        seen.set(proposal, now());
        write();
      }
      return seen.get(proposal);
    },
    // From the runner's own counter and clock, never from the database: a planted row cannot move it.
    nextUpdateId() {
      const next = Math.max(lastUpdateId + 1, now());
      if (!Number.isSafeInteger(next)) throw new Error("the next message number is not a safe integer: " + next);
      lastUpdateId = next;
      write();
      return next;
    },
    charge(day, limit) {
      const used = budget.get(day) ?? 0;
      if (!(used < limit)) return false;
      budget.set(day, used + 1);
      write();
      return true;
    },
    claimOf: (id) => claims.get(String(id))?.workId ?? null,
    claim(id, workId) {
      if (claims.has(String(id))) return false;
      claims.set(String(id), { workId, at: now() });
      write();
      return true;
    },
    // Throws when the entry cannot be kept, and the caller then runs nothing.
    record(entry) {
      const kept = JSON.parse(JSON.stringify({ at: now(), ...entry }));
      append(kept);
      history.push(kept);
    },
    history: () => history,
    // What the gate has seen: its baseline, the seen alerts and the ones held for later.
    alertState: () => alerts,
    keepAlertState(next) {
      alerts = JSON.parse(JSON.stringify(next));
      write();
    },
    stopped: (workId) => stops.has(String(workId)),
    // "owner" for the owner's Stop, "released" for a run the runner ended itself, null for neither.
    stopReason: (workId) => (stops.has(String(workId)) ? (stops.get(String(workId)).why ?? "owner") : null),
    stop(workId, why) {
      const held = stops.get(String(workId));
      // The owner's Stop stays one, and a release that is retried keeps the time the run was first ended.
      if (why && (typeof held === "number" || held?.why === why)) return;
      stops.set(String(workId), why ? { at: now(), why } : now());
      write();
    },
    release(workId) {
      this.stop(workId, "released");
    },
    // The agent runs in progress, so that the next start can end what a restart left behind.
    runStarted(workId, executionId) {
      const held = runs.get(String(workId));
      runs.set(String(workId), { executionId: executionId ?? null, at: held && held.ended === undefined ? held.at : now() });
      write();
    },
    runEnded(workId) {
      const run = runs.get(String(workId));
      if (!run || run.ended !== undefined) return;
      run.ended = now();
      write();
    },
    openRuns: () => [...runs].filter(([, run]) => run.ended === undefined).map(([workId, run]) => ({ workId, executionId: run.executionId })),
    // A card names its run in a field the agent writes, so the runner also goes by its own record: a card it first saw
    // while a run it then ended was going, or just after, is that run's, unless it names another run going at that time.
    stoppedRunOf(card, seenAt, named) {
      const tied = ties.get(String(card));
      if (tied) return tied.workId;
      const other = runs.get(String(named));
      if (other && seenAt >= other.at && seenAt <= (other.ended ?? Infinity) + AFTER_RUN_MS) return null;
      for (const [workId, stop] of stops) {
        const run = runs.get(workId);
        if (!run || seenAt < run.at || seenAt > Math.max(stop.at ?? stop, run.ended ?? 0) + AFTER_RUN_MS) continue;
        ties.set(String(card), { workId, at: now() });
        write();
        return workId;
      }
      return null;
    },
    decided: (id) => decided.has(String(id)),
    decide(id) {
      decided.set(String(id), now());
      write();
    },
    // For a decision that ran nothing and leaves the card for another review.
    reopen(id) {
      decided.delete(String(id));
      reviews.delete(String(id));
      write();
    },
    attempts: (id) => reviews.get(String(id))?.count ?? 0,
    countAttempt(id) {
      const count = (reviews.get(String(id))?.count ?? 0) + 1;
      reviews.set(String(id), { count, at: now() });
      write();
      return count;
    },
    resetAttempts(id) {
      reviews.delete(String(id));
      write();
    },
  };
}

function readKey(file) {
  try {
    writeFileSync(file, randomBytes(32).toString("hex") + "\n", { flag: "wx", mode: 0o600, flush: true });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  chmodSync(file, 0o600);
  const key = readFileSync(file, "utf8").trim();
  if (!KEY.test(key)) throw new Error(file + " is not a stamp key: delete it to make a new one");
  return key;
}

// null when there is no file at all, the one case in which the runner may start over by itself.
function readState(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error(file + " cannot be read (" + error.message + "): without it a message or a card could run twice. Delete it together with " + KEY_FILE + " to start over");
  }
}

// A crash can cut the last line short: it is skipped, and the next entry starts on a line of its own.
function readHistory(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { history: [], torn: false };
    throw new Error(file + " cannot be read (" + error.message + ")");
  }
  const history = [];
  for (const line of text.split("\n")) {
    try {
      if (line) history.push(JSON.parse(line));
    } catch {}
  }
  return { history, torn: text !== "" && !text.endsWith("\n") };
}

// fsync(2): syncing a file does not put its directory entry on disk; the directory needs a sync of its own.
function syncOnDisk(dir) {
  const handle = openSync(dir, "r");
  try {
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
}

export function openTrust(dir, { root = REPO_ROOT, slot, now = Date.now, syncDirectory = syncOnDisk } = {}) {
  assertOutsideRepository(dir, root);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keyFile = path.join(dir, KEY_FILE);
  const file = path.join(dir, STATE_FILE);
  const state = readState(file);
  // A key without its records would accept as new whatever was already run or decided under it.
  const lost = state === null && existsSync(keyFile);
  if (lost) rmSync(keyFile);
  const key = readKey(keyFile);
  const save = (next) => {
    writeFileSync(file + ".tmp", JSON.stringify(next) + "\n", { mode: 0o600, flush: true });
    renameSync(file + ".tmp", file);
    syncDirectory(dir);
  };
  const historyFile = path.join(dir, HISTORY_FILE);
  let { history, torn } = readHistory(historyFile);
  const append = (entry) => {
    const first = !existsSync(historyFile);
    appendFileSync(historyFile, (torn ? "\n" : "") + JSON.stringify(entry) + "\n", { mode: 0o600, flush: true });
    if (first) syncDirectory(dir);
    torn = false;
  };
  if (state === null) save(lost ? { notices: [{ cause: "key_rotated:" + now(), text: KEYS_ROTATED, at: now(), sent: false }] } : {});
  return createTrust({ key, slot, state: state ?? readState(file), save, history, append, now });
}
