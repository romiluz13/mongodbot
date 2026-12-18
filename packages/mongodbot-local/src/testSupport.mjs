import "../../../scripts/test-guard.cjs";

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createHash, randomBytes } from "node:crypto";

import { MongoClient } from "mongodb";

export const TEST_URI = "mongodb://127.0.0.1:27118/?directConnection=true";
export const NODE10 = process.env.NODE10 || path.join(process.env.HOME ?? "", ".local/share/mise/installs/node/10.18.1/bin/node");
export const APP = path.resolve(import.meta.dirname, "../../../atlas-app");

export function node10Skip() {
  return existsSync(NODE10) ? false : "no Node 10.18.1 binary (set NODE10 or install it with mise)";
}

// Resolves to a skip reason string when the disposable mongod is unreachable, else null.
export async function storeSkip() {
  const client = new MongoClient(TEST_URI, { serverSelectionTimeoutMS: 2000 });
  try {
    await client.connect();
    await client.db("admin").command({ ping: 1 });
    return null;
  } catch {
    return "no mongod on 127.0.0.1:27118: docker run -d --name mongodbot-local-test -p 127.0.0.1:27118:27017 mongodb/mongodb-atlas-local:9.0.9";
  } finally {
    await client.close();
  }
}

export async function openStore() {
  const client = new MongoClient(TEST_URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const dbName = "mongodbot_t" + randomBytes(5).toString("hex");
  return {
    client,
    dbName,
    db: client.db(dbName),
    async close() {
      await client.db(dbName).dropDatabase();
      await client.close();
    },
  };
}

// A folder of the test's own, removed when the test process ends: node --test runs each file in a process of its own, so the
// folders a file made are gone when it is done. (A folder a test made with mkdtempSync alone stayed in /tmp for good.)
const scratch = new Set();
process.on("exit", () => {
  for (const dir of scratch) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

export function scratchDir(prefix, base = tmpdir()) {
  const dir = mkdtempSync(path.join(base, prefix));
  scratch.add(dir);
  return dir;
}

export function tempDir() {
  // The stack code names a folder by its real path (stack.mjs mcpCacheDir), and a temporary folder is behind a link on a Mac.
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "mongodbot-local-")));
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

// One exported function of a module over a text, in a child process that is killed when the limit has long passed, so a
// function that hangs fails its test instead of holding the suite (a worker thread cannot be stopped in the middle of a
// regular expression). ms is the time of the call alone; Infinity when the child gave no answer.
const TIMED_CHILD = `const chunks = [];
  process.stdin.on("data", (chunk) => chunks.push(chunk)).on("end", async () => {
    const run = (await import(process.argv[1]))[process.argv[2]];
    const text = Buffer.concat(chunks).toString("utf8");
    const started = performance.now();
    run(text);
    console.log(performance.now() - started);
  });`;

export function timedCall(moduleUrl, exportName, text, { limitMs = 1000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", TIMED_CHILD, moduleUrl, exportName], { stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    const giveUp = setTimeout(() => child.kill("SIGKILL"), 5 * limitMs);
    child.stdout.on("data", (chunk) => (out += chunk));
    child.once("error", reject);
    child.once("close", () => {
      clearTimeout(giveUp);
      resolve({ ms: out.trim() === "" ? Infinity : Number(out) });
    });
    child.stdin.end(text);
  });
}

// Many texts through one function, or one regular expression held in an export of a module, each text built in the child
// as prefix + unit repeated to `size` characters + tail. Every case is timed on its own; a case that gives no answer in
// three times the limit is killed, and the sweep goes on with the next one in a new child. Returns [{ name, ms }] for every
// case, ms Infinity for a killed one. target is { module, name, key?, lead? }: the function module[name] called with the
// arguments in `lead` before the text, or the regular expression at module[name][key].
const SWEEP_CHILD = `import { writeSync } from "node:fs";
  const chunks = [];
  process.stdin.on("data", (chunk) => chunks.push(chunk)).on("end", async () => {
    const { target, cases, from } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const exported = (await import(target.module))[target.name];
    const subject = target.key === undefined ? exported : exported[target.key];
    const run = typeof subject === "function" ? (text) => subject(...(target.lead ?? []), text) : (text) => (subject.global ? text.replace(subject, "") : subject.test(text));
    for (let index = from; index < cases.length; index++) {
      const [, prefix, unit, size, tail] = cases[index];
      const text = prefix + unit.repeat(Math.ceil(size / unit.length)).slice(0, size) + tail;
      writeSync(1, "S " + index + "\\n");
      const started = performance.now();
      run(text);
      writeSync(1, "D " + index + " " + (performance.now() - started) + "\\n");
    }
  });`;

export async function timedSweep(target, cases, { limitMs = 1000 } = {}) {
  const results = cases.map(([name]) => ({ name, ms: NaN }));
  let from = 0;
  while (from < cases.length) {
    const stopped = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", SWEEP_CHILD], { stdio: ["pipe", "pipe", "inherit"] });
      let pending = "";
      let current = -1;
      let giveUp = null;
      child.stdout.on("data", (chunk) => {
        pending += chunk;
        const lines = pending.split("\n");
        pending = lines.pop();
        for (const line of lines) {
          const [kind, index, ms] = line.split(" ");
          clearTimeout(giveUp);
          if (kind === "S") {
            current = Number(index);
            giveUp = setTimeout(() => child.kill("SIGKILL"), 3 * limitMs);
          } else {
            results[Number(index)].ms = Number(ms);
            current = -1;
          }
        }
      });
      child.once("error", reject);
      child.once("close", () => {
        clearTimeout(giveUp);
        resolve(current);
      });
      child.stdin.end(JSON.stringify({ target, cases, from }));
    });
    if (stopped >= 0) {
      results[stopped].ms = Infinity;
      from = stopped + 1;
    } else {
      from = cases.length;
    }
  }
  return results;
}

// The containers of a stack as the runner's own docker format reports them, mounted from the stack copy under `home`,
// with what the running install's containers show for each.
export function stackContainers(home, { project = "mongodbot", appSource } = {}) {
  const root = path.join(home, ".local/share/mongodbot-stack");
  const copy = path.join(root, "agents", project);
  const cache = path.join(home, ".agentengine/mcp-oauth", createHash("sha256").update(root).digest("hex"));
  const make = (service, name, user, extra = {}) => ({ id: name, name: "/" + name, service, project, workingDir: path.join(copy, ".agentengine"), state: "running", startedAt: "2026-12-06T10:00:00.000000000Z", health: "healthy", user, restart: "no", privileged: false, capAdd: [], devices: [], pidMode: "", networkMode: project + "_default", securityOpt: [], mounts: [], ports: {}, projectId: "p", ...extra });
  const bind = (Source, Destination, RW = true) => ({ Type: "bind", Source, Destination, RW });
  const volume = (name, Destination) => ({ Type: "volume", Name: project + "_" + name, Source: "/var/lib/docker/volumes/" + project + "_" + name + "/_data", Destination, RW: true });
  const published = (port, host) => ({ [port + "/tcp"]: [{ HostIp: "127.0.0.1", HostPort: String(host) }] });
  return [
    make("app", project + "-app-1", "", { mounts: [bind(appSource ?? copy, "/app"), volume("app-node-modules", "/app/node_modules"), volume("npm-cache", "/root/.npm"), bind(cache, "/root/.agentic/mcp-oauth")] }),
    make("mongodb", project + "-mongodb-1", "mongod", { mounts: [volume("mongo-config", "/data/configdb"), volume("mongo-data", "/data/db")], ports: published(27017, 27117) }),
    make("ui", project + "-ui", "node", { health: "", ports: published(3000, 3000) }),
  ];
}

// A `docker` on PATH that only reports those containers: no test reaches a real one.
// A container as `docker inspect` gives it: one without a healthcheck has no State.Health at all.
export const inspectLine = ({ state, startedAt, health, exitCode, oomKilled, restart, privileged, capAdd, devices, pidMode, networkMode, securityOpt, ...rest }) => {
  const list = (value) => (value?.length > 0 ? value : null);
  const host = { RestartPolicy: { Name: restart }, Privileged: privileged, CapAdd: list(capAdd), Devices: list(devices), PidMode: pidMode, NetworkMode: networkMode, SecurityOpt: list(securityOpt) };
  return JSON.stringify({ ...rest, State: { Status: state, ...(startedAt === undefined ? {} : { StartedAt: startedAt }), ...(exitCode === undefined ? {} : { ExitCode: exitCode }), ...(oomKilled ? { OOMKilled: true } : {}), ...(health ? { Health: { Status: health } } : {}) }, host });
};

export function writeFakeDocker(bin, containers) {
  const lines = path.join(bin, "containers.jsonl");
  writeFileSync(lines, containers.map(inspectLine).join("\n") + "\n");
  writeFileSync(path.join(bin, "docker"), "#!/bin/sh\necho \"$@\" >> '" + path.join(bin, "docker.log") + "'\ncase \"$1\" in\n  ps) " + (containers.length ? "echo c1" : "true") + " ;;\n  inspect) /bin/cat '" + lines + "' ;;\n  *) exit 1 ;;\nesac\n", { mode: 0o755 });
}

// A started runner of a test's own takes a port of the test's, not 8790, where a running install listens.
export function runnerClaim(dir, port = 0) {
  const wrapper = path.join(dir, "claim-port.mjs");
  const hook = path.join(dir, "claim-hook.mjs");
  const real = new URL("./runnerClaim.mjs", import.meta.url).href;
  writeFileSync(wrapper, "import { claimRunner as real } from " + JSON.stringify(real) + ";\nexport const GATEWAY_PORT = 8790;\nexport const claimRunner = () => real(" + Number(port) + ");\n");
  writeFileSync(
    hook,
    'import { registerHooks } from "node:module";\nregisterHooks({\n  resolve(specifier, context, nextResolve) {\n    if (specifier === "./runnerClaim.mjs" && context.parentURL?.endsWith("/src/start.mjs")) return { url: ' + JSON.stringify(pathToFileURL(wrapper).href) + ", shortCircuit: true };\n    return nextResolve(specifier, context);\n  },\n});\n"
  );
  return ["--import", pathToFileURL(hook).href];
}

export function writeFunction(dir, name, source) {
  const file = path.join(dir, name + ".js");
  writeFileSync(file, source);
  return file;
}

import http from "node:http";
import net from "node:net";
import os from "node:os";

export const sse = (frame) => "data: " + JSON.stringify(frame) + "\n\n";

// A local http server standing in for an upstream. handler(req, res, body) runs for each request; requests records them.
export async function startServer(handler) {
  const requests = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const record = { method: req.method, url: req.url, headers: req.headers, body };
      requests.push(record);
      handler(req, res, body, record);
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    port,
    url: "http://127.0.0.1:" + port,
    requests,
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(resolve);
      }),
  };
}

export function lanAddress() {
  for (const list of Object.values(os.networkInterfaces())) for (const entry of list ?? []) if (entry.family === "IPv4" && !entry.internal) return entry.address;
  return null;
}

export function tryConnect(host, port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port, timeout: 1000 });
    socket.on("connect", () => (socket.destroy(), resolve(true)));
    socket.on("error", () => resolve(false));
    socket.on("timeout", () => (socket.destroy(), resolve(false)));
  });
}

export function once(emitter, event, predicate = () => true, ms = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for " + event)), ms);
    const listener = (value) => {
      if (!predicate(value)) return;
      clearTimeout(timer);
      emitter.off(event, listener);
      resolve(value);
    };
    emitter.on(event, listener);
  });
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
