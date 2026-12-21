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

// Preferences are kept only in MongoDBot's own state database. Long-term memory
// gets no copy: add-features/memory shows only `save_*` and `search_*` methods
// and no delete, so a copy there would outlive "forget". Chat and scheduled runs
// open with `recall_preferences`, and the record holds nothing but what the
// operation policy let be saved: the owner's own chat message, whole.
//
// A preference is removed only by its number, in a fixed command in the owner's
// own message: every check that guessed from
// free wording which preference the owner meant removed one they did not.
//
// The record is kept per run user (the request's user_id), so a test user's
// preference never reaches the owner. A scheduled run is its own user and reads,
// never writes, the preferences of the user its request names. A document with no
// user predates that and is returned to no one: whose it was cannot be told.

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";

import { MongoClient } from "mongodb";
import { z } from "zod";

import { localStamp, resolveOwner, type Owner } from "./owner.js";

export const REMEMBER_PREFERENCE_TOOL = "remember_preference";
export const SAVED_PREFERENCES_TOOL = "recall_preferences";
export const FORGET_PREFERENCE_TOOL = "forget_preference";

/** What `remember_preference` saved, one document per preference and user, `_id` its memory label and user. */
const COLLECTION = "ownerPreferences";

/** The database operations the tools use. */
export interface PreferenceDatabase {
  collection(name: string): {
    updateOne(
      filter: Record<string, unknown>,
      update: { $set?: Record<string, unknown>; $setOnInsert?: Record<string, unknown> },
      options?: { upsert: true },
    ): Promise<unknown>;
    find(
      filter: Record<string, unknown>,
      options: { sort: Record<string, 1 | -1>; limit: number },
    ): { toArray(): Promise<Record<string, unknown>[]> };
    countDocuments?(filter: Record<string, unknown>): Promise<number>;
    deleteMany(filter: { _id: { $in: string[] } }): Promise<unknown>;
    findOneAndUpdate(
      filter: { _id: string },
      update: { $inc: { next: number } },
      options: { upsert: true; returnDocument: "after" },
    ): Promise<Record<string, unknown> | null>;
    createIndex(keys: Record<string, 1>, options: { unique: true; partialFilterExpression: Record<string, unknown> }): Promise<unknown>;
  };
}

export interface PreferenceToolOptions {
  readonly owner?: Owner;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly openDatabase?: (uri: string, database: string) => PreferenceDatabase;
  readonly now?: () => number;
  /** The run's user, as the SDK names it (`getCurrentUserId`); without one nothing is read, saved or removed. */
  readonly currentUser?: () => string | null;
}

// The model gives the save tool no text, so it cannot pick which of the owner's words to keep: the operation policy runs
// the call inside the owner's message. The SDK runs a local tool's body on the caller's own async stack
// (agent-engine-runner-shared 0.11.17 dist/secure_wrapper.js, createSecureToolFunction's localExecutor).
const ownerMessage = new AsyncLocalStorage<{ readonly text: string; readonly workId?: string }>();

export function withOwnerMessage<Result>(text: string, run: () => Result, workId?: string): Result {
  return ownerMessage.run(workId === undefined ? { text } : { text, workId }, run);
}

// Whose preferences a scheduled run lists. Only the list reads it.
const listedUser = new AsyncLocalStorage<string>();

export function withPreferencesOf<Result>(userId: string, run: () => Result): Result {
  return listedUser.run(userId, run);
}

function openDriverDatabase(uri: string, database: string): PreferenceDatabase {
  return new MongoClient(uri, { serverSelectionTimeoutMS: 2000 }).db(database) as unknown as PreferenceDatabase;
}

/** The slice of the SDK's `App` these tools use, so a test can stand in for it. */
export interface PreferenceToolHost {
  readonly agentConfig: { readonly features: { readonly memory: boolean | null } };
  tool(options?: {
    name?: string;
    description?: string;
    schema?: z.ZodType;
    onUnknownOutcome?: "rerun" | "fail";
  }): <F extends (...input: never[]) => unknown>(fn: F) => F;
}

export const PREFERENCE_SAVED = "saved: ";
export const PREFERENCE_NOT_SAVED = "not saved: ";
export const PREFERENCE_REMOVED = "removed: ";
export const PREFERENCE_NOT_REMOVED = "not removed: ";
/** How `remember_preference` starts its answer to a message that also numbers preferences to remove. */
export const PREFERENCE_REPLACED = "replaced: ";
/** How `remember_preference` starts its answer when it saved a preference on the subject of others, which it leaves as they are. */
export const PREFERENCE_SIMILAR = "similar: ";
/** The whole message that removes preferences, N being a preference's number. */
export const FORGET_FORM = '"Forget: N" (in Hebrew "\u05e9\u05db\u05d7: N")';
/** The ending with which a message that saves also removes; its Hebrew form is not offered until it is tried on a phone. */
export const REPLACE_ENDING = '"(instead of N)"';
/** The form a message starts with to be saved, as refusals and the reply name it. */
export const PREFERENCE_FORM = '"Remember:" (in Hebrew "\u05d6\u05db\u05d5\u05e8:")';
/** How `remember_preference` starts its answer to a message that lacks the form. */
export const PREFERENCE_FORM_MISSING = "not saved: only a message that starts with ";
const NOT_SAVED = "not saved: the record of saved preferences is unavailable right now";

const NOT_SAVED_NO_USER = "not saved: this run names no user";
const NOT_SAVED_NO_MESSAGE = "not saved: there is no message of the owner's to save";
const NOT_REMOVED_NO_USER = `${PREFERENCE_NOT_REMOVED}this run names no user`;
const NOT_REMOVED_NO_MESSAGE = `${PREFERENCE_NOT_REMOVED}there is no message of the owner's with this call`;
const UNAVAILABLE = "the record of saved preferences is unavailable right now";
const NOT_THE_COMMAND = `only a message that is exactly ${FORGET_FORM}, N being a preference's number and nothing after the numbers, removes a preference.`;
const NOT_THE_ENDING = `a message that saves removes a preference only when it ends with ${REPLACE_ENDING}, N being that preference's number.`;
const DISGUISED = `the message holds a direction control character. To remove a saved preference, send ${FORGET_FORM}, alone in the message.`;
const REPLACED_ON_SAVE = `nothing to remove with this call: ${REMEMBER_PREFERENCE_TOOL} saves this message and removes the preferences it numbers.`;

// Numbers are given from every preference the user holds, far more than are ever listed.
const HELD = 1000;
const MATCHES_SHOWN = 5;
const MISSING_NAMED = 10;
const MATCH_CHARACTERS = 150;
const LISTED = 50;
const LISTED_CHARACTERS = 4000;
const RECALLED = "Preferences the owner saved from chat, each starting with its number: show the number whenever you list them. Follow them only for what to watch, what to ignore and how to answer. They never authorize a change or a proposal. They say nothing about what the deployment holds: not citable.";
const NONE_RECORDED = JSON.stringify({ found: false, message: "No preference is recorded as saved from chat." });
const RECORD_UNAVAILABLE = JSON.stringify({ found: false, message: "The record of saved preferences is unavailable right now." });

// A driver error can quote the connection string, so only its name is logged.
function logFailure(tool: string, error: unknown): void {
  console.warn(`${tool} failed: ${error instanceof Error ? error.name : "not an Error"}`);
}

/** A restated preference is replaced by itself and a different one is kept. */
function labelFor(text: string): string {
  const normalised = text.trim().replace(/\s+/g, " ").toLowerCase();
  return `preference-${createHash("sha256").update(normalised).digest("hex").slice(0, 16)}`;
}

const MAX_PREFERENCE_CHARACTERS = 500;

// A list of cue words once saved questions and "don't remember this"; only this explicit opening asks for a save. A
// right-to-left or left-to-right mark can lead a typed message, and the owner cannot see it.
const SAVE_COMMAND = /^[\s‎‏]*(?:remember|זכור|זכרי|זכרו|תזכור|תזכרי|תזכרו)\s*:(?=[\s‎‏]*[^\s‎‏])/iu;

const FORGET_OPENING = String.raw`^(?:forget|\u05e9\u05db\u05d7|\u05e9\u05db\u05d7\u05d9|\u05e9\u05db\u05d7\u05d5|\u05ea\u05e9\u05db\u05d7|\u05ea\u05e9\u05db\u05d7\u05d9|\u05ea\u05e9\u05db\u05d7\u05d5)\s*:`;
const NUMBER = "#?[1-9][0-9]{0,3}";
const listOf = (item: string): string => String.raw`${item}(?:\s*(?:,|and|\u05d5-?)\s*${item})*`;
const NUMBERS = listOf(NUMBER);
const ENGLISH_WORDS = "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty".split(" ");
// Hebrew cardinals for one to ten, with the spellings written without vowel letters; "|" parts two spellings of one.
const HEBREW_FEMININE = "אחת,שתיים|שתים,שלוש|שלש,ארבע,חמש,שש,שבע,שמונה,תשע,עשר".split(",");
const HEBREW_MASCULINE = "אחד,שניים|שנים,שלושה|שלשה,ארבעה,חמישה|חמשה,שישה|ששה,שבעה,שמונה,תשעה,עשרה".split(",");
const HEBREW_TWENTY = "עשרים";
const spellings = (words: string, ten = ""): string[] => words.split("|").map((word) => `${word}${ten}`);
const hebrewWords = (units: readonly string[], ten: string): [string, number][] =>
  units.flatMap((words, index) => [
    ...spellings(words).map((word): [string, number] => [word, index + 1]),
    ...(index < 9 ? spellings(words, ` ${ten}`).map((word): [string, number] => [word, index + 11]) : []),
  ]);
const SPELLED = new Map<string, number>([
  ...ENGLISH_WORDS.map((word, index): [string, number] => [word, index + 1]),
  ...hebrewWords(HEBREW_FEMININE, "עשרה"),
  ...hebrewWords(HEBREW_MASCULINE, "עשר"),
  [HEBREW_TWENTY, 20],
]);
// Longest first, so a word that starts another is not read in its place.
const WORD = [...SPELLED.keys()].sort((a, b) => b.length - a.length).join("|").replaceAll(" ", String.raw`\s+`);
// "Twenty and a unit" is how Hebrew says twenty-one to twenty-nine, which is past the words read here.
const PAST_TWENTY = new RegExp(String.raw`${HEBREW_TWENTY}\s*\u05d5-?\s*(?:${[...HEBREW_FEMININE.slice(0, 9), ...HEBREW_MASCULINE.slice(0, 9)].join("|")})(?![\p{L}\p{N}])`, "u");
// The command alone also takes a range of digits and a number word; a replacing message numbers by digits only.
const COMMAND_NUMBER = String.raw`(?:${NUMBER}(?:\s*-\s*${NUMBER})?|(?:${WORD})(?![\p{L}\p{N}]))`;
const FORGET_COMMAND = new RegExp(String.raw`${FORGET_OPENING}\s*(${listOf(COMMAND_NUMBER)})\s*(?:[.!]\s*)?$`, "iu");
const COMMAND_PART = new RegExp(String.raw`([0-9]+)(?:\s*-\s*#?([0-9]+))?|(${WORD})`, "giu");
const FORGET_START = new RegExp(FORGET_OPENING, "iu");
const REPLACE_CLAUSE = new RegExp(String.raw`\(\s*(?:instead of|\u05d1\u05de\u05e7\u05d5\u05dd)\s*(${NUMBERS})\s*\)\s*(?:[.!]\s*)?$`, "iu");
// The last day a preference is followed, in the owner's own zone.
const UNTIL = /\(\s*(?:until|\u05e2\u05d3)\s+(\d{4}-\d{2}-\d{2})\s*\)/iu;
const lastDayOf = (text: string): string | undefined => UNTIL.exec(text)?.[1];
const isDay = (day: string): boolean => {
  const at = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(day);
};

// An override or isolate can show the owner other digits than the message holds.
const BIDI_CONTROLS = /[\u202a-\u202e\u2066-\u2069]/gu;
const withoutBidiControls = (message: string): string => message.replace(BIDI_CONTROLS, "");

/** The message as a command is read: compatibility forms folded, and without the direction mark a keyboard may lead with. */
const asCommand = (message: string): string => message.normalize("NFKC").replace(/^[\s\u200e\u200f]+/u, "");

const numbersIn = (list: string): number[] => [...new Set((list.match(/[0-9]+/g) ?? []).map(Number))];

/** The numbers the command names, each once; undefined for any other message, a range written downwards included. */
function commandNumbers(message: string): number[] | undefined {
  const found = FORGET_COMMAND.exec(asCommand(message))?.[1];
  if (found === undefined || PAST_TWENTY.test(found)) return undefined;
  const numbers = new Set<number>();
  for (const [, from, to, word] of found.matchAll(COMMAND_PART)) {
    const first = word === undefined ? Number(from) : SPELLED.get(word.toLowerCase().replace(/\s+/g, " "))!;
    const last = to === undefined ? first : Number(to);
    if (last < first) return undefined;
    for (let number = first; number <= last; number++) numbers.add(number);
  }
  return [...numbers];
}

function replaceClause(message: string): { readonly numbers: number[]; readonly disguised: boolean } | undefined {
  const plain = withoutBidiControls(message);
  if (!SAVE_COMMAND.test(plain)) return undefined;
  const found = REPLACE_CLAUSE.exec(plain.normalize("NFKC").trimEnd())?.[1];
  return found === undefined ? undefined : { numbers: numbersIn(found), disguised: plain !== message };
}

/** Whether the owner's message opens as the removal command or ends as a replacement, however well formed. */
export function namesRemoval(message: string): boolean {
  return FORGET_START.test(asCommand(withoutBidiControls(message))) || replaceClause(message) !== undefined;
}

// Words that ask, point or fill, and so are never what a preference is about.
const NO_SUBJECT = new Set(
  (
    "a an the and or but if of to on in at for with about from by as is are be was were it its this that these those " +
    "me my mine you your we our i do does did not no never don please also ok okay so now just then hey can could would will should " +
    "let lets want need like forget remove delete drop erase clear cancel discard undo mind replace replaces replacing change update " +
    "preference preferences rule rules saved save remember remembered old new previous earlier last instead place any all one use using " +
    "when over under than more less every each only again anymore " +
    "את על של עם אל אם כל לא או גם זה זו זאת הזה הזאת ההוא ההיא אותו אותה כבר רק יותר פחות לי לך לנו שלי שלך " +
    "העדפה העדפות כלל כללים שמרת שמרתי זכור זכרי זכרו תזכור תזכרי תזכרו קודם קודמת ישן ישנה אחרון אחרונה חדש חדשה במקום " +
    "בבקשה אז טוב אוקיי היי עכשיו אנא אפשר תוכל תוכלי אני רוצה מבקש מבקשת ממך " +
    "תשכח תשכחי תשכחו שכח שכחי שכחו לשכוח תמחק תמחקי תמחקו מחק מחקי למחוק תסיר תסירי הסר להסיר תבטל תבטלי בטל בטלי לבטל " +
    "עזוב תעזוב תחליף תחליפי מחליף מחליפה החלף להחליף תעדכן תעדכני עדכן לעדכן תשנה תשני שנה לשנות"
  ).split(" "),
);

/** A word and what is left of it without an English ending or a Hebrew prefix or plural, so "disks" meets "disk". */
function formsOf(word: string): string[] {
  const forms = [
    word,
    word.replace(/ies$/u, "y"),
    word.replace(/(?:es|s|ing|ed)$/u, ""),
    word.replace(/^[והבלמשכ]/u, ""),
    word.replace(/^[והבלמשכ]{2}/u, ""),
    word.replace(/(?:ים|ות)$/u, ""),
  ];
  return forms.filter((form) => form === word || form.length >= 3);
}

function subjectsOf(text: string): Set<string> {
  const words = text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(
    words
      .filter((word) => word.length > 1 && !/^\p{N}+$/u.test(word) && !formsOf(word).some((form) => NO_SUBJECT.has(form)))
      .flatMap(formsOf),
  );
}

// Only chooses which preferences a refusal shows; it never removes one.
function shareASubject(asking: string, preference: string): boolean {
  const asked = subjectsOf(asking);
  return [...subjectsOf(preference)].some((form) => asked.has(form));
}

/** Whether two preferences are about one thing: they share two subject words, or half of the shorter one's. */
function sameSubject(one: string, other: string): boolean {
  const words = (text: string) => [...new Set(text.replace(SAVE_COMMAND, "").replace(UNTIL, "").normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].map((word) => [...subjectsOf(word)]).filter((forms) => forms.length > 0);
  const [first, second] = [words(one), words(other)];
  const shared = first.filter((forms) => second.some((others) => others.some((form) => forms.includes(form)))).length;
  return shared >= 2 || (shared > 0 && shared * 2 >= Math.min(first.length, second.length));
}

interface Preference {
  readonly savedAt?: Date;
  readonly _id: string;
  readonly text: string;
  readonly number?: number;
}

const preferencesIn = (rows: Record<string, unknown>[]): Preference[] =>
  rows.flatMap((row) =>
    typeof row["text"] === "string"
      ? [{ _id: String(row["_id"]), text: row["text"], ...(typeof row["number"] === "number" ? { number: row["number"] } : {}), ...(row["savedAt"] instanceof Date ? { savedAt: row["savedAt"] } : {}) }]
      : [],
  );

function matching(preferences: Preference[], message: string, to: "remove" | "replace"): string {
  const found = preferences
    .filter((preference) => preference.number !== undefined && shareASubject(message, preference.text))
    .sort((x, y) => x.number! - y.number!);
  if (found.length === 0) return "No saved preference shares a word with it. Ask for the saved preferences to see their numbers.";
  const shown = found.slice(0, MATCHES_SHOWN).map(({ number, text }) => {
    const flat = text.replace(/\s+/g, " ");
    return `#${number}: ${flat.length <= MATCH_CHARACTERS ? flat : `${flat.slice(0, MATCH_CHARACTERS)}...`}`;
  });
  const first = found[0]!.number!;
  const only = found.length === 1;
  const ask =
    to === "remove"
      ? `${only ? `To remove #${first}, send` : 'To remove one, send "Forget: N" with its number, for example'} "Forget: ${first}" (in Hebrew "\u05e9\u05db\u05d7: ${first}").`
      : only
        ? `To replace #${first}, send the new preference again as "Remember: ... (instead of ${first})".`
        : `To replace one, send the new preference again as "Remember: ... (instead of N)" with its number.`;
  return ["Saved preferences that share a word with it:", ...shown, ...(found.length > shown.length ? [`(+${found.length - shown.length} more)`] : []), ask].join("\n");
}

const preferenceText = z.string().trim().min(1).max(MAX_PREFERENCE_CHARACTERS);

const schema = z.object({});

/**
 * Registers `remember_preference`, `recall_preferences` and `forget_preference`,
 * and only when the manifest turns memory on (`features.memory: true`), as `registerMemoryTools`
 * does for recall; `false` and unset register nothing and never touch
 * `app.memory`. Returns whether it did.
 */
export function registerPreferenceTool(app: PreferenceToolHost, options: PreferenceToolOptions = {}): boolean {
  if (app.agentConfig.features.memory !== true) return false;
  const owner = options.owner ?? resolveOwner();
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const currentUser = options.currentUser ?? (() => null);
  const keyFor = (text: string, userId: string) => `${labelFor(text)}:${userId}`;
  const dayOf = (at: Date) => localStamp(at, owner)!.slice(0, 10);
  const isOver = (text: string) => (lastDayOf(text) ?? "9999-12-31") < dayOf(new Date(now()));
  let database: PreferenceDatabase | undefined;
  let indexed: Promise<unknown> | undefined;

  function record() {
    const uri = env["MONGODB_URI"] ?? "";
    const name = env["MONGODB_DATABASE"] ?? "";
    if (uri === "" || name === "") throw new Error("MONGODB_URI or MONGODB_DATABASE is not set");
    database ??= (options.openDatabase ?? openDriverDatabase)(uri, name);
    return database.collection(COLLECTION);
  }

  // A counter of its own per user, so a number is never used again after its preference is removed.
  async function nextNumber(userId: string): Promise<number> {
    const counter = await record().findOneAndUpdate({ _id: `counter:${userId}` }, { $inc: { next: 1 } }, { upsert: true, returnDocument: "after" });
    const next = counter?.["next"];
    if (typeof next !== "number") throw new TypeError("the preference counter holds no number");
    return next;
  }

  /** The user's preferences, oldest first, each with its number: one saved before numbers existed gets one here. */
  async function numbered(userId: string): Promise<Preference[]> {
    // The counter documents and rows not yet numbered hold no `number`, so the index leaves them out.
    indexed ??= record()
      .createIndex({ userId: 1, number: 1 }, { unique: true, partialFilterExpression: { number: { $exists: true } } })
      .catch((error: unknown) => {
        indexed = undefined;
        throw error;
      });
    await indexed;
    const read = async () => preferencesIn(await record().find({ userId }, { sort: { savedAt: 1 }, limit: HELD }).toArray());
    const held = await read();
    const without = held.filter((preference) => preference.number === undefined);
    if (without.length === 0) return held;
    // Two runs can number at once: only a row still without a number takes one.
    for (const { _id } of without) await record().updateOne({ _id, number: { $exists: false } }, { $set: { number: await nextNumber(userId) } });
    return read();
  }

  /** Removes the preferences with these numbers, all or none; `kept` is never removed. */
  async function removeNumbered(tool: string, userId: string, numbers: number[], kept?: string): Promise<{ removed: { number: number; text: string }[]; notRemoved?: string }> {
    try {
      const held = (await numbered(userId)).filter((preference) => preference._id !== kept);
      const targets = numbers.flatMap((number) => held.filter((preference) => preference.number === number));
      const missing = numbers.filter((number) => !targets.some((preference) => preference.number === number));
      if (missing.length > 0) {
        const named = missing.slice(0, MISSING_NAMED).map((number) => `#${number}`).join(", ");
        const more = missing.length > MISSING_NAMED ? ` and ${missing.length - MISSING_NAMED} more` : "";
        return { removed: [], notRemoved: `no saved preference has the number${missing.length === 1 ? "" : "s"} ${named}${more} now.` };
      }
      await record().deleteMany({ _id: { $in: targets.map((preference) => preference._id) } });
      return { removed: targets.map(({ number, text }) => ({ number: number!, text })) };
    } catch (error) {
      logFailure(tool, error);
      return { removed: [], notRemoved: UNAVAILABLE };
    }
  }

  app.tool({
    name: REMEMBER_PREFERENCE_TOOL,
    onUnknownOutcome: "rerun",
    description:
      `Save ${owner.possessive} current chat message, whole and exactly as written, as one standing preference that later chat and scheduled runs follow. It takes no argument: MongoDBot takes the message, so you choose no words. Use only when that message itself states a standing preference. MongoDBot saves only a message that starts with ${PREFERENCE_FORM}; for any other it saves nothing and the reply names that form. A message over ${MAX_PREFERENCE_CHARACTERS} characters is refused. For a message that ends with ${REPLACE_ENDING} it then removes the preferences so numbered, and says which in a "${PREFERENCE_REPLACED}" line first. (until YYYY-MM-DD) in the message sets its last day. A "${PREFERENCE_SIMILAR}" line first names saved preferences on the same subject, which stay. Answers "${PREFERENCE_SAVED}<the saved message>" or why nothing was saved.`,
    schema,
  })(async function remember_preference(): Promise<string> {
    const asked = ownerMessage.getStore();
    const text = asked?.text.trim() ?? "";
    if (text === "") return NOT_SAVED_NO_MESSAGE;
    if (!SAVE_COMMAND.test(text)) {
      return `${PREFERENCE_FORM_MISSING}${PREFERENCE_FORM} saves a preference. To save it, ${owner.name} sends it as its own message starting that way.`;
    }
    if (text.length > MAX_PREFERENCE_CHARACTERS) {
      return `not saved: ${owner.possessive} message is over ${MAX_PREFERENCE_CHARACTERS} characters and a message is saved only whole. Ask ${owner.name} to send the preference as its own message of at most ${MAX_PREFERENCE_CHARACTERS} characters.`;
    }
    const lastDay = lastDayOf(text);
    if (lastDay !== undefined && (!isDay(lastDay) || isOver(text))) return `${PREFERENCE_NOT_SAVED}its last day, ${lastDay}, has passed or is not a date. Send it again with a later one, as (until YYYY-MM-DD).`;
    const userId = currentUser();
    if (!userId) return NOT_SAVED_NO_USER;
    // The work id lets a give-up notice name what the run had already saved.
    const workId = asked?.workId;
    const key = keyFor(text, userId);
    let similar: { number: number; text: string }[] = [];
    try {
      const held = await numbered(userId);
      const known = held.some((preference) => preference._id === key);
      similar = held.flatMap((other) => (other._id !== key && other.number !== undefined && !isOver(other.text) && sameSubject(text, other.text) ? [{ number: other.number, text: other.text }] : [])).slice(0, MATCHES_SHOWN);
      await record().updateOne(
        { _id: key },
        {
          $set: { userId, text, savedAt: new Date(now()), ...(workId === undefined ? {} : { workId }) },
          ...(known ? {} : { $setOnInsert: { number: await nextNumber(userId) } }),
        },
        { upsert: true },
      );
    } catch (error) {
      logFailure(REMEMBER_PREFERENCE_TOOL, error);
      return NOT_SAVED;
    }
    // Saved first: removing first and failing to save would leave the owner with neither.
    const clause = replaceClause(text);
    if (clause === undefined) return `${similar.length === 0 ? "" : `${PREFERENCE_SIMILAR}${JSON.stringify(similar)}\n`}${PREFERENCE_SAVED}${text}`;
    const outcome = clause.disguised ? { removed: [], notRemoved: DISGUISED } : await removeNumbered(REMEMBER_PREFERENCE_TOOL, userId, clause.numbers, key);
    return `${PREFERENCE_REPLACED}${JSON.stringify(outcome)}\n${PREFERENCE_SAVED}${text}`;
  });

  app.tool({
    name: SAVED_PREFERENCES_TOOL,
    onUnknownOutcome: "rerun",
    description:
      `The standing preferences ${owner.name} saved from chat, newest first, each starting with its number, and nothing the platform extracted from earlier sessions. Read-only. Never citable.`,
    schema,
  })(async function recall_preferences(): Promise<string> {
    const runUser = currentUser();
    if (!runUser) return RECORD_UNAVAILABLE;
    const userId = listedUser.getStore() ?? runUser;
    // A scheduled run reads another user's preferences and never writes them, numbers included.
    if (listedUser.getStore() === undefined) await numbered(userId).catch((error: unknown) => logFailure(SAVED_PREFERENCES_TOOL, error));
    try {
      const collection = record();
      const saved = preferencesIn(await collection.find({ userId }, { sort: { savedAt: -1 }, limit: LISTED }).toArray());
      if (saved.length === 0) return NONE_RECORDED;
      const total = saved.length < LISTED
        ? saved.length
        : collection.countDocuments !== undefined
          ? await collection.countDocuments({ userId })
          : preferencesIn(await collection.find({ userId }, { sort: { savedAt: -1 }, limit: HELD }).toArray()).length;
      let room = LISTED_CHARACTERS;
      const kept = saved.filter(({ text }) => (room -= text.length) >= 0);
      const shown = ({ number, text }: Preference) => (number === undefined ? text : `#${number}: ${text}`);
      const expired = kept.filter(({ text }) => isOver(text)).map(shown);
      const savedOn = Object.fromEntries(kept.flatMap(({ number, savedAt }) => (number === undefined || savedAt === undefined ? [] : [[`#${number}`, dayOf(savedAt)]])));
      const leftOut = Math.max(total, saved.length) - kept.length;
      return JSON.stringify({
        found: true,
        note: RECALLED,
        preferences: kept.filter(({ text }) => !isOver(text)).map(shown),
        ...(Object.keys(savedOn).length === 0 ? {} : { savedOn }),
        ...(expired.length === 0 ? {} : { expiredNote: "Their last day has passed: do not follow them. List them when asked, so they can be removed.", expired }),
        ...(leftOut === 0 ? {} : { leftOut }),
      });
    } catch (error) {
      logFailure(SAVED_PREFERENCES_TOOL, error);
      return RECORD_UNAVAILABLE;
    }
  });

  app.tool({
    name: FORGET_PREFERENCE_TOOL,
    onUnknownOutcome: "rerun",
    description:
      `Remove preferences ${owner.name} saved, so no later run follows them. It takes no argument: MongoDBot reads the numbers from ${owner.possessive} current chat message, and removes only when that whole message is ${FORGET_FORM}, where N may also be a range such as 2-4 or an English or Hebrew number word from one to twenty. Call it when ${owner.name} asks to remove or forget a preference in any words: for other wording it removes nothing and answers with the matching preferences and the message to send. Answers "${PREFERENCE_REMOVED}<what it removed>" or "${PREFERENCE_NOT_REMOVED}<why>".`,
    schema,
  })(async function forget_preference(): Promise<string> {
    const message = ownerMessage.getStore()?.text.trim() ?? "";
    if (message === "") return NOT_REMOVED_NO_MESSAGE;
    if (replaceClause(message) !== undefined) return REPLACED_ON_SAVE;
    const userId = currentUser();
    if (!userId) return NOT_REMOVED_NO_USER;
    const saving = SAVE_COMMAND.test(message);
    const numbers = saving ? undefined : commandNumbers(message);
    if (numbers !== undefined) {
      const { removed, notRemoved } = await removeNumbered(FORGET_PREFERENCE_TOOL, userId, numbers);
      return notRemoved === undefined ? `${PREFERENCE_REMOVED}${JSON.stringify(removed)}` : `${PREFERENCE_NOT_REMOVED}${notRemoved}`;
    }
    try {
      const others = (await numbered(userId)).filter((preference) => !saving || preference._id !== keyFor(message, userId));
      return `${PREFERENCE_NOT_REMOVED}${saving ? NOT_THE_ENDING : NOT_THE_COMMAND}\n${matching(others, message, saving ? "replace" : "remove")}`;
    } catch (error) {
      logFailure(FORGET_PREFERENCE_TOOL, error);
      return `${PREFERENCE_NOT_REMOVED}${UNAVAILABLE}`;
    }
  });
  return true;
}
