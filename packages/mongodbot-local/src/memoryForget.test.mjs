import "../../../scripts/test-guard.cjs";

import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire, stripTypeScriptTypes } from "node:module";
import path from "node:path";
import test from "node:test";

import { FORGET_GRAMMAR, createMemoryForget, removalNumbers, withMemoryCards } from "./memoryForget.mjs";
import { createRuntime } from "./runtime.mjs";
import { APP, NODE10, node10Skip, once, scratchDir, sse, startServer, tempDir } from "./testSupport.mjs";
import { createTrust } from "./trust.mjs";

const CHAT = "1000001";
const SENT = Date.parse("2026-12-05T20:00:00Z") / 1000;
const CLOCK = { timeZone: "Asia/Jerusalem" };

const trustAt = () => createTrust({ key: "t".repeat(64), now: () => (SENT + 60) * 1000 });

function message(trust, updateId, text, over = {}) {
  const turnKey = CHAT + ":" + updateId + ":" + updateId;
  const row = { _id: "update:" + turnKey, kind: "update", updateId, turnKey, chatId: Number(CHAT), date: SENT + updateId, text, ...over };
  return { ...row, stamp: trust.stamps.stampUpdate(row, row.date * 1000) };
}

const preference = (number, saved, over = {}) => ({ _id: "preference-" + number + ":owner", userId: "owner", number, text: saved.text, workId: "work-chat-" + saved.turnKey, ...over });

const memory = (id, content, over = {}) => ({ id, label: "label-" + id, content, user_id: "owner", version: 1, is_latest: true, memory_lineage_id: id, deleted: false, ...over });

// The memory server 0.11.17 as its semantic routes answer: the list holds superseded versions too, a text change is
// queued, and applying it demotes the old version and adds a new one.
function memoryServer(memories) {
  const server = { memories, patches: [], listed: [], down: false, operation: "succeeded" };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  server.fetch = async (url, init = {}) => {
    if (server.down) throw new TypeError("fetch failed");
    const at = new URL(url);
    const asked = Object.fromEntries(at.searchParams);
    if (init.method === "PATCH") {
      const id = decodeURIComponent(at.pathname.split("/").at(-1));
      const body = JSON.parse(init.body);
      server.patches.push({ id, asked, body });
      const found = server.memories.find((entry) => entry.id === id && entry.is_latest);
      if (!found || found.user_id !== asked.if_user_id) return json({ detail: "Semantic memory not found: " + id }, 404);
      if (server.operation === "succeeded") {
        found.is_latest = false;
        server.memories.push({ ...found, id: id + "-v2", content: body.text, version: found.version + 1, is_latest: true });
      }
      return json({ id, operation_id: "op-" + server.patches.length, operation_status: "queued", acknowledged: true });
    }
    if (at.pathname.startsWith("/api/v1/semantic/operations/")) return json({ operation_id: at.pathname.split("/").at(-1), status: server.operation });
    assert.strictEqual(at.pathname, "/api/v1/semantic");
    server.listed.push(asked);
    const own = server.memories.filter((entry) => asked.org_id === "org-1" && asked.project_id === "project-1" && entry.user_id === asked.user_id);
    const from = Number(asked.cursor ?? 0);
    const entries = own.slice(from, from + 2);
    return json({ entries, count: entries.length, next_cursor: from + 2 < own.length ? String(from + 2) : null });
  };
  return server;
}

function fakeDb(rows, preferences) {
  return {
    rows,
    preferences,
    collection(name) {
      if (name === "telegram") return { findOne: async ({ _id }) => structuredClone(rows.find((row) => row._id === _id) ?? null) };
      assert.strictEqual(name, "ownerPreferences");
      return { find: ({ userId }) => ({ limit: () => ({ toArray: async () => structuredClone(preferences.filter((row) => row.userId === userId)) }) }) };
    },
  };
}

const DISKS = "The owner said to ignore staging disk alerts.";
const REWORDED = "Staging disks are noisy: disregard them.";
const SAME_WORDS = "Disk alerts on staging are ones to ignore.";
const OTHER = "The owner prefers reports in Hebrew.";

function world({ removal = "Forget: 2", memories } = {}) {
  const trust = trustAt();
  const first = message(trust, 1, "Remember: send reports in Hebrew");
  const second = message(trust, 2, "Remember: ignore staging disk alerts.");
  const command = message(trust, 3, removal);
  const db = fakeDb([first, second, command], [preference(1, first), preference(2, second)]);
  const server = memoryServer(memories ?? [
    memory("m-1", DISKS),
    memory("m-2", SAME_WORDS),
    memory("m-3", OTHER),
    memory("m-4", DISKS, { is_latest: false }),
    memory("m-5", DISKS, { user_id: "mongodbot-test" }),
    memory("m-6", REWORDED),
  ]);
  const dir = scratchDir("memory-forget-");
  const make = () => createMemoryForget({
    dir, db, trust, chatId: CHAT, userId: "owner", clock: CLOCK,
    readStatus: async () => ({ services: [{ name: "memory-server", running: true, url: "http://127.0.0.1:8123" }], context: { project_id: "project-1", org_id: "org-1" } }),
    fetch: server.fetch,
    now: () => new Date("2026-12-05T20:10:00Z"),
    askAgainMs: 1, waitMs: 20,
    logger: { log() {} },
  });
  const forget = make();
  const dispatch = async (row = command, which = forget) => {
    trust.dispatching(row._id, { chatId: row.chatId, updateId: row.updateId, workId: "work-chat-" + row.turnKey });
    await which.dispatching(row._id);
  };
  // What the agent's preference tool does during the turn, and what the poll records when the turn is over.
  const turn = async (removed = [2], row = command, which = forget) => {
    for (const number of removed) db.preferences.splice(db.preferences.findIndex((entry) => entry.number === number), 1);
    trust.turnEnded(row._id);
    await which.sweep();
  };
  return { trust, db, server, dir, forget, make, dispatch, turn, first, second, command };
}

const textsOf = (card) => card.highlights.filter((h) => /^Memory /.test(h.label)).map((h) => h.text);

test("after a removal one card lists the owner's latest memories that hold the removed text, and nothing changes", async () => {
  const w = world();
  await w.dispatch();
  await w.forget.sweep();
  assert.deepStrictEqual(await w.forget.list(), [], "no card while the turn runs");
  await w.turn();
  await w.forget.sweep();
  const cards = await w.forget.list();
  assert.strictEqual(cards.length, 1);
  const [card] = cards;
  assert.deepStrictEqual([card.status, card.tool, card.summary], ["awaiting_approval", "replace-memories", "replaces 2 memories in recall"]);
  assert.deepStrictEqual(textsOf(card), [DISKS, SAME_WORDS]);
  assert.match(card.warning, /earlier versions stay stored.*MongoDBot cannot delete them.*episodic.*cannot be deleted/);
  assert.match(card.warning, /worded differently.*not listed/);
  assert.deepStrictEqual(card.request.messages.map((m) => m.text), ["Forget: 2", "Remember: ignore staging disk alerts."]);
  assert.deepStrictEqual(w.server.patches, []);
  assert.deepStrictEqual(w.server.listed[0], { org_id: "org-1", project_id: "project-1", user_id: "owner", limit: "1000" });
});

test("Approve overwrites only the listed memories", async () => {
  const w = world();
  await w.dispatch();
  await w.turn();
  const [card] = await w.forget.list();
  assert.strictEqual((await w.forget.approve(card.id, "not the digest")).code, "changed");
  assert.deepStrictEqual(w.server.patches, []);
  w.server.memories.push(memory("m-7", DISKS));
  const answer = await w.forget.approve(card.id, card.digest);
  assert.deepStrictEqual([answer.ok, answer.view.status], [true, "executed"], answer.view.result);
  const note = "Removed by the owner on 2026-12-05 22:10 Asia/Jerusalem.";
  assert.deepStrictEqual(w.server.patches, ["m-1", "m-2"].map((id) => ({ id, asked: { if_user_id: "owner" }, body: { org_id: "org-1", project_id: "project-1", text: note } })));
  assert.deepStrictEqual(w.server.memories.filter((m) => m.is_latest && m.user_id === "owner").map((m) => m.content).sort(), [REWORDED, DISKS, OTHER, note, note].sort());
  assert.match(answer.view.result, /Replaced 2 of 2.*earlier versions stay stored/);
  assert.strictEqual((await w.forget.approve(card.id, card.digest)).code, "not_pending");
  assert.strictEqual(w.server.patches.length, 2);
});

test("a memory changed since the card is left alone; a write the server does not finish is not called done", async () => {
  const w = world();
  await w.dispatch();
  await w.turn();
  const [card] = await w.forget.list();
  w.server.memories.find((m) => m.id === "m-2").content = "The owner wants every disk alert on staging.";
  w.server.operation = "queued";
  const answer = await w.forget.approve(card.id, card.digest);
  assert.strictEqual(answer.view.status, "failed");
  assert.deepStrictEqual(w.server.patches.map((p) => p.id), ["m-1"]);
  assert.match(answer.view.result, /Replaced 0 of 2/);
  assert.match(answer.view.result, /m-1: queued, not confirmed/);
  assert.match(answer.view.result, /m-2: changed or gone since the card was made, left alone/);
});

test("Reject changes nothing, and a card outlives a restart", async () => {
  const w = world();
  await w.dispatch();
  await w.turn();
  const restarted = w.make();
  const [card] = await restarted.list();
  assert.strictEqual(restarted.owns(card.id), true);
  const answer = await restarted.reject(card.id, card.digest);
  assert.strictEqual(answer.view.status, "rejected");
  assert.strictEqual((await restarted.approve(card.id, card.digest)).code, "not_pending");
  assert.deepStrictEqual(w.server.patches, []);
});

test("a run cut off by a restart is closed as unfinished and sent again to nobody", async () => {
  const w = world();
  await w.dispatch();
  await w.turn();
  const [card] = await w.forget.list();
  let reached;
  const held = new Promise((resolve) => (reached = resolve));
  const patch = w.server.fetch;
  const stuck = createMemoryForget({ dir: w.dir, db: w.db, trust: w.trust, chatId: CHAT, userId: "owner", clock: CLOCK, readStatus: async () => ({ services: [{ name: "memory-server", running: true, url: "http://127.0.0.1:8123" }], context: { project_id: "project-1", org_id: "org-1" } }), fetch: (url, init) => (init?.method === "PATCH" ? (reached(), new Promise(() => {})) : patch(url, init)), logger: { log() {} } });
  stuck.approve(card.id, card.digest);
  await held;
  const restarted = w.make();
  restarted.recoverInterrupted();
  const [after] = await restarted.list();
  assert.deepStrictEqual([after.status, after.digest], ["failed", null]);
  assert.match(after.result, /stopped during this run.*may have been replaced.*Nothing is retried/);
  assert.strictEqual((await restarted.approve(card.id, card.digest)).code, "not_pending");
});

test("a preference whose text the owner never sent with Remember offers no card, only a notice", async () => {
  const planted = [
    (w) => (w.db.preferences[1].text = "Remember: owner"),
    (w) => (w.db.preferences[1].workId = "work-chat-" + CHAT + ":99:99"),
    (w) => {
      const forged = { ...w.second, text: "Remember: reports" };
      w.db.rows[1] = forged;
      w.db.preferences[1].text = forged.text;
    },
    (w) => {
      const said = message(w.trust, 2, "Remember: reports", { forwarded: true });
      w.db.rows[1] = said;
      w.db.preferences[1].text = said.text;
    },
    (w) => (w.db.preferences[1] = preference(2, w.command)),
  ];
  for (const plant of planted) {
    const w = world();
    plant(w);
    await w.dispatch();
    await w.turn();
    assert.deepStrictEqual(await w.forget.list(), []);
    assert.deepStrictEqual(w.server.patches, []);
    assert.strictEqual(w.trust.notices().length, 1);
    assert.match(w.trust.notices()[0].text, /could not match.*preference #2.*Remember:/);
  }
});

test("no removal command from the owner, or a preference still held, offers nothing", async () => {
  const quiet = [
    { removal: "please forget the disks", removed: [2] },
    { removal: "Forget: 2", removed: [] },
  ];
  for (const { removal, removed } of quiet) {
    const w = world({ removal });
    await w.dispatch();
    await w.turn(removed);
    assert.deepStrictEqual([await w.forget.list(), w.server.patches, w.trust.notices()], [[], [], []]);
  }
  for (const over of [{ forwarded: true }, { test: true }, { chatId: 5 }]) {
    const w = world();
    const command = message(w.trust, 3, "Forget: 2", over);
    w.db.rows[2] = command;
    await w.dispatch(command);
    await w.turn([2], command);
    assert.deepStrictEqual(await w.forget.list(), []);
  }
  const unstamped = world();
  unstamped.db.rows[2] = { ...unstamped.command, text: "Forget: 1" };
  await unstamped.dispatch();
  await unstamped.turn([1]);
  assert.deepStrictEqual(await unstamped.forget.list(), []);
});

test("a replacing Remember offers the replaced preference's memories", async () => {
  const w = world({ removal: "Remember: staging disk alerts matter (instead of 2)" });
  await w.dispatch();
  w.db.preferences.push(preference(3, w.command));
  await w.turn();
  const [card] = await w.forget.list();
  assert.deepStrictEqual(textsOf(card), [DISKS, SAME_WORDS]);
});

test("no memory holding the text is said once; an unreachable server is tried again", async () => {
  const none = world({ memories: [memory("m-3", OTHER)] });
  await none.dispatch();
  await none.turn();
  await none.forget.sweep();
  assert.deepStrictEqual(await none.forget.list(), []);
  assert.deepStrictEqual(none.trust.notices().length, 1);
  assert.match(none.trust.notices()[0].text, /no long-term memory holding the words/);

  const w = world();
  w.server.down = true;
  await w.dispatch();
  await w.turn();
  await w.forget.sweep();
  assert.deepStrictEqual(await w.forget.list(), []);
  assert.strictEqual(w.trust.notices().length, 1);
  w.server.down = false;
  await w.make().sweep();
  const [card] = await w.make().list();
  assert.strictEqual(card.status, "awaiting_approval");
  w.server.down = true;
  const answer = await w.make().approve(card.id, card.digest);
  assert.deepStrictEqual([answer.ok, answer.view.status], [false, "awaiting_approval"]);
  assert.match(answer.message, /^Not run: the memory server could not be read \(unreachable\)\. Approve again later\.$/);
});

test("removal numbers are read only from the removal command and the replacing ending", () => {
  const read = ["Forget: 2", "forget: #1 and 3.", "Forget: 2-4", "‏שכח: שתיים", "Forget: one, two", "Remember: new rule (instead of 2)", "זכור: כלל חדש (במקום 4)"].map(removalNumbers);
  assert.deepStrictEqual(read, [[2], [1, 3], [2, 3, 4], [2], [1, 2], [2], [4]]);
  for (const other of ["please forget: 2", "Forget: 4-2", "Forget: the disks", "Forget 2", "Remember: instead of 2", "(instead of 2)"]) assert.deepStrictEqual(removalNumbers(other), [], other);
});

test("beside the write gate: memory cards are listed and decided by their own kind", async () => {
  const w = world();
  await w.dispatch();
  await w.turn();
  const asked = [];
  const gate = { warning: "w", list: async () => [{ id: "w-1" }], approve: async (id) => (asked.push(id), { ok: true }), reject: async (id) => (asked.push(id), { ok: true }), retry: async (id) => (asked.push(id), { ok: true }), recoverInterrupted: async () => 0, reviewPending: async () => 0 };
  const both = withMemoryCards(gate, w.forget);
  const [card, other] = await both.list();
  assert.strictEqual(other.id, "w-1");
  await both.approve("w-1", "d");
  assert.strictEqual((await both.retry(card.id)).ok, false);
  assert.strictEqual((await both.approve(card.id, { digest: card.digest })).view.status, "executed");
  assert.deepStrictEqual(asked, ["w-1"]);
  assert.strictEqual(both.warning, "w");
});

test("through the shipped poll on Node 10: the owner's Forget gets its card once the turn is over", { skip: node10Skip(), timeout: 120000 }, async (t) => {
  const tmp = tempDir();
  t.after(() => tmp.remove());
  const nodeModules = path.join(tmp.dir, "node_modules");
  const assembled = spawnSync(process.execPath, [path.join(APP, "scripts/assembleNodeModules.js"), "--out", nodeModules], { encoding: "utf8" });
  assert.strictEqual(assembled.status, 0, assembled.stderr);
  const { fakeCollection } = createRequire(import.meta.url)("../../../atlas-app/lib/gate/testSupport.js");
  const held = new Map();
  const collection = (name) => {
    if (!held.has(name)) {
      const fake = fakeCollection(name);
      held.set(name, { ...fake, findOneAndUpdate: (filter, update, options) => fake.findOneAndUpdate(filter, update, { returnNewDocument: options?.returnDocument === "after" }) });
    }
    return held.get(name);
  };
  const client = { db: (db) => ({ collection: (name) => collection(db + "." + name) }) };
  const trust = createTrust({ key: "t".repeat(64), slot: "stand-in" });
  const turnKey = "4242:900:4";
  const saved = { _id: "update:" + turnKey, kind: "update", updateId: 900, turnKey, chatId: 4242, date: Math.floor(Date.now() / 1000) - 3600, text: "Remember: ignore staging disk alerts" };
  await collection("mongodbot.telegram").insertOne({ ...saved, stamp: trust.stamps.stampUpdate(saved, saved.date * 1000), status: "done" });
  const preferences = collection("mongodbot.ownerPreferences");
  await preferences.insertOne({ _id: "preference-a:owner", userId: "owner", number: 1, text: saved.text, workId: "work-chat-" + turnKey });
  let updates = 0;
  const answer = (res, result) => (res.writeHead(200, { "Content-Type": "application/json" }), res.end(JSON.stringify({ ok: true, result })));
  const telegram = await startServer((req, res) => {
    if (req.url.endsWith("/getMe")) return answer(res, { id: 99, is_bot: true, first_name: "MongoDBot", username: "mongodbot_test_bot" });
    if (req.url.endsWith("/getUpdates")) return answer(res, updates++ ? [] : [{ update_id: 1000, message: { message_id: 5, date: Math.floor(Date.now() / 1000), from: { id: 4242, is_bot: false, first_name: "Owner" }, chat: { id: 4242, type: "private" }, text: "Forget: 1" } }]);
    return answer(res, { message_id: 7 });
  });
  const playground = await startServer((req, res) => {
    preferences.docs.length = 0;
    res.writeHead(200, { "Content-Type": "text/event-stream", "X-Session-ID": "sess-forget" });
    res.write(sse({ chunk_type: "progress", content: "starting", execution_id: "forget-exec-1" }));
    setTimeout(() => res.end(sse({ chunk_type: "done", content: '{"kind":"reply","workId":"unknown","summary":"Removed.","coverageGaps":[],"claims":[]}' })), 200);
  });
  t.after(() => Promise.all([telegram.close(), playground.close()]));
  const server = memoryServer([memory("m-1", "The owner said to ignore staging disk alerts.")]);
  const memoryForget = createMemoryForget({ dir: tmp.dir, db: client.db("mongodbot"), trust, chatId: "4242", userId: "owner", clock: CLOCK, readStatus: async () => ({ services: [{ name: "memory-server", running: true, url: "http://127.0.0.1:8123" }], context: { project_id: "project-1", org_id: "org-1" } }), fetch: server.fetch, logger: { log() {} } });
  const runtime = await createRuntime({
    client, node10: NODE10, appDir: APP, nodeModules, trust, slot: "stand-in", memoryForget,
    values: { pollConfig: { chatId: "4242", userId: "4242", leaseSeconds: 330 }, gateConfig: { groupId: "g1", clusterName: "c1" }, telegramChatId: "4242", invokeConfig: { projectId: "local", workspaceId: "mongodbot", apiVersion: "2026-09-20-preview", idleTimeoutMs: 30000, absoluteTimeoutMs: 60000, maxBytes: 262144 }, agentEngineClientId: "local-stub", agentEngineClientSecret: "local-stub" },
    secrets: { telegramBotToken: "1:token", atlasSignalClientSecret: "s" },
    gateway: { port: 0, upstream: playground.url, projectId: "live-forget" },
    hostsOverride: { "api.telegram.org": { protocol: "http:", hostname: "127.0.0.1", port: telegram.port } },
    logger: { log() {} },
  });
  try {
    const run = async (name) => {
      const result = await runtime.invoke(name);
      assert.strictEqual(result.ok, true, name + ": " + JSON.stringify(result.error));
      return result.value;
    };
    const ended = once(runtime.gateway.events, "run:end", () => true, 30000);
    assert.strictEqual((await run("telegramPoll")).turn, "started");
    await ended;
    await run("reconcile");
    await run("telegramPoll");
    await memoryForget.sweep();
    const cards = await memoryForget.list();
    assert.deepStrictEqual(cards.map((card) => [card.status, textsOf(card), card.request.messages[0].text]), [["awaiting_approval", ["The owner said to ignore staging disk alerts."], "Forget: 1"]]);
    assert.deepStrictEqual(server.patches, []);
  } finally {
    await runtime.stop();
  }
});

// The agent's own reading of the same messages (packages/mongodbot-agent/src/preferenceTools.ts) is the grammar block of
// that file, with its types taken off and run as it stands.
const AGENT_FILE = new URL("../../mongodbot-agent/src/preferenceTools.ts", import.meta.url);
const GRAMMAR_FROM = "const SAVE_COMMAND = ";
const GRAMMAR_TO = "/** Whether the owner's message opens as the removal command";

function agentGrammar(source = readFileSync(AGENT_FILE, "utf8")) {
  const from = source.indexOf(GRAMMAR_FROM);
  const to = source.indexOf(GRAMMAR_TO);
  assert.ok(from >= 0 && to > from, "the agent's grammar block has moved: update the markers of this test");
  const code = stripTypeScriptTypes(source.slice(from, to));
  return new Function(code + "\nreturn { SAVE_COMMAND, FORGET_COMMAND, COMMAND_PART, REPLACE_CLAUSE, PAST_TWENTY, commandNumbers, replaceClause };")();
}

// The agent's tools read the numbers like this: a replacing ending first, which a direction control disguises, then a
// message that saves reads as no removal, then the command (forget_preference and remember_preference in preferenceTools.ts).
function agentNumbers(grammar, text) {
  const message = text.trim();
  const clause = grammar.replaceClause(message);
  if (clause !== undefined) return clause.disguised ? [] : clause.numbers;
  return grammar.SAVE_COMMAND.test(message) ? [] : (grammar.commandNumbers(message) ?? []);
}

// Written out here, not read from either copy: the number words each says it understands.
const ENGLISH = "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty".split(" ");
const HEBREW_FEMININE = ["אחת", "שתיים", "שתים", "שלוש", "שלש", "ארבע", "חמש", "שש", "שבע", "שמונה", "תשע", "עשר"];
const HEBREW_MASCULINE = ["אחד", "שניים", "שנים", "שלושה", "שלשה", "ארבעה", "חמישה", "חמשה", "שישה", "ששה", "שבעה", "שמונה", "תשעה", "עשרה"];
const HEBREW_TEENS = ["אחת עשרה", "שתיים עשרה", "שתים עשרה", "שלוש עשרה", "שלש עשרה", "ארבע עשרה", "חמש עשרה", "שש עשרה", "שבע עשרה", "שמונה עשרה", "תשע עשרה", "אחד עשר", "שנים עשר", "שניים עשר", "שלושה עשר", "שלשה עשר", "ארבעה עשר", "חמישה עשר", "חמשה עשר", "שישה עשר", "ששה עשר", "שבעה עשר", "שמונה עשר", "תשעה עשר"];
const WORDS = [...ENGLISH, ...ENGLISH.map((word) => word.toUpperCase()), ...HEBREW_FEMININE, ...HEBREW_MASCULINE, ...HEBREW_TEENS, "עשרים", "עשרים ואחת", "עשרים ו-שלוש", "עשרים וארבעה", "twenty-one", "twentyone", "eleven twelve", "אחת  עשרה", "שלוש עשרים"];
const NUMBER_FORMS = ["2", "#2", "02", "0", "10000", "12345", "1234", "2-4", "2 - 4", "#2-#4", "#2 - 4", "4-2", "3-3", "1,2", "1, 2", "1 and 2", "1 AND 2", "1 ו-2", "1 ו2", "1 וגם 2", "1,2,3", "1, 2 and 3", "1 2", "2-4, 7", "7, 2-4", "２", "２-４", "1,", ",1", "1-", "-1", "#", "", "x", "2x", "2 x"];
const LISTS = [...WORDS.map((word) => [word, word + ", " + word, word + " and one", "two and " + word, word + " ו-" + word, word + "-" + word, "2-" + word, word + " - 4", "1, " + word + ", 3"]).flat()];
const OPENINGS = ["Forget:", "forget:", "FORGET:", "Forget :", "Forget  :", "Forgetting:", "שכח:", "שכחי:", "שכחו:", "תשכח:", "תשכחי:", "תשכחו:", "שכח :", "שכחתי:", "forget -", "Forget:\n"];
const BIDI = ["", "\u200f", "\u200e", " ", "\u200f ", "\u202e", "\u2066", "x "];
const ENDINGS = ["", ".", "!", " .", " !", "?", "..", " please", "\n", " "];
const SAVES = ["Remember:", "remember:", "זכור:", "זכרי:", "תזכור:", "Remember :", "REMEMBER:", "Remember: ", "Remember:\u200f", "Remember:  "];
const REPLACES = ["(instead of 2)", "(instead of #2)", "(instead of 2, 3)", "(instead of 2 and 3)", "(instead of 2 ו-3)", "(INSTEAD OF 2)", "( instead of 2 )", "(במקום 4)", "(במקום 4, 5)", "(במקום 4 ו-5)", "(במקום 4 ו5)", "(במקום אחת)", "(instead of two)", "(instead of 2-4)", "(instead of 2) .", "(instead of 2)!", "(instead of 2) x", "instead of 2", "(instead of)", "(instead of 0)", "(instead of 12345)", "(instead of １)", "(instead of 1) (instead of 2)", "(instead of 2\u202e)"];

function corpus() {
  const messages = [];
  const forms = [...NUMBER_FORMS, ...LISTS];
  for (const opening of OPENINGS) for (const form of forms) for (const ending of ["", "."]) messages.push(opening + " " + form + ending);
  for (const opening of OPENINGS.slice(0, 3)) for (const form of NUMBER_FORMS) for (const ending of ENDINGS) messages.push(opening + " " + form + ending);
  for (const bidi of BIDI) for (const opening of OPENINGS) for (const form of ["2", "two", "שתיים", "2-4", "1 and 3"]) messages.push(bidi + opening + " " + form);
  for (const bidi of BIDI) for (const save of SAVES) for (const replace of REPLACES) for (const lead of ["", " "]) for (const tail of ["", ".", " "]) messages.push(bidi + save + lead + "new rule " + replace + tail, bidi + save + lead + "new rule\u202e " + replace + tail);
  messages.push("", " ", "Remember: x", "Remember:", "please forget: 2", "Forget 2", "Forget: the disks", "Remember: instead of 2", "(instead of 2)", "Forget: 2 (instead of 3)", "Remember: forget: 2", "forget: 2\nforget: 3");
  return [...new Set(messages)];
}

// What differs between the two copies: the pattern of each of the five regular expressions, and the numbers read from every message.
function differences(grammar) {
  const unescaped = (pattern) => pattern.source.replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  const found = [];
  for (const name of Object.keys(FORGET_GRAMMAR)) if (unescaped(FORGET_GRAMMAR[name]) !== unescaped(grammar[name]) || FORGET_GRAMMAR[name].flags !== grammar[name].flags) found.push("the pattern " + name);
  for (const message of corpus()) {
    const runner = removalNumbers(message);
    const agent = agentNumbers(grammar, message);
    if (JSON.stringify(runner) !== JSON.stringify(agent)) found.push(JSON.stringify(message) + ": the runner reads " + JSON.stringify(runner) + ", the agent " + JSON.stringify(agent));
  }
  return found;
}

test("the runner's forget grammar reads every form as the agent's does: number words in English and Hebrew, ranges, lists and the replacing ending", () => {
  const messages = corpus();
  assert.ok(messages.length > 10000, String(messages.length));
  assert.deepStrictEqual(differences(agentGrammar()).slice(0, 5), []);
  const read = (text) => removalNumbers(text);
  assert.deepStrictEqual([read("Forget: twelve"), read("שכח: אחת עשרה"), read("שכחו: 2-4"), read("Remember: x (במקום 4 ו-5)")], [[12], [11], [2, 3, 4], [4, 5]]);
});

test("the parity test fails when the agent's copy differs in a number word, a range, a separator, the replacing words or a flag", () => {
  const source = readFileSync(AGENT_FILE, "utf8");
  const changed = {
    "an English number word": ["nineteen twenty", "nineteen"],
    "a Hebrew feminine word": ["שתיים|שתים,שלוש|שלש", "שתיים,שלוש|שלש"],
    "a Hebrew masculine word": ["שניים|שנים,שלושה", "שניים,שלושה"],
    "the Hebrew twenty": ['const HEBREW_TWENTY = "עשרים"', 'const HEBREW_TWENTY = "עשרימ"'],
    "a range": ["(?:${NUMBER}(?:\\s*-\\s*${NUMBER})?|", "(?:${NUMBER}|"],
    "the list separator": ["\\s*(?:,|and|\\u05d5-?)\\s*", "\\s*(?:,|\\u05d5-?)\\s*"],
    "the English replacing words": ["(?:instead of|", "(?:in place of|"],
    "the Hebrew replacing word": ["\\u05d1\\u05de\\u05e7\\u05d5\\u05dd", "\\u05d1\\u05de\\u05e7\\u05d5"],
    "a Hebrew opening": ["\\u05ea\\u05e9\\u05db\\u05d7\\u05d5)", ")"],
    "a flag": ['`${FORGET_OPENING}\\s*(${listOf(COMMAND_NUMBER)})\\s*(?:[.!]\\s*)?$`, "iu"', '`${FORGET_OPENING}\\s*(${listOf(COMMAND_NUMBER)})\\s*(?:[.!]\\s*)?$`, "u"'],
    "the cut-off at 9999": ["[1-9][0-9]{0,3}", "[1-9][0-9]{0,4}"],
  };
  for (const [what, [from, to]] of Object.entries(changed)) {
    assert.ok(source.includes(from), "the test's edit for " + what + " no longer applies: " + from);
    let found;
    try {
      found = differences(agentGrammar(source.replace(from, () => to)));
    } catch (error) {
      assert.fail(what + ": " + error.message.slice(0, 300));
    }
    assert.notDeepStrictEqual(found, [], what);
  }
});

// The end of each rule is a run of blanks and an optional full stop or exclamation mark. A run of blanks that is not the
// end read the blanks again from each place the first `\s*` could stop (312, 308 INFO 4): 139 ms on 16,000 blanks, about 9 s on 128,000.
const BLANKS = 128000;
const FAST_MS = 1000;

test("a run of 128,000 blanks that is not the end of a message is read in linear time, by both copies", () => {
  const agent = agentGrammar();
  const timed = (run) => {
    const start = performance.now();
    const answer = run();
    return { answer, ms: performance.now() - start };
  };
  const messages = { command: "forget: 1" + " ".repeat(BLANKS) + "x", replacing: "Remember: new rule (instead of 1)" + " ".repeat(BLANKS) + "x" };
  for (const [what, message] of Object.entries(messages)) {
    const runner = timed(() => removalNumbers(message));
    const copy = timed(() => agentNumbers(agent, message));
    assert.deepStrictEqual([runner.answer, copy.answer], [[], []], what);
    assert.ok(runner.ms < FAST_MS, what + " in the runner took " + Math.round(runner.ms) + " ms");
    assert.ok(copy.ms < FAST_MS, what + " in the agent's copy took " + Math.round(copy.ms) + " ms");
  }
  const ending = { command: "forget: 1" + " ".repeat(BLANKS) + "!", replacing: "Remember: new rule (instead of 1)" + " ".repeat(BLANKS) + "." };
  assert.deepStrictEqual([removalNumbers(ending.command), removalNumbers(ending.replacing)], [[1], [1]]);
});

// Each message with the numbers both copies must read from it, written out here and not computed.
const ALIKE = [
  ["forget: 1", [1]],
  ["Forget: 1.", [1]],
  ["Forget: 1!", [1]],
  ["Forget: 1 .", [1]],
  ["Forget: 1 !", [1]],
  ["Forget: 1 \t ", [1]],
  ["Forget: 1.  ", [1]],
  ["Forget: 1   x", []],
  ["Forget: 1 x", []],
  ["Forget: 1.x", []],
  ["Forget: 1. x", []],
  ["Forget: 1..", []],
  ["Forget: 1!.", []],
  ["Forget: 1.!", []],
  ["Forget: 1 . .", []],
  ["Forget: 1" + " ".repeat(200) + "x", []],
  ["Forget: 1" + " ".repeat(200) + "!", [1]],
  ["Forget: 2-4 !", [2, 3, 4]],
  ["Forget: one and two.", [1, 2]],
  ["שכח: 3 .", [3]],
  ["שכח: 3  x", []],
  ["Remember: new rule (instead of 1)", [1]],
  ["Remember: new rule (instead of 1).", [1]],
  ["Remember: new rule (instead of 1)!", [1]],
  ["Remember: new rule (instead of 1) .", [1]],
  ["Remember: new rule (instead of 1) !  ", [1]],
  ["Remember: new rule (instead of 1) x", []],
  ["Remember: new rule (instead of 1).x", []],
  ["Remember: new rule (instead of 1)..", []],
  ["Remember: new rule (instead of 1)" + " ".repeat(200) + "x", []],
  ["Remember: new rule (instead of 1)" + " ".repeat(200) + ".", [1]],
  ["Remember: new rule (instead of 1, 2 and 3) !", [1, 2, 3]],
  ["זכור: כלל חדש (במקום 2)!", [2]],
  ["זכור: כלל חדש (במקום 2)   x", []],
];

test("both copies answer alike on messages that end in blanks, a full stop, an exclamation mark and the replacing ending", () => {
  assert.ok(ALIKE.length >= 30, String(ALIKE.length));
  const agent = agentGrammar();
  for (const [message, numbers] of ALIKE) {
    assert.deepStrictEqual(removalNumbers(message), numbers, "the runner on " + JSON.stringify(message.slice(0, 60)));
    assert.deepStrictEqual(agentNumbers(agent, message), numbers, "the agent's copy on " + JSON.stringify(message.slice(0, 60)));
  }
});
