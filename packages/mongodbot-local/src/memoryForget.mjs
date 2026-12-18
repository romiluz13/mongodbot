// A preference the owner removes can live on in long-term memory, which extraction wrote from the same chats. After a
// removal the owner is offered one card of those memories, and Approve replaces the listed ones with a removal note.
// The database is the agent's to write (docs/adr/0002): what to look for is taken only from messages the runner stamped
// itself, and the cards are kept in the runner directory.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { localStamp } from "../../../atlas-app/lib/gate/zoneTime.js";
import { memoryServerUrl, readStack } from "./stack.mjs";

const FILE = "memory-forget.json";
const WORK_PREFIX = "work-chat-";
const TOOL = "replace-memories";
const REQUEST_MS = 10000;
const WAIT_MS = 30000;
const ASK_AGAIN_MS = 1000;
// The most the server lists in one page (memory-server 0.11.17, GET /api/v1/semantic).
const PAGE = 1000;
const PAGES = 50;
const ENDED_KEPT = 10;
const PENDING_KEPT_MS = 7 * 24 * 60 * 60 * 1000;
const NOTE_START = "Removed by the owner on ";

// The runner's copy of the two forms that remove a preference (packages/mongodbot-agent/src/preferenceTools.ts).
const SAVE_COMMAND = /^[\s‎‏]*(?:remember|זכור|זכרי|זכרו|תזכור|תזכרי|תזכרו)\s*:(?=[\s‎‏]*[^\s‎‏])/iu;
const FORGET_OPENING = String.raw`^(?:forget|שכח|שכחי|שכחו|תשכח|תשכחי|תשכחו)\s*:`;
const NUMBER = "#?[1-9][0-9]{0,3}";
const listOf = (item) => String.raw`${item}(?:\s*(?:,|and|ו-?)\s*${item})*`;
const ENGLISH_WORDS = "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty".split(" ");
const HEBREW_FEMININE = "אחת,שתיים|שתים,שלוש|שלש,ארבע,חמש,שש,שבע,שמונה,תשע,עשר".split(",");
const HEBREW_MASCULINE = "אחד,שניים|שנים,שלושה|שלשה,ארבעה,חמישה|חמשה,שישה|ששה,שבעה,שמונה,תשעה,עשרה".split(",");
const HEBREW_TWENTY = "עשרים";
const hebrewWords = (units, ten) => units.flatMap((words, index) => [...words.split("|").map((word) => [word, index + 1]), ...(index < 9 ? words.split("|").map((word) => [word + " " + ten, index + 11]) : [])]);
const SPELLED = new Map([...ENGLISH_WORDS.map((word, index) => [word, index + 1]), ...hebrewWords(HEBREW_FEMININE, "עשרה"), ...hebrewWords(HEBREW_MASCULINE, "עשר"), [HEBREW_TWENTY, 20]]);
const WORD = [...SPELLED.keys()].sort((a, b) => b.length - a.length).join("|").replaceAll(" ", String.raw`\s+`);
const PAST_TWENTY = new RegExp(String.raw`${HEBREW_TWENTY}\s*ו-?\s*(?:${[...HEBREW_FEMININE.slice(0, 9), ...HEBREW_MASCULINE.slice(0, 9)].join("|")})(?![\p{L}\p{N}])`, "u");
const COMMAND_NUMBER = String.raw`(?:${NUMBER}(?:\s*-\s*${NUMBER})?|(?:${WORD})(?![\p{L}\p{N}]))`;
const FORGET_COMMAND = new RegExp(String.raw`${FORGET_OPENING}\s*(${listOf(COMMAND_NUMBER)})\s*(?:[.!]\s*)?$`, "iu");
const COMMAND_PART = new RegExp(String.raw`([0-9]+)(?:\s*-\s*#?([0-9]+))?|(${WORD})`, "giu");
const REPLACE_CLAUSE = new RegExp(String.raw`\(\s*(?:instead of|במקום)\s*(${listOf(NUMBER)})\s*\)\s*(?:[.!]\s*)?$`, "iu");
// The grammar the agent's copy must equal, form for form (memoryForget.test.mjs holds the parity test).
export const FORGET_GRAMMAR = { SAVE_COMMAND, FORGET_COMMAND, COMMAND_PART, REPLACE_CLAUSE, PAST_TWENTY };
const BIDI_CONTROLS = /[‪-‮⁦-⁩]/gu;
const DIRECTION = /[‎‏‪-‮⁦-⁩]/gu;

function replacedNumbers(message) {
  const plain = message.replace(BIDI_CONTROLS, "");
  if (plain !== message || !SAVE_COMMAND.test(plain)) return [];
  const found = REPLACE_CLAUSE.exec(plain.normalize("NFKC").trimEnd())?.[1];
  return found === undefined ? [] : [...new Set(found.match(/[0-9]+/g).map(Number))];
}

function commandNumbers(message) {
  const found = FORGET_COMMAND.exec(message.normalize("NFKC").replace(/^[\s‎‏]+/u, ""))?.[1];
  if (found === undefined || PAST_TWENTY.test(found)) return [];
  const numbers = new Set();
  for (const [, from, to, word] of found.matchAll(COMMAND_PART)) {
    const first = word === undefined ? Number(from) : SPELLED.get(word.toLowerCase().replace(/\s+/g, " "));
    const last = to === undefined ? first : Number(to);
    if (last < first) return [];
    for (let number = first; number <= last; number++) numbers.add(number);
  }
  return [...numbers];
}

// The numbers of the preferences the owner's message removes; none for any other message.
export function removalNumbers(message) {
  const text = String(message).trim();
  return SAVE_COMMAND.test(text.replace(BIDI_CONTROLS, "")) ? replacedNumbers(text) : commandNumbers(text);
}

const keyFor = (text, userId) => "preference-" + createHash("sha256").update(text.trim().replace(/\s+/g, " ").toLowerCase()).digest("hex").slice(0, 16) + ":" + userId;

// Words that only join others. Negations are not among them: "never alert" is not "alert".
const FILLER = new Set("a an the and or of to in on at for with about from by as is are be was were it its this that these those me my you your we our i please את על של עם אל אם זה זו זאת לי לך לנו שלי שלך אני בבקשה".split(" "));
const wordsOf = (text) => String(text).normalize("NFKC").replace(DIRECTION, "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

// A memory holds a removed preference when it quotes it, or has every one of its words that carry a subject. No model
// is asked, so a memory that says the same thing in other words is not found.
function holds(content, preference) {
  const said = wordsOf(preference.replace(DIRECTION, "").replace(SAVE_COMMAND, "").normalize("NFKC").trimEnd().replace(REPLACE_CLAUSE, ""));
  const subjects = said.filter((word) => !FILLER.has(word) && (word.length > 1 || /\p{N}/u.test(word)));
  if (subjects.length === 0) return false;
  const words = wordsOf(content);
  if ((" " + words.join(" ") + " ").includes(" " + said.join(" ") + " ")) return true;
  const there = new Set(words);
  return subjects.length > 1 && subjects.every((word) => there.has(word));
}

const memories = (count) => count + (count === 1 ? " memory" : " memories");
const WARNING = "Approve replaces these memories in recall with a removal note. The memory server's earlier versions stay stored, and MongoDBot cannot delete them. Copies in episodic memory (what happened in past chats) cannot be deleted either. Memories worded differently, or learned after this card was made, are not listed.";
const digestOf = (card) => createHash("sha256").update(JSON.stringify([card.id, card.message, card.removed, card.memories])).digest("hex");

function viewOf(card) {
  const open = card.status === "awaiting_approval";
  return {
    id: card.id,
    status: card.status,
    tool: TOOL,
    arguments: {},
    command: card.memories.map((memory) => "PATCH /api/v1/semantic/" + memory.id).join("\n") + "\neach with the text \"" + NOTE_START + "<the time you approve>.\"",
    summary: "replaces " + memories(card.memories.length) + " in recall",
    highlights: card.memories.map((memory, index) => ({ label: "Memory " + (index + 1) + " of " + card.memories.length, text: memory.content })),
    warning: open ? WARNING : null,
    target: null,
    expectedEffect: "Replaces the text of each memory listed here with a removal note, so recall returns the note instead. The memory server embeds each note again, on your Voyage key. Nothing else changes.",
    effectLabel: "What Approve does",
    sentinel: null,
    reason: null,
    refusedBy: null,
    digest: open ? digestOf(card) : null,
    proposedAt: card.proposedAt,
    decidedAt: card.decidedAt ?? null,
    result: card.result ?? null,
    request: { messages: [{ label: "Your message", text: card.message }, ...card.removed.map((text) => ({ label: "The preference it removed", text }))] },
  };
}

export function createMemoryForget({ dir, db, trust, chatId, userId, clock, readStatus = () => readStack(), fetch = globalThis.fetch, now = () => new Date(), askAgainMs = ASK_AGAIN_MS, waitMs = WAIT_MS, logger }) {
  const file = path.join(dir, FILE);
  let state = { pending: {}, cards: [] };
  try {
    state = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const save = () => {
    const ended = state.cards.filter((card) => card.status !== "awaiting_approval" && card.status !== "executing");
    const dropped = new Set(ended.slice(0, Math.max(0, ended.length - ENDED_KEPT)));
    state.cards = state.cards.filter((card) => !dropped.has(card));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file + ".tmp", JSON.stringify(state) + "\n", { mode: 0o600, flush: true });
    renameSync(file + ".tmp", file);
  };

  // A message of the owner's own, as the runner's poll stamped it.
  async function ownMessage(id) {
    const row = await db.collection("telegram").findOne({ _id: id });
    const own = row?.kind === "update" && typeof row.text === "string" && !row.test && !row.forwarded && !row.viaBot && String(row.chatId) === String(chatId);
    return own && trust.stamps.verifiedUpdate(row) ? row : null;
  }

  const preferences = () => db.collection("ownerPreferences").find({ userId }).limit(PAGE).toArray();

  // Whether the preference is word for word a "Remember:" message of the owner's, which the agent cannot make up.
  async function sentByOwner({ workId, text }) {
    if (!String(workId).startsWith(WORK_PREFIX) || !SAVE_COMMAND.test(text)) return false;
    return (await ownMessage("update:" + String(workId).slice(WORK_PREFIX.length)))?.text.trim() === text;
  }

  // Called before the agent gets the message, while the preferences it names are still there.
  async function dispatching(id) {
    try {
      if (state.pending[id]) return;
      const command = await ownMessage(id);
      const numbers = command ? removalNumbers(command.text) : [];
      if (numbers.length === 0) return;
      const kept = keyFor(command.text, userId);
      const targets = [];
      const unmatched = [];
      for (const row of await preferences()) {
        if (!numbers.includes(row.number) || row._id === kept || typeof row.text !== "string") continue;
        if (await sentByOwner(row)) targets.push({ id: String(row._id), number: row.number, text: row.text });
        else unmatched.push({ id: String(row._id), number: row.number });
      }
      if (targets.length === 0 && unmatched.length === 0) return;
      state.pending[id] = { at: now().getTime(), message: command.text.trim(), targets, unmatched };
      save();
    } catch (err) {
      logger.log("memory_forget_error", { at: "dispatch", error: err.name });
    }
  }

  async function request(url, route, init = {}) {
    let response;
    try {
      response = await fetch(new URL(route, url), { ...init, redirect: "error", signal: AbortSignal.timeout(REQUEST_MS) });
    } catch (err) {
      return { ok: false, reason: err.name === "TimeoutError" ? "timeout" : "unreachable" };
    }
    if (!response.ok) return { ok: false, reason: "status " + response.status };
    try {
      return { ok: true, body: await response.json() };
    } catch {
      return { ok: false, reason: "bad answer" };
    }
  }

  async function memoryServer() {
    let status;
    try {
      status = await readStatus();
    } catch {
      return { ok: false, reason: "the stack could not be read" };
    }
    const url = memoryServerUrl(status);
    const { org_id: org, project_id: project } = status?.context ?? {};
    if (!url) return { ok: false, reason: "no memory service" };
    if (!org || !project) return { ok: false, reason: "the stack names no organisation and project for memory" };
    return { ok: true, url, scope: { org_id: org, project_id: project } };
  }

  // The latest version of each of the owner's memories. The list holds superseded versions too.
  async function ownMemories() {
    const server = await memoryServer();
    if (!server.ok) return server;
    const entries = [];
    let cursor = null;
    for (let page = 0; page < PAGES; page++) {
      const query = new URLSearchParams({ ...server.scope, user_id: userId, limit: String(PAGE), ...(cursor ? { cursor } : {}) });
      const answer = await request(server.url, "/api/v1/semantic?" + query);
      if (!answer.ok) return answer;
      if (!Array.isArray(answer.body?.entries)) return { ok: false, reason: "bad answer" };
      entries.push(...answer.body.entries);
      cursor = answer.body.next_cursor;
      if (!cursor) return { ...server, entries: entries.filter((memory) => typeof memory?.id === "string" && typeof memory.content === "string" && memory.user_id === userId && memory.is_latest !== false && memory.deleted !== true && !memory.content.startsWith(NOTE_START)) };
    }
    return { ok: false, reason: "more memories than MongoDBot reads" };
  }

  async function offer(id, entry) {
    const present = new Set((await preferences()).map((row) => String(row._id)));
    const gone = entry.targets.filter((target) => !present.has(target.id));
    const unmatched = entry.unmatched.filter((target) => !present.has(target.id));
    if (unmatched.length > 0) {
      trust.notice("memory_forget_unmatched:" + id, "Runner notice: MongoDBot could not match the removed preference " + unmatched.map((target) => "#" + target.number).join(", ") + " to a \"Remember:\" message of yours, so it offers no card for long-term memory. To have copies of it replaced, send it again as \"Remember: ...\" and then remove it.");
    }
    if (gone.length > 0) {
      const listed = await ownMemories();
      if (!listed.ok) {
        trust.notice("memory_forget_waiting:" + id, "Runner notice: the preference you removed may still be in long-term memory. MongoDBot could not search it yet (" + listed.reason + ") and keeps trying.");
        return;
      }
      const found = listed.entries.filter((memory) => gone.some((target) => holds(memory.content, target.text)));
      if (found.length === 0) {
        trust.notice("memory_forget_none:" + id, "Runner notice: MongoDBot found no long-term memory holding the words of the preference you removed. A memory worded differently, or learned later, is not found this way.");
      } else {
        state.cards.push({ id: "memory-" + randomBytes(4).toString("hex"), status: "awaiting_approval", proposedAt: now().toISOString(), message: entry.message, removed: gone.map((target) => target.text), memories: found.map(({ id: memoryId, content }) => ({ id: memoryId, content })) });
      }
    }
    delete state.pending[id];
    save();
  }

  async function offerAll() {
    for (const [id, entry] of Object.entries(state.pending)) {
      if (trust.dispatchOf(id)?.ended) await offer(id, entry);
      else if (now().getTime() - entry.at > PENDING_KEPT_MS) {
        delete state.pending[id];
        save();
      }
    }
  }

  let sweeping = null;
  function sweep() {
    sweeping ??= offerAll()
      .catch((err) => logger.log("memory_forget_error", { at: "sweep", error: err.name }))
      .finally(() => (sweeping = null));
    return sweeping;
  }

  const running = new Set();
  const find = (id) => state.cards.find((card) => card.id === id);

  function undecided(id, digest) {
    const card = find(id);
    if (!card) return { error: { ok: false, code: "not_found", message: "No such proposal." } };
    if (card.status !== "awaiting_approval" || running.has(id)) return { error: { ok: false, code: "not_pending", message: "This card is already being decided or has ended; this tap ran nothing.", view: viewOf(card) } };
    if (digest !== digestOf(card)) return { error: { ok: false, code: "changed", message: "The proposal changed since this page showed it. Reload and read it again.", view: viewOf(card) } };
    return { card };
  }

  const end = (card, status, result) => {
    Object.assign(card, { status, result, decidedAt: now().toISOString() });
    save();
    return { ok: true, view: viewOf(card) };
  };

  async function replace(card, listed) {
    card.status = "executing";
    save();
    const note = NOTE_START + localStamp(now().getTime(), clock) + ".";
    const lines = [];
    let queued = [];
    for (const memory of card.memories) {
      if (!listed.entries.some((entry) => entry.id === memory.id && entry.content === memory.content)) {
        lines.push(memory.id + ": changed or gone since the card was made, left alone");
        continue;
      }
      const answer = await request(listed.url, "/api/v1/semantic/" + encodeURIComponent(memory.id) + "?" + new URLSearchParams({ if_user_id: userId }), { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...listed.scope, text: note }) });
      if (!answer.ok) lines.push(memory.id + ": not confirmed (" + answer.reason + ")");
      else queued.push({ id: memory.id, operation: answer.body?.operation_id });
    }
    // A text change is only queued, so each is asked for until the server says how it ended.
    let replaced = 0;
    const until = Date.now() + waitMs;
    while (queued.length > 0) {
      const still = [];
      for (const write of queued) {
        const answer = write.operation ? await request(listed.url, "/api/v1/semantic/operations/" + encodeURIComponent(write.operation) + "?" + new URLSearchParams({ ...listed.scope, user_id: userId })) : { ok: false };
        const status = answer.ok ? answer.body?.status : undefined;
        if (status === "succeeded") replaced++;
        else if (["failed", "dead", "expired"].includes(status)) lines.push(write.id + ": not replaced (the memory server says " + status + ")");
        else still.push(write);
      }
      queued = still;
      if (queued.length === 0 || Date.now() >= until) break;
      await new Promise((resolve) => setTimeout(resolve, askAgainMs));
    }
    lines.push(...queued.map((write) => write.id + ": queued, not confirmed"));
    const said = "Replaced " + replaced + " of " + memories(card.memories.length) + " in recall; the memory server's earlier versions stay stored, and episodic copies cannot be deleted.";
    return end(card, replaced === card.memories.length ? "executed" : "failed", [said, ...lines].join("\n"));
  }

  return {
    dispatching,
    sweep,
    owns: (id) => find(id) !== undefined,
    list: async () => state.cards.map(viewOf).reverse(),
    async approve(id, approval) {
      const { card, error } = undecided(id, typeof approval === "string" ? approval : approval?.digest);
      if (error) return error;
      running.add(id);
      try {
        const listed = await ownMemories();
        if (!listed.ok) return { ok: false, code: "refused", message: "Not run: the memory server could not be read (" + listed.reason + "). Approve again later.", view: viewOf(card) };
        return await replace(card, listed);
      } finally {
        running.delete(id);
      }
    },
    async reject(id, digest) {
      const { card, error } = undecided(id, digest);
      return error ?? end(card, "rejected", null);
    },
    async retry() {
      return { ok: false, code: "not_pending", message: "There is nothing to retry on this card." };
    },
    recoverInterrupted() {
      for (const card of state.cards.filter((entry) => entry.status === "executing" && !running.has(entry.id))) {
        end(card, "failed", "The runner stopped during this run: some of the listed memories may have been replaced. Nothing is retried.");
      }
    },
  };
}

// The memory cards beside the write gate's, so one list and one pair of buttons serve both.
export function withMemoryCards(gate, cards) {
  const decide = (action) => (id, ...given) => (cards.owns(id) ? cards[action](id, ...given) : gate[action](id, ...given));
  return {
    ...gate,
    list: async () => [...(await cards.list()), ...(await gate.list())],
    approve: decide("approve"),
    reject: decide("reject"),
    retry: decide("retry"),
    async recoverInterrupted() {
      cards.recoverInterrupted();
      return gate.recoverInterrupted();
    },
  };
}
