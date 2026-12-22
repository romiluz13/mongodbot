// `pnpm run onboard`: from a fresh clone to a running MongoDBot. It asks only for what is missing, so it can be stopped
// and run again. Secrets are typed at a hidden prompt and go only into the two private settings files. Without a
// terminal, as when a coding agent runs it, it says what is left and changes nothing.
import { spawnSync } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

import { agentGrants, allowAddress, atlasPlan, provisionAtlas } from "./atlasSetup.mjs";
import { DEFAULT_SECRET_ENV } from "./config.mjs";
import { signalReader } from "./doctor.mjs";
import { modelSettings, probeModel } from "./modelCheck.mjs";
import { probeMcp } from "./refusal.mjs";
import { cliEnv } from "./stack.mjs";
import { createTelegramNotify, findChat } from "./telegramNotify.mjs";
import { chatVerdict } from "./updateEffects.mjs";
import { PID_FILE_NAME, sameProcessRuns } from "./runnerDir.mjs";
import { READY_FILE } from "./watchdog.mjs";

const UNSET = (value) => !value || value === "none" || value.startsWith("<REPLACE:");

// Fills what is not yet set and leaves every value the owner has set.
export function upsertEnv(file, template, values, { replace = false } = {}) {
  let text = existsSync(file) ? readFileSync(file, "utf8") : template ? readFileSync(template, "utf8") : "";
  const has = parseEnv(text);
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined || (!replace && !UNSET(has[name]))) continue;
    if (/[\r\n"'#\s]/.test(value)) throw new Error("the value for " + name + " holds a space, a quote, a # or a line break: paste only the value");
    const lines = text.split("\n");
    const live = lines.flatMap((line, i) => (new RegExp("^[ \\t]*(?:export[ \\t]+)?" + name + "[ \\t]*=").test(line) ? [i] : []));
    const at = live[0] ?? lines.findIndex((line) => new RegExp("^#[ \\t]*" + name + "=").test(line));
    if (at < 0) text += (text === "" || text.endsWith("\n") ? "" : "\n") + name + "=" + value + "\n";
    else {
      lines[at] = name + "=" + value;
      text = lines.filter((_, i) => i === at || !live.includes(i)).join("\n");
    }
  }
  writeWhole(file, text);
}

// Swapped in whole, so a stop in the middle leaves the old file, never half of one.
function writeWhole(file, text, mode = 0o600) {
  const target = existsSync(file) ? realpathSync(file) : file;
  // A name of its own, created new: never another run's file, and never through a link left in its place.
  const fresh = target + "." + randomBytes(6).toString("hex") + ".tmp";
  writeFileSync(fresh, text, { mode, flag: "wx" });
  chmodSync(fresh, mode);
  renameSync(fresh, target);
}

const read = (file) => (existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {});
const json = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {});

// An IANA name, spelled as the runtime spells it when only the case differs.
function zoneName(value) {
  if (!/^[A-Za-z][\w+\-/]*$/.test(value)) return null;
  try {
    const known = new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions().timeZone;
    return known.toLowerCase() === value.toLowerCase() ? known : value;
  } catch {
    return null;
  }
}

// The answers that are copied into the agent's settings file, so changing one there needs more than saving the answer.
const SETTINGS = { projectId: "MONGODBOT_PROJECT_ID", clusterName: "MONGODBOT_CLUSTER_NAME", databaseName: "MONGODBOT_DATABASE_NAME", timeZone: "MONGODBOT_TIME_ZONE" };

// What setup may ask. A secret is only ever typed by a person at a hidden prompt; the rest a coding agent can ask its
// user and pass with --set.
export const QUESTIONS = {
  projectId: { question: "Atlas project id to watch (24 characters, in the project's settings)", valid: (v) => /^[0-9a-f]{24}$/i.test(v), hint: "24 hex characters" },
  clusterName: { question: "Cluster name to watch" },
  databaseName: { question: "Database name to watch" },
  timeZone: { question: "Time zone for the 07:00 brief and quiet hours", valid: (v) => zoneName(v) !== null, hint: "an IANA time zone name such as Europe/London" },
  changes: { question: "Press Enter for read-only monitoring (none). To allow Atlas changes only after you approve each one, type full.", options: ["full", "none"] },
  paid: { question: "With full control, may it propose changes that cost money, such as a new or bigger cluster? (yes/no)", options: ["yes", "no"], when: (a) => a.changes === "full" },
  maxTier: { question: "Largest cluster tier it may propose (M10, M20, M30, M40, M50, M60 or M80)", options: ["M10", "M20", "M30", "M40", "M50", "M60", "M80"], when: (a) => a.paid === "yes" },
  fixCards: { question: "Once a day, may MongoDBot prepare fix cards on its own for suggested indexes? Nothing runs until you press Approve. It costs up to one extra model run a day. (yes/no, Enter for no)", options: ["yes", "no"], when: (a) => a.changes === "full" },
  sampleProof: { question: "Before you decide on an index, may MongoDBot try it on a sample? It copies the indexed fields of up to 1,000 documents into the memory of this machine for about a minute, in a container with no network, and shows only the query plan. (yes/no, Enter for no)", options: ["yes", "no"], when: (a) => a.changes === "full" },
  expertCheckup: { question: "Four mornings a week, may MongoDBot compare your database with MongoDB's own expert guidance and put up to three improvements in the brief? It changes nothing. It costs up to four extra model runs a week. (yes/no, Enter for no)", options: ["yes", "no"] },
  create: { question: "Create the Atlas sign-ins for you with the Atlas CLI? (yes/no)", options: ["yes", "no"], personOnly: true },
  // Asked only when Atlas could not say, so status never lists it.
  agentReadOnly: { question: "In Atlas, is Project Data Access Read Only the only role of the agent's MCP configuration? (yes/no)", options: ["yes", "no"], when: () => false, personOnly: true },
  updates: { question: "Keep MongoDBot up to date automatically, every week? (yes/no)", options: ["yes", "no"] },
  modelKey: { question: "Model key, Anthropic or Google AI Studio", secret: true },
  voyageKey: { question: "Voyage AI key (press Enter to go without long-term memory)", secret: true },
  memoryTest: { question: "Test long-term memory once a day, so you are told if it stops saving? It costs one small model call a day and leaves one test note that cannot be deleted. (yes/no)", options: ["yes", "no"], when: (a, has) => has.memory || !has.voyageKey },
  telegramToken: { question: "Telegram bot token from @BotFather, so your phone tells you when something needs you (press Enter to skip)", secret: true },
  agentId: { question: "Client id of the agent's read-only MCP configuration", when: (a) => a.create === "no" },
  agentSecret: { question: "Its secret", secret: true, when: (a) => a.create === "no" },
  readerId: { question: "Client id of the reader service account", when: (a) => a.create === "no" },
  readerSecret: { question: "Its secret", secret: true, when: (a) => a.create === "no" },
  writerId: { question: "Client id of a second MCP configuration with the Project Owner role", when: (a) => a.create === "no" && a.changes === "full" },
  writerSecret: { question: "Its secret", secret: true, when: (a) => a.create === "no" && a.changes === "full" },
};
const ANSWERS_FILE = "onboard-answers.json";
const TELEGRAM_ASKED = "telegram-asked";

// `typed` is an answer setup has just asked for; any other comes from --set and replaces what the settings file holds.
export function setAnswers(runnerDir, pairs, { typed = false } = {}) {
  const answers = json(path.join(runnerDir, ANSWERS_FILE));
  for (const pair of pairs) {
    const [id, ...rest] = pair.split("=");
    const value = rest.join("=").trim();
    const entry = QUESTIONS[id];
    if (!entry) throw new Error("there is no question " + id);
    if (entry.secret) throw new Error(id + " is a secret: a person types it when running `pnpm run onboard`, never on a command line");
    if (value === "" || (entry.options && !entry.options.includes(value))) throw new Error(id + " must be " + (entry.options?.join(" or ") ?? "a value"));
    // What setup would create is shown first, and only the person looking at it can agree.
    if (entry.personOnly && value === "yes") throw new Error(id + "=yes is typed by the person at the prompt, after they have seen what it agrees to");
    if (entry.valid && !entry.valid(value)) throw new Error(id + " must be " + entry.hint);
    answers[id] = value;
    if (SETTINGS[id] && !typed) answers._change = [...new Set([...(answers._change ?? []), id])];
  }
  mkdirSync(runnerDir, { recursive: true, mode: 0o700 });
  writeWhole(path.join(runnerDir, ANSWERS_FILE), JSON.stringify(answers, null, 2) + "\n");
}

// What has been answered and what is left, with no secret value in it.
export function guideStatus({ repo, runnerDir }) {
  const agent = read(path.join(repo, "agents/mongodbot/.env"));
  const secrets = read(path.join(runnerDir, "secrets.env"));
  const values = json(path.join(runnerDir, "values.json"));
  const answers = json(path.join(runnerDir, ANSWERS_FILE));
  const has = {
    projectId: !UNSET(agent.MONGODBOT_PROJECT_ID),
    clusterName: !UNSET(agent.MONGODBOT_CLUSTER_NAME),
    databaseName: !UNSET(agent.MONGODBOT_DATABASE_NAME),
    modelKey: !UNSET(agent.ANTHROPIC_API_KEY) || !UNSET(agent.GEMINI_API_KEY),
    voyageKey: existsSync(path.join(runnerDir, "memory-asked")) || !UNSET(agent.VOYAGE_API_KEY),
    memory: !UNSET(agent.VOYAGE_API_KEY),
    memoryTest: values._memoryCanary === true,
    telegramToken: existsSync(path.join(runnerDir, TELEGRAM_ASKED)) || values._telegramNotify !== undefined || values._telegram === "real",
    fixCards: typeof values.gateConfig?.prepareFixCards === "boolean",
    sampleProof: typeof values._sampleProof === "boolean",
    expertCheckup: typeof values.gateConfig?.expertCheckup === "boolean",
    timeZone: !UNSET(agent.MONGODBOT_TIME_ZONE) && agent.MONGODBOT_TIME_ZONE !== "UTC",
    agentId: !UNSET(agent.ATLAS_MCP_CLIENT_ID),
    agentSecret: !UNSET(agent.ATLAS_MCP_CLIENT_SECRET),
    readerId: !UNSET(values.atlasSignalClientId),
    readerSecret: !UNSET(secrets.ATLAS_SIGNAL_CLIENT_SECRET),
    writerId: !UNSET(secrets.ATLAS_MCP_WRITE_CLIENT_ID),
    writerSecret: !UNSET(secrets.ATLAS_MCP_WRITE_CLIENT_SECRET),
  };
  has.create = has.agentSecret && has.readerSecret && (answers.changes !== "full" || has.writerSecret);
  return Object.entries(QUESTIONS)
    .filter(([, entry]) => !entry.when || entry.when(answers, has))
    .map(([id, entry]) => ({ id, question: entry.question, secret: Boolean(entry.secret), ...(entry.personOnly ? { personOnly: true } : {}), ...(entry.options ? { options: entry.options } : {}), answered: Boolean(has[id] || answers[id]) }));
}

const PROBE_TRIES = 4;
const BEAT_TRIES = 150;

// The block docs/configuration.md gives for an install with no Anthropic key.
const GEMINI_EXTRACTION = "  extraction_llm:\n    provider: gemini\n    model: gemini-3.5-flash-lite\n    api_key_secret: GEMINI_API_KEY\n";
const ANTHROPIC_EXTRACTION = "  extraction_llm:\n    provider: anthropic\n    model: claude-haiku-5-5\n    api_key_secret: ANTHROPIC_API_KEY\n";
function setExtraction(file, block) {
  const text = readFileSync(file, "utf8");
  writeWhole(file, text.replace(/^  extraction_llm:\n(?:    .*\n)+/m, block), statSync(file).mode & 0o777);
}
const keyName = (key) => (key.startsWith("sk-ant-") ? "ANTHROPIC_API_KEY" : "GEMINI_API_KEY");

class Stop extends Error {}

const real = (folder) => {
  try {
    return realpathSync(folder);
  } catch {
    return path.resolve(folder);
  }
};

// One real message through the running agent. The stream is read to its last frame, not to its close.
export async function askAgent(url, { fetch: send = globalThis.fetch, timeoutMs = 180000 } = {}) {
  try {
    const response = await send(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "text/event-stream" }, body: JSON.stringify({ user_id: "mongodbot-maintenance", message: "Setup check: reply with the single word ok and do not call any tool." }), signal: AbortSignal.timeout(timeoutMs) });
    let text = "";
    const decoder = new TextDecoder();
    for await (const chunk of response.body) {
      text += decoder.decode(chunk, { stream: true });
      if (/"chunk_type":\s*"(done|error)"[\s\S]*\r?\n\r?\n/.test(text)) break;
    }
    return chatVerdict(response.status, text);
  } catch (error) {
    return { ok: false, reason: error.name === "TimeoutError" ? "no answer in three minutes" : "the request failed (" + error.name + ")" };
  }
}

export function commandRunner(env, write = (text) => process.stdout.write(text)) {
  return (command, args, { cwd, interactive, quiet, env: extra } = {}) => {
    const done = spawnSync(command, args, { cwd, env: { ...env, ...extra }, encoding: "utf8", stdio: interactive ? "inherit" : ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
    // A step's output is shown; a probe's is not, and an `atlas api` answer can hold a secret.
    if (!interactive && !quiet && command !== "atlas") write((done.stdout ?? "") + (done.stderr ?? ""));
    return { status: done.status, stdout: done.stdout ?? "", stderr: done.stderr ?? "" };
  };
}

const PAGE_PORT = 8791;
const LOGIN_PORT = 8793;

// A port that listens on this machine's loopback is "refused" to a browser elsewhere without a tunnel.
function tunnel(sshConnection, port) {
  const host = sshConnection?.split(" ")[2];
  return host ? "ssh -N -L " + port + ":127.0.0.1:" + port + " " + os.userInfo().username + "@" + host : undefined;
}

function tunnelHint(sshConnection) {
  const command = tunnel(sshConnection, PAGE_PORT);
  return command ? "\nThis machine is remote. On your own computer, run `" + command + "` (with the address you normally ssh to, if this one does not connect), leave it running, then open that address." : "";
}

export async function runGuide({ repo, runnerDir, ask, run, say, check, verify = async () => [], chat = askAgent, telegramFetch = globalThis.fetch, pairingCode = () => String(randomInt(100000, 1000000)), sshConnection = process.env.SSH_CONNECTION, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone, probeAgent = probeMcp, readAlerts = signalReader, checkKey = probeModel, platform = process.platform, sleep = (ms) => new Promise((done) => setTimeout(done, ms)), now = Date.now }) {
  const agentDir = path.join(repo, "agents/mongodbot");
  const local = path.join(repo, "packages/mongodbot-local");
  const agentFile = path.join(agentDir, ".env");
  const secretsFile = path.join(runnerDir, "secrets.env");
  const valuesFile = path.join(runnerDir, "values.json");
  // Any agentengine command may sign in again by itself, and picks a random port unless it is told one.
  const forward = tunnel(sshConnection, LOGIN_PORT);
  const given = run;
  if (forward) run = (command, args, options = {}) => given(command, args, { ...options, env: { AGENTENGINE_LOGIN_CALLBACK_PORT: String(LOGIN_PORT) } });
  const must = (command, args, options = {}) => {
    const line = [command, ...args].join(" ");
    say("> " + line);
    const done = run(command, args, { cwd: repo, ...options });
    if (done.status !== 0) throw new Stop(line + " did not finish. Read its output above, then run `pnpm run doctor`; run it again when it is put right.");
    return done.stdout ?? "";
  };
  const need = async (id, { valid = QUESTIONS[id].valid ?? ((v) => v !== ""), why = QUESTIONS[id].hint && "Type " + QUESTIONS[id].hint + ".", question = QUESTIONS[id].question, fallback = "", fresh = false } = {}) => {
    const { secret = false, options } = QUESTIONS[id];
    const saved = json(path.join(runnerDir, ANSWERS_FILE))[id];
    // A "yes" only a person may give is never taken from a file.
    if (!fresh && saved !== undefined && !(QUESTIONS[id].personOnly && saved === "yes") && (options ? options.includes(saved) : valid(saved))) return saved;
    // An id is not kept here: the settings file holds it beside its secret, so a wrong pair is entered again as a pair.
    const keepAnswer = !secret && !["create", "agentId", "agentReadOnly", "readerId", "writerId"].includes(id);
    for (let attempt = 0; attempt < 3; attempt++) {
      const input = String(await ask(id, question + (secret ? " (hidden)" : ""), { secret })).trim();
      const answer = id === "changes" && input === "" ? "none" : input || fallback;
      if (options ? options.includes(answer) : valid(answer)) {
        if (keepAnswer) setAnswers(runnerDir, [id + "=" + answer], { typed: true });
        return answer;
      }
      say(why || (options ? "Answer " + options.join(" or ") + "." : "That cannot be empty."));
    }
    throw new Stop("No usable answer for: " + question);
  };

  try {
    const problems = await check();
    if (problems.length > 0) throw new Stop("Put these right, then run it again:\n" + problems.map((p) => "- " + p.detail + ": " + p.fix).join("\n"));
    const services = platform === "linux" && run("systemctl", ["--user", "show-environment"], { cwd: repo, quiet: true }).status === 0;
    const active = (unit) => services && run("systemctl", ["--user", "is-active", "--quiet", unit], { cwd: repo, quiet: true }).status === 0;
    // The units, the settings and the stack copy are one per user: another checkout's install is not this run's to stop.
    const installed = services ? String(run("systemctl", ["--user", "show", "-p", "WorkingDirectory", "--value", "mongodbot-stack"], { cwd: repo, quiet: true }).stdout ?? "").trim() : "";
    if (installed && real(installed) !== real(repo)) throw new Stop("MongoDBot is already installed from " + installed + ". Run `pnpm run onboard` there, or to move it here first run `systemctl --user disable --now mongodbot-stack mongodbot-runner mongodbot-health.timer mongodbot-update.timer` and delete the mongodbot-* files in ~/.config/systemd/user.");
    // Looked at before anything is written: a runner started by hand would read half-changed settings.
    if (!active("mongodbot-runner") && sameProcessRuns(json(path.join(runnerDir, PID_FILE_NAME)))) throw new Stop("A MongoDBot runner is running in another terminal: stop it with Ctrl-C, then run this again.");
    mkdirSync(runnerDir, { recursive: true, mode: 0o700 });
    const template = path.join(agentDir, "env.sample");
    const agent = () => read(agentFile);
    const save = (values) => upsertEnv(agentFile, template, values);
    const correct = (values) => upsertEnv(agentFile, template, values, { replace: true });
    const given = json(path.join(runnerDir, ANSWERS_FILE));
    if (given._change) {
      for (const id of given._change) correct({ [SETTINGS[id]]: id === "timeZone" ? zoneName(given[id]) : given[id] });
      delete given._change;
      writeWhole(path.join(runnerDir, ANSWERS_FILE), JSON.stringify(given, null, 2) + "\n");
    }

    if (UNSET(agent().MONGODBOT_PROJECT_ID)) save({ MONGODBOT_PROJECT_ID: await need("projectId") });
    if (UNSET(agent().MONGODBOT_CLUSTER_NAME)) save({ MONGODBOT_CLUSTER_NAME: await need("clusterName") });
    if (UNSET(agent().MONGODBOT_DATABASE_NAME)) save({ MONGODBOT_DATABASE_NAME: await need("databaseName") });
    // The settings template says UTC, so UTC that nobody chose counts as not yet asked.
    const zone = agent().MONGODBOT_TIME_ZONE;
    if (UNSET(zone) || (zone === "UTC" && !json(path.join(runnerDir, ANSWERS_FILE)).timeZone)) {
      const chosen = await need("timeZone", { fallback: timeZone, question: "Time zone for the 07:00 brief and quiet hours: press Enter for " + timeZone + ", or type another such as Europe/London", why: "That is not a time zone this computer knows. Type an IANA name such as Europe/London." });
      correct({ MONGODBOT_TIME_ZONE: zoneName(chosen) });
    }

    if (UNSET(agent().ANTHROPIC_API_KEY) && UNSET(agent().GEMINI_API_KEY)) {
      const key = await need("modelKey");
      save({ [keyName(key)]: key });
    }
    // Every run asks the provider about the stored key, so a mistyped one is put right here and not by editing files.
    const dropped = new Set();
    for (let tries = 0; ; tries++) {
      const model = modelSettings(agent());
      const found = model ? await checkKey(model) : null;
      if (found?.state !== "refused") break;
      say("The model's provider refused a test call (HTTP " + found.status + ": " + found.reason + ").");
      if (tries === 3) throw new Stop("The provider refused three new keys, so nothing was started. Check the key and its spending limit with the provider, then run `pnpm run onboard` again.");
      const key = String(await ask("newModelKey", "Paste a model key to use instead, or press Enter to keep this one (hidden)", { secret: true })).trim();
      if (!key) break;
      const refused = model.model.startsWith("google/") ? "GEMINI_API_KEY" : "ANTHROPIC_API_KEY";
      if (refused !== keyName(key)) dropped.add(refused);
      dropped.delete(keyName(key));
      const changed = { ...Object.fromEntries([...dropped].map((name) => [name, "none"])), [keyName(key)]: key };
      correct(changed);
      // At once: the runner's copy must not stay behind when a later step stops setup.
      upsertEnv(secretsFile, path.join(local, "secrets.sample"), changed, { replace: true });
    }
    // Asked once: a file that has the line, even empty, holds the owner's choice.
    if (!existsSync(path.join(runnerDir, "memory-asked")) && !UNSET(agent().VOYAGE_API_KEY)) writeFileSync(path.join(runnerDir, "memory-asked"), "");
    if (!existsSync(path.join(runnerDir, "memory-asked"))) {
      say("Long-term memory keeps facts about your databases and your preferences on this computer, and needs a Voyage AI key.");
      const voyage = String(await ask("voyageKey", QUESTIONS.voyageKey.question + " (hidden)", { secret: true })).trim();
      if (voyage) save({ VOYAGE_API_KEY: voyage });
      writeFileSync(path.join(runnerDir, "memory-asked"), "");
    }

    const values = existsSync(valuesFile) ? JSON.parse(readFileSync(valuesFile, "utf8")) : JSON.parse(readFileSync(path.join(local, "values.example.json"), "utf8"));
    const sample = path.join(local, "secrets.sample");
    const writeValues = () => writeWhole(valuesFile, JSON.stringify(values, null, 2) + "\n");
    const changes = await need("changes");
    const full = changes === "full";
    // Taken out of the old install now: a later step can fail, and "no changes" must not wait for it.
    if (!full && existsSync(valuesFile)) {
      const wereOn = values._writes !== false;
      if (wereOn) {
        values._writes = false;
        writeWhole(valuesFile, JSON.stringify(values, null, 2) + "\n");
      }
      // Also when the file already says so: a run that stopped after writing it left the old runner with the old setting.
      if (services) must("systemctl", ["--user", "try-restart", "mongodbot-runner"]);
      if (wereOn) say("Changes are now off" + (services ? "." : ": restart the terminal that runs `pnpm run local:start` for that to take effect."));
    }
    if (!UNSET(agent().VOYAGE_API_KEY) && (values._memoryCanary !== true || json(path.join(runnerDir, ANSWERS_FILE)).memoryTest === "no")) values._memoryCanary = (await need("memoryTest")) === "yes";
    let phoneProblem = "";
    const phoneFor = (chatId) => createTelegramNotify({ dir: runnerDir, chatId: String(chatId) });
    const lost = Boolean(values._telegramNotify) && phoneFor(values._telegramNotify.chatId).setupLost();
    if (lost) say("The Telegram setup message was not delivered, so your chat is paired again.");
    if (lost || (!values._telegramNotify && (values._telegram ?? "stand-in") === "stand-in" && !existsSync(path.join(runnerDir, TELEGRAM_ASKED)))) {
      const token = String(await ask("telegramToken", QUESTIONS.telegramToken.question + " (hidden)", { secret: true })).trim();
      if (!token && !lost) writeFileSync(path.join(runnerDir, TELEGRAM_ASKED), "");
      else if (token) {
        let found = { why: "that is not a bot token: copy the whole line @BotFather sent" };
        if (/^\d+:[\w-]+$/.test(token)) {
          const code = pairingCode();
          const shownAt = now();
          say("In Telegram, open your bot, press Start and send it this code: " + code);
          await ask("telegramStarted", "Press Enter here once you have sent it", {});
          found = await findChat(token, code, { fetch: telegramFetch, since: shownAt });
        }
        if (found.why) say((phoneProblem = "Telegram notices are NOT set up: " + found.why + ". Run `pnpm run onboard` again to retry."));
        else {
          upsertEnv(secretsFile, sample, { [values._secretEnv?.telegramBotToken ?? DEFAULT_SECRET_ENV.telegramBotToken]: token }, { replace: true });
          Object.assign(values, { _telegram: "stand-in", _telegramNotify: { chatId: found.chatId } });
          writeValues();
          phoneFor(found.chatId).forget();
        }
      }
    }
    if (values.gateConfig.interruptCriticalCapacity === undefined && values.gateConfig.quietHours !== null) {
      const choice = await ask("interruptCriticalCapacity", "Interrupt quiet hours for sustained critical disk or connection usage? Otherwise you may only learn of it in the morning. (yes/no, Enter for no)", {});
      values.gateConfig.interruptCriticalCapacity = String(choice).trim().toLowerCase() === "yes";
    }
    // Absent until the owner has been asked; after that only --set changes it.
    const fixCards = json(path.join(runnerDir, ANSWERS_FILE)).fixCards;
    if (full && (fixCards || values.gateConfig.prepareFixCards === undefined)) values.gateConfig.prepareFixCards = (await need("fixCards", { fallback: "no" })) === "yes";
    if (full && (json(path.join(runnerDir, ANSWERS_FILE)).sampleProof || values._sampleProof === undefined)) values._sampleProof = (await need("sampleProof", { fallback: "no" })) === "yes";
    if (json(path.join(runnerDir, ANSWERS_FILE)).expertCheckup || values.gateConfig.expertCheckup === undefined) values.gateConfig.expertCheckup = (await need("expertCheckup", { fallback: "no" })) === "yes";
    if (full) say("Removing an access list entry or a database user: these two removals need one more Atlas sign-in, which setup does not make (optional, steps in docs/owner-acts.md).");
    const paid = full && (await need("paid")) === "yes";
    const tiers = QUESTIONS.maxTier.options;
    const maxTier = paid ? await need("maxTier") : null;
    const have = {
      agent: UNSET(agent().ATLAS_MCP_CLIENT_ID) || UNSET(agent().ATLAS_MCP_CLIENT_SECRET) ? null : true,
      reader: UNSET(values.atlasSignalClientId) || UNSET(read(secretsFile).ATLAS_SIGNAL_CLIENT_SECRET) ? null : true,
      writer: UNSET(read(secretsFile).ATLAS_MCP_WRITE_CLIENT_ID) || UNSET(read(secretsFile).ATLAS_MCP_WRITE_CLIENT_SECRET) ? null : true,
    };
    const agentId = () => agent().ATLAS_MCP_CLIENT_ID;
    // An id and its secret are always written together, so half of an old pair is never joined to half of a new one.
    const keep = (who, pair) => {
      if (who === "writer" && pair.clientId === agentId()) throw new Stop("That is the agent's own sign-in: full control needs a second MCP configuration, or the agent could change things without you.");
      if (who === "agent") upsertEnv(agentFile, template, { ATLAS_MCP_CLIENT_ID: pair.clientId, ATLAS_MCP_CLIENT_SECRET: pair.secret }, { replace: true });
      else if (who === "writer") upsertEnv(secretsFile, sample, { ATLAS_MCP_WRITE_CLIENT_ID: pair.clientId, ATLAS_MCP_WRITE_CLIENT_SECRET: pair.secret }, { replace: true });
      else {
        values.atlasSignalClientId = "";
        writeValues();
        upsertEnv(secretsFile, sample, { ATLAS_SIGNAL_CLIENT_SECRET: pair.secret }, { replace: true });
        values.atlasSignalClientId = pair.clientId;
        writeValues();
      }
    };
    const atlas = (command, args) => run(command, args, { cwd: repo });
    // What the Atlas CLI lists, or undefined when it cannot say.
    const atlasList = (args) => {
      const seen = atlas("atlas", [...args, "-o", "json"]);
      try {
        return seen.status === 0 ? JSON.parse(seen.stdout).results : undefined;
      } catch {
        return undefined;
      }
    };
    let targetChecked = false;
    // A mistyped project id or cluster name is caught as soon as the Atlas CLI can tell, with what it does see.
    const checkTarget = async () => {
      const projects = targetChecked ? undefined : atlasList(["projects", "list", "--limit", "500"]);
      if (!projects?.length) return;
      for (let attempt = 0; !projects.some((project) => project.id === agent().MONGODBOT_PROJECT_ID); attempt++) {
        say("The Atlas CLI sees no project " + agent().MONGODBOT_PROJECT_ID + ". It sees: " + projects.map((project) => project.name + " (" + project.id + ")").join(", ") + ". If yours is not there, run `atlas auth logout` and run setup again to sign in as someone else, or type it again to keep it.");
        // The CLI may be signed in as someone who cannot see it, so the owner has the last word.
        const typed = await need("projectId", { fresh: true, question: "Atlas project id to watch (type it again to keep it)" });
        if (typed === agent().MONGODBOT_PROJECT_ID) break;
        if (attempt === 2) throw new Stop("No usable project id.");
        correct({ MONGODBOT_PROJECT_ID: typed });
      }
      const projectId = agent().MONGODBOT_PROJECT_ID;
      const clusters = atlasList(["clusters", "list", "--projectId", projectId, "--limit", "500"]);
      if (!clusters) return;
      for (let attempt = 0; ; attempt++) {
        const name = agent().MONGODBOT_CLUSTER_NAME;
        // `describe` too, in case the list leaves out a kind of cluster.
        if (clusters.some((cluster) => cluster.name === name) || atlas("atlas", ["clusters", "describe", name, "--projectId", projectId, "-o", "json"]).status === 0) break;
        say("Atlas has no cluster named " + name + " in this project. It has: " + (clusters.map((cluster) => cluster.name).join(", ") || "none") + ".");
        const typed = await need("clusterName", { fresh: true, question: "Cluster name to watch (type it again to keep it)" });
        if (typed === name) break;
        if (attempt === 2) throw new Stop("No usable cluster name.");
        correct({ MONGODBOT_CLUSTER_NAME: typed });
      }
      targetChecked = true;
    };
    const describe = () => atlas("atlas", ["projects", "describe", agent().MONGODBOT_PROJECT_ID, "-o", "json"]);
    const signedIn = () => describe().status === 0;
    const atlasSignedIn = () => {
      const seen = describe();
      // Signed in, to a wrong project id: that is checkTarget's to put right, not a new sign-in's.
      if (seen.status === 0 || atlasList(["projects", "list", "--limit", "500"])?.length) return;
      // An expired session still counts as signed in, so `auth login` refuses until it is ended.
      if (/session expired/i.test(seen.stderr + seen.stdout)) must("atlas", ["auth", "logout", "--force"]);
      // The CLI's default sign-in answers on this machine's loopback; its code sign-in works from a browser anywhere.
      must("atlas", ["auth", "login", ...(tunnel(sshConnection, LOGIN_PORT) ? ["--authType", "UserAccountLegacy", "--output", "plaintext"] : [])], { interactive: true });
    };
    // The sign-ins whose access-list change the person has seen in the plan and agreed to.
    const planned = new Set();
    await checkTarget();
    const groupId = () => agent().MONGODBOT_PROJECT_ID;
    if (!have.agent || !have.reader || (full && !have.writer)) {
      say(atlasPlan({ groupId: groupId(), writer: full }).join("\n"));
      if ((await need("create")) === "yes") {
        for (const [who, has] of Object.entries(have)) if (!has && (who !== "writer" || full)) planned.add(who);
        atlasSignedIn();
        await checkTarget();
        await provisionAtlas({ groupId: groupId(), have, writer: full, run: atlas, save: keep });
      } else {
        const pasted = async (who) => keep(who, { clientId: await need(who + "Id"), secret: await need(who + "Secret") });
        if (!have.agent) await pasted("agent");
        if (!have.reader) await pasted("reader");
        if (full && !have.writer) await pasted("writer");
      }
    }
    if (full && read(secretsFile).ATLAS_MCP_WRITE_CLIENT_ID === agentId()) throw new Stop("The write sign-in in " + secretsFile + " is the agent's own: remove those two lines and run it again.");
    upsertEnv(secretsFile, sample, { ATLAS_MCP_CLIENT_ID: agentId() }, { replace: true });

    // Every run asks Atlas about every sign-in: a stored pair proves nothing, and only an accepted call does.
    const asMcp = async (clientId, clientSecret) => {
      const found = await probeAgent({ clientId, clientSecret });
      return { ok: found.state === "ok", address: found.address, why: found.why ?? (found.cause === "secret" ? "Atlas does not accept the secret" : "Atlas refused it") };
    };
    const signIns = [
      ["agent", () => agentId(), () => asMcp(agentId(), agent().ATLAS_MCP_CLIENT_SECRET)],
      ["reader", () => values.atlasSignalClientId, async () => {
        const found = await readAlerts({ values: { atlasSignalClientId: values.atlasSignalClientId, gateConfig: { groupId: groupId() } }, secrets: read(secretsFile) });
        return { ok: found.ok, address: found.address, why: found.detail };
      }],
      ...(full ? [["writer", () => read(secretsFile).ATLAS_MCP_WRITE_CLIENT_ID, () => asMcp(read(secretsFile).ATLAS_MCP_WRITE_CLIENT_ID, read(secretsFile).ATLAS_MCP_WRITE_CLIENT_SECRET)]] : []),
    ];
    // A new pair from the Atlas CLI or typed in, so that a wrong one is never put right by editing a file.
    let replaced = 0;
    const replaceSignIn = async (who, why) => {
      if (replaced++ >= 3) return false;
      const choice = String(await ask("signInRetry", "The " + who + " sign-in does not work: " + why + ". Type new to have the Atlas CLI make a new secret, paste to enter a client id and secret, or press Enter to stop", {})).trim().toLowerCase();
      if (choice === "new") {
        atlasSignedIn();
        await checkTarget();
        await provisionAtlas({ groupId: groupId(), have: { agent: who !== "agent", reader: who !== "reader", writer: who !== "writer" }, writer: who === "writer", run: atlas, save: keep });
        planned.add(who);
      } else if (choice === "paste") {
        const clientId = String(await ask("retryId", "Client id", {})).trim();
        const secret = String(await ask("retrySecret", "Its secret (hidden)", { secret: true })).trim();
        if (clientId && secret) keep(who, { clientId, secret });
      } else return false;
      return true;
    };
    const verifySignIn = async (who) => {
      const [, clientId, probe] = signIns.find(([name]) => name === who);
      for (;;) {
        let found = await probe();
        if (!found.ok && found.address) {
          if (planned.has(who) || /^y(es)?$/i.test(String(await ask("allowAddress", "Atlas turns away this computer (" + found.address + "). Add it to the access list of the " + who + " sign-in? (yes/no)", {})).trim())) {
            atlasSignedIn();
            allowAddress({ groupId: groupId(), who, clientId: clientId(), address: found.address, run: atlas });
          }
        }
        // A new secret or a new address takes a moment to be accepted.
        for (let attempt = 1; !found.ok && attempt < PROBE_TRIES; attempt++) {
          await sleep(5000);
          found = await probe();
        }
        if (found.ok) return;
        if (!found.address && (await replaceSignIn(who, found.why))) continue;
        const remedy = found.address ? "Add " + found.address + " to its access list in Atlas and run it again." : "If the id or secret is wrong, run `pnpm run onboard` again to enter or make a new one" + (who === "reader" ? "; if the project id is wrong, run `pnpm run onboard -- --set projectId=<id>` first." : ".");
        throw new Stop("The " + who + " sign-in does not work yet: " + found.why + ". " + remedy);
      }
    };
    for (const [who] of signIns) {
      await verifySignIn(who);
      say("The " + who + " sign-in works.");
    }

    if (full) atlasSignedIn();
    await checkTarget();
    const grantsNow = () => (full || signedIn() ? agentGrants({ groupId: groupId(), clientId: agentId(), run: atlas }) : { state: "unknown", why: "the Atlas CLI is not signed in" });
    let grants = grantsNow();
    while (grants.state === "writes") {
      if (!(await replaceSignIn("agent", grants.why + ", so it could change things without you"))) throw new Stop("Setup stopped because " + grants.why + ", so it could change things without you. Give it a read-only MCP configuration (role GROUP_DATA_ACCESS_READ_ONLY), then run `pnpm run onboard` again and type paste.");
      await verifySignIn("agent");
      upsertEnv(secretsFile, sample, { ATLAS_MCP_CLIENT_ID: agentId() }, { replace: true });
      grants = grantsNow();
    }
    const unchecked = grants.state === "unknown" ? "Setup could not check that the agent's sign-in is read-only (" + grants.why + ")." : "";
    if (unchecked && full) throw new Stop(unchecked + " Full control was not turned on. Sign in to the Atlas CLI as a Project Owner and run it again, or choose no changes.");
    if (unchecked) {
      say(unchecked);
      say("The sign-in to check is the MCP configuration whose client id ends in " + agentId().slice(-6) + ", on project " + agent().MONGODBOT_PROJECT_ID + ".");
      if ((await need("agentReadOnly")) !== "yes") throw new Stop("Setup stopped before starting anything. Give the agent an MCP configuration whose only role is GROUP_DATA_ACCESS_READ_ONLY, or sign in to the Atlas CLI as a Project Owner so setup can check it, then run it again.");
    }

    // Every kind of change still waits for its own Approve tap; these switches say which kinds may be proposed at all.
    values._writes = full;
    const gated = values._gatedWrites ?? {};
    for (const name of ["pauseResume", "sampleData"]) if (gated[name]) gated[name].enabled = full;
    for (const name of ["clusters", "upgrades", "streams"]) {
      if (!gated[name]) continue;
      gated[name].enabled = paid;
      if (paid && name !== "streams") gated[name].tiers = tiers.slice(0, tiers.indexOf(maxTier) + 1);
    }

    const settings = agent();
    const projectFile = path.join(repo, "project-config.yaml");
    if (UNSET(settings.ANTHROPIC_API_KEY) && !UNSET(settings.GEMINI_API_KEY)) setExtraction(projectFile, GEMINI_EXTRACTION);
    else if (UNSET(settings.GEMINI_API_KEY) && readFileSync(projectFile, "utf8").includes(GEMINI_EXTRACTION)) setExtraction(projectFile, ANTHROPIC_EXTRACTION);
    // The runner holds its own copy of each key, so a corrected one replaces it there too.
    const copy = (name) => (UNSET(settings[name]) ? undefined : settings[name]);
    upsertEnv(secretsFile, sample, { ANTHROPIC_API_KEY: copy("ANTHROPIC_API_KEY"), GEMINI_API_KEY: copy("GEMINI_API_KEY") }, { replace: true });
    Object.assign(values.gateConfig, { groupId: settings.MONGODBOT_PROJECT_ID, clusterName: settings.MONGODBOT_CLUSTER_NAME, databaseName: settings.MONGODBOT_DATABASE_NAME, timeZone: settings.MONGODBOT_TIME_ZONE });
    // Real Telegram ids are needed only in real mode; the local chat page takes any.
    for (const holder of [values.pollConfig, values]) for (const name of ["chatId", "userId", "telegramChatId"]) if (typeof holder[name] === "string" && holder[name].startsWith("<REPLACE:")) holder[name] = "1";
    writeValues();

    if (forward) say("This machine is remote. If a step asks you to sign in, first run `" + forward + "` on your own computer (with the address you normally ssh to, if this one does not connect), leave it running, then open the address printed below there.");
    must("pnpm", ["run", "build:mongodbot"]);
    if (run("agentengine", ["auth", "status"], { cwd: agentDir, quiet: true }).status !== 0) {
      must("agentengine", ["auth", "login", ...(forward ? ["--no-browser", "--callback-port", String(LOGIN_PORT), "--timeout", "10m"] : [])], { cwd: agentDir, interactive: true });
    }
    if (!existsSync(path.join(agentDir, ".agentengine/state.json"))) must("agentengine", ["init"], { cwd: agentDir, interactive: true });
    const updates = (await need("updates")) === "yes";
    // A stack left running by an earlier run would refuse a second start.
    if (active("mongodbot-stack")) must("systemctl", ["--user", "stop", "mongodbot-runner", "mongodbot-stack"]);
    must("pnpm", ["run", "local:stack:stop"]);
    say("Starting the stack. The first start downloads and builds images and can take many minutes.");
    const started = must("pnpm", ["run", "local:stack"]);
    const ids = /(https?:\/\/[^\s'"]+)\/api\/v1\/projects\/([\w-]+)\/workspaces\/([\w-]+)\/invoke/.exec(started);
    if (!ids) throw new Stop("local:stack printed no Invoke URL, so setup cannot tell which agent it started. Read its output above, then run it again.");
    Object.assign(values.invokeConfig, { projectId: ids[2], workspaceId: ids[3] });
    writeValues();
    must("pnpm", ["run", "local:setup"]);
    const answers = async () => {
      say("Sending the agent one test message.");
      const answer = await chat(ids[1] + "/api/v1/projects/" + ids[2] + "/workspaces/" + ids[3] + "/invokeStream");
      if (!answer.ok) throw new Stop("The stack started, but the agent did not answer a test message: " + answer.reason + ". Run `pnpm run doctor`, put it right and run setup again.");
    };
    const page = "Open the chat: run `cat \"" + path.join(runnerDir, "chat-url") + "\"` here and open the address it prints (keep it private). Check the install any time with `pnpm run doctor`." + tunnelHint(sshConnection)
      + "\nWatching cluster " + settings.MONGODBOT_CLUSTER_NAME + ", database " + settings.MONGODBOT_DATABASE_NAME + ". Wrong? Run `pnpm run onboard -- --set databaseName=<name>` (or clusterName, projectId, timeZone), then `pnpm run onboard`."
      + (full ? "" : "\nRead-only. Once running, MongoDBot checks for open Atlas alerts every 5 minutes. The setup message tested the connection only. Ask on your private chat page, “What do the latest Atlas alerts show? Include when you checked and anything you couldn’t check.”");
    if (!services) {
      await answers();
      say("The stack is up, but MongoDBot is not watching yet: start it with `pnpm run local:start` and leave that terminal open: closing that terminal stops MongoDBot. Background services and automatic updates are set up only on Linux with systemd.\n" + page);
      if (values._telegramNotify) say("Once the setup message has reached your Telegram, run `pnpm run local:confirm-telegram`.");
      if (phoneProblem) say(phoneProblem);
      if (unchecked) say(unchecked);
      return 0;
    }
    const since = now();
    must("pnpm", ["run", "local:units"]);
    must("systemctl", ["--user", "daemon-reload"]);
    must("systemctl", ["--user", "enable", "--now", "mongodbot-stack", "mongodbot-runner", "mongodbot-health.timer", ...(updates ? ["mongodbot-update.timer"] : [])]);
    if (!updates) {
      const off = run("systemctl", ["--user", "disable", "--now", "mongodbot-update.timer"], { cwd: repo });
      if (off.status !== 0 || run("systemctl", ["--user", "is-enabled", "--quiet", "mongodbot-update.timer"], { cwd: repo, quiet: true }).status === 0) throw new Stop("MongoDBot's automatic updates are still on: `systemctl --user disable --now mongodbot-update.timer` did not take. Turn them off, then run setup again.");
    }
    // Enabled is not running: the runner writes this once it has its agent and is checking.
    let ready = false;
    for (let attempt = 0; attempt < BEAT_TRIES && !ready; attempt++) {
      const marker = json(path.join(runnerDir, READY_FILE));
      ready = (marker.at ?? 0) >= since && sameProcessRuns({ pid: marker.pid });
      if (!ready) await sleep(2000);
    }
    if (!ready || !active("mongodbot-runner")) throw new Stop("The runner did not come up. Read why with `journalctl --user -u mongodbot-runner`, put it right and run it again.");
    await answers();
    // Without lingering systemd ends this user's services, MongoDBot included, at logout.
    const user = os.userInfo().username;
    const lingering = () => String(run("loginctl", ["show-user", user, "--property=Linger"], { cwd: repo, quiet: true }).stdout ?? "").trim() === "Linger=yes";
    let lingers = lingering();
    if (!lingers) {
      run("loginctl", ["--no-ask-password", "enable-linger", user], { cwd: repo, quiet: true });
      lingers = lingering();
    }
    // The doctor's lingering line is said below, in setup's own words.
    const left = (await verify()).filter((p) => p.id !== "linger");
    const listed = (problems) => problems.map((p) => "- " + p.detail + ": " + p.fix).join("\n");
    const blocking = left.filter((p) => !p.covered);
    if (blocking.length > 0) throw new Stop("MongoDBot started, but this is not right yet:\n" + listed(left));
    if (left.length > 0) say("MongoDBot works, with one thing to put right when you can:\n" + listed(left));
    if (values._telegramNotify) {
      const phone = phoneFor(values._telegramNotify.chatId);
      if (!phone.confirmed()) {
        const arrived = /^y(es)?$/i.test(String(await ask("telegramArrived", "Wait a few seconds. Has the MongoDBot setup message arrived in Telegram? (yes/no)", {})).trim());
        say(arrived && phone.confirm() ? "Telegram notices are on." : "Telegram notices stay off until you confirm them: once the setup message has arrived, run `pnpm run local:confirm-telegram`. If it never does, the chat page says why, and `pnpm run onboard` pairs again.");
      }
    }
    say("MongoDBot is running and watching" + (lingers ? ", also after you log out" : ", but only while you stay logged in: run `sudo loginctl enable-linger " + user + "`, then `pnpm run doctor`") + ". The next morning brief is due at 07:00 (" + settings.MONGODBOT_TIME_ZONE + "). " + page);
    if (phoneProblem) say(phoneProblem);
    if (unchecked) say(unchecked);
    return 0;
  } catch (error) {
    say(error.message);
    return 1;
  }
}

const TOOL_CHECKS = ["node", "node10", "containers", "agentengine", "atlas-cli"];
const missingTools = (checks) => checks.filter((check) => !check.ok && TOOL_CHECKS.includes(check.id));

export function withoutTerminal(repo, checks) {
  const missing = missingTools(checks).map((check) => "- " + check.detail + ": " + check.fix);
  return (missing.length > 0 ? "Put these right first:\n" + missing.join("\n") + "\n\n" : "") +
    "Setup asks for keys at hidden prompts, so a person has to run it in their own terminal: cd " + repo + " && pnpm run onboard\nA coding agent: read AGENTS.md, section \"Set MongoDBot up for someone\".";
}

function terminalAsk(id, question, { secret }) {
  return new Promise((resolve) => {
    const reader = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let muted = false;
    const write = reader._writeToOutput?.bind(reader);
    reader._writeToOutput = (text) => (muted ? undefined : write ? write(text) : process.stdout.write(text));
    reader.question(question + ": ", (answer) => {
      reader.close();
      if (secret) process.stdout.write("\n");
      resolve(answer);
    });
    muted = secret;
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { AGENT_DIR, DEFAULT_NODE10, LOCAL_DIR } = await import("./config.mjs");
  const { runDoctor } = await import("./doctor.mjs");
  const repo = path.resolve(AGENT_DIR, "../..");
  const checks = () => runDoctor({ agentDir: AGENT_DIR, runnerDir: LOCAL_DIR, node10: process.env.NODE10 || DEFAULT_NODE10 });
  const args = process.argv.slice(2).filter((arg) => arg !== "--");
  const sets = args.flatMap((arg, i) => (arg === "--set" ? [args[i + 1] ?? ""] : []));
  if (sets.length > 0) setAnswers(LOCAL_DIR, sets);
  if (args.includes("--status") || sets.length > 0) {
    console.log(JSON.stringify({ questions: guideStatus({ repo, runnerDir: LOCAL_DIR }) }, null, 2));
  } else if (!process.stdin.isTTY) {
    console.log(withoutTerminal(repo, await checks()));
    process.exitCode = 2;
  } else {
    const run = commandRunner(cliEnv(process.env));
    const tools = async () => missingTools(await checks());
    const verify = async () => (await checks()).filter((check) => !check.ok);
    process.exitCode = await runGuide({ repo, runnerDir: LOCAL_DIR, ask: terminalAsk, run, say: console.log, check: tools, verify });
  }
}
