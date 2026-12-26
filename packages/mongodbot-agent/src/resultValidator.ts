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

// Adapted from mongodb/agents at 9a5ed12 (Apache-2.0):
// packages/atlas-agents-core/src/redactSecrets.ts (`wrapModelCall`: wait for
// the model's AIMessage, rewrite it, return a new AIMessage that keeps the
// id, name, usage and metadata). SDK 0.11.15's `createAgentEngineDeepAgent`
// does not forward `responseFormat` to deepagents (deep_agent.js:108-133), so
// the bounded result is shaped here, on the final message, not by a
// structured-output option.

import { ContextOverflowError, ModelRefusalError, getRetryable } from "@langchain/core/errors";
import {
  AIMessage,
  ToolMessage,
  type BaseMessage,
} from "@langchain/core/messages";
import { isGraphBubbleUp } from "@langchain/langgraph";
import {
  GUARDRAIL_REFUSAL_MESSAGE,
  INPUT_GUARD_TOO_LONG,
  createInputRefusalMiddleware,
  type InputRefusalOptions,
} from "@mongodb-js/atlas-agents-core";
import { createMiddleware } from "langchain";
import type { AgentMiddleware } from "langchain";

import {
  afterLastHumanMessage,
  appearsIn,
  evidenceFromMessages,
  namedFigures,
  textOf,
  untrustedBodyOf,
  type EvidenceView,
  readerLinks,
} from "./evidenceLedger.js";
import { namesCause } from "./causeWords.js";
import { collectionNotNamed } from "./collectionNames.js";
import { LIST_NUMBER, claimAndAdvice, sentenceEnds, withoutUnreadFigures, type CheckedSummary } from "./findingSummary.js";
import { isQuoteOf } from "./docsQuote.js";
import { spelledFigures, type SpelledFigure } from "./numberWords.js";
import type { EvidenceRecord, KnowledgePage } from "./evidenceLedger.js";
import {
  KNOWLEDGE_BASE_BASIS,
  RESULT_LIMITS,
  resultSchema,
  unavailableResult,
  type MongoDBotClaim,
  type MongoDBotClaimSource,
  type MongoDBotResult,
} from "./resultContract.js";
import { skillsReadInRun } from "./expertOpening.js";
import { DEPLOYMENT_FACTS_TOOL, FACT_TOOLS, INCIDENT_FILE_TOOL } from "./factTools.js";
import { FINDINGS_TOOLS } from "./findingsTools.js";
import { PING_RECORD_TOOLS } from "./pingRecord.js";
import { resolveOwner, type Owner } from "./owner.js";
import { checkedTimes, withoutTimes, yearsIn } from "./shownTimes.js";
import { PROPOSE_WRITE_TOOL } from "./writeProposal.js";
import { FORGET_FORM, PREFERENCE_FORM, REPLACE_ENDING, namesRemoval } from "./preferenceTools.js";

/**
 * The work id of every result the agent sends. The model is never given the
 * run's work id (core builds the message from `payload.message` only), and the
 * reconciler accepts only the real id or "unknown" and stamps the real one
 * (atlas-app lib/reconcile/reconcileCore.js:82-92), so a result never carries
 * an id the model wrote.
 */
export const UNKNOWN_WORK_ID = "unknown";

// The wrappers Haiku 5.5 can put around a valid final answer: one Markdown code
// fence, and the closing tags, with an opener when it wrote one, of a tool call it
// began. Only these come off; any other text still fails the contract.
const WHOLE_ANSWER_FENCE = /^\s*```(?:json)?[ \t]*\n([\s\S]*)\n[ \t]*```\s*$/;
const TOOL_CALL_OPENER = /^\s*<invoke\b[^<>]*>\s*<parameter\b[^<>]*>/;
const TOOL_CALL_CLOSERS = /(?:<\/(?:parameter|invoke)>\s*)+$/;

function unwrapAnswer(text: string): string {
  const bare = text.replace(TOOL_CALL_CLOSERS, "").replace(TOOL_CALL_OPENER, "");
  return WHOLE_ANSWER_FENCE.exec(bare)?.[1] ?? bare;
}

function jsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function parseObject(text: string): Record<string, unknown> | undefined {
  return jsonObject(unwrapAnswer(text));
}

const LEFT_OUT_GAP = "text outside the answer object was left out";
const RESULT_KINDS: ReadonlySet<unknown> = new Set(["finding", "reply", "unavailable"]);

// A JSON object opens with a key or closes at once, so any other brace is prose and is not scanned from.
const OBJECT_OPENING = /\{\s*["}]/y;
const opensObject = (text: string, at: number): boolean => ((OBJECT_OPENING.lastIndex = at), OBJECT_OPENING.test(text));
const DRAFT_MARKER = /\b(?:draft|unverified|not (?:yet )?verified|may be wrong|do not (?:use|send|trust))\b|\u05d8\u05d9\u05d5\u05d8\u05d4|\u05dc\u05d0 \u05de\u05d0\u05d5\u05de\u05ea/i;
// Shorter than this, a summary such as "Done." is in many messages by chance.
const MIN_ECHOED_SUMMARY = 24;

/** Where the object opened by the brace at `start` closes, reading braces inside its strings as text. */
function objectEnd(text: string, start: number): number | undefined {
  let depth = 0;
  let quoted = false;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char === "\\") index++;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) return index + 1;
  }
  return undefined;
}

// Each brace that opens no object costs a scan to the end of the text, so their number is bounded.
const MAX_FAILED_BRACES = 100;
const CODE_FENCE = /```(?:json)?/g;
const STRAY_TAG = /<\/(?:br|parameter|invoke|function_calls)>|<br\s*\/?>/g;

const isBlank = (text: string): boolean => text.replace(CODE_FENCE, "").trim() === "";

/**
 * The one answer object that stands whole and unaltered inside other text,
 * noted in its coverage gaps. None when there are two: choosing between them
 * would be writing the answer for the model. Nor is it taken from the middle of
 * prose, or when the conversation already held it or its summary: then the text
 * quotes it, and the model did not mean it as its answer.
 */
function enclosedAnswer(text: string, evidence: EvidenceView): Record<string, unknown> | undefined {
  const answers: { value: Record<string, unknown>; summary: string; start: number; end: number }[] = [];
  let failed = 0;
  let start = text.indexOf("{");
  while (start !== -1) {
    if (!opensObject(text, start)) {
      start = text.indexOf("{", start + 1);
      continue;
    }
    const end = objectEnd(text, start);
    const value = end === undefined ? undefined : jsonObject(text.slice(start, end));
    if (end === undefined || value === undefined) {
      if (++failed > MAX_FAILED_BRACES) return undefined;
      start = text.indexOf("{", start + 1);
      continue;
    }
    const { kind, summary } = value;
    if (RESULT_KINDS.has(kind) && typeof summary === "string") answers.push({ value, summary, start, end });
    start = text.indexOf("{", end);
  }
  const [answer] = answers;
  if (answers.length !== 1 || answer === undefined) return undefined;
  const opens = isBlank(text.slice(0, answer.start));
  const closes = isBlank(text.slice(answer.end).replace(STRAY_TAG, ""));
  if (!opens && !closes) return undefined;
  const lead = text.slice(0, answer.start).replace(CODE_FENCE, "").trimEnd();
  if (DRAFT_MARKER.test(lead.slice(lead.lastIndexOf("\n") + 1))) return undefined;
  const summary = answer.summary.replace(/\s+/g, " ").trim();
  const quotable = [text.slice(answer.start, answer.end), ...(summary.length >= MIN_ECHOED_SUMMARY ? [answer.summary] : [])];
  if (quotable.some((part) => evidence.alreadyShown?.(part))) return undefined;
  const gaps = answer.value["coverageGaps"];
  return Array.isArray(gaps) ? { ...answer.value, coverageGaps: [LEFT_OUT_GAP, ...(gaps as unknown[])] } : answer.value;
}

function workIdOf(candidate: Record<string, unknown>): string {
  const { workId } = candidate;
  return typeof workId === "string" &&
    workId.length > 0 &&
    workId.length <= RESULT_LIMITS.workId
    ? workId
    : UNKNOWN_WORK_ID;
}

// What MongoDBot recorded itself, earlier or as this run started: citable, but not a reading of the deployment now.
const OWN_RECORDS: ReadonlySet<string> = new Set([...FACT_TOOLS, ...FINDINGS_TOOLS, ...PING_RECORD_TOOLS]);
const isLiveReading = (record: EvidenceRecord | undefined): boolean => record?.kind === "observation" && !OWN_RECORDS.has(record.tool);

const MORE_GAPS = /^(\d+) more coverage gaps not shown$/;

/**
 * Coverage gaps as the schema allows them: each at most `coverageGap`
 * characters, and at most `coverageGaps` in all, the last of them a line that
 * counts the ones left out. A noisy run lists many gaps, and one over the
 * limit would otherwise fail the whole schema and lose its valid claims
 */
function boundGaps(gaps: readonly string[]): string[] {
  let hidden = 0;
  const kept = gaps.flatMap((gap) => {
    const more = MORE_GAPS.exec(gap);
    if (more !== null) {
      hidden += Number(more[1]);
      return [];
    }
    return [boundText(gap, RESULT_LIMITS.coverageGap)];
  });
  if (hidden === 0 && kept.length <= RESULT_LIMITS.coverageGaps) return kept;
  const shown = kept.slice(0, RESULT_LIMITS.coverageGaps - 1);
  return [...shown, `${kept.length + hidden - shown.length} more coverage gaps not shown`];
}

const TRAILING_LIST_NUMBER = /(?<=^|\n|[.!?:;][ \t])[ \t]*\d{1,3}\.?\s*$/;

// A long list often has no sentence end after its heading, so a cut at a sentence must keep this share of the room.
const KEPT_SHARE = 0.75;
const ITEM_END = /;(?=[ \t\r\n])|(?=[\r\n])/g;
// Not \s: a no-break space can group the digits of one number.
const WORD_END = /(?=[ \t\r\n])/g;

function lastEnd(text: string, boundary: RegExp): number {
  let end = 0;
  for (const match of text.matchAll(boundary)) end = match.index + match[0].length;
  return end;
}

/**
 * Free text at most `limit` characters, marked where it was cut: at the last
 * whole sentence that keeps most of the room, else at the last whole list item
 * or line that does, else between words. A summary a few characters over the
 * limit otherwise fails a whole, well-evidenced answer.
 */
function boundText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const room = text.slice(0, limit - 1);
  const sentence = sentenceEnds(room).at(-1) ?? 0;
  const enough = limit * KEPT_SHARE;
  if (sentence >= enough) return `${text.slice(0, sentence)} …`;
  const upTo = (end: number) => text.slice(0, end).replace(TRAILING_LIST_NUMBER, "").trimEnd();
  const item = upTo(lastEnd(room, ITEM_END));
  const kept = item.length >= enough ? item : upTo(lastEnd(room, WORD_END));
  // Text written without spaces has no word end to go back to.
  if (sentence === 0 && kept.length < limit / 2) return `${room.replace(TRAILING_LIST_NUMBER, "").trimEnd()}…`;
  return `${kept.length > sentence ? kept : text.slice(0, sentence)} …`;
}

/**
 * The answer within the schema's size limits. Only the claims past the limit
 * are dropped, with a note in the coverage gaps: a ninth claim, or any claim of
 * an unavailable answer, otherwise fails a whole answer. A claim's text is cut
 * as the summary is, for the same reason.
 */
function withinLimits(candidate: Record<string, unknown>): Record<string, unknown> {
  const { kind, workId, claims, coverageGaps, summary, handoff } = candidate;
  const bounded = { ...candidate };
  if (typeof workId === "string") bounded["workId"] = workIdOf(candidate);
  const gaps = Array.isArray(coverageGaps) && coverageGaps.every((gap) => typeof gap === "string");
  const allowed = kind === "unavailable" ? 0 : RESULT_LIMITS.claims;
  const hidden = Array.isArray(claims) ? claims.length - allowed : 0;
  if (hidden > 0 && gaps) {
    const why = allowed === 0 ? "an unavailable answer carries none" : `the answer had more than ${allowed}`;
    bounded["claims"] = (claims as unknown[]).slice(0, allowed);
    bounded["coverageGaps"] = [
      `${hidden} claim${hidden === 1 ? "" : "s"} not shown: ${why}`,
      ...(coverageGaps as string[]),
    ];
  }
  if (gaps) bounded["coverageGaps"] = boundGaps(bounded["coverageGaps"] as string[]);
  if (Array.isArray(bounded["claims"])) {
    bounded["claims"] = (bounded["claims"] as unknown[]).map((claim) =>
      claim !== null && typeof claim === "object" && typeof (claim as { text?: unknown }).text === "string"
        ? { ...claim, text: boundText((claim as { text: string }).text, RESULT_LIMITS.claimText) }
        : claim,
    );
  }
  if (typeof summary === "string") bounded["summary"] = boundText(summary, RESULT_LIMITS.summary);
  if (handoff === null) delete bounded["handoff"];
  if (typeof handoff === "string") {
    if (handoff.trim() === "") delete bounded["handoff"];
    else bounded["handoff"] = boundText(handoff, RESULT_LIMITS.handoff);
  }
  return bounded;
}

/**
 * One claim's evidence ids within the contract: each once, at most
 * `evidenceIds` of them, in the model's order. The cut never takes away what
 * `supported` and the finding rule judge by: an id this run did not record, so
 * the claim is still removed; a DOCUMENTED claim's documentation result; and a
 * live reading.
 */
function boundIds(ids: readonly string[], label: unknown, evidence: EvidenceView): { ids: string[]; cut: boolean } {
  // A shortened over-long id stays longer than any recorded one, so it can never come to match.
  const unique = [...new Set(ids.map((id) => id.slice(0, RESULT_LIMITS.evidenceId)))];
  if (unique.length <= RESULT_LIMITS.evidenceIds) return { ids: unique, cut: false };
  const first = (wanted: (record: EvidenceRecord | undefined) => boolean) => unique.find((id) => wanted(evidence.find(id)));
  const needed = [
    first((record) => record === undefined),
    label === "DOCUMENTED" ? first(isDocsRecord) : undefined,
    first(isLiveReading),
  ];
  const chosen = new Set(needed.filter((id) => id !== undefined));
  for (const id of unique) if (chosen.size < RESULT_LIMITS.evidenceIds) chosen.add(id);
  return { ids: unique.filter((id) => chosen.has(id)), cut: true };
}

function withBoundedIds(candidate: Record<string, unknown>, evidence: EvidenceView): { candidate: Record<string, unknown>; cut: ReadonlySet<number> } {
  const cut = new Set<number>();
  const { claims } = candidate;
  if (!Array.isArray(claims)) return { candidate, cut };
  const bounded = claims.map((claim: unknown, index) => {
    if (typeof claim !== "object" || claim === null) return claim;
    const { evidenceIds, label } = claim as Record<string, unknown>;
    if (!Array.isArray(evidenceIds) || !evidenceIds.every((id) => typeof id === "string")) return claim;
    const kept = boundIds(evidenceIds as string[], label, evidence);
    if (kept.cut) cut.add(index);
    return { ...claim, evidenceIds: kept.ids };
  });
  return { candidate: { ...candidate, claims: bounded }, cut };
}

function claimsNamed(numbers: readonly number[]): string {
  return numbers.length === 1 ? `claim ${numbers[0]}` : `claims ${numbers.slice(0, -1).join(", ")} and ${numbers.at(-1)}`;
}

function unshownFigureNote(numbers: readonly number[]): string {
  const [verb, subject] = numbers.length === 1 ? ["is", "it"] : ["are", "each"];
  return `${claimsNamed(numbers)} ${verb} INFERRED, not MEASURED: a figure in ${subject} is not in the line shown for the helper read it cites`;
}

function reportedFigureNote(numbers: readonly number[]): string {
  const [verb, subject] = numbers.length === 1 ? ["is", "it"] : ["are", "each"];
  return `${claimsNamed(numbers)} ${verb} INFERRED, not MEASURED: a figure in ${subject} is in the helper's report, not in a read ${subject} cites`;
}

function workedOutFigureNote(numbers: readonly number[], label: string): string {
  const [verb, subject] = numbers.length === 1 ? ["is", "it"] : ["are", "each"];
  return `${claimsNamed(numbers)} ${verb} INFERRED, not ${label}: a figure in ${subject} is not in a read ${subject} cites, so it may be worked out`;
}

function oneReadCauseNote(numbers: readonly number[]): string {
  const [verb, subject] = numbers.length === 1 ? ["is", "it names"] : ["are", "each names"];
  return `${claimsNamed(numbers)} ${verb} INFERRED, not MEASURED: ${subject} a cause, which needs two different live reads that agree`;
}

function repeatedNote(numbers: readonly number[]): string {
  const [verb, subject] = numbers.length === 1 ? ["is", "it repeats"] : ["are", "each repeats"];
  return `${claimsNamed(numbers)} ${verb} INFERRED, not MEASURED: ${subject} what an earlier run wrote, which is not a reading`;
}

function unquotedNote(numbers: readonly number[]): string {
  const [verb, subject] = numbers.length === 1 ? ["is", "it is"] : ["are", "each is"];
  return `${claimsNamed(numbers)} ${verb} INFERRED, not DOCUMENTED: ${subject} not worded as whole sentences of a page it cites`;
}

function cutNote(numbers: readonly number[]): string {
  const named = claimsNamed(numbers);
  return `${named} cited more than ${RESULT_LIMITS.evidenceIds} results; only ${RESULT_LIMITS.evidenceIds} are listed, so a figure may rest on one not listed`;
}

const MIN_QUOTED_WORDS = 3;
const WORDS = new Intl.Segmenter(undefined, { granularity: "word" });
const wordCount = (text: string): number => [...WORDS.segment(text)].filter((part) => part.isWordLike).length;
const sameWords = (a: string, b: string): boolean => a.replace(/\s+/g, " ").trim().toLowerCase() === b.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * Whether the whole claim is a verbatim span of this turn's chat message of the owner's, or whole clauses of an
 * earlier one, optionally inside one pair of quotation marks, and nothing else: a quote inside a longer claim let
 * invented text carry the owner's name, and a gate run's "human" message is Atlas text. A span of fewer than
 * `MIN_QUOTED_WORDS` words says too little to be theirs, unless it is the whole of this turn's message.
 */
function isOwnersWords(claimText: string, evidence: EvidenceView): boolean {
  const unquoted = claimText
    .trim()
    .replace(/^(?:"([^"]*)"|\u201c([^\u201d]*)\u201d)$/, (_m, a: string, b: string) => a ?? b);
  if (wordCount(unquoted) < MIN_QUOTED_WORDS && !sameWords(unquoted, evidence.ownerInput)) return false;
  const earlier = evidence.earlierOwnerInputs ?? [];
  return appearsIn(unquoted, evidence.ownerInput) || earlier.some((message, index) => appearsIn(unquoted, message, true, [...earlier.slice(index + 1), evidence.ownerInput]));
}

const isDocsRecord = (record: EvidenceRecord | undefined): boolean => record?.kind === "knowledge" || record?.kind === "docs";

// The model ends a quote with the page's address; `sources` carries it already.
const PAGE_ADDRESS = /\s*\((?:https?:\/\/)?(?:www\.)?mongodb\.com\/[^\s()]*\)\.?\s*$/;

/** The claim's text as the quote of a cited page, or `undefined` when it quotes none. */
function quoteIn(claimText: string, cited: readonly EvidenceRecord[]): string | undefined {
  const bare = claimText.replace(PAGE_ADDRESS, "");
  const quotes = cited.some((record) => isDocsRecord(record) && (record.pages ?? []).some((page) => isQuoteOf(page, bare)));
  return quotes ? bare : undefined;
}

const MIN_SHARED_WORDS = 2;

function wordsOf(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => word.length >= 4));
}

/**
 * The page a knowledge result names for this claim. A result that names one
 * page names it. Of several, the page whose title and text share the most
 * words with the claim, when exactly one does and it shares at least
 * `MIN_SHARED_WORDS`; otherwise none, because the result does not say which
 * page the claim rests on. This is a word match, not a check that the page
 * supports the claim; the owner judges that.
 */
function pageFor(record: EvidenceRecord, claimText: string): KnowledgePage | undefined {
  const pages = record.pages ?? [];
  if (pages.length <= 1) return pages[0];
  const quoted = pages.find((page) => isQuoteOf(page, claimText));
  if (quoted !== undefined) return quoted;
  const claimWords = wordsOf(claimText);
  const scores = pages.map((page) => {
    const pageWords = wordsOf(`${page.title ?? ""} ${page.text}`);
    return [...claimWords].filter((word) => pageWords.has(word)).length;
  });
  const best = Math.max(...scores);
  return best >= MIN_SHARED_WORDS && scores.filter((score) => score === best).length === 1
    ? pages[scores.indexOf(best)]
    : undefined;
}

// A number that is not part of a name, such as the 10 of M10; thousands separators are read as one number.
const FIGURE = /(?<![\p{L}\p{N}_]|[\p{L}\p{N}_]\.)\d+(?:,\d{3}(?!\d))*(?:\.\d+)*/gu;
const UNGROUPED_FIGURE = /(?<![\p{L}\p{N}_]|[\p{L}\p{N}_]\.)\d+(?:\.\d+)*/gu;

// The Hebrew words are thousand, million and billion.
const FACTORS: Readonly<Record<string, number>> = { thousand: 1e3, million: 1e6, billion: 1e9, "\u05d0\u05dc\u05e3": 1e3, "\u05de\u05d9\u05dc\u05d9\u05d5\u05df": 1e6, "\u05de\u05d9\u05dc\u05d9\u05d0\u05e8\u05d3": 1e9 };
const SCALE_WORD = Object.keys(FACTORS).join("|");
const SCALED = new RegExp(`^(.*\\d) ?(${SCALE_WORD})$`, "i");
const SCALE_AFTER = new RegExp(`^ ?(?:${SCALE_WORD})(?![\\p{L}\\p{N}_-])`, "iu");

/** A figure as the text writes it, with a scale word after its digits: "0.2 million". */
const withScale = (text: string, found: RegExpMatchArray): string => found[0] + (SCALE_AFTER.exec(text.slice(found.index! + found[0].length))?.[0] ?? "");

function plainFigure(found: string): string {
  const scaled = SCALED.exec(found);
  // Twelve digits, because 1.1 times a million is not whole in binary.
  if (scaled !== null) return String(Number((Number(plainFigure(scaled[1]!)) * FACTORS[scaled[2]!.toLowerCase()]!).toPrecision(12)));
  const plain = found.replaceAll(",", "").replace(/^0+(?=\d)/, "");
  return /^\d+\.\d+$/.test(plain) ? plain.replace(/\.?0+$/, "") : plain;
}

const UNIT_NAMES = [
  "day days", "hour hours h hr hrs", "minute minutes min mins", "second seconds s sec secs", "ms millisecond milliseconds",
  "byte bytes", "kb", "mb", "gb", "tb", "percent %", "index indexes indices", "document documents docs", "collection collections",
  "database databases", "connection connections", "user users", "shard shards", "node nodes", "alert alerts",
];
const UNITS: ReadonlyMap<string, string> = new Map(UNIT_NAMES.flatMap((names) => names.split(" ").map((name) => [name, names] as const)));

/** The unit or counted thing written right after a figure, when it is one this check knows. */
const unitAfter = (text: string, end: number): string | undefined => UNITS.get(/^\s?(%|\p{L}+)/u.exec(text.slice(end, end + 20))?.[1]?.toLowerCase() ?? "");

// In Hebrew: about (a prefix, and a word), close to; almost; above, more than; below, less than.
// A bare "over" is not one: "averaged over 7 days".
const HEDGES = [
  ["either", "about|around|roughly|approximately|approx\\.?|close to|~|(?<!\\p{L})\u05db-|(?<!\\p{L})(?:\u05d1\u05e2\u05e8\u05da|\u05e7\u05e8\u05d5\u05d1 \u05dc-?)"],
  ["up", "(?:a (?:little|bit)|just|slightly|well) over|above|more than|(?<!\\p{L})(?:\u05de\u05e2\u05dc|\u05d9\u05d5\u05ea\u05e8 \u05de-?)"],
  ["down", "nearly|almost|under|below|less than|(?<!\\p{L})(?:\u05db\u05de\u05e2\u05d8|\u05de\u05ea\u05d7\u05ea \u05dc-?|\u05e4\u05d7\u05d5\u05ea \u05de-?)"],
] as const;
type Hedge = (typeof HEDGES)[number][0];
const HEDGE_PATTERNS = HEDGES.map(([side, words]) => [side, new RegExp(`(?<![\\p{L}\\p{N}_])(?:${words})\\s?$`, "iu")] as const);

/** Which way a hedge right before a figure points: "nearly 79" is a little less, "above 90" more. */
const hedgeBefore = (text: string): Hedge | undefined => HEDGE_PATTERNS.find(([, pattern]) => pattern.test(text))?.[0];

/** How far a round figure such as 90 or 200,000 may be from the reading: its zeros may be exact. */
const ROUND_SHARE = 0.05;

/** Whether a reading rounds to a figure at the precision that figure is written with, on the side the hedge says. */
function roundsTo(written: string, hedge: Hedge, reading: number): boolean {
  const value = Number(plainFigure(written));
  if (!(value > 0) || !Number.isFinite(reading)) return false;
  if ((hedge === "up" && reading < value) || (hedge === "down" && reading > value)) return false;
  const scaled = SCALED.exec(written);
  const factor = scaled === null ? 1 : FACTORS[scaled[2]!.toLowerCase()]!;
  const digits = (scaled?.[1] ?? written).replaceAll(",", "");
  const step = factor / 10 ** (/\.(\d+)$/.exec(digits)?.[1]!.length ?? 0);
  const within = (size: number) => Math.abs(reading - value) <= (size / 2) * (1 + 1e-9);
  if (within(step)) return true;
  const zeros = digits.includes(".") ? 0 : /0*$/.exec(digits)![0].length;
  return within(step * 10 ** zeros) && Math.abs(reading - value) <= value * ROUND_SHARE;
}

const KEY_UNITS = [[/(?:ms|millis|milliseconds)$/i, "ms"], [/(?:Secs?|Seconds|_s|_secs?|_seconds)$/, "seconds"], [/hours$/i, "hours"], [/bytes$/i, "bytes"], [/(?:KB|_kb)$/, "kb"], [/(?:MB|_mb)$/, "mb"], [/(?:GB|_gb)$/, "gb"], [/(?:percent|pct)$/i, "percent"]] as const;

/** The unit a result gives in the name of the field: "medianMs". */
function unitOfKey(before: string): string | undefined {
  const key = /"([\w.-]+)"\s*:\s*$/.exec(before)?.[1] ?? "";
  return UNITS.get(KEY_UNITS.find(([pattern]) => pattern.test(key))?.[1] ?? "");
}

/** Whether a text holds a figure, not as a figure of some other unit or thing; a version counts by its first two numbers. */
function holderOf(text: string): (written: string, unit: string | undefined, hedge?: Hedge) => boolean {
  const counts = withoutTimes(text);
  // A date holds its year, though not as a number of things. A JSON list such as [1,200] reads both ways.
  const readings: { value: number; unit: string | undefined }[] = [];
  const seen = new Map<string, (string | undefined)[]>(yearsIn(text).map((year) => [year, ["year"]]));
  for (const pattern of [FIGURE, UNGROUPED_FIGURE]) {
    for (const found of counts.matchAll(pattern)) {
      const written = withScale(counts, found);
      const figure = plainFigure(written);
      const unit = unitAfter(counts, found.index + written.length);
      seen.set(figure, [...(seen.get(figure) ?? []), unit]);
      if (pattern === FIGURE) readings.push({ value: Number(figure), unit: unit ?? unitOfKey(counts.slice(Math.max(0, found.index - 80), found.index)) });
    }
  }
  return (written, unit, hedge) => {
    if (hedge !== undefined && readings.some((reading) => (reading.unit === undefined || reading.unit === unit) && roundsTo(written, hedge, reading.value))) return true;
    if (/^\d+\.\d+$/.test(written) && new RegExp(`(?<![\\d.])${written.replace(".", "\\.")}(?=\\.\\d)`).test(text)) return true;
    return (seen.get(plainFigure(written)) ?? []).some((other) => unit === undefined || other === undefined || other === unit);
  };
}

function figuresNotIn(text: string, shown: string, owner: Owner): { written: string; unit: string | undefined }[] {
  const holds = holderOf(shown);
  const { rest: bare, unshown } = checkedTimes(text, shown, owner);
  const unshownTimes = unshown.map((written) => ({ written, unit: undefined }));
  const counts = [...bare.matchAll(FIGURE)].flatMap((found) => {
    const written = withScale(bare, found);
    const end = found.index + written.length;
    if (/^[.)](?:\*\*)?(?:\s|$)/.test(bare.slice(end, end + 4)) && LIST_NUMBER.test(bare.slice(0, end))) return [];
    const unit = unitAfter(bare, end);
    return holds(written, unit, hedgeBefore(bare.slice(0, found.index))) ? [] : [{ written, unit }];
  });
  return [...unshownTimes, ...counts];
}

/** The figures a text writes in words that the shown text holds neither as a number nor in the same words. */
function spelledFiguresNotIn(text: string, shown: string): SpelledFigure[] {
  const figures = spelledFigures(text);
  if (figures.length === 0) return [];
  const holds = spelledHolderOf(shown);
  return figures.filter((figure) => !holds(figure));
}

const wordsIn = (text: string): string => (text.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? []).join(" ");

function spelledHolderOf(shown: string): (figure: SpelledFigure) => boolean {
  const holds = holderOf(shown);
  const words = ` ${wordsIn(shown)} `;
  return ({ written, readings }) => words.includes(` ${wordsIn(written)} `) || readings.some(([figure, unit]) => holds(figure, unit === undefined ? undefined : (UNITS.get(unit) ?? unit)));
}

const shownToRun = (evidence: EvidenceView): string | undefined =>
  evidence.readText === undefined ? undefined : [evidence.readText(), evidence.ownerInput, ...(evidence.earlierOwnerInputs ?? [])].join("\n");

function unreadFigures(places: readonly (readonly [where: string, text: string])[], evidence: EvidenceView): string[] {
  const shown = shownToRun(evidence);
  if (shown === undefined) return [];
  return places.flatMap(([where, text]) => {
    const figures = [...new Set([...figuresNotIn(text, shown, evidence.owner ?? resolveOwner()), ...spelledFiguresNotIn(text, shown)].map(({ written }) => written))];
    return figures.length === 0 ? [] : [`${figures.join(" and ")} in ${where}`];
  });
}

const HEADLINE_REPLACED = "the headline was replaced with a claim from this answer: a claim was removed from the answer, or the headline holds a figure no read shows";

/**
 * A finding's summary when it holds a figure no read shows, or when a claim it may rest on was removed. A reply's summary
 * is the whole answer, so it is only marked.
 */
function checkedHeadline(summary: string, claims: readonly { claim: MongoDBotClaim; relabelled: boolean }[], removed: number, evidence: EvidenceView): CheckedSummary | undefined {
  // Digits only: a word such as "half" is too loose a reading to leave a sentence out for.
  const shown = shownToRun(evidence);
  const unread = (text: string) => (shown === undefined ? [] : figuresNotIn(text, shown, evidence.owner ?? resolveOwner()).map(({ written }) => written));
  if (claims.length === 0) return undefined;
  const clean = claims.filter(({ claim, relabelled }) => !relabelled && unread(claim.text).length === 0);
  const standing = clean.find(({ claim }) => claim.label !== "INFERRED") ?? clean[0];
  const opening = standing?.claim.text ?? `Not shown by a read: ${claims[0]!.claim.text}`;
  return (removed > 0 ? claimAndAdvice : withoutUnreadFigures)(summary, opening, unread);
}

const leftOutNote = (figures: readonly string[]): string =>
  `part of the summary was left out, because no read of this run shows ${figures.length === 1 ? "this figure" : "these figures"}: ${figures.join(" and ")}`;

const unreadFigureNote = (places: readonly string[]): string[] => (places.length === 0 ? [] : [`no read of this run shows a figure here, so check it: ${places.join(", ")}`]);

/**
 * The figures of a claim that the results it cites do not show. For a helper's read that is the one line listed for it:
 * the rest is known only through the helper's prose, which is model text. A view that keeps no result text checks nothing.
 */
function figuresNotCited(claimText: string, cited: readonly EvidenceRecord[], evidence: EvidenceView): { written: string; unit: string | undefined }[] {
  const { shownText } = evidence;
  if (shownText === undefined) return [];
  return figuresNotIn(claimText, cited.map((record) => shownText(record.id)).join("\n"), evidence.owner ?? resolveOwner());
}

/** The same for its figures in words. */
function spelledFiguresNotCited(claimText: string, cited: readonly EvidenceRecord[], evidence: EvidenceView): SpelledFigure[] {
  const { shownText } = evidence;
  return shownText === undefined ? [] : spelledFiguresNotIn(claimText, cited.map((record) => shownText(record.id)).join("\n"));
}

/** Results that are MongoDBot's own notes, not a reading of anything. */
const READS_NOTHING: ReadonlySet<string> = new Set([PROPOSE_WRITE_TOOL, ...PING_RECORD_TOOLS]);

/** Different in the tool or in what was asked, and both live: MongoDBot's own records repeat what it already believed. */
function hasTwoLiveReads(cited: readonly EvidenceRecord[]): boolean {
  const reads = cited.filter((record) => isLiveReading(record) && !READS_NOTHING.has(record.tool));
  return new Set(reads.map((record) => `${record.tool} ${record.argumentsDigest ?? ""}`)).size > 1;
}

const REPEATED_SHARE = 2 / 3;

/**
 * Whether a claim says what an earlier run wrote: a copy of it, whatever the claim cites, or, for a claim that cites the
 * incident file, mostly its words, when nothing it cites shows them. A guess put in other words is not seen.
 */
function repeatsEarlierRun(claimText: string, cited: readonly EvidenceRecord[], evidence: EvidenceView): boolean {
  const { shownText, earlierRunsText } = evidence;
  const guessed = earlierRunsText?.() ?? "";
  if (shownText === undefined || guessed === "") return false;
  const shown = wordsOf(cited.map((record) => shownText(record.id)).join("\n"));
  const words = [...wordsOf(claimText)];
  const written = wordsOf(guessed);
  const repeated = words.filter((word) => written.has(word));
  if (repeated.filter((word) => !shown.has(word)).length < MIN_SHARED_WORDS) return false;
  if (` ${wordsIn(guessed)} `.includes(` ${wordsIn(claimText)} `)) return true;
  return cited.some((record) => record.tool === INCIDENT_FILE_TOOL) && repeated.length >= words.length * REPEATED_SHARE;
}

/** The "on shop.orders" between an index and its uses. */
const ON_COLLECTION = /\s+(?:on|in|of) `?[\w-]+(?:\.[\w-]+)+`?(?=\s+(?:has|shows|recorded)\b)/gi;
const COUNTED_DOCUMENTS = /^(?:the|total|documents?|docs?|rows?|records?)$/;

function conflictingTotal(claimText: string, cited: readonly EvidenceRecord[], evidence: EvidenceView): boolean {
  const shownText = evidence.shownText;
  if (!shownText || !/\d/.test(claimText)) return false;
  const { rest: text } = checkedTimes(claimText, cited.map((record) => shownText(record.id)).join("\n"), evidence.owner ?? resolveOwner());
  const fields = new Map<string, Set<number>>();
  for (const record of cited) {
    if (record.kind !== "observation") continue;
    for (const [name, value] of namedFigures(shownText(record.id))) {
      const values = fields.get(name) ?? new Set<number>();
      values.add(value);
      fields.set(name, values);
    }
  }
  if (!fields.size) return false;
  const readUnits = new Set(cited.flatMap((record) => [...shownText(record.id).matchAll(/"units"\s*:\s*"([kmgt]i?b)"/gi)].map((match) => match[1]!.toLowerCase())));
  const withoutPlace = text.replace(ON_COLLECTION, "");
  for (const match of withoutPlace.matchAll(/\b([\w-]+)\s+(?:has|shows|recorded)\s+(\d[\d,]*)\s+(?:recorded )?(?:uses|accesses|reads)\b/gi)) {
    const counts = fields.get("accesses.ops:" + match[1]!);
    if (counts?.size !== 1 || !counts.has(Number(plainFigure(match[2]!)))) return true;
  }
  const conflicts = (name: string, figure: string) => {
    const values = fields.get(name.toLowerCase());
    return values !== undefined && (values.size !== 1 || !values.has(Number(plainFigure(figure))));
  };
  // "The document count" names no field: a read of one count holds it as "count" or "total".
  const oneCount = (name: string, figure: string) =>
    COUNTED_DOCUMENTS.test(name) && !fields.has(name) && ["count", "total"].some((field) => fields.has(field)) && !["count", "total"].some((field) => conflicts(field, figure));
  for (const match of text.matchAll(/\b([\w-]+)(?:\s+(totals?|count|has|have|holds?|contains?)(?:\s+is)?(?:\s+not)?\s*[:=]?|\s*[:=])\s*(\d[\d,]*(?:\.\d+)?)/gi)) {
    const name = match[1]!.toLowerCase();
    if (conflicts(name, match[3]!)) return true;
    const named = match[2] === undefined || /^(?:totals?|count)$/i.test(match[2]);
    if (named && !fields.has(name) && !(match[2] !== undefined && oneCount(name, match[3]!))) return true;
    if (name === "never" || name === "not") return true;
    if (named || fields.has(name)) {
      const end = match.index + match[0].length;
      const unit = unitAfter(text, end);
      const clause = text.slice(0, end).split(/[.;,]\s|\b(?:and|but)\b/i).at(-1)!;
      const size = /^\s*([kmgt]i?b)\b/i.exec(text.slice(end))?.[1]?.toLowerCase();
      if (/\b(?:not|never)\b/i.test(clause) || (size !== undefined && !readUnits.has(size))) return true;
      if (size !== undefined) continue;
      if (unit && !unit.split(" ").includes(name) && unit !== UNITS.get("documents")) return true;
    }
  }
  for (const match of text.matchAll(/\b(\d[\d,]*(?:\.\d+)?)\s+([\w-]+)/gi)) {
    // A hedged figure is not the field's own, and was checked as a rounded one.
    if (hedgeBefore(text.slice(0, match.index)) === undefined && conflicts(match[2]!, match[1]!)) return true;
  }
  return false;
}

function unnamedCollection(claimText: string, cited: readonly EvidenceRecord[], evidence: EvidenceView): string | undefined {
  const { shownText, databases } = evidence;
  if (shownText === undefined || databases === undefined) return undefined;
  return collectionNotNamed(claimText, cited.map((record) => ({ asked: record.asked ?? "", shown: shownText(record.id) })), databases());
}

function sourcesOf(cited: readonly EvidenceRecord[], claimText: string): MongoDBotClaimSource[] {
  return cited.map((record) => {
    const page = record.kind === "knowledge" || record.kind === "docs" ? pageFor(record, claimText) : undefined;
    return {
      evidenceId: record.id,
      tool: record.tool,
      ...(page?.title === undefined ? {} : { title: page.title }),
      ...(page?.url === undefined ? {} : { url: page.url }),
    };
  });
}

/** The claim as it may leave the agent, or `undefined` when its evidence does not support it; `written` is its text before any cut. */
function supported(
  claim: MongoDBotClaim,
  kind: "finding" | "reply",
  evidence: EvidenceView,
  written: unknown,
): MongoDBotClaim | undefined {
  const records = claim.evidenceIds.map((id) => evidence.find(id));
  if (records.some((record) => record === undefined)) return undefined;
  const cited = records as EvidenceRecord[];
  const { basis: _modelBasis, ...bare } = claim;
  if (claim.label === "OPERATOR-PROVIDED") {
    return kind === "reply" && isOwnersWords(typeof written === "string" ? written : claim.text, evidence) ? bare : undefined;
  }
  if (cited.length === 0) return undefined;
  const quote = claim.label === "DOCUMENTED" ? quoteIn(claim.text, cited) : undefined;
  const sourced = { ...bare, ...(quote === undefined ? {} : { text: quote }), sources: sourcesOf(cited, quote ?? claim.text) };
  if (claim.label === "DOCUMENTED" && !cited.some(isDocsRecord)) return undefined;
  if (claim.label === "DOCUMENTED" && quote === undefined) return { ...sourced, label: "INFERRED" };
  if (claim.label !== "INFERRED" && figuresNotCited(quote ?? claim.text, cited, evidence).length + spelledFiguresNotCited(quote ?? claim.text, cited, evidence).length > 0) return { ...sourced, label: "INFERRED" };
  // A docs page is named by its URL in `sources`; `basis` stays the knowledge base's alone, the one value the Functions' schema accepts.
  return claim.label === "DOCUMENTED" && cited.some((record) => record.kind === "knowledge") ? { ...sourced, basis: KNOWLEDGE_BASE_BASIS } : sourced;
}

/**
 * A chat run's answer as a reply, whatever the model labelled it: the
 * reconciler accepts only a reply for a chat work item, and a model can label a
 * chat health check a finding, which would leave the owner with no answer. Claims are then checked as a reply's. Watch runs carry no marker
 * (chatRun.ts), so their label stays the model's.
 */
function withRunKind(
  candidate: Record<string, unknown>,
  runResultKind: "reply" | undefined,
): Record<string, unknown> {
  if (runResultKind === undefined) return candidate;
  if (candidate["kind"] !== "finding" && candidate["kind"] !== "reply") return candidate;
  return { ...candidate, kind: runResultKind };
}

/**
 * The candidate without any `sources` or `basis` its claims carry: the
 * validator sets both from the evidence ledger, so a value the model wrote is
 * dropped before the schema sees it rather than trusted or allowed to fail the
 * whole answer, as an invented basis such as "docs" would. A claim that leaves
 * `evidenceIds` out cites nothing: the prompt says an OPERATOR-PROVIDED claim
 * needs none, and one such claim otherwise failed a whole answer. `supported`
 * still removes every other claim that cites nothing.
 */
function withoutModelProvenance(candidate: Record<string, unknown>): Record<string, unknown> {
  const { claims } = candidate;
  if (!Array.isArray(claims)) return candidate;
  return {
    ...candidate,
    claims: claims.map((claim: unknown) => {
      if (typeof claim !== "object" || claim === null || Array.isArray(claim)) return claim;
      const { sources: _modelSources, basis: _modelBasis, ...rest } = claim as Record<string, unknown>;
      return { evidenceIds: [], ...rest };
    }),
  };
}

const ZERO_WIDTH = /[\u200b-\u200d\u2060\ufeff]/g;
const OPEN = "[\\[(\u3010\uff08]";
const CLOSE = "[\\])\u3011\uff09]";

/**
 * Free text is the model's own words, but it may not look like evidence: a
 * token in an evidence-id shape (`E` and 12 hex, or `E` and digits in brackets,
 * round brackets or lenticular brackets, any case, with zero-width characters
 * ignored) stays only when it is the id of a citable result in this run.
 * Other bracketed words, such as [ERROR], stay.
 */
function stripCitationMarkers(text: string, evidence: EvidenceView): string {
  const plain = text.replace(ZERO_WIDTH, "");
  const recorded = (id: string) => evidence.find(`E${id.slice(1).toLowerCase()}`) !== undefined;
  const stripped = plain
    .replace(
      new RegExp(`${OPEN}\\s*(E(?:\\d+|[0-9a-f]{12}))\\s*${CLOSE}`, "gi"),
      (marker, id: string) => (recorded(id) ? marker : ""),
    )
    .replace(/\bE[0-9a-f]{12}\b/gi, (id) => (recorded(id) ? id : ""));
  if (stripped === plain) return text;
  return stripped
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+([.,;:!?])/g, "$1")
    .replace(/([,;:])(?:\s*[,;:])+/g, "$1")
    .replace(/[,;:]\s*([.!?])/g, "$1")
    .replace(/^[\s,;:]+/, "")
    .trim();
}

/**
 * The model's final text as a result that is safe to send: an invalid answer,
 * a claim without observed evidence and a citation marker in free text never
 * leave the agent. The summary starts with what the preference tools answered
 * that they saved or removed, delivered or withheld, so the owner learns it on
 * the tools' word and not the model's.
 */
export function validateResult(
  text: string,
  evidence: EvidenceView,
  owner?: Owner,
): MongoDBotResult {
  const result = checkedResult(text, owner === undefined ? evidence : { ...evidence, owner });
  // A claim in the owner's words is matched against their message when it is shown, so it stays as written.
  const claims = result.claims.map((claim) => (claim.label === "OPERATOR-PROVIDED" ? claim : { ...claim, text: readerLinks(claim.text) }));
  const handoff = result.handoff === undefined ? {} : { handoff: readerLinks(result.handoff) };
  const linked = { ...result, ...handoff, summary: readerLinks(result.summary), claims, coverageGaps: result.coverageGaps.map(readerLinks) };
  return withPreferenceChanges(linked, evidence);
}

/**
 * The result with a first line for each preference this turn saved or removed,
 * the text unaltered. Saved lines come first and an over-long statement is cut
 * at its end, so what was saved, one message of at most 500 characters, stays
 * whole.
 */
function withPreferenceChanges(result: MongoDBotResult, evidence: EvidenceView): MongoDBotResult {
  const changes = evidence.preferenceChanges ?? [];
  const saved = changes.some(({ change }) => change === "saved");
  const refusedSave = saved ? [] : (evidence.notSaved ?? []);
  const removed = changes.some(({ change }) => change === "removed");
  const refused = removed ? [] : (evidence.notRemoved ?? []);
  const similar = changes.flatMap((change) => (change.change === "similar" ? [change] : []));
  const lines = [
    ...(evidence.saveFormMissing === true ? [`Nothing was saved as a preference. To save one, start the message with ${PREFERENCE_FORM}.\n`] : []),
    ...refusedSave.map((why) => `Nothing was saved: ${why}\n`),
    ...refused.map((why) => `Nothing was removed: ${why}\n`),
    // The command can reach a run whose model never calls the removal.
    ...(!removed && refused.length === 0 && namesRemoval(evidence.ownerInput ?? "") ? [`Nothing was removed. To remove a saved preference, send ${FORGET_FORM}, alone in the message.\n`] : []),
    ...changes.flatMap((change) => (change.change === "saved" ? [`Saved preference: "${change.text}"\n`] : [])),
    ...changes.flatMap((change) => (change.change === "removed" ? [`Removed #${change.number}: ${change.text}\n`] : [])),
    ...similar.map((change) => `Still saved on the same subject, #${change.number}: ${change.text}\n`),
    ...(similar.length > 0 ? [`To replace one, send the new preference again ending with ${REPLACE_ENDING}, N being its number.\n`] : []),
    ...(evidence.preferencesLeftOut !== undefined && evidence.preferencesLeftOut > 0
      ? [`${evidence.preferencesLeftOut} older saved preference${evidence.preferencesLeftOut === 1 ? "" : "s"} ${evidence.preferencesLeftOut === 1 ? "was" : "were"} left out of the list.\n`]
      : []),
    ...(evidence.pingRecordNotUpdated === true ? ["The ping history was not updated.\n"] : []),
  ];
  if (lines.length === 0) return result;
  const stated = [...new Set(lines)].join("");
  // When saving failed the model's prose is dropped, in any language it may say "saved": the cited claims stay.
  if (refusedSave.length > 0) {
    const authoritative = stated.trimEnd();
    return { ...result, summary: authoritative.length <= RESULT_LIMITS.summary ? authoritative : `${authoritative.slice(0, RESULT_LIMITS.summary - 1)}…` };
  }
  const room = RESULT_LIMITS.summary - stated.length;
  if (room > 1) return { ...result, summary: stated + boundText(result.summary, room) };
  return { ...result, summary: stated.length <= RESULT_LIMITS.summary ? stated : `${stated.slice(0, RESULT_LIMITS.summary - 1)}…` };
}

function checkedResult(
  text: string,
  evidence: EvidenceView,
): MongoDBotResult {
  const refused = text.trim().startsWith(GUARDRAIL_REFUSAL_MESSAGE);
  const parsedText = parseObject(text) ?? (refused ? undefined : enclosedAnswer(text, evidence));
  const bounded =
    parsedText === undefined
      ? undefined
      : withBoundedIds(withRunKind(withoutModelProvenance(withinLimits(parsedText)), evidence.runResultKind), evidence);
  if (bounded === undefined) {
    if (refused) {
      // The model sometimes writes the standard out-of-scope refusal as prose; only the fixed
      // wording is kept, never the text the model added after it.
      return { kind: "reply", workId: UNKNOWN_WORK_ID, summary: GUARDRAIL_REFUSAL_MESSAGE, claims: [], coverageGaps: [] };
    }
    return unavailableResult(
      UNKNOWN_WORK_ID,
      "The answer did not follow the result contract.",
      ["the final answer was not a JSON object"],
    );
  }
  const { candidate, cut } = bounded;
  const parsed = resultSchema.safeParse(candidate);
  if (!parsed.success) {
    return unavailableResult(
      workIdOf(candidate),
      "The answer did not follow the result contract.",
      ["the final answer did not match the result schema"],
    );
  }
  const parsedResult = parsed.data;
  const summary = stripCitationMarkers(parsedResult.summary, evidence);
  if (summary === "") {
    return unavailableResult(
      parsedResult.workId,
      "The answer did not follow the result contract.",
      ["the summary carried only citation markers"],
    );
  }
  const handoff =
    parsedResult.handoff === undefined
      ? ""
      : stripCitationMarkers(parsedResult.handoff, evidence);
  const { handoff: _handoff, ...rest } = parsedResult;
  const result = {
    ...rest,
    summary,
    ...(handoff === "" ? {} : { handoff }),
    coverageGaps: parsedResult.coverageGaps
      .map((gap) => stripCitationMarkers(gap, evidence))
      .filter((gap) => gap !== ""),
  } as MongoDBotResult;
  const prose: [string, string][] = [["the summary", result.summary], ["the suggestion", result.handoff ?? ""]];
  if (result.kind === "unavailable") {
    const note = unreadFigureNote(unreadFigures(prose, evidence));
    return note.length === 0 ? result : { ...result, coverageGaps: boundGaps([...note, ...result.coverageGaps]) };
  }

  const kind = result.kind;
  const kept = result.claims.flatMap((claim, index) => {
    const written = (parsedText?.["claims"] as { text?: unknown }[] | undefined)?.[index]?.text;
    let passed = supported(claim, kind, evidence, written);
    if (passed === undefined) return [];
    const cited = claim.evidenceIds.flatMap((id) => evidence.find(id) ?? []);
    const mismatch = passed.label === "MEASURED" && conflictingTotal(claim.text, cited, evidence);
    if (mismatch) passed = { ...passed, label: "INFERRED" };
    const oneReadCause = passed.label === "MEASURED" && namesCause(claim.text) && !hasTwoLiveReads(cited);
    if (oneReadCause) passed = { ...passed, label: "INFERRED" };
    const repeated = passed.label === "MEASURED" && repeatsEarlierRun(claim.text, cited, evidence);
    if (repeated) passed = { ...passed, label: "INFERRED" };
    const unnamed = passed.label === "MEASURED" ? unnamedCollection(claim.text, cited, evidence) : undefined;
    if (unnamed !== undefined) passed = { ...passed, label: "INFERRED" };
    const citesHelper = cited.some((record) => record.shown !== undefined);
    const relabelled = passed.label !== claim.label;
    const report = evidence.helperReport ?? "";
    const inReport = holderOf(report);
    const unquoted = relabelled && claim.label === "DOCUMENTED" && quoteIn(claim.text, cited) === undefined;
    const reported =
      relabelled && !unquoted && !oneReadCause && unnamed === undefined && !citesHelper && report !== "" &&
      (figuresNotCited(claim.text, cited, evidence).some(({ written: figure, unit }) => inReport(figure, unit)) || spelledFiguresNotCited(claim.text, cited, evidence).some(spelledHolderOf(report)));
    return [{ claim: passed, mismatch, oneReadCause, repeated, unnamed, cut: cut.has(index), relabelledFrom: relabelled ? claim.label : undefined, citesHelper, reported, unquoted }];
  });
  const claims = kept.map((entry) => entry.claim);
  const removed = result.claims.length - claims.length;
  // The fact sheet starts every run, so on its own it would let a watch run whose reads all failed still report a finding.
  const cited = claims.flatMap((claim) => claim.evidenceIds.map((id) => evidence.find(id)));
  const ownRecords = cited.filter((record) => record !== undefined && OWN_RECORDS.has(record.tool));
  if (kind === "finding" && ownRecords.length > 0 && !cited.some(isLiveReading)) {
    const what = ownRecords.every((record) => record!.tool === DEPLOYMENT_FACTS_TOOL) ? "only the deployment fact sheet was cited" : "only MongoDBot's own earlier records were cited";
    return unavailableResult(result.workId, "No live reading from this run supports the finding.", boundGaps([what, ...result.coverageGaps]));
  }
  const shortened = kept.flatMap((entry, index) => (entry.cut ? [index + 1] : []));
  const numbersOf = (wanted: (entry: (typeof kept)[number]) => boolean) => kept.flatMap((entry, index) => (wanted(entry) ? [index + 1] : []));
  const unquoted = numbersOf((entry) => entry.unquoted);
  const mismatches = numbersOf((entry) => entry.mismatch);
  const oneReadCauses = numbersOf((entry) => entry.oneReadCause);
  const repeated = numbersOf((entry) => entry.repeated);
  const helperLines = numbersOf((entry) => !entry.mismatch && !entry.oneReadCause && entry.unnamed === undefined && entry.relabelledFrom !== undefined && entry.citesHelper && !entry.unquoted);
  const reported = numbersOf((entry) => entry.reported);
  const workedOut = ["MEASURED", "DOCUMENTED"].flatMap((label) => {
    const numbers = numbersOf((entry) => entry.relabelledFrom === label && !entry.mismatch && !entry.oneReadCause && !entry.repeated && entry.unnamed === undefined && !entry.citesHelper && !entry.reported && !entry.unquoted);
    return numbers.length === 0 ? [] : [workedOutFigureNote(numbers, label)];
  });
  const headline =
    kind === "finding" ? checkedHeadline(result.summary, kept.map((entry) => ({ claim: entry.claim, relabelled: entry.relabelledFrom !== undefined })), removed, evidence) : undefined;
  const marked: [string, string][] = [
    ...(headline === undefined ? prose : [["the summary", headline.own] as [string, string], ...prose.slice(1)]),
    ...claims.flatMap((claim, index): [string, string][] => (claim.label === "INFERRED" && kept[index]!.relabelledFrom === undefined ? [[`claim ${index + 1}`, claim.text]] : [])),
  ];
  const notes = [
    ...(removed === 0 ? [] : [`${removed} claim${removed === 1 ? "" : "s"} removed: not supported by the evidence this run recorded`]),
    ...(shortened.length === 0 ? [] : [cutNote(shortened)]),
    ...(unquoted.length === 0 ? [] : [unquotedNote(unquoted)]),
    ...(mismatches.length === 0 ? [] : [claimsNamed(mismatches) + " marked INFERRED because the cited fields do not confirm the stated totals"]),
    ...(oneReadCauses.length === 0 ? [] : [oneReadCauseNote(oneReadCauses)]),
    ...(repeated.length === 0 ? [] : [repeatedNote(repeated)]),
    ...kept.flatMap(({ unnamed }, index) => (unnamed === undefined ? [] : [`claim ${index + 1} is INFERRED, not MEASURED: no read it cites names ${unnamed}`])),
    ...(helperLines.length === 0 ? [] : [unshownFigureNote(helperLines)]),
    ...(reported.length === 0 ? [] : [reportedFigureNote(reported)]),
    ...workedOut,
    ...(headline?.opensWithClaim ? [HEADLINE_REPLACED] : []),
    ...(headline === undefined || headline.leftOut.length === 0 ? [] : [leftOutNote(headline.leftOut)]),
    ...unreadFigureNote(unreadFigures(marked, evidence)),
  ];
  if (notes.length === 0) return { ...result, claims };

  const coverageGaps = boundGaps([...notes, ...result.coverageGaps]);
  if (claims.length === 0 && removed > 0) {
    const unsupported = "No claim in the answer was supported by evidence from this run.";
    // The chat page leads an unavailable result with "could not answer", which reads as a failed save or removal.
    if (kind === "reply" && (evidence.preferenceChanges ?? []).length > 0) {
      return { kind, workId: result.workId, summary: unsupported, claims, coverageGaps };
    }
    return unavailableResult(result.workId, unsupported, coverageGaps);
  }
  return { ...result, ...(headline === undefined ? {} : { summary: boundText(headline.summary, RESULT_LIMITS.summary) }), claims, coverageGaps };
}

/**
 * The prefix with which `modelRefusalMiddleware` marks a subagent's refusal,
 * so the main agent's boundary can tell it apart from an ordinary tool result.
 * Only this module writes it.
 */
export const MODEL_REFUSAL_MARKER = "[model-refusal]";

/**
 * The refusal a model's answer carries: Claude reports one as
 * `stop_reason: "refusal"`, which @langchain/anthropic 1.6.9 puts into
 * `response_metadata` of a complete answer
 * and from which @langchain/core 1.5.0 derives a `refusal` block inside
 * `contentBlocks` (messages/block_translators/anthropic.js:337-364). The raw
 * refusal block and `additional_kwargs.refusal` stay covered (core
 * compat.js:114). Returns the refusal's text, `""` for a refusal that carries
 * none, and `undefined` when the answer is not a refusal. Detection reads
 * both `stop_reason` and `finish_reason` from `response_metadata` because a
 * streamed answer carries only `finish_reason` there: anthropic's message_delta
 * merge puts its `stop_reason` in `additional_kwargs` alone
 * (utils/message_outputs.js:28-46), so both keys are read, in either answer
 * shape, without depending on the block translator running.
 */
function refusalOf(message: AIMessage): string | undefined {
  const { content, additional_kwargs, response_metadata } = message;
  const block = Array.isArray(content)
    ? content.find((part) => (part as { type?: string } | null)?.type === "refusal")
    : undefined;
  if (block !== undefined) {
    const text = (block as { refusal?: unknown }).refusal;
    return typeof text === "string" ? text : "";
  }
  const kwarg = additional_kwargs?.["refusal"];
  if (typeof kwarg === "string") return kwarg;
  const metadata = (response_metadata ?? {}) as Record<string, unknown>;
  if (metadata["stop_reason"] === "refusal" || metadata["finish_reason"] === "refusal") {
    return textOf(message.content);
  }
  // Read `contentBlocks` the way @langchain/anthropic 1.6.9's own findRefusal
  // does (utils/refusal.js:8-10): the getter runs the block translator, and a
  // translator error means no derived refusal, not a crash of the result
  // boundary.
  let blocks: { type?: string }[] | undefined;
  try {
    blocks = (message as { contentBlocks?: { type?: string }[] }).contentBlocks;
  } catch {
    blocks = undefined;
  }
  if ((blocks ?? []).some((entry) => entry?.type === "refusal")) {
    return textOf(message.content);
  }
  return undefined;
}

/**
 * The ModelRefusalError in `error`, itself or at the end of its `cause` chain:
 * langchain's AgentNode hands a middleware the errors of the layers it called
 * wrapped in a MiddlewareError that keeps the original as `cause`
 * (langchain 1.6.1 agents/errors.js:80, AgentNode.js:318).
 */
function refusalErrorOf(error: unknown): ModelRefusalError | undefined {
  return causesOf(error).find((link) => ModelRefusalError.isInstance(link)) as ModelRefusalError | undefined;
}

function causesOf(error: unknown): unknown[] {
  const chain: unknown[] = [];
  for (let current = error; current !== null && current !== undefined && chain.length < 8; current = (current as { cause?: unknown }).cause) {
    chain.push(current);
  }
  return chain;
}

/** A refusal's text from a thrown ModelRefusalError: its raw message's block when there is one, else the error's own text. */
function refusalDetailOf(error: ModelRefusalError): string {
  const raw = error.rawMessage;
  if (AIMessage.isInstance(raw)) {
    const text = refusalOf(raw);
    if (text !== undefined && text !== "") return text;
  }
  return error.message;
}

/**
 * The failure result a refusal ends the run with. The summary is fixed
 * wording that names the refusal and carries none of the model's or the
 * helper's text, so a refusal that echoes a secret, a connection string, a
 * URL or a marker can never leak any of it into the result. Nothing
 * success-shaped leaves the agent.
 */
function refusalResult(who: "model" | "subagent"): MongoDBotResult {
  const wording =
    who === "model"
      ? {
          summary: "The model declined to answer this request.",
          coverageGap: "the model declined to answer this request",
        }
      : {
          summary: "The model declined part of this request.",
          coverageGap: "a helper subagent declined part of this request",
        };
  return unavailableResult(UNKNOWN_WORK_ID, wording.summary, [wording.coverageGap]);
}

// Matched by name, so the SDK stays the caller's dependency: runner-shared 0.11.17 (dist/secure_wrapper.js) throws these
// when the platform failed, ended or cancelled the execution or denied the call, and AbortError or CancelledError on a
// cancel (sdk-langgraph 0.11.17 dist/agent.js isCancellationError).
const PASSED_ON = new Set(["ToolPlatformError", "TerminalExecutionError", "PolicyDeniedException", "AbortError", "CancelledError", "ModelAbortError"]);

// The code runner-shared 0.11.17 (dist/server/chunk_types.js) gives a model credential the provider rejected. Its
// LLMInvocationError says nothing else about whether a failure will be tried again.
const CREDENTIAL_REJECTED = "llm_credential_rejected";

function mustPassOn(link: unknown): boolean {
  if (isGraphBubbleUp(link) || ContextOverflowError.isInstance(link)) return true;
  const { name, message, status } = link as { name?: unknown; message?: unknown; status?: unknown };
  // @langchain/core 1.5.2 utils/async_caller.js marks a cancel and a 409 as not to be retried; the Anthropic client
  // retries a 409 (@anthropic-ai/sdk 1.16.0 client.js shouldRetry).
  return PASSED_ON.has(String(name)) || /^(Cancel|AbortError)/.test(String(message)) || status === 409;
}

function saysFinal(link: unknown): boolean {
  if (ModelRefusalError.isInstance(link) || getRetryable(link) === false) return true;
  const { name, error_code: code } = link as { name?: unknown; error_code?: unknown };
  return name === "LLMInvocationError" && code === CREDENTIAL_REJECTED;
}

/** Whether nothing will try this failure again. What nothing classifies is not final. */
function isFinalFailure(error: unknown, signal: AbortSignal | undefined): boolean {
  const chain = causesOf(error);
  return signal?.aborted !== true && !chain.some(mustPassOn) && chain.some(saysFinal);
}

/**
 * What a failed run answers. A final failure of a turn that changed a
 * preference becomes a failure result that says so, in fixed wording that
 * quotes nothing of the error. Everything else is thrown on as it came, so the
 * platform and the model client can still cancel, pause or retry.
 */
export function failedRunAnswer(error: unknown, messages: readonly BaseMessage[], signal?: AbortSignal): AIMessage {
  const evidence = evidenceFromMessages(messages);
  if ((evidence.preferenceChanges ?? []).length === 0 || !isFinalFailure(error, signal)) throw error;
  console.warn(`the run failed after a preference changed: ${error instanceof Error ? error.name : "not an Error"}`);
  const result = unavailableResult(UNKNOWN_WORK_ID, "This run failed before it could finish.", ["the run failed before it could finish"]);
  return refusalAIMessage(withPreferenceChanges(result, evidence));
}

/** The failure result as the model turn that ends the run, keeping what identifies the refused turn. */
function refusalAIMessage(result: MongoDBotResult, message?: AIMessage): AIMessage {
  return new AIMessage({
    ...(message?.id === undefined ? {} : { id: message.id }),
    ...(message?.name === undefined ? {} : { name: message.name }),
    ...(message?.usage_metadata === undefined ? {} : { usage_metadata: message.usage_metadata }),
    content: JSON.stringify({ ...result, workId: UNKNOWN_WORK_ID }),
  });
}

/**
 * The refusal a helper subagent left in the current turn's `task` results:
 * a result that carries the marker `modelRefusalMiddleware` writes as the
 * first line of its body inside the evidence ledger's untrusted envelope.
 * A subagent's refusal reaches the parent only as its `task` tool result:
 * deepagents 1.16.2 returnCommandWithStateUpdate returns the text of the
 * subagent's last AIMessage that carries one, walking back over empty
 * answers, and "Task completed" appears only when none of them does
 * (dist/langsmith-BsXCKa99.js:4482-4506). The ledger wraps that text in its
 * untrusted envelope, so the marker sits on the first line of the body.
 * Only results after the latest HumanMessage count, through
 * `afterLastHumanMessage`, which shares `lastHumanMessageIndex` with
 * `evidenceFromMessages`: a marker
 * from an earlier turn is not current evidence, and one refusal must not end
 * every later turn of the chat. Only a `task` result inside
 * the envelope counts, and only with the marker at the start of the body's
 * first line: a marker elsewhere in a tool result is data, not a refusal
 * report. It fails closed, ending the run as a failure rather than as a
 * success.
 */
function refusalMarkedIn(messages: readonly BaseMessage[] | undefined): boolean {
  if (!Array.isArray(messages)) return false;
  for (const message of afterLastHumanMessage(messages)) {
    if (!ToolMessage.isInstance(message) || message.name !== "task") continue;
    const body = untrustedBodyOf(textOf(message.content));
    if (body === undefined) continue;
    if ((body.split("\n")[0] ?? "").trimStart().startsWith(MODEL_REFUSAL_MARKER)) {
      return true;
    }
  }
  return false;
}

/**
 * Replaces the main agent's final answer (a model turn with no tool calls)
 * with the validated result as JSON text, its work id set to "unknown". It validates against the main
 * agent's own messages: a helper subagent's results are not in them, so the
 * parent cannot cite what it never saw. Put it on the main agent only: a
 * helper's answer is a report for its parent, not a result. Place it before
 * `redactSecretsMiddleware`, so it validates the redacted answer.
 *
 * A refusal ends the run as the contract's failure result instead
 * : a ModelRefusalError the model call threw (anthropic 1.6.6
 * output_parsers.js:49, 53-54; nothing in the installed stack throws it for
 * this agent's calls, so the branch is defensive), Claude's
 * `stop_reason`/`finish_reason` "refusal" in the answer's `response_metadata`
 * (anthropic utils/message_outputs.js:162-178, finish_reason.js:7), a refusal
 * block in the answer or its `contentBlocks` (core compat.js:114 and
 * messages/block_translators/anthropic.js:337-364), or a helper subagent's
 * marked refusal in the current turn's `task` results, which the model is
 * not called to summarize.
 */
/**
 * The model's view of its earlier answers: each stored result keeps the `sources` the validator added, and the model
 * copies that shape into new answers, sometimes as malformed JSON. Only the copy
 * sent to the model loses them; the stored history is not changed.
 */
function withoutStoredSources(messages: BaseMessage[]): BaseMessage[] {
  return messages.map((message) => {
    if (!AIMessage.isInstance(message) || typeof message.content !== "string" || !message.content.includes('"sources"')) return message;
    const parsed = parseObject(message.content);
    if (parsed === undefined || !Array.isArray(parsed["claims"])) return message;
    const claims = (parsed["claims"] as unknown[]).map((claim) => {
      if (claim === null || typeof claim !== "object") return claim;
      const { sources: _sources, ...rest } = claim as Record<string, unknown>;
      return rest;
    });
    return new AIMessage({
      id: message.id,
      name: message.name,
      content: JSON.stringify({ ...parsed, claims }),
      tool_calls: message.tool_calls,
      invalid_tool_calls: message.invalid_tool_calls,
      usage_metadata: message.usage_metadata,
      additional_kwargs: message.additional_kwargs,
      response_metadata: message.response_metadata,
    });
  });
}

/** Core's input refusal, answering with a result the reconciler can deliver instead of bare prose. */
export function inputRefusalMiddleware(mode: InputRefusalOptions["mode"]): AgentMiddleware {
  const core = createInputRefusalMiddleware(mode === undefined ? {} : { mode });
  const refuse = (core.beforeAgent as { hook: (state: unknown, runtime: unknown) => unknown }).hook;
  return createMiddleware({
    name: "inputRefusal",
    beforeAgent: {
      canJumpTo: ["end"],
      hook: (state, runtime) => {
        if (refuse(state, runtime) === undefined) return undefined;
        const result = unavailableResult(UNKNOWN_WORK_ID, INPUT_GUARD_TOO_LONG, ["the message was too long to screen, so it was not read"]);
        return { messages: [refusalAIMessage(result)], jumpTo: "end" as const };
      },
    },
  });
}

/** The result of a run that was ended at its limit while still asking for tools. */
export function runLimitAnswer(limit: string): AIMessage {
  return refusalAIMessage(unavailableResult(UNKNOWN_WORK_ID, "This run reached its limit before it could finish. A narrower request is more likely to fit within it.", [`the run reached its limit of ${limit}`]));
}

export function boundedResultMiddleware(owner?: Owner, standingGaps: readonly string[] = []): AgentMiddleware {
  return createMiddleware({
    name: "boundedResult",
    wrapModelCall: async (request, handler) => {
      const messages = request.state?.messages ?? request.messages;
      const refused = (who: "model" | "subagent", turn?: AIMessage) =>
        refusalAIMessage(withPreferenceChanges(refusalResult(who), evidenceFromMessages(messages)), turn);
      if (refusalMarkedIn(messages)) {
        return refused("subagent");
      }
      let message: Awaited<ReturnType<typeof handler>>;
      try {
        message = await handler(Array.isArray(request.messages) ? { ...request, messages: withoutStoredSources(request.messages) } : request);
      } catch (error) {
        return refusalErrorOf(error) === undefined ? failedRunAnswer(error, messages, request.runtime?.signal) : refused("model");
      }
      if (!AIMessage.isInstance(message)) {
        return message;
      }
      if (refusalOf(message) !== undefined) {
        return refused("model", message);
      }
      if ((message.tool_calls?.length ?? 0) > 0) {
        return message;
      }
      const checked = validateResult(textOf(message.content), evidenceFromMessages(messages), owner);
      const { skillsUsed: _modelSkills, ...bare } = checked;
      const read = skillsReadInRun(messages).slice(0, RESULT_LIMITS.skillsUsed);
      const result = {
        ...bare,
        ...(read.length === 0 ? {} : { skillsUsed: read }),
        ...(standingGaps.length === 0 ? {} : { coverageGaps: boundGaps([...standingGaps, ...checked.coverageGaps]) }),
      };
      return new AIMessage({
        id: message.id,
        name: message.name,
        content: JSON.stringify({ ...result, workId: UNKNOWN_WORK_ID }),
        tool_calls: message.tool_calls,
        invalid_tool_calls: message.invalid_tool_calls,
        usage_metadata: message.usage_metadata,
        additional_kwargs: message.additional_kwargs,
        response_metadata: message.response_metadata,
      });
    },
  });
}

/**
 * The refusal handling of a helper subagent: the subagent shapes no result,
 * so its refusal becomes its report to the parent, the marker text the main
 * agent's `boundedResultMiddleware` recognises as the first line of the
 * `task` result's body. Without it the parent's boundary cannot see the
 * refusal: a thrown ModelRefusalError is recovered as an ordinary `task`
 * tool error, and an unmarked refusal answer reaches the parent as the
 * subagent's report text (deepagents 1.16.2 returnCommandWithStateUpdate
 * returns the text of the last AIMessage that carries one, walking back over
 * empty answers, and "Task completed" only when none does;
 * dist/langsmith-BsXCKa99.js:4482-4506). A refusal ends the
 * subagent's run; the parent ends the whole run as a failure whose summary
 * is fixed wording that quotes none of the report.
 */
export function modelRefusalMiddleware(): AgentMiddleware {
  const marked = (detail: string): AIMessage => {
    const text = detail.trim();
    return new AIMessage({
      content: text === "" ? MODEL_REFUSAL_MARKER : `${MODEL_REFUSAL_MARKER} ${text}`,
    });
  };
  return createMiddleware({
    name: "modelRefusal",
    wrapModelCall: async (request, handler) => {
      let message: Awaited<ReturnType<typeof handler>>;
      try {
        message = await handler(request);
      } catch (error) {
        const refusal = refusalErrorOf(error);
        if (refusal === undefined) throw error;
        return marked(refusalDetailOf(refusal));
      }
      if (!AIMessage.isInstance(message)) {
        return message;
      }
      const refusal = refusalOf(message);
      if (refusal === undefined) return message;
      return new AIMessage({
        id: message.id,
        name: message.name,
        usage_metadata: message.usage_metadata,
        content: marked(refusal).content,
      });
    },
  });
}
