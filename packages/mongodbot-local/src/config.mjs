import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { parseEnv } from "node:util";

import { localDir } from "./runnerDir.mjs";
import { STAND_IN_CHAT_ID, STAND_IN_TOKEN } from "./telegramStandIn.mjs";
import { zonedGateConfig } from "./zones.mjs";

export const LOCAL_DIR = localDir(process.env);
export const APP_DIR = path.resolve(import.meta.dirname, "../../../atlas-app");
export const AGENT_DIR = path.resolve(import.meta.dirname, "../../../agents/mongodbot");
export const DEFAULT_NODE10 = path.join(process.env.HOME ?? "", ".local/share/mise/installs/node/10.18.1/bin/node");
// The poll's own rule for who a run is, so the runner refuses at load exactly what the Function would refuse at its first tick.
const { pollIdentity } = createRequire(import.meta.url)(path.join(APP_DIR, "lib/poll/index.js"));
const { normalizeWorkload } = createRequire(import.meta.url)(path.join(APP_DIR, "lib/gate/workload.js"));
export const DEFAULT_SECRET_ENV = { telegramBotToken: "TELEGRAM_BOT_TOKEN", atlasSignalClientSecret: "ATLAS_SIGNAL_CLIENT_SECRET" };
// The runner's own keys for the write gate (the Sentinel's model call and the MCP credential that runs an approved
// write). They are returned apart from `secrets`, which is handed to the Functions' child as values. The agent's pair is
// listed so that neither half reaches a child; only its id is used, to tell whether the write credential is the agent's.
const WRITE_GATE_ENV = { anthropicApiKey: "ANTHROPIC_API_KEY", geminiApiKey: "GEMINI_API_KEY", writeClientId: "ATLAS_MCP_WRITE_CLIENT_ID", writeClientSecret: "ATLAS_MCP_WRITE_CLIENT_SECRET", agentClientId: "ATLAS_MCP_CLIENT_ID", agentClientSecret: "ATLAS_MCP_CLIENT_SECRET", removalClientId: "ATLAS_REMOVAL_CLIENT_ID", removalClientSecret: "ATLAS_REMOVAL_CLIENT_SECRET" };
// What the owner may give the runner's own MongoDB MCP server (localServer.mjs): returned apart, for that child alone.
const LOCAL_SERVER_ENV = { connectionString: "MDB_LOCAL_CONNECTION_STRING", apiClientId: "MDB_LOCAL_API_CLIENT_ID", apiClientSecret: "MDB_LOCAL_API_CLIENT_SECRET" };
const REQUIRED_VALUES = ["pollConfig", "gateConfig", "telegramChatId", "invokeConfig", "agentEngineClientId", "agentEngineClientSecret"];

const PLACEHOLDER = "<REPLACE:";

function placeholdersIn(value, at) {
  if (typeof value === "string") return value.includes(PLACEHOLDER) ? [at] : [];
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, item]) => placeholdersIn(item, at ? at + "." + key : key));
}

function readValues(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    throw new Error("there is no " + file + ": copy packages/mongodbot-local/values.example.json there and fill it in, or set MONGODBOT_LOCAL_DIR to the directory that holds it");
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(file + " is not valid JSON: " + error.message);
  }
}

function readSecretsFile(file) {
  try {
    return parseEnv(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

// The bot's token, under its usual name and the one values.json gives it: nothing started after this inherits it.
export function dropTokenVariables(env, dir) {
  let named;
  try {
    named = readValues(path.join(dir, "values.json"))._secretEnv?.telegramBotToken;
  } catch {}
  for (const variable of [DEFAULT_SECRET_ENV.telegramBotToken, named]) if (variable) delete env[variable];
}

// values.json is a flat map of Value name to value (the shapes of atlas-app/values/*.json). Keys that start with _ are
// runner settings: _telegram is "stand-in" (the default) or "real", _scratchDatabases lists the databases besides the
// watched one that a write may name, _memoryCanary (off by default) has the runner write one exchange a day to the
// memory server to see that it is still extracted, which costs a model call, _sampleProof (off by default) has it try a proposed
// index on a sample of the collection in a throwaway container (sampleProof.mjs), _secretEnv names the
// environment variable that holds each secret, _telegramNotify has fixed notice lines sent to a real Telegram chat beside the
// local chat page (telegramNotify.mjs), _stack overrides what
// the stack's containers report. The secrets come from the environment that --env-file filled, except the _telegramNotify token,
// which is read from secrets.env itself; this deletes each secret variable from that environment, so call it before spawning anything.
export function loadConfig(env = process.env, dir = LOCAL_DIR, { needSecrets = true } = {}) {
  const file = path.join(dir, "values.json");
  const all = readValues(file);
  const values = Object.fromEntries(Object.entries(all).filter(([name]) => !name.startsWith("_")));
  const missing = REQUIRED_VALUES.filter((name) => values[name] === undefined);
  if (missing.length > 0) throw new Error(file + " is missing: " + missing.join(", "));
  const secretEnv = { ...DEFAULT_SECRET_ENV, ...(all._secretEnv ?? {}) };
  const secrets = {};
  for (const [name, variable] of Object.entries(secretEnv)) {
    if (env[variable]) secrets[name] = env[variable];
    // A child process inherits the environment, so the secrets leave it once read: only the runner holds them.
    delete env[variable];
  }
  delete env[DEFAULT_SECRET_ENV.telegramBotToken];
  // secrets.env may be filled the way env.sample is, where a setting that is not set is written `none`: that word is
  // not a credential, and the Sentinel must skip the provider instead of sending it as one.
  const asSet = (value) => {
    const trimmed = (value ?? "").trim();
    return trimmed === "" || trimmed.toLowerCase() === "none" ? undefined : trimmed;
  };
  const writeGate = {};
  for (const [name, variable] of Object.entries(WRITE_GATE_ENV)) {
    writeGate[name] = asSet(env[variable]);
    delete env[variable];
  }
  const localServer = {};
  for (const [name, variable] of Object.entries(LOCAL_SERVER_ENV)) {
    localServer[name] = asSet(env[variable]);
    delete env[variable];
  }
  // A set token with no mode means someone expects the real bot, so the stand-in default must not take over silently.
  if (needSecrets && all._telegram === undefined && secrets.telegramBotToken && all._telegramNotify === undefined) {
    throw new Error(file + " does not set _telegram while " + secretEnv.telegramBotToken + ' is set: add "_telegram": "real" to values.json to use that bot, or "_telegram": "stand-in" to use the local chat page instead');
  }
  const telegram = all._telegram ?? "stand-in";
  if (!["real", "stand-in"].includes(telegram)) throw new Error(file + ': _telegram must be "stand-in" or "real"');
  const memoryCanary = all._memoryCanary ?? false;
  if (typeof memoryCanary !== "boolean") throw new Error(file + ": _memoryCanary must be true or false");
  const sampleProof = all._sampleProof ?? false;
  if (typeof sampleProof !== "boolean") throw new Error(file + ": _sampleProof must be true or false");
  let notify = null;
  if (all._telegramNotify !== undefined) {
    if (telegram !== "stand-in") throw new Error(file + ': _telegramNotify works only with the local chat page: remove it, or set "_telegram" to "stand-in"');
    const chatId = String(all._telegramNotify?.chatId ?? "");
    if (!/^[1-9]\d{0,15}$/.test(chatId)) throw new Error(file + ': _telegramNotify must be { "chatId": "your private chat id with the bot, a positive number" }');
    // Kept apart from `secrets`, which the Functions get. From the file alone: the environment may hold another bot's.
    notify = { chatId, token: readSecretsFile(path.join(dir, "secrets.env"))[secretEnv.telegramBotToken] || undefined };
    if (needSecrets && !notify.token) throw new Error("_telegramNotify needs the bot's token: put " + secretEnv.telegramBotToken + " in " + path.join(dir, "secrets.env"));
  }
  if (telegram === "stand-in") {
    // The stand-in chat is its own chat, so its turn state never mixes with the owner's real one; a real token never reaches it.
    const chat = String(STAND_IN_CHAT_ID);
    values.pollConfig = { ...values.pollConfig, chatId: chat, userId: chat };
    values.telegramChatId = chat;
    secrets.telegramBotToken = STAND_IN_TOKEN;
  }
  // Checked after the stand-in's own values are in place: a placeholder in a value this mode never reads is no fault.
  const unfilled = placeholdersIn({ ...values, _stack: all._stack, _secretEnv: all._secretEnv }, "");
  if (unfilled.length > 0) throw new Error(file + " still holds " + PLACEHOLDER + "...> placeholders: fill in " + unfilled.join(", "));
  pollIdentity(values.gateConfig, values.pollConfig);
  zonedGateConfig(values.gateConfig);
  try {
    normalizeWorkload(values.gateConfig.workload);
  } catch (error) {
    throw new Error(file + ": " + error.message);
  }
  if (needSecrets && !secrets.telegramBotToken) throw new Error("the Telegram bot token is not set: put " + secretEnv.telegramBotToken + " in " + path.join(dir, "secrets.env"));
  return { values, secrets, notify, writeGate, localServer, secretEnv, telegram, memoryCanary, sampleProof, writes: all._writes !== false, stack: all._stack ?? {}, scratchDatabases: all._scratchDatabases, signalReader: Boolean(secrets.atlasSignalClientSecret) };
}
