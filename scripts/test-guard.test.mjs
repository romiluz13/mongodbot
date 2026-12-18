import "./test-guard.cjs";

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");
const GUARD = path.join(ROOT, "scripts/test-guard.cjs");

// A run of its own under the guard, with its own temporary folder. The "machine's" tools are stand-ins outside that
// folder, so no case here can reach a real one whatever the guard does.
function guarded(script, { gate = false } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "guard-case-"));
  try {
    const [inner, machine] = ["inner", "machine"].map((name) => path.join(dir, name));
    for (const made of [inner, machine]) mkdirSync(made);
    const reached = path.join(dir, "reached.log");
    writeFileSync(reached, "");
    for (const tool of ["docker", "agentengine", "systemctl"]) writeFileSync(path.join(machine, tool), "#!/bin/sh\necho \"" + tool + " $*\" >> '" + reached + "'\n", { mode: 0o755 });
    const run = spawnSync(process.execPath, ["--require", GUARD, "--input-type=module", "-e", 'import { execFile, execFileSync, execSync, spawnSync } from "node:child_process";\nimport net from "node:net";\nimport { promisify } from "node:util";\nconst MACHINE = ' + JSON.stringify(machine) + ";\n" + script], {
      encoding: "utf8",
      timeout: 60000,
      env: { PATH: machine + ":/usr/bin:/bin", HOME: inner, TMPDIR: inner, MONGODBOT_TEST_GUARD: "", ...(gate ? { MONGODBOT_TEST_GATE: "checkpoint" } : {}) },
    });
    return { status: run.status, stdout: run.stdout, stderr: run.stderr, reached: readFileSync(reached, "utf8").split("\n").filter(Boolean) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const SWALLOW = "const swallow = (what) => { try { what(); } catch {} };\n";

test("a test that reaches for the machine's docker, agentengine or systemctl fails, even when it swallows the refusal", () => {
  for (const call of [
    'spawnSync("docker", ["ps"], { env: { PATH: MACHINE + ":/usr/bin:/bin" } })',
    'execFileSync("agentengine", ["dev", "up"])',
    'execSync("systemctl --user restart mongodbot-runner")',
    'spawnSync(MACHINE + "/docker", ["stop", "mongodbot-app-1"])',
    'execSync(MACHINE + "/systemctl --user stop mongodbot-stack")',
    'spawnSync("/bin/sh", ["-c", "docker ps"], { env: { PATH: MACHINE + ":/usr/bin:/bin" } })',
    'spawnSync("/bin/sh", ["-c", "docker ps"], { env: {} })',
    'spawnSync(process.execPath, ["-e", "require(\'child_process\').spawnSync(\'docker\', [\'ps\'])"], { env: { PATH: MACHINE } })',
    'spawnSync("/bin/sh", ["-c", MACHINE + "/docker ps"])',
    'spawnSync("/usr/bin/env", [MACHINE + "/docker", "ps"])',
    'spawnSync("/usr/bin/env", ["TOOL=" + MACHINE + "/docker", "/bin/sh", "-c", "$TOOL ps"])',
    'spawnSync("/bin/sh", ["-c", "$TOOL ps"], { env: { TOOL: MACHINE + "/docker" } })',
    'spawnSync("/bin/sh", ["-c", "PATH=" + MACHINE + " docker ps"])',
    'execFileSync("bash", ["-c", "env -i PATH=" + MACHINE + " systemctl --user stop x"])',
  ]) {
    const run = guarded(SWALLOW + "swallow(() => " + call + ");");
    assert.deepEqual(run.reached, [], call);
    assert.equal(run.status, 1, call + "\n" + run.stderr);
    assert.match(run.stderr, /test guard: a test reached for what no test may touch/, call);
  }
});

test("a promised execFile is held to the same", () => {
  const run = guarded('await promisify(execFile)("docker", ["ps"]).catch(() => {});');
  assert.deepEqual(run.reached, []);
  assert.equal(run.status, 1, run.stderr);
});

test("a tool a test writes into a temporary folder of its own still runs", () => {
  const run = guarded(
    'import { mkdtempSync, writeFileSync } from "node:fs";\nimport os from "node:os";\nimport path from "node:path";\n' +
      'const bin = mkdtempSync(path.join(os.tmpdir(), "bin-"));\nwriteFileSync(path.join(bin, "docker"), "#!/bin/sh\\necho fake $*\\n", { mode: 0o755 });\n' +
      'process.stdout.write(execFileSync("docker", ["ps"], { env: { PATH: bin + ":/usr/bin:/bin" }, encoding: "utf8" }));\n' +
      'process.stdout.write(execFileSync(path.join(bin, "docker"), ["inspect"], { encoding: "utf8" }));'
  );
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, "fake ps\nfake inspect\n");
});

test("the ports a running install listens on and the Docker socket are refused, and a test's own server is not", () => {
  const refused = guarded(
    'for (const to of [{ port: 27117, host: "127.0.0.1" }, { port: 8790, host: "localhost" }, { port: 8791 }, { port: 3000, host: "::1" }, { port: 8000, host: "127.0.0.1" }, { path: "/nonexistent/docker.sock" }]) {\n' +
      '  console.log(await new Promise((resolve) => net.connect(to).on("connect", () => resolve("connected")).on("error", (error) => resolve(error.message))));\n}\n' +
      'await fetch("http://127.0.0.1:3000/").catch(() => {});'
  );
  assert.equal(refused.status, 1, refused.stderr);
  assert.equal(refused.stdout.split("\n").filter((line) => line.startsWith("test guard: ")).length, 6, refused.stdout);
  const own = guarded('const server = net.createServer((s) => s.end("ok")).listen(0, "127.0.0.1", () => net.connect(server.address().port, "127.0.0.1").on("data", (d) => process.stdout.write(String(d))).on("end", () => server.close()));');
  assert.equal(own.status, 0, own.stderr);
  assert.equal(own.stdout, "ok");
});

test("no test reaches the real Telegram, even when it swallows the refusal", () => {
  const run = guarded('await fetch("https://api.telegram.org/bot1:x/sendMessage", { method: "POST" }).catch(() => {});');
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /connect to api\.telegram\.org/);
});

test("every spelling of this machine is refused on a running install's ports", () => {
  const hosts = ["localhost.", "LOCALHOST", "0:0:0:0:0:0:0:1", "::0001", "127.1", "2130706433", "0x7f.0.0.1", "::ffff:127.0.0.1", "0:0:0:0:0:ffff:7f00:1", "::", "ip6-localhost", os.hostname()];
  for (const host of hosts) {
    const run = guarded('await new Promise((resolve) => net.connect({ port: 27117, host: ' + JSON.stringify(host) + ' }).on("connect", resolve).on("error", (error) => (console.log(error.message), resolve())));');
    assert.match(run.stdout, /^test guard: /, host + ": " + run.stdout + run.stderr);
    assert.equal(run.status, 1, host);
  }
});

const GATE = "mongodbot-checkpoint-gate";
const GATE_COMMANDS = [
  ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
  ["--host", "unix:///run/docker.sock", "info", "--format", "{{.ServerVersion}}"],
  ["--host", "unix:///run/docker.sock", "run", "-d", "--name", GATE, "-p", "127.0.0.1:27119:27017", "mongodb/mongodb-atlas-local:9.0.9"],
  ["--host", "unix:///run/docker.sock", "rm", "-f", "-v", GATE],
];

test("the checkpoint gate runs its four docker commands on its own container, and no other test does", () => {
  const all = "for (const args of " + JSON.stringify(GATE_COMMANDS) + ') await promisify(execFile)("docker", args).catch(() => {});';
  const gate = guarded(all, { gate: true });
  assert.equal(gate.status, 0, gate.stderr);
  assert.deepEqual(gate.reached, GATE_COMMANDS.map((args) => "docker " + args.join(" ")));
  const other = guarded(all);
  assert.equal(other.status, 1);
  assert.deepEqual(other.reached, []);
});

test("any other docker command from the checkpoint gate is refused, as is every other tool", () => {
  const run = ["run", "-d", "--name", GATE, "-p", "127.0.0.1:27119:27017", "mongodb/mongodb-atlas-local:9.0.9"];
  for (const args of [
    ["ps"],
    ["info"],
    ["stop", GATE],
    ["stop", "mongodbot-app-1"],
    ["rm", "-f", "-v", "mongodbot-mongodb-1"],
    ["rm", "-f", "-v", GATE, "mongodbot-mongodb-1"],
    ["--host", "tcp://127.0.0.1:2375", "rm", "-f", "-v", GATE],
    run.map((arg) => (arg === GATE ? "mongodbot-mongodb-1" : arg)),
    run.map((arg) => (arg.startsWith("127.") ? "127.0.0.1:27117:27017" : arg)),
    [...run.slice(0, -1), "-v", "mongodbot_mongo-data:/data/db", run.at(-1)],
    [...run.slice(0, -1), "other/image:1"],
    ["exec", GATE, "sh"],
  ]) {
    const refused = guarded(SWALLOW + 'swallow(() => execFileSync("docker", ' + JSON.stringify(args) + "));", { gate: true });
    assert.deepEqual(refused.reached, [], args.join(" "));
    assert.equal(refused.status, 1, args.join(" "));
  }
  const tools = guarded(SWALLOW + 'swallow(() => execFileSync("systemctl", ["--user", "list-units"]));\nswallow(() => spawnSync("/bin/sh", ["-c", "docker info --format x"]));', { gate: true });
  assert.deepEqual(tools.reached, []);
  assert.equal(tools.status, 1);
});

const RUNS_TESTS = /(?:^|[\s;&|(`"])(?:node\b[^\n#]*?\s--test(?=[\s="`)]|$)|vitest(?:\s+run)?(?=[\s"`)]|$))/;

function testCommands() {
  const found = [];
  const packages = ["", "atlas-app", "evals", ...["agents", "packages"].flatMap((folder) => readdirSync(path.join(ROOT, folder)).map((name) => folder + "/" + name))];
  for (const dir of packages) {
    const manifest = path.join(ROOT, dir, "package.json");
    if (!existsSync(manifest)) continue;
    for (const [name, command] of Object.entries(JSON.parse(readFileSync(manifest, "utf8")).scripts ?? {})) found.push({ where: path.join(dir, "package.json") + " " + name, command, gate: name === "test:gate" });
  }
  const workflows = existsSync(path.join(ROOT, ".github/workflows")) ? readdirSync(path.join(ROOT, ".github/workflows")).map((name) => ".github/workflows/" + name) : [];
  const documents = ["", "docs", "scripts"].flatMap((folder) => (existsSync(path.join(ROOT, folder)) ? readdirSync(path.join(ROOT, folder)).filter((name) => /\.(md|sh)$/.test(name)).map((name) => path.join(folder, name)) : []));
  for (const file of [...workflows, ...documents]) {
    for (const [index, command] of readFileSync(path.join(ROOT, file), "utf8").split("\n").entries()) found.push({ where: file + ":" + (index + 1), command });
  }
  return found.filter(({ command }) => RUNS_TESTS.test(command));
}

test("every command in the tree that runs tests loads the guard, so a new one without it fails here", () => {
  const found = testCommands();
  assert.ok(found.length >= 8, "the search found too few commands to be trusted: " + found.map((f) => f.where).join(", "));
  assert.deepEqual(found.filter(({ command }) => !/--require[ =]\S*scripts\/test-guard\.cjs/.test(command.replaceAll('\\"', "").replaceAll('"', ""))).map((f) => f.where + "  " + f.command.trim()), []);
  assert.deepEqual(found.filter(({ command }) => command.includes("MONGODBOT_TEST_GATE")).map((f) => f.where), found.filter((f) => f.gate).map((f) => f.where), "only the checkpoint gate has the exception");
  for (const name of readdirSync(path.join(ROOT, "scripts")).filter((file) => file.endsWith(".test.mjs"))) assert.match(readFileSync(path.join(ROOT, "scripts", name), "utf8"), /^import "\.\/test-guard\.cjs";$/m, name);
});
