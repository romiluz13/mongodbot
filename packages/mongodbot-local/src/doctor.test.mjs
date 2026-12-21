import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { report, runDoctor } from "./doctor.mjs";
import { startTimeOf } from "./runnerDir.mjs";
import { monotonicMs } from "./watchdog.mjs";
import { scratchDir } from "./testSupport.mjs";

const AGENT_ENV = "ATLAS_MCP_CLIENT_ID=agent-id\nATLAS_MCP_CLIENT_SECRET=agent-secret\nANTHROPIC_API_KEY=sk-ant-secret\nMONGODBOT_PROJECT_ID=64a1f3c2e8b94d0012c7a5e1\nMONGODBOT_CLUSTER_NAME=c\nMONGODBOT_DATABASE_NAME=d\n";
const VALUES = { atlasSignalClientId: "signal-id", gateConfig: { groupId: "64a1f3c2e8b94d0012c7a5e1", clusterName: "c", database: "d" }, pollConfig: {}, telegramChatId: 1, invokeConfig: {}, agentEngineClientId: "a", agentEngineClientSecret: "s" };

function install({ agentEnv = AGENT_ENV, values = VALUES, secrets = "ATLAS_SIGNAL_CLIENT_SECRET=signal-secret\n" } = {}) {
  const dir = scratchDir("doctor-");
  const agentDir = path.join(dir, "agent");
  const runnerDir = path.join(dir, "runner");
  mkdirSync(agentDir);
  mkdirSync(runnerDir);
  if (agentEnv !== null) writeFileSync(path.join(agentDir, ".env"), agentEnv);
  if (values !== null) writeFileSync(path.join(runnerDir, "values.json"), JSON.stringify(values));
  writeFileSync(path.join(runnerDir, "secrets.env"), secrets);
  return { dir, agentDir, runnerDir };
}

const answers = (over = {}) => async (url) => {
  const at = String(url);
  if (at.includes("/oauth/token")) return over.token?.() ?? Response.json({ access_token: "t" });
  if (at.includes("mcp.mongodb.com")) return over.mcp?.() ?? Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [] } });
  if (at.includes("/alerts")) return over.alerts?.() ?? Response.json({ results: [] });
  return Response.json({});
};
const run = (missing = []) => (command) => ({ status: missing.includes(command) ? 1 : 0, stdout: command === "node10" ? "v10.18.1\n" : "v26.15.0" });

async function doctor(t, options = {}, { fetch = answers(), commands = run(), platform = "darwin", arch = "x64", state = beating } = {}) {
  const made = install(options);
  t.after(() => rmSync(made.dir, { recursive: true, force: true }));
  state(made.runnerDir);
  return runDoctor({ ...made, fetch, run: commands, platform, arch, nodeVersion: "26.15.0", node10: "node10" });
}
// What a runner that is watching leaves in its directory.
function beating(runnerDir, { ready = true, beat = 0 } = {}) {
  writeFileSync(path.join(runnerDir, "runner.pid"), JSON.stringify({ pid: process.pid, startedAt: startTimeOf(process.pid) }));
  if (ready) writeFileSync(path.join(runnerDir, "runner-ready"), JSON.stringify({ pid: process.pid, at: Date.now() }));
  writeFileSync(path.join(runnerDir, "heartbeat"), new Date().toISOString() + " " + process.pid + " " + (monotonicMs() - beat) + "\n");
}
const failed = (checks) => checks.filter((check) => !check.ok).map((check) => check.id);

test("a complete install passes every check, and no secret is in the report", async (t) => {
  const checks = await doctor(t);
  assert.deepStrictEqual(failed(checks), []);
  assert.doesNotMatch(report(checks), /agent-secret|sk-ant-secret|signal-secret/);
});

test("a missing tool is one failed check with one fix", async (t) => {
  const checks = await doctor(t, {}, { commands: run(["docker", "podman", "agentengine"]) });
  assert.deepStrictEqual(failed(checks), ["containers", "agentengine"]);
  for (const check of checks.filter((c) => !c.ok)) assert.ok(check.fix.length > 0, check.id);
});

test("with no settings files it says which to make, and asks Atlas and the model nothing", async (t) => {
  const asked = [];
  const checks = await doctor(t, { agentEnv: null, values: null }, { fetch: async (url) => (asked.push(url), Response.json({})) });
  assert.deepStrictEqual(failed(checks), ["agent-settings", "runner-settings"]);
  assert.deepStrictEqual(asked, []);
  assert.match(report(checks), /pnpm run onboard/);
});

test("a sign-in Atlas refuses names the address to add", async (t) => {
  const mcp = () => Response.json({ detail: "IP address 203.0.113.7 is not allowed" }, { status: 403 });
  const checks = await doctor(t, {}, { fetch: answers({ mcp }) });
  assert.deepStrictEqual(failed(checks), ["agent-sign-in"]);
  assert.match(report(checks), /203\.0\.113\.7/);
});

test("a model that refuses is a failed check with the provider's words", async (t) => {
  const fetch = async (url) => (String(url).includes("anthropic") ? Response.json({ error: { message: "credit balance too low" } }, { status: 400 }) : answers()(url));
  const checks = await doctor(t, {}, { fetch });
  assert.deepStrictEqual(failed(checks), ["model"]);
  assert.match(report(checks), /credit balance too low/);
  assert.doesNotMatch(report(checks), /falls back to/);
});

test("a refused model says whether the backup answered a test call", async (t) => {
  const agentEnv = AGENT_ENV + "\nGEMINI_API_KEY=g\nMONGODBOT_BACKUP_MODEL=google/gemini-3.8-flash\n";
  for (const [backupReply, wanted] of [[Response.json({}), /backup google\/gemini-3\.8-flash answers/], [Response.json({ error: { message: "key not valid" } }, { status: 400 }), /backup google\/gemini-3\.8-flash refused.*key not valid/]]) {
    const fetch = async (url) => (String(url).includes("anthropic") ? Response.json({ error: { message: "credit balance too low" } }, { status: 400 }) : String(url).includes("generativelanguage") ? backupReply.clone() : answers()(url));
    const checks = await doctor(t, { agentEnv }, { fetch });
    assert.deepStrictEqual(failed(checks), ["model"]);
    assert.match(report(checks), wanted);
    // Only a backup that answered covers the refused model: setup may then succeed with a warning.
    assert.equal(checks.find((check) => check.id === "model").covered === true, String(wanted).includes("answers"));
  }
});

test("without a memory key the doctor says memory does not work, not that it is off", async (t) => {
  assert.match(report(await doctor(t)), /note  memory: long-term memory does not work without VOYAGE_API_KEY: only the current conversation is kept/);
});

test("a write credential that is the agent's own fails, and no write credential does not", async (t) => {
  const checks = await doctor(t, { secrets: "ATLAS_SIGNAL_CLIENT_SECRET=s\nATLAS_MCP_CLIENT_ID=same\nATLAS_MCP_WRITE_CLIENT_ID=same\nATLAS_MCP_WRITE_CLIENT_SECRET=w\n" });
  assert.deepStrictEqual(failed(checks), ["writes"]);
});

const systemd = (linger) => (command, args) => (command === "loginctl" ? { status: 0, stdout: "Linger=" + linger + "\n" } : run()(command, args));

test("on Linux with systemd it reports whether the bot survives logout", async (t) => {
  const off = await doctor(t, {}, { platform: "linux", commands: systemd("no") });
  assert.deepStrictEqual(failed(off), ["linger"]);
  assert.match(report(off), /stops when you log out\n\s+fix: sudo loginctl enable-linger /);
  const on = await doctor(t, {}, { platform: "linux", commands: systemd("yes") });
  assert.deepStrictEqual(failed(on), []);
  assert.ok(on.some((check) => check.id === "linger"));
  assert.ok(!(await doctor(t)).some((check) => check.id === "linger"));
});

test("it says when the runner is not running or not watching, and how to start it", async (t) => {
  const down = () => {};
  const waiting = (dir) => beating(dir, { ready: false });
  const hung = (dir) => beating(dir, { beat: 10 * 60000 });
  for (const [state, detail] of [[down, /runner is not running, so nothing is being watched/], [waiting, /not watching yet/], [hung, /stopped checking/]]) {
    const checks = await doctor(t, {}, { state });
    assert.deepStrictEqual(failed(checks), ["running"]);
    assert.match(report(checks), detail);
    assert.match(report(checks), /pnpm run local:start.*closing that terminal stops MongoDBot/);
  }
  const installed = await doctor(t, {}, { state: down, platform: "linux", commands: systemd("yes") });
  assert.match(report(installed), /systemctl --user restart mongodbot-runner/);
  const byHand = await doctor(t, {}, { state: down, platform: "linux", commands: (command, args) => (args[1] === "cat" ? { status: 1 } : systemd("yes")(command, args)) });
  assert.match(report(byHand), /pnpm run local:start/);
  assert.match(report(await doctor(t)), /ok    running: the runner is running and watching/);
});

test("on Apple Silicon a Node 10 that will not run names Rosetta", async (t) => {
  const commands = (command) => (command === "node10" ? { status: 1, stdout: "" } : run()(command));
  const arm = await doctor(t, {}, { commands, arch: "arm64" });
  assert.match(report(arm), /softwareupdate --install-rosetta/);
  assert.doesNotMatch(report(await doctor(t, {}, { commands, arch: "x64" })), /rosetta/i);
});
