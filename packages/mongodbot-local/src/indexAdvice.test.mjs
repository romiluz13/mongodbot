import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { judgeNewIndex } from "./indexAdvice.mjs";

// Whether a new index gets a card is decided twice: by the agent package from what its run read (operationPolicy.ts), and
// here from the live list. The words differ, the answer may not. The test skips when the agent package is not built.
const load = (name) => import(pathToFileURL(createRequire(new URL("../../mongodbot-agent/package.json", import.meta.url)).resolve(name)));
const agent = await import("../../mongodbot-agent/dist/index.js").catch(() => null);
const { AIMessage, HumanMessage, ToolMessage } = agent ? await load("@langchain/core/messages") : {};

const TARGET = { projectId: "a".repeat(24), clusterName: "c0", databaseName: "shop" };
const AB = { a: 1, b: -1 };
const many = (count) => Array.from({ length: count }, (_, at) => [{ ["f" + at]: 1 }]);
const JOIN = { $lookup: { from: "orders", localField: "a", foreignField: "a", as: "o" } };

// Each index is [key, options]; the _id index is always there. `card` is what both must answer.
const CASES = [
  ["the same keys", { a: 1, b: -1 }, [[AB]], { card: false }],
  ["the start of longer keys", { a: 1 }, [[AB]], { card: false }],
  ["all of it reversed", { a: -1, b: 1 }, [[AB]], { card: false }],
  ["one direction of two", { a: 1, b: 1 }, [[AB]], { card: true }],
  ["another order", { b: -1, a: 1 }, [[AB]], { card: true }],
  ["longer keys", { a: 1, b: -1, c: 1 }, [[AB]], { card: true }],
  ["a unique index", { a: 1 }, [[AB, { unique: true }]], { card: false }],
  ["a partial index", { a: 1 }, [[AB, { partialFilterExpression: { a: 1 } }]], { card: true }],
  ["a sparse index", { a: 1 }, [[AB, { sparse: true }]], { card: true }],
  ["a hidden longer index", { a: 1 }, [[AB, { hidden: true }]], { card: true }],
  ["an index with a collation", { a: 1 }, [[AB, { collation: { locale: "fr" } }]], { card: true }],
  ["a TTL index on the same key", { a: 1 }, [[{ a: 1 }, { expireAfterSeconds: 60 }]], { card: false }],
  ["a TTL index on the same key, reversed", { a: -1 }, [[{ a: 1 }, { expireAfterSeconds: 60 }]], { card: false }],
  ["a TTL index on the first of two keys", { a: 1, b: 1 }, [[{ a: 1 }, { expireAfterSeconds: 60 }]], { card: true }],
  ["a partial TTL index", { a: 1 }, [[{ a: 1 }, { expireAfterSeconds: 60, partialFilterExpression: { a: 1 } }]], { card: true }],
  ["a hidden index on the same keys", { a: 1 }, [[{ a: 1 }, { hidden: true }]], { card: false }],
  ["a hidden unique index on the same keys", { a: 1 }, [[{ a: 1 }, { hidden: true, unique: true }]], { card: true }],
  ["a hidden sparse index on the same keys", { a: 1 }, [[{ a: 1 }, { hidden: true, sparse: true }]], { card: true }],
  ["a hashed index for a plain one", { a: 1 }, [[{ a: "hashed" }]], { card: true }],
  ["a plain index for a hashed one", { a: "hashed" }, [[{ a: 1 }]], { card: true }],
  ["the same hashed index", { a: "hashed" }, [[{ a: "hashed" }]], { card: false }],
  ["a partial hashed index", { a: "hashed" }, [[{ a: "hashed" }, { partialFilterExpression: { a: 1 } }]], { card: true }],
  ["an index that ends in a geo key", { a: 1 }, [[{ a: 1, place: "2dsphere" }]], { card: true }],
  ["the same wildcard index", { "$**": 1 }, [[{ "$**": 1 }]], { card: false }],
  ["a wildcard index of some fields", { "$**": 1 }, [[{ "$**": 1 }, { wildcardProjection: { n: 1 } }]], { card: true }],
  ["999 documents, scheduled", { a: 1 }, [], { documents: 999, card: false }],
  ["1,000 documents, scheduled", { a: 1 }, [], { documents: 1000, card: true }],
  ["999 documents, the owner's own chat", { a: 1 }, [], { documents: 999, byOwner: true, card: true }],
  ["no documents, the owner's own chat", { a: 1 }, [], { documents: 0, byOwner: true, card: true }],
  ["no count", { a: 1 }, [], { documents: null, card: true }],
  ["the 64th index", { a: 1 }, many(62), { card: true }],
  ["the 65th index", { a: 1 }, many(63), { card: false }],
  ["the 65th index, the owner's own chat", { a: 1 }, many(63), { byOwner: true, card: false }],
  ["999 documents that a join reads, scheduled", { a: 1 }, [], { documents: 999, joined: true, card: true }],
  ["a covered index on a collection that a join reads", { a: 1 }, [[AB]], { documents: 999, joined: true, card: false }],
  ["the 65th index on a collection that a join reads", { a: 1 }, many(63), { documents: 999, joined: true, card: false }],
];

const rowsOf = (indexes) => [["_id_", { _id: 1 }, {}], ...indexes.map(([key, options = {}], at) => ["i" + at, key, options])].map(([name, key, options]) => ({ name, spec: { v: 2, key, name, ...options }, uses: 0, since: 0 }));

function runnerGivesCard(keys, indexes, { documents = 90000, byOwner = false, joined = false }) {
  const args = { database: "shop", collection: "orders" };
  return judgeNewIndex({ keys, indexes: rowsOf(indexes), load: { documents, writes: 1 }, args, byOwner, joinSeen: joined }).reason === undefined;
}

function agentGivesCard(keys, indexes, { documents = 90000, byOwner = false, joined = false }) {
  const at = { database: "shop", collection: "orders" };
  const rows = rowsOf(indexes);
  const answered = (id, name, args, structuredContent) => [
    new AIMessage({ content: "", tool_calls: [{ id, name, args }] }),
    new ToolMessage({ content: JSON.stringify({ content: [], structuredContent }), name, tool_call_id: id }),
  ];
  const toolCall = { id: "now", name: "propose_write", args: { tool: "create-index", arguments: JSON.stringify({ ...at, name: "new_index", definition: [{ type: "classic", keys }] }), expectedEffect: "x" } };
  const messages = [
    new HumanMessage("check"),
    ...answered("list", "mongodb__collection_indexes", at, { classicIndexes: rows.map(({ name, spec }) => ({ name, key: spec.key })), searchIndexes: [] }),
    ...answered("stats", "mongodb__aggregate", { ...at, pipeline: [{ $indexStats: {} }] }, { documents: rows.map(({ name, spec }) => ({ name, spec })) }),
    ...(documents === null ? [] : answered("count", "mongodb__count", at, { count: documents })),
    ...(joined ? answered("join", "mongodb__explain", { database: "shop", collection: "visits", method: [{ name: "aggregate", arguments: { pipeline: [JOIN] } }] }, { explainResult: {} }) : []),
    new AIMessage({ content: "", tool_calls: [toolCall] }),
  ];
  return agent.findOperationViolation({ target: TARGET, toolCall, messages, fromOwnerChat: byOwner }) === undefined;
}

test("parity: the runner and the agent give a new index the same answer, and the one each case names", { skip: agent ? false : "packages/mongodbot-agent is not built (pnpm --filter @mongodbot/agent build)" }, () => {
  for (const [label, keys, indexes, facts] of CASES) {
    assert.strictEqual(agentGivesCard(keys, indexes, facts), facts.card, "agent: " + label);
    assert.strictEqual(runnerGivesCard(keys, indexes, facts), facts.card, "runner: " + label);
  }
});
