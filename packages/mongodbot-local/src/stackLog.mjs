import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { maskAddressPasswords } from "./addressMask.mjs";
import { listContainers } from "./stack.mjs";

// A start that fails leaves its containers, and the next start (the unit's retry, the health check's replace, the weekly
// update's rollback) makes the app container again, which takes its log with it. So whatever starts the stack
// first keeps the tail of the log of every container that failed, here, in the runner's directory: a file only the owner's
// account reads, and nothing the agent can read. Its path is what the notices name.
export const START_LOG = "stack-failed-start.log";
const TAIL_LINES = 200;
const MAX_CHARS = 64 * 1024;
// What docker stop leaves by the book: the container's process ended on SIGTERM (143) or was killed after the grace time
// (137), or ended on its own with 0. An out-of-memory kill is told apart by its own flag.
const STOPPED_BY_US = [0, 137, 143];
// Some images end with a code of their own at docker stop: the database container (the Atlas local image) gave 2,
// and the same code is a Go panic that a start the data folder refuses ends with, within seconds. A code cannot tell
// the two apart, so the runner remembers the stops it issues itself, in the runner's directory, which only the owner's
// account reads: the id of each container stopStack (stackCopy.mjs) stopped and the StartedAt it had then, which is the time
// of the run that was stopped. Docker Compose starts a container whose configuration did not change again under the same id,
// with a new StartedAt, so a container is "stopped by us" only while its StartedAt is still the recorded
// one; a later run that fails is a failure. A container in the record that ended without an out-of-memory kill was stopped
// by us, whatever code it ended with.
export const STOPS_FILE = "stack-stops.json";
const MAX_STOPS = 64;

// The run of a container that has been started: Docker's zero time, and no time at all, tie a stop to nothing.
const isRun = (startedAt) => typeof startedAt === "string" && startedAt !== "" && !startedAt.startsWith("0001-");

// id -> StartedAt. A record without a run for an id (the file earlier versions wrote held ids alone) says nothing.
const stopsRecorded = (runnerDir) => {
  try {
    const { ids, started } = JSON.parse(readFileSync(path.join(runnerDir, STOPS_FILE), "utf8"));
    const runs = new Map();
    if (Array.isArray(ids) && started && typeof started === "object") for (const id of ids) if (typeof id === "string" && isRun(started[id])) runs.set(id, started[id]);
    return runs;
  } catch {
    return new Map();
  }
};

const writeStops = (runnerDir, runs) => {
  mkdirSync(runnerDir, { recursive: true, mode: 0o700 });
  const file = path.join(runnerDir, STOPS_FILE);
  const ids = [...runs.keys()].slice(-MAX_STOPS);
  writeFileSync(file + ".tmp", JSON.stringify({ ids, started: Object.fromEntries(ids.map((id) => [id, runs.get(id)])) }) + "\n", { mode: 0o600 });
  renameSync(file + ".tmp", file);
};

// Adds the stopped runs of these containers ({ id, startedAt }) to what earlier stops recorded and keeps the newest MAX_STOPS.
// It never throws: a stop must not fail because its record could not be written, and a container missing from the record
// only costs one log of routine lines.
export function recordStops(runnerDir, containers) {
  try {
    const runs = stopsRecorded(runnerDir);
    for (const { id, startedAt } of containers) {
      if (!isRun(startedAt)) continue;
      runs.delete(id);
      runs.set(id, startedAt);
    }
    writeStops(runnerDir, runs);
  } catch {}
}

// Takes back the record of runs whose stop was not carried out (docker stop failed): they are still running, and a failure of
// one of them must keep its log. Only an entry with that same run is removed. It never throws.
export function forgetStops(runnerDir, containers) {
  try {
    const runs = stopsRecorded(runnerDir);
    for (const { id, startedAt } of containers) if (runs.get(id) === startedAt) runs.delete(id);
    writeStops(runnerDir, runs);
  } catch {}
}

const isFailed = (container, stopped) =>
  container.oomKilled === true || container.state === "dead" || container.state === "restarting" || (container.state === "running" && container.health === "unhealthy") || (container.state === "exited" && Number.isInteger(container.exitCode) && !STOPPED_BY_US.includes(container.exitCode) && !(isRun(container.startedAt) && stopped.get(container.id) === container.startedAt));

// The text after the secret word is bounded: with no bound, a line that holds the word many times and no colon after it
// takes time that grows with the cube of its length, and the container's output is the agent's to write. The name before
// the word needs no match at all: the replacement keeps what the match starts with, so it stays as written.
const SECRET_NAME = String.raw`(?:pass(?:word|wd)?|secret|token|api[-_]?key|private[-_]?key|credential|authorization|cookie|signature)[\w.-]{0,64}`;
// After the name: a quote (escaped with up to 16 backslashes, when the line is JSON inside a JSON string, itself inside one,
// and so on), then ":", "=" or Ruby's "=>", or a tab, which a table of values uses (a single space is not one: it is a flag
// with a space, which is not masked). The bound on the backslashes keeps the cost of a long run of them linear. The tab is
// looked for ahead and not matched with the blanks before it: a rule that takes the blanks, then a tab, then the whitespace
// after it gives each back in turn when no value follows, and a secret word and 64,000 tabs took 6 seconds.
const SEPARATOR = String.raw`(?:\\{0,16}["'])?(?:\s*(?:=>|[:=])|(?=[ \t]*\t))\s*`;
// The value is one quoted string (a quote inside it escaped with a backslash, or the whole value escaped as JSON inside a
// string, once or up to 16 times), an authorization scheme and its one credential, or the words up to a comma, a semicolon,
// an ampersand, a brace or a quote. A word that is itself a name ("user=", "host:") starts the next pair and ends the value.
const VALUE = String.raw`(?:\\{1,16}"[^"\\\n]*\\{1,16}"|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|(?:Bearer|Basic)[ \t]+[^\s,;&}"']+|[^\s,;&}"']+(?:[ \t]+(?![\w.-]+[ \t]*[:=])[^\s,;&}"']+)*)`;
const NAMED_VALUE = new RegExp("(" + SECRET_NAME + SEPARATOR + ")" + VALUE, "gi");
// A cookie header holds a pair after each semicolon, and any of them may be the session.
const COOKIE = /\b((?:Set-)?Cookie[ \t]*:[ \t]*)[^\n]+/gi;
// A name and its separator that end a line: the value is on the next one.
const NAME_AT_LINE_END = new RegExp(SECRET_NAME + SEPARATOR + "$", "i");
// An address as JSON that escapes its slashes writes it (mongodb:\/\/user:password@host, as PHP's json_encode does), and as
// a URL-encoded text carries it (mongodb%3A%2F%2Fuser%3Apassword%40host). The password ends at the next "/" or "@", or at
// an encoded "@" or "/", as in addressMask.mjs, so no match reads into the next one and the cost stays linear. The user name
// ends at an encoded ":", "@" or "/" and may hold any other "%" form (user%40example.com is written user%2540example.com
// here, and the manual requires a reserved character in a user name to be percent-encoded), and may be empty
// (redis://:password@host) in all three spellings; addressMaskParity.test.mjs holds the two rules here to the
// plain one of addressMask.mjs (and that one to the agent package's copy) on the same addresses.
const ESCAPED_ADDRESS = /(:\\\/\\\/[^\s/:@]*:)([^\s@/]+)(@)/g;
const ENCODED_ADDRESS = /(%3A%2F%2F(?:[^\s%/:@]|%(?!3A|40|2F))*%3A)((?:[^\s%/@]|%(?!40|2F))+)(%40)/gi;
const BEARER = /\bBearer\s+[\w.~+/=-]{8,}/gi;
// A JWT is found only where its first part starts a run of name characters: a rule that may start at every "eyJ" of a run
// reads the run again from each, and its parts need no bound for that. Its other shapes are bounded the same way as the
// names above.
const TOKEN_SHAPES = /(?<![\w-])eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}|\b(?:sk-[\w-]{16,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|xox[abprs]-[\w-]{10,}|AIza[\w-]{30,}|mdb_sa_(?:sk|id)_[\w-]+|ae_sa_sk_[\w-]+|(?:pa|al)-[\w-]{30,}|\d{6,12}:[\w-]{30,})/g;
// Terminal escapes and direction overrides: the owner reads this file with a terminal, and the container wrote the text.
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/g;
// Every regular expression of the mask, by name: the timed sweep of regexSweep.test.mjs runs each one alone.
export const MASK_REGEXES = { NAMED_VALUE, COOKIE, NAME_AT_LINE_END, ESCAPED_ADDRESS, ENCODED_ADDRESS, BEARER, TOKEN_SHAPES, CONTROLS };

// What shows a secret by its shape: not everything a log can hold. The file stays in the runner's directory for that reason.
// The shapes this project's own secrets have are the Atlas service account (mdb_sa_), the Agent Engine invoker (ae_sa_sk_),
// a Voyage key (pa-, or al- when it was made in Atlas) and a Telegram bot token (digits, a colon, 30 or more characters).
export function maskLog(text) {
  return maskAddressPasswords(String(text))
    .replace(ESCAPED_ADDRESS, "$1***$3")
    .replace(ENCODED_ADDRESS, "$1***$3")
    .replace(COOKIE, "$1***")
    .replace(BEARER, "Bearer ***")
    .replace(NAMED_VALUE, "$1***")
    .replace(TOKEN_SHAPES, "***")
    .replace(CONTROLS, "?");
}

// Standard output first and standard error after it: docker keeps the two streams apart.
export async function dockerLogs(command, args, options = {}) {
  const { stdout, stderr } = await promisify(execFile)(command, args, { encoding: "utf8", timeout: 30000, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024, ...options });
  return stdout + stderr;
}

// The last MAX_CHARS of the text, in whole lines, so that no secret is cut in two before the mask sees it. A line that is
// longer than that is replaced by a note of its length: its start is not in any part that could be kept. When a line that
// is left out or replaced ends with a secret's name, the line after it holds the value and is hidden, because the mask
// would no longer see the name.
export function lastLines(text, max = MAX_CHARS) {
  if (text.length <= max) return text;
  const lines = text.split("\n");
  const kept = [];
  let size = 0;
  let index = lines.length;
  // The blanks after the name are not read, whatever their number, except for the tab that can be its separator.
  const namesValue = (line) => {
    const name = line.trimEnd();
    return NAME_AT_LINE_END.test((line.indexOf("\t", name.length) >= 0 ? name + "\t" : name).slice(-200));
  };
  while (index > 0) {
    const line = lines[index - 1];
    const shown = line.length > max ? "[a line of " + line.length + " characters left out]" : line;
    if (size + shown.length + 1 > max) break;
    if (shown !== line && namesValue(line) && kept.length > 0) kept[kept.length - 1] = "***";
    kept.push(shown);
    size += shown.length + 1;
    index -= 1;
  }
  if (index > 0 && kept.length > 0 && namesValue(lines[index - 1])) kept[kept.length - 1] = "***";
  const before = lines.slice(0, index).reduce((sum, line) => sum + line.length + 1, 0);
  return (index > 0 ? "[" + before + " characters of earlier lines left out]\n" : "") + kept.reverse().join("\n");
}

const header = (container) => "== " + container.name + " (" + container.service + "): " + container.state + (Number.isInteger(container.exitCode) ? ", exit " + container.exitCode : "") + (container.oomKilled ? ", killed for lack of memory" : "") + (container.health ? ", health " + container.health : "") + " ==\n";

// Writes the log file and returns its path, or null when no container failed. It never throws: a log that cannot be kept
// must not change what the start does or says.
export async function keepFailedStartLog({ paths, runnerDir, run, now = () => new Date(), log = () => {} }) {
  try {
    const stopped = stopsRecorded(runnerDir);
    const failed = (await listContainers({ project: paths.project, run })).filter((container) => isFailed(container, stopped)).sort((a, b) => Number(b.service === "app") - Number(a.service === "app"));
    if (failed.length === 0) return null;
    let text = "Kept at " + now().toISOString() + ", before the next start made the containers again. The last " + TAIL_LINES + " lines of each failed container, secrets masked by their shape.\n";
    for (const container of failed) {
      let lines;
      try {
        lines = String(await (run ?? dockerLogs)("docker", ["logs", "--tail", String(TAIL_LINES), container.name], { timeout: 30000 }));
      } catch (error) {
        lines = "the container log could not be read: " + String(error.message).split("\n")[0];
      }
      text += "\n" + header(container) + maskLog(lastLines(lines)) + "\n";
    }
    mkdirSync(runnerDir, { recursive: true, mode: 0o700 });
    const file = path.join(runnerDir, START_LOG);
    writeFileSync(file + ".tmp", text, { mode: 0o600 });
    renameSync(file + ".tmp", file);
    return file;
  } catch (error) {
    log("could not keep the log of the failed start: " + String(error.message).split("\n")[0]);
    return null;
  }
}
