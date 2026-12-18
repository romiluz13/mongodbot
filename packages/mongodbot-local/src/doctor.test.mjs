import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { report, runDoctor } from "./doctor.mjs";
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

async function doctor(t, options = {}, { fetch = answers(), commands = run() } = {}) {
  const made = install(options);
  t.after(() => rmSync(made.dir, { recursive: true, force: true }));
  return runDoctor({ ...made, fetch, run: commands, nodeVersion: "26.15.0", node10: "node10" });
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
