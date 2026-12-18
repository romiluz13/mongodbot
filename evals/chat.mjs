// The chat page's own routes (packages/mongodbot-local/src/telegramStandIn.mjs): POST /ui/send, GET /ui/messages, GET /ui/writes.
// The page accepts a POST only with its own Origin and Sec-Fetch-Site same-origin, so a script sends exactly those, and
// every /ui/ route needs the key of the running runner (its chat-url file).

const NEW_CONVERSATION_NOTICE = "Started a new conversation.";
const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost):\d+$/;
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createChat({ base, token, fetch: fetchImpl = globalThis.fetch, sleep = sleepMs, now = Date.now }) {
  const origin = base.replace(/\/+$/, "");
  if (!LOOPBACK.test(origin)) throw new Error("the chat page is a loopback page: use http://127.0.0.1:<port> (got " + base + ")");
  const sameSite = { Origin: origin, "Sec-Fetch-Site": "same-origin", ...(token ? { "X-MongoDBot-Token": token } : {}) };

  function expectOk(response, what) {
    if (response.status === 401) throw new Error(what + " answered 401: the key is missing or from an earlier start (--token-file names the runner's chat-url file)");
    if (!response.ok) throw new Error(what + " answered " + response.status);
    return response;
  }
  const json = async (response, what) => expectOk(response, what).json();
  const messagesAfter = async (after) => (await json(await fetchImpl(origin + "/ui/messages?after=" + after, { headers: sameSite }), "GET /ui/messages")).messages;

  async function latestSeq() {
    let cursor = 0;
    for (;;) {
      const page = await messagesAfter(cursor);
      if (page.length === 0) return cursor;
      cursor = page[page.length - 1].seq;
    }
  }

  // The page's replies do not say which question they answer, so a question that timed out leaves its reply pending:
  // the next question waits for it (up to its own timeout) and starts after it.
  let pendingAfter = null;

  async function drainLateReply(timeoutMs, pollMs) {
    const deadline = now() + timeoutMs;
    while (now() < deadline) {
      const page = await messagesAfter(pendingAfter);
      if (page.some((message) => message.from === "bot" && message.labelSettled && message.label === "reply")) break;
      await sleep(pollMs);
    }
    pendingAfter = null;
  }

  // Everything a script sends is a test message: it runs as the test user and stays out of the owner's memory.
  async function send(text) {
    const sent = await fetchImpl(origin + "/ui/send", { method: "POST", headers: { ...sameSite, "Content-Type": "application/json" }, body: JSON.stringify({ text, test: true }) });
    expectOk(sent, "POST /ui/send");
  }

  // The poll handles /new in its queue order (atlas-app lib/poll/pollCore.js), so once the notice is on the page every
  // earlier question's turn has ended and no reply of one is still to be waited for.
  async function newConversation({ timeoutMs = 240_000, pollMs = 2_000 } = {}) {
    const baseline = await latestSeq();
    await send("/new");
    const deadline = now() + timeoutMs;
    for (;;) {
      const page = await messagesAfter(baseline);
      if (page.some((message) => message.from === "bot" && message.text === NEW_CONVERSATION_NOTICE)) break;
      if (now() >= deadline) throw new Error('/new got no "' + NEW_CONVERSATION_NOTICE + '" notice before the timeout');
      await sleep(pollMs);
    }
    pendingAfter = null;
  }

  async function ask(text, { timeoutMs = 240_000, pollMs = 2_000 } = {}) {
    if (pendingAfter !== null) await drainLateReply(timeoutMs, pollMs);
    const baseline = await latestSeq();
    await send(text);
    const deadline = now() + timeoutMs;
    for (;;) {
      const page = await messagesAfter(baseline);
      const mine = page.find((message) => message.from === "owner" && message.text === text);
      const answer = mine && page.find((message) => message.seq > mine.seq && message.from === "bot" && message.labelSettled && message.label === "reply");
      if (answer) return { reply: answer.text, seq: answer.seq, timedOut: false };
      if (now() >= deadline) {
        pendingAfter = mine ? mine.seq : baseline;
        return { reply: null, seq: null, timedOut: true };
      }
      await sleep(pollMs);
    }
  }

  // A message MongoDBot sent on its own: the page labels an unsolicited result "finding".
  async function latestFinding({ withinMs = 24 * 60 * 60 * 1000 } = {}) {
    let latest = null;
    let cursor = 0;
    for (;;) {
      const page = await messagesAfter(cursor);
      if (page.length === 0) return latest;
      for (const message of page) if (message.from === "bot" && message.label === "finding" && message.at >= now() - withinMs) latest = message.text;
      cursor = page[page.length - 1].seq;
    }
  }

  async function writes() {
    const response = await fetchImpl(origin + "/ui/writes", { headers: sameSite });
    if (response.status === 404) return null;
    return (await json(response, "GET /ui/writes")).writes;
  }

  return { ask, newConversation, writes, latestSeq, latestFinding };
}
