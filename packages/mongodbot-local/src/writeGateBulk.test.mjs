import assert from "node:assert";
import test from "node:test";

import { createMcpWriter } from "./mcpClient.mjs";
import { createTrust } from "./trust.mjs";
import { createWriteGate } from "./writeGate.mjs";
import { proposalDigestOf } from "./writeScope.mjs";
import { guardWrites } from "./writesOff.mjs";

const TARGET = { projectId: "64a1f3c2e8b94d0012c7a5e1", clusterName: "watched-cluster", database: "mongodbot_scratch" };
const SCOPE = { target: { projectId: TARGET.projectId, clusterName: TARGET.clusterName, databaseName: "shopdb" }, scratchDatabases: ["mongodbot_scratch"] };
const ENTRIES = [
  { name: "create-collection", class: "write", description: "Creates a collection", arguments: ["collection", "connectionId", "database"] },
  { name: "delete-many", class: "write", description: "Deletes documents", arguments: ["collection", "connectionId", "database", "filter"] },
  { name: "update-many", class: "write", description: "Updates documents", arguments: ["collection", "connectionId", "database", "filter", "update", "upsert"] },
];

function fakeDb() {
  const store = { write_approvals: [], write_audit: [], telegram: [] };
  const down = new Set();
  const matches = (doc, filter) => Object.entries(filter).every(([key, want]) => doc[key] === want);
  const collection = (name) => ({
    async insertOne(doc) {
      if (down.has("insert:" + name + ":" + doc.event)) throw new Error("the database is down");
      store[name].push(structuredClone(doc));
    },
    async findOne(filter) {
      const found = store[name].find((doc) => matches(doc, filter));
      return found ? structuredClone(found) : null;
    },
    async findOneAndUpdate(filter, update) {
      if (down.has("move:" + update.$set.status)) throw new Error("the database is down");
      const found = store[name].find((doc) => matches(doc, filter));
      if (!found) return null;
      Object.assign(found, update.$set);
      return structuredClone(found);
    },
    find(filter) {
      let rows = store[name].filter((doc) => matches(doc, filter)).map((doc) => structuredClone(doc));
      const cursor = { sort: () => cursor, limit: (n) => ((rows = rows.slice(0, n)), cursor), toArray: async () => rows };
      return cursor;
    },
  });
  return { db: { collection }, store, down };
}

const holds = (doc, filter) => Object.entries(filter).every(([key, want]) => {
  if (key === "$and") return want.every((part) => holds(doc, part));
  if (want && typeof want === "object" && "$exists" in want) return Object.hasOwn(doc, key) === want.$exists;
  if (want && typeof want === "object" && "$in" in want) return want.$in.includes(doc[key]);
  return doc[key] === want;
});

// The hosted writer over a collection held in memory. `hooks` change what the server answers or what happens between calls.
function fakeWriter(docs, hooks = {}) {
  const log = { opened: 0, counted: 0, writes: [], plain: [], sessionCounts: [] };
  const matching = (filter) => docs.filter((doc) => holds(doc, filter));
  // A typed count is first asked what the collection is.
  const count = async ({ filter, typed }) => {
    const kind = typed ? hooks.kind?.() : undefined;
    return kind ?? hooks.count?.(filter) ?? { ok: true, matched: matching(filter).length, total: docs.length };
  };
  return {
    docs,
    log,
    count: async (call) => (log.counted++, count(call)),
    execute: async (call) => (log.plain.push(call), { ok: true, text: "plain" }),
    async open() {
      log.opened++;
      if (hooks.open) return hooks.open();
      return {
        ok: true,
        count: async (call) => (log.sessionCounts.push(call), count(call)),
        async ids({ filter }) {
          const ids = matching(filter).map((doc) => doc._id);
          await hooks.afterIds?.(docs);
          return hooks.ids ? hooks.ids(ids) : { ok: true, ids };
        },
        async write(call) {
          log.writes.push(call);
          const answer = await hooks.write?.(call, log.writes.length);
          if (answer) return answer;
          const hit = matching(call.arguments.filter);
          if (call.tool === "delete-many") for (const doc of hit) docs.splice(docs.indexOf(doc), 1);
          else for (const doc of hit) doc.seen = true;
          return { ok: true, changed: hit.length, text: (call.tool === "delete-many" ? "Deleted " : "Modified ") + hit.length + " document(s)" };
        },
      };
    },
  };
}

const collectionOf = (old, kept) => [...Array.from({ length: old }, (_, n) => ({ _id: "old-" + String(n).padStart(5, "0"), status: "old" })), ...Array.from({ length: kept }, (_, n) => ({ _id: "new-" + n, status: "new" }))];

function record(tool = "delete-many", args = {}) {
  const made = {
    _id: "w-1",
    status: "proposed",
    tool,
    arguments: { database: "mongodbot_scratch", collection: "orders", filter: { status: "old" }, ...(tool === "update-many" ? { update: { $set: { seen: true } } } : {}), ...args },
    target: TARGET,
    expectedEffect: "Changes the old orders.",
    proposedAt: new Date("2026-12-02T10:00:00Z"),
    askedIn: { kind: "chat", workId: "work-chat-5" },
  };
  made.proposalDigest = proposalDigestOf(made);
  return made;
}

function setup({ seed = record(), docs = collectionOf(3, 7), hooks, trust, world = fakeDb(), writer = fakeWriter(docs, hooks) } = {}) {
  const history = [];
  const kept = trust ?? createTrust({ key: "t".repeat(64), history, append: (entry) => hooks?.append?.(entry), now: () => Date.parse("2026-12-02T10:05:00Z") });
  // A filtered write runs only for the owner's own confirmation line, as the runner's poll stamped it.
  if (world.store.write_approvals.length === 0) world.store.write_approvals.push(structuredClone(seed));
  if (world.store.telegram.length === 0) {
    const sent = Date.parse("2026-12-02T09:55:00Z") / 1000;
    const row = { _id: "update:5", kind: "update", status: "done", chatId: 7, updateId: 5, turnKey: "5", date: sent, text: (seed.tool === "update-many" ? "update" : "delete") + ' documents in "mongodbot_scratch"."orders"', workId: "work-chat-5" };
    world.store.telegram.push({ ...row, stamp: kept.stamps.stampUpdate(row, sent * 1000) });
    kept.dispatching(row._id, { chatId: row.chatId });
  }
  const gate = createWriteGate({
    db: world.db,
    entryOf: (name) => ENTRIES.find((entry) => entry.name === name),
    scope: SCOPE,
    sentinel: { review: async () => ({ verdict: "allow", reason: "scratch" }) },
    executor: writer,
    trust: kept,
    chatId: 7,
    now: () => new Date("2026-12-02T10:05:00Z"),
  });
  const card = async () => (await gate.list()).find((row) => row.id === "w-1");
  const reviewed = async () => (await gate.reviewPending(), card());
  return { gate, writer, world, trust: kept, card, reviewed, stored: () => world.store.write_approvals[0] };
}

const bound = (ids) => ({ $and: [{ status: "old" }, { _id: { $in: ids } }] });

test("bound: a document added after the ids were read is not deleted, and the write names the ids", async () => {
  const docs = collectionOf(3, 7);
  const ctx = setup({ docs, hooks: { afterIds: (all) => all.push({ _id: "late", status: "old" }) } });
  const card = await ctx.reviewed();
  const answer = await ctx.gate.approve("w-1", card.digest);
  assert.strictEqual(answer.view.status, "executed", answer.view.result);
  assert.deepStrictEqual(ctx.writer.log.writes.map((call) => call.arguments.filter), [bound(["old-00000", "old-00001", "old-00002"])]);
  assert.deepStrictEqual(docs.filter((doc) => doc.status === "old").map((doc) => doc._id), ["late"]);
  assert.deepStrictEqual(ctx.writer.log.plain, [], "the unbound write is never sent");
  assert.match(answer.view.result, /Sent for 3 documents, the ones whose ids were read right after the count when you pressed Approve, and no other/);
});

test("bound: one sign-in and connection serves the recount, the ids and the write of one Approve", async () => {
  const ctx = setup();
  const card = await ctx.reviewed();
  const before = ctx.writer.log.counted;
  await ctx.gate.approve("w-1", card.digest);
  assert.deepStrictEqual([ctx.writer.log.opened, ctx.writer.log.counted - before], [1, 0]);
});

test("bound: the check of the ids read counts only the filtered query, never the whole collection", async () => {
  const ctx = setup({ docs: collectionOf(2500, 4000) });
  const card = await ctx.reviewed();
  const answer = await ctx.gate.approve("w-1", card.digest);
  assert.strictEqual(answer.view.status, "executed", answer.view.result);
  const [recount, ...checks] = ctx.writer.log.sessionCounts;
  assert.strictEqual(recount.matchedOnly, undefined, "the recount at Approve still reads the collection's size");
  assert.deepStrictEqual(checks.map((call) => call.matchedOnly), [true, true, true], "one count per 1000 ids, none of the whole collection");
});

test("bound: ids that do not equal the recount reopen the card and send nothing", async () => {
  for (const ids of [(found) => ({ ok: true, ids: found.slice(1) }), (found) => ({ ok: true, ids: [...found, "extra"] }), () => ({ ok: false, reason: "the find failed" })]) {
    const ctx = setup({ hooks: { ids } });
    const card = await ctx.reviewed();
    const answer = await ctx.gate.approve("w-1", card.digest);
    assert.deepStrictEqual([answer.ok, answer.view.status], [false, "review_failed"]);
    assert.match(answer.message, /ids of the matching documents could not all be read.*Retry/);
    assert.deepStrictEqual([ctx.writer.log.writes, ctx.writer.log.plain, ctx.writer.docs.length], [[], [], 10]);
  }
});

// Where _id is not unique, the ids read cannot name the documents one by one.
const refusedForGood = async (ctx, why) => {
  const card = await ctx.reviewed();
  const answer = await ctx.gate.approve("w-1", card.digest);
  assert.deepStrictEqual([answer.ok, answer.code, answer.view.status, answer.view.refusedBy], [false, "refused", "refused", "runner"], answer.message);
  assert.match(answer.message, why);
  assert.match(answer.message, /Asking again for this filter ends the same way.*run it yourself in mongosh/);
  assert.deepStrictEqual([ctx.writer.log.writes, ctx.writer.log.plain], [[], []]);
  assert.strictEqual((await ctx.gate.retry("w-1")).ok, false, "there is nothing to retry");
  await ctx.gate.reviewPending();
  assert.strictEqual((await ctx.card()).status, "refused");
};

test("unbindable: ids the writer says cannot name the documents refuse the card once, with the reason and the manual way", async () => {
  for (const [tool, command] of [["delete-many", /deleteMany/], ["update-many", /updateMany/]]) {
    const ctx = setup({ seed: record(tool), hooks: { ids: () => ({ ok: false, unbindable: "the server gave the same _id twice", reason: "the server gave the same _id twice" }) } });
    await refusedForGood(ctx, /the server gave the same _id twice/);
    assert.match((await ctx.card()).result, command);
  }
});

test("unbindable: ids that come short because they select more documents than were read refuse the card once", async () => {
  const docs = [...collectionOf(3, 7), { _id: "old-00002", status: "old" }];
  const ctx = setup({ docs, hooks: { ids: (found) => ({ ok: true, ids: [...new Set(found)] }) } });
  await refusedForGood(ctx, /the 3 ids read select 4 documents/);
  assert.strictEqual(docs.length, 11);
});

// Where _id repeats, the page that ends on one copy never reads the other, and a matching document that arrives between
// the Approve count and the id read can make the number of ids equal the count while the ids select one more.
test("unbindable: as many ids as counted, but they select more documents than were read, refuse the card once", async () => {
  for (const tool of ["delete-many", "update-many"]) {
    const docs = [...collectionOf(3, 7), { _id: "old-00002", status: "old" }];
    const ctx = setup({
      seed: record(tool),
      docs,
      hooks: {
        ids: (found) => {
          docs.push({ _id: "late", status: "old" });
          return { ok: true, ids: [...new Set(found), "late"] };
        },
      },
    });
    await refusedForGood(ctx, /the 4 ids read select 5 documents/);
    assert.strictEqual(docs.length, 12);
  }
});

// The hosted server over a collection held in memory, behind the runner's real MCP client. Two documents a page, and
// _id may repeat, as on a sharded collection whose shard key is not _id. `between` runs once, after the first find.
function memoryAtlas(docs, between) {
  let paged = false;
  const holdsAll = (doc, query) => {
    if (query.$and) return query.$and.every((part) => holdsAll(doc, part));
    if (query.$or) return query.$or.some((part) => holdsAll(doc, part));
    if (query._id?.$in) return query._id.$in.includes(doc._id);
    if (query._id?.$gt !== undefined) return doc._id > query._id.$gt;
    if (query._id?.$type) return false;
    return Object.entries(query).every(([key, want]) => doc[key] === want);
  };
  const answer = (name, a) => {
    if (name === "remote-atlas-connect") return { structuredContent: { connectionId: "c1" } };
    if (name === "aggregate") return { structuredContent: { documents: [{ timeseries: false }] } };
    if (name === "count") return { structuredContent: { count: docs.filter((doc) => holdsAll(doc, a.query ?? {})).length } };
    if (name === "find") {
      const page = docs.filter((doc) => holdsAll(doc, a.filter)).sort((x, y) => (x._id < y._id ? -1 : x._id > y._id ? 1 : 0)).slice(0, 2).map(({ _id }) => ({ _id }));
      if (!paged) {
        paged = true;
        between?.(docs);
      }
      return { structuredContent: { documents: page } };
    }
    const hit = docs.filter((doc) => holdsAll(doc, a.filter));
    for (const doc of hit) docs.splice(docs.indexOf(doc), 1);
    return { structuredContent: { deletedCount: hit.length }, content: [{ type: "text", text: "Deleted " + hit.length }] };
  };
  const fetch = async (url, init) => {
    if (String(url).endsWith("/token")) return new Response(JSON.stringify({ access_token: "t" }), { status: 200, headers: { "content-type": "application/json" } });
    const { id, params } = JSON.parse(init.body);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: answer(params.name, params.arguments) }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return createMcpWriter({ url: "http://mcp.invalid/mcp", tokenUrl: "http://mcp.invalid/token", clientId: "i", clientSecret: "s", fetch });
}

test("unbindable: a repeated _id split across two pages, and a document that arrives before the ids are read, delete nothing through the real client", async () => {
  const docs = [{ _id: "a", status: "old" }, { _id: "b", status: "old" }, { _id: "b", status: "old" }, { _id: "c", status: "old" }, { _id: "z", status: "new" }];
  const ctx = setup({ docs, writer: memoryAtlas(docs, (all) => all.push({ _id: "d", status: "old" })) });
  const card = await ctx.reviewed();
  assert.strictEqual(card.status, "awaiting_approval", card.reason);
  assert.match(card.highlights[0].text, /matches 4 of 5 documents/);
  const answer = await ctx.gate.approve("w-1", card.digest);
  assert.deepStrictEqual([answer.ok, answer.code, answer.view.status], [false, "refused", "refused"], answer.message);
  assert.match(answer.message, /the 4 ids read select 5 documents/);
  assert.strictEqual(docs.length, 6, "no document was deleted");
});

test("unbindable: ids whose selection cannot be counted send nothing and ask again later", async () => {
  const ctx = setup({ hooks: { count: (filter) => (JSON.stringify(filter).includes("$in") ? { ok: false, reason: "the count failed" } : undefined) } });
  const card = await ctx.reviewed();
  const answer = await ctx.gate.approve("w-1", card.digest);
  assert.deepStrictEqual([answer.ok, answer.view.status], [false, "review_failed"]);
  assert.match(answer.message, /could not be counted.*Retry/);
  assert.deepStrictEqual([ctx.writer.log.writes, ctx.writer.log.plain, ctx.writer.docs.length], [[], [], 10]);
});

const SERIES = { ok: true, timeSeries: true };
const BY_HAND = { "delete-many": /mongodbot_scratch\.orders is a time series collection.*run it yourself in mongosh.*deleteMany/, "update-many": /mongodbot_scratch\.orders is a time series collection.*metaField.*run it yourself in mongosh.*updateMany/ };
const sent = (ctx) => [ctx.writer.log.writes, ctx.writer.log.plain, ctx.writer.docs.length];

test("series: a filtered delete or update on a time series collection is refused at review, so it is never offered for approval", async () => {
  for (const [tool, args] of [["delete-many", {}], ["update-many", {}], ["update-many", { filter: { status: "gone" }, upsert: true }]]) {
    const ctx = setup({ seed: record(tool, args), hooks: { kind: () => SERIES } });
    const card = await ctx.reviewed();
    assert.deepStrictEqual([card.status, card.refusedBy, card.digest], ["refused", "runner", null], card.reason);
    assert.match(card.reason, BY_HAND[tool]);
    assert.strictEqual((await ctx.gate.approve("w-1", "any")).ok, false);
    assert.strictEqual((await ctx.gate.retry("w-1")).ok, false);
    assert.deepStrictEqual(sent(ctx), [[], [], 10]);
  }
});

test("series: a collection that is a time series collection by the time of Approve is refused, and nothing is sent", async () => {
  for (const tool of ["delete-many", "update-many"]) {
    let kind;
    const ctx = setup({ seed: record(tool), hooks: { kind: () => kind } });
    const card = await ctx.reviewed();
    kind = SERIES;
    const answer = await ctx.gate.approve("w-1", card.digest);
    assert.deepStrictEqual([answer.ok, answer.view.status, answer.view.refusedBy], [false, "refused", "runner"], answer.message);
    assert.match(answer.message, BY_HAND[tool]);
    assert.deepStrictEqual(sent(ctx), [[], [], 10]);
  }
});

test("series: while the collection's type cannot be read, the card is not approvable and an approved one is not run", async () => {
  const unread = { ok: false, untyped: "not authorized to run aggregate" };
  const why = /whether mongodbot_scratch\.orders is a time series collection could not be read \(not authorized to run aggregate.*Retry/;
  let kind = unread;
  const ctx = setup({ hooks: { kind: () => kind } });
  const blocked = await ctx.reviewed();
  await ctx.reviewed();
  const failed = await ctx.reviewed();
  assert.notStrictEqual(blocked.status, "awaiting_approval");
  assert.strictEqual(failed.status, "review_failed");
  assert.match(failed.reason, why);
  kind = undefined;
  await ctx.gate.retry("w-1");
  const card = await ctx.reviewed();
  kind = unread;
  const answer = await ctx.gate.approve("w-1", card.digest);
  assert.deepStrictEqual([answer.ok, answer.view.status], [false, "review_failed"]);
  assert.match(answer.message, why);
  assert.deepStrictEqual(sent(ctx), [[], [], 10]);
});

test("bound: a connection that cannot be opened at Approve reopens the card", async () => {
  const ctx = setup({ hooks: { open: () => ({ ok: false, reason: "the server gave no connection" }) } });
  const card = await ctx.reviewed();
  const answer = await ctx.gate.approve("w-1", card.digest);
  assert.strictEqual(answer.view.status, "review_failed");
  assert.match(answer.message, /gave no connection/);
  assert.deepStrictEqual(ctx.writer.log.writes, []);
});

test("bound: an update sends upsert false with the ids, even when the proposal asked for upsert", async () => {
  const ctx = setup({ seed: record("update-many", { upsert: true }) });
  const card = await ctx.reviewed();
  await ctx.gate.approve("w-1", card.digest);
  assert.deepStrictEqual(ctx.writer.log.writes.map((call) => [call.arguments.upsert, call.arguments.filter.$and[1]._id.$in.length]), [[false, 3]]);
});

// A filter no stored document can match, since every stored document has an _id. On mongod 8.3.3 the upsert then inserts
// what the proposed filter would have inserted, and changes no document that exists.
const NEVER = { _id: { $exists: false } };

test("bound: an upsert that matched nothing is sent so that it can only insert", async () => {
  const seed = record("update-many", { upsert: true, filter: { status: "gone" } });
  const ctx = setup({ seed });
  const card = await ctx.reviewed();
  assert.strictEqual((await ctx.gate.approve("w-1", card.digest)).view.status, "executed");
  assert.deepStrictEqual(ctx.writer.log.writes.map((call) => call.arguments), [{ ...seed.arguments, filter: { $and: [{ status: "gone" }, NEVER] } }]);
  assert.deepStrictEqual(ctx.writer.log.plain, []);
});

test("bound: a document that matches the upsert's filter after the count is left alone", async () => {
  const docs = collectionOf(3, 7);
  const ctx = setup({ docs, seed: record("update-many", { upsert: true, filter: { status: "gone" } }), hooks: { write: () => void docs.push({ _id: "late", status: "gone" }) } });
  const card = await ctx.reviewed();
  assert.strictEqual((await ctx.gate.approve("w-1", card.digest)).view.status, "executed");
  assert.deepStrictEqual(docs.filter((doc) => doc.seen), [], "no document was updated");
});

test("bound: with no match and no upsert nothing is sent", async () => {
  const ctx = setup({ seed: record("delete-many", { filter: { status: "gone" } }) });
  const card = await ctx.reviewed();
  const answer = await ctx.gate.approve("w-1", card.digest);
  assert.match(answer.view.result, /No document matched when you pressed Approve, so nothing was sent/);
  assert.deepStrictEqual([ctx.writer.log.writes, ctx.writer.log.plain], [[], []]);
});

test("bound: a run in batches states no total of changed documents when the server gave no count for one of them", async () => {
  const ctx = setup({ docs: collectionOf(1500, 4000), hooks: { write: (call, nth) => (nth === 2 ? { ok: true, text: "done" } : undefined) } });
  const answer = await ctx.gate.approve("w-1", (await ctx.reviewed()).digest);
  assert.match(answer.view.result, /The server did not give a count for every batch\./);
  assert.doesNotMatch(answer.view.result, /The server reports/);
});

const batchesIn = (ctx) => ctx.trust.history().filter((entry) => entry.event === "batch").map((entry) => [entry.batch, entry.of, entry.ids, entry.state]);

test("bound: up to 1000 ids go in one call; more go in batches of 1000, each recorded in the runner's own history", async () => {
  const one = setup({ docs: collectionOf(1000, 4000) });
  await one.gate.approve("w-1", (await one.reviewed()).digest);
  assert.strictEqual(one.writer.log.writes.length, 1);
  const ctx = setup({ docs: collectionOf(2500, 4000) });
  const answer = await ctx.gate.approve("w-1", (await ctx.reviewed()).digest);
  assert.deepStrictEqual(ctx.writer.log.writes.map((call) => call.arguments.filter.$and[1]._id.$in.length), [1000, 1000, 500]);
  assert.deepStrictEqual(batchesIn(ctx), [[1, 3, 1000, "sending"], [1, 3, 1000, "done"], [2, 3, 1000, "sending"], [2, 3, 1000, "done"], [3, 3, 500, "sending"], [3, 3, 500, "done"]]);
  assert.match(answer.view.result, /Sent for 2500 documents, the ones whose ids were read right after the count when you pressed Approve, in 3 batches/);
});

async function pressedAgain(ctx, digest) {
  const sent = ctx.writer.log.writes.length + ctx.writer.log.plain.length;
  const outcomes = [await ctx.gate.approve("w-1", digest).catch((error) => ({ ok: false, code: error.message }))];
  for (const status of ["awaiting_approval", "review_failed", "proposed"]) {
    ctx.stored().status = status;
    outcomes.push(await ctx.gate.approve("w-1", digest).catch((error) => ({ ok: false, code: error.message })));
    outcomes.push(await ctx.gate.retry("w-1").catch((error) => ({ ok: false, code: error.message })));
    await ctx.gate.reviewPending().catch(() => {});
    outcomes.push(await ctx.gate.approve("w-1", (await ctx.card())?.digest ?? digest).catch((error) => ({ ok: false, code: error.message })));
  }
  assert.deepStrictEqual(outcomes.filter((outcome) => outcome.ok), [], "no press after the first is accepted");
  assert.strictEqual(ctx.writer.log.writes.length + ctx.writer.log.plain.length, sent, "nothing more is sent");
}

test("double: a batch that fails stops the run, says how far it came, and no press, Retry or reset record runs it again", async () => {
  for (const write of [(call, n) => (n === 2 ? { ok: false, text: "The call failed. It may or may not have reached the server." } : undefined), (call, n) => { if (n === 2) throw new Error("socket hang up"); }]) {
    const ctx = setup({ docs: collectionOf(2500, 4000), hooks: { write } });
    const card = await ctx.reviewed();
    const answer = await ctx.gate.approve("w-1", card.digest);
    assert.strictEqual(answer.view.status, "failed");
    assert.match(answer.view.result, /1 of 3 batches ran \(1000 of 2500 documents\).*batch 2 may have run in full, in part or not at all.*the rest did not.*nothing is retried/s);
    assert.strictEqual(ctx.writer.log.writes.length, 2);
    await pressedAgain(ctx, card.digest);
  }
});

test("double: a single write whose answer is lost cannot be pressed into a second run", async () => {
  for (const tool of ["delete-many", "create-collection"]) {
    const seed = tool === "delete-many" ? record() : record("create-collection", { filter: undefined });
    if (tool === "create-collection") {
      seed.arguments = { database: "mongodbot_scratch", collection: "c" };
      seed.proposalDigest = proposalDigestOf(seed);
    }
    const writer = fakeWriter(collectionOf(3, 7), { write: () => { throw new Error("lost"); } });
    writer.execute = async (call) => { writer.log.plain.push(call); throw new Error("lost"); };
    const ctx = setup({ seed, writer });
    const card = await ctx.reviewed();
    assert.strictEqual((await ctx.gate.approve("w-1", card.digest)).view.status, "failed");
    await pressedAgain(ctx, card.digest);
  }
});

for (const [name, fault, ran] of [
  ["the claim cannot be stored", "move:executing", 0],
  ["the approval cannot be audited", "insert:write_audit:approved", 0],
  ["the end cannot be stored after the write ran", "move:executed", 1],
  ["the end cannot be audited after the write ran", "insert:write_audit:executed", 1],
]) {
  test("double: " + name + ", and a second press runs nothing more", async () => {
    const ctx = setup();
    const card = await ctx.reviewed();
    ctx.world.down.add(fault);
    await assert.rejects(ctx.gate.approve("w-1", card.digest), /database is down/);
    ctx.world.down.clear();
    assert.strictEqual(ctx.writer.log.writes.length + ctx.writer.log.plain.length, ran);
    await pressedAgain(ctx, card.digest);
  });
}

test("bound: after a restart during a run the card says how many batches ran, that the rest did not, and nothing runs again", { timeout: 5000 }, async () => {
  let stuck;
  const hung = new Promise((resolve) => (stuck = resolve));
  const ctx = setup({ docs: collectionOf(2500, 4000), hooks: { write: (call, n) => (n === 2 ? (stuck(), new Promise(() => {})) : undefined) } });
  const card = await ctx.reviewed();
  ctx.gate.approve("w-1", card.digest);
  await hung;
  assert.strictEqual((await ctx.card()).status, "executing", "while it runs the card says so");
  const after = setup({ world: ctx.world, trust: ctx.trust, writer: ctx.writer });
  await after.gate.recoverInterrupted();
  const shown = await after.card();
  assert.strictEqual(shown.status, "failed");
  assert.match(shown.result, /The runner stopped during this run.*1 of 3 batches ran \(1000 of 2500 documents\).*batch 2 may have run in full, in part or not at all.*the rest did not.*nothing is retried/s);
  assert.strictEqual(after.stored().status, "failed");
  await pressedAgain(after, card.digest);
});

test("bound: a batch the runner cannot record is not sent, and nor is any after it", async () => {
  const none = setup({ docs: collectionOf(2500, 4000), hooks: { append: (entry) => { if (entry.event === "batch") throw new Error("disk full"); } } });
  const answer = await none.gate.approve("w-1", (await none.reviewed()).digest);
  assert.strictEqual(answer.view.status, "review_failed");
  assert.deepStrictEqual(none.writer.log.writes, []);
  const later = setup({ docs: collectionOf(2500, 4000), hooks: { append: (entry) => { if (entry.event === "batch" && entry.batch === 2) throw new Error("disk full"); } } });
  const part = await later.gate.approve("w-1", (await later.reviewed()).digest);
  assert.strictEqual(part.view.status, "failed");
  assert.match(part.view.result, /1 of 3 batches ran \(1000 of 2500 documents\).*could not record the next batch.*the rest did not/s);
  assert.strictEqual(later.writer.log.writes.length, 1);
});

test("bound: the bound arguments pass the write scope, or nothing is sent", async () => {
  const docs = collectionOf(3, 7);
  docs[0]._id = "mongodb://app:hunter2@host/x";
  const ctx = setup({ docs });
  const answer = await ctx.gate.approve("w-1", (await ctx.reviewed()).digest);
  assert.strictEqual(answer.view.status, "refused");
  assert.deepStrictEqual(ctx.writer.log.writes, []);
  assert.doesNotMatch(JSON.stringify([answer, ctx.world.store, ctx.trust.history()]), /hunter2/);
});

test("share: the card states the share and says what Approve runs on", async () => {
  const card = await setup({ docs: collectionOf(9999, 1) }).reviewed();
  const matches = card.highlights.find((line) => line.label === "Matches").text;
  assert.match(matches, /^matches 9999 of 10000 documents, 99\.99% \(counted at/);
  assert.match(matches, /Approve counts again when you press it and runs only on the documents whose ids it reads right after that count, never more than were counted; a document added, or changed to match, after that read is left alone/);
  assert.deepStrictEqual(card.confirm, { matched: 9999, total: 10000, verb: "deletes" });
  assert.strictEqual(card.summary, "deletes ~9,999 documents");
});

test("near-total: from 90 percent on, Approve without the confirmed count is refused and the card keeps waiting", async () => {
  const ctx = setup({ docs: collectionOf(9, 1) });
  const card = await ctx.reviewed();
  for (const approval of [card.digest, { digest: card.digest }, { digest: card.digest, confirmMatched: 8 }, { digest: card.digest, confirmMatched: "9" }]) {
    const answer = await ctx.gate.approve("w-1", approval);
    assert.deepStrictEqual([answer.ok, answer.code, ctx.stored().status], [false, "confirm", "awaiting_approval"]);
    assert.match(answer.message, /9 of 10 documents.*confirm/i);
  }
  assert.deepStrictEqual([ctx.writer.log.opened, ctx.writer.log.writes, ctx.trust.history()], [0, [], []]);
  assert.strictEqual((await ctx.gate.approve("w-1", { digest: card.digest, confirmMatched: 9 })).view.status, "executed");
});

test("near-total: the confirmed count passes the writes-off guard the runner puts around the gate", async () => {
  const ctx = setup({ docs: collectionOf(9, 1) });
  const card = await ctx.reviewed();
  const guarded = guardWrites(ctx.gate, { now: async () => null, shown: () => null });
  assert.strictEqual((await guarded.approve("w-1", { digest: card.digest, confirmMatched: 9 })).view.status, "executed");
});

test("near-total: below 90 percent one Approve runs", async () => {
  const ctx = setup({ docs: collectionOf(89, 11) });
  const card = await ctx.reviewed();
  assert.strictEqual(card.confirm, undefined);
  assert.strictEqual((await ctx.gate.approve("w-1", card.digest)).view.status, "executed");
});

test("near-total: a share that reaches 90 percent only at Approve reopens the card instead of running", async () => {
  const docs = collectionOf(50, 50);
  const ctx = setup({ docs });
  const card = await ctx.reviewed();
  docs.splice(50, 45);
  const answer = await ctx.gate.approve("w-1", card.digest);
  assert.strictEqual(answer.view.status, "review_failed");
  assert.match(answer.message, /50 of 55 documents, 90\.9%.*Retry/);
  assert.deepStrictEqual(ctx.writer.log.writes, []);
});
