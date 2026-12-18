import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";

import { ATLAS_SERVER_TOOLS, LOCAL_DISABLED_TOOLS, LOCAL_OFF, LOCAL_READ_TOOLS, LOCAL_WRITE_TOOLS } from "./localScope.mjs";
import * as localServer from "./localServer.mjs";
const { createLocalServer } = localServer;
import { scratchDir } from "./testSupport.mjs";

// A stand-in for the server: it answers the three MCP methods and writes down how it was started.
const FAKE = `
import { appendFileSync } from "node:fs";
appendFileSync(process.env.FAKE_MARK, JSON.stringify({ pid: process.pid, env: process.env }) + "\\n");
// As the installed server does, it leaves out the accounted tools its settings disable; any other it lists regardless.
const disabled = process.env.MDB_MCP_DISABLED_TOOLS.split(",");
const accounted = JSON.parse(process.env.FAKE_ACCOUNTED);
const names = JSON.parse(process.env.FAKE_TOOLS).filter((name) => !(accounted.includes(name) && disabled.includes(name)));
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let at = buffer.indexOf("\\n"); at >= 0; at = buffer.indexOf("\\n")) {
    const message = JSON.parse(buffer.slice(0, at));
    buffer = buffer.slice(at + 1);
    if (message.id === undefined) continue;
    let result = { protocolVersion: "2025-06-18" };
    if (message.method === "tools/list") result = { tools: names.map((name) => ({ name })) };
    if (message.method === "tools/call") result = { content: [{ type: "text", text: "called " + message.params.name }], structuredContent: { pid: process.pid } };
    if (message.method === "tools/call" && message.params.name === "export") process.exit(3);
    const fill = message.method === "tools/call" ? message.params.arguments?.fill : undefined;
    if (fill) {
      const head = '{"jsonrpc":"2.0","id":' + message.id + ',"result":{"content":[{"type":"text","text":"';
      const piece = "x".repeat(64 * 1024);
      process.stdout.write(head);
      for (let sent = 0; sent < fill.size; sent += piece.length) process.stdout.write(piece);
      if (fill.end) process.stdout.write('"}]}}\\n');
      continue;
    }
    if (message.method === "tools/call" && message.params.name === "disconnect") result = { isError: process.env.FAKE_DISCONNECT === "refuse", content: [{ type: "text", text: "disconnect " + message.params.arguments.connectionId }], structuredContent: { pid: process.pid } };
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
  }
});
`;

const ACCOUNTED = [...LOCAL_READ_TOOLS, ...LOCAL_WRITE_TOOLS];

function fixture({ on = true, tools = ACCOUNTED, secrets = {}, env = {}, fake = {} } = {}) {
  const dir = scratchDir("local-server-");
  const entry = path.join(dir, "fake.mjs");
  const mark = path.join(dir, "starts");
  writeFileSync(entry, FAKE);
  const switchTo = (enabled) => writeFileSync(path.join(dir, "values.json"), JSON.stringify({ _localServer: { enabled } }));
  if (on !== null) switchTo(on);
  const server = createLocalServer({ runnerDir: dir, secrets, env: { PATH: process.env.PATH, ANTHROPIC_API_KEY: "sk-ant-not-for-the-server", MONGODB_URI: "mongodb://store", ...env }, entry, extraEnv: { FAKE_MARK: mark, FAKE_TOOLS: JSON.stringify(tools), FAKE_ACCOUNTED: JSON.stringify(ACCOUNTED), ...fake } });
  const starts = () => (existsSync(mark) ? readFileSync(mark, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);
  return { dir, server, starts, switchTo };
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("nothing is started unless values.json switches the server on", async () => {
  for (const values of [undefined, "{}", '{"_localServer":{}}', '{"_localServer":{"enabled":"true"}}', "not json"]) {
    const { dir, server, starts } = fixture({ on: null });
    if (values !== undefined) writeFileSync(path.join(dir, "values.json"), values);
    assert.equal(server.enabled(), false);
    assert.deepEqual(await server.call("list-connections", {}), { ok: false, text: LOCAL_OFF });
    assert.deepEqual(starts(), []);
  }
});

test("the server starts with the disabled list and only the settings meant for it", async (t) => {
  const { dir, server, starts } = fixture({ secrets: { apiClientId: "id-1", apiClientSecret: "secret-1" } });
  t.after(() => server.close());
  assert.equal((await server.call("list-connections", {})).ok, true);
  const [{ env }] = starts();
  assert.equal(env.MDB_MCP_READ_ONLY, "false");
  assert.equal(env.MDB_MCP_DISABLED_TOOLS, [...LOCAL_DISABLED_TOOLS, "atlas-connect-cluster"].join(","));
  assert.equal(env.MDB_MCP_TELEMETRY, "disabled");
  assert.equal(env.MDB_MCP_DISABLE_SERVER_SIDE_JS, "true");
  assert.equal(env.MDB_MCP_API_CLIENT_ID, undefined);
  assert.equal(env.DOCKER_HOST, "unix:///var/run/docker.sock");
  assert.equal(env.HOME, path.join(dir, "local-server", "home"));
  assert.equal(env.MDB_MCP_EXPORTS_PATH, path.join(dir, "local-server", "exports"));
  for (const name of ["ANTHROPIC_API_KEY", "MONGODB_URI", "MDB_MCP_CONNECTION_STRINGS"]) assert.equal(env[name], undefined, name);
  assert.equal(server.preconfigured(), false);
  assert.equal(server.hasAtlasCredential(), true);
});

test("an owner connection string reaches the server, and half an API credential does not", async (t) => {
  const { server, starts } = fixture({ secrets: { connectionString: "mongodb://owner", apiClientId: "id-1" }, env: { DOCKER_HOST: "unix:///run/user/1000/docker.sock" } });
  t.after(() => server.close());
  await server.call("list-connections", {});
  const [{ env }] = starts();
  assert.deepEqual(JSON.parse(env.MDB_MCP_CONNECTION_STRINGS), { preconfigured: "mongodb://owner" });
  assert.equal(env.MDB_MCP_API_CLIENT_ID, undefined);
  assert.equal(env.DOCKER_HOST, "unix:///run/user/1000/docker.sock");
  assert.equal(server.preconfigured(), true);
  assert.equal(server.hasAtlasCredential(), false);
});

test("a server that lists a tool nobody accounted for is stopped and nothing is called", async () => {
  const { server, starts } = fixture({ tools: [...ACCOUNTED, "drop-everything"] });
  await assert.rejects(server.call("list-connections", {}), /not accounted for \(drop-everything\)/);
  assert.equal(alive(starts()[0].pid), false);
  const disabled = fixture({ tools: [...ACCOUNTED, "insert-many"] });
  await assert.rejects(disabled.server.call("list-connections", {}), /insert-many/);
});

test("atlas-connect-cluster and what works on its connection go to a second server in read-only mode", async (t) => {
  const { dir, server, starts, switchTo } = fixture({ secrets: { apiClientId: "id-1", apiClientSecret: "secret-1", connectionString: "mongodb://owner" } });
  t.after(() => server.close());
  const own = (await server.call("list-connections", {})).structured.pid;
  assert.equal(starts().length, 1, "the second server starts only when it is needed");
  const there = (await server.call("atlas-connect-cluster", {})).structured.pid;
  assert.notEqual(there, own);
  const { env } = starts()[1];
  assert.deepEqual([env.MDB_MCP_READ_ONLY, env.MDB_MCP_API_CLIENT_ID, env.MDB_MCP_API_CLIENT_SECRET, env.MDB_MCP_CONNECTION_STRINGS], ["true", "id-1", "secret-1", undefined]);
  assert.equal(env.DOCKER_HOST, "unix://" + path.join(dir, "local-server", "atlas", "no-docker"));
  assert.equal(env.MDB_MCP_EXPORTS_PATH, path.join(dir, "local-server", "atlas", "exports"));
  assert.deepEqual(ACCOUNTED.filter((name) => !env.MDB_MCP_DISABLED_TOOLS.split(",").includes(name)).sort(), ATLAS_SERVER_TOOLS.toSorted());
  server.remember("c-atlas", { kind: "atlas" });
  server.remember("c-own", { kind: "scratch" });
  assert.equal((await server.call("mongodb-logs", { connectionId: "c-atlas" })).structured.pid, there);
  assert.equal((await server.call("mongodb-logs", { connectionId: "c-own" })).structured.pid, own);
  assert.equal((await server.call("atlas-local-list-deployments", {})).structured.pid, own);
  assert.deepEqual([...server.connections().keys()].sort(), ["c-atlas", "c-own"]);
  server.forget("c-atlas");
  assert.deepEqual([...server.connections().keys()], ["c-own"]);
  switchTo(false);
  assert.deepEqual(await server.call("atlas-connect-cluster", {}), { ok: false, text: LOCAL_OFF });
  assert.deepEqual([alive(own), alive(there)], [false, false]);
});

test("switching it off stops the child, and its connections end with it", async (t) => {
  const { server, starts, switchTo } = fixture();
  t.after(() => server.close());
  const first = await server.call("list-connections", {});
  server.remember("c-1", { kind: "scratch" });
  assert.deepEqual([...server.connections().keys()], ["c-1"]);
  switchTo(false);
  assert.deepEqual(await server.call("list-connections", {}), { ok: false, text: LOCAL_OFF });
  assert.equal(alive(first.structured.pid), false);
  switchTo(true);
  await server.call("list-connections", {});
  assert.equal(starts().length, 2);
  assert.deepEqual([...server.connections().keys()], []);
});

test("a child that dies fails the call and is started again for the next one", async (t) => {
  const { server, starts } = fixture();
  t.after(() => server.close());
  await assert.rejects(server.call("export", {}), /stopped/);
  assert.equal((await server.call("list-connections", {})).ok, true);
  assert.equal(starts().length, 2);
});

test("a cut closes that connection in the child that holds it, and the connection is forgotten", async (t) => {
  const { server, starts } = fixture();
  t.after(() => server.close());
  const first = await server.call("list-connections", {});
  server.remember("c-1", { kind: "scratch" });
  server.remember("c-2", { kind: "scratch" });
  assert.deepEqual(await server.cut("c-1"), { how: "closed" });
  assert.deepEqual([...server.connections().keys()], ["c-2"]);
  assert.equal(alive(first.structured.pid), true, "the child and its other connections go on");
  assert.equal(starts().length, 1);
});

test("a cut the server does not accept ends the child instead, so the read cannot go on, and the next call starts it again", async (t) => {
  const { server, starts } = fixture({ fake: { FAKE_DISCONNECT: "refuse" } });
  t.after(() => server.close());
  const first = await server.call("list-connections", {});
  server.remember("c-1", { kind: "scratch" });
  assert.deepEqual(await server.cut("c-1"), { how: "restarted" });
  assert.equal(alive(first.structured.pid), false);
  assert.deepEqual([...server.connections().keys()], []);
  assert.equal((await server.call("list-connections", {})).ok, true);
  assert.equal(starts().length, 2);
});

test("a cut of a connection of the owner's cluster goes to the server that holds it, and leaves the other child alone", async (t) => {
  const { server } = fixture({ secrets: { apiClientId: "id-1", apiClientSecret: "secret-1" } });
  t.after(() => server.close());
  const own = await server.call("list-connections", {});
  const atlas = await server.call("atlas-connect-cluster", {});
  server.remember("a-1", { kind: "atlas" });
  assert.deepEqual(await server.cut("a-1"), { how: "closed" });
  assert.equal(alive(own.structured.pid), true);
  assert.equal(alive(atlas.structured.pid), true);
  assert.equal([...server.connections().keys()].length, 0);
});

// The installed server itself, with a socket of ours in Docker's place and an API address nothing answers on.
test("the installed server, with the disabled list, offers only the local reads and the three gated writes", async (t) => {
  const dir = scratchDir("local-real-");
  const socket = path.join(dir, "d.sock");
  let asked = 0;
  const docker = net.createServer((connection) => {
    asked++;
    connection.destroy();
  });
  await new Promise((resolve) => docker.listen(socket, resolve));
  mkdirSync(path.join(dir, "runner"));
  writeFileSync(path.join(dir, "runner", "values.json"), '{"_localServer":{"enabled":true}}');
  const server = createLocalServer({ runnerDir: path.join(dir, "runner"), secrets: { apiClientId: "scratch-fake", apiClientSecret: "scratch-fake" }, env: { PATH: process.env.PATH, DOCKER_HOST: "unix://" + socket }, extraEnv: { MDB_MCP_API_BASE_URL: "http://127.0.0.1:9/", MDB_MCP_ASSISTANT_BASE_URL: "http://127.0.0.1:9/" } });
  t.after(async () => {
    await server.close();
    docker.close();
  });
  const tools = await server.tools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ACCOUNTED.toSorted());
  assert.deepEqual(tools.filter((tool) => tool.annotations?.readOnlyHint !== true).map((tool) => tool.name).sort(), ["atlas-local-create-deployment", "atlas-local-delete-deployment"]);
  const listed = await server.call("atlas-local-list-deployments", {});
  assert.equal(listed.ok, false);
  assert.ok(asked > 0, "the server did not use the Docker socket it was given");
  await assert.rejects(server.call("insert-many", {}), /Tool insert-many not found/);
});

// The installed server against a stand-in for the Atlas API, on this machine: what it asks Atlas to create when
// atlas-connect-cluster runs. The address it is told to connect to answers nothing.
test("the temporary database user that atlas-connect-cluster asks Atlas for can only read", { timeout: 60_000 }, async (t) => {
  const dir = scratchDir("local-atlas-");
  const asked = [];
  let user;
  const created = new Promise((resolve) => (user = resolve));
  const atlas = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const at = new URL(req.url, "http://atlas").pathname;
      asked.push(req.method + " " + at);
      const answer = (value, status = 200) => res.writeHead(status, { "Content-Type": "application/vnd.atlas.2025-03-12+json" }).end(JSON.stringify(value));
      if (at.endsWith("/token")) return res.writeHead(200, { "Content-Type": "application/json" }).end('{"access_token":"stand-in","token_type":"Bearer","expires_in":3600}');
      if (at.endsWith("/databaseUsers")) {
        user(JSON.parse(body));
        return answer({}, 201);
      }
      if (/\/clusters\/[^/]+$/.test(at)) return answer({ id: "c".repeat(24), name: "Cluster0", stateName: "IDLE", paused: false, connectionStrings: { standard: "mongodb://127.0.0.1:9" }, replicationSpecs: [{ regionConfigs: [{ providerName: "AWS", electableSpecs: { instanceSize: "M10" } }] }] });
      if (at.endsWith("/ipinfo")) return answer({ currentIpv4Address: "192.0.2.7" });
      if (at.endsWith("/accessList")) return answer({ results: [] }, req.method === "POST" ? 201 : 200);
      return answer({ id: "a".repeat(24), name: "stand-in" });
    });
  });
  await new Promise((resolve) => atlas.listen(0, "127.0.0.1", resolve));
  writeFileSync(path.join(dir, "values.json"), '{"_localServer":{"enabled":true}}');
  const base = "http://127.0.0.1:" + atlas.address().port + "/";
  const server = createLocalServer({ runnerDir: dir, secrets: { apiClientId: "scratch-fake", apiClientSecret: "scratch-fake", connectionString: "mongodb://127.0.0.1:9/?directConnection=true" }, env: { PATH: process.env.PATH, DOCKER_HOST: "unix://" + path.join(dir, "none.sock") }, extraEnv: { MDB_MCP_API_BASE_URL: base, MDB_MCP_ASSISTANT_BASE_URL: base } });
  let call;
  t.after(async () => {
    await server.close();
    await call;
    atlas.closeAllConnections();
    atlas.close();
  });
  call = server.call("atlas-connect-cluster", { projectId: "a".repeat(24), clusterName: "Cluster0", connectionType: "standard" }).then((answer) => answer.text, (error) => error.message);
  const sent = await Promise.race([created, call.then((text) => assert.fail("no user was asked for: " + text + " | " + asked.join(", ")))]);
  assert.deepEqual(sent.roles, [{ roleName: "readAnyDatabase", databaseName: "admin" }]);
  assert.deepEqual(sent.scopes, [{ type: "CLUSTER", name: "Cluster0" }]);
  const hours = (Date.parse(sent.deleteAfterDate) - Date.now()) / 3_600_000;
  assert.ok(hours > 3.9 && hours <= 4, String(hours));
});

const MIB = 1024 * 1024;
const wrote = /^The local MongoDB MCP server wrote more than 16 MiB on one line, so the runner stopped it and every connection it held ended\. Connect again and ask for less/;

test("a line of 32 MiB with no line end is refused with the reason, in time, and the next call starts the server again", async (t) => {
  const { server, starts } = fixture();
  t.after(() => server.close());
  await server.call("list-connections", {});
  server.remember("c-1", { kind: "scratch" });
  const [{ pid }] = starts();
  const began = performance.now();
  await assert.rejects(server.call("mongodb-logs", { fill: { size: 32 * MIB, end: false } }, { timeoutMs: 5000 }), (error) => wrote.test(error.message) && error.message.length < 300);
  assert.ok(performance.now() - began < 4000, "refused in " + Math.round(performance.now() - began) + " ms");
  for (let tries = 0; tries < 100 && alive(pid); tries++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(alive(pid), false, "the server that wrote it was ended");
  assert.deepEqual([...server.connections().keys()], []);
  assert.equal((await server.call("list-connections", {})).ok, true);
  assert.equal(starts().length, 2);
});

test("a line of 32 MiB that does end is refused the same way, and a line of 8 MiB is read", async (t) => {
  const { server } = fixture();
  t.after(() => server.close());
  await assert.rejects(server.call("mongodb-logs", { fill: { size: 32 * MIB, end: true } }, { timeoutMs: 5000 }), (error) => wrote.test(error.message));
  const read = await server.call("mongodb-logs", { fill: { size: 8 * MIB, end: true } }, { timeoutMs: 20000 });
  assert.equal(read.ok, true);
  assert.equal(read.text.length, 8 * MIB);
});

test("the line reader gives the same lines however the text is cut into pieces, and ends a line over its bound", () => {
  const text = ["a", "", "b c", "d\r", '{"x":1}', "last"].join("\n") + "\n";
  const expected = text.split("\n").slice(0, -1);
  for (const size of [1, 2, 3, 5, 7, text.length]) {
    const lines = [];
    const read = localServer.linesOf((line) => lines.push(line), () => assert.fail("not too long"), 10);
    for (let at = 0; at < text.length; at += size) read(text.slice(at, at + size));
    assert.deepEqual(lines, expected, "pieces of " + size);
  }
  const lines = [];
  let refused = 0;
  const read = localServer.linesOf((line) => lines.push(line), () => refused++, 5);
  read("12345\n123");
  read("456\nafter\n");
  read("more\n");
  assert.deepEqual([lines, refused], [["12345"], 1]);
  const exact = [];
  const edge = localServer.linesOf((line) => exact.push(line), () => assert.fail("a line of exactly the bound is read"), 5);
  edge("1234");
  edge("5\n");
  assert.deepEqual(exact, ["12345"]);
});

test("the line reader reads a line of 32 MiB in pieces of 64 KiB, and 200,000 short lines in one piece, each in under a second", () => {
  const piece = "x".repeat(64 * 1024);
  const lines = [];
  const read = localServer.linesOf((line) => lines.push(line.length), () => assert.fail("not too long"), 64 * MIB);
  const began = performance.now();
  for (let sent = 0; sent < 32 * MIB; sent += piece.length) read(piece);
  read("\n");
  assert.deepEqual(lines, [32 * MIB]);
  assert.ok(performance.now() - began < 1000, "took " + Math.round(performance.now() - began) + " ms");
  const many = [];
  const again = localServer.linesOf((line) => many.push(line.length), () => assert.fail("not too long"));
  const text = "abcde\n".repeat(200000);
  const start = performance.now();
  again(text);
  assert.equal(many.length, 200000);
  assert.ok(performance.now() - start < 1000, "took " + Math.round(performance.now() - start) + " ms");
});

test("the server file the runner launches is the one the package declares as its bin", () => {
  const entry = localServer.serverEntry();
  const root = entry.slice(0, entry.lastIndexOf(path.join("node_modules", "mongodb-mcp-server") + path.sep)) + path.join("node_modules", "mongodb-mcp-server");
  const { bin } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  assert.equal(entry, path.join(root, bin["mongodb-mcp-server"]));
});
