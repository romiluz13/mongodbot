// The one way the local stack is started and stopped (docs/adr/0002):
//
//   node packages/mongodbot-local/src/stackCopy.mjs up [--replace] | stop
//
// Its containers mount a copy of the agent folder, which a taken-over agent can fill with anything. So the copy is never
// repaired in place: with no container running it is set aside and made again from the checkout.

import { createHash } from "node:crypto";
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { agentIdOf, LAUNCHED_FILE } from "./refusal.mjs";
import { localDir } from "./runnerDir.mjs";
import { bootId, cliEnv, isWithin, listContainers, mcpCacheDir, mountPointsProblem, mountProblem, processGroup, processStart, runCommand, stackPaths, START_LOCK, startedFromCopy, startHolder } from "./stack.mjs";
import { forgetStops, keepFailedStartLog, recordStops } from "./stackLog.mjs";
import { postNotice, turnWritesOff } from "./writesOff.mjs";

const ROOT_FILES = ["agent.yaml", "project-config.yaml"];
const SETTINGS_FILE = ".env";
// Generated, installed or secret: none of it comes from the checkout into a folder a container mounts. The settings file
// is copied apart, by its name. package-lock.json is the cloud image's: it links a workspace package that is not copied,
// and the local container's `npm install` stops on a link with no target.
const LEFT_BEHIND = (name) => ["node_modules", ".agentengine", ".devcontainer", ".local-run", ".langgraph_api", ".mcp-credentials.json", "secrets.env", "package-lock.json"].includes(name) || name.startsWith(".env") || name.endsWith(".out");
const QUARANTINE = ".quarantine-";
// A quarantine that could not be cleared is renamed, so no later start walks what a container put in it.
const KEPT = ".kept-";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The watcher is a host process that rereads the copy's files while containers run, so it stays off.
export const upEnv = (env, paths) => ({ ...cliEnv(env), AGENTENGINE_DEV_WATCH: "0", COMPOSE_PROJECT_NAME: paths.project });

function listProcesses() {
  if (!existsSync("/proc/self/cmdline")) {
    return execFileSync("ps", ["-ww", "-axo", "pid=,uid=,command="], { encoding: "utf8" })
      .split("\n")
      .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
      .filter(Boolean)
      .map(([, pid, uid, command]) => ({ pid: Number(pid), uid: Number(uid), args: command.split(" "), cwd: () => null }));
  }
  const found = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const dir = "/proc/" + entry;
    try {
      found.push({
        pid: Number(entry),
        uid: statSync(dir).uid,
        args: readFileSync(dir + "/cmdline", "utf8").split("\0"),
        cwd: () => {
          try {
            return readlinkSync(dir + "/cwd");
          } catch {
            return null;
          }
        },
      });
    } catch {}
  }
  return found;
}

const names = (paths, value) => value === paths.agentDir || value.startsWith(paths.agentDir + path.sep);

// The CLI's own host processes for this copy: the egress proxy, whose command line names the copy's files, and an env
// watcher someone started without the variable above, whose command line names nothing, so its working folder does. Their
// pid files lie in the copy and are not believed.
export function cliProcesses(paths) {
  const found = [];
  for (const { pid, uid, args, cwd } of listProcesses()) {
    if (uid !== process.getuid() || path.basename(args[0] ?? "") !== "agentengine") continue;
    const at = args.indexOf("dev");
    const kind = at > 0 ? args[at + 1] : undefined;
    if (kind === "egress-proxy" && args.some((value) => names(paths, value))) found.push({ pid, kind });
    else if (kind === "watch") {
      const folder = cwd();
      if (folder && folder.startsWith(path.join(paths.root, "agents") + path.sep)) found.push({ pid, kind });
    }
  }
  return found;
}

async function endProcesses(paths, processes) {
  const still = (target) => processes(paths).some((found) => found.pid === target.pid && found.kind === target.kind);
  for (const target of processes(paths)) {
    for (const signal of ["SIGTERM", "SIGKILL"]) {
      if (!still(target)) break;
      try {
        process.kill(target.pid, signal);
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
      for (let waited = 0; waited < 10000 && still(target); waited += 200) await sleep(200);
    }
    if (still(target)) throw new Error("the agentengine dev " + target.kind + " (pid " + target.pid + ") did not stop");
  }
}

// A docker stop that failed may have stopped some of the containers: what has not ended is taken out of the record again.
async function forgetRunning({ paths, runnerDir, run, recorded }) {
  let still = recorded;
  try {
    const notStopped = new Set((await listContainers({ project: paths.project, run })).filter((c) => c.state !== "exited").map((c) => c.id));
    still = recorded.filter((c) => notStopped.has(c.id));
  } catch {}
  forgetStops(runnerDir, still);
}

// Containers of this project that something else started are not this install's to stop: a second copy under the same
// folder name, or `agentengine dev up` run by hand in the checkout.
// With runnerDir, the stop is recorded first (stackLog.mjs recordStops), with the StartedAt of each container, so that a later
// start tells what this stop ended from a container that failed on its own, and a run that compose started again under the same
// id from the run that was stopped. A container that was already unhealthy, or restarting, is left out of the record: its log
// is wanted. When docker stop fails, what still runs is taken out of the record again.
export async function stopStack({ paths, runnerDir, run = runCommand, processes = cliProcesses, foreignToo = false }) {
  const containers = await listContainers({ project: paths.project, run });
  const foreign = foreignToo ? [] : containers.filter((c) => c.state !== "exited" && c.state !== "created" && !startedFromCopy(c, paths));
  if (foreign.length > 0) {
    throw new Error("containers of compose project " + paths.project + " were not started from the stack copy " + paths.agentDir + " (they run from " + foreign[0].workingDir + "), so nothing was stopped. If they are yours, stop them yourself: docker stop " + foreign.map((c) => c.name).join(" "));
  }
  const running = containers.filter((c) => c.state !== "exited" && c.state !== "created");
  const ours = running.map((c) => c.name);
  const recorded = runnerDir ? running.filter((c) => c.state === "running" && c.health !== "unhealthy" && !c.oomKilled) : [];
  if (recorded.length > 0) recordStops(runnerDir, recorded);
  if (ours.length > 0) {
    try {
      await run("docker", ["stop", ...ours], { timeout: 180000 });
    } catch (error) {
      if (recorded.length > 0) await forgetRunning({ paths, runnerDir, run, recorded });
      throw error;
    }
  }
  await endProcesses(paths, processes);
  return ours;
}

const hostOwns = (uid) => (stat) => stat.uid === uid;
const at = (dir, name) => Buffer.concat([dir, Buffer.from(path.sep), name]);

// Every entry of a set-aside copy, seen with lstat alone, deepest last; null when one of them is not a plain file or
// folder of the host user's, or cannot be listed. Names are kept as bytes: the container chose them.
function removable(top, ownedByHost) {
  const entries = [];
  const waiting = [Buffer.from(top)];
  while (waiting.length > 0) {
    const file = waiting.pop();
    let stat;
    try {
      stat = lstatSync(file);
      if (!(stat.isFile() || stat.isDirectory()) || !ownedByHost(stat, file.toString()) || (stat.mode & 0o6000) !== 0) return null;
      if (stat.isDirectory()) {
        if ((stat.mode & 0o700) !== 0o700) chmodSync(file, (stat.mode & 0o777) | 0o700);
        for (const name of readdirSync(file, { encoding: "buffer" })) waiting.push(at(file, name));
      }
    } catch {
      return null;
    }
    entries.push({ file, directory: stat.isDirectory() });
  }
  return entries;
}

function keep({ top, name, runnerDir, log, holds }) {
  const folder = path.dirname(top);
  const kept = path.join(folder, KEPT + name.slice(QUARANTINE.length));
  renameSync(top, kept);
  const text = "Runner notice: MongoDBot " + holds + ", because it holds something it will not delete by itself (a file or folder your account does not own, a link, a special file or a setuid bit). Nothing is started from it. To remove it, run: sudo rm -rf -- '" + kept + "'";
  postNotice(runnerDir, "quarantine:" + path.basename(kept), text);
  log("kept " + kept + "; remove it with: sudo rm -rf -- '" + kept + "'");
}

const quarantined = (folder) => readdirSync(folder).filter((entry) => entry.startsWith(QUARANTINE));

function clearQuarantines({ paths, runnerDir, ownedByHost, log }) {
  const agents = path.dirname(paths.agentDir);
  for (const name of quarantined(agents)) {
    const top = path.join(agents, name);
    const entries = removable(top, ownedByHost);
    try {
      if (!entries) throw new Error("kept");
      for (const { file, directory } of entries.reverse()) (directory ? rmdirSync : unlinkSync)(file);
    } catch {
      keep({ top, name, runnerDir, log, holds: "rebuilt its stack copy and set the old one aside" });
    }
  }
}

// The token cache the container writes, as root: a plain file in a folder of the host user's is unlinked whoever owns
// it, which removes the entry and reads nothing. Everything else stays. True when the folder is gone.
function discardCache(folder, ownedByHost) {
  try {
    const stat = lstatSync(folder);
    if (!stat.isDirectory() || !ownedByHost(stat, folder.toString()) || (stat.mode & 0o6000) !== 0) return false;
    if ((stat.mode & 0o700) !== 0o700) chmodSync(folder, (stat.mode & 0o777) | 0o700);
    let empty = true;
    for (const name of readdirSync(folder, { encoding: "buffer" })) {
      const file = at(Buffer.from(folder), name);
      const found = lstatSync(file);
      if (found.isDirectory()) empty = discardCache(file, ownedByHost) && empty;
      else if (found.isFile() && (found.mode & 0o6000) === 0) unlinkSync(file);
      else empty = false;
    }
    if (empty) rmdirSync(folder);
    return empty;
  } catch {
    return false;
  }
}

// Every start gets an empty MCP token cache: the agent's MCP server signs in with client credentials, so nothing a
// container left there is needed.
function emptyTokenCache({ paths, runnerDir, ownedByHost, stamp, log }) {
  const cache = mcpCacheDir(paths);
  mkdirSync(paths.oauthDir, { recursive: true, mode: 0o700 });
  if (lstatSync(cache, { throwIfNoEntry: false })) renameSync(cache, freeName(paths.oauthDir, QUARANTINE + stamp, "-" + path.basename(cache)));
  mkdirSync(cache, { mode: 0o700 });
  for (const name of quarantined(paths.oauthDir).filter((entry) => entry.endsWith("-" + path.basename(cache)))) {
    const top = path.join(paths.oauthDir, name);
    if (!discardCache(top, ownedByHost)) keep({ top, name, runnerDir, log, holds: "emptied the MCP token cache and set the old one aside" });
  }
}

function freeName(folder, start, end = "") {
  const taken = (name) => [name, name.replace(QUARANTINE, KEPT)].some((one) => lstatSync(path.join(folder, one), { throwIfNoEntry: false }));
  let name = start + end;
  for (let n = 2; taken(name); n++) name = start + "-" + n + end;
  return path.join(folder, name);
}

// The checkout is read first and whole, so a fault in it leaves the present copy where it is.
function planCopy(source) {
  const plan = [];
  const walk = (relative) => {
    for (const name of readdirSync(path.join(source, relative))) {
      if (LEFT_BEHIND(name)) continue;
      const file = path.join(relative, name);
      const stat = lstatSync(path.join(source, file));
      if (stat.isDirectory()) {
        plan.push({ file, directory: true });
        walk(file);
      } else if (stat.isFile()) plan.push({ file });
      else throw new Error(path.join(source, file) + " is not a regular file or folder, so the stack copy is not made from this checkout");
    }
  };
  walk("");
  return plan;
}

const exclusive = (from, to) => copyFileSync(from, to, constants.COPYFILE_EXCL);

// What the container would create in its mount belongs to root, and would keep every later copy from being deleted: the
// volume's mount point, and the build output its start writes.
function prepareForContainer(agentDir) {
  mkdirSync(path.join(agentDir, "node_modules"), { recursive: true });
  const built = path.join(agentDir, "dist/agent_mongodbot");
  mkdirSync(built, { recursive: true });
  for (const [from, to] of [["main.bundle.js", "main.js"], ["main.bundle.js.map", "main.js.map"]]) {
    const bundle = path.join(agentDir, "src/agent_mongodbot", from);
    if (existsSync(bundle) && !existsSync(path.join(built, to))) exclusive(bundle, path.join(built, to));
  }
}

function ownFolder(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid()) throw new Error(dir + " is not a folder of your own");
}

export async function rebuildStack({ paths, runnerDir, run = runCommand, processes = cliProcesses, uid = process.getuid(), ownedByHost = hostOwns(uid), now = new Date(), log = () => {} }) {
  if ((await run("docker", ["ps", "--filter", "label=com.docker.compose.project=" + paths.project, "--format", "{{.ID}}"])).trim() !== "") {
    throw new Error("a container of compose project " + paths.project + " runs, so the stack copy is not rebuilt under it: stop the stack first (pnpm run local:stack:stop)");
  }
  const [left] = processes(paths);
  if (left) throw new Error("the agentengine dev " + left.kind + " (pid " + left.pid + ") still runs for the stack copy: stop the stack first (pnpm run local:stack:stop)");
  if (isWithin(paths.checkout, paths.root) || isWithin(paths.root, paths.checkout)) throw new Error("the stack copy " + paths.root + " and the checkout " + paths.checkout + " must not hold one another");
  if (isWithin(paths.root, runnerDir)) throw new Error("the runner directory " + runnerDir + " must not be inside " + paths.root);
  const plan = planCopy(paths.source);
  const settings = path.join(paths.source, SETTINGS_FILE);
  if (!existsSync(settings) || !statSync(settings).isFile()) throw new Error("there is no " + settings + ": fill it in first (README, step 4)");
  const agents = path.dirname(paths.agentDir);
  ownFolder(paths.root);
  ownFolder(agents);
  const stamp = now.toISOString().replace(/[^0-9TZ]/g, "");
  if (lstatSync(paths.agentDir, { throwIfNoEntry: false })) renameSync(paths.agentDir, freeName(agents, QUARANTINE + stamp));
  mkdirSync(paths.agentDir);
  for (const { file, directory } of plan) {
    if (directory) mkdirSync(path.join(paths.agentDir, file));
    else exclusive(path.join(paths.source, file), path.join(paths.agentDir, file));
  }
  exclusive(settings, path.join(paths.agentDir, SETTINGS_FILE));
  prepareForContainer(paths.agentDir);
  for (const name of ROOT_FILES) {
    rmSync(path.join(paths.root, name), { force: true });
    exclusive(path.join(paths.checkout, name), path.join(paths.root, name));
  }
  clearQuarantines({ paths, runnerDir, ownedByHost, log });
  emptyTokenCache({ paths, runnerDir, ownedByHost, stamp, log });
}

const PACKAGES_FILE = "package-volumes.json";
// Only these two hold what the container installs for itself. The database's volumes are never among them.
const packageVolumes = (paths) => ["app-node-modules", "npm-cache"].map((name) => paths.project + "_" + name);
const RENEW_EVERY_MS = 24 * 60 * 60000;
const REGISTRY_PING = "https://registry.npmjs.org/-/ping";

export async function registryReachable({ fetch = globalThis.fetch } = {}) {
  try {
    return (await fetch(REGISTRY_PING, { redirect: "error", signal: AbortSignal.timeout(10000) })).ok;
  } catch {
    return false;
  }
}

function sourceDigest(paths) {
  const hash = createHash("sha256");
  const copied = planCopy(paths.source).filter((entry) => !entry.directory).map((entry) => path.join(paths.source, entry.file));
  for (const file of [...copied, ...ROOT_FILES.map((name) => path.join(paths.checkout, name))].sort()) hash.update(file + "\0").update(createHash("sha256").update(readFileSync(file)).digest());
  return hash.digest("hex");
}

function packageRecord(runnerDir) {
  try {
    return JSON.parse(readFileSync(path.join(runnerDir, PACKAGES_FILE), "utf8")) ?? {};
  } catch {
    return {};
  }
}

function keepPackageRecord(runnerDir, record) {
  mkdirSync(runnerDir, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(runnerDir, PACKAGES_FILE), JSON.stringify(record) + "\n", { mode: 0o600 });
}

// A taken-over agent can leave code in the package volumes, which outlive a rebuild. The next `dev up` fills them anew,
// from the registry, so they are removed only while it answers: without it the stack could not start at all. Nothing
// here stops a start.
async function renewPackageVolumes({ paths, runnerDir, run, registry, time, log }) {
  const at = time();
  const tell = (what, text) => postNotice(runnerDir, "package_volumes_" + what + ":" + new Date(at).toISOString().slice(0, 10), "Runner notice: " + text);
  try {
    const record = packageRecord(runnerDir);
    const source = sourceDigest(paths);
    const why = record.source !== source ? "an update changed the stack copy" : record.refused ? "the last start was refused" : !(at - record.renewedAt < RENEW_EVERY_MS) ? "a day has passed" : null;
    if (!why) return;
    const wanted = packageVolumes(paths);
    const present = (await run("docker", ["volume", "ls", "--filter", "name=" + paths.project + "_", "--format", "{{.Name}}"])).split("\n").filter((name) => wanted.includes(name));
    if (present.length > 0) {
      if (!(await registry())) {
        log("kept the package volumes, due because " + why + ": the npm registry could not be reached");
        return tell("kept", "MongoDBot started its stack on the package volumes it had, because the npm registry could not be reached to fill new ones (they were due because " + why + "). Whatever is in them stays until a start that reaches the registry.");
      }
      // A volume a container still mounts cannot be removed, a stopped container included.
      const holders = (await listContainers({ project: paths.project, run })).filter((c) => c.mounts?.some((mount) => mount.Type === "volume" && wanted.includes(mount.Name)));
      if (holders.some((c) => RUNNING.includes(c.state) || !startedFromCopy(c, paths))) throw new Error("a container that runs, or is not from the stack copy, mounts them");
      if (holders.length > 0) await run("docker", ["rm", ...holders.map((c) => c.id)], { timeout: 60000 });
      await run("docker", ["volume", "rm", ...present], { timeout: 120000 });
      log("removed the package volumes, because " + why + ": `dev up` fills new ones");
    }
    keepPackageRecord(runnerDir, { renewedAt: at, source });
  } catch (error) {
    log("could not renew the package volumes: " + String(error.message).split("\n")[0]);
    try {
      tell("failed", "MongoDBot could not renew the stack's package volumes, so it started on the ones it had and tries again at the next start. The log of the start says why.");
    } catch {}
  }
}

const GROUP_FILE = "start-group.json";
const DEV_UP = { command: "agentengine", args: ["dev", "up"] };

const groupLives = (pgid) => {
  try {
    return process.kill(-pgid, 0);
  } catch {
    return false;
  }
};

const runsAs = (given, { command, args }) => {
  const at = given.findIndex((value) => path.basename(value) === command);
  return at !== -1 && given.some((_, from) => from > at && args.every((value, n) => given[from + n] === value));
};

// A start that is killed outright leaves the process group of its `dev up`. The group is stopped only while the process
// that led it still does: the same boot, start time, user and command, so a pid used again is never signalled.
async function stopLeftoverGroup({ runnerDir, log }) {
  const file = path.join(runnerDir, GROUP_FILE);
  let left;
  try {
    left = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return;
  }
  const pid = left?.pid;
  if (Number.isInteger(pid) && pid > 1 && pid !== process.pid && left.boot === bootId()) {
    const leader = listProcesses().find((found) => found.pid === pid);
    if (leader && left.started && leader.uid === process.getuid() && processStart(pid) === left.started && processGroup(pid) === pid && runsAs(leader.args, DEV_UP)) {
      for (const signal of ["SIGTERM", "SIGKILL"]) {
        if (!groupLives(pid)) break;
        try {
          process.kill(-pid, signal);
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
        for (let waited = 0; waited < 10000 && groupLives(pid); waited += 200) await sleep(200);
      }
      if (groupLives(pid)) throw new Error("the process group " + pid + " of a start that was killed did not stop");
      log("stopped the process group " + pid + " left by a start that was killed");
    } else if (!leader && groupLives(pid)) {
      postNotice(runnerDir, "leftover_group:" + pid + ":" + left.started, "Runner notice: a start of the stack was killed and left the process group " + pid + " running. MongoDBot did not stop it: the process that led it is gone, so it can no longer be proven to be that start's. Look with `ps -eo pid,pgid,args` and stop what is its, each by its pid.");
    }
  }
  rmSync(file, { force: true });
}

// Two starts at once would rebuild the copy under each other's containers.
async function alone(paths, work) {
  ownFolder(paths.root);
  const lock = path.join(paths.root, START_LOCK);
  for (let attempt = 0; ; attempt++) {
    try {
      writeFileSync(lock, JSON.stringify({ pid: process.pid, started: processStart(process.pid) }), { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const holder = startHolder(paths);
      if (holder !== null || attempt > 0) throw new Error("another start of the stack is in progress (pid " + holder + ", " + lock + ")");
      rmSync(lock, { force: true });
    }
  }
  try {
    return await work();
  } finally {
    rmSync(lock, { force: true });
  }
}

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

const noEvents = () => ({ stop: async () => {} });

// The ids of the project's containers as docker creates them. `since` replays what happened before docker was listening.
function dockerEvents({ project, since, onCreate }) {
  const child = spawn("docker", ["events", "--since", String(since), "--filter", "type=container", "--filter", "event=create", "--filter", "label=com.docker.compose.project=" + project, "--format", "{{.Actor.ID}}"], { stdio: ["ignore", "pipe", "inherit"] });
  let text = "";
  child.stdout.on("data", (chunk) => {
    const complete = (text + chunk).split("\n");
    text = complete.pop();
    for (const id of complete.map((line) => line.trim()).filter(Boolean)) onCreate(id);
  });
  // The listener goes with a start that is told to stop. With nothing else waiting, the signal then ends the start.
  const ends = STOP_SIGNALS.map((name) => {
    const end = () => {
      child.kill("SIGTERM");
      if (process.listenerCount(name) === 0) process.kill(process.pid, name);
    };
    process.once(name, end);
    return [name, end];
  });
  const ended = new Promise((resolve) => {
    child.on("exit", resolve);
    child.on("error", resolve);
  });
  return {
    async stop() {
      await sleep(1000);
      child.kill("SIGTERM");
      await ended;
      for (const [name, end] of ends) process.off(name, end);
    },
  };
}

// `dev up` runs `docker compose` and more below it. It gets a process group of its own, so that when it is stopped, for
// whatever reason, all of that stops with it: a compose left running would go on making and starting containers.
// `leftovers` then ends what left the group. One that succeeds keeps everything. A kill that cannot be caught leaves it
// all behind, for the next start to stop.
export function runShown(command, args, { timeout, signal, grace = 10000, leftovers = async () => {}, onStart = () => {}, ...options }) {
  const called = command + " " + args.join(" ");
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error(called + " was not run: the start was refused"));
    // No input: a process outside the terminal's foreground group is suspended when it reads from the terminal.
    const child = spawn(command, args, { ...options, stdio: ["ignore", "inherit", "inherit"], detached: true });
    if (child.pid) onStart(child.pid);
    const toGroup = (name) => {
      try {
        return process.kill(-child.pid, name);
      } catch {
        return false;
      }
    };
    let stopping = null;
    const stop = (why) =>
      (stopping ??= (async () => {
        toGroup("SIGTERM");
        for (const end = Date.now() + grace; toGroup(0) && Date.now() < end; ) await sleep(50);
        toGroup("SIGKILL");
        await leftovers().catch((error) => process.stderr.write("local stack: " + error.message + "\n"));
        return why;
      })());
    const onAbort = () => stop("was stopped: the start was refused");
    const onExit = () => toGroup("SIGKILL");
    const onSignal = async (name) => {
      await stop("was stopped by " + name);
      release();
      process.kill(process.pid, name);
    };
    const timer = setTimeout(() => stop("did not end in time"), timeout);
    const release = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      process.off("exit", onExit);
      for (const name of STOP_SIGNALS) process.off(name, onSignal);
    };
    signal?.addEventListener("abort", onAbort);
    process.on("exit", onExit);
    for (const name of STOP_SIGNALS) process.on(name, onSignal);
    child.on("error", (error) => {
      release();
      reject(error);
    });
    child.on("exit", async (code, by) => {
      if (code === 0 && !stopping) {
        release();
        return resolve("");
      }
      const why = await stop("failed (" + (by ?? "exit " + code) + ")");
      release();
      reject(new Error(called + " " + why));
    });
  });
}

const RUNNING = ["running", "restarting", "paused"];

const named = (error, where) => (where ? new Error(error.message + where, { cause: error }) : error);

// Docker starts a container again from its bind paths as they are by then, so no container of the stack keeps a restart
// policy: it is removed from those there already, and from each new one as docker creates it, before it has started.
async function devUp({ paths, runnerDir, run, processes, env, events, log }) {
  const command = run ?? runCommand;
  const refused = new AbortController();
  const updates = [];
  let failed = null;
  const noRestart = (id) =>
    updates.push(
      Promise.resolve()
        .then(() => command("docker", ["update", "--restart=no", id]))
        .catch((error) => {
          failed ??= "the restart policy of the container " + id + " could not be removed (" + String(error.message).split("\n")[0] + ")";
          refused.abort();
        })
    );
  for (const container of await listContainers({ project: paths.project, run: command })) noRestart(container.id);
  await Promise.all(updates);
  const point = mountPointsProblem(paths);
  if (point) failed ??= "before the start, " + point;
  let startError = null;
  if (!failed) {
    const watcher = events({ project: paths.project, since: Math.floor(Date.now() / 1000) - 1, onCreate: noRestart });
    const group = path.join(runnerDir, GROUP_FILE);
    const onStart = (pid) => {
      try {
        mkdirSync(runnerDir, { recursive: true, mode: 0o700 });
        writeFileSync(group, JSON.stringify({ pid, started: processStart(pid), boot: bootId() }) + "\n", { mode: 0o600 });
      } catch (error) {
        log("could not record the process group of `dev up`: " + error.code);
      }
    };
    try {
      // The CLI starts its egress proxy in a session of its own, so the proxy is looked for by name and ended too.
      await (run ?? runShown)(DEV_UP.command, DEV_UP.args, { cwd: paths.agentDir, env: upEnv(env, paths), timeout: 15 * 60000, signal: refused.signal, leftovers: () => endProcesses(paths, processes ?? cliProcesses), onStart });
    } catch (error) {
      startError = error;
    } finally {
      // The command has ended here, and its group with it when it did not succeed.
      rmSync(group, { force: true });
      await watcher.stop();
      await Promise.all(updates);
    }
  }
  const kept = startError || failed ? await keepFailedStartLog({ paths, runnerDir, run, log }) : null;
  const where = kept ? " The last log lines of the container that failed are kept in " + kept + "." : "";
  let problem = failed;
  if (!problem) {
    try {
      problem = mountProblem(await listContainers({ project: paths.project, run: command }), paths);
    } catch (error) {
      if (startError) throw named(startError, where);
      problem = "the containers could not be read after the start (" + String(error.message).split("\n")[0] + ")";
    }
  }
  if (problem) {
    try {
      keepPackageRecord(runnerDir, { ...packageRecord(runnerDir), refused: true });
    } catch (error) {
      log("could not note the refused start: " + error.code);
    }
    turnWritesOff(runnerDir, "the start of the stack was refused: " + problem);
    await stopStack({ paths, runnerDir, run: command, processes, foreignToo: true });
    throw new Error("the start of the stack failed, it was stopped and writes are off: " + problem + where);
  }
  if (startError) throw named(startError, where);
}

// `replace` is for the stack's own supervisors: its unit, whose every start rebuilds, and the health check. A start by
// hand finds a running stack and leaves it as it is.
export async function upStack({ paths, runnerDir, run, processes, env = process.env, log = () => {}, replace = false, ownedByHost, events = run ? noEvents : dockerEvents, registry = run ? null : registryReachable, time = Date.now }) {
  return alone(paths, async () => {
    await stopLeftoverGroup({ runnerDir, log });
    if (!replace) {
      const runs = (await listContainers({ project: paths.project, run: run ?? runCommand })).filter((c) => RUNNING.includes(c.state));
      if (runs.length > 0) throw new Error("the stack of compose project " + paths.project + " already runs, so nothing was changed (" + runs.map((c) => c.name).join(" ") + "). To restart it: pnpm run local:stack:stop, then pnpm run local:stack");
    }
    // The containers of a start that failed are still here; `dev up` makes them again below.
    await keepFailedStartLog({ paths, runnerDir, run, log });
    await stopStack({ paths, runnerDir, run: run ?? runCommand, processes });
    await rebuildStack({ paths, runnerDir, run: run ?? runCommand, processes, log, ownedByHost });
    // As with `events`: a caller that stands in for docker brings its own registry, or has no volumes to renew.
    if (registry) await renewPackageVolumes({ paths, runnerDir, run: run ?? runCommand, registry, time, log });
    // Outside every mounted folder: what the running agent was given, whatever the checkout's file says later.
    writeFileSync(path.join(paths.root, LAUNCHED_FILE), JSON.stringify({ agentClientId: agentIdOf(paths.agentDir) }) + "\n", { mode: 0o600 });
    await devUp({ paths, runnerDir, run, processes, env, events, log });
    log("do not follow the next steps `agentengine dev up` printed (`agentengine dev restart`, `dev stop` or `dev clean`, or reopening in a dev container): this stack is started and stopped with the pnpm commands, and `dev clean` deletes the stack's data. To restart it: `pnpm run local:stack:stop`, then `pnpm run local:stack`");
  });
}

async function main([command, ...flags]) {
  const paths = stackPaths(process.env);
  const log = (line) => process.stdout.write("stack: " + line + "\n");
  if (command === "up" && flags.every((flag) => flag === "--replace")) {
    log("starting compose project " + paths.project + " from " + paths.agentDir + ", rebuilt from " + paths.source);
    await upStack({ paths, runnerDir: localDir(process.env), log, replace: flags.length > 0 });
  } else if (command === "stop") {
    const stopped = await stopStack({ paths, runnerDir: localDir(process.env) });
    log("stopped " + (stopped.length ? stopped.join(" ") : "nothing: no container ran"));
  } else throw new Error("usage: stackCopy.mjs up [--replace] | stop");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write("stack: " + error.message + "\n");
    process.exit(1);
  });
}
