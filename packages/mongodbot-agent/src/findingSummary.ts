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

// What of a finding's summary may stay when it holds a figure no read shows, or when a claim was removed.

// The number of a list item, which opens a line or follows a sentence or a colon.
export const LIST_NUMBER = /(?:^|\n|[.!?:;][ \t])[ \t]*(?:\*\*)?\d{1,3}$/;
const ABBREVIATION = /(?<![\p{L}\p{N}])(?:e\.g|i\.e|vs|approx)$/iu;

const HALF_OF_DAY = /\d ?[ap]\.m$/i;
/** After "2:10 a.m." only a small letter or a zone goes on with the sentence. */
const SAME_SENTENCE = /^\s+(?:\p{Ll}|(?:\p{Lu}[\p{L}.'-]+ ){1,3}[Tt]ime\b|[A-Z]{3,5}\b)/u;

/** Where each sentence of a text ends; the full stop of a list number or an abbreviation ends none. */
export function sentenceEnds(text: string): number[] {
  return [...text.matchAll(/[.!?](?=\s)/g)].flatMap((match) => {
    const before = text.slice(0, match.index);
    const goesOn = LIST_NUMBER.test(before) || ABBREVIATION.test(before) || (HALF_OF_DAY.test(before) && SAME_SENTENCE.test(text.slice(match.index + 1)));
    return match[0] === "." && goesOn ? [] : [match.index + 1];
  });
}

function sentencesOf(line: string): string[] {
  const ends = [0, ...sentenceEnds(line), line.length];
  return ends.slice(1).map((end, index) => line.slice(ends[index], end)).filter((sentence) => sentence.trim() !== "");
}

const LIST_ITEM = /^\s*(?:[-*\u2022]|(?:\*\*)?\d+[.)](?:\*\*)?)\s+/;
const MARKUP = "[\\s*_#]*";
const label = (names: string) => new RegExp(`^${MARKUP}(?:${names})${MARKUP}[:\uff1a]${MARKUP}`, "iu");

// In Hebrew: to do now, what to do (now), the next step, the next steps, recommended, recommendation, undo.
const STEP_NAMES =
  "(?:what )?to do(?: now| next| first)?|do (?:now|next|first)|what to do(?: now| next)?|next(?: steps?)?|(?:the )?(?:fix|undo|recommended(?: steps?| actions?)?|recommendations?)" +
    "|(?:\u05de\u05d4 )?\u05dc\u05e2\u05e9\u05d5\u05ea(?: \u05e2\u05db\u05e9\u05d9\u05d5)?|\u05d4\u05e6\u05e2\u05d3 \u05d4\u05d1\u05d0|\u05d4\u05e6\u05e2\u05d3\u05d9\u05dd \u05d4\u05d1\u05d0\u05d9\u05dd|\u05de\u05d5\u05de\u05dc\u05e5|\u05d4\u05de\u05dc\u05e6\u05d4|\u05d1\u05d9\u05d8\u05d5\u05dc";
const STEP = label(STEP_NAMES);
/** A whole line that is only a label. "Plan: a full scan" is a reading, so these words need the line to themselves. In Hebrew: (the) steps, plan. */
const STEP_HEADING = new RegExp(`^${MARKUP}(?:${STEP_NAMES}|(?:the )?(?:steps|plan)|(?:then )?do this|\u05d4?\u05e6\u05e2\u05d3\u05d9\u05dd|\u05ea\u05d5?\u05db\u05e0\u05d9\u05ea)${MARKUP}[:\uff1a]?${MARKUP}$`, "iu");
const TO_FIX = new RegExp(`^${MARKUP}to (?:fix|solve|stop|undo) (?:it|this|that)\\b,?`, "iu");
// In Hebrew: if you wait, risk.
const AFTERWARDS = new RegExp(`^${MARKUP}(?:if you wait\\b|(?:the )?risks?${MARKUP}:|\u05d0\u05dd \u05ea\u05d7\u05db\u05d4|\u05e1\u05d9\u05db\u05d5\u05df${MARKUP}:)${MARKUP}:?`, "iu");
/** The risk of the step before it, or how to undo that step. */
const OF_THE_STEP = label("undo|(?:the )?risks?|\u05d1\u05d9\u05d8\u05d5\u05dc|\u05e1\u05d9\u05db\u05d5\u05df");
/** A heading, a greeting or the cause. In Hebrew: (likely) cause. */
const SAYS_NO_SYMPTOM = new RegExp(`:${MARKUP}$|^${MARKUP}(?:here (?:is|are)\\b|i (?:found|checked|looked|read)\\b|(?:the )?(?:likely )?(?:root )?cause${MARKUP}:|\u05e1\u05d9\u05d1\u05d4(?: \u05e1\u05d1\u05d9\u05e8\u05d4)?${MARKUP}:)`, "iu");
// In Hebrew: it (as object and as subject), them, its, their, this.
const LEANS_BACK = /\b(?:it|its|they|them|their)\b|^\s*(?:this|that|these|those)\b|(?<!\p{L})(?:\u05d0\u05d5\u05ea(?:\u05d5|\u05d4|\u05dd|\u05df)|\u05d4\u05d5\u05d0|\u05d4\u05d9\u05d0|\u05e9\u05dc\u05d5|\u05e9\u05dc\u05d4|\u05e9\u05dc\u05d4\u05dd|\u05d6\u05d4|\u05d6\u05d0\u05ea)(?!\p{L})/iu;

/** `step`: what to do, whose numbers are advice and not readings. `afterwards`: the risk, or what waiting costs. */
type Kind = "step" | "afterwards" | "other";

interface Sentence {
  readonly text: string;
  readonly kind: Kind;
  readonly line: number;
  readonly inList: boolean;
  /** Whether it speaks of something a sentence before it names. */
  readonly leans: boolean;
  /** Whether a step stands before it on its line, which it may go on with: "Wait 14 days." */
  readonly afterStep: boolean;
  /** Whether it is a heading over the items below it. */
  readonly heading: boolean;
  readonly unread: readonly string[];
}

interface Line {
  readonly marker: string;
  readonly sentences: readonly Sentence[];
}

function readSummary(summary: string, unreadIn: (text: string) => string[]): Line[] {
  let underSteps = false;
  let listed = false;
  let blank = false;
  return summary.split("\n").map((line, index) => {
    const marker = LIST_ITEM.exec(line)?.[0] ?? "";
    const isBlank = line.trim() === "";
    // The steps end at a line that is no item, when an empty line or another heading parts it from them.
    if (marker === "" && !isBlank && ((listed && blank) || SAYS_NO_SYMPTOM.test(line))) underSteps = false;
    let afterStep = false;
    const sentences = sentencesOf(line.slice(marker.length)).map((text): Sentence => {
      const heading = marker === "" && STEP_HEADING.test(line);
      const step = STEP.exec(text) ?? TO_FIX.exec(text);
      const after = AFTERWARDS.exec(text);
      const kind = heading || step !== null || (underSteps && after === null) ? "step" : after === null ? "other" : "afterwards";
      const said = text.slice((step ?? after)?.[0].length ?? 0);
      const sentence = { text, kind, line: index, inList: marker !== "", leans: LEANS_BACK.test(said), afterStep, heading, unread: kind === "step" ? [] : unreadIn(marker + text) } as const;
      afterStep ||= kind === "step";
      return sentence;
    });
    if (sentences.some(({ heading }) => heading)) [underSteps, listed] = [true, false];
    else if (!isBlank) listed = true;
    blank = isBlank;
    return { marker, sentences };
  });
}

// In Hebrew: then, after that (two ways).
const IN_ORDER = /^[\s*_]*(?:and |finally,? )?then\b|\bafter(?:wards| that| this)\b|^[\s*_]*(?:\u05d5\u05d0\u05d6|\u05d0\u05d7\u05e8 \u05db\u05da|\u05d0\u05d7\u05e8\u05d9 \u05db\u05df|\u05dc\u05d0\u05d7\u05e8 \u05de\u05db\u05df)(?!\p{L})/iu;
/** In a list, what an item before it made or named. */
const THE_ONE_BEFORE = /\bthe (?:index|change)\b(?! card)/i;
/** What cannot be taken back leans on every item before it. In Hebrew: to delete, to remove, to drop. */
const DESTROYS = /\b(?:drop|delete|remove|truncate|terminate|kill|purge)\b|(?<!\p{L})(?:\u05dc\u05de\u05d7\u05d5\u05e7|\u05dc\u05d4\u05e1\u05d9\u05e8|\u05dc\u05d4\u05e4\u05d9\u05dc)(?!\p{L})/iu;
const INDEX_NAMES = /[\p{L}\p{N}_.-]+_-?\d+(?![\p{L}\p{N}_])/gu;
const indexNames = (text: string): string[] => text.match(INDEX_NAMES) ?? [];

/**
 * Whether a later sentence would say something else, or something unsafe, without the ones in `lost`: "drop it" without
 * "hide it for 14 days". A doubt counts as yes, because a figure that stays is still named.
 */
function dependsOn(later: Sentence, lost: readonly Sentence[], between: readonly Sentence[]): boolean {
  if (later.heading) return false;
  // "Undo: hide it" speaks of the step before it.
  if (OF_THE_STEP.test(later.text) && between.some(({ kind, heading }) => kind === "step" && !heading)) return false;
  const sameList = later.inList && lost[0]!.inList;
  if (later.leans || IN_ORDER.test(later.text) || (sameList && (THE_ONE_BEFORE.test(later.text) || DESTROYS.test(later.text)))) return true;
  if (later.kind === "other" && lost[0]!.afterStep && later.line === lost[0]!.line) return true;
  const named = new Set(lost.flatMap(({ text }) => indexNames(text)));
  return sameList && indexNames(later.text).some((name) => named.has(name));
}

/** The sentences to leave out: each with an unread figure and what only goes on about it, unless a later one that stays depends on it. */
function lostSentences(all: readonly Sentence[]): Set<Sentence> {
  const lost = new Set<Sentence>();
  for (let index = all.length - 1; index >= 0; index -= 1) {
    const sentence = all[index]!;
    if (sentence.unread.length === 0) continue;
    let end = index + 1;
    while (end < all.length && all[end]!.kind === "other" && (sentence.inList ? all[end]!.line === sentence.line : all[end]!.leans)) end += 1;
    const group = all.slice(index, end);
    if (all.slice(end).some((later, place, rest) => !lost.has(later) && dependsOn(later, group, rest.slice(0, place)))) continue;
    for (const part of group) lost.add(part);
  }
  return lost;
}

export interface CheckedSummary {
  readonly summary: string;
  /** What is left of the model's own summary. */
  readonly own: string;
  readonly opensWithClaim: boolean;
  /** The unread figures of the sentences left out. */
  readonly leftOut: readonly string[];
}

const ended = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`);

/** The lines with the sentences to keep, and `claim` in the place of the one it stands for. */
function written(lines: readonly Line[], keep: (sentence: Sentence) => boolean, claim: string, replaced?: Sentence): { text: string; own: string } {
  const kept = lines.flatMap(({ marker, sentences }) => {
    const texts = sentences.flatMap((sentence) => (sentence === replaced ? [`${/^\s*/.exec(sentence.text)![0]}${ended(claim)}`] : keep(sentence) ? [sentence.text] : []));
    return texts.length === 0 && sentences.length > 0 ? [] : [marker + texts.join("").trim()];
  });
  return { text: kept.join("\n").trim(), own: lines.flatMap(({ sentences }) => sentences.filter(keep).map(({ text }) => text)).join(" ") };
}

/**
 * The summary without the sentences that hold a figure `unreadIn` finds, or undefined when all of it stays. A sentence
 * that a later one depends on stays, and so does its figure, which the caller names. `claim` takes the place of the sentence
 * that says what is wrong when that one goes.
 */
export function withoutUnreadFigures(summary: string, claim: string, unreadIn: (text: string) => string[]): CheckedSummary | undefined {
  const lines = readSummary(summary, unreadIn);
  const all = lines.flatMap(({ sentences }) => sentences);
  const dropped = lostSentences(all);
  if (dropped.size === 0) return undefined;

  const saysWhatIsWrong = ({ kind, text }: Sentence) => kind === "other" && !SAYS_NO_SYMPTOM.test(text);
  const stays = (sentence: Sentence) => !dropped.has(sentence);
  const first = all.find(saysWhatIsWrong);
  const stillSaid = all.some((sentence) => stays(sentence) && (sentence.text.includes(claim) || (first?.inList === true && saysWhatIsWrong(sentence))));
  const replaced = first === undefined || stays(first) || stillSaid ? undefined : first;
  const { text, own } = written(lines, stays, claim, replaced);
  return { summary: text === "" ? claim : text, own, opensWithClaim: replaced !== undefined || text === "", leftOut: [...new Set(all.flatMap((sentence) => (stays(sentence) ? [] : sentence.unread)))] };
}

/**
 * A claim in place of a summary that may rest on a claim that was removed, followed by the advice that names its own
 * subject: "drop it" would seem to be about the claim. Undefined when that is the summary already.
 */
export function claimAndAdvice(summary: string, claim: string, unreadIn: (text: string) => string[]): CheckedSummary | undefined {
  const lines = readSummary(summary, unreadIn);
  const advice = new Set<Sentence>();
  let previous: Sentence | undefined;
  let stepLost = false;
  for (const sentence of lines.flatMap(({ sentences }) => sentences)) {
    const { kind, leans, unread, heading, text } = sentence;
    const ownSubject = !leans || (previous !== undefined && advice.has(previous) && OF_THE_STEP.test(text));
    // Steps have an order: without "hide it for 14 days", "drop day_1" would be the first thing to do.
    const inOrder = !stepLost || (kind === "afterwards" && !OF_THE_STEP.test(text));
    if (kind !== "other" && ownSubject && inOrder && unread.length === 0 && !heading) advice.add(sentence);
    else if (kind === "step" && !heading) stepLost = true;
    previous = sentence;
  }
  const headsAdvice = ({ heading, line }: Sentence) => heading && lines.slice(line + 1).find(({ sentences }) => sentences.length > 0)?.sentences.some((item) => advice.has(item)) === true;
  const { text, own } = written(lines.filter(({ sentences }) => sentences.length > 0), (sentence) => advice.has(sentence) || headsAdvice(sentence), claim);
  const sameLine = lines.filter(({ sentences }) => sentences.length > 0).length === 1;
  const opened = text === "" ? claim : `${ended(claim)}${sameLine ? " " : "\n"}${text}`;
  return opened === summary ? undefined : { summary: opened, own, opensWithClaim: true, leftOut: [] };
}
