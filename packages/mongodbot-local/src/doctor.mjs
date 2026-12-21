// `pnpm run doctor`: reads this install and says what is wrong, one fix for each. It changes nothing; the model check
// asks for one token, which the provider bills.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

import { backupText, checkModel, modelSettings } from "./modelCheck.mjs";
import { cliEnv } from "./stack.mjs";
import { probeMcp, refusalText } from "./refusal.mjs";
import { PID_FILE_NAME, sameProcessRuns } from "./runnerDir.mjs";
import { HEARTBEAT_FILE, heartbeatAge, readHeartbeat, READY_FILE, STALE_MS } from "./watchdog.mjs";

const ATLAS = "https://cloud.mongodb.com";
const NODE = [24, 22, 3];
const busy = (status) => status === 429 || status >= 500;

const readEnv = (file) => {
  try {
    return parseEnv(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
};
const atLeast = (version, wanted) => {
  const parts = version.split(".").map(Number);
  for (let i = 0; i < wanted.length; i++) if (parts[i] !== wanted[i]) return parts[i] > wanted[i];
  return true;
};

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8")) ?? {};
  } catch {
    return {};
  }
};

// A running process is not enough: the runner marks itself ready once it has its agent, and beats while its schedule turns.
function runnerState(runnerDir) {
  const record = readJson(path.join(runnerDir, PID_FILE_NAME));
  if (!sameProcessRuns(record)) return "the runner is not running, so nothing is being watched";
  if (readJson(path.join(runnerDir, READY_FILE)).pid !== record.pid) return "the runner is up but not watching yet: it is still waiting for the agent";
  if (!(heartbeatAge(readHeartbeat(path.join(runnerDir, HEARTBEAT_FILE))) <= STALE_MS)) return "the runner has stopped checking, so nothing is being watched";
  return null;
}

export async function signalReader({ values, secrets, fetch: send = globalThis.fetch }) {
  const id = values.atlasSignalClientId;
  const secret = secrets.ATLAS_SIGNAL_CLIENT_SECRET;
  if (!id || !secret) return { ok: false, detail: "the reader's client id or secret is not set", fix: "set atlasSignalClientId in values.json and ATLAS_SIGNAL_CLIENT_SECRET in secrets.env" };
  try {
    const token = await send(ATLAS + "/api/oauth/token", { method: "POST", headers: { authorization: "Basic " + Buffer.from(id + ":" + secret).toString("base64"), "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: "grant_type=client_credentials", signal: AbortSignal.timeout(15000) });
    if (!token.ok) return { ok: false, detail: "asking for a token answered HTTP " + token.status, fix: token.status === 401 ? "make a new client secret for the reader service account" : "try again; Atlas did not answer the token request" };
    const { access_token: access } = await token.json();
    const alerts = await send(ATLAS + "/api/atlas/v2/groups/" + values.gateConfig.groupId + "/alerts?itemsPerPage=1", { headers: { authorization: "Bearer " + access, accept: "application/vnd.atlas.2023-01-01+json" }, signal: AbortSignal.timeout(15000) });
    if (alerts.ok) return { ok: true, detail: "it reads this project's alerts" };
    const body = await alerts.json().catch(() => ({}));
    const unlisted = body.errorCode === "IP_ADDRESS_NOT_ON_ACCESS_LIST";
    const fix = unlisted ? "add this computer's address to the reader service account's API access list" : busy(alerts.status) ? "try again: Atlas did not answer this time" : "give the reader service account its read roles on this project";
    const address = unlisted ? /IP address (\S+) is not allowed/.exec(String(body.detail))?.[1] : undefined;
    return { ok: false, detail: "reading alerts answered HTTP " + alerts.status + " " + String(body.detail ?? "").slice(0, 200), fix, ...(address ? { address } : {}) };
  } catch (error) {
    return { ok: false, detail: "Atlas did not answer (" + error.name + ")", fix: "check the network and run the doctor again" };
  }
}

export async function runDoctor({ agentDir, runnerDir, node10, nodeVersion = process.versions.node, platform = process.platform, arch = process.arch, fetch: send = globalThis.fetch, run = (command, args) => spawnSync(command, args, { encoding: "utf8", timeout: 20000, env: cliEnv() }) }) {
  const checks = [];
  const add = (id, ok, detail, fix = "") => checks.push({ id, ok, detail, fix: ok ? "" : fix });
  const has = (command, args) => run(command, args).status === 0;

  add("node", atLeast(nodeVersion, NODE), "Node " + nodeVersion, "install Node " + NODE.join(".") + " or later (.nvmrc names the tested one)");
  add("node10", String(run(node10, ["-v"]).stdout ?? "").trim() === "v10.18.1", "Node 10.18.1 for the scheduled checks", "mise install node@10.18.1, or set NODE10 to that binary" + (platform === "darwin" && arch === "arm64" ? "; on Apple Silicon it needs Rosetta: softwareupdate --install-rosetta" : ""));
  add("containers", has("docker", ["info"]) || has("podman", ["info"]), "a running Docker or Podman", "install and start Docker, or Podman with podman-docker and podman-compose");
  add("agentengine", has("agentengine", ["version"]), "the Agent Engine CLI", "install it: https://www.mongodb.com/docs/agentengine/build/install-authenticate/");
  add("atlas-cli", has("atlas", ["--version"]), "the Atlas CLI", "install it: https://www.mongodb.com/docs/atlas/cli/current/");

  const services = platform === "linux" && has("systemctl", ["--user", "show-environment"]);
  if (services) {
    const user = os.userInfo().username;
    const lingers = String(run("loginctl", ["show-user", user, "--property=Linger"]).stdout ?? "").trim() === "Linger=yes";
    add("linger", lingers, lingers ? "MongoDBot keeps running after you log out" : "lingering is off, so MongoDBot stops when you log out", "sudo loginctl enable-linger " + user);
  }

  const agentFile = path.join(agentDir, ".env");
  const agentEnv = readEnv(agentFile);
  const unset = ["ATLAS_MCP_CLIENT_ID", "ATLAS_MCP_CLIENT_SECRET", "MONGODBOT_PROJECT_ID", "MONGODBOT_CLUSTER_NAME", "MONGODBOT_DATABASE_NAME"].filter((name) => !agentEnv?.[name] || agentEnv[name] === "none");
  const model = agentEnv && modelSettings(agentEnv);
  if (agentEnv && !model) unset.push("ANTHROPIC_API_KEY or GEMINI_API_KEY for the model");
  add("agent-settings", Boolean(agentEnv) && unset.length === 0, agentEnv ? (unset.length ? "not set in " + agentFile + ": " + unset.join(", ") : "agent settings") : "there is no " + agentFile, "run `pnpm run onboard`");

  const valuesFile = path.join(runnerDir, "values.json");
  let values = null;
  let problem = "there is no " + valuesFile;
  if (existsSync(valuesFile)) {
    const text = readFileSync(valuesFile, "utf8");
    try {
      values = text.includes("<REPLACE:") ? null : JSON.parse(text);
      problem = valuesFile + " still holds <REPLACE:...> text";
    } catch {
      problem = valuesFile + " is not valid JSON";
    }
  }
  add("runner-settings", Boolean(values), values ? "runner settings" : problem, "run `pnpm run onboard`, or edit " + valuesFile);
  const secrets = readEnv(path.join(runnerDir, "secrets.env")) ?? {};
  if (values) {
    const wrong = runnerState(runnerDir);
    const unit = services && has("systemctl", ["--user", "cat", "mongodbot-runner"]);
    add("running", !wrong, wrong ?? "the runner is running and watching", unit ? "systemctl --user restart mongodbot-runner; `journalctl --user -u mongodbot-runner` says why it stopped" : "run `pnpm run local:stack`, then `pnpm run local:start` and leave it open: closing that terminal stops MongoDBot");
  }

  if (agentEnv?.ATLAS_MCP_CLIENT_ID && agentEnv.ATLAS_MCP_CLIENT_SECRET) {
    const found = await probeMcp({ clientId: agentEnv.ATLAS_MCP_CLIENT_ID, clientSecret: agentEnv.ATLAS_MCP_CLIENT_SECRET, fetch: send });
    add("agent-sign-in", found.state === "ok", found.state === "ok" ? "the agent's MCP sign-in works" : found.state === "refused" ? "Atlas refuses it" : found.why, found.state === "refused" ? refusalText({ ...found, file: agentFile }) : "check the network and run the doctor again");
  }
  if (values) {
    const found = await signalReader({ values, secrets, fetch: send });
    add("reader-sign-in", found.ok, found.detail, found.fix);
  }
  if (model) {
    const found = await checkModel(model, { fetch: send });
    add("model", found.state === "ok", found.state === "ok" ? model.model + " answers" : found.state === "refused" ? "HTTP " + found.status + ": " + found.reason + ". " + backupText(found) : found.why, found.state === "refused" ? "check the key and the spending limit at the model's provider" : "try again in a few minutes");
    if (found.backupState?.state === "ok") checks.at(-1).covered = true;
  }
  const writer = secrets.ATLAS_MCP_WRITE_CLIENT_ID;
  const writerSecret = secrets.ATLAS_MCP_WRITE_CLIENT_SECRET;
  const agentIds = [agentEnv?.ATLAS_MCP_CLIENT_ID, secrets.ATLAS_MCP_CLIENT_ID].filter(Boolean);
  if (values?._writes === false) add("writes", true, "changes are switched off, as chosen in setup");
  else if (!writer) add("writes", values?._writes !== true, values?._writes === true ? "you chose full control, but the write sign-in is not set" : "approved writes are not set up (optional)", "run `pnpm run onboard`");
  else if (agentIds.length === 0 || agentIds.includes(writer)) add("writes", false, agentIds.length ? "the write sign-in is the agent's own" : "cannot tell whether the write sign-in is the agent's", "give the agent its own read-only MCP configuration, then run `pnpm run onboard`");
  else if (!writerSecret) add("writes", false, "the write sign-in has no secret", "set ATLAS_MCP_WRITE_CLIENT_SECRET in secrets.env");
  else {
    const found = await probeMcp({ clientId: writer, clientSecret: writerSecret, fetch: send });
    add("writes", found.state === "ok", found.state === "ok" ? "the write sign-in works" : found.state === "refused" ? "Atlas refuses the write sign-in" : found.why, found.state === "refused" ? (found.address ? "add " + found.address + " to the write configuration's access list" : "make a new secret for the write configuration and set it in secrets.env") : "try again in a few minutes");
  }
  const reviewer = ["ANTHROPIC_API_KEY", "GEMINI_API_KEY"].some((name) => secrets[name] && secrets[name] !== "none");
  if (writer && values?._writes !== false && checks.at(-1).ok) add("write-review", reviewer, reviewer ? "proposed changes can be reviewed" : "no change can be approved: the reviewer has no model key", "set ANTHROPIC_API_KEY or GEMINI_API_KEY in secrets.env and restart the runner");
  if (agentEnv && (!agentEnv.VOYAGE_API_KEY || agentEnv.VOYAGE_API_KEY === "none")) checks.push({ id: "memory", ok: true, note: true, detail: "long-term memory does not work without VOYAGE_API_KEY: only the current conversation is kept (optional)", fix: "" });
  return checks;
}

export function report(checks) {
  const lines = checks.map((check) => (check.note ? "note  " : check.ok ? "ok    " : "FAIL  ") + check.id + ": " + check.detail + (check.ok ? "" : "\n      fix: " + check.fix));
  const bad = checks.filter((check) => !check.ok).length;
  return lines.join("\n") + "\n" + (bad === 0 ? "Everything checked is in order." : bad + " to fix.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { AGENT_DIR, DEFAULT_NODE10, LOCAL_DIR } = await import("./config.mjs");
  const checks = await runDoctor({ agentDir: AGENT_DIR, runnerDir: LOCAL_DIR, node10: process.env.NODE10 || DEFAULT_NODE10 });
  console.log(report(checks));
  process.exitCode = checks.every((check) => check.ok) ? 0 : 1;
}
