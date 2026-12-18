import { fork } from "node:child_process";
import path from "node:path";

import { decode, encode } from "./codec.mjs";
import { ERROR_CUT, redactor } from "./logger.mjs";
import { createProxy } from "./proxy.mjs";
import { FUNCTION_TIMEOUT_MS } from "./schedule.mjs";

const CHILD = path.join(import.meta.dirname, "child/main.cjs");

// A child writes to stderr as much as it likes, so only the end is held: a string that grows with every piece would end the run
// with a RangeError beyond 2^29 - 24 characters (V8) and costs memory long before. Once the text held passes twice `keep`, all but
// the last `keep` characters go, so a piece costs no more than its own length on average.
//
// The notice of an exit shows at most `room` characters, which the log keeps whole (see ERROR_CUT). Text that fits is shown as it
// is. A longer text shows the start of what the child said (only when nothing was dropped: the start of what is held then is the
// middle of a line, and may be the end of a secret that the cut split), the last line that names an error or a fatal, and the end.
// A child that ran out of memory or threw says why in that line, and its last words are at the end. The text is redacted whole before
// any of it is cut, because a cut inside a secret leaves a piece that no search for the secret finds.
export const STDERR_KEEP = 16 * 1024;
const HEAD_SHOWN = 80;
const FATAL_SHOWN = 120;
const GAP = " ... ";
// A line that opens with FATAL, or names an Error as V8 and Node do (RangeError: ..., Uncaught Error ...). Anchored, and read on at
// most the first 200 characters of a line, so a line of any length costs a fixed amount.
const FATAL_LINE = /^(?:FATAL\b|(?:Uncaught\s+)?[A-Za-z]*Error\b)/;

const WHITESPACE = /\s+/g;
// Every regular expression of this file, by name: the timed sweep of regexSweep.test.mjs runs each one alone.
export const RUNNER_REGEXES = { FATAL_LINE, WHITESPACE };

const flat = (text) => text.replace(WHITESPACE, " ").trim();

function fatalLine(text, skipFirst) {
  const lines = text.split("\n");
  for (let at = lines.length - 1; at >= (skipFirst ? 1 : 0); at--) {
    const line = lines[at].trimStart().slice(0, 200);
    if (FATAL_LINE.test(line)) return flat(line).slice(0, FATAL_SHOWN);
  }
  return "";
}

// What the notice shows of `text` (already redacted) when `dropped` characters went before it: at most `room` characters.
export function noticeOf(dropped, room, text) {
  const note = dropped === 0 ? "" : "[" + dropped + " characters of earlier output left out] ";
  const all = flat(text);
  if (dropped === 0 && all.length <= room) return all;
  const head = dropped === 0 ? all.slice(0, HEAD_SHOWN) + GAP : "";
  const fatal = fatalLine(text, dropped > 0);
  const space = Math.max(room - note.length - head.length, 0);
  const last = (width) => all.slice(Math.max(all.length - width, 0));
  let end = last(space);
  let middle = "";
  if (fatal && !end.includes(fatal) && !head.includes(fatal)) {
    middle = fatal + GAP;
    end = last(Math.max(space - middle.length, 0));
  }
  return (note + head + middle + end).slice(0, room);
}

export function stderrTail(keep = STDERR_KEEP, redact = (text) => text) {
  let held = "";
  let dropped = 0;
  return {
    add(text) {
      held += text;
      if (held.length > 2 * keep) {
        dropped += held.length - keep;
        held = held.slice(-keep);
      }
    },
    size: () => held.length,
    said: (room = 300) => noticeOf(dropped, room, redact(held)),
  };
}

// Runs one Function file in a Node 10 child. Resolves { ok: true, value } or { ok: false, error: { message, code? } }.
// `observe` is shown each database call the Function made, with its answer, before the Function sees it.
export function runFunction({ file, args = [], values = {}, runner, onKeep, records = {}, nodeModules, hosts = {}, client, allowedDatabases, node10, timeoutMs = FUNCTION_TIMEOUT_MS, observe }) {
  const handle = createProxy({ client, allowedDatabases });
  return new Promise((resolve) => {
    const child = fork(CHILD, [], { execPath: node10, execArgv: [], serialization: "json", env: {}, stdio: ["ignore", "ignore", "pipe", "ipc"] });
    const stderr = stderrTail(STDERR_KEEP, redactor([...Object.values(values), runner?.stampKey]));
    let settled = false;
    child.stderr.setEncoding("utf8").on("data", (chunk) => stderr.add(chunk));
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(limit);
      child.kill("SIGKILL");
      resolve({ ...outcome, pid: child.pid });
    };
    const limit = setTimeout(() => settle({ ok: false, killed: true, error: { message: "killed: ran past " + timeoutMs + " ms" } }), timeoutMs);
    child.on("message", async (message) => {
      if (message.t === "op" || message.t === "keep" || message.t === "record") {
        let reply;
        try {
          const value =
            message.t === "op" ? await handle(message) : message.t === "keep" ? ((await onKeep(message.mark)) ?? null) : encode((await records[message.name](...message.args)) ?? null);
          if (message.t === "op") observe?.(message, value);
          reply = { t: "reply", id: message.id, ok: true, value };
        } catch (err) {
          reply = { t: "reply", id: message.id, ok: false, error: { message: String(err.message), code: err.code } };
        }
        if (child.connected) child.send(reply);
      } else if (message.t === "done") {
        settle({ ok: true, value: decode(message.value) });
      } else if (message.t === "fail") {
        settle({ ok: false, error: { message: message.message, code: message.code } });
      }
    });
    child.on("exit", (code, signal) => {
      const lead = "child_exited: " + (signal ?? code) + " ";
      settle({ ok: false, error: { message: lead + stderr.said(ERROR_CUT - lead.length) } });
    });
    child.send({ t: "run", job: { file, args: encode(args), values, runner: runner && { ...runner, records: Object.keys(records) }, nodeModules, hosts } });
  });
}
