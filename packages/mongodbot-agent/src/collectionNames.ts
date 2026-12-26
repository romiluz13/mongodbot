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

// Which collections a claim names that no read it cites names, so that a count of one is not told as a count of another.

const DATABASE = /"(?:database|databaseName|db)"\s*:\s*"([^".]+)"/g;
const NAMESPACE = /"(?:ns|namespace|namespaces)"\s*:\s*\[?\s*"([^".]+)\./g;

/** The databases that calls and results name in a field of their own. */
export function databasesIn(text: string): Set<string> {
  return new Set([DATABASE, NAMESPACE].flatMap((pattern) => [...text.matchAll(pattern)].map((found) => found[1]!)));
}

const DOTTED = /(?<![\p{L}\p{N}_.$/@-])([\p{L}_][\p{L}\p{N}_-]*)\.([\p{L}_][\p{L}\p{N}_-]*)[\p{L}\p{N}_.-]*/gu;
const COUNTS = /^[`"']? (?:holds|contains|has) (?:about |nearly |over )?\d/;

const names = (text: string, name: string): boolean => new RegExp(`(?<![\\p{L}\\p{N}_-])${name}(?![\\p{L}\\p{N}_-])`, "u").test(text);

interface CitedRead {
  /** The arguments, as JSON; ending in "..." when cut. */
  readonly asked: string;
  readonly shown: string;
}

/**
 * The first collection, as "shop.orders", that a claim names and none of its reads does, in the arguments or the result. A
 * dotted name is a collection when its first part is a database the run read, or when it holds a number of things;
 * otherwise it may be a field, a file or a host.
 */
export function collectionNotNamed(claimText: string, cited: readonly CitedRead[], databases: ReadonlySet<string>): string | undefined {
  if (cited.some(({ asked }) => asked.endsWith("..."))) return undefined;
  const named = ({ asked, shown }: CitedRead, database: string, collection: string): boolean => {
    const text = `${asked}\n${shown}`;
    const own = databasesIn(text);
    return names(text, collection) && (names(text, database) || own.size === 0);
  };
  for (const found of claimText.matchAll(DOTTED)) {
    const [written, database, collection] = found;
    const isCollection = databases.has(database!) || COUNTS.test(claimText.slice(found.index + written.length));
    if (isCollection && !cited.some((read) => named(read, database!, collection!))) return written.replace(/[.-]+$/, "");
  }
  return undefined;
}
