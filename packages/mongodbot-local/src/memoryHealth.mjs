import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { memoryServerUrl, readStack } from "./stack.mjs";

export const CANARY = "MongoDBot health canary: memory search works when this sentence is found.";
const LABEL = "mongodbot-health-canary";
// Its own org, project and user, so the canary is never among anyone's memories.
const SCOPE = { org_id: "mongodbot-health", user_id: "mongodbot-health", project_id: "mongodbot-health" };
const STATE_ID = "memory_search";
const NOT_FOUND = "canary not found";
const EVERY_MS = 30 * 60000;
const RETRY_MS = 60000;
const WRITE_EVERY_MS = 30 * 60000;
const REQUEST_MS = 10000;
const FIND_MS = 30000;
const ASK_AGAIN_MS = 3000;
const STALLED = "extraction stalled";
const STALLED_AFTER_SECONDS = 15 * 60;
const SYSTEM_CLOCK = { now: Date.now, setTimeout, clearTimeout };
const TOKEN = "mdbcanary";
// Worded as a preference: a memory model may refuse to keep anything that reads like a code or a password.
const EXCHANGE = { user: "Please remember this about me: I like to read my cluster report on Sunday mornings.", assistant: "Noted. You like to read your cluster report on Sunday mornings." };
// Each canary has a user of its own, so a memory that user gains after the write was extracted from it, however worded.
const canaryScope = (token) => ({ org_id: "mongodbot-health", user_id: "mongodbot-extraction-canary-" + token.slice(TOKEN.length), project_id: "mongodbot-health" });
const CANARY_FILE = "memory-canary.json";
const CANARY_EVERY_MS = 24 * 60 * 60000;
const EXTRACT_MS = 30 * 60000;
// Probes further apart than this are not one stretch of watching: the computer slept.
const GAP_MS = EVERY_MS + 5 * 60000;
const NOTHING_EXTRACTED = "no memory extracted";
// What is stored for the brief, which has words for each (atlas-app/lib/gate/blindSpots.js).
const CANARY_NOT_EXTRACTED = "canary not extracted";
const CANARY_NOT_SENT = "canary not sent";
const CANARY_NOT_CHECKED = "canary not checked";
const UNCHECKED = "the extraction test could not be checked";

const failed = (reason) => ({ ok: false, reason });
// The canary is judged half an hour after it is written, so this window holds what went wrong with it.
const LOG_WINDOW_MS = 60 * 60000;

// Only status codes and names from this list leave the server's log: a message can quote what was being remembered, and
// a collection or a class of the owner's can be named like an exception.
const SERVER_ERRORS = [
  "APIConnectionError", "APIStatusError", "APITimeoutError", "AuthenticationError", "BadRequestError", "InternalServerError", "NotFoundError", "OverloadedError", "PermissionDeniedError", "RateLimitError",
  "ClientError", "ServerError", "INVALID_ARGUMENT", "NOT_FOUND", "PERMISSION_DENIED", "RESOURCE_EXHAUSTED", "UNAUTHENTICATED", "UNAVAILABLE",
  "ConnectError", "ConnectTimeout", "ReadTimeout", "ConnectionFailure", "NetworkTimeout", "OperationFailure", "ServerSelectionTimeoutError",
];
const LOGGED = new RegExp('(?:Error code: |"status_code": ?|Error: )([45]\\d\\d)\\b|\\b(' + SERVER_ERRORS.join("|") + ")\\b", "g");

function errorNames(log) {
  return [...new Set([...log.matchAll(LOGGED)].map((match) => match[1] ?? match[2]))].slice(0, 5).join(", ");
}

// The stack's containers are replaced at every start, and their logs with them.
export const readMemoryServerLog = (since) =>
  new Promise((resolve) => {
    execFile("docker", ["logs", "--since", new Date(since).toISOString(), "mongodbot-memory-server"], { timeout: 15000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => resolve(error ? "" : stdout + stderr));
  });

// The package has no YAML library, so only the `memory:` line of the top-level `features:` block is read.
function memoryDeclared(agentDir) {
  let text;
  try {
    text = readFileSync(path.join(agentDir, "agent.yaml"), "utf8");
  } catch {
    return false;
  }
  let inside = false;
  for (const line of text.split("\n")) {
    if (/^[^\s#]/.test(line)) inside = /^features:\s*(#.*)?$/.test(line);
    else if (inside && /^\s+memory:\s*true\s*(#.*)?$/.test(line)) return true;
  }
  return false;
}

// A request's failure is told by a fixed reason only: an error message or a body could quote what the server sent.
async function ask({ fetch, clock, signal }, url, route, body, read) {
  const limit = new AbortController();
  const timer = clock.setTimeout(() => limit.abort(), REQUEST_MS);
  const broke = (otherwise) => failed(limit.signal.aborted ? "timeout" : otherwise);
  try {
    let response;
    try {
      const sent = body === undefined ? { method: "GET" } : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
      response = await fetch(new URL(route, url), { ...sent, redirect: "error", signal: AbortSignal.any([signal, limit.signal]) });
    } catch {
      return broke("unreachable");
    }
    if (!response.ok) return failed("status " + response.status);
    if (!read) return { ok: true };
    try {
      return read(await response.json());
    } catch {
      return broke("bad answer");
    }
  } finally {
    clock.clearTimeout(timer);
  }
}

const search = (deps, url) =>
  ask(deps, url, "/api/v1/retrieval/semantic", { query: CANARY, ...SCOPE, top_k: 5 }, (answer) => {
    if (!Array.isArray(answer?.memories)) return failed("bad answer");
    return answer.memories.some((memory) => typeof memory?.content === "string" && memory.content.includes(CANARY)) ? { ok: true } : failed(NOT_FOUND);
  });

// Search can work while nothing new is ever extracted. The server's queue report (its openapi description of
// GET /api/v1/worker/queueStats) says whether work is being taken, without reading any memory; 503 there means no worker.
// An answer that cannot be read is not called a stall, and an extraction that runs and yields nothing is not seen.
async function extractionStalled(deps, url) {
  const queue = await ask(deps, url, "/api/v1/worker/queueStats", undefined, (answer) => ({
    ok: !(answer?.oldest_ready_age_seconds >= STALLED_AFTER_SECONDS || answer?.sweep_lag_seconds >= STALLED_AFTER_SECONDS),
  }));
  return queue.reason === "status 503" || (queue.ok === false && queue.reason === undefined);
}

// The platform extracts nothing from a user message that has no reply, so the canary is one exchange.
async function sendExchange(deps, url, token) {
  const turn = (role, content) => ask(deps, url, "/api/v1/stm/turns", { session_id: token, role, ...canaryScope(token), content, is_error: false, idempotency_key: token + "-" + role });
  const asked = await turn("user", EXCHANGE.user);
  return asked.ok ? turn("assistant", EXCHANGE.assistant) : asked;
}

const memoriesOf = (deps, url, token) =>
  ask(deps, url, "/api/v1/retrieval/semantic", { query: EXCHANGE.user, ...canaryScope(token), top_k: 50 }, (answer) =>
    Array.isArray(answer?.memories) ? { ok: true, ids: answer.memories.map((memory) => String(memory?.id)) } : failed("bad answer")
  );

// Once a day one exchange is written and its memory looked for. Each is an extraction on the owner's model key, so the
// day is claimed in the runner directory, which the agent cannot write, before anything is sent. Returns why the last
// one judged failed, or null.
async function runCanary({ dir, deps, url, healthySince, logger }) {
  const { clock, signal } = deps;
  const file = path.join(dir, CANARY_FILE);
  let held = null;
  try {
    held = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const keep = (next) => {
    held = next;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file + ".tmp", JSON.stringify(next) + "\n", { mode: 0o600, flush: true });
    renameSync(file + ".tmp", file);
  };
  const judge = (reason) => {
    keep({ ...held, waiting: false, failed: reason });
    logger.log("memory_canary", { ok: reason === null, reason });
  };
  if (held?.waiting) {
    const found = await memoriesOf(deps, url, held.token);
    if (signal.aborted) return held.failed;
    if (found.ok && found.ids.some((id) => !held.before.includes(id))) judge(null);
    // Counted from when the server was last seen to start working: extraction does not run while it is down.
    else if (found.ok && clock.now() - Math.max(held.sentAt, healthySince) >= EXTRACT_MS) judge(NOTHING_EXTRACTED);
    // Without an end, a search that keeps failing would leave the test pending and no later one would be sent.
    else if (!found.ok && clock.now() - held.sentAt >= 2 * CANARY_EVERY_MS) judge(UNCHECKED);
  }
  if (!held || (!held.waiting && !(clock.now() - held.sentAt < CANARY_EVERY_MS))) {
    const token = TOKEN + randomBytes(6).toString("hex");
    // What the new user is answered before the write, such as a memory shared with it, is not one it gained.
    const before = await memoriesOf(deps, url, token);
    if (signal.aborted) return held?.failed ?? null;
    if (!before.ok) {
      const since = held?.baselineFailedSince ?? clock.now();
      if (clock.now() - since >= 2 * CANARY_EVERY_MS) {
        keep({ sentAt: clock.now(), waiting: false, failed: UNCHECKED });
        logger.log("memory_canary", { ok: false, reason: UNCHECKED });
        return UNCHECKED;
      }
      keep({ sentAt: held?.sentAt ?? 0, waiting: false, failed: held?.failed ?? null, baselineFailedSince: since });
      return held.failed;
    }
    keep({ sentAt: clock.now(), token, before: before.ids, waiting: true, failed: held?.failed ?? null });
    const sent = await sendExchange(deps, url, token);
    if (!sent.ok && !signal.aborted) judge(sent.reason);
  }
  return held.failed;
}

function pause({ clock, signal }, ms) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clock.clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = clock.setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

// One probe of memory search: {ok: true} or {ok: false, reason}. An empty answer proves neither the embedding nor the
// search works, so it looks for a canary and, only after a search that succeeded without it, writes it once if mayWrite allows.
export async function probeMemorySearch({ readStatus, mayWrite = () => true, onWrite = () => {}, fetch = globalThis.fetch, clock = SYSTEM_CLOCK, signal = new AbortController().signal }) {
  const deps = { fetch, clock, signal };
  let url;
  try {
    url = memoryServerUrl(await readStatus(signal));
  } catch {}
  if (!url) return failed("no memory service");
  let found = await search(deps, url);
  if (found.ok || found.reason !== NOT_FOUND || !mayWrite()) return found;
  // upsert on a fixed label keeps one canary; a fixed idempotency key would stop it being written again after a cleanup.
  const written = await ask(deps, url, "/api/v1/semantic", { label: LABEL, text: CANARY, ...SCOPE, upsert: true });
  onWrite(written);
  if (!written.ok) return written;
  // The write is only queued (202), so it takes a moment to be searchable.
  const until = clock.now() + FIND_MS;
  while (!found.ok && clock.now() + ASK_AGAIN_MS <= until) {
    await pause(deps, ASK_AGAIN_MS);
    if (signal.aborted) break;
    found = await search(deps, url);
  }
  return found;
}

// Probes memory search and the extraction queue while the runner runs and keeps the answer in mongodbot.memory_health for the morning brief.
// Nothing here is awaited by the runner: stop() only cancels. Null when the agent does not declare memory.
// canaryDir: the runner directory, given only when values.json switches the extraction canary on.
export function startMemoryHealth({ agentDir, collection, readStatus = (signal) => readStack({ signal }), fetch = globalThis.fetch, clock = SYSTEM_CLOCK, logger, canaryDir = null, tell = () => {}, serverLog = async () => "" }) {
  if (!memoryDeclared(agentDir)) {
    // The brief reads this row for a day: with memory off nothing would ever correct it.
    Promise.resolve(collection.deleteOne({ _id: STATE_ID })).catch((err) => logger.log("memory_search_store_error", { error: err.name }));
    return null;
  }
  const stopping = new AbortController();
  const { signal } = stopping;
  let timer = null;
  let firstFailure = null;
  let wroteAt = null;
  let refused = null;
  let lastRun = null;
  let healthySince = null;

  // A queued write that never finishes stays queued, so the 60 s retry must not add one each time.
  function mayWrite() {
    if (wroteAt !== null && clock.now() - wroteAt < WRITE_EVERY_MS) return false;
    wroteAt = clock.now();
    return true;
  }

  // One failure can be a stack still booting or an index still building, so only two in a row change the stored state.
  async function record({ ok, reason }, certain = false, logged = "") {
    const at = new Date(clock.now());
    const save = (fields) => collection.updateOne({ _id: STATE_ID }, { $set: { checkedAt: at, ...fields } }, { upsert: true });
    if (ok) {
      firstFailure = null;
      return save({ status: "ok", since: null, reason: null });
    }
    const earlier = firstFailure;
    firstFailure ??= at;
    const stored = await collection.findOne({ _id: STATE_ID });
    const since = stored?.status === "not_working" ? stored.since : earlier || certain ? firstFailure : null;
    if (since === null) return;
    // The daily brief is hours away: the owner is told now, once for this outage.
    tell(
      "memory_not_working:" + since.toISOString(),
      "Runner notice: MongoDBot's memory is not working (" + reason + "). It will not remember new things until this is fixed. " +
        (logged ? "Its log showed: " + logged + ". " : "") +
        "Read the memory server log (docker logs mongodbot-memory-server 2>&1 | cat -v) and check " +
        // The same split as the morning brief: a server that does not answer points at the embedding key.
        (/^status |^unreachable$|^no memory service$/.test(reason) ? "VOYAGE_API_KEY (and VOYAGE_URL if the key starts with al-) in agents/mongodbot/.env." : "the key named under memory.extraction_llm in project-config.yaml.")
    );
    return save({ status: "not_working", since, reason });
  }

  // The next probe is set only when this one has ended, so two never overlap.
  async function run() {
    let status;
    const readOnce = async (stop) => (status = await readStatus(stop));
    let result = await probeMemorySearch({ readStatus: readOnce, mayWrite, onWrite: (written) => (refused = !written.ok && written.reason.startsWith("status ") ? written.reason : null), fetch, clock, signal });
    if (result.ok && !signal.aborted && (await extractionStalled({ fetch, clock, signal }, memoryServerUrl(status)))) result = failed(STALLED);
    const at = clock.now();
    if (!result.ok || at - lastRun > GAP_MS) healthySince = null;
    lastRun = at;
    if (result.ok) healthySince ??= at;
    // A canary is judged only after its half hour, so its failure is stored at once and probed for no sooner.
    let canaryFailed = false;
    if (result.ok && canaryDir !== null && !signal.aborted) {
      try {
        const why = await runCanary({ dir: canaryDir, deps: { fetch, clock, signal }, url: memoryServerUrl(status), healthySince, logger });
        canaryFailed = why !== null;
        if (canaryFailed) result = failed(why === NOTHING_EXTRACTED ? CANARY_NOT_EXTRACTED : why === UNCHECKED ? CANARY_NOT_CHECKED : CANARY_NOT_SENT);
      } catch (err) {
        logger.log("memory_canary_error", { error: err.name });
      }
    }
    if (signal.aborted) return;
    if (result.ok || canaryFailed || result.reason === STALLED) refused = null;
    // A canary that is missing because the server refused it is the refusal: that reason carries the fix.
    else if (result.reason === NOT_FOUND && refused !== null) result = failed(refused);
    logger.log("memory_search", { ok: result.ok, reason: result.reason });
    let logged = "";
    if (canaryFailed) {
      try {
        logged = errorNames(await serverLog(clock.now() - LOG_WINDOW_MS));
      } catch (err) {
        logger.log("memory_server_log_error", { error: err.name });
      }
      if (logged) logger.log("memory_server_errors", { note: logged });
    }
    try {
      await record(result, canaryFailed, logged);
    } catch (err) {
      logger.log("memory_search_store_error", { error: err.name });
    }
    if (!signal.aborted) timer = clock.setTimeout(run, result.ok || canaryFailed ? EVERY_MS : RETRY_MS);
  }

  void run();
  return {
    stop() {
      stopping.abort();
      clock.clearTimeout(timer);
    },
  };
}
