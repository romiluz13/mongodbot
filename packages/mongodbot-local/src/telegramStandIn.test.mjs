import assert from "node:assert";
import { chmodSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

import { readPageToken, writeChatUrl } from "./runnerDir.mjs";
import { STAND_IN_BOT_ID, STAND_IN_CHAT_ID, STAND_IN_TOKEN, createTelegramStandIn } from "./telegramStandIn.mjs";
import { scratchDir } from "./testSupport.mjs";
import { createTrust } from "./trust.mjs";

// Each started stand-in's key, sent as the page sends it unless a test passes its own (or null for none).
const keys = new Map();

function request(port, method, path, { body, headers = {}, token = keys.get(port) } = {}) {
  return new Promise((resolve, reject) => {
    const sent = token ? { "X-MongoDBot-Token": token, ...headers } : headers;
    const req = http.request({ host: "127.0.0.1", port, method, path, headers: sent }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

// What the Node 10 child sends: a JSON POST with no browser headers (telegramApi.js call()).
const bot = (port, method, params = {}, token = STAND_IN_TOKEN) =>
  request(port, "POST", "/bot" + token + "/" + method, { body: JSON.stringify(params), headers: { "Content-Type": "application/json" } });

// What the page sends: a same-origin JSON POST.
const say = (port, text) =>
  request(port, "POST", "/ui/send", {
    body: JSON.stringify({ text }),
    headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:" + port, "Sec-Fetch-Site": "same-origin" },
  });

const pageView = async (port, after = 0) => (await request(port, "GET", "/ui/messages?after=" + after)).json;

async function withStandIn(options, body) {
  const standIn = await createTelegramStandIn({ port: 0, ...options });
  keys.set(standIn.port, standIn.token);
  try {
    return await body(standIn);
  } finally {
    await standIn.close();
  }
}

test("getMe answers the bot the shipped client accepts: a numeric id and is_bot true", async () => {
  await withStandIn({}, async ({ port }) => {
    const reply = await bot(port, "getMe");
    assert.strictEqual(reply.status, 200);
    assert.strictEqual(reply.json.ok, true);
    assert.strictEqual(reply.json.result.id, STAND_IN_BOT_ID);
    assert.strictEqual(reply.json.result.is_bot, true);
  });
});

test("another token gets Telegram's 401 envelope, an unknown method its 404, and a GET on a Bot API path is refused", async () => {
  await withStandIn({}, async ({ port }) => {
    const wrong = await bot(port, "getMe", {}, "123:real-looking");
    assert.strictEqual(wrong.status, 401);
    assert.deepStrictEqual(wrong.json, { ok: false, error_code: 401, description: "Unauthorized" });
    const unknown = await bot(port, "sendPhoto");
    assert.strictEqual(unknown.status, 404);
    assert.deepStrictEqual(unknown.json, { ok: false, error_code: 404, description: "Not Found" });
    const get = await request(port, "GET", "/bot" + STAND_IN_TOKEN + "/getMe");
    assert.notStrictEqual(get.status, 200);
  });
});

test("a message the owner sends from the page comes back from getUpdates as a private-chat text update the poll accepts", async () => {
  await withStandIn({}, async ({ port }) => {
    assert.strictEqual((await say(port, "how is shopcluster?")).status, 200);
    const reply = await bot(port, "getUpdates", { limit: 100, timeout: 0, allowed_updates: ["message"] });
    assert.strictEqual(reply.json.ok, true);
    assert.strictEqual(reply.json.result.length, 1);
    const [update] = reply.json.result;
    assert.strictEqual(update.update_id, 1);
    assert.strictEqual(update.message.text, "how is shopcluster?");
    assert.deepStrictEqual(update.message.chat, { id: STAND_IN_CHAT_ID, type: "private", first_name: "Owner" });
    assert.deepStrictEqual(update.message.from, { id: STAND_IN_CHAT_ID, is_bot: false, first_name: "Owner" });
    assert.strictEqual(typeof update.message.message_id, "number");
    assert.strictEqual(typeof update.message.date, "number");
  });
});

test("getUpdates follows Telegram's offset rule: no offset returns every queued update, an offset confirms the ones below it", async () => {
  await withStandIn({ firstUpdateId: 41 }, async ({ port }) => {
    for (const text of ["one", "two", "three"]) await say(port, text);
    const all = await bot(port, "getUpdates", {});
    assert.deepStrictEqual(all.json.result.map((u) => u.update_id), [41, 42, 43]);
    const rest = await bot(port, "getUpdates", { offset: 43 });
    assert.deepStrictEqual(rest.json.result.map((u) => u.update_id), [43]);
    const again = await bot(port, "getUpdates", {});
    assert.deepStrictEqual(again.json.result.map((u) => u.update_id), [43], "41 and 42 were confirmed by offset 43");
    const limited = await bot(port, "getUpdates", { offset: 43, limit: 0 });
    assert.strictEqual(limited.json.result.length, 1, "limit is clamped to at least 1");
  });
});

test("sendMessage returns the sent Message and shows it on the page; its three 400s carry Telegram's envelope", async () => {
  await withStandIn({}, async ({ port }) => {
    const sent = await bot(port, "sendMessage", { chat_id: String(STAND_IN_CHAT_ID), text: "shopcluster is healthy", link_preview_options: { is_disabled: true } });
    assert.strictEqual(sent.status, 200);
    assert.strictEqual(sent.json.ok, true);
    assert.strictEqual(sent.json.result.text, "shopcluster is healthy");
    assert.strictEqual(sent.json.result.from.id, STAND_IN_BOT_ID);
    assert.strictEqual(sent.json.result.from.is_bot, true);
    assert.strictEqual(sent.json.result.chat.id, STAND_IN_CHAT_ID);
    assert.strictEqual(typeof sent.json.result.message_id, "number");
    const numeric = await bot(port, "sendMessage", { chat_id: STAND_IN_CHAT_ID, text: "a number chat_id works too" });
    assert.strictEqual(numeric.json.ok, true);

    const view = await pageView(port);
    assert.deepStrictEqual(view.messages.map((m) => [m.from, m.text]), [["bot", "shopcluster is healthy"], ["bot", "a number chat_id works too"]]);

    const cases = [
      [{ chat_id: "999", text: "x" }, "Bad Request: chat not found"],
      [{ chat_id: String(STAND_IN_CHAT_ID), text: "" }, "Bad Request: message text is empty"],
      [{ chat_id: String(STAND_IN_CHAT_ID), text: "x".repeat(4097) }, "Bad Request: message is too long"],
    ];
    for (const [params, description] of cases) {
      const reply = await bot(port, "sendMessage", params);
      assert.strictEqual(reply.status, 400);
      assert.deepStrictEqual(reply.json, { ok: false, error_code: 400, description });
    }
    assert.strictEqual((await bot(port, "sendMessage", { chat_id: String(STAND_IN_CHAT_ID), text: "x".repeat(4096) })).json.ok, true);
  });
});

test("the page view carries an epoch, returns at most 200 messages after a sequence, and keeps the last 500", async () => {
  await withStandIn({ firstUpdateId: 7 }, async ({ port }) => {
    for (let i = 1; i <= 520; i++) await bot(port, "sendMessage", { chat_id: STAND_IN_CHAT_ID, text: "m" + i });
    const first = await pageView(port);
    assert.strictEqual(typeof first.epoch, "string");
    assert.strictEqual(first.messages.length, 200);
    assert.strictEqual(first.messages[0].text, "m21", "only the last 500 are kept");
    const later = await pageView(port, first.messages.at(-1).seq);
    assert.strictEqual(later.messages[0].text, "m221");
    assert.strictEqual(later.epoch, first.epoch);
  });
  const other = await withStandIn({}, async ({ port }) => (await pageView(port)).epoch);
  const another = await withStandIn({}, async ({ port }) => (await pageView(port)).epoch);
  assert.notStrictEqual(other, another, "each stand-in run has its own epoch");
});

test("the owner's message reads waiting until the poll's offset passes it, then picked up", async () => {
  await withStandIn({}, async ({ port }) => {
    await say(port, "status?");
    assert.strictEqual((await pageView(port)).messages[0].state, "waiting");
    await bot(port, "getUpdates", {});
    assert.strictEqual((await pageView(port)).messages[0].state, "waiting", "returned but not yet confirmed");
    await bot(port, "getUpdates", { offset: 2 });
    assert.strictEqual((await pageView(port)).messages[0].state, "picked up");
  });
});

test("/ui/send refuses empty, whitespace-only and over-4096 text with a 400 and queues nothing", async () => {
  await withStandIn({}, async ({ port }) => {
    for (const text of ["", "   \n ", "x".repeat(4097), undefined]) {
      const reply = await say(port, text);
      assert.strictEqual(reply.status, 400, JSON.stringify(text));
      assert.strictEqual(typeof reply.json.detail, "string");
    }
    assert.strictEqual((await bot(port, "getUpdates", {})).json.result.length, 0);
    assert.strictEqual((await say(port, "x".repeat(4096))).status, 200);
  });
});

test("a page action whose body is not JSON is told so, not that its fields are empty, and reaches nothing", async () => {
  const reached = [];
  const act = async (...args) => (reached.push(args), { ok: true });
  const writes = { approve: act, reject: act, retry: act, pending: async () => [] };
  await withStandIn({ writes, exports: { take: (id) => void reached.push(id), list: () => [] } }, async ({ port }) => {
    for (const route of ["/ui/send", "/ui/writes/approve", "/ui/writes/reject", "/ui/writes/retry", "/ui/exports/take"]) {
      const reply = await request(port, "POST", route, { body: "{", headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:" + port } });
      assert.deepStrictEqual([reply.status, reply.json], [400, { detail: "can't parse JSON" }], route);
    }
    assert.deepStrictEqual(reached, []);
    assert.deepStrictEqual((await bot(port, "getUpdates")).json.result, []);
  });
});

test("a bot message sent while no deliver send is in flight is a notice at once", async () => {
  await withStandIn({ senderHint: async () => false, labelOf: async () => assert.fail("not asked") }, async ({ port }) => {
    await bot(port, "sendMessage", { chat_id: STAND_IN_CHAT_ID, text: "the gate has not run for 2 hours" });
    assert.strictEqual((await pageView(port)).messages[0].label, "notice");
  });
});

test("a bot message sent during a deliver send takes the outbox row's label, and has none after 300 s without a row", async () => {
  let clock = 1_000_000;
  const rows = new Map();
  await withStandIn({ now: () => clock, senderHint: async () => true, labelOf: async (id) => rows.get(id) ?? null }, async ({ port }) => {
    const first = await bot(port, "sendMessage", { chat_id: STAND_IN_CHAT_ID, text: "answer" });
    await bot(port, "sendMessage", { chat_id: STAND_IN_CHAT_ID, text: "orphan" });
    let view = await pageView(port);
    assert.deepStrictEqual(view.messages.map((m) => m.label ?? null), [null, null], "unknown until deliver records the id");
    rows.set(first.json.result.message_id, "reply");
    clock += 299_000;
    view = await pageView(port);
    assert.deepStrictEqual(view.messages.map((m) => m.label ?? null), ["reply", null]);
    clock += 2_000;
    view = await pageView(port);
    assert.deepStrictEqual(view.messages.map((m) => [m.label ?? null, m.labelSettled]), [["reply", true], [null, true]]);
  });
});

test("the activity line carries only the latest tick's time, cause prefix and counts, plus the configured quiet window", async () => {
  const tick = { _id: "t", at: new Date("2026-11-23T07:41:00Z"), cause: "lost_visibility:http_error:2026-11-23T07:40:00Z", openCount: 2, newCount: 1, pendingCount: 0, error: "secret-ish detail", read: { raw: 1 }, workId: "w", droppedCleared: 3 };
  await withStandIn({ activity: async () => tick, quietWindow: { quietHours: { start: "22:00", end: "07:00" }, utcOffsetMinutes: 120 } }, async ({ port }) => {
    const view = await pageView(port);
    assert.deepStrictEqual(view.activity, { at: "2026-11-23T07:41:00.000Z", cause: "lost_visibility", openCount: 2, newCount: 1, pendingCount: 0 });
    assert.deepStrictEqual(view.quietWindow, { quietHours: { start: "22:00", end: "07:00" }, utcOffsetMinutes: 120 });
  });
  await withStandIn({ activity: async () => null }, async ({ port }) => {
    assert.strictEqual((await pageView(port)).activity, null);
  });
});

test("a page on another site cannot reach the stand-in: foreign Host, foreign or missing Origin, cross-site fetches and browser calls to the Bot API are refused", async () => {
  await withStandIn({}, async ({ port }) => {
    const own = "http://127.0.0.1:" + port;
    const json = { "Content-Type": "application/json" };
    const refused = [
      ["rebound Host on the page view", "GET", "/ui/messages", { Host: "evil.example:" + port }],
      ["rebound Host on the Bot API", "POST", "/bot" + STAND_IN_TOKEN + "/getUpdates", { ...json, Host: "evil.example:" + port }],
      ["send without Origin", "POST", "/ui/send", { ...json }],
      ["send from another origin", "POST", "/ui/send", { ...json, Origin: "http://evil.example" }],
      ["send marked cross-site", "POST", "/ui/send", { ...json, Origin: own, "Sec-Fetch-Site": "cross-site" }],
      ["send as a form", "POST", "/ui/send", { "Content-Type": "text/plain", Origin: own, "Sec-Fetch-Site": "same-origin" }],
      ["Bot API from a browser (Origin)", "POST", "/bot" + STAND_IN_TOKEN + "/getUpdates", { ...json, Origin: own }],
      ["Bot API from a browser (Sec-Fetch-Site)", "POST", "/bot" + STAND_IN_TOKEN + "/getUpdates", { ...json, "Sec-Fetch-Site": "same-origin" }],
    ];
    for (const [name, method, path, headers] of refused) {
      const reply = await request(port, method, path, { body: method === "POST" ? JSON.stringify({ text: "pwned" }) : undefined, headers });
      assert.ok(reply.status === 403 || reply.status === 415, name + " got " + reply.status);
      assert.ok(!Object.keys(reply.headers).some((h) => h.startsWith("access-control-")), name + " sent a CORS header");
    }
    assert.strictEqual((await bot(port, "getUpdates", {})).json.result.length, 0, "nothing was queued");
    const local = await request(port, "GET", "/ui/messages", { headers: { Host: "localhost:" + port } });
    assert.strictEqual(local.status, 200, "localhost:<port> is the page's other own name");
    assert.strictEqual(local.headers["cache-control"], "no-store");
  });
});

test("a body over 1 MB gets 413 and is not kept; the stand-in still answers afterwards", async () => {
  await withStandIn({}, async ({ port }) => {
    const big = JSON.stringify({ text: "x".repeat(1024 * 1024) });
    const reply = await request(port, "POST", "/ui/send", { body: big, headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:" + port } });
    assert.strictEqual(reply.status, 413);
    assert.strictEqual((await bot(port, "getUpdates", {})).json.result.length, 0);
    assert.strictEqual((await bot(port, "getMe")).status, 200);
  });
});

test("the stand-in logs the method, status and count only: never a message text or a token", async () => {
  const lines = [];
  const logger = { log: (event, fields) => lines.push(JSON.stringify([event, fields])) };
  await withStandIn({ logger }, async ({ port }) => {
    await say(port, "my private question");
    await bot(port, "getUpdates", {});
    await bot(port, "sendMessage", { chat_id: STAND_IN_CHAT_ID, text: "my private answer" });
    await bot(port, "getMe", {}, "123:real-looking-token");
  });
  const all = lines.join("\n");
  assert.ok(lines.some((line) => line.includes('"function":"getUpdates"') && line.includes('"count":1')), all);
  assert.ok(lines.some((line) => line.includes('"function":"sendMessage"') && line.includes('"code":200')), all);
  for (const leak of ["private", STAND_IN_TOKEN, "real-looking-token"]) assert.ok(!all.includes(leak), "log holds " + leak);
});

test("the chat page is served with a strict CSP and nosniff, and renders text only through textContent", async () => {
  await withStandIn({}, async ({ port }) => {
    const page = await request(port, "GET", "/");
    assert.strictEqual(page.status, 200);
    assert.match(page.headers["content-type"], /^text\/html/);
    assert.strictEqual(
      page.headers["content-security-policy"],
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    );
    assert.strictEqual(page.headers["x-content-type-options"], "nosniff");
    assert.ok(!Object.keys(page.headers).some((h) => h.startsWith("access-control-")));
    assert.match(page.text, /<textarea/);
    assert.match(page.text, /textContent/);
    for (const sink of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval("]) assert.ok(!page.text.includes(sink), "page uses " + sink);
    assert.ok(!/<(script|link|img)[^>]+src=/i.test(page.text), "no external assets");

    await say(port, "<script>alert(1)</script>");
    assert.strictEqual((await pageView(port)).messages[0].text, "<script>alert(1)</script>", "text round-trips as a plain string");
  });
});

test("a failing store lookup answers 500 and leaves the runner up: Telegram's envelope on the Bot API, a detail on the page", async () => {
  const down = async () => {
    throw new Error("store down");
  };
  await withStandIn({ senderHint: down, activity: down }, async ({ port }) => {
    const sent = await bot(port, "sendMessage", { chat_id: STAND_IN_CHAT_ID, text: "hello" });
    assert.strictEqual(sent.status, 500);
    assert.deepStrictEqual(sent.json, { ok: false, error_code: 500, description: "Internal Server Error" });
    const page = await request(port, "GET", "/ui/messages");
    assert.strictEqual(page.status, 500);
    assert.strictEqual((await bot(port, "getMe")).status, 200, "still answering");
  });
});

test("every answer is no-store and nosniff, and a cross-site read of the chat is refused", async () => {
  await withStandIn({}, async ({ port }) => {
    for (const [method, path, headers] of [
      ["GET", "/ui/messages", {}],
      ["GET", "/ui/nothing", {}],
      ["GET", "/ui/messages", { Host: "evil.example:" + port }],
      ["POST", "/bot" + STAND_IN_TOKEN + "/getMe", {}],
    ]) {
      const reply = await request(port, method, path, { headers });
      assert.strictEqual(reply.headers["cache-control"], "no-store", method + " " + path);
      assert.strictEqual(reply.headers["x-content-type-options"], "nosniff", method + " " + path);
    }
    for (const site of ["cross-site", "same-site"]) {
      assert.strictEqual((await request(port, "GET", "/ui/messages", { headers: { "Sec-Fetch-Site": site } })).status, 403, site);
    }
    assert.strictEqual((await request(port, "GET", "/ui/messages", { headers: { "Sec-Fetch-Site": "same-origin" } })).status, 200);
    assert.strictEqual((await request(port, "GET", "/", { headers: { "Sec-Fetch-Site": "none" } })).status, 200, "typing the address");
  });
});

test("getUpdates returns at most 100 updates whatever limit asks for, Telegram's upper bound", async () => {
  await withStandIn({}, async ({ port }) => {
    for (let i = 0; i < 101; i++) await say(port, "m" + i);
    assert.strictEqual((await bot(port, "getUpdates", { limit: 1000 })).json.result.length, 100);
    assert.strictEqual((await bot(port, "getUpdates", {})).json.result.length, 100, "the default is 100");
  });
});

// The page's Approve and Reject. The gate is a stand-in here; the real one is writeGate.mjs.
function fakeGate() {
  const calls = [];
  const view = { id: "w-1", status: "awaiting_approval", tool: "create-collection", command: "create-collection {}", digest: "d1", expectedEffect: "Creates gate_probe.", sentinel: { verdict: "allow", reason: "additive" }, target: { projectId: "p", clusterName: "k", database: "s" } };
  return {
    calls,
    list: async () => [view],
    approve: async (id, digest) => (calls.push(["approve", id, digest]), digest === "d1" ? { ok: true, view: { ...view, status: "executed" } } : { ok: false, code: "changed", message: "The proposal changed." }),
    reject: async (id, digest) => (calls.push(["reject", id, digest]), { ok: true, view: { ...view, status: "rejected" } }),
    retry: async (...given) => (calls.push(["retry", ...given]), { ok: true, view: { ...view, status: "proposed" } }),
  };
}

const decide = (port, action, body, headers = {}) =>
  request(port, "POST", "/ui/writes/" + action, {
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:" + port, "Sec-Fetch-Site": "same-origin", ...headers },
  });

test("the page lists pending writes with their command, target, effect, Sentinel verdict and digest", async () => {
  const gate = fakeGate();
  await withStandIn({ writes: gate }, async ({ port }) => {
    const reply = await request(port, "GET", "/ui/writes");
    assert.strictEqual(reply.status, 200);
    assert.strictEqual(reply.json.writes[0].id, "w-1");
    assert.strictEqual(reply.json.writes[0].digest, "d1");
    assert.strictEqual(reply.headers["cache-control"], "no-store");
    assert.strictEqual((await request(port, "GET", "/ui/writes", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
    assert.strictEqual((await request(port, "GET", "/ui/writes", { headers: { Host: "evil.example:" + port } })).status, 403);
  });
});

test("Approve and Reject post {id, digest} to the gate and answer its outcome; a refused decision is a 409 with its reason", async () => {
  const gate = fakeGate();
  await withStandIn({ writes: gate }, async ({ port }) => {
    const approved = await decide(port, "approve", { id: "w-1", digest: "d1" });
    assert.strictEqual(approved.status, 200);
    assert.strictEqual(approved.json.view.status, "executed");
    const stale = await decide(port, "approve", { id: "w-1", digest: "old" });
    assert.strictEqual(stale.status, 409);
    assert.strictEqual(stale.json.detail, "The proposal changed.");
    assert.strictEqual((await decide(port, "reject", { id: "w-1", digest: "d1" })).json.view.status, "rejected");
    assert.deepStrictEqual(gate.calls, [["approve", "w-1", "d1"], ["approve", "w-1", "old"], ["reject", "w-1", "d1"]]);
  });
});

test("the decision endpoints carry /ui/send's origin checks: no Origin, another origin, cross-site, a form body and a rebound Host reach nothing", async () => {
  const gate = fakeGate();
  await withStandIn({ writes: gate }, async ({ port }) => {
    const own = "http://127.0.0.1:" + port;
    const json = { "Content-Type": "application/json" };
    const refused = [
      ["no Origin", { ...json }],
      ["another origin", { ...json, Origin: "http://evil.example" }],
      ["cross-site", { ...json, Origin: own, "Sec-Fetch-Site": "cross-site" }],
      ["a form body", { "Content-Type": "text/plain", Origin: own, "Sec-Fetch-Site": "same-origin" }],
      ["a rebound Host", { ...json, Origin: own, Host: "evil.example:" + port }],
    ];
    for (const action of ["approve", "reject"]) {
      for (const [name, headers] of refused) {
        const reply = await request(port, "POST", "/ui/writes/" + action, { body: JSON.stringify({ id: "w-1", digest: "d1" }), headers });
        assert.ok(reply.status === 403 || reply.status === 415, action + " " + name + " got " + reply.status);
      }
    }
    assert.deepStrictEqual(gate.calls, []);
  });
});

test("a decision without a string id and digest is a 400 and reaches nothing; with no gate the routes do not exist", async () => {
  const gate = fakeGate();
  await withStandIn({ writes: gate }, async ({ port }) => {
    for (const body of [{}, { id: "w-1" }, { id: 1, digest: "d1" }, { id: "w-1", digest: ["d1"] }]) assert.strictEqual((await decide(port, "approve", body)).status, 400);
    assert.deepStrictEqual(gate.calls, []);
  });
  await withStandIn({}, async ({ port }) => {
    assert.strictEqual((await request(port, "GET", "/ui/writes")).status, 404);
    assert.strictEqual((await decide(port, "approve", { id: "w-1", digest: "d1" })).status, 404);
  });
});

test("Approve hands the confirmed count of a near-total write to the gate beside the digest, and refuses one that is not a count", async () => {
  const gate = fakeGate();
  gate.approve = async (...given) => (gate.calls.push(["approve", ...given]), { ok: true, view: { id: "w-1", status: "executed" } });
  await withStandIn({ writes: gate }, async ({ port }) => {
    assert.strictEqual((await decide(port, "approve", { id: "w-1", digest: "d1", confirmMatched: 9999 })).status, 200);
    assert.deepStrictEqual(gate.calls, [["approve", "w-1", { digest: "d1", confirmMatched: 9999 }]]);
    for (const confirmMatched of ["9999", -1, 1.5, null, [9999]]) {
      assert.strictEqual((await decide(port, "approve", { id: "w-1", digest: "d1", confirmMatched })).status, 400, JSON.stringify(confirmMatched));
    }
    assert.strictEqual(gate.calls.length, 1);
  });
});

test("a failing gate answers 500 without its error text", async () => {
  const gate = { ...fakeGate(), approve: async () => { throw new Error("mongodb://user:pw@host"); } };
  await withStandIn({ writes: gate }, async ({ port }) => {
    const reply = await decide(port, "approve", { id: "w-1", digest: "d1" });
    assert.strictEqual(reply.status, 500);
    assert.doesNotMatch(reply.text, /pw@host/);
  });
});

// A just-enough DOM to run the page's own script: elements that keep children, text, attributes and listeners.
function fakeDom() {
  class Node_ {
    constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.listeners = {}; this.dataset = {}; this.style = {}; this.value = ""; this.hidden = false; this.disabled = false; this.className = ""; this._text = ""; this.parent = null; this.classList = { add() {}, remove() {} }; }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(""); }
    set textContent(v) { this._text = String(v); this.children = []; }
    append(...nodes) { for (const n of nodes) { const node = typeof n === "string" ? Object.assign(new Node_("#text"), { _text: n }) : n; node.parent = this; this.children.push(node); } }
    prepend(node) { node.parent = this; this.children.unshift(node); }
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); }
    setAttribute(k, v) { this.attrs[k] = v; }
    removeAttribute(k) { delete this.attrs[k]; }
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
    focus() { for (const fn of this.listeners.focus ?? []) fn({}); }
    showModal() { this.open = true; }
    close() { this.open = false; }
    getBoundingClientRect() { return this.box ?? { top: 0, bottom: 0, height: 0 }; }
    all(match, out = []) { for (const c of this.children) { if (match(c)) out.push(c); c.all(match, out); } return out; }
    querySelectorAll(sel) { return this.all((n) => (sel[0] === "." ? n.className.split(" ").includes(sel.slice(1)) : n.tag === sel)); }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
    get offsetWidth() { return 0; }
    get scrollHeight() { return 0; } get scrollTop() { return 0; } set scrollTop(v) {} get clientHeight() { return 0; }
  }
  const byId = new Map();
  const document = {
    getElementById: (id) => byId.get(id) ?? byId.set(id, new Node_("div")).get(id),
    createElement: (tag) => new Node_(tag),
    createTextNode: (t) => Object.assign(new Node_("#text"), { _text: String(t) }),
    addEventListener() {},
  };
  return { document, Node_, byId };
}

async function runPage(writes, onPost = () => ({ status: 200, body: { ok: true } }), { warning = null } = {}) {
  const { document } = fakeDom();
  let page;
  let messages;
  await withStandIn({ writes: { ...fakeGate(), warning } }, async ({ port }) => {
    page = (await request(port, "GET", "/")).text;
    messages = (await pageView(port));
  });
  const script = page.slice(page.indexOf("<script>") + 8, page.indexOf("</script>"));
  const posts = [];
  const keysSent = [];
  let status = 200;
  const fetch = async (url, init = {}) => {
    keysSent.push(init.headers?.["X-MongoDBot-Token"]);
    if (status !== 200) return { ok: false, status, json: async () => ({}) };
    if (url.startsWith("/ui/messages")) return { ok: true, json: async () => ({ ...messages, epoch: "e" }) };
    if (url === "/ui/writes" && !init.method) return { ok: true, status: 200, json: async () => ({ writes }) };
    posts.push([url, JSON.parse(init.body)]);
    const out = onPost(url);
    return { ok: out.status < 300, status: out.status, json: async () => out.body };
  };
  const timers = [];
  const location = { hash: "#token=page-key_1" };
  let now = 1000000;
  const context = vm.createContext({ document, fetch, location, setTimeout: (fn) => timers.push(fn), Date, JSON, Map, Set, TypeError, console, testClock: () => now, ResizeObserver: class { observe() {} } });
  vm.runInContext(script, context);
  vm.runInContext("clockNow = testClock", context);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  const el = (id) => document.getElementById(id);
  const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve)); };
  const view = {
    cardOf: (id) => el("writes-list").querySelectorAll("article").find((card) => card.querySelector("h3").textContent.includes("(" + id + ")")),
    open(id) { view.cardOf(id).querySelector("button").listeners.click[0]({}); },
    // Every part of the card lies whole in the view and takes the keyboard in turn, which counts as shown.
    readAll() {
      el("review-body").box = { top: 0, bottom: 5000, height: 5000 };
      el("review-body").querySelectorAll(".block").forEach((part, n) => {
        part.box = { top: n * 100, bottom: n * 100 + 90, height: 90 };
        part.focus();
      });
    },
    buttons: () => el("review-foot").querySelectorAll("button"),
    text: () => el("review-body").textContent + el("review-foot").textContent,
    async press(words) {
      now += 700;
      const button = view.buttons().find((item) => item.textContent === words);
      for (const fn of button.listeners.click) await fn({ detail: 0 });
      await settle();
    },
  };
  return { document, view, posts, keysSent, location, answerWith: (code) => (status = code), refresh: async () => { for (const fn of timers.splice(0)) await fn(); await new Promise((resolve) => setImmediate(resolve)); } };
}

const row = (over) => ({ id: "w-1", status: "awaiting_approval", tool: "create-collection", command: "create-collection {}", digest: "d1", expectedEffect: "Creates gate_probe.", sentinel: { verdict: "allow", reason: "additive" }, target: { projectId: "p", clusterName: "k", database: "s" }, ...over });

test("the page offers Review on a write waiting for the owner, whose view has Reject, Approve and the whole command; a refused one has neither", async () => {
  const { document, view } = await runPage([row({}), row({ id: "w-2", status: "refused", digest: "d2", reason: "outside the watched cluster", sentinel: null })]);
  const list = document.getElementById("writes-list");
  assert.strictEqual(list.querySelectorAll("article").length, 2);
  assert.deepStrictEqual(["w-1", "w-2"].map((id) => view.cardOf(id).querySelectorAll("button").map((b) => b.textContent)), [["Review"], ["Details"]]);
  assert.match(view.cardOf("w-1").textContent, /Waiting for your approval/);
  assert.match(view.cardOf("w-2").textContent, /Refused\. It will not run\./);
  view.open("w-1");
  view.readAll();
  assert.deepStrictEqual(view.buttons().map((b) => b.textContent), ["Reject", "Approve"]);
  for (const words of [/create-collection \{\}/, /Creates gate_probe/, /Sentinel check: allow/]) assert.match(view.text(), words);
  await view.press("Reject");
  await view.press("Close");
  view.open("w-2");
  assert.deepStrictEqual(view.buttons().map((b) => b.textContent), ["Close"]);
  assert.match(view.text(), /outside the watched cluster/);
  assert.strictEqual(document.getElementById("writes").hidden, false);
  assert.match(document.getElementById("writes-title").textContent, /1 change is waiting for you/);
});

test("a card's highlights (a new user's roles and clusters) are shown on their own lines, before the command", async () => {
  const { document, view } = await runPage([row({ tool: "atlas-create-db-user", highlights: [{ label: "Roles", text: '[{"roleName":"atlasAdmin","databaseName":"admin"}]' }, { label: "Clusters", text: '["k"]' }] })]);
  view.open("w-1");
  const body = document.getElementById("review-body");
  assert.deepStrictEqual(body.querySelectorAll(".highlight").map((node) => node.textContent), ['Roles[{"roleName":"atlasAdmin","databaseName":"admin"}]', 'Clusters["k"]']);
  assert.ok(body.textContent.indexOf("atlasAdmin") < body.textContent.indexOf("Exact command"), "roles come before the command");
});

test("every waiting card is shown, however many other rows the list holds", async () => {
  const rows = [];
  for (let i = 0; i < 8; i++) rows.push(row({ id: "r" + i, status: "refused", digest: "x" + i, sentinel: null, reason: "no" }));
  for (let i = 0; i < 7; i++) rows.push(row({ id: "a" + i, digest: "a" + i }));
  const { document } = await runPage(rows);
  const cards = document.getElementById("writes-list").querySelectorAll("article");
  assert.strictEqual(cards.filter((card) => /Waiting for your approval/.test(card.textContent)).length, 7);
  assert.strictEqual(cards.length, 7 + 5);
});

test("tapping Approve posts the id and the digest shown, once, and a refused tap says why in the view", async () => {
  const { view, posts } = await runPage([row({})], () => ({ status: 409, body: { detail: "The proposal changed since this page showed it." } }));
  view.open("w-1");
  view.readAll();
  await view.press("Approve");
  assert.deepStrictEqual(posts, [["/ui/writes/approve", { id: "w-1", digest: "d1" }]]);
  assert.match(view.text(), /The proposal changed since this page showed it\. Nothing was changed by this tap/);
  assert.deepStrictEqual(view.buttons().map((b) => b.textContent), ["Close"]);
});

test("a change Atlas accepted but no read confirmed never reads Done, and its open view stays as it ended", async () => {
  const pending = row({ tool: "atlas-delete-db-user" });
  const ended = { ...pending, status: "unconfirmed", result: "Atlas accepted the delete, but reading it back failed." };
  const listed = [pending];
  const { view, refresh } = await runPage(listed, () => ({ status: 200, body: { ok: true, view: ended } }));
  view.open("w-1");
  view.readAll();
  listed.splice(0, 1, ended);
  await view.press("Approve");
  await refresh();
  const headline = /Accepted by Atlas, not confirmed\. Check in Atlas\./;
  assert.match(view.cardOf("w-1").textContent, headline);
  assert.match(view.text(), headline);
  assert.doesNotMatch(view.cardOf("w-1").textContent + view.text(), /Done\./);
  assert.deepStrictEqual(view.cardOf("w-1").querySelectorAll("button").map((b) => b.textContent), ["Details"]);
  await view.press("Close");
  view.open("w-1");
  listed.splice(0, 1, { ...ended, result: "rewritten" });
  await refresh();
  await refresh();
  assert.doesNotMatch(view.text(), /rewritten/);
});

test("the page script keeps the CSP-safe rules: no HTML sinks, text only through textContent", async () => {
  const page = (await withStandIn({}, async ({ port }) => (await request(port, "GET", "/")).text));
  for (const sink of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval("]) assert.ok(!page.includes(sink), "page uses " + sink);
});

const post = (port, body) =>
  request(port, "POST", "/ui/send", {
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:" + port, "Sec-Fetch-Site": "same-origin" },
  });

test("identity: /ui/send with test true marks the Telegram message and the page row; the owner's own message carries no mark", async () => {
  await withStandIn({}, async ({ port }) => {
    assert.strictEqual((await post(port, { text: "mine" })).status, 200);
    assert.strictEqual((await post(port, { text: "a probe", test: true })).status, 200);
    assert.strictEqual((await post(port, { text: "mine too", test: false })).status, 200);
    const updates = (await bot(port, "getUpdates", {})).json.result;
    assert.deepStrictEqual(updates.map((u) => [u.message.text, u.message.test]), [["mine", undefined], ["a probe", true], ["mine too", undefined]]);
    assert.ok(!("test" in updates[0].message) && !("test" in updates[2].message));
    const rows = (await pageView(port)).messages;
    assert.deepStrictEqual(rows.map((m) => [m.from, m.text, m.test]), [["owner", "mine", undefined], ["owner", "a probe", true], ["owner", "mine too", undefined]]);
    assert.ok(!("test" in rows[0]));
    assert.deepStrictEqual(rows.map((m) => m.state), ["waiting", "waiting", "waiting"]);
  });
});

test("identity: /ui/send refuses a test mark that is not true or false with a 400 and queues nothing", async () => {
  await withStandIn({}, async ({ port }) => {
    for (const mark of ["true", 1, 0, null, {}, []]) {
      const reply = await post(port, { text: "hello", test: mark });
      assert.strictEqual(reply.status, 400, JSON.stringify(mark));
      assert.strictEqual(reply.json.detail, "test must be true or false");
    }
    assert.strictEqual((await bot(port, "getUpdates", {})).json.result.length, 0);
    assert.strictEqual((await pageView(port)).messages.length, 0);
  });
});

test("the write gate's standing warning reaches the page, and is absent when there is none", async () => {
  const warning = "cannot tell whether the write credential is the agent's; set ATLAS_MCP_CLIENT_ID in secrets.env";
  const { document } = await runPage([], undefined, { warning });
  const shown = document.getElementById("write-warning");
  assert.strictEqual(shown.hidden, false);
  assert.strictEqual(shown.textContent, "Warning: " + warning);
  const quiet = await runPage([], undefined, { warning: null });
  assert.strictEqual(quiet.document.getElementById("write-warning").hidden, true);
});

const SERVER_TEXT = 'User "u" created successfully with password: `Zq7-generated-Pw`.';

test("what the server answered to a new user is shown in the view after Approve and stays while the list is read again, also when newer rows push the card out", async () => {
  const pending = row({ tool: "atlas-create-db-user" });
  const done = { ...pending, status: "executed", result: "The user was created." };
  const listed = [pending];
  const { view, refresh } = await runPage(listed, () => ({ status: 200, body: { ok: true, view: { ...done, once: SERVER_TEXT } } }));
  view.open("w-1");
  view.readAll();
  listed.splice(0, 1, ...Array.from({ length: 6 }, (_, i) => row({ id: "n" + i, status: "refused", digest: "n" + i, sentinel: null, reason: "no" })), done);
  await view.press("Approve");
  await refresh();
  assert.ok(view.cardOf("w-1"), "the card is still there");
  assert.ok(view.text().includes(SERVER_TEXT));
  assert.match(view.text(), /It is not shown again/);
  assert.match(view.text(), /Done\. The change ran once\./);
});

test("Retry takes the card's id alone, from the page itself only, and each start has its own Bot API token", async () => {
  const gate = fakeGate();
  await withStandIn({ writes: gate }, async ({ port }) => {
    assert.strictEqual((await decide(port, "retry", { id: "w-1" })).status, 200);
    assert.strictEqual((await decide(port, "retry", {})).status, 400);
    assert.strictEqual((await decide(port, "retry", { id: "w-1" }, { Origin: "http://evil.example" })).status, 403);
    assert.deepStrictEqual(gate.calls, [["retry", "w-1"]]);
    assert.strictEqual((await bot(port, "getMe", {}, "local-stand-in")).status, 401, "the old fixed token opens nothing");
  });
  const fresh = (await import("./telegramStandIn.mjs?again")).STAND_IN_TOKEN;
  assert.match(STAND_IN_TOKEN, /^stand-in-[A-Za-z0-9_-]{32}$/);
  assert.notStrictEqual(fresh, STAND_IN_TOKEN);
});

test("every /ui route answers 401 without this start's key, and nothing is read, queued or decided", async () => {
  const gate = fakeGate();
  const earlier = await withStandIn({}, async (standIn) => standIn.token);
  await withStandIn({ writes: gate }, async ({ port, token }) => {
    assert.notStrictEqual(token, earlier, "each start has its own key");
    const own = { "Content-Type": "application/json", Origin: "http://127.0.0.1:" + port, "Sec-Fetch-Site": "same-origin" };
    const body = JSON.stringify({ text: "pwned", id: "w-1", digest: "d1" });
    for (const [method, route] of [["GET", "/ui/messages"], ["GET", "/ui/writes"], ["POST", "/ui/send"], ["POST", "/ui/writes/approve"], ["POST", "/ui/writes/reject"], ["POST", "/ui/writes/retry"], ["GET", "/ui/anything"]]) {
      for (const given of [null, "wrong", earlier, token.slice(1), token + "x"]) {
        const reply = await request(port, method, route, { token: given, headers: own, body: method === "POST" ? body : undefined });
        assert.strictEqual(reply.status, 401, method + " " + route + " " + given);
        assert.match(reply.json.detail, /chat-url/);
      }
    }
    assert.strictEqual((await request(port, "GET", "/ui/messages?token=" + token, { token: null })).status, 401, "the key is accepted in the header only");
    assert.deepStrictEqual(gate.calls, []);
    assert.strictEqual((await bot(port, "getUpdates", {})).json.result.length, 0);
    assert.strictEqual((await decide(port, "approve", { id: "w-1", digest: "d1" })).status, 200, "with the key the decision goes through");
  });
});

test("the page shell is served without the key and holds neither the key nor any data", async () => {
  await withStandIn({ writes: fakeGate() }, async ({ port, token, pageUrl, url }) => {
    await say(port, "a private question");
    const shell = await request(port, "GET", "/", { token: null });
    assert.strictEqual(shell.status, 200);
    for (const held of [token, "a private question", "w-1"]) assert.ok(!shell.text.includes(held), held);
    assert.strictEqual(pageUrl, url + "#token=" + token);
    assert.match(token, /^[A-Za-z0-9_-]{32,}$/);
  });
});

test("the page's address with its key is written readable by the owner alone, also over an older wider file, and read back", () => {
  const dir = scratchDir("chat-url-");
  try {
    const file = path.join(dir, "chat-url");
    writeFileSync(file, "old");
    chmodSync(file, 0o644);
    assert.strictEqual(writeChatUrl(dir, "http://127.0.0.1:8791/#token=abc_DEF-123"), file);
    assert.strictEqual(statSync(file).mode & 0o777, 0o600);
    assert.strictEqual(readFileSync(file, "utf8"), "http://127.0.0.1:8791/#token=abc_DEF-123\n");
    assert.strictEqual(readPageToken(file), "abc_DEF-123");
    writeFileSync(file, "http://127.0.0.1:8791/\n");
    assert.throws(() => readPageToken(file), /holds no key/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the page sends the key from its address on every request, follows a new one, and says what to do when it is refused", async () => {
  const { keysSent, location, answerWith, refresh, document } = await runPage([row({})]);
  assert.ok(keysSent.length >= 2 && keysSent.every((key) => key === "page-key_1"), JSON.stringify(keysSent));
  location.hash = "#token=page-key_2";
  keysSent.length = 0;
  await refresh();
  assert.ok(keysSent.every((key) => key === "page-key_2"), JSON.stringify(keysSent));
  answerWith(401);
  await refresh();
  assert.match(document.getElementById("banner-text").textContent, /Open the address in the chat-url file/);
});

test("the activity line also carries a wake's outcome and a failed read's kind, and only the known ones", async () => {
  let tick = { at: new Date("2026-11-23T07:41:00Z"), cause: "unknown", read: { kind: "auth", status: 401, detail: "secret-ish" } };
  await withStandIn({ activity: async () => tick }, async ({ port }) => {
    const shown = async () => (await pageView(port)).activity;
    assert.strictEqual((await shown()).readKind, "auth");
    assert.deepStrictEqual(Object.keys(await shown()).sort(), ["at", "cause", "newCount", "openCount", "pendingCount", "readKind"]);
    tick = { ...tick, read: { kind: "mongodb+srv://u:p@h" } };
    assert.strictEqual((await shown()).readKind, undefined);
    tick = { at: tick.at, cause: "wake", outcome: "not_admitted" };
    assert.strictEqual((await shown()).outcome, "not_admitted");
    tick = { at: tick.at, cause: "wake", outcome: "anything else" };
    assert.strictEqual((await shown()).outcome, undefined);
  });
});

test("a message the poll has taken reads picked up as soon as an answer is on the page, before the offset confirms it", async () => {
  const labels = new Map();
  await withStandIn({ senderHint: async () => true, labelOf: async (id) => labels.get(id) ?? null }, async ({ port }) => {
    const send = async (label) => {
      const sent = await bot(port, "sendMessage", { chat_id: STAND_IN_CHAT_ID, text: label });
      labels.set(sent.json.result.message_id, label);
    };
    const states = async () => (await pageView(port)).messages.filter((m) => m.from === "owner").map((m) => m.state);
    await say(port, "first");
    await send("reply");
    assert.deepStrictEqual(await states(), ["waiting"], "nothing has taken it yet");
    await bot(port, "getUpdates", {});
    assert.deepStrictEqual(await states(), ["waiting"], "the earlier reply is not after it was taken");
    await say(port, "second");
    await bot(port, "getUpdates", {});
    await send("finding");
    assert.deepStrictEqual(await states(), ["waiting", "waiting"], "a finding answers nobody");
    await send("reply");
    assert.deepStrictEqual(await states(), ["picked up", "picked up"]);
    await say(port, "third");
    assert.deepStrictEqual(await states(), ["picked up", "picked up", "waiting"]);
  });
});

test("when the page cannot read the runner the dot turns amber and the header says the checks are unknown, until it can again", async () => {
  const { document, answerWith, refresh } = await runPage([]);
  const header = () => [document.getElementById("dot").className, document.getElementById("activity").textContent];
  answerWith(500);
  await refresh();
  assert.deepStrictEqual(header(), ["dot stale", "Not connected: the state of the checks is unknown."]);
  assert.match(document.getElementById("banner-text").textContent, /HTTP 500/);
  assert.strictEqual(document.getElementById("empty").hidden, true, "an unread conversation is not called empty");
  answerWith(200);
  await refresh();
  assert.match(header()[1], /No check recorded yet/);
  assert.strictEqual(document.getElementById("empty").hidden, false);
});

test("progress and new conversation: the page view carries the running turns and which owner messages started a conversation", async () => {
  const startedAt = new Date("2026-11-23T07:00:00Z");
  const asked = [];
  let running = [];
  const conversationStarts = async (workIds) => (asked.push(workIds), workIds.slice(1).map((workId) => ({ workId, recap: 2 })));
  await withStandIn({ progress: () => running, conversationStarts }, async ({ port }) => {
    await say(port, "one");
    await say(port, "two");
    const updates = (await bot(port, "getUpdates")).json.result;
    let view = await pageView(port);
    assert.deepStrictEqual(view.progress, []);
    assert.deepStrictEqual(view.starts, [{ seq: view.messages[1].seq, recap: 2 }]);
    assert.deepStrictEqual(asked.at(-1), updates.map((u) => "work-chat-" + STAND_IN_CHAT_ID + ":" + u.update_id + ":" + u.message.message_id));
    running = [{ startedAt, step: null }, { startedAt, step: { text: "Reading indexes", at: startedAt } }];
    view = await pageView(port, 99);
    assert.deepStrictEqual(view.progress, [
      { startedAt: startedAt.toISOString(), step: null },
      { startedAt: startedAt.toISOString(), step: { text: "Reading indexes", at: startedAt.toISOString() } },
    ]);
    assert.strictEqual(view.starts.length, 1, "also for rows the page no longer asks about");
  });
});

test("a planted updateId 2**53 does not stop the next message", async () => {
  const trust = createTrust({ key: "k".repeat(64), now: () => 5000 });
  // The database of the probe: nothing the stand-in is given reads it.
  await withStandIn({ nextId: trust.nextUpdateId, firstUpdateId: 2 ** 53 }, async ({ port }) => {
    await say(port, "still there?");
    await say(port, "and now?");
    const { result } = (await bot(port, "getUpdates", { offset: 2 ** 60 })).json;
    assert.deepStrictEqual(result.map((item) => item.update_id), [5000, 5001]);
  });
});

test("the runner's own notices show once each on the page, marked as the runner's, whatever the outbox says", async () => {
  const trust = createTrust({ key: "k".repeat(64) });
  await withStandIn({ runnerNotices: trust.notices, labelOf: async () => "finding" }, async ({ port }) => {
    assert.deepStrictEqual((await pageView(port)).messages, []);
    trust.notice("message:update:1", "Runner notice: one");
    const seen = (await pageView(port)).messages;
    assert.deepStrictEqual(seen.map((m) => [m.from, m.text, m.label]), [["bot", "Runner notice: one", "runner"]]);
    trust.notice("message:update:1", "Runner notice: one again");
    assert.deepStrictEqual((await pageView(port, seen[0].seq)).messages, []);
    assert.strictEqual((await pageView(port)).messages.length, 1);
  });
});

// Put together here, so the release scan does not take it for a real one.
const SECRET_URI = "mongodb://app:" + "s3cret@192.0.2.7/shop";
const journalOf = (dir) => path.join(dir, "chat-journal.json");
const updatesOf = async (port, params = {}) => (await bot(port, "getUpdates", params)).json.result;
const clockFrom = (start) => {
  let at = start;
  return Object.assign(() => (at += 1500), { skip: (ms) => (at += ms) });
};
const NOON = Date.parse("2026-12-14T10:00:00Z");

test("a message accepted before a restart is given to the agent again as the same update, from a file only the owner reads", async () => {
  const journalDir = scratchDir("journal-");
  const now = clockFrom(NOON);
  let next = 100;
  const options = { journalDir, now, nextId: () => next++ };
  const before = await withStandIn(options, async ({ port }) => {
    await say(port, "drop nothing, only look at " + SECRET_URI);
    await post(port, { text: "a probe", test: true });
    return updatesOf(port);
  });
  assert.strictEqual(statSync(journalOf(journalDir)).mode & 0o777, 0o600);
  await withStandIn(options, async ({ port }) => {
    assert.deepStrictEqual(await updatesOf(port), before);
    assert.deepStrictEqual((await pageView(port)).messages.map((m) => [m.seq, m.text, m.state]), [[1, before[0].message.text, "waiting"], [2, "a probe", "waiting"]]);
    await say(port, "and now?");
    const [, , added] = await updatesOf(port);
    assert.ok(added.message.message_id > before[1].message.message_id, "a new message takes no number the journal holds");
    assert.deepStrictEqual((await pageView(port, 2)).messages.map((m) => m.seq), [3]);
  });
});

test("what was delivered to the page is there after a restart with its label, its secrets masked in the file, and a runner notice is not repeated", async () => {
  const journalDir = scratchDir("journal-");
  const notices = [{ cause: "own", text: "Runner notice: the real one", at: Date.now() }];
  const options = { journalDir, runnerNotices: () => notices, senderHint: async () => true, labelOf: async () => "reply" };
  const before = await withStandIn(options, async ({ port }) => {
    await bot(port, "sendMessage", { chat_id: STAND_IN_CHAT_ID, text: "the brief: " + SECRET_URI });
    return (await pageView(port)).messages;
  });
  assert.doesNotMatch(readFileSync(journalOf(journalDir), "utf8"), /s3cret/);
  await withStandIn({ ...options, senderHint: async () => false, labelOf: async () => assert.fail("a settled label is not asked for again") }, async ({ port }) => {
    const after = (await pageView(port)).messages;
    assert.deepStrictEqual(after.map((m) => [m.seq, m.from, m.label, m.at]), before.map((m) => [m.seq, m.from, m.label, m.at]));
    assert.deepStrictEqual(after.map((m) => m.label), ["reply", "runner"]);
    assert.match(after[0].text, /^the brief: mongodb:\/\/app:/);
    const sent = await bot(port, "sendMessage", { chat_id: STAND_IN_CHAT_ID, text: "next" });
    assert.strictEqual(sent.json.result.message_id, 2);
  });
});

test("a message that cannot be written down is not taken, and nothing of it is kept", async () => {
  const journalDir = path.join(scratchDir("journal-"), "gone");
  await withStandIn({ journalDir }, async ({ port }) => {
    const refused = await say(port, "hello");
    assert.strictEqual(refused.status, 500);
    assert.match(refused.json.detail, /could not record the message/);
    assert.strictEqual((await bot(port, "sendMessage", { chat_id: STAND_IN_CHAT_ID, text: "a brief" })).status, 500);
    assert.deepStrictEqual(await updatesOf(port), []);
    assert.deepStrictEqual((await pageView(port)).messages, []);
  });
});

test("a message the poll has confirmed is not given to the agent again after a restart, and stays in the chat", async () => {
  const journalDir = scratchDir("journal-");
  let next = 100;
  const options = { journalDir, nextId: () => next++ };
  await withStandIn(options, async ({ port }) => {
    await say(port, "one");
    await say(port, "two");
    await updatesOf(port, { offset: 101 });
  });
  await withStandIn(options, async ({ port }) => {
    assert.deepStrictEqual((await updatesOf(port)).map((u) => u.update_id), [101]);
    assert.deepStrictEqual((await pageView(port)).messages.map((m) => [m.text, m.state]), [["one", "picked up"], ["two", "waiting"]]);
  });
});

test("an unconfirmed message more than a day old is not given to the agent again, and the owner is told once", async () => {
  const journalDir = scratchDir("journal-");
  const now = clockFrom(NOON);
  const told = [];
  const options = { journalDir, now, addNotice: (cause, text) => told.push([cause, text]) };
  await withStandIn(options, async ({ port }) => {
    await say(port, "restart " + SECRET_URI + " tonight");
  });
  now.skip(24 * 60 * 60 * 1000);
  for (const start of [1, 2]) {
    await withStandIn(options, async ({ port }) => {
      assert.deepStrictEqual(await updatesOf(port), [], "start " + start);
      assert.deepStrictEqual((await pageView(port)).messages.map((m) => m.state), ["not taken"]);
    });
  }
  assert.strictEqual(told.length, 1);
  assert.match(told[0][0], /^chat_not_taken:/);
  assert.match(told[0][1], /^Runner notice: .*"restart mongodb:\/\/app:.*does not give it to the agent again.*send it again/);
  assert.doesNotMatch(told[0][1], /s3cret/);
});

test("a message the poll stored before the runner stopped is not called lost, however old, and is not given again", async () => {
  const journalDir = scratchDir("journal-");
  const now = clockFrom(NOON);
  let next = 100;
  const options = { journalDir, now, nextId: () => next++, addNotice: () => assert.fail("nothing was lost") };
  await withStandIn(options, async ({ port }) => {
    await say(port, "one");
    await updatesOf(port);
  });
  now.skip(48 * 60 * 60 * 1000);
  await withStandIn({ ...options, storedBelow: 101 }, async ({ port }) => {
    assert.deepStrictEqual(await updatesOf(port), []);
    assert.deepStrictEqual((await pageView(port)).messages.map((m) => m.state), ["picked up"]);
  });
});

test("a page served while the agent is down leaves unsettled labels to be settled later", async () => {
  const journalDir = scratchDir("journal-");
  let clock = 1_000_000;
  const options = { journalDir, now: () => clock, senderHint: async () => true };
  await withStandIn({ ...options, labelOf: async () => null }, async ({ port }) => {
    await bot(port, "sendMessage", { chat_id: STAND_IN_CHAT_ID, text: "answer" });
  });
  clock += 3_600_000;
  await withStandIn({ journalDir, now: () => clock, unavailable: () => "the agent is down" }, async ({ port }) => {
    await pageView(port);
  });
  await withStandIn({ ...options, labelOf: async () => "reply" }, async ({ port }) => {
    assert.deepStrictEqual((await pageView(port)).messages.map((m) => m.label), ["reply"]);
  });
});

test("a journal that cannot be read is set aside and the owner is told, not overwritten", async () => {
  const journalDir = scratchDir("journal-");
  writeFileSync(journalOf(journalDir), "{ torn");
  const told = [];
  await withStandIn({ journalDir, addNotice: (cause, text) => told.push([cause, text]) }, async ({ port }) => {
    await say(port, "hello");
  });
  assert.strictEqual(readFileSync(journalOf(journalDir) + ".unreadable", "utf8"), "{ torn");
  assert.strictEqual(told.length, 1);
  assert.match(told[0][1], /could not read the chat history.*chat-journal\.json\.unreadable/);
});

test("after restart the local journal keeps the newest 500 messages in order", async () => {
  const options = { journalDir: scratchDir("journal-"), now: clockFrom(NOON) };
  await withStandIn(options, async ({ port }) => {
    for (let i = 1; i <= 501; i++) {
      const sent = await bot(port, "sendMessage", { chat_id: STAND_IN_CHAT_ID, text: "notice " + i });
      assert.strictEqual(sent.status, 200);
    }
  });
  await withStandIn(options, async ({ port }) => {
    const texts = [];
    let after = 0;
    while (texts.length <= 500) {
      const { messages } = await pageView(port, after);
      if (!messages.length) break;
      texts.push(...messages.map((entry) => entry.text));
      after = messages.at(-1).seq;
    }
    assert.deepStrictEqual(texts, Array.from({ length: 500 }, (_, i) => "notice " + (i + 2)));
  });
});
