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

// Which times and dates of a claim a read shows. A clock counts only in the zone it is written in: UTC when UTC or Z
// follows it, the owner's own when nothing or their zone's name does. A day written with a clock is checked with it.

import { localStamp, type Owner } from "./owner.js";

const CLOCK = /(?<![\d:.])([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.\d+)?)?(?![\d:])(?: ?([AaPp])\.?[Mm](?![\p{L}\p{N}])\.?)?/gu;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?!\\p{L})\\.?";
// January to December in Hebrew.
const HEBREW_MONTHS = ["\u05d9\u05e0\u05d5\u05d0\u05e8", "\u05e4\u05d1\u05e8\u05d5\u05d0\u05e8", "\u05de\u05e8\u05e5", "\u05d0\u05e4\u05e8\u05d9\u05dc", "\u05de\u05d0\u05d9", "\u05d9\u05d5\u05e0\u05d9", "\u05d9\u05d5\u05dc\u05d9", "\u05d0\u05d5\u05d2\u05d5\u05e1\u05d8", "\u05e1\u05e4\u05d8\u05de\u05d1\u05e8", "\u05d0\u05d5\u05e7\u05d8\u05d5\u05d1\u05e8", "\u05e0\u05d5\u05d1\u05de\u05d1\u05e8", "\u05d3\u05e6\u05de\u05d1\u05e8"];
const AT_HOUR = "\u05d1\u05e9\u05e2\u05d4";
// A hyphen before a day may join it to a Hebrew prefix; only one after a digit makes it part of another number.
const FREE = "(?<![\\d./])(?<!\\d-)";
const ISO_DAY = new RegExp(`${FREE}(20\\d\\d)-(\\d\\d)-(\\d\\d)(?!\\d)`, "g");
const NUMBER_DAY = new RegExp(`${FREE}(\\d{1,2})([./])(\\d{1,2})\\2(20\\d\\d)(?!\\d)`, "g");
/** Without a year only after "on" (in Hebrew a prefix) and right before a clock: elsewhere 18.12 is a number. */
const SHORT_DAY = new RegExp(`(?<=\\bon |(?<!\\p{L})\u05d1-?)(\\d{1,2})[./](\\d{1,2})(?=,? (?:at |${AT_HOUR} )?\\d{1,2}:\\d\\d)`, "giu");
const NAMED_DAY = new RegExp(`\\b(?:${MONTH} (\\d{1,2})(?:st|nd|rd|th)?|(\\d{1,2})(?:st|nd|rd|th)? ${MONTH})(?![\\p{L}\\p{N}])(?:,? (20\\d\\d)(?!\\d))?`, "giu");
const HEBREW_DAY = new RegExp(`${FREE}(\\d{1,2}) \u05d1?(${HEBREW_MONTHS.join("|")})(?!\\p{L})(?: (20\\d\\d)(?!\\d))?`, "gu");

interface Day {
  /** Month and day: "12-19". */
  readonly key: string;
  /** The whole date, when the text gives its year: "2026-12-19". */
  readonly date: string | undefined;
}

interface WrittenDay extends Day {
  readonly start: number;
  readonly end: number;
}

function daysIn(text: string): WrittenDay[] {
  const days: WrittenDay[] = [];
  const taken = new Set<number>();
  const add = (found: RegExpMatchArray, year: string | undefined, month: number, day: number) => {
    if (month < 1 || month > 12 || day < 1 || day > 31) return;
    const start = found.index!;
    const places = Array.from(found[0], (_, offset) => start + offset);
    if (places.some((place) => taken.has(place))) return;
    for (const place of places) taken.add(place);
    const date = year === undefined ? undefined : `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    days.push({ start, end: start + found[0].length, key: `${month}-${day}`, date });
  };
  for (const found of text.matchAll(ISO_DAY)) add(found, found[1], Number(found[2]), Number(found[3]));
  for (const found of text.matchAll(NUMBER_DAY)) {
    const [first, second] = [Number(found[1]), Number(found[3])];
    if (second > 12) add(found, found[4], first, second);
    else add(found, found[4], second, first);
  }
  for (const found of text.matchAll(SHORT_DAY)) add(found, undefined, Number(found[2]), Number(found[1]));
  for (const found of text.matchAll(NAMED_DAY)) {
    const month = (found[1] ?? found[4])!;
    // "Of these, 19 may be unused" names no day.
    if (month !== "may") add(found, found[5], MONTHS.indexOf(month.slice(0, 3).toLowerCase()) + 1, Number(found[2] ?? found[3]));
  }
  for (const found of text.matchAll(HEBREW_DAY)) add(found, found[3], HEBREW_MONTHS.indexOf(found[2]!) + 1, Number(found[1]));
  return days.sort((a, b) => a.start - b.start);
}

const keyOf = (date: string): string => `${Number(date.slice(5, 7))}-${Number(date.slice(8, 10))}`;

/** What may stand between a clock and its zone. */
const LEAD = /^(?:,? (?:in )?\(?|\()?/;
const UTC = /^(?:[Uu][Tt][Cc]|[Gg][Mm][Tt]|Z)(?![\p{L}\p{N}])/u;
const SIGNED_OFFSET = /^([+-])(\d\d):?(\d\d)(?!\d)/;
const NAMED_OFFSET = /^(?:UTC|GMT) ?([+-])(\d{1,2})(?::?(\d\d))?(?!\d)/i;
const ABBREVIATION = /^[A-Z]{2,5}(?![\p{L}\p{N}])/u;
const OTHER_ZONE = /^ ?(?:in )?\(?((?:[ECMP][SD]?T|W?ES?T|WEST|CES?T|EES?T|BST|I[SD]T|JST|KST|SGT|HKT|MSK|AE[SD]T|NZ[SD]T)|(?:\p{Lu}[\p{L}.'-]+ ){1,3}[Tt]ime|[A-Z][A-Za-z]+\/[A-Z][A-Za-z_/]+)(?![\p{L}\p{N}])/u;
/** Another clock right after: the zone and the AM or PM behind the last one of a list or a range are those of them all. */
const NEXT_CLOCK = /^(?:,|,? (?:to|and|or|until|till|through|[-\u2013])|[-\u2013])(?: and)? ?(?:20\d\d-\d\d-\d\d[T ])?(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?![\d:])/;
const HALF_OF_DAY = /^ ?([AaPp])\.?[Mm](?![\p{L}\p{N}])\.?/u;

const OWNER_ZONE = "owner";
const UTC_ZONE = "+00:00";

interface ZoneNames {
  readonly names: readonly string[];
  /** A summer and a winter name are two offsets, so each counts only in its season. */
  readonly offsets: ReadonlyMap<string, string>;
}

const zoneNames = new Map<string, ZoneNames>();

function zonePart(timeZone: string, at: Date, timeZoneName: Intl.DateTimeFormatOptions["timeZoneName"], locale = "en-US"): string {
  return new Intl.DateTimeFormat(locale, { timeZone, timeZoneName }).formatToParts(at).find(({ type }) => type === "timeZoneName")!.value;
}

const offsetFormats = new Map<string, Intl.DateTimeFormat>();

/** The owner's offset from UTC at a moment, as "+02:00". */
function ownerOffset(owner: Owner, at: Date): string {
  const format = offsetFormats.get(owner.timeZone) ?? new Intl.DateTimeFormat("en-US", { timeZone: owner.timeZone, timeZoneName: "longOffset" });
  offsetFormats.set(owner.timeZone, format);
  return format.formatToParts(at).find(({ type }) => type === "timeZoneName")!.value.slice(3) || UTC_ZONE;
}

const SEASONS = [new Date(Date.UTC(2026, 0, 1)), new Date(Date.UTC(2026, 6, 1))];
/** Israel's own abbreviations, which the platform's zone data does not have. */
const ISRAEL_ABBREVIATIONS = [["IST", "+02:00"], ["IDT", "+03:00"]] as const;

/** What the owner's zone is called: the configured label first, then the names the platform knows for it. */
function namesOf(owner: Owner): ZoneNames {
  const key = `${owner.timeZone} ${owner.zoneLabel}`;
  const known = zoneNames.get(key);
  if (known !== undefined) return known;
  const long = SEASONS.flatMap((at) => (["long", "shortGeneric", "longGeneric"] as const).map((style) => zonePart(owner.timeZone, at, style)));
  const city = `${owner.timeZone.split("/").at(-1)!.replaceAll("_", " ")} time`;
  const short = SEASONS.flatMap((at) => ["en-US", "en-GB", "en-AU", "en-IN"].map((locale) => [zonePart(owner.timeZone, at, "short", locale), ownerOffset(owner, at)] as const));
  const names = {
    names: [...new Set([owner.zoneLabel, owner.timeZone, city, "local time", ...long].map((name) => name.toLowerCase()))].filter((name) => !/^(?:gmt|utc)/.test(name)).sort((a, b) => b.length - a.length),
    offsets: new Map([...short.filter(([name]) => /^[A-Z]{2,5}$/.test(name) && name !== "GMT" && name !== "UTC"), ...(owner.timeZone === "Asia/Jerusalem" ? ISRAEL_ABBREVIATIONS : [])]),
  };
  zoneNames.set(key, names);
  return names;
}

interface ZoneAfter {
  readonly zone: string;
  /** How far the wording of the zone reaches. */
  readonly end: number;
  /** The AM or PM a later clock of the same range gives. */
  readonly half?: string | undefined;
}

/** The zone written after a clock. `iso` says the clock is part of a stamp such as 2026-12-26T12:02. */
function zoneAt(text: string, end: number, iso: boolean, owner: Owner): ZoneAfter {
  const after = text.slice(end, end + 80);
  const signed = SIGNED_OFFSET.exec(after);
  // Without a day before it, "11:30-11:50" is a range.
  if (signed !== null && (iso || signed[1] === "+")) return { zone: `${signed[1]}${signed[2]}:${signed[3]}`, end: end + signed[0].length };
  const next = NEXT_CLOCK.exec(after);
  if (next !== null) {
    const half = HALF_OF_DAY.exec(after.slice(next[0].length));
    const last = zoneAt(text, end + next[0].length + (half?.[0].length ?? 0), false, owner);
    return { zone: last.zone, end, half: half?.[1] ?? last.half };
  }
  const lead = LEAD.exec(after)![0].length;
  const named = after.slice(lead);
  const { names, offsets } = namesOf(owner);
  const label = names.find((name) => named.toLowerCase().startsWith(name) && !/^[\p{L}\p{N}]/u.test(named.slice(name.length)));
  if (label !== undefined) return { zone: OWNER_ZONE, end: end + lead + label.length };
  const offset = NAMED_OFFSET.exec(named);
  if (offset !== null) return { zone: `${offset[1]}${offset[2]!.padStart(2, "0")}:${offset[3] ?? "00"}`, end: end + lead + offset[0].length };
  const utc = UTC.exec(named);
  if (utc !== null) return { zone: UTC_ZONE, end: end + lead + utc[0].length };
  const short = ABBREVIATION.exec(named)?.[0] ?? "";
  if (offsets.has(short)) return { zone: offsets.get(short)!, end: end + lead + short.length };
  const other = OTHER_ZONE.exec(after);
  return other === null ? { zone: OWNER_ZONE, end } : { zone: other[1]!.toLowerCase(), end: end + other[0].length };
}

interface ZonedClock {
  readonly zone: string;
  readonly clock: string;
  readonly seconds: string | undefined;
  readonly day: Day | undefined;
}

interface WrittenTime extends ZonedClock {
  readonly start: number;
  readonly end: number;
}

/** The most characters between a day and its clock, so a long text is not searched whole for each clock. */
const APART = 24;
const DAY_THEN_CLOCK = new RegExp(`^(?:T|,? (?:at |${AT_HOUR} )?)$`);
const CLOCK_THEN_DAY = /^,? (?:on )?(?:\p{L}+day,? )?(?:\u05d1-?)?$/u;

function hourOf(written: string, half: string | undefined): string {
  const hour = Number(written);
  const inDay = half === undefined || hour > 12 ? hour : (hour % 12) + (/p/i.test(half) ? 12 : 0);
  return String(inDay).padStart(2, "0");
}

function timesIn(text: string, owner: Owner): WrittenTime[] {
  const days = daysIn(text);
  const times: WrittenTime[] = [];
  let next = 0;
  for (const found of text.matchAll(CLOCK)) {
    const clockStart = found.index;
    // The 02:00 of +02:00 is no time of its own.
    if (clockStart < (times.at(-1)?.end ?? 0)) continue;
    while (next < days.length && days[next]!.end <= clockStart) next += 1;
    const last = days[next - 1];
    const before = last !== undefined && clockStart - last.end <= APART && DAY_THEN_CLOCK.test(text.slice(last.end, clockStart)) ? last : undefined;
    const iso = before !== undefined && text.slice(before.end, clockStart) === "T";
    const { zone, end, half } = zoneAt(text, clockStart + found[0].length, iso, owner);
    const following = days[next];
    const after = following !== undefined && following.start >= end && following.start - end <= APART && CLOCK_THEN_DAY.test(text.slice(end, following.start)) ? following : undefined;
    const day = before ?? after;
    times.push({ start: before?.start ?? clockStart, end, zone, clock: `${hourOf(found[1]!, found[4] ?? half)}:${found[2]}`, seconds: found[3], day });
  }
  return times;
}

const OFFSET = /^([+-])(\d\d):(\d\d)$/;
const minutesOf = (offset: string): number => {
  const [, sign, hours, minutes] = OFFSET.exec(offset)!;
  return (sign === "-" ? -1 : 1) * (Number(hours) * 60 + Number(minutes));
};

/** The moment a stamp names, when it names its whole date and a zone whose offset is known. */
function instantOf({ day, clock, seconds, zone }: ZonedClock, owner: Owner): Date | undefined {
  if (day?.date === undefined) return undefined;
  const offset = zone === OWNER_ZONE ? ownerOffset(owner, new Date(`${day.date}T${clock}:00Z`)) : OFFSET.test(zone) ? zone : undefined;
  const at = offset === undefined ? undefined : new Date(`${day.date}T${clock}:${seconds ?? "00"}${offset}`);
  return at === undefined || Number.isNaN(at.getTime()) ? undefined : at;
}

/** The text without its times and dates: the 55 of 11:55 and the 26 of a date count nothing. */
export const withoutTimes = (text: string): string => text.replace(CLOCK, " ").replace(ISO_DAY, " ").replace(NUMBER_DAY, " ");

export const yearsIn = (text: string): string[] => daysIn(text).flatMap(({ date }) => date?.slice(0, 4) ?? []);

type Moment = { readonly at: Date; readonly seconds: string | undefined };

interface ShownTimes {
  readonly moments: readonly Moment[];
  readonly clocks: readonly ZonedClock[];
  readonly dates: ReadonlySet<string>;
}

function readShown(shown: string, owner: Owner): ShownTimes {
  const moments: Moment[] = [];
  const clocks: ZonedClock[] = [];
  for (const time of timesIn(shown, owner)) {
    const at = instantOf(time, owner);
    if (at === undefined) clocks.push(time);
    else moments.push({ at, seconds: time.seconds });
  }
  const dates = new Set([
    ...daysIn(shown).flatMap(({ date }) => date ?? []),
    ...moments.flatMap(({ at }) => [at.toISOString().slice(0, 10), localStamp(at, owner)!.slice(0, 10)]),
  ]);
  return { moments, clocks, dates };
}

let lastRead: { shown: string; owner: Owner; times: ShownTimes } | undefined;

/** The times of a run's reads, kept until other reads are asked for: each sentence is checked against the same long text. */
function shownTimes(shown: string, owner: Owner): ShownTimes {
  if (lastRead?.shown !== shown || lastRead.owner !== owner) lastRead = { shown, owner, times: readShown(shown, owner) };
  return lastRead.times;
}

/** A claim without the times and dates the shown text holds, and the clocks it holds that are not there, each as written. */
export function checkedTimes(claimText: string, shown: string, owner: Owner): { rest: string; unshown: string[] } {
  const { moments, clocks, dates } = shownTimes(shown, owner);
  const keys = new Set([...dates].map(keyOf));

  const inZone = ({ at, seconds }: Moment, zone: string): ZonedClock[] => {
    const stamp = zone === OWNER_ZONE ? localStamp(at, owner) : OFFSET.test(zone) ? new Date(at.getTime() + minutesOf(zone) * 60_000).toISOString() : null;
    return stamp === null ? [] : [{ zone, clock: stamp.slice(11, 16), seconds, day: { date: stamp.slice(0, 10), key: keyOf(stamp) } }];
  };
  /** "02:10 CET" and a bare 02:10 of an owner in Berlin are one clock, in the season of the days at hand. */
  const isOwnersOffset = (zone: string, day: Day | undefined): boolean => {
    if (!OFFSET.test(zone)) return false;
    const onDay = day === undefined ? [] : [...dates].filter((date) => keyOf(date) === day.key);
    const at = (onDay.length > 0 ? onDay : [...dates]).map((date) => new Date(`${date}T12:00:00Z`));
    return (at.length > 0 ? at : SEASONS).some((moment) => ownerOffset(owner, moment) === zone);
  };
  const sameZone = (held: ZonedClock, claimed: ZonedClock): boolean =>
    held.zone === claimed.zone || (held.zone === OWNER_ZONE && isOwnersOffset(claimed.zone, claimed.day)) || (claimed.zone === OWNER_ZONE && isOwnersOffset(held.zone, claimed.day));
  const sameDay = (held: Day | undefined, claimed: Day | undefined): boolean => {
    if (claimed === undefined) return true;
    // A clock given without its day may be of any whole date the text gives.
    if (held === undefined) return claimed.date === undefined ? keys.has(claimed.key) : dates.has(claimed.date);
    return held.date === undefined || claimed.date === undefined ? held.key === claimed.key : held.date === claimed.date;
  };
  const holds = (claimed: ZonedClock): boolean =>
    [...clocks, ...moments.flatMap((moment) => inZone(moment, claimed.zone))].some(
      (held) => held.clock === claimed.clock && (claimed.seconds === undefined || held.seconds === claimed.seconds) && sameZone(held, claimed) && sameDay(held.day, claimed.day),
    );

  const unshown: string[] = [];
  let untimed = "";
  let from = 0;
  for (const time of timesIn(claimText, owner)) {
    if (!holds(time)) unshown.push(claimText.slice(time.start, time.end).replace(" (", " "));
    untimed += `${claimText.slice(from, time.start)} `;
    from = time.end;
  }
  untimed += claimText.slice(from);

  let rest = "";
  let copied = 0;
  for (const { start, end, key, date } of daysIn(untimed)) {
    if (date === undefined ? !keys.has(key) : !dates.has(date)) continue;
    rest += `${untimed.slice(copied, start)} `;
    copied = end;
  }
  return { rest: rest + untimed.slice(copied), unshown };
}
