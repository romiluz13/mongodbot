import { spawn } from "node:child_process";
import { accessSync, constants, copyFileSync, mkdirSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { failureText } from "./failureText.mjs";
import { isNewer, UNITS } from "./updateCore.mjs";
import { cliEnv, listContainers, readStack, stackPaths } from "./stack.mjs";
import { dockerLogs, keepFailedStartLog, START_LOG } from "./stackLog.mjs";
import { STOPPED_FILE } from "./runnerDir.mjs";
import { actionCommit, actionReleases, actionsOf, CI_FILE, githubReader, minimumReleaseAgeOf, noticesOf, movedNote, npmDeprecated, npmReleases, readFreshness, rewriteAction, tagRecord, witnessedReleases } from "./updateFreshness.mjs";
import { createManifests } from "./updateManifests.mjs";
import { createSkills } from "./updateSkills.mjs";
import { createStore } from "./updateStore.mjs";

const AGENT_ENGINE_RELEASES = "https://api.github.com/repos/mongodb/agent-engine-client-libraries/releases/latest";
const ATLAS_CLI_RELEASES = "https://api.github.com/repos/mongodb/mongodb-atlas-cli/releases/latest";
const SKILLS_REPO = "mongodb/agent-skills";
const MINUTE = 60 * 1000;
// Every node process a suite, the install and the build start is held to this heap, and the test runners to one worker, so a
// run's use of memory has a bound (updateCore.mjs NEEDED_MB). The typecheck is not held by it: TypeScript 7's `tsc` hands the
// work to a native binary (typescript 7.0.2 lib/tsc.js, process.execve), which a V8 option does not reach. The run on a
// throwaway in 273.3, typecheck included, peaked at 0.7 to 0.9 GB resident.
const SUITE_HEAP = "--max-old-space-size=2048";
// The unit leaves the update's main process at the service manager's score, so that it is not the kernel's first victim
// while the stack restarts. Each process that does the heavy work raises its own score before it runs: any process may raise
// its oom_score_adj (proc_pid_oom_score_adj(5): a process can always increase its own), and the value is inherited by what
// it starts. The same write as `choom -n 1000 -- command`, without a dependency on util-linux. Where the file cannot be
// written (not Linux) the command runs as it would anyway.
const OOM_SCORE = "1000";
const RAISE_OOM = '{ echo ' + OOM_SCORE + ' > "$1"; } 2>/dev/null; shift; exec "$@"';
export const raisedOom = (cmd, args, file = "/proc/self/oom_score_adj") => ["/bin/sh", ["-c", RAISE_OOM, "mongodbot-oom", file, cmd, ...args]];
const PROBE_MESSAGE = "Maintenance check after a software update: reply with the single word ok and do not call any tool.";

// A string holds at most 2^29 - 24 characters (V8; buffer.constants.MAX_STRING_LENGTH in the Node docs), and a child writes
// as much as it likes: an install or a suite that writes more than that would end the update with a RangeError and no verdict
//. The verdict comes from the exit status, and what is read of the output is its end, so only the last KEEP_OUTPUT
// characters of each stream are kept, with a note of what was left out. The bound is held after every piece, whatever its
// size (a pipe gives about 500 characters at a time, and a rule that waited for pieces of 64 KiB kept
// everything). A piece of OWN_CHUNK characters or more is a chunk of its own, and smaller pieces wait in a list and are joined
// into a chunk of JOIN_AT characters, which bounds the number of chunks; after each piece the chunks
// that lie wholly before the last `keep` characters are dropped, so at most about JOIN_AT characters more than `keep` are held
// and a piece of one character costs no more than a long one. text() cuts the last `keep` exactly.
const KEEP_OUTPUT = 16 * 1024 * 1024;
const JOIN_AT = 64 * 1024;
const OWN_CHUNK = 1024;

export function lastCharacters(keep) {
  const chunks = [];
  let spent = 0;
  let waiting = [];
  let waitingSize = 0;
  let size = 0;
  let dropped = 0;
  const join = () => {
    if (waiting.length === 0) return;
    chunks.push(waiting.join(""));
    waiting = [];
    waitingSize = 0;
  };
  return {
    add(text) {
      if (text.length === 0) return;
      size += text.length;
      if (text.length >= OWN_CHUNK) {
        join();
        chunks.push(text);
      } else {
        waiting.push(text);
        waitingSize += text.length;
        if (waitingSize >= JOIN_AT) join();
      }
      while (spent < chunks.length && size - chunks[spent].length >= keep) {
        size -= chunks[spent].length;
        dropped += chunks[spent].length;
        chunks[spent] = "";
        spent += 1;
      }
      if (spent >= 4096) {
        chunks.splice(0, spent);
        spent = 0;
      }
    },
    text() {
      join();
      const all = chunks.slice(spent).join("");
      const left = dropped + Math.max(0, all.length - keep);
      return left === 0 ? all : "[" + left + " characters of earlier output left out]\n" + all.slice(-keep);
    },
  };
}

export function execReal(cmd, args, { cwd, env, timeout = 30 * MINUTE, keep = KEEP_OUTPUT } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env: cliEnv(env), stdio: ["ignore", "pipe", "pipe"] });
    const stdout = lastCharacters(keep);
    const stderr = lastCharacters(keep);
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
    child.stdout.setEncoding("utf8").on("data", (chunk) => stdout.add(chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => stderr.add(chunk));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ status: 127, stdout: stdout.text(), stderr: String(err.message), missing: err.code === "ENOENT" });
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status: status ?? 1, stdout: stdout.text(), stderr: stderr.text() });
    });
  });
}

// A match can only start where a run of digits starts: a rule that may start at every digit reads the rest of the run again from
// each, which took 6.8 seconds on 128,000 digits (the CLI's output is the CLI's to write).
const VERSION = /(?<!\d)(\d+\.\d+\.\d+)/;
export const versionIn = (text) => VERSION.exec(String(text))?.[1];

const tail = (text, lines = 6) => String(text).trim().split("\n").slice(-lines).join(" | ").slice(0, 600);

async function must(exec, cmd, args, options, label) {
  const result = await exec(cmd, args, options);
  if (result.status !== 0) throw new Error(`${label} failed (exit ${result.status}): ${tail(result.stderr || result.stdout)}`);
  return result;
}

function findOnPath(name, pathVar) {
  for (const dir of String(pathVar ?? "").split(path.delimiter)) {
    const file = path.join(dir, name);
    if (dir && existsSync(file)) return file;
  }
  return null;
}

const writable = (dir) => {
  try {
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
};

const memoryLine = (name) => new RegExp("^" + name + ":\\s+(\\d+) kB$", "m");

// /proc/meminfo's MemAvailable and MemTotal in megabytes, or null when either is missing.
export function readMemory(text) {
  const kilobytes = (name) => {
    const found = memoryLine(name).exec(String(text));
    return found ? Number(found[1]) : null;
  };
  const available = kilobytes("MemAvailable");
  const total = kilobytes("MemTotal");
  return available === null || total === null ? null : { availableMb: Math.floor(available / 1024), totalMb: Math.floor(total / 1024) };
}

export function failedVitestTests(json) {
  const failed = [];
  for (const file of json.testResults ?? []) {
    const bad = (file.assertionResults ?? []).filter((test) => test.status === "failed");
    for (const test of bad) failed.push(test.title);
    if (bad.length === 0 && file.status === "failed") failed.push(`${path.basename(file.name ?? "a test file")} did not run: ${String(file.message ?? "").slice(0, 200)}`);
  }
  return failed;
}

const TESTCASE_TAG = /<testcase\b((?:\s+[\w:-]+="[^"]*")*)\s*\/?>/g;
// A name starts where a run of name characters starts: a rule that may start at every character of the run reads the rest of the run
// again from each, which took 2.3 seconds on 64,000 name characters and 9 seconds on 128,000 (the report is the suite's to write).
const TESTCASE_ATTRIBUTE = /(?<![\w:-])([\w:-]+)="([^"]*)"/g;
const XML_ENTITY = /&(?:lt|gt|quot|apos|amp);/g;
const XML_ENTITIES = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'", "&amp;": "&" };

// node:test's junit reporter marks a failed test with a `failure` attribute on its <testcase>; a suite's own tag has none.
export function failedNodeTests(xml) {
  const failed = [];
  for (const tag of String(xml).matchAll(TESTCASE_TAG)) {
    const attributes = Object.fromEntries([...tag[1].matchAll(TESTCASE_ATTRIBUTE)].map((hit) => [hit[1], hit[2]]));
    if (attributes.failure !== undefined && attributes.name !== undefined) failed.push(attributes.name.replace(XML_ENTITY, (entity) => XML_ENTITIES[entity]));
  }
  return failed;
}

// Run inside the app container: how many MongoDB tools its runtime holds.
const COUNT_MCP_TOOLS =
  'fetch("http://localhost:8001/health").then((answer) => answer.json()).then((body) => { const find = (value) => value && typeof value === "object" ? (Array.isArray(value.tools_registered) ? value.tools_registered : Object.values(value).map(find).find(Boolean)) : undefined; console.log((find(body) ?? []).filter((name) => String(name).startsWith("mongodb__")).length); })';

const BLANK_LINE = /\r?\n\r?\n/;
const LINE_END = /\r?\n/;
const SSE_SPACE = /^ /;
// Anchored refusal lead (matches the platform guardrail refusal and plain model refusals) without failing harmless wording.
const CHAT_REFUSAL = /^(?:i can(?:'|’)t help with that|i cannot help with that|i(?:'|’)m sorry,?\s+i can(?:'|’)t|sorry,?\s+i cannot|unable to help|refused\b)/i;

// Every regular expression that reads the output of a command or of the chat route, by name: the timed sweep of
// regexSweep.test.mjs runs each one alone, as it does the mask's. MEMORY_LINE is the shape both of its names (MemAvailable and
// MemTotal) are built from.
export const READER_REGEXES = { VERSION, MEMORY_LINE: memoryLine("MemAvailable"), TESTCASE_TAG, TESTCASE_ATTRIBUTE, XML_ENTITY, BLANK_LINE, LINE_END, SSE_SPACE, CHAT_REFUSAL };

export function chatVerdict(status, text) {
  if (status < 200 || status > 299) return { ok: false, reason: `the chat route answered HTTP ${status}` };
  let done = false;
  let doneContent = "";
  const chunks = [];
  for (const block of text.split(BLANK_LINE)) {
    const data = block
      .split(LINE_END)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(SSE_SPACE, ""))
      .join("\n");
    if (data === "" || data === "[DONE]") continue;
    let frame;
    try {
      frame = JSON.parse(data);
    } catch {
      continue;
    }
    if (frame.chunk_type === "error" || (typeof frame.error === "string" && frame.error !== "")) return { ok: false, reason: "the chat round trip returned an error frame (its text comes from the agent and is not shown)" };
    if (frame.chunk_type === "text" && typeof frame.content === "string") chunks.push(frame.content);
    if (frame.chunk_type === "done") {
      done = true;
      if (typeof frame.content === "string") doneContent = frame.content;
    }
  }
  if (!done) return { ok: false, reason: "the chat round trip ended without a done frame" };
  const raw = (doneContent.trim() !== "" ? doneContent : chunks.join("")).trim();
  if (raw === "") return { ok: false, reason: "the chat round trip ended with no answer" };
  let summary = raw;
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        if (parsed.kind === "unavailable") return { ok: false, reason: "the chat round trip answered unavailable" };
        summary = typeof parsed.summary === "string" ? parsed.summary.trim() : "";
      }
    } catch {
      return { ok: false, reason: "the chat round trip ended with a broken answer" };
    }
  }
  if (summary === "") return { ok: false, reason: "the chat round trip ended with no answer" };
  if (CHAT_REFUSAL.test(summary)) return { ok: false, reason: "the chat round trip returned a refusal" };
  return { ok: true, reason: "" };
}

// githubToken: GITHUB_TOKEN, which autoUpdate.mjs takes out of the environment at its start, so that no process the update
// starts inherits it; the GitHub reader is the one thing that holds it.
export function createEffects({ root, backupDir, exec = execReal, fetchImpl = fetch, now = () => new Date(), sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), env = process.env, log = console.log, listLiveTools, chatTarget, record, health = {}, runnerDir, pin, meminfo = "/proc/meminfo", githubToken, readLogs = dockerLogs }) {
  const agentDir = path.join(root, "agents/mongodbot");
  const paths = stackPaths(env, { checkout: root });
  const docker = async (cmd, args) => (await must(exec, cmd, args, { timeout: MINUTE }, cmd + " " + args[0])).stdout;
  // A container's log is read through dockerLogs, which holds at most 16 MiB and reads standard output and standard error
  // both; the exec above keeps the last 16 MiB of each stream as well, so no output ends the update with a
  // RangeError and no verdict.
  const dockerWithLogs = (cmd, args) => (args[0] === "logs" ? readLogs(cmd, args, { timeout: MINUTE }) : docker(cmd, args));
  // The log a failed start kept (stackLog.mjs), when it was kept after `since`: an older one belongs to an earlier start.
  const keptSince = (since) => {
    if (!runnerDir) return null;
    const file = path.join(runnerDir, START_LOG);
    try {
      return statSync(file).mtimeMs >= since ? file : null;
    } catch {
      return null;
    }
  };
  // The morning brief shows a reason of at most 150 characters (atlas-app lib/gate/maintenanceLine.js), so a log path too
  // long for that is given as its file name.
  const namingLog = (reason, file) => {
    const named = (shown) => reason + "; the failed container's log is in " + shown;
    return named(named(file).length <= 150 ? file : path.basename(file));
  };
  // The runner is left alone when someone stopped it on purpose: with pnpm run local:stop, or with systemctl, after
  // which its unit is inactive and not between two automatic restarts.
  async function resting(unit) {
    if (unit !== "mongodbot-runner") return false;
    if (runnerDir && existsSync(path.join(runnerDir, STOPPED_FILE))) return true;
    return (await exec("systemctl", ["--user", "is-active", unit], { timeout: MINUTE })).stdout.trim() === "inactive";
  }
  const catalogueFile = path.join(agentDir, "mcp-tools.catalogue.json");
  const manifests = createManifests({ root });
  let cloneDir = null;
  const skills = createSkills({
    agentDir,
    exec,
    now,
    cloneInto: async (commit) => {
      cloneDir = mkdtempSync(path.join(os.tmpdir(), "agent-skills-"));
      await must(exec, "git", ["clone", "--quiet", `https://github.com/${SKILLS_REPO}`, cloneDir], {}, "git clone");
      await must(exec, "git", ["-C", cloneDir, "checkout", "--quiet", commit], {}, "git checkout");
      return cloneDir;
    },
  });

  const fetchJson = githubReader(fetchImpl, { GITHUB_TOKEN: githubToken });
  const ciFile = path.join(root, CI_FILE);
  const npm = async (args) => (await must(exec, "npm", args, { cwd: root, timeout: 2 * MINUTE }, `npm view ${args[1]}`)).stdout;
  const latestPackage = async (name) => (await npm(["view", name, "dist-tags.latest"])).trim();
  const releasesOf = (name) => npmReleases(npm, name);
  const deprecationOf = (name, version) => npmDeprecated(npm, name, version);

  const versionedActions = () => (existsSync(ciFile) ? actionsOf(readFileSync(ciFile, "utf8")).filter((action) => action.version) : []);
  const pinnedActions = () => versionedActions().map(({ name, version }) => ({ name, version }));
  const tagCommits = new Map();
  const movedTags = [];
  // Every tag the choice may take has been held to the record first.
  async function releasesOfAction(name) {
    const { version: from, ref: pinned } = versionedActions().find((action) => action.name === name);
    const found = await witnessedReleases({ name, from, pinned, releases: await actionReleases(fetchJson, name), tagged: (tag) => actionCommit(fetchJson, name, tag), record: tagRecord(runnerDir), now: now(), minimumAgeMinutes: minimumReleaseAgeOf(root) });
    for (const [tag, commit] of found.commits) tagCommits.set(name + "@" + tag, commit);
    for (const entry of found.moved) movedTags.push({ name, from, to: entry.version, mode: "manual", kind: "notice", reason: movedNote(entry) });
    return found.releases;
  }

  const cliBinaries = {};
  const cliState = {};
  async function probeAgentEngine() {
    const file = findOnPath("agentengine", env.PATH);
    if (!file) return null;
    const installed = versionIn((await must(exec, file, ["version"], {}, "agentengine version")).stdout);
    const release = await fetchJson(AGENT_ENGINE_RELEASES);
    const real = realpathSync(file);
    cliBinaries.agentengine = real;
    const ok = writable(path.dirname(real));
    return { name: "agentengine", installed, newest: versionIn(release.tag_name), mode: ok ? "auto" : "manual", reason: ok ? "" : "its directory is not writable by this user (needs sudo)" };
  }
  async function probeAtlas() {
    const file = findOnPath("atlas", env.PATH);
    if (!file) return null;
    const installed = versionIn((await must(exec, file, ["--version"], {}, "atlas --version")).stdout);
    const release = await fetchJson(ATLAS_CLI_RELEASES);
    const real = realpathSync(file);
    const brewed = /\/(Cellar|homebrew|linuxbrew)\//i.test(real);
    return { name: "atlas", installed, newest: versionIn(release.tag_name), mode: brewed ? "auto" : "manual", reason: brewed ? "" : "not installed by Homebrew; replace the binary from the release page" };
  }

  // The suites run beside the install this updates, so each loads the test guard.
  const guard = path.join(root, "scripts/test-guard.cjs");
  const capped = (...more) => ({ ...env, NODE_OPTIONS: [env.NODE_OPTIONS, SUITE_HEAP, ...more].filter(Boolean).join(" ") });
  const raised = (cmd, args, options) => exec(...raisedOom(cmd, args), options);
  const suiteRun = async (cmd, args, cwd, { NODE_OPTIONS: more, ...extra } = {}) => raised(cmd, args, { cwd, env: { ...capped(more), NO_COLOR: "1", ...extra }, timeout: 30 * MINUTE });
  async function vitest(cwd, extra) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "vitest-"));
    const out = path.join(dir, "result.json");
    try {
      const result = await suiteRun("pnpm", ["exec", "vitest", "run", "--maxWorkers=1", ...extra, "--reporter=json", `--outputFile=${out}`], cwd, { NODE_OPTIONS: "--require " + JSON.stringify(guard) });
      if (result.status === 0) return { ok: true, failed: [], detail: "ok" };
      let failed = [];
      try {
        failed = failedVitestTests(JSON.parse(readFileSync(out, "utf8")));
      } catch {
        failed = [];
      }
      return { ok: false, failed: failed.length ? failed : ["vitest did not produce a result: " + tail(result.stderr || result.stdout, 3)], detail: failed.length + " failed" };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const nodeTest = async (cwd, pattern) => {
    const result = await suiteRun(process.execPath, ["--require", guard, "--test", "--test-concurrency=1", "--test-reporter=junit", pattern], cwd);
    if (result.status === 0) return { ok: true, failed: [], detail: "ok" };
    const failed = failedNodeTests(result.stdout);
    return { ok: false, failed, detail: failed.length ? failed.length + " failed" : tail(result.stderr || result.stdout) };
  };
  const SUITES = {
    "atlas-app": () => nodeTest(path.join(root, "atlas-app"), "lib/**/*.test.js"),
    "mongodbot-agent": async () => {
      const dir = path.join(root, "packages/mongodbot-agent");
      const tests = await vitest(dir, []);
      if (!tests.ok) return tests;
      const types = await suiteRun("pnpm", ["run", "typecheck"], dir);
      return types.status === 0 ? tests : { ok: false, failed: ["tsc: " + tail(types.stdout + "\n" + types.stderr, 3)], detail: "typecheck failed" };
    },
    "agents-mongodbot": () => vitest(agentDir, ["--exclude", "src/agent_mongodbot/checkpointIntegrity.test.ts"]),
    "agents-mongodbot-gate": async () => {
      const result = await suiteRun("pnpm", ["run", "test:gate"], agentDir);
      return result.status === 0 ? { ok: true, failed: [], detail: "ok" } : { ok: false, failed: ["checkpoint gate: " + tail(result.stdout + "\n" + result.stderr, 3)], detail: "gate failed" };
    },
    "mongodbot-local": () => nodeTest(path.join(root, "packages/mongodbot-local"), "src/**/*.test.mjs"),
    "mongodbot-trace": () => nodeTest(path.join(root, "packages/mongodbot-trace"), "src/**/*.test.mjs"),
    evals: () => nodeTest(root, "evals/*.test.mjs"),
  };

  async function chatProbe() {
    const target = await chatTarget();
    const url = `${target.playgroundUrl}/api/v1/projects/${encodeURIComponent(target.projectId)}/workspaces/${encodeURIComponent(target.workspaceId)}/invokeStream`;
    let response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify({ user_id: "mongodbot-maintenance", message: PROBE_MESSAGE }),
        signal: AbortSignal.timeout(health.chatTimeoutMs ?? 3 * MINUTE),
      });
    } catch (error) {
      throw new Error(failureText(error, new URL(url).host), { cause: error });
    }
    return chatVerdict(response.status, await response.text());
  }

  // The tools the catalogue has the agent bind that the hosted server lists now.
  async function boundAndListed() {
    const { allowedMcpTools } = await import(path.join(agentDir, "scripts/mcpCatalogue.mjs"));
    const listed = new Set((await listLiveTools()).tools.map((tool) => tool.name));
    return allowedMcpTools(JSON.parse(readFileSync(catalogueFile, "utf8"))).filter((name) => listed.has(name)).length;
  }

  async function waitHealthy() {
    const deadline = now().getTime() + (health.waitMs ?? 5 * MINUTE);
    let last = "not checked";
    for (;;) {
      const units = [];
      for (const unit of UNITS) if (!(await resting(unit))) units.push((await exec("systemctl", ["--user", "is-active", unit], {})).stdout.trim());
      let running = false;
      try {
        const status = await readStack({ paths, run: docker });
        running = status.total > 0 && !status.problem && status.services.every((service) => service.healthy);
        last = status.problem ?? `${status.services.filter((service) => service.healthy).length}/${status.total} stack services running`;
      } catch (err) {
        last = "docker gave no status: " + tail(err.message, 2);
      }
      if (units.every((state) => state === "active") && running) return null;
      last += "; units " + units.join("/");
      if (now().getTime() >= deadline) {
        const kept = await keepFailedStartLog({ paths, runnerDir, run: dockerWithLogs, now, log });
        const reason = "the app did not become healthy: " + last;
        return kept ? namingLog(reason, kept) : reason;
      }
      await sleep(health.pollMs ?? 10 * 1000);
    }
  }

  return {
    now,
    log,
    registry: { latest: latestPackage, releases: releasesOf, deprecated: deprecationOf },
    deps: {
      ...manifests,
      async stage(changes) {
        const dir = mkdtempSync(path.join(os.tmpdir(), "mongodbot-deps-"));
        try {
          const stagedAgent = path.join(dir, "agents/mongodbot");
          for (const file of ["package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml", "agents/mongodbot/package.json", "agents/mongodbot/package-lock.json", ...packageJsonFiles(root)]) {
            const target = path.join(dir, file);
            mkdirSync(path.dirname(target), { recursive: true });
            copyFileSync(path.join(root, file), target);
          }
          await createManifests({ root: dir }).apply(changes);
          const options = { env: capped(), timeout: 20 * MINUTE };
          await must(raised, "pnpm", ["install", "--no-frozen-lockfile", "--config.minimumReleaseAgeStrict=true", "--strict-peer-dependencies", "--ignore-scripts"], { ...options, cwd: dir }, "staged pnpm install");
          await must(raised, "npm", ["install", "--package-lock-only", "--ignore-scripts", "--min-release-age=1"], { ...options, cwd: stagedAgent }, "staged npm lockfile for the agent image");
          const smoke = 'import { ChatGoogle } from "@langchain/google"; import { ChatAnthropic } from "@langchain/anthropic";';
          await must(raised, process.execPath, ["--input-type=module", "--eval", smoke], { cwd: stagedAgent, env: { NODE_OPTIONS: SUITE_HEAP }, timeout: MINUTE }, "provider imports");
          return { pnpm: readFileSync(path.join(dir, "pnpm-lock.yaml"), "utf8"), npm: readFileSync(path.join(stagedAgent, "package-lock.json"), "utf8") };
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    },
    actions: {
      read: async () => pinnedActions(),
      releases: releasesOfAction,
      async tagged(name, tag) {
        const commit = tagCommits.get(name + "@" + tag);
        if (!commit) throw new Error(`${name} ${tag} was not held to the record of tags`);
        return commit;
      },
      minimumAgeMinutes: async () => minimumReleaseAgeOf(root),
      async apply(changes) {
        writeFileSync(ciFile, changes.reduce(rewriteAction, readFileSync(ciFile, "utf8")));
      },
    },
    freshness: {
      async notices() {
        const read = noticesOf(await readFreshness({ root, latest: latestPackage, releases: releasesOf, deprecated: deprecationOf, fetchJson, record: tagRecord(runnerDir), now: now() }));
        // A tag the choice already refused is named once, ahead of the rest.
        return [...movedTags, ...read.filter((one) => !movedTags.some((told) => told.name === one.name && told.reason === one.reason))];
      },
    },
    clis: {
      async probe() {
        const found = [await probeAgentEngine(), await probeAtlas()].filter(Boolean);
        for (const cli of found) cliState[cli.name] = cli.installed;
        return found;
      },
      async upgrade(name) {
        const before = cliState[name];
        if (name === "agentengine") {
          await must(exec, "agentengine", ["self-update", "--force"], { timeout: 10 * MINUTE }, "agentengine self-update");
          const after = versionIn((await must(exec, "agentengine", ["version"], {}, "agentengine version")).stdout);
          if (!isNewer(after, before)) throw new Error(`agentengine self-update left version ${after} (was ${before})`);
        } else if (name === "atlas") {
          await must(exec, "brew", ["update"], { timeout: 10 * MINUTE }, "brew update");
          await must(exec, "brew", ["upgrade", "mongodb-atlas-cli"], { timeout: 10 * MINUTE }, "brew upgrade mongodb-atlas-cli");
        } else {
          throw new Error("no upgrade command for " + name);
        }
      },
    },
    skills: {
      read: () => skills.read(),
      review: () => vitest(agentDir, ["src/agent_mongodbot/vendoredAgentSkills.test.ts"]),
      async newest() {
        const commit = await fetchJson(`https://api.github.com/repos/${SKILLS_REPO}/commits/main`);
        return { commit: commit.sha, date: commit.commit.committer.date, subject: String(commit.commit.message).split("\n")[0].replaceAll('"', "'") };
      },
      async apply(newest) {
        try {
          return await skills.apply(newest);
        } finally {
          if (cloneDir) rmSync(cloneDir, { recursive: true, force: true });
        }
      },
    },
    catalogue: {
      count: async () => JSON.parse(readFileSync(catalogueFile, "utf8")).tools.length,
      fetchLive: () => listLiveTools(),
      async diff(live) {
        const { buildCatalogue } = await import(path.join(agentDir, "scripts/mcpCatalogue.mjs"));
        const old = new Map(JSON.parse(readFileSync(catalogueFile, "utf8")).tools.map((tool) => [tool.name, tool]));
        const next = new Map(buildCatalogue(live, "").tools.map((tool) => [tool.name, tool]));
        return {
          added: [...next.keys()].filter((name) => !old.has(name)).sort(),
          removed: [...old.keys()].filter((name) => !next.has(name)).sort(),
          changed: [...next.keys()].filter((name) => old.has(name) && old.get(name).schemaHash !== next.get(name).schemaHash).sort(),
          total: next.size,
        };
      },
      // A tool the catalogue did not hold, or held as write, is written as write: only a person promotes a tool to read.
      async apply(live) {
        const { buildCatalogue, allowedMcpTools, syncAllowedTools } = await import(path.join(agentDir, "scripts/mcpCatalogue.mjs"));
        const old = new Map(JSON.parse(readFileSync(catalogueFile, "utf8")).tools.map((tool) => [tool.name, tool.class]));
        const built = buildCatalogue(live, now().toISOString().slice(0, 10));
        for (const tool of built.tools) {
          if (old.get(tool.name) !== "read" && tool.class === "read") {
            tool.class = "write";
            delete tool.servedNatively;
          }
        }
        const read = built.tools.filter((tool) => tool.class === "read").length;
        built.counts = { total: built.tools.length, read, write: built.tools.length - read };
        writeFileSync(catalogueFile, JSON.stringify(built, null, 2) + "\n");
        for (const file of ["agent.yaml", "agent.canary.yaml"]) {
          const target = path.join(agentDir, file);
          writeFileSync(target, syncAllowedTools(readFileSync(target, "utf8"), allowedMcpTools(built)));
        }
      },
      regenerateSkill: async () => {
        await must(exec, process.execPath, [path.join(agentDir, "scripts/generate-mcp-tools-skill.mjs")], { cwd: agentDir }, "generate-mcp-tools-skill");
      },
    },
    store: {
      async backup(request) {
        const binaries = { ...cliBinaries };
        const store = createStore({
          root,
          backupDir,
          files: [CI_FILE, "package.json", "pnpm-workspace.yaml", "docs/deploy-runbook.md", "pnpm-lock.yaml", "agents/mongodbot/package.json", "agents/mongodbot/package-lock.json", "agents/mongodbot/agent.yaml", "agents/mongodbot/agent.canary.yaml", "agents/mongodbot/mcp-tools.catalogue.json", "agents/mongodbot/src/agent_mongodbot/vendoredAgentSkills.test.ts", "agents/mongodbot/src/agent_mongodbot/main.bundle.js", "agents/mongodbot/src/agent_mongodbot/main.bundle.js.map", ...packageJsonFiles(root)],
          dirs: ["agents/mongodbot/skills", "agents/mongodbot/src/agent_mongodbot/fixtures"],
          binaries,
        });
        const handle = await store.backup(request);
        handle.store = store;
        return handle;
      },
      restore: (handle) => handle.store.restore(handle),
    },
    steps: {
      async install({ locks }) {
        if (locks) {
          writeFileSync(path.join(root, "pnpm-lock.yaml"), locks.pnpm);
          writeFileSync(path.join(agentDir, "package-lock.json"), locks.npm);
        }
        await must(raised, "pnpm", ["install", "--frozen-lockfile"], { cwd: root, env: capped(), timeout: 20 * MINUTE }, "pnpm install");
      },
      build: () => must(raised, "pnpm", ["run", "build:mongodbot"], { cwd: root, env: capped(), timeout: 20 * MINUTE }, "pnpm run build:mongodbot"),
    },
    suites: { run: (name) => SUITES[name]() },
    memory: {
      async read() {
        try {
          return readMemory(readFileSync(meminfo, "utf8"));
        } catch {
          return null;
        }
      },
    },
    services: {
      async missing(units) {
        const absent = [];
        for (const unit of units) {
          const shown = await exec("systemctl", ["--user", "show", "-p", "LoadState", "--value", unit], { timeout: MINUTE });
          if (shown.status !== 0 || shown.stdout.trim() !== "loaded") absent.push(unit);
        }
        return absent;
      },
      resting,
      async restart(unit) {
        const began = now().getTime();
        try {
          await must(exec, "systemctl", ["--user", "restart", unit], { timeout: 10 * MINUTE }, `systemctl --user restart ${unit}`);
        } catch (error) {
          const kept = keptSince(began);
          if (kept) throw new Error(namingLog(`systemctl --user restart ${unit} failed`, kept), { cause: error });
          throw error;
        }
      },
    },
    health: {
      async check() {
        const unhealthy = await waitHealthy();
        if (unhealthy) return { ok: false, reason: unhealthy };
        let chat;
        try {
          chat = await chatProbe();
        } catch (err) {
          chat = { ok: false, reason: "the chat round trip could not run: " + String(err.message).slice(0, 200) };
        }
        if (!chat.ok) return chat;
        // No log line decides this, since the agent writes its logs. The count comes from its container too, so only a
        // number is taken from the answer, and it must be the one the hosted server's own list gives. The brief shows a
        // reason only up to 150 characters (atlas-app lib/gate/maintenanceLine.js).
        const app = (await listContainers({ project: paths.project, run: docker })).find((c) => c.service === "app");
        const asked = app ? await exec("docker", ["exec", app.name, "node", "-e", COUNT_MCP_TOOLS], { timeout: MINUTE }) : null;
        const count = asked?.status === 0 && /^\d+$/.test(asked.stdout.trim()) ? Number(asked.stdout.trim()) : 0;
        if (count === 0) return { ok: false, reason: "the app's health endpoint reports no MongoDB tools (the answer comes from the agent's own container)" };
        let expected;
        try {
          expected = await boundAndListed();
        } catch (err) {
          return { ok: false, reason: "the hosted tool list could not be read to check the app's count: " + String(err.message).slice(0, 80) };
        }
        return count === expected ? { ok: true, reason: "" } : { ok: false, reason: `the app reports ${count} MongoDB tools, the hosted server lists ${expected} of those it binds (the count is the agent container's own)` };
      },
    },
    pin,
    db: { record },
  };
}

function packageJsonFiles(root) {
  return readdirSync(path.join(root, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(path.join(root, "packages", entry.name, "package.json")))
    .map((entry) => `packages/${entry.name}/package.json`);
}
