import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { createLocalGate, dockerInspector, dockerVolumeRemover } from "./localGate.mjs";
import { LOCAL_OFF, scopeLocalWrite } from "./localScope.mjs";
import { scratchDir } from "./testSupport.mjs";

const SCOPE = { target: { projectId: "a".repeat(24), clusterName: "Cluster0", databaseName: "shop" }, scratchDatabases: [] };
const NAME = "mongodbot-scratch-a";
const CREATE = "atlas-local-create-deployment";
const DELETE = "atlas-local-delete-deployment";
const CONNECT = "atlas-connect-cluster";
const record = (tool, args = tool === CONNECT ? {} : { deploymentName: NAME }) => scopeLocalWrite(SCOPE, tool, args);

// A deployment as the installed server makes it: its label, and the two anonymous volumes of its image (seen on a real deployment).
const DB_VOLUME = "d".repeat(64);
const CONFIG_VOLUME = "c".repeat(64);
const DEPLOYMENT = { "mongodb-atlas-local": "container" };
const volume = (name, at) => ({ Type: "volume", Name: name, Destination: at });
const MOUNTS = [volume(DB_VOLUME, "/data/db"), { Type: "bind", Source: "/etc/hosts", Destination: "/x" }, volume(CONFIG_VOLUME, "/data/configdb")];

const container = ({ name = NAME, id = "f".repeat(64), bound = "", published = "40123", mode = "bridge", running = true, labels = DEPLOYMENT, mounts = MOUNTS } = {}) => ({
  Id: id,
  Name: "/" + name,
  Config: { Labels: labels },
  State: { Running: running },
  HostConfig: { NetworkMode: mode, PortBindings: { "27017/tcp": [{ HostIp: "127.0.0.1", HostPort: bound }] } },
  NetworkSettings: { Ports: published === null ? {} : { "27017/tcp": [{ HostIp: "127.0.0.1", HostPort: published }] } },
  Mounts: mounts,
});

function fixture({ on = true, deployments = [{ name: NAME, state: "Running", mongodbVersion: "8.3.3" }], found = container(), credential = true, listFails = false, gated, deleted = { ok: true }, stays = false, inUse = [] } = {}) {
  const calls = [];
  const connections = new Map();
  const state = { on, deployments, found };
  const server = {
    enabled: () => state.on,
    hasAtlasCredential: () => credential,
    remember: (id, info) => connections.set(id, info),
    async call(tool, args) {
      calls.push([tool, args]);
      if (tool === "atlas-local-list-deployments") return listFails ? { ok: false, text: "no docker" } : { ok: true, structured: { deployments: state.deployments }, text: "" };
      if (tool === CONNECT) return { ok: true, structured: { connectionId: "c-atlas" }, text: "Connected with mongodb+srv://u:hunter2@cluster0.example.net" };
      if (tool === DELETE) {
        if (!stays) state.found = null;
        return { ok: deleted.ok, text: tool + " done" };
      }
      return { ok: true, text: tool + " done" };
    },
  };
  const inspect = async () => {
    if (state.found instanceof Error) throw state.found;
    return state.found;
  };
  const removed = [];
  const removeVolume = async (name) => {
    if (inUse.includes(name)) throw new Error("docker volume rm failed: volume is in use");
    removed.push(name);
  };
  const gate = createLocalGate({ server, gated, inspect, removeVolume });
  const sent = () => calls.filter(([tool]) => tool !== "atlas-local-list-deployments");
  return { gate, state, sent, connections, removed };
}

test("with the switch off every one of the three is refused and the server is not asked", async () => {
  for (const tool of [CREATE, DELETE, CONNECT]) {
    const { gate, sent } = fixture({ on: false });
    assert.deepEqual(await gate.inspect(record(tool)), { reason: LOCAL_OFF });
    assert.equal((await gate.execute(record(tool), "[]")).notRun, true);
    assert.deepEqual(sent(), []);
  }
});

test("a deployment is created only under a free name, and the card says what it is and costs", async () => {
  assert.match((await fixture().gate.inspect(record(CREATE))).reason, /a deployment named mongodbot-scratch-a already exists/);
  assert.match((await fixture({ deployments: [] }).gate.inspect(record(CREATE))).reason, /a container named mongodbot-scratch-a already exists/);
  const unread = await fixture({ listFails: true }).gate.inspect(record(CREATE));
  assert.equal(unread.unread, true);
  assert.equal((await fixture({ deployments: [], found: new Error("socket") }).gate.inspect(record(CREATE))).unread, true);
  const { gate, sent } = fixture({ deployments: [], found: null });
  const seen = await gate.inspect(record(CREATE));
  assert.deepEqual(seen.highlights.map((line) => line.label), ["Creates", "Cost"]);
  assert.match(seen.highlights[0].text, /quay\.io\/mongodb\/mongodb-atlas-local:9\.0\.9.*No sample data/);
  assert.match(seen.highlights[1].text, /Nothing is created in Atlas/);
  assert.deepEqual(await gate.execute(record(CREATE), seen.subject), { ok: true, text: CREATE + " done" });
  assert.deepEqual(sent(), [[CREATE, { deploymentName: NAME, imageTag: "9.0.9", loadSampleData: false }]]);
});

test("a deployment is deleted only when it is listed and publishes no port of the local stack", async () => {
  const refused = [
    [{ deployments: [] }, /no local deployment named mongodbot-scratch-a is listed/],
    [{ found: null }, /Docker has no container named/],
    [{ found: container({ bound: "27117", published: null, running: false }) }, /port 27117/],
    [{ found: container({ published: "27117" }) }, /port 27117/],
    [{ found: container({ mode: "host" }) }, /host network/],
    [{ found: container({ bound: "27000-27200" }) }, /port range/],
    [{ found: { ...container(), HostConfig: {}, NetworkSettings: {} } }, /no published port/],
    [{ found: container({ name: "mongodbot-mongodb-1" }) }, /another container/],
  ];
  for (const [options, reason] of refused) {
    const { gate, sent } = fixture(options);
    assert.match((await gate.inspect(record(DELETE))).reason, reason);
    assert.equal((await gate.execute(record(DELETE), "[]")).notRun, true);
    assert.deepEqual(sent(), []);
  }
  assert.equal((await fixture({ found: new Error("permission denied") }).gate.inspect(record(DELETE))).unread, true);
  const stack = createLocalGate({ server: { enabled: () => true, call: async () => ({ ok: true, structured: { deployments: [{ name: NAME }] } }) }, inspect: async () => container({ published: "27118" }), protectedPorts: [27117, 27118] });
  assert.match((await stack.inspect(record(DELETE))).reason, /port 27118/);
});

test("a delete runs only on the container and volumes the card showed", async () => {
  const { gate, state, sent, removed } = fixture();
  const seen = await gate.inspect(record(DELETE));
  assert.match(seen.highlights[0].text, /mongodbot-scratch-a \(Running, MongoDB 8\.3\.3\), container ffffffffffff, port 40123/);
  for (const changed of [container({ id: "e".repeat(64) }), container({ mounts: [volume("a".repeat(64), "/data/db"), volume(CONFIG_VOLUME, "/data/configdb")] })]) {
    state.found = changed;
    assert.match((await gate.execute(record(DELETE), seen.subject)).reason, /changed since it was reviewed/);
  }
  assert.deepEqual(sent(), []);
  assert.deepEqual(removed, []);
});

test("an approved scratch delete removes its two volumes, named on the card", async () => {
  const { gate, sent, removed } = fixture();
  const seen = await gate.inspect(record(DELETE));
  assert.deepEqual(seen.highlights.map((line) => line.label), ["Removes", "Removes data", "Cost"]);
  assert.equal(seen.highlights[1].text, "Its two Docker volumes are removed too: " + CONFIG_VOLUME + " and " + DB_VOLUME + ". The data in them cannot be recovered.");
  assert.deepEqual(removed, []);
  const outcome = await gate.execute(record(DELETE), seen.subject);
  assert.equal(outcome.ok, true);
  assert.deepEqual(removed, [CONFIG_VOLUME, DB_VOLUME]);
  assert.deepEqual(outcome.notes, ["Its two Docker volumes were removed: " + CONFIG_VOLUME + " and " + DB_VOLUME + "."]);
  assert.deepEqual(sent(), [[DELETE, { deploymentName: NAME }]]);
});

// Whatever else a container of a scratch name mounts, its volumes are left where they are.
test("the stack's volumes, and any volume that is not one of a scratch deployment's own two, are never removed", async () => {
  const stack = ["mongodbot_mongo-data", "mongodbot_mongo-config", "mongodbot_app-node-modules", "mongodbot_npm-cache"];
  const others = [
    ...stack.map((name) => ({ mounts: [volume(name, "/data/db"), volume(CONFIG_VOLUME, "/data/configdb")] })),
    { mounts: [volume(stack[0], "/data/db"), volume(stack[1], "/data/configdb")] },
    { mounts: [...MOUNTS, volume(stack[0], "/extra")] },
    { mounts: [...MOUNTS, volume("a".repeat(64), "/extra")] },
    { mounts: [volume(DB_VOLUME, "/data/db"), volume("a".repeat(64), "/somewhere")] },
    { mounts: [volume(DB_VOLUME, "/data/db")] },
    { mounts: [volume(DB_VOLUME, "/data/db"), volume(DB_VOLUME, "/data/configdb")] },
    { mounts: [volume("my-own-data", "/data/db"), volume("my-own-config", "/data/configdb")] },
    { mounts: [volume("D".repeat(64), "/data/db"), volume(CONFIG_VOLUME, "/data/configdb")] },
    { labels: {} },
    { labels: { "mongodb-atlas-local": "other" } },
    { labels: { "com.docker.compose.project": "mongodbot" } },
  ];
  for (const options of others) {
    const { gate, removed, sent } = fixture({ found: container(options) });
    const seen = await gate.inspect(record(DELETE));
    assert.deepEqual(seen.highlights.map((line) => line.label), ["Removes", "Data stays", "Cost"], JSON.stringify(options));
    assert.match(seen.highlights[1].text, /^Only the container is removed\. These Docker volumes stay on this machine: .*MongoDBot removes only the two volumes a scratch deployment was made with, and this is not that\.$/);
    assert.doesNotMatch(seen.highlights[1].text, /docker volume rm/);
    const outcome = await gate.execute(record(DELETE), seen.subject);
    assert.equal(outcome.ok, true);
    assert.deepEqual(outcome.notes, [seen.highlights[1].text]);
    assert.deepEqual(removed, [], JSON.stringify(options));
    assert.deepEqual(sent(), [[DELETE, { deploymentName: NAME }]]);
  }
});

test("volumes are left alone unless the delete answered and the container is gone, and a volume Docker keeps is named", async () => {
  for (const options of [{ deleted: { ok: false } }, { stays: true }]) {
    const { gate, removed } = fixture(options);
    const outcome = await gate.execute(record(DELETE), (await gate.inspect(record(DELETE))).subject);
    assert.deepEqual(removed, []);
    assert.match(outcome.notes.join(" "), new RegExp("Its Docker volumes were left alone.*" + CONFIG_VOLUME + " and " + DB_VOLUME));
  }
  const { gate, removed } = fixture({ inUse: [CONFIG_VOLUME] });
  const outcome = await gate.execute(record(DELETE), (await gate.inspect(record(DELETE))).subject);
  assert.equal(outcome.ok, true);
  assert.deepEqual(removed, [DB_VOLUME]);
  assert.match(outcome.notes.join(" "), new RegExp("Removed volume " + DB_VOLUME + "\\. Volume " + CONFIG_VOLUME + " was not removed \\(docker volume rm failed: volume is in use\\) and stays on this machine\\."));
});

test("docker is told to remove one anonymous volume without force, and is never asked to remove a named one", async () => {
  const dir = scratchDir("fake-docker-");
  const log = path.join(dir, "log");
  const script = `#!${process.execPath}
const { appendFileSync } = require("node:fs");
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), host: process.env.DOCKER_HOST, context: process.env.DOCKER_CONTEXT ?? null }) + "\\n");
if (process.argv.at(-1) === "${"a".repeat(64)}") { process.stderr.write("Error response from daemon: remove: volume is in use\\n"); process.exit(1); }
`;
  writeFileSync(path.join(dir, "docker"), script);
  chmodSync(path.join(dir, "docker"), 0o755);
  const remove = dockerVolumeRemover({ PATH: dir, DOCKER_CONTEXT: "remote" });
  for (const name of ["mongodbot_mongo-data", "mongodbot_mongo-config", "-f", "d".repeat(63), "d".repeat(64) + " mongodbot_mongo-data"]) await assert.rejects(remove(name), /only an anonymous volume/);
  assert.equal(existsSync(log), false, "docker was not run");
  await remove(DB_VOLUME);
  await assert.rejects(remove("a".repeat(64)), /volume is in use/);
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line))[0], { args: ["volume", "rm", "--", DB_VOLUME], host: "unix:///var/run/docker.sock", context: null });
});

test("a write whose server fails is reported as unknown, without credentials", async () => {
  const gate = createLocalGate({ server: { enabled: () => true, async call(tool) { if (tool === CREATE) throw new Error("lost mongodb://u:hunter2@127.0.0.1"); return { ok: true, structured: { deployments: [] } }; } }, inspect: async () => null });
  const outcome = await gate.execute(record(CREATE), (await gate.inspect(record(CREATE))).subject);
  assert.equal(outcome.ok, false);
  assert.match(outcome.text, /may or may not have run/);
  assert.doesNotMatch(outcome.text, /hunter2/);
});

test("atlas-connect-cluster needs the local server's own Atlas credential and goes through the access list check", async () => {
  assert.match((await fixture({ credential: false }).gate.inspect(record(CONNECT))).reason, /MDB_LOCAL_API_CLIENT_ID/);
  assert.match((await fixture().gate.inspect(record(CONNECT))).reason, /access list/);
  const around = [];
  const gated = {
    inspect: async () => ({ subject: "[]", highlights: [{ label: "Access list", text: "may add an address" }] }),
    async execute(entry, subject, run) {
      around.push("before");
      const outcome = await run();
      around.push("after");
      return { ...outcome, notes: ["Access list: no new entry from the MongoDB MCP server."] };
    },
  };
  const { gate, sent, connections } = fixture({ gated });
  const seen = await gate.inspect(record(CONNECT));
  assert.deepEqual(seen.highlights.map((line) => line.label), ["Creates", "Access list", "Tested live"]);
  // localServer.test.mjs holds the installed server to this role.
  assert.match(seen.highlights[0].text, /temporary database user with the role readAnyDatabase.*4 hours.*read-only mode/);
  assert.doesNotMatch(seen.highlights[0].text, /readWrite/);
  const outcome = await gate.execute(record(CONNECT), seen.subject);
  assert.deepEqual(around, ["before", "after"]);
  assert.equal(outcome.ok, true);
  assert.doesNotMatch(outcome.text, /hunter2/);
  assert.deepEqual(sent(), [[CONNECT, { projectId: "a".repeat(24), clusterName: "Cluster0", connectionType: "standard" }]]);
  assert.deepEqual(connections.get("c-atlas"), { kind: "atlas", what: "Atlas cluster Cluster0" });
});

test("docker is asked about one container by name, on the server's daemon, with nothing else in its environment", async () => {
  const dir = scratchDir("fake-docker-");
  const log = path.join(dir, "log");
  const script = `#!${process.execPath}
const { appendFileSync } = require("node:fs");
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), host: process.env.DOCKER_HOST, context: process.env.DOCKER_CONTEXT ?? null }) + "\\n");
const name = process.argv.at(-1);
if (name === "gone") { process.stderr.write("Error response from daemon: No such container: gone\\n"); process.exit(1); }
if (name === "broken") { process.stderr.write("permission denied\\n"); process.exit(1); }
process.stdout.write(JSON.stringify([{ Name: "/" + name }]));
`;
  writeFileSync(path.join(dir, "docker"), script);
  chmodSync(path.join(dir, "docker"), 0o755);
  const inspect = dockerInspector({ PATH: dir, DOCKER_CONTEXT: "remote" });
  assert.deepEqual(await inspect(NAME), { Name: "/" + NAME });
  assert.equal(await inspect("gone"), null);
  await assert.rejects(inspect("broken"), /permission denied/);
  assert.deepEqual(JSON.parse(readFileSync(log, "utf8").split("\n")[0]), { args: ["inspect", "--type", "container", "--", NAME], host: "unix:///var/run/docker.sock", context: null });
});
