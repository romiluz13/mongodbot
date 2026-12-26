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

/**
 * What MongoDBot reads from its own database for a run: the deployment fact
 * sheet (what its scheduled watch already measured, one text of at most 5400
 * characters) and what it recently sent without being asked. Neither reads the
 * watched deployment or writes anything.
 *
 * Every section has its own bound and findings take what is left, so no section
 * can push another out of the sheet.
 */

import { createHash } from "node:crypto";

import { AIMessage, HumanMessage, type BaseMessage } from "@langchain/core/messages";
import { createMiddleware, type AgentMiddleware } from "langchain";
import { MongoClient } from "mongodb";
import { z } from "zod/v4";

import { RUN_KIND_LINES, RUN_MARKER, SCHEDULED_KINDS } from "./chatRun.js";
import { chatOpening, expertCalls, scheduledOpening } from "./expertOpening.js";
import { DEPLOYMENT_FACTS_TOOL, INCIDENT_FILE_TOOL, WHAT_CHANGED_TOOL } from "./factTools.js";
import { refusal, type FindingsToolHost } from "./findingsTools.js";
import { MEMORY_CONTEXT_TOOL, RECENTLY_TOLD_TOOL } from "./memoryTools.js";
import { localStamp, resolveOwner, type Owner } from "./owner.js";
import { SAVED_PREFERENCES_TOOL } from "./preferenceTools.js";

export { DEPLOYMENT_FACTS_TOOL, WHAT_CHANGED_TOOL } from "./factTools.js";
export const SHEET_LIMIT = 5400;

/** The one database operation the sheet uses. */
export interface FactsDatabase {
  collection(name: string): {
    find(
      filter: Record<string, unknown>,
      options: { sort?: Record<string, 1 | -1>; limit: number },
    ): { toArray(): Promise<Record<string, unknown>[]> };
  };
}

export interface FactSheetOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly openDatabase?: (uri: string, database: string) => FactsDatabase;
  readonly now?: () => number;
  /** The clock the sheet's read times use; UTC when unset. */
  readonly owner?: Owner;
}

export type Row = Record<string, unknown>;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const EVENT_WINDOW_MS = 7 * DAY_MS;
const UNRESOLVED = ["open", "acknowledged", "snoozed"] as const;
const PENDING = ["proposed", "reviewing", "awaiting_approval", "review_failed"];
const SEVERITIES = ["critical", "warn", "info"];

// The schedules of atlas-app: triggers/sweep.json and gate.json, and the daily
// window functions/advisor.js keeps its trigger to.
const SWEEP = "every 30 min";
const ADVISOR = "daily";
const GATE = "every 5 min";

/** The most characters each section's lines may take; findings take the rest. */
const BOUNDS = { blind: 240, vitals: 540, checks: 140, events: 180, proposals: 180 } as const;

/** The stored fact sections, in sheet order: the detector that writes each, how often, and its bound. */
const FACT_SECTIONS = [
  { detector: "vitals", title: "Cluster", cadence: SWEEP, bound: 130 },
  { detector: "access_list", title: "IP access list", cadence: ADVISOR, bound: 200 },
  { detector: "db_users", title: "Database users", cadence: ADVISOR, bound: 230 },
  { detector: "data_size", title: "Database sizes", cadence: ADVISOR, bound: 260 },
  { detector: "disk_forecast", title: "Disk forecast", cadence: ADVISOR, bound: 130 },
  { detector: "slow_query", title: "Slow query shapes", cadence: ADVISOR, bound: 450 },
  { detector: "follow_ups", title: "Index follow-ups", cadence: SWEEP, bound: 240 },
  { detector: "updates", title: "MongoDBot's own updates", cadence: "written with the morning brief", bound: 300 },
  { detector: "query_shapes", title: "Query shapes", cadence: ADVISOR, bound: 450 },
  { detector: "namespace_latency", title: "Namespace latency", cadence: ADVISOR, bound: 340 },
  { detector: "alert_configs", title: "Alert settings", cadence: ADVISOR, bound: 130 },
  { detector: "backups", title: "Backup snapshots", cadence: SWEEP, bound: 200 },
] as const;

/** The owner's workload gives way first: it takes at most `bound`, and one line saying so while findings would keep under `findings`. */
const WORKLOAD = { title: "Owner's workload (context, makes nothing less severe)", bound: 400, least: 60, findings: 400 } as const;

export const isRow = (value: unknown): value is Row => value !== null && typeof value === "object";
export const rowsOf = (value: unknown): Row[] => (Array.isArray(value) ? value.filter(isRow) : []);

/** A stored string stays on its own line, whatever a name or comment in it holds. */
export const flat = (value: unknown): string => String(value ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ");
export const clip = (text: string, limit: number): string => (text.length <= limit ? text : `${text.slice(0, Math.max(limit - 3, 0))}...`);

/** One line naming as many unreadable sources as fit, then a count of the others. */
function spotNames(sources: string[], bound: number): string[] {
  const line = (kept: number) => `- not readable: ${sources.slice(0, kept).join(", ")}; the morning brief has the reasons and fixes`;
  const room = bound - 30;
  let kept = sources.length;
  while (kept > 1 && line(kept).length > room) kept -= 1;
  return [clip(line(kept), room), ...(kept < sources.length ? [`(+${sources.length - kept} more not shown)`] : [])];
}

/** The lines that fit in `bound` characters, then a note counting those left out (and `elsewhere`, never stored). */
function fit(lines: string[], bound: number, note: (kept: number) => string, elsewhere = 0): string[] {
  if (elsewhere === 0 && lines.join("\n").length <= bound) return lines;
  const withNote = (kept: string[]) => (kept.length < lines.length || elsewhere > 0 ? [...kept, note(kept.length)] : kept);
  let kept = 0;
  while (kept < lines.length && withNote(lines.slice(0, kept + 1)).join("\n").length <= bound) kept += 1;
  if (kept > 0 || lines.length === 0) return withNote(lines.slice(0, kept));
  const rest = lines.length > 1 || elsewhere > 0 ? note(1) : "";
  return [clip(lines[0]!, bound - rest.length - 1), ...(rest ? [rest] : [])];
}

const countNote = (total: number) => (kept: number) => `(+${total - kept} more not shown)`;
export const bounded = (lines: string[], bound: number) => fit(lines, bound, countNote(lines.length));

export const zoneLine = (owner: Owner): string =>
  `A time marked ${owner.zoneLabel} below is already in that zone${owner.timeZone === "UTC" ? "" : ", not UTC"}: quote it unchanged.`;

// Lazy like the findings tools: the driver connects on first use.
function openDriverDatabase(uri: string, database: string): FactsDatabase {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 2000 });
  return client.db(database) as unknown as FactsDatabase;
}

async function readRecord(db: FactsDatabase, now: number) {
  const find = (name: string, filter: Row, limit: number, sort?: Record<string, 1 | -1>) =>
    db.collection(name).find(filter, { limit, ...(sort ? { sort } : {}) }).toArray();
  const stateIds = ["sweep", "vitals", "checks", "blind:gate", "blind:sweep", "blind:advisor", "facts:workload", ...FACT_SECTIONS.map((section) => `facts:${section.detector}`)];
  const [findings, events, state, advisor, proposals] = await Promise.all([
    find("findings", { state: { $in: [...UNRESOLVED] } }, 500, { lastSeen: -1 }),
    find("findings", { detector: "events", lastSeen: { $gte: new Date(now - EVENT_WINDOW_MS) } }, 100, { lastSeen: -1 }),
    find("gateState", { _id: { $in: stateIds } }, stateIds.length),
    find("advisorTicks", { cause: { $nin: ["error", "config_error"] } }, 1, { at: -1 }),
    find("write_approvals", { status: { $in: PENDING } }, 50, { proposedAt: -1 }),
  ]);
  const byId = new Map(state.map((doc) => [String(doc["_id"]), doc]));
  const vitalsAt = byId.get("vitals")?.["at"];
  // "About 7 days ago": the snapshot of that UTC day, or of the day either side when the watch kept none for it.
  const days = vitalsAt instanceof Date ? [7, 8, 6].map((back) => `vitals-day:${new Date(vitalsAt.getTime() - back * DAY_MS).toISOString().slice(0, 10)}`) : [];
  const kept = days.length > 0 ? await find("gateState", { _id: { $in: days } }, days.length) : [];
  const earlier = days.map((id) => kept.find((doc) => doc["_id"] === id)).find((doc) => doc !== undefined);
  return { findings, events, proposals, earlier, advisorAt: advisor[0]?.["at"], state: (id: string): Row => byId.get(id) ?? {} };
}

function render(record: Awaited<ReturnType<typeof readRecord>>, now: number, owner: Owner): string {
  const stamp = (value: unknown) => localStamp(value, owner);
  const read = (value: unknown) => {
    const text = stamp(value);
    return text === null ? "never read" : `section read ${text}`;
  };
  // The schedule alone would call a section fresh whose daily read has failed since.
  const ageOf = (at: Date) => (now - at.getTime() <= DAY_MS ? "daily read, up to 24 h old" : "daily read, more than 24 h old");
  const header = (title: string, at: unknown, cadence: string) => `## ${title} | ${read(at)} | ${cadence === ADVISOR && at instanceof Date ? ageOf(at) : cadence}`;
  const checkedAt = (at: unknown) => {
    const text = stamp(at);
    return text === null ? "never checked" : `checked ${text}`;
  };
  const by = (at: unknown, job: string) => {
    const text = stamp(at);
    return text === null ? `never read by ${job}` : `read ${text} by ${job}`;
  };
  const latest = (values: unknown[]) =>
    values.filter((value): value is Date => value instanceof Date).sort((a, b) => b.getTime() - a.getTime())[0];

  const detectors = record.state("sweep")["detectors"];
  const sweep = isRow(detectors) ? detectors : {};
  const sweptAt = latest(Object.values(sweep).map((detector) => (isRow(detector) ? detector["lastReadAt"] : undefined)));
  // The advisor records when it ran, not what each of its reads returned; the blind spots say what it could not read.
  const advised = stamp(record.advisorAt);
  const watched = [by(sweptAt, `the sweep (${SWEEP})`), `the advisor (${ADVISOR}) ${advised === null ? "has never run" : `last ran ${advised}`}`];
  const watchedAt = (extra: string[] = []) => [...watched, ...extra].join(", ");

  const ranked = [...record.findings].sort(
    (a, b) =>
      SEVERITIES.indexOf(String(a["severity"])) - SEVERITIES.indexOf(String(b["severity"])) ||
      UNRESOLVED.indexOf(a["state"] as never) - UNRESOLVED.indexOf(b["state"] as never),
  );
  const stateOf = (finding: Row) => {
    const until = finding["state"] === "snoozed" ? stamp(finding["snoozedUntil"]) : null;
    return until === null ? flat(finding["state"]) : `snoozed until ${until}`;
  };
  const findingLines = ranked.map((finding) => {
    const since = stamp(finding["firstSeen"])?.slice(0, 10);
    // The fix advice some titles end with is not a measurement, and list_findings still has it.
    const found = flat(finding["title"]).replace(/ Fix: .*$/, "");
    return `- ${flat(finding["severity"])}, ${stateOf(finding)}: ${clip(found, 140)}${since ? ` (since ${since})` : ""} | id ${flat(finding["_id"])}`;
  });
  const findingsNote = (kept: number) => {
    const hidden = ranked.slice(kept);
    const counts = SEVERITIES.map((severity) => [hidden.filter((finding) => finding["severity"] === severity).length, severity] as const)
      .filter(([count]) => count > 0)
      .map(([count, severity]) => `${count} ${severity}`);
    return `(+${hidden.length} more not shown: ${counts.join(", ")}; list_findings has them)`;
  };
  const count = (state: string) => record.findings.filter((finding) => finding["state"] === state).length;

  const gateSpots = rowsOf(record.state("blind:gate")["spots"]);
  const spots = [...gateSpots, ...rowsOf(record.state("blind:sweep")["spots"]), ...rowsOf(record.state("blind:advisor")["spots"])];
  const fullSpots = spots.map((spot) => clip(`- ${flat(spot["source"])}: ${flat(spot["reason"])}.${spot["fix"] ? ` Fix: ${flat(spot["fix"])}` : ""}`, 200));
  // Naming every blind source matters more than explaining some of them.
  const spotLines =
    fullSpots.join("\n").length <= BOUNDS.blind
      ? fullSpots
      : spotNames(spots.map((spot) => flat(spot["source"])), BOUNDS.blind);

  const vitals = record.state("vitals");
  // A vitals finding is named vitals:<cluster>:<check>.
  const abnormal = new Set(record.findings.map((finding) => flat(finding["_id"])).filter((id) => id.startsWith("vitals:")).map((id) => id.split(":").at(-1)!));
  const checks = record.state("checks");
  const checkDocs = ["backups", "hosts"].map((name) => [name, isRow(checks[name]) ? (checks[name] as Row) : undefined] as const);
  const checked = checkDocs.flatMap(([name, doc]) => (doc === undefined ? [] : [{ name, items: rowsOf(doc["items"]) }]));
  const checkLines = [
    ...checked.filter(({ items }) => items.length === 0).map(({ name }) => `- ${name}: nothing passed at the last check: it failed or found a problem (see findings and blind spots)`),
    ...checked.flatMap(({ items }) => items.map((item) => clip(`- ${flat(item["label"])} ${flat(item["value"])}`, 120))),
  ];

  const eventLines = record.events.map((event) => clip(`- ${flat(event["severity"])}, ${flat(event["state"])}: ${flat(event["title"])}`, 160));
  // Never the model-written effect: in a later run it would be citable as a measurement.
  const proposalLines = record.proposals.map((proposal) => {
    const target = proposal["target"];
    const database = isRow(target) && typeof target["database"] === "string" ? ` on ${flat(target["database"])}` : "";
    return clip(`- ${flat(proposal["_id"])} ${flat(proposal["status"])} ${flat(proposal["tool"])}${database} (proposed ${stamp(proposal["proposedAt"]) ?? "at an unknown time"})`, 190);
  });

  const workloadSection = (room: number): string[] => {
    const kept = record.state("facts:workload");
    const lines = (Array.isArray(kept["lines"]) ? (kept["lines"] as unknown[]) : []).map((line) => `- ${clip(flat(line), 200)}`);
    const heading = header(WORKLOAD.title, kept["at"], SWEEP);
    const bound = Math.min(WORKLOAD.bound, room - WORKLOAD.findings - heading.length - 2);
    if (lines.length === 0) return [];
    return bound < WORKLOAD.least ? ["## Owner's workload", "- not shown, for lack of room"] : [heading, ...bounded(lines, bound)];
  };
  const section = (title: string, lines: string[], empty: string) => [title, ...(lines.length > 0 ? lines : [empty])];
  const after = [
    section(header("Vitals", vitals["at"], SWEEP), bounded(vitalsLines(vitals, record.earlier, stamp, abnormal), BOUNDS.vitals), "- nothing stored yet"),
    section(`## Backup and node checks | ${checkedAt(latest(checkDocs.map(([, doc]) => doc?.["at"])))} | ${SWEEP}`, bounded(checkLines, BOUNDS.checks), "- nothing stored yet"),
    section(`## Blind spots | ${watchedAt(gateSpots.length > 0 ? [by(record.state("blind:gate")["at"], `the gate (${GATE})`)] : [])}`, bounded(spotLines, BOUNDS.blind), "- none recorded"),
    section(header("Atlas events, last 7 days", isRow(sweep["events"]) ? (sweep["events"] as Row)["lastReadAt"] : undefined, SWEEP), bounded(eventLines, BOUNDS.events), "- none recorded"),
    section(header("Pending write proposals", new Date(now), "live record"), bounded(proposalLines, BOUNDS.proposals), "- none waiting"),
    // Most owners have no follow-up and no weekly update, and an empty section would take room from the findings.
    ...FACT_SECTIONS.filter((spec) => !["follow_ups", "updates"].includes(spec.detector) || record.state(`facts:${spec.detector}`)["at"] !== undefined).map((spec) => {
      const kept = record.state(`facts:${spec.detector}`);
      const lines = (Array.isArray(kept["lines"]) ? (kept["lines"] as unknown[]) : []).map((line) => clip(`- ${flat(line)}`, 180));
      const unstored = typeof kept["more"] === "number" ? kept["more"] : 0;
      return section(header(spec.title, kept["at"], spec.cadence), fit(lines, spec.bound, countNote(lines.length + unstored), unstored), "- nothing stored yet");
    }),
  ].flat().join("\n");

  const title = `## Findings: ${UNRESOLVED.map((state) => `${count(state)} ${state}`).join(", ")} | ${watchedAt()}`;
  const zone = [
    zoneLine(owner),
    "A heading's time is when that section was read, never when anything under it happened: an event, a finding or a proposal has only the times its own line names.",
  ].join("\n");
  const room = SHEET_LIMIT - after.length - title.length - zone.length - 3;
  const workload = workloadSection(room);
  const taken = workload.length === 0 ? 0 : workload.join("\n").length + 1;
  return [zone, ...section(title, fit(findingLines, room - taken, findingsNote), "- none recorded"), after, ...workload].join("\n");
}

const suffixed = (key: string, unit: string) => (vitals: Row) => number(vitals[key], (value) => `${value}${unit}`);

// vitalsDetector.js takes these three from 4 hours of points; the others are the newest point.
const AVERAGE = ", 4 h average";

/** Each vitals line: the value as a week-old one is quoted, the line around today's, and the checks whose finding is about it. */
const VITALS: readonly (readonly [value: (vitals: Row) => string | null, line: (value: string, vitals: Row) => string, checks?: readonly string[]])[] = [
  [(v) => text(v["tier"], (tier) => tier), (value) => `tier ${value}`],
  [suffixed("memoryPercent", "%"), (value) => `memory ${value}${AVERAGE}`],
  [suffixed("projectedPercent", "%"), (value, v) => `projected memory at ${flat(v["lowerTier"])} ${value}${AVERAGE}`, ["downscale_blocked"]],
  [suffixed("connections", ""), (value, v) => `connections ${value}${typeof v["maxConnections"] === "number" ? ` of ${v["maxConnections"]}` : ""} per node`, ["connections"]],
  [suffixed("diskPercent", "%"), (value) => `disk ${value} full`, ["disk"]],
  [suffixed("cpuPercent", "%"), (value) => `CPU ${value}${AVERAGE}`],
  [(v) => targeting(v, ["", ""]), (_, v) => `query targeting ${targeting(v, [" index keys", " documents"])} scanned per returned`, ["targeting_objects", "targeting_scanned"]],
  [suffixed("replicationLagSeconds", " s"), (value) => `replication lag ${value}`, ["replication_lag"]],
  [suffixed("oplogWindowHours", " h"), (value) => `oplog window ${value}`, ["oplog_window"]],
  [suffixed("cacheFillPercent", "%"), (value) => `WiredTiger cache ${value} full`, ["cache_fill"]],
];

function text(value: unknown, line: (value: string) => string): string | null {
  return typeof value === "string" && value !== "" ? line(flat(value)) : null;
}

function number(value: unknown, line: (value: number) => string): string | null {
  return typeof value === "number" ? line(value) : null;
}

function targeting(vitals: Row, [keys, documents]: readonly [string, string]): string | null {
  const parts = [
    number(vitals["queryTargetingScanned"], (value) => `${value}${keys}`),
    number(vitals["queryTargetingObjects"], (value) => `${value}${documents}`),
  ].filter((part) => part !== null);
  return parts.length === 0 ? null : parts.join(", ");
}

/** The lines of today's vitals, those with an unresolved finding (`abnormal`, by check) first. */
function vitalsLines(vitals: Row, earlier: Row | undefined, stamp: (value: unknown) => string | null, abnormal: ReadonlySet<string>): string[] {
  const isAbnormal = ([, , checks = []]: (typeof VITALS)[number]) => checks.some((check) => abnormal.has(check));
  const lines = [...VITALS.filter(isAbnormal), ...VITALS.filter((vital) => !isAbnormal(vital))].flatMap(([value, line]) => {
    const today = value(vitals);
    if (today === null) return [];
    const was = earlier ? value(earlier) : null;
    return [`- ${line(today, vitals)}${was === null ? "" : ` (was ${was})`}`];
  });
  if (lines.length === 0) return [];
  return [...lines, earlier ? `- was: read ${stamp(earlier["at"]) ?? "at an unknown time"}` : "- no value from about 7 days ago yet"];
}

// The rows expertCheckup.js starts, by topic.
const CHECKUPS = ["schema", "queries", "search", "connections"];
const CHECKUP_WINDOW_MS = 8 * DAY_MS;
const CHECKUP_CHARACTERS = 800;
const TOLD_LIMIT = 3;
const TOLD_CHARACTERS = 200;
const TOLD_NOTE =
  "MongoDBot's own record of the messages it sent without being asked in the last 24 hours, newest first. Not a reading of the deployment and not citable. Observe again before you state a figure as current.";

async function readTold(db: FactsDatabase, now: number, owner: Owner): Promise<string> {
  const [rows, checked] = await Promise.all([
    db
      .collection("outbox")
      .find({ kind: "result", unsolicited: true, status: "sent", sentAt: { $gte: new Date(now - DAY_MS) } }, { sort: { sentAt: -1 }, limit: TOLD_LIMIT })
      .toArray(),
    db
      .collection("work")
      .find({ checkup: { $in: CHECKUPS }, status: "succeeded", succeededAt: { $gte: new Date(now - CHECKUP_WINDOW_MS) } }, { sort: { succeededAt: -1 }, limit: CHECKUPS.length })
      .toArray(),
  ]);
  // The model wrote these words, so they are here, where nothing is citable, and never in the fact sheet.
  const checkups = checked.map((row) => ({
    at: localStamp(row["succeededAt"], owner) ?? "at an unknown time",
    topic: flat(row["checkup"]),
    text: clip(flat(isRow(row["result"]) ? row["result"]["summary"] : ""), CHECKUP_CHARACTERS),
  }));
  if (rows.length === 0 && checkups.length === 0) return JSON.stringify({ found: false, message: "Nothing was sent without being asked in the last 24 hours." });
  const sent = rows.map((row) => {
    const result = row["result"];
    const words = [row["alertLine"], isRow(result) ? result["summary"] : undefined].filter((part) => typeof part === "string" && part !== "").join(": ");
    return { at: localStamp(row["sentAt"], owner) ?? "at an unknown time", workId: flat(row["workId"]), text: clip(flat(words), TOLD_CHARACTERS) };
  });
  return JSON.stringify({ found: true, note: TOLD_NOTE, sent, ...(checkups.length === 0 ? {} : { weeklyCheckups: checkups }) });
}

const CHANGED_READ = 200;
const CHANGED_CHARACTERS = 4_500;
const CHANGED_LINE = 220;
const CHANGED_NOTE =
  "MongoDBot's own record of what changed, oldest first. A finding's time is when MongoDBot's check saw it, which can be up to a day after it began. The order in time is not a cause: name a change as the cause only as INFERRED, with what would disprove it.";

/** Which index a card is about: the name it drops, or the keys it builds without a partial filter's values. */
function indexOf(args: Row): string {
  if (typeof args["indexName"] === "string") return clip(flat(args["indexName"]), 80);
  const keys = rowsOf(args["definition"]).map((entry) => (isRow(entry["keys"]) ? Object.entries(entry["keys"]).map(([field, order]) => `${flat(field)} ${flat(order)}`).join(", ") : ""));
  return clip(keys.filter((text) => text !== "").join("; "), 80);
}

async function readChanged(db: FactsDatabase, now: number, hours: number, owner: Owner): Promise<string> {
  const since = new Date(now - hours * HOUR_MS);
  const newest = (name: string, field: string, filter: Row = {}) => db.collection(name).find({ ...filter, [field]: { $gte: since } }, { sort: { [field]: -1 }, limit: CHANGED_READ }).toArray();
  const [opened, resolved, events, decided, updates] = await Promise.all([
    newest("findings", "firstSeen", { detector: { $nin: ["events"] } }),
    newest("findings", "resolvedAt", { detector: { $nin: ["events"] } }),
    newest("findings", "lastSeen", { detector: "events" }),
    newest("write_approvals", "decidedAt", { status: { $in: ["executed", "failed", "rejected"] } }),
    newest("maintenance_runs", "finished", { applied: true }),
  ]);
  const titleOf = (finding: Row) => flat(finding["title"]).replace(/ Fix: .*$/, "");
  const all = [
    ...opened.map((finding) => [finding["firstSeen"], `finding opened (${flat(finding["severity"])}): ${titleOf(finding)}`] as const),
    ...resolved.map((finding) => {
      const observed = isRow(finding["resolution"]) ? finding["resolution"]["observed"] : undefined;
      return [finding["resolvedAt"], `finding resolved (${flat(finding["severity"])}): ${titleOf(finding)}${typeof observed === "string" ? `; now ${flat(observed)}` : ""}`] as const;
    }),
    ...events.map((event) => [event["lastSeen"], `Atlas event: ${titleOf(event)}`] as const),
    // Never the model-written effect: in a later run it would be citable as a measurement.
    ...decided.map((card) => {
      const parts = [isRow(card["target"]) ? card["target"]["database"] : undefined, isRow(card["arguments"]) ? card["arguments"]["collection"] : undefined];
      const where = parts.filter((part) => typeof part === "string" && part !== "").map(flat).join(".");
      const index = isRow(card["arguments"]) ? indexOf(card["arguments"]) : "";
      const change = `change ${flat(card["tool"])}${where === "" ? "" : ` on ${where}`}${index === "" ? "" : ` (${index})`}`;
      return [card["decidedAt"], card["status"] === "rejected" ? `proposed ${change}: declined by ${owner.name}, so it did not run` : `approved ${change}: ${flat(card["status"])}`] as const;
    }),
    ...updates.map((run) => [run["finished"], `MongoDBot's update of its own software: ${flat(run["outcome"])}`] as const),
  ].sort(([a], [b]) => (b as Date).getTime() - (a as Date).getTime());
  const window = `the last ${hours} hour${hours === 1 ? "" : "s"}`;
  if (all.length === 0) return JSON.stringify({ found: false, message: `MongoDBot recorded no change in ${window}. A change since its last check, or one that nothing watches for, is not in this record.` });
  const changes: { at: string; what: string }[] = [];
  let room = CHANGED_CHARACTERS;
  for (const [when, what] of all) {
    const change = { at: localStamp(when, owner) ?? "at an unknown time", what: clip(what, CHANGED_LINE) };
    room -= JSON.stringify(change).length + 1;
    if (room < 0) break;
    changes.unshift(change);
  }
  return JSON.stringify({ found: true, note: CHANGED_NOTE, window, changes, ...(changes.length < all.length ? { notShown: all.length - changes.length } : {}) });
}

export function registerFactSheetTool(app: FindingsToolHost, options: FactSheetOptions = {}): void {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const owner = options.owner ?? resolveOwner();
  let database: FactsDatabase | undefined;

  async function fromRecord(what: string, read: (db: FactsDatabase, at: number) => Promise<string>): Promise<string> {
    const uri = env["MONGODB_URI"] ?? "";
    const name = env["MONGODB_DATABASE"] ?? "";
    const unset = [uri === "" ? "MONGODB_URI" : "", name === "" ? "MONGODB_DATABASE" : ""].filter((variable) => variable !== "");
    if (unset.length > 0) return refusal(`${what} is unavailable: ${unset.join(" and ")} is not set.`);
    try {
      database ??= (options.openDatabase ?? openDriverDatabase)(uri, name);
      return await read(database, now());
    } catch {
      // A driver error can carry the connection string, so it is never echoed.
      return refusal(`${what} is unavailable right now.`);
    }
  }

  app.tool({
    name: DEPLOYMENT_FACTS_TOOL,
    onUnknownOutcome: "rerun",
    description:
      "MongoDBot's own record of the watched deployment as one sheet: unresolved findings with their ids, blind spots, vitals, backup and node checks, recent Atlas events, pending write proposals, and stored cluster, access list, database user, size and slow query facts, each section with the time it was read. Read-only. A record of the watch's earlier reads, not a new reading of the deployment.",
    schema: z.object({}),
  })(async function deployment_facts(): Promise<string> {
    return fromRecord("The deployment fact sheet", async (db, at) => render(await readRecord(db, at), at, owner));
  });

  app.tool({
    name: RECENTLY_TOLD_TOOL,
    onUnknownOutcome: "rerun",
    description:
      `The last ${TOLD_LIMIT} messages MongoDBot sent ${owner.name} without being asked in the last 24 hours, each with its local time, work id and first ${TOLD_CHARACTERS} characters, and what the weekly expert checkups of the last 8 days advised. Read-only. A record of what was said, never a reading of the deployment and never citable.`,
    schema: z.object({}),
  })(async function recently_told(): Promise<string> {
    return fromRecord("The record of what was sent unasked", (db, at) => readTold(db, at, owner));
  });

  app.tool({
    name: WHAT_CHANGED_TOOL,
    onUnknownOutcome: "rerun",
    description:
      `What changed on the watched deployment in the last hours (1 to 168, 24 when not given), in time order: findings opened and resolved, Atlas events, approved changes that ran, proposed changes ${owner.name} declined and MongoDBot's own updates. Read-only. MongoDBot's own record, not a new reading of the deployment.`,
    schema: z.object({ hours: z.number().int().min(1).max(168).default(24).describe("How many hours back to look") }),
  })(async function what_changed({ hours = 24 }: { hours?: number }): Promise<string> {
    return fromRecord("The record of changes", (db, at) => readChanged(db, at, hours, owner));
  });
}

const QUERY_CHARACTERS = 500;
const NOT_OWNER_LINE = /^\[(?:forwarded message|message sent through a bot)/;

/** The kind of run the opener's first line names, past the lines that say the message is not the owner's own. */
export function runKindOf(text: string): string | undefined {
  const line = text.split("\n").find((candidate) => !NOT_OWNER_LINE.test(candidate));
  return Object.entries(RUN_KIND_LINES).find(([, words]) => words === line)?.[0];
}

const ownWords = (opener: HumanMessage): string => opener.text.replace(`${RUN_KIND_LINES["chat"]}\n`, "").trim();

/** What to recall: the owner's own chat message, and their standing preferences when it holds no words. */
function recallQuery(opener: HumanMessage, owner: Owner): string {
  const preferences = `${owner.possessive} standing preferences: what to watch, what to ignore and how to answer`;
  const words = ownWords(opener).slice(0, QUERY_CHARACTERS);
  return words === "" ? preferences : words;
}

/**
 * Starts every run with the reads no model is asked to think of, as one AI
 * message and a jump to the tool node, so each is a tool activity like any the
 * model asks for (durable, traced and wrapped): for a scheduled run what
 * MongoDBot already knew when it started it (`incident_file`), the `deployment_facts` sheet,
 * in a chat a recall of what the owner asked about, in a chat and in a
 * scheduled run the preferences the owner saved, in a chat what was sent
 * unasked, for an alert what changed in the last day, and the official MongoDB skill and knowledge search that fit the
 * run's subject (expertOpening.ts). Only for the main agent, after the input refusal,
 * which ends a refused run before this runs.
 *
 * The jump returns to the agent loop, so a `beforeAgent` placed after this one
 * would be skipped (langchain 1.6.1 dist/agents/ReactAgent.js), and every read
 * shares this one. Message and call ids come from the run's opener, the last
 * human message: new each turn, the same when a durable run is replayed
 * (agent-engine-sdk-langgraph 0.11.16 dist/durable_session.js assigns
 * `durable-input:{executionId}` ids).
 */
export function deploymentFactsMiddleware({
  offered,
  recall = false,
  preferences = false,
  told = false,
  changed = false,
  incident = false,
  owner = resolveOwner(),
  expert,
}: {
  offered: boolean;
  /** Whether `recall_memory` is registered. */
  recall?: boolean;
  /** Whether `recall_preferences` is registered. */
  preferences?: boolean;
  /** Whether `recently_told` is registered. */
  told?: boolean;
  /** Whether `what_changed` is registered. */
  changed?: boolean;
  /** Whether `incident_file` is registered. */
  incident?: boolean;
  owner?: Owner;
  /** Where the official skills are, whether `search_knowledge` is registered, and the payload that names a scheduled run's subject. */
  expert?: { readonly skillFolder: string; readonly search: boolean; readonly currentPayload?: () => unknown };
}): AgentMiddleware {
  const openingOf = (opener: HumanMessage, earlier: readonly BaseMessage[], kind: string | undefined, ownChat: boolean) => {
    if (expert === undefined) return [];
    const opening = SCHEDULED_KINDS.has(kind) ? scheduledOpening(expert.currentPayload?.()) : ownChat ? chatOpening(ownWords(opener), earlier) : undefined;
    return opening === undefined ? [] : expertCalls(opening, expert.skillFolder, expert.search);
  };
  return createMiddleware({
    name: "deploymentFacts",
    beforeAgent: {
      canJumpTo: ["tools"],
      hook: (state) => {
        const opener = state.messages.at(-1);
        if (!HumanMessage.isInstance(opener) || !opener.id) return undefined;
        const digest = createHash("sha256").update(opener.id).digest("hex").slice(0, 24);
        const kind = runKindOf(opener.text);
        const ownChat = (opener.additional_kwargs?.[RUN_MARKER] as { kind?: unknown } | undefined)?.kind === "chat";
        const call = (prefix: string, name: string, args: Record<string, unknown> = {}) => ({ id: `${prefix}_${digest}`, name, args, type: "tool_call" as const });
        const calls = [
          ...(incident && SCHEDULED_KINDS.has(kind) ? [call("incident", INCIDENT_FILE_TOOL)] : []),
          ...(offered ? [call("facts", DEPLOYMENT_FACTS_TOOL)] : []),
          ...(recall && ownChat ? [call("recall", MEMORY_CONTEXT_TOOL, { query: recallQuery(opener, owner) })] : []),
          // The only standing preferences a run follows; a scheduled run is never fed what the platform extracted from earlier runs, which can derive from text read off the watched cluster.
          ...(preferences && kind !== undefined ? [call("preferences", SAVED_PREFERENCES_TOOL)] : []),
          ...(told && kind === "chat" ? [call("told", RECENTLY_TOLD_TOOL)] : []),
          ...(changed && kind === "alert_delta" ? [call("changed", WHAT_CHANGED_TOOL, { hours: 24 })] : []),
          ...openingOf(opener, state.messages.slice(0, -1), kind, ownChat).map(({ prefix, name, args }) => call(prefix, name, args)),
        ];
        if (calls.length === 0) return undefined;
        return { messages: [new AIMessage({ id: `facts-${digest}`, content: "", tool_calls: calls })], jumpTo: "tools" as const };
      },
    },
  });
}
