import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { digestSlowQueries } from "./slowQueryDigest.js";

const NS = "shop.orders";

const logLine = (attr: Record<string, unknown>, at = "2026-12-18T12:00:00.000+00:00") => ({
  namespace: NS,
  line: JSON.stringify({ t: { $date: at }, s: "I", c: "COMMAND", id: 51803, ctx: "conn1", msg: "Slow query", attr }),
});

const find = (customer: string, durationMillis: number, at?: string) =>
  logLine(
    {
      type: "command",
      ns: NS,
      appName: "checkout",
      command: {
        find: "orders",
        filter: { customerId: customer, total: { $gt: 9000 }, createdAt: { $gte: { $date: "2026-12-01T00:00:00Z" } } },
        sort: { createdAt: -1 },
        limit: 20,
        lsid: { id: { $uuid: "0b9a3f4e-0000-0000-0000-000000000000" } },
        $db: "shop",
      },
      planSummary: "COLLSCAN",
      planCacheShapeHash: "AA11",
      keysExamined: 0,
      docsExamined: durationMillis * 100,
      nreturned: 3,
      hasSortStage: true,
      durationMillis,
    },
    at,
  );

const vector = logLine({
  type: "command",
  ns: NS,
  command: {
    aggregate: "orders",
    pipeline: [
      { $vectorSearch: { index: "vec", path: "embedding", queryVector: Array.from({ length: 1024 }, () => 0.25), numCandidates: 200, limit: 10 } },
      { $lookup: { from: "customers", localField: "customerId", foreignField: "_id", as: "customer" } },
      { $group: { _id: "$status", n: { $sum: 1 } } },
    ],
  },
  planSummary: "VECTOR_SEARCH",
  durationMillis: 40,
});

const result = (rows: { line: string; namespace: string }[]) =>
  JSON.stringify({
    content: [
      { type: "text", text: "Performance advisor data" },
      { type: "text", text: `WARNING <untrusted-user-data-1234abcd>\n## Slow Query Logs\n${JSON.stringify(rows)}\n</untrusted-user-data-1234abcd>` },
    ],
    isError: false,
    structuredContent: { clusterName: "c0", projectId: "p0", slowQueryLogs: rows },
  });

describe("digestSlowQueries", () => {
  const rows = [find("cus_SECRET_1", 120, "2026-12-18T12:00:00.000+00:00"), find("cus_SECRET_2", 480, "2026-12-18T12:05:00.000+00:00"), vector];
  const digested = digestSlowQueries(result(rows))!;
  const { structuredContent, content } = JSON.parse(digested);
  const summary = structuredContent.slowQueryShapes;

  it("groups lines of one query shape and keeps the numbers that decide an index", () => {
    expect(summary.linesRead).toBe(3);
    expect(summary.shapes).toHaveLength(2);
    expect(summary.shapes[0]).toMatchObject({
      namespace: NS,
      appName: "checkout",
      planSummary: "COLLSCAN",
      count: 2,
      maxMillis: 480,
      totalMillis: 600,
      slowest: { millis: 480, keysExamined: 0, docsExamined: 48000, nreturned: 3 },
      hasSortStage: true,
      first: "2026-12-18T12:00:00.000+00:00",
      last: "2026-12-18T12:05:00.000+00:00",
    });
  });

  it("keeps field names, operators and sort directions, and replaces literal values with their type", () => {
    expect(summary.shapes[0].command).toEqual({
      find: "orders",
      filter: { customerId: "?string", total: { $gt: "?number" }, createdAt: { $gte: "?date" } },
      sort: { createdAt: -1 },
      limit: 20,
    });
    expect(digested).not.toContain("SECRET");
  });

  it("keeps the names a pipeline is indexed by and folds a vector to its length", () => {
    expect(summary.shapes[1].command.pipeline).toEqual([
      { $vectorSearch: { index: "vec", path: "embedding", queryVector: ["?number x1024"], numCandidates: 200, limit: 10 } },
      { $lookup: { from: "customers", localField: "customerId", foreignField: "_id", as: "customer" } },
      { $group: { _id: "$status", n: { $sum: "?number" } } },
    ]);
  });

  it("carries the log lines in neither place afterwards, and keeps the fence around the text", () => {
    expect(structuredContent).not.toHaveProperty("slowQueryLogs");
    expect(content[1].text).not.toContain('"line"');
    expect(content[1].text).toContain("</untrusted-user-data-1234abcd>");
    expect(content[1].text).toContain("structuredContent.slowQueryShapes");
  });

  it("is a small fraction of fifty real-sized lines", () => {
    const fifty = result(Array.from({ length: 50 }, (_, i) => find(`cus_${"x".repeat(600)}_${i}`, 100 + i)));
    expect(digestSlowQueries(fifty)!.length).toBeLessThan(fifty.length / 20);
  });

  it("leaves a result it cannot read as it is", () => {
    expect(digestSlowQueries("not json")).toBeUndefined();
    expect(digestSlowQueries(JSON.stringify({ structuredContent: { suggestedIndexes: [] } }))).toBeUndefined();
  });
});

const shapesOf = (...attrs: Record<string, unknown>[]) => JSON.parse(digestSlowQueries(result(attrs.map((attr) => logLine({ type: "command", ns: NS, planSummary: "IXSCAN { a: 1 }", ...attr }))))!).structuredContent.slowQueryShapes;
const commandOf = (command: Record<string, unknown>) => shapesOf({ command, durationMillis: 100 }).shapes[0].command;

describe("what a slow query shape may carry", () => {
  it("replaces a literal whatever its field is called, and keeps every predicate", () => {
    const shaped = commandOf({ find: "orders", filter: { key: "customer-token", from: "alice@example.org", limit: 1234, signature: "x", path: "$100" } });

    expect(shaped.filter).toEqual({ key: "?string", from: "?string", limit: "?number", signature: "?string", path: "?string" });
  });

  it("replaces a literal inside a projection expression", () => {
    const shaped = commandOf({ aggregate: "orders", pipeline: [{ $project: { a: 1, x: { $literal: 1234 }, y: { $concat: ["$name", "secret"] } } }] });

    expect(shaped.pipeline).toEqual([{ $project: { a: 1, x: { $literal: "?number" }, y: { $concat: ["$name", "?string"] } } }]);
  });

  it("keeps the operands of an expression in order", () => {
    const shaped = commandOf({ find: "orders", filter: { $expr: { $eq: ["$customerId", "$$id"] }, status: { $in: ["a", "b", "c", "d"] } } });

    expect(shaped.filter).toEqual({ $expr: { $eq: ["$customerId", "$$id"] }, status: { $in: ["?string x4"] } });
  });

  it("keeps what decides which index can serve a query", () => {
    const shaped = commandOf({ find: "orders", filter: { a: { $exists: false }, b: { $exists: true }, c: { $type: "string" } }, hint: "ordersByDate", collation: { locale: "en", strength: 2 } });

    expect(shaped).toEqual({ find: "orders", filter: { a: { $exists: false }, b: { $exists: true }, c: { $type: "string" } }, hint: "ordersByDate", collation: { locale: "en", strength: 2 } });
  });

  it("reports the counters of one execution together, the slowest, and every application that ran the shape", () => {
    const run = (appName: string, docsExamined: number, nreturned: number, durationMillis: number) => ({ appName, command: { find: "orders", filter: {} }, planCacheShapeHash: "H", docsExamined, nreturned, durationMillis });
    const [shape] = shapesOf(run("A", 10000, 1, 500), run("B", 100, 100, 900)).shapes;

    expect(shape.slowest).toEqual({ millis: 900, docsExamined: 100, nreturned: 100 });
    expect(shape.appName).toEqual(["A", "B"]);
  });

  it("says when stages or branches are left out, and still tells the queries apart", () => {
    const stages = (last: string) => Array.from({ length: 60 }, (_, i) => ({ $match: { [`f${i}`]: 1 } })).concat([{ $match: { [last]: 1 } }]);
    const summary = shapesOf({ command: { aggregate: "orders", pipeline: stages("x") }, durationMillis: 1 }, { command: { aggregate: "orders", pipeline: stages("y") }, durationMillis: 1 });

    expect(summary.shapes).toHaveLength(2);
    expect(JSON.stringify(summary.shapes[0].command)).toMatch(/more (items|characters)/);
  });

  it("stays bounded however many wide shapes there are", () => {
    const wide = (n: number) => ({ command: { find: "orders", projection: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`field_${n}_${i}`, 1])) }, durationMillis: n });
    const summary = shapesOf(...Array.from({ length: 40 }, (_, n) => wide(n)));

    expect(JSON.stringify(summary).length).toBeLessThan(18_000);
    expect(summary.omittedShapes).toBe(40 - summary.shapes.length);
  });

  it("does not take a missing duration or time for a number", () => {
    const rows = [
      { namespace: NS, line: JSON.stringify({ attr: { command: { find: "orders" }, planCacheShapeHash: "H" } }) },
      logLine({ command: { find: "orders" }, planCacheShapeHash: "H", durationMillis: 100 }, "2026-12-18T14:00:00.000+02:00"),
      logLine({ command: { find: "orders" }, planCacheShapeHash: "H", durationMillis: 50 }, "2026-12-18T13:00:00.000+00:00"),
    ];
    const [shape] = JSON.parse(digestSlowQueries(result(rows))!).structuredContent.slowQueryShapes.shapes;

    expect(shape).toMatchObject({ count: 3, untimed: 1, maxMillis: 100, totalMillis: 150, first: "2026-12-18T14:00:00.000+02:00", last: "2026-12-18T13:00:00.000+00:00" });
  });

  it("leaves no raw line in the text however the section is laid out", () => {
    const rows = [find("cus_SECRET", 100)];
    const laidOut = result(rows).replace(JSON.stringify(JSON.stringify(rows)).slice(1, -1), JSON.stringify(JSON.stringify(rows, null, 2)).slice(1, -1));

    expect(digestSlowQueries(laidOut)).not.toContain("SECRET");
  });
});

describe("lines and stages that could carry a value through", () => {
  it("drops a log in which no line can be read, and says how many there were", () => {
    const digested = digestSlowQueries(result([{ namespace: NS, line: '{"attr":{"command":{"filter":{"email":"SECRET-customer"' }]))!;

    expect(digested).not.toContain("SECRET");
    expect(JSON.parse(digested).structuredContent.slowQueryShapes).toEqual({ linesRead: 0, linesNotRead: 1, shapes: [], omittedShapes: 0 });
  });

  it("masks what a $merge computes, and keeps where it writes", () => {
    const shaped = commandOf({ aggregate: "orders", pipeline: [{ $merge: { into: "totals", on: "_id", whenMatched: [{ $set: { token: "SECRET" } }], whenNotMatched: "insert" } }, { $merge: "plain" }] });

    expect(shaped.pipeline).toEqual([{ $merge: { into: "totals", on: "_id", whenMatched: [{ $set: { token: "?string" } }], whenNotMatched: "insert" } }, { $merge: "plain" }]);
  });
});

// Lines a real 9.0.9 wrote; the scheduled checks are tested on the same ones.
const REAL = JSON.parse(readFileSync(new URL("../../../atlas-app/lib/gate/fixtures/slowQueryWaits.json", import.meta.url), "utf8")).lines as Record<string, { attr: Record<string, unknown> }>;
const real = (name: string, changes: Record<string, unknown> = {}, count = 1) => Array.from({ length: count }, () => ({ ...REAL[name]!.attr, ...changes }));

describe("waiting told from working", () => {
  it("says on what a shape mostly waits, beside its working time and the log's own limit", () => {
    const summary = shapesOf(...real("lockWait", {}, 3));

    expect(summary.shapes[0].time).toEqual({
      workingMillis: 1041,
      waitingMillis: 4563,
      waitingPercent: 81,
      waitedForMillis: { locks: 4566 },
      reading: "mostly waiting for a lock: look for the work it waits behind first",
    });
    expect(summary.shapes[0].slowest.workingMillis).toBe(347);
    expect(summary.limit).toBe("Since MongoDB 8.0 the log's threshold counts working time, so a query that only waits may be missing here.");
  });

  it("does not clear a heavy shape because it waits", () => {
    expect(shapesOf(...real("scanInTicketQueue", {}, 3)).shapes[0].time.reading).toBe("heavy, and also waiting for an execution ticket: it can wait behind copies of itself, so the waiting does not clear it");
    expect(shapesOf(...real("scanInLockQueue")).shapes[0].time.reading).toMatch(/^heavy, and also waiting for a lock/);
  });

  it("does not call a waiting shape heavy for a scan of a few documents, nor a shape conflicted for a few conflicts", () => {
    const calm = { durationMillis: 1200, workingMillis: 1200 };

    expect(shapesOf(...real("lockWait", { planSummary: "COLLSCAN", docsExamined: 90 }, 3)).shapes[0].time.reading).toMatch(/^mostly waiting for a lock/);
    expect(shapesOf(...real("writeConflicts", calm), ...real("writeConflicts", { ...calm, writeConflicts: undefined }, 5)).shapes[0].time.reading).toBe("mostly working");
  });

  it("does not call write conflict retries working, though the server counts them so", () => {
    expect(shapesOf(...real("writeConflicts", {}, 3)).shapes[0].time.reading).toBe("mostly in runs that hit write conflicts: their retries count as working, so it may be waiting for other writes");
  });

  it("says mostly working only when the counters show it", () => {
    expect(shapesOf(...real("scan", {}, 3)).shapes[0].time.reading).toBe("mostly working");
    expect(shapesOf(...real("lockWait", { durationMillis: 1500, workingMillis: 1498, locks: {}, waitForWriteConcernDurationMillis: 1400 })).shapes[0].time.reading).toMatch(/^mostly waiting for write concern/);
    expect(shapesOf(...real("lockWait", { durationMillis: 1500, workingMillis: 3, locks: {} })).shapes[0].time.reading).toMatch(/^mostly waiting, the log does not say for what/);
  });

  it("says nothing when a line has no working time, or only a millisecond a run is unexplained", () => {
    const mixed = shapesOf(...real("lockWait"), ...real("lockWait", { workingMillis: undefined })).shapes[0];
    const old = shapesOf(...real("lockWait", { workingMillis: undefined }));
    const short = shapesOf(...real("lockWait", { durationMillis: 1, workingMillis: 0, locks: {} }, 100)).shapes[0];

    expect(mixed).not.toHaveProperty("time");
    expect(old.shapes[0]).not.toHaveProperty("time");
    expect(old).not.toHaveProperty("limit");
    expect(short.time).not.toHaveProperty("reading");
  });

  it("leaves out the queries of MongoDB's own tools and counts them, but not an application with a similar name", () => {
    const summary = shapesOf(...real("mcpServerScan", { durationMillis: 90000 }), ...real("scan", { appName: "MongoDB Automation Agent v1", durationMillis: 90000 }), ...real("scan", { isFromUserConnection: false, command: { _shardsvrMovePrimary: "x" } }), ...real("lockWait", { appName: "MongoDB Compass" }));

    expect(summary.linesRead).toBe(4);
    expect(summary.linesOfMongoDBsOwnTools).toBe(3);
    expect(summary.shapes.map((shape: { appName: string }) => shape.appName)).toEqual(["MongoDB Compass"]);
    expect(shapesOf(...real("scan"))).not.toHaveProperty("linesOfMongoDBsOwnTools");
  });
});

// Lines a real 9.0.9 wrote for one filter, sent as four different queries.
const SHAPES = JSON.parse(readFileSync(new URL("./fixtures/slow-query-shapes.json", import.meta.url), "utf8")).lines as Record<string, { attr: Record<string, unknown> }>;
const shapeLine = (name: string, changes: Record<string, unknown> = {}) => ({ ...SHAPES[name]!.attr, ...changes });
const hashes = (summary: { shapes: Record<string, unknown>[] }) => summary.shapes.map(({ queryShapeHash, planCacheShapeHash, count }) => ({ queryShapeHash, planCacheShapeHash, count }));

describe("the hash a query shape is named by", () => {
  it("gives each hash under the server's own name", () => {
    expect(hashes(shapesOf(shapeLine("find")))).toEqual([{ queryShapeHash: "5704AB4CE3C666F738C9C5F59ED515BDE7D88B448C5F30877AA4DFE3B3037934", planCacheShapeHash: "A1D9218B", count: 1 }]);
  });

  it("keeps queries apart that only share a planCacheShapeHash, and counts one query once", () => {
    const summary = shapesOf(shapeLine("find"), shapeLine("findWithLimit"), shapeLine("count"), shapeLine("find"), shapeLine("findAndModify"));

    expect(hashes(summary)).toEqual([
      { queryShapeHash: "5704AB4CE3C666F738C9C5F59ED515BDE7D88B448C5F30877AA4DFE3B3037934", planCacheShapeHash: "A1D9218B", count: 2 },
      { queryShapeHash: undefined, planCacheShapeHash: "A1D9218B", count: 1 },
      { queryShapeHash: SHAPES["count"]!.attr["queryShapeHash"], planCacheShapeHash: "A1D9218B", count: 1 },
      { queryShapeHash: SHAPES["findWithLimit"]!.attr["queryShapeHash"], planCacheShapeHash: "A1D9218B", count: 1 },
    ]);
  });

  it("never gives an older line's hash as a queryShapeHash", () => {
    const older = { queryShapeHash: undefined, planCacheShapeHash: undefined };

    expect(hashes(shapesOf(shapeLine("find", older), shapeLine("find", { ...older, durationMillis: 90 })))).toEqual([{ queryShapeHash: undefined, planCacheShapeHash: "A1D9218B", count: 2 }]);
    expect(hashes(shapesOf(shapeLine("find", { ...older, queryHash: undefined })))).toEqual([{ queryShapeHash: undefined, planCacheShapeHash: undefined, count: 1 }]);
  });
});

const SHARDED = JSON.parse(readFileSync(new URL("../../../atlas-app/lib/gate/fixtures/shardedSlowQueries.json", import.meta.url), "utf8")).queries as Record<string, Record<string, Record<string, unknown>>>;
const sharded = (query: string, node: string, count = 1) => Array.from({ length: count }, () => ({ namespace: "shopdb.orders", line: JSON.stringify(SHARDED[query]![node]) }));
const digestOf = (...rows: { line: string; namespace: string }[]) => JSON.parse(digestSlowQueries(result(rows))!).structuredContent.slowQueryShapes;

describe("a sharded cluster's log", () => {
  it("shows a query by the shards' lines, under its own hash, and counts the router's lines", () => {
    const summary = digestOf(...sharded("groupByCustomer", "router", 2), ...sharded("groupByCustomer", "shardA", 2), ...sharded("groupByCustomer", "shardB", 2));

    expect(summary.linesOfRoutersLeftOut).toBe(2);
    expect(summary.shapes).toHaveLength(1);
    expect(summary.shapes[0]).toMatchObject({ queryShapeHash: SHARDED["groupByCustomer"]!["router"]!["attr"] && (SHARDED["groupByCustomer"]!["router"]!["attr"] as Record<string, unknown>)["queryShapeHash"], count: 4, time: { reading: "mostly working" } });
  });

  it("keeps a router's lines when no shard line shows the work, and sends the reader to the shards", () => {
    const summary = digestOf(...sharded("groupByCustomer", "router", 2), ...sharded("indexedFind", "shardA"));

    expect(summary).not.toHaveProperty("linesOfRoutersLeftOut");
    expect(summary.shapes[0].time.reading).toBe("time mostly spent on other shards: they did that work, so look at this query's plan there first");
    expect(digestOf(...sharded("groupByCustomer", "router", 60), ...sharded("groupByCustomer", "shardA"))).not.toHaveProperty("linesOfRoutersLeftOut");
  });
});

describe("work in index keys", () => {
  it("does not clear a count over an index because it waits, nor call an index read heavy for what it returned", () => {
    const count = { docsExamined: 0, keysExamined: 2000000, nreturned: 1, planSummary: "COUNT_SCAN { status: 1 }" };

    expect(shapesOf(...real("scanInTicketQueue", count, 3)).shapes[0].time.reading).toMatch(/^heavy, and also waiting for an execution ticket/);
    expect(shapesOf(...real("scanInTicketQueue", { ...count, nreturned: 2000000 }, 3)).shapes[0].time.reading).toMatch(/^mostly waiting for an execution ticket/);
  });
});

describe("a router's lines that stay", () => {
  it("do not hide the scan the shards logged for the same query", () => {
    const router = JSON.stringify(SHARDED["groupByCustomer"]!["router"]).replace(/"(duration|working)Millis":\d+/g, '"$1Millis":2000');
    const summary = digestOf({ namespace: "shopdb.orders", line: router }, ...sharded("groupByCustomer", "shardA"));

    expect(summary.shapes.map(({ planSummary, slowest }: Record<string, Record<string, number>>) => [planSummary, slowest!["docsExamined"]])).toEqual([[undefined, 0], ["COLLSCAN", 192000]]);
  });
});
