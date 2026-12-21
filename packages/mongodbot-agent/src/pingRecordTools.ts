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

// Two local tools over MongoDBot's own `pingRecord`
// collection, on the same MONGODB_URI and MONGODB_DATABASE as the findings tools
// (findingsTools.ts). Neither can reach anything but that collection: the record
// is one document per finding kind, and the model chooses no collection, filter
// or operation. Both are chat-only (operationPolicy.ts).

import { z } from "zod";

import { guarded, openDriverRecordCollection, refusal, type FindingsToolHost } from "./findingsTools.js";
import { localStamp, resolveOwner, type Owner } from "./owner.js";
import {
  FORGET_PING_RECORD_TOOL,
  LEARN_MIN,
  LIST_PING_RECORD_TOOL,
  stanceOf,
  type PingRecordCollection,
} from "./pingRecord.js";

export interface PingRecordToolOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly openRecordCollection?: (uri: string, database: string) => PingRecordCollection;
  readonly now?: () => number;
  /** Who the tool descriptions name and the clock their stamps use; the generic owner in UTC when unset. */
  readonly owner?: Owner;
}

const LIST_LIMIT = 100;
const listSchema = z.object({});
const forgetSchema = z.object({
  kind: z.string().trim().min(1).max(200).optional().describe("One kind from list_ping_record to forget; leave out to forget every kind"),
});

const RULE =
  `A kind is a detector and finding type. Resolutions within three days of a notice include historical recoveries. They never affect ranking or identify who acted. Once ${LEARN_MIN} dismissals (ignored or snoozed) outnumber acknowledgements, the kind is quiet; once ${LEARN_MIN} acknowledgements outnumber the dismissals, it is valued. A quiet kind is shortened and listed after other findings of its severity, a valued kind before them, each line saying why. Severity always comes first, and a critical finding is never reordered, shortened or hidden.`;

function effectOf(record: Record<string, unknown>): string {
  const { stance, reason } = stanceOf(record);
  if (stance === "quiet") return `quiet: its lines are shortened and listed after other findings of the same severity (${reason})`;
  if (stance === "valued") return `valued: its lines are listed before other findings of the same severity (${reason})`;
  return `none yet: fewer than ${LEARN_MIN} events, or no clear habit`;
}

const counter = (record: Record<string, unknown>, field: string): number => {
  const value = record[field];
  return typeof value === "number" ? value : 0;
};

export function registerPingRecordTools(app: FindingsToolHost, options: PingRecordToolOptions = {}): void {
  const env = options.env ?? process.env;
  const owner = options.owner ?? resolveOwner();

  function configuration(): { uri: string; database: string } | string {
    const uri = env["MONGODB_URI"] ?? "";
    const database = env["MONGODB_DATABASE"] ?? "";
    const unset = [uri === "" ? "MONGODB_URI" : "", database === "" ? "MONGODB_DATABASE" : ""].filter((name) => name !== "");
    return unset.length > 0 ? refusal(`The record is unavailable: ${unset.join(" and ")} is not set.`) : { uri, database };
  }

  let collection: PingRecordCollection | undefined;
  function open(config: { uri: string; database: string }): PingRecordCollection {
    collection ??= (options.openRecordCollection ?? openDriverRecordCollection)(config.uri, config.database);
    return collection;
  }

  app.tool({
    name: LIST_PING_RECORD_TOOL,
    onUnknownOutcome: "rerun",
    description:
      `Show what MongoDBot has learned about when to ping ${owner.name}: for each finding kind, how often it was acknowledged, snoozed (and for how many days), resolved soon after notice or ignored, and what that does to ranking. Read-only, and MongoDBot's own record, never the deployment. Use only when ${owner.name} asks in chat.`,
    schema: listSchema,
  })(guarded(async function list_ping_record(): Promise<string> {
    const config = configuration();
    if (typeof config === "string") return config;
    const rows = await open(config).find({}, { sort: { lastAt: -1 }, limit: LIST_LIMIT }).toArray();
    const kinds = rows.map((row) => ({
      kind: row["_id"],
      acknowledged: counter(row, "acknowledged"),
      snoozed: counter(row, "snoozed"),
      snoozedDays: counter(row, "snoozedDays"),
      resolved: counter(row, "resolved") + counter(row, "acted"),
      ignored: counter(row, "ignored"),
      lastEvent: row["lastEvent"] === "acted" ? "resolved" : typeof row["lastEvent"] === "string" ? row["lastEvent"] : null,
      lastAt: row["lastAt"] instanceof Date ? row["lastAt"].toISOString() : null,
      lastAtLocal: localStamp(row["lastAt"], owner),
      effect: effectOf(row),
    }));
    return JSON.stringify({ ok: true, rule: RULE, kinds, ...(kinds.length === 0 ? { message: "Nothing recorded yet: ranking and wording are at their defaults." } : {}) });
  }));

  app.tool({
    name: FORGET_PING_RECORD_TOOL,
    onUnknownOutcome: "rerun",
    description:
      `Forget what MongoDBot learned about when to ping ${owner.name}: clear one kind from list_ping_record, or the whole record, so ranking and wording return to their defaults. Changes only MongoDBot's own record, never a finding or the deployment. Use only when ${owner.name} asks to forget, in chat.`,
    schema: forgetSchema,
  })(guarded(async function forget_ping_record(input?: unknown): Promise<string> {
    const config = configuration();
    if (typeof config === "string") return config;
    const parsed = forgetSchema.safeParse(input ?? {});
    if (!parsed.success) return refusal("kind must be a kind from list_ping_record, or left out to forget everything.");
    const { kind } = parsed.data;
    const { deletedCount } = kind === undefined ? await open(config).deleteMany({}) : await open(config).deleteOne({ _id: kind });
    return JSON.stringify({
      ok: true,
      ...(kind === undefined ? {} : { kind }),
      removed: deletedCount,
      message: kind === undefined ? "Forgot everything: ranking and wording are at their defaults." : deletedCount === 0 ? `Nothing was recorded for ${kind}.` : `Forgot ${kind}.`,
    });
  }));
}
