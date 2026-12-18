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

// Three local tools over MongoDBot's own `findings`
// collection. Agent Engine runs a local tool body in the agent sandbox's own
// process, and a tool listed in no `sandboxes.*.tools` is local by default
// (Agent Engine docs, agent contract reference), so these stay
// out of `sandboxes.tool.tools` in agent.yaml. `MONGODB_URI` is injected into
// the sandbox without a declaration (same page). The client and database follow
// the agent-engine-examples template insurance-agent-ts
// (templates/insurance-agent-ts/src/insurance_agent_ts/): its `main.ts` reads
// `MONGODB_URI` and `MONGODB_DATABASE`, and its `policyStore.ts` builds a
// `MongoClient` with `serverSelectionTimeoutMS: 2000` over them, lazily.

import { MongoClient } from "mongodb";
import { z } from "zod";

import { localStamp, resolveOwner, type Owner } from "./owner.js";
import { PING_RECORD_COLLECTION, kindOfRow, recordEvent, type PingEvent, type PingRecordCollection } from "./pingRecord.js";

export const LIST_FINDINGS_TOOL = "list_findings";
export const ACKNOWLEDGE_FINDING_TOOL = "acknowledge_finding";
export const SNOOZE_FINDING_TOOL = "snooze_finding";

/** The two tools that change a finding's state. */
export const FINDINGS_WRITE_TOOLS: readonly string[] = [ACKNOWLEDGE_FINDING_TOOL, SNOOZE_FINDING_TOOL];

/** The only findings tools MongoDBot registers. */
export const FINDINGS_TOOLS: readonly string[] = [LIST_FINDINGS_TOOL, ...FINDINGS_WRITE_TOOLS];

/** The slice of an SDK `App` these tools use, so a test can stand in for it. */
export interface FindingsToolHost {
  tool(options?: {
    name?: string;
    description?: string;
    schema?: z.ZodType;
    onUnknownOutcome?: "rerun" | "fail";
  }): <F extends (...input: never[]) => unknown>(fn: F) => F;
}

/** The two collection operations the tools use, and no others. */
export interface FindingsCollection {
  find(
    filter: Record<string, unknown>,
    options: { projection: Record<string, 1>; sort: Record<string, 1 | -1>; limit: number },
  ): { toArray(): Promise<Record<string, unknown>[]> };
  updateOne(
    filter: Record<string, unknown>,
    update: { $set: Record<string, unknown> },
  ): Promise<{ matchedCount: number }>;
}

export interface FindingsToolOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly openCollection?: (uri: string, database: string) => FindingsCollection;
  readonly openRecordCollection?: (uri: string, database: string) => PingRecordCollection;
  readonly now?: () => number;
  /** Who the tool descriptions name and the clock their stamps use; the generic owner in UTC when unset. */
  readonly owner?: Owner;
}

const LISTED_STATES = ["open", "acknowledged", "snoozed"] as const;
const RESOLVED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const idSchema = z.string().min(1).max(300);
const acknowledgeSchema = z.object({ id: idSchema });
const snoozeSchema = z.object({ id: idSchema, days: z.number().int().min(1).max(30) });
const DAY_MS = 24 * 60 * 60 * 1000;
const listSchema = z.object({
  state: z.enum(["open", "acknowledged", "snoozed", "resolved"]).optional(),
});
const LIST_LIMIT = 20;
const LIST_FIELDS = { title: 1, severity: 1, state: 1, firstSeen: 1, toldCount: 1, snoozedUntil: 1 } as const;
const ANSWERED_FIELDS = { kind: 1, detector: 1, state: 1, snoozedUntil: 1, firstSeen: 1 } as const;

export function refusal(message: string): string {
  return JSON.stringify({ ok: false, message });
}

const FINDINGS_COLLECTION = "findings";

// Lazy like the example: the driver connects on first use, and the 2 s server
// selection timeout keeps a bad URI from holding a tool call for the default 30 s.
function openDriverCollection(uri: string, database: string): FindingsCollection {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 2000 });
  return client.db(database).collection(FINDINGS_COLLECTION) as unknown as FindingsCollection;
}

/** The same lazy client, for MongoDBot's own record of what the owner does with each kind of finding. */
export function openDriverRecordCollection(uri: string, database: string): PingRecordCollection {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 2000 });
  return client.db(database).collection(PING_RECORD_COLLECTION) as unknown as PingRecordCollection;
}

export const UNAVAILABLE = refusal("Findings are unavailable right now.");

/** A tool body never throws and never echoes a driver error, which can carry the connection string. */
export function guarded<Args extends unknown[]>(body: (...args: Args) => Promise<string>) {
  return async (...args: Args): Promise<string> => {
    try {
      return await body(...args);
    } catch {
      return UNAVAILABLE;
    }
  };
}

export function registerFindingsTools(
  app: FindingsToolHost,
  options: FindingsToolOptions = {},
): void {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const owner = options.owner ?? resolveOwner();

  function configuration(): { uri: string; database: string } | string {
    const uri = env["MONGODB_URI"] ?? "";
    const database = env["MONGODB_DATABASE"] ?? "";
    const unset = [uri === "" ? "MONGODB_URI" : "", database === "" ? "MONGODB_DATABASE" : ""].filter(
      (name) => name !== "",
    );
    return unset.length > 0
      ? refusal(`Findings are unavailable: ${unset.join(" and ")} is not set.`)
      : { uri, database };
  }

  let collection: FindingsCollection | undefined;
  function open(config: { uri: string; database: string }): FindingsCollection {
    collection ??= (options.openCollection ?? openDriverCollection)(config.uri, config.database);
    return collection;
  }

  let record: PingRecordCollection | undefined;
  function openRecord(config: { uri: string; database: string }): PingRecordCollection {
    record ??= (options.openRecordCollection ?? openDriverRecordCollection)(config.uri, config.database);
    return record;
  }

  const isoOrNull = (value: unknown): string | null =>
    value instanceof Date ? value.toISOString() : null;

  app.tool({
    name: LIST_FINDINGS_TOOL,
    onUnknownOutcome: "rerun",
    description:
      "List MongoDBot's findings: its own record of what its scheduled checks found, newest first, at most 20. By default the open, acknowledged and snoozed ones; pass state to narrow, or \"resolved\" for those resolved in the last 7 days. Read-only. A record of earlier checks, not a new reading of the deployment.",
    schema: listSchema,
  })(guarded(async function list_findings(input?: unknown): Promise<string> {
    const config = configuration();
    if (typeof config === "string") return config;
    const parsed = listSchema.safeParse(input ?? {});
    if (!parsed.success) {
      return refusal("state must be one of open, acknowledged, snoozed or resolved.");
    }
    const { state } = parsed.data;
    const filter =
      state === "resolved"
        ? { state, resolvedAt: { $gte: new Date(now() - RESOLVED_WINDOW_MS) } }
        : { state: state === undefined ? { $in: [...LISTED_STATES] } : state };
    const rows = await open(config)
      .find(filter, { projection: LIST_FIELDS, sort: { [state === "resolved" ? "resolvedAt" : "firstSeen"]: -1 }, limit: LIST_LIMIT })
      .toArray();
    const findings = rows.map((row) => ({
      id: row["_id"],
      title: row["title"],
      severity: row["severity"],
      state: row["state"],
      firstSeen: isoOrNull(row["firstSeen"]),
      firstSeenLocal: localStamp(row["firstSeen"], owner),
      toldCount: row["toldCount"],
      snoozedUntil: isoOrNull(row["snoozedUntil"]),
      snoozedUntilLocal: localStamp(row["snoozedUntil"], owner),
    }));
    return JSON.stringify({ ok: true, findings, ...(findings.length === 0 ? { message: "No findings match." } : {}) });
  }));

  /**
   * The only write path to a finding. The filter names one finding by `_id` and
   * refuses a resolved one in the same atomic step, and `$set` names `state` and
   * `snoozedUntil` and nothing else. The owner's answer then counts once in the record
   * of its kind, unless it repeats the state the finding was already in.
   */
  async function transition(
    config: { uri: string; database: string },
    id: string,
    set: { state: "acknowledged" | "snoozed"; snoozedUntil: Date | null },
    days?: number,
  ): Promise<string> {
    const findings = open(config);
    const [row] = await findings.find({ _id: id }, { projection: ANSWERED_FIELDS, sort: { firstSeen: 1 }, limit: 1 }).toArray();
    const { matchedCount } = await findings.updateOne({ _id: id, state: { $ne: "resolved" } }, { $set: set });
    if (matchedCount === 0) return refusal(`Finding ${id} was not found among the unresolved findings.`);
    let pingRecordUpdated: boolean | undefined;
    if (row !== undefined) {
      const at = now();
      const stillSnoozed = row["state"] === "snoozed" && row["snoozedUntil"] instanceof Date && row["snoozedUntil"].getTime() > at;
      const repeated = set.state === "acknowledged" ? row["state"] === "acknowledged" : stillSnoozed;
      if (!repeated) {
        const event: PingEvent = set.state;
        try {
          pingRecordUpdated = await recordEvent(openRecord(config), kindOfRow({ _id: id, ...row }), event, at, days);
        } catch {
          // the record is a convenience; the owner's answer stands, but the reply says the history was not updated
          pingRecordUpdated = false;
        }
      }
    }
    return JSON.stringify({
      ok: true,
      id,
      state: set.state,
      snoozedUntil: isoOrNull(set.snoozedUntil),
      snoozedUntilLocal: localStamp(set.snoozedUntil, owner),
      ...(pingRecordUpdated === false ? { pingRecordUpdated: false, warning: "The finding was updated, but the ping history could not be written." } : {}),
    });
  }

  app.tool({
    name: ACKNOWLEDGE_FINDING_TOOL,
    onUnknownOutcome: "rerun",
    description:
      `Acknowledge one finding by its id from list_findings, so it stops appearing as new but stays tracked until MongoDBot observes it resolved. Changes only that finding's state. Use only when ${owner.name} asks.`,
    schema: acknowledgeSchema,
  })(guarded(async function acknowledge_finding(input?: unknown): Promise<string> {
    const config = configuration();
    if (typeof config === "string") return config;
    const parsed = acknowledgeSchema.safeParse(input);
    if (!parsed.success) return refusal("id must be the id of a finding, as list_findings shows it.");
    return transition(config, parsed.data.id, { state: "acknowledged", snoozedUntil: null });
  }));

  app.tool({
    name: SNOOZE_FINDING_TOOL,
    onUnknownOutcome: "rerun",
    description:
      `Snooze one finding by its id from list_findings for 1 to 30 days, so it leaves the brief until then and then returns to open without a new alert. Changes only that finding's state and snooze date. Use only when ${owner.name} asks.`,
    schema: snoozeSchema,
  })(guarded(async function snooze_finding(input?: unknown): Promise<string> {
    const config = configuration();
    if (typeof config === "string") return config;
    const parsed = snoozeSchema.safeParse(input);
    if (!parsed.success) {
      return refusal("Give the id of a finding, as list_findings shows it, and a whole number of days between 1 and 30.");
    }
    return transition(
      config,
      parsed.data.id,
      { state: "snoozed", snoozedUntil: new Date(now() + parsed.data.days * DAY_MS) },
      parsed.data.days,
    );
  }));
}
