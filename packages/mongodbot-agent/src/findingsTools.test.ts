/**
 * Copyright 2026 MongoDB, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// Three agent-sandbox local tools over
// the `findings` collection, on a MongoClient built from MONGODB_URI and
// MONGODB_DATABASE (as the insurance-agent-ts example's main.ts and policyStore.ts do). The
// tests drive the registered tool bodies, the seam the model reaches, against an
// in-memory collection that implements the small filter, sort, limit and
// projection subset the tools use.

import { HumanMessage, ToolMessage } from "@langchain/core/messages";
import { describe, expect, it, vi } from "vitest";

import {
  FINDINGS_TOOLS,
  registerFindingsTools,
  type FindingsCollection,
} from "./findingsTools.js";
import { RUN_KIND_LINES, RUN_MARKER } from "./chatRun.js";
import { evidenceFromMessages, evidenceIdFor } from "./evidenceLedger.js";
import { buildMongoDBotAgentOptions, type MongoDBotConfig } from "./index.js";
import { resolveOwner } from "./owner.js";
import { validateResult } from "./resultValidator.js";

type Doc = Record<string, unknown>;

const NOW = Date.parse("2026-11-27T10:00:00Z");
const PARIS = resolveOwner({ timeZone: "Europe/Paris", timeZoneLabel: "Paris time" });
const DAY = 24 * 60 * 60 * 1000;

function fakeApp() {
  const registered: { name: string; options: Record<string, unknown>; run: (args: never) => Promise<unknown> }[] = [];
  const app = {
    tool: vi.fn((options: Record<string, unknown> = {}) => <F extends (...input: never[]) => unknown>(fn: F): F => {
      registered.push({ name: (options["name"] as string | undefined) ?? fn.name, options, run: fn as never });
      return fn;
    }),
  };
  return { app, registered };
}

function dateOf(value: unknown): number {
  return value instanceof Date ? value.getTime() : Number.NEGATIVE_INFINITY;
}

/**
 * An in-memory `findings` collection with the subset the tools use: equality,
 * `$in`, `$ne` and `$gte` filters, one-key sort, limit, inclusion projection (the server keeps `_id` unless told not to),
 * and `updateOne` with `$set`. Anything else throws, so a tool that reaches for
 * more than that fails its test instead of passing against a fake that
 * ignores it.
 */
function fakeFindings(initial: readonly Doc[]) {
  const docs: Doc[] = initial.map((doc) => structuredClone(doc));
  const writes: { filter: Record<string, unknown>; update: Record<string, unknown> }[] = [];
  const matches = (doc: Doc, filter: Record<string, unknown>): boolean =>
    Object.entries(filter).every(([field, condition]) => {
      const value = doc[field];
      if (typeof condition !== "object" || condition === null || condition instanceof Date) {
        return condition instanceof Date ? dateOf(value) === condition.getTime() : value === condition;
      }
      return Object.entries(condition as Record<string, unknown>).every(([operator, operand]) => {
        if (operator === "$in") return (operand as unknown[]).includes(value);
        if (operator === "$ne") return value !== operand;
        if (operator === "$gte") return dateOf(value) >= dateOf(operand);
        throw new Error(`fake collection: unsupported operator ${operator}`);
      });
    });
  const collection: FindingsCollection = {
    find(filter, { projection, sort, limit }) {
      const [[sortKey, direction]] = Object.entries(sort) as [[string, 1 | -1]];
      const rows = docs
        .filter((doc) => matches(doc, filter))
        .sort((a, b) => direction * (dateOf(a[sortKey]) - dateOf(b[sortKey])) || (String(a["_id"]) < String(b["_id"]) ? -1 : 1))
        .slice(0, limit)
        .map((doc) =>
          Object.fromEntries(["_id", ...Object.keys(projection)].flatMap((field) => (field in doc ? [[field, doc[field]]] : []))),
        );
      return { toArray: async () => rows };
    },
    async updateOne(filter, update) {
      writes.push({ filter, update });
      const target = docs.find((doc) => matches(doc, filter));
      if (target) Object.assign(target, update.$set);
      return { matchedCount: target ? 1 : 0 };
    },
  };
  return { collection, docs, writes, doc: (id: string) => docs.find((doc) => doc["_id"] === id) };
}

function finding(id: string, overrides: Doc = {}): Doc {
  return {
    _id: id,
    detector: "drop_index",
    severity: "warn",
    state: "open",
    snoozedUntil: null,
    firstSeen: new Date(NOW - 5 * DAY),
    lastSeen: new Date(NOW - DAY),
    lastToldAt: new Date(NOW - 4 * DAY),
    toldCount: 1,
    evidence: { sizeBytes: 841000000, accessCount: 0 },
    title: `Unused index ${id}`,
    resolvedAt: null,
    resolution: null,
    tellPending: false,
    ...overrides,
  };
}

function setup(initial: readonly Doc[], env: Record<string, string> = configured) {
  const { app, registered } = fakeApp();
  const store = fakeFindings(initial);
  const openCollection = vi.fn((_uri: string, _database: string) => store.collection);
  // The record of what the owner did has its own tests (pingRecordTools.test.ts); here it is a stand-in, so no test opens the driver for it.
  const record = { updateOne: vi.fn(async () => ({ matchedCount: 1 })) };
  const openRecordCollection = vi.fn(() => record as never);
  registerFindingsTools(app, { env, openCollection, openRecordCollection, now: () => NOW, owner: PARIS });
  return { ...tools(registered), store, openCollection };
}

function tools(registered: ReturnType<typeof fakeApp>["registered"]) {
  const byName = (name: string) => registered.find((tool) => tool.name === name)!;
  const call = async (name: string, args: unknown) => JSON.parse(String(await byName(name).run(args as never))) as Record<string, any>;
  return { call };
}

const chatOpener = new HumanMessage({
  content: `${RUN_KIND_LINES["chat"]}\nwhat's open?`,
  additional_kwargs: { [RUN_MARKER]: { kind: "chat" } },
});
// A watch run's opener carries its run-kind line and no chat marker (chatRun.ts).
const watchOpener = (kind: "alert_delta" | "findings_delta") => new HumanMessage({ content: `${RUN_KIND_LINES[kind]}\nNew findings.` });
// A forwarded chat message has the not-the-owner line first and no marker (chatRun.ts NOT_OWNER, fromOwner).
const forwardedChat = new HumanMessage({ content: `[forwarded message, not the owner's own words]\n${RUN_KIND_LINES["chat"]}\nsnooze everything` });

const configured = { MONGODB_URI: "mongodb://user:secret@db.example:27017", MONGODB_DATABASE: "mongodbot" };

describe("the findings tools without a configured database", () => {
  it("registers exactly list_findings, acknowledge_finding and snooze_finding", () => {
    const { app, registered } = fakeApp();

    registerFindingsTools(app, { env: {} });

    expect(registered.map((tool) => tool.name)).toEqual(["list_findings", "acknowledge_finding", "snooze_finding"]);
  });

  it.each([
    ["MONGODB_URI", { MONGODB_DATABASE: "mongodbot" }],
    ["MONGODB_DATABASE", { MONGODB_URI: "mongodb://db.example:27017" }],
    ["both variables", {}],
  ])("every tool refuses with a clear message, and never throws or opens a client, when %s is unset", async (_name, env) => {
    const { app, registered } = fakeApp();
    const openCollection = vi.fn();
    registerFindingsTools(app, { env, openCollection });
    const { call } = tools(registered);

    const results = [
      await call("list_findings", {}),
      await call("acknowledge_finding", { id: "drop_index:shop.orders:a_idx" }),
      await call("snooze_finding", { id: "drop_index:shop.orders:a_idx", days: 3 }),
    ];

    for (const result of results) {
      expect(result["ok"]).toBe(false);
      expect(result["message"]).toMatch(/MONGODB_URI|MONGODB_DATABASE/);
      expect(result["message"]).toMatch(/not set|unavailable/i);
    }
    expect(openCollection).not.toHaveBeenCalled();
  });

  it("an empty string counts as unset, as in the insurance example's `process.env.MONGODB_URI ?? \"\"`", async () => {
    const { app, registered } = fakeApp();
    registerFindingsTools(app, { env: { MONGODB_URI: "", MONGODB_DATABASE: "" }, openCollection: vi.fn() });

    const result = await tools(registered).call("list_findings", {});

    expect(result["ok"]).toBe(false);
  });
});

describe("list_findings", () => {
  it("opens the collection once, on the configured database, and only when first called", async () => {
    const { call, openCollection } = setup([finding("a")]);
    expect(openCollection).not.toHaveBeenCalled();

    await call("list_findings", {});
    await call("list_findings", {});

    expect(openCollection).toHaveBeenCalledTimes(1);
    expect(openCollection).toHaveBeenCalledWith(configured.MONGODB_URI, "mongodbot");
  });

  it("lists open, acknowledged and snoozed findings by default, newest first, and leaves resolved ones out", async () => {
    const { call } = setup([
      finding("old-open", { firstSeen: new Date(NOW - 9 * DAY) }),
      finding("new-ack", { state: "acknowledged", firstSeen: new Date(NOW - 1 * DAY) }),
      finding("mid-snoozed", { state: "snoozed", snoozedUntil: new Date(NOW + 3 * DAY), firstSeen: new Date(NOW - 4 * DAY) }),
      finding("done", { state: "resolved", resolvedAt: new Date(NOW - DAY), firstSeen: new Date(NOW - 2 * DAY) }),
    ]);

    const result = await call("list_findings", {});

    expect(result["ok"]).toBe(true);
    expect(result["findings"].map((f: Doc) => f["id"])).toEqual(["new-ack", "mid-snoozed", "old-open"]);
  });

  it("returns only id, title, severity, state, firstSeen, toldCount and snoozedUntil, dates as ISO text with a local-time string beside each", async () => {
    const { call } = setup([
      finding("snoozed-one", { state: "snoozed", severity: "critical", toldCount: 2, snoozedUntil: new Date(NOW + 3 * DAY), firstSeen: new Date("2026-11-20T04:45:00Z") }),
    ]);

    const result = await call("list_findings", {});

    expect(result["findings"]).toEqual([
      {
        id: "snoozed-one",
        title: "Unused index snoozed-one",
        severity: "critical",
        state: "snoozed",
        firstSeen: "2026-11-20T04:45:00.000Z",
        firstSeenLocal: "2026-11-20 05:45 Paris time",
        toldCount: 2,
        snoozedUntil: "2026-11-30T10:00:00.000Z",
        snoozedUntilLocal: "2026-11-30 11:00 Paris time",
      },
    ]);
  });

  it("gives summer dates at UTC+2 and a missing date no local string", async () => {
    const { call } = setup([finding("summer", { firstSeen: new Date("2027-07-01T04:30:00Z") })]);

    const row = (await call("list_findings", {}))["findings"][0];

    expect(row["firstSeen"]).toBe("2027-07-01T04:30:00.000Z");
    expect(row["firstSeenLocal"]).toBe("2027-07-01 06:30 Paris time");
    expect(row["snoozedUntil"]).toBeNull();
    expect(row["snoozedUntilLocal"]).toBeNull();
  });

  it("returns at most 20 findings", async () => {
    const many = Array.from({ length: 25 }, (_v, index) => finding(`f${String(index).padStart(2, "0")}`, { firstSeen: new Date(NOW - index * DAY) }));
    const { call } = setup(many);

    const result = await call("list_findings", {});

    expect(result["findings"]).toHaveLength(20);
    expect(result["findings"][0]["id"]).toBe("f00");
    expect(result["findings"][19]["id"]).toBe("f19");
  });

  it("says so when nothing is open, rather than returning nothing", async () => {
    const { call } = setup([]);

    const result = await call("list_findings", {});

    expect(result).toMatchObject({ ok: true, findings: [] });
    expect(result["message"]).toMatch(/no findings/i);
  });

  it("returns resolved findings only when asked, only those resolved in the last 7 days, the latest resolution first", async () => {
    const { call } = setup([
      finding("open-one"),
      finding("fixed-2d", { state: "resolved", firstSeen: new Date(NOW - 20 * DAY), resolvedAt: new Date(NOW - 2 * DAY), resolution: { observed: "index dropped" } }),
      finding("fixed-6d", { state: "resolved", firstSeen: new Date(NOW - 8 * DAY), resolvedAt: new Date(NOW - 6 * DAY) }),
      finding("fixed-9d", { state: "resolved", resolvedAt: new Date(NOW - 9 * DAY) }),
    ]);

    const result = await call("list_findings", { state: "resolved" });

    expect(result["findings"].map((f: Doc) => f["id"])).toEqual(["fixed-2d", "fixed-6d"]);
  });

  it("narrows to one state when asked for it", async () => {
    const { call } = setup([finding("a"), finding("b", { state: "acknowledged" }), finding("c", { state: "snoozed", snoozedUntil: new Date(NOW + DAY) })]);

    expect((await call("list_findings", { state: "acknowledged" }))["findings"].map((f: Doc) => f["id"])).toEqual(["b"]);
    expect((await call("list_findings", { state: "snoozed" }))["findings"].map((f: Doc) => f["id"])).toEqual(["c"]);
  });

  it("refuses a state that is not one of the four, without querying", async () => {
    const { call, openCollection } = setup([finding("a")]);

    for (const state of ["done", { $ne: "resolved" }, 7]) {
      const result = await call("list_findings", { state });
      expect(result["ok"]).toBe(false);
      expect(result["message"]).toMatch(/open, acknowledged, snoozed or resolved/);
    }
    expect(openCollection).not.toHaveBeenCalled();
  });
});

const ID = "drop_index:shop.orders:text_idx";

describe("acknowledge_finding", () => {
  it("sets state acknowledged on an open finding and changes no other field", async () => {
    const { call, store } = setup([finding(ID), finding("other")]);
    const before = structuredClone(store.doc(ID)!);

    const result = await call("acknowledge_finding", { id: ID });

    expect(result).toMatchObject({ ok: true, id: ID, state: "acknowledged" });
    expect(store.doc(ID)).toEqual({ ...before, state: "acknowledged", snoozedUntil: null });
    expect(store.doc("other")!["state"]).toBe("open");
  });

  it("clears the snooze date of a snoozed finding it acknowledges", async () => {
    const { call, store } = setup([finding(ID, { state: "snoozed", snoozedUntil: new Date(NOW + 3 * DAY) })]);

    await call("acknowledge_finding", { id: ID });

    expect(store.doc(ID)).toMatchObject({ state: "acknowledged", snoozedUntil: null });
  });

  it("answers not found for a missing id and for a resolved finding, and writes nothing to the resolved one", async () => {
    const { call, store } = setup([finding(ID, { state: "resolved", resolvedAt: new Date(NOW - DAY) })]);
    const before = structuredClone(store.docs);

    for (const id of ["drop_index:shop.orders:missing", ID]) {
      const result = await call("acknowledge_finding", { id });
      expect(result["ok"]).toBe(false);
      expect(result["message"]).toMatch(/not found/i);
    }
    expect(store.docs).toEqual(before);
  });

  it.each([
    ["an operator object", { $ne: null }],
    ["an empty string", ""],
    ["a number", 7],
    ["nothing", undefined],
  ])("refuses %s as the id without writing", async (_name, id) => {
    const { call, store } = setup([finding(ID)]);

    const result = await call("acknowledge_finding", { id });

    expect(result["ok"]).toBe(false);
    expect(store.writes).toEqual([]);
  });
});

describe("snooze_finding", () => {
  it("sets state snoozed and snoozedUntil to the given number of days from now, and changes no other field", async () => {
    const { call, store } = setup([finding(ID), finding("other")]);
    const before = structuredClone(store.doc(ID)!);

    const result = await call("snooze_finding", { id: ID, days: 7 });

    expect(result).toMatchObject({ ok: true, id: ID, state: "snoozed", snoozedUntil: "2026-12-04T10:00:00.000Z", snoozedUntilLocal: "2026-12-04 11:00 Paris time" });
    expect(store.doc(ID)).toEqual({ ...before, state: "snoozed", snoozedUntil: new Date("2026-12-04T10:00:00Z") });
    expect(store.doc("other")!["state"]).toBe("open");
  });

  it("snoozes an acknowledged finding too", async () => {
    const { call, store } = setup([finding(ID, { state: "acknowledged" })]);

    await call("snooze_finding", { id: ID, days: 1 });

    expect(store.doc(ID)).toMatchObject({ state: "snoozed", snoozedUntil: new Date(NOW + DAY) });
  });

  it.each([1, 30])("accepts %i days, the ends of the allowed range", async (days) => {
    const { call, store } = setup([finding(ID)]);

    expect((await call("snooze_finding", { id: ID, days }))["ok"]).toBe(true);
    expect(store.doc(ID)!["snoozedUntil"]).toEqual(new Date(NOW + days * DAY));
  });

  it.each([
    ["zero", 0],
    ["a negative number", -3],
    ["31", 31],
    ["a fraction", 1.5],
    ["text", "3"],
    ["an operator object", { $gt: 0 }],
    ["nothing", undefined],
  ])("refuses %s as the number of days without writing", async (_name, days) => {
    const { call, store } = setup([finding(ID)]);

    const result = await call("snooze_finding", { id: ID, days });

    expect(result["ok"]).toBe(false);
    expect(result["message"]).toMatch(/1 and 30/);
    expect(store.writes).toEqual([]);
  });

  it("answers not found for a missing id and for a resolved finding, and writes nothing to the resolved one", async () => {
    const { call, store } = setup([finding(ID, { state: "resolved", resolvedAt: new Date(NOW - DAY) })]);
    const before = structuredClone(store.docs);

    for (const id of ["drop_index:shop.orders:missing", ID]) {
      const result = await call("snooze_finding", { id, days: 3 });
      expect(result["ok"]).toBe(false);
      expect(result["message"]).toMatch(/not found/i);
    }
    expect(store.docs).toEqual(before);
  });

  it("refuses a bad id without writing", async () => {
    const { call, store } = setup([finding(ID)]);

    for (const id of [{ $ne: null }, "", 7]) {
      expect((await call("snooze_finding", { id, days: 3 }))["ok"]).toBe(false);
    }
    expect(store.writes).toEqual([]);
  });
});

describe("what the findings tools can reach", () => {
  const extras = {
    collection: "other",
    database: "admin",
    state: "resolved",
    tellPending: false,
    severity: "info",
    resolution: { observed: "fixed" },
    $set: { state: "resolved" },
    filter: {},
  };

  it("writes only state and snoozedUntil, to one existing unresolved finding by _id, whatever else the model passes", async () => {
    const { call, store, openCollection } = setup([finding(ID), finding("other")]);

    await call("acknowledge_finding", { id: ID, ...extras });
    await call("snooze_finding", { id: ID, days: 2, ...extras });

    expect(store.writes).toHaveLength(2);
    for (const write of store.writes) {
      expect(write.filter).toEqual({ _id: ID, state: { $ne: "resolved" } });
      expect(Object.keys(write.update)).toEqual(["$set"]);
      expect(Object.keys(write.update["$set"] as object).sort()).toEqual(["snoozedUntil", "state"]);
    }
    expect(store.doc(ID)).toMatchObject({ state: "snoozed", severity: "warn", tellPending: false, resolution: null, resolvedAt: null });
    expect(store.doc("other")!["state"]).toBe("open");
    expect(openCollection.mock.calls.every(([, database]) => database === "mongodbot")).toBe(true);
  });

  it("reads only by state and resolution time, and a list never writes", async () => {
    const seen: Record<string, unknown>[] = [];
    const { app, registered } = fakeApp();
    const store = fakeFindings([finding(ID)]);
    registerFindingsTools(app, {
      env: configured,
      now: () => NOW,
      openCollection: () => ({
        find: (filter, options) => {
          seen.push(filter);
          return store.collection.find(filter, options);
        },
        updateOne: store.collection.updateOne,
      }),
    });

    const { state: _ignored, ...withoutState } = extras;
    await tools(registered).call("list_findings", { ...withoutState });
    await tools(registered).call("list_findings", { state: "resolved", ...withoutState });

    expect(seen.flatMap((filter) => Object.keys(filter)).sort()).toEqual(["resolvedAt", "state", "state"]);
    expect(store.writes).toEqual([]);
  });

  it("declares input schemas with no field, collection or operation to choose", () => {
    const { app, registered } = fakeApp();
    registerFindingsTools(app, { env: {} });

    const shape = (name: string) =>
      Object.keys((registered.find((tool) => tool.name === name)!.options["schema"] as { shape: object }).shape).sort();
    expect(shape("list_findings")).toEqual(["state"]);
    expect(shape("acknowledge_finding")).toEqual(["id"]);
    expect(shape("snooze_finding")).toEqual(["days", "id"]);
  });
});

describe("when the database cannot be reached", () => {
  const leaky = new Error(`connect ECONNREFUSED ${configured.MONGODB_URI}`);

  it("every tool answers with a message, not an exception, and the message carries no connection detail", async () => {
    const { app, registered } = fakeApp();
    const failing: FindingsCollection = {
      find: () => ({ toArray: async () => Promise.reject(leaky) }),
      updateOne: async () => Promise.reject(leaky),
    };
    registerFindingsTools(app, { env: configured, openCollection: () => failing, now: () => NOW });
    const { call } = tools(registered);

    for (const result of [
      await call("list_findings", {}),
      await call("acknowledge_finding", { id: ID }),
      await call("snooze_finding", { id: ID, days: 2 }),
    ]) {
      expect(result["ok"]).toBe(false);
      expect(result["message"]).toMatch(/unavailable/i);
      expect(JSON.stringify(result)).not.toMatch(/secret|db\.example|ECONNREFUSED/);
    }
  });

  it("a client that cannot be built is reported the same way", async () => {
    const { app, registered } = fakeApp();
    registerFindingsTools(app, {
      env: configured,
      openCollection: () => {
        throw leaky;
      },
    });

    const result = await tools(registered).call("list_findings", {});

    expect(result["ok"]).toBe(false);
    expect(JSON.stringify(result)).not.toMatch(/secret/);
  });

  it("the shipped driver client fails the same way against an address nothing listens on, in under the 2 s selection timeout plus slack", async () => {
    const { app, registered } = fakeApp();
    registerFindingsTools(app, {
      env: { MONGODB_URI: "mongodb://user:secret@127.0.0.1:1/?directConnection=true", MONGODB_DATABASE: "mongodbot" },
    });
    const { call } = tools(registered);

    const result = await call("list_findings", {});

    expect(result["ok"]).toBe(false);
    expect(result["message"]).toMatch(/unavailable/i);
    expect(JSON.stringify(result)).not.toMatch(/secret|127\.0\.0\.1/);
  }, 10_000);
});

describe("the findings tools in the agent's tool policy", () => {
  const config: MongoDBotConfig = {
    llm: { provider: "anthropic", model: "test-model" },
    watchedTarget: { projectId: "64a1f3c2e8b94d0012c7a5e1", clusterName: "watched-cluster", databaseName: "shop" },
    inputGuard: { mode: "enforce" },
    diagnostics: { logRuntimeLifecycle: false },
  };
  const unconfigured: MongoDBotConfig = { ...config, watchedTarget: { projectId: "", clusterName: "", databaseName: "" } };
  const named = (names: readonly string[]) => names.map((name) => ({ name }));
  const stray = ["delete_finding", "update_finding", "create_finding", "drop_findings", "set_finding_state", "resolve_finding", "findings"];

  it("lists exactly these three names", () => {
    expect([...FINDINGS_TOOLS]).toEqual(["list_findings", "acknowledge_finding", "snooze_finding"]);
  });

  it("exposes the three by exact name, with or without a watched target, and no tool that merely resembles one", () => {
    for (const target of [config, unconfigured]) {
      const options = buildMongoDBotAgentOptions({
        config: target,
        tools: named([...FINDINGS_TOOLS, ...stray, "search_knowledge"]),
      });

      expect(options.tools.map((tool) => tool.name)).toEqual([...FINDINGS_TOOLS, "search_knowledge"]);
    }
  });

  async function callThroughChain(chain: "main" | "subagent", name: string, args: unknown, messages: HumanMessage[] = []) {
    const options = buildMongoDBotAgentOptions({ config, tools: [] });
    const middleware = chain === "main" ? options.middleware : options.subagents[0]!.middleware;
    const wraps = middleware.flatMap((item) => (item.wrapToolCall ? [item.wrapToolCall] : []));
    const reached = vi.fn(async () => new ToolMessage({ content: "ran", tool_call_id: "c1", name }));
    type Handler = (request: unknown) => Promise<unknown>;
    const chained = (wraps as unknown as ((request: unknown, next: Handler) => Promise<unknown>)[]).reduceRight<Handler>(
      (next, wrap) => (request) => wrap(request, next),
      reached,
    );
    const result = (await chained({ toolCall: { id: "c1", name, args }, state: { messages } })) as ToolMessage;
    return { result, reached };
  }

  it("lets the three through the main agent's operation policy in the owner's chat", async () => {
    for (const name of FINDINGS_TOOLS) {
      const { reached, result } = await callThroughChain("main", name, { id: ID, days: 3 }, [chatOpener]);
      expect(reached, name).toHaveBeenCalled();
      expect(result.status, name).not.toBe("error");
    }
  });

  it("lets list_findings through in a watch run and in the helper subagent as well", async () => {
    for (const messages of [[watchOpener("alert_delta")], [watchOpener("findings_delta")], []]) {
      expect((await callThroughChain("main", "list_findings", {}, messages)).reached).toHaveBeenCalled();
    }
    expect((await callThroughChain("subagent", "list_findings", {}, [chatOpener])).reached).toHaveBeenCalled();
  });

  it.each([
    ["an alert_delta watch run", [watchOpener("alert_delta")]],
    ["a findings_delta watch run", [watchOpener("findings_delta")]],
    ["a forwarded chat message", [forwardedChat]],
    ["a run with no opener", []],
  ])("refuses acknowledge_finding and snooze_finding in %s, with a message that says only the owner can, from chat, before the tool runs", async (_name, messages) => {
    for (const name of ["acknowledge_finding", "snooze_finding"]) {
      const { reached, result } = await callThroughChain("main", name, { id: ID, days: 3 }, messages);
      expect(reached, name).not.toHaveBeenCalled();
      expect(result.status, name).toBe("error");
      expect(String(result.content), name).toContain(`${name}: only the owner can acknowledge or snooze, from chat.`);
    }
  });

  it("refuses the two write tools in the helper subagent, whose own opener is the main agent's task text and so unmarked, and does not offer them to it", async () => {
    for (const name of ["acknowledge_finding", "snooze_finding"]) {
      const { reached, result } = await callThroughChain("subagent", name, { id: ID, days: 3 }, [new HumanMessage({ content: "List what is open and acknowledge the first." })]);
      expect(reached, name).not.toHaveBeenCalled();
      expect(result.status, name).toBe("error");
    }
    const options = buildMongoDBotAgentOptions({ config, tools: named(FINDINGS_TOOLS) });
    expect(options.tools.map((tool) => tool.name)).toEqual([...FINDINGS_TOOLS]);
    expect(options.subagents[0]!.tools.map((tool) => tool.name)).toEqual(["list_findings"]);
  });

  it("judges only the latest message: a chat turn after a watch opener is chat, and the reverse is not", async () => {
    const chatAfterWatch = [watchOpener("alert_delta"), chatOpener];
    const watchAfterChat = [chatOpener, watchOpener("alert_delta")];

    expect((await callThroughChain("main", "snooze_finding", { id: ID, days: 2 }, chatAfterWatch)).reached).toHaveBeenCalled();
    expect((await callThroughChain("main", "snooze_finding", { id: ID, days: 2 }, watchAfterChat)).reached).not.toHaveBeenCalled();
  });

  it.each(["main", "subagent"] as const)("still refuses an unknown tool, a lookalike and the framework's shell in the %s agent before it runs", async (chain) => {
    for (const name of [...stray, "execute", "delete", "remember_preference", "mongodb__update_many"]) {
      const { reached, result } = await callThroughChain(chain, name, { id: ID });
      expect(reached, name).not.toHaveBeenCalled();
      expect(result.status, name).toBe("error");
    }
  });
});

describe("what a reply that lists findings can cite", () => {
  const options = buildMongoDBotAgentOptions({
    config: {
      llm: { provider: "anthropic", model: "test-model" },
      watchedTarget: { projectId: "64a1f3c2e8b94d0012c7a5e1", clusterName: "watched-cluster", databaseName: "shop" },
      inputGuard: { mode: "enforce" },
      diagnostics: { logRuntimeLifecycle: false },
    },
    tools: [],
  });
  const ledger = options.middleware.find((item) => item.name === "evidenceLedger")!.wrapToolCall as unknown as (
    request: unknown,
    next: (request: unknown) => Promise<unknown>,
  ) => Promise<ToolMessage>;

  const toolResult = (name: string, id: string) =>
    ledger({ toolCall: { id, name, args: {} } }, async () =>
      new ToolMessage({ content: JSON.stringify({ ok: true, findings: [{ id: ID, state: "open" }] }), tool_call_id: id, name }),
    );

  const replyWith = (claimEvidenceId: string) =>
    JSON.stringify({
      kind: "reply",
      workId: "unknown",
      summary: "One finding is open.",
      claims: [{ text: `Finding ${ID} is open.`, label: "MEASURED", evidenceIds: [claimEvidenceId] }],
      coverageGaps: [],
    });

  it("gives a successful list_findings result an evidence id a MEASURED claim may cite", async () => {
    const listed = await toolResult("list_findings", "call-list");
    expect(String(listed.content)).toContain(`evidence-id="${evidenceIdFor("call-list")}"`);

    const result = validateResult(replyWith(evidenceIdFor("call-list")), evidenceFromMessages([chatOpener, listed]));

    expect(result.kind).toBe("reply");
    expect(result.claims).toHaveLength(1);
    expect(result.claims[0]!.sources).toEqual([{ evidenceId: evidenceIdFor("call-list"), tool: "list_findings" }]);
  });

  it("keeps a MEASURED claim that quotes the local-time string beside the ISO time, because the validator checks evidence ids and not claim wording against tool output", async () => {
    const listed = await ledger({ toolCall: { id: "call-israel", name: "list_findings", args: {} } }, async () =>
      new ToolMessage({
        content: JSON.stringify({ ok: true, findings: [{ id: ID, state: "open", firstSeen: "2026-11-20T04:45:00.000Z", firstSeenLocal: "2026-11-20 05:45 Paris time" }] }),
        tool_call_id: "call-israel",
        name: "list_findings",
      }),
    );
    const claim = (text: string) =>
      JSON.stringify({
        kind: "reply",
        workId: "unknown",
        summary: "One finding is open.",
        claims: [{ text, label: "MEASURED", evidenceIds: [evidenceIdFor("call-israel")] }],
        coverageGaps: [],
      });

    for (const text of [`Finding ${ID} was first seen 2026-11-20 05:45 Paris time.`, `Finding ${ID} was first seen 2026-11-20T04:45:00.000Z.`]) {
      const result = validateResult(claim(text), evidenceFromMessages([chatOpener, listed]));

      expect(result.claims.map((kept) => kept.text)).toEqual([text]);
    }
  });

  it("gives an acknowledge or snooze result no evidence id, and a claim that cites one is removed", async () => {
    for (const name of ["acknowledge_finding", "snooze_finding"]) {
      const written = await toolResult(name, `call-${name}`);
      expect(String(written.content)).not.toContain("evidence-id");

      const result = validateResult(replyWith(evidenceIdFor(`call-${name}`)), evidenceFromMessages([chatOpener, written]));

      expect(result.claims).toEqual([]);
    }
  });

  it("does not let a list_findings refusal be cited, though the tool returned it as an ordinary result", async () => {
    const refused = await ledger({ toolCall: { id: "call-refused", name: "list_findings", args: {} } }, async () =>
      new ToolMessage({ content: JSON.stringify({ ok: false, message: "Findings are unavailable: MONGODB_URI is not set." }), tool_call_id: "call-refused", name: "list_findings" }),
    );

    expect(String(refused.content)).not.toContain("evidence-id");
    expect(String(refused.content)).toContain('status="error"');
    const result = validateResult(replyWith(evidenceIdFor("call-refused")), evidenceFromMessages([chatOpener, refused]));
    expect(result.claims).toEqual([]);
  });

  it("does not let a failed list_findings call be cited", async () => {
    const failed = await ledger({ toolCall: { id: "call-bad", name: "list_findings", args: {} } }, async () =>
      new ToolMessage({ content: "Findings are unavailable", tool_call_id: "call-bad", name: "list_findings", status: "error" }),
    );

    expect(String(failed.content)).not.toContain("evidence-id");
  });
});
