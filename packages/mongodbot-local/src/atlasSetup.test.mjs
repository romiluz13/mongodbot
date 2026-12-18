import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { allowAddress, atlasPlan, provisionAtlas } from "./atlasSetup.mjs";

const GROUP = "64a1f3c2e8b94d0012c7a5e1";

// The answers have the shapes of the Atlas Administration API's specification.
function fakeAtlasCli({ configs = [], accounts = [], fail } = {}) {
  const calls = [];
  const run = (command, args) => {
    const name = args[2];
    const file = args.indexOf("--file");
    calls.push({ name, args, body: file < 0 ? undefined : JSON.parse(readFileSync(args[file + 1], "utf8")) });
    if (fail === name) return { status: 1, stdout: "", stderr: "Error: HTTP 403 Forbidden: user is not allowed" };
    const answer = {
      listGroupMcpConfigs: { results: configs },
      createGroupMcpConfig: { mcpConfigId: "cfg-1", clientId: "mcp-client", mcpConfigName: "mongodbot-read", ipAccessList: [] },
      createGroupMcpSecret: { id: "s1", secret: "mcp-secret" },
      listGroupServiceAccounts: { results: accounts },
      createGroupServiceAccount: { clientId: "sa-client", name: "mongodbot-checks", secrets: [{ id: "s2", secret: "sa-secret" }] },
      createGroupSecret: { id: "s3", secret: "sa-secret-2" },
    }[name];
    return { status: 0, stdout: JSON.stringify(answer ?? {}), stderr: "" };
  };
  return { run, calls };
}
async function provision(cli, over = {}) {
  const saved = [];
  const result = await provisionAtlas({ groupId: GROUP, have: {}, run: cli.run, save: (who, pair) => saved.push([who, pair]), ...over });
  return { saved, result };
}
const names = (cli) => cli.calls.map((call) => call.name);

test("the plan names what will be created, with its roles, before anything is", () => {
  const text = atlasPlan({ groupId: GROUP }).join("\n");
  assert.match(text, /mongodbot-read.*GROUP_DATA_ACCESS_READ_ONLY/);
  assert.match(text, /mongodbot-checks.*GROUP_READ_ONLY, GROUP_OBSERVABILITY_VIEWER, GROUP_CLUSTER_LOG_VIEWER/);
});

test("on an empty project it creates a read-only configuration and a reader, and saves each secret as soon as it exists", async () => {
  const cli = fakeAtlasCli();
  const { saved } = await provision(cli);
  assert.deepStrictEqual(names(cli), ["listGroupMcpConfigs", "createGroupMcpConfig", "createGroupMcpSecret", "listGroupServiceAccounts", "createGroupServiceAccount"]);
  assert.deepStrictEqual(cli.calls[1].body, { mcpConfigName: "mongodbot-read", roles: ["GROUP_DATA_ACCESS_READ_ONLY"] });
  assert.deepStrictEqual(saved, [["agent", { clientId: "mcp-client", secret: "mcp-secret" }], ["reader", { clientId: "sa-client", secret: "sa-secret" }]]);
});

test("run again with both sign-ins saved, it creates nothing", async () => {
  const cli = fakeAtlasCli();
  await provision(cli, { have: { agent: { clientId: "a", secret: "s" }, reader: { clientId: "b", secret: "t" } } });
  assert.deepStrictEqual(names(cli), []);
});

test("an identity left by an interrupted run is reused, with a new secret and no second identity", async () => {
  const cli = fakeAtlasCli({ configs: [{ mcpConfigName: "mongodbot-read", mcpConfigId: "cfg-0", clientId: "old-mcp", roles: ["GROUP_DATA_ACCESS_READ_ONLY"] }], accounts: [{ name: "mongodbot-checks", clientId: "old-sa", roles: ["GROUP_READ_ONLY", "GROUP_OBSERVABILITY_VIEWER", "GROUP_CLUSTER_LOG_VIEWER"] }] });
  const { saved } = await provision(cli);
  assert.deepStrictEqual(names(cli), ["listGroupMcpConfigs", "createGroupMcpSecret", "listGroupServiceAccounts", "createGroupSecret"]);
  assert.deepStrictEqual(saved.map(([, pair]) => pair.clientId), ["old-mcp", "old-sa"]);
});

test("a configuration of that name that can write is not handed to the agent", async () => {
  const cli = fakeAtlasCli({ configs: [{ mcpConfigName: "mongodbot-read", mcpConfigId: "cfg-0", clientId: "old", roles: ["GROUP_OWNER"] }] });
  await assert.rejects(provision(cli), /mongodbot-read.*GROUP_OWNER/s);
  assert.deepStrictEqual(names(cli), ["listGroupMcpConfigs"]);
});

test("an address Atlas turns away is added to that sign-in's own access list", () => {
  const cli = fakeAtlasCli({ configs: [{ mcpConfigName: "mongodbot-read", mcpConfigId: "cfg-0", clientId: "mcp-client", roles: [], ipAccessList: [{ ipAddress: "198.51.100.1" }] }] });
  allowAddress({ groupId: GROUP, who: "agent", clientId: "mcp-client", address: "203.0.113.7", run: cli.run });
  allowAddress({ groupId: GROUP, who: "reader", clientId: "sa-client", address: "203.0.113.7", run: cli.run });
  const added = cli.calls.filter((call) => ["updateGroupMcpConfig", "createAccessList"].includes(call.name));
  assert.deepStrictEqual(added.map((call) => [call.name, call.body]), [["updateGroupMcpConfig", { ipAccessList: [{ ipAddress: "198.51.100.1" }, { ipAddress: "203.0.113.7" }] }], ["createAccessList", [{ ipAddress: "203.0.113.7" }]]]);
  assert.throws(() => allowAddress({ groupId: GROUP, who: "writer", clientId: "someone-else", address: "203.0.113.7", run: cli.run }), /no MCP configuration/);
});

test("a reader of that name with other roles is not given a secret", async () => {
  const cli = fakeAtlasCli({ accounts: [{ name: "mongodbot-checks", clientId: "old-sa", roles: ["GROUP_OWNER"] }] });
  await assert.rejects(provision(cli), /mongodbot-checks.*GROUP_OWNER/s);
  assert.ok(!names(cli).includes("createGroupSecret"));
});

test("without the right to create, it stops with what an administrator has to do", async () => {
  const cli = fakeAtlasCli({ fail: "createGroupMcpConfig" });
  await assert.rejects(provision(cli), /Project Owner[\s\S]*mongodbot-read[\s\S]*mongodbot-checks/);
});

test("asked for full control, it makes a second configuration with the owner role for the approved writes only", async () => {
  const cli = fakeAtlasCli();
  const { saved } = await provision(cli, { writer: true });
  assert.deepStrictEqual(saved.map(([who]) => who), ["agent", "reader", "writer"]);
  const made = cli.calls.filter((call) => call.name === "createGroupMcpConfig").map((call) => call.body);
  assert.deepStrictEqual(made, [{ mcpConfigName: "mongodbot-read", roles: ["GROUP_DATA_ACCESS_READ_ONLY"] }, { mcpConfigName: "mongodbot-write", roles: ["GROUP_OWNER"] }]);
  assert.match(atlasPlan({ groupId: GROUP, writer: true }).join("\n"), /mongodbot-write.*GROUP_OWNER.*Approve/s);
  assert.doesNotMatch(atlasPlan({ groupId: GROUP }).join("\n"), /mongodbot-write/);
});
