import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { liveToolsReader, parseArgs, recordAttempt, takeGithubToken, takeSecrets } from "./autoUpdate.mjs";
import { LAST_UPDATE_FILE } from "./watchdog.mjs";
import { startTimeOf } from "./runnerDir.mjs";
import { tempDir } from "./testSupport.mjs";
import { UNITS } from "./updateCore.mjs";

test("--dry-run and --pin-catalogue are the only options", () => {
  assert.deepEqual(parseArgs([]), { dryRun: false, pinCatalogue: false });
  assert.deepEqual(parseArgs(["--dry-run"]), { dryRun: true, pinCatalogue: false });
  assert.deepEqual(parseArgs(["--pin-catalogue"]), { dryRun: false, pinCatalogue: true });
  assert.throws(() => parseArgs(["--force"]), /unknown argument --force/);
});

test("the updater takes every secret the runner reads out of its environment, and keeps the agent's pair for the catalogue read", () => {
  const tmp = tempDir();
  try {
    runnerDirectory(tmp.dir, "w");
    const env = { ATLAS_SIGNAL_CLIENT_SECRET: "g", TELEGRAM_BOT_TOKEN: "t", ANTHROPIC_API_KEY: "k", ATLAS_MCP_WRITE_CLIENT_ID: "w", ATLAS_MCP_WRITE_CLIENT_SECRET: "s", ATLAS_MCP_CLIENT_ID: "a", ATLAS_MCP_CLIENT_SECRET: "b", ATLAS_REMOVAL_CLIENT_ID: "r", ATLAS_REMOVAL_CLIENT_SECRET: "q", GITHUB_TOKEN: "the owner's own", PATH: "/usr/bin" };
    assert.deepEqual(takeSecrets(env, tmp.dir), { ATLAS_MCP_CLIENT_ID: "a", ATLAS_MCP_CLIENT_SECRET: "b" });
    assert.deepEqual(env, { GITHUB_TOKEN: "the owner's own", PATH: "/usr/bin" });
  } finally {
    tmp.remove();
  }
});

test("the GitHub token is handed over at the start and is gone from the environment every process the update starts inherits", () => {
  const env = { GITHUB_TOKEN: "the owner's own", PATH: "/usr/bin" };
  assert.equal(takeGithubToken(env), "the owner's own");
  assert.deepEqual(env, { PATH: "/usr/bin" });
  assert.equal(takeGithubToken(env), undefined);
});

const UNIT = readFileSync(new URL("../systemd/mongodbot-update.service", import.meta.url), "utf8");

// What systemd does with the parts of the unit used here: %h is the home directory, a later Environment= line for the
// same name (a drop-in's) wins, and ${NAME} on the command line is replaced by that value.
function asSystemdRuns(unit, home) {
  const environment = {};
  for (const [, name, value] of unit.matchAll(/^Environment=(\w+)=(.*)$/gm)) environment[name] = value.replaceAll("%h", home);
  const words = /^ExecStart=(.*)$/m.exec(unit)[1].split(" ").map((word) => word.replaceAll("%h", home).replace(/\$\{(\w+)\}/g, (_, name) => environment[name]));
  assert.deepEqual(words.slice(0, 2), ["/usr/bin/env", "node"]);
  assert.equal(words.at(-1), "packages/mongodbot-local/src/autoUpdate.mjs");
  return { environment, nodeArguments: words.slice(2, -1) };
}

// Runs the unit's node with its own arguments, reading values.json as autoUpdate.mjs does, in place of the update itself.
function loadAsUpdater(unit, home) {
  const { environment, nodeArguments } = asSystemdRuns(unit, home);
  const config = JSON.stringify(new URL("./config.mjs", import.meta.url).href);
  const probe = `const { LOCAL_DIR, loadConfig } = await import(${config});
const loaded = loadConfig({ ...process.env }, LOCAL_DIR, { needSecrets: false });
console.log(JSON.stringify([LOCAL_DIR, loaded.values.invokeConfig.workspaceId, process.env.FROM_SECRETS ?? null, process.env.FROM_UPDATER ?? null]));`;
  const run = spawnSync(process.execPath, [...nodeArguments, "--input-type=module", "-e", probe], { encoding: "utf8", env: { HOME: home, PATH: "/usr/bin:/bin", MONGODBOT_LOCAL_DIR: environment.MONGODBOT_LOCAL_DIR } });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

function runnerDirectory(dir, workspaceId) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "values.json"), JSON.stringify({ pollConfig: {}, gateConfig: {}, telegramChatId: "1", invokeConfig: { workspaceId }, agentEngineClientId: "local-stub", agentEngineClientSecret: "local-stub" }));
  writeFileSync(path.join(dir, "secrets.env"), "FROM_SECRETS=yes\n");
}

// The update's own first child is `agentengine version`: a fake one writes the environment it was given and then ends the
// update's own process, so that the run goes no further (its next step would reach for docker) and no network is reached.
test("no process the update starts has the GitHub token in its environment", () => {
  const tmp = tempDir();
  try {
    const home = path.join(tmp.dir, "home");
    runnerDirectory(path.join(home, ".mongodbot"), "w");
    const bin = path.join(tmp.dir, "bin");
    mkdirSync(bin);
    const dump = path.join(tmp.dir, "child-environment.txt");
    writeFileSync(path.join(bin, "agentengine"), "#!/bin/sh\n/usr/bin/env > '" + dump + "'\nkill -9 $PPID\nexit 1\n", { mode: 0o755 });
    const secret = "ghp_" + "a1b2c3d4e5".repeat(4);
    const run = spawnSync(process.execPath, [path.join(ROOT, "packages/mongodbot-local/src/autoUpdate.mjs"), "--dry-run"], { encoding: "utf8", timeout: 60000, env: { HOME: home, PATH: bin, MONGODBOT_LOCAL_DIR: path.join(home, ".mongodbot"), GITHUB_TOKEN: secret } });
    assert.ok(existsSync(dump), "the update started its first child: " + run.stderr);
    const environment = readFileSync(dump, "utf8");
    assert.match(environment, /^PATH=/m);
    assert.ok(!environment.includes(secret) && !/GITHUB_TOKEN/.test(environment), "the child's environment held the token");
  } finally {
    tmp.remove();
  }
});

test("the update unit finds values.json in ~/.mongodbot, and in the directory a drop-in names, loading secrets.env and an updater.env if there is one", () => {
  const tmp = tempDir();
  try {
    runnerDirectory(path.join(tmp.dir, ".mongodbot"), "default-dir");
    assert.deepEqual(loadAsUpdater(UNIT, tmp.dir), [path.join(tmp.dir, ".mongodbot"), "default-dir", "yes", null]);
    const kept = path.join(tmp.dir, "Dev/mongo-bot/.local-run");
    runnerDirectory(kept, "kept-dir");
    writeFileSync(path.join(kept, "updater.env"), "FROM_UPDATER=also\n");
    const dropIn = "\n[Service]\nEnvironment=MONGODBOT_LOCAL_DIR=%h/Dev/mongo-bot/.local-run\n";
    assert.deepEqual(loadAsUpdater(UNIT + dropIn, tmp.dir), [kept, "kept-dir", "yes", "also"]);
  } finally {
    tmp.remove();
  }
});

test("the update unit does not make its own main process the kernel's first victim, keeps a memory ceiling, and a killed suite does not stop it before its rollback", () => {
  const value = (name) => new RegExp("^" + name + "=(.*)$", "m").exec(UNIT)?.[1];
  // The processes that do the heavy work are raised one by one (updateEffects.mjs raisedOom): a score on the unit would
  // reach the main process too, through the restart and the health check.
  assert.equal(value("OOMScoreAdjust"), undefined);
  assert.equal(value("OOMPolicy"), "continue");
  const bytes = (text) => Number(/^(\d+)G$/.exec(text)?.[1]) * 1024 ** 3;
  assert.ok(bytes(value("MemoryHigh")) > 0 && bytes(value("MemoryHigh")) < bytes(value("MemoryMax")), "MemoryHigh below MemoryMax, both in G");
  // The runner and the stack are the install: none of their units may be a victim.
  for (const name of ["mongodbot-runner.service", "mongodbot-stack.service"]) assert.doesNotMatch(readFileSync(new URL("../systemd/" + name, import.meta.url), "utf8"), /^OOMScoreAdjust=[1-9]/m);
});

test("without the agent's pair the catalogue read names both variables and the updater's own file, and nothing is asked", async () => {
  let asked = 0;
  const list = async () => ++asked;
  for (const agent of [{}, { ATLAS_MCP_CLIENT_ID: "a" }, { ATLAS_MCP_CLIENT_SECRET: "b" }]) {
    await assert.rejects(liveToolsReader(list, {}, agent, "/home/dana/.mongodbot")(), /ATLAS_MCP_CLIENT_ID and ATLAS_MCP_CLIENT_SECRET in \/home\/dana\/\.mongodbot\/updater\.env/);
  }
  assert.equal(asked, 0);
});

test("the agent's pair is in the environment only while the tool list is read, a failed read included", async () => {
  const env = { PATH: "/usr/bin" };
  const agent = { ATLAS_MCP_CLIENT_ID: "a", ATLAS_MCP_CLIENT_SECRET: "b" };
  assert.deepEqual(await liveToolsReader(async () => ({ ...env }), env, agent, "/d")(), { PATH: "/usr/bin", ...agent });
  assert.deepEqual(env, { PATH: "/usr/bin" });
  await assert.rejects(liveToolsReader(async () => { throw new Error("HTTP 500"); }, env, agent, "/d")(), /HTTP 500/);
  assert.deepEqual(env, { PATH: "/usr/bin" });
});

const ROOT = path.resolve(import.meta.dirname, "../../..");
const shipped = (file) => readFileSync(path.join(ROOT, file), "utf8");
const sample = (unit) => shipped("packages/mongodbot-local/systemd/" + unit);

const SYSTEMD = path.join(ROOT, "packages/mongodbot-local/systemd");
const unitFiles = () => readdirSync(SYSTEMD).filter((name) => /\.(service|timer)$/.test(name)).sort();
const writeUnitsCommand = (args, env) => spawnSync(process.execPath, [path.join(ROOT, "packages/mongodbot-local/src/units.mjs"), ...args], { encoding: "utf8", timeout: 20000, env: { PATH: "/usr/bin:/bin", ...env } });

test("no unit sample names a clone: each one that runs something takes the checkout's path from the command that writes it", () => {
  for (const name of unitFiles()) {
    const unit = sample(name);
    assert.doesNotMatch(unit, /\/home\/|\/Users\/|Dev\/mongo-bot|\.local-run/, name);
    if (!name.endsWith(".service")) continue;
    assert.match(unit, /^WorkingDirectory=@CHECKOUT@$/m, name);
    assert.match(unit, /pnpm run local:units/, name + " does not say how it is written");
  }
  for (const name of UNITS) {
    const unit = sample(name + ".service");
    assert.match(unit, /^WantedBy=default\.target$/m, name);
    const scripts = [...unit.matchAll(/^ExecStartPre=\/bin\/sh @CHECKOUT@\/(\S+)/gm)];
    assert.equal(scripts.length, 1, name);
    assert.ok(existsSync(path.join(ROOT, scripts[0][1])), scripts[0][1]);
  }
  assert.match(sample("mongodbot-stack.service"), /^Environment=AGENTENGINE_NO_UPDATE_CHECK=1$/m);
  const runner = sample("mongodbot-runner.service");
  assert.match(runner, /^Environment=MONGODBOT_LOCAL_DIR=%h\/\.mongodbot$/m);
  assert.doesNotMatch(runner, /rm -f .*runner\.pid/);
  const operating = shipped("docs/operating.md");
  for (const file of [...UNITS.map((name) => name + ".service"), "mongodbot-update.service", "mongodbot-update.timer", "systemctl --user daemon-reload"]) assert.ok(operating.includes(file), "docs/operating.md does not name " + file);
  assert.ok(shipped("README.md").includes("](docs/operating.md"), "README does not link docs/operating.md");
});

test("one command writes every unit for the checkout it is run from, into the user's unit folder or the one named", () => {
  const tmp = tempDir();
  try {
    const named = path.join(tmp.dir, "units");
    for (const [args, env, folder] of [
      [["--", "--to", named], { HOME: tmp.dir }, named],
      [[], { HOME: tmp.dir }, path.join(tmp.dir, ".config/systemd/user")],
    ]) {
      const run = writeUnitsCommand(args, env);
      assert.equal(run.status, 0, run.stderr);
      assert.deepEqual(readdirSync(folder).sort(), unitFiles());
      for (const name of unitFiles()) assert.equal(readFileSync(path.join(folder, name), "utf8"), sample(name).replaceAll("@CHECKOUT@", ROOT), name);
      assert.match(run.stdout, /systemctl --user daemon-reload/);
    }
    const stack = readFileSync(path.join(named, "mongodbot-stack.service"), "utf8");
    assert.ok(stack.includes("\nWorkingDirectory=" + ROOT + "\n"), stack);
    assert.doesNotMatch(stack, /@CHECKOUT@/);
    for (const args of [["--to", "units"], ["--into", named]]) assert.notEqual(writeUnitsCommand(args, { HOME: tmp.dir }).status, 0, args.join(" "));
  } finally {
    tmp.remove();
  }
});

test("units are not written for a path systemd would read otherwise, nor for the copy the containers can write, nor through a link", async () => {
  const { writeUnits } = await import("./units.mjs");
  const tmp = tempDir();
  try {
    const to = path.join(tmp.dir, "units");
    const env = { HOME: tmp.dir };
    for (const checkout of ["/srv/my clone", "/srv/100%", "/srv/$HOME", '/srv/"x"']) assert.throws(() => writeUnits({ checkout, to, env }), /cannot go into a unit/, checkout);
    assert.throws(() => writeUnits({ checkout: path.join(tmp.dir, ".local/share/mongodbot-stack"), to, env }), /stack copy/);
    assert.equal(existsSync(to), false);
    mkdirSync(to);
    const linked = path.join(tmp.dir, "kept.service");
    writeFileSync(linked, "mine\n");
    symlinkSync(linked, path.join(to, "mongodbot-runner.service"));
    writeUnits({ checkout: "/srv/mongodbot", to, env });
    assert.equal(readFileSync(linked, "utf8"), "mine\n");
    assert.equal(lstatSync(path.join(to, "mongodbot-runner.service")).isFile(), true);
    assert.match(readFileSync(path.join(to, "mongodbot-runner.service"), "utf8"), /^WorkingDirectory=\/srv\/mongodbot$/m);
  } finally {
    tmp.remove();
  }
});

test("the units' wait script returns once Docker answers or the app container is healthy, and fails on any other word", () => {
  const tmp = tempDir();
  try {
    const docker = path.join(tmp.dir, "docker");
    writeFileSync(docker, '#!/bin/sh\nif [ "$1" = ps ]; then echo "mongodbot-app-1 Up 2 minutes (healthy)"; fi\n');
    chmodSync(docker, 0o755);
    const wait = (word) => spawnSync("/bin/sh", [path.join(ROOT, "packages/mongodbot-local/systemd/wait-mongodbot.sh"), word], { env: { PATH: tmp.dir + ":/usr/bin:/bin" }, timeout: 20000 }).status;
    assert.deepEqual([wait("docker"), wait("app"), wait("other")], [0, 0, 1]);
  } finally {
    tmp.remove();
  }
});

const RUNNER_SECRETS = {
  ATLAS_SIGNAL_CLIENT_SECRET: "sec-signal-default",
  MY_SIGNAL_SECRET: "sec-signal-renamed",
  TELEGRAM_BOT_TOKEN: "sec-telegram",
  ANTHROPIC_API_KEY: "sec-anthropic",
  ATLAS_MCP_WRITE_CLIENT_ID: "sec-write-id",
  ATLAS_MCP_WRITE_CLIENT_SECRET: "sec-write-secret",
  ATLAS_MCP_CLIENT_ID: "sec-agent-id",
  ATLAS_MCP_CLIENT_SECRET: "sec-agent-secret",
  ATLAS_REMOVAL_CLIENT_ID: "sec-removal-id",
  ATLAS_REMOVAL_CLIENT_SECRET: "sec-removal-secret",
};

// The real updater, as a dry run, with commands and a network that only record what they are given. Its `docker ps`
// reports no container, so the run ends where it would open the store and never connects to one.
test("no secret variable of the runner reaches a process the update starts, and the tool list is still read as the agent", () => {
  const tmp = tempDir();
  try {
    const home = path.join(tmp.dir, "home");
    const bin = path.join(tmp.dir, "bin");
    const seen = path.join(tmp.dir, "seen");
    const requests = path.join(tmp.dir, "requests.jsonl");
    mkdirSync(bin, { recursive: true });
    mkdirSync(seen);
    mkdirSync(home);
    writeFileSync(path.join(home, "values.json"), JSON.stringify({ pollConfig: {}, gateConfig: {}, telegramChatId: "1", invokeConfig: { workspaceId: "w" }, agentEngineClientId: "local-stub", agentEngineClientSecret: "local-stub", _secretEnv: { atlasSignalClientSecret: "MY_SIGNAL_SECRET" } }));
    for (const [name, answer] of [["npm", "echo 0.0.1"], ["agentengine", "echo 0.1.128"], ["docker", ":"]]) {
      writeFileSync(path.join(bin, name), "#!/bin/sh\n/usr/bin/env > '" + seen + "/" + name + "'.$$\n" + answer + "\n");
      chmodSync(path.join(bin, name), 0o755);
    }
    const network = path.join(tmp.dir, "network.mjs");
    writeFileSync(network, `import { appendFileSync } from "node:fs";
globalThis.fetch = async (url, init = {}) => {
  appendFileSync(${JSON.stringify(requests)}, JSON.stringify({ url: String(url), authorization: init.headers?.Authorization ?? null }) + "\\n");
  const answer = String(url).includes("/releases?") ? [] : String(url).includes("/releases/") ? { tag_name: "v0.1.128" }
    : String(url).includes("/git/ref/") ? { object: { type: "commit", sha: "a".repeat(40) } }
    : String(url).includes("/commits/") ? { sha: "c1", commit: { committer: { date: "2026-12-01" }, message: "m" } }
    : String(url).includes("oauth/token") ? { access_token: "t" }
    : { result: { tools: [] } };
  return new Response(JSON.stringify(answer), { headers: { "content-type": "application/json" } });
};
`);
    const run = spawnSync(process.execPath, ["--import", network, path.join(import.meta.dirname, "autoUpdate.mjs"), "--dry-run"], { encoding: "utf8", timeout: 60000, env: { HOME: tmp.dir, PATH: bin, MONGODBOT_LOCAL_DIR: home, ...RUNNER_SECRETS } });
    assert.match(run.stderr, /the local stack is not running/, run.stdout + run.stderr);
    const children = readdirSync(seen);
    for (const name of ["npm", "agentengine", "docker"]) assert.ok(children.some((file) => file.startsWith(name + ".")), "no " + name + " ran");
    for (const file of children) {
      const environment = readFileSync(path.join(seen, file), "utf8");
      for (const [name, value] of Object.entries(RUNNER_SECRETS)) {
        assert.ok(!new RegExp("^" + name + "=", "m").test(environment) && !environment.includes(value), file + " was given " + name);
      }
    }
    const token = readFileSync(requests, "utf8").trim().split("\n").map((line) => JSON.parse(line)).find((request) => request.url.includes("oauth/token"));
    assert.equal(token?.authorization, "Basic " + Buffer.from("sec-agent-id:sec-agent-secret").toString("base64"));
  } finally {
    tmp.remove();
  }
});

test("the runner folder set where the units are written goes into every unit that names one", async () => {
  const { writeUnits } = await import("./units.mjs");
  const tmp = tempDir();
  try {
    const to = path.join(tmp.dir, "units");
    const env = { HOME: tmp.dir, MONGODBOT_LOCAL_DIR: "/srv/runner" };
    writeUnits({ checkout: "/srv/mongodbot", to, env });
    for (const name of ["health", "runner", "stack", "update"]) assert.match(readFileSync(path.join(to, "mongodbot-" + name + ".service"), "utf8"), /^Environment=MONGODBOT_LOCAL_DIR=\/srv\/runner$/m, name);
    for (const folder of ["/srv/my runner", "runner"]) assert.throws(() => writeUnits({ checkout: "/srv/mongodbot", to, env: { ...env, MONGODBOT_LOCAL_DIR: folder } }), /cannot go into a unit/, folder);
  } finally {
    tmp.remove();
  }
});

test("a custom Node 10 named where the units are written goes into the runner's unit", async () => {
  const { writeUnits } = await import("./units.mjs");
  const tmp = tempDir();
  const to = path.join(tmp.dir, "units");
  writeUnits({ checkout: "/srv/mongodbot", to, env: { HOME: tmp.dir, NODE10: "/opt/node10/bin/node" } });
  assert.match(readFileSync(path.join(to, "mongodbot-runner.service"), "utf8"), /^Environment=NODE10=\/opt\/node10\/bin\/node$/m);
  assert.throws(() => writeUnits({ checkout: "/srv/mongodbot", to, env: { HOME: tmp.dir, NODE10: "node" } }), /NODE10/);
});

test("an update attempt is written on the host before it runs, and its outcome after", async (t) => {
  const tmp = tempDir();
  t.after(() => tmp.remove());
  const read = () => JSON.parse(readFileSync(path.join(tmp.dir, LAST_UPDATE_FILE), "utf8"));
  writeFileSync(path.join(tmp.dir, LAST_UPDATE_FILE + ".tmp"), "another run's");
  await recordAttempt(tmp.dir, async () => {
    assert.strictEqual(read().outcome, undefined);
    return { exitCode: 1, run: { outcome: "red", failedStep: "build" } };
  });
  assert.deepStrictEqual([read().outcome, read().failedStep], ["red", "build"]);
  await assert.rejects(recordAttempt(tmp.dir, async () => Promise.reject(new Error("store down"))), /store down/);
  assert.deepStrictEqual([read().outcome, typeof read().startedAt, read().pid, read().started], [undefined, "string", process.pid, startTimeOf(process.pid)]);
  assert.strictEqual(readFileSync(path.join(tmp.dir, LAST_UPDATE_FILE + ".tmp"), "utf8"), "another run's");
});
