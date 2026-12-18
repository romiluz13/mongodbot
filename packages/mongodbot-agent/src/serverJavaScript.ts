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

// Shared by the read policy (operationPolicy.ts) and the write proposal (writeProposal.ts), which cannot import each other.
// writeScope.mjs in packages/mongodbot-local holds the same rule for the runner; its parity test keeps the two in step.

/**
 * Operators that run JavaScript on the server, at any depth:
 * https://www.mongodb.com/docs/manual/reference/operator/query/where/ ($where),
 * .../aggregation/function/ ($function), .../aggregation/accumulator/ ($accumulator).
 */
export const SERVER_JAVASCRIPT_OPERATORS: readonly string[] = [
  "$where",
  "$function",
  "$accumulator",
];

export const SERVER_JAVASCRIPT_REASON =
  "server-side JavaScript ($where, $function, $accumulator and every $_internal operator) is not allowed at any depth.";

const MAX_DEPTH = 20;
// MongoDB nests a document at most 100 levels (manual, reference/limits), and the list of documents adds one.
export const MAX_WRITE_DEPTH = 101;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Parses a JSON object, array or quoted string, and the string inside it, so a
// doubly stringified value is still read. Core's parseJsonString
// (databaseAllowlist.ts) recurses the same way but starts only at `[` or `{`.
export function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!/^[[{"]/.test(trimmed)) return value;
  try {
    return parseJson(JSON.parse(trimmed));
  } catch {
    return value;
  }
}

/** Whether a key at any depth matches; a value nested deeper than `maxDepth` counts as a match, because it was not read. */
export function hasKeyWhere(value: unknown, matches: (name: string) => boolean, maxDepth = MAX_DEPTH, depth = 0): boolean {
  if (depth > maxDepth) return true;
  if (Array.isArray(value)) {
    return value.some((item) => hasKeyWhere(item, matches, maxDepth, depth + 1));
  }
  if (!isRecord(value)) return false;
  return Object.entries(value).some(
    ([name, child]) => matches(name) || hasKeyWhere(child, matches, maxDepth, depth + 1),
  );
}

// The server's internal operators include ones that run JavaScript ($_internalJsEmit, $_internalJsReduce), and no call needs any of them.
export function usesServerJavaScript(value: unknown, maxDepth = MAX_DEPTH): boolean {
  return hasKeyWhere(value, (name) => SERVER_JAVASCRIPT_OPERATORS.includes(name) || name.startsWith("$_internal"), maxDepth);
}

// A write argument, or one stage or document of it, may arrive as a JSON string.
export function writeUsesServerJavaScript(argument: unknown): boolean {
  const value = parseJson(argument);
  return usesServerJavaScript(Array.isArray(value) ? value.map(parseJson) : value, MAX_WRITE_DEPTH);
}
