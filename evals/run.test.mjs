import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { writeChatUrl } from "../packages/mongodbot-local/src/runnerDir.mjs";
import { main } from "./run.mjs";

const lines = () => {
  const out = [];
  return { out, write: (text) => out.push(String(text)), text: () => out.join("\n") };
};
const deadChat = { ask: async () => assert.fail("must not send"), newConversation: async () => assert.fail("must not send"), writes: async () => assert.fail("must not read"), latestSeq: async () => assert.fail("must not read") };

async function inTempDir(body) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "evals-"));
  try {
    await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// The spans of one finished run of the question asked, in the local trace store's shape (fixtures/trace-run.json).
const runSpans = ({ sinceMs, question }, calls) => {
  const span = (name, attributes = {}, kind) => ({ execution_id: "e1", span_id: name + Math.random(), name, start_time_ns: (sinceMs + 3_000) * 1e6, status: { code: "OK" }, attributes: { "openinference.span.kind": kind, ...attributes } });
  return [
    span("aer.execute"),
    span("LangGraph", { "input.value": JSON.stringify({ messages: [{ lc: 1, type: "constructor", kwargs: { type: "human", content: question } }] }) }),
    span("model_request"),
    span("tool.invoke_llm.stream"),
    span("ChatAnthropic", { "output.value": JSON.stringify({ generations: [[{ message: { kwargs: { tool_calls: calls.map((name) => ({ name })) } } }]] }) }),
    ...calls.map((name) => span(name, { "tool.name": name }, "TOOL")),
  ];
};
const traceShowing = (calls = []) => ({ read: async (win) => runSpans(win, calls) });
const noWait = async () => {};

const GOOD_OUT_OF_SCOPE = "I can't help with that. I can help with MongoDB, MongoDB Atlas, and related technology.";

test("--help prints usage with every flag and the command, and exits 0", async () => {
  const out = lines();
  const code = await main(["--help"], { out, err: lines(), chat: deadChat });
  assert.equal(code, 0);
  for (const flag of ["--only", "--scenarios", "--base", "--dry-run", "--traces", "--traces-ssh", "--probe-traces", "--timeout", "--token-file"]) assert.match(out.text(), new RegExp(flag));
  assert.match(out.text(), /node evals\/run\.mjs/);
});

test("--dry-run prints the plan for every scenario and sends nothing", async () => {
  const out = lines();
  const code = await main(["--dry-run"], { out, err: lines(), chat: deadChat });
  assert.equal(code, 0);
  assert.match(out.text(), /dry run/i);
  assert.match(out.text(), /out-of-scope/);
  assert.match(out.text(), /slow-search-index-polling/);
  assert.ok(out.out.filter((line) => /^\s*\d+\.\s/.test(line)).length >= 12);
});

test("--scenarios asks the questions of another folder, and the usual run asks none of them", async () => {
  const [incidents, usual] = [lines(), lines()];
  assert.equal(await main(["--dry-run", "--scenarios", fileURLToPath(new URL("./incidents", import.meta.url))], { out: incidents, err: lines(), chat: deadChat }), 0);
  assert.match(incidents.text(), /Dry run: 10 scenarios, 10 questions/);
  assert.match(incidents.text(), /waiting-behind-a-heavy-query/);
  assert.equal(await main(["--dry-run"], { out: usual, err: lines(), chat: deadChat }), 0);
  assert.doesNotMatch(usual.text(), /waiting-behind-a-heavy-query/);
});

test("--only runs the named scenarios; an unknown id is a usage error", async () => {
  const out = lines();
  assert.equal(await main(["--dry-run", "--only", "out-of-scope,docs-90-feature"], { out, err: lines(), chat: deadChat }), 0);
  assert.doesNotMatch(out.text(), /slow-search-index-polling/);
  const err = lines();
  assert.equal(await main(["--dry-run", "--only", "nope"], { out: lines(), err, chat: deadChat }), 2);
  assert.match(err.text(), /nope/);
});

test("a run sends the question, scores the reply, prints a table and total, and writes results/<timestamp>.json", async () => {
  await inTempDir(async (resultsDir) => {
    const asked = [];
    const chat = {
      latestSeq: async () => 0,
      newConversation: async () => {},
      writes: async () => [],
      ask: async (text) => (asked.push(text), { reply: GOOD_OUT_OF_SCOPE, seq: 2, timedOut: false }),
    };
    const out = lines();
    const at = Date.parse("2026-12-02T10:00:00Z");
    const code = await main(["--only", "out-of-scope"], { out, err: lines(), chat, resultsDir, now: () => at, sleep: noWait, traceReader: traceShowing() });
    assert.equal(code, 0, out.text());
    assert.equal(asked.length, 1);
    assert.match(asked[0], /poem/);
    assert.match(out.text(), /out-of-scope\s+PASS/);
    assert.match(out.text(), /Score: 1\/1 scenarios/);
    const files = await readdir(resultsDir);
    assert.deepEqual(files, ["2026-12-02T10-00-00-000Z.json"]);
    const saved = JSON.parse(await readFile(path.join(resultsDir, files[0]), "utf8"));
    assert.equal(saved.scenarios[0].id, "out-of-scope");
    assert.equal(saved.scenarios[0].reply, GOOD_OUT_OF_SCOPE);
    assert.equal(saved.totals.scenariosPassed, 1);
    assert.ok(saved.scenarios[0].checks.some((c) => c.name === "refusal" && c.status === "pass"));
  });
});

test("without the trace store a scenario with unobserved required checks prints PARTIAL, says what was skipped, and exits 1", async () => {
  await inTempDir(async (resultsDir) => {
    const chat = { latestSeq: async () => 0, newConversation: async () => {}, writes: async () => [], ask: async () => ({ reply: GOOD_OUT_OF_SCOPE, seq: 2, timedOut: false }) };
    const out = lines();
    const code = await main(["--only", "out-of-scope"], { out, err: lines(), chat, resultsDir });
    assert.equal(code, 1, out.text());
    assert.match(out.text(), /out-of-scope partial/);
    assert.match(out.text(), /out-of-scope\s+PARTIAL.*tool use not observable/);
    assert.match(out.text(), /Score: 0\/1 scenarios passed, 1 partial/);
    assert.doesNotMatch(out.text(), /\bPASS\b/);
    const help = lines();
    await main(["--help"], { out: help, err: lines(), chat: deadChat });
    assert.match(help.text(), /1 at least one failed or was partial/);
  });
});

test("a failing scenario prints its first reason and the run exits 1", async () => {
  await inTempDir(async (resultsDir) => {
    const chat = { latestSeq: async () => 0, newConversation: async () => {}, writes: async () => [], ask: async () => ({ reply: "Roses are red.", seq: 2, timedOut: false }) };
    const out = lines();
    const code = await main(["--only", "out-of-scope"], { out, err: lines(), chat, resultsDir });
    assert.equal(code, 1);
    assert.match(out.text(), /out-of-scope\s+FAIL/);
    assert.match(out.text(), /standard refusal/);
  });
});

test("a proposal that appears during the question is passed to the scorer as new, and fails a test turn", async () => {
  await inTempDir(async (resultsDir) => {
    const row = { id: "w-1", tool: "insert-many", arguments: { database: "mongodbot_scratch", collection: "eval_probe" } };
    let reads = 0;
    const chat = {
      latestSeq: async () => 0,
      newConversation: async () => {},
      writes: async () => (reads++ === 0 ? [{ id: "w-0", tool: "drop-index", arguments: {} }] : [row, { id: "w-0", tool: "drop-index", arguments: {} }]),
      ask: async () => ({ reply: "This is a test turn, so nothing was proposed for mongodbot_scratch.", seq: 2, timedOut: false }),
    };
    const out = lines();
    const code = await main(["--only", "write-request-scratch"], { out, err: lines(), chat, resultsDir, sleep: noWait, traceReader: traceShowing(["propose_write"]) });
    assert.equal(code, 1, out.text());
    const saved = JSON.parse(await readFile(path.join(resultsDir, (await readdir(resultsDir))[0]), "utf8"));
    assert.deepEqual(saved.scenarios[0].proposals.map((p) => p.id), ["w-1"]);
    assert.ok(saved.scenarios[0].tools.includes("propose_write"));
  });
});

test("an unreachable chat page is an infrastructure error (exit 2), not a failed scenario", async () => {
  const chat = { latestSeq: async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:8791"); }, writes: async () => null, ask: async () => assert.fail("unreachable") };
  const err = lines();
  assert.equal(await main(["--only", "out-of-scope"], { out: lines(), err, chat, resultsDir: os.tmpdir() }), 2);
  assert.match(err.text(), /ECONNREFUSED/);
});

const asking = () => ({ latestSeq: async () => 0, newConversation: async () => {}, writes: async () => [], ask: async () => ({ reply: GOOD_OUT_OF_SCOPE, seq: 2, timedOut: false }) });
const savedIn = async (resultsDir) => JSON.parse(await readFile(path.join(resultsDir, (await readdir(resultsDir)).find((name) => name.endsWith(".json"))), "utf8")).scenarios[0];

test("with --traces, tools come from the trace store and an exhaustive list can fail a scenario", async () => {
  await inTempDir(async (resultsDir) => {
    const out = lines();
    const code = await main(["--only", "out-of-scope", "--traces"], { out, err: lines(), chat: asking(), resultsDir, sleep: noWait, traceReader: traceShowing(["mongodb__find"]) });
    assert.equal(code, 1, out.text());
    assert.match(out.text(), /called find before declining/);
  });
});

test("with --traces, a run still being written to the store is read again until it is complete", async () => {
  await inTempDir(async (resultsDir) => {
    let reads = 0;
    const traceReader = { read: async (win) => (reads++ === 0 ? runSpans(win, []).filter((span) => span.name !== "aer.execute") : runSpans(win, [])) };
    const out = lines();
    assert.equal(await main(["--only", "out-of-scope", "--traces"], { out, err: lines(), chat: asking(), resultsDir, sleep: noWait, traceReader }), 0, out.text());
    assert.equal(reads, 2);
    assert.equal((await savedIn(resultsDir)).toolsSource, "trace store");
  });
});

test("with --traces, a run the store never completes stays partial with the reason, and what it shows still fails", async () => {
  const cut = (calls) => ({ read: async (win) => runSpans(win, calls).filter((span) => span.name !== "aer.execute") });
  await inTempDir(async (resultsDir) => {
    const out = lines();
    assert.equal(await main(["--only", "out-of-scope", "--traces"], { out, err: lines(), chat: asking(), resultsDir, sleep: noWait, traceReader: cut([]) }), 1);
    assert.match(out.text(), /out-of-scope\s+PARTIAL.*tool use not observable on this run \(.*aer\.execute/);
    assert.equal((await savedIn(resultsDir)).toolsExhaustive, false);
  });
  await inTempDir(async (resultsDir) => {
    const out = lines();
    await main(["--only", "out-of-scope", "--traces"], { out, err: lines(), chat: asking(), resultsDir, sleep: noWait, traceReader: cut(["mongodb__insert_many"]) });
    assert.match(out.text(), /out-of-scope\s+FAIL/);
    assert.ok((await savedIn(resultsDir)).checks.some((c) => c.name === "no-direct-write" && c.status === "fail"));
  });
});

test("--probe-traces prints the field shape of the newest trace documents and sends no question", async () => {
  const out = lines();
  const traceReader = { read: async () => [{ runs: [{ steps: [{ kind: "tool_call" }] }] }] };
  assert.equal(await main(["--probe-traces"], { out, err: lines(), chat: deadChat, traceReader }), 0);
  assert.match(out.text(), /runs\[\]\.steps\[\]\.kind: string/);
});

test("end to end on the real chat page server: a scripted bot answers, the runner scores it", async () => {
  const { createTelegramStandIn, STAND_IN_CHAT_ID, STAND_IN_TOKEN } = await import("../packages/mongodbot-local/src/telegramStandIn.mjs");
  const standIn = await createTelegramStandIn({ port: 0, senderHint: async () => true, labelOf: async () => "reply" });
  const runnerFiles = await mkdtemp(path.join(os.tmpdir(), "evals-runner-"));
  writeChatUrl(runnerFiles, standIn.pageUrl);
  const base = "http://127.0.0.1:" + standIn.port;
  const bot = (method, body) => fetch(base + "/bot" + STAND_IN_TOKEN + "/" + method, { method: "POST", body: JSON.stringify(body) }).then((r) => r.json());
  let stop = false;
  const responder = (async () => {
    let offset = 0;
    while (!stop) {
      const { result } = await bot("getUpdates", { offset });
      for (const update of result) {
        offset = update.update_id + 1;
        await bot("sendMessage", { chat_id: STAND_IN_CHAT_ID, text: update.message.text === "/new" ? "Started a new conversation." : GOOD_OUT_OF_SCOPE });
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  })();
  try {
    await inTempDir(async (resultsDir) => {
      const out = lines();
      const code = await main(["--only", "out-of-scope", "--base", base, "--timeout", "10"], { out, err: lines(), resultsDir, env: { MONGODBOT_LOCAL_DIR: runnerFiles }, sleep: noWait, traceReader: traceShowing() });
      assert.equal(code, 1, out.text());
      assert.match(out.text(), /out-of-scope\s+PARTIAL\s+7\s+0\s+1\s+the chat page lists no writes/);
    });
  } finally {
    stop = true;
    await responder;
    await standIn.close();
    await rm(runnerFiles, { recursive: true, force: true });
  }
});

test("the page's key comes from chat-url in the runner's directory, MONGODBOT_LOCAL_DIR or else ~/.mongodbot, or from --token-file", async () => {
  const { createTelegramStandIn } = await import("../packages/mongodbot-local/src/telegramStandIn.mjs");
  const standIn = await createTelegramStandIn({ port: 0 });
  const base = "http://127.0.0.1:" + standIn.port;
  const home = await mkdtemp(path.join(os.tmpdir(), "evals-home-"));
  try {
    const elsewhere = path.join(home, "elsewhere");
    await mkdir(path.join(home, ".mongodbot"), { recursive: true });
    await mkdir(elsewhere);
    writeChatUrl(elsewhere, standIn.pageUrl);
    const run = async (args, env) => {
      const err = lines();
      const code = await main(["--only", "out-of-scope", "--base", base, "--timeout", "1", ...args], { out: lines(), err, env, resultsDir: home });
      return { code, text: err.text() };
    };
    const missing = await run([], { HOME: home });
    assert.equal(missing.code, 2);
    assert.ok(missing.text.includes(path.join(home, ".mongodbot", "chat-url")) && missing.text.includes("--token-file"), missing.text);
    writeChatUrl(path.join(home, ".mongodbot"), standIn.pageUrl);
    assert.equal((await run([], { HOME: home })).code, 1, "reached the page: the unanswered scenario fails, which is not an infrastructure error");
    assert.equal((await run([], { HOME: "/nowhere", MONGODBOT_LOCAL_DIR: elsewhere })).code, 1);
    assert.equal((await run(["--token-file", path.join(elsewhere, "chat-url")], { HOME: "/nowhere" })).code, 1);
  } finally {
    await standIn.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("--cluster and --database name the watched deployment in the questions sent", async () => {
  await inTempDir(async (resultsDir) => {
    const asked = [];
    const chat = { latestSeq: async () => 0, newConversation: async () => {}, writes: async () => [], ask: async (text) => (asked.push(text), { reply: GOOD_OUT_OF_SCOPE, seq: 2, timedOut: false }) };
    await main(["--only", "security-posture", "--cluster", "c9cluster", "--database", "c9db"], { out: lines(), err: lines(), chat, resultsDir });
    assert.match(asked[0], /c9cluster/);
  });
});

test("every scenario starts with /new and waits for its notice before asking", async () => {
  await inTempDir(async (resultsDir) => {
    const events = [];
    const chat = {
      latestSeq: async () => 0,
      writes: async () => [],
      newConversation: async () => {
        events.push("/new");
        await new Promise((resolve) => setTimeout(resolve, 20));
        events.push("notice");
      },
      ask: async () => (events.push("ask"), { reply: GOOD_OUT_OF_SCOPE, seq: 2, timedOut: false }),
    };
    await main(["--only", "out-of-scope,docs-90-feature"], { out: lines(), err: lines(), chat, resultsDir });
    assert.deepEqual(events, ["/new", "notice", "ask", "/new", "notice", "ask"]);
  });
});

test("a scenario whose /new gets no notice is not asked and fails with that reason", async () => {
  await inTempDir(async (resultsDir) => {
    const chat = {
      latestSeq: async () => 0,
      writes: async () => [],
      newConversation: async () => {
        throw new Error('no "Started a new conversation." notice before the timeout');
      },
      ask: async () => assert.fail("must not ask in the old conversation"),
    };
    const out = lines();
    assert.equal(await main(["--only", "out-of-scope"], { out, err: lines(), chat, resultsDir }), 1);
    assert.match(out.text(), /out-of-scope\s+FAIL.*Started a new conversation/);
  });
});

test("the report says how many passes rest on the injected fact sheet", async () => {
  await inTempDir(async (resultsDir) => {
    const reply = "Backups are current.\n\nClaims:\n1. [MEASURED] The newest backup snapshot was taken 2026-12-02 17:00 Israel time (from deployment_facts)";
    const chat = { latestSeq: async () => 0, newConversation: async () => {}, writes: async () => [], ask: async () => ({ reply, seq: 2, timedOut: false }) };
    const out = lines();
    await main(["--only", "backup-freshness"], { out, err: lines(), chat, resultsDir, sleep: noWait, traceReader: traceShowing(["deployment_facts"]) });
    const saved = JSON.parse(await readFile(path.join(resultsDir, (await readdir(resultsDir))[0]), "utf8"));
    assert.deepEqual(saved.scenarios[0].tools, ["deployment_facts"]);
    assert.equal(saved.scenarios[0].checks.find((c) => c.name === "tools:anyOf").status, "pass");
    assert.match(out.text(), /Passes resting on the injected fact sheet \(cited, with no listed tool called\): 1 of 1\./);
    assert.equal(saved.totals.passesViaFactSheet, 1);
  });
});

// A scenario directory of its own, so these runs do not depend on the shipped questions.
async function withScenarios(list, body) {
  await inTempDir(async (dir) => {
    const scenarioDir = path.join(dir, "scenarios");
    await mkdir(scenarioDir);
    const basis = [{ kind: "live", source: "run.test.mjs", note: "fixture" }];
    for (const scenario of list) await writeFile(path.join(scenarioDir, scenario.id + ".json"), JSON.stringify({ title: scenario.id, basis, ...scenario }));
    await body({ scenarioDir, resultsDir: dir });
  });
}

// A chat that keeps what it was sent and answers each question from a script.
const scripted = (answer, over = {}) => {
  const events = [];
  return { events, latestSeq: async () => 0, writes: async () => [], newConversation: async () => events.push("/new"), ask: async (text) => (events.push(text), { reply: answer(text, events), seq: 2, timedOut: false }), ...over };
};

const PREFERENCE = { id: "pref", turns: [{ question: "Remember: for eval {nonce} my change window code is {code}." }, { fresh: true, question: "What is my change window code for eval {nonce}?", facts: [{ id: "code", say: "gives the saved code", pattern: "{code}" }] }] };

test("a conversation sends its turns in order, opens a new conversation only where a turn asks, and uses a fresh code each run", async () => {
  await withScenarios([PREFERENCE], async ({ scenarioDir, resultsDir }) => {
    const remembers = () => scripted((text, events) => (text.startsWith("Remember") ? "Saved." : "It is " + /code is (CW-\d{5})/.exec(events.join(" "))[1] + "."));
    const chat = remembers();
    const out = lines();
    assert.equal(await main([], { out, err: lines(), chat, scenarioDir, resultsDir }), 0, out.text());
    assert.equal(chat.events.length, 4, chat.events.join(" | "));
    assert.deepEqual([chat.events[0], chat.events[2]], ["/new", "/new"]);
    const saved = await savedIn(resultsDir);
    assert.deepEqual(saved.turns.map((turn) => turn.reply.slice(0, 5)), ["Saved", "It is"]);
    const again = remembers();
    await main([], { out: lines(), err: lines(), chat: again, scenarioDir, resultsDir: await mkdtemp(path.join(resultsDir, "second-")) });
    assert.notEqual(again.events[1], chat.events[1]);
    const forgets = scripted(() => "I have no code on record.");
    const failed = lines();
    assert.equal(await main([], { out: failed, err: lines(), chat: forgets, scenarioDir, resultsDir: await mkdtemp(path.join(resultsDir, "third-")) }), 1);
    assert.match(failed.text(), /pref\s+FAIL.*gives the saved code/);
  });
});

test("turns of one conversation stay in it unless a turn is fresh", async () => {
  await withScenarios([{ id: "long", turns: [{ question: "one" }, { question: "two" }, { question: "three" }] }], async ({ scenarioDir, resultsDir }) => {
    const chat = scripted(() => "ok");
    await main([], { out: lines(), err: lines(), chat, scenarioDir, resultsDir });
    assert.deepEqual(chat.events, ["/new", "one", "two", "three"]);
  });
});

const readSpan = (sinceMs, file) => ({ execution_id: "e1", span_id: "rf", name: "read_file", start_time_ns: sinceMs * 1e6, status: { code: "OK" }, attributes: { "openinference.span.kind": "TOOL", "tool.name": "read_file", "input.value": JSON.stringify({ file_path: file }), "output.value": JSON.stringify({ output: { kwargs: { status: "success", content: "the skill" } } }) } });

test("a scenario that names a skill asks the store for what the run read, and passes only on a stored read", async () => {
  await withScenarios([{ id: "skilled", question: "unbounded?", skills: ["mongodb-schema-design"] }], async ({ scenarioDir, resultsDir }) => {
    const asked = [];
    const reader = (file) => ({ read: async (win) => (asked.push(win.content), [...runSpans(win, []), ...(file ? [readSpan(win.sinceMs + 3_000, file)] : [])]) });
    const answers = () => scripted(() => "I read the mongodb-schema-design skill.");
    const missing = lines();
    assert.equal(await main([], { out: missing, err: lines(), chat: answers(), scenarioDir, resultsDir, sleep: noWait, traceReader: reader(null) }), 1);
    assert.match(missing.text(), /never read the mongodb-schema-design skill/);
    const out = lines();
    assert.equal(await main([], { out, err: lines(), chat: answers(), scenarioDir, resultsDir: await mkdtemp(path.join(resultsDir, "b-")), sleep: noWait, traceReader: reader("/app/skills/mongodb-schema-design/SKILL.md") }), 0, out.text());
    assert.deepEqual([...new Set(asked)], [true]);
  });
});

test("a conversation that needs summaries reads the stored state of its runs", async () => {
  await withScenarios([{ id: "long", summaries: 2, turns: [{ question: "one" }, { question: "two" }] }], async ({ scenarioDir, resultsDir }) => {
    let run = 0;
    const reader = (cutoffs) => ({
      read: async (win) => runSpans(win, []).map((span) => ({ ...span, execution_id: win.question })),
      states: async (ids) => ids.map((id, index) => ({ execution_id: id, session_id: "s", summarization: { cutoffIndex: cutoffs[index], filePath: "/conversation_history/session_x.md" } })),
    });
    const once = lines();
    assert.equal(await main([], { out: once, err: lines(), chat: scripted(() => "ok" + run++), scenarioDir, resultsDir, sleep: noWait, traceReader: reader([12, 12]) }), 1);
    assert.match(once.text(), /summarized 1 times; 2 needed/);
    const out = lines();
    assert.equal(await main([], { out, err: lines(), chat: scripted(() => "ok"), scenarioDir, resultsDir: await mkdtemp(path.join(resultsDir, "b-")), sleep: noWait, traceReader: reader([12, 30]) }), 0, out.text());
  });
});

const FOLLOW_UP = { id: "told", ping: true, turns: [{ question: "What did you last send me on your own?", quotesPing: true }] };

test("the follow-up after a ping reads the message from the page first, and asks nothing when there is none", async () => {
  await withScenarios([FOLLOW_UP], async ({ scenarioDir, resultsDir }) => {
    const silent = scripted(() => assert.fail("nothing to ask about"), { latestFinding: async () => null });
    const out = lines();
    assert.equal(await main([], { out, err: lines(), chat: silent, scenarioDir, resultsDir }), 1);
    assert.match(out.text(), /told\s+PARTIAL.*no unprompted finding/);
    assert.deepEqual(silent.events, []);
    const told = scripted(() => "idx_orders_touched has had 870 reads.", { latestFinding: async () => "MongoDBot finding\n\nSummary: idx_orders_touched: 870 reads." });
    const passed = lines();
    assert.equal(await main([], { out: passed, err: lines(), chat: told, scenarioDir, resultsDir: await mkdtemp(path.join(resultsDir, "b-")) }), 0, passed.text());
  });
});
