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

// The Atlas Functions are plain JavaScript on Node 10 and have no JSON Schema
// validator (https://www.mongodb.com/docs/atlas/atlas-ui/triggers/functions/),
// so they validate a result against schema/result.schema.json. This test does
// that with a plain validator and no zod, and refuses any schema keyword the
// validator does not implement, so the file cannot grow a rule the Functions
// would silently skip.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

type Schema = { [key: string]: unknown };

const SUPPORTED = new Set([
  "$schema", "type", "properties", "required", "additionalProperties",
  "const", "enum", "items", "minLength", "maxLength", "minItems", "maxItems",
  "oneOf",
]);

/** Returns the list of violations; empty means valid. */
function violations(schema: Schema, value: unknown, path = "$"): string[] {
  for (const keyword of Object.keys(schema)) {
    if (!SUPPORTED.has(keyword)) throw new Error(`unsupported keyword ${keyword} at ${path}`);
  }
  if (schema.oneOf !== undefined) {
    const results = (schema.oneOf as Schema[]).map((branch) => violations(branch, value, path));
    const valid = results.filter((list) => list.length === 0).length;
    return valid === 1 ? [] : [`${path}: matches ${valid} of ${results.length} oneOf branches`];
  }
  const found: string[] = [];
  const type = schema.type;
  if (type === "object") {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return [`${path}: not an object`];
    const record = value as Record<string, unknown>;
    const properties = (schema.properties ?? {}) as Record<string, Schema>;
    for (const key of (schema.required ?? []) as string[]) {
      if (!(key in record)) found.push(`${path}.${key}: required`);
    }
    for (const [key, item] of Object.entries(record)) {
      if (key in properties) found.push(...violations(properties[key]!, item, `${path}.${key}`));
      else if (schema.additionalProperties === false) found.push(`${path}.${key}: not allowed`);
    }
  } else if (type === "array") {
    if (!Array.isArray(value)) return [`${path}: not an array`];
    if (typeof schema.minItems === "number" && value.length < schema.minItems) found.push(`${path}: too few items`);
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) found.push(`${path}: too many items`);
    value.forEach((item, index) => found.push(...violations(schema.items as Schema, item, `${path}[${index}]`)));
  } else if (type === "string") {
    if (typeof value !== "string") return [`${path}: not a string`];
    if (typeof schema.minLength === "number" && value.length < schema.minLength) found.push(`${path}: too short`);
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) found.push(`${path}: too long`);
  }
  if ("const" in schema && value !== schema.const) found.push(`${path}: not ${String(schema.const)}`);
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) found.push(`${path}: not in enum`);
  return found;
}

const schema = JSON.parse(
  readFileSync(fileURLToPath(new URL("../schema/result.schema.json", import.meta.url)), "utf8"),
) as Schema;

const finding = {
  kind: "finding",
  workId: "work-1",
  summary: "A new alert opened on the watched cluster.",
  claims: [
    { text: "The orders collection has 3 indexes.", label: "MEASURED", evidenceIds: ["E1"] },
    {
      text: "A compound index serves equality then range.",
      label: "DOCUMENTED",
      evidenceIds: ["E2"],
      basis: "knowledge-base",
    },
  ],
  coverageGaps: ["slow query log not read"],
  handoff: "Run a full diagnosis of the orders collection.",
};

describe("the exported JSON Schema, validated with no zod", () => {
  it("declares a draft-07 schema", () => {
    expect(schema.$schema).toBe("http://json-schema.org/draft-07/schema#");
  });

  it("accepts a finding, a reply and an unavailable result", () => {
    expect(violations(schema, finding)).toEqual([]);
    expect(violations(schema, { ...finding, kind: "reply", claims: [] })).toEqual([]);
    expect(
      violations(schema, {
        kind: "unavailable",
        workId: "work-1",
        summary: "No answer.",
        claims: [],
        coverageGaps: [],
      }),
    ).toEqual([]);
  });

  it("accepts claim sources, and results without them", () => {
    const sourced = {
      ...finding,
      claims: [
        { ...finding.claims[0], sources: [{ evidenceId: "E1", tool: "mongodb__aggregate" }] },
        {
          ...finding.claims[1],
          sources: [
            {
              evidenceId: "E2",
              tool: "search_knowledge",
              title: "Compound Indexes",
              url: "https://www.mongodb.com/docs/manual/core/indexes/index-types/index-compound/",
            },
          ],
        },
      ],
    };

    expect(violations(schema, sourced)).toEqual([]);
    expect(violations(schema, { ...sourced, kind: "reply" })).toEqual([]);
    expect(violations(schema, finding)).toEqual([]);
  });

  it("refuses a malformed source", () => {
    const withSource = (source: unknown) => ({
      ...finding,
      claims: [{ ...finding.claims[0], sources: [source] }],
    });
    const bad: unknown[] = [
      { evidenceId: "E1" },
      { tool: "search_knowledge" },
      { evidenceId: "E1", tool: "x", extra: true },
      { evidenceId: "E1", tool: "x", url: "u".repeat(501) },
      { evidenceId: "E1", tool: "x", title: "t".repeat(201) },
      { evidenceId: "E1", tool: "x", title: "" },
      "E1",
    ];
    for (const source of bad) {
      expect(violations(schema, withSource(source)), JSON.stringify(source)).not.toEqual([]);
    }
    expect(
      violations(schema, {
        ...finding,
        claims: [{ ...finding.claims[0], sources: Array.from({ length: 7 }, () => ({ evidenceId: "E1", tool: "x" })) }],
      }),
    ).not.toEqual([]);
  });

  it("refuses what the Zod schema refuses", () => {
    const bad: unknown[] = [
      { ...finding, claims: [] },
      { ...finding, kind: "alert" },
      { ...finding, workId: "" },
      { ...finding, extra: true },
      { ...finding, claims: [{ ...finding.claims[0], label: "GUESSED" }] },
      { ...finding, claims: [{ ...finding.claims[0], basis: "web" }] },
      { ...finding, summary: "x".repeat(801) },
      { ...finding, kind: "unavailable" },
      "finding",
      null,
    ];
    for (const value of bad) {
      expect(violations(schema, value), JSON.stringify(value)).not.toEqual([]);
    }
  });

  it("uses only keywords the plain validator implements", () => {
    const keywords = new Set<string>();
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) node.forEach(walk);
      else if (typeof node === "object" && node !== null) {
        const record = node as Schema;
        if (record.properties) {
          for (const child of Object.values(record.properties as object)) walk(child);
          for (const key of Object.keys(record)) if (key !== "properties") keywords.add(key);
        } else {
          for (const key of Object.keys(record)) keywords.add(key);
        }
        for (const key of ["items", "oneOf"]) if (record[key]) walk(record[key]);
      }
    };
    walk(schema);
    expect([...keywords].filter((keyword) => !SUPPORTED.has(keyword))).toEqual([]);
  });
});
