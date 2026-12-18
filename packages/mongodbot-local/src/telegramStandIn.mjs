import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";

import { PAGE_HTML } from "./telegramStandInPage.mjs";
import { maskText } from "./writeScope.mjs";

// A loopback stand-in for the slice of the Telegram Bot API the shipped Functions call (getMe, getUpdates,
// sendMessage; atlas-app/lib/telegram/telegramApi.js), plus a chat page for the owner.
// The Bot API of the page answers only the Functions of this start of the runner.
export const STAND_IN_TOKEN = "stand-in-" + randomBytes(24).toString("base64url");
export const STAND_IN_CHAT_ID = 1000001;
export const STAND_IN_BOT_ID = 1000002;

const HOST = "127.0.0.1";
const MAX_TEXT = 4096;
const OWNER = { id: STAND_IN_CHAT_ID, is_bot: false, first_name: "Owner" };
const BOT = { id: STAND_IN_BOT_ID, is_bot: true, first_name: "MongoDBot", username: "mongodbot_local_bot" };
const CHAT = { id: STAND_IN_CHAT_ID, type: "private", first_name: "Owner" };
const PAGE_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const BOT_PATH = /^\/bot([^/]+)\/([A-Za-z]+)$/;
const MAX_BODY_BYTES = 1024 * 1024;
const EVERY_ANSWER = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const KEPT = 500;
const PAGE = 200;
const KEY_HEADER = "x-mongodbot-token";
const NO_KEY = "this page has no valid key: open the address in the chat-url file of the runner's directory (a restart changes it)";
// deliver runs under the runner's 300 s Function limit (schedule.mjs); a row that has not appeared by then never will.
const LABEL_WAIT_MS = 300_000;
// The Bot API keeps an unconfirmed update no longer than this (core.telegram.org/bots/api#getting-updates). It also
// bounds what a state database that was reset could take as new.
const REPLAY_MS = 24 * 60 * 60 * 1000;

// Only these fields of a gate tick reach the page, a wake's outcome and a failed read's kind only when they are one of
// the gate's own words (atlas-app/lib/gate): a tick's error and read can hold Atlas details.
const OUTCOMES = ["started", "not_admitted", "uncertain"];
const READ_KINDS = ["auth", "ip_not_allowed", "rate_limited", "network", "http_error", "bad_response", "page_cap"];
function activityOf(tick) {
  if (!tick) return null;
  const count = (value) => (typeof value === "number" ? value : null);
  return {
    at: new Date(tick.at).toISOString(),
    cause: String(tick.cause ?? "").split(":")[0],
    openCount: count(tick.openCount),
    newCount: count(tick.newCount),
    pendingCount: count(tick.pendingCount),
    ...(OUTCOMES.includes(tick.outcome) ? { outcome: tick.outcome } : {}),
    ...(READ_KINDS.includes(tick.read?.kind) ? { readKind: tick.read.kind } : {}),
  };
}

const RUNNER_NOTICE_SHOWN_MS = 3 * 24 * 60 * 60 * 1000;

// The page's chat, kept in the runner's own directory (docs/adr/0002). An owner's message is stored as it was sent: it
// may have to be given to the agent again, and only the same words make it the same message.
const JOURNAL_FILE = "chat-journal.json";

function readJournal(file, logger, addNotice) {
  try {
    const kept = JSON.parse(readFileSync(file, "utf8"));
    if (Array.isArray(kept)) return kept;
    throw new SyntaxError("not a list");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    logger.log("chat_journal_error", { error: error.name });
    // Kept aside: the next message would overwrite it, and it may hold messages the agent never took.
    const aside = file + ".unreadable";
    renameSync(file, aside);
    addNotice("chat_journal_unreadable:" + Date.now(), "Runner notice: MongoDBot could not read the chat history, so messages you sent before may not have reached the agent. The file is kept at " + aside + ".");
    return [];
  }
}

function writeJournal(file, entries) {
  const next = file + ".tmp";
  // The mode applies only to a file this write creates.
  rmSync(next, { force: true });
  writeFileSync(next, JSON.stringify(entries.map((m) => (m.from === "bot" ? { ...m, text: maskText(m.text) } : m))) + "\n", { flag: "wx", mode: 0o600, flush: true });
  renameSync(next, file);
}

const updateOf = ({ updateId, messageId, date, text, test }) => ({ update_id: updateId, message: { message_id: messageId, from: OWNER, chat: CHAT, date, text, ...(test ? { test: true } : {}) } });

// Gives the body's JSON, or calls `refuse` with why and gives nothing.
function jsonBody(body, refuse) {
  try {
    return { json: JSON.parse(body) };
  } catch {
    refuse("can't parse JSON");
  }
}

export async function createTelegramStandIn({
  port = 8791,
  firstUpdateId = 1,
  nextId,
  runnerNotices = () => [],
  now = Date.now,
  senderHint = async () => false,
  labelOf = async () => null,
  activity = async () => null,
  progress = () => [],
  conversationStarts = async () => [],
  quietWindow = null,
  writes = null,
  exports = null,
  onSend = () => {},
  stop = null,
  // Why no message can be answered now, or null. The page shows it, and a message sent meanwhile is not taken.
  unavailable = () => null,
  // The offset the poll has kept: every update below it is stored, confirmed to this server or not.
  storedBelow = null,
  // Queues a runner notice (trust.notice).
  addNotice = () => {},
  // Given when a page that is already open must keep working.
  token = randomBytes(32).toString("base64url"),
  // Where the chat is kept over a restart; without one it lasts as long as this server.
  journalDir = null,
  logger = { log() {} },
}) {
  const epoch = randomBytes(8).toString("hex");
  // Any local process can reach a loopback port, so everything under /ui/ needs this start's key. The page's shell holds
  // none: the key reaches it in the address's fragment, and the script sends it back as a header.
  const hasKey = (req) => {
    const given = Buffer.from(String(req.headers[KEY_HEADER] ?? ""));
    return given.length === token.length && timingSafeEqual(given, Buffer.from(token));
  };
  const journal = journalDir === null ? null : path.join(journalDir, JOURNAL_FILE);
  const messages = journal === null ? [] : readJournal(journal, logger, addNotice);
  const owners = messages.filter((m) => m.from === "owner");
  const queue = [];
  let counter = Math.max(firstUpdateId, ...owners.map((m) => m.updateId + 1));
  const takeUpdateId = nextId ?? (() => counter++);
  const shownNotices = new Set(messages.map((m) => m.cause).filter(Boolean));
  let nextMessageId = 1 + Math.max(0, ...messages.map((m) => m.messageId ?? 0));
  let nextSeq = 1 + (messages.at(-1)?.seq ?? 0);
  const save = (entries) => {
    if (journal !== null) writeJournal(journal, entries);
  };
  let dropped = false;
  for (const m of owners) {
    if (m.updateId < storedBelow) m.confirmed = true;
    if (m.confirmed || m.missed) continue;
    if (now() - m.at <= REPLAY_MS) {
      queue.push(updateOf(m));
      continue;
    }
    addNotice("chat_not_taken:" + m.updateId, 'Runner notice: MongoDBot has no record that it took your message that begins "' + maskText(m.text).slice(0, 80) + '", sent more than 24 hours ago, so it does not give it to the agent again. If you got no answer, send it again.');
    m.missed = dropped = true;
  }
  if (dropped) save(messages);

  function answer(res, status, body) {
    res.writeHead(status, { "Content-Type": "application/json", ...EVERY_ANSWER });
    res.end(JSON.stringify(body));
  }
  const fail = (res, status, description) => answer(res, status, { ok: false, error_code: status, description });
  const unixNow = () => Math.floor(now() / 1000);
  // Written down before it is kept: nothing is acknowledged or shown that a restart would lose.
  const keep = (entry) => {
    const added = { seq: nextSeq, at: now(), ...entry };
    save([...messages, added].slice(-KEPT));
    nextSeq++;
    messages.push(added);
    if (messages.length > KEPT) messages.shift();
  };

  const methods = {
    getMe: () => ({ ok: true, result: BOT }),
    getUpdates(params) {
      if (Number.isSafeInteger(params.offset)) {
        const confirmed = messages.filter((m) => m.from === "owner" && !m.confirmed && m.updateId < params.offset);
        for (const m of confirmed) m.confirmed = true;
        if (confirmed.length > 0) save(messages);
        while (queue.length > 0 && queue[0].update_id < params.offset) queue.shift();
      }
      const limit = Math.min(100, Math.max(1, typeof params.limit === "number" ? params.limit : 100));
      const result = queue.slice(0, limit);
      for (const { update_id: updateId } of result) {
        const taken = messages.find((m) => m.updateId === updateId);
        if (taken) taken.takenAtSeq ??= nextSeq;
      }
      return { ok: true, result };
    },
    async sendMessage(params) {
      if (String(params.chat_id) !== String(STAND_IN_CHAT_ID)) return [400, "Bad Request: chat not found"];
      if (typeof params.text !== "string" || params.text === "") return [400, "Bad Request: message text is empty"];
      if (params.text.length > MAX_TEXT) return [400, "Bad Request: message is too long"];
      const message = { message_id: nextMessageId++, from: BOT, chat: CHAT, date: unixNow(), text: params.text };
      const fromDeliver = await senderHint();
      keep({ from: "bot", text: params.text, messageId: message.message_id, label: fromDeliver ? null : "notice", labelSettled: !fromDeliver, labelBy: now() + LABEL_WAIT_MS });
      return { ok: true, result: message };
    },
  };

  async function botApi(req, res, token, method, body) {
    if (req.method !== "POST") return fail(res, 405, "Method Not Allowed");
    if (token !== STAND_IN_TOKEN) return fail(res, 401, "Unauthorized");
    if (!Object.hasOwn(methods, method)) return fail(res, 404, "Not Found");
    const parsed = jsonBody(body === "" ? "{}" : body, (why) => fail(res, 400, "Bad Request: " + why));
    if (!parsed) return;
    const outcome = await methods[method](parsed.json ?? {});
    const status = Array.isArray(outcome) ? outcome[0] : 200;
    logger.log("telegram_stand_in", { function: method, code: status, count: method === "getUpdates" ? outcome.result.length : undefined });
    if (Array.isArray(outcome)) return fail(res, outcome[0], outcome[1]);
    answer(res, 200, outcome);
  }

  // The checks every action of the page passes: its own Origin, and Sec-Fetch-Site same-origin when the browser sends it.
  function pageAction(req, res) {
    const ownOrigins = ownHosts().map((host) => "http://" + host);
    const site = req.headers["sec-fetch-site"];
    if (!ownOrigins.includes(req.headers.origin) || (site !== undefined && site !== "same-origin")) return answer(res, 403, { detail: "not served" }), false;
    if (!String(req.headers["content-type"]).startsWith("application/json")) return answer(res, 415, { detail: "send JSON" }), false;
    return true;
  }

  const pageBody = (res, body) => jsonBody(body, (detail) => answer(res, 400, { detail }));

  // Approve and Reject on a pending write. The owner's tap is the only way a write is decided; a chat message
  // never reaches the gate. The page sends the digest it showed, so a changed proposal is refused (writeGate.mjs).
  // Retry asks for a failed review again and decides nothing, so it carries the id alone.
  function decide(action, needs = ["id", "digest"]) {
    return (req, res, body) => {
      if (!pageAction(req, res)) return;
      const read = pageBody(res, body);
      if (!read) return;
      const parsed = read.json;
      if (needs.some((name) => typeof parsed?.[name] !== "string" || parsed[name] === "")) return answer(res, 400, { detail: needs.length > 1 ? "send the proposal id and its digest" : "send the proposal id" });
      const given = needs.map((name) => parsed[name]);
      // The number the owner confirmed for a near-total write travels with the digest (writeGate.mjs approve).
      if (action === "approve" && parsed.confirmMatched !== undefined) {
        if (!(Number.isInteger(parsed.confirmMatched) && parsed.confirmMatched >= 0)) return answer(res, 400, { detail: "the confirmed count must be a whole number" });
        given[1] = { digest: parsed.digest, confirmMatched: parsed.confirmMatched };
      }
      writes[action](...given).then(
        (outcome) => {
          logger.log("telegram_stand_in", { function: "write_" + action, code: outcome.ok ? 200 : 409 });
          if (outcome.ok) return answer(res, 200, { ok: true, view: outcome.view });
          answer(res, 409, { ok: false, code: outcome.code, detail: outcome.message ?? "not done", view: outcome.view });
        },
        (err) => {
          logger.log("telegram_stand_in", { function: "write_" + action, code: 500, error: err.name });
          answer(res, 500, { detail: "the runner could not decide that write" });
        }
      );
    };
  }
  const writeRoutes = { "/ui/writes/approve": decide("approve"), "/ui/writes/reject": decide("reject"), "/ui/writes/retry": decide("retry", ["id"]) };

  function send(req, res, body) {
    if (!pageAction(req, res)) return;
    if (unavailable()) return answer(res, 503, { detail: "the agent is not running, as the warning above says" });
    const read = pageBody(res, body);
    if (!read) return;
    const { text, test } = read.json ?? {};
    if (typeof text !== "string" || text.trim() === "") return answer(res, 400, { detail: "the message is empty" });
    if (text.length > MAX_TEXT) return answer(res, 400, { detail: "the message is over 4096 characters" });
    if (test !== undefined && typeof test !== "boolean") return answer(res, 400, { detail: "test must be true or false" });
    // Not a Bot API field: only this page can mark a message, and the poll runs a marked one as the test user.
    const mark = test ? { test: true } : {};
    const updateId = takeUpdateId();
    if (!Number.isSafeInteger(updateId)) return answer(res, 500, { detail: "the runner could not number the message" });
    const sent = { from: "owner", text, messageId: nextMessageId++, updateId, date: unixNow(), ...mark };
    try {
      keep(sent);
    } catch (error) {
      logger.log("chat_journal_error", { error: error.code ?? error.name });
      return answer(res, 500, { detail: "the runner could not record the message in its own directory, so it was not taken" });
    }
    queue.push(updateOf(sent));
    answer(res, 200, { ok: true });
    onSend();
  }

  // One export, handed over once: the store removes it as it is read.
  function takeExport(req, res, body) {
    if (!pageAction(req, res)) return;
    const read = pageBody(res, body);
    if (!read) return;
    const found = exports.take(read.json?.id);
    logger.log("telegram_stand_in", { function: "export_take", code: found ? 200 : 404 });
    if (!found) return answer(res, 404, { detail: "that export was already downloaded or removed" });
    answer(res, 200, { ok: true, namespace: found.namespace, body: found.body });
  }

  // The owner's Stop of the agent run in progress.
  function stopRuns(req, res) {
    if (!pageAction(req, res)) return;
    stop().then(
      (result) => {
        logger.log("telegram_stand_in", { function: "stop", code: 200, count: result.runs });
        answer(res, 200, { ok: true, ...result });
      },
      (err) => {
        logger.log("telegram_stand_in", { function: "stop", code: 500, error: err.name });
        answer(res, 500, { detail: "the runner could not stop the run" });
      }
    );
  }

  // Labels settle when the page asks: labelOf reads the outbox row deliver writes after its send, and the
  // 300 s deadline is checked after that read, so a page that polls late still gets the label.
  // The runner's own queue, never the outbox, which the agent can write (docs/adr/0002).
  function takeRunnerNotices() {
    for (const notice of runnerNotices()) {
      if (shownNotices.has(notice.cause) || now() - notice.at > RUNNER_NOTICE_SHOWN_MS) continue;
      keep({ from: "bot", text: notice.text, label: "runner", labelSettled: true, at: notice.at, cause: notice.cause });
      shownNotices.add(notice.cause);
    }
  }

  async function view(after) {
    takeRunnerNotices();
    const page = messages.filter((m) => m.seq > after).slice(0, PAGE);
    let settled = false;
    for (const m of page) {
      if (unavailable() || m.from !== "bot" || m.labelSettled) continue;
      m.label = await labelOf(m.messageId, m.at);
      if (m.label !== null || now() >= m.labelBy) m.labelSettled = settled = true;
    }
    if (settled) save(messages);
    // The poll confirms a message only at its next call, so an answer sent after it took one also shows that it has it.
    const lastAnswer = messages.findLast((m) => m.from === "bot" && (m.label === "reply" || m.label === "notice"))?.seq ?? 0;
    const pickedUp = (m) => m.confirmed || lastAnswer >= (m.takenAtSeq ?? Infinity);
    const stateOf = (m) => (pickedUp(m) ? "picked up" : m.missed ? "not taken" : "waiting");
    // Over every kept message, not this page of them: the work row appears after the page stopped asking about its message.
    const asked = new Map(messages.filter((m) => m.from === "owner").map((m) => ["work-chat-" + CHAT.id + ":" + m.updateId + ":" + m.messageId, m.seq]));
    const starts = (await conversationStarts([...asked.keys()])).map(({ workId, recap }) => ({ seq: asked.get(workId), recap }));
    return {
      epoch,
      starts,
      progress: progress().map(({ startedAt, step, stopping, scheduled }) => ({ startedAt: startedAt.toISOString(), step: step && { text: step.text, at: step.at.toISOString() }, ...(stopping ? { stopping } : {}), ...(scheduled ? { scheduled } : {}) })),
      messages: page.map((m) =>
        m.from === "owner"
          ? { seq: m.seq, from: m.from, text: m.text, at: m.at, state: stateOf(m), ...(m.test ? { test: true } : {}) }
          : { seq: m.seq, from: m.from, text: m.text, at: m.at, label: m.label, labelSettled: m.labelSettled }
      ),
      activity: activityOf(await activity()),
      quietWindow,
      writeWarning: unavailable() ?? writes?.warning ?? null,
    };
  }

  const ownHosts = () => [HOST + ":" + server.address().port, "localhost:" + server.address().port];

  const server = http.createServer((req, res) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    });
    // Answering only after the body is drained: a POST answered mid-body has its connection reset.
    req.on("end", () => {
      // A web page can reach a loopback port: through DNS rebinding it sends its own name as Host.
      if (!ownHosts().includes(String(req.headers.host).toLowerCase())) return answer(res, 403, { detail: "not served" });
      if (size > MAX_BODY_BYTES) return answer(res, 413, { detail: "request body over 1 MB" });
      const body = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url || "/", "http://" + HOST);
      const botRoute = BOT_PATH.exec(url.pathname);
      if (botRoute) {
        // Only the Node 10 child calls the Bot API, and it sends neither header.
        if (req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined) return answer(res, 403, { detail: "not served" });
        // A store lookup can reject (senderHint). A 500 is not a definite failure to deliver (deliverCore.js isDefiniteFailure):
        // it marks a result uncertain and says so, and retries a notice. Unanswered, the rejection would end the runner.
        return botApi(req, res, botRoute[1], botRoute[2], body).catch((err) => {
          logger.log("telegram_stand_in", { function: botRoute[2], code: 500, error: err.message });
          fail(res, 500, "Internal Server Error");
        });
      }
      if (url.pathname.startsWith("/ui/") && !hasKey(req)) return answer(res, 401, { detail: NO_KEY });
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": PAGE_CSP, ...EVERY_ANSWER });
        return res.end(PAGE_HTML);
      }
      if (req.method === "POST" && url.pathname === "/ui/send") return send(req, res, body);
      if (stop && req.method === "POST" && url.pathname === "/ui/stop") return stopRuns(req, res);
      if (writes && req.method === "POST" && Object.hasOwn(writeRoutes, url.pathname)) return writeRoutes[url.pathname](req, res, body);
      if (writes && req.method === "GET" && url.pathname === "/ui/writes") {
        const site = req.headers["sec-fetch-site"];
        if (site !== undefined && site !== "same-origin") return answer(res, 403, { detail: "not served" });
        return writes.list().then(
          (rows) => answer(res, 200, { writes: rows }),
          (err) => {
            logger.log("telegram_stand_in", { function: "writes", code: 500, error: err.name });
            answer(res, 500, { detail: "the runner could not read its store" });
          }
        );
      }
      if (exports && req.method === "POST" && url.pathname === "/ui/exports/take") return takeExport(req, res, body);
      if (exports && req.method === "GET" && url.pathname === "/ui/exports") {
        const site = req.headers["sec-fetch-site"];
        if (site !== undefined && site !== "same-origin") return answer(res, 403, { detail: "not served" });
        return answer(res, 200, { exports: exports.list() });
      }
      if (req.method === "GET" && url.pathname === "/ui/messages") {
        const site = req.headers["sec-fetch-site"];
        if (site !== undefined && site !== "same-origin") return answer(res, 403, { detail: "not served" });
        return view(Number(url.searchParams.get("after")) || 0).then(
          (body) => answer(res, 200, body),
          (err) => {
            logger.log("telegram_stand_in", { function: "messages", code: 500, error: err.message });
            answer(res, 500, { detail: "the runner could not read its store" });
          }
        );
      }
      answer(res, 404, { detail: "not found" });
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", (err) => reject(err.code === "EADDRINUSE" ? new Error("port_in_use: " + HOST + ":" + port) : err));
    server.listen(port, HOST, resolve);
  });
  server.removeAllListeners("error");

  const url = "http://" + HOST + ":" + server.address().port + "/";
  return {
    port: server.address().port,
    url,
    token,
    pageUrl: url + "#token=" + token,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}
