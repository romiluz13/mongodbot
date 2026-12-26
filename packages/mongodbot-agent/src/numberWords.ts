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

// The figures an English sentence states in words: "three times", "half of", "forty percent". A number word alone is
// mostly no measurement ("one index", "the second half"), so one is taken only with a word that makes it a measure, or
// with a scale such as million. Deterministic word lists: other wordings and other languages are not seen.

const UNITS_TO_NINETEEN = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const TENS = "twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
const SCALES: ReadonlyMap<string, number> = new Map([["hundred", 100], ["thousand", 1_000], ["million", 1_000_000], ["billion", 1_000_000_000]]);
const VALUES: ReadonlyMap<string, number> = new Map([
  ...UNITS_TO_NINETEEN.map((word, value) => [word, value] as const),
  ...TENS.map((word, index) => [word, (index + 2) * 10] as const),
]);

const SCALE = [...SCALES.keys()].join("|");
const NUMBER = `(?:${[...VALUES.keys(), ...SCALES.keys()].join("|")})`;
// Not inside a name such as two_million_1 or half-open.
const START = "(?<![\\p{L}\\p{N}_$.-])";
const END = "(?![\\p{L}\\p{N}_$]|-\\p{L})";
const MEASURE = "per ?cent|times|fold|days?|hours?|minutes?|seconds?|milliseconds?|bytes?|[kmgt]b";
// After digits a scale is part of the number they write, which the check of digits reads.
const COUNTED = new RegExp(`(?<!\\bpoint )(?<!\\d ?(?=${SCALE}))${START}(a (?=${SCALE}))?(${NUMBER}(?:(?:[ -]|(?<=${SCALE}) and )${NUMBER})*)(?:[ -]?(${MEASURE}))?${END}`, "giu");
const PERCENT = "percent";
/** Not a unit a result writes, so it takes a bare number and refuses a number of things: 2 indexes do not show a doubling. */
const RATIO = "times";

/** A figure in words, and each way a result may show it: the number, and its unit when only that unit will do. */
export interface SpelledFigure {
  readonly written: string;
  readonly readings: readonly (readonly [figure: string, unit?: string])[];
}

const part = (percent: readonly string[], ratio: readonly string[]): SpelledFigure["readings"] => [...percent.map((figure) => [figure, PERCENT] as const), ...ratio.map((figure) => [figure, RATIO] as const)];

const PHRASES: readonly (readonly [pattern: RegExp, readings: SpelledFigure["readings"]])[] = [
  [new RegExp(`(?<!\\b(?:first|second|last|latter|other|top|bottom|upper|lower) )${START}half${END}(?! (?:an? |past ))`, "giu"), part(["50"], ["0.5"])],
  [new RegExp(`${START}(?:(?:a|one) third of|by a third)${END}`, "giu"), part(["33", "33.3", "33.33"], ["0.33", "0.333"])],
  [new RegExp(`${START}two[ -]thirds${END}`, "giu"), part(["66", "67", "66.6", "66.7", "66.67"], ["0.66", "0.67", "0.667"])],
  [new RegExp(`${START}(?:(?:a|one) quarter of|by a quarter)${END}`, "giu"), part(["25"], ["0.25"])],
  [new RegExp(`${START}three[ -]quarters${END}`, "giu"), part(["75"], ["0.75"])],
  [new RegExp(`(?<!\\b(?:think|look|check) )${START}twice${END}`, "giu"), [["2", RATIO]]],
  [new RegExp(`${START}(?:doubled|doubles|doubling|double the)${END}(?! as )`, "giu"), [["2", RATIO], ["100", PERCENT], ["200", PERCENT]]],
  [new RegExp(`${START}(?:tripled|triples|tripling|triple the)${END}`, "giu"), [["3", RATIO], ["200", PERCENT], ["300", PERCENT]]],
  [new RegExp(`${START}quadrupled${END}`, "giu"), [["4", RATIO], ["300", PERCENT], ["400", PERCENT]]],
];

function valueOf(words: string): number {
  let total = 0;
  let group = 0;
  for (const word of words.toLowerCase().split(/[ -]/)) {
    const scale = SCALES.get(word);
    if (scale === undefined) group += VALUES.get(word) ?? 0;
    else if (scale === 100) group = (group || 1) * scale;
    else {
      total += (group || 1) * scale;
      group = 0;
    }
  }
  return total + group;
}

export function spelledFigures(text: string): SpelledFigure[] {
  const counted = [...text.matchAll(COUNTED)].flatMap((found): (SpelledFigure & { index: number })[] => {
    const [written, , number, measure] = found;
    const scaled = new RegExp(SCALE, "i").test(number!);
    const percent = /^per ?cent$/i.test(measure ?? "");
    if (!scaled && (measure === undefined || (number!.toLowerCase() === "one" && !percent))) return [];
    const unit = percent ? PERCENT : /^(?:times|fold)$/i.test(measure ?? "") ? RATIO : measure?.toLowerCase();
    return [{ index: found.index, written, readings: [unit === undefined ? [String(valueOf(number!))] : [String(valueOf(number!)), unit]] }];
  });
  const phrases = PHRASES.flatMap(([pattern, readings]) => [...text.matchAll(pattern)].map((found) => ({ index: found.index, written: found[0], readings })));
  return [...counted, ...phrases].sort((a, b) => a.index - b.index).map(({ written, readings }) => ({ written, readings }));
}
