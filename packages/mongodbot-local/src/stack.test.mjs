import assert from "node:assert";
import { existsSync, mkdirSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { memoryServerUrl, mountProblem, parseStatus, readStack, stackPaths } from "./stack.mjs";
import { inspectLine, stackContainers, tempDir, writeFakeDocker } from "./testSupport.mjs";

const status = (mongoUrl) => ({
  status: "running",
  services: [
    { name: "mongodb", status: "running", running: true, url: mongoUrl },
    { name: "playground", status: "running", running: true, url: "http://127.0.0.1:3000" },
  ],
  context: { project_id: "p-1" },
});

test("the stack's MongoDB must be the dev.yaml port 27117, and the runner connects to it directly", () => {
  assert.deepStrictEqual(parseStatus(status("mongodb://127.0.0.1:27117")), { projectId: "p-1", mongoUri: "mongodb://127.0.0.1:27117/?directConnection=true", playgroundUrl: "http://127.0.0.1:3000" });
  assert.throws(() => parseStatus(status("mongodb://127.0.0.1:27017")), /27117/);
  assert.throws(() => parseStatus(status("mongodb://127.0.0.1")), /27117/);
});

test("values.json cannot point the runner at another MongoDB", () => {
  const parsed = parseStatus(status("mongodb://127.0.0.1:27117"), { mongoUri: "mongodb://other.example:27017/" });
  assert.strictEqual(parsed.mongoUri, "mongodb://127.0.0.1:27117/?directConnection=true");
});

test("agentengine 0.1.126 names the playground service `ui`, and the runner still finds it", () => {
  // The shape of `agentengine dev status --json` on 0.1.126.
  const observed = {
    schema_version: "agentic.cli/v1",
    status: "ok",
    services: [
      { name: "app", status: "Up 42 seconds (healthy)", running: true },
      { name: "mongodb", status: "Up 22 minutes (healthy)", running: true, url: "mongodb://localhost:27117" },
      { name: "ui", status: "Up 10 minutes", running: true, url: "http://localhost:3000" },
    ],
    context: {},
  };
  assert.deepStrictEqual(parseStatus(observed, { projectId: "p-1" }), { projectId: "p-1", mongoUri: "mongodb://localhost:27117/?directConnection=true", playgroundUrl: "http://localhost:3000" });
  const stopped = { ...observed, services: observed.services.map((s) => (s.name === "ui" ? { ...s, running: false } : s)) };
  assert.throws(() => parseStatus(stopped, { projectId: "p-1" }), /not running/);
});

const withMemory = (service) => ({ services: [{ name: "mongodb", running: true, url: "mongodb://localhost:27117" }, service] });

test("the memory server's url is the running `memory-server` service of dev status, as http on loopback", () => {
  assert.strictEqual(memoryServerUrl(withMemory({ name: "memory-server", running: true, url: "http://localhost:49211" })), "http://localhost:49211");
  assert.strictEqual(memoryServerUrl(withMemory({ name: "memory-server", running: true, url: "127.0.0.1:49212" })), "http://127.0.0.1:49212");
  assert.strictEqual(memoryServerUrl(withMemory({ name: "memory-server", running: true, url: "tcp://127.0.0.1:49213" })), "http://127.0.0.1:49213");
  assert.strictEqual(memoryServerUrl(withMemory({ name: "memory-server", running: false, url: "http://localhost:49211" })), undefined);
  assert.strictEqual(memoryServerUrl(withMemory({ name: "memory-server", running: true })), undefined);
  assert.strictEqual(memoryServerUrl({}), undefined);
  assert.strictEqual(memoryServerUrl(undefined), undefined);
});

test("a memory server url that is not loopback is refused", () => {
  for (const url of ["http://memory.example.com:8081", "http://10.0.0.5:8081", "http://127.0.0.1@evil.example:8081", "http://localhost.evil.example:8081", "http://127.0.0.1:99999", "evil.example:8081"]) {
    assert.strictEqual(memoryServerUrl(withMemory({ name: "memory-server", running: true, url })), undefined, url);
  }
});

test("status is read from docker inspect and never runs agentengine", async (t) => {
  const tmp = tempDir();
  const before = process.env.PATH;
  t.after(() => {
    process.env.PATH = before;
    tmp.remove();
  });
  process.env.PATH = tmp.dir + ":/usr/bin:/bin";
  const ran = path.join(tmp.dir, "agentengine-ran");
  writeFileSync(path.join(tmp.dir, "agentengine"), "#!/bin/sh\n: > '" + ran + "'\n", { mode: 0o755 });
  const containers = stackContainers(tmp.dir);
  containers.push({ ...containers[2], id: "m1", service: "memory-server", user: "app-user", name: "/mongodbot-memory-server", ports: { "8081/tcp": [{ HostIp: "127.0.0.1", HostPort: "49211" }], "9090/tcp": null } });
  writeFakeDocker(tmp.dir, containers);
  const status = await readStack({ paths: stackPaths({ HOME: tmp.dir }) });
  assert.deepStrictEqual(parseStatus(status), { projectId: "p", mongoUri: "mongodb://127.0.0.1:27117/?directConnection=true", playgroundUrl: "http://127.0.0.1:3000" });
  assert.strictEqual(memoryServerUrl(status), "http://127.0.0.1:49211");
  assert.strictEqual(status.problem, null);
  assert.deepStrictEqual([status.running, status.total], [4, 4]);
  assert.ok(!existsSync(ran), "the CLI ran");
});

test("a container without a healthcheck is read: docker's format may not name a field such a container lacks", async () => {
  const formats = [];
  const run = async (cmd, args) => {
    if (args[0] === "ps") return "c1";
    formats.push(args[args.indexOf("--format") + 1]);
    return inspectLine({ ...stackContainers("/home/user")[2], health: "" });
  };
  const status = await readStack({ paths: stackPaths({ HOME: "/home/user" }), run });
  assert.deepStrictEqual([status.services[0].status, status.services[0].healthy], ["running", true]);
  assert.ok(!formats[0].includes(".State."), formats[0]);
});

test("the organisation the agent's memory is kept under is read beside the project id, and nothing else of the environment", async () => {
  const formats = [];
  const app = { ...stackContainers("/home/user")[2], service: "app", orgId: "000000000000000000000001" };
  const run = async (cmd, args) => {
    if (args[0] === "ps") return "c1";
    formats.push(args[args.indexOf("--format") + 1]);
    return JSON.stringify({ ...JSON.parse(inspectLine(app)), orgId: app.orgId });
  };
  const status = await readStack({ paths: stackPaths({ HOME: "/home/user" }), run });
  assert.deepStrictEqual(status.context, { project_id: "p", org_id: "000000000000000000000001" });
  assert.deepStrictEqual(formats[0].match(/eq \(index \(split \. "="\) 0\) "([A-Z_]+)"/g).map((found) => found.split('"').at(-2)), ["PROJECT_ID", "ORG_ID"]);
});

test("a stack with one service down still reads, and a stack with no container is not running", async () => {
  const paths = stackPaths({ HOME: "/home/user" });
  const containers = stackContainers("/home/user");
  containers[2].state = "exited";
  const read = (list) => readStack({ paths, run: async (cmd, args) => (args[0] === "ps" ? list.map((c) => c.id).join("\n") : list.map(inspectLine).join("\n")) });
  const status = await read(containers);
  assert.deepStrictEqual([status.running, status.total], [2, 3]);
  assert.throws(() => parseStatus(status), /not running: start it with `pnpm run local:stack`/);
  assert.deepStrictEqual((await read([])).services, []);
});

test("check refuses when the app container's bind source is not the stack copy", () => {
  const paths = stackPaths({ HOME: "/home/user" });
  assert.strictEqual(mountProblem(stackContainers("/home/user"), paths), null);
  assert.strictEqual(mountProblem([], paths), null);
  const trusted = path.join(paths.checkout, "agents/mongodbot");
  assert.match(mountProblem(stackContainers("/home/user", { appSource: trusted }), paths), /mongodbot-app-1 mounts .*agents\/mongodbot/);
  assert.match(mountProblem(stackContainers("/home/user", { appSource: path.dirname(paths.agentDir) }), paths), /mongodbot-app-1 mounts /);
  const elsewhere = stackContainers("/home/user");
  elsewhere[1].workingDir = path.join(trusted, ".agentengine");
  assert.match(mountProblem(elsewhere, paths), /mongodbot-mongodb-1 was not started from the stack copy/);
  const extra = stackContainers("/home/user");
  extra[1].mounts = [{ Type: "bind", Source: "/home/user/.ssh", Destination: "/x" }];
  assert.match(mountProblem(extra, paths), /mongodbot-mongodb-1 mounts \/home\/user\/\.ssh/);
  const others = [oeContainer(paths), memoryContainer(paths)];
  assert.strictEqual(mountProblem([...stackContainers("/home/user"), ...others], paths), null);
});

const beside = (paths, service, name, user, Source, Destination) => ({ ...stackContainers(path.resolve(paths.root, "../../.."))[2], id: name, name: "/" + name, service, user, mounts: [{ Type: "bind", Source: path.join(paths.composeDir, Source), Destination, RW: false }] });
const oeContainer = (paths) => beside(paths, "oe", "mongodbot-oe-1", "1001:1001", "oe-sandboxes", "/etc/agentic/oe-sandboxes");
const memoryContainer = (paths) => beside(paths, "memory-server", "mongodbot-memory-server", "app-user", "memory-config.yaml", "/etc/agentic/memory-config/memory-config.yaml");

test("a container whose restart policy is not no, or that has an extra capability or an unlisted volume, is a mount problem", () => {
  const paths = stackPaths({ HOME: "/home/user" });
  const changed = (at, edit) => {
    const list = stackContainers("/home/user");
    edit(list[at]);
    return mountProblem(list, paths) ?? "";
  };
  assert.match(changed(1, (c) => (c.restart = "on-failure")), /mongodbot-mongodb-1 has restart policy on-failure/);
  assert.match(changed(0, (c) => (c.capAdd = ["SYS_ADMIN"])), /mongodbot-app-1 .*capabilit/);
  assert.match(changed(0, (c) => (c.privileged = true)), /privileged/);
  assert.match(changed(0, (c) => (c.devices = [{ PathOnHost: "/dev/sda" }])), /device/);
  assert.match(changed(0, (c) => (c.pidMode = "host")), /PID/);
  assert.match(changed(0, (c) => (c.networkMode = "host")), /network/);
  assert.match(changed(0, (c) => (c.securityOpt = ["seccomp=unconfined"])), /security/);
  assert.match(changed(2, (c) => (c.user = "root")), /user/);
  assert.match(changed(2, (c) => (c.mounts = [{ Type: "volume", Name: "other", Destination: "/x", RW: true }])), /mongodbot-ui mounts the volume other/);
  assert.match(changed(1, (c) => (c.mounts[0].RW = false)), /mongodbot-mongodb-1 mounts/);
  assert.match(changed(0, (c) => (c.mounts[3].Source = "/home/user/.agentengine/mcp-oauth/abc")), /mongodbot-app-1 mounts .*abc/);
  assert.match(changed(2, (c) => (c.service = "extra")), /mongodbot-ui is not a container of this stack/);
  const writable = oeContainer(paths);
  writable.mounts[0].RW = true;
  assert.match(mountProblem([writable], paths), /mongodbot-oe-1 mounts/);
});

test("a dangling link at .agentengine/memory-config.yaml is flagged", (t) => {
  const tmp = tempDir();
  t.after(() => tmp.remove());
  const paths = stackPaths({ HOME: tmp.dir });
  const file = path.join(paths.composeDir, "memory-config.yaml");
  mkdirSync(paths.composeDir, { recursive: true });
  const problem = () => mountProblem([memoryContainer(paths)], paths) ?? "";
  writeFileSync(file, "x\n");
  assert.strictEqual(problem(), "");
  unlinkSync(file);
  symlinkSync(path.join(tmp.dir, "not-there"), file);
  assert.match(problem(), /memory-config\.yaml is a link/);
  unlinkSync(file);
  mkdirSync(file);
  assert.match(problem(), /memory-config\.yaml is not a plain file/);
  rmdirSync(file);
  rmdirSync(paths.composeDir);
  symlinkSync(path.join(tmp.dir, "elsewhere"), paths.composeDir);
  assert.match(problem(), /\.agentengine is a link/);
});

test("the stack copy has one fixed path, ending in the project's folder name", () => {
  const paths = stackPaths({ HOME: "/home/user" });
  assert.deepStrictEqual([paths.project, paths.agentDir], ["mongodbot", "/home/user/.local/share/mongodbot-stack/agents/mongodbot"]);
  assert.throws(() => stackPaths({ HOME: "/home/user", MONGODBOT_STACK_PROJECT: "../x" }), /project name/);
});
