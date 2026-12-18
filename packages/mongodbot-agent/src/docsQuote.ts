import type { KnowledgePage } from "./evidenceLedger.js";

const MIN_QUOTED_WORDS = 3;

const FENCE = /^ {0,3}(```|~~~)/;
const HEADING = /^ {0,3}#{1,6}\s/;
// List items, tables and indented lines lean on text outside themselves for their meaning.
const NOT_PROSE = /^(?:\s{2,}|\s*\||\s*(?:[-*+]|\d+[.)])(?:\s|$))/;
const QUOTE_MARKS = /^(?:\s{0,3}>\s?)+/;
const CODE_SPAN = /(`[^`]*`)/;
// Not after a literal "(.)" or '.', an abbreviation or an initialism ("U.S."), where the sentence goes on.
const SENTENCE_BREAK = /(?<=[.!?]["')\]]?)(?<![\s([\\/]["']?[.!?]["')\]]?)(?<!\b(?:[Ee]\.g|[Ii]\.e|etc|vs|cf|approx|incl|Inc|Ltd)\.)(?<!\b\p{Lu}\.)\s+/u;
const STOPPED = /[.!]["')\]]?$/;
// Spaces and stops inside inline code stand aside, so that no sentence break falls in it or right after it.
const HELD = [" ", ".", "!", "?"];
const hold = (code: string): string => code.replace(/\s/g, " ").replace(/[ .!?]/g, (char) => String.fromCharCode(1 + HELD.indexOf(char)));
const release = (text: string): string => text.replace(/[\u0001-\u0004]/g, (char) => HELD[char.charCodeAt(0) - 1]!);

const spaced = (text: string): string =>
  text.replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/\s+/g, " ").trim();
const unstopped = (text: string): string => text.replace(/[.!]$/, "");

// Stars are emphasis outside inline code and part of the text inside it ("`$**`").
const pageText = (markdown: string): string =>
  markdown
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .split(CODE_SPAN)
    .map((part, i) => (i % 2 === 1 ? hold(part.slice(1, -1)) : part.replace(/\*\*/g, "")))
    .join("");

/** The page's prose paragraphs; code, lists, tables and headings are left out. */
function paragraphsOf(text: string, cutStart: boolean): string[] {
  const lines = text.split("\n").map((line) => line.replace(QUOTE_MARKS, ""));
  const marks = lines.flatMap((line) => FENCE.exec(line)?.[1] ?? []);
  // An odd number of fences in a slice that starts mid-page means it starts inside one.
  let fence: string | undefined = cutStart && marks.length % 2 === 1 ? marks[0] : undefined;
  let skipping = false;
  const paragraphs = [""];
  for (const line of lines) {
    const mark = FENCE.exec(line)?.[1];
    if (fence !== undefined || mark !== undefined) {
      fence = fence === undefined ? mark : mark === fence ? undefined : fence;
      paragraphs.push("");
      continue;
    }
    if (line.trim() === "") skipping = false;
    else skipping ||= NOT_PROSE.test(line);
    if (line.trim() === "" || skipping || HEADING.test(line)) paragraphs.push("");
    else paragraphs[paragraphs.length - 1] += `${line} `;
  }
  // Empty ones stay, so the first and the last still stand for the edges of the text.
  return paragraphs;
}

/** The page's sentences by paragraph; `undefined` stands where a sentence cannot be quoted. */
function sentencesOf(page: KnowledgePage): (string | undefined)[][] {
  if (page.unquotable === true) return [];
  const paragraphs = paragraphsOf(page.text, page.cutStart === true);
  return paragraphs.map((paragraph, p) => {
    const sentences = spaced(pageText(paragraph)).split(SENTENCE_BREAK).map(release);
    return sentences.map((sentence, s) => {
      // A slice or a chunk can start or stop inside a sentence.
      const cut =
        (p === 0 && s === 0 && (page.cutStart === true || /^\p{Ll}/u.test(paragraph))) ||
        (page.cutEnd === true && p === paragraphs.length - 1 && s === sentences.length - 1);
      return !cut && STOPPED.test(sentence) ? sentence : undefined;
    });
  });
}

/**
 * Whether the whole claim is whole, consecutive sentences of one paragraph of
 * the page's prose: the words are MongoDB's. It does not prove that the
 * sentence applies to the case at hand. What cannot be told apart is refused.
 */
export function isQuoteOf(page: KnowledgePage, claimText: string): boolean {
  const quote = unstopped(spaced(claimText.trim().replace(/^["\u201c]([\s\S]*)["\u201d]$/, "$1").replaceAll("`", "")));
  if (quote.split(" ").length < MIN_QUOTED_WORDS) return false;
  return sentencesOf(page).some((sentences) =>
    sentences.some((_, from) => {
      const run: string[] = [];
      for (const sentence of sentences.slice(from)) {
        if (sentence === undefined) return false;
        run.push(sentence);
        const joined = unstopped(run.join(" "));
        if (joined === quote) return true;
        if (joined.length > quote.length) return false;
      }
      return false;
    }),
  );
}
