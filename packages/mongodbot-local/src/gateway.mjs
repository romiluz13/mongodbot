import { EventEmitter } from "node:events";
import http from "node:http";

import { maskText } from "./writeScope.mjs";
import { claimRunner } from "./runnerClaim.mjs";

const ENDINGS_KEPT = 200;
const HOST = "127.0.0.1";
const MAX_BODY_BYTES = 1024 * 1024;
const TOKEN_PATH = "/api/v1/oauth/token";
const EXECUTION_PATH = /^\/api\/v1\/projects\/[^/]+\/executions\/([^/]+)$/;
const STREAM_PATH = /^\/api\/v1\/projects\/([^/]+)\/workspaces\/([^/]+)\/invokeStream$/;
const CANCEL_PATH = /^\/api\/v1\/projects\/[^/]+\/executions\/([^/]+)\/cancel$/;
const STEP_LIMIT = 200;
const WHITESPACE = /\s+/g;
const CANCEL_TIMEOUT_MS = 15000;
// How long a run over its time limit is held open for the cancel's answer.
const RELEASE_WAIT_MS = 2000;

const payloadOf = (body) => {
  try {
    const { workId, kind } = JSON.parse(body)?.payload ?? {};
    // Only the owner's messages run as "chat": every other kind is a scheduled check.
    return { workId: typeof workId === "string" && workId !== "" ? workId : undefined, scheduled: typeof kind === "string" && kind !== "chat", chat: kind === "chat" };
  } catch {
    return { workId: undefined, scheduled: false, chat: false };
  }
};

// A `step` frame is "A progress update that a tool emits during execution" (Agent Engine deploy/invoke-agent.md, Chunk Types).
const stepOf = (frame) => (frame.chunk_type === "step" && typeof frame.content === "string" ? maskText(frame.content.replace(WHITESPACE, " ").trim()).slice(0, STEP_LIMIT) : "");

// The most characters one frame may hold, the blank line that ends it left out. A reply is a chat answer or a tool's step, far
// under this; a stream that sends more without a blank line is not read further, and its run is ended as "frame_too_large"
// (the container's output, and so the stream, is the agent's to write).
export const MAX_FRAME_CHARS = 16 * 1024 * 1024;
const BLANK_LINE = /\r?\n\r?\n/;
const LINE_END = /\r?\n/;
const SSE_SPACE = /^ /;
// Every regular expression of the gateway, by name: the timed sweep of regexSweep.test.mjs runs each one alone.
export const GATEWAY_REGEXES = { EXECUTION_PATH, STREAM_PATH, CANCEL_PATH, WHITESPACE, BLANK_LINE, LINE_END, SSE_SPACE };

// How many characters at the end of `text` could still be the start of a blank line: not yet part of a frame the bound is on.
const pendingOf = (text) => (text.endsWith("\r\n\r") ? 3 : text.endsWith("\r\n") || text.endsWith("\n\r") ? 2 : text.endsWith("\n") || text.endsWith("\r") ? 1 : 0);

// Reads server-sent frames from pieces of text. Each piece is searched once, with the last three characters before it (a blank
// line is at most four, so one that starts in them and ends in the piece is found), and the pieces of the frame being read are
// joined once, when its blank line comes: a search of the whole text again for each piece grows with the square of a frame.
// `onTooLong` is called once for a frame over MAX_FRAME_CHARS, and nothing more is read after it. A blank line cut across pieces is
// not part of the frame: a piece that ends in what may be its start is not counted against the bound until the next piece shows
// whether it was.
export function framesOf(onFrame, onTooLong = () => {}) {
  let held = [];
  let size = 0;
  let tail = "";
  let refused = false;
  const refuse = () => {
    refused = true;
    held = [];
    onTooLong();
  };
  return (text) => {
    let rest = text;
    while (!refused) {
      const joined = tail + rest;
      const match = BLANK_LINE.exec(joined);
      if (!match) {
        size += rest.length;
        if (size - pendingOf(joined) > MAX_FRAME_CHARS) return refuse();
        held.push(rest);
        tail = joined.slice(-3);
        return;
      }
      const length = size + match.index - tail.length;
      if (length > MAX_FRAME_CHARS) return refuse();
      held.push(rest);
      const block = held.join("").slice(0, length);
      rest = joined.slice(match.index + match[0].length);
      held = [];
      size = 0;
      tail = "";
      const data = block
        .split(LINE_END)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(SSE_SPACE, ""))
        .join("\n");
      if (data === "" || data === "[DONE]") continue;
      try {
        onFrame(JSON.parse(data));
      } catch {
        // a frame that is not JSON is passed to the child as it came; the invoke client judges it
      }
    }
  };
}

const idOf = (frame) => frame.execution_id || (frame.metadata && frame.metadata.execution_id) || undefined;

// The runner parent's loopback HTTP server. Every Agent Engine call a Function makes lands here.
export async function createGateway({ port = 8790, projectId, upstream = "http://127.0.0.1:3000", streamRoute = "same-path", idleMs = 10 * 60 * 1000, totalMs = 60 * 60 * 1000, ledger = null, runs = null, onLost = () => {}, onStop = async () => {}, claim = null }) {
  if (typeof projectId !== "string" || projectId === "") throw new Error("gateway: projectId must be the live stack's project id");
  const base = new URL(upstream);
  if (!["127.0.0.1", "localhost"].includes(base.hostname)) throw new Error("gateway: the upstream must be the loopback playground, not " + base.hostname);
  if (base.port === "8000") throw new Error("gateway: the upstream must be the playground, never the OE on port 8000");
  if (!["same-path", "invoke-stream"].includes(streamRoute)) throw new Error("gateway: streamRoute must be same-path or invoke-stream");
  const events = new EventEmitter();
  const ledgerError = (err) => events.emit("ledger:error", err);
  const active = new Set();
  // The runs that ended, numbered, so a reader can ask who was running at any time since it last looked.
  const endings = [];
  let endCount = 0;
  // The runner ends a run only after its cards can no longer be approved.
  const markStopped = async (workId, why) => {
    try {
      if (workId) await onStop(workId, ...(why ? [why] : []));
    } catch (err) {
      ledgerError(err);
    }
  };

  // The playground's own cancel route, which forwards to the orchestration engine; it takes no body (deploy/invoke-agent.md,
  // "Cancel an Execution", gives the platform's form of it). True when this request cancelled the run, false when the run
  // had already ended, null when the playground did not say.
  const cancel = (executionId, heard = () => {}) =>
    new Promise((resolve) => {
      const req = http.request({ hostname: base.hostname, port: base.port, path: "/api/v1/executions/" + encodeURIComponent(executionId) + "/cancel", method: "POST", headers: { "Content-Length": 0 }, agent: false, timeout: CANCEL_TIMEOUT_MS }, (res) => {
        heard();
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (text.length < MAX_BODY_BYTES) text += chunk;
        });
        res.on("end", () => {
          let answered = null;
          try {
            const body = JSON.parse(text);
            if (res.statusCode >= 200 && res.statusCode <= 299) answered = body.cancelled === true || body.status === "cancelled";
          } catch {}
          resolve(answered);
        });
        res.on("error", () => resolve(null));
      });
      req.on("timeout", () => req.destroy());
      req.on("error", () => resolve(null));
      req.end();
    });

  function stream(req, res, body, workspaceId) {
    const run = { executionId: undefined, sessionId: undefined, done: false, failed: false, content: undefined, message: undefined, started: Promise.resolve() };
    let ended = false;
    let upstreamReq = null;
    let idleTimer = null;
    let totalTimer = null;
    let clientGone = false;
    res.on("close", () => (clientGone = true));
    const { workId, scheduled, chat } = payloadOf(body);
    const shown = { startedAt: new Date(), step: null, stopping: false, scheduled, workId, chat, executionId: () => run.executionId };
    if (workId) runs?.started(workId, null);
    // The cancel in flight, resolving to what the playground said about it.
    let cancelling = null;
    const cancelNow = () => {
      cancelling ??= cancel(run.executionId).then((said) => {
        if (said === true) finish("cancelled");
        else if (said === null) {
          shown.stopping = false;
          cancelling = null;
        }
        return said;
      });
      return cancelling;
    };
    // A run that has no id yet is cancelled when its first id arrives.
    shown.stop = async (why) => {
      shown.stopping = true;
      await markStopped(workId, why);
      return run.executionId === undefined ? true : (await cancelNow()) !== null;
    };
    // What ended the run when the gateway did: the playground's answer to the cancel can make the outcome "cancelled", and the
    // reason still reaches the log.
    let reason;
    // Past a time limit the run is still going upstream until it is cancelled there.
    let expired = false;
    const expire = async (outcome) => {
      if (ended || expired) return;
      expired = true;
      reason = outcome;
      shown.stopping = true;
      await markStopped(workId, "released");
      if (run.executionId !== undefined) {
        const { executionId } = run;
        const asked = cancelNow();
        let waited;
        await Promise.race([asked, new Promise((resolve) => (waited = setTimeout(resolve, RELEASE_WAIT_MS)))]);
        clearTimeout(waited);
        // An answer that comes after the stream was closed still corrects the ledger.
        asked.then((said) => (said === true ? ledger?.cancel(executionId) : undefined)).catch(ledgerError);
      }
      finish(outcome);
    };
    shown.abandon = () => {
      ended = true;
      clearTimeout(idleTimer);
      clearTimeout(totalTimer);
      upstreamReq?.destroy();
    };
    active.add(shown);

    const record = async (outcome) => {
      if (!ledger || run.executionId === undefined) return;
      await run.started;
      if (outcome === "done") await ledger.complete(run.executionId, run.content);
      else if (outcome === "error") await ledger.fail(run.executionId, run.message);
      else if (outcome === "cancelled") await ledger.cancel(run.executionId);
      else await ledger.lose(run.executionId, outcome);
    };
    const finish = (outcome) => {
      if (ended) return;
      ended = true;
      active.delete(shown);
      endings.push({ n: ++endCount, workId });
      if (endings.length > ENDINGS_KEPT) endings.shift();
      if (workId) runs?.ended(workId);
      clearTimeout(idleTimer);
      clearTimeout(totalTimer);
      if (upstreamReq) upstreamReq.destroy();
      if (!res.writableEnded && !res.destroyed) res.end();
      record(outcome)
        .catch(ledgerError)
        .then(() => events.emit("run:end", { outcome, executionId: run.executionId, sessionId: run.sessionId, ...(reason ? { reason } : {}) }));
    };
    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => expire("idle"), idleMs);
    };
    totalTimer = setTimeout(() => expire("cap"), totalMs);
    armIdle();

    const path = streamRoute === "same-path" ? "/api/v1/projects/" + encodeURIComponent(projectId) + "/workspaces/" + encodeURIComponent(workspaceId) + "/invokeStream" : "/invoke/stream";
    const headers = { "Content-Type": req.headers["content-type"] || "application/json", Accept: "text/event-stream", "Content-Length": Buffer.byteLength(body) };
    if (req.headers["x-session-id"]) headers["X-Session-ID"] = req.headers["x-session-id"];

    upstreamReq = http.request({ hostname: base.hostname, port: base.port, path, method: "POST", headers, agent: false }, (up) => {
      const status = up.statusCode;
      run.sessionId = up.headers["x-session-id"];
      if (status < 200 || status > 299) {
        const chunks = [];
        let kept = 0;
        up.on("data", (chunk) => {
          if (kept < MAX_BODY_BYTES) chunks.push(chunk);
          kept += chunk.length;
        });
        up.on("end", () => {
          if (!res.destroyed) {
            res.writeHead(status, { "Content-Type": up.headers["content-type"] || "application/json" });
            res.end(Buffer.concat(chunks));
          }
          finish("rejected");
        });
        up.on("error", () => finish("rejected"));
        return;
      }
      const outHeaders = { "Content-Type": up.headers["content-type"] || "text/event-stream", "Cache-Control": "no-cache" };
      if (run.sessionId) outHeaders["X-Session-ID"] = run.sessionId;
      res.writeHead(status, outHeaders);
      let refused = false;
      const readFrames = framesOf((frame) => {
        const id = idOf(frame);
        if (id && !run.executionId) {
          run.executionId = id;
          if (workId) runs?.started(workId, id);
          if (ledger) run.started = ledger.start(id, run.sessionId).catch(ledgerError);
          if (shown.stopping) cancelNow();
        }
        const step = stepOf(frame);
        if (step) shown.step = { text: step, at: new Date() };
        if (frame.chunk_type === "done") {
          run.done = true;
          run.content = frame.content;
        }
        if (frame.chunk_type === "error" || (typeof frame.error === "string" && frame.error !== "")) {
          run.failed = true;
          run.message = frame.error || frame.content;
        }
      }, () => {
        refused = true;
        // A run that has its done frame is complete: what follows is not its answer.
        if (!run.done) expire("frame_too_large");
      });
      up.setEncoding("utf8");
      // Chunks and the end of the stream go through one chain, so the ledger row exists before the child sees the id
      // and the run is not finished before its last chunk is written.
      let chain = Promise.resolve();
      const later = (step) => (chain = chain.then(step));
      up.on("data", (text) => {
        // Any bytes from the upstream, a comment or a frame that is not JSON included, show the stream is alive.
        armIdle();
        later(async () => {
          if (ended) return;
          readFrames(text);
          await run.started;
          // Nothing of a frame that was refused is handed on, not even while the run waits for the cancel's answer.
          if (!ended && !refused && !clientGone && !res.destroyed) res.write(text);
        });
      });
      // A cancel ends the stream, so an ending without a result waits for what the cancel says.
      const over = async (outcome) => {
        if (!run.done && cancelling && (await cancelling) === true) return finish("cancelled");
        finish(outcome);
      };
      up.on("end", () => later(() => over(run.done ? "done" : run.failed ? "error" : "unterminated")));
      up.on("aborted", () => over("upstream_error"));
      up.on("error", () => over("upstream_error"));
    });
    upstreamReq.on("error", () => {
      if (ended) return;
      const beforeAnswer = !res.headersSent;
      if (beforeAnswer && !res.destroyed) answer(res, 502, { detail: "the local playground is not reachable" });
      finish(beforeAnswer ? "upstream_unreachable" : "upstream_error");
    });
    upstreamReq.end(body);
  }

  // The platform's cancel route (deploy/invoke-agent.md), which a Function calls when a deadline closes a turn.
  async function cancelAsked(executionId) {
    const run = [...active].find((entry) => entry.executionId() === executionId);
    if (run) return (await run.stop("released")) && !active.has(run);
    const said = await cancel(executionId);
    if (said === true) await ledger?.cancel(executionId).catch(ledgerError);
    return said === true;
  }

  function answer(res, status, body) {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  }
  const decoded = (text) => {
    try {
      return decodeURIComponent(text);
    } catch {
      return undefined;
    }
  };

  const serve = (req, res) => {
    // A web page can reach a loopback port. Through DNS rebinding it sends its own name as Host; without it, the browser
    // still marks the request with Origin or Sec-Fetch-Site. The child, on Node 10, sends neither and addresses 127.0.0.1.
    const ownHosts = [HOST + ":" + server.address().port, "localhost:" + server.address().port];
    const fromBrowser = req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined;
    if (fromBrowser || !ownHosts.includes(String(req.headers.host).toLowerCase())) {
      req.resume();
      answer(res, 403, { detail: "not served" });
      return;
    }
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    });
    req.on("end", () => {
      if (size > MAX_BODY_BYTES) return answer(res, 413, { detail: "request body over 1 MB" });
      const body = Buffer.concat(chunks).toString("utf8");
      const path = (req.url || "").split("?")[0];
      if (req.method === "POST" && path === TOKEN_PATH) return answer(res, 200, { access_token: "local-stub", token_type: "Bearer", expires_in: 3600 });
      const read = EXECUTION_PATH.exec(path);
      if (req.method === "GET" && read) {
        const executionId = decoded(read[1]);
        if (executionId === undefined) return answer(res, 400, { success: false, detail: "malformed execution id" });
        const lookup = ledger ? ledger.read(executionId) : Promise.resolve(null);
        lookup.then(
          (found) => {
            if (!found) events.emit("read:miss", { executionId });
            answer(res, found ? 200 : 404, found || { success: false, detail: "execution not found" });
          },
          () => answer(res, 500, { success: false, detail: "ledger read failed" })
        );
        return;
      }
      const cancelled = CANCEL_PATH.exec(path);
      if (req.method === "POST" && cancelled) {
        const executionId = decoded(cancelled[1]);
        if (executionId === undefined) return answer(res, 400, { detail: "malformed execution id" });
        cancelAsked(executionId).then(
          (done) => answer(res, 200, { execution_id: executionId, cancelled: done, status: done ? "cancelled" : "unknown" }),
          () => answer(res, 500, { detail: "the run could not be cancelled" })
        );
        return;
      }
      const invoke = STREAM_PATH.exec(path);
      if (req.method === "POST" && invoke) {
        const workspaceId = decoded(invoke[2]);
        if (workspaceId === undefined) return answer(res, 400, { detail: "malformed workspace id" });
        stream(req, res, body, workspaceId);
        return;
      }
      answer(res, 404, { detail: "not found" });
    });
  };

  // The port first: another runner's records are never read or marked.
  const server = claim ?? (await claimRunner(port));

  if (ledger) for (const lost of await ledger.recoverOrphans()) onLost(lost);
  // The runs a restart left behind: their answers are lost, so nothing of theirs may still run or be approved.
  for (const { workId, executionId } of runs?.open() ?? []) {
    await markStopped(workId, "released");
    let answered = !executionId;
    if (executionId && (await cancel(executionId, () => (answered = true))) === true) await ledger?.cancel(executionId).catch(ledgerError);
    // With no answer at all from the playground the run stays on record, for the next start to ask again.
    if (answered) runs.ended(workId);
  }

  server.removeAllListeners("request");
  server.on("request", serve);

  return {
    port: server.address().port,
    address: server.address().address,
    events,
    // The agent runs in progress, for the chat page.
    running: () => [...active].map(({ startedAt, step, stopping, scheduled }) => ({ startedAt, step, stopping, ...(scheduled ? { scheduled } : {}) })),
    // The work id of a run in progress that a chat message started, by the execution id the agent names.
    ownerWork(executionId) {
      const run = [...active].find((entry) => entry.chat && !entry.stopping && entry.executionId() === executionId);
      return run?.workId ?? null;
    },
    runMark: () => endCount,
    // The work ids of every run in progress or ended after the mark; undefined for a run that names no work, and for
    // endings no longer kept.
    runsSince: (mark) => [...[...active].map((run) => run.workId), ...endings.filter((end) => end.n > mark).map((end) => end.workId), ...(endCount - mark > endings.length ? [undefined] : [])],
    // The owner's Stop: every run the owner started is cancelled. Scheduled checks keep running.
    async stop() {
      const own = [...active].filter((run) => !run.scheduled);
      const asked = await Promise.all(own.map((run) => run.stop()));
      return { runs: own.length, failed: asked.filter((ok) => !ok).length };
    },
    close: () =>
      new Promise((resolve) => {
        // Closing the runner ends no run: the next start finds them in its records.
        for (const run of active) run.abandon();
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}
