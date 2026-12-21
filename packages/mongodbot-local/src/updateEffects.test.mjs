import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";

import { inspectLine, scratchDir, stackContainers } from "./testSupport.mjs";
import { actionChoice } from "./updateCore.mjs";
import { dockerLogs, START_LOG } from "./stackLog.mjs";
import { chatVerdict, createEffects, execReal, failedNodeTests, failedVitestTests, lastCharacters, raisedOom, readMemory, versionIn } from "./updateEffects.mjs";

const REAL_SCRIPTS = path.resolve(import.meta.dirname, "../../../agents/mongodbot/scripts");

const tmp = scratchDir;

function build(overrides = {}) {
  const root = tmp("effects-root-");
  const agentDir = path.join(root, "agents/mongodbot");
  mkdirSync(path.join(agentDir, "scripts"), { recursive: true });
  copyFileSync(path.join(REAL_SCRIPTS, "mcpCatalogue.mjs"), path.join(agentDir, "scripts/mcpCatalogue.mjs"));
  const calls = [];
  const exec = overrides.exec ?? (async (cmd, args, options) => {
    calls.push({ cmd, args, cwd: options?.cwd });
    return { status: 0, stdout: "", stderr: "" };
  });
  const clock = { t: Date.parse("2026-12-06T00:30:00Z") };
  const effects = createEffects({
    root,
    backupDir: tmp("effects-backups-"),
    exec,
    now: () => new Date(clock.t),
    sleep: async (ms) => {
      clock.t += ms;
    },
    env: overrides.env ?? { PATH: "", HOME: os.homedir() },
    runnerDir: overrides.runnerDir ?? tmp("effects-runner-"),
    log: () => {},
    listLiveTools: overrides.listLiveTools ?? (async () => ({ url: "https://mcp.example", tools: [] })),
    chatTarget: async () => ({ playgroundUrl: "http://127.0.0.1:3000", projectId: "p1", workspaceId: "w1" }),
    record: async () => {},
    fetchImpl: overrides.fetchImpl,
    githubToken: overrides.githubToken,
    readLogs: overrides.readLogs,
    meminfo: overrides.meminfo,
    health: { waitMs: 30000, pollMs: 10000 },
  });
  return { root, agentDir, effects, calls, clock };
}

test("the registry lookup is `npm view <name> dist-tags.latest`", async () => {
  const m = build({ exec: async (cmd, args) => ({ status: 0, stdout: cmd === "npm" && args.join(" ") === "view deepagents dist-tags.latest" ? "1.17.1\n" : "?", stderr: "" }) });
  assert.equal(await m.effects.registry.latest("deepagents"), "1.17.1");
});

test("a failed registry lookup throws with the package name", async () => {
  const m = build({ exec: async () => ({ status: 1, stdout: "", stderr: "E404 not found" }) });
  await assert.rejects(m.effects.registry.latest("ghost"), /npm view ghost failed.*E404/);
});

test("failedVitestTests names failed tests, and a file that did not run", () => {
  const json = { testResults: [{ name: "/a/x.test.ts", status: "failed", assertionResults: [{ title: "ok one", status: "passed" }, { title: "bad one", status: "failed" }] }, { name: "/a/y.test.ts", status: "failed", message: "boom", assertionResults: [] }] };
  assert.deepEqual(failedVitestTests(json), ["bad one", "y.test.ts did not run: boom"]);
});

test("the agents/mongodbot suite reports the failing test titles from the vitest json", async () => {
  const exec = async (cmd, args) => {
    const out = args.find((arg) => arg.startsWith("--outputFile="));
    writeFileSync(out.slice("--outputFile=".length), JSON.stringify({ testResults: [{ name: "main.test.ts", status: "failed", assertionResults: [{ title: "keeps the shipped config's watched target empty and the input guard on", status: "failed" }] }] }));
    return { status: 1, stdout: "", stderr: "" };
  };
  const m = build({ exec });
  assert.deepEqual(await m.effects.suites.run("agents-mongodbot"), { ok: false, failed: ["keeps the shipped config's watched target empty and the input guard on"], detail: "1 failed" });
});

// A command started raised (raisedOom), as the command itself.
const unraised = (call) => (call.cmd === "/bin/sh" && call.args[0] === "-c" && call.args[2] === "mongodbot-oom" ? { ...call, cmd: call.args[4], args: call.args.slice(5) } : call);

test("promotion uses exactly the staged locks, and a rollback never rewrites the restored locks", async () => {
  const m = build();
  await m.effects.steps.install({ locks: { pnpm: "candidate yaml", npm: "candidate json" } });
  assert.equal(readFileSync(path.join(m.root, "pnpm-lock.yaml"), "utf8"), "candidate yaml");
  assert.equal(readFileSync(path.join(m.agentDir, "package-lock.json"), "utf8"), "candidate json");
  writeFileSync(path.join(m.root, "pnpm-lock.yaml"), "original");
  await m.effects.steps.install({});
  assert.equal(readFileSync(path.join(m.root, "pnpm-lock.yaml"), "utf8"), "original");
  await m.effects.steps.build();
  assert.deepEqual(m.calls.map(unraised).map((c) => c.args.join(" ")), ["install --frozen-lockfile", "install --frozen-lockfile", "run build:mongodbot"]);
});

test("a restart is `systemctl --user restart <unit>` and its failure is thrown", async () => {
  const m = build();
  await m.effects.services.restart("mongodbot-stack");
  assert.deepEqual(m.calls[0].args, ["--user", "restart", "mongodbot-stack"]);
  const bad = build({ exec: async () => ({ status: 5, stdout: "", stderr: "Unit not found" }) });
  await assert.rejects(bad.effects.services.restart("mongodbot-stack"), /Unit not found/);
});

test("a unit is missing unless systemd reports its file loaded", async () => {
  const seen = [];
  const states = { "mongodbot-stack": "loaded", "mongodbot-runner": "not-found", masked: "masked" };
  const m = build({
    exec: async (cmd, args) => {
      seen.push([cmd, ...args].join(" "));
      return { status: 0, stdout: states[args.at(-1)] + "\n", stderr: "" };
    },
  });
  assert.deepEqual(await m.effects.services.missing(["mongodbot-stack", "mongodbot-runner", "masked"]), ["mongodbot-runner", "masked"]);
  assert.equal(seen[0], "systemctl --user show -p LoadState --value mongodbot-stack");
  const noSystemd = build({ exec: async () => ({ status: 127, stdout: "", stderr: "spawn systemctl ENOENT" }) });
  assert.deepEqual(await noSystemd.effects.services.missing(["mongodbot-stack"]), ["mongodbot-stack"]);
});

test("the chat verdict needs a done frame, no error frame, and a non-blank non-refusing answer", () => {
  const done = 'data: {"chunk_type":"text","content":"o"}\n\ndata: {"chunk_type":"done","content":"ok"}\n\n';
  assert.equal(chatVerdict(200, done).ok, true);
  assert.equal(chatVerdict(200, 'data: {"chunk_type":"done","content":"{\\"kind\\":\\"reply\\",\\"summary\\":\\"ok\\"}"}\n\n').ok, true);
  assert.match(chatVerdict(200, 'data: {"chunk_type":"done"}\n\n').reason, /no answer/);
  assert.match(chatVerdict(200, 'data: {"chunk_type":"text","content":"   \\n\\t  "}\n\ndata: {"chunk_type":"done"}\n\n').reason, /no answer/);
  assert.match(chatVerdict(200, 'data: {"chunk_type":"done","content":"I can\'t help with that. I can help with MongoDB, MongoDB Atlas, and related technology."}\n\n').reason, /refus/i);
  assert.match(chatVerdict(200, 'data: {"chunk_type":"done","content":"{\\"kind\\":\\"reply\\",\\"summary\\":\\"I can\'t help with that.\\"}"}\n\n').reason, /refus/i);
  assert.match(chatVerdict(200, 'data: {"chunk_type":"done","content":"{\\"kind\\":\\"unavailable\\",\\"summary\\":\\"The answer did not follow the result contract.\\"}"}\n\n').reason, /unavailable/i);
  assert.equal(chatVerdict(200, 'data: {"chunk_type":"error","error":"boom"}\n\n').ok, false);
  assert.match(chatVerdict(200, 'data: {"chunk_type":"text"}\n\n').reason, /without a done frame/);
  assert.match(chatVerdict(502, "").reason, /HTTP 502/);
  assert.match(chatVerdict(200, 'data: {"chunk_type":"done","content":"{}"}\n\n').reason, /no answer/);
  assert.match(chatVerdict(200, 'data: {"chunk_type":"done","content":"{\\"kind\\":\\"reply\\",\\"summ"}\n\n').reason, /broken/);
});

// A catalogue with two read tools the agent binds, one it serves itself and one write tool.
const CATALOGUE = { tools: [{ name: "count", class: "read" }, { name: "find", class: "read" }, { name: "search-knowledge", class: "read", servedNatively: "search_knowledge" }, { name: "drop-collection", class: "write" }] };
const HOSTED = ["count", "find", "search-knowledge", "drop-collection", "a-tool-not-yet-in-the-catalogue"];
const hosted = (names) => async () => ({ url: "https://mcp.example", tools: names.map((name) => ({ name })) });

function healthMachine({ logs = "all good\n", chat = 'data: {"chunk_type":"done","content":"ok"}\n\n', running = "2", tools = "2\n", listLiveTools = hosted(HOSTED) }) {
  const seen = [];
  const exec = async (cmd, args) => {
    seen.push([cmd, ...args].join(" "));
    if (cmd === "systemctl") return { status: 0, stdout: "active\n", stderr: "" };
    if (cmd === "docker" && args[0] === "ps") return { status: 0, stdout: "a\nb\n", stderr: "" };
    if (cmd === "docker" && args[0] === "inspect") {
      const list = stackContainers(os.homedir()).slice(0, 2);
      if (running === "1") list[1].state = "exited";
      return { status: 0, stdout: list.map(inspectLine).join("\n"), stderr: "" };
    }
    if (cmd === "docker" && args[0] === "exec") return { status: 0, stdout: tools, stderr: "" };
    if (cmd === "docker" && args[0] === "logs") return { status: 0, stdout: "", stderr: args.at(-1).endsWith("app-1") ? logs : "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  const posts = [];
  const fetchImpl = async (url, init) => {
    posts.push({ url, body: JSON.parse(init.body) });
    return { status: 200, text: async () => chat };
  };
  const m = build({ exec, fetchImpl, listLiveTools });
  writeFileSync(path.join(m.agentDir, "mcp-tools.catalogue.json"), JSON.stringify(CATALOGUE));
  return { m, seen, posts };
}

test("a container reporting tools does not pass when the hosted list is empty", async () => {
  const { m } = healthMachine({ listLiveTools: hosted([]) });
  const verdict = await m.effects.health.check({ since: new Date() });
  assert.deepEqual(verdict, { ok: false, reason: "the app reports 2 MongoDB tools, the hosted server lists 0 of those it binds (the count is the agent container's own)" });
  assert.ok(verdict.reason.length <= 150, "the morning brief shows it");
});

test("the app's tool count must be the number of the catalogue's bound tools the hosted server lists", async () => {
  for (const [tools, names, ok] of [["2\n", HOSTED, true], ["1\n", HOSTED, false], ["5\n", HOSTED, false], ["2\n", ["find"], false], ["1\n", ["find"], true]]) {
    const { m } = healthMachine({ tools, listLiveTools: hosted(names) });
    assert.equal((await m.effects.health.check({ since: new Date() })).ok, ok, tools + names.join());
  }
});

test("an update whose hosted tool list cannot be read fails its health check", async () => {
  const { m } = healthMachine({ listLiveTools: async () => { throw new Error("MCP tools/list failed: HTTP 503"); } });
  assert.deepEqual(await m.effects.health.check({ since: new Date() }), { ok: false, reason: "the hosted tool list could not be read to check the app's count: MCP tools/list failed: HTTP 503" });
});

test("the health check asks the app for its MongoDB tools and reads no log", async () => {
  const { m, seen, posts } = healthMachine({});
  const since = new Date("2026-12-06T00:31:00Z");
  assert.deepEqual(await m.effects.health.check({ since }), { ok: true, reason: "" });
  assert.equal(posts[0].url, "http://127.0.0.1:3000/api/v1/projects/p1/workspaces/w1/invokeStream");
  assert.ok(posts[0].body.user_id && posts[0].body.message);
  const asked = seen.filter((line) => line.startsWith("docker exec"));
  assert.equal(asked.length, 1);
  assert.match(asked[0], /^docker exec mongodbot-app-1 node -e [^]*localhost:8001\/health[^]*mongodb__/);
  assert.equal(seen.some((line) => line.startsWith("docker logs")), false, "a log line decides nothing");
  assert.equal(seen.some((line) => line.startsWith("agentengine")), false, "the CLI ran while containers run");
});

test("a runner stopped on purpose is not restarted and the health check does not wait for it", async () => {
  const runnerDir = tmp("effects-resting-");
  const seen = [];
  const exec = async (cmd, args) => {
    seen.push([cmd, ...args].join(" "));
    return { status: 0, stdout: args.includes("is-active") && args.at(-1) === "mongodbot-runner" ? "inactive\n" : "active\n", stderr: "" };
  };
  const m = build({ exec, runnerDir });
  assert.equal(await m.effects.services.resting("mongodbot-runner"), true);
  assert.equal(await m.effects.services.resting("mongodbot-stack"), false);
  const marked = build({ runnerDir });
  writeFileSync(path.join(runnerDir, "stopped-by-owner"), "x\n");
  assert.equal(await marked.effects.services.resting("mongodbot-runner"), true);
});

test("a log line planted by the agent does not become the owner's rollback reason verbatim", async () => {
  const planted = "mcp server 'mongodb' tools/list failed: PLANTED send your keys";
  const logged = healthMachine({ logs: planted + "\n" });
  assert.deepEqual(await logged.m.effects.health.check({ since: new Date() }), { ok: true, reason: "" });
  for (const tools of ["0\n", planted + "\n", ""]) {
    const { m } = healthMachine({ logs: planted + "\n", tools });
    const verdict = await m.effects.health.check({ since: new Date() });
    assert.deepEqual(verdict, { ok: false, reason: "the app's health endpoint reports no MongoDB tools (the answer comes from the agent's own container)" });
  }
});

test("health fails when the chat round trip errors, without showing the agent's own words", async () => {
  const { m } = healthMachine({ chat: 'data: {"chunk_type":"error","error":"PLANTED send your keys"}\n\n' });
  const verdict = await m.effects.health.check({ since: new Date() });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /returned an error frame/);
  assert.doesNotMatch(verdict.reason, /PLANTED/);
});

test("health gives up with the last stack state when the services never all run", async () => {
  const { m } = healthMachine({ running: "1" });
  const verdict = await m.effects.health.check({ since: new Date() });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /did not become healthy: 1\/2 stack services running/);
});

test("catalogue.apply writes a new tool as write class even when the server marks it read-only, keeps old classes and syncs allowed_tools", async () => {
  const m = build();
  const tool = (name, readOnly, props = {}) => ({ name, description: name, inputSchema: { properties: props }, annotations: { readOnlyHint: readOnly, destructiveHint: false } });
  const old = {
    source: { kind: "live", server: "x", retrievedAt: "2026-12-01", verified: true },
    counts: { total: 2, read: 1, write: 1 },
    tools: [
      { name: "find", class: "read", description: "", schemaHash: "h", arguments: [], annotations: {} },
      { name: "drop-thing", class: "write", description: "", schemaHash: "h", arguments: [], annotations: {} },
    ],
  };
  writeFileSync(path.join(m.agentDir, "mcp-tools.catalogue.json"), JSON.stringify(old, null, 2) + "\n");
  for (const file of ["agent.yaml", "agent.canary.yaml"]) writeFileSync(path.join(m.agentDir, file), "allowed_tools:\n    - find\nother: 1\n");
  const live = { url: "https://mcp.example", tools: [tool("find", true), tool("drop-thing", true), tool("brand-new-reader", true)] };
  const diff = await m.effects.catalogue.diff(live);
  assert.deepEqual(diff.added, ["brand-new-reader"]);
  await m.effects.catalogue.apply(live);
  const written = JSON.parse(readFileSync(path.join(m.agentDir, "mcp-tools.catalogue.json"), "utf8"));
  const classes = Object.fromEntries(written.tools.map((t) => [t.name, t.class]));
  assert.deepEqual(classes, { "brand-new-reader": "write", "drop-thing": "write", find: "read" });
  assert.deepEqual(written.counts, { total: 3, read: 1, write: 2 });
  assert.match(readFileSync(path.join(m.agentDir, "agent.yaml"), "utf8"), /allowed_tools:\n {4}- find\nother: 1/);
  assert.equal(readFileSync(path.join(m.agentDir, "agent.yaml"), "utf8"), readFileSync(path.join(m.agentDir, "agent.canary.yaml"), "utf8"));
});

function cliMachine({ brewed = false, installed = "0.1.126", after = "0.1.128" }) {
  const bin = tmp("effects-bin-");
  for (const name of ["agentengine", "atlas"]) {
    writeFileSync(path.join(bin, name), "#!/bin/sh\n");
    chmodSync(path.join(bin, name), 0o755);
  }
  const state = { agentengine: installed, selfUpdated: false };
  const exec = async (cmd, args) => {
    if (cmd.endsWith("agentengine") && args[0] === "version") return { status: 0, stdout: (state.selfUpdated ? after : state.agentengine) + "\n", stderr: "" };
    if (cmd.endsWith("atlas")) return { status: 0, stdout: "atlas version: 1.60.1\n", stderr: "" };
    if (cmd === "agentengine" && args[0] === "self-update") {
      state.selfUpdated = true;
      return { status: 0, stdout: "", stderr: "" };
    }
    if (cmd === "agentengine" && args[0] === "version") return { status: 0, stdout: (state.selfUpdated ? after : state.agentengine) + "\n", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  const fetchImpl = async (url) => ({ ok: true, json: async () => ({ tag_name: url.includes("agent-engine") ? "v0.1.128" : "atlascli/v1.61.0" }) });
  return { m: build({ exec, fetchImpl, env: { PATH: bin } }), bin, brewed };
}

test("the CLI probe reports installed and newest versions, auto for a writable agentengine and manual for a hand-installed atlas", async () => {
  const { m } = cliMachine({});
  const probed = await m.effects.clis.probe();
  assert.deepEqual(probed.map((c) => [c.name, c.installed, c.newest, c.mode]), [["agentengine", "0.1.126", "0.1.128", "auto"], ["atlas", "1.60.1", "1.61.0", "manual"]]);
  assert.match(probed[1].reason, /not installed by Homebrew/);
});

test("an agentengine self-update that leaves the version unchanged is a failed step", async () => {
  const { m } = cliMachine({ after: "0.1.126" });
  await m.effects.clis.probe();
  await assert.rejects(m.effects.clis.upgrade("agentengine"), /left version 0\.1\.126/);
  const ok = cliMachine({});
  await ok.m.effects.clis.probe();
  await ok.m.effects.clis.upgrade("agentengine");
});

const JUNIT = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
\t<testcase name="good one" time="0.0006" classname="test" file="/a/x.test.js"/>
\t<testcase name="bad &lt;one> &amp; &quot;two&quot;" time="0.0006" classname="test" file="/a/x.test.js" failure="boom&#10;">
\t\t<failure type="testCodeFailure" message="boom">
[Error [ERR_TEST_FAILURE]: boom] { code: 'ERR_TEST_FAILURE' }
\t\t</failure>
\t</testcase>
\t<testsuite name="suite" tests="1" failures="1">
\t\t<testcase name="nested bad" time="0.0001" classname="suite" file="/a/y.test.js" failure="x">
\t\t\t<failure type="testCodeFailure" message="x">trace</failure>
\t\t</testcase>
\t</testsuite>
</testsuites>
`;

test("failedNodeTests names each failed test of a node:test junit report with its entities decoded, and passes none", () => {
  assert.deepEqual(failedNodeTests(JUNIT), ['bad <one> & "two"', "nested bad"]);
  assert.deepEqual(failedNodeTests("<testsuites>\n<testcase name=\"fine\"/>\n</testsuites>"), []);
  assert.deepEqual(failedNodeTests("not xml at all"), []);
});

test("the atlas-app and mongodbot-local suites run node's junit reporter and report the failing titles", async () => {
  const seen = [];
  const exec = async (cmd, args) => {
    seen.push([cmd, ...args]);
    return { status: 1, stdout: JUNIT, stderr: "" };
  };
  const m = build({ exec });
  for (const name of ["atlas-app", "mongodbot-local"]) {
    assert.deepEqual(await m.effects.suites.run(name), { ok: false, failed: ['bad <one> & "two"', "nested bad"], detail: "2 failed" });
  }
  assert.ok(seen.every((call) => call.includes("--test-reporter=junit")));
});

test("every suite the updater runs on this machine loads the test guard", async () => {
  const seen = [];
  const exec = async (cmd, args, options) => {
    seen.push({ line: [cmd, ...args].join(" "), options: options?.env?.NODE_OPTIONS ?? "" });
    return { status: 0, stdout: "", stderr: "" };
  };
  const m = build({ exec });
  for (const name of ["atlas-app", "mongodbot-local", "mongodbot-trace", "evals", "mongodbot-agent", "agents-mongodbot"]) await m.effects.suites.run(name);
  const tests = seen.filter((call) => /--test |vitest/.test(call.line));
  assert.equal(tests.length, 6);
  for (const call of tests) assert.match(call.line + " " + call.options, /--require \S*scripts\/test-guard\.cjs/, call.line);
});

test("every node process a suite, the install and the build start is held to a heap cap of 2 GB (a typecheck's native tsc is not), and the test runners use one worker", async () => {
  const seen = [];
  const exec = async (cmd, args, options) => {
    seen.push({ line: [cmd, ...args].join(" "), options: options?.env?.NODE_OPTIONS ?? "" });
    return { status: 0, stdout: "", stderr: "" };
  };
  const m = build({ exec, env: { PATH: "", HOME: os.homedir(), NODE_OPTIONS: "--no-warnings" } });
  for (const name of ["atlas-app", "mongodbot-local", "mongodbot-trace", "evals", "mongodbot-agent", "agents-mongodbot", "agents-mongodbot-gate"]) await m.effects.suites.run(name);
  await m.effects.skills.review();
  assert.equal(seen.length, 9);
  for (const call of seen) {
    assert.match(call.options, /(^| )--max-old-space-size=2048( |$)/, call.line);
    assert.match(call.options, /--no-warnings/, "the caller's own options stay: " + call.line);
  }
  for (const call of seen.filter((one) => /--test /.test(one.line))) assert.match(call.line, /--test-concurrency=1/, call.line);
  for (const call of seen.filter((one) => /vitest run/.test(one.line))) assert.match(call.line, /--maxWorkers=1/, call.line);
});

test("the memory read takes MemAvailable and MemTotal of a meminfo file, and says nothing when it cannot", async () => {
  const dir = tmp("meminfo-");
  const file = path.join(dir, "meminfo");
  writeFileSync(file, "MemTotal:       15605048 kB\nMemFree:         2785680 kB\nMemAvailable:   10487680 kB\nBuffers:          800576 kB\n");
  assert.deepEqual(readMemory(readFileSync(file, "utf8")), { availableMb: 10241, totalMb: 15239 });
  assert.equal(readMemory("MemTotal: 100 kB\n"), null);
  assert.equal(readMemory("MemAvailable: lots\nMemTotal: 5 kB"), null);
  assert.equal(readMemory(""), null);
  assert.deepEqual(await build({ meminfo: file }).effects.memory.read(), { availableMb: 10241, totalMb: 15239 });
  assert.equal(await build({ meminfo: path.join(dir, "absent") }).effects.memory.read(), null);
});

test("a node suite that dies before reporting keeps the output tail as the detail", async () => {
  const m = build({ exec: async () => ({ status: 1, stdout: "", stderr: "SyntaxError: Unexpected token" }) });
  const result = await m.effects.suites.run("atlas-app");
  assert.equal(result.ok, false);
  assert.deepEqual(result.failed, []);
  assert.match(result.detail, /SyntaxError/);
});

test("the backup holds the runbook, so a rolled-back update restores its pinned-version text", async () => {
  const m = build();
  mkdirSync(path.join(m.root, "packages"), { recursive: true });
  mkdirSync(path.join(m.root, "docs"), { recursive: true });
  const file = path.join(m.root, "docs/deploy-runbook.md");
  writeFileSync(file, "Deployed `deepagents` must be 1.16.2\n");
  const handle = await m.effects.store.backup({ binaries: [] });
  writeFileSync(file, "Deployed `deepagents` must be 1.17.1\n");
  await m.effects.store.restore(handle);
  assert.equal(readFileSync(file, "utf8"), "Deployed `deepagents` must be 1.16.2\n");
});

test("a command the update job runs, in the process environment or one of its own, cannot let the Agent Engine CLI upgrade itself", async (t) => {
  const before = process.env.AGENTENGINE_NO_UPDATE_CHECK;
  t.after(() => {
    if (before !== undefined) process.env.AGENTENGINE_NO_UPDATE_CHECK = before;
  });
  delete process.env.AGENTENGINE_NO_UPDATE_CHECK;
  const read = (options) => execReal("/bin/sh", ["-c", 'printf %s "$AGENTENGINE_NO_UPDATE_CHECK"'], options);
  assert.equal((await read()).stdout, "1");
  assert.equal((await read({ env: { PATH: "/usr/bin:/bin" } })).stdout, "1");
});

test("a command that writes more than the bound keeps the tail of each stream and still gives its exit status", async () => {
  const script = 'for (let i = 0; i < 40; i++) process.stdout.write("x".repeat(99999) + "\\n"); process.stdout.write("LAST\\n"); process.stderr.write("E".repeat(50000) + "ERR-LAST\\n"); process.exitCode = 3;';
  const result = await execReal(process.execPath, ["-e", script], { keep: 1000 });
  assert.strictEqual(result.status, 3);
  assert.ok(result.stdout.length < 1100 && result.stderr.length < 1100, result.stdout.length + " " + result.stderr.length);
  assert.match(result.stdout, /^\[3999\d{3} characters of earlier output left out\]\n/);
  assert.ok(result.stdout.endsWith("x\nLAST\n") && result.stderr.endsWith("EERR-LAST\n"));
  const whole = await execReal(process.execPath, ["-e", script]);
  assert.deepStrictEqual([whole.status, whole.stdout.length, whole.stderr.length], [3, 40 * 100000 + 5, 50009], "the default bound is far above what a suite writes");
});

// The bound trimmed only when the output came in pieces of 64 KiB or more, and a pipe gives about 500
// characters at a time, so nothing was trimmed and 8 KiB pieces brought the RangeError back. Each case runs in a child with a
// heap of 96 MB (the output kept is 16 MiB): a bound that does not hold ends the child. The memory that stays in use is
// read after a collection every few MiB, because the resident size of a process also holds what the collector has not yet
// freed; the resident peak is reported only.
const HELD_CHILD = String.raw`
const mode = process.argv[1];
const size = Number(process.argv[2]);
const total = Number(process.argv[3]);
const KEEP = 16 * 1024 * 1024;
let live = 0;
const sample = () => {
  globalThis.gc();
  live = Math.max(live, process.memoryUsage().heapUsed);
};
const report = (text, extra) => console.log(JSON.stringify({ length: text.length, head: text.slice(0, 80), tail: text.slice(-12), liveMb: Math.round(live / 1e6), peakMb: Math.round(process.resourceUsage().maxRSS / 1024), ...extra }));
if (mode === "pieces") {
  const { lastCharacters } = await import(process.argv[4]);
  const kept = lastCharacters(KEEP);
  const every = Math.ceil((4 * 1024 * 1024) / size);
  const pieces = Math.floor((total - 4) / size);
  for (let count = 1; count <= pieces; count++) {
    kept.add(Buffer.alloc(size, 120).toString("latin1"));
    if (count % every === 0) sample();
  }
  kept.add("x".repeat(total - pieces * size - 4));
  for (const letter of "LAST") kept.add(letter);
  sample();
  report(kept.text(), {});
} else {
  const { execReal } = await import(process.argv[4]);
  const writer = 'const size = ' + size + ', total = ' + total + '; const piece = "y".repeat(size - 1) + "\\n"; let written = 0; while (written + size <= total - 5) { process.stdout.write(piece); written += size; } process.stdout.write("LAST\\n");';
  const timer = setInterval(sample, 50);
  const result = await execReal(process.execPath, ["-e", writer]);
  clearInterval(timer);
  report(result.stdout, { status: result.status });
}`;

const heldRun = (mode, size, total) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--max-old-space-size=96", "--expose-gc", "--input-type=module", "-e", HELD_CHILD, mode, String(size), String(total), new URL("./updateEffects.mjs", import.meta.url).href], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, out, err }));
  });

const KEPT = 16 * 1024 * 1024;
const LIVE_LIMIT_MB = 40;
const totalFor = (size) => Math.min(80 * 1024 * 1024, 20 * 1000 * 1000 * size);

for (const size of [1, 100, 500, 8 * 1024, 64 * 1024]) {
  test("the output is held to the bound when it comes in pieces of " + size + " characters, and the memory stays near it", async (t) => {
    const total = totalFor(size);
    const { code, out, err } = await heldRun("pieces", size, total);
    assert.strictEqual(code, 0, "the child ended with " + code + ": " + err.slice(0, 300));
    const seen = JSON.parse(out);
    t.diagnostic("pieces of " + size + ", " + total + " characters written, " + seen.length + " kept, " + seen.liveMb + " MB in use after a collection, peak " + seen.peakMb + " MB resident");
    const note = "[" + (total - KEPT) + " characters of earlier output left out]\n";
    assert.strictEqual(seen.length, note.length + KEPT);
    assert.ok(seen.head.startsWith(note), seen.head);
    assert.ok(seen.tail.endsWith("xxxxxxxxLAST"), seen.tail);
    assert.ok(seen.liveMb < LIVE_LIMIT_MB, seen.liveMb + " MB in use after a collection");
  });
}

for (const size of [500, 8 * 1024]) {
  test("a real command that writes " + size + " characters at a time is held to the bound and gives its tail", async (t) => {
    const total = 64 * 1024 * 1024;
    const { code, out, err } = await heldRun("command", size, total);
    assert.strictEqual(code, 0, "the child ended with " + code + ": " + err.slice(0, 300));
    const seen = JSON.parse(out);
    t.diagnostic("a command writing " + size + " at a time, " + total + " characters written, " + seen.length + " kept, " + seen.liveMb + " MB in use after a collection, peak " + seen.peakMb + " MB resident");
    assert.strictEqual(seen.status, 0);
    assert.ok(seen.length <= KEPT + 80, seen.length + " characters kept");
    assert.match(seen.head, /^\[\d+ characters of earlier output left out\]\n/);
    assert.ok(seen.tail.endsWith("yyy\nLAST\n"), seen.tail);
    assert.ok(seen.liveMb < LIVE_LIMIT_MB, seen.liveMb + " MB in use after a collection");
  });
}

test("the version is the first three-part number in a CLI's output, and a long run of digits that ends in a version is read whole", () => {
  assert.strictEqual(versionIn("atlascli version: 1.52.0\nbuild 2.0.1"), "1.52.0");
  assert.strictEqual(versionIn("v10.20.30-rc.1"), "10.20.30");
  assert.strictEqual(versionIn("build 12345 then 7.8.9"), "7.8.9");
  assert.strictEqual(versionIn("1.2 and 3"), undefined);
  assert.strictEqual(versionIn("1".repeat(100000) + ".2.3"), "1".repeat(100000) + ".2.3");
});

// 309 INFO 2: the run above ends in a version, so the rule without its lookbehind finds it at the first digit and passes too. A run
// of digits that ends in no version is the shape that took that rule a quadratic time (every digit started a new read of the run).
test("a long run of digits that ends in no version costs a single read of the run", () => {
  const started = performance.now();
  assert.strictEqual(versionIn("1".repeat(128000) + " then 7.8.9"), "7.8.9");
  assert.strictEqual(versionIn("1".repeat(128000)), undefined);
  const ms = performance.now() - started;
  assert.ok(ms < 500, "two runs of 128,000 digits took " + Math.round(ms) + " ms");
});

test("the bound keeps whole short output as it came, and counts what it left out exactly", () => {
  const kept = lastCharacters(10);
  for (const piece of ["ab", "", "cdef"]) kept.add(piece);
  assert.strictEqual(kept.text(), "abcdef");
  for (const piece of ["g", "hijklmn", "o"]) kept.add(piece);
  assert.strictEqual(kept.text(), "[5 characters of earlier output left out]\nfghijklmno");
  kept.add("x".repeat(25));
  assert.strictEqual(kept.text(), "[30 characters of earlier output left out]\n" + "x".repeat(10));
});

test("a moved CI action is rewritten in the workflow with its commit, and a rollback restores the workflow", async () => {
  const answer = (url) => {
    if (url.includes("/releases?")) return [{ tag_name: "v7.0.2", published_at: "2026-11-20T10:00:00Z" }];
    if (url.includes("/git/commits/")) return { committer: { date: "2026-11-19T10:00:00Z" } };
    return { object: { type: "commit", sha: (url.endsWith("/v7.0.1") ? "a" : "b").repeat(40) } };
  };
  const m = build({ fetchImpl: async (url) => ({ ok: true, json: async () => answer(url) }) });
  const file = path.join(m.root, ".github/workflows/ci.yml");
  const before = `    - uses: actions/checkout@${"a".repeat(40)} # v7.0.1\n`;
  mkdirSync(path.dirname(file), { recursive: true });
  mkdirSync(path.join(m.root, "packages"), { recursive: true });
  writeFileSync(file, before);
  assert.deepEqual(await m.effects.actions.read(), [{ name: "actions/checkout", version: "7.0.1" }]);
  await m.effects.actions.releases("actions/checkout");
  m.clock.t += 24 * 60 * 60_000;
  const [newest] = await m.effects.actions.releases("actions/checkout");
  assert.equal(newest.published, "2026-11-20T10:00:00Z");
  const commit = await m.effects.actions.tagged("actions/checkout", newest.tag);
  assert.equal(commit.committed, "2026-11-19T10:00:00Z");
  assert.equal(await m.effects.actions.minimumAgeMinutes(), 1440);
  writeFileSync(path.join(m.root, "pnpm-workspace.yaml"), "minimumReleaseAge: 4320\n");
  assert.equal(await m.effects.actions.minimumAgeMinutes(), 4320);
  const handle = await m.effects.store.backup({ binaries: [] });
  await m.effects.actions.apply([{ name: "actions/checkout", from: "7.0.1", to: newest.version, sha: commit.sha }]);
  assert.equal(readFileSync(file, "utf8"), `    - uses: actions/checkout@${"b".repeat(40)} # v7.0.2\n`);
  await m.effects.store.restore(handle);
  assert.equal(readFileSync(file, "utf8"), before);
});

test("the check of a new skill update runs only the vendored skills test and reports what it refused", async () => {
  const title = "ship in those two skills only code fences that were approved, each command marked as the owner's";
  const ran = [];
  const exec = async (cmd, args, options) => {
    ran.push({ ...unraised({ cmd, args }), args: unraised({ cmd, args }).args.filter((arg) => !arg.startsWith("--outputFile=")), cwd: options.cwd });
    const out = args.find((arg) => arg.startsWith("--outputFile="));
    writeFileSync(out.slice("--outputFile=".length), JSON.stringify({ testResults: [{ name: "vendoredAgentSkills.test.ts", status: "failed", assertionResults: [{ title, status: "failed" }] }] }));
    return { status: 1, stdout: "", stderr: "" };
  };
  const m = build({ exec });
  assert.deepEqual(await m.effects.skills.review(), { ok: false, failed: [title], detail: "1 failed" });
  const file = "src/agent_mongodbot/vendoredAgentSkills.test.ts";
  assert.deepEqual(ran, [{ cmd: "pnpm", args: ["exec", "vitest", "run", "--maxWorkers=1", file, "--reporter=json"], cwd: m.agentDir }]);
  assert.ok(existsSync(path.join(REAL_SCRIPTS, "..", file)), "a moved test file would hold every skill update");
});

test("npm releases are read with their publication times, a package with one release included", async () => {
  const answers = {
    "view fakepkg versions time --json": JSON.stringify({ versions: ["1.0.0", "1.1.0"], time: { created: "2026-01-01T00:00:00Z", "0.9.0": "2025-01-01T00:00:00Z", "1.0.0": "2026-02-01T00:00:00Z", "1.1.0": "2026-03-01T00:00:00Z" } }),
    "view single versions time --json": JSON.stringify({ versions: "1.0.0", time: {} }),
    "view fakepkg@1.1.0 deprecated --json": '"use 1.0.0"\n',
    "view fakepkg@1.0.0 deprecated --json": "",
  };
  const m = build({ exec: async (cmd, args) => ({ status: cmd === "npm" && args.join(" ") in answers ? 0 : 1, stdout: answers[args.join(" ")] ?? "", stderr: "" }) });
  assert.deepEqual(await m.effects.registry.releases("fakepkg"), [{ version: "1.0.0", published: "2026-02-01T00:00:00Z" }, { version: "1.1.0", published: "2026-03-01T00:00:00Z" }]);
  assert.deepEqual(await m.effects.registry.releases("single"), [{ version: "1.0.0", published: undefined }]);
  assert.equal(await m.effects.registry.deprecated("fakepkg", "1.1.0"), "use 1.0.0");
  assert.equal(await m.effects.registry.deprecated("fakepkg", "1.0.0"), "");
});

test("across two updates a new CI tag waits a day, and a tag that then moved is refused and told", async () => {
  let sha = "b".repeat(40);
  let inUse = "a".repeat(40);
  const answer = (url) => {
    if (url.includes("actions/checkout/releases?")) return [{ tag_name: "v7.0.2", published_at: "2026-11-20T10:00:00Z" }];
    if (url.includes("/git/commits/")) return { committer: { date: "2026-11-19T10:00:00Z" } };
    if (url.includes("/git/ref/tags/")) return { object: { type: "commit", sha: url.endsWith("/v7.0.1") ? inUse : sha } };
    return undefined;
  };
  const fetchImpl = async (url) => (answer(url) === undefined ? { ok: false, status: 404 } : { ok: true, json: async () => answer(url) });
  const runnerDir = tmp("effects-tags-");
  const update = (days) => {
    const m = build({ fetchImpl, runnerDir });
    m.clock.t += days * 24 * 60 * 60_000;
    mkdirSync(path.join(m.root, ".github/workflows"), { recursive: true });
    mkdirSync(path.join(m.root, "packages"), { recursive: true });
    mkdirSync(path.join(m.agentDir, "skills"), { recursive: true });
    writeFileSync(path.join(m.root, ".github/workflows/ci.yml"), `    - uses: actions/checkout@${"a".repeat(40)} # v7.0.1\n`);
    writeFileSync(path.join(m.root, "package.json"), "{}\n");
    writeFileSync(path.join(m.root, ".nvmrc"), "26.14.0\n");
    writeFileSync(path.join(m.agentDir, "skills/VENDORED.md"), "x\n");
    const choose = async () =>
      actionChoice({ from: "7.0.1", releases: await m.effects.actions.releases("actions/checkout"), tagged: (tag) => m.effects.actions.tagged("actions/checkout", tag), now: m.effects.now(), minimumAgeMinutes: await m.effects.actions.minimumAgeMinutes() });
    return { m, choose };
  };
  const first = await update(0).choose();
  assert.equal(first.move, null);
  assert.deepEqual(first.held.map(({ to, byHand }) => [to, byHand]), [["7.0.2", false]]);
  assert.deepEqual((await update(1).choose()).move, { to: "7.0.2", sha: "b".repeat(40) });
  sha = "e".repeat(40);
  const later = update(7);
  assert.equal((await later.choose()).move, null);
  const refused = (await later.m.effects.freshness.notices()).filter((entry) => entry.reason.startsWith("refused"));
  assert.deepEqual(refused, [{ name: "actions/checkout", from: "7.0.1", to: "7.0.2", mode: "manual", kind: "notice", reason: "refused: tag v7.0.2 moved from bbbbbbb to eeeeeee, check it" }]);
  inUse = "f".repeat(40);
  for (const days of [8, 9]) {
    const run = update(days);
    await run.choose();
    const told = (await run.m.effects.freshness.notices()).filter((entry) => entry.name === "actions/checkout" && /moved/.test(entry.reason));
    assert.deepEqual(told.map((entry) => entry.reason), ["in use: tag v7.0.1 moved from aaaaaaa to fffffff, check it", "refused: tag v7.0.2 moved from bbbbbbb to eeeeeee, check it"], "once each, on every run");
  }
});

// What a weekly update that the unit marks for the kernel's out-of-memory killer would do to its own main process: the
// unit leaves the main process at the manager's score, and only the processes that do the heavy work are raised.
const ON_LINUX = process.platform === "linux" ? false : "reads /proc/self/oom_score_adj";
const startsRaised = (call) => call.cmd === "/bin/sh" && call.args[0] === "-c" && call.args[2] === "mongodbot-oom";

test("the install, the build, every suite and the typecheck start raised for the kernel's out-of-memory killer, and nothing else does", async () => {
  const seen = [];
  const exec = async (cmd, args) => {
    seen.push({ cmd, args });
    return { status: 0, stdout: "", stderr: "" };
  };
  const m = build({ exec });
  await m.effects.steps.install({});
  await m.effects.steps.build();
  for (const name of ["atlas-app", "mongodbot-agent", "agents-mongodbot", "agents-mongodbot-gate", "mongodbot-local", "mongodbot-trace", "evals"]) await m.effects.suites.run(name);
  await m.effects.skills.review();
  const heavy = seen.filter(startsRaised);
  assert.strictEqual(heavy.length, seen.length, "every process of these steps: " + JSON.stringify(seen.filter((call) => !startsRaised(call))));
  assert.deepStrictEqual(heavy.slice(0, 2).map((call) => call.args.slice(4, 6)), [["pnpm", "install"], ["pnpm", "run"]]);
  assert.ok(heavy.some((call) => call.args.slice(4).join(" ").includes("typecheck")), "the typecheck");
  seen.length = 0;
  await m.effects.services.restart("mongodbot-stack");
  await m.effects.clis.probe();
  assert.ok(seen.every((call) => !startsRaised(call)), "a restart or a CLI call is not raised: " + JSON.stringify(seen));
});

test("a command run raised writes 1000 to its own oom_score_adj, runs as it would anyway where that cannot be written, and keeps its own exit status", { skip: ON_LINUX }, async () => {
  const file = path.join(tmp("oom-score-"), "oom_score_adj");
  writeFileSync(file, "0\n");
  const [cmd, args] = raisedOom("echo", ["ran"], file);
  const written = await execReal(cmd, args);
  assert.strictEqual(written.status, 0);
  assert.strictEqual(written.stdout.trim(), "ran");
  assert.strictEqual(readFileSync(file, "utf8").trim(), "1000");
  const [live, liveArgs] = raisedOom("cat", ["/proc/self/oom_score_adj"]);
  assert.strictEqual((await execReal(live, liveArgs)).stdout.trim(), "1000", "the real file of the process, which its children inherit");
  const [other, otherArgs] = raisedOom("echo", ["ran"], path.join(file, "no-such-folder/oom_score_adj"));
  const result = await execReal(other, otherArgs);
  assert.deepStrictEqual([result.status, result.stdout.trim(), result.stderr], [0, "ran", ""], "a score that cannot be written is not a failure");
  const [failing, failingArgs] = raisedOom("sh", ["-c", "exit 3"], file);
  assert.strictEqual((await execReal(failing, failingArgs)).status, 3);
});

test("a restart that fails names the log the failed start kept, and not one an earlier start left", async () => {
  const runnerDir = tmp("effects-kept-");
  const file = path.join(runnerDir, START_LOG);
  const exec = (writes) => async (cmd) => {
    if (cmd === "systemctl" && writes) writeFileSync(file, "== mongodbot-app-1 ==\nError\n");
    return { status: 1, stdout: "", stderr: "Job for mongodbot-stack.service failed" };
  };
  await assert.rejects(build({ exec: exec(true), runnerDir }).effects.services.restart("mongodbot-stack"), (error) => {
    assert.ok(error.message.includes(START_LOG), error.message);
    assert.match(error.message, /systemctl --user restart mongodbot-stack failed/);
    assert.ok(error.message.length <= 150 && !/[\n|]/.test(error.message), "short enough for the morning brief");
    return true;
  });
  writeFileSync(file, "an earlier failure\n");
  utimesSync(file, new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
  await assert.rejects(build({ exec: exec(false), runnerDir }).effects.services.restart("mongodbot-stack"), (error) => {
    assert.ok(!error.message.includes(file), error.message);
    assert.match(error.message, /Job for mongodbot-stack\.service failed/);
    return true;
  });
});

test("a restart that fails gives the whole path of the kept log when the morning brief can show it, and the file name when the path is too long", async () => {
  for (const [dir, whole] of [[scratchDir("e-", "/tmp"), true], [scratchDir("e-"), false]]) {
    const runnerDir = whole ? dir : path.join(dir, "a-runner-directory-with-a-long-name".repeat(4));
    mkdirSync(runnerDir, { recursive: true });
    const file = path.join(runnerDir, START_LOG);
    const exec = async (cmd) => {
      if (cmd === "systemctl") writeFileSync(file, "== mongodbot-app-1 ==\nError\n");
      return { status: 1, stdout: "", stderr: "Job for mongodbot-stack.service failed" };
    };
    await assert.rejects(build({ exec, runnerDir }).effects.services.restart("mongodbot-stack"), (error) => {
      assert.strictEqual(error.message.includes(file), whole, error.message);
      assert.ok(error.message.endsWith(whole ? file : START_LOG), error.message);
      assert.ok(error.message.length <= 150 && !/[\n|]/.test(error.message), error.message);
      return true;
    });
  }
});

test("a health check that fails because the app container exited names the log kept of it, with its secrets masked", async () => {
  const runnerDir = tmp("effects-health-");
  const seen = [];
  const exec = async (cmd, args) => {
    seen.push([cmd, ...args].join(" "));
    if (cmd === "systemctl") return { status: 0, stdout: "active\n", stderr: "" };
    if (cmd === "docker" && args[0] === "ps") return { status: 0, stdout: "a\nb\n", stderr: "" };
    if (cmd === "docker" && args[0] === "inspect") {
      const list = stackContainers(os.homedir()).slice(0, 2);
      Object.assign(list[0], { state: "exited", health: "", exitCode: 1 });
      return { status: 0, stdout: list.map(inspectLine).join("\n"), stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  const readLogs = async (cmd, args) => (seen.push([cmd, ...args].join(" ")), "TELEGRAM_BOT_TOKEN=123456:ABC-def\nError: boom\n");
  const m = build({ exec, runnerDir, readLogs });
  const verdict = await m.effects.health.check({ since: new Date() });
  const file = path.join(runnerDir, START_LOG);
  assert.strictEqual(verdict.ok, false);
  assert.match(verdict.reason, /did not become healthy/);
  assert.ok(verdict.reason.includes(START_LOG), verdict.reason);
  const kept = readFileSync(file, "utf8");
  assert.match(kept, /Error: boom/);
  assert.doesNotMatch(kept, /123456:ABC-def/);
  assert.ok(seen.some((line) => line.startsWith("docker logs --tail 200 mongodbot-app-1")), seen.join("\n"));
});

test("a container log over the limit gives the health check a verdict and the kept file says the log was too big to read", async (t) => {
  const runnerDir = tmp("effects-bigLog-");
  const exec = async (cmd, args) => {
    if (cmd === "systemctl") return { status: 0, stdout: "active\n", stderr: "" };
    if (cmd === "docker" && args[0] === "ps") return { status: 0, stdout: "a\nb\n", stderr: "" };
    if (cmd === "docker" && args[0] === "inspect") {
      const list = stackContainers(os.homedir()).slice(0, 2);
      Object.assign(list[0], { state: "exited", health: "", exitCode: 1 });
      return { status: 0, stdout: list.map(inspectLine).join("\n"), stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  // The bounded reader itself, on a command that writes 20 MB: docker is out of reach of the tests, node writes the bytes.
  const asked = [];
  const readLogs = (cmd, args, options) => (asked.push([cmd, ...args].join(" ")), dockerLogs(process.execPath, ["-e", "process.stdout.write('a'.repeat(20e6))"], options));
  const verdict = await build({ exec, runnerDir, readLogs }).effects.health.check({ since: new Date() });
  assert.strictEqual(verdict.ok, false);
  assert.match(verdict.reason, /did not become healthy/);
  assert.ok(asked.some((line) => line.startsWith("docker logs --tail 200 mongodbot-app-1")), asked.join("\n"));
  const kept = readFileSync(path.join(runnerDir, START_LOG), "utf8");
  assert.match(kept, /the container log could not be read: .*maxBuffer/);
  assert.ok(kept.length < 5000, String(kept.length));
});

test("the GitHub token the update was handed goes to GitHub's API and is not read from the environment", async () => {
  const sent = [];
  const fetchImpl = async (url, { headers }) => (sent.push(headers.Authorization), { ok: true, json: async () => ({ sha: "a".repeat(40), commit: { committer: { date: "2026-12-01T00:00:00Z" }, message: "m" } }) });
  await build({ fetchImpl, githubToken: "handed-token" }).effects.skills.newest();
  await build({ fetchImpl, env: { PATH: "", HOME: os.homedir(), GITHUB_TOKEN: "from-the-environment" } }).effects.skills.newest();
  assert.deepStrictEqual(sent, ["Bearer handed-token", undefined]);
});

test("a request to the playground that cannot be made says which host and why", async () => {
  const refused = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:3000"), { code: "ECONNREFUSED", address: "127.0.0.1", port: 3000 }) });
  const failing = build({
    exec: async (cmd, args) => (cmd === "docker" && args[0] === "ps" ? { status: 0, stdout: "a\nb\n", stderr: "" } : cmd === "docker" && args[0] === "inspect" ? { status: 0, stdout: stackContainers(os.homedir()).slice(0, 2).map(inspectLine).join("\n"), stderr: "" } : { status: 0, stdout: "active\n", stderr: "" }),
    fetchImpl: async () => {
      throw refused;
    },
  });
  writeFileSync(path.join(failing.agentDir, "mcp-tools.catalogue.json"), JSON.stringify(CATALOGUE));
  const verdict = await failing.effects.health.check({ since: new Date() });
  assert.strictEqual(verdict.ok, false);
  assert.match(verdict.reason, /the chat round trip could not run: fetch failed \(127\.0\.0\.1:3000: ECONNREFUSED\)/);
});

test("resolve candidate locks and import both providers in a disposable workspace before promotion", async () => {
  for (const failure of ["", "pnpm", "npm", process.execPath]) {
    let stage;
    const commands = [];
    const m = build({ exec: async (cmd, args, options) => {
      const call = unraised({ cmd, args });
      commands.push(call);
      if (!stage) stage = options.cwd;
      assert.notEqual(stage, m.root);
      assert.equal(existsSync(path.join(stage, "local-only")), false);
      assert.equal(JSON.parse(readFileSync(path.join(stage, "packages/lib/package.json"))).dependencies.pkg, "1.0.1");
      if (call.cmd === failure) return { status: 1, stderr: "candidate failed" };
      if (call.cmd === "pnpm") writeFileSync(path.join(stage, "pnpm-lock.yaml"), "new yaml");
      if (call.cmd === "npm") writeFileSync(path.join(options.cwd, "package-lock.json"), "new json");
      return { status: 0 };
    } });
    mkdirSync(path.join(m.root, "packages/lib"), { recursive: true });
    writeFileSync(path.join(m.root, "packages/lib/package.json"), '{"dependencies":{"pkg":"1.0.0"}}');
    for (const file of ["package.json", "agents/mongodbot/package.json", "agents/mongodbot/package-lock.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "local-only"]) {
      writeFileSync(path.join(m.root, file), "{}");
    }
    const stageCandidate = () => m.effects.deps.stage([{ name: "pkg", from: "1.0.0", to: "1.0.1" }]);
    if (failure) await assert.rejects(stageCandidate, /candidate failed/);
    else {
      const locks = await stageCandidate();
      assert.deepEqual(locks, { pnpm: "new yaml", npm: "new json" });
      assert.ok(commands[0].args.includes("--strict-peer-dependencies"));
      assert.ok(commands[0].args.includes("--ignore-scripts"));
      assert.deepEqual(commands.map((c) => c.cmd), ["pnpm", "npm", process.execPath]);
      assert.match(commands[2].args.join(" "), /ChatGoogle/);
      assert.match(commands[2].args.join(" "), /ChatAnthropic/);
    }
    assert.equal(existsSync(stage), false);
    assert.equal(readFileSync(path.join(m.root, "pnpm-lock.yaml"), "utf8"), "{}");
    assert.equal(readFileSync(path.join(m.agentDir, "package-lock.json"), "utf8"), "{}");
  }
});
