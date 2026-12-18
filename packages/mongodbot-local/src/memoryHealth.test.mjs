import assert from "node:assert";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";

import { createLogger } from "./logger.mjs";
import { CANARY, probeMemorySearch, startMemoryHealth } from "./memoryHealth.mjs";
import { startServer, tempDir } from "./testSupport.mjs";

const MINUTE = 60000;
const START = Date.parse("2026-12-03T10:00:00Z");

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
};

function fakeClock() {
  let t = START;
  let next = 1;
  const timers = new Map();
  return {
    timers,
    now: () => t,
    setTimeout(fn, ms) {
      timers.set(next, { at: t + ms, fn });
      return next++;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    async advance(ms) {
      const end = t + ms;
      await flush();
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        timers.delete(due[0]);
        t = due[1].at;
        due[1].fn();
        await flush();
      }
      t = end;
    },
  };
}

const json = (status, body) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

// A memory server as seen from the probe. `search` and `write` may be replaced to answer otherwise.
function fakeMemory(clock, { stored = true, searchableAfter = 3000 } = {}) {
  const memory = {
    calls: [],
    visibleAt: stored ? 0 : null,
    search: () => json(200, { memories: memory.visibleAt !== null && clock.now() >= memory.visibleAt ? [{ id: "m1", content: CANARY, similarity_score: 0.99, embedding: null }] : [], count: 0 }),
    write: () => {
      if (searchableAfter !== null) memory.visibleAt = clock.now() + searchableAfter;
      return json(202, { operation_status: "queued" });
    },
    queue: () => json(200, { queued: 0, running: 0, claimable: 0, oldest_ready_age_seconds: null, sweep_lag_seconds: 30 }),
    queueReads: [],
    async fetch(url, options) {
      if (String(url).endsWith("/api/v1/worker/queueStats")) {
        memory.queueReads.push({ url: String(url), method: options.method, body: options.body, redirect: options.redirect });
        return memory.queue();
      }
      const call = { url: String(url), method: options.method, body: JSON.parse(options.body), redirect: options.redirect, at: clock.now(), signal: options.signal };
      memory.calls.push(call);
      const handler = call.url.endsWith("/api/v1/retrieval/semantic") ? memory.search : memory.write;
      const answer = handler(call);
      if (answer !== "hang") return answer;
      return new Promise((resolve, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }));
    },
    searches: () => memory.calls.filter((call) => call.url.endsWith("/api/v1/retrieval/semantic")),
    writes: () => memory.calls.filter((call) => call.url.endsWith("/api/v1/semantic")),
  };
  return memory;
}

function fakeStore() {
  const store = {
    doc: null,
    writes: [],
    async findOne({ _id }) {
      return store.doc && store.doc._id === _id ? { ...store.doc } : null;
    },
    async deleteOne({ _id }) {
      if (store.doc && store.doc._id === _id) store.doc = null;
    },
    async updateOne(filter, update, options) {
      assert.deepStrictEqual(options, { upsert: true });
      store.writes.push(update.$set);
      store.doc = { ...store.doc, ...filter, ...update.$set };
    },
  };
  return store;
}

const statusWith = (url) => ({ services: url ? [{ name: "memory-server", running: true, url }] : [] });

function agentDir(yaml = "name: mongodbot\nfeatures:\n    # needs VOYAGE_API_KEY\n    memory: true\n    deep_agent: true\n") {
  const tmp = tempDir();
  const dir = path.join(tmp.dir, "agent");
  mkdirSync(dir);
  if (yaml !== null) writeFileSync(path.join(dir, "agent.yaml"), yaml);
  return { dir, remove: tmp.remove };
}

function setup(options = {}) {
  const clock = fakeClock();
  const memory = fakeMemory(clock, options);
  const store = options.store ?? fakeStore();
  const lines = [];
  const env = {
    clock,
    memory,
    store,
    lines,
    url: "http://localhost:49211",
    statusReads: 0,
    start() {
      const agent = agentDir(options.yaml);
      try {
        env.health = startMemoryHealth({
          agentDir: agent.dir,
          collection: store,
          readStatus: options.readStatus ?? (async () => {
            env.statusReads++;
            return statusWith(env.url);
          }),
          fetch: memory.fetch,
          clock,
          logger: createLogger({ write: (line) => lines.push(line) }),
          canaryDir: options.canaryDir,
          tell: options.tell,
          serverLog: options.serverLog,
        });
      } finally {
        agent.remove();
      }
      return env.health;
    },
  };
  return env;
}

test("working: a search that finds the canary is recorded as ok, nothing is written, and the next probe is 30 minutes later", async () => {
  const env = setup();
  env.start();
  await env.clock.advance(0);
  assert.deepStrictEqual(env.store.doc, { _id: "memory_search", status: "ok", checkedAt: new Date(START), since: null, reason: null });
  assert.strictEqual(env.memory.writes().length, 0);
  const [search] = env.memory.searches();
  assert.strictEqual(search.url, "http://localhost:49211/api/v1/retrieval/semantic");
  assert.strictEqual(search.method, "POST");
  assert.strictEqual(search.redirect, "error", "a loopback server cannot redirect the probe elsewhere");
  assert.deepStrictEqual(search.body, { query: CANARY, org_id: "mongodbot-health", user_id: "mongodbot-health", project_id: "mongodbot-health", top_k: 5 });

  await env.clock.advance(30 * MINUTE - 1);
  assert.strictEqual(env.memory.searches().length, 1);
  await env.clock.advance(1);
  assert.strictEqual(env.memory.searches().length, 2);
  env.health.stop();
});

test("a missing canary is written once, after a successful search without it, and the probe searches again until it is found", async () => {
  const env = setup({ stored: false, searchableAfter: 5000 });
  env.start();
  await env.clock.advance(MINUTE);
  assert.deepStrictEqual(env.memory.calls.slice(0, 2).map((call) => call.url.replace("http://localhost:49211", "")), ["/api/v1/retrieval/semantic", "/api/v1/semantic"]);
  assert.strictEqual(env.memory.writes().length, 1);
  assert.deepStrictEqual(env.memory.writes()[0].body, { label: "mongodbot-health-canary", text: CANARY, org_id: "mongodbot-health", user_id: "mongodbot-health", project_id: "mongodbot-health", upsert: true });
  assert.ok(env.memory.searches().length > 2, "searched again while the write was queued");
  assert.strictEqual(env.store.doc.status, "ok");
  const searches = env.memory.searches().length;
  await env.clock.advance(MINUTE);
  assert.strictEqual(env.memory.searches().length, searches, "found: nothing more until the next round");
  env.health.stop();
});

test("a canary that never appears is written once, searched for up to 30 s, and is a failure", async () => {
  const env = setup({ stored: false, searchableAfter: null });
  env.start();
  await env.clock.advance(45000);
  assert.strictEqual(env.memory.writes().length, 1);
  assert.ok(env.memory.searches().every((call) => call.at - START <= 30000));
  assert.ok(env.memory.searches().at(-1).at - START >= 25000, "it kept looking for about 30 s");
  assert.match(env.lines.join("\n"), /memory_search ok=false reason=canary not found/);
  env.health.stop();
});

const REASONS = [
  ["no memory service", (env) => (env.url = undefined)],
  ["no memory service", (env) => (env.url = "http://memory.example.com:8081")],
  ["unreachable", (env) => (env.memory.search = () => Promise.reject(new TypeError("fetch failed")))],
  ["timeout", (env) => (env.memory.search = () => "hang")],
  ["status 500", (env) => (env.memory.search = () => json(500, { detail: "Failed to retrieve semantic memories" }))],
  ["status 429", (env) => (env.memory.search = () => json(429, { detail: "slow down" }))],
  ["bad answer", (env) => (env.memory.search = () => json(200, "<html>not json"))],
  ["bad answer", (env) => (env.memory.search = () => json(200, { count: 0 }))],
];

for (const [reason, arrange] of REASONS) {
  test("not working: two probes in a row that end in \"" + reason + "\" record that reason", async () => {
    const env = setup();
    arrange(env);
    env.start();
    await env.clock.advance(3 * MINUTE);
    assert.strictEqual(env.store.doc?.status, "not_working");
    assert.strictEqual(env.store.doc.reason, reason);
    assert.match(env.lines.join("\n"), new RegExp("memory_search ok=false reason=" + reason));
    env.health.stop();
  });
}

test("after a failed search nothing is written, and after a refused write there is no second write in that probe", async () => {
  const failed = setup({ stored: false });
  failed.memory.search = () => json(500, {});
  failed.start();
  await failed.clock.advance(5 * MINUTE);
  assert.strictEqual(failed.memory.writes().length, 0);
  failed.health.stop();

  const refused = setup({ stored: false });
  refused.memory.write = () => json(503, {});
  refused.start();
  await refused.clock.advance(59000);
  assert.strictEqual(refused.memory.writes().length, 1);
  assert.strictEqual(refused.memory.searches().length, 1);
  refused.health.stop();
});

test("however many probes run, the canary is written at most once in 30 minutes; a probe that may not write fails at once as \"canary not found\"", async () => {
  const env = setup({ stored: false, searchableAfter: null });
  env.start();
  await env.clock.advance(30 * MINUTE - 1);
  assert.strictEqual(env.memory.writes().length, 1);
  const probes = env.lines.filter((line) => line.includes("memory_search ok=false reason=canary not found")).length;
  assert.ok(probes > 20, "the searches keep the 60 s retry: " + probes);

  await env.clock.advance(3 * 60 * MINUTE);
  const written = env.memory.writes().map((call) => call.at);
  assert.ok(written.length >= 6 && written.length <= 8, String(written.length));
  written.slice(1).forEach((at, i) => assert.ok(at - written[i] >= 30 * MINUTE && at - written[i] < 32 * MINUTE, String(at - written[i])));
  const last = written.at(-1);
  const between = env.memory.searches().filter((call) => call.at > last + 60000);
  between.slice(1).forEach((call, i) => assert.strictEqual(call.at - between[i].at, MINUTE, "one search, no wait, when it may not write"));
  assert.strictEqual(env.store.doc.reason, "canary not found");
  env.health.stop();
});

test("a canary that turns up between two writes is found by the next search", async () => {
  const env = setup({ stored: false, searchableAfter: null });
  env.start();
  await env.clock.advance(5 * MINUTE);
  assert.strictEqual(env.store.doc.status, "not_working");
  env.memory.visibleAt = env.clock.now();
  await env.clock.advance(2 * MINUTE);
  assert.strictEqual(env.store.doc.status, "ok");
  assert.strictEqual(env.memory.writes().length, 1);
  env.health.stop();
});

test("a refused write uses up the 30 minutes too, and the probes that may not write keep naming the refusal, so the brief gives its fix", async () => {
  const env = setup({ stored: false });
  env.memory.write = () => json(503, { detail: "Semantic consolidation worker is unavailable" });
  env.start();
  await env.clock.advance(0);
  assert.match(env.lines[0], /memory_search ok=false reason=status 503$/);
  await env.clock.advance(10 * MINUTE);
  assert.strictEqual(env.memory.writes().length, 1);
  assert.strictEqual(env.store.doc.status, "not_working");
  assert.strictEqual(env.store.doc.reason, "status 503");
  // The next allowed write is taken: once it is queued, what is missing is the canary itself.
  env.memory.write = () => json(202, { operation_status: "queued" });
  await env.clock.advance(25 * MINUTE);
  assert.strictEqual(env.memory.writes().length, 2);
  assert.strictEqual(env.store.doc.reason, "canary not found");
  env.health.stop();
});

test("a status read that fails is \"no memory service\", and no request is made", async () => {
  const env = setup({ readStatus: async () => Promise.reject(new Error("agentengine: command not found")) });
  env.start();
  await env.clock.advance(3 * MINUTE);
  assert.strictEqual(env.store.doc.reason, "no memory service");
  assert.strictEqual(env.memory.calls.length, 0);
  env.health.stop();
});

test("the state turns not working only after two failures in a row, since the first; the retry is 60 s later; one success clears it", async () => {
  const env = setup();
  const working = env.memory.search;
  const broken = () => json(500, {});
  env.start();
  await env.clock.advance(0);
  assert.strictEqual(env.store.doc.status, "ok");

  env.memory.search = broken;
  await env.clock.advance(30 * MINUTE);
  const firstFailure = START + 30 * MINUTE;
  assert.strictEqual(env.store.doc.status, "ok", "one failure changes nothing");
  assert.strictEqual(env.lines.filter((line) => line.includes("ok=false")).length, 1, "but it is logged");

  await env.clock.advance(MINUTE - 1);
  assert.strictEqual(env.memory.searches().length, 2);
  await env.clock.advance(1);
  assert.deepStrictEqual(env.store.doc, { _id: "memory_search", status: "not_working", checkedAt: new Date(firstFailure + MINUTE), since: new Date(firstFailure), reason: "status 500" });

  env.memory.search = () => json(429, {});
  await env.clock.advance(MINUTE);
  assert.deepStrictEqual(env.store.doc, { _id: "memory_search", status: "not_working", checkedAt: new Date(firstFailure + 2 * MINUTE), since: new Date(firstFailure), reason: "status 429" });

  env.memory.search = working;
  await env.clock.advance(MINUTE);
  assert.deepStrictEqual(env.store.doc, { _id: "memory_search", status: "ok", checkedAt: new Date(firstFailure + 3 * MINUTE), since: null, reason: null });

  env.memory.search = broken;
  await env.clock.advance(30 * MINUTE);
  assert.strictEqual(env.store.doc.status, "ok", "the count started again after the success");
  env.memory.search = working;
  await env.clock.advance(MINUTE);
  env.memory.search = broken;
  await env.clock.advance(30 * MINUTE);
  assert.strictEqual(env.store.doc.status, "ok", "two failures with a success between them are not two in a row");
  env.health.stop();
});

test("a memory that stops working is told to the owner once per outage, and again for the next one", async () => {
  const told = [];
  const env = setup({ tell: (cause, text) => told.push([cause, text]) });
  const working = env.memory.search;
  env.start();
  await env.clock.advance(0);
  env.memory.search = () => json(500, {});
  await env.clock.advance(30 * MINUTE);
  assert.deepStrictEqual(told, [], "one failure says nothing");
  await env.clock.advance(MINUTE);
  await env.clock.advance(MINUTE);
  const first = "memory_not_working:" + new Date(START + 30 * MINUTE).toISOString();
  assert.deepStrictEqual([...new Set(told.map(([cause]) => cause))], [first]);
  assert.match(told[0][1], /^Runner notice: MongoDBot's memory is not working \(status 500\)/);
  assert.match(told[0][1], /VOYAGE_API_KEY/, "a server that answers 500 points at the embedding key, as the brief does");

  env.memory.search = working;
  await env.clock.advance(MINUTE);
  env.memory.search = () => json(500, {});
  await env.clock.advance(30 * MINUTE);
  await env.clock.advance(MINUTE);
  assert.notStrictEqual(told.at(-1)[0], first);
  env.health.stop();
});

test("a restarted runner keeps a stored not-working state and its since while the search still fails", async () => {
  const store = fakeStore();
  const since = new Date(START - 3 * 60 * MINUTE);
  store.doc = { _id: "memory_search", status: "not_working", checkedAt: new Date(START - MINUTE), since, reason: "status 500" };
  const env = setup({ store });
  env.memory.search = () => Promise.reject(new TypeError("fetch failed"));
  env.start();
  await env.clock.advance(0);
  assert.deepStrictEqual(env.store.doc, { _id: "memory_search", status: "not_working", checkedAt: new Date(START), since, reason: "unreachable" });
  env.health.stop();
});

test("the url is read again for each probe, so a stack restart on a new port is followed", async () => {
  const env = setup();
  env.start();
  await env.clock.advance(0);
  env.url = "http://localhost:50999";
  await env.clock.advance(30 * MINUTE);
  assert.deepStrictEqual(env.memory.searches().map((call) => call.url), ["http://localhost:49211/api/v1/retrieval/semantic", "http://localhost:50999/api/v1/retrieval/semantic"]);
  assert.strictEqual(env.statusReads, 2);
  env.health.stop();
});

test("a probe that hangs holds up neither the start nor the stop, never overlaps another, and records nothing after the stop", async () => {
  let statusSignal;
  const hung = setup({ readStatus: (signal) => new Promise(() => (statusSignal = signal)) });
  const health = hung.start();
  assert.strictEqual(health.stop(), undefined, "stop returns nothing to wait for");
  assert.strictEqual(statusSignal.aborted, true);
  assert.strictEqual(hung.clock.timers.size, 0);

  const env = setup();
  env.memory.search = () => "hang";
  env.start();
  await env.clock.advance(5000);
  assert.strictEqual(env.memory.searches().length, 1, "no second probe while one is in flight");
  env.health.stop();
  await env.clock.advance(60 * MINUTE);
  assert.strictEqual(env.memory.calls[0].signal.aborted, true);
  assert.strictEqual(env.memory.searches().length, 1);
  assert.strictEqual(env.clock.timers.size, 0);
  assert.strictEqual(env.store.writes.length, 0);
  assert.deepStrictEqual(env.lines, []);
});

test("a stop while the probe waits for its canary cancels the wait", async () => {
  const env = setup({ stored: false, searchableAfter: null });
  env.start();
  await env.clock.advance(5000);
  env.health.stop();
  const calls = env.memory.calls.length;
  await env.clock.advance(60 * MINUTE);
  assert.strictEqual(env.memory.calls.length, calls);
  assert.strictEqual(env.clock.timers.size, 0);
  assert.strictEqual(env.store.writes.length, 0);
});

test("turning memory off removes the stored state, so the brief stops naming a search nobody runs", async () => {
  const store = fakeStore();
  store.doc = { _id: "memory_search", status: "not_working", checkedAt: new Date(START), since: new Date(START), reason: "status 500" };
  const env = setup({ yaml: "features:\n    memory: false\n", store });
  assert.strictEqual(env.start(), null);
  await flush();
  assert.strictEqual(store.doc, null);
});

test("a write that got no answer is not a refusal: the next probes say the canary is not found, and their searches answered", async () => {
  const env = setup({ stored: false });
  env.memory.write = () => Promise.reject(new TypeError("fetch failed"));
  env.start();
  await env.clock.advance(0);
  assert.match(env.lines[0], /memory_search ok=false reason=unreachable$/);
  await env.clock.advance(2 * MINUTE);
  assert.strictEqual(env.store.doc.reason, "canary not found");
  env.health.stop();
});

test("nothing runs when the agent does not declare memory", async () => {
  for (const yaml of ["features:\n    memory: false\n", "features:\n    deep_agent: true\nmemory: true\n", "name: x\n", "features:\n    # memory: true\n", null]) {
    const env = setup({ yaml });
    assert.strictEqual(env.start(), null, String(yaml));
    await env.clock.advance(60 * MINUTE);
    assert.strictEqual(env.statusReads, 0);
    assert.strictEqual(env.memory.calls.length, 0);
    assert.strictEqual(env.store.writes.length, 0);
    assert.strictEqual(env.clock.timers.size, 0);
  }
});

test("no response body or error text reaches the log or the store", async () => {
  const secret = "al-SECRETBODY";
  for (const search of [() => json(500, { detail: secret }), () => json(200, secret + " not json"), () => json(200, { detail: secret }), () => Promise.reject(new TypeError(secret))]) {
    const env = setup();
    env.memory.search = search;
    env.start();
    await env.clock.advance(3 * MINUTE);
    assert.ok(!env.lines.join("\n").includes(secret), env.lines.join("\n"));
    assert.ok(!JSON.stringify(env.store.writes).includes(secret));
    env.health.stop();
  }
});

test("a store that cannot be written is logged by error name only, and the probes go on", async () => {
  const store = fakeStore();
  store.updateOne = async () => Promise.reject(Object.assign(new Error("connection string with a password"), { name: "MongoServerSelectionError" }));
  const env = setup({ store });
  env.start();
  await env.clock.advance(30 * MINUTE);
  assert.strictEqual(env.memory.searches().length, 2);
  assert.match(env.lines.join("\n"), /memory_search_store_error error=MongoServerSelectionError/);
  assert.ok(!env.lines.join("\n").includes("password"));
  env.health.stop();
});

test("with the real fetch against a loopback server: a canary is found, a redirect is not followed, and an abort ends a request the server never answers", async (t) => {
  const elsewhere = await startServer((req, res) => res.end("{}"));
  const server = await startServer((req, res) => {
    if (mode === "found") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ memories: [{ content: CANARY, embedding: null }], count: 1 }));
    if (mode === "redirect") return res.writeHead(307, { location: elsewhere.url + "/api/v1/retrieval/semantic" }).end();
  });
  t.after(() => Promise.all([server.close(), elsewhere.close()]));
  let mode = "found";
  const readStatus = async () => statusWith(server.url);
  assert.deepStrictEqual(await probeMemorySearch({ readStatus }), { ok: true });
  mode = "redirect";
  assert.deepStrictEqual(await probeMemorySearch({ readStatus }), { ok: false, reason: "unreachable" });
  assert.strictEqual(elsewhere.requests.length, 0);

  mode = "hang";
  const stopping = new AbortController();
  const probe = probeMemorySearch({ readStatus, signal: stopping.signal });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const started = Date.now();
  stopping.abort();
  await probe;
  assert.ok(Date.now() - started < 1000);
});

// The memory server's own openapi description of GET /api/v1/worker/queueStats (read from a running server, 0.11.17): `claimable` is
// the claim path's predicate, tasks waiting out a retry backoff are excluded from it, and 503 means no worker is configured.
const STALLS = [
  ["work that has waited 15 minutes to be taken", () => json(200, { queued: 3, running: 0, claimable: 3, oldest_ready_age_seconds: 900, sweep_lag_seconds: 20 })],
  ["a promotion sweep 15 minutes behind", () => json(200, { queued: 0, running: 0, claimable: 0, oldest_ready_age_seconds: null, sweep_lag_seconds: 900 })],
  ["no extraction worker", () => json(503, { detail: "no worker configured" })],
];

for (const [name, queue] of STALLS) {
  test("extraction: search works but " + name + " is recorded as stalled after two probes, and cleared when the queue moves", async () => {
    const env = setup();
    const moving = env.memory.queue;
    env.memory.queue = queue;
    env.start();
    await env.clock.advance(3 * MINUTE);
    assert.strictEqual(env.store.doc?.status, "not_working");
    assert.strictEqual(env.store.doc.reason, "extraction stalled");
    assert.match(env.lines.join("\n"), /memory_search ok=false reason=extraction stalled/);
    env.memory.queue = moving;
    await env.clock.advance(2 * MINUTE);
    assert.strictEqual(env.store.doc.status, "ok");
    env.health.stop();
  });
}

const NOT_STALLS = [
  ["tasks waiting out a retry", () => json(200, { queued: 2, running: 0, claimable: 0, delayed_retries: 2, oldest_ready_age_seconds: null, sweep_lag_seconds: 40 })],
  ["work just short of 15 minutes", () => json(200, { queued: 1, running: 1, claimable: 1, oldest_ready_age_seconds: 899, sweep_lag_seconds: 899 })],
  ["a server without the route", () => json(404, { detail: "Not Found" })],
  ["an answer that is not JSON", () => json(200, "<html>")],
];

for (const [name, queue] of NOT_STALLS) {
  test("extraction: " + name + " is not called a stall", async () => {
    const env = setup();
    env.memory.queue = queue;
    env.start();
    await env.clock.advance(3 * MINUTE);
    assert.strictEqual(env.store.doc.status, "ok");
    env.health.stop();
  });
}

test("extraction: the queue is read with a GET that sends nothing, on the url the search used, and not at all when the search fails", async () => {
  const env = setup();
  env.start();
  await env.clock.advance(0);
  assert.deepStrictEqual(env.memory.queueReads, [{ url: "http://localhost:49211/api/v1/worker/queueStats", method: "GET", body: undefined, redirect: "error" }]);
  assert.strictEqual(env.statusReads, 1);
  env.memory.search = () => json(500, {});
  await env.clock.advance(30 * MINUTE);
  assert.strictEqual(env.memory.queueReads.length, 1);
  env.health.stop();
});

const { readMemoryTrouble, memoryLine } = createRequire(import.meta.url)("../../../atlas-app/lib/gate/blindSpots.js");
const HOURS = 60 * MINUTE;

// A memory server that also takes conversation turns, and holds for the canary's own user what `extract` says it made of them.
function canaryServer(t, options = {}) {
  const tmp = tempDir();
  t.after(() => tmp.remove());
  const env = setup({ ...options, canaryDir: options.off ? undefined : tmp.dir });
  const server = { env, dir: tmp.dir, turns: [], asked: [], extract: () => [], turnAnswer: () => json(201, { id: "t1", session_id: "s", turn_seq: 1, acknowledged: true }) };
  const asBefore = env.memory.fetch;
  env.memory.fetch = async (url, request) => {
    const body = request.body === undefined ? undefined : JSON.parse(request.body);
    if (String(url).endsWith("/api/v1/stm/turns")) return (server.turns.push(body), server.turnAnswer());
    if (String(body?.user_id).startsWith("mongodbot-extraction-canary")) {
      server.asked.push(body);
      return server.searchAnswer?.() ?? json(200, { memories: server.extract(server.turns.filter((turn) => turn.user_id === body.user_id)).map((content) => ({ id: "mem-" + content, content })), count: 0 });
    }
    return asBefore(url, request);
  };
  server.token = (turn) => turn.session_id;
  return server;
}

const told = async (env) => {
  const trouble = await readMemoryTrouble({ memoryHealth: env.store }, env.clock.now());
  return trouble && memoryLine(trouble, { timeZone: "UTC" }, true);
};

test("the canary is off by default: no turn is ever written", async (t) => {
  const s = canaryServer(t, { off: true });
  s.env.start();
  await s.env.clock.advance(49 * HOURS);
  assert.deepStrictEqual(s.turns, []);
  assert.strictEqual(s.env.store.doc.status, "ok");
  s.env.health.stop();
});

test("with the canary on, one exchange a day is written under its own user, and one with no extracted memory in 30 minutes is told in the brief", async (t) => {
  const s = canaryServer(t);
  s.env.start();
  await s.env.clock.advance(0);
  assert.deepStrictEqual(s.turns.map((turn) => turn.role), ["user", "assistant"], "a user message with no reply is never extracted");
  const [asked, answered] = s.turns;
  assert.deepStrictEqual([asked.org_id, asked.user_id, asked.project_id], ["mongodbot-health", "mongodbot-extraction-canary-" + s.token(asked).slice("mdbcanary".length), "mongodbot-health"]);
  assert.strictEqual(asked.user_id, answered.user_id);
  assert.strictEqual(asked.session_id, answered.session_id);
  assert.strictEqual(s.token(asked), s.token(answered));
  await s.env.clock.advance(29 * MINUTE);
  assert.strictEqual(await told(s.env), null);
  await s.env.clock.advance(3 * MINUTE);
  const line = /^Memory extraction: failing since .*: MongoDBot's daily test exchange was not turned into a memory within 30 minutes\. Fix: .*memory\.extraction_llm/;
  assert.match(await told(s.env), line);
  assert.doesNotMatch(await told(s.env), /queue/);
  assert.match(s.env.lines.join("\n"), /memory_canary ok=false reason=no memory extracted/);
  await s.env.clock.advance(23 * HOURS);
  assert.strictEqual(s.turns.length, 2, "once a day");
  assert.match(await told(s.env), line, "still told while that day's canary yielded nothing");
  await s.env.clock.advance(HOURS);
  assert.strictEqual(s.turns.length, 4);
  assert.notStrictEqual(s.token(s.turns[2]), s.token(asked));
  assert.notStrictEqual(s.turns[2].user_id, asked.user_id);
  s.env.health.stop();
});

test("any memory the canary user gains counts, however it is worded, and clears an earlier failure", async (t) => {
  const s = canaryServer(t);
  let works = false;
  s.extract = (turns) => (works && turns.length > 0 ? ["The owner asked MongoDBot to keep a diagnostic code."] : []);
  s.env.start();
  await s.env.clock.advance(HOURS);
  assert.match(await told(s.env), /extraction/);
  works = true;
  await s.env.clock.advance(24 * HOURS);
  assert.strictEqual(s.env.store.doc.status, "ok");
  assert.strictEqual(await told(s.env), null);
  s.env.health.stop();
});

test("a memory that was there before the write is not one gained", async (t) => {
  const s = canaryServer(t);
  // One another scope shares with the canary's user: it is answered before the write as after it.
  s.extract = () => ["A note shared with every user of the project."];
  s.env.start();
  await s.env.clock.advance(HOURS);
  assert.match(await told(s.env), /extraction/);
  s.env.health.stop();
});

test("nothing is written while the canary user's memories cannot be read first", async (t) => {
  const s = canaryServer(t);
  s.searchAnswer = () => json(500, { detail: "no" });
  s.env.start();
  await s.env.clock.advance(HOURS);
  assert.deepStrictEqual(s.turns, []);
  s.searchAnswer = null;
  await s.env.clock.advance(HOURS);
  assert.strictEqual(s.turns.length, 2);
  s.env.health.stop();
});

test("after a restart the day's canary is not written again, nor judged before the runner has watched for 30 minutes", async (t) => {
  const s = canaryServer(t);
  s.env.start();
  await s.env.clock.advance(MINUTE);
  s.env.health.stop();
  await s.env.clock.advance(10 * HOURS);
  s.env.start();
  await s.env.clock.advance(29 * MINUTE);
  assert.strictEqual(s.turns.length, 2);
  assert.strictEqual(await told(s.env), null, "the memory server may only just be back");
  await s.env.clock.advance(3 * MINUTE);
  assert.match(await told(s.env), /extraction/);
  s.env.health.stop();
});

test("a canary turn the memory server refuses is told too, and is not sent again that day", async (t) => {
  const s = canaryServer(t);
  s.turnAnswer = () => json(422, { detail: "no" });
  s.env.start();
  await s.env.clock.advance(3 * HOURS);
  assert.strictEqual(s.turns.length, 1);
  assert.match(await told(s.env), /^Memory extraction: failing since .*: the memory server did not take MongoDBot's daily test exchange\. Fix: /);
  assert.match(s.env.lines.join("\n"), /memory_canary ok=false reason=status 422/);
  s.env.health.stop();
});

test("a test whose memory can never be searched is not left pending for ever", async (t) => {
  const s = canaryServer(t);
  s.env.start();
  await s.env.clock.advance(HOURS / 6);
  s.searchAnswer = () => json(500, { detail: "no" });
  await s.env.clock.advance(49 * HOURS);
  assert.strictEqual(s.env.store.doc.status, "not_working");
  assert.strictEqual(s.env.store.doc.reason, "canary not checked");
  s.env.health.stop();
});

test("a baseline that can never be read ends as not checked, not as passing", async (t) => {
  const s = canaryServer(t);
  s.searchAnswer = () => json(500, { detail: "no" });
  s.env.start();
  await s.env.clock.advance(49 * HOURS);
  assert.strictEqual(s.env.store.doc.status, "not_working");
  assert.strictEqual(s.env.store.doc.reason, "canary not checked");
  assert.deepStrictEqual(s.turns, []);
  s.env.health.stop();
});

test("a failed extraction test keeps the codes the memory server logged, and nothing it was remembering", async (t) => {
  const told = [];
  const since = [];
  const log = [
    '{"level":"INFO","message":"HTTP Request: POST \\"HTTP/1.1 200 OK\\""}',
    '{"level":"ERROR","message":"extraction failed: Error code: 429 - the owner prefers orders_private"}',
    'google.genai.errors.ClientError: 429 RESOURCE_EXHAUSTED',
    '{"level":"ERROR","message":"pymongo.errors.OperationFailure: orders_private","status_code": 503}',
    '{"level":"ERROR","message":"the owner watches collection AcmePayrollFailure and class BillingException, PaymentError"}',
  ].join("\n");
  const s = canaryServer(t, { tell: (cause, text) => told.push(text), serverLog: async (from) => (since.push(from), log) });
  s.env.start();
  await s.env.clock.advance(HOURS);
  // Every probe tells it under one cause, and the runner's queue keeps the first.
  assert.match(told[0], /Its log showed: 429, ClientError, RESOURCE_EXHAUSTED, OperationFailure, 503\./);
  // A collection or a class of the owner's can be named like an exception.
  assert.doesNotMatch(told[0] + s.env.lines.join("\n"), /orders_private|AcmePayrollFailure|BillingException|PaymentError/);
  assert.match(s.env.lines.join("\n"), /memory_server_errors.*429, ClientError/);
  assert.ok(s.env.clock.now() - since[0] <= 2 * HOURS, "only the log of this test's own window is read");
  s.env.health.stop();
});

test("a memory server log that cannot be read does not hold back the notice", async (t) => {
  const told = [];
  const s = canaryServer(t, { tell: (cause, text) => told.push(text), serverLog: async () => { throw new Error("docker is gone"); } });
  s.env.start();
  await s.env.clock.advance(HOURS);
  assert.ok(told.length > 0);
  assert.doesNotMatch(told[0], /Its log showed/);
  s.env.health.stop();
});

// A live memory model kept nothing from "my ... check code is X": it reads as a secret, and a memory model may refuse to
// store one, which told the owner that memory was broken while it worked.
test("the daily test exchange reads as an ordinary preference, not as something to keep secret", async (t) => {
  const s = canaryServer(t);
  s.env.start();
  await s.env.clock.advance(0);
  for (const turn of s.turns) {
    assert.doesNotMatch(turn.content, /code|key|password|secret|token|mdbcanary/i);
  }
  assert.equal(s.turns.length, 2);
  s.env.health.stop();
});
