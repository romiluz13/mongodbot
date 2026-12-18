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

// What a filtered bulk write's filter may use. The runner counts the filter before the owner approves, and again before it
// runs, so only operators that select the same documents both times are listed; anything not listed is refused.
// packages/mongodbot-local writeScope.mjs holds the same lists, and its parity test compares the two.

const LOGICAL = ["$and", "$or", "$nor"];
const DATA_ONLY = ["$comment", "$text", "$jsonSchema"];
const FIELD_OPERATORS = ["$eq", "$ne", "$gt", "$gte", "$lt", "$lte", "$in", "$nin", "$exists", "$type", "$mod", "$regex", "$options", "$size", "$bitsAllClear", "$bitsAllSet", "$bitsAnyClear", "$bitsAnySet"];
const GEO = ["$geoWithin", "$geoIntersects"];
const GEO_SHAPES = ["$geometry", "$box", "$polygon", "$center", "$centerSphere"];
const EXTENDED_JSON = ["$oid", "$date", "$numberInt", "$numberLong", "$numberDouble", "$numberDecimal", "$binary", "$type", "$uuid", "$regularExpression", "$timestamp", "$minKey", "$maxKey", "$undefined", "$symbol", "$dbPointer", "$ref", "$id", "$db"];
const EXTENDED_JSON_MARKS = ["$oid", "$date", "$numberInt", "$numberLong", "$numberDouble", "$numberDecimal", "$binary", "$uuid", "$regularExpression", "$timestamp", "$minKey", "$maxKey", "$undefined", "$symbol", "$dbPointer", "$ref"];
const EXPRESSION_OPERATORS = (
  "abs acos acosh add allElementsTrue and anyElementTrue arrayElemAt arrayToObject asin asinh atan atan2 atanh avg binarySize bitAnd bitNot bitOr bitXor bsonSize ceil cmp concat concatArrays cond convert cos cosh " +
  "dateAdd dateDiff dateFromParts dateFromString dateSubtract dateToParts dateToString dateTrunc dayOfMonth dayOfWeek dayOfYear degreesToRadians divide eq exp filter first firstN floor getField gt gte hour ifNull in " +
  "indexOfArray indexOfBytes indexOfCP isArray isNumber isoDayOfWeek isoWeek isoWeekYear last lastN let ln log log10 lt lte ltrim map max maxN median mergeObjects millisecond min minN minute mod month multiply ne not " +
  "objectToArray or percentile pow radiansToDegrees range reduce regexFind regexFindAll regexMatch replaceAll replaceOne reverseArray round rtrim second setDifference setEquals setField setIntersection setIsSubset " +
  "setUnion sin sinh size slice sortArray split sqrt stdDevPop stdDevSamp strcasecmp strLenBytes strLenCP substr substrBytes substrCP subtract sum switch tan tanh toBool toDate toDecimal toDouble toHashedIndexKey " +
  "toInt toLong toLower toObjectId toString toUpper toUUID trim trunc tsIncrement tsSecond type week year zip"
)
  .split(" ")
  .map((name) => "$" + name);
// $$NOW and $$CLUSTER_TIME are read when the command runs.
const CHANGING_VARIABLES = /^\$\$(NOW|CLUSTER_TIME)\b/;
const NOT_THE_SAME_TWICE = ["$rand", "$sampleRate", "$createObjectId", "$meta"];
const MAX_DEPTH = 101;

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const twice = (what: string) => `${what} cannot give the same count twice, so how many documents the write would change cannot be shown. Name the values or the ids instead`;
const unlisted = (what: string) => `${what} is not on the list of operators a filtered write may use`;
const refusal = (name: string) => (NOT_THE_SAME_TWICE.includes(name) ? twice(name) : unlisted(name));

const first = <T>(items: readonly T[], find: (item: T) => string | undefined): string | undefined => {
  for (const item of items) {
    const found = find(item);
    if (found !== undefined) return found;
  }
  return undefined;
};

function expressionViolation(value: unknown, depth: number): string | undefined {
  if (depth > MAX_DEPTH) return unlisted("a filter nested this deep");
  if (typeof value === "string") return CHANGING_VARIABLES.test(value) ? twice(value.split(".")[0]!) : undefined;
  if (Array.isArray(value)) return first(value, (item) => expressionViolation(item, depth + 1));
  if (!isObject(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.some((key) => EXTENDED_JSON_MARKS.includes(key))) return keys.every((key) => EXTENDED_JSON.includes(key)) ? undefined : unlisted(keys.join(", "));
  return first(Object.entries(value), ([key, child]) => {
    if (key.startsWith("$") && !EXPRESSION_OPERATORS.includes(key) && key !== "$literal") return refusal(key);
    return key === "$literal" ? undefined : expressionViolation(child, depth + 1);
  });
}

// What stands against one field: a plain value to equal, or operators.
function conditionViolation(value: unknown, depth: number): string | undefined {
  if (depth > MAX_DEPTH) return unlisted("a filter nested this deep");
  if (!isObject(value)) return undefined;
  const keys = Object.keys(value);
  if (!keys.some((key) => key.startsWith("$"))) return undefined;
  if (keys.some((key) => EXTENDED_JSON_MARKS.includes(key)) && keys.every((key) => EXTENDED_JSON.includes(key))) return undefined;
  return first(Object.entries(value), ([key, child]) => {
    if (FIELD_OPERATORS.includes(key)) return undefined;
    if (key === "$not") return conditionViolation(child, depth + 1);
    if (key === "$all") return Array.isArray(child) ? first(child, (item) => (isObject(item) && "$elemMatch" in item ? conditionViolation(item, depth + 1) : undefined)) : undefined;
    if (key === "$elemMatch") {
      if (!isObject(child)) return undefined;
      const onValues = Object.keys(child).every((name) => name.startsWith("$") && !LOGICAL.includes(name) && name !== "$expr");
      return onValues ? conditionViolation(child, depth + 1) : filterViolation(child, depth + 1);
    }
    if (GEO.includes(key)) return isObject(child) ? first(Object.keys(child), (name) => (GEO_SHAPES.includes(name) ? undefined : unlisted(name))) : undefined;
    return refusal(key);
  });
}

export function filterViolation(filter: unknown, depth = 0): string | undefined {
  if (depth > MAX_DEPTH) return unlisted("a filter nested this deep");
  if (!isObject(filter)) return undefined;
  return first(Object.entries(filter), ([key, value]) => {
    if (!key.startsWith("$")) return conditionViolation(value, depth + 1);
    if (LOGICAL.includes(key)) return Array.isArray(value) ? first(value, (item) => filterViolation(item, depth + 1)) : undefined;
    if (key === "$expr") return expressionViolation(value, depth + 1);
    return DATA_ONLY.includes(key) ? undefined : refusal(key);
  });
}
