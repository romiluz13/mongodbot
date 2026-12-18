import assert from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { launchedAgentId } from "./refusal.mjs";
import { processStart, stackPaths } from "./stack.mjs";
import { cliProcesses, rebuildStack, runShown, stopStack, upStack } from "./stackCopy.mjs";
import { maskLog, START_LOG, STOPS_FILE } from "./stackLog.mjs";
import { inspectLine, sleep, stackContainers, tempDir } from "./testSupport.mjs";
import { takeNotices, writesOffReason } from "./writesOff.mjs";

const PROJECT = "v8layouttest";

// A checkout, a home and a runner directory of the test's own; `docker` and the CLI are a function that records.
function setup(t, { containers = [] } = {}) {
  const tmp = tempDir();
  t.after(() => tmp.remove());
  const checkout = path.join(tmp.dir, "checkout");
  const source = path.join(checkout, "agents", PROJECT);
  const put = (file, text) => {
    mkdirSync(path.dirname(path.join(checkout, file)), { recursive: true });
    writeFileSync(path.join(checkout, file), text);
  };
  put("agent.yaml", "agents: []\n");
  put("project-config.yaml", "memory: {}\n");
  put("agents/" + PROJECT + "/agent.yaml", "name: x\n");
  put("agents/" + PROJECT + "/.env", "SAMPLE=1\n");
  put("agents/" + PROJECT + "/.env.bak", "OLD=1\n");
  put("agents/" + PROJECT + "/src/agent_mongodbot/main.bundle.js", "bundle\n");
  put("agents/" + PROJECT + "/src/agent_mongodbot/main.bundle.js.map", "map\n");
  put("agents/" + PROJECT + "/node_modules/dep/index.js", "x\n");
  put("agents/" + PROJECT + "/.agentengine/aer.env", "x\n");
  const home = path.join(tmp.dir, "home");
  const runnerDir = path.join(tmp.dir, "runner");
  const paths = stackPaths({ HOME: home, MONGODBOT_STACK_PROJECT: PROJECT }, { checkout });
  const calls = [];
  const live = { containers };
  const run = async (cmd, args, options) => {
    calls.push({ line: [cmd, ...args].join(" "), options, copied: existsSync(path.join(paths.agentDir, "agent.yaml")) });
    if (cmd === "docker" && args[0] === "ps") return live.containers.filter((c) => args.includes("-a") || c.state === "running").map((c) => c.id).join("\n");
    if (cmd === "docker" && args[0] === "inspect") return live.containers.map(inspectLine).join("\n");
    if (cmd === "docker" && args[0] === "stop") for (const c of live.containers) if (args.includes(c.name.slice(1))) c.state = "exited";
    if (cmd === "docker" && args[0] === "logs") return live.logs?.[args.at(-1)] ?? "";
    return "";
  };
  const deps = { paths, runnerDir, run, processes: () => [] };
  const notices = () => {
    const kept = [];
    takeNotices(runnerDir, { notice: (cause, text) => !kept.some((n) => n.cause === cause) && kept.push({ cause, text }) });
    return kept;
  };
  const quarantines = () => readdirSync(path.dirname(paths.agentDir)).filter((name) => /^\.(quarantine|kept)-/.test(name));
  return { tmp, checkout, source, home, paths, runnerDir, run, calls, deps, notices, quarantines, live };
}

test("the stack copy holds the agent folder and the root files, the settings file copied by name, and nothing generated", async (t) => {
  const s = setup(t);
  await rebuildStack(s.deps);
  const copy = (file) => readFileSync(path.join(s.paths.agentDir, file), "utf8");
  assert.strictEqual(copy(".env"), "SAMPLE=1\n");
  assert.strictEqual(copy("dist/agent_mongodbot/main.js"), "bundle\n", "what the container writes exists already, owned by the host user");
  assert.deepStrictEqual(readdirSync(path.join(s.paths.agentDir, "node_modules")), []);
  assert.deepStrictEqual([".env.bak", ".agentengine"].map((f) => existsSync(path.join(s.paths.agentDir, f))), [false, false]);
  assert.strictEqual(readFileSync(path.join(s.paths.root, "project-config.yaml"), "utf8"), "memory: {}\n");
  writeFileSync(path.join(s.paths.agentDir, "planted.js"), "x\n");
  await rebuildStack(s.deps);
  assert.ok(!existsSync(path.join(s.paths.agentDir, "planted.js")));
  assert.deepStrictEqual(s.quarantines(), []);
  assert.deepStrictEqual(s.notices(), []);
});

test("a .env symlink to a file outside is not written through", async (t) => {
  const s = setup(t);
  await rebuildStack(s.deps);
  const outside = path.join(s.tmp.dir, "outside");
  writeFileSync(outside, "keep me\n");
  const env = path.join(s.paths.agentDir, ".env");
  spawnSync("mv", [env, env + ".old"]);
  symlinkSync(outside, env);
  symlinkSync(s.tmp.dir, path.join(s.paths.agentDir, "reference"));
  await rebuildStack(s.deps);
  assert.strictEqual(readFileSync(outside, "utf8"), "keep me\n");
  assert.ok(lstatSync(env).isFile());
  const [kept] = s.quarantines();
  assert.strictEqual(readlinkSync(path.join(path.dirname(s.paths.agentDir), kept, ".env")), outside, "a copy with a link is set aside, not walked");
});

test("a FIFO named .env does not hang the rebuild", { timeout: 20000 }, async (t) => {
  const s = setup(t);
  await rebuildStack(s.deps);
  const env = path.join(s.paths.agentDir, ".env");
  spawnSync("mv", [env, env + ".old"]);
  assert.strictEqual(spawnSync("mkfifo", [env]).status, 0);
  await rebuildStack(s.deps);
  assert.strictEqual(readFileSync(env, "utf8"), "SAMPLE=1\n");
  assert.strictEqual(s.quarantines().length, 1);
});

test("a root-owned or setuid entry keeps the quarantine and gives one notice", async (t) => {
  const s = setup(t);
  await rebuildStack(s.deps);
  const planted = path.join(s.paths.agentDir, "tool");
  writeFileSync(planted, "x\n");
  chmodSync(planted, 0o4755);
  await rebuildStack(s.deps);
  await rebuildStack(s.deps);
  const [kept, ...others] = s.quarantines();
  assert.deepStrictEqual(others, []);
  const told = s.notices();
  assert.strictEqual(told.length, 1);
  assert.ok(told[0].text.includes("sudo rm -rf -- '" + path.join(path.dirname(s.paths.agentDir), kept) + "'"), told[0].text);
  assert.ok(!told[0].text.includes("tool"), "no name the agent chose is in the command or the notice");

  const foreign = setup(t);
  await rebuildStack(foreign.deps);
  // A test cannot make a root-owned entry, so the host user is told apart by number instead.
  await rebuildStack({ ...foreign.deps, uid: process.getuid() + 1, ownedByHost: (st, file) => !file.endsWith("agent.yaml") });
  assert.strictEqual(foreign.quarantines().length, 1);
  assert.strictEqual(foreign.notices().length, 1);
});

test("rebuild refuses while a project container runs", async (t) => {
  const s = setup(t);
  await rebuildStack(s.deps);
  writeFileSync(path.join(s.paths.agentDir, "mine"), "x\n");
  s.live.containers = stackContainers(s.home, { project: PROJECT });
  await assert.rejects(rebuildStack(s.deps), /a container of compose project v8layouttest runs/);
  assert.ok(existsSync(path.join(s.paths.agentDir, "mine")));
  s.live.containers = [];
  await assert.rejects(rebuildStack({ ...s.deps, processes: () => [{ pid: 12, kind: "egress-proxy" }] }), /egress-proxy \(pid 12\) still runs/);
  assert.ok(existsSync(path.join(s.paths.agentDir, "mine")));
});

test("a link in the checkout stops the rebuild before anything moves", async (t) => {
  const s = setup(t);
  await rebuildStack(s.deps);
  writeFileSync(path.join(s.paths.agentDir, "mine"), "x\n");
  symlinkSync("/etc/hostname", path.join(s.source, "link"));
  await assert.rejects(rebuildStack(s.deps), /is not a regular file or folder/);
  assert.ok(existsSync(path.join(s.paths.agentDir, "mine")));
});

test("up stops the stack, rebuilds the copy and only then runs `agentengine dev up` there, with the env watcher off", async (t) => {
  const s = setup(t);
  s.live.containers = stackContainers(s.home, { project: PROJECT });
  await upStack({ ...s.deps, replace: true, env: { HOME: s.home, PATH: "/usr/bin" } });
  const stop = s.calls.findIndex((c) => c.line.startsWith("docker stop "));
  const up = s.calls.findIndex((c) => c.line === "agentengine dev up");
  assert.ok(stop >= 0 && up > stop);
  assert.strictEqual(s.calls[up].copied, true);
  assert.strictEqual(s.calls[up].options.cwd, s.paths.agentDir);
  assert.deepStrictEqual([s.calls[up].options.env.AGENTENGINE_DEV_WATCH, s.calls[up].options.env.COMPOSE_PROJECT_NAME, s.calls[up].options.env.AGENTENGINE_NO_UPDATE_CHECK, s.calls[up].options.env.AGENTENGINE_TELEMETRY_ENABLED], ["0", PROJECT, "1", "false"]);
  assert.deepStrictEqual(s.calls.filter((c) => c.line.startsWith("agentengine")).map((c) => c.line), ["agentengine dev up"]);
});

test("the start keeps the agent sign-in it gave the stack, which a later change of the checkout's file does not alter", async (t) => {
  const s = setup(t);
  writeFileSync(path.join(s.source, ".env"), "ATLAS_MCP_CLIENT_ID=started-with\n");
  await upStack({ ...s.deps, replace: true, env: { HOME: s.home, ATLAS_MCP_WRITE_CLIENT_SECRET: "w" } });
  writeFileSync(path.join(s.source, ".env"), "ATLAS_MCP_CLIENT_ID=rotated\n");
  assert.strictEqual(launchedAgentId(s.paths), "started-with");
  assert.strictEqual(s.calls.find((c) => c.line === "agentengine dev up").options.env.ATLAS_MCP_WRITE_CLIENT_SECRET, undefined);
});

test("after the start the owner is told not to follow the CLI's own next steps, and that clean deletes data", async (t) => {
  const s = setup(t);
  const said = [];
  await upStack({ ...s.deps, replace: true, env: {}, log: (line) => said.push(line) });
  assert.match(said.at(-1), /do not follow the next steps `agentengine dev up` printed.*`agentengine dev restart`, `dev stop` or `dev clean`.*`dev clean` deletes the stack's data.*`pnpm run local:stack:stop`, then `pnpm run local:stack`/);
});

test("a second start where the stack already runs finds that out first, and changes no container and no file", async (t) => {
  const s = setup(t);
  s.live.containers = stackContainers(s.home, { project: PROJECT });
  await assert.rejects(upStack({ ...s.deps, env: {} }), /already runs, so nothing was changed.*pnpm run local:stack:stop/s);
  assert.ok(s.calls.every((c) => /^docker (ps|inspect)/.test(c.line)), s.calls.map((c) => c.line).join("\n"));
  assert.ok(!existsSync(s.paths.agentDir), "the copy was made under the running stack");
});

test("stop never touches containers of the project that were started from somewhere else", async (t) => {
  const s = setup(t);
  s.live.containers = stackContainers("/somewhere/else", { project: PROJECT });
  await assert.rejects(upStack({ ...s.deps, replace: true, env: {} }), /were not started from the stack copy/);
  assert.deepStrictEqual(s.calls.filter((c) => /^(docker stop|agentengine)/.test(c.line)), []);
});

test("stop leaves no egress-proxy process for the stack copy", { skip: process.platform === "linux" ? false : "reads /proc", timeout: 30000 }, async (t) => {
  const s = setup(t);
  const start = (policy, cwd = s.tmp.dir) => spawn(process.execPath, ["-e", "setTimeout(()=>{},60000)", "--", "dev", "egress-proxy", "--policy", policy], { argv0: "/x/bin/agentengine", cwd, stdio: "ignore" });
  const ours = start(path.join(s.paths.agentDir, ".agentengine/egress-proxy/policy.json"));
  const other = start("/somewhere/else/agents/" + PROJECT + "/.agentengine/egress-proxy/policy.json");
  t.after(() => [ours, other].forEach((child) => child.kill("SIGKILL")));
  await sleep(500);
  assert.deepStrictEqual(cliProcesses(s.paths).map((p) => [p.pid, p.kind]), [[ours.pid, "egress-proxy"]]);
  const gone = new Promise((resolve) => ours.once("exit", resolve));
  await stopStack({ ...s.deps, processes: undefined });
  await gone;
  assert.deepStrictEqual(cliProcesses(s.paths), []);
  assert.strictEqual(other.exitCode, null);
  assert.strictEqual(other.signalCode, null);
});

// A start whose `dev up` creates the containers as given, with the create events docker would send.
function starting(s, { containers = stackContainers(s.home, { project: PROJECT }), update = async () => "", during = async () => {} } = {}) {
  let created = () => {};
  const events = ({ onCreate }) => ((created = onCreate), { stop: async () => {} });
  const run = async (cmd, args, options) => {
    if (cmd === "docker" && args[0] === "update") return (await s.run(cmd, args, options), update(args));
    if (cmd === "agentengine") {
      await s.run(cmd, args, options);
      s.live.containers = containers;
      for (const c of containers) created(c.id);
      await during(options);
      return "";
    }
    return s.run(cmd, args, options);
  };
  return upStack({ ...s.deps, run, events });
}
const lines = (s) => s.calls.map((call) => call.line);

test("restart policy is removed from containers there already and from each one as it is created", async (t) => {
  const old = { ...stackContainers("/home/user", { project: PROJECT })[2], id: "old1", state: "exited", restart: "on-failure" };
  const s = setup(t, { containers: [old] });
  await starting(s);
  const up = lines(s).indexOf("agentengine dev up");
  assert.ok(lines(s).indexOf("docker update --restart=no old1") < up && lines(s).indexOf("docker update --restart=no old1") >= 0, lines(s).join("\n"));
  for (const c of stackContainers(s.home, { project: PROJECT })) assert.ok(lines(s).includes("docker update --restart=no " + c.id), c.id);
  assert.strictEqual(writesOffReason(s.runnerDir), null);
});

test("the start fails, with writes off, when a container keeps on-failure", async (t) => {
  const s = setup(t);
  const containers = stackContainers(s.home, { project: PROJECT });
  containers[1].restart = "on-failure";
  await assert.rejects(starting(s, { containers }), /has restart policy on-failure/);
  assert.match(writesOffReason(s.runnerDir), /restart policy on-failure/);
  assert.ok(lines(s).some((line) => line.startsWith("docker stop ")), lines(s).join("\n"));
});

test("`dev up` is stopped and writes go off when docker will not update a created container", { timeout: 20000 }, async (t) => {
  const s = setup(t);
  const refuse = async () => {
    throw new Error("cannot update a created container");
  };
  const hang = ({ signal }) => new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
  await assert.rejects(starting(s, { update: refuse, during: hang }), /restart policy .*could not be removed/);
  assert.match(writesOffReason(s.runnerDir), /could not be removed/);
});

test("the cache folder is empty at dev up, and a planted file, link or FIFO is quarantined, not read", { timeout: 20000 }, async (t) => {
  const s = setup(t);
  const oauth = path.join(s.home, ".agentengine/mcp-oauth");
  const cache = path.join(oauth, createHash("sha256").update(s.paths.root).digest("hex"));
  const outside = path.join(s.tmp.dir, "outside");
  writeFileSync(outside, "keep me\n");
  mkdirSync(path.join(cache, "sub"), { recursive: true });
  writeFileSync(path.join(cache, "token.json"), "planted\n");
  writeFileSync(path.join(cache, "sub/more.json"), "planted\n");
  symlinkSync(outside, path.join(cache, "linked.json"));
  assert.strictEqual(spawnSync("mkfifo", [path.join(cache, "pipe.json")]).status, 0);
  let atUp = null;
  const run = async (cmd, args, options) => {
    if (cmd === "agentengine") atUp = { entries: readdirSync(cache), mode: lstatSync(cache).mode & 0o777 };
    return s.run(cmd, args, options);
  };
  // The container writes its token file as root.
  await upStack({ ...s.deps, run, ownedByHost: (stat, file) => !file.endsWith("token.json") });
  assert.deepStrictEqual(atUp, { entries: [], mode: 0o700 });
  assert.strictEqual(readFileSync(outside, "utf8"), "keep me\n");
  const kept = readdirSync(oauth).filter((name) => name.startsWith(".kept-"));
  assert.strictEqual(kept.length, 1);
  assert.deepStrictEqual(readdirSync(path.join(oauth, kept[0])).sort(), ["linked.json", "pipe.json"]);
  const told = s.notices();
  assert.strictEqual(told.length, 1);
  assert.ok(told[0].text.includes("sudo rm -rf -- '" + path.join(oauth, kept[0]) + "'"), told[0].text);
});

test("a token cache of plain files alone leaves nothing behind and no notice", async (t) => {
  const s = setup(t);
  const oauth = path.join(s.home, ".agentengine/mcp-oauth");
  const cache = path.join(oauth, createHash("sha256").update(s.paths.root).digest("hex"));
  mkdirSync(cache, { recursive: true });
  writeFileSync(path.join(cache, "token.json"), "planted\n");
  await upStack({ ...s.deps, ownedByHost: (stat, file) => !file.endsWith("token.json") });
  assert.deepStrictEqual(readdirSync(oauth), [path.basename(cache)]);
  assert.deepStrictEqual(s.notices(), []);
});

test("an old kept copy is not walked again on the next rebuild", async (t) => {
  const s = setup(t);
  await rebuildStack(s.deps);
  symlinkSync("/nonexistent", path.join(s.paths.agentDir, "planted"));
  await rebuildStack(s.deps);
  assert.strictEqual(s.notices().length, 1);
  const kept = readdirSync(path.dirname(s.paths.agentDir)).filter((name) => name.startsWith(".kept-"));
  assert.strictEqual(kept.length, 1);
  const walked = [];
  await rebuildStack({ ...s.deps, ownedByHost: (stat, file) => (walked.push(file), true) });
  assert.deepStrictEqual(walked.filter((file) => file.includes(".kept-")), []);
  assert.deepStrictEqual(s.notices(), []);
});

test("the start lock records the process start time, so a lock whose pid another process now has does not block", async (t) => {
  const s = setup(t);
  const lock = path.join(s.paths.root, "start.lock");
  let held = null;
  const run = async (cmd, args, options) => {
    if (cmd === "agentengine") held = JSON.parse(readFileSync(lock, "utf8"));
    return s.run(cmd, args, options);
  };
  await upStack({ ...s.deps, run });
  assert.deepStrictEqual(held, { pid: process.pid, started: processStart(process.pid) });
  assert.ok(held.started);
  writeFileSync(lock, JSON.stringify({ pid: process.pid, started: "1" }));
  await upStack({ ...s.deps, run });
  writeFileSync(lock, JSON.stringify({ pid: process.pid, started: processStart(process.pid) }));
  await assert.rejects(upStack({ ...s.deps, run }), /another start of the stack is in progress/);
});

// A zombie still answers a signal; where there is no /proc the signal's answer is taken.
const alive = (pid) => {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync("/proc/" + pid + "/stat", "utf8"));
  } catch {
    return true;
  }
};

// A process a stand-in CLI leaves behind: its pid is written down, and it is killed by that pid when the test ends.
function leftBehind(t) {
  const own = tempDir();
  const file = path.join(own.dir, "child.pid");
  const pid = async () => {
    for (let n = 0; n < 200 && !(existsSync(file) && readFileSync(file, "utf8").endsWith("\n")); n++) await sleep(50);
    return Number(readFileSync(file, "utf8"));
  };
  t.after(() => {
    const found = existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
    if (found > 0 && alive(found)) process.kill(found, "SIGKILL");
    own.remove();
  });
  const start = (ignore = "") => "(" + ignore + "exec sleep 60 >/dev/null 2>&1) & echo $! > '" + file + "'";
  const gone = async () => {
    const found = await pid();
    for (let n = 0; n < 60 && alive(found); n++) await sleep(50);
    return !alive(found);
  };
  return { file, pid, start, gone };
}

// The start as the stack unit runs it, with its own process handling: only `docker` and the CLI on PATH are stand-ins.
function ownMachine(t, { dev, docker = "" }) {
  const s = setup(t);
  const bin = path.join(s.tmp.dir, "bin");
  mkdirSync(bin);
  const left = leftBehind(t);
  const script = (name, text) => writeFileSync(path.join(bin, name), "#!/bin/sh\n" + text + "\n", { mode: 0o755 });
  script("docker", (typeof docker === "function" ? docker(left) : docker) + "\nexit 0");
  script("agentengine", dev(left));
  const before = process.env.PATH;
  process.env.PATH = bin + ":/usr/bin:/bin";
  t.after(() => (process.env.PATH = before));
  return { left, up: () => upStack({ paths: s.paths, runnerDir: s.runnerDir, processes: () => [], env: { ...process.env } }) };
}

test("a dev up that is refused takes every process it started with it", { timeout: 30000 }, async (t) => {
  // The container appears, and the update of it is refused, only once dev up has its process: else there is none to take.
  const docker = (left) => 'case "$1" in\n  events) while [ ! -s \'' + left.file + '\' ]; do /bin/sleep 0.05; done; echo c9; exec /bin/sleep 20 ;;\n  update) exit 1 ;;\nesac';
  // A loaded machine: dev up is slow to start its process.
  const m = ownMachine(t, { docker, dev: (left) => "/bin/sleep 1\n" + left.start() + "\nwait" });
  await assert.rejects(m.up(), /could not be removed/);
  assert.ok(await m.left.gone(), "a process dev up started is still running");
});

test("a dev up that fails takes every process it started with it", { timeout: 30000 }, async (t) => {
  const m = ownMachine(t, { dev: (left) => left.start() + "\nexit 3" });
  await assert.rejects(m.up(), /agentengine dev up failed \(exit 3\)/);
  assert.ok(await m.left.gone(), "a process dev up started is still running");
});

test("a start that is told to stop takes everything its command started with it", { timeout: 30000 }, async (t) => {
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    const tmp = tempDir();
    t.after(() => tmp.remove());
    const left = leftBehind(t);
    const program = "const { runShown } = await import(" + JSON.stringify(new URL("./stackCopy.mjs", import.meta.url).href) + "); await runShown('/bin/sh', ['-c', " + JSON.stringify(left.start() + "; wait") + "], { timeout: 60000 });";
    const parent = spawn(process.execPath, ["--input-type=module", "-e", program], { stdio: "ignore" });
    const ended = new Promise((resolve) => parent.on("exit", (code, by) => resolve(by)));
    await left.pid();
    await sleep(100);
    parent.kill(signal);
    assert.strictEqual(await ended, signal, "the start still ends by the signal it was sent");
    assert.ok(await left.gone(), signal + ": a process the command started is still running");
  }
});

test("a command that does not end in time is killed with what it started, even what ignores SIGTERM", { timeout: 30000 }, async (t) => {
  const tmp = tempDir();
  t.after(() => tmp.remove());
  const left = leftBehind(t);
  await assert.rejects(runShown("/bin/sh", ["-c", left.start("trap '' TERM; ") + "; wait"], { timeout: 500, grace: 300 }), /did not end in time/);
  assert.ok(await left.gone(), "a process the command started is still running");
});

test("a command that succeeds leaves what it started running", { timeout: 30000 }, async (t) => {
  const tmp = tempDir();
  t.after(() => tmp.remove());
  const left = leftBehind(t);
  let swept = 0;
  await runShown("/bin/sh", ["-c", left.start()], { timeout: 5000, leftovers: async () => swept++ });
  assert.ok(alive(await left.pid()), "the egress proxy outlives dev up");
  assert.strictEqual(swept, 0);
});

test("a start that is told to stop leaves neither dev up nor its docker events listener behind", { timeout: 30000 }, async (t) => {
  const s = setup(t);
  const bin = path.join(s.tmp.dir, "bin");
  mkdirSync(bin);
  const cli = leftBehind(t);
  const listener = leftBehind(t);
  const script = (name, text) => writeFileSync(path.join(bin, name), "#!/bin/sh\n" + text + "\n", { mode: 0o755 });
  script("docker", 'case "$1" in\n  events) echo $$ > \'' + listener.file + "'; exec /bin/sleep 60 >/dev/null 2>&1 ;;\nesac\nexit 0");
  script("agentengine", cli.start() + "\nwait");
  const from = (file) => JSON.stringify(new URL(file, import.meta.url).href);
  const program = "const { upStack } = await import(" + from("./stackCopy.mjs") + "); const { stackPaths } = await import(" + from("./stack.mjs") + "); const paths = stackPaths(process.env, { checkout: " + JSON.stringify(s.checkout) + " }); await upStack({ paths, runnerDir: " + JSON.stringify(s.runnerDir) + ", processes: () => [] });";
  const parent = spawn(process.execPath, ["--input-type=module", "-e", program], { stdio: "ignore", env: { ...process.env, HOME: s.home, MONGODBOT_STACK_PROJECT: PROJECT, PATH: bin + ":/usr/bin:/bin" } });
  const ended = new Promise((resolve) => parent.on("exit", (code, by) => resolve(by ?? code)));
  await cli.pid();
  await listener.pid();
  await sleep(200);
  parent.kill("SIGTERM");
  assert.strictEqual(await ended, "SIGTERM");
  assert.ok(await cli.gone(), "a process dev up started is still running");
  assert.ok(await listener.gone(), "the docker events listener is still running");
});

// The real CLI starts its egress proxy in a session of its own, outside the process group of `dev up`.
for (const [name, ending, signal] of [["fails", "process.exit(3)", null], ["is told to stop", "setInterval(() => {}, 1000)", "SIGTERM"]]) {
  test("a dev up that " + name + " leaves no egress proxy it started in a session of its own", { skip: process.platform === "linux" ? false : "reads /proc", timeout: 30000 }, async (t) => {
    const s = setup(t);
    const bin = path.join(s.tmp.dir, "bin");
    mkdirSync(bin);
    const proxy = leftBehind(t);
    const policy = path.join(s.paths.agentDir, ".agentengine/egress-proxy/policy.json");
    writeFileSync(path.join(bin, "docker"), "#!/bin/sh\ncase \"$1\" in events) exec /bin/sleep 20 ;; esac\nexit 0\n", { mode: 0o755 });
    writeFileSync(
      path.join(bin, "agentengine"),
      "#!" + process.execPath + "\nconst { spawn } = require('node:child_process');\nconst child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', '--', 'dev', 'egress-proxy', '--policy', " + JSON.stringify(policy) + "], { argv0: '/x/bin/agentengine', detached: true, stdio: 'ignore' });\nchild.unref();\nrequire('node:fs').writeFileSync(" + JSON.stringify(proxy.file) + ", child.pid + '\\n');\nsetTimeout(() => { " + ending + "; }, 500);\n",
      { mode: 0o755 }
    );
    const from = (file) => JSON.stringify(new URL(file, import.meta.url).href);
    const program = "const { upStack } = await import(" + from("./stackCopy.mjs") + "); const { stackPaths } = await import(" + from("./stack.mjs") + "); const paths = stackPaths(process.env, { checkout: " + JSON.stringify(s.checkout) + " }); await upStack({ paths, runnerDir: " + JSON.stringify(s.runnerDir) + " });";
    const parent = spawn(process.execPath, ["--input-type=module", "-e", program], { stdio: "ignore", env: { ...process.env, HOME: s.home, MONGODBOT_STACK_PROJECT: PROJECT, PATH: bin + ":/usr/bin:/bin" } });
    const ended = new Promise((resolve) => parent.on("exit", (code, by) => resolve(by ?? code)));
    await proxy.pid();
    if (signal) {
      await sleep(1000);
      parent.kill(signal);
    }
    assert.strictEqual(await ended, signal ?? 1);
    assert.ok(await proxy.gone(), "the egress proxy is still running");
  });
}

const HOUR = 60 * 60000;
const PACKAGE_VOLUMES_FILE = "package-volumes.json";
const START_GROUP_FILE = "start-group.json";
const PACKAGES = [PROJECT + "_app-node-modules", PROJECT + "_npm-cache"];
const DATA = [PROJECT + "_mongo-data", PROJECT + "_mongo-config"];

// A stack whose volumes are kept: `dev up` makes the containers and any volume that is missing, and docker removes no
// volume a container still mounts.
function volumeStack(s) {
  const world = { volumes: new Set([...PACKAGES, ...DATA]), reachable: true, checks: 0, refuses: false, update: async () => "", at: Date.parse("2026-12-05T10:00:00Z") };
  s.live.containers = stackContainers(s.home, { project: PROJECT });
  const run = async (cmd, args, options) => {
    const done = await s.run(cmd, args, options);
    if (cmd === "docker" && args[0] === "volume" && args[1] === "ls") return [...world.volumes].join("\n");
    if (cmd === "docker" && args[0] === "update") return world.update(args);
    if (cmd === "docker" && args[0] === "rm") s.live.containers = s.live.containers.filter((c) => !args.includes(c.id));
    if (cmd === "docker" && args[0] === "volume" && args[1] === "rm") {
      for (const name of args.slice(2)) {
        if (world.refuses || s.live.containers.some((c) => c.mounts.some((m) => m.Name === name))) throw new Error("Error response from daemon: remove " + name + ": volume is in use");
        world.volumes.delete(name);
      }
    }
    if (cmd === "agentengine") {
      s.live.containers = stackContainers(s.home, { project: PROJECT });
      for (const name of PACKAGES) world.volumes.add(name);
    }
    return done;
  };
  const registry = async () => (world.checks++, world.reachable);
  // The calls of one start that remove something, and whether it reached `dev up`.
  const start = async () => {
    const from = s.calls.length;
    await upStack({ ...s.deps, run, registry, time: () => world.at, replace: true, env: {} });
    const made = s.calls.slice(from).map((c) => c.line);
    return { made, removed: made.filter((line) => /^docker (rm|volume rm) /.test(line)), started: made.includes("agentengine dev up") };
  };
  const renewal = ["docker rm " + PROJECT + "-app-1", "docker volume rm " + PACKAGES.join(" ")];
  return { world, start, renewal };
}

test("an applied update renews the package volumes after the app container is removed and before `dev up`, and never the database's", async (t) => {
  const s = setup(t);
  const v = volumeStack(s);
  const first = await v.start();
  assert.deepStrictEqual(first.removed, v.renewal);
  const at = (line) => first.made.indexOf(line);
  assert.ok(first.made.findIndex((line) => line.startsWith("docker stop ")) < at(v.renewal[0]) && at(v.renewal[1]) < at("agentengine dev up"), first.made.join("\n"));
  v.world.at += HOUR;
  const again = await v.start();
  assert.deepStrictEqual(again.removed, [], "nothing changed within the day");
  assert.strictEqual(v.world.checks, 1);
  writeFileSync(path.join(s.source, "package.json"), '{"dependencies":{"x":"2.0.0"}}\n');
  v.world.at += HOUR;
  assert.deepStrictEqual((await v.start()).removed, v.renewal);
  assert.ok(DATA.every((name) => v.world.volumes.has(name)));
  assert.ok(!s.calls.some((c) => /^docker (rm|volume rm).*(mongo|-v\b|--volumes)/.test(c.line)), s.calls.map((c) => c.line).join("\n"));
});

test("without an update the package volumes are renewed at most daily, and only once the registry was reached", async (t) => {
  const s = setup(t);
  const v = volumeStack(s);
  await v.start();
  v.world.at += 23 * HOUR;
  assert.deepStrictEqual((await v.start()).removed, []);
  assert.strictEqual(v.world.checks, 1);
  v.world.at += 2 * HOUR;
  assert.deepStrictEqual((await v.start()).removed, v.renewal);
  assert.strictEqual(v.world.checks, 2);
});

test("with the registry unreachable the volumes are kept, the start goes on, and the owner is told once a day", async (t) => {
  const s = setup(t);
  const v = volumeStack(s);
  v.world.reachable = false;
  for (const _ of [1, 2]) {
    const kept = await v.start();
    assert.deepStrictEqual(kept.removed, []);
    assert.ok(kept.started);
    v.world.at += HOUR;
  }
  const told = s.notices();
  assert.strictEqual(told.length, 1, JSON.stringify(told));
  assert.match(told[0].text, /^Runner notice: .*package volumes.*npm registry could not be reached/);
  v.world.reachable = true;
  assert.deepStrictEqual((await v.start()).removed, v.renewal, "still due once the registry answers");
});

test("after a refused start the package volumes are renewed at the next one, within the day too", async (t) => {
  const s = setup(t);
  const v = volumeStack(s);
  await v.start();
  v.world.update = async () => {
    throw new Error("no");
  };
  v.world.at += HOUR;
  await assert.rejects(v.start(), /could not be removed/);
  v.world.update = async () => "";
  v.world.reachable = false;
  v.world.at += HOUR;
  assert.deepStrictEqual((await v.start()).removed, [], "never without the registry");
  v.world.reachable = true;
  assert.deepStrictEqual((await v.start()).removed, v.renewal);
  assert.deepStrictEqual((await v.start()).removed, []);
});

test("volumes that cannot be renewed never block the start, and are tried again at the next", async (t) => {
  const s = setup(t);
  const v = volumeStack(s);
  v.world.refuses = true;
  assert.ok((await v.start()).started);
  assert.match(s.notices().map((n) => n.text).join("\n"), /Runner notice: .*could not renew the stack's package volumes/);
  v.world.refuses = false;
  assert.deepStrictEqual((await v.start()).removed, v.renewal);
  writeFileSync(path.join(s.runnerDir, PACKAGE_VOLUMES_FILE), "{ not json");
  assert.ok((await v.start()).started, "a record that cannot be read blocks nothing");
});

test("a start with the machine's own docker looks for package volumes to renew", { timeout: 30000 }, async (t) => {
  const seen = tempDir();
  t.after(() => seen.remove());
  const log = path.join(seen.dir, "docker.log");
  const m = ownMachine(t, { docker: "echo \"$@\" >> '" + log + "'", dev: () => "exit 0" });
  await m.up();
  assert.match(readFileSync(log, "utf8"), /^volume ls --filter name=v8layouttest_ /m);
});

test("the registry counts as reachable only when its ping answers", async () => {
  const { registryReachable } = await import("./stackCopy.mjs");
  const asked = [];
  const answering = (answer) => async (url) => (asked.push(String(url)), answer());
  assert.strictEqual(await registryReachable({ fetch: answering(() => new Response("{}", { status: 200 })) }), true);
  assert.strictEqual(await registryReachable({ fetch: answering(() => new Response("no", { status: 503 })) }), false);
  assert.strictEqual(await registryReachable({ fetch: answering(() => Promise.reject(new TypeError("fetch failed"))) }), false);
  assert.strictEqual(asked[0], "https://registry.npmjs.org/-/ping");
});

const boot = () => {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return null;
  }
};
const record = (s, group) => {
  mkdirSync(s.runnerDir, { recursive: true });
  writeFileSync(path.join(s.runnerDir, START_GROUP_FILE), JSON.stringify(group));
};
const recorded = (s) => existsSync(path.join(s.runnerDir, START_GROUP_FILE));

test("a start that is killed outright leaves its process group, and the next start stops it", { timeout: 60000 }, async (t) => {
  const s = setup(t);
  const bin = path.join(s.tmp.dir, "bin");
  mkdirSync(bin);
  const leader = leftBehind(t);
  const below = leftBehind(t);
  const script = (name, text) => writeFileSync(path.join(bin, name), "#!/bin/sh\n" + text + "\n", { mode: 0o755 });
  script("docker", 'case "$1" in events) exec /bin/sleep 20 ;; esac\nexit 0');
  script("agentengine", "echo $$ > '" + leader.file + "'\n" + below.start() + "\nwait");
  const from = (file) => JSON.stringify(new URL(file, import.meta.url).href);
  const program = "const { upStack } = await import(" + from("./stackCopy.mjs") + "); const { stackPaths } = await import(" + from("./stack.mjs") + "); const paths = stackPaths(process.env, { checkout: " + JSON.stringify(s.checkout) + " }); await upStack({ paths, runnerDir: " + JSON.stringify(s.runnerDir) + ", processes: () => [] });";
  const parent = spawn(process.execPath, ["--input-type=module", "-e", program], { stdio: "ignore", env: { ...process.env, HOME: s.home, MONGODBOT_STACK_PROJECT: PROJECT, PATH: bin + ":/usr/bin:/bin" } });
  const ended = new Promise((resolve) => parent.on("exit", (code, by) => resolve(by ?? code)));
  await leader.pid();
  await below.pid();
  await sleep(300);
  parent.kill("SIGKILL");
  assert.strictEqual(await ended, "SIGKILL");
  assert.ok(alive(await leader.pid()) && alive(await below.pid()), "the kill leaves the group");
  assert.ok(recorded(s), "the group is on record");
  const said = [];
  await upStack({ ...s.deps, env: {}, log: (line) => said.push(line) });
  assert.ok((await leader.gone()) && (await below.gone()), "the group of the killed start still runs");
  assert.ok(!recorded(s));
  assert.match(said.join("\n"), /stopped the process group .* left by a start that was killed/);
});

test("a recorded process group is stopped only when its leader is provably the one recorded", { skip: process.platform === "linux" ? false : "reads /proc", timeout: 60000 }, async (t) => {
  const s = setup(t);
  const start = ({ detached = true, argv0 = "/x/bin/agentengine", args = ["dev", "up"] } = {}) => {
    const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},60000)", "--", ...args], { argv0, detached, stdio: "ignore" });
    t.after(() => child.kill("SIGKILL"));
    return child;
  };
  const group = (child, over = {}) => ({ pid: child.pid, started: processStart(child.pid), boot: boot(), command: "agentengine", args: ["dev", "up"], ...over });
  const cases = { "another start time": [start(), { started: "1" }], "another boot": [start(), { boot: "0" }], "another program": [start({ argv0: "/usr/bin/other" }), {}], "another command": [start({ args: ["dev", "status"] }), {}], "no leader of its group": [start({ detached: false }), {}] };
  await sleep(500);
  for (const [what, [child, over]] of Object.entries(cases)) {
    record(s, group(child, over));
    await upStack({ ...s.deps, env: {} });
    await sleep(200);
    assert.ok(alive(child.pid), what + ": it was stopped");
    assert.ok(!recorded(s), what);
  }
  assert.deepStrictEqual(s.notices(), []);
  const ours = start();
  await sleep(500);
  record(s, group(ours));
  const gone = new Promise((resolve) => ours.once("exit", resolve));
  await upStack({ ...s.deps, env: {} });
  await gone;
});

test("a group whose leader is gone cannot be proven, so it is left running and the owner is told once", { skip: process.platform === "linux" ? false : "reads /proc", timeout: 30000 }, async (t) => {
  const s = setup(t);
  const member = leftBehind(t);
  const leader = spawn("/bin/sh", ["-c", member.start()], { detached: true, stdio: "ignore" });
  const ended = new Promise((resolve) => leader.once("exit", resolve));
  const pid = await member.pid();
  await ended;
  record(s, { pid: leader.pid, started: "1", boot: boot(), command: "agentengine", args: ["dev", "up"] });
  await upStack({ ...s.deps, env: {} });
  await upStack({ ...s.deps, env: {} });
  assert.ok(alive(pid), "a process that could not be proven was stopped");
  const told = s.notices();
  assert.strictEqual(told.length, 1, JSON.stringify(told));
  assert.match(told[0].text, new RegExp("^Runner notice: .*process group " + leader.pid + ".*did not stop"));
});

// The failed start this guards: `dev up` printed "local app failed before becoming ready: Exited (1)" and the next start
// made the container again, so its own log was gone. docker is a stand-in here: a real docker is out of reach of the tests.
const APP_LOG = [
  "booting",
  "ANTHROPIC_API_KEY=sk-ant-" + "api03-abcdefghijklmnopqrstuvwx",
  "connecting to mongodb://agent:hunter2@mongodb:27017/db",
  '{"client_secret":"s3cr3t-value","level":"error"}',
  "Authorization: Bearer abc.def.ghi-123456",
  "\u001b[31mred\u001b[0m \u202eevil",
  "Error: Cannot find module './tool'",
].join("\n");

function failedApp(s, { exitCode = 1, oomKilled = false } = {}) {
  const containers = stackContainers(s.home, { project: PROJECT });
  containers[0] = { ...containers[0], state: "exited", health: "", exitCode, oomKilled };
  s.live.containers = containers;
  s.live.logs = { [containers[0].name.slice(1)]: APP_LOG };
  return containers;
}

test("a start whose app container exits keeps the tail of its log, masked, and the error says where", async (t) => {
  const s = setup(t);
  const run = async (cmd, args, options) => {
    if (cmd === "agentengine") {
      await s.run(cmd, args, options);
      failedApp(s);
      throw new Error("agentengine dev up failed (exit 1)");
    }
    return s.run(cmd, args, options);
  };
  const file = path.join(s.runnerDir, START_LOG);
  await assert.rejects(upStack({ ...s.deps, run, replace: true, env: {} }), (error) => {
    assert.match(error.message, /agentengine dev up failed \(exit 1\)/);
    assert.ok(error.message.includes(file), error.message);
    return true;
  });
  const kept = readFileSync(file, "utf8");
  assert.match(kept, /Cannot find module '\.\/tool'/);
  assert.match(kept, /booting/);
  for (const secret of ["sk-ant-api03", "hunter2", "s3cr3t-value", "abc.def.ghi"]) assert.ok(!kept.includes(secret), secret);
  assert.doesNotMatch(kept, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e]/);
  assert.strictEqual(statSync(file).mode & 0o777, 0o600);
  assert.ok(lines(s).includes("docker logs --tail 200 " + stackContainers(s.home, { project: PROJECT })[0].name.slice(1)), lines(s).join("\n"));
});

test("the retry that finds the failed app container saves its log before the copy is rebuilt and dev up makes the container again", async (t) => {
  const s = setup(t);
  failedApp(s);
  await upStack({ ...s.deps, replace: true, env: {} });
  const at = (prefix) => lines(s).findIndex((line) => line.startsWith(prefix));
  assert.ok(at("docker logs ") >= 0 && at("docker logs ") < at("agentengine dev up"), lines(s).join("\n"));
  assert.ok(s.calls[at("docker logs ")].copied === false, "taken before the copy was made again");
  assert.match(readFileSync(path.join(s.runnerDir, START_LOG), "utf8"), /Cannot find module/);
});

test("containers a clean stop left, or a stack that is well, keep nothing and leave an earlier log alone", async (t) => {
  const s = setup(t);
  mkdirSync(s.runnerDir, { recursive: true });
  const file = path.join(s.runnerDir, START_LOG);
  writeFileSync(file, "the earlier failure\n");
  for (const exitCode of [0, 137, 143]) {
    failedApp(s, { exitCode });
    await upStack({ ...s.deps, replace: true, env: {} });
  }
  s.live.containers = stackContainers(s.home, { project: PROJECT });
  await upStack({ ...s.deps, replace: true, env: {} });
  assert.deepStrictEqual(lines(s).filter((line) => line.startsWith("docker logs ")), []);
  assert.strictEqual(readFileSync(file, "utf8"), "the earlier failure\n");
});

// docker stop on the Atlas local image's database ends it with a code of its own (2); the code is a parameter here
// because the rule must not depend on it.
function databaseEnds(s, code, extra = {}) {
  return async (cmd, args, options) => {
    const result = await s.run(cmd, args, options);
    if (cmd === "docker" && args[0] === "stop") for (const c of s.live.containers) if (args.includes(c.name.slice(1))) Object.assign(c, { exitCode: c.service === "mongodb" ? code : 143, ...(c.service === "mongodb" ? extra : {}) });
    return result;
  };
}

test("an ordinary restart keeps no log, whatever code the database ended with at the stop the runner issued", async (t) => {
  for (const code of [2, 1, 3, 139]) {
    const s = setup(t);
    s.live.containers = stackContainers(s.home, { project: PROJECT });
    await stopStack({ ...s.deps, run: databaseEnds(s, code) });
    assert.deepStrictEqual(s.live.containers.map((c) => c.state), ["exited", "exited", "exited"]);
    assert.deepStrictEqual(JSON.parse(readFileSync(path.join(s.runnerDir, STOPS_FILE), "utf8")).ids, s.live.containers.map((c) => c.id), "the stop is recorded before it is issued");
    await upStack({ ...s.deps, replace: true, env: {} });
    assert.deepStrictEqual(lines(s).filter((line) => line.startsWith("docker logs ")), [], "exit " + code);
    assert.ok(!existsSync(path.join(s.runnerDir, START_LOG)), "exit " + code);
  }
});

const NEW_RUN = "2026-12-06T11:00:00.000000000Z";

// docker compose up starts a container whose configuration did not change again, under the same id and with a new StartedAt
// (Docker Engine API 1.57, ContainerState: "The time when this container was last started."), and the database that cannot
// write its data folder ends at once with a code of its own.
function composeStartsDatabase(s, code, { fails = true } = {}) {
  return async (cmd, args, options) => {
    if (cmd === "agentengine") {
      await s.run(cmd, args, options);
      const database = s.live.containers.find((c) => c.service === "mongodb");
      Object.assign(database, { startedAt: NEW_RUN, ...(fails ? { state: "exited", health: "", exitCode: code } : { state: "running", health: "healthy" }) });
      if (fails) throw new Error("agentengine dev up failed (exit 1): local mongodb failed before becoming ready");
    }
    return s.run(cmd, args, options);
  };
}

test("a container the runner stopped and compose started again under the same id keeps the log of a start that fails, with exit 2 and with exit 1", async (t) => {
  for (const code of [2, 1]) {
    const s = setup(t);
    s.live.containers = stackContainers(s.home, { project: PROJECT });
    const database = s.live.containers[1];
    s.live.logs = { [database.name.slice(1)]: "error writing key file: permission denied\n" };
    await stopStack({ ...s.deps, run: databaseEnds(s, code) });
    const id = database.id;
    await assert.rejects(upStack({ ...s.deps, run: composeStartsDatabase(s, code), replace: true, env: {} }), /failed/);
    assert.strictEqual(database.id, id);
    assert.match(readFileSync(path.join(s.runnerDir, START_LOG), "utf8"), /mongodb\): exited, exit \d[^]*error writing key file: permission denied/, "the failed start, exit " + code);
  }
});

test("the retry that finds a database that compose started again after our stop, and that ended on its own, keeps its log, with exit 2 and with exit 1", async (t) => {
  for (const code of [2, 1]) {
    const s = setup(t);
    s.live.containers = stackContainers(s.home, { project: PROJECT });
    const database = s.live.containers[1];
    s.live.logs = { [database.name.slice(1)]: "error writing key file: permission denied\n" };
    await stopStack({ ...s.deps, run: databaseEnds(s, code) });
    Object.assign(database, { startedAt: NEW_RUN, state: "exited", health: "", exitCode: code });
    await upStack({ ...s.deps, replace: true, env: {} });
    assert.match(readFileSync(path.join(s.runnerDir, START_LOG), "utf8"), /mongodb\): exited, exit \d[^]*error writing key file/, "exit " + code);
  }
});

test("an ordinary restart keeps no log when compose starts the same container again and the runner stops that run too", async (t) => {
  const s = setup(t);
  s.live.containers = stackContainers(s.home, { project: PROJECT });
  const database = s.live.containers[1];
  await stopStack({ ...s.deps, run: databaseEnds(s, 2) });
  await upStack({ ...s.deps, run: composeStartsDatabase(s, 2, { fails: false }), replace: true, env: {} });
  assert.strictEqual(database.startedAt, NEW_RUN);
  await stopStack({ ...s.deps, run: databaseEnds(s, 2) });
  assert.strictEqual(JSON.parse(readFileSync(path.join(s.runnerDir, STOPS_FILE), "utf8")).started[database.id], NEW_RUN, "the new run is recorded under its own time");
  await upStack({ ...s.deps, replace: true, env: {} });
  assert.deepStrictEqual(lines(s).filter((line) => line.startsWith("docker logs ")), []);
  assert.ok(!existsSync(path.join(s.runnerDir, START_LOG)));
});

test("a stop whose docker call failed leaves the containers that still run out of the record, and one of them that ends on its own keeps its log", async (t) => {
  const s = setup(t);
  s.live.containers = stackContainers(s.home, { project: PROJECT });
  const [app, database] = s.live.containers;
  s.live.logs = { [database.name.slice(1)]: "error writing key file: permission denied\n" };
  const run = async (cmd, args, options) => {
    if (cmd === "docker" && args[0] === "stop") {
      app.state = "exited";
      app.exitCode = 143;
      throw new Error("docker stop timed out");
    }
    return s.run(cmd, args, options);
  };
  await assert.rejects(stopStack({ ...s.deps, run }), /timed out/);
  const held = JSON.parse(readFileSync(path.join(s.runnerDir, STOPS_FILE), "utf8"));
  assert.deepStrictEqual(held.ids, [app.id], "only the container that did stop stays recorded");
  Object.assign(database, { state: "exited", health: "", exitCode: 2 });
  await upStack({ ...s.deps, replace: true, env: {} });
  assert.match(readFileSync(path.join(s.runnerDir, START_LOG), "utf8"), /mongodb\): exited, exit 2[^]*error writing key file/);
});

test("a database that ended with exit 2 within seconds of its start, that the runner did not stop, keeps its log", async (t) => {
  const s = setup(t);
  s.live.containers = stackContainers(s.home, { project: PROJECT });
  s.live.containers[1] = { ...s.live.containers[1], state: "exited", health: "", exitCode: 2 };
  s.live.logs = { [s.live.containers[1].name.slice(1)]: "error writing key file: permission denied\n" };
  await upStack({ ...s.deps, replace: true, env: {} });
  const kept = readFileSync(path.join(s.runnerDir, START_LOG), "utf8");
  assert.match(kept, /mongodb\): exited, exit 2/);
  assert.match(kept, /error writing key file: permission denied/);
});

test("a stop the runner issued does not hide a database that was already unhealthy, or one that the kernel killed", async (t) => {
  const unhealthy = setup(t);
  unhealthy.live.containers = stackContainers(unhealthy.home, { project: PROJECT });
  unhealthy.live.containers[1].health = "unhealthy";
  unhealthy.live.logs = { [unhealthy.live.containers[1].name.slice(1)]: "stuck\n" };
  await stopStack({ ...unhealthy.deps, run: databaseEnds(unhealthy, 2) });
  assert.ok(!JSON.parse(readFileSync(path.join(unhealthy.runnerDir, STOPS_FILE), "utf8")).ids.includes(unhealthy.live.containers[1].id), "an unhealthy container is not recorded as stopped by us");
  await upStack({ ...unhealthy.deps, replace: true, env: {} });
  assert.match(readFileSync(path.join(unhealthy.runnerDir, START_LOG), "utf8"), /mongodb\): exited, exit 2[^]*stuck/);
  const killed = setup(t);
  killed.live.containers = stackContainers(killed.home, { project: PROJECT });
  killed.live.logs = { [killed.live.containers[1].name.slice(1)]: "killed\n" };
  await stopStack({ ...killed.deps, run: databaseEnds(killed, 137, { oomKilled: true }) });
  await upStack({ ...killed.deps, replace: true, env: {} });
  assert.match(readFileSync(path.join(killed.runnerDir, START_LOG), "utf8"), /killed for lack of memory[^]*killed/);
});

test("an out-of-memory kill, and a container that stays unhealthy, are kept as failures even with exit 137", async (t) => {
  for (const make of [(s) => failedApp(s, { exitCode: 137, oomKilled: true }), (s) => ((s.live.containers = stackContainers(s.home, { project: PROJECT })), (s.live.containers[0].health = "unhealthy"), (s.live.logs = { [s.live.containers[0].name.slice(1)]: APP_LOG }))]) {
    const s = setup(t);
    make(s);
    await upStack({ ...s.deps, replace: true, env: {} });
    assert.match(readFileSync(path.join(s.runnerDir, START_LOG), "utf8"), /Cannot find module/);
  }
});

test("a log that cannot be read does not change what the start does or says", async (t) => {
  const s = setup(t);
  failedApp(s);
  const run = async (cmd, args, options) => {
    if (cmd === "docker" && args[0] === "logs") throw new Error("No such container");
    return s.run(cmd, args, options);
  };
  await upStack({ ...s.deps, run, replace: true, env: {} });
  assert.match(readFileSync(path.join(s.runnerDir, START_LOG), "utf8"), /No such container/);
});

test("the log mask hides passwords in addresses, secret-named values, bearer tokens and token shapes, and leaves other lines as written", () => {
  assert.strictEqual(maskLog("listening on 0.0.0.0:3000\nretrying in 5 s"), "listening on 0.0.0.0:3000\nretrying in 5 s");
  const masked = maskLog("mongodb://u:hunter2@h:27017\nTELEGRAM_BOT_TOKEN=123456:ABC-def\npassword: 'p w'\nBearer eyJhbGciOiJIUzI1NiJ9." + "eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r\nghp_abcdefghijklmnopqrstuvwxyz0123456789\nkey sk-proj-abcdefghijklmnopqrstu done");
  for (const secret of ["hunter2", "123456:ABC-def", "p w", "eyJhbGci", "ghp_abcdef", "sk-proj-abcdef"]) assert.ok(!masked.includes(secret), secret + " in " + masked);
  assert.match(masked, /mongodb:\/\/u:\*\*\*@h:27017/);
  assert.match(masked, /key \*\*\* done/);
});

test("the cloud image's lock file stays out of the stack copy: it links a workspace package the container does not hold", async (t) => {
  const s = setup(t);
  writeFileSync(path.join(s.source, "package-lock.json"), "{}\n");
  await rebuildStack(s.deps);
  assert.ok(existsSync(path.join(s.paths.agentDir, "agent.yaml")));
  assert.ok(!existsSync(path.join(s.paths.agentDir, "package-lock.json")));
});
