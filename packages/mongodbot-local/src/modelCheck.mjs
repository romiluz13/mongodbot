// Whether the agent's model still takes calls. The agent falls back to its backup without saying so, and a spending
// limit or a revoked key lasts until the owner acts, so the health check asks for one token and tells them.
const ASK = {
  anthropic: (model, apiKey) => ({
    url: "https://api.anthropic.com/v1/messages",
    headers: { "x-api-key": apiKey, "anthropic-version": "2026-10-21" },
    body: { model, max_tokens: 1, messages: [{ role: "user", content: "ok" }] },
  }),
  google: (model, apiKey) => ({
    url: "https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent",
    headers: { "x-goog-api-key": apiKey },
    body: { contents: [{ role: "user", parts: [{ text: "ok" }] }], generationConfig: { maxOutputTokens: 1 } },
  }),
};
const KEYS = { anthropic: "ANTHROPIC_API_KEY", google: "GEMINI_API_KEY" };
const MODEL = /^(anthropic|google)\/([\w.-]+)$/;

// The names and the defaults are those of agents/mongodbot/src/agent_mongodbot/config.ts.
export function modelSettings(env) {
  const set = (name) => (env[name]?.trim() && env[name].trim() !== "none" ? env[name].trim() : "");
  const model = set("MONGODBOT_MODEL") || (!set("ANTHROPIC_API_KEY") && set("GEMINI_API_KEY") ? "google/gemini-4-hydrogen" : "anthropic/claude-haiku-5-5");
  const provider = MODEL.exec(model)?.[1];
  const apiKey = provider ? set(KEYS[provider]) : "";
  // The agent offers a backup only with that provider's own key.
  const backup = set("MONGODBOT_BACKUP_MODEL");
  const backupProvider = MODEL.exec(backup)?.[1];
  const backupKey = backupProvider ? set(KEYS[backupProvider]) : "";
  return apiKey ? { model, apiKey, ...(backupKey ? { backup, backupKey } : { backup: null }) } : null;
}

export async function probeModel({ model, apiKey, fetch: send = globalThis.fetch, timeoutMs = 15000 }) {
  const [, provider, name] = MODEL.exec(model);
  const { url, headers, body } = ASK[provider](name, apiKey);
  try {
    const reply = await send(url, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    if (reply.ok) return { state: "ok" };
    if (![400, 401, 402, 403, 404].includes(reply.status)) return { state: "unknown", why: "the provider answered HTTP " + reply.status };
    const answer = await reply.json().catch(() => ({}));
    return { state: "refused", status: reply.status, reason: String(answer?.error?.message ?? "no reason given").replaceAll(apiKey, "***").slice(0, 300) };
  } catch (error) {
    return { state: "unknown", why: "the check did not get an answer (" + error.name + ")" };
  }
}

// The backup is called only when it is needed: until then nothing says it would answer.
export async function checkModel({ model, apiKey, backup, backupKey }, options = {}) {
  const found = await probeModel({ model, apiKey, ...options });
  const backupState = found.state === "refused" && backup ? await probeModel({ model: backup, apiKey: backupKey, ...options }) : undefined;
  return { ...found, model, backup, ...(backupState ? { backupState } : {}) };
}

export function backupText({ backup, backupState }) {
  if (!backup) return "No backup model is set, so until it is put right nothing can be answered.";
  if (backupState?.state === "ok") return "Until it is put right, the backup " + backup + " answers instead.";
  if (backupState?.state === "refused") return "The backup " + backup + " refused a test call too (HTTP " + backupState.status + ": " + backupState.reason + "), so nothing can be answered.";
  return "The backup " + backup + " could not be checked, so your messages may be getting no answer.";
}

export function modelText({ model, status, reason, backup, backupState }) {
  return (
    "MongoDBot's model " + model + " refused a test call (HTTP " + status + ": " + reason + "). " +
    backupText({ backup, backupState }) +
    " Check the key and the spending limit at the provider."
  );
}
