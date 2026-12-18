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

// What MongoDBot learns about when to ping: one document
// per finding kind in MongoDBot's own `pingRecord` collection. The Atlas Functions
// add "acted" and "ignored" and read the record to order and shorten what they
// tell (atlas-app/lib/gate/learnedPing.js); the chat tools add "acknowledged" and
// "snoozed", show the record and clear it. The stance rule is stated in both
// places, with one test table in each.

export const PING_RECORD_COLLECTION = "pingRecord";
export const LIST_PING_RECORD_TOOL = "list_ping_record";
export const FORGET_PING_RECORD_TOOL = "forget_ping_record";

/** The two tools that show and clear the record: chat only, and kept from the helper subagent. */
export const PING_RECORD_TOOLS: readonly string[] = [LIST_PING_RECORD_TOOL, FORGET_PING_RECORD_TOOL];

/** How many dismissals or responses make a habit. */
export const LEARN_MIN = 3;

export type PingEvent = "acknowledged" | "snoozed" | "acted" | "ignored";

/** The collection operations the record tools use, and no others. */
export interface PingRecordCollection {
  find(
    filter: Record<string, never>,
    options: { sort: Record<string, 1 | -1>; limit: number },
  ): { toArray(): Promise<Record<string, unknown>[]> };
  updateOne(
    filter: { _id: string },
    update: {
      $inc: Record<string, number>;
      $set: Record<string, unknown>;
      $setOnInsert: Record<string, unknown>;
    },
    options: { upsert: true },
  ): Promise<unknown>;
  deleteOne(filter: { _id: string }): Promise<{ deletedCount: number }>;
  deleteMany(filter: Record<string, never>): Promise<{ deletedCount: number }>;
}

export type Stance = "quiet" | "valued" | "neutral";

function count(record: Record<string, unknown>, field: string): number {
  const value = record[field];
  return typeof value === "number" ? value : 0;
}

/**
 * Dismissals are ignored and snoozed; responses are acted and acknowledged. A
 * habit needs LEARN_MIN of its side and more than the other side.
 */
export function stanceOf(record: Record<string, unknown>): { stance: Stance; reason: string | null } {
  const ignored = count(record, "ignored");
  const snoozed = count(record, "snoozed");
  const dismissals = ignored + snoozed;
  const responses = count(record, "acted") + count(record, "acknowledged");
  if (dismissals >= LEARN_MIN && dismissals > responses) {
    return { stance: "quiet", reason: snoozed > ignored ? "you usually snooze this" : "you usually ignore this" };
  }
  if (responses >= LEARN_MIN && responses > dismissals) return { stance: "valued", reason: "you usually act on this" };
  return { stance: "neutral", reason: null };
}

/** The kind a finding counts under: the one the Functions stored on it, or its detector for a finding stored before kinds existed. */
export function kindOfRow(row: Record<string, unknown>): string {
  const kind = row["kind"];
  if (typeof kind === "string" && kind !== "") return kind;
  const detector = row["detector"];
  return typeof detector === "string" && detector !== "" ? detector : String(row["_id"]).split(":")[0]!;
}

/**
 * Counts one event for a kind. `$inc` creates a missing counter and the upsert
 * creates the kind's document (mongodb.com db.collection.updateOne and $inc), and
 * a first event that races another ends in a duplicate key error on `_id`, so one
 * retry applies it to the document the other created. The record is a convenience
 * and never fails the caller: a failed write is dropped.
 */
export async function recordEvent(
  collection: PingRecordCollection,
  kind: string,
  event: PingEvent,
  at: number,
  days?: number,
): Promise<boolean> {
  const inc: Record<string, number> = { [event]: 1 };
  if (event === "snoozed" && days !== undefined) inc["snoozedDays"] = days;
  const update = { $inc: inc, $set: { lastEvent: event, lastAt: new Date(at) }, $setOnInsert: { firstAt: new Date(at) } };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await collection.updateOne({ _id: kind }, update, { upsert: true });
      return true;
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== 11000) return false;
    }
  }
  return false;
}
