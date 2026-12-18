import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { MongoClient } from "mongodb";

import { createExportStore, createLocalCalls } from "./localCalls.mjs";
import { createLocalServer } from "./localServer.mjs";
import { TEST_URI, scratchDir, storeSkip } from "./testSupport.mjs";

const NOW = new Date("2026-12-06T10:00:00Z");
const skip = await storeSkip();

function collection(rows = []) {
  const matches = (row, filter) => Object.entries(filter).every(([key, value]) => (value?.$lt ? row[key] < value.$lt : row[key] === value));
  return {
    rows,
    find: (filter) => ({ sort: () => ({ limit: (count) => ({ toArray: async () => rows.filter((row) => matches(row, filter)).slice(0, count).map((row) => ({ ...row })) }) }) }),
    findOne: async (filter) => rows.find((row) => matches(row, filter)) ?? null,
    async findOneAndUpdate(filter, { $set }) {
      const row = rows.find((entry) => matches(entry, filter));
      return row ? { ...Object.assign(row, $set) } : null;
    },
    async updateOne(filter, { $set }) {
      Object.assign(rows.find((entry) => matches(entry, filter)) ?? {}, $set);
    },
    async deleteMany(filter) {
      for (let i = rows.length - 1; i >= 0; i--) if (matches(rows[i], filter)) rows.splice(i, 1);
    },
  };
}

// A read that takes MongoDB far longer than the runner's wait: every document sums 4000 numbers, then the whole set is sorted.
const SLOW = [{ $addFields: { k: { $reduce: { input: { $range: [0, 4000] }, initialValue: 0, in: { $add: ["$$value", "$$this", "$n"] } } } } }, { $sort: { k: -1 } }, { $limit: 5 }];

test("a slow export the runner gives up on is gone from the server's current operations, and the next call is served", { skip: skip ?? false, timeout: 120_000 }, async (t) => {
  const admin = await MongoClient.connect(TEST_URI, { directConnection: true });
  const name = "localcut_" + Date.now().toString(36);
  const data = admin.db(name);
  t.after(async () => {
    for (const op of await running()) await admin.db("admin").command({ killOp: 1, op: op.opid });
    await data.dropDatabase();
    await admin.close();
  });
  const running = () => admin.db("admin").aggregate([{ $currentOp: {} }, { $match: { ns: name + ".s", "command.aggregate": "s" } }]).toArray();
  await data.collection("s").insertMany(Array.from({ length: 150_000 }, (_, n) => ({ n })));

  const dir = scratchDir("local-cut-");
  writeFileSync(path.join(dir, "values.json"), JSON.stringify({ _localServer: { enabled: true } }));
  const server = createLocalServer({ runnerDir: dir, secrets: { connectionString: TEST_URI }, env: { PATH: process.env.PATH } });
  t.after(() => server.close());
  const requests = collection();
  const messages = collection([{ _id: "update:7", kind: "update", chatId: 5, status: "dispatched", text: "export it" }]);
  const trust = { stamps: { verifiedUpdate: () => true }, stopped: () => false, dispatchOf: () => ({ chatId: 5 }), openRuns: () => [] };
  const runs = { mark: () => 0, since: () => ["work-chat-7"] };
  const local = createLocalCalls({
    db: { collection: (which) => (which === "local_requests" ? requests : messages) },
    server,
    scope: { target: { projectId: "a".repeat(24), clusterName: "Cluster0", databaseName: "shop" }, scratchDatabases: [name] },
    ownerWork: () => "work-chat-7",
    runs,
    trust,
    chatId: 5,
    exportStore: createExportStore({ runnerDir: dir, now: () => NOW }),
    now: () => NOW,
    // The wait counts polls when the clock stands still: 120 of them, here about 6 seconds.
    sleep: () => new Promise((resolve) => setTimeout(resolve, 50)),
  });
  const ask = async (target) => {
    const _id = "l-" + requests.rows.length;
    requests.rows.push({ _id, executionId: "exec-1", tool: "export", arguments: { connectionId: "preconfigured", database: name, collection: "s", exportTitle: "s", exportTarget: target }, status: "pending", askedAt: NOW });
    await local.serve();
    return requests.rows.find((row) => row._id === _id);
  };

  const slow = ask([{ name: "aggregate", arguments: { pipeline: SLOW } }]);
  await new Promise((resolve) => setTimeout(resolve, 3000));
  assert.equal((await running()).length, 1, "the read is running on the server before the limit");
  const answer = await slow;
  assert.equal(answer.status, "refused");
  assert.match(answer.result, /not ready after 60 seconds/);
  assert.match(answer.result, /cut on the server/);
  let left = (await running()).length;
  for (let tries = 0; left > 0 && tries < 10; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    left = (await running()).length;
  }
  assert.equal(left, 0, "the read is gone from currentOp after the limit");

  const next = await ask([{ name: "find", arguments: { limit: 3 } }]);
  assert.equal(next.status, "done", next.result);
  assert.match(next.result, /Export ready: 3 documents/);
});
