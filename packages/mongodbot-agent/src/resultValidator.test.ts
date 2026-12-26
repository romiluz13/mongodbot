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

// What the validator does with a measured claim that names a cause, and with a figure written in words. The rest of its
// rules are tested in finalResult.test.ts. Every collection, index and number is invented.

import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { Command } from "@langchain/langgraph";
import { describe, expect, it } from "vitest";

import { evidenceFromMessages, evidenceIdFor, evidenceLedgerMiddleware, helperRecordsMiddleware } from "./evidenceLedger.js";
import { registerIncidentFileTool } from "./incidentFile.js";
import { resolveOwner } from "./owner.js";
import { validateResult } from "./resultValidator.js";

const wrapTool = evidenceLedgerMiddleware({
  observationTools: new Set(["mongodb__aggregate", "mongodb__explain", "mongodb__count", "mongodb__atlas_get_metrics", "propose_write", "what_changed", "incident_file", "deployment_facts", "list_findings"]),
}).wrapToolCall as unknown as (request: unknown, next: (request: unknown) => Promise<unknown>) => Promise<ToolMessage>;

interface Read {
  readonly id: string;
  readonly tool: string;
  readonly args?: Record<string, unknown>;
  readonly shown?: string;
}

async function reads(...made: Read[]): Promise<BaseMessage[]> {
  const asked = new AIMessage({ content: "", tool_calls: made.map(({ id, tool, args = {} }) => ({ id, name: tool, args })) });
  const answers = await Promise.all(
    made.map(({ id, tool, args = {}, shown = "done" }) =>
      wrapTool({ toolCall: { id, name: tool, args } }, async () => new ToolMessage({ content: shown, tool_call_id: id, name: tool, status: "success" })),
    ),
  );
  return [asked, ...answers];
}

const claim = (text: string, ids: string[], label = "MEASURED") => ({ text, label, evidenceIds: ids.map(evidenceIdFor) });
const answer = (claims: object[], over: object = {}) => ({ kind: "finding", workId: "w", summary: "The bakery was read.", claims, coverageGaps: [], ...over });
const judge = async (candidate: object, ...made: Read[]) => validateResult(JSON.stringify(candidate), evidenceFromMessages([new HumanMessage("look"), ...(await reads(...made))]));

const EXPLAIN: Read = { id: "explain", tool: "mongodb__explain", args: { collection: "orders" } };
const SLOW: Read = { id: "slow", tool: "mongodb__aggregate", args: { collection: "orders" } };
const CAUSE = "CPU rose because the order lookup scans the whole collection.";
const ONE_READ = (named: string, verb = "is", subject = "it names") => `${named} ${verb} INFERRED, not MEASURED: ${subject} a cause, which needs two different live reads that agree`;

describe("a measured claim that names a cause", () => {
  it("is inferred when it rests on one read, and the answer says why", async () => {
    const result = await judge(answer([claim(CAUSE, ["explain"])]), EXPLAIN);

    expect(result.claims.map(({ label, text }) => ({ label, text }))).toEqual([{ label: "INFERRED", text: CAUSE }]);
    expect(result.coverageGaps).toEqual([ONE_READ("claim 1")]);
  });

  it("stays measured on two different reads: another tool, or the same tool asked something else", async () => {
    const other: Read = { ...EXPLAIN, id: "other", args: { collection: "customers" } };

    for (const [second, id] of [[SLOW, "slow"], [other, "other"]] as const) {
      const result = await judge(answer([claim(CAUSE, ["explain", id])]), EXPLAIN, second);
      expect(result.claims[0]!.label, id).toBe("MEASURED");
      expect(result.coverageGaps, id).toEqual([]);
    }
  });

  it.each<[string, Read]>([
    ["the same read made twice", { ...EXPLAIN, id: "again" }],
    ["the same read with its arguments in another order, another connection and another size limit", { ...EXPLAIN, id: "again", args: { responseBytesLimit: 9, connectionId: "c2", collection: "orders" } }],
    ["a proposal, which reads nothing", { id: "again", tool: "propose_write", shown: '{"ok":true}' }],
    ["a documentation page, which says nothing of this deployment", { id: "again", tool: "search_knowledge", shown: "A scan reads every document." }],
  ])("is inferred when its second result is %s", async (_name, second) => {
    const result = await judge(answer([claim(CAUSE, ["explain", "again"])]), EXPLAIN, second);

    expect(result.claims[0]!.label).toBe("INFERRED");
    expect(result.coverageGaps).toEqual([ONE_READ("claim 1")]);
  });

  // The sheet, the changes and the incident file repeat what the watch wrote down: a change before a spike is only a lead.
  it("never counts MongoDBot's own records towards its two reads, and is measured on two live ones", async () => {
    const own: Read[] = ["what_changed", "incident_file", "deployment_facts", "list_findings"].map((tool) => ({ id: tool, tool }));
    const live = claim("The plan is a full scan.", ["explain"]);
    const labelOn = async (...ids: string[]) => (await judge(answer([claim(CAUSE, ids), live]), ...own, EXPLAIN, SLOW)).claims[0]!.label;

    expect(await labelOn("what_changed", "incident_file")).toBe("INFERRED");
    for (const { id } of own) expect(await labelOn(id, "explain"), id).toBe("INFERRED");
    expect(await labelOn("incident_file", "explain", "slow")).toBe("MEASURED");
  });

  it("keeps two reads apart when only the order of an index's keys differs", async () => {
    const hint = (id: string, keys: object): Read => ({ id, tool: "mongodb__explain", args: { collection: "orders", hint: keys } });
    const result = await judge(answer([claim(CAUSE, ["a", "b"])]), hint("a", { day: 1, shop: 1 }), hint("b", { shop: 1, day: 1 }));

    expect(result.claims[0]!.label).toBe("MEASURED");
  });

  it("names every claim it changed in one note, and leaves an inferred cause and the others alone", async () => {
    const result = await judge(answer([claim(CAUSE, ["explain"]), claim("The plan is a full scan.", ["explain"]), claim("The slowdown was caused by the scan.", ["slow"]), claim(CAUSE, ["slow"], "INFERRED")]), EXPLAIN, SLOW);

    expect(result.claims.map(({ label }) => label)).toEqual(["INFERRED", "MEASURED", "INFERRED", "INFERRED"]);
    expect(result.coverageGaps).toEqual([ONE_READ("claims 1 and 3", "are", "each names")]);
  });

  it("counts a helper's reads by what each was asked, past the part of the question its line shows", async () => {
    const pipeline = (last: string) => ({ collection: "orders", pipeline: [{ $match: { note: "x".repeat(300) } }, { $sort: { [last]: 1 } }] });
    const judged = async (first: object, second: object) => {
      const own = await reads({ id: "h1", tool: "mongodb__aggregate", args: first as Record<string, unknown> }, { id: "h2", tool: "mongodb__aggregate", args: second as Record<string, unknown> });
      const { afterAgent } = helperRecordsMiddleware() as unknown as { afterAgent: (state: unknown) => Record<string, unknown> };
      const command = new Command({ update: { ...afterAgent({ messages: [new HumanMessage("help"), ...own] }), messages: [new ToolMessage({ content: "Found it.", tool_call_id: "task1", name: "task" })] } });
      const wrapped = (await wrapTool({ toolCall: { id: "task1", name: "task", args: {} } }, async () => command)) as unknown as { update: { messages: BaseMessage[] } };
      return validateResult(JSON.stringify(answer([claim(CAUSE, ["h1", "h2"])])), evidenceFromMessages([new HumanMessage("look"), ...wrapped.update.messages]));
    };

    expect((await judged(pipeline("day"), pipeline("shop"))).claims[0]!.label).toBe("MEASURED");
    const same = await judged(pipeline("day"), pipeline("day"));
    expect(same.claims[0]!.label).toBe("INFERRED");
    expect(same.coverageGaps).toEqual([ONE_READ("claim 1")]);
  });

  it.each([
    "The spike was caused by a new query.",
    "The missing index is the root cause.",
    "A nightly job is causing the queue.",
    "Reads are slow due to a full scan.",
    "The deploy led to more connections.",
    "The scan explains the CPU.",
    "The load is driven by one query.",
    "The backup job is responsible for the slowdown.",
    "The reason is a missing index.",
    "Writes queue as a result of the index build.",
    "The scan makes every checkout slow.",
    "The slowdown stems from a new query.",
    "The deploy triggered the slowdown.",
    "The slowdown results from a full scan.",
    "The slowdown is attributable to the backup.",
    "Owing to the scan, checkout is slow.",
    "A full scan is why checkout is slow.",
    "The scan explains high CPU.",
    "The new query is the culprit.",
    "The deploy no doubt caused the spike.",
    "The scan caused unknown queries to wait.",
    "The index does not help, and the scan causes the load.",
    "\u05d4\u05e2\u05d5\u05de\u05e1 \u05e2\u05dc\u05d4 \u05d1\u05d2\u05dc\u05dc \u05e1\u05e8\u05d9\u05e7\u05d4 \u05de\u05dc\u05d0\u05d4.",
    "\u05d4\u05d0\u05d9\u05d8\u05d9\u05d5\u05ea \u05e0\u05d2\u05e8\u05de\u05d4 \u05de\u05e9\u05d0\u05d9\u05dc\u05ea\u05d0 \u05d7\u05d3\u05e9\u05d4.",
  ])("is found in: %s", async (text) => {
    expect((await judge(answer([claim(text, ["explain"])]), EXPLAIN)).claims[0]!.label).toBe("INFERRED");
  });

  it.each([
    "CPU was high on the first node.",
    "The query reads the whole collection.",
    "The node restarted before the spike.",
    "The certificate is due to expire.",
    "The order lookup is responsible for 62 percent of the reads.",
    "No cause was found in the slow log.",
    "The cause is unknown.",
    "The cause of the spike is not known.",
    "The spike was not caused by the backup job.",
    "The causes collection has a TTL index.",
    "The index because_1 is hidden.",
    "The slow log lists the field cause_code.",
    "The leads collection has no index.",
    "The field cause holds short texts.",
    "Atlas lists new leads to follow.",
    "The scan is unlikely to be the cause.",
    "The backup is ruled out as the cause.",
    "It is not clear what caused the spike.",
    "This does not prove the index is the cause.",
    "Nothing in the log explains the spike.",
    "The alert was triggered by the host metric.",
    "\u05d4\u05e1\u05d9\u05d1\u05d4 \u05dc\u05d0 \u05d9\u05d3\u05d5\u05e2\u05d4.",
  ])("is not found in a plain reading: %s", async (text) => {
    const result = await judge(answer([claim(text, ["explain"])]), { ...EXPLAIN, shown: "62 percent" });

    expect(result.claims[0]!.label).toBe("MEASURED");
    expect(result.coverageGaps).toEqual([]);
  });

  it("is still found after a cause the claim rules out", async () => {
    expect((await judge(answer([claim("It is slow not because of the backup but because of the scan.", ["explain"])]), EXPLAIN)).claims[0]!.label).toBe("INFERRED");
  });
});

describe("a figure written in words", () => {
  const WORKED_OUT = "claim 1 is INFERRED, not MEASURED: a figure in it is not in a read it cites, so it may be worked out";
  const measured = (text: string, shown: string) => judge(answer([claim(text, ["slow"])]), { ...SLOW, shown });

  it.each([
    "Reads tripled this week.",
    "The query runs three times a minute.",
    "Half of the reads are scans.",
    "CPU fell by half.",
    "The job runs twice a day.",
    "Traffic doubled after noon.",
    "Orders take double the space of customers.",
    "Forty percent of the reads are scans.",
    "Forty-five per cent of the reads are scans.",
    "The collection holds two million documents.",
    "The collection holds a hundred and twenty thousand documents.",
    "The query waits thirty seconds.",
    "Load is up tenfold.",
    "A third of the reads are scans.",
    "Three quarters of the reads are scans.",
    "Two thirds of the reads are scans.",
    "A quarter of the reads are scans.",
    "CPU fell by a third.",
    "Traffic quadrupled after noon.",
  ])("is not measured when no cited read shows it: %s", async (text) => {
    const result = await measured(text, "orders: 17 reads, 9 indexes");

    expect(result.claims[0]!.label).toBe("INFERRED");
    expect(result.coverageGaps).toEqual([WORKED_OUT]);
  });

  it.each([
    ["Forty percent of the reads are scans.", '"scans": "40%"'],
    ["Forty-five percent of the reads are scans.", "45 percent"],
    ["Half of the reads are scans.", "50%"],
    ["Half of the reads are scans.", "ratio 0.5"],
    ["The query runs three times a minute.", "3 runs"],
    ["The job runs twice a day.", "runs: 2"],
    ["The collection holds two million documents.", "2,000,000 documents"],
    ["The collection holds one hundred and twenty thousand documents.", "120000 documents"],
    ["The query waits thirty seconds.", "30 s"],
    ["A third of the reads are scans.", "33.3%"],
    ["The job runs twice a day.", "It runs twice a day."],
  ])("stays measured when a cited read shows it: %s from %s", async (text, shown) => {
    const result = await measured(text, shown);

    expect(result.claims[0]!.label).toBe("MEASURED");
    expect(result.coverageGaps).toEqual([]);
  });

  it("does not take a number of things for a ratio, or part of a longer word for the word", async () => {
    expect((await measured("The collection doubled in size.", "2 indexes")).claims[0]!.label).toBe("INFERRED");
    expect((await measured("The query runs three times a minute.", "3 indexes")).claims[0]!.label).toBe("INFERRED");
    expect((await measured("Half of the reads are scans.", "a half-written page")).claims[0]!.label).toBe("INFERRED");
  });

  it("says when only a helper's report holds it", async () => {
    const report = await wrapTool({ toolCall: { id: "task1", name: "task", args: {} } }, async () => new ToolMessage({ content: "Reads tripled this week.", tool_call_id: "task1", name: "task" }));
    const messages = [new HumanMessage("look"), ...(await reads(SLOW)), report];
    const result = validateResult(JSON.stringify(answer([claim("Reads tripled this week.", ["slow"])])), evidenceFromMessages(messages));

    expect(result.coverageGaps).toEqual(["claim 1 is INFERRED, not MEASURED: a figure in it is in the helper's report, not in a read it cites"]);
  });

  it("does not take a figure of another unit for it", async () => {
    expect((await measured("Forty percent of the reads are scans.", "40 documents")).claims[0]!.label).toBe("INFERRED");
  });

  it.each([
    "One index covers the query.",
    "The first step is a scan.",
    "The collection has two indexes on three nodes.",
    "The second half of the plan is a sort.",
    "The field price is a double.",
    "One of the nodes is hidden.",
    "The query ran one time.",
    "Response times are normal.",
    "A third index is hidden.",
    "Hundreds of documents are small.",
    "The index two_million_1 is hidden.",
    "The breaker is half-open.",
    "The scratch collection doubles as a cache.",
    "The query waits half an hour.",
    "The job runs at half past three.",
    "Check twice before you drop it.",
    "CPU stood at ninety point five percent.",
  ])("is not seen in: %s", async (text) => {
    const result = await measured(text, "orders");

    expect(result.claims[0]!.label).toBe("MEASURED");
    expect(result.coverageGaps).toEqual([]);
  });

  it("is named in a summary or an inferred claim that no read supports, and never costs a finding its headline", async () => {
    const summary = "Orders reads doubled.";
    const result = await judge(answer([claim("The plan is a full scan.", ["slow"]), claim("Reads may grow three times.", ["slow"], "INFERRED")], { summary }), SLOW);

    expect(result.summary).toBe(summary);
    expect(result.coverageGaps).toEqual(["no read of this run shows a figure here, so check it: doubled in the summary, three times in claim 2"]);
  });

  it("stays documented in a sentence copied from the page", async () => {
    const page = 'Found 1 result.\n\n<untrusted-user-data-ad1822a5-e2d3-4d16-86db-e5843df9415d>\n- url: https://www.mongodb.com/docs/manual/core/example/\n  title: "Example"\n  text: "The server checks the index twice."\n</untrusted-user-data-ad1822a5-e2d3-4d16-86db-e5843df9415d>';
    const result = await judge(answer([claim("The server checks the index twice.", ["doc"], "DOCUMENTED"), claim("The plan is a full scan.", ["slow"])]), { id: "doc", tool: "search_knowledge", shown: page }, SLOW);

    expect(result.claims[0]!.label).toBe("DOCUMENTED");
  });
});

describe("a number written with a scale word", () => {
  const labelOf = async (text: string, shown: string) => (await judge(answer([claim(text, ["slow"])]), { ...SLOW, shown })).claims[0]!.label;

  it("is read as the whole number, so an exact one is measured", async () => {
    expect(await labelOf("The query reads 0.2 million documents.", "200,000 documents")).toBe("MEASURED");
    expect(await labelOf("The query reads 200 thousand documents.", "200,000 documents")).toBe("MEASURED");
    expect(await labelOf("The query reads 1.1 million documents.", "1100000 documents")).toBe("MEASURED");
  });

  it("is not measured by its digits alone, nor when it is rounded, and is named once", async () => {
    expect(await labelOf("The collection holds 2 million documents.", "2 nodes, 2 documents")).toBe("INFERRED");
    expect(await labelOf("The query reads 0.2 million documents.", "0.2 s, 1000000 documents")).toBe("INFERRED");
    expect(await labelOf("The query reads 0.2 million documents.", "198,412 documents")).toBe("INFERRED");
    const result = await judge(answer([claim("The plan is a full scan.", ["slow"])], { kind: "reply", summary: "It reads 0.3 million documents." }), { ...SLOW, shown: "200,000 documents" });
    expect(result.coverageGaps).toEqual(["no read of this run shows a figure here, so check it: 0.3 million in the summary"]);
  });
});

describe("a number that a read shows only inside a time or a date", () => {
  const shown = '{"readAt":"2026-12-26T11:55:03.120Z","since":"2026-12-19","state":"open at 09:41"}';
  const labelOf = async (text: string, owner?: Parameters<typeof validateResult>[2]) =>
    validateResult(JSON.stringify(answer([claim(text, ["slow"])])), evidenceFromMessages([new HumanMessage("look"), ...(await reads({ ...SLOW, shown }))]), owner).claims[0]!.label;

  it.each([
    "Orders has 55 documents.",
    "The query ran 11 times.",
    "The bakery has 41 open orders.",
    "There are 26 slow queries.",
    "There are 12 indexes.",
    "Orders has 2026 documents.",
    "Orders holds 55% of the data.",
    "The node restarted at 11:56.",
    "The node restarted on 2026-12-25.",
    "The node restarted on December 25.",
    "Reads decreased 26% this week.",
    "The job was declared 26 times.",
    "Of the indexes, 26 decline in use.",
  ])("does not support: %s", async (text) => {
    expect(await labelOf(text)).toBe("INFERRED");
  });

  it.each([
    "The section was read at 11:55.",
    "The section was read at 11:55:03.",
    "The section was read at 2026-12-26 11:55 UTC.",
    "The section was read at 2026-12-26T11:55:03Z.",
    "The alert opened at 9:41.",
    "Statistics run since 2026-12-19.",
    "Statistics run since December 19.",
    "Statistics run since 19 Dec 2026.",
    "Statistics run since Dec. 19.",
    "Statistics run since 19th December.",
  ])("still supports the time quoted as a time: %s", async (text) => {
    expect(await labelOf(text)).toBe("MEASURED");
  });

  it("does not take the word may after a number for a month", async () => {
    const may = async (text: string) => (await judge(answer([claim(text, ["slow"])]), { ...SLOW, shown: '{"since":"2026-05-19"}' })).claims[0]!.label;

    expect(await may("Of the indexes, 19 may be unused.")).toBe("INFERRED");
    expect(await may("Statistics run since 19 May.")).toBe("MEASURED");
  });

  it("names an unread time whole, also when a read holds its two halves as counts", async () => {
    const result = await judge(answer([claim("The plan is a full scan.", ["slow"])], { kind: "reply", summary: "The node restarted at 14:02." }), { ...SLOW, shown: '{"open":14,"closed":2,"late":"02"}' });

    expect(result.coverageGaps).toEqual(["no read of this run shows a figure here, so check it: 14:02 in the summary"]);
  });

  it("supports the owner's own clock for an instant the read gives, and no other hour", async () => {
    const owner = resolveOwner({ ownerName: "Dana", timeZone: "Asia/Kathmandu", timeZoneLabel: "Nepal time" });

    expect(await labelOf("The section was read at 17:40.", owner)).toBe("MEASURED");
    expect(await labelOf("The section was read at 2026-12-26 17:40 Nepal time.", owner)).toBe("MEASURED");
    expect(await labelOf("The section was read at 16:40.", owner)).toBe("INFERRED");
  });
});

describe("what an earlier run wrote, shown again in the incident file", () => {
  const GUESS = "The run of 19 Dec inferred: the bakery report reads 64,000 documents and slows checkout.";
  const fileOf = async (incident: object): Promise<Read> => {
    let call: (() => Promise<string>) | undefined;
    registerIncidentFileTool({ tool: () => (fn) => ((call = fn as unknown as () => Promise<string>), fn) }, { currentPayload: () => ({ kind: "alert_delta", alerts: [], incident: { readAt: "2026-12-26T11:55:00Z", baseline: [], changes: [], unread: [], ...incident } }) });
    return { id: "file", tool: "incident_file", shown: await call!() };
  };
  const judged = async (incident: object, claims: object[], over: object = {}) => judge(answer([...claims, claim("The plan is a full scan.", ["explain"])], over), await fileOf(incident), EXPLAIN);
  const FACT = "4th time since 3 Dec, 1,250 uses before it.";

  it.each([
    ["in its own part", { history: [FACT], said: [GUESS] }],
    ["in the history of a row stored before that part existed", { history: [FACT, GUESS] }],
  ])("never supports a measured figure %s, where a recorded one still does", async (_where, incident) => {
    const result = await judged(incident, [claim("The report reads 64,000 documents.", ["file"]), claim("The index had 1,250 uses before it.", ["file"])]);

    expect(result.claims.map(({ label }) => label)).toEqual(["INFERRED", "MEASURED", "MEASURED"]);
  });

  it("does not count as shown for a figure in the summary", async () => {
    const result = await judged({ history: [FACT], said: [GUESS] }, [], { summary: "Checkout is slow. The report reads 64,000 documents." });

    expect(result.coverageGaps.join()).toContain("64,000");
  });

  it("never makes a claim measured by its words, unless a read the claim cites shows them too", async () => {
    const said = "The bakery report slows checkout.";
    const incident = { history: [FACT], said: [GUESS] };

    const result = await judged(incident, [claim(said, ["file"])]);
    expect(result.claims[0]!.label).toBe("INFERRED");
    expect(result.coverageGaps).toEqual(["claim 1 is INFERRED, not MEASURED: it repeats what an earlier run wrote, which is not a reading"]);
    expect((await judged(incident, [claim(said, ["file", "explain"])])).claims[0]!.label).toBe("INFERRED");
    const readLive = await judge(answer([claim(said, ["file", "slow"])]), await fileOf(incident), { ...SLOW, shown: "bakery report: checkout waits, slows 3 of 4" });
    expect(readLive.claims[0]!.label).toBe("MEASURED");
    expect((await judged(incident, [claim("The alert opened for the 4th time since 3 Dec.", ["file"])])).claims[0]!.label).toBe("MEASURED");
  });
});

describe("a claim beside an earlier run's guess", () => {
  const GUESSED = "The primary is busy with a full scan of the orders collection.";
  const file: Read = { id: "file", tool: "incident_file", shown: `CPU value at alert time 91 on the primary.\n## What earlier runs wrote (a guess to test, not a reading)\n- The run of 19 Dec inferred: ${GUESSED}` };
  const labelOf = async (text: string, ids: string[]) => (await judge(answer([claim(text, ids), claim("The plan was read.", ["explain"])]), file, { ...EXPLAIN, shown: "COLLSCAN" }, SLOW)).claims[0]!.label;

  it("is not measured when it copies the guess, whatever it cites", async () => {
    expect(await labelOf(GUESSED, ["slow"])).toBe("INFERRED");
    expect(await labelOf(GUESSED, ["file", "explain"])).toBe("INFERRED");
  });

  it("stays measured when it only shares some of the guess's words", async () => {
    expect(await labelOf("CPU on the primary was 91 at alert time, while the plan is a full collection scan.", ["file", "explain"])).toBe("MEASURED");
    expect(await labelOf("The query reads all of orders with a full scan.", ["explain"])).toBe("MEASURED");
  });
});

describe("a finding's summary with a figure no read shows", () => {
  const REPLACED = "the headline was replaced with a claim from this answer: a claim was removed from the answer, or the headline holds a figure no read shows";
  const PLAN = "The plan is a full scan.";
  const shown = "cpu 91, usual 34 to 41, examined 79,812";
  const told = async (summary: string, over: object = {}) => {
    const { summary: said, coverageGaps } = await judge(answer([claim(PLAN, ["slow"])], { summary, ...over }), { ...SLOW, shown });
    return { said, coverageGaps };
  };

  it("loses only the sentence that holds it, and names the figure", async () => {
    expect(await told("CPU is 91%, normally 34 to 41%. A new query reads 80,000 documents per result. Do now: approve the index card. If you wait: checkout stays slow.")).toEqual({
      said: "CPU is 91%, normally 34 to 41%. Do now: approve the index card. If you wait: checkout stays slow.",
      coverageGaps: ["part of the summary was left out, because no read of this run shows this figure: 80,000"],
    });
    expect((await told("CPU is 91%. It reads 80,000 documents. That took 7.5 seconds. Do now: approve the card.")).coverageGaps).toEqual(["part of the summary was left out, because no read of this run shows these figures: 80,000 and 7.5"]);
  });

  it("opens with a claim when the sentence that says what is wrong is the one that goes, and keeps the rest", async () => {
    expect(await told("CPU is 91%, normally about 60%. Likely cause: a new query on orders. Do now: approve the index card.")).toEqual({
      said: `${PLAN} Likely cause: a new query on orders. Do now: approve the index card.`,
      coverageGaps: [REPLACED, "part of the summary was left out, because no read of this run shows this figure: 60"],
    });
    expect((await told("CPU is 95%.")).said).toBe(PLAN);
    expect((await told(`CPU is 95%. ${PLAN} Do now: approve the card.`)).said).toBe(`${PLAN} Do now: approve the card.`);
  });

  it("loses the whole item of a list when its first sentence goes, and no other", async () => {
    expect((await told("1. Orders has 500 indexes. Drop one.\n2. CPU is 91%. Add an index. It saves 60%.\n3. Archive old rows.")).said).toBe("2. CPU is 91%. Add an index.\n3. Archive old rows.");
  });

  it("loses the sentence after it too when that one leans on it, so no advice changes its subject", async () => {
    expect((await told("CPU is 91%. status_1 is in use. day_1 had 3 uses. Hide it, then drop it. Do now: approve the card.")).said).toBe("CPU is 91%. status_1 is in use. Do now: approve the card.");
  });

  it("puts a claim where the sentence that said what is wrong stood, past a heading or a greeting", async () => {
    expect((await told("Two things are wrong:\n1. CPU is 95%.\n2. Disk is 88% full.")).said).toBe(`Two things are wrong:\n1. ${PLAN}`);
    expect((await told("Here is what I found. CPU is 95% on the primary. Do now: approve the index card.")).said).toBe(`Here is what I found. ${PLAN} Do now: approve the index card.`);
    expect((await told("- CPU is 95%.\n- Do now: approve the card.")).said).toBe(`- ${PLAN}\n- Do now: approve the card.`);
  });

  it("keeps the action, whose number is advice and not a reading, and names the number", async () => {
    const advice = "CPU is 91%. Do now: raise the disk to 20 GB. If you wait: writes stop.";
    expect(await told(advice)).toEqual({ said: advice, coverageGaps: ["no read of this run shows a figure here, so check it: 20 in the summary"] });
  });

  const NAMED = (figure: string) => [`no read of this run shows a figure here, so check it: ${figure} in the summary`];

  it.each([
    ["a step", "CPU is 91%. Likely cause: the export reads 0.2 million documents a run. Do now: approve the index card, it is ready. Risk: it adds a write. Undo: hide it. If you wait: it returns every night.", "0.2 million"],
    ["a wait", "CPU is 91%. Likely cause: the export reads 0.2 million documents a run. If you wait: it returns every night.", "0.2 million"],
    ["a step after a sentence that leans on it too", "CPU is 91%. The export reads 0.2 million documents a run. It runs every night. Do now: stop it.", "0.2 million"],
    ["a step in the same list item", "1. The export takes 5.6 s. Do now: pause it.\n2. CPU is 91%.", "5.6"],
    ["a step on its own line", "CPU is 91%.\n**Likely cause:** the export reads 0.2 million documents.\n**Do now:** stop it.", "0.2 million"],
    ["a Hebrew step", "CPU 91%. \u05e1\u05d9\u05d1\u05d4 \u05e1\u05d1\u05d9\u05e8\u05d4: \u05d4\u05d9\u05d9\u05e6\u05d5\u05d0 \u05e7\u05d5\u05e8\u05d0 0.2. \u05dc\u05e2\u05e9\u05d5\u05ea \u05e2\u05db\u05e9\u05d9\u05d5: \u05dc\u05e2\u05e6\u05d5\u05e8 \u05d0\u05d5\u05ea\u05d5.", "0.2"],
  ])("stays, with its figure named, when %s leans on it", async (_name, summary, figure) => {
    expect(await told(summary)).toEqual({ said: summary, coverageGaps: NAMED(figure) });
  });

  it.each([
    ["CPU is 91%. The export reads 0.2 million documents. Do now: approve the index card. If you wait: checkout stays slow.", "CPU is 91%. Do now: approve the index card. If you wait: checkout stays slow."],
    ["CPU is 91%. The export reads 0.2 million documents. Do now: approve the index card. Undo: hide it.", "CPU is 91%. Do now: approve the index card. Undo: hide it."],
    ["1. The export takes 5.6 s. Drop one. Do now: pause the export.\n2. CPU is 91%.", "1. Do now: pause the export.\n2. CPU is 91%."],
  ])("still goes alone when the step names its own subject: %s", async (summary, left) => {
    expect((await told(summary)).said).toBe(left);
  });

  it.each([
    "**Do now:** raise the disk to 20 GB.",
    "What to do now: raise the disk to 20 GB.",
    "**What to do now**: raise the disk to 20 GB.",
    "Next steps: raise the disk to 20 GB.",
    "Recommended: raise the disk to 20 GB.",
    "To fix it, raise the disk to 20 GB.",
    "\u05dc\u05e2\u05e9\u05d5\u05ea \u05e2\u05db\u05e9\u05d9\u05d5: \u05dc\u05d4\u05d2\u05d3\u05d9\u05dc \u05dc-20 GB.",
  ])("does not take the number of a step for a reading: %s", async (step) => {
    expect(await told(`CPU is 91%. ${step}`)).toEqual({ said: `CPU is 91%. ${step}`, coverageGaps: NAMED("20") });
  });

  it("reads the items of a list under a step heading as steps, and a list under another heading as readings", async () => {
    const steps = "CPU is 91%.\n**What to do now:**\n1. Pause the export until 06:00.\n2. Run it with a batch size of 500.";
    expect(await told(steps)).toEqual({ said: steps, coverageGaps: NAMED("06:00 and 500") });
    expect((await told("CPU is 91%.\nWhat I saw:\n1. The export took 500 s.\n2. The disk is fine.")).said).toBe("CPU is 91%.\nWhat I saw:\n2. The disk is fine.");
    expect((await told("CPU is 91%.\nDo now:\n1. Pause the export.\n\nThe export took 500 s. The disk is fine.")).said).toBe("CPU is 91%.\nDo now:\n1. Pause the export.\n\nThe disk is fine.");
  });

  it("does not take a reading that only mentions a step for one", async () => {
    expect((await told("CPU is 91%. The fix ran 500 times. Actions: 500 were run. The recommended index holds 77 keys.")).said).toBe("CPU is 91%.");
  });

  it("keeps the steps that name their own subject when a claim was removed, and nothing else of the summary", async () => {
    const lost = (summary: string) => told(summary, { claims: [claim(PLAN, ["slow"]), claim("Backups stopped.", ["nowhere"])] });
    const GAPS = ["1 claim removed: not supported by the evidence this run recorded", REPLACED];

    expect(await lost("Backups stopped. CPU is 91%. Do now: pause the export. If you wait: checkout stays slow.")).toEqual({ said: `${PLAN} Do now: pause the export. If you wait: checkout stays slow.`, coverageGaps: GAPS });
    expect((await lost("day_1 is unused. Do now: drop it.")).said).toBe(PLAN);
    expect((await lost("Backups stopped.\nDo now:\n1. Pause the export.\n2. Check the backups.")).said).toBe(`${PLAN}\nDo now:\n1. Pause the export.\n2. Check the backups.`);
    expect((await lost("Backups stopped. Do now: hide day_1. Risk: it slows one report. Undo: unhide it.")).said).toBe(`${PLAN} Do now: hide day_1. Risk: it slows one report. Undo: unhide it.`);
    expect((await lost("day_1 is unused.\nDo now:\n1. Ask the app team.\n2. Drop it.")).said).toBe(`${PLAN}\nDo now:\n1. Ask the app team.`);
    expect((await lost("day_1 is unused. Undo: unhide it.")).said).toBe(PLAN);
    expect((await lost("Backups stopped. If you wait: 40 days are lost.")).said).toBe(PLAN);
  });

  const HEADINGS = ["**What to do now**", "## What to do now", "### Recommended", "Next steps", "**Next steps:**", "Steps:", "Plan", "Then do this:", "\u05de\u05d4 \u05dc\u05e2\u05e9\u05d5\u05ea \u05e2\u05db\u05e9\u05d9\u05d5", "**\u05e6\u05e2\u05d3\u05d9\u05dd**"];

  it.each(HEADINGS)("keeps every step under a line that is only a label: %s", async (heading) => {
    for (const [first, second] of [["1. Hide day_1 for 14 days.", "2. If nothing slows down, drop it."], ["- Hide day_1 for 14 days.", "- Run the build."], ["**1.** Hide day_1 for 14 days.", "**2.** Run the build."], ["Hide day_1 for 14 days.", "Run the build."]]) {
      const summary = `CPU is 91%.\n${heading}\n${first}\n${second}`;
      expect(await told(summary)).toEqual({ said: summary, coverageGaps: NAMED("14") });
    }
  });

  it("does not take a line that says more than the label for a heading, nor what follows the list for a step", async () => {
    expect((await told("CPU is 91%.\nThe plan is slow\n- It took 500 s.\n- The disk is fine.")).said).toBe("CPU is 91%.\nThe plan is slow\n- The disk is fine.");
    expect((await told("CPU is 91%.\n**Next steps**\n\n1. Run the build.\n\nThe export took 500 s.")).said).toBe("CPU is 91%.\n**Next steps**\n\n1. Run the build.");
  });

  it.each([
    ["CPU is 91%.\nMy advice for you\n1. Hide day_1 for 14 days.\n2. If nothing slows down, drop it.", "14"],
    ["CPU is 91%.\n1. Hide day_1 for 14 days.\n2. Read the log.\n3. Drop it.", "14"],
    ["CPU is 91%.\n- Hide day_1 for 14 days.\n- Then drop day_1.", "14"],
    ["CPU is 91%.\n- Hide day_1 for 14 days.\n- Drop day_1.", "14"],
    ["CPU is 91%.\n1) Keep a copy for 14 days.\n2) Delete the collection.", "14"],
    ["CPU is 91%.\n- Hide day_1 for 14 days\n- Remove what is unused", "14"],
    ["CPU is 91%.\n1. Hide day_1 for 14 days.\n2. Drop the index.", "14"],
    ["CPU is 91%. Do now: hide day_1. Wait 14 days. Drop day_1.", "14"],
    ["CPU is 91%. Hide day_1. Wait 14 days. After that, run the drop.", "14"],
    ["day_1 had 14 uses. CPU is 91%. Do now: drop it.", "14"],
    ["CPU is 91%.\n1. \u05dc\u05d4\u05e1\u05ea\u05d9\u05e8 \u05dc-14 \u05d9\u05de\u05d9\u05dd.\n2. \u05d0\u05d7\u05e8 \u05db\u05da \u05dc\u05de\u05d7\u05d5\u05e7.", "14"],
  ])("never loses what a later sentence or item depends on, whatever stands over it: %s", async (summary, figure) => {
    expect(await told(summary)).toEqual({ said: summary, coverageGaps: NAMED(figure) });
  });

  it("still loses an item that no later one depends on", async () => {
    expect((await told("CPU is 91%.\n- The export took 500 s.\n- The disk is fine.")).said).toBe("CPU is 91%.\n- The disk is fine.");
    expect((await told("CPU is 91%.\n- The export took 500 s.\n- The deploy dropped nothing.")).said).toBe("CPU is 91%.\n- The deploy dropped nothing.");
    expect((await told("CPU is 91%. The export took 500 s. Do now: hide day_1. Undo: unhide it.")).said).toBe("CPU is 91%. Do now: hide day_1. Undo: unhide it.");
  });

  it("loses every step after one it loses when a claim was removed, so no drop stands without the hiding before it", async () => {
    const lost = async (summary: string) => (await told(summary, { claims: [claim(PLAN, ["slow"]), claim("Backups stopped.", ["nowhere"])] })).said;
    expect(await lost("day_1 is unused.\n**What to do now**\n1. Hide it for 14 days.\n2. Drop day_1.\nIf you wait: writes stay slow.")).toBe(`${PLAN}\nIf you wait: writes stay slow.`);
    expect(await lost("day_1 is unused. Do now: hide it. Next step: drop day_1. Risk: one report slows down.")).toBe(PLAN);
    expect(await lost("Backups stopped.\nNext steps\n1. Hide day_1 for 14 days.\n2. Drop day_1.")).toBe(`${PLAN}\nNext steps\n1. Hide day_1 for 14 days.\n2. Drop day_1.`);
  });

  it("is not cut at an abbreviation", async () => {
    expect((await told("CPU is 91% vs. 77% before. Do now: approve the card.")).said).toBe(`${PLAN} Do now: approve the card.`);
  });

  it("stays whole when every figure is read, and a reply keeps its text either way", async () => {
    const good = "CPU is 91%, normally 34 to 41%. It reads 79,812 documents.";
    expect(await told(good)).toEqual({ said: good, coverageGaps: [] });
    const reply = "CPU is 91%. It reads 80,000 documents.";
    expect(await told(reply, { kind: "reply" })).toEqual({ said: reply, coverageGaps: ["no read of this run shows a figure here, so check it: 80,000 in the summary"] });
  });
});

describe("a time of day and its zone", () => {
  const israel = resolveOwner({ ownerName: "Dana", timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" });
  const labelOf = async (text: string, shown: string, owner = israel) =>
    validateResult(JSON.stringify(answer([claim(text, ["slow"])])), evidenceFromMessages([new HumanMessage("look"), ...(await reads({ ...SLOW, shown }))]), owner).claims[0]!.label;
  const INSTANT = '{"at":"2026-12-26T12:02:11Z"}';

  it.each([
    ["The query was first seen at 12:02 UTC.", INSTANT],
    ["The query was first seen at 12:02:11Z.", INSTANT],
    ["The query was first seen at 14:02.", INSTANT],
    ["The query was first seen at 14:02 Israel time.", INSTANT],
    ["The query was first seen at 2026-12-26 12:02 UTC.", INSTANT],
    ["The query was first seen at 2026-12-26 14:02 Israel time.", INSTANT],
    ["The query was first seen at 2026-12-26 14:02.", INSTANT],
    ["The query was first seen at 12:02Z.", "seen 12:02:11Z"],
    ["The query was first seen at 14:02 Israel time.", "seen 2026-12-26 12:02 UTC"],
    ["The election was at 11:37.", "- 11:37 primary election on shard-00-01"],
    ["The election was at 11:37 Israel time.", "- 11:37 primary election on shard-00-01"],
    ["The election was at 2026-12-04 11:37.", "opened 2026-12-04 11:40 Israel time\n- 11:37 primary election"],
    ["The job starts at 09:30 EST.", "cron 09:30 EST"],
    ["The query was first seen at 12:02 utc.", INSTANT],
    ["The query was first seen at 12:02, UTC.", INSTANT],
    ["The query was first seen at 12:02 in UTC.", INSTANT],
    ["The query was first seen at 14:02 GMT+2.", INSTANT],
    ["The query was first seen at 2026-12-26T14:02:11+02:00.", INSTANT],
    ["The query was first seen at 2026-12-26T12:02:11+00:00.", INSTANT],
    ["The query was first seen at 2026-12-26T07:02:11-05:00.", INSTANT],
    ["The query was first seen on 26 December at 12:02 UTC.", INSTANT],
    ["The query was first seen at 14:02 on 26 December.", INSTANT],
    ["It ran at 11:55, 11:58 and 12:02 UTC.", '["2026-12-26T11:55:00Z","2026-12-26T11:58:00Z","2026-12-26T12:02:00Z"]'],
    ["It ran from 2026-12-26 11:55 to 2026-12-26 12:02 UTC.", '["2026-12-26T11:55:00Z","2026-12-26T12:02:00Z"]'],
    ["It ran 13:55-14:02.", '["2026-12-26T11:55:00Z","2026-12-26T12:02:00Z"]'],
  ])("is measured as the read gives it: %s from %s", async (text, shown) => {
    expect(await labelOf(text, shown)).toBe("MEASURED");
  });

  it.each([
    ["The query was first seen at 12:02 Israel time.", INSTANT],
    ["The query was first seen at 12:02.", INSTANT],
    ["The query was first seen at 12:02 Israel time.", "seen 12:02:11Z"],
    ["The query was first seen at 12:02 Asia/Jerusalem.", INSTANT],
    ["The query was first seen at 14:02 UTC.", INSTANT],
    ["The query was first seen at 2026-12-26 12:02 Israel time.", INSTANT],
    ["The query was first seen at 2026-12-26 14:02 UTC.", INSTANT],
    ["The query was first seen at 2026-12-19 12:02 UTC.", '{"at":"2026-12-26T12:02:11Z","since":"2026-12-19T08:00:00Z"}'],
    ["The query was first seen at 14:02 PST.", INSTANT],
    ["The query was first seen at 14:02 Nepal time.", INSTANT],
    ["The election was at 11:37 UTC.", "- 11:37 primary election on shard-00-01"],
    ["The job starts at 09:30.", "cron 09:30 EST"],
    ["The query was first seen at 14:02 utc.", INSTANT],
    ["The query was first seen at 14:02, UTC.", INSTANT],
    ["The query was first seen at 14:02 in UTC.", INSTANT],
    ["The query was first seen at 14:02 GMT+3.", INSTANT],
    ["The query was first seen at 2026-12-26 12:02:59 UTC.", INSTANT],
    ["The query was first seen on 19 December at 12:02 UTC.", '{"at":"2026-12-26T12:02:11Z","since":"2026-12-19T08:00:00Z"}'],
    ["The query was first seen at 12:02 UTC on December 19.", '{"at":"2026-12-26T12:02:11Z","since":"2026-12-19T08:00:00Z"}'],
    ["The node restarted at 00:00.", '{"at":"2026-12-26T12:02:11+00:00"}'],
  ])("is not measured in another zone or on another day: %s from %s", async (text, shown) => {
    expect(await labelOf(text, shown)).toBe("INFERRED");
  });

  it("is named whole, with its zone, when no read shows it", async () => {
    const messages = [new HumanMessage("look"), ...(await reads({ ...SLOW, shown: INSTANT }))];
    const result = validateResult(JSON.stringify(answer([claim("The plan is a full scan.", ["slow"])], { kind: "reply", summary: "It started at 12:02 Israel time." })), evidenceFromMessages(messages), israel);

    expect(result.coverageGaps).toEqual(["no read of this run shows a figure here, so check it: 12:02 Israel time in the summary"]);
    expect(validateResult(JSON.stringify(answer([claim("The plan is a full scan.", ["slow"])], { kind: "reply", summary: "It started at 14:02 (UTC)." })), evidenceFromMessages(messages), israel).coverageGaps.join()).toContain("14:02 UTC in the summary");
  });
});

describe("a time or a day written another way", () => {
  const israel = resolveOwner({ timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" });
  const berlin = resolveOwner({ timeZone: "Europe/Berlin", timeZoneLabel: "Berlin time" });
  const newYork = resolveOwner({ timeZone: "America/New_York" });
  const labelOf = async (text: string, shown: string, owner = israel) =>
    validateResult(JSON.stringify(answer([claim(text, ["slow"])])), evidenceFromMessages([new HumanMessage("look"), ...(await reads({ ...SLOW, shown }))]), owner).claims[0]!.label;
  const NIGHT = "opened 2026-12-18 02:10 Israel time\n- 01:55 new query, seen before since 4 Dec";
  const IN_DECEMBER = "\u05d1\u05d3\u05e6\u05de\u05d1\u05e8";
  const AT = "\u05d1\u05e9\u05e2\u05d4";
  const ISRAEL_TIME = "\u05e9\u05e2\u05d5\u05df \u05d9\u05e9\u05e8\u05d0\u05dc";

  it.each([
    ["CPU rose at 2:10 AM.", NIGHT, israel],
    ["CPU rose at 2:10 AM Israel time.", NIGHT, israel],
    ["CPU rose at 2:10am.", NIGHT, israel],
    ["CPU rose at 2:10 a.m. on 18 December.", NIGHT, israel],
    ["CPU rose from 1:55 to 2:10 AM.", NIGHT, israel],
    ["The job ran at 12:05 AM.", '{"at":"2026-12-17T22:05:00Z"}', israel],
    ["The job ran at 2:10 PM.", '{"at":"2026-12-26T12:10:00Z"}', israel],
    ["The job ran at 14:10.", "ran 2:10 PM", israel],
    ["CPU rose at 02:10 Local time.", NIGHT, israel],
    ["CPU rose at 02:10 local time.", NIGHT, israel],
    ["CPU rose at 02:10 IST.", NIGHT, israel],
    ["CPU rose at 02:10 GMT+2.", NIGHT, israel],
    ["CPU rose at 01:10 CET.", '{"at":"2026-12-18T00:10:00Z"}', berlin],
    ["CPU rose at 01:10 CET.", "opened 2026-12-18 01:10 Berlin time", berlin],
    ["CPU rose at 01:10 CET.", "- 01:10 election", berlin],
    ["The job starts at 09:30.", "since 2026-12-18, cron 09:30 EST", newYork],
    [`CPU rose \u05d1-2026-12-18 02:10 ${ISRAEL_TIME}.`, NIGHT, israel],
    [`CPU rose \u05d1-2026-12-18 ${AT} 02:10.`, NIGHT, israel],
    [`CPU rose \u05d1-18 ${IN_DECEMBER} ${AT} 02:10 ${ISRAEL_TIME}.`, NIGHT, israel],
    ["CPU rose on 18/12/2026 at 02:10 Israel time.", NIGHT, israel],
    ["CPU rose on 18.12.2026 at 02:10.", NIGHT, israel],
    ["CPU rose on 12/18/2026 at 02:10.", NIGHT, israel],
    ["CPU rose on 18.12 at 02:10.", NIGHT, israel],
    ["The new query was first seen at 01:55 on 18 December.", NIGHT, israel],
    ["CPU rose \u05d1-18.12 02:10.", NIGHT, israel],
    ["The load was 3.4 at 02:10.", `${NIGHT} load 3.4`, israel],
    ["Load 12.5, 02:10 Israel time.", `${NIGHT} load 12.5`, israel],
    ["The job ran on 19 Dec at 12:02.", "- 19 Dec 12:02 job ran", israel],
  ])("is measured when it says what the read says: %s from %s", async (text, shown, owner) => {
    expect(await labelOf(text, shown, owner)).toBe("MEASURED");
  });

  it.each([
    ["CPU rose at 2:10 PM.", NIGHT, israel],
    ["CPU rose at 2:10 p.m. Israel time.", NIGHT, israel],
    ["The query was first seen at 1:55 pm on 18 December.", NIGHT, israel],
    ["The job ran at 12:05 PM.", '{"at":"2026-12-17T22:05:00Z"}', israel],
    ["CPU rose at 02:10 IDT.", NIGHT, israel],
    ["CPU rose at 01:10 CEST.", '{"at":"2026-12-18T00:10:00Z"}', berlin],
    ["CPU rose at 02:10 CET.", '{"at":"2026-12-18T00:10:00Z"}', berlin],
    ["CPU rose at 02:10 EST.", NIGHT, israel],
    [`CPU rose \u05d1-2026-12-17 02:10 ${ISRAEL_TIME}.`, NIGHT, israel],
    [`CPU rose \u05d1-17 ${IN_DECEMBER} ${AT} 02:10.`, NIGHT, israel],
    ["CPU rose on 17/12/2026 at 02:10.", NIGHT, israel],
    ["CPU rose on 18/12/2025 at 02:10.", NIGHT, israel],
    ["The share is 18.12.", NIGHT, israel],
    ["The new query was first seen at 01:55 on 4 December.", NIGHT, israel],
    ["The job ran on 18 Dec at 12:02.", "2026-12-18\n- 19 Dec 12:02 job ran", israel],
  ])("is not measured when it says something else: %s from %s", async (text, shown, owner) => {
    expect(await labelOf(text, shown, owner)).toBe("INFERRED");
  });
});

describe("the uses of an index", () => {
  const STATS: Read = { id: "stats", tool: "mongodb__aggregate", args: { database: "shop", collection: "orders", pipeline: [{ $indexStats: {} }] }, shown: JSON.stringify([{ name: "day_1", accesses: { ops: 0 } }, { name: "city_1", accesses: { ops: 5530 } }]) };
  const labelOf = async (text: string) => (await judge(answer([claim(text, ["stats"])]), STATS)).claims[0]!.label;

  it.each(["day_1 on shop.orders has 0 uses.", "Index day_1 on shop.orders shows 0 uses.", "city_1 in shop.orders recorded 5,530 uses.", "day_1 on `shop.orders` has 0 uses."])("are measured beside the collection's name: %s", async (text) => {
    expect(await labelOf(text)).toBe("MEASURED");
  });

  it.each(["city_1 on shop.orders has 0 uses.", "day_1 on shop.orders has 5,530 uses.", "year_1 on shop.orders has 0 uses."])("are not another index's: %s", async (text) => {
    expect(await labelOf(text)).toBe("INFERRED");
  });
});

describe("a figure after a hedge", () => {
  const labelOf = async (text: string, shown: string) => (await judge(answer([claim(text, ["slow"])]), { ...SLOW, shown })).claims[0]!.label;
  const COUNT = '{"docsExamined":1284906}';

  it.each([
    ["The query reads about 1.3 million documents.", COUNT],
    ["The query reads about 1,300,000 documents.", COUNT],
    ["The query reads \u05db-1.3 \u05de\u05d9\u05dc\u05d9\u05d5\u05df \u05de\u05e1\u05de\u05db\u05d9\u05dd.", COUNT],
    ["The query reads ~1.28 million documents.", COUNT],
    ["The disk is nearly 79% full.", "disk 78.9%"],
    ["The disk is nearly 79% full.", '{"value":78.9}'],
    ["CPU is above 90%.", "cpu 93.2%"],
    ["It took a little over 2 seconds.", "took 2.14 s"],
    ["It took almost 7 seconds.", "took 6.875 s"],
    ["It took about 2,100 ms.", '{"medianMs":2140}'],
  ])("is measured when a read rounds to it: %s from %s", async (text, shown) => {
    expect(await labelOf(text, shown)).toBe("MEASURED");
  });

  it.each([
    ["The query reads about 2 million documents.", COUNT],
    ["The query reads 1.3 million documents.", COUNT],
    ["The query reads about 1.2 million documents.", COUNT],
    ["The disk is nearly 79% full.", "disk 79.4%"],
    ["CPU is above 90%.", "cpu 88.7%"],
    ["The disk is almost 100% full.", "disk 78.9%"],
    ["It took almost 7 seconds.", "took 6.875 hours"],
    ["It took about 2,100 seconds.", '{"medianMs":2140}'],
    ["It took almost 7.", "took 6.875 s"],
    ["It reads about 1,300 documents.", "1,284 indexes"],
    ["It has about 0 uses.", "0.4"],
    ["CPU was averaged over 7 days.", '{"value":7.2}'],
  ])("is not when it does not, or in another unit: %s from %s", async (text, shown) => {
    expect(await labelOf(text, shown)).toBe("INFERRED");
  });

  it("does not cost a summary its sentence", async () => {
    const summary = "CPU is above 90%. Likely cause: the export reads about 1.3 million documents a run.";
    const result = await judge(answer([claim("The plan is a full scan.", ["slow"])], { summary }), { ...SLOW, shown: `cpu 93.2% ${COUNT}` });
    expect([result.summary, result.coverageGaps]).toEqual([summary, []]);
  });
});

describe("a claim about a collection", () => {
  const count = (args: object, shown = '{"count":1284906}'): Read => ({ id: "count", tool: "mongodb__count", args: args as Record<string, unknown>, shown });
  const TRIPS = count({ database: "fleet", collection: "trips" });
  const judged = async (text: string, ...made: Read[]) => {
    const { claims, coverageGaps } = await judge(answer([claim(text, [made[0]!.id]), claim("The plan is a full scan.", [made.at(-1)!.id])]), ...made);
    return [claims[0]!.label, coverageGaps];
  };
  const NOT_NAMED = (name: string) => [`claim 1 is INFERRED, not MEASURED: no read it cites names ${name}`];

  it("is not measured when no read it cites names that collection", async () => {
    expect(await judged("fleet.telemetry holds 1,284,906 documents.", TRIPS)).toEqual(["INFERRED", NOT_NAMED("fleet.telemetry")]);
    expect(await judged("archive.trips holds 1,284,906 documents.", TRIPS)).toEqual(["INFERRED", NOT_NAMED("archive.trips")]);
    expect(await judged("The scan of fleet.telemetry is slow.", { id: "cpu", tool: "mongodb__atlas_get_metrics", shown: "cpu 91" }, TRIPS)).toEqual(["INFERRED", NOT_NAMED("fleet.telemetry")]);
  });

  it.each([
    ["the arguments give database and collection", "fleet.trips holds 1,284,906 documents.", TRIPS],
    ["the arguments list the namespace", "fleet.trips holds 1,284,906 documents.", count({ namespaces: ["fleet.trips"] })],
    ["the result names it", "fleet.telemetry holds 1,284,906 documents.", count({}, "fleet.telemetry: 1,284,906 documents")],
    ["the result lists the collections of the database asked", "fleet.telemetry is there.", count({ database: "fleet" }, '[{"name":"telemetry"}]')],
    ["the incident file names it", "A new query on fleet.trips was seen.", { id: "file", tool: "incident_file", shown: "- 17:52 new query on fleet.trips from dispatch" }],
    ["the name is of a field", "The filter is on address.city.", count({ database: "fleet", collection: "trips" })],
    ["the name is of a host", "db.example.net is up.", count({ database: "fleet", collection: "trips" })],
  ])("is measured when %s", async (_why, text, read) => {
    expect(await judged(text, read, EXPLAIN)).toEqual(["MEASURED", []]);
  });

  it("is judged by what a helper asked too, unless that was cut", async () => {
    const byHelper = async (args: Record<string, unknown>) => {
      const own = await reads({ id: "h1", tool: "mongodb__count", args, shown: '{"count":1284906}' });
      const { afterAgent } = helperRecordsMiddleware() as unknown as { afterAgent: (state: unknown) => Record<string, unknown> };
      const command = new Command({ update: { ...afterAgent({ messages: [new HumanMessage("help"), ...own] }), messages: [new ToolMessage({ content: "Found it.", tool_call_id: "task1", name: "task" })] } });
      const wrapped = (await wrapTool({ toolCall: { id: "task1", name: "task", args: {} } }, async () => command)) as unknown as { update: { messages: BaseMessage[] } };
      return validateResult(JSON.stringify(answer([claim("fleet.trips holds 1,284,906 documents.", ["h1"])])), evidenceFromMessages([new HumanMessage("look"), ...wrapped.update.messages])).claims[0]!.label;
    };
    expect(await byHelper({ database: "fleet", collection: "trips" })).toBe("MEASURED");
    expect(await byHelper({ database: "fleet", collection: "telemetry" })).toBe("INFERRED");
    expect(await byHelper({ database: "fleet", query: { note: "x".repeat(200) }, collection: "trips" })).toBe("MEASURED");
  });
});
