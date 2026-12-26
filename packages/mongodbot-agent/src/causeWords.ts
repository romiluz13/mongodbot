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

// Whether a sentence says that one thing brought about another. Fixed word lists, in English and Hebrew: another wording
// of a cause is not seen. A sentence that rules a cause out, or says it is unknown, names none.

const NAME_BEFORE = "(?<!\\b(?:field|collection|index|database|named|called) )";
const NAME_AFTER = "(?! (?:collection|index|field|database)s?\\b)";
const WORD_START = "(?<![\\p{L}\\p{N}_$.`-])";
const WORD_END = "(?![\\p{L}\\p{N}_$])";

const PRESENT_VERB = "(?:is|are|has|have|does|do|can(?:not|'t)?|scans?|reads?|waits?|covers?|needs?|uses?|runs?|holds?|lacks?|misses|sorts?|joins?|writes?|locks?|blocks?|examines?|returns?|keeps?|makes?|takes?)";
/** "High since the query scans" gives a reason; "high since 19 Dec" and "grown since the query was added" give a time. */
const SINCE = `(?<=\\b(?:is|are|was|were|been|stay(?:s|ed)?|remain(?:s|ed)?|rose|grew|jumped|climbed|runs?|waits?)\\b[^.;]{0,60})since (?:(?!(?:and|or|but|that|which|last) )\\p{L}[\\p{L}\\p{N}_.'-]* ){1,4}?${PRESENT_VERB}`;
/** Before these, "result" is what a query gave back. */
const RETURNED = "(?<!(?:\\d|\\breturn(?:s|ed|ing)?|\\b(?:the|its|no|any|some|more|of|first|all|these|those|with|and|gives?|gave|shows?|reads?)) )";

/** These join two halves of a sentence, so only a denial right before them denies the cause. */
const CONNECTORS = ["because", "due to(?! (?:(?:run|start|begin|be|expire|finish|happen|occur|renew|resume|rotate)\\b|(?:end|complete)(?= (?:at|on|in|by|soon|tonight|today|tomorrow|the|its)\\b|\\s*(?:[.,;]|$))))", "owing to", "as a result of", "(?:is|was) why", SINCE];
/** These are the verb or noun of the claim, so a denial earlier in the clause reaches them. */
const STATEMENTS = [
  `${NAME_BEFORE}caus(?:e|es|ed|ing)${NAME_AFTER}`,
  "(?<!\\balerts? (?:was |were |is |has been |have been )?)triggered(?! (?:about |over |nearly )?\\d[\\d,.]* (?:[\\w-]+ ){0,2}(?:lines?|entries|events?|messages?)\\b)(?! (?:at|on|in|during|around|before|after|since)\\b(?![^.;]* by )|\\s*(?:[.,;]|$))",
  "driven by",
  // A new primary is what an election is, not something it brings about.
  "(?<!\\b(?:election|failover|step-?down) )le(?:d|ads?|ading) to(?! (?:follow|check|try)\\b)",
  "(?<=\\b(?:election|failover|step-?down) )le(?:d|ads?|ading) to(?! (?:a|the) new primary\\b)",
  "(?:stems?|stemmed|resulted) from",
  `${RETURNED}results? from`,
  "to blame",
  "drove(?! \\d)",
  "driving(?! no\\b)",
  "(?:overload|slow|saturat|starv)(?:e?s|e|ed|ing)?(?: down)? (?:the|every|each|all|other|our|its|this|that)",
  "attribut(?:able|ed) to",
  "explains(?! (?:plans?|output|nothing|little)\\b)",
  "responsible for(?! (?:about |over |nearly )?\\d)",
  "(?:the|main|likely) reason (?:is|for|why|was)",
  "(?:is|was|are|were) the (?:\\p{L}+ )?reason(?! (?:codes?|field|given)\\b)",
  "behind (?:the|this|that) (?:[\\w-]+ )?(?:spike|slowdown|alert|rise|jump|peak|load)",
  "push(?:es|ed|ing) (?:the )?(?:cpu|memory|disk|load|latency)",
  "culprit",
  "(?:mak(?:es|ing)|made)(?! no\\b) [^.;]{0,40}\\bslow(?:er)?(?! (?:log|quer|op))",
];
// Because of (two words), because, owing to, as a result of, was caused, the cause, stems from.
const HEBREW = "(?<!\\p{L})\u05d5?\u05d1\u05e9\u05dc(?!\\p{L})|\u05de\u05e9\u05d5\u05dd \u05e9|\u05d1\u05d2\u05dc\u05dc|(?<!\\p{L})\u05d5?\u05e2\u05e7\u05d1(?!\\p{L})|\u05db\u05ea\u05d5\u05e6\u05d0\u05d4 \u05de|\u05e0\u05d2\u05e8\u05de?[\u05dd\u05d4\u05d5]|\u05d4\u05e1\u05d9\u05d1\u05d4|\u05e0\u05d5\u05d1\u05e2(?:\u05ea|\u05d9\u05dd|\u05d5\u05ea)? \u05de";

// Causes, caused: the verb of the claim, as in STATEMENTS.
const HEBREW_STATED = "\u05d2\u05d5?\u05e8(?:\u05dd|\u05de\u05d4|\u05de\u05d5|\u05de\u05ea|\u05de\u05d5\u05ea|\u05de\u05d9\u05dd) \u05dc";

const words = (list: readonly string[]) => `${WORD_START}(?:${list.join("|")})${WORD_END}`;
const JOINED = new RegExp(`${words(CONNECTORS)}|${HEBREW}`, "giu");
const STATED = new RegExp(`${words(STATEMENTS)}|${HEBREW_STATED}`, "giu");

const DENIAL = "(?:\\b(?:not|never|no(?! doubt)|nor|neither|without|nothing|none|cannot|unlikely|ruled out|(?:unclear|unknown|unsure) (?:what|which|who|whether|if|why))\\b|n['\u2019]t\\b|(?<!\\p{L})\u05dc\u05d0(?!\\p{L}))";
const DENIED_JUST_BEFORE = new RegExp(`${DENIAL}(?: \\p{L}+)?\\s*$`, "iu");
const DENIED_IN_CLAUSE = new RegExp(`${DENIAL}(?: [\\p{L}\\p{N}_-]+){0,5}\\s*$`, "iu");
// "No election, restart or deploy" is one denial, though its commas read as the ends of clauses.
const THING = "(?: [\\p{L}\\p{N}_-]+){1,2}";
const DENIED_LIST = new RegExp(`\\b(?:no|neither)${THING}(?:,(?: no)?${THING})*,? (?:or|nor)${THING}\\s*$`, "iu");
const CLAUSE_END = /[.;:,!?]\s|\b(?:but|and)\b/iu;

const UNKNOWN = "(?:unknown|unclear|not (?:yet )?(?:known|clear|found|shown|proven)|\u05dc\u05d0 \u05d9\u05d3\u05d5\u05e2\u05d4?)";
const UNKNOWN_AFTER = new RegExp(`^(?:(?: \\p{L}+){0,5}(?:\\s*:| is| was| remains)(?: still)? ${UNKNOWN}|\\s+${UNKNOWN}(?=\\s*(?:[.,;)]|$)))`, "iu");

export function namesCause(text: string): boolean {
  const claimed = (pattern: RegExp, denied: RegExp) =>
    [...text.matchAll(pattern)].some((found) => {
      const before = text.slice(0, found.index);
      return !denied.test(before.split(CLAUSE_END).at(-1)!) && !DENIED_LIST.test(before) && !UNKNOWN_AFTER.test(text.slice(found.index + found[0].length));
    });
  return claimed(JOINED, DENIED_JUST_BEFORE) || claimed(STATED, DENIED_IN_CLAUSE);
}
