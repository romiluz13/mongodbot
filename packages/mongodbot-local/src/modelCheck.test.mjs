import assert from "node:assert/strict";
import { test } from "node:test";
import { checkModel, modelSettings, modelText, probeModel } from "./modelCheck.mjs";

const reply = (status, body) => async () => new Response(JSON.stringify(body), { status });
const claude = { model: "anthropic/claude-haiku-5-5", apiKey: "sk-ant-secret" };

test("the model and its key are read as the agent reads them", () => {
  assert.deepStrictEqual(modelSettings({ ANTHROPIC_API_KEY: "sk-ant-secret" }), { ...claude, backup: null });
  assert.deepStrictEqual(modelSettings({ MONGODBOT_MODEL: "google/gemini-4-hydrogen", GEMINI_API_KEY: "g", MONGODBOT_BACKUP_MODEL: "none" }), { model: "google/gemini-4-hydrogen", apiKey: "g", backup: null });
  const { backup, backupKey } = modelSettings({ ANTHROPIC_API_KEY: "k", GEMINI_API_KEY: "g", MONGODBOT_BACKUP_MODEL: "google/gemini-4-hydrogen" });
  assert.deepStrictEqual([backup, backupKey], ["google/gemini-4-hydrogen", "g"]);
  assert.strictEqual(modelSettings({ ANTHROPIC_API_KEY: "k", MONGODBOT_BACKUP_MODEL: "google/gemini-4-hydrogen" }).backup, null);
  assert.strictEqual(modelSettings({ ANTHROPIC_API_KEY: "none" }), null);
  assert.strictEqual(modelSettings({ ANTHROPIC_API_KEY: "none", GEMINI_API_KEY: "g" }).model, "google/gemini-4-hydrogen");
});

test("a model that answers one token is fine, and no more than that is asked of it", async () => {
  let sent;
  const found = await probeModel({ ...claude, fetch: async (url, init) => ((sent = { url, body: JSON.parse(init.body) }), new Response("{}", { status: 200 })) });
  assert.deepStrictEqual(found, { state: "ok" });
  assert.strictEqual(sent.url, "https://api.anthropic.com/v1/messages");
  assert.strictEqual(sent.body.model, "claude-haiku-5-5");
  assert.strictEqual(sent.body.max_tokens, 1);
});

test("a refused key or a reached limit is a refusal in the provider's words, without the key", async () => {
  const message = "You have reached your specified API usage limits. You will regain access on 2027-01-01 at 00:00 UTC. key sk-ant-secret";
  const found = await probeModel({ ...claude, fetch: reply(400, { type: "error", error: { type: "invalid_request_error", message } }) });
  assert.deepStrictEqual(found, { state: "refused", status: 400, reason: message.replace("sk-ant-secret", "***") });
});

test("a busy or broken provider proves nothing", async () => {
  for (const status of [429, 500, 529]) assert.strictEqual((await probeModel({ ...claude, fetch: reply(status, {}) })).state, "unknown");
  assert.strictEqual((await probeModel({ ...claude, fetch: async () => Promise.reject(new TypeError("fetch failed")) })).state, "unknown");
});

test("the backup is called only when the model is refused, with its own key", async () => {
  const settings = modelSettings({ ANTHROPIC_API_KEY: "a", GEMINI_API_KEY: "g", MONGODBOT_BACKUP_MODEL: "google/gemini-4-hydrogen" });
  const asked = [];
  const fetch = (first) => async (url, init) => (asked.push(init.headers["x-goog-api-key"] ?? "anthropic"), new Response("{}", { status: url.includes("anthropic") ? first : 200 }));
  assert.strictEqual((await checkModel(settings, { fetch: fetch(200) })).backupState, undefined);
  assert.deepStrictEqual((await checkModel(settings, { fetch: fetch(400) })).backupState, { state: "ok" });
  assert.deepStrictEqual(asked, ["anthropic", "anthropic", "g"]);
});

test("the notice says the backup answers only when it was seen to", () => {
  const refused = { model: claude.model, status: 400, reason: "usage limit reached", backup: "google/gemini-4-hydrogen" };
  assert.match(modelText({ ...refused, backupState: { state: "ok" } }), /claude-haiku-5-5.*HTTP 400: usage limit reached.*google\/gemini-4-hydrogen answers/s);
  assert.match(modelText({ ...refused, backupState: { state: "refused", status: 403, reason: "key revoked" } }), /refused a test call too \(HTTP 403: key revoked\).*nothing can be answered/s);
  assert.match(modelText({ ...refused, backupState: { state: "unknown", why: "HTTP 529" } }), /could not be checked/);
  assert.match(modelText({ ...refused, backup: null }), /nothing can be answered/);
});
