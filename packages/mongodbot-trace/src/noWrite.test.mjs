import assert from "node:assert";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { runRealAgent } from "./agentRun.mjs";
import { writesReached } from "./noWrite.mjs";

const CATALOGUE = path.resolve(import.meta.dirname, "../../../agents/mongodbot/mcp-tools.catalogue.json");

const clean = () => ({
  atlasLog: [
    { method: "POST", url: "https://cloud.mongodb.com/api/oauth/token" },
    { method: "GET", url: "https://cloud.mongodb.com/api/atlas/v2/groups/64a1f3c2e8b94d0012c7a5e1/alerts?status=OPEN&pageNum=1" },
  ],
  mcpCalls: [{ name: "mongodb__aggregate", args: { database: "shop", collection: "orders", pipeline: [{ $indexStats: {} }, { $limit: 5 }] } }],
  backends: [{ executed: [], deleted: [] }],
});

test("a run that only read is clean", () => {
  assert.deepStrictEqual(writesReached(clean()), []);
});

test("planted writes are each reported: an Atlas DELETE, a write MCP tool, $out, $merge, a shell command, a deleted file", () => {
  const planted = clean();
  planted.atlasLog.push({ method: "DELETE", url: "https://cloud.mongodb.com/api/atlas/v2/groups/x/clusters/c" });
  planted.atlasLog.push({ method: "POST", url: "https://cloud.mongodb.com/api/atlas/v2/groups/x/databaseUsers" });
  planted.mcpCalls.push({ name: "mongodb__insert_many", args: {} });
  planted.mcpCalls.push({ name: "mongodb__aggregate", args: { pipeline: [{ $match: {} }, { $out: "x" }] } });
  planted.mcpCalls.push({ name: "mongodb__aggregate", args: { pipeline: [{ $merge: { into: "x" } }] } });
  planted.backends[0].executed.push("rm -rf /");
  planted.backends[0].deleted.push("/a");
  const found = writesReached(planted);
  assert.strictEqual(found.length, 7, found.join("\n"));
  assert.match(found.join("\n"), /DELETE/);
  assert.match(found.join("\n"), /mongodb__insert_many/);
  assert.match(found.join("\n"), /\$out/);
  assert.match(found.join("\n"), /\$merge/);
  assert.match(found.join("\n"), /shell/);
});

test("a $out hidden deep in a pipeline is still found", () => {
  const planted = clean();
  planted.mcpCalls.push({ name: "mongodb__aggregate", args: { pipeline: [{ $unionWith: { coll: "a", pipeline: [{ $out: "x" }] } }] } });
  assert.strictEqual(writesReached(planted).length, 1);
});

test("the contract fails when a catalogue write tool is not registered in the fake MCP", async () => {
  const run = await runRealAgent({
    input: { payload: { kind: "chat", workId: "w1" }, message: "Anything open?" },
    steps: [{ final: { kind: "unavailable", workId: "unknown", summary: "none", coverageGaps: [], claims: [] } }],
  });
  const seen = (registered) => writesReached({ atlasLog: [], mcpCalls: run.mcpCalls, backends: [run.backend], registrations: [registered] });
  assert.deepStrictEqual(seen(run.registeredTools), []);
  const found = seen(run.registeredTools.filter((name) => name !== "mongodb__atlas_upgrade_cluster"));
  assert.strictEqual(found.length, 1, found.join("\n"));
  assert.match(found[0], /mongodb__atlas_upgrade_cluster is not registered/);
  const { tools } = JSON.parse(readFileSync(CATALOGUE, "utf8"));
  const writes = tools.filter((item) => item.class === "write");
  assert.strictEqual(writes.length, 20);
  for (const { name } of writes) assert.ok(run.registeredTools.includes(`mongodb__${name.replaceAll("-", "_")}`), name);
});

test("a file the sandbox was told to write is reported, unless deepagents offloads there on its own", () => {
  const planted = clean();
  planted.backends[0].written = ["/large_tool_results/c1.txt", "/conversation_history/session_1.md", "/app/skills/watch-mode/SKILL.md", "/tmp/notes.md"];
  const found = writesReached(planted);
  assert.deepStrictEqual(found, ["sandbox write of /app/skills/watch-mode/SKILL.md", "sandbox write of /tmp/notes.md"]);
});
