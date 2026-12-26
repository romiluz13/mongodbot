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

// The result shape is
// { kind, workId, summary, claims: [{ text, label, evidenceIds }],
// coverageGaps, handoff? }. Labels are those of rule R1 in mongodb-diagnose 1.1.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  EVIDENCE_LABELS,
  RESULT_CONTRACT_PROMPT,
  RESULT_JSON_SCHEMA,
  RESULT_LIMITS,
  resultSchema,
  unavailableResult,
} from "./resultContract.js";

const measured = {
  text: "The orders collection has 3 indexes.",
  label: "MEASURED",
  evidenceIds: ["E1"],
};

const finding = {
  kind: "finding",
  workId: "work-1",
  summary: "A new alert opened on the watched cluster.",
  claims: [measured],
  coverageGaps: [],
};

const parses = (value: unknown) => resultSchema.safeParse(value).success;

describe("the bounded result", () => {
  it("accepts a finding, a reply and an unavailable result", () => {
    expect(parses(finding)).toBe(true);
    expect(parses({ ...finding, kind: "reply", claims: [] })).toBe(true);
    expect(
      parses({
        kind: "unavailable",
        workId: "work-1",
        summary: "No answer.",
        claims: [],
        coverageGaps: ["the run did not finish"],
      }),
    ).toBe(true);
  });

  // The Zod 4.5 code-point length check: the Atlas
  // Functions validator
  // (atlas-app/lib/reconcile/resultValidator.js:67 and resultJsonSchema.test.ts)
  // compares a string's UTF-16 `length` to the schema's `maxLength`, so the
  // schema must measure UTF-16 units too. Zod 4.5+ `.max()` counts code points,
  // which lets an astral string exceed the UTF-16 limit while passing the schema.
  it("measures a bounded string in UTF-16 units, not code points", () => {
    const limit = RESULT_LIMITS.workId; // 128
    expect(parses({ ...finding, workId: "a".repeat(limit) })).toBe(true);
    expect(parses({ ...finding, workId: "a".repeat(limit + 1) })).toBe(false);
    // 65 astral characters: 65 code points (under a code-point max) but 130
    // UTF-16 units, over the 128 the Functions validator enforces.
    expect(parses({ ...finding, workId: "😀".repeat(65) })).toBe(false);
  });

  it("takes the four mongodb-diagnose evidence labels and no others", () => {
    expect(EVIDENCE_LABELS).toEqual([
      "MEASURED",
      "DOCUMENTED",
      "INFERRED",
      "OPERATOR-PROVIDED",
    ]);
    expect(parses({ ...finding, claims: [{ ...measured, label: "GUESSED" }] })).toBe(false);
  });

  it("requires a finding to carry a claim and an unavailable result to carry none", () => {
    expect(parses({ ...finding, claims: [] })).toBe(false);
    expect(parses({ ...finding, kind: "unavailable" })).toBe(false);
  });

  it("refuses an unknown kind, a missing or empty workId and unknown fields", () => {
    expect(parses({ ...finding, kind: "alert" })).toBe(false);
    expect(parses({ ...finding, workId: "" })).toBe(false);
    const { workId: _workId, ...withoutWorkId } = finding;
    expect(parses(withoutWorkId)).toBe(false);
    expect(parses({ ...finding, extra: true })).toBe(false);
    expect(parses({ ...finding, claims: [{ ...measured, extra: 1 }] })).toBe(false);
  });

  it("bounds every list and every text", () => {
    expect(parses({ ...finding, summary: "x".repeat(RESULT_LIMITS.summary + 1) })).toBe(false);
    expect(parses({ ...finding, summary: "x".repeat(RESULT_LIMITS.summary) })).toBe(true);
    const claims = Array.from({ length: RESULT_LIMITS.claims + 1 }, () => measured);
    expect(parses({ ...finding, claims })).toBe(false);
    expect(
      parses({
        ...finding,
        claims: [{ ...measured, text: "x".repeat(RESULT_LIMITS.claimText + 1) }],
      }),
    ).toBe(false);
    expect(
      parses({
        ...finding,
        claims: [
          {
            ...measured,
            evidenceIds: Array.from({ length: RESULT_LIMITS.evidenceIds + 1 }, (_, i) => `E${i}`),
          },
        ],
      }),
    ).toBe(false);
    expect(
      parses({
        ...finding,
        coverageGaps: Array.from({ length: RESULT_LIMITS.coverageGaps + 1 }, () => "gap"),
      }),
    ).toBe(false);
    expect(parses({ ...finding, handoff: "x".repeat(RESULT_LIMITS.handoff + 1) })).toBe(false);
    expect(parses({ ...finding, handoff: "Run a full diagnosis." })).toBe(true);
  });

  it("builds an unavailable result that satisfies the schema", () => {
    const result = unavailableResult("work-1", "the answer did not validate", ["x"]);

    expect(result).toEqual({
      kind: "unavailable",
      workId: "work-1",
      summary: "the answer did not validate",
      claims: [],
      coverageGaps: ["x"],
    });
    expect(parses(result)).toBe(true);
  });

  it("keeps schema/result.schema.json equal to the Zod export", () => {
    const file = JSON.parse(
      readFileSync(
        fileURLToPath(new URL("../schema/result.schema.json", import.meta.url)),
        "utf8",
      ),
    );

    expect(file).toEqual(RESULT_JSON_SCHEMA);
  });
});

describe("RESULT_CONTRACT_PROMPT", () => {
  it("tells the model the platform adds each claim's sources, so it writes none", () => {
    expect(RESULT_CONTRACT_PROMPT).toContain("Do not write a sources field: the platform adds the source of each cited result to your claims.");
  });

  it("tells the model to write the work id \"unknown\", because it is never given one", () => {
    expect(RESULT_CONTRACT_PROMPT).toContain('"workId":"unknown"');
    expect(RESULT_CONTRACT_PROMPT).toContain("Always write workId as \"unknown\"");
    expect(RESULT_CONTRACT_PROMPT).not.toContain('"workId":string');
  });

  it("says which kind ends which run", () => {
    expect(RESULT_CONTRACT_PROMPT).toContain(
      'A message that begins with "[chat message" ends in "reply" (or "unavailable")',
    );
    expect(RESULT_CONTRACT_PROMPT).toContain(
      'one that begins with "[scheduled watch run" ends in "finding" (or "unavailable")',
    );
  });

  it("states every limit in the schema", () => {
    for (const phrase of [
      `summary under ${RESULT_LIMITS.summary} characters`,
      `at most ${RESULT_LIMITS.claims} claims`,
      `each claim under ${RESULT_LIMITS.claimText} characters`,
      `at most ${RESULT_LIMITS.evidenceIds} evidence ids per claim`,
      `at most ${RESULT_LIMITS.coverageGaps} coverage gaps`,
      `each gap under ${RESULT_LIMITS.coverageGap} characters`,
      `handoff under ${RESULT_LIMITS.handoff} characters`,
    ]) {
      expect(RESULT_CONTRACT_PROMPT).toContain(phrase);
    }
  });

  it("keeps the run's coverage of its own reading out of the claims, and a read time from standing for an event time", () => {
    expect(RESULT_CONTRACT_PROMPT).toContain("What this run read or did not read of its own results goes in coverageGaps, never in a claim.");
    expect(RESULT_CONTRACT_PROMPT).toContain("A time in a claim is the one held by the field the claim names: a section's read time is not the time of an event, a finding or a proposal in it.");
  });

  it("lets a claim about a cause be MEASURED only on two different live reads", () => {
    expect(RESULT_CONTRACT_PROMPT).toContain("A claim that names a cause is MEASURED only when it cites two different live reads that agree (another tool or other arguments, never MongoDBot's own records); otherwise it is INFERRED.");
  });

  it("keeps a predicted number out of the summary, where a number no read shows costs a finding its sentence", () => {
    expect(RESULT_CONTRACT_PROMPT).toContain("A number you predict goes in an INFERRED claim, never in the summary.");
    expect(RESULT_CONTRACT_PROMPT).toContain("Copy figures, never round them, and write the zone after a time.");
  });

  it("orders the summary: what is wrong, likely cause, what to do, what waiting costs, unless the run's first line sets another form", () => {
    expect(RESULT_CONTRACT_PROMPT).toContain('Write the summary in this order: what is wrong, the likely cause (say "likely" unless it is MEASURED), what to do now, what happens if you wait.');
    expect(RESULT_CONTRACT_PROMPT).toContain('"CPU is 91% on shard-00-01, normally 34 to 41% at this hour. Likely cause: a new query on shop.orders, first seen 14:02 UTC, reading 79,812 documents per result. Do now: approve the index card. If you wait: checkout stays slow at peak."');
    expect(RESULT_CONTRACT_PROMPT).toContain("Example, all invented:");
    expect(RESULT_CONTRACT_PROMPT).toContain("When nothing is wrong, or the question is about something else, give the answer first and leave the rest out.");
    expect(RESULT_CONTRACT_PROMPT).toContain("When the first line of the message sets another form, follow that form.");
  });

  it("says every claim except OPERATOR-PROVIDED needs an evidence id from this turn", () => {
    expect(RESULT_CONTRACT_PROMPT).toContain(
      "Every claim except OPERATOR-PROVIDED needs at least one evidence-id from a tool result of this turn",
    );
  });
});
