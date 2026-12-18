import assert from "node:assert/strict";
import test from "node:test";

import { createTelegramStandIn, STAND_IN_CHAT_ID, STAND_IN_TOKEN } from "../packages/mongodbot-local/src/telegramStandIn.mjs";
import { createChat } from "./chat.mjs";

const keys = new Map();
const chatAt = (base) => createChat({ base, token: keys.get(base) });

// The real chat page server, on a loopback port the OS picks, with the runner's store replaced by fakes.
async function withStandIn(options, body) {
  const standIn = await createTelegramStandIn({ port: 0, senderHint: async () => true, labelOf: async () => "reply", ...options });
  try {
    keys.set("http://127.0.0.1:" + standIn.port, standIn.token);
    await body(standIn, "http://127.0.0.1:" + standIn.port);
  } finally {
    await standIn.close();
  }
}

const botSays = (base, text) =>
  fetch(base + "/bot" + STAND_IN_TOKEN + "/sendMessage", {
    method: "POST",
    body: JSON.stringify({ chat_id: STAND_IN_CHAT_ID, text }),
  });

test("ask sends through /ui/send with the page's own Origin and returns the reply that follows", async () => {
  await withStandIn({}, async (_standIn, base) => {
    await botSays(base, "an old reply from before the question");
    const chat = chatAt(base);
    const asked = chat.ask("hello", { timeoutMs: 5000, pollMs: 20 });
    setTimeout(() => botSays(base, "the answer"), 100);
    const outcome = await asked;
    assert.equal(outcome.reply, "the answer");
    assert.equal(outcome.timedOut, false);
  });
});

test("a notice or finding that lands first is skipped; only a reply-labelled message answers", async () => {
  let n = 0;
  await withStandIn({ labelOf: async () => (++n === 1 ? "finding" : "reply") }, async (_standIn, base) => {
    const chat = chatAt(base);
    const asked = chat.ask("hello", { timeoutMs: 5000, pollMs: 20 });
    setTimeout(() => botSays(base, "an unsolicited finding").then(() => botSays(base, "the reply")), 80);
    assert.equal((await asked).reply, "the reply");
  });
});

test("no reply before the timeout gives reply null and timedOut true", async () => {
  await withStandIn({}, async (_standIn, base) => {
    const outcome = await chatAt(base).ask("anyone there?", { timeoutMs: 250, pollMs: 20 });
    assert.equal(outcome.reply, null);
    assert.equal(outcome.timedOut, true);
  });
});

test("the page refusing the send is reported as an error, not a timeout", async () => {
  await withStandIn({}, async (_standIn, base) => {
    await assert.rejects(chatAt(base).ask("   ", { timeoutMs: 250, pollMs: 20 }), /400/);
  });
});

test("writes() lists the proposals the page shows, or null when the page has no write routes", async () => {
  await withStandIn({}, async (_standIn, base) => assert.equal(await chatAt(base).writes(), null));
  const rows = [{ id: "w-1", tool: "insert-many", arguments: { database: "sandbox_scratch" } }];
  await withStandIn({ writes: { list: async () => rows } }, async (_standIn, base) => assert.deepEqual(await chatAt(base).writes(), rows));
});

test("a base that is not loopback http is refused before anything is sent", () => {
  assert.throws(() => createChat({ base: "https://example.com", token: "k" }), /loopback/);
});

test("a reply that arrives after its question timed out is not taken as the next question's reply", async () => {
  await withStandIn({}, async (_standIn, base) => {
    const chat = chatAt(base);
    const first = await chat.ask("first question", { timeoutMs: 60, pollMs: 10 });
    assert.equal(first.timedOut, true);
    setTimeout(() => botSays(base, "late answer to the first question"), 30);
    const second = chat.ask("second question", { timeoutMs: 3000, pollMs: 10 });
    setTimeout(() => botSays(base, "answer to the second question"), 300);
    assert.equal((await second).reply, "answer to the second question");
  });
});

const NOTICE = "Started a new conversation.";

test("newConversation sends /new through the page and resolves only once the notice arrives", async () => {
  await withStandIn({}, async (_standIn, base) => {
    const chat = chatAt(base);
    let done = false;
    const started = chat.newConversation({ timeoutMs: 5000, pollMs: 10 }).then(() => (done = true));
    await new Promise((resolve) => setTimeout(resolve, 80));
    await botSays(base, "an unrelated notice");
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(done, false);
    await botSays(base, NOTICE);
    await started;
    const page = await fetch(base + "/ui/messages?after=0", { headers: { "X-MongoDBot-Token": keys.get(base) } }).then((r) => r.json());
    assert.deepEqual(page.messages.filter((m) => m.from === "owner").map((m) => m.text), ["/new"]);
  });
});

test("newConversation rejects when no notice arrives, an earlier conversation's notice included", async () => {
  await withStandIn({}, async (_standIn, base) => {
    await botSays(base, NOTICE);
    await assert.rejects(chatAt(base).newConversation({ timeoutMs: 150, pollMs: 20 }), /no "Started a new conversation\." notice/);
  });
});

test("after the notice the next question does not wait for a reply to a question that timed out before it", async () => {
  await withStandIn({}, async (_standIn, base) => {
    const chat = chatAt(base);
    assert.equal((await chat.ask("first question", { timeoutMs: 60, pollMs: 10 })).timedOut, true);
    setTimeout(() => botSays(base, NOTICE), 30);
    await chat.newConversation({ timeoutMs: 3000, pollMs: 10 });
    setTimeout(() => botSays(base, "answer to the second question"), 100);
    assert.equal((await chat.ask("second question", { timeoutMs: 1000, pollMs: 10 })).reply, "answer to the second question");
  });
});

test("identity: every question and /new is sent as a test message, so an eval never runs as the owner", async () => {
  await withStandIn({}, async (_standIn, base) => {
    const chat = chatAt(base);
    setTimeout(() => botSays(base, NOTICE), 30);
    await chat.newConversation({ timeoutMs: 3000, pollMs: 10 });
    setTimeout(() => botSays(base, "the answer"), 100);
    assert.equal((await chat.ask("hello", { timeoutMs: 3000, pollMs: 10 })).reply, "the answer");
    const queued = await fetch(base + "/bot" + STAND_IN_TOKEN + "/getUpdates", { method: "POST", body: "{}" }).then((r) => r.json());
    assert.deepEqual(queued.result.map((u) => [u.message.text, u.message.test]), [["/new", true], ["hello", true]]);
  });
});

test("a script without the page's key, or with another start's, reads and sends nothing", async () => {
  await withStandIn({ writes: { list: async () => [] } }, async (standIn, base) => {
    for (const token of [undefined, "stale-key"]) {
      const chat = createChat({ base, token });
      await assert.rejects(chat.latestSeq(), /401.*--token-file/);
      await assert.rejects(chat.writes(), /401/);
    }
    assert.equal((await chatAt(base).latestSeq()), 0);
  });
});

test("latestFinding returns the newest message MongoDBot sent on its own within the window, never a reply or a notice", async () => {
  let clock = Date.parse("2026-12-03T00:00:00Z");
  const labels = ["finding", "finding", "reply", "notice"];
  let n = 0;
  await withStandIn({ now: () => clock, labelOf: async () => labels[n++] }, async (_standIn, base) => {
    const chat = createChat({ base, token: keys.get(base), now: () => clock });
    assert.equal(await chat.latestFinding(), null);
    await botSays(base, "an older finding");
    clock += 60_000;
    await botSays(base, "the newest finding");
    await botSays(base, "a reply");
    await botSays(base, "a notice");
    assert.equal(await chat.latestFinding(), "the newest finding");
    clock += 25 * 60 * 60 * 1000;
    assert.equal(await chat.latestFinding(), null);
  });
});
