import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { createLocalGate } from "./localGate.mjs";
import { LOCAL_OFF, scopeLocalWrite } from "./localScope.mjs";
import { scratchDir } from "./testSupport.mjs";
import { createTrust } from "./trust.mjs";
import { assembleWriteGate, createWriteGate } from "./writeGate.mjs";
import { proposalDigestOf } from "./writeScope.mjs";

// The local server's three writes through the write gate, with a stand-in for the server and for Docker.

const SCOPE = { target: { projectId: "a".repeat(24), clusterName: "Cluster0", databaseName: "shop" }, scratchDatabases: [] };
const CREATE = "atlas-local-create-deployment";
const NAME = "mongodbot-scratch-a";
const NOW = Date.parse("2026-12-02T10:05:00Z");
const SENT = Date.parse("2026-12-02T10:00:00Z") / 1000 - 60;

function fakeDb() {
  const store = { write_approvals: [], write_audit: [], telegram: [] };
  const matches = (doc, filter) => Object.entries(filter).every(([key, want]) => (want?.$lt ? doc[key] < want.$lt : doc[key] === want));
  const collection = (name) => ({
    insertOne: async (doc) => void store[name].push(structuredClone(doc)),
    findOne: async (filter) => structuredClone(store[name].find((doc) => matches(doc, filter)) ?? null),
    async findOneAndUpdate(filter, { $set }) {
      const found = store[name].find((doc) => matches(doc, filter));
      return found ? structuredClone(Object.assign(found, $set)) : null;
    },
    find(filter) {
      const cursor = { sort: () => cursor, limit: () => cursor, toArray: async () => structuredClone(store[name].filter((doc) => matches(doc, filter))) };
      return cursor;
    },
  });
  return { db: { collection }, store };
}

const trustAt = () => createTrust({ key: "t".repeat(64), now: () => NOW });
const message = (over = {}) => {
  const row = { _id: "update:5", kind: "update", status: "done", chatId: 7, updateId: 5, turnKey: "5", date: SENT, text: "create a scratch deployment", workId: "work-chat-5", ...over };
  return { ...row, stamp: trustAt().stamps.stampUpdate(row, row.date * 1000) };
};

function proposal(args = { deploymentName: NAME }, over = {}) {
  const scoped = scopeLocalWrite(SCOPE, CREATE, args);
  const record = { _id: "w-1", status: "proposed", tool: CREATE, arguments: scoped.arguments ?? args, target: scoped.target ?? { deploymentName: args.deploymentName }, expectedEffect: "Creates an empty local deployment.", proposedAt: new Date("2026-12-02T10:00:00Z"), askedIn: { kind: "chat", workId: "work-chat-5" }, ...over };
  record.proposalDigest = proposalDigestOf(record);
  return record;
}

function localServer({ on = true } = {}) {
  const state = { on, deployments: [] };
  const calls = [];
  return {
    state,
    calls,
    enabled: () => state.on,
    hasAtlasCredential: () => false,
    remember() {},
    async call(tool, args) {
      if (tool === "atlas-local-list-deployments") return { ok: true, structured: { deployments: state.deployments }, text: "" };
      calls.push([tool, args]);
      return { ok: true, text: "Deployment with name " + args.deploymentName + " created." };
    },
  };
}

function setup({ seed = proposal(), rows = [message()], server = localServer(), withLocal = true } = {}) {
  const { db, store } = fakeDb();
  store.write_approvals.push(structuredClone(seed));
  store.telegram.push(...rows);
  let at = NOW;
  const trust = createTrust({ key: "t".repeat(64), now: () => at });
  for (const row of rows) {
    at = row.date * 1000 + 5000;
    trust.dispatching(row._id, { chatId: row.chatId });
  }
  at = NOW;
  const hosted = [];
  const reviewed = [];
  const gate = createWriteGate({
    db,
    entryOf: () => undefined,
    scope: SCOPE,
    sentinel: { review: async (input) => (reviewed.push(input), { verdict: "allow", reason: "a local scratch deployment" }) },
    executor: { execute: async (call) => (hosted.push(call), { ok: true, text: "hosted" }) },
    cannotRun: "the hosted write credential is not set",
    local: withLocal ? createLocalGate({ server, inspect: async () => null }) : undefined,
    trust,
    chatId: 7,
    now: () => new Date(NOW),
    clock: { timeZone: "Asia/Jerusalem" },
  });
  const record = () => store.write_approvals[0];
  const card = async () => (await gate.list())[0];
  return { gate, server, hosted, reviewed, record, card };
}

test("a local write asked for in the owner's own message gets a card and runs on the local server, never the hosted one", async () => {
  const ctx = setup();
  await ctx.gate.reviewPending();
  const card = await ctx.card();
  assert.equal(card.status, "awaiting_approval", card.reason);
  assert.deepEqual(card.highlights.map((line) => line.label), ["Creates", "Cost"]);
  assert.deepEqual(ctx.reviewed[0].entry.arguments, ["deploymentName", "imageTag", "loadSampleData"]);
  assert.deepEqual(ctx.reviewed[0].proposal.target, { deploymentName: NAME });
  assert.deepEqual(ctx.server.calls, []);
  const approved = await ctx.gate.approve("w-1", card.digest);
  assert.equal(approved.view.status, "executed", approved.message);
  assert.deepEqual(ctx.server.calls, [[CREATE, { deploymentName: NAME, imageTag: "9.0.9", loadSampleData: false }]]);
  assert.deepEqual(ctx.hosted, []);
});

test("a local write from a watch run, a test message or a forwarded message is refused", async () => {
  for (const options of [{ seed: proposal(undefined, { askedIn: { kind: "findings_delta" } }) }, { rows: [message({ test: true })] }, { rows: [message({ forwarded: true })] }]) {
    const ctx = setup(options);
    await ctx.gate.reviewPending();
    assert.equal(ctx.record().status, "refused");
    assert.match(ctx.record().reason, /atlas-local-create-deployment .*only when your own message/);
    assert.deepEqual(ctx.server.calls, []);
  }
});

test("a record naming another deployment is refused by the runner's own rules", async () => {
  const ctx = setup({ seed: proposal({ deploymentName: "mongodbot-mongodb-1" }, { tool: "atlas-local-delete-deployment", arguments: { deploymentName: "mongodbot-mongodb-1" } }) });
  await ctx.gate.reviewPending();
  assert.equal(ctx.record().status, "refused");
  assert.match(ctx.record().reason, /only scratch deployments/);
  assert.deepEqual(ctx.reviewed, []);
});

test("with the switch off there is no card, and a switch turned off after the card stops the approval", async () => {
  const off = setup({ server: localServer({ on: false }) });
  await off.gate.reviewPending();
  assert.deepEqual([off.record().status, off.record().reason], ["refused", LOCAL_OFF]);
  const ctx = setup();
  await ctx.gate.reviewPending();
  const { digest } = await ctx.card();
  ctx.server.state.on = false;
  const answer = await ctx.gate.approve("w-1", digest);
  assert.equal(answer.ok, false);
  assert.match(answer.message, /Not run/);
  assert.deepEqual(ctx.server.calls, []);
});

test("a runner without the local server runs none of them", async () => {
  const ctx = setup({ withLocal: false });
  await ctx.gate.reviewPending();
  assert.equal(ctx.record().status, "refused");
  assert.match(ctx.record().reason, /no way to run atlas-local-create-deployment/);
});

test("the assembled gate reaches the local server it is given", async () => {
  const { db, store } = fakeDb();
  store.write_approvals.push(proposal());
  const rows = [message()];
  store.telegram.push(...rows);
  let at = rows[0].date * 1000 + 5000;
  const trust = createTrust({ key: "t".repeat(64), now: () => at });
  trust.dispatching("update:5", { chatId: 7 });
  at = NOW;
  const runnerDir = scratchDir("local-gate-");
  writeFileSync(path.join(runnerDir, "values.json"), "{}");
  const gate = assembleWriteGate({ db, catalogue: { tools: [] }, scope: SCOPE, chatId: 7, keys: { anthropicApiKey: "k" }, trust, runnerDir, localServer: localServer({ on: false }), fetch: async () => assert.fail("no request is made"), logger: { log() {} } });
  await gate.reviewPending();
  assert.equal(store.write_approvals[0].reason, LOCAL_OFF);
});
