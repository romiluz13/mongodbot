// The runner's MCP client for an approved write. It speaks MCP 2026-07-28 over streamable HTTP (the specification's
// basic/index and basic/transports/streamable-http pages): no handshake and no session; every request carries its
// protocol version, client and capabilities in params._meta and repeats version, method and tool name as headers; a
// reply is JSON or text/event-stream; a result whose resultType is not "complete" (absent counts as complete) is not
// done. No tool the managed server lists declares an x-mcp-header argument, so none is mirrored into a header; a server
// that required one would refuse the call. It exchanges the MCP client credentials at the token_url agent.yaml names
// (client_credentials). A database tool needs the connectionId that the managed server's remote-atlas-connect returns,
// as operationPolicy.ts expects of the agent. Only an approved record reaches this module (writeGate.mjs).
const CLIENT_INFO = { name: "mongodbot-write-gate", version: "0.1.0" };
export const PROTOCOL = "2026-07-28";
export const META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL,
  "io.modelcontextprotocol/clientInfo": CLIENT_INFO,
  "io.modelcontextprotocol/clientCapabilities": {},
};
const CONNECTION_ID = /"connectionId"\s*:\s*"([^"\\]+)"/;
const FOUND = /Found (\d+) documents in the collection/;
// Asked per page; the server may cap it lower, and the next page starts after the last id either way.
const IDS_PAGE = 1000;
const SAMPLE_BYTES = 4 * 1024 * 1024;
const LOST = " It may or may not have reached the server; check before proposing it again.";
// The BSON types an _id can have, in comparison order (MongoDB Manual, reference/bson-type-comparison-order).
const ID_ORDER = [["minKey"], ["null"], ["number"], ["symbol", "string"], ["object"], ["binData"], ["objectId"], ["bool"], ["date"], ["timestamp"], ["javascript"], ["javascriptWithScope"], ["maxKey"]];
// The Extended JSON wrappers the server answers with, by the type each stands for.
const WRAPPED = { $minKey: "minKey", $numberInt: "number", $numberLong: "number", $numberDouble: "number", $numberDecimal: "number", $symbol: "string", $binary: "binData", $uuid: "binData", $oid: "objectId", $date: "date", $timestamp: "timestamp", $code: "javascript", $maxKey: "maxKey" };

function typeOf(id) {
  if (id === null) return "null";
  if (typeof id !== "object") return typeof id === "boolean" ? "bool" : typeof id;
  if (Object.hasOwn(id, "$code") && Object.hasOwn(id, "$scope")) return "javascriptWithScope";
  return WRAPPED[Object.keys(id)[0]] ?? "object";
}

// The ids that sort after this one. $gt matches within one type only, so every later type is asked for by name. $gt from
// minKey would match every type, and nothing is greater than NaN, which sorts before the other numbers.
function after(id) {
  const type = typeOf(id);
  const notANumber = id?.$numberDouble === "NaN" || id?.$numberDecimal === "NaN";
  const either = type === "minKey" || type === "null" ? [] : [{ _id: notANumber ? { $gte: { $numberDouble: "-Infinity" } } : { $gt: id } }];
  const later = ID_ORDER.slice(ID_ORDER.findIndex((names) => names.includes(type)) + 1).flat();
  if (later.length > 0) either.push({ _id: { $type: later } });
  return either.length === 1 ? either[0] : { $or: either };
}

// list-collections gives names only, so $collStats says what a collection is: its storageStats holds `timeseries` for a
// time series collection (MongoDB Manual, aggregation/collStats); mongod 9.0.8 gave none for regular, capped or clustered.
const KIND_PIPELINE = [{ $collStats: { storageStats: {} } }, { $project: { _id: 0, timeseries: { $eq: [{ $type: "$storageStats.timeseries" }, "object"] } } }];

// The spec of an index holds its properties (unique, expireAfterSeconds), which the collection-indexes tool leaves out.
// `accesses` counts the uses on the node that answered only, since that node started or the index was last changed
// (MongoDB Manual, reference/operator/aggregation/indexStats).
const INDEX_PIPELINE = [{ $indexStats: {} }, { $project: { _id: 0, name: 1, spec: 1, accesses: 1 } }];

// The documents by the collection's metadata, and the writes the node that answered took since it started
// (MongoDB Manual, reference/operator/aggregation/collStats).
const LOAD_PIPELINE = [{ $collStats: { count: {}, latencyStats: {} } }, { $project: { _id: 0, count: 1, writes: "$latencyStats.writes.ops" } }];

// The server writes a 64-bit count as {"$numberLong": "13"}. What is no number is null, never 0.
function countOf(value) {
  const count = typeof value === "number" ? value : typeof value?.$numberLong === "string" ? Number(value.$numberLong) : NaN;
  return Number.isFinite(count) ? count : null;
}

function indexRow({ name, spec, accesses }) {
  const since = Date.parse(accesses?.since?.$date);
  return { name, spec, uses: countOf(accesses?.ops), since: Number.isNaN(since) ? null : since };
}

// One row a shard.
function totalOf(rows, field) {
  const counts = rows.map((row) => countOf(row?.[field]));
  return counts.length === 0 || counts.includes(null) ? null : counts.reduce((sum, count) => sum + count, 0);
}

// A reply's JSON-RPC messages, from a JSON body or an event stream; what does not parse is no message.
export function messagesIn(type, text) {
  const frames = type.includes("text/event-stream")
    ? text.split(/\r?\n\r?\n/).map((block) => block.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n")).filter(Boolean)
    : [text];
  return frames.flatMap((frame) => {
    try {
      return [JSON.parse(frame)];
    } catch {
      return [];
    }
  });
}

const unnamed = (why) => Object.assign(new Error(why), { unbindable: why });

export function createMcpWriter({ url, tokenUrl, clientId, clientSecret, fetch: send = globalThis.fetch, timeoutMs = 30_000 }) {
  async function token() {
    const reply = await send(tokenUrl, {
      method: "POST",
      headers: { authorization: "Basic " + Buffer.from(clientId + ":" + clientSecret).toString("base64"), "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: "grant_type=client_credentials",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!reply.ok) throw new Error("the MCP credential was refused (HTTP " + reply.status + ")");
    const { access_token: accessToken } = await reply.json();
    if (typeof accessToken !== "string" || accessToken === "") throw new Error("the token answer has no access token");
    return accessToken;
  }

  // An MCP error is {code, message}; Atlas answers a refused caller with its own {errorCode, detail}.
  const errorText = (error) => "MCP error " + error.code + ": " + String(error.message).slice(0, 300);
  function refusalText(body) {
    if (typeof body?.error?.code === "number") return errorText(body.error);
    return [body?.errorCode, body?.detail].filter((part) => typeof part === "string" && part !== "").join(": ").slice(0, 300);
  }

  async function readReply(reply, id) {
    const messages = messagesIn(String(reply.headers.get("content-type") ?? ""), await reply.text());
    if (!reply.ok) {
      const why = messages.map(refusalText).find(Boolean);
      const error = new Error("the MCP server answered HTTP " + reply.status + (why ? ": " + why : ""));
      // Turned away at the door, so the call never ran.
      if (reply.status === 401 || reply.status === 403) error.refusedAccess = true;
      throw error;
    }
    const message = messages.find((entry) => entry?.id === id);
    if (!message) throw new Error("the MCP server sent no answer to request " + id);
    if (message.error) throw new Error(errorText(message.error));
    const type = message.result?.resultType ?? "complete";
    if (type !== "complete") throw new Error("the MCP server answered with resultType " + String(type).slice(0, 40) + ", which this client cannot complete");
    return message.result;
  }

  function toolCaller(accessToken) {
    let next = 1;
    return async (name, args) => {
      const id = next++;
      const reply = await send(url, {
        method: "POST",
        headers: { authorization: "Bearer " + accessToken, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": PROTOCOL, "mcp-method": "tools/call", "mcp-name": name },
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args, _meta: META } }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      return readReply(reply, id);
    };
  }

  const textOf = (result) => (result?.content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("\n");

  const shown = (message) => String(message).replaceAll(clientSecret, "***").slice(0, 200);

  async function connect(callTool, target) {
    const connected = await callTool("remote-atlas-connect", { projectId: target.projectId, clusterName: target.clusterName });
    const id = connected?.structuredContent?.connectionId ?? CONNECTION_ID.exec(textOf(connected))?.[1];
    return connected?.isError || typeof id !== "string" ? { refusal: "the server gave no connection to " + target.clusterName + ". " + textOf(connected).slice(0, 300) } : { id };
  }

  const failure = (err) => String(err.message).replaceAll(clientSecret, "***").slice(0, 300);

  async function open(target) {
    let callTool;
    let connectionId;
    try {
      callTool = toolCaller(await token());
      const connection = await connect(callTool, target);
      if (connection.refusal) return { ok: false, reason: shown(connection.refusal) };
      connectionId = connection.id;
    } catch (err) {
      return { ok: false, reason: shown(err.message) };
    }
    // $collStats also fails for a collection that is not there, which list-collections then tells apart.
    async function isTimeSeries(database, collection) {
      const result = await callTool("aggregate", { database, collection, connectionId, pipeline: KIND_PIPELINE });
      const documents = result?.structuredContent?.documents;
      if (result?.isError !== true && Array.isArray(documents) && documents.length > 0 && documents.every((document) => typeof document?.timeseries === "boolean")) return documents.some((document) => document.timeseries);
      const listed = await callTool("list-collections", { database, connectionId });
      const names = listed?.structuredContent?.collections;
      if (listed?.isError !== true && Array.isArray(names) && !names.some((entry) => entry?.name === collection)) return false;
      throw new Error(textOf(result) || "no collection type in the answer");
    }
    return {
      ok: true,
      // How many documents the filter selects and how many the collection holds, by the hosted count tool (mongodb-mcp-server
      // tools-mongodb read/count.ts: argument `query`, structured result { count }). Resolves { ok, matched, total } or { ok: false, reason }.
      // With `typed` the collection's type is read first: { ok: true, timeSeries: true } with nothing counted, or
      // { ok: false, untyped } where it cannot be read.
      // With `matchedOnly` the collection is not counted: { ok, matched }. The hosted count tool reads every document when it gets no query.
      async count({ database, collection, filter, typed, matchedOnly }) {
        if (typed) {
          try {
            if (await isTimeSeries(database, collection)) return { ok: true, timeSeries: true };
          } catch (err) {
            return { ok: false, untyped: shown(err.message), reason: shown(err.message) };
          }
        }
        try {
          const ask = async (query) => {
            const result = await callTool("count", { database, collection, connectionId, ...(query === undefined ? {} : { query }) });
            const found = result?.structuredContent?.count ?? Number(FOUND.exec(textOf(result))?.[1]);
            if (result?.isError || !Number.isInteger(found)) throw new Error(textOf(result) || "no count in the answer");
            return found;
          };
          if (matchedOnly === true) return { ok: true, matched: await ask(filter) };
          const total = await ask(undefined);
          return { ok: true, matched: filter === undefined ? total : await ask(filter), total };
        } catch (err) {
          return { ok: false, reason: shown(err.message) };
        }
      },
      // Resolves { ok, indexes: [{ name, spec, uses, since }] }, with null for a use or a time not given, or { ok: false, reason }.
      async indexes({ database, collection }) {
        try {
          const result = await callTool("aggregate", { database, collection, connectionId, pipeline: INDEX_PIPELINE });
          const documents = result?.structuredContent?.documents;
          const complete = Array.isArray(documents) && documents.every((index) => typeof index?.name === "string" && index.spec !== null && typeof index.spec === "object");
          if (result?.isError === true || !complete) throw new Error(textOf(result) || "no index list in the answer");
          return { ok: true, indexes: documents.map(indexRow) };
        } catch (err) {
          return { ok: false, reason: shown(err.message) };
        }
      },
      // Resolves { documents, writes }, each null where it was not read.
      async load({ database, collection }) {
        try {
          const result = await callTool("aggregate", { database, collection, connectionId, pipeline: LOAD_PIPELINE });
          const rows = result?.isError !== true && Array.isArray(result?.structuredContent?.documents) ? result.structuredContent.documents : [];
          return { documents: totalOf(rows, "count"), writes: totalOf(rows, "writes") };
        } catch {
          return { documents: null, writes: null };
        }
      },
      // The first documents a plain find gives, with only the projected fields; the server may give fewer. Resolves
      // { ok, documents } or { ok: false } without a reason, which could quote a document.
      async sample({ database, collection, projection, limit }) {
        try {
          const result = await callTool("find", { database, collection, connectionId, filter: {}, projection, limit, responseBytesLimit: SAMPLE_BYTES });
          const documents = result?.structuredContent?.documents;
          return result?.isError !== true && Array.isArray(documents) ? { ok: true, documents } : { ok: false };
        } catch {
          return { ok: false };
        }
      },
      // The _id of every document the filter selects, up to the first page that goes past `most`. `unbindable` says why
      // the documents cannot be named by their ids at all, which no second read changes.
      async ids({ database, collection, filter, most }) {
        const ids = [];
        const seen = new Set();
        try {
          while (ids.length <= most) {
            const from = ids.length === 0 ? filter : { $and: [filter, after(ids.at(-1))] };
            const result = await callTool("find", { database, collection, connectionId, filter: from, projection: { _id: 1 }, sort: { _id: 1 }, limit: IDS_PAGE });
            const documents = result?.structuredContent?.documents;
            if (result?.isError || !Array.isArray(documents)) throw new Error(textOf(result) || "no documents in the answer");
            if (documents.length === 0) break;
            for (const document of documents) {
              if (document === null || typeof document !== "object" || !Object.hasOwn(document, "_id")) throw unnamed("a document came back without an _id");
              const key = JSON.stringify(document._id);
              if (seen.has(key)) throw unnamed("the server gave the same _id twice");
              seen.add(key);
              ids.push(document._id);
            }
          }
          return { ok: true, ids };
        } catch (err) {
          return { ok: false, reason: shown(err.message), ...(err.unbindable ? { unbindable: err.unbindable } : {}) };
        }
      },
      // Resolves { ok, text, changed }. `changed` is how many documents the server says it deleted or matched.
      async write({ tool, arguments: args }) {
        try {
          const result = await callTool(tool, { ...args, connectionId });
          const changed = result?.structuredContent?.deletedCount ?? result?.structuredContent?.matchedCount;
          return { ok: result?.isError !== true, changed: Number.isInteger(changed) ? changed : undefined, text: textOf(result) };
        } catch (err) {
          if (err.refusedAccess) return { ok: false, text: "Not run: " + failure(err).replace(/\.?$/, ".") + " Nothing was changed." };
          return { ok: false, text: "The call failed: " + failure(err) + LOST };
        }
      },
    };
  }

  return {
    open,
    async count(call) {
      const session = await open(call.target);
      return session.ok ? session.count(call) : session;
    },
    async indexes(call) {
      const session = await open(call.target);
      return session.ok ? session.indexes(call) : session;
    },
    async load(call) {
      const session = await open(call.target);
      return session.ok ? session.load(call) : { documents: null, writes: null };
    },
    async sample(call) {
      const session = await open(call.target);
      return session.ok ? session.sample(call) : { ok: false };
    },
    // One read tool, for what the gate must know about Atlas before and after a gated write. Resolves
    // { ok, structured, text } or { ok: false, reason }. list-databases is asked by cluster ({ projectId, clusterName }):
    // it takes a connectionId (mongodb-mcp-server 3.6.0 metadata/listDatabases.js), so the runner connects first.
    async read(tool, args) {
      try {
        const callTool = toolCaller(await token());
        let callArguments = args;
        if (tool === "list-databases") {
          const connection = await connect(callTool, args);
          if (connection.refusal) return { ok: false, reason: shown(connection.refusal) };
          callArguments = { connectionId: connection.id };
        }
        const result = await callTool(tool, callArguments);
        return result?.isError ? { ok: false, reason: shown(textOf(result)) } : { ok: true, structured: result?.structuredContent, text: textOf(result) };
      } catch (err) {
        return { ok: false, reason: shown(err.message) };
      }
    },
    // Resolves { ok, text }; throws only for a failure before the write was sent, which the gate records as failed.
    async execute({ tool, arguments: args, target }) {
      let callTool;
      try {
        callTool = toolCaller(await token());
      } catch (err) {
        return { ok: false, text: "Not run: " + failure(err) };
      }
      try {
        const callArguments = { ...args };
        if (tool === "atlas-pause-resume-cluster") callArguments.action = String(args.action).toUpperCase();
        if (Object.hasOwn(args, "database")) {
          const connection = await connect(callTool, target);
          if (connection.refusal) return { ok: false, text: "Not run: " + connection.refusal };
          callArguments["connectionId"] = connection.id;
        }
        const result = await callTool(tool, callArguments);
        return { ok: result?.isError !== true, text: textOf(result) };
      } catch (err) {
        if (err.refusedAccess) return { ok: false, text: "Not run: " + failure(err).replace(/\.?$/, ".") + " Nothing was changed." };
        return { ok: false, text: "The call failed: " + failure(err) + LOST };
      }
    },
  };
}
