import assert from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { INDEXES } from "./indexes.mjs";
import { upEnv } from "./stackCopy.mjs";
import { LINES } from "./telegramNotify.mjs";
import { postNotice } from "./writesOff.mjs";
import { TEST_URI, runnerClaim, stackContainers, storeSkip, tempDir, writeFakeDocker } from "./testSupport.mjs";

// Stands in for the driver in the started runner: it records index calls, can leave one index unlisted, and ends the
// start at the first read after the index check, so no port is opened and no database is needed.
const FAKE_DRIVER = `
import { appendFileSync } from "node:fs";
const log = (line) => appendFileSync(process.env.FAKE_MONGO_LOG, line + "\\n");
export const BSON = { EJSON: {} };
export class MongoClient {
  async connect() {}
  async close() {}
  db(db) {
    return {
      collection(name) {
        const present = [];
        return {
          async createIndex(key) {
            const line = db + "." + name + " " + JSON.stringify(key);
            log("createIndex " + line);
            if (line !== process.env.FAKE_MONGO_UNLISTED) present.push({ key });
          },
          async indexes() {
            return present;
          },
          async findOne() {
            log("findOne " + db + "." + name);
            throw new Error("reached the first read after the index check");
          },
          find() {
            log("find " + db + "." + name);
            throw new Error("reached the first read after the index check");
          },
        };
      },
    };
  }
}
`;

const HOOK = `
import { registerHooks } from "node:module";
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "mongodb") return { url: new URL("./fake-mongodb.mjs", import.meta.url).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
`;

// A runner directory with stand-in tools on PATH, and the command and environment that start the runner there.
function prepareRunner(dir, hook, env, containers = stackContainers(dir), claimPort = 0) {
  writeFileSync(path.join(dir, "values.json"), JSON.stringify({ pollConfig: {}, gateConfig: {}, telegramChatId: "1", invokeConfig: {}, agentEngineClientId: "local-stub", agentEngineClientSecret: "local-stub" }));
  writeFileSync(path.join(dir, "hook.mjs"), hook);
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "node10"), '#!/bin/sh\n[ "$1" = "-v" ] && echo v10.18.1\nexit 0\n', { mode: 0o755 });
  writeFileSync(path.join(bin, "agentengine"), "#!/bin/sh\n: > '" + path.join(dir, "agentengine-ran") + "'\nexit 1\n", { mode: 0o755 });
  writeFakeDocker(bin, containers);
  return {
    args: [...runnerClaim(dir, claimPort), "--import", pathToFileURL(path.join(dir, "hook.mjs")).href, path.join(import.meta.dirname, "start.mjs")],
    env: { PATH: bin + ":/usr/bin:/bin", HOME: dir, NODE10: path.join(bin, "node10"), MONGODBOT_LOCAL_DIR: dir, ...env },
  };
}

function startRunner(env = {}) {
  const tmp = tempDir();
  try {
    writeFileSync(path.join(tmp.dir, "fake-mongodb.mjs"), FAKE_DRIVER);
    const log = path.join(tmp.dir, "mongo.log");
    writeFileSync(log, "");
    const runner = prepareRunner(tmp.dir, HOOK, { FAKE_MONGO_LOG: log, ...env });
    const run = spawnSync(process.execPath, runner.args, { encoding: "utf8", timeout: 90000, env: runner.env });
    return { status: run.status, stderr: run.stderr, calls: readFileSync(log, "utf8").split("\n").filter(Boolean) };
  } finally {
    tmp.remove();
  }
}

const wanted = Object.entries(INDEXES).flatMap(([name, keys]) => keys.map((key) => "createIndex mongodbot." + name + " " + JSON.stringify(key)));

test("a Node 10 binary that cannot be started is reported as the version check, with the reason", () => {
  const run = startRunner({ NODE10: path.join(import.meta.dirname, "start.mjs") });
  assert.match(run.stderr, /the child must be Node v10\.18\.1, and .*start\.mjs did not run: EACCES/);
  assert.deepStrictEqual(run.calls, []);
});

test("start ensures every index before it reads or writes any state", () => {
  const run = startRunner();
  assert.match(run.stderr, /local runner: reached the first read after the index check/);
  assert.strictEqual(wanted.length, 9);
  assert.deepStrictEqual(run.calls.slice(0, wanted.length), wanted);
  assert.deepStrictEqual(run.calls.slice(wanted.length), ["find mongodbot.write_approvals"]);
});

test("start refuses, naming the index, when one is still not listed", () => {
  const run = startRunner({ FAKE_MONGO_UNLISTED: 'mongodbot.outbox {"status":1,"claimedAt":1}' });
  assert.strictEqual(run.status, 1, run.stderr);
  assert.match(run.stderr, /^local runner: indexes not listed by getIndexes in mongodbot: outbox \{"status":1,"claimedAt":1\}/m);
  assert.deepStrictEqual(run.calls, wanted, "nothing else touched the database");
});

test("start refuses a runner directory inside the repository, before it writes a key or touches the database", () => {
  const inside = mkdtempSync(path.join(import.meta.dirname, "../.test-runner-"));
  try {
    writeFileSync(path.join(inside, "fake-mongodb.mjs"), FAKE_DRIVER);
    const log = path.join(inside, "mongo.log");
    writeFileSync(log, "");
    const runner = prepareRunner(inside, HOOK, { FAKE_MONGO_LOG: log });
    const run = spawnSync(process.execPath, runner.args, { encoding: "utf8", timeout: 90000, env: runner.env });
    assert.strictEqual(run.status, 1, run.stderr);
    assert.match(run.stderr, /^local runner: the runner directory .* is inside the repository /m);
    assert.ok(!existsSync(path.join(inside, "stamp-key")));
    assert.strictEqual(readFileSync(log, "utf8"), "");
  } finally {
    rmSync(inside, { recursive: true, force: true });
  }
});

test("a second start finds MongoDBot running before it touches the database or a container, and changes nothing", async () => {
  const tmp = tempDir();
  const running = net.createServer();
  try {
    await new Promise((resolve) => running.listen(0, "127.0.0.1", resolve));
    writeFileSync(path.join(tmp.dir, "fake-mongodb.mjs"), FAKE_DRIVER);
    const log = path.join(tmp.dir, "mongo.log");
    writeFileSync(log, "");
    writeFileSync(path.join(tmp.dir, "stopped-by-owner"), "before\n");
    const runner = prepareRunner(tmp.dir, HOOK, { FAKE_MONGO_LOG: log }, stackContainers(tmp.dir), running.address().port);
    const before = readdirSync(tmp.dir).sort();
    const run = spawnSync(process.execPath, runner.args, { encoding: "utf8", timeout: 90000, env: runner.env });
    assert.strictEqual(run.status, 1, run.stderr);
    assert.match(run.stderr, /^local runner: port_in_use: 127\.0\.0\.1:\d+\. Another program or a running MongoDBot holds this port, so nothing was changed/m);
    assert.doesNotMatch(run.stderr, /already runs/);
    assert.strictEqual(readFileSync(log, "utf8"), "", "the database was reached");
    assert.ok(!existsSync(path.join(tmp.dir, "bin", "docker.log")), "docker was asked");
    assert.deepStrictEqual(readdirSync(tmp.dir).sort(), before, "the runner directory changed");
  } finally {
    running.close();
    tmp.remove();
  }
});

// The started runner whole, with only its edges replaced: the disposable mongod for the stack's, any free port for
// 8791, and no trigger runtime (it would listen on 8790).
const redirects = (files) => `
import { registerHooks } from "node:module";
const files = ${JSON.stringify(files)};
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.hasOwn(files, specifier) && context.parentURL?.endsWith("/src/start.mjs")) return { url: new URL(files[specifier], import.meta.url).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
`;

const skipStore = await storeSkip();

test("a started runner writes the chat page's address with its key for the owner alone, serves the page's data only with it, never logs it, warns about the write credential, and removes the file when stopped", { skip: skipStore ?? false, timeout: 120000 }, async () => {
  const tmp = tempDir();
  let child;
  try {
    const real = (name) => JSON.stringify(new URL(name, import.meta.url).href);
    writeFileSync(path.join(tmp.dir, "mongodb.mjs"), `import * as driver from ${JSON.stringify(import.meta.resolve("mongodb"))};
export class MongoClient extends driver.default.MongoClient { constructor(_, options) { super(${JSON.stringify(TEST_URI)}, options); } }
`);
    writeFileSync(path.join(tmp.dir, "stand-in.mjs"), `import { createTelegramStandIn as real } from ${real("./telegramStandIn.mjs")};
export const createTelegramStandIn = (options) => real({ ...options, port: 0 });
`);
    writeFileSync(path.join(tmp.dir, "runtime.mjs"), `export const createRuntime = async ({ trust, slot }) => (console.log("handed slot=" + slot + " key=" + trust.key.length), { gateway: { port: 0, runMark: () => 0, runsSince: () => [], running: () => [{ startedAt: new Date("2026-12-03T10:00:00Z"), step: null }] }, startDeliver: async () => {}, startSchedules() {}, scheduler: { lastWake: () => Date.now() }, stop: async () => {} });
`);
    const runner = prepareRunner(tmp.dir, redirects({ mongodb: "./mongodb.mjs", "./telegramStandIn.mjs": "./stand-in.mjs", "./runtime.mjs": "./runtime.mjs" }), { ATLAS_MCP_WRITE_CLIENT_ID: "write-id-0001", ATLAS_MCP_WRITE_CLIENT_SECRET: "write-secret-0001" });
    child = spawn(process.execPath, runner.args, { env: runner.env, stdio: ["ignore", "pipe", "pipe"] });
    let printed = "";
    child.stdout.on("data", (chunk) => (printed += chunk));
    child.stderr.on("data", (chunk) => (printed += chunk));
    const exited = new Promise((resolve) => child.once("exit", resolve));
    const deadline = Date.now() + 90000;
    while (!/ started /.test(printed)) {
      assert.ok(Date.now() < deadline && child.exitCode === null, printed);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const keyFile = path.join(tmp.dir, "stamp-key");
    assert.strictEqual(statSync(keyFile).mode & 0o777, 0o600);
    const key = readFileSync(keyFile, "utf8").trim();
    assert.match(key, /^[0-9a-f]{64}$/);
    assert.ok(printed.includes("handed slot=stand-in key=64"), printed);
    assert.ok(!readFileSync(path.join(tmp.dir, "values.json"), "utf8").includes(key));
    const file = path.join(tmp.dir, "chat-url");
    assert.strictEqual(statSync(file).mode & 0o777, 0o600);
    const address = new URL(readFileSync(file, "utf8").trim());
    const token = /^#token=([A-Za-z0-9_-]{32,})$/.exec(address.hash)?.[1];
    assert.ok(token, "the file holds the address and its key");
    assert.strictEqual((await fetch(new URL("/ui/messages", address))).status, 401);
    const read = await fetch(new URL("/ui/messages", address), { headers: { "X-MongoDBot-Token": token } });
    assert.strictEqual(read.status, 200);
    const view = await read.json();
    assert.strictEqual(view.writeWarning, "cannot tell whether the write credential is the agent's; set ATLAS_MCP_CLIENT_ID in secrets.env");
    assert.deepStrictEqual(view.progress, [{ startedAt: "2026-12-03T10:00:00.000Z", step: null }], "the page is shown the gateway's running turns");
    child.kill("SIGTERM");
    assert.strictEqual(await exited, 0, printed);
    assert.ok(!existsSync(file), "a stopped runner leaves no key behind");
    assert.match(printed, /write_gate .*cannot tell whether the write credential is the agent's; set ATLAS_MCP_CLIENT_ID in secrets\.env/);
    assert.match(printed, /executor off \(cannot tell whether the write credential is the agent's/, "the summary line gives the same reason");
    assert.ok(printed.includes(file), "the log says where the address is");
    for (const secret of [token, key, "write-id-0001", "write-secret-0001"]) assert.ok(!printed.includes(secret));
  } finally {
    if (child && child.exitCode === null) child.kill("SIGKILL");
    tmp.remove();
  }
});

function startWithPidFile(record) {
  const tmp = tempDir();
  try {
    writeFileSync(path.join(tmp.dir, "fake-mongodb.mjs"), FAKE_DRIVER);
    const log = path.join(tmp.dir, "mongo.log");
    writeFileSync(log, "");
    const runner = prepareRunner(tmp.dir, HOOK, { FAKE_MONGO_LOG: log });
    writeFileSync(path.join(tmp.dir, "runner.pid"), JSON.stringify(record));
    return spawnSync(process.execPath, runner.args, { encoding: "utf8", timeout: 90000, env: runner.env }).stderr;
  } finally {
    tmp.remove();
  }
}

test("the pid guard refuses while that same process runs, and not when its pid belongs to another process now", () => {
  const startedAt = spawnSync("ps", ["-p", String(process.pid), "-o", "lstart="], { encoding: "utf8" }).stdout.trim();
  assert.match(startWithPidFile({ pid: process.pid, startedAt }), /the runner may already be running as pid /);
  assert.match(startWithPidFile({ pid: process.pid, startedAt: "Thu Jan  1 00:00:00 2026" }), /reached the first read after the index check/);
  assert.match(startWithPidFile({ pid: 2 ** 30, startedAt }), /reached the first read after the index check/);
});

// An agent directory of the test's own: the catalogue as shipped, and a config.ts that leaves a mark if anything runs it.
function agentDirectory(dir) {
  const agent = path.join(dir, "agent");
  mkdirSync(path.join(agent, "src/agent_mongodbot"), { recursive: true });
  writeFileSync(path.join(agent, "mcp-tools.catalogue.json"), readFileSync(new URL("../../../agents/mongodbot/mcp-tools.catalogue.json", import.meta.url)));
  writeFileSync(path.join(agent, "src/agent_mongodbot/config.ts"), 'import { writeFileSync } from "node:fs";\nwriteFileSync(process.env.AGENT_CODE_RAN, "ran");\nthrow new Error("agent code ran");\n');
  writeFileSync(path.join(dir, "config.mjs"), "export * from " + JSON.stringify(new URL("./config.mjs", import.meta.url).href) + ";\nexport const AGENT_DIR = " + JSON.stringify(agent) + ";\n");
  return agent;
}

test("the write scope is not imported from the agent directory", { skip: skipStore ?? false, timeout: 120000 }, async () => {
  const tmp = tempDir();
  let child;
  try {
    const real = (name) => JSON.stringify(new URL(name, import.meta.url).href);
    agentDirectory(tmp.dir);
    writeFileSync(path.join(tmp.dir, "mongodb.mjs"), `import * as driver from ${JSON.stringify(import.meta.resolve("mongodb"))};
export class MongoClient extends driver.default.MongoClient { constructor(_, options) { super(${JSON.stringify(TEST_URI)}, options); } }
`);
    writeFileSync(path.join(tmp.dir, "stand-in.mjs"), `import { createTelegramStandIn as real } from ${real("./telegramStandIn.mjs")};
export const createTelegramStandIn = (options) => real({ ...options, port: 0 });
`);
    writeFileSync(path.join(tmp.dir, "runtime.mjs"), `export const createRuntime = async () => ({ gateway: { port: 0, runMark: () => 0, runsSince: () => [], running: () => [] }, startDeliver: async () => {}, startSchedules() {}, scheduler: { lastWake: () => Date.now() }, stop: async () => {} });
`);
    const mark = path.join(tmp.dir, "agent-code-ran");
    const runner = prepareRunner(tmp.dir, redirects({ mongodb: "./mongodb.mjs", "./telegramStandIn.mjs": "./stand-in.mjs", "./runtime.mjs": "./runtime.mjs", "./config.mjs": "./config.mjs" }), { AGENT_CODE_RAN: mark });
    child = spawn(process.execPath, runner.args, { env: runner.env, stdio: ["ignore", "pipe", "pipe"] });
    let printed = "";
    child.stdout.on("data", (chunk) => (printed += chunk));
    child.stderr.on("data", (chunk) => (printed += chunk));
    const exited = new Promise((resolve) => child.once("exit", resolve));
    const deadline = Date.now() + 90000;
    while (!/ started /.test(printed)) {
      assert.ok(Date.now() < deadline && child.exitCode === null, printed);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    child.kill("SIGTERM");
    assert.strictEqual(await exited, 0, printed);
    assert.ok(!existsSync(mark), "the agent's config.ts ran inside the runner");
  } finally {
    if (child && child.exitCode === null) child.kill("SIGKILL");
    tmp.remove();
  }
});

test("the dev up environment holds AGENTENGINE_DEV_WATCH=0", () => {
  assert.strictEqual(upEnv({ AGENTENGINE_DEV_WATCH: "1", PATH: "/bin" }, { project: "mongodbot" }).AGENTENGINE_DEV_WATCH, "0");
});

// A whole start over the disposable mongod; returns what the page shows once the runner is up.
async function startedPage(tmp, { containers, extra = {} } = {}) {
  const real = (name) => JSON.stringify(new URL(name, import.meta.url).href);
  writeFileSync(path.join(tmp.dir, "mongodb.mjs"), `import * as driver from ${JSON.stringify(import.meta.resolve("mongodb"))};
export class MongoClient extends driver.default.MongoClient { constructor(_, options) { super(${JSON.stringify(TEST_URI)}, options); } }
`);
  writeFileSync(path.join(tmp.dir, "stand-in.mjs"), `import { createTelegramStandIn as real } from ${real("./telegramStandIn.mjs")};
export const createTelegramStandIn = (options) => real({ ...options, port: 0 });
`);
  writeFileSync(path.join(tmp.dir, "runtime.mjs"), `export const createRuntime = async () => ({ gateway: { port: 0, runMark: () => 0, runsSince: () => [], running: () => [] }, startDeliver: async () => {}, startSchedules() {}, scheduler: { lastWake: () => Date.now() }, stop: async () => {} });
`);
  const runner = prepareRunner(tmp.dir, redirects({ mongodb: "./mongodb.mjs", "./telegramStandIn.mjs": "./stand-in.mjs", "./runtime.mjs": "./runtime.mjs", ...extra }), {}, containers);
  const child = spawn(process.execPath, runner.args, { env: runner.env, stdio: ["ignore", "pipe", "pipe"] });
  let printed = "";
  child.stdout.on("data", (chunk) => (printed += chunk));
  child.stderr.on("data", (chunk) => (printed += chunk));
  const exited = new Promise((resolve) => child.once("exit", resolve));
  try {
    const deadline = Date.now() + 90000;
    while (!/ started /.test(printed)) {
      assert.ok(Date.now() < deadline && child.exitCode === null, printed);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const address = new URL(readFileSync(path.join(tmp.dir, "chat-url"), "utf8").trim());
    const headers = { "X-MongoDBot-Token": address.hash.slice("#token=".length) };
    const view = await (await fetch(new URL("/ui/messages", address), { headers })).json();
    const { writes } = await (await fetch(new URL("/ui/writes", address), { headers })).json();
    child.kill("SIGTERM");
    assert.strictEqual(await exited, 0, printed);
    return { view, writes, notices: view.messages.filter((m) => m.label === "runner").map((m) => m.text) };
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}

test("a started runner lists the memory cards its own directory holds beside the proposed writes", { skip: skipStore ?? false, timeout: 120000 }, async () => {
  const tmp = tempDir();
  try {
    writeFileSync(path.join(tmp.dir, "memory-forget.json"), JSON.stringify({ pending: {}, cards: [{ id: "memory-00000001", status: "awaiting_approval", proposedAt: new Date().toISOString(), message: "Forget: 1", removed: ["Remember: disks"], memories: [{ id: "m-1", content: "disks" }] }] }));
    const { writes } = await startedPage(tmp);
    assert.deepStrictEqual(writes.filter((card) => card.tool === "replace-memories").map((card) => [card.id, card.status, card.digest?.length]), [["memory-00000001", "awaiting_approval", 64]]);
  } finally {
    tmp.remove();
  }
});

// The runner as it starts with a real bot. The runtime is a stand-in that records one message of the owner's own,
// leaves two local requests of the run it started and prints the queued notices; the local server is a stand-in too.
test("with a real Telegram bot the local reads are answered, what cannot be done is refused at once, and what was left waiting is closed and told once", { skip: skipStore ?? false, timeout: 150000 }, async () => {
  const tmp = tempDir();
  const { MongoClient } = await import("mongodb");
  const client = new MongoClient(TEST_URI);
  let child;
  try {
    writeFileSync(path.join(tmp.dir, "mongodb.mjs"), `import * as driver from ${JSON.stringify(import.meta.resolve("mongodb"))};
export class MongoClient extends driver.default.MongoClient { constructor(_, options) { super(${JSON.stringify(TEST_URI)}, options); } }
`);
    writeFileSync(path.join(tmp.dir, "local-server.mjs"), `export const createLocalServer = () => ({ enabled: () => true, preconfigured: () => false, connections: () => new Map(), close: async () => {}, call: async () => ({ ok: true, structured: { deployments: [{ name: "mongodbot-scratch-a", state: "Running", mongodbVersion: "9.0.8" }] } }) });
`);
    writeFileSync(path.join(tmp.dir, "runtime.mjs"), `export const createRuntime = async ({ client, trust }) => {
  const db = client.db("mongodbot");
  const row = { _id: "update:9250", kind: "update", updateId: 9250, chatId: 555, status: "dispatched", text: "export my orders", date: Math.floor(Date.now() / 1000) };
  row.stamp = trust.stamps.stampUpdate(row, Date.now());
  await db.collection("telegram").replaceOne({ _id: row._id }, row, { upsert: true });
  trust.dispatching(row._id, { chatId: 555, updateId: 9250, workId: "work-chat-9250" });
  await db.collection("local_requests").deleteMany({ _id: /^l-real-/ });
  await db.collection("local_requests").insertMany(["export", "atlas-local-list-deployments"].map((tool) => ({ _id: "l-real-" + tool, executionId: "exec-1", tool, arguments: {}, status: "pending", askedAt: new Date() })));
  console.log("queued " + JSON.stringify(trust.notices().map((notice) => notice.text)));
  return { gateway: { port: 0, runMark: () => 0, runsSince: () => [], running: () => [], ownerWork: (id) => (id === "exec-1" ? "work-chat-9250" : null) }, startDeliver: async () => {}, startSchedules() {}, scheduler: { lastWake: () => Date.now() }, stop: async () => {} };
};
`);
    // The agent's own tool with its own store, in a process of its own: its client is never closed.
    writeFileSync(path.join(tmp.dir, "propose.mjs"), `const { registerWriteProposalTool } = await import(${JSON.stringify(new URL("../../mongodbot-agent/dist/index.js", import.meta.url).href)});
let propose;
registerWriteProposalTool({ tool: () => (fn) => (propose = fn) }, { target: { projectId: "a".repeat(24), clusterName: "watched-cluster", databaseName: "shop" }, scratchDatabases: [], env: { MONGODB_URI: ${JSON.stringify(TEST_URI)}, MONGODB_DATABASE: "mongodbot" } });
process.stdout.write(await propose({ tool: "create-collection", arguments: JSON.stringify({ database: "shop", collection: "c" }), expectedEffect: "x" }), () => process.exit(0));
`);
    const proposed = () => {
      const run = spawnSync(process.execPath, [path.join(tmp.dir, "propose.mjs")], { encoding: "utf8", timeout: 30000, env: { PATH: "/usr/bin:/bin", HOME: tmp.dir } });
      assert.strictEqual(run.status, 0, run.stderr);
      return JSON.parse(run.stdout);
    };
    await client.connect();
    const db = client.db("mongodbot");
    const approvals = db.collection("write_approvals");
    const requests = db.collection("local_requests");
    await approvals.deleteMany({});
    await requests.deleteMany({});
    await db.collection("write_audit").deleteMany({});
    assert.strictEqual(proposed().status, "refused", "no runner has said it serves a chat page");
    const waiting = (_id, status, tool) => ({ _id, status, tool, arguments: { database: "shop", collection: "orders" }, expectedEffect: "x", proposedAt: new Date() });
    await approvals.insertMany([waiting("w-aaaaaaaaaaaa", "proposed", "create-index"), waiting("w-bbbbbbbbbbbb", "awaiting_approval", "drop-collection"), waiting("w-cccccccccccc", "executed", "drop-index")]);

    const runner = prepareRunner(tmp.dir, redirects({ mongodb: "./mongodb.mjs", "./localServer.mjs": "./local-server.mjs", "./runtime.mjs": "./runtime.mjs" }), { TELEGRAM_BOT_TOKEN: "9250:not-a-real-token" });
    writeFileSync(path.join(tmp.dir, "values.json"), JSON.stringify({ _telegram: "real", pollConfig: { chatId: "555", userId: "555" }, gateConfig: {}, telegramChatId: "555", invokeConfig: {}, agentEngineClientId: "local-stub", agentEngineClientSecret: "local-stub" }));
    const start = async (whileUp) => {
      child = spawn(process.execPath, runner.args, { env: runner.env, stdio: ["ignore", "pipe", "pipe"] });
      let printed = "";
      child.stdout.on("data", (chunk) => (printed += chunk));
      child.stderr.on("data", (chunk) => (printed += chunk));
      const exited = new Promise((resolve) => child.once("exit", resolve));
      const started = Date.now() + 60000;
      while (!/ started /.test(printed)) {
        assert.ok(Date.now() < started && child.exitCode === null, printed);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await whileUp();
      child.kill("SIGTERM");
      assert.strictEqual(await exited, 0, printed);
      return JSON.parse(/^queued (.*)$/m.exec(printed)[1]);
    };

    const told = await start(async () => {
      const unanswered = () => requests.countDocuments({ _id: /^l-real-/, status: { $in: ["pending", "running"] } });
      const until = Date.now() + 10000;
      while ((await unanswered()) > 0 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 200));
      const rows = Object.fromEntries((await requests.find({ _id: /^l-real-/ }).toArray()).map((row) => [row.tool, row]));
      assert.strictEqual(rows["atlas-local-list-deployments"].status, "done", rows["atlas-local-list-deployments"].result ?? "not answered");
      assert.match(rows["atlas-local-list-deployments"].result, /mongodbot-scratch-a: Running/);
      assert.strictEqual(rows.export.status, "refused");
      assert.match(rows.export.result, /downloaded on the local chat page, which this runner does not serve/);
      assert.deepStrictEqual(await requests.findOne({ _id: "runner" }), { _id: "runner", chatPage: false });
      assert.match(proposed().reason, /real Telegram bot has none/);
    });
    assert.strictEqual(told.length, 1, told.join("\n"));
    assert.match(told[0], /create-index \(w-aaaaaaaaaaaa\).*"_telegram": "stand-in"/s);
    assert.doesNotMatch(told[0], /drop-|orders/);
    const stored = Object.fromEntries((await approvals.find().toArray()).map((row) => [row._id, row]));
    assert.deepStrictEqual(Object.values(stored).map((row) => row.status).sort(), ["awaiting_approval", "executed", "refused"]);
    assert.match(stored["w-aaaaaaaaaaaa"].reason, /real Telegram bot/);
    assert.strictEqual(await db.collection("write_audit").countDocuments({ writeId: "w-aaaaaaaaaaaa", event: "refused" }), 1);
    assert.deepStrictEqual(await start(async () => {}), told, "the owner is told once");
    await approvals.deleteMany({});

    const standIn = tempDir();
    try {
      await startedPage(standIn);
    } finally {
      standIn.remove();
    }
    assert.strictEqual(proposed().status, "proposed", "with the chat page served the proposal is recorded");
    await approvals.deleteMany({});
  } finally {
    if (child && child.exitCode === null) child.kill("SIGKILL");
    await client.close();
    tmp.remove();
  }
});

test("a changed catalogue starts the runner with writes off and one notice, and does not exit", { skip: skipStore ?? false, timeout: 200000 }, async () => {
  const tmp = tempDir();
  try {
    const agent = agentDirectory(tmp.dir);
    writeFileSync(path.join(tmp.dir, "mcp-tools.catalogue.json"), '{"tools":[]}\n');
    const extra = { "./config.mjs": "./config.mjs" };
    for (const round of [1, 2]) {
      const page = await startedPage(tmp, { extra });
      assert.strictEqual(page.notices.length, 1, "start " + round + ": " + page.notices.join("\n"));
      assert.match(page.notices[0], /started without writes.*pnpm run local:pin-catalogue/s);
      assert.match(page.view.writeWarning, /writes are off/i);
      if (round === 1) rmSync(path.join(tmp.dir, "bin"), { recursive: true });
    }
    assert.ok(existsSync(path.join(agent, "mcp-tools.catalogue.json")));
    assert.ok(!existsSync(path.join(tmp.dir, "agentengine-ran")), "the runner ran the CLI");
  } finally {
    tmp.remove();
  }
});

test("a runner that starts while the app container mounts the checkout turns writes off and says so once", { skip: skipStore ?? false, timeout: 120000 }, async () => {
  const tmp = tempDir();
  try {
    const containers = stackContainers(tmp.dir, { appSource: path.resolve(import.meta.dirname, "../../../agents/mongodbot") });
    const page = await startedPage(tmp, { containers });
    assert.strictEqual(page.notices.length, 1, page.notices.join("\n"));
    assert.match(page.notices[0], /turned writes off, because the container mongodbot-app-1 mounts /);
    assert.ok(existsSync(path.join(tmp.dir, "writes-off")));
  } finally {
    tmp.remove();
  }
});

// A state store that holds nothing and takes everything: enough for a runner to start and go on.
const EMPTY_STORE = `
const cursor = () => ({ sort() { return this; }, limit() { return this; }, project() { return this; }, toArray: async () => [] });
export class MongoClient {
  async connect() {}
  async close() {}
  db() {
    return {
      collection() {
        const present = [];
        let ended;
        const closed = new Promise((resolve) => (ended = resolve));
        return {
          createIndex: async (key) => void present.push({ key }),
          indexes: async () => present,
          find: cursor,
          findOne: async () => null,
          findOneAndUpdate: async () => null,
          insertOne: async () => ({ insertedId: "1" }),
          updateOne: async () => ({ matchedCount: 0, modifiedCount: 0 }),
          updateMany: async () => ({ matchedCount: 0, modifiedCount: 0 }),
          replaceOne: async () => ({ matchedCount: 0 }),
          deleteOne: async () => ({ deletedCount: 0 }),
          deleteMany: async () => ({ deletedCount: 0 }),
          watch: () => ({ tryNext: async () => null, close: async () => ended(), async *[Symbol.asyncIterator]() { await closed; } }),
        };
      },
    };
  }
}
export const BSON = { EJSON: {} };
`;

// No request leaves the runner: the memory server is answered here, and anything else is only written down.
const FAKE_NETWORK = `
import { appendFileSync } from "node:fs";
import { CANARY } from ${JSON.stringify(new URL("./memoryHealth.mjs", import.meta.url).href)};
globalThis.fetch = async (input, request = {}) => {
  const url = String(input);
  appendFileSync(process.env.FAKE_NETWORK_LOG, JSON.stringify({ url, body: request.body ? JSON.parse(request.body) : null }) + "\\n");
  const answer = (status, body) => new Response(JSON.stringify(body), { status });
  if (!url.startsWith("http://127.0.0.1:49999/")) throw new TypeError("fetch failed");
  if (url.endsWith("/retrieval/semantic")) return answer(200, { memories: JSON.parse(request.body).user_id === "mongodbot-health" ? [{ id: "1", content: CANARY }] : [] });
  if (url.endsWith("/stm/turns")) return answer(201, { acknowledged: true });
  return answer(200, {});
};
`;

for (const canary of [true, false]) {
  test("a started runner keeps its record of what must be sent, and " + (canary ? "writes the memory canary when values.json switches it on" : "writes no memory canary unless values.json switches it on"), { timeout: 120000 }, async (t) => {
    const tmp = tempDir();
    let child;
    t.after(async () => {
      if (child?.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await new Promise((resolve) => child.once("exit", resolve));
      }
      tmp.remove();
    });
    writeFileSync(path.join(tmp.dir, "fake-mongodb.mjs"), EMPTY_STORE);
    writeFileSync(path.join(tmp.dir, "fake-network.mjs"), FAKE_NETWORK);
    const containers = stackContainers(tmp.dir);
    const composeDir = containers[0].workingDir;
    containers.push({ ...containers[1], id: "mongodbot-memory-server-1", name: "/mongodbot-memory-server-1", service: "memory-server", user: "app-user", mounts: [{ Type: "bind", Source: path.join(composeDir, "memory-config.yaml"), Destination: "/etc/agentic/memory-config/memory-config.yaml", RW: false }], ports: { "8081/tcp": [{ HostIp: "127.0.0.1", HostPort: "49999" }] } });
    const network = path.join(tmp.dir, "network.log");
    writeFileSync(network, "");
    const runner = prepareRunner(tmp.dir, HOOK + 'await import("./fake-network.mjs");\n', { FAKE_NETWORK_LOG: network, TELEGRAM_BOT_TOKEN: "1:fake" }, containers);
    // With a real bot named, no chat page listens; the stand-in for Node 10 runs no Function.
    writeFileSync(path.join(tmp.dir, "values.json"), JSON.stringify({ _telegram: "real", ...(canary ? { _memoryCanary: true } : {}), pollConfig: { chatId: "1" }, gateConfig: {}, telegramChatId: "1", invokeConfig: {}, agentEngineClientId: "local-stub", agentEngineClientSecret: "local-stub" }));
    child = spawn(process.execPath, runner.args, { env: runner.env, stdio: ["ignore", "pipe", "pipe"] });
    let printed = "";
    child.stdout.on("data", (chunk) => (printed += chunk));
    child.stderr.on("data", (chunk) => (printed += chunk));
    const deadline = Date.now() + 90000;
    while (!/ memory_search /.test(printed)) {
      assert.ok(Date.now() < deadline && child.exitCode === null, printed);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGTERM");
    assert.strictEqual(await exited, 0, printed);
    const asked = readFileSync(network, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const turns = asked.filter((call) => call.url.endsWith("/api/v1/stm/turns"));
    assert.deepStrictEqual(turns.map((call) => call.body.role), canary ? ["user", "assistant"] : [], printed);
    assert.strictEqual(existsSync(path.join(tmp.dir, "memory-canary.json")), canary);
    assert.ok(Number.isFinite(JSON.parse(readFileSync(path.join(tmp.dir, "expected.json"), "utf8")).at), printed);
    assert.doesNotMatch(printed, /expected_error|memory_canary_error/);
  });
}

test("with the agent app down the runner starts, serves the notice and what to do, takes no message, and goes on to the full start once the app is up", { timeout: 150000 }, async (t) => {
  const tmp = tempDir();
  let child;
  t.after(async () => {
    if (child?.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await new Promise((resolve) => child.once("exit", resolve));
    }
    tmp.remove();
  });
  const real = (name) => JSON.stringify(new URL(name, import.meta.url).href);
  writeFileSync(path.join(tmp.dir, "fake-mongodb.mjs"), EMPTY_STORE);
  writeFileSync(path.join(tmp.dir, "stand-in.mjs"), `import { createTelegramStandIn as real } from ${real("./telegramStandIn.mjs")};
export const createTelegramStandIn = (options) => real({ ...options, port: 0 });
`);
  writeFileSync(path.join(tmp.dir, "runtime.mjs"), `export const createRuntime = async () => ({ gateway: { port: 0, runMark: () => 0, runsSince: () => [], running: () => [] }, startDeliver: async () => {}, startSchedules() {}, scheduler: { lastWake: () => Date.now() }, stop: async () => {} });
`);
  const down = stackContainers(tmp.dir);
  down[0].state = "restarting";
  const runner = prepareRunner(tmp.dir, redirects({ mongodb: "./fake-mongodb.mjs", "./telegramStandIn.mjs": "./stand-in.mjs", "./runtime.mjs": "./runtime.mjs" }), {}, down);
  writeFileSync(path.join(tmp.dir, "health-state.json"), JSON.stringify({ refused: { cause: "access", address: "203.0.113.7" } }));
  postNotice(tmp.dir, "atlas_refused:1", "Runner notice: a notice left by the health check.");
  writeFileSync(path.join(tmp.dir, "chat-journal.json"), JSON.stringify([
    { seq: 1, at: 1, from: "bot", text: "yesterday's brief", messageId: 1, label: "finding", labelSettled: true },
    { seq: 2, at: 2, from: "owner", text: "left behind", messageId: 2, updateId: 2, date: 1, confirmed: false },
  ]), { mode: 0o600 });
  child = spawn(process.execPath, runner.args, { env: runner.env, stdio: ["ignore", "pipe", "pipe"] });
  let printed = "";
  child.stdout.on("data", (chunk) => (printed += chunk));
  child.stderr.on("data", (chunk) => (printed += chunk));
  const until = async (found) => {
    const deadline = Date.now() + 60000;
    for (;;) {
      const value = await found();
      if (value) return value;
      assert.ok(Date.now() < deadline && child.exitCode === null, printed);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  const chatUrl = path.join(tmp.dir, "chat-url");
  const address = new URL(await until(() => existsSync(chatUrl) && readFileSync(chatUrl, "utf8").trim()));
  const headers = { "X-MongoDBot-Token": address.hash.slice("#token=".length) };
  const view = async (at = address) => (await fetch(new URL("/ui/messages", at), { headers })).json();
  const first = await view();
  assert.deepStrictEqual(first.messages.slice(0, 2).map((m) => m.text), ["yesterday's brief", "left behind"]);
  const noticed = first.messages.filter((m) => m.label === "runner").map((m) => m.text);
  assert.strictEqual(noticed.length, 2, noticed.join("\n"));
  assert.ok(noticed.includes("Runner notice: a notice left by the health check."));
  assert.ok(noticed.some((text) => text.includes('begins "left behind"')));
  assert.match(first.writeWarning, /agent is not running.*cannot answer.*HTTP 403.*API access list.*203\.0\.113\.7/s);
  const sent = await fetch(new URL("/ui/send", address), { method: "POST", headers: { ...headers, Origin: address.origin, "Content-Type": "application/json" }, body: JSON.stringify({ text: "are you there?" }) });
  assert.strictEqual(sent.status, 503);
  assert.match((await sent.json()).detail, /agent is not running/);
  assert.ok(existsSync(path.join(tmp.dir, "heartbeat")), "the health check must not take the waiting runner for a hung one");
  assert.ok(existsSync(path.join(tmp.dir, "runner.pid")), "local:stop finds it");
  assert.doesNotMatch(printed, / started /);
  postNotice(tmp.dir, "atlas_refused:2", "Runner notice: a later one.");
  await until(async () => (await view()).messages.some((m) => m.text === "Runner notice: a later one."));

  writeFileSync(path.join(tmp.dir, "health-state.json"), JSON.stringify({ refused: null }));
  writeFakeDocker(path.join(tmp.dir, "bin"), stackContainers(tmp.dir));
  await until(() => / started /.test(printed));
  const again = new URL(readFileSync(chatUrl, "utf8").trim());
  assert.strictEqual(again.hash, address.hash, "an open page keeps its key");
  const up = await view(again);
  assert.ok(!/not running/.test(up.writeWarning ?? ""), up.writeWarning);
  assert.deepStrictEqual(up.messages.slice(0, 2).map((m) => m.text), ["yesterday's brief", "left behind"]);
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  assert.strictEqual(await exited, 0, printed);
});

test("with _telegramNotify the runner sends the setup line alone until confirmed, then a fixed line for each thing to tell, and the token stays out of its output", { timeout: 150000 }, async (t) => {
  const tmp = tempDir();
  let child;
  t.after(async () => {
    if (child?.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await new Promise((resolve) => child.once("exit", resolve));
    }
    tmp.remove();
  });
  const real = (name) => JSON.stringify(new URL(name, import.meta.url).href);
  const sentLog = path.join(tmp.dir, "telegram.log");
  writeFileSync(sentLog, "");
  writeFileSync(path.join(tmp.dir, "fake-mongodb.mjs"), EMPTY_STORE);
  writeFileSync(path.join(tmp.dir, "stand-in.mjs"), `import { createTelegramStandIn as real } from ${real("./telegramStandIn.mjs")};
export const createTelegramStandIn = (options) => real({ ...options, port: 0 });
`);
  writeFileSync(path.join(tmp.dir, "runtime.mjs"), `export const createRuntime = async () => ({ gateway: { port: 0, runMark: () => 0, runsSince: () => [], running: () => [] }, startDeliver: async () => {}, startSchedules() {}, scheduler: { lastWake: () => Date.now() }, stop: async () => {} });
`);
  // The fake Telegram: nothing addressed to api.telegram.org leaves this process.
  writeFileSync(path.join(tmp.dir, "fake-telegram.mjs"), `import { appendFileSync } from "node:fs";
const real = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (!String(url).startsWith("https://api.telegram.org/")) return real(url, init);
  appendFileSync(${JSON.stringify(sentLog)}, JSON.stringify(JSON.parse(init.body).text) + "\\n");
  return new Response('{"ok":true,"result":{}}');
};
`);
  const down = stackContainers(tmp.dir);
  down[0].state = "restarting";
  const runner = prepareRunner(tmp.dir, redirects({ mongodb: "./fake-mongodb.mjs", "./telegramStandIn.mjs": "./stand-in.mjs", "./runtime.mjs": "./runtime.mjs" }), {}, down);
  writeFileSync(path.join(tmp.dir, "secrets.env"), "TELEGRAM_BOT_TOKEN=1:fake-start-token\n");
  const values = JSON.parse(readFileSync(path.join(tmp.dir, "values.json"), "utf8"));
  writeFileSync(path.join(tmp.dir, "values.json"), JSON.stringify({ ...values, _telegramNotify: { chatId: "4242" } }));
  child = spawn(process.execPath, ["--import", pathToFileURL(path.join(tmp.dir, "fake-telegram.mjs")).href, ...runner.args], { env: runner.env, stdio: ["ignore", "pipe", "pipe"] });
  let printed = "";
  child.stdout.on("data", (chunk) => (printed += chunk));
  child.stderr.on("data", (chunk) => (printed += chunk));
  const until = async (found) => {
    const deadline = Date.now() + 60000;
    for (;;) {
      const value = await found();
      if (value) return value;
      assert.ok(Date.now() < deadline && child.exitCode === null, printed);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  const sent = () => readFileSync(sentLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  await until(() => sent().length === 1);
  assert.deepStrictEqual(sent(), [LINES.setup]);
  const chatUrl = path.join(tmp.dir, "chat-url");
  const address = new URL(await until(() => existsSync(chatUrl) && readFileSync(chatUrl, "utf8").trim()));
  const page = async () => (await (await fetch(new URL("/ui/messages", address), { headers: { "X-MongoDBot-Token": address.hash.slice("#token=".length) } })).json()).messages.map((m) => m.text);
  await until(async () => (await page()).some((text) => /local:confirm-telegram/.test(text)));

  const confirmed = spawnSync(process.execPath, [path.join(import.meta.dirname, "telegramNotify.mjs")], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: tmp.dir, MONGODBOT_LOCAL_DIR: tmp.dir } });
  assert.strictEqual(confirmed.status, 0, confirmed.stderr);
  postNotice(tmp.dir, "writes_off:1", "Runner notice: writes are off for sales_eu.");
  await until(() => sent().length === 2);
  writeFakeDocker(path.join(tmp.dir, "bin"), stackContainers(tmp.dir));
  await until(() => / started /.test(printed));
  postNotice(tmp.dir, "atlas_refused:1", "Runner notice: refused at 203.0.113.7.");
  await until(() => sent().length === 3);
  assert.deepStrictEqual(sent(), [LINES.setup, LINES.writes_off, LINES.refused]);
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  assert.strictEqual(await exited, 0, printed);
  assert.doesNotMatch(printed, /fake-start-token/);
});

test("a runner stopped while the agent app is down leaves no key and no pid file", { timeout: 90000 }, async (t) => {
  const tmp = tempDir();
  let child;
  t.after(() => {
    if (child?.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    tmp.remove();
  });
  writeFileSync(path.join(tmp.dir, "stand-in.mjs"), `import { createTelegramStandIn as real } from ${JSON.stringify(new URL("./telegramStandIn.mjs", import.meta.url).href)};
export const createTelegramStandIn = (options) => real({ ...options, port: 0 });
`);
  const runner = prepareRunner(tmp.dir, redirects({ "./telegramStandIn.mjs": "./stand-in.mjs" }), {}, []);
  child = spawn(process.execPath, runner.args, { env: runner.env, stdio: ["ignore", "pipe", "pipe"] });
  let printed = "";
  child.stdout.on("data", (chunk) => (printed += chunk));
  child.stderr.on("data", (chunk) => (printed += chunk));
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const chatUrl = path.join(tmp.dir, "chat-url");
  const deadline = Date.now() + 60000;
  while (!existsSync(chatUrl) || !/app_down/.test(printed)) {
    assert.ok(Date.now() < deadline && child.exitCode === null, printed);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill("SIGTERM");
  assert.strictEqual(await exited, 0, printed);
  assert.ok(!existsSync(chatUrl) && !existsSync(path.join(tmp.dir, "runner.pid")), printed);
});

test("the runner's shutdown ends the write gate's timer as well as its own", () => {
  const source = readFileSync(path.join(import.meta.dirname, "start.mjs"), "utf8");
  const shutdown = source.slice(source.indexOf("const stop = async (signal)"), source.indexOf('process.on("SIGTERM"'));
  assert.match(shutdown, /writes\?\.stop\(\)/);
  assert.ok(shutdown.indexOf("writes?.stop()") < shutdown.indexOf("await runtime.stop()"), "before the runtime waits for its runs");
});
