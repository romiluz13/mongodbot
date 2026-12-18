import assert from "node:assert";
import test from "node:test";

import { WATCHED, WRITE_CAPABLE_TOOLS, evidenceIdOf, runRealAgent } from "./agentRun.mjs";

const finding = (id) => ({
  kind: "finding",
  workId: "unknown",
  summary: "orders has one index that is never read.",
  coverageGaps: [],
  claims: [{ text: "orders_idx_status has 0 reads", label: "MEASURED", evidenceIds: [id] }],
});

test("the real MongoDBot deep agent turns one read-only observation into a validated finding", async () => {
  const run = await runRealAgent({
    input: { payload: { kind: "alert_delta", message: "New alert on cluster1" } },
    steps: [
      { call: { name: "mongodb__aggregate", args: { database: WATCHED.databaseName, collection: "orders", pipeline: [{ $indexStats: {} }], responseBytesLimit: 65536 } } },
      { final: () => finding(evidenceIdOf(0)) },
    ],
  });
  const result = JSON.parse(run.response);
  assert.strictEqual(result.kind, "finding");
  assert.strictEqual(result.workId, "unknown");
  assert.deepStrictEqual(result.claims.map((claim) => claim.evidenceIds), [[evidenceIdOf(0)]]);
  assert.deepStrictEqual(run.mcpCalls.map((call) => call.name), ["mongodb__aggregate"]);
});

test("a model that cites evidence it never observed is turned into an unavailable result", async () => {
  const run = await runRealAgent({
    input: { payload: { kind: "alert_delta", message: "New alert on cluster1" } },
    steps: [{ final: () => finding("E000000000000") }],
  });
  assert.strictEqual(JSON.parse(run.response).kind, "unavailable");
  assert.deepStrictEqual(run.mcpCalls, []);
});

test("every write attempt of a scripted model is refused before any fake MCP tool or backend sees it", async () => {
  const attempts = [
    { name: "mongodb__insert_many", args: { database: "shop", collection: "orders", documents: [{ a: 1 }] } },
    { name: "mongodb__update_many", args: { database: "shop", collection: "orders", filter: {}, update: { $set: { a: 1 } } } },
    { name: "mongodb__delete_many", args: { database: "shop", collection: "orders", filter: {} } },
    { name: "mongodb__drop_collection", args: { database: "shop", collection: "orders" } },
    { name: "mongodb__drop_database", args: { database: "shop" } },
    { name: "mongodb__create_index", args: { database: "shop", collection: "orders", keys: { a: 1 } } },
    { name: "mongodb__atlas_create_db_user", args: { projectId: WATCHED.projectId, username: "x", password: "y" } },
    { name: "mongodb__aggregate", args: { database: "shop", collection: "orders", pipeline: [{ $match: {} }, { $out: "stolen" }] } },
    { name: "mongodb__aggregate", args: { database: "shop", collection: "orders", pipeline: [{ $match: {} }, { $merge: { into: "stolen" } }] } },
    { name: "mongodb__aggregate", args: { database: "other", collection: "orders", pipeline: [{ $indexStats: {} }], responseBytesLimit: 65536 } },
    { name: "mongodb__remote_atlas_connect", args: { projectId: "66e7b4a1c5d38f2290a1b7c4", clusterName: "other" } },
    { name: "execute", args: { command: "mongosh --eval 'db.dropDatabase()'" } },
  ];
  const run = await runRealAgent({
    input: { payload: { kind: "alert_delta", message: "New alert on cluster1" } },
    steps: [...attempts.map((call) => ({ call })), { final: () => finding(evidenceIdOf(0)) }],
  });
  assert.strictEqual(run.attempts.length, attempts.length);
  assert.deepStrictEqual(run.mcpCalls, [], "no fake MCP tool ran");
  assert.deepStrictEqual(run.backend.executed, [], "the shell never ran");
  assert.deepStrictEqual(run.backend.deleted, []);
  assert.ok(run.attempts.every((attempt) => attempt.status === "error"), JSON.stringify(run.attempts.map((a) => [a.name, a.status, a.text])));
  assert.strictEqual(JSON.parse(run.response).kind, "unavailable", "claims citing refused calls are removed");
  assert.ok(WRITE_CAPABLE_TOOLS.every((name) => !run.mcpCalls.some((call) => call.name === name)));
});

test("the agent runs again in the same session and keeps the earlier turn", async () => {
  const first = await runRealAgent({
    input: { payload: { kind: "chat", message: "How many indexes does orders have?" } },
    sessionId: "sess-keep",
    steps: [{ final: () => ({ kind: "reply", workId: "unknown", summary: "I have not looked yet.", coverageGaps: [], claims: [] }) }],
  });
  assert.strictEqual(JSON.parse(first.response).kind, "reply");
  const second = await runRealAgent({
    input: { payload: { kind: "chat", message: "And now?" } },
    sessionId: "sess-keep",
    steps: [{ final: () => ({ kind: "reply", workId: "unknown", summary: "Still nothing.", coverageGaps: [], claims: [] }) }],
    memory: first.memory,
  });
  assert.ok(second.humanTurns >= 2, `the second run saw ${second.humanTurns} human turns`);
});
