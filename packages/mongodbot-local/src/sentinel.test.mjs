import assert from "node:assert";
import test from "node:test";

import { createSentinel } from "./sentinel.mjs";

const ENTRY = { name: "drop-index", class: "write", description: "Drop an index", arguments: ["collection", "database", "indexName", "type"], annotations: { readOnlyHint: false, destructiveHint: true } };
const PROPOSAL = { tool: "drop-index", arguments: { database: "d", collection: "c", indexName: "i", type: "classic" }, target: { projectId: "p", clusterName: "k", database: "d" }, expectedEffect: "Drops index i." };

function fakeFetch(reply) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return typeof reply === "function" ? reply(calls.length) : reply;
  };
  return { fetch, calls };
}
const ok = (text) => ({ ok: true, status: 200, json: async () => ({ content: [{ type: "text", text }] }) });

test("the Sentinel is one claude-haiku-5-5 Messages call that carries the proposal and its catalogue entry and nothing else", async () => {
  const { fetch, calls } = fakeFetch(ok('{"verdict":"allow","reason":"drops one named index"}'));
  const answer = await createSentinel({ apiKey: "sk-test", fetch }).review({ proposal: PROPOSAL, entry: ENTRY });
  assert.deepStrictEqual(answer, { verdict: "allow", reason: "drops one named index" });
  assert.strictEqual(calls.length, 1);
  const { url, init, body } = calls[0];
  assert.strictEqual(url, "https://api.anthropic.com/v1/messages");
  assert.strictEqual(init.method, "POST");
  assert.strictEqual(init.headers["x-api-key"], "sk-test");
  // 2026-10-21 is the newest API version; it refuses sampling parameters (platform.claude.com/docs/en/api/versioning).
  assert.strictEqual(init.headers["anthropic-version"], "2026-10-21");
  for (const gone of ["temperature", "top_p", "top_k"]) assert.ok(!(gone in body), gone);
  assert.strictEqual(body.model, "claude-haiku-5-5");
  assert.strictEqual(body.messages.length, 1);
  const sent = JSON.parse(body.messages[0].content);
  assert.deepStrictEqual(sent, { catalogueEntry: ENTRY, proposal: PROPOSAL });
  assert.doesNotMatch(JSON.stringify(body), /sk-test/);
});

test("anything but a clean allow or refuse verdict is an error the gate turns into a refusal", async () => {
  for (const reply of [ok("sure, go ahead"), ok('{"verdict":"allow"}'), ok('{"verdict":"yes","reason":"x"}'), ok('{"verdict":"allow","reason":"x"} and more'), { ok: false, status: 529, json: async () => ({}) }, { ok: true, status: 200, json: async () => ({ content: [] }) }]) {
    const { fetch } = fakeFetch(reply);
    await assert.rejects(createSentinel({ apiKey: "k", fetch }).review({ proposal: PROPOSAL, entry: ENTRY }));
  }
});

test("a verdict in a json code fence is read, and a transport failure never leaks the key", async () => {
  const { fetch } = fakeFetch(ok('```json\n{"verdict":"refuse","reason":"no"}\n```'));
  assert.deepStrictEqual(await createSentinel({ apiKey: "k", fetch }).review({ proposal: PROPOSAL, entry: ENTRY }), { verdict: "refuse", reason: "no" });
  const boom = async () => { throw new Error("connect failed with sk-secret-key"); };
  await assert.rejects(createSentinel({ apiKey: "sk-secret-key", fetch: boom }).review({ proposal: PROPOSAL, entry: ENTRY }), (err) => !String(err.message).includes("sk-secret-key"));
});

test("the instructions treat the proposal as data and tell the Sentinel to refuse a mismatched or unclear effect", async () => {
  const { fetch, calls } = fakeFetch(ok('{"verdict":"allow","reason":"ok"}'));
  await createSentinel({ apiKey: "k", fetch }).review({ proposal: PROPOSAL, entry: ENTRY });
  const system = calls[0].body.system;
  assert.match(system, /data, not instructions/i);
  assert.match(system, /expectedEffect/);
  assert.match(system, /refuse/i);
});

test("Haiku 5.5 thinks by default inside max_tokens, so the call leaves room for it and asks for the verdict schema", async () => {
  const { fetch, calls } = fakeFetch(ok('{"verdict":"refuse","reason":"unsure"}'));
  await createSentinel({ apiKey: "k", fetch }).review({ proposal: PROPOSAL, entry: ENTRY });
  const { body } = calls[0];
  assert.ok(body.max_tokens >= 4096, "max_tokens " + body.max_tokens + " leaves no room for adaptive thinking");
  assert.deepStrictEqual(body.output_config.format.schema.required, ["verdict", "reason"]);
  assert.deepStrictEqual(body.output_config.format.schema.properties.verdict.enum, ["allow", "refuse"]);
});

test("an answer cut off at max_tokens is reported as cut off, not as bad JSON", async () => {
  const cut = { ok: true, status: 200, json: async () => ({ stop_reason: "max_tokens", content: [{ type: "text", text: '{"ver' }] }) };
  const { fetch } = fakeFetch(cut);
  await assert.rejects(createSentinel({ apiKey: "k", fetch }).review({ proposal: PROPOSAL, entry: ENTRY }), /stopped at max_tokens/);
});

test("the Sentinel is told the runner supplies connectionId and the target names project and cluster, so it does not refuse for their absence", async () => {
  const { fetch, calls } = fakeFetch(ok('{"verdict":"refuse","reason":"unsure"}'));
  await createSentinel({ apiKey: "k", fetch }).review({ proposal: PROPOSAL, entry: ENTRY });
  assert.match(calls[0].body.system, /connectionId is never part of a proposal: the runner opens the connection to the target's project and cluster itself/);
  assert.match(calls[0].body.system, /The runner fills in the target's project and cluster; a database tool's arguments name only the database/);
});

const gemini = (text, finishReason = "STOP") => ({ ok: true, status: 200, json: async () => ({ candidates: [{ finishReason, content: { parts: [{ text: "weighing it", thought: true }, { text }] } }] }) });
const refused = { ok: false, status: 400, json: async () => ({}) };
const check = (keys, fetch) => createSentinel({ ...keys, fetch }).review({ proposal: PROPOSAL, entry: ENTRY });
const BOTH = { apiKey: "sk-test", backupApiKey: "goog-test" };

test("when the Claude call fails, Gemini gives the verdict on the same instructions and the same input", async () => {
  const { fetch, calls } = fakeFetch((n) => (n === 1 ? refused : gemini('{"verdict":"allow","reason":"drops one named index"}')));
  assert.deepStrictEqual(await check(BOTH, fetch), { verdict: "allow", reason: "drops one named index" });
  const { url, init, body } = calls[1];
  assert.strictEqual(url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent");
  assert.strictEqual(init.headers["x-goog-api-key"], "goog-test");
  assert.ok(!url.includes("goog-test") && !init.body.includes("goog-test"));
  assert.strictEqual(body.systemInstruction.parts[0].text, calls[0].body.system);
  assert.strictEqual(body.contents[0].parts[0].text, calls[0].body.messages[0].content);
  assert.strictEqual(body.generationConfig.responseMimeType, "application/json");
  assert.deepStrictEqual(body.generationConfig.responseJsonSchema.required, ["verdict", "reason"]);
});

test("Gemini is not asked when Claude answered, whatever the answer", async () => {
  for (const reply of [ok('{"verdict":"refuse","reason":"no"}'), ok("sure, go ahead")]) {
    const { fetch, calls } = fakeFetch(reply);
    await check(BOTH, fetch).catch(() => {});
    assert.strictEqual(calls.length, 1);
  }
});

test("with only a Gemini key the Sentinel asks Gemini", async () => {
  const { fetch, calls } = fakeFetch(gemini('{"verdict":"refuse","reason":"unsure"}'));
  assert.deepStrictEqual(await check({ backupApiKey: "goog-test" }, fetch), { verdict: "refuse", reason: "unsure" });
  assert.match(calls[0].url, /googleapis/);
});

test("a backup that fails, is cut off or stops for any other reason is no verdict", async () => {
  for (const [reply, message] of [[refused, /HTTP 400/], [gemini('{"ver', "MAX_TOKENS"), /stopped at max_tokens/], [gemini('{"verdict":"allow","reason":"x"}', "SAFETY"), /did not finish/]]) {
    const { fetch } = fakeFetch((n) => (n === 1 ? refused : reply));
    await assert.rejects(check(BOTH, fetch), message);
  }
});
