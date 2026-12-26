import assert from "node:assert";
import test from "node:test";

import { createMcpWriter } from "./mcpClient.mjs";
import { startServer } from "./testSupport.mjs";

const TARGET = { projectId: "64a1f3c2e8b94d0012c7a5e1", clusterName: "watched-cluster", database: "mongodbot_scratch" };

// A fake Atlas OAuth endpoint and MCP 2026-07-28 server on one loopback port. `sse` answers tools/call as an event
// stream, and `refusal` answers every tools/call with an HTTP error carrying that JSON-RPC error.
async function fakeAtlas({ sse = false, connectResult, writeResult, countResult, aggregateResult, listResult, findResult, refusal, forbidden } = {}) {
  const log = [];
  const server = await startServer((req, res, body) => {
    if (req.url === "/token") {
      log.push({ token: true, authorization: req.headers.authorization, body });
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ access_token: "tok-1", token_type: "Bearer", expires_in: 3600 }));
    }
    if (req.method !== "POST") return (log.push({ other: req.method }), res.writeHead(405), res.end());
    const message = JSON.parse(body);
    log.push({ method: message.method, params: message.params, headers: req.headers });
    const answer = (status, fields) => {
      const frame = JSON.stringify({ jsonrpc: "2.0", id: message.id, ...fields });
      if (sse && status === 200) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        return res.end("event: message\ndata: " + frame + "\n\n");
      }
      res.writeHead(status, { "content-type": "application/json" });
      res.end(frame);
    };
    if (message.method !== "tools/call") return answer(404, { error: { code: -32601, message: "Method not found" } });
    if (forbidden) return res.writeHead(403, { "content-type": "application/json" }), res.end(JSON.stringify(forbidden));
    if (refusal) return answer(400, { error: refusal });
    if (message.params.name === "remote-atlas-connect") return answer(200, { result: connectResult ?? { resultType: "complete", content: [{ type: "text", text: "connected" }], structuredContent: { connectionId: "conn-9" } } });
    if (message.params.name === "find" && findResult) return answer(200, { result: findResult(message.params.arguments) });
    if (message.params.name === "count" && countResult) return answer(200, { result: countResult(message.params.arguments) });
    if (message.params.name === "aggregate" && aggregateResult) return answer(200, { result: aggregateResult(message.params.arguments) });
    if (message.params.name === "list-collections" && listResult) return answer(200, { result: listResult(message.params.arguments) });
    answer(200, { result: writeResult ?? { resultType: "complete", content: [{ type: "text", text: "Created the collection" }] } });
  });
  return { server, log };
}

const writer = (server) => createMcpWriter({ url: server.url + "/mcp", tokenUrl: server.url + "/token", clientId: "id-1", clientSecret: "secret-1" });
const call = (over = {}) => ({ tool: "create-collection", arguments: { database: "mongodbot_scratch", collection: "gate_probe" }, target: TARGET, ...over });

test("a database write exchanges the client credentials, connects to the watched cluster, then calls the tool with that connectionId", async () => {
  const { server, log } = await fakeAtlas();
  try {
    const outcome = await writer(server).execute(call());
    assert.deepStrictEqual(outcome, { ok: true, text: "Created the collection" });
    const token = log.find((entry) => entry.token);
    assert.strictEqual(token.authorization, "Basic " + Buffer.from("id-1:secret-1").toString("base64"));
    assert.match(token.body, /grant_type=client_credentials/);
    const calls = log.filter((entry) => entry.method === "tools/call");
    assert.deepStrictEqual(calls.map((entry) => entry.params.name), ["remote-atlas-connect", "create-collection"]);
    assert.deepStrictEqual(calls[0].params.arguments, { projectId: TARGET.projectId, clusterName: TARGET.clusterName });
    assert.deepStrictEqual(calls[1].params.arguments, { database: "mongodbot_scratch", collection: "gate_probe", connectionId: "conn-9" });
  } finally {
    await server.close();
  }
});

// docs/specification/2026-07-28: basic/index "_meta" and basic/transports/streamable-http "Standard Request Headers".
test("it speaks MCP 2026-07-28: no handshake and no session, and every request names its version, client and method", async () => {
  const { server, log } = await fakeAtlas();
  try {
    await writer(server).execute(call());
    assert.deepStrictEqual(log.filter((entry) => !entry.token).map((entry) => entry.method ?? entry.other), ["tools/call", "tools/call"]);
    for (const entry of log.filter((item) => item.method)) {
      assert.strictEqual(entry.headers.authorization, "Bearer tok-1");
      assert.match(entry.headers.accept, /application\/json, text\/event-stream/);
      assert.strictEqual(entry.headers["mcp-protocol-version"], "2026-07-28");
      assert.strictEqual(entry.headers["mcp-method"], "tools/call");
      assert.strictEqual(entry.headers["mcp-name"], entry.params.name);
      assert.strictEqual(entry.headers["mcp-session-id"], undefined);
      assert.strictEqual(entry.params._meta["io.modelcontextprotocol/protocolVersion"], "2026-07-28");
      assert.strictEqual(entry.params._meta["io.modelcontextprotocol/clientInfo"].name, "mongodbot-write-gate");
      assert.deepStrictEqual(entry.params._meta["io.modelcontextprotocol/clientCapabilities"], {});
    }
  } finally {
    await server.close();
  }
});

test("a write the server answers with a request for more input is not a done write", async () => {
  const { server } = await fakeAtlas({ writeResult: { resultType: "input_required", inputRequests: {} } });
  try {
    const outcome = await writer(server).execute(call());
    assert.strictEqual(outcome.ok, false);
    assert.match(outcome.text, /input_required/);
  } finally {
    await server.close();
  }
});

test("a result without a result type counts as complete, as an older server sends it", async () => {
  const { server } = await fakeAtlas({ writeResult: { content: [{ type: "text", text: "done" }] } });
  try {
    assert.deepStrictEqual(await writer(server).execute(call()), { ok: true, text: "done" });
  } finally {
    await server.close();
  }
});

test("a request the server refuses is reported with the server's error code and words, without the secret", async () => {
  const { server } = await fakeAtlas({ refusal: { code: -32022, message: "Unsupported protocol version for secret-1" } });
  try {
    const outcome = await writer(server).execute(call());
    assert.strictEqual(outcome.ok, false);
    assert.match(outcome.text, /HTTP 400: MCP error -32022: Unsupported protocol version/);
    assert.doesNotMatch(outcome.text, /secret-1/);
  } finally {
    await server.close();
  }
});

test("an Atlas-level write calls the tool directly, with no connection", async () => {
  const { server, log } = await fakeAtlas();
  try {
    await writer(server).execute({ tool: "atlas-pause-resume-cluster", arguments: { projectId: TARGET.projectId, clusterName: TARGET.clusterName, action: "pause" }, target: { projectId: TARGET.projectId, clusterName: TARGET.clusterName } });
    assert.deepStrictEqual(log.filter((entry) => entry.method === "tools/call").map((entry) => entry.params.name), ["atlas-pause-resume-cluster"]);
  } finally {
    await server.close();
  }
});

// Atlas's tool takes PAUSE and RESUME (its live inputSchema, 2026-12-14); proposals and cards use lower case.
test("a pause or resume is sent in the words Atlas's tool accepts", async () => {
  const { server, log } = await fakeAtlas();
  try {
    for (const action of ["pause", "resume"]) await writer(server).execute({ tool: "atlas-pause-resume-cluster", arguments: { projectId: TARGET.projectId, clusterName: TARGET.clusterName, action }, target: { projectId: TARGET.projectId, clusterName: TARGET.clusterName } });
    assert.deepStrictEqual(log.filter((entry) => entry.method === "tools/call").map((entry) => entry.params.arguments.action), ["PAUSE", "RESUME"]);
  } finally {
    await server.close();
  }
});

test("an event-stream answer is read, and an isError result is a failed write with the server's words", async () => {
  const { server } = await fakeAtlas({ sse: true, writeResult: { isError: true, content: [{ type: "text", text: "not authorized to createCollection" }] } });
  try {
    assert.deepStrictEqual(await writer(server).execute(call()), { ok: false, text: "not authorized to createCollection" });
  } finally {
    await server.close();
  }
});

test("a token failure runs nothing and says so without the secret", async () => {
  const server = await startServer((req, res) => (res.writeHead(401), res.end("bad client secret-1")));
  try {
    const outcome = await writer(server).execute(call());
    assert.strictEqual(outcome.ok, false);
    assert.doesNotMatch(outcome.text, /secret-1/);
    assert.strictEqual(server.requests.filter((request) => request.url === "/mcp").length, 0);
  } finally {
    await server.close();
  }
});

test("a database write that gets no connectionId is not run", async () => {
  const server = await startServer((req, res, body) => {
    if (req.url === "/token") return (res.writeHead(200, { "content-type": "application/json" }), res.end(JSON.stringify({ access_token: "t" })));
    const message = JSON.parse(body);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "no id here" }] } }));
  });
  try {
    const outcome = await writer(server).execute(call());
    assert.strictEqual(outcome.ok, false);
    const names = server.requests.map((request) => request.body).filter((body) => body.includes("tools/call")).map((body) => JSON.parse(body).params.name);
    assert.deepStrictEqual(names, ["remote-atlas-connect"]);
  } finally {
    await server.close();
  }
});

const counted = (n) => ({ resultType: "complete", content: [{ type: "text", text: 'Found ' + n + ' documents in the collection "orders" that matched the query.' }], structuredContent: { count: n } });
const countCall = (filter) => ({ database: "mongodbot_scratch", collection: "orders", ...(filter === undefined ? {} : { filter }), target: TARGET });

test("a count connects like a write and asks the hosted count tool for the matches with the same filter, and for the collection without it", async () => {
  const { server, log } = await fakeAtlas({ countResult: (args) => counted(args.query ? 3 : 1200) });
  try {
    const filter = { at: { $lt: { $date: "2026-01-01T00:00:00Z" } } };
    assert.deepStrictEqual(await writer(server).count(countCall(filter)), { ok: true, matched: 3, total: 1200 });
    const calls = log.filter((entry) => entry.method === "tools/call").map((entry) => [entry.params.name, entry.params.arguments]);
    assert.deepStrictEqual(calls, [
      ["remote-atlas-connect", { projectId: TARGET.projectId, clusterName: TARGET.clusterName }],
      ["count", { database: "mongodbot_scratch", collection: "orders", connectionId: "conn-9" }],
      ["count", { database: "mongodbot_scratch", collection: "orders", connectionId: "conn-9", query: filter }],
    ]);
  } finally {
    await server.close();
  }
});

test("a count that asks for the matches only never asks for the whole collection", async () => {
  const { server, log } = await fakeAtlas({ countResult: (args) => counted(args.query ? 3 : 1200) });
  try {
    const filter = { at: { $lt: { $date: "2026-01-01T00:00:00Z" } } };
    assert.deepStrictEqual(await writer(server).count({ ...countCall(filter), matchedOnly: true }), { ok: true, matched: 3 });
    const calls = log.filter((entry) => entry.method === "tools/call").map((entry) => [entry.params.name, entry.params.arguments]);
    assert.deepStrictEqual(calls, [
      ["remote-atlas-connect", { projectId: TARGET.projectId, clusterName: TARGET.clusterName }],
      ["count", { database: "mongodbot_scratch", collection: "orders", connectionId: "conn-9", query: filter }],
    ]);
  } finally {
    await server.close();
  }
});

test("a count without a filter is the whole collection, and a text answer is read when there is no structured one", async () => {
  const { server } = await fakeAtlas({ countResult: () => ({ content: [{ type: "text", text: 'Found 7 documents in the collection "orders".' }] }) });
  try {
    assert.deepStrictEqual(await writer(server).count(countCall(undefined)), { ok: true, matched: 7, total: 7 });
  } finally {
    await server.close();
  }
});

test("a count that fails, is refused or answers no number is not a number, and never shows the secret", async () => {
  for (const options of [{ countResult: () => ({ isError: true, content: [{ type: "text", text: "Error running count: secret-1 not authorized" }] }) }, { countResult: () => ({ content: [{ type: "text", text: "no idea" }] }) }, { refusal: { code: -1, message: "denied secret-1" } }]) {
    const { server } = await fakeAtlas(options);
    try {
      const answer = await writer(server).count(countCall({ n: 1 }));
      assert.strictEqual(answer.ok, false);
      assert.ok(answer.reason.length > 0);
      assert.doesNotMatch(answer.reason, /secret-1/);
    } finally {
      await server.close();
    }
  }
});

const toolError = (text) => ({ isError: true, content: [{ type: "text", text }] });
const collections = (...names) => ({ content: [{ type: "text", text: "Found collections" }], structuredContent: { collections: names.map((name) => ({ name })), totalCount: names.length } });
const toolsCalled = (log) => log.filter((entry) => entry.method === "tools/call").map((entry) => entry.params.name);

test("a typed count first asks $collStats whether the collection is a time series collection, and counts nothing in one", async (t) => {
  const series = await fakeAtlas({ aggregateResult: () => found([{ timeseries: true }]), countResult: () => counted(3) });
  const plain = await fakeAtlas({ aggregateResult: () => found([{ timeseries: false }]), countResult: () => counted(3) });
  t.after(() => Promise.all([series.server.close(), plain.server.close()]));
  assert.deepStrictEqual(await writer(series.server).count({ ...countCall({ n: 1 }), typed: true }), { ok: true, timeSeries: true });
  assert.deepStrictEqual(toolsCalled(series.log), ["remote-atlas-connect", "aggregate"]);
  assert.deepStrictEqual(series.log.filter((entry) => entry.method === "tools/call")[1].params.arguments, { database: "mongodbot_scratch", collection: "orders", connectionId: "conn-9", pipeline: [{ $collStats: { storageStats: {} } }, { $project: { _id: 0, timeseries: { $eq: [{ $type: "$storageStats.timeseries" }, "object"] } } }] });
  assert.deepStrictEqual(await writer(plain.server).count({ ...countCall({ n: 1 }), typed: true }), { ok: true, matched: 3, total: 3 });
  assert.deepStrictEqual(toolsCalled(plain.log), ["remote-atlas-connect", "aggregate", "count", "count"]);
});

test("a type that $collStats does not give is read only for a collection that is not there; any other is no answer", async (t) => {
  const absent = () => toolError("Collection [mongodbot_scratch.orders] not found.");
  const missing = await fakeAtlas({ aggregateResult: absent, listResult: () => collections("customers"), countResult: () => counted(0) });
  const view = await fakeAtlas({ aggregateResult: () => toolError("secret-1: mongodbot_scratch.orders is a view, not a collection"), listResult: () => collections("orders"), countResult: () => counted(3) });
  const mute = await fakeAtlas({ aggregateResult: () => ({ content: [{ type: "text", text: "no structured answer" }] }), listResult: () => toolError("not authorized"), countResult: () => counted(3) });
  t.after(() => Promise.all([missing, view, mute].map((fake) => fake.server.close())));
  assert.deepStrictEqual(await writer(missing.server).count({ ...countCall({ n: 1 }), typed: true }), { ok: true, matched: 0, total: 0 });
  for (const [fake, why] of [[view, /\*\*\*: .*is a view, not a collection/], [mute, /no structured answer/]]) {
    const answer = await writer(fake.server).count({ ...countCall({ n: 1 }), typed: true });
    assert.strictEqual(answer.ok, false);
    assert.match(answer.untyped, why);
    assert.ok(!toolsCalled(fake.log).includes("count"));
  }
});

test("a read calls one tool and hands back its structured answer and text; a tool error or refusal is a reason", async (t) => {
  const answered = await fakeAtlas({ writeResult: { resultType: "complete", content: [{ type: "text", text: "Found 1 entry" }], structuredContent: { entries: [{ cidrBlock: "203.0.113.7/32" }] } } });
  const failed = await fakeAtlas({ writeResult: { resultType: "complete", isError: true, content: [{ type: "text", text: "no permission for secret-1" }] } });
  t.after(() => Promise.all([answered.server.close(), failed.server.close()]));
  assert.deepStrictEqual(await writer(answered.server).read("atlas-inspect-access-list", { projectId: TARGET.projectId }), { ok: true, structured: { entries: [{ cidrBlock: "203.0.113.7/32" }] }, text: "Found 1 entry" });
  assert.deepStrictEqual(answered.log.filter((entry) => entry.method).map((entry) => [entry.params.name, entry.params.arguments]), [["atlas-inspect-access-list", { projectId: TARGET.projectId }]]);
  assert.deepStrictEqual(await writer(failed.server).read("atlas-inspect-access-list", {}), { ok: false, reason: "no permission for ***" });
});

test("a read of the databases is asked by cluster: it connects first, and a cluster that gives no connection is a reason", async (t) => {
  const listed = { resultType: "complete", content: [{ type: "text", text: "Found 1 databases:" }], structuredContent: { databases: [{ name: "sample_mflix", size: 1 }], totalCount: 1 } };
  const answered = await fakeAtlas({ writeResult: listed });
  const unconnected = await fakeAtlas({ connectResult: { resultType: "complete", isError: true, content: [{ type: "text", text: "no access for secret-1" }] } });
  t.after(() => Promise.all([answered.server.close(), unconnected.server.close()]));
  const cluster = { projectId: TARGET.projectId, clusterName: TARGET.clusterName };
  assert.deepStrictEqual(await writer(answered.server).read("list-databases", cluster), { ok: true, structured: listed.structuredContent, text: "Found 1 databases:" });
  assert.deepStrictEqual(answered.log.filter((entry) => entry.method).map((entry) => [entry.params.name, entry.params.arguments]), [["remote-atlas-connect", cluster], ["list-databases", { connectionId: "conn-9" }]]);
  const refused = await writer(unconnected.server).read("list-databases", cluster);
  assert.strictEqual(refused.ok, false);
  assert.match(refused.reason, /gave no connection to .*no access for \*\*\*/);
  assert.deepStrictEqual(unconnected.log.filter((entry) => entry.method).map((entry) => entry.params.name), ["remote-atlas-connect"]);
});


const found = (documents) => ({ resultType: "complete", content: [{ type: "text", text: "Query resulted in " + documents.length + " documents." }], structuredContent: { documents, appliedLimits: [] } });

test("open: one sign-in and one connection carry the count, the ids and the write of one Approve", async (t) => {
  const pages = [[{ _id: { $oid: "6b129b7a42cc90032af2a301" } }, { _id: { $oid: "6b129b7a42cc90032af2a302" } }], [{ _id: { $oid: "6b129b7a42cc90032af2a303" } }], []];
  const { server, log } = await fakeAtlas({ countResult: () => counted(3), findResult: () => found(pages.shift()), writeResult: { content: [{ type: "text", text: "Deleted `3` document(s)" }], structuredContent: { deletedCount: 3 } } });
  t.after(() => server.close());
  const session = await writer(server).open(TARGET);
  assert.strictEqual(session.ok, true, session.reason);
  const filter = { status: "old" };
  assert.deepStrictEqual(await session.count(countCall(filter)), { ok: true, matched: 3, total: 3 });
  const ids = [1, 2, 3].map((n) => ({ $oid: "6b129b7a42cc90032af2a30" + n }));
  assert.deepStrictEqual(await session.ids({ database: "mongodbot_scratch", collection: "orders", filter, most: 3 }), { ok: true, ids });
  assert.deepStrictEqual(await session.write({ tool: "delete-many", arguments: { database: "mongodbot_scratch", collection: "orders", filter: { _id: { $in: ids } } } }), { ok: true, changed: 3, text: "Deleted `3` document(s)" });
  assert.strictEqual(log.filter((entry) => entry.token).length, 1);
  const calls = log.filter((entry) => entry.method === "tools/call").map((entry) => entry.params);
  assert.deepStrictEqual(calls.map((call) => call.name), ["remote-atlas-connect", "count", "count", "find", "find", "find", "delete-many"]);
  const [first, second, third] = calls.filter((call) => call.name === "find").map((call) => call.arguments);
  assert.deepStrictEqual(first, { database: "mongodbot_scratch", collection: "orders", connectionId: "conn-9", filter, projection: { _id: 1 }, sort: { _id: 1 }, limit: 1000 });
  const laterTypes = { _id: { $type: ["bool", "date", "timestamp", "javascript", "javascriptWithScope", "maxKey"] } };
  assert.deepStrictEqual(second.filter, { $and: [filter, { $or: [{ _id: { $gt: ids[1] } }, laterTypes] }] });
  assert.deepStrictEqual(third.filter, { $and: [filter, { $or: [{ _id: { $gt: ids[2] } }, laterTypes] }] });
  assert.strictEqual(calls.at(-1).arguments.connectionId, "conn-9");
});

test("open: ids stop once there are more than were counted, and a page with no ids, a repeated id or a tool error is no list", async (t) => {
  const answers = [
    [() => found([{ _id: 1 }, { _id: 2 }, { _id: 3 }]), { ok: true, ids: [1, 2, 3] }],
    [() => found([{ _id: 1 }]), /same _id twice/],
    [() => ({ content: [{ type: "text", text: "no structured answer" }] }), /no structured answer/],
    [() => found([{ name: "x" }]), /without an _id/],
    [() => ({ isError: true, content: [{ type: "text", text: "secret-1 may not read" }] }), /\*\*\* may not read/],
  ];
  for (const [findResult, expected] of answers) {
    const { server } = await fakeAtlas({ findResult });
    t.after(() => server.close());
    const answer = await (await writer(server).open(TARGET)).ids({ database: "mongodbot_scratch", collection: "orders", filter: { n: 1 }, most: 2 });
    if (expected instanceof RegExp) {
      assert.strictEqual(answer.ok, false);
      assert.match(answer.reason, expected);
    } else assert.deepStrictEqual(answer, expected);
  }
});

test("open: a repeated id or a document without one says the documents cannot be named by their ids, and a tool error does not", async (t) => {
  const answers = [
    [() => found([{ _id: 1 }, { _id: 1 }]), "the server gave the same _id twice"],
    [() => found([{ name: "x" }]), "a document came back without an _id"],
    [() => ({ isError: true, content: [{ type: "text", text: "not authorized" }] }), undefined],
  ];
  for (const [findResult, expected] of answers) {
    const { server } = await fakeAtlas({ findResult });
    t.after(() => server.close());
    const answer = await (await writer(server).open(TARGET)).ids({ database: "mongodbot_scratch", collection: "readings", filter: { n: 1 }, most: 2 });
    assert.deepStrictEqual([answer.ok, answer.unbindable], [false, expected]);
  }
});

test("open: no sign-in or no connection is a reason, and a write whose answer is lost is not a done write", async (t) => {
  const unconnected = await fakeAtlas({ connectResult: { isError: true, content: [{ type: "text", text: "no access for secret-1" }] } });
  const lost = await fakeAtlas({ writeResult: { resultType: "input_required" } });
  t.after(() => Promise.all([unconnected.server.close(), lost.server.close()]));
  const none = await writer(unconnected.server).open(TARGET);
  assert.deepStrictEqual([none.ok, /gave no connection.*\*\*\*/.test(none.reason)], [false, true]);
  const answer = await (await writer(lost.server).open(TARGET)).write({ tool: "delete-many", arguments: { database: "mongodbot_scratch", collection: "orders", filter: { n: 1 } } });
  assert.strictEqual(answer.ok, false);
  assert.match(answer.text, /may or may not have reached the server/);
});

// The MongoDB Manual's comparison order (reference/bson-type-comparison-order): $gt matches within one type bracket,
// except from minKey, and a sort runs across the brackets. This fake answers find that way, two documents a page.
function mixedCollection(ids) {
  const bracket = (id) => {
    if (id === null) return "null";
    if (typeof id !== "object") return typeof id === "boolean" ? "bool" : typeof id;
    const key = Object.keys(id)[0];
    return { $minKey: "minKey", $numberLong: "number", $numberDouble: "number", $binary: "binData", $oid: "objectId", $date: "date", $maxKey: "maxKey" }[key] ?? "object";
  };
  const place = (id) => ids.findIndex((other) => JSON.stringify(other) === JSON.stringify(id));
  const isNotANumber = (id) => id?.$numberDouble === "NaN";
  const matches = (id, query) => {
    if (query.$and) return query.$and.every((part) => matches(id, part));
    if (query.$or) return query.$or.some((part) => matches(id, part));
    if (query.status) return true;
    const test = query._id;
    if (test.$type) return test.$type.includes(bracket(id));
    if (test.$gte?.$numberDouble === "-Infinity") return bracket(id) === "number" && !isNotANumber(id);
    if (!Object.hasOwn(test, "$gt")) throw new Error("the fake does not know " + JSON.stringify(query));
    if (bracket(test.$gt) === "minKey") return bracket(id) !== "minKey";
    if (bracket(test.$gt) === "null" || isNotANumber(test.$gt)) return false;
    return bracket(id) === bracket(test.$gt) && place(id) > place(test.$gt);
  };
  return (args) => found(ids.filter((id) => matches(id, args.filter)).slice(0, 2).map((_id) => ({ _id })));
}

test("open: ids of mixed types are all read, however the pages fall between the types", async (t) => {
  const ids = [
    { $minKey: 1 },
    null,
    { $numberDouble: "NaN" },
    3,
    { $numberLong: "9223372036854775001" },
    "a",
    "b",
    { region: "eu", n: 1 },
    { $binary: { base64: "YWI=", subType: "00" } },
    { $oid: "6b129b7a42cc90032af2a301" },
    { $oid: "6b129b7a42cc90032af2a302" },
    false,
    { $date: "2026-01-01T00:00:00.000Z" },
    { $maxKey: 1 },
  ];
  // Every start of the collection, so that a page ends on each type in turn.
  for (let from = 0; from < ids.length - 1; from += 1) {
    const rest = ids.slice(from);
    const { server } = await fakeAtlas({ findResult: mixedCollection(rest) });
    t.after(() => server.close());
    const answer = await (await writer(server).open(TARGET)).ids({ database: "mongodbot_scratch", collection: "orders", filter: { status: "old" }, most: rest.length });
    assert.deepStrictEqual(answer, { ok: true, ids: rest });
  }
});

test("an index list is read with $indexStats, whose spec holds each index's properties; no other answer counts as a list", async (t) => {
  // Rows of MongoDB 9.0.9 through mongodb-mcp-server 3.6.0.
  const listed = await fakeAtlas({ aggregateResult: () => found([
    { name: "status_1", accesses: { ops: { $numberLong: "13" }, since: { $date: "2026-12-26T19:38:32.378Z" } }, spec: { v: 2, key: { status: 1 }, name: "status_1" } },
    { name: "_id_", accesses: { ops: { $numberLong: "0" }, since: { $date: "2026-12-26T19:38:32.354Z" } }, spec: { v: 2, key: { _id: 1 }, name: "_id_" } },
  ]) });
  const uncounted = await fakeAtlas({ aggregateResult: () => found([{ name: "a_1", spec: { key: { a: 1 }, unique: true } }]) });
  const denied = await fakeAtlas({ aggregateResult: () => toolError("secret-1: not authorized") });
  const empty = await fakeAtlas({ aggregateResult: () => found([{ name: "a_1" }]) });
  t.after(() => Promise.all([listed, uncounted, denied, empty].map((fake) => fake.server.close())));
  const ask = (fake) => writer(fake.server).indexes({ database: "mongodbot_scratch", collection: "orders", target: TARGET });
  assert.deepStrictEqual(await ask(listed), { ok: true, indexes: [
    { name: "status_1", spec: { v: 2, key: { status: 1 }, name: "status_1" }, uses: 13, since: 1798313912378 },
    { name: "_id_", spec: { v: 2, key: { _id: 1 }, name: "_id_" }, uses: 0, since: 1798313912354 },
  ] });
  // A use that was not given is not a zero.
  assert.deepStrictEqual(await ask(uncounted), { ok: true, indexes: [{ name: "a_1", spec: { key: { a: 1 }, unique: true }, uses: null, since: null }] });
  assert.deepStrictEqual(listed.log.filter((entry) => entry.method === "tools/call")[1].params.arguments, { database: "mongodbot_scratch", collection: "orders", connectionId: "conn-9", pipeline: [{ $indexStats: {} }, { $project: { _id: 0, name: 1, spec: 1, accesses: 1 } }] });
  const refused = await ask(denied);
  assert.strictEqual(refused.ok, false);
  assert.match(refused.reason, /\*\*\*: not authorized/);
  assert.strictEqual((await ask(empty)).ok, false);
});

test("a collection's load is its documents and the writes counted since start, one row a shard, and only what was read", async (t) => {
  // A row of MongoDB 9.0.9, cut by the pipeline.
  const read = await fakeAtlas({ aggregateResult: () => found([{ count: 1200, writes: { $numberLong: "12400" } }, { count: { $numberLong: "3000000000" }, writes: { $numberLong: "5" } }]) });
  const partly = await fakeAtlas({ aggregateResult: () => found([{ count: 7 }]) });
  const denied = await fakeAtlas({ aggregateResult: () => toolError("not authorized") });
  const none = await fakeAtlas({ aggregateResult: () => found([]) });
  t.after(() => Promise.all([read, partly, denied, none].map((fake) => fake.server.close())));
  const ask = (fake) => writer(fake.server).load({ database: "mongodbot_scratch", collection: "orders", target: TARGET });
  assert.deepStrictEqual(await ask(read), { documents: 3000001200, writes: 12405 });
  assert.deepStrictEqual(read.log.filter((entry) => entry.method === "tools/call")[1].params.arguments.pipeline, [{ $collStats: { count: {}, latencyStats: {} } }, { $project: { _id: 0, count: 1, writes: "$latencyStats.writes.ops" } }]);
  assert.deepStrictEqual(await ask(partly), { documents: 7, writes: null });
  assert.deepStrictEqual(await ask(denied), { documents: null, writes: null });
  assert.deepStrictEqual(await ask(none), { documents: null, writes: null });
});

test("a sign-in Atlas refuses is reported with Atlas's own words, and as not run", async () => {
  const body = { error: 403, errorCode: "IP_ADDRESS_NOT_ON_ACCESS_LIST", detail: "IP address 203.0.113.7 is not allowed to access this resource.", reason: "Forbidden" };
  const { server } = await fakeAtlas({ forbidden: body });
  try {
    const outcome = await writer(server).execute(call());
    assert.strictEqual(outcome.ok, false);
    assert.match(outcome.text, /^Not run: /);
    assert.match(outcome.text, /IP_ADDRESS_NOT_ON_ACCESS_LIST: IP address 203\.0\.113\.7 is not allowed/);
    assert.match(outcome.text, /Nothing was changed/);
    assert.doesNotMatch(outcome.text, /undefined|may or may not/);
  } finally {
    await server.close();
  }
});
