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
 * What MongoDBot already knew when it started a scheduled run, as one citable text of at most 19,000 characters: the
 * alerts or findings the run is about and what the watch looked up around them (`payload.incident`). It reads the run's
 * own payload and nothing else, so it needs no database and says nothing about the deployment now.
 */

import { z } from "zod/v4";

import { SCHEDULED_KINDS, askedInOf, callerPayload } from "./chatRun.js";
import { bounded, clip, flat, isRow, rowsOf, zoneLine, type Row } from "./factSheet.js";
import { EARLIER_RUNS_HEADING, INCIDENT_FILE_TOOL } from "./factTools.js";
import { refusal, type FindingsToolHost } from "./findingsTools.js";
import { localStamp, resolveOwner, type Owner } from "./owner.js";

export interface IncidentFileOptions {
  /** The payload of the running execution: the platform's `getCurrentPayload`. */
  readonly currentPayload: () => unknown;
  /** The clock the file's times use; UTC when unset. */
  readonly owner?: Owner;
}

// Under the 20,000 characters at which a result is moved to a file (deepAgentAssembly.ts EVICT_AFTER_TOKENS).
const BOUNDS = { alerts: 3_000, findings: 5_500, list: 1_950, workload: 600, said: 1_450 } as const;
/** What the findings and the parts after them may take together. */
const FILE = 18_500;
const LINE = 240;
const FIELD = 160;
const EVIDENCE = 400;

/** What Atlas may say of an alert besides its value and times, by its field in the Admin API's AlertViewForNdsGroup. */
const ALERT_FIELDS = [
  ["hostnameAndPort", "host"],
  ["clusterName", "cluster"],
  ["replicaSetName", "replica set"],
  ["instanceName", "stream workspace"],
  ["processorName", "stream processor"],
  ["processorState", "processor state"],
] as const;

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";
const textsOf = (value: unknown): string[] => (Array.isArray(value) ? value.filter(isText) : []);

function render(caller: Row, owner: Owner): string | undefined {
  const stamp = (value: unknown) => (isText(value) ? localStamp(new Date(value), owner) : null) ?? "at an unknown time";
  const alerts = rowsOf(caller["alerts"]);
  const findings = rowsOf(caller["findings"]);
  const incident = isRow(caller["incident"]) ? caller["incident"] : undefined;
  if (alerts.length === 0 && findings.length === 0 && incident === undefined) return undefined;

  const findingsRoom = BOUNDS.findings + (alerts.length === 0 ? BOUNDS.alerts : 0);
  const incidentPart = incidentLines(incident, stamp);
  const adviceRoom = Math.max(findingsRoom, (alerts.length === 0 ? FILE : 0) - incidentPart.join("\n").length);
  const more = typeof caller["more"] === "number" ? [`(+${caller["more"]} more not sent to this run; list_findings has them)`] : [];
  return [
    zoneLine(owner),
    "MongoDBot recorded all of this before the run started. None of it is a reading of the deployment now.",
    ...(alerts.length === 0 ? [] : [`## Alerts that started this run: ${alerts.length}`, ...bounded(alerts.map((alert) => alertLine(alert, stamp)), BOUNDS.alerts)]),
    ...(findings.length === 0 ? [] : [`## Findings that started this run: ${findings.length}`, ...bounded(findingLines(findings, findingsRoom, adviceRoom, stamp), adviceRoom), ...more]),
    ...incidentPart,
  ].join("\n");
}

function alertLine(alert: Row, stamp: (value: unknown) => string): string {
  const parts = [
    ...(isText(alert["metricName"]) ? [`metric ${clip(flat(alert["metricName"]), FIELD)}`, valueAtAlertTime(alert["currentValue"])] : []),
    `opened ${stamp(alert["created"])}`,
    ...(isText(alert["status"]) ? [`${flat(alert["status"])} when MongoDBot read it`] : []),
    ...ALERT_FIELDS.flatMap(([field, name]) => (isText(alert[field]) ? [`${name} ${clip(flat(alert[field]), FIELD)}`] : [])),
    ...(isText(alert["processorErrorMsg"]) ? ["processor error given but not shown, because it can hold values from your documents"] : []),
  ];
  return `- ${clip(flat(alert["eventTypeName"] ?? "unknown event type"), FIELD)} (alert ${clip(flat(alert["id"]), FIELD)}): ${parts.join(", ")}`;
}

// Atlas: "Amount of the metricName recorded at the time of the event." RAW is its word for a plain number, and HOURS
// is a word where GB and Mbits are symbols whose capitals count.
function valueAtAlertTime(value: unknown): string {
  if (!isRow(value) || typeof value["number"] !== "number") return "value at alert time not given by Atlas";
  const amount = value["number"];
  const shown = Number(Math.abs(amount) >= 1 ? amount.toFixed(2) : amount.toPrecision(2));
  const units = isText(value["units"]) && value["units"] !== "RAW" ? clip(flat(value["units"]), FIELD) : "";
  return `value at alert time ${shown}${units === "" ? "" : ` ${/^[A-Z_]{4,}$/.test(units) ? units.toLowerCase() : units}`}`;
}

/** Without these a run could advise a drop it should not, so they are placed first, whatever order the watch sends. */
const HIDE_ADVICE = ["hideCommand", "hideFirst", "usage"] as const;
const UNSHOWN = " | evidence not shown, for lack of room";
const LABEL = " | evidence at the latest check before this run: ";
/** Room for "(+N more fields not shown)". */
const MORE_FIELDS_NOTE = 34;

/**
 * Every finding's title and id come before any one's evidence, which no other tool gives a run, and every index's hide
 * advice before the other evidence of any one. A field is shown whole or not at all: a number cut in the middle would
 * read as another number. `adviceLimit` is the room the hide advice may take when the rest of the file leaves it.
 */
function findingLines(findings: Row[], limit: number, adviceLimit: number, stamp: (value: unknown) => string): string[] {
  const rows = findings.map((finding) => ({ id: flat(finding["id"]), head: findingHead(finding, stamp), fields: evidenceFields(finding["evidence"]), kept: new Set<string>() }));
  shareAdvice(rows);
  const heads = rows.reduce((sum, { head }) => sum + head.length + UNSHOWN.length + 1, 0);
  let room = adviceLimit - heads;
  const place = ({ fields, kept }: (typeof rows)[number], names: readonly string[]): void => {
    const cost = names.reduce((sum, name) => sum + fields.get(name)!.length + 2, kept.size === 0 ? LABEL.length + MORE_FIELDS_NOTE - UNSHOWN.length : 0);
    if (names.length === 0 || cost > room) return;
    room -= Math.max(0, cost);
    for (const name of names) kept.add(name);
  };
  for (const name of HIDE_ADVICE) for (const row of rows) if (row.fields.has(name)) place(row, [name]);
  room -= adviceLimit - limit;
  for (const row of rows) place(row, fittingFields(row.fields));
  return rows.map(({ head, fields, kept }) => {
    if (fields.size === 0) return head;
    if (kept.size === 0) return head + UNSHOWN;
    const shown = [...fields].flatMap(([name, text]) => (kept.has(name) ? [text] : []));
    return head + LABEL + [...shown, ...(kept.size < fields.size ? [`(+${fields.size - kept.size} more fields not shown)`] : [])].join("; ");
  });
}

/** The same advice for many indexes is written once, and the others name the finding that holds it. */
function shareAdvice(rows: readonly { id: string; fields: Map<string, string> }[]): void {
  for (const name of HIDE_ADVICE) {
    const holders = new Map<string, string>();
    for (const { id, fields } of rows) {
      const text = fields.get(name);
      if (text === undefined) continue;
      const holder = holders.get(text);
      if (holder === undefined) holders.set(text, id);
      else fields.set(name, `${name} same text as for ${holder}`);
    }
  }
}

function evidenceFields(evidence: unknown): Map<string, string> {
  if (!isRow(evidence)) return new Map();
  return new Map(
    Object.entries(evidence)
      .filter(([, value]) => value !== null && value !== undefined)
      .map(([name, value]) => [name, `${flat(name)} ${flat(typeof value === "string" ? value : JSON.stringify(value))}`]),
  );
}

/** The other fields that fit what one finding may take. */
function fittingFields(fields: ReadonlyMap<string, string>): string[] {
  let room = EVIDENCE;
  return [...fields].flatMap(([name, text]) => {
    if ((HIDE_ADVICE as readonly string[]).includes(name) || text.length > room) return [];
    room -= text.length + 2;
    return [name];
  });
}

function findingHead(finding: Row, stamp: (value: unknown) => string): string {
  const title = clip(flat(finding["title"]).replace(/ Fix: .*$/, ""), LINE);
  const told = typeof finding["toldCount"] === "number" && finding["toldCount"] > 0 ? `, times told before: ${finding["toldCount"]}` : "";
  return `- ${flat(finding["severity"])}: ${title} (open since ${stamp(finding["firstSeen"])}${told}) | id ${flat(finding["id"])}`;
}

/** The sections of `payload.incident`, each with what its silence means. */
const INCIDENT_SECTIONS = [
  ["baseline", "Normal for this hour", "- no baseline: do not call a value normal or abnormal for this hour"],
  ["changes", "Changed before it started (order in time is not a cause)", "- none recorded, which does not prove that nothing changed"],
  ["history", "Earlier times", "- none given, which does not prove that this is the first time"],
  ["unread", "Could not be read", "- nothing reported"],
] as const;

function incidentLines(incident: Row | undefined, stamp: (value: unknown) => string): string[] {
  if (incident === undefined) return ["## Baseline, changes and history", "- no baseline or history was looked up for this run: say so instead of stating one. Recorded changes are in what_changed"];
  const history = textsOf(incident["history"]).map(splitAtGuess);
  const parts: Row = { ...incident, history: history.map(({ recorded }) => recorded) };
  return [
    `What follows was read ${stamp(incident["readAt"])}: "now" in a line means then.`,
    ...INCIDENT_SECTIONS.flatMap(([key, title, silence]) => {
      const lines = textsOf(parts[key]).map((line) => `- ${clip(flat(line), LINE)}`);
      return [`## ${title}`, ...(lines.length === 0 ? [silence] : bounded(lines, BOUNDS.list))];
    }),
    ...workloadLines(incident["workload"]),
    ...saidLines([...history.map(({ said }) => said).filter(isText), ...textsOf(incident["said"])]),
  ];
}

// How the watch opened a model's words in `history` before it sent them apart in `said`; older stored rows still do.
const MODEL_WROTE = /\b(?:inferred|said|advised):/;

/** What the watch recorded, and everything from the sentence that opens a model's words: where those end, the line does not say. */
function splitAtGuess(line: string): { recorded: string; said: string } {
  const at = MODEL_WROTE.exec(line)?.index;
  if (at === undefined) return { recorded: line, said: "" };
  const start = line.lastIndexOf(". ", at) + 1;
  return { recorded: line.slice(0, start), said: line.slice(start).trim() };
}

/** Last, because the validator lets nothing after this heading support a claim. */
function saidLines(said: string[]): string[] {
  return said.length === 0 ? [] : [EARLIER_RUNS_HEADING, ...bounded(said.map((line) => `- ${clip(flat(line), LINE)}`), BOUNDS.said)];
}

/** Only an owner who wrote a workload card has this part. */
function workloadLines(workload: unknown): string[] {
  if (!Array.isArray(workload)) return [];
  const lines = textsOf(workload).map((line) => `- ${clip(flat(line), LINE)}`);
  return ["## What the owner said of the workload (context: it makes nothing less severe and is not a cause)", ...(lines.length === 0 ? ["- nothing about these alerts or findings"] : bounded(lines, BOUNDS.workload))];
}

export function registerIncidentFileTool(app: FindingsToolHost, { currentPayload, owner = resolveOwner() }: IncidentFileOptions): void {
  app.tool({
    name: INCIDENT_FILE_TOOL,
    onUnknownOutcome: "rerun",
    description:
      "What MongoDBot already knew when it started this scheduled run: each alert with its metric, host, time and value at alert time, each finding with its evidence, and what is normal for this hour, what changed before and what happened earlier, as far as it was read. Read-only. MongoDBot's own record, not a new reading of the deployment.",
    schema: z.object({}),
  })(async function incident_file(): Promise<string> {
    try {
      const payload = currentPayload();
      const file = SCHEDULED_KINDS.has(askedInOf(payload)?.kind) ? render(callerPayload(payload)!, owner) : undefined;
      return file ?? refusal("There is no incident file: no check started this run.");
    } catch {
      return refusal("The incident file is unavailable right now.");
    }
  });
}
