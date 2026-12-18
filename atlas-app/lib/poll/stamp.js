"use strict";

// The runner's stamp: an HMAC, under a key only the runner holds, over what it later acts on. The database the rows
// live in is writable by the agent, so nothing in a row is trusted that the stamp does not cover.
const STAMP_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
// Bot API, Update.update_id: with no new update for at least a week, the next identifier is chosen randomly.
const ID_RESTART_SECONDS = 7 * 24 * 60 * 60;
const MIN_KEY = 32;

// The slot (stand-in, or the real bot) is the runner's own, so a row staged for another one does not verify. Without a
// slot the fields are those the runner stamped before stamps named one.
function updateFields(row, slot) {
  const fields = [row._id, row.updateId, row.turnKey, row.chatId, row.date, row.text, Boolean(row.test), Boolean(row.forwarded), Boolean(row.viaBot), row.replyTo ? row.replyTo.text : null];
  return slot ? [slot].concat(fields) : fields;
}

// The mark is the last dispatched message: { updateId, date }, and `since` once Telegram has restarted its ids.
function wasDispatched(mark, row) {
  if (!mark) return false;
  if (mark.since && row.date < mark.since) return true;
  if (row.updateId > mark.updateId) return false;
  return !(row.date - mark.date >= ID_RESTART_SECONDS);
}

function markAfter(mark, row) {
  const next = { updateId: row.updateId, date: row.date };
  const since = mark && row.updateId <= mark.updateId ? row.date : mark && mark.since;
  if (since) next.since = since;
  return next;
}

// Update id order, not staging time: a staging time is not covered by the stamp. Across an id restart the dates decide.
function runsBefore(a, b) {
  const apart = a.date - b.date;
  if (apart >= ID_RESTART_SECONDS || -apart >= ID_RESTART_SECONDS) return apart < 0;
  return a.updateId < b.updateId;
}

// By hand, so the Function needs nothing of Atlas's crypto beyond createHmac; the time does not depend on where they differ.
function sameMac(want, have) {
  let differs = want.length ^ have.length;
  for (let i = 0; i < want.length; i++) differs |= want.charCodeAt(i) ^ have.charCodeAt(i);
  return differs === 0;
}

function createStamps(crypto, key, slot) {
  if (typeof key !== "string" || key.length < MIN_KEY) throw new Error("stamp: no key");

  function macOf(kind, issuedAt, fields) {
    return crypto.createHmac("sha256", key).update(JSON.stringify([kind, issuedAt].concat(fields))).digest("hex");
  }

  function sign(kind, fields, at) {
    return { issuedAt: at, mac: macOf(kind, at, fields) };
  }

  // null, or why the stamp does not hold: "unstamped", "altered", or with `at` given "expired".
  function check(kind, fields, stamp, at) {
    if (!stamp || typeof stamp.mac !== "string" || typeof stamp.issuedAt !== "number") return "unstamped";
    if (!sameMac(macOf(kind, stamp.issuedAt, fields), stamp.mac)) return "altered";
    return at !== undefined && at - stamp.issuedAt > STAMP_MAX_AGE_MS ? "expired" : null;
  }

  return {
    sign,
    check,
    stampUpdate: (row, at) => sign("update", updateFields(row, slot), at),
    // Whether the row is what the runner staged, whatever its age: for showing what was asked.
    verifiedUpdate: (row) => check("update", updateFields(row, slot), row.stamp) === null,
    // Whether the runner stamped the row before stamps named a slot. Such a row starts no run; the mark says whether the
    // earlier version ran it, and the words of one it did not may be quoted back.
    stampedBeforeSlots: (row) => check("update", updateFields(row), row.stamp) === null,
    ran: wasDispatched,
    // null when the staged row may start a run in this chat.
    updateRefusal(row, chatId, at, mark) {
      const unsound = check("update", updateFields(row, slot), row.stamp, at);
      if (unsound) return unsound;
      if (String(row.chatId) !== chatId) return "other_chat";
      return wasDispatched(mark, row) ? "replayed" : null;
    },
  };
}

module.exports = { createStamps, markAfter, runsBefore, STAMP_MAX_AGE_MS };
