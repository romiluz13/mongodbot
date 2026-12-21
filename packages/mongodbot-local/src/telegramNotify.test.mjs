import "../../../scripts/test-guard.cjs";

import assert from "node:assert";
import fs, { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";

import { createRuntime } from "./runtime.mjs";
import { createTelegramNotify, LINES } from "./telegramNotify.mjs";
import { NODE10, node10Skip, tempDir, writeFunction } from "./testSupport.mjs";
import { createTrust } from "./trust.mjs";

const CHAT = "4242";
const TOKEN = "110201543:fake-token-of-the-test";
const MINUTE = 60000;

const reply = (status, body) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
const OK = () => reply(200, { ok: true, result: { message_id: 1 } });
// Bot API, "Making requests": ok, description, error_code, and parameters.retry_after for flood control.
const refused = (code, parameters) => () => reply(code, { ok: false, error_code: code, description: "refused for " + TOKEN, ...(parameters ? { parameters } : {}) });

// A runner directory, its clock, and a Telegram that answers as `answers` say and then ok.
function setup(t, { confirmed = true } = {}) {
  const tmp = tempDir();
  t.after(() => tmp.remove());
  const env = { dir: tmp.dir, now: Date.parse("2026-12-13T10:00:00Z"), calls: [], answers: [], logged: [] };
  env.fetch = async (url, init) => {
    env.calls.push({ url: String(url), method: init.method, body: JSON.parse(init.body) });
    return (env.answers.shift() ?? OK)();
  };
  env.open = (chatId = CHAT) => createTelegramNotify({ dir: tmp.dir, chatId, token: TOKEN, fetch: env.fetch, now: () => env.now, logger: { log: (...line) => env.logged.push(line) } });
  env.texts = () => env.calls.map((call) => call.body.text);
  env.notice = (cause, text = "text of the runner") => ({ cause, text, at: env.now });
  env.notify = env.open();
  env.notify.register();
  if (confirmed) env.notify.confirm();
  env.start = async () => {
    await env.notify.flush();
    env.calls.length = 0;
  };
  return env;
}

test("a new chat id gets the setup line and nothing else until it is confirmed, and what happened before is never sent", async (t) => {
  const env = setup(t, { confirmed: false });
  env.notify.notices([env.notice("writes_off:1")]);
  env.notify.cards([{ id: "card-1", status: "awaiting_approval" }]);
  await env.notify.flush();
  env.now += 60 * MINUTE;
  await env.notify.flush();
  assert.deepStrictEqual(env.texts(), [LINES.setup]);
  assert.match(env.notify.problems()[0].text, /local:confirm-telegram/);
  assert.strictEqual(env.open("999").confirm(), false, "another chat id than the one the runner set up");
  assert.strictEqual(env.open().confirm(), true);
  env.notify.notices([env.notice("writes_off:1"), env.notice("writes_off:2")]);
  await env.notify.flush();
  assert.deepStrictEqual(env.texts(), [LINES.setup, LINES.writes_off]);
  env.open().register();
  await env.notify.flush();
  assert.strictEqual(env.calls.length, 2, "a restart sends no second setup line");
});

test("a send is one sendMessage to api.telegram.org with the chat id and a fixed line, and nothing inbound is asked for", async (t) => {
  const env = setup(t);
  await env.start();
  env.notify.notices([env.notice("atlas_refused:1:secret 203.0.113.7")]);
  await env.notify.flush();
  assert.deepStrictEqual(env.calls, [{ url: "https://api.telegram.org/bot" + TOKEN + "/sendMessage", method: "POST", body: { chat_id: CHAT, text: LINES.refused, link_preview_options: { is_disabled: true } } }]);
});

test("each kind of runner notice has its own line, and what Telegram itself caused has none", async (t) => {
  const env = setup(t);
  await env.start();
  env.notify.notices(["writes_off:a", "catalogue_changed:b", "atlas_refused:c", "stack_down:d", "stack_start_limit:e", "stack_gave_up:f", "expected_brief:g", "telegram_unknown:h", "telegram_setup:i"].map((cause) => env.notice(cause)));
  await env.notify.flush();
  assert.deepStrictEqual(env.texts().sort(), [LINES.writes_off, LINES.writes_off, LINES.refused, LINES.stack_down, LINES.stack_down, LINES.stack_down, LINES.notice].sort());
});

test("a card waiting for Approve is told once, and no other card", async (t) => {
  const env = setup(t);
  await env.start();
  const cards = [{ id: "a", status: "awaiting_approval" }, { id: "b", status: "unverified" }, { id: "c", status: "proposed" }];
  env.notify.cards(cards);
  env.notify.cards(cards);
  await env.notify.flush();
  assert.deepStrictEqual(env.texts(), [LINES.approve]);
});

const made = (coll, id) => [{ coll, method: "updateOne", args: [{ _id: id }, { $setOnInsert: { kind: "x" } }, { upsert: true }] }, { upsertedId: id }];
const sent = (id) => [{ coll: "outbox", method: "updateOne", args: [{ _id: id, status: "claimed" }, { $set: { status: "sent" } }] }, { matchedCount: 1 }];

test("a message is scheduled only when the runner saw its own scheduled Function make its work or its row", async (t) => {
  const env = setup(t);
  await env.start();
  env.notify.observe("advisor", ...made("work", "work-advisor-2026-12-13"));
  env.notify.observe("telegramPoll", ...made("work", "work-chat-1:2:3"));
  env.notify.observe("brief", ...made("outbox", "notice:brief:2026-12-13"));
  env.notify.observe("telegramPoll", ...made("outbox", "notice:new_conversation:1"));
  // The row was already there, planted: the Function's write made nothing.
  env.notify.observe("gate", made("work", "work-planted")[0], { matchedCount: 1, upsertedId: null });
  // A later life of the runner keeps the record.
  const later = env.open();
  for (const id of ["work-advisor-2026-12-13", "work-chat-1:2:3", "notice:brief:2026-12-13", "notice:new_conversation:1", "work-planted", "notice:chat_turn_failed:work-chat-1:2:3", "written-by-the-agent"]) later.observe("deliver", ...sent(id));
  await later.flush();
  assert.deepStrictEqual(env.texts(), [LINES.scheduled, LINES.scheduled]);
  later.observe("deliver", ...sent("notice:execution_failed:work-advisor-2026-12-13"));
  later.observe("deliver", ...sent("work-advisor-2026-12-13"));
  await later.flush();
  assert.strictEqual(env.calls.length, 2, "one alert for each run, whatever rows say about it");
});

test("the runner and the health check send each event once between them", async (t) => {
  const env = setup(t);
  await env.start();
  const health = env.open();
  env.notify.notices([env.notice("stack_down:1")]);
  health.notices([env.notice("stack_down:1")]);
  await Promise.all([env.notify.flush(), health.flush()]);
  await health.flush();
  assert.deepStrictEqual(env.texts(), [LINES.stack_down]);
});

test("a definite rejection is tried again, a bounded number of times, after the time Telegram names", async (t) => {
  const env = setup(t);
  await env.start();
  env.answers = [refused(429, { retry_after: 600 })];
  env.notify.notices([env.notice("writes_off:1")]);
  await env.notify.flush();
  env.now += 9 * MINUTE;
  await env.notify.flush();
  assert.strictEqual(env.calls.length, 1);
  env.now += 2 * MINUTE;
  await env.notify.flush();
  assert.strictEqual(env.calls.length, 2);
  assert.deepStrictEqual(env.notify.problems(), []);

  env.calls.length = 0;
  env.answers = Array(9).fill(refused(403));
  env.notify.notices([env.notice("writes_off:2")]);
  for (let i = 0; i < 12; i++) {
    await env.notify.flush();
    env.now += 60 * MINUTE;
  }
  assert.strictEqual(env.calls.length, 5);
  const [problem, ...rest] = env.notify.problems();
  assert.deepStrictEqual(rest, []);
  assert.match(problem.cause, /^telegram_failed:/);
  assert.match(problem.text, /^Runner notice: Telegram refused .*403.*not delivered/);
});

test("an unknown outcome is not sent again, and the chat page is told", async (t) => {
  for (const answer of [() => Promise.reject(new TypeError("fetch failed")), () => reply(502, "<html>Bad Gateway</html>"), refused(500), () => reply(200, "not JSON")]) {
    const env = setup(t);
    await env.start();
    env.answers = [answer];
    env.notify.notices([env.notice("writes_off:1")]);
    await env.notify.flush();
    env.now += 24 * 60 * MINUTE;
    await env.open().flush();
    assert.strictEqual(env.calls.length, 1);
    const [problem] = env.notify.problems();
    assert.match(problem.cause, /^telegram_unknown:/);
    assert.match(problem.text, /^Runner notice: .*may or may not have arrived.*not send it again/);
  }
});

test("the attempt is on disk before the send: a life that ends inside it leaves an unknown outcome, never a second send", async (t) => {
  const env = setup(t);
  await env.start();
  env.answers = [() => new Promise(() => {})];
  env.notify.notices([env.notice("writes_off:1")]);
  env.notify.flush();
  const next = env.open();
  await next.flush();
  assert.deepStrictEqual(next.problems(), [], "another process may still be sending it");
  env.now += 2 * MINUTE;
  await next.flush();
  assert.strictEqual(env.calls.length, 1);
  assert.match(next.problems()[0].cause, /^telegram_unknown:/);
});

test("changing the chat id replays nothing, to the new one or back to the old one", async (t) => {
  const env = setup(t);
  const old = env.notice("writes_off:1");
  env.notify.notices([old]);
  await env.start();
  env.now += MINUTE;
  const other = env.open("777");
  other.register();
  other.confirm();
  const second = env.notice("writes_off:2");
  other.notices([old, second]);
  await other.flush();
  assert.deepStrictEqual(env.texts().sort(), [LINES.setup, LINES.writes_off].sort());
  assert.deepStrictEqual(env.calls.map((call) => call.body.chat_id), ["777", "777"]);
  env.calls.length = 0;
  env.now += MINUTE;
  const back = env.open();
  back.register();
  await back.flush();
  assert.deepStrictEqual(env.texts(), [LINES.setup], "it asks to be confirmed again");
  back.confirm();
  back.notices([old, second]);
  await back.flush();
  assert.strictEqual(env.calls.length, 1);
});

test("the runner's look at its notices and cards never waits for a send, and shows what became of one on the chat page", async (t) => {
  const env = setup(t);
  await env.start();
  const told = [];
  const trust = { notices: () => [env.notice("writes_off:1")], notice: (cause) => told.push(cause) };
  env.answers = [() => new Promise(() => {})];
  await env.notify.look({ trust, cards: async () => [{ id: "a", status: "awaiting_approval" }] });
  assert.ok(env.calls.length >= 1);
  env.now += 2 * MINUTE;
  await env.open().look({ trust });
  await new Promise((resolve) => setImmediate(resolve));
  await env.open().look({ trust });
  assert.ok(told.some((cause) => cause.startsWith("telegram_unknown:")), String(told));
  const later = env.open();
  await later.look({ trust: { ...trust, notices: () => [env.notice("stack_down:9")] }, cards: () => Promise.reject(new Error("sales_eu")) });
  await later.flush();
  assert.ok(env.texts().includes(LINES.stack_down), "cards that cannot be read hold nothing back");
  assert.ok(!JSON.stringify(env.logged).includes("sales_eu"));
});

function everyFile(dir) {
  return readdirSync(dir).flatMap((name) => {
    const file = path.join(dir, name);
    return statSync(file).isDirectory() ? everyFile(file) : [name + "\n" + readFileSync(file, "utf8")];
  });
}

test("nothing planted in any input is sent, logged or written", async (t) => {
  const env = setup(t);
  await env.start();
  const planted = ["sales_eu", "orders_archive", "AGENT SAYS DROP IT", TOKEN];
  const all = planted.join(" ");
  env.answers = [refused(403), () => Promise.reject(new Error(all)), () => reply(502, all)];
  env.notify.notices([{ cause: "writes_off:" + all, text: all }, { cause: all, text: all }, { cause: "stack_down:" + all, text: all }]);
  env.notify.cards([{ id: "card " + all, status: "awaiting_approval", tool: all, arguments: { db: all }, target: all, command: all, expectedEffect: all }]);
  env.notify.observe("gate", ...made("work", "work " + all));
  env.notify.observe("gate", { coll: "outbox", method: "updateOne", args: [{ _id: "notice:" + all }, { $setOnInsert: { kind: "notice", text: all } }, { upsert: true }] }, { upsertedId: "notice:" + all });
  env.notify.observe("deliver", ...sent("notice:" + all));
  env.notify.observe("deliver", ...sent("work " + all));
  for (let i = 0; i < 3; i++) {
    await env.notify.flush();
    env.now += 60 * MINUTE;
  }
  assert.ok(env.calls.length >= 5, String(env.calls.length));
  const shown = JSON.stringify([env.calls.map((call) => call.body), env.logged, env.notify.problems(), everyFile(env.dir)]);
  for (const word of planted) assert.ok(!shown.includes(word), word);
});

test("the runtime shows the notifier what its Functions make and send, by the Function's own name", { skip: node10Skip() }, async (t) => {
  const env = setup(t);
  await env.start();
  const app = tempDir();
  t.after(() => app.remove());
  for (const name of ["functions", "triggers"]) mkdirSync(path.join(app.dir, name));
  const outbox = 'context.services.get("mongodb-atlas").db("mongodbot").collection("outbox")';
  const write = (name, body) => writeFunction(path.join(app.dir, "functions"), name, "exports = async function(id) { " + body + " return null; };");
  write("brief", "await " + outbox + '.updateOne({ _id: "notice:brief:1" }, { $setOnInsert: { kind: "notice", text: "sales_eu" } }, { upsert: true });');
  write("deliver", "await " + outbox + '.updateOne({ _id: id, status: "claimed" }, { $set: { status: "sent" } });');
  const rows = new Set();
  const collection = {
    find: () => ({ toArray: async () => [] }),
    async updateOne(filter, update) {
      if (!update.$setOnInsert) return { matchedCount: 1, modifiedCount: 1, upsertedId: null };
      rows.add(filter._id);
      return { matchedCount: 0, modifiedCount: 0, upsertedId: filter._id };
    },
  };
  const runtime = await createRuntime({ client: { db: () => ({ collection: () => collection }) }, node10: NODE10, appDir: app.dir, nodeModules: path.join(app.dir, "none"), values: {}, secrets: {}, trust: createTrust({ key: "0".repeat(64) }), slot: "stand-in", gateway: { port: 0, projectId: "p" }, logger: { log() {} }, notify: env.notify });
  try {
    assert.strictEqual((await runtime.invoke("brief")).ok, true);
    assert.strictEqual((await runtime.invoke("deliver", ["notice:brief:1"])).ok, true);
    await env.notify.flush();
  } finally {
    await runtime.stop();
  }
  assert.deepStrictEqual(env.texts(), [LINES.scheduled]);
});

test("a setup message Telegram refused says what to do, and the next start sends it again", async (t) => {
  const env = setup(t, { confirmed: false });
  env.answers = Array(5).fill(refused(400));
  for (let i = 0; i < 5; i++) {
    await env.notify.flush();
    env.now += 60 * MINUTE;
  }
  assert.ok(env.notify.problems().some((problem) => /refused a notice \(setup\).*restart MongoDBot to send the setup message again/.test(problem.text)));
  env.calls.length = 0;
  const next = env.open();
  next.register();
  await next.flush();
  assert.deepStrictEqual(env.texts(), [LINES.setup]);
});

const WRITES = ["writeFileSync", "linkSync", "renameSync", "rmSync"];

async function onDisk(names, wrap, run) {
  const real = Object.fromEntries(names.map((name) => [name, fs[name]]));
  for (const name of names) fs[name] = wrap(real[name]);
  syncBuiltinESMExports();
  try {
    return await run();
  } finally {
    Object.assign(fs, real);
    syncBuiltinESMExports();
  }
}

// The process dies at its nth step on disk: that step and every later one do not happen. false once it has fewer steps.
async function diesAt(n, run) {
  let steps = 0;
  const dying = (real) => (...args) => {
    if (++steps >= n) throw new Error("died");
    return real(...args);
  };
  await onDisk([...WRITES, "mkdirSync"], dying, () => Promise.resolve().then(run).catch((error) => assert.strictEqual(error.message, "died")));
  return steps >= n;
}

test("a runner that dies at any step while queuing an event queues it at its next look", async (t) => {
  for (let n = 1, died = true; died; n++) {
    const env = setup(t);
    await env.start();
    died = await diesAt(n, () => env.notify.notices([env.notice("writes_off:1")]));
    const next = env.open();
    next.register();
    next.notices([env.notice("writes_off:1")]);
    await next.flush();
    assert.deepStrictEqual(env.texts(), [LINES.writes_off], "died at step " + n);
  }
});

test("a runner that dies at any step while registering a chat sends the setup line at its next start, once", async (t) => {
  for (let n = 1, died = true; died; n++) {
    const env = setup(t);
    await env.start();
    env.now += MINUTE;
    died = await diesAt(n, () => env.open("777").register());
    for (let start = 0; start < 2; start++) {
      const next = env.open("777");
      next.register();
      await next.flush();
    }
    assert.deepStrictEqual(env.texts(), [LINES.setup], "died at step " + n);
  }
});

test("a runner that dies at any step while sending never sends twice, and says so when it cannot tell", async (t) => {
  for (let n = 1, died = true; died; n++) {
    const env = setup(t);
    await env.start();
    env.notify.notices([env.notice("writes_off:1")]);
    died = await diesAt(n, () => env.notify.flush());
    const next = env.open();
    for (let look = 0; look < 3; look++) {
      env.now += 2 * MINUTE;
      next.notices([env.notice("writes_off:1")]);
      await next.flush();
    }
    assert.ok(env.calls.length <= 1, "died at step " + n + ": sent " + env.calls.length + " times");
    if (env.calls.length === 0) assert.match(next.problems()[0]?.cause ?? "", /^telegram_unknown:/, "died at step " + n + ": lost without a word");
  }
});

test("a look that finds nothing new writes and flushes nothing", async (t) => {
  const env = setup(t);
  await env.start();
  const old = { cause: "writes_off:old", text: "x", at: env.now - 60 * MINUTE };
  const look = (notify) => {
    notify.register();
    notify.notices([old, env.notice("writes_off:1"), env.notice("writes_off:2"), env.notice("writes_off:3")]);
    notify.cards([{ id: "a", status: "awaiting_approval" }]);
  };
  // One sent, one of unknown outcome, one waiting for its retry, and one that another process is still sending.
  env.answers = [OK, () => reply(502, "x"), refused(429, { retry_after: 600 }), () => new Promise(() => {})];
  look(env.notify);
  env.notify.flush();
  while (env.calls.length < 4) await new Promise((resolve) => setImmediate(resolve));
  const next = env.open();
  const written = [];
  const noted = (real) => (...args) => (written.push(String(args[0])), real(...args));
  await onDisk(WRITES, noted, async () => {
    look(next);
    await next.flush();
  });
  assert.deepStrictEqual(written, []);
});

test("one scheduled run the runner recorded is alerted at most once, whatever rows are written about it", async (t) => {
  const env = setup(t);
  await env.start();
  env.notify.observe("advisor", ...made("work", "work-a"));
  for (const id of ["notice:one:work-a", "notice:two:work-a", "work-a", "notice:three:work-a"]) env.notify.observe("deliver", ...sent(id));
  await env.notify.flush();
  assert.deepStrictEqual(env.texts(), [LINES.scheduled]);
});

test("what the chat page was told before the confirmation does not claim after it that nothing is sent", async (t) => {
  const env = setup(t, { confirmed: false });
  const trust = createTrust({ key: "0".repeat(64) });
  await env.notify.look({ trust });
  env.notify.confirm();
  const shown = trust.notices().map((notice) => notice.text).join("\n");
  assert.match(shown, /local:confirm-telegram/);
  assert.doesNotMatch(shown, /not confirmed|nothing (else )?is sent/i);
});

test("notices distinguish a service outage from a decision and point to private review", () => {
  for (const line of [LINES.stack_down, LINES.runner_down]) assert.match(line, /Urgent.*host/);
  assert.match(LINES.approve, /Review.*pending.*private chat page.*cannot approve/i);
  for (const line of Object.values(LINES)) assert.doesNotMatch(line, /https?:|ssh |localhost|[?&]key=/i);
});

test("a runner-created capacity interruption gets one fixed urgent line even after restart", async (t) => {
  const env = setup(t);
  await env.start();
  const id = "notice:critical_capacity:disk:1820000000000";
  env.notify.observe("sweep", ...made("outbox", id));
  const later = env.open();
  later.observe("deliver", ...sent(id));
  later.observe("deliver", ...sent(id));
  later.observe("deliver", ...sent("notice:critical_capacity:connections:1820000000000"));
  await later.flush();
  assert.deepStrictEqual(env.texts(), ["MongoDBot: Urgent. Check capacity in Atlas now."]);
});
