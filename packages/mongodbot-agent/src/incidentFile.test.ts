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

// The text of incident_file for payloads the watch can send. How a run opens with it is tested in the agent's
// openingReads.test.ts. Every name and number is invented.

import { describe, expect, it } from "vitest";

import { registerIncidentFileTool } from "./incidentFile.js";

async function fileOf(payload: object): Promise<string[]> {
  let call: (() => Promise<string>) | undefined;
  registerIncidentFileTool({ tool: () => (fn) => ((call = fn as unknown as () => Promise<string>), fn) }, { currentPayload: () => ({ kind: "alert_delta", ...payload }) });
  return (await call!()).split("\n");
}

const EMPTY = { readAt: "2026-12-26T11:55:00Z", baseline: [], changes: [], history: [], unread: [] };
const SAID = "## What earlier runs wrote (a guess to test, not a reading)";
function partOf(lines: string[], heading: string): string[] {
  const after = lines.slice(lines.indexOf(heading) + 1);
  const next = after.findIndex((line) => line.startsWith("## "));
  return next === -1 ? after : after.slice(0, next);
}

describe("what earlier runs wrote", () => {
  const guess = "The run of 19 Dec inferred: the bakery report scans orders.";
  const advice = "On 12 Dec this checkup advised: add an index on orders.";

  it("comes last, under a heading that says it is a guess", async () => {
    const lines = await fileOf({ incident: { ...EMPTY, history: ["4th time since 3 Dec."], workload: ["Orders is critical."], said: [guess] } });

    expect(lines.slice(-2)).toEqual([SAID, `- ${guess}`]);
    expect(partOf(lines, "## Earlier times")).toEqual(["- 4th time since 3 Dec."]);
  });

  it("is moved there from the history of a row stored before it had its own part", async () => {
    const declined = "On 13 Dec the owner declined create-index on bakery.orders.";
    const lines = await fileOf({ incident: { ...EMPTY, history: ["4th time since 3 Dec.", guess, advice, "The run of 20 Dec, on 2 alerts, said: CPU is high.", declined, "Last cause, inferred: scan on orders."] } });

    expect(partOf(lines, "## Earlier times")).toEqual(["- 4th time since 3 Dec.", `- ${declined}`]);
    expect(lines.slice(-5)).toEqual([SAID, `- ${guess}`, `- ${advice}`, "- The run of 20 Dec, on 2 alerts, said: CPU is high.", "- Last cause, inferred: scan on orders."]);
  });

  it("leaves the recorded half of such a stored line where it was", async () => {
    const lines = await fileOf({ incident: { ...EMPTY, history: ["CPU on shard-00-01: 4th time since 4 Dec, always opened at 02:10. The run of 16 Dec inferred: Scans of orders. They cost 64,000 reads."] } });

    expect(partOf(lines, "## Earlier times")).toEqual(["- CPU on shard-00-01: 4th time since 4 Dec, always opened at 02:10."]);
    expect(lines.slice(-2)).toEqual([SAID, "- The run of 16 Dec inferred: Scans of orders. They cost 64,000 reads."]);
  });

  it("has no part when no run wrote anything", async () => {
    expect(await fileOf({ incident: { ...EMPTY, said: [] } })).not.toContain(SAID);
    expect(await fileOf({ incident: EMPTY })).not.toContain(SAID);
  });
});

describe("an unused index's finding", () => {
  // Worded as the watch's drop index detector writes them.
  const COVERAGE = "hide it first, because a low count is not proof that nothing needs it.";
  const HIDE_FIRST = "Hide it before dropping it: queries stop using it and writes keep it up to date. A unique or TTL index still enforces its rule while hidden, so hiding does not show what a drop would end. The same command with hidden: false brings it back at once. No MongoDB MCP tool can hide an index, so the owner runs the command, and hiding starts its usage count again.";
  const evidenceFor = (name: string) => ({
    kind: "unused",
    coverage: COVERAGE,
    index: [{ day: 1 }],
    sizeBytes: 5_242_880,
    accessCount: 3,
    lastUsed: "2026-11-02T00:00:00Z",
    usage: "Atlas counted 3 uses since the last restart. It does not say on which nodes, and MongoDB leaves TTL deletes out, so a low count is not proof that nothing needs the index.",
    hideFirst: HIDE_FIRST,
    hideCommand: `db.getSiblingDB("bakery").runCommand({collMod: "orders", index: {name: "${name}", hidden: true}})`,
  });
  const finding = (name: string, evidence: object) => ({ id: `drop_index:${name}`, detector: "drop_index", severity: "info", title: `Unused index ${name} on bakery.orders`, firstSeen: "2026-12-01T08:00:00Z", evidence });
  const linesFor = async (findings: object[]) => (await fileOf({ kind: "findings_delta", findings })).filter((line) => line.startsWith("- info: "));

  it.each([["as the watch orders them", false], ["in the other order", true]])("keeps its use count, the advice to hide it first and the whole command, with the fields %s", async (_name, reversed) => {
    const evidence = evidenceFor("day_1");
    const [line] = await linesFor([finding("day_1", reversed ? Object.fromEntries(Object.entries(evidence).reverse()) : evidence)]);

    for (const words of [evidence.usage, HIDE_FIRST, evidence.hideCommand]) expect(line).toContain(words);
    expect(line).toContain("kind unused");
  });

  it("tells all twenty indexes a run can be given to hide first, and writes a text they share once", async () => {
    const names = Array.from({ length: 20 }, (_, index) => `spare_${index}`);
    const lines = await linesFor(names.map((name) => finding(name, evidenceFor(name))));

    names.forEach((name, index) => expect(lines[index], name).toContain(evidenceFor(name).hideCommand));
    expect(lines[0]).toContain(HIDE_FIRST);
    for (const line of lines.slice(1)) expect(line).toContain("usage same text as for drop_index:spare_0; hideFirst same text as for drop_index:spare_0");
    expect(lines.join("\n").length).toBeLessThan(17_000);
  });

  it("still stays short enough to be read whole when every other part is full", async () => {
    const full = Array.from({ length: 8 }, (_, index) => `${index} ${"l".repeat(236)}`);
    const findings = Array.from({ length: 20 }, (_, index) => finding(`spare_${index}`, evidenceFor(`spare_${index}`)));
    const lines = await fileOf({ kind: "findings_delta", findings, incident: { ...EMPTY, baseline: full, changes: full, history: full, unread: full, workload: full, said: full } });

    expect(lines.join("\n").length).toBeLessThanOrEqual(19_000);
    expect(lines.filter((line) => line.includes("| id drop_index:spare_"))).toHaveLength(20);
  });

  it("keeps the command of every index before the rest of any one's evidence", async () => {
    const names = ["a_1", "b_1", "c_1", "d_1", "e_1", "f_1", "g_1", "h_1"];
    const lines = await linesFor(names.map((name) => finding(name, { note: "n".repeat(380), ...evidenceFor(name) })));

    expect(lines).toHaveLength(8);
    names.forEach((name, index) => expect(lines[index], name).toContain(evidenceFor(name).hideCommand));
  });
});

it("says that a stream processor gave an error, and never shows its text", async () => {
  const alert = { id: "a1", status: "OPEN", eventTypeName: "STREAM_PROCESSOR_STATE_IS_FAILED", created: "2026-12-26T11:40:00Z", processorName: "loaves", processorState: "FAILED", processorErrorMsg: 'E11000 dup key: { email: "ana@example.com" }' };
  const text = (await fileOf({ alerts: [alert], incident: EMPTY })).join("\n");

  expect(text).toContain("processor state FAILED, processor error given but not shown, because it can hold values from your documents");
  expect(text).not.toMatch(/E11000|ana@/);
  expect((await fileOf({ alerts: [{ ...alert, processorErrorMsg: undefined }], incident: EMPTY })).join("\n")).not.toContain("processor error");
});
