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

export const DEFAULT_OWNER_NAME = "the owner";
export const DEFAULT_TIME_ZONE = "UTC";

/** The `ownerName`, `timeZone` and `timeZoneLabel` of the agent config; each falls back to its default. */
export interface OwnerSettings {
  readonly ownerName?: string;
  readonly timeZone?: string;
  readonly timeZoneLabel?: string;
}

/** Who MongoDBot works for and the clock it shows them, resolved once from the config. */
export interface Owner {
  /** The name as a sentence uses it: "Dana", or "the owner" when no name is configured. */
  readonly name: string;
  /** `name` as a possessive: "Dana's", "the owner's". */
  readonly possessive: string;
  readonly timeZone: string;
  /** What a stamp calls the zone: the configured label, "UTC", or the zone's own name. */
  readonly zoneLabel: string;
}

/** Node >= 24 (package.json engines) ships the IANA zone data, so Intl applies each zone's own rule. */
function formatterFor(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

const FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function cachedFormatter(timeZone: string): Intl.DateTimeFormat {
  let format = FORMATTERS.get(timeZone);
  if (format === undefined) {
    format = formatterFor(timeZone);
    FORMATTERS.set(timeZone, format);
  }
  return format;
}

/** Throws a RangeError for a zone Intl does not know. */
export function resolveOwner(settings: OwnerSettings = {}): Owner {
  const name = settings.ownerName?.trim() || DEFAULT_OWNER_NAME;
  const timeZone = settings.timeZone?.trim() || DEFAULT_TIME_ZONE;
  cachedFormatter(timeZone);
  return {
    name,
    possessive: `${name}'s`,
    timeZone,
    zoneLabel: settings.timeZoneLabel?.trim() || (timeZone === "UTC" ? "UTC" : timeZone),
  };
}

/** `YYYY-MM-DD HH:MM <zone label>` for a Date, or null for anything else. */
export function localStamp(value: unknown, owner: Owner): string | null {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) return null;
  const part = Object.fromEntries(cachedFormatter(owner.timeZone).formatToParts(value).map((p) => [p.type, p.value]));
  return `${part["year"]}-${part["month"]}-${part["day"]} ${part["hour"]}:${part["minute"]} ${owner.zoneLabel}`;
}
