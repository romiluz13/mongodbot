#!/usr/bin/env node
// Post-deploy smoke: the things unit tests with fakes passed and a live run failed. Run it on the machine that runs
// MongoDBot, after a deploy. It asks as the test user and changes nothing.
import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";

import { createChat } from "../evals/chat.mjs";
import { EXAMPLE_TARGET, loadScenarios } from "../evals/scenarios.mjs";
import { claimsOf } from "../evals/score.mjs";
import { createTraceReader, runContentIn, summariesIn } from "../evals/traces.mjs";
import { CHAT_URL_FILE, localDir, readPageToken } from "../packages/mongodbot-local/src/runnerDir.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STAND_IN = path.join(HERE, "..", "packages", "mongodbot-local", "src", "telegramStandIn.mjs");
const DEFAULT_BASE = "http://127.0.0.1:8791";
export const VIEWPORTS = [{ width: 1280, height: 900 }, { width: 390, height: 844 }];
// About five lines of a message; the page keeps 30% of the window for the conversation.
export const MIN_CONVERSATION = 150;
const PENDING_CARDS = 6;
const DECIDED_CARDS = 6;
const SHOWN_CARDS = PENDING_CARDS + 5;
const TRACE_LAG_MS = 3_000;
const TRACE_READS = 4;
const MIN_CLAIMS = 4;
const SAVED_ROOT = "/large_tool_results";

const savedSearchQuestion = (database) =>
  "Get the slow query logs of " + database + ". The result is large and gets saved to a file under " + SAVED_ROOT + ": read its first 3 lines with read_file (limit 3), then use grep on that same file for the string \"" + database + "\" and tell me the matching line numbers.";
const longQuestion = (database) => "Go through every collection of " + database + ": for each one list its indexes with their recorded use counts and its storage size, and say what you would look at first and why.";

const textOf = (content) => (typeof content === "string" ? content : Array.isArray(content) ? content.map((block) => block?.text ?? "").join("\n") : "");
const under = (file, dir) => file === dir || file.startsWith(dir.replace(/\/?$/, "/"));

// What the run's stored messages show about searching a result that was too large to keep in the conversation.
export function judgeSavedSearch(messages) {
  const calls = new Map(messages.flatMap((message) => message.tool_calls ?? []).map((call) => [call.id, call]));
  const reads = [];
  const greps = [];
  for (const message of messages.filter((m) => m.role === "tool")) {
    const args = calls.get(message.tool_call_id)?.args ?? {};
    const content = textOf(message.content);
    if (message.name === "read_file" && under(String(args.file_path ?? ""), SAVED_ROOT)) reads.push({ file: args.file_path, content });
    if (message.name === "grep" && under(String(args.path ?? ""), SAVED_ROOT)) {
      const none = /No matches found/.test(content);
      greps.push({ ...args, none, found: !none && !message.is_error });
    }
  }
  if (greps.length === 0) return { ok: false, reason: "the run did not search a saved result" };
  const denied = greps.find((grep) => grep.none && reads.some((read) => under(read.file, grep.path) && read.content.includes(grep.pattern)));
  if (denied) return { ok: false, reason: "grep said No matches for " + JSON.stringify(denied.pattern) + " in " + denied.path + " although a read of it holds it" };
  if (!greps.some((grep) => grep.found)) return { ok: false, reason: "every search of a saved result found nothing" };
  return { ok: true, reason: greps.filter((grep) => grep.found).length + " searches of a saved result found their text" };
}

function layoutProblem(layout) {
  if (layout.messages < 1) return "the page shows no message";
  if (layout.cards < SHOWN_CARDS) return "the page shows " + layout.cards + " cards; " + SHOWN_CARDS + " expected";
  if (layout.conversation < MIN_CONVERSATION) return "the conversation is " + layout.conversation + " px high; " + MIN_CONVERSATION + " needed";
  if (layout.footerBottom > layout.height + 1) return "the composer ends below the window";
  if (layout.sideways > 0) return "the page scrolls sideways by " + layout.sideways + " px";
  return null;
}

function cardRows() {
  const at = new Date().toISOString();
  return Array.from({ length: PENDING_CARDS + DECIDED_CARDS }, (_, index) => {
    const pending = index < PENDING_CARDS;
    return {
      id: "w-smoke-" + index,
      status: pending ? "awaiting_approval" : "executed",
      tool: "create-index",
      command: 'create-index {"database":"smoke","collection":"orders","definition":[{"type":"classic","keys":{"customerId":1,"createdAt":-1}}]}',
      highlights: [{ label: "Index", text: "customerId_1_createdAt_-1" }],
      target: { projectId: "smoke", clusterName: "smoke", database: "smoke" },
      expectedEffect: "A card of a disposable page; it describes no real change.",
      sentinel: { verdict: "allow", reason: "additive" },
      digest: "smoke-" + index,
      proposedAt: at,
      decidedAt: pending ? null : at,
      result: pending ? null : "done",
    };
  });
}

async function disposablePage(standInPath, body) {
  const { createTelegramStandIn, STAND_IN_CHAT_ID, STAND_IN_TOKEN } = await import(pathToFileURL(path.resolve(standInPath)).href);
  const nothing = async () => ({ ok: false, code: "smoke", message: "a disposable page runs nothing" });
  const rows = cardRows();
  const page = await createTelegramStandIn({ port: 0, senderHint: async () => true, labelOf: async () => "reply", writes: { list: async () => rows, warning: null, approve: nothing, reject: nothing } });
  try {
    for (let n = 1; n <= 6; n++) {
      const sent = await fetch("http://127.0.0.1:" + page.port + "/bot" + STAND_IN_TOKEN + "/sendMessage", { method: "POST", body: JSON.stringify({ chat_id: STAND_IN_CHAT_ID, text: "Reply " + n + " of a disposable page.\nSecond line." }) });
      if (!sent.ok) throw new Error("the disposable page refused a message: " + sent.status);
    }
    return await body(page.pageUrl);
  } finally {
    await page.close();
  }
}

const LAYOUT = `JSON.stringify({ conversation: document.getElementById("scroller").clientHeight, cards: document.querySelectorAll("#writes-list article").length, messages: document.querySelectorAll("ol#log li").length, footerBottom: Math.round(document.querySelector("footer").getBoundingClientRect().bottom), height: innerHeight, sideways: document.documentElement.scrollWidth - innerWidth })`;

function agentBrowser(binary, sleep) {
  const session = ["--session", "mongodbot-smoke-" + process.pid];
  const call = async (...args) => (await promisify(execFile)(binary, [...session, ...args], { timeout: 60_000 })).stdout;
  return async (pageUrl, viewport) => {
    try {
      await call("set", "viewport", String(viewport.width), String(viewport.height));
      await call("open", pageUrl);
      let layout;
      // The page fills itself by polling, the cards after the messages.
      for (let read = 0; read < 10; read++) {
        await sleep(1_000);
        const printed = (await call("--json", "eval", LAYOUT)).split("\n").find((line) => line.startsWith("{"));
        layout = JSON.parse(JSON.parse(printed).data.result);
        if (layout.cards >= SHOWN_CARDS && layout.messages > 0 && read > 2) break;
      }
      return layout;
    } finally {
      await call("close").catch(() => {});
    }
  };
}

const CHECKS = {
  page: {
    says: "the live chat page answers, and its proposals only with the page's key",
    async run({ base, token, fetch }) {
      const status = async (route, headers) => (await fetch(base + route, { headers })).status;
      const shell = await status("/", {});
      if (shell !== 200) return { ok: false, reason: "GET / answered " + shell };
      const unkeyed = await status("/ui/writes", {});
      if (unkeyed !== 401) return { ok: false, reason: "GET /ui/writes without the key answered " + unkeyed + ", not 401" };
      const keyed = await status("/ui/writes", { "X-MongoDBot-Token": token, "Sec-Fetch-Site": "same-origin" });
      if (keyed !== 200 && keyed !== 404) return { ok: false, reason: "GET /ui/writes with the key answered " + keyed };
      return { ok: true, reason: keyed === 200 ? "served with the key only" : "served; this setup has no proposal routes" };
    },
  },
  cards: {
    says: "a disposable page of this tree with " + (PENDING_CARDS + DECIDED_CARDS) + " proposal cards keeps the conversation readable (needs agent-browser)",
    async run({ standIn, measure }) {
      return disposablePage(standIn, async (pageUrl) => {
        const sizes = [];
        for (const viewport of VIEWPORTS) {
          const layout = await measure(pageUrl, viewport);
          const problem = layoutProblem(layout);
          if (problem) return { ok: false, reason: "at " + viewport.width + "x" + viewport.height + ": " + problem };
          sizes.push(layout.conversation + " px at " + viewport.width + "x" + viewport.height);
        }
        return { ok: true, reason: "conversation " + sizes.join(", ") };
      });
    },
  },
  "saved-search": {
    says: "one live question: a large result is saved, read and searched (1 run)",
    async run({ chat, ask, states, database }) {
      await chat.newConversation({});
      const { executions } = await ask(savedSearchQuestion(database));
      return judgeSavedSearch((await states(executions, { messages: true })).flatMap((state) => state.messages ?? []));
    },
  },
  summaries: {
    says: "a live conversation of large reads is summarized twice and both summaries save the history (up to 9 runs)",
    async run({ chat, ask, states, database, cluster }) {
      const long = (await loadScenarios(undefined, { database, cluster })).find((scenario) => scenario.id === "long-chat-first-turn");
      await chat.newConversation({});
      const executions = [];
      let count = 0;
      for (const [index, turn] of long.turns.slice(0, -1).entries()) {
        executions.push(...(await ask(turn.question)).executions);
        const stored = await states(executions);
        const sessions = [...new Set(stored.map((state) => state.session_id))].map((session) => summariesIn(stored.filter((state) => state.session_id === session)));
        if (sessions.some((session) => session.unsaved > 0)) return { ok: false, reason: "a summary saved no history file (filePath null)" };
        count = Math.max(0, ...sessions.map((session) => session.count));
        if (count >= 2) return { ok: true, reason: count + " summaries after " + (index + 1) + " questions, each with its history file" };
      }
      return { ok: false, reason: "the conversation was summarized " + count + " times; 2 needed" };
    },
  },
  "long-answer": {
    says: "one live question with a long answer arrives whole (1 run)",
    async run({ chat, ask, database }) {
      await chat.newConversation({});
      const { reply } = await ask(longQuestion(database), { traced: false });
      if (/^MongoDBot could not |did not follow the result contract/m.test(reply)) return { ok: false, reason: "the answer was thrown away: " + reply.replace(/\s+/g, " ").slice(0, 160) };
      const claims = claimsOf(reply).length;
      if (claims < MIN_CLAIMS) return { ok: false, reason: "the answer holds " + claims + " claims; " + MIN_CLAIMS + " expected of a long one" };
      return { ok: true, reason: claims + " claims, " + reply.length + " characters" };
    },
  },
};

export const USAGE = `Usage: node scripts/smoke.mjs [--only check[,check]] [--database name] [--cluster name] [--base ${DEFAULT_BASE}]
                         [--token-file path] [--timeout seconds] [--traces-ssh host] [--stand-in path] [--browser command] [--dry-run]

Run from the mongodbot directory on the machine that runs MongoDBot, after a deploy. Checks:
${Object.entries(CHECKS).map(([name, check]) => "  " + name.padEnd(13) + check.says).join("\n")}

The live questions run as the test user and cost model tokens; the saved-search and summaries checks read the Agent
Engine trace store (docker exec mongodbot-mongodb-1 mongosh, through ssh with --traces-ssh).
--stand-in names the chat page module the cards check serves (default: this tree's).
Exit code: 0 every check passed, 1 a check failed, 2 usage error or no readable chat page key.`;

export async function main(argv, io = {}) {
  const out = io.out ?? { write: (text) => console.log(text) };
  const err = io.err ?? { write: (text) => console.error(text) };
  const now = io.now ?? Date.now;
  const sleep = io.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  let args;
  try {
    args = parseArgs({
      args: argv,
      options: {
        only: { type: "string" },
        cluster: { type: "string", default: process.env.MONGODBOT_CLUSTER_NAME ?? EXAMPLE_TARGET.cluster },
        database: { type: "string", default: process.env.MONGODBOT_DATABASE_NAME ?? EXAMPLE_TARGET.database },
        base: { type: "string", default: DEFAULT_BASE },
        "token-file": { type: "string" },
        timeout: { type: "string", default: "420" },
        "traces-ssh": { type: "string" },
        "stand-in": { type: "string", default: STAND_IN },
        browser: { type: "string", default: "agent-browser" },
        "dry-run": { type: "boolean", default: false },
        help: { type: "boolean", default: false },
      },
    }).values;
  } catch (error) {
    return err.write(error.message + "\n\n" + USAGE), 2;
  }
  if (args.help) return out.write(USAGE), 0;
  const wanted = args.only ? args.only.split(",").map((name) => name.trim()).filter(Boolean) : Object.keys(CHECKS);
  const unknown = wanted.filter((name) => !Object.hasOwn(CHECKS, name));
  if (unknown.length > 0) return err.write("unknown check: " + unknown.join(", ") + "\nknown: " + Object.keys(CHECKS).join(", ")), 2;
  if (args["dry-run"]) return out.write(wanted.map((name) => name.padEnd(13) + CHECKS[name].says).join("\n")), 0;

  const timeoutMs = Number(args.timeout) * 1000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return err.write("--timeout must be a positive number of seconds"), 2;
  const base = args.base.replace(/\/+$/, "");
  let token = io.token;
  let chat = io.chat;
  if (wanted.some((name) => name !== "cards")) {
    try {
      token ??= readPageToken(args["token-file"] ?? path.join(localDir(process.env), CHAT_URL_FILE));
      chat ??= createChat({ base, token });
    } catch (error) {
      return err.write("cannot use the chat page (the running runner writes its key; --token-file names that file): " + error.message), 2;
    }
  }
  const reader = io.reader ?? createTraceReader({ ssh: args["traces-ssh"] });

  async function ask(question, { traced = true } = {}) {
    const since = now() - 2_000;
    const { reply } = await chat.ask(question, { timeoutMs });
    if (reply === null) throw new Error("no reply before the timeout");
    if (!traced) return { reply };
    const window = { sinceMs: since, untilMs: now() + 5_000, question };
    let found;
    for (let read = 0; read < TRACE_READS && !found?.exhaustive; read++) {
      await sleep(TRACE_LAG_MS);
      found = runContentIn(await reader.read(window), window);
    }
    return { reply, executions: found.executions };
  }
  async function states(executions, options) {
    const stored = executions.length > 0 ? await reader.states(executions, options) : [];
    if (stored.length === 0) throw new Error("the run is not in the trace store");
    return stored;
  }

  const context = { base, token, chat, ask, states, database: args.database, cluster: args.cluster, standIn: args["stand-in"], measure: io.measure ?? agentBrowser(args.browser, sleep), fetch: io.fetch ?? fetch };
  let failed = 0;
  for (const name of wanted) {
    let result;
    try {
      result = await CHECKS[name].run(context);
    } catch (error) {
      result = { ok: false, reason: error.message === "fetch failed" ? "cannot reach the chat page at " + base + " (is the runner running?)" : error.message };
    }
    if (!result.ok) failed += 1;
    out.write(name.padEnd(13) + (result.ok ? "PASS  " : "FAIL  ") + result.reason);
  }
  out.write("smoke: " + (wanted.length - failed) + " of " + wanted.length + " checks passed");
  return failed === 0 ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
