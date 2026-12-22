import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parseEnv } from "node:util";
import { loadConfig } from "./config.mjs";
import { scratchDir } from "./testSupport.mjs";
import { askAgent, commandRunner, guideStatus, runGuide, setAnswers, upsertEnv, withoutTerminal } from "./guide.mjs";
import { startTimeOf } from "./runnerDir.mjs";
import { createTelegramNotify } from "./telegramNotify.mjs";

const GROUP = "64a1f3c2e8b94d0012c7a5e1";
const INVOKE = "Invoke  http://localhost:3000/api/v1/projects/0c9e2a1b-1111/workspaces/ws-42/invoke";
const ANSWERS = { projectId: GROUP, clusterName: "watched", databaseName: "app", modelKey: "sk-ant-key", voyageKey: "pa-voyage", memoryTest: "yes", changes: "none", create: "no", updates: "yes", agentId: "mcp-client", agentSecret: "mcp-secret", readerId: "sa-client", readerSecret: "sa-secret" };

function checkout() {
  const dir = scratchDir("guide-");
  const repo = path.join(dir, "repo");
  const runnerDir = path.join(dir, "runner");
  const agentDir = path.join(repo, "agents/mongodbot");
  const local = path.join(repo, "packages/mongodbot-local");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(local, { recursive: true });
  writeFileSync(path.join(agentDir, "env.sample"), "ANTHROPIC_API_KEY=none\nGEMINI_API_KEY=none\nVOYAGE_API_KEY=\nATLAS_MCP_CLIENT_ID=\nATLAS_MCP_CLIENT_SECRET=\nMONGODBOT_PROJECT_ID=\nMONGODBOT_CLUSTER_NAME=\nMONGODBOT_DATABASE_NAME=\nMONGODBOT_TIME_ZONE=UTC\n");
  for (const name of ["values.example.json", "secrets.sample"]) writeFileSync(path.join(local, name), readFileSync(path.resolve(import.meta.dirname, "..", name)));
  writeFileSync(path.join(repo, "project-config.yaml"), "memory:\n  # ships as Claude\n  extraction_llm:\n    provider: anthropic          # one of\n    model: claude-haiku-5-5      # default\n    api_key_secret: ANTHROPIC_API_KEY\n\n  background_extraction:\n    model: keep\n");
  return { dir, repo, runnerDir, agentDir };
}

const CONFIGS = [{ clientId: "mcp-client", roles: ["GROUP_DATA_ACCESS_READ_ONLY"] }, { clientId: "w-client", roles: ["GROUP_OWNER"] }];
const listed = (configs) => ({ status: 0, stdout: JSON.stringify({ results: configs }) });

async function guide(t, made, answers = ANSWERS, { fail, platform = "linux", probeAgent = async () => ({ state: "ok" }), readAlerts = async () => ({ ok: true }), checkKey = async () => ({ state: "ok" }), verify, beats = true, reply = () => undefined, chat = async () => ({ ok: true }), telegramFetch, sleep = async () => {}, sshConnection = "", envs = [] } = {}) {
  const asked = [];
  const ran = [];
  const said = [];
  const prompts = {};
  const run = (command, args, options) => {
    const line = [command, ...args].join(" ");
    ran.push(line);
    envs.push([line, options?.env]);
    if (line === "agentengine init") {
      mkdirSync(path.join(made.agentDir, ".agentengine"), { recursive: true });
      writeFileSync(path.join(made.agentDir, ".agentengine/state.json"), "{}");
    }
    if (beats && line.startsWith("systemctl --user enable")) writeFileSync(path.join(made.runnerDir, "runner-ready"), JSON.stringify({ pid: process.pid, at: Date.now() + 1000 }));
    const own = reply(line);
    if (own) return { stdout: "", stderr: "", ...own };
    if (line.startsWith("loginctl show-user")) return { status: 0, stdout: "Linger=yes\n", stderr: "" };
    if (fail === line) return { status: 1, stdout: "", stderr: "" };
    if (line.startsWith("atlas api remoteMcpConfigurations listGroupMcpConfigs")) return { ...listed(CONFIGS), stderr: "" };
    if (line === "systemctl --user is-enabled --quiet mongodbot-update.timer") return { status: 1, stdout: "", stderr: "" };
    return { status: 0, stdout: line === "pnpm run local:stack" ? INVOKE : "", stderr: "" };
  };
  const ask = async (id, question) => (asked.push(id), (prompts[id] = question), answers[id] ?? "");
  const code = await runGuide({ repo: made.repo, runnerDir: made.runnerDir, ask, run, say: (line) => said.push(line), timeZone: "Asia/Jerusalem", check: async () => [], platform, probeAgent, readAlerts, checkKey, verify, chat, telegramFetch, pairingCode: () => "482913", sshConnection, sleep });
  return { code, asked, ran, prompts, said: said.join("\n") };
}
const envOf = (file) => parseEnv(readFileSync(file, "utf8"));

test("from a fresh clone it asks for what it needs, writes private settings files and starts everything", async (t) => {
  const made = checkout();
  t.after(() => rmSync(made.dir, { recursive: true, force: true }));
  const { code, ran, said } = await guide(t, made);
  assert.strictEqual(code, 0);
  const agent = envOf(path.join(made.agentDir, ".env"));
  assert.deepStrictEqual([agent.ANTHROPIC_API_KEY, agent.GEMINI_API_KEY, agent.MONGODBOT_PROJECT_ID, agent.ATLAS_MCP_CLIENT_SECRET, agent.MONGODBOT_TIME_ZONE], ["sk-ant-key", "none", GROUP, "mcp-secret", "Asia/Jerusalem"]);
  const secrets = envOf(path.join(made.runnerDir, "secrets.env"));
  assert.deepStrictEqual([secrets.ATLAS_SIGNAL_CLIENT_SECRET, secrets.ANTHROPIC_API_KEY, secrets.ATLAS_MCP_CLIENT_ID], ["sa-secret", "sk-ant-key", "mcp-client"]);
  const values = JSON.parse(readFileSync(path.join(made.runnerDir, "values.json"), "utf8"));
  assert.deepStrictEqual([values.gateConfig.groupId, values.gateConfig.timeZone, values.atlasSignalClientId, values.invokeConfig.projectId, values.invokeConfig.workspaceId], [GROUP, "Asia/Jerusalem", "sa-client", "0c9e2a1b-1111", "ws-42"]);
  for (const file of [path.join(made.agentDir, ".env"), path.join(made.runnerDir, "secrets.env")]) assert.strictEqual(statSync(file).mode & 0o777, 0o600, file);
  const steps = ran.filter((line) => /^(pnpm|agentengine init)|systemctl --user (stop|daemon-reload|enable|disable)/.test(line));
  assert.deepStrictEqual(steps, ["pnpm run build:mongodbot", "agentengine init", "systemctl --user stop mongodbot-runner mongodbot-stack", "pnpm run local:stack:stop", "pnpm run local:stack", "pnpm run local:setup", "pnpm run local:units", "systemctl --user daemon-reload", "systemctl --user enable --now mongodbot-stack mongodbot-runner mongodbot-health.timer mongodbot-update.timer"]);
  assert.doesNotMatch(said, /sk-ant-key|mcp-secret|sa-secret|pa-voyage/);
  // The runner itself accepts what setup wrote.
  loadConfig({ ...envOf(path.join(made.runnerDir, "secrets.env")) }, made.runnerDir);
});

test("without systemd it says how to start the runner instead of failing", async (t) => {
  const made = checkout();
  t.after(() => rmSync(made.dir, { recursive: true, force: true }));
  const { code, ran, said } = await guide(t, made, ANSWERS, { platform: "darwin" });
  assert.strictEqual(code, 0);
  assert.ok(!ran.some((line) => line.startsWith("systemctl") || line.endsWith("local:units")));
  assert.match(said, /pnpm run local:start/);
});

test("run again, it asks for nothing it already has", async (t) => {
  const made = checkout();
  t.after(() => rmSync(made.dir, { recursive: true, force: true }));
  await guide(t, made);
  const again = await guide(t, made, {});
  assert.strictEqual(again.code, 0);
  assert.deepStrictEqual(again.asked, []);
  assert.ok(!again.ran.includes("agentengine init"));
});

test("a failed step stops with its name, keeps what was entered, and the next run goes on from there", async (t) => {
  const made = checkout();
  t.after(() => rmSync(made.dir, { recursive: true, force: true }));
  const stopped = await guide(t, made, ANSWERS, { fail: "pnpm run local:stack" });
  assert.strictEqual(stopped.code, 1);
  assert.match(stopped.said, /local:stack.*pnpm run doctor/s);
  const next = await guide(t, made, {});
  assert.strictEqual(next.code, 0);
  assert.deepStrictEqual(next.asked, []);
});

test("a Gemini key is written as Gemini's, and no Anthropic key is invented", async (t) => {
  const made = checkout();
  t.after(() => rmSync(made.dir, { recursive: true, force: true }));
  await guide(t, made, { ...ANSWERS, modelKey: "AIza-key" });
  const agent = envOf(path.join(made.agentDir, ".env"));
  assert.deepStrictEqual([agent.GEMINI_API_KEY, agent.ANTHROPIC_API_KEY], ["AIza-key", "none"]);
  // Memory extraction names its own model, so it moves to Gemini too.
  const project = readFileSync(path.join(made.repo, "project-config.yaml"), "utf8");
  assert.match(project, /extraction_llm:\n    provider: gemini\n    model: gemini-3\.5-flash-lite\n    api_key_secret: GEMINI_API_KEY\n\n  background_extraction:\n    model: keep/);
});

test("a value already set in a file is never replaced, and a value with a line break is refused", () => {
  const dir = scratchDir("upsert-");
  const file = path.join(dir, ".env");
  writeFileSync(file, "A=mine\n# B=\nC=none\n");
  upsertEnv(file, null, { A: "other", B: "two", C: "three", D: "four" });
  assert.deepStrictEqual({ ...parseEnv(readFileSync(file, "utf8")) }, { A: "mine", B: "two", C: "three", D: "four" });
  assert.throws(() => upsertEnv(file, null, { E: "x\nF=y" }), /E/);
  assert.ok(existsSync(file));
  rmSync(dir, { recursive: true, force: true });
});

test("with full control it keeps the writer for the runner alone and opens only what was agreed", async (t) => {
  const made = checkout();
  t.after(() => rmSync(made.dir, { recursive: true, force: true }));
  const { code } = await guide(t, made, { ...ANSWERS, changes: "full", paid: "yes", maxTier: "M30", writerId: "w-client", writerSecret: "w-secret" });
  assert.strictEqual(code, 0);
  const secrets = envOf(path.join(made.runnerDir, "secrets.env"));
  assert.deepStrictEqual([secrets.ATLAS_MCP_WRITE_CLIENT_ID, secrets.ATLAS_MCP_CLIENT_ID], ["w-client", "mcp-client"]);
  assert.doesNotMatch(readFileSync(path.join(made.agentDir, ".env"), "utf8"), /w-secret|w-client/);
  const { _gatedWrites: gated } = JSON.parse(readFileSync(path.join(made.runnerDir, "values.json"), "utf8"));
  assert.deepStrictEqual([gated.clusters.enabled, gated.clusters.tiers, gated.pauseResume.enabled, gated.projects.enabled], [true, ["M10", "M20", "M30"], true, false]);
});

test("pre-filled answers leave private choices and credentials to the owner", async (t) => {
  const made = checkout();
  t.after(() => rmSync(made.dir, { recursive: true, force: true }));
  setAnswers(made.runnerDir, ["projectId=" + GROUP, "clusterName=watched", "databaseName=app", "changes=none", "updates=no", "memoryTest=yes", "agentId=mcp-client", "readerId=sa-client"]);
  assert.throws(() => setAnswers(made.runnerDir, ["create=yes"]), /typed by the person/);
  assert.throws(() => setAnswers(made.runnerDir, ["agentSecret=x"]), /secret/);
  assert.throws(() => setAnswers(made.runnerDir, ["changes=everything"]), /full or none/);
  const left = () => guideStatus({ repo: made.repo, runnerDir: made.runnerDir }).filter((q) => !q.answered).map((q) => q.id);
  assert.deepStrictEqual(left(), ["timeZone", "expertCheckup", "create", "modelKey", "voyageKey", "telegramToken"]);
  const { asked, code } = await guide(t, made);
  assert.strictEqual(code, 0);
  assert.deepStrictEqual(asked, ["timeZone", "modelKey", "voyageKey", "telegramToken", "interruptCriticalCapacity", "expertCheckup", "create", "agentSecret", "readerSecret"]);
  assert.deepStrictEqual(left(), []);
});

test("a sign-in Atlas does not accept stops setup before anything is started", async (t) => {
  const made = checkout();
  t.after(() => rmSync(made.dir, { recursive: true, force: true }));
  for (const found of [{ state: "refused", cause: "secret", address: "" }, { state: "unknown", why: "the token request answered HTTP 503" }]) {
    const { code, ran, said } = await guide(t, made, ANSWERS, { probeAgent: async () => found });
    assert.strictEqual(code, 1);
    assert.match(said, /agent sign-in does not work yet/);
    assert.ok(!ran.includes("pnpm run local:stack"));
  }
});

test("a turned-away address is added only when the person says so", async (t) => {
  const made = checkout();
  t.after(() => rmSync(made.dir, { recursive: true, force: true }));
  const refused = { state: "refused", cause: "access", address: "203.0.113.7" };
  const no = await guide(t, made, ANSWERS, { probeAgent: async () => refused });
  assert.strictEqual(no.code, 1);
  assert.ok(no.asked.includes("allowAddress"));
  assert.ok(!no.ran.some((line) => line.startsWith("atlas api")));
  assert.match(no.said, /203\.0\.113\.7/);
});

test("the agent's own sign-in is never accepted for writing", async (t) => {
  const made = checkout();
  t.after(() => rmSync(made.dir, { recursive: true, force: true }));
  const { code, ran, said } = await guide(t, made, { ...ANSWERS, changes: "full", paid: "no", writerId: "mcp-client", writerSecret: "w-secret" });
  assert.strictEqual(code, 1);
  assert.match(said, /agent's own sign-in/);
  assert.ok(!ran.includes("pnpm run local:stack"));
});

test("it claims success only when the runner beats and the checks pass", async (t) => {
  for (const [options, wanted] of [[{ beats: false }, /runner did not come up/], [{ verify: async () => [{ detail: "Atlas refuses it", fix: "add the address" }] }, /not right yet:\n- Atlas refuses it: add the address/]]) {
    const made = checkout();
    t.after(() => rmSync(made.dir, { recursive: true, force: true }));
    const { code, said } = await guide(t, made, ANSWERS, options);
    assert.strictEqual(code, 1);
    assert.match(said, wanted);
    assert.doesNotMatch(said, /running and watching/);
  }
});

test("updates are enabled only when asked for", async (t) => {
  const made = checkout();
  t.after(() => rmSync(made.dir, { recursive: true, force: true }));
  const { ran } = await guide(t, made, { ...ANSWERS, updates: "no" });
  assert.ok(ran.includes("systemctl --user enable --now mongodbot-stack mongodbot-runner mongodbot-health.timer"));
  assert.ok(ran.includes("systemctl --user disable --now mongodbot-update.timer"));
});

const scratch = (t) => {
  const made = checkout();
  t.after(() => rmSync(made.dir, { recursive: true, force: true }));
  return made;
};
const FULL = { ...ANSWERS, changes: "full", paid: "no", writerId: "w-client", writerSecret: "w-secret" };

test("a probe's output never reaches the terminal", () => {
  const shown = [];
  const run = commandRunner(process.env, (text) => shown.push(text));
  run(process.execPath, ["-e", "console.log('MARKER')"], { quiet: true });
  assert.deepStrictEqual(shown, []);
  run(process.execPath, ["-e", "console.log('MARKER')"]);
  assert.match(shown.join(""), /MARKER/);
});

test("the user manager is probed quietly", async (t) => {
  const made = scratch(t);
  const quiet = [];
  const code = await runGuide({ repo: made.repo, runnerDir: made.runnerDir, ask: async (id) => ANSWERS[id] ?? "", run: (command, args, options) => (quiet.push([[command, ...args].join(" "), options?.quiet === true]), { status: 1, stdout: "", stderr: "" }), say: () => {}, check: async () => [], platform: "linux", probeAgent: async () => ({ state: "ok" }), readAlerts: async () => ({ ok: true }), checkKey: async () => ({ state: "ok" }), chat: async () => ({ ok: true }), sleep: async () => {} });
  assert.strictEqual(code, 1);
  for (const [line, wasQuiet] of quiet) if (/show-environment|is-active|is-enabled|auth status|systemctl --user show /.test(line)) assert.ok(wasQuiet, line);
});

test("one yes adds one sign-in's address, and the next sign-in is asked about again", async (t) => {
  const made = scratch(t);
  await guide(t, made, FULL);
  const turned = new Set(["mcp-client", "w-client"]);
  const probeAgent = async ({ clientId }) => (turned.delete(clientId) ? { state: "refused", cause: "access", address: "203.0.113.7" } : { state: "ok" });
  const reply = (line) => (line.includes("listGroupMcpConfigs") ? listed(CONFIGS.map((c) => ({ ...c, mcpConfigId: c.clientId }))) : undefined);
  const next = await guide(t, made, { allowAddress: "yes" }, { probeAgent, reply });
  assert.strictEqual(next.code, 0, next.said);
  assert.strictEqual(next.asked.filter((id) => id === "allowAddress").length, 2);
});

test("a yes to creating sign-ins that was saved earlier is asked again", async (t) => {
  const made = scratch(t);
  mkdirSync(made.runnerDir, { recursive: true });
  writeFileSync(path.join(made.runnerDir, "onboard-answers.json"), JSON.stringify({ create: "yes" }));
  const { asked, ran } = await guide(t, made);
  assert.ok(asked.includes("create"));
  assert.ok(!ran.some((line) => line.startsWith("atlas api serviceAccounts create")));
});

test("an agent sign-in that can change data stops setup", async (t) => {
  for (const answers of [ANSWERS, FULL]) {
    const made = scratch(t);
    const reply = (line) => (line.includes("listGroupMcpConfigs") ? listed([{ clientId: "mcp-client", roles: ["GROUP_OWNER"] }, { clientId: "w-client", roles: ["GROUP_OWNER"] }]) : undefined);
    const { code, ran, said } = await guide(t, made, answers, { reply });
    assert.strictEqual(code, 1);
    assert.match(said, /agent's sign-in can change data.*GROUP_OWNER/s);
    assert.ok(!ran.includes("pnpm run local:stack"));
  }
});

test("when Atlas cannot say what the agent may do, full control stops and read-only says so", async (t) => {
  const reply = (line) => (line.includes("listGroupMcpConfigs") ? { status: 1 } : undefined);
  const full = await guide(t, scratch(t), FULL, { reply });
  assert.strictEqual(full.code, 1);
  assert.match(full.said, /could not check.*read-only/s);
  const refused = await guide(t, scratch(t), { ...ANSWERS, agentReadOnly: "no" }, { reply });
  assert.strictEqual(refused.code, 1);
  assert.ok(!refused.ran.includes("pnpm run local:stack"));
  const none = await guide(t, scratch(t), { ...ANSWERS, agentReadOnly: "yes" }, { reply });
  assert.ok(none.asked.includes("agentReadOnly"));
  assert.strictEqual(none.code, 0, none.said);
  assert.match(none.said, new RegExp("client id ends in client, on project " + GROUP));
  const made = scratch(t);
  mkdirSync(made.runnerDir, { recursive: true });
  writeFileSync(path.join(made.runnerDir, "onboard-answers.json"), JSON.stringify({ agentReadOnly: "yes" }));
  const saved = await guide(t, made, { ...ANSWERS, agentReadOnly: "no" }, { reply });
  assert.ok(saved.asked.includes("agentReadOnly"), "a saved yes is asked again");
  assert.strictEqual(saved.code, 1);
  assert.match(none.said.split("\n").slice(-4).join("\n"), /could not check.*read-only/s);
});

test("an install that runs from another folder is left alone", async (t) => {
  const reply = (line) => (line.startsWith("systemctl --user show -p WorkingDirectory") ? { status: 0, stdout: "/somewhere/else\n" } : undefined);
  const { code, ran, said } = await guide(t, scratch(t), ANSWERS, { reply });
  assert.strictEqual(code, 1);
  assert.match(said, /\/somewhere\/else/);
  assert.ok(!ran.some((line) => / stop|local:stack/.test(line)));
});

test("a stack that will not stop stops setup", async (t) => {
  const stuck = await guide(t, scratch(t), ANSWERS, { fail: "pnpm run local:stack:stop" });
  assert.strictEqual(stuck.code, 1);
  assert.ok(!stuck.ran.includes("pnpm run local:stack"));
});

test("a runner left in a terminal stops setup before anything is written, and a stopped one does not", async (t) => {
  const reply = (line) => (line === "systemctl --user is-active --quiet mongodbot-runner" ? { status: 3 } : undefined);
  const made = scratch(t);
  mkdirSync(made.runnerDir, { recursive: true });
  const pidFile = path.join(made.runnerDir, "runner.pid");
  writeFileSync(pidFile, JSON.stringify({ pid: process.pid, startedAt: startTimeOf(process.pid) }));
  const left = await guide(t, made, ANSWERS, { reply });
  assert.strictEqual(left.code, 1);
  assert.match(left.said, /another terminal/);
  assert.deepStrictEqual(left.asked, []);
  assert.ok(!existsSync(path.join(made.agentDir, ".env")));
  writeFileSync(pidFile, JSON.stringify({ pid: process.pid, startedAt: "a start long ago" }));
  writeFileSync(path.join(made.runnerDir, "heartbeat"), new Date().toISOString() + " 1 1\n");
  const gone = await guide(t, made, ANSWERS, { beats: true, reply: (line) => (line === "systemctl --user is-active --quiet mongodbot-stack" ? { status: 3 } : undefined) });
  assert.strictEqual(gone.code, 0, gone.said);
});

test("a runner that takes a few minutes to get ready is still success", async (t) => {
  const made = scratch(t);
  let waited = 0;
  const sleep = async (ms) => {
    waited += ms;
    if (waited >= 180000) writeFileSync(path.join(made.runnerDir, "runner-ready"), JSON.stringify({ pid: process.pid, at: Date.now() + 1000 }));
  };
  const { code, said } = await guide(t, made, ANSWERS, { beats: false, sleep });
  assert.strictEqual(code, 0, said);
});

test("the test message ends at a done frame ended either way, on a stream that stays open", async () => {
  for (const end of ["\n\n", "\r\n\r\n"]) {
    const frame = "data: " + JSON.stringify({ chunk_type: "done", content: "ok" }) + end;
    const body = new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode(frame)) });
    const found = await askAgent("http://playground", { fetch: async () => new Response(body), timeoutMs: 200 });
    assert.deepStrictEqual(found.ok, true, JSON.stringify([end, found]));
  }
});

test("a spaced assignment counts as the line, and another run's temporary file is left alone", () => {
  const dir = scratchDir("upsert-");
  const file = path.join(dir, ".env");
  writeFileSync(file, "A =old\n");
  writeFileSync(file + ".tmp", "theirs");
  upsertEnv(file, null, { A: "new" }, { replace: true });
  assert.strictEqual(readFileSync(file, "utf8"), "A=new\n");
  assert.strictEqual(readFileSync(file + ".tmp", "utf8"), "theirs");
  rmSync(dir, { recursive: true, force: true });
});

test("a heartbeat from a runner still waiting for its agent is not success", async (t) => {
  const made = scratch(t);
  const reply = (line) => {
    if (line.startsWith("systemctl --user enable")) writeFileSync(path.join(made.runnerDir, "heartbeat"), new Date(Date.now() + 1000).toISOString() + " 1 1\n");
    return undefined;
  };
  const { code, said } = await guide(t, made, ANSWERS, { beats: false, reply });
  assert.strictEqual(code, 1);
  assert.match(said, /runner did not come up/);
});

test("an agent that does not answer a test message is not success", async (t) => {
  const { code, said } = await guide(t, scratch(t), ANSWERS, { chat: async () => ({ ok: false, reason: "HTTP 500" }) });
  assert.strictEqual(code, 1);
  assert.match(said, /did not answer a test message: HTTP 500/);
  assert.doesNotMatch(said, /running and watching/);
});

test("choosing no changes turns an earlier full install off even when setup then fails", async (t) => {
  const made = scratch(t);
  await guide(t, made, FULL);
  setAnswers(made.runnerDir, ["changes=none"]);
  const next = await guide(t, made, {}, { readAlerts: async () => ({ ok: false, detail: "Atlas refuses it" }) });
  assert.strictEqual(next.code, 1);
  assert.strictEqual(JSON.parse(readFileSync(path.join(made.runnerDir, "values.json"), "utf8"))._writes, false);
  assert.ok(next.ran.includes("systemctl --user try-restart mongodbot-runner"));
});

test("an update timer that will not go off is not reported as off", async (t) => {
  for (const reply of [(line) => (line === "systemctl --user disable --now mongodbot-update.timer" ? { status: 1 } : undefined), (line) => (line === "systemctl --user is-enabled --quiet mongodbot-update.timer" ? { status: 0 } : undefined)]) {
    const { code, said } = await guide(t, scratch(t), { ...ANSWERS, updates: "no" }, { reply });
    assert.strictEqual(code, 1);
    assert.match(said, /automatic updates are still on/);
  }
});

test("a value is replaced once, in the line that counts, and the file is swapped whole", () => {
  const dir = scratchDir("upsert-");
  const file = path.join(dir, ".env");
  writeFileSync(file, "# A=\nA=old\nB=1\nA=older\n");
  const before = statSync(file).ino;
  upsertEnv(file, null, { A: "new" }, { replace: true });
  assert.strictEqual(readFileSync(file, "utf8"), "# A=\nA=new\nB=1\n");
  assert.notStrictEqual(statSync(file).ino, before);
  rmSync(dir, { recursive: true, force: true });
});

test("a ready marker left by a runner that died is not a running runner", async (t) => {
  const made = scratch(t);
  const sleep = async () => writeFileSync(path.join(made.runnerDir, "runner-ready"), JSON.stringify({ pid: 2 ** 22 + 1, at: Date.now() + 1000 }));
  const { code, said } = await guide(t, made, ANSWERS, { beats: false, sleep });
  assert.strictEqual(code, 1);
  assert.match(said, /runner did not come up/);
});

test("only a person may confirm what setup could not check", () => {
  const dir = scratchDir("answers-");
  assert.throws(() => setAnswers(dir, ["agentReadOnly=yes"]), /typed by the person/);
  rmSync(dir, { recursive: true, force: true });
});

test("with nobody at the keyboard it names only what must be installed first", () => {
  const checks = [
    { id: "node10", ok: false, detail: "Node 10.18.1", fix: "mise install node@10.18.1" },
    { id: "agent-settings", ok: false, detail: "there is no .env", fix: "run `pnpm run onboard`" },
  ];
  const said = withoutTerminal("/clone", checks);
  assert.match(said, /mise install node@10\.18\.1/);
  assert.doesNotMatch(said, /there is no \.env/);
  assert.match(said, /cd \/clone && pnpm run onboard/);
  assert.doesNotMatch(withoutTerminal("/clone", [checks[1]]), /FAIL/);
});

const BOT = "123456:bot-token";
const WITH_PHONE = { ...ANSWERS, telegramToken: BOT, telegramStarted: "", telegramArrived: "yes" };
const OWNER = { id: 42, type: "private", first_name: "Dana", username: "dana_db" };
const NAMESAKE = { id: 7, type: "private", first_name: "Dana" };
const sent = (chat, text = "482913", agoSeconds = 0) => ({ chat, text, date: Math.floor(Date.now() / 1000) - agoSeconds });
const updates = (...messages) => async (url) => (assert.strictEqual(url, "https://api.telegram.org/bot" + BOT + "/getUpdates"), { json: async () => ({ ok: true, result: messages.map((message, i) => ({ update_id: i, message })) }) });
const valuesOf = (made) => JSON.parse(readFileSync(path.join(made.runnerDir, "values.json"), "utf8"));
const phoneOf = (made) => valuesOf(made)._telegramNotify;
const chatRecord = (made) => path.join(made.runnerDir, "telegram-notify/chat.json");
// What the started runner does with a chat it has not seen.
const registers = (made) => (line) => void (/^systemctl --user (enable|restart)/.test(line) && phoneOf(made) && createTelegramNotify({ dir: made.runnerDir, chatId: phoneOf(made).chatId }).register());

test("Telegram pairs the chat that sends the code shown on this computer, and no other", async (t) => {
  const made = checkout();
  t.after(() => rmSync(made.dir, { recursive: true, force: true }));
  const messages = [sent(OWNER, "/start"), sent(OWNER), sent(NAMESAKE, "hello"), sent({ id: -5, type: "group" })];
  const done = await guide(t, made, WITH_PHONE, { reply: registers(made), telegramFetch: updates(...messages) });
  assert.strictEqual(done.code, 0, done.said);
  assert.deepStrictEqual(phoneOf(made), { chatId: "42" });
  assert.strictEqual(envOf(path.join(made.runnerDir, "secrets.env")).TELEGRAM_BOT_TOKEN, BOT);
  assert.match(done.said, /482913/);
  assert.ok(JSON.parse(readFileSync(chatRecord(made), "utf8")).confirmedAt);
  assert.match(done.said, /Telegram notices are on/);
  assert.doesNotMatch(done.said, /bot-token/);
  loadConfig({ ...envOf(path.join(made.runnerDir, "secrets.env")) }, made.runnerDir);
  const again = await guide(t, made, {}, {});
  assert.strictEqual(again.code, 0);
  assert.deepStrictEqual(again.asked, []);
});

test("a setup message that has not arrived leaves the command that confirms it, and restarts nothing", async (t) => {
  const made = checkout();
  t.after(() => rmSync(made.dir, { recursive: true, force: true }));
  const done = await guide(t, made, { ...WITH_PHONE, telegramArrived: "no" }, { reply: registers(made), telegramFetch: updates(sent(OWNER)) });
  assert.strictEqual(done.code, 0, done.said);
  assert.ok(!done.ran.some((line) => line.includes("restart mongodbot-runner")));
  assert.ok(!JSON.parse(readFileSync(chatRecord(made), "utf8")).confirmedAt);
  assert.match(done.said, /pnpm run local:confirm-telegram/);
  assert.doesNotMatch(done.said, /Telegram notices are on|sent again/);
});

test("a chat id written as a number keeps its confirmation", async (t) => {
  const made = checkout();
  t.after(() => rmSync(made.dir, { recursive: true, force: true }));
  await guide(t, made, WITH_PHONE, { reply: registers(made), telegramFetch: updates(sent(OWNER)) });
  const file = path.join(made.runnerDir, "values.json");
  writeFileSync(file, JSON.stringify({ ...valuesOf(made), _telegramNotify: { chatId: 42 } }));
  const again = await guide(t, made, {}, {});
  assert.strictEqual(again.code, 0, again.said);
  assert.deepStrictEqual(again.asked, []);
  assert.ok(JSON.parse(readFileSync(chatRecord(made), "utf8")).confirmedAt);
});

test("a setup message Telegram never answered for is offered a new pairing on the next run", async (t) => {
  const made = checkout();
  t.after(() => rmSync(made.dir, { recursive: true, force: true }));
  await guide(t, made, WITH_PHONE, { telegramFetch: updates(sent(OWNER)), platform: "darwin" });
  const offline = createTelegramNotify({ dir: made.runnerDir, chatId: "42", token: BOT, fetch: async () => { throw new TypeError("offline"); } });
  offline.register();
  await offline.flush();
  const again = await guide(t, made, WITH_PHONE, { telegramFetch: updates(sent(OWNER)), platform: "darwin" });
  assert.strictEqual(again.code, 0, again.said);
  assert.deepStrictEqual(again.asked, ["telegramToken", "telegramStarted"]);
  assert.strictEqual(existsSync(chatRecord(made)), false, "the next start sends it anew");
});

test("Telegram that cannot be set up is said out loud, does not stop setup, and is asked again", async (t) => {
  const refused = async () => ({ json: async () => ({ ok: false, error_code: 401 }) });
  const thrown = async (url) => { throw new TypeError("fetch failed for " + url); };
  for (const [telegramFetch, why] of [
    [refused, /does not accept that bot token/],
    [updates(), /code has not reached your bot/],
    [updates(sent(NAMESAKE, "111111")), /code has not reached your bot/],
    [updates(sent(OWNER, "482913", 3600)), /code has not reached your bot/],
    [updates(sent(OWNER), sent(NAMESAKE)), /more than one chat sent that code/],
    [thrown, /could not reach Telegram/],
  ]) {
    const made = checkout();
    t.after(() => rmSync(made.dir, { recursive: true, force: true }));
    const done = await guide(t, made, WITH_PHONE, { telegramFetch });
    assert.strictEqual(done.code, 0, done.said);
    assert.match(done.said, why);
    assert.match(done.said, /Telegram notices are NOT set up/);
    assert.doesNotMatch(done.said, /bot-token/);
    assert.strictEqual(phoneOf(made), undefined);
    const again = await guide(t, made, {}, {});
    assert.deepStrictEqual(again.asked, ["telegramToken"]);
  }
});

test("the bot token is saved under the name the runner reads it from", async (t) => {
  const made = checkout();
  t.after(() => rmSync(made.dir, { recursive: true, force: true }));
  mkdirSync(made.runnerDir, { recursive: true });
  const values = JSON.parse(readFileSync(path.join(made.repo, "packages/mongodbot-local/values.example.json"), "utf8"));
  writeFileSync(path.join(made.runnerDir, "values.json"), JSON.stringify({ ...values, _secretEnv: { telegramBotToken: "MY_BOT" } }));
  const done = await guide(t, made, WITH_PHONE, { telegramFetch: updates(sent(OWNER)) });
  assert.strictEqual(done.code, 0, done.said);
  assert.strictEqual(envOf(path.join(made.runnerDir, "secrets.env")).MY_BOT, BOT);
  loadConfig({ ...envOf(path.join(made.runnerDir, "secrets.env")) }, made.runnerDir);
});

test("an earlier full install is turned off before any question that can be left unanswered", async (t) => {
  for (const at of ["memoryTest", "telegramToken"]) {
    const made = checkout();
    t.after(() => rmSync(made.dir, { recursive: true, force: true }));
    mkdirSync(made.runnerDir, { recursive: true });
    const values = JSON.parse(readFileSync(path.join(made.repo, "packages/mongodbot-local/values.example.json"), "utf8"));
    writeFileSync(path.join(made.runnerDir, "values.json"), JSON.stringify({ ...values, _writes: true }));
    const answers = { ...ANSWERS };
    Object.defineProperty(answers, at, { get: () => { throw new Error("closed the terminal"); } });
    const done = await guide(t, made, answers);
    assert.strictEqual(done.code, 1);
    assert.strictEqual(valuesOf(made)._writes, false, at);
  }
});

test("the daily memory test is offered when memory is on, and what was chosen is what runs", async (t) => {
  for (const [voyageKey, memoryTest, canary, asked] of [["pa-voyage", "yes", true, true], ["pa-voyage", "no", false, true], ["", "yes", false, false]]) {
    const made = checkout();
    t.after(() => rmSync(made.dir, { recursive: true, force: true }));
    const done = await guide(t, made, { ...ANSWERS, voyageKey, memoryTest });
    assert.strictEqual(done.code, 0, done.said);
    assert.strictEqual(done.asked.includes("memoryTest"), asked);
    assert.strictEqual(JSON.parse(readFileSync(path.join(made.runnerDir, "values.json"), "utf8"))._memoryCanary, canary);
    assert.strictEqual(guideStatus({ repo: made.repo, runnerDir: made.runnerDir }).some((q) => q.id === "memoryTest"), asked);
  }
});

test("a later no turns the daily memory test off", async (t) => {
  const made = checkout();
  t.after(() => rmSync(made.dir, { recursive: true, force: true }));
  await guide(t, made);
  setAnswers(made.runnerDir, ["memoryTest=no"]);
  await guide(t, made, {});
  assert.strictEqual(valuesOf(made)._memoryCanary, false);
});

test("it ends by saying when the first morning brief is due", async (t) => {
  const made = checkout();
  t.after(() => rmSync(made.dir, { recursive: true, force: true }));
  const { said } = await guide(t, made);
  assert.match(said, /morning brief is due at 07:00 \(Asia\/Jerusalem\)/);
});

test("an expired Atlas session is ended first, since `atlas auth login` refuses while it lasts", async (t) => {
  for (const [stderr, ends] of [["Error: session expired  Please note that your session expires periodically.", true], ["Error: not logged in", false]]) {
    const made = checkout();
    t.after(() => rmSync(made.dir, { recursive: true, force: true }));
    const reply = (line) => (line.startsWith("atlas projects describe") ? { status: 1, stderr } : undefined);
    const { ran } = await guide(t, made, { ...ANSWERS, changes: "full", paid: "no", writerId: "w-client", writerSecret: "w-secret" }, { reply });
    const login = ran.indexOf("atlas auth login");
    assert.ok(login > 0, ran.join("\n"));
    assert.strictEqual(ran[login - 1] === "atlas auth logout --force", ends);
    assert.strictEqual(ran.includes("atlas auth logout --force"), ends);
  }
});

test("on a remote machine both logins use a way that works from another computer's browser", async (t) => {
  const signedOut = (line) => (line.startsWith("atlas projects describe") || line === "agentengine auth status" ? { status: 1, stderr: "Error: not logged in" } : undefined);
  const logins = async (sshConnection) => {
    const made = checkout();
    t.after(() => rmSync(made.dir, { recursive: true, force: true }));
    const { ran, said } = await guide(t, made, { ...ANSWERS, changes: "full", paid: "no", writerId: "w-client", writerSecret: "w-secret" }, { reply: signedOut, sshConnection });
    return { said, ran: ran.filter((line) => /auth login/.test(line)) };
  };

  const remote = await logins("203.0.113.9 51000 192.0.2.7 22");
  assert.deepStrictEqual(remote.ran.sort(), ["agentengine auth login --no-browser --callback-port 8793 --timeout 10m", "atlas auth login --authType UserAccountLegacy --output plaintext"]);
  assert.match(remote.said, /ssh -N -L 8793:127\.0\.0\.1:8793 \S+@192\.0\.2\.7/);
  // Behind NAT the address this machine sees itself by is not the one the person connects to.
  assert.match(remote.said, /the address you normally ssh to/);
  const local = await logins("");
  assert.deepStrictEqual(local.ran.sort(), ["agentengine auth login", "atlas auth login"]);
  assert.doesNotMatch(local.said, /8793/);
});

test("on a remote machine a command that has to sign in again uses the forwarded port", async (t) => {
  // `auth status` can pass on a sign-in that is about to be refused: the next command then signs in by itself.
  const commands = async (sshConnection) => {
    const made = checkout();
    t.after(() => rmSync(made.dir, { recursive: true, force: true }));
    const envs = [];
    const { said } = await guide(t, made, undefined, { sshConnection, envs });
    return { said, ports: envs.filter(([line]) => /^(agentengine init|pnpm run local:(stack|setup))$/.test(line)).map(([line, env]) => [line, env?.AGENTENGINE_LOGIN_CALLBACK_PORT]) };
  };

  const remote = await commands("203.0.113.9 51000 192.0.2.7 22");
  assert.deepStrictEqual(remote.ports, [["agentengine init", "8793"], ["pnpm run local:stack", "8793"], ["pnpm run local:setup", "8793"]]);
  assert.match(remote.said, /If a step asks you to sign in[^\n]*ssh -N -L 8793:127\.0\.0\.1:8793/);
  const local = await commands("");
  assert.deepStrictEqual(local.ports.map(([, port]) => port), [undefined, undefined, undefined]);
  assert.doesNotMatch(local.said, /8793/);
});

test("a command is given the extra settings a step asks for", () => {
  const run = commandRunner({ PATH: process.env.PATH, KEPT: "kept" }, () => {});
  const seen = run(process.execPath, ["-e", "process.stdout.write(process.env.KEPT + ' ' + process.env.EXTRA)"], { env: { EXTRA: "added" } });
  assert.strictEqual(seen.stdout, "kept added");
});

test("a memory key that is already set is not asked for again", async (t) => {
  const made = checkout();
  t.after(() => rmSync(made.dir, { recursive: true, force: true }));
  writeFileSync(path.join(made.agentDir, ".env"), "VOYAGE_API_KEY=pa-already-there\n");
  const { asked } = await guide(t, made);
  assert.ok(!asked.includes("voyageKey"), asked.join(" "));
  assert.match(readFileSync(path.join(made.agentDir, ".env"), "utf8"), /^VOYAGE_API_KEY=pa-already-there$/m);
  assert.ok(existsSync(path.join(made.runnerDir, "memory-asked")));
});

test("a run that chose no changes restarts the runner even when the file already says so", async (t) => {
  const made = checkout();
  t.after(() => rmSync(made.dir, { recursive: true, force: true }));
  await guide(t, made);
  // As after a run that wrote the setting and stopped before the runner took it.
  const again = await guide(t, made, {});
  const restart = again.ran.indexOf("systemctl --user try-restart mongodbot-runner");
  assert.ok(restart >= 0 && restart < again.ran.indexOf("pnpm run build:mongodbot"), again.ran.join("\n"));
});

test("set up over SSH, it gives the command that reaches the chat page from your own computer", async (t) => {
  const made = checkout();
  t.after(() => rmSync(made.dir, { recursive: true, force: true }));
  const remote = await guide(t, made, undefined, { sshConnection: "203.0.113.9 51000 192.0.2.7 22" });
  assert.match(remote.said, /ssh -N -L 8791:127\.0\.0\.1:8791 [\w.-]+@192\.0\.2\.7/);
  const near = checkout();
  t.after(() => rmSync(near.dir, { recursive: true, force: true }));
  assert.doesNotMatch((await guide(t, near)).said, /ssh -N/);
});

test("a memory key already in the agent's settings is not listed as an open question", (t) => {
  const made = checkout();
  t.after(() => rmSync(made.dir, { recursive: true, force: true }));
  writeFileSync(path.join(made.agentDir, ".env"), "VOYAGE_API_KEY=pa-already-set\n");
  const open = guideStatus({ repo: made.repo, runnerDir: made.runnerDir }).filter((q) => !q.answered).map((q) => q.id);
  assert.ok(!open.includes("voyageKey"), open.join(" "));
});

test("a problem that something else already covers is warned about, and setup still succeeds", async (t) => {
  const made = checkout();
  t.after(() => rmSync(made.dir, { recursive: true, force: true }));
  const verify = async () => [{ detail: "HTTP 400: limit reached. The backup answers instead.", fix: "check the spending limit", covered: true }];
  const { code, said } = await guide(t, made, ANSWERS, { verify });
  assert.strictEqual(code, 0);
  assert.match(said, /running and watching/);
  assert.match(said, /to put right when you can:\n- HTTP 400: limit reached\. The backup answers instead\.: check the spending limit/);
  assert.doesNotMatch(said, /not right yet/);
});

test("Enter starts read-only and guides the owner to a first live check in private chat", async (t) => {
  const made = scratch(t);
  const { code, asked, said } = await guide(t, made, { ...ANSWERS, changes: "" });
  assert.strictEqual(code, 0);
  assert.strictEqual(valuesOf(made)._writes, false);
  assert.ok(!asked.includes("writerId") && !asked.includes("paid"));
  assert.match(said, /Read-only.*open Atlas alerts.*5 minutes/);
  assert.match(said, /Ask.*latest.*couldn.t check/);
  assert.doesNotMatch(said, /mcp-secret|sa-secret|sk-ant-key/);
});

test("only an affirmative setup answer enables overnight capacity notices and reruns preserve the choice", async (t) => {
  for (const answer of ["", "no", "yes"]) {
    const made = scratch(t);
    const first = await guide(t, made, { ...ANSWERS, interruptCriticalCapacity: answer });
    assert.strictEqual(first.code, 0);
    assert.ok(first.asked.includes("interruptCriticalCapacity"));
    assert.strictEqual(valuesOf(made).gateConfig.interruptCriticalCapacity, answer === "yes");
    const again = await guide(t, made, {});
    assert.strictEqual(again.code, 0);
    assert.ok(!again.asked.includes("interruptCriticalCapacity"));
    assert.strictEqual(valuesOf(made).gateConfig.interruptCriticalCapacity, answer === "yes");
  }
});

test("the detected time zone is shown, Enter accepts it, and another IANA name is checked", async (t) => {
  const zoneOf = (made) => [envOf(path.join(made.agentDir, ".env")).MONGODBOT_TIME_ZONE, valuesOf(made).gateConfig.timeZone];
  const enter = scratch(t);
  const accepted = await guide(t, enter, { ...ANSWERS, timeZone: "" });
  assert.strictEqual(accepted.code, 0, accepted.said);
  assert.ok(accepted.asked.includes("timeZone"));
  assert.match(accepted.prompts.timeZone, /Enter for Asia\/Jerusalem/);
  assert.deepStrictEqual(zoneOf(enter), ["Asia/Jerusalem", "Asia/Jerusalem"]);
  const again = await guide(t, enter, {});
  assert.ok(!again.asked.includes("timeZone"));
  setAnswers(enter.runnerDir, ["timeZone=Europe/Berlin"]);
  const changed = await guide(t, enter, {});
  assert.strictEqual(changed.code, 0, changed.said);
  assert.deepStrictEqual(zoneOf(enter), ["Europe/Berlin", "Europe/Berlin"]);
  assert.match(changed.said, /07:00 \(Europe\/Berlin\)/);
  assert.throws(() => setAnswers(enter.runnerDir, ["timeZone=Mars/Base"]), /IANA/);
  const typed = scratch(t);
  const tries = ["Nowhere/Land", "america/new_york"];
  const other = await guide(t, typed, { ...ANSWERS, get timeZone() { return tries.shift(); } });
  assert.strictEqual(other.code, 0, other.said);
  assert.match(other.said, /not a time zone/);
  assert.deepStrictEqual(zoneOf(typed), ["America/New_York", "America/New_York"]);
});

test("the last lines give the command that shows the private chat link, and not the link", async (t) => {
  for (const platform of ["linux", "darwin"]) {
    const made = scratch(t);
    mkdirSync(made.runnerDir, { recursive: true });
    writeFileSync(path.join(made.runnerDir, "chat-url"), "http://127.0.0.1:8791/#token=SECRETTOKEN\n");
    const { said } = await guide(t, made, ANSWERS, { platform });
    assert.ok(said.includes('cat "' + path.join(made.runnerDir, "chat-url") + '"'), said);
    assert.doesNotMatch(said, /SECRETTOKEN/);
  }
});

test("fix cards are asked only with full control, Enter means no, and the answer can be changed", async (t) => {
  const cards = (made) => valuesOf(made).gateConfig.prepareFixCards;
  const listedFor = (made) => guideStatus({ repo: made.repo, runnerDir: made.runnerDir }).find((q) => q.id === "fixCards");
  const readOnly = scratch(t);
  const none = await guide(t, readOnly);
  assert.ok(!none.asked.includes("fixCards"));
  assert.strictEqual(cards(readOnly), undefined);
  assert.strictEqual(listedFor(readOnly), undefined);
  for (const [answer, wanted] of [["", false], ["no", false], ["yes", true]]) {
    const made = scratch(t);
    const done = await guide(t, made, { ...FULL, fixCards: answer });
    assert.strictEqual(done.code, 0, done.said);
    assert.match(done.prompts.fixCards, /prepare fix cards.*Approve.*model run.*\(yes\/no/s);
    assert.strictEqual(cards(made), wanted);
    assert.strictEqual(listedFor(made).answered, true);
    const again = await guide(t, made, {});
    assert.ok(!again.asked.includes("fixCards"));
    assert.strictEqual(cards(made), wanted);
    setAnswers(made.runnerDir, ["fixCards=" + (wanted ? "no" : "yes")]);
    await guide(t, made, {});
    assert.strictEqual(cards(made), !wanted);
  }
});

test("the weekly checkup is asked with or without full control, says what it costs, Enter means no, and the answer can be changed", async (t) => {
  const checkup = (made) => valuesOf(made).gateConfig.expertCheckup;
  for (const [base, answer, wanted] of [[{}, "", false], [{}, "yes", true], [FULL, "yes", true]]) {
    const made = scratch(t);
    const done = await guide(t, made, { ...ANSWERS, ...base, expertCheckup: answer });
    assert.strictEqual(done.code, 0, done.said);
    assert.match(done.prompts.expertCheckup, /changes nothing.*four extra model runs a week.*\(yes\/no/s);
    assert.strictEqual(checkup(made), wanted);
    assert.ok(!(await guide(t, made, {})).asked.includes("expertCheckup"));
    setAnswers(made.runnerDir, ["expertCheckup=" + (wanted ? "no" : "yes")]);
    await guide(t, made, {});
    assert.strictEqual(checkup(made), !wanted);
  }
});

test("an existing full install has no fix cards until its owner answers", async (t) => {
  const made = scratch(t);
  await guide(t, made, FULL);
  const values = valuesOf(made);
  delete values.gateConfig.prepareFixCards;
  writeFileSync(path.join(made.runnerDir, "values.json"), JSON.stringify(values));
  writeFileSync(path.join(made.runnerDir, "onboard-answers.json"), JSON.stringify({ changes: "full", paid: "no", updates: "yes" }));
  assert.strictEqual(guideStatus({ repo: made.repo, runnerDir: made.runnerDir }).find((q) => q.id === "fixCards").answered, false);
  const next = await guide(t, made, {});
  assert.strictEqual(next.code, 0, next.said);
  assert.deepStrictEqual(next.asked, ["fixCards"]);
  assert.strictEqual(valuesOf(made).gateConfig.prepareFixCards, false);
});

const queue = (answers, id, values) => Object.defineProperty({ ...answers }, id, { get: () => values.shift() ?? "", enumerable: true });
const agentOf = (made) => envOf(path.join(made.agentDir, ".env"));
const runnerSecrets = (made) => envOf(path.join(made.runnerDir, "secrets.env"));
const refusedKeys = (...bad) => async ({ apiKey }) => (bad.includes(apiKey) ? { state: "refused", status: 401, reason: "invalid x-api-key" } : { state: "ok" });

test("a model key the provider refuses is asked again, and the new one reaches every copy", async (t) => {
  const made = scratch(t);
  await guide(t, made, { ...ANSWERS, modelKey: "sk-ant-typo" });
  assert.strictEqual(runnerSecrets(made).ANTHROPIC_API_KEY, "sk-ant-typo");
  const next = await guide(t, made, { newModelKey: "sk-ant-right" }, { checkKey: refusedKeys("sk-ant-typo") });
  assert.strictEqual(next.code, 0, next.said);
  assert.deepStrictEqual([agentOf(made).ANTHROPIC_API_KEY, runnerSecrets(made).ANTHROPIC_API_KEY], ["sk-ant-right", "sk-ant-right"]);
  assert.match(next.said, /refused a test call \(HTTP 401: invalid x-api-key\)/);
  assert.doesNotMatch(next.said, /sk-ant-/);
});

test("setup stops when the last new key is refused too, and starts nothing with it", async (t) => {
  const made = scratch(t);
  await guide(t, made, ANSWERS);
  const next = await guide(t, made, { newModelKey: "sk-ant-wrong" }, { checkKey: async () => ({ state: "refused", status: 401, reason: "invalid x-api-key" }) });
  assert.strictEqual(next.code, 1);
  assert.match(next.said, /refused three new keys, so nothing was started/);
  assert.ok(!next.ran.includes("pnpm run local:stack"), next.ran.join());
});

test("a key of the other provider replaces the refused one, and memory extraction follows", async (t) => {
  const made = scratch(t);
  const extraction = () => readFileSync(path.join(made.repo, "project-config.yaml"), "utf8");
  await guide(t, made, { ...ANSWERS, modelKey: "AIza-typo" });
  assert.match(extraction(), /provider: gemini/);
  const next = await guide(t, made, { newModelKey: "sk-ant-right" }, { checkKey: refusedKeys("AIza-typo") });
  assert.strictEqual(next.code, 0, next.said);
  assert.deepStrictEqual([agentOf(made).ANTHROPIC_API_KEY, agentOf(made).GEMINI_API_KEY], ["sk-ant-right", "none"]);
  assert.deepStrictEqual([runnerSecrets(made).ANTHROPIC_API_KEY, runnerSecrets(made).GEMINI_API_KEY], ["sk-ant-right", "none"]);
  assert.match(extraction(), /provider: anthropic\n    model: claude-haiku-5-5\n    api_key_secret: ANTHROPIC_API_KEY\n\n  background_extraction/);
});

test("a key corrected by hand in the agent's settings reaches the runner's copy", async (t) => {
  const made = scratch(t);
  await guide(t, made);
  upsertEnv(path.join(made.agentDir, ".env"), null, { ANTHROPIC_API_KEY: "sk-ant-edited" }, { replace: true });
  await guide(t, made, {});
  assert.strictEqual(runnerSecrets(made).ANTHROPIC_API_KEY, "sk-ant-edited");
});

const atlasHas = ({ projects = [{ id: GROUP, name: "Shop" }], clusters = [{ name: "watched" }, { name: "analytics" }] } = {}) => (line) => {
  if (line.startsWith("atlas projects list")) return { status: 0, stdout: JSON.stringify({ results: projects }) };
  if (line.startsWith("atlas clusters list")) return { status: 0, stdout: JSON.stringify({ results: clusters }) };
  if (line.startsWith("atlas clusters describe")) return { status: clusters.some((c) => line.includes(" " + c.name + " ")) ? 0 : 1 };
  return undefined;
};

test("a cluster name Atlas does not have is caught with the names that exist", async (t) => {
  const made = scratch(t);
  const done = await guide(t, made, queue(ANSWERS, "clusterName", ["wached", "watched"]), { reply: atlasHas() });
  assert.strictEqual(done.code, 0, done.said);
  assert.match(done.said, /no cluster named wached.*watched, analytics/);
  assert.deepStrictEqual([agentOf(made).MONGODBOT_CLUSTER_NAME, valuesOf(made).gateConfig.clusterName], ["watched", "watched"]);
});

test("a project id the Atlas CLI does not see is asked again, without another sign-in", async (t) => {
  const made = scratch(t);
  const wrong = "0".repeat(24);
  const reply = (line) => (line.startsWith("atlas projects describe " + wrong) ? { status: 1, stderr: "not found" } : atlasHas()(line));
  const done = await guide(t, made, queue(ANSWERS, "projectId", [wrong, GROUP]), { reply });
  assert.strictEqual(done.code, 0, done.said);
  assert.match(done.said, new RegExp("no project " + wrong + ".*Shop \\(" + GROUP + "\\)"));
  assert.ok(!done.ran.some((line) => line.startsWith("atlas auth login")));
  assert.deepStrictEqual([agentOf(made).MONGODBOT_PROJECT_ID, valuesOf(made).gateConfig.groupId], [GROUP, GROUP]);
});

test("a changed cluster or database name is applied on the next run, and setup says how to change one", async (t) => {
  const made = scratch(t);
  const first = await guide(t, made);
  assert.match(first.said, /cluster watched, database app.*--set databaseName=/s);
  setAnswers(made.runnerDir, ["databaseName=sales", "clusterName=analytics"]);
  const next = await guide(t, made, {});
  assert.strictEqual(next.code, 0, next.said);
  assert.deepStrictEqual([valuesOf(made).gateConfig.clusterName, valuesOf(made).gateConfig.databaseName], ["analytics", "sales"]);
});

const secretMustBe = (good) => async ({ clientSecret }) => (clientSecret === good ? { state: "ok" } : { state: "refused", cause: "secret", address: "" });

test("a mistyped Atlas sign-in can be entered again, at once or on the next run", async (t) => {
  const at = scratch(t);
  const pasted = await guide(t, at, { ...ANSWERS, agentSecret: "typo", signInRetry: "paste", retryId: "mcp-client", retrySecret: "mcp-secret" }, { probeAgent: secretMustBe("mcp-secret") });
  assert.strictEqual(pasted.code, 0, pasted.said);
  assert.strictEqual(agentOf(at).ATLAS_MCP_CLIENT_SECRET, "mcp-secret");
  assert.doesNotMatch(pasted.said, /typo|mcp-secret/);
  const later = scratch(t);
  const stopped = await guide(t, later, { ...ANSWERS, agentSecret: "typo" }, { probeAgent: secretMustBe("mcp-secret") });
  assert.strictEqual(stopped.code, 1);
  assert.match(stopped.said, /run `pnpm run onboard` again/);
  const next = await guide(t, later, { updates: "yes", signInRetry: "paste", retryId: "mcp-client", retrySecret: "mcp-secret" }, { probeAgent: secretMustBe("mcp-secret") });
  assert.strictEqual(next.code, 0, next.said);
});

test("a sign-in that does not work can be given a new secret by the Atlas CLI", async (t) => {
  const made = scratch(t);
  const configs = [{ mcpConfigName: "mongodbot-read", mcpConfigId: "m1", clientId: "mcp-client", roles: ["GROUP_DATA_ACCESS_READ_ONLY"] }];
  const reply = (line) => {
    if (line.includes("listGroupMcpConfigs")) return listed(configs);
    if (line.includes("createGroupMcpSecret")) return { status: 0, stdout: JSON.stringify({ secret: "fresh-secret" }) };
    return undefined;
  };
  const done = await guide(t, made, { ...ANSWERS, agentSecret: "typo", signInRetry: "new" }, { probeAgent: secretMustBe("fresh-secret"), reply });
  assert.strictEqual(done.code, 0, done.said);
  assert.strictEqual(agentOf(made).ATLAS_MCP_CLIENT_SECRET, "fresh-secret");
  assert.doesNotMatch(done.said, /fresh-secret/);
});

test("an agent sign-in that can write is replaced without editing a file", async (t) => {
  const made = scratch(t);
  const reply = (line) => (line.includes("listGroupMcpConfigs") ? listed([{ clientId: "mcp-client", roles: ["GROUP_OWNER"] }, { clientId: "r-client", roles: ["GROUP_DATA_ACCESS_READ_ONLY"] }]) : undefined);
  const done = await guide(t, made, { ...ANSWERS, signInRetry: "paste", retryId: "r-client", retrySecret: "r-secret" }, { reply });
  assert.strictEqual(done.code, 0, done.said);
  assert.strictEqual(agentOf(made).ATLAS_MCP_CLIENT_ID, "r-client");
});

test("lingering is turned on and verified, so the bot outlives the logout", async (t) => {
  let on = false;
  const reply = (line) => {
    if (line.startsWith("loginctl --no-ask-password enable-linger")) on = true;
    if (line.startsWith("loginctl show-user")) return { status: 0, stdout: on ? "Linger=yes\n" : "Linger=no\n" };
    return undefined;
  };
  const { code, ran, said } = await guide(t, scratch(t), ANSWERS, { reply });
  assert.strictEqual(code, 0, said);
  const user = os.userInfo().username;
  assert.ok(ran.includes("loginctl --no-ask-password enable-linger " + user), ran.join("\n"));
  assert.match(said, /running and watching, also after you log out/);
});

test("when lingering cannot be turned on, setup gives the command and claims nothing past logout", async (t) => {
  const reply = (line) => (line.startsWith("loginctl show-user") ? { status: 0, stdout: "Linger=no\n" } : line.includes("enable-linger") ? { status: 1, stderr: "Access denied" } : undefined);
  const verify = async () => [{ id: "linger", ok: false, detail: "lingering is off", fix: "sudo loginctl enable-linger" }];
  const { code, said } = await guide(t, scratch(t), ANSWERS, { reply, verify });
  assert.strictEqual(code, 0, said);
  assert.match(said, /only while you stay logged in[^\n]*sudo loginctl enable-linger /);
  assert.doesNotMatch(said, /also after you log out|not right yet|to put right/);
});

test("where setup does not start the runner, it says that closing the terminal stops it", async (t) => {
  const { said } = await guide(t, scratch(t), ANSWERS, { platform: "darwin" });
  assert.match(said, /closing that terminal stops MongoDBot/);
});

test("with full control it says the two removals need a sign-in that setup does not make", async (t) => {
  assert.match((await guide(t, scratch(t), FULL)).said, /removals need one more Atlas sign-in.*docs\/owner-acts\.md/);
  assert.doesNotMatch((await guide(t, scratch(t))).said, /removals/);
});

test("a corrected key reaches the runner even when setup then stops, and extraction follows on the next run", async (t) => {
  const made = scratch(t);
  await guide(t, made, { ...ANSWERS, modelKey: "AIza-typo" });
  const stopped = await guide(t, made, { newModelKey: "sk-ant-right" }, { checkKey: refusedKeys("AIza-typo"), readAlerts: async () => ({ ok: false, detail: "down" }) });
  assert.strictEqual(stopped.code, 1);
  assert.deepStrictEqual([runnerSecrets(made).ANTHROPIC_API_KEY, runnerSecrets(made).GEMINI_API_KEY], ["sk-ant-right", "none"]);
  const next = await guide(t, made, {});
  assert.strictEqual(next.code, 0, next.said);
  assert.match(readFileSync(path.join(made.repo, "project-config.yaml"), "utf8"), /provider: anthropic/);
});

test("an id or name the signed-in CLI account cannot see is kept when typed a second time", async (t) => {
  const made = scratch(t);
  const reply = atlasHas({ projects: [{ id: "1".repeat(24), name: "Other" }], clusters: [{ name: "other" }] });
  const done = await guide(t, made, ANSWERS, { reply });
  assert.strictEqual(done.code, 0, done.said);
  assert.match(done.said, /type it again to keep it/);
  assert.deepStrictEqual([agentOf(made).MONGODBOT_PROJECT_ID, agentOf(made).MONGODBOT_CLUSTER_NAME], [GROUP, "watched"]);
});

test("trying an index on a sample is asked only with full control, says what is copied and where, and Enter means no", async (t) => {
  const readOnly = scratch(t);
  assert.ok(!(await guide(t, readOnly)).asked.includes("sampleProof"));
  for (const [answer, wanted] of [["", false], ["yes", true]]) {
    const made = scratch(t);
    const done = await guide(t, made, { ...FULL, sampleProof: answer });
    assert.strictEqual(done.code, 0, done.said);
    assert.match(done.prompts.sampleProof, /copies.*1,000 documents.*memory of this machine.*no network.*\(yes\/no/s);
    assert.strictEqual(valuesOf(made)._sampleProof, wanted);
    assert.ok(!(await guide(t, made, {})).asked.includes("sampleProof"));
  }
});
