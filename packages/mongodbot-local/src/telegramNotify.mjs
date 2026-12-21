// Notices to the owner's real Telegram chat, beside the local chat page (_telegramNotify in values.json). Send-only, and
// only the fixed lines below ever leave: nothing the agent, a Function, a tool or the database wrote is put into one.
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig, LOCAL_DIR } from "./config.mjs";

export const LINES = {
  capacity: "MongoDBot: Urgent. Check capacity in Atlas now.",
  scheduled: "MongoDBot: read the latest scheduled message on your private chat page.",
  approve: "MongoDBot: review the pending change on your private chat page. You cannot approve it here.",
  refused: "MongoDBot: Atlas rejected the agent's credential. Open your private chat page for recovery steps.",
  writes_off: "MongoDBot: writes are off. Check your private chat page for the reason.",
  stack_down: "MongoDBot: Urgent. The stack is down. Check the host now.",
  runner_down: "MongoDBot: Urgent. Monitoring has stopped. Check the runner on the host now.",
  notice: "MongoDBot: read the latest runner notice on your private chat page.",
  setup: "MongoDBot: notices are set up for this chat. Nothing else is sent until you confirm them on the computer that runs MongoDBot, with `pnpm run local:confirm-telegram` in its checkout.",
};

const CAUSE_KINDS = { atlas_refused: "refused", writes_off: "writes_off", catalogue_changed: "writes_off", stack_down: "stack_down", stack_start_limit: "stack_down", stack_gave_up: "stack_down", runner_down: "runner_down", runner_looping: "runner_down" };
// The Functions the runner starts on their schedules that are not answers to the owner's messages.
const SCHEDULED = ["gate", "sweep", "advisor", "brief", "deadman"];
const MAX_ATTEMPTS = 5;
const RETRY_MS = 60000;
const SEND_TIMEOUT_MS = 15000;
// How far this computer's clock may run ahead of Telegram's.
const CLOCK_SKEW_MS = 5 * 60000;
// An attempt older than this with no recorded outcome was cut off: the send itself gives up long before.
const CUT_OFF_MS = 60000;

const hash = (text) => createHash("sha256").update(text).digest("hex");

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

// false when the file is already there: the one step that two processes cannot both take.
function create(file, content) {
  const tmp = file + "." + process.pid + ".new";
  writeFileSync(tmp, content, { mode: 0o600, flush: true });
  try {
    linkSync(tmp, file);
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  } finally {
    rmSync(tmp, { force: true });
  }
}

function replace(file, value) {
  const tmp = file + "." + process.pid + ".tmp";
  writeFileSync(tmp, JSON.stringify(value) + "\n", { mode: 0o600, flush: true });
  renameSync(tmp, file);
}

// The private chat that sent the code this computer showed. A bot is public, so who wrote to it last says nothing about
// who owns it. Reading with no offset leaves the messages in place.
export async function findChat(token, code, { fetch = globalThis.fetch, since = 0 } = {}) {
  let body;
  try {
    body = await (await fetch("https://api.telegram.org/bot" + token + "/getUpdates", { signal: AbortSignal.timeout(SEND_TIMEOUT_MS) })).json();
  } catch {
    // The error is dropped unread: its message can hold the address, which holds the token.
    return { why: "this computer could not reach Telegram" };
  }
  if (body?.ok !== true) {
    const error = Number(body?.error_code);
    if (error === 401 || error === 404) return { why: "Telegram does not accept that bot token" };
    if (error === 409) return { why: "another program already reads this bot's messages: make a new bot for MongoDBot" };
    return { why: "Telegram answered with error " + error };
  }
  // Telegram keeps a message for a day, so one sent before the code was shown is not an answer to it.
  const sent = body.result.map((update) => update.message).filter((message) => message?.chat?.type === "private" && String(message.text ?? "").trim() === code && message.date * 1000 >= since - CLOCK_SKEW_MS);
  const chats = [...new Set(sent.map((message) => String(message.chat.id)))];
  if (chats.length === 0) return { why: "the code has not reached your bot: open it, press Start and send it the code" };
  if (chats.length > 1) return { why: "more than one chat sent that code, so none is taken: a new run shows a new one" };
  return { chatId: chats[0] };
}

// The queue is in the runner's directory, shared by the runner and the health check. Every event is keyed by the chat id
// and kept as a hash, so no name from a cause or a card is written here.
export function createTelegramNotify({ dir, chatId, token, fetch = globalThis.fetch, now = Date.now, logger = { log() {} } }) {
  const root = path.join(dir, "telegram-notify");
  const chatFile = path.join(root, "chat.json");
  const [seen, queue, scheduled] = ["seen", "queue", "scheduled"].map((name) => path.join(root, name));
  const makeDirs = () => [seen, queue, scheduled].forEach((folder) => mkdirSync(folder, { recursive: true, mode: 0o700 }));
  const chat = () => {
    const found = readJson(chatFile);
    return found?.chatId === chatId ? found : null;
  };
  const keyOf = (event) => hash(chatId + "|" + event);
  const recordFile = (key) => path.join(queue, key + ".json");
  const tryFile = (key, attempt) => path.join(queue, key + "." + attempt + ".try");
  const seenFile = (key) => path.join(seen, key);

  // Queuing is the one create, and the seen mark is made only where an event is passed over or attempted, so a life that
  // ends before either leaves nothing that stops a later look from queuing it.
  function add(kind, event, at) {
    const set = chat();
    if (!set) return;
    const key = keyOf(event);
    if (existsSync(seenFile(key)) || existsSync(recordFile(key))) return;
    makeDirs();
    // What happened before the owner confirmed the chat is never sent.
    if (kind !== "setup" && !(set.confirmedAt <= (at ?? now()))) return void create(seenFile(key), "");
    create(recordFile(key), JSON.stringify({ chatId, kind, state: "queued", attempts: 0 }) + "\n");
  }

  function register() {
    let set = chat();
    // A setup message Telegram refused is offered again at the next start.
    if (!set || (!set.confirmedAt && readJson(recordFile(keyOf("setup:" + set.since)))?.state === "failed")) {
      makeDirs();
      set = { chatId, since: now() };
      replace(chatFile, set);
      rmSync(queue, { recursive: true, force: true });
    }
    // Also after a life that ended before it queued the line: add does nothing once it is queued or attempted.
    if (!set.confirmedAt) add("setup", "setup:" + set.since);
  }

  function confirm() {
    const set = chat();
    if (!set) return false;
    if (!set.confirmedAt) replace(chatFile, { ...set, confirmedAt: now() });
    return true;
  }

  const confirmed = () => Boolean(chat()?.confirmedAt);
  // A setup line Telegram refused, or never answered for, which a restart alone does not send again.
  const setupLost = () => {
    const set = chat();
    return Boolean(set && !set.confirmedAt && ["failed", "unknown"].includes(readJson(recordFile(keyOf("setup:" + set.since)))?.state));
  };
  // The next start takes the chat as new and sends the setup line again.
  const forget = () => rmSync(chatFile, { force: true });

  function notices(list) {
    for (const { cause, at } of list) {
      // What Telegram itself caused is for the chat page alone, or a failure to send would be sent.
      if (!cause.startsWith("telegram_")) add(CAUSE_KINDS[cause.split(":")[0]] ?? "notice", "notice:" + cause, at);
    }
  }

  function cards(list) {
    for (const card of list) if (card.status === "awaiting_approval") add("approve", "card:" + card.id);
  }

  const made = (id) => existsSync(path.join(scheduled, hash(id)));

  // One database call a Function of this runner made, and what the database answered. A message is scheduled only when
  // the runner saw a scheduled Function of its own make the row, or the work the row is about.
  function seeCall(name, { coll, method, args }, value) {
    const id = args?.[0]?._id;
    if (method !== "updateOne" || typeof id !== "string" || !value) return;
    const change = args[1];
    if (SCHEDULED.includes(name) && (coll === "work" || coll === "outbox") && change?.$setOnInsert && value.upsertedId !== undefined && value.upsertedId !== null) {
      makeDirs();
      writeFileSync(path.join(scheduled, hash(id)), "", { mode: 0o600 });
    } else if (coll === "outbox" && change?.$set?.status === "sent" && value.matchedCount === 1) {
      // A notice about a run is named "notice:<what>:<work id>". Keyed by the run, so more rows about it add nothing.
      const run = made(id) || !id.startsWith("notice:") ? id : id.split(":").slice(2).join(":");
      if (made(run)) add(run.startsWith("notice:critical_capacity:") ? "capacity" : "scheduled", "run:" + run);
    }
  }

  // A throw here would fail the Function whose call is shown.
  function observe(name, call, value) {
    try {
      seeCall(name, call, value);
    } catch (error) {
      logger.log("telegram_notify_error", { error: error.name });
    }
  }

  const records = () => {
    let names;
    try {
      names = readdirSync(queue);
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    return names.filter((name) => name.endsWith(".json")).map((name) => ({ key: name.slice(0, -5), record: readJson(path.join(queue, name)) })).filter(({ record }) => record?.chatId === chatId);
  };

  function settle(key, record, outcome) {
    logger.log("telegram_notify", { note: record.kind + " " + outcome.state, code: outcome.code });
    if (outcome.state !== "sent") return replace(recordFile(key), { ...record, ...outcome });
    // The record first: a process that then claims a freed attempt finds no record and sends nothing.
    rmSync(recordFile(key), { force: true });
    for (let attempt = 1; attempt <= record.attempts + 1; attempt++) rmSync(tryFile(key, attempt), { force: true });
  }

  // An answer of 4xx with ok false is the one proof that Telegram did not send (Bot API, "Making requests"). No answer,
  // a 5xx or an unreadable body may follow a send that happened.
  async function send(line) {
    let body;
    try {
      const answer = await fetch("https://api.telegram.org/bot" + token + "/sendMessage", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: chatId, text: line, link_preview_options: { is_disabled: true } }), signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
      body = await answer.json();
    } catch {
      // The error is dropped unread: its message can hold the address, which holds the token.
      return { state: "unknown" };
    }
    if (body?.ok === true) return { state: "sent" };
    if (body?.ok !== false || !Number.isInteger(body.error_code) || body.error_code < 400 || body.error_code > 499) return { state: "unknown" };
    const wait = body.parameters?.retry_after;
    return { state: "refused", code: body.error_code, ...(Number.isFinite(wait) ? { waitMs: wait * 1000 } : {}) };
  }

  async function sendDue() {
    if (!chat()) return;
    for (const { key, record } of records()) {
      if (record.state !== "queued" || record.notBefore > now()) continue;
      const attempt = record.attempts + 1;
      // On disk before the send, so that a life that ends inside it is not sent again.
      if (existsSync(tryFile(key, attempt)) || !create(tryFile(key, attempt), String(now()))) {
        const current = readJson(recordFile(key));
        if (current?.state === "queued" && current.attempts < attempt && now() - Number(readFileSync(tryFile(key, attempt), "utf8")) > CUT_OFF_MS) {
          create(seenFile(key), "");
          settle(key, current, { state: "unknown", attempts: attempt });
        }
        continue;
      }
      const current = readJson(recordFile(key));
      if (current?.state !== "queued" || current.attempts >= attempt) {
        rmSync(tryFile(key, attempt), { force: true });
        continue;
      }
      // The first attempt takes the seen mark: a record of an event that already has it was queued twice.
      if (!create(seenFile(key), "") && attempt === 1) {
        rmSync(recordFile(key), { force: true });
        rmSync(tryFile(key, attempt), { force: true });
        continue;
      }
      const { state, code, waitMs } = await send(LINES[record.kind]);
      if (state !== "refused") settle(key, current, { state, attempts: attempt });
      else if (attempt >= MAX_ATTEMPTS) settle(key, current, { state: "failed", attempts: attempt, code });
      else settle(key, current, { state: "queued", attempts: attempt, code, notBefore: now() + (waitMs ?? RETRY_MS * 2 ** (attempt - 1)) });
    }
  }

  let flushing = null;
  const flush = () => (flushing ??= sendDue().finally(() => (flushing = null)));

  // What the chat page has to say about the notices themselves.
  function problems() {
    const set = chat();
    if (!set) return [];
    const waiting = set.confirmedAt ? [] : [{ cause: "telegram_setup:" + set.since, text: "Runner notice: to switch Telegram notices on, run `pnpm run local:confirm-telegram` on this computer once the setup message has reached you. If you have already run it, there is nothing left to do." }];
    const lost = records()
      .filter(({ record }) => record.state === "failed" || record.state === "unknown")
      .map(({ key, record }) => ({
        cause: "telegram_" + record.state + ":" + key,
        text:
          record.state === "failed"
            ? "Runner notice: Telegram refused a notice (" + record.kind + ") " + record.attempts + " times with error " + record.code + ", so it was not delivered. Check _telegramNotify in values.json and the bot's token, and that you pressed Start in the chat with the bot." + (record.kind === "setup" ? " Then restart MongoDBot to send the setup message again." : "")
            : "Runner notice: a Telegram notice (" + record.kind + ") may or may not have arrived. MongoDBot does not send it again." + (record.kind === "setup" ? " If it did not, delete " + chatFile + " and restart MongoDBot." : ""),
      }));
    return [...waiting, ...lost];
  }

  // The runner's regular look. The send is not waited for.
  async function look({ trust, cards: listCards = async () => [] }) {
    notices(trust.notices());
    try {
      cards(await listCards());
    } catch (error) {
      logger.log("telegram_notify_error", { error: error.name });
    }
    for (const problem of problems()) trust.notice(problem.cause, problem.text);
    flush().catch((error) => logger.log("telegram_notify_error", { error: error.name }));
  }

  return { register, confirm, confirmed, setupLost, forget, notices, cards, observe, flush, problems, look };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    const { notify } = loadConfig(process.env, LOCAL_DIR, { needSecrets: false });
    if (!notify) throw new Error("values.json has no _telegramNotify");
    if (!createTelegramNotify({ dir: LOCAL_DIR, chatId: notify.chatId }).confirm()) throw new Error("MongoDBot has not set up this chat id yet: start it first");
    console.log("Telegram notices are confirmed.");
  } catch (error) {
    console.error("confirm-telegram: " + error.message);
    process.exit(1);
  }
}
