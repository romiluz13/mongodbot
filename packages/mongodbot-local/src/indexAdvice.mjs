import { hideCommand } from "../../../atlas-app/lib/gate/dropIndexDetector.js";
import { covers } from "../../../atlas-app/lib/gate/suggestedIndexDetector.js";
import { localStamp } from "../../../atlas-app/lib/gate/zoneTime.js";

// What a card for an index says of its use, what covers it and what to try first. The rules are those of mongodb-diagnose at
// ca545e5 (gateway/referee.py): a count of zero is never proof, and only an index with no limiting option covers another.

// The index properties that only the owner's own confirmation may give up (MongoDB Manual, core/indexes/index-properties).
export const lostWithIndex = ({ unique, expireAfterSeconds, sparse, partialFilterExpression, wildcardProjection, collation, key }) => {
  const kinds = Object.values(key ?? {});
  if (kinds.length === 0) return "an index whose description is incomplete";
  if (unique) return "unique";
  if (expireAfterSeconds !== undefined) return "a TTL index";
  if (sparse) return "a sparse index";
  if (partialFilterExpression !== undefined) return "a partial index";
  if (collation !== undefined) return "an index with a collation";
  if (wildcardProjection !== undefined || Object.keys(key).some((field) => field.includes("$**"))) return "a wildcard index";
  if (kinds.includes("text")) return "a text index";
  return kinds.some((kind) => typeof kind === "string" && kind !== "hashed") ? "a geospatial or other special index" : undefined;
};

// JSON puts field names that are whole numbers first, whatever their place in the index.
const keepsOrder = (key) => Object.keys(key).length === 1 || !Object.keys(key).some((field) => /^\d+$/.test(field));
const startsWith = (longer, shorter) => keepsOrder(longer) && keepsOrder(shorter) && covers(Object.entries(longer), Object.entries(shorter));
// A unique or TTL index holds every document in the order of its keys, so it can serve what another would.
const servesEveryQuery = (spec) => !spec.hidden && lostWithIndex({ ...spec, unique: false, expireAfterSeconds: undefined }) === undefined && !Object.values(spec.key).includes("hashed");
// What a drop may lean on, or give up: a TTL index is there for its deletes, and goes when they are no longer wanted.
const isPlain = (spec) => servesEveryQuery(spec) && spec.expireAfterSeconds === undefined;

const named = (index) => JSON.stringify(index.name) + " " + JSON.stringify(index.spec.key);

// Every index that serves the queries of this one: the server lists them in no fixed order.
export function coversOf(indexName, spec, indexes) {
  if (lostWithIndex(spec) !== undefined) return [];
  return indexes.filter((other) => other.name !== indexName && isPlain(other.spec) && startsWith(other.spec.key, spec.key));
}

// The rows of one index, one a shard, each counting from its own start: a sum is told from the first, and a zero only
// from the last, since when it is true of them all.
export function usesOf(rows) {
  if (rows.some((row) => !Number.isInteger(row.uses) || !Number.isInteger(row.since))) return null;
  const count = rows.reduce((sum, row) => sum + row.uses, 0);
  const starts = rows.map((row) => row.since);
  return { count, since: count > 0 ? Math.min(...starts) : Math.max(...starts), on: nodesOf(rows) };
}

const nodesOf = (rows) => (rows.length === 1 ? "one node" : "one node of each shard");

function usesText(spec, uses, clock) {
  if (spec.hidden) return "None: it is hidden, so no query can use it.";
  if (uses === null) return "Not read, so nothing is known of its use.";
  const counted = uses.count + " since " + localStamp(uses.since, clock) + ", counted on " + uses.on + " only";
  const ttl = spec.expireAfterSeconds === undefined ? "" : " Deletes by its TTL rule are not counted.";
  if (uses.count > 0) return counted + ", so queries there do use it. Other nodes keep their own count." + ttl;
  return counted + ". That does not prove it is unused: other nodes keep their own count, and a restart or a change to the index starts it again." + ttl;
}

const SHARD_KEY = " This collection is sharded: check that this is not the index of its shard key.";

function coverText(spec, cover) {
  const lost = lostWithIndex(spec);
  if (lost !== undefined) return "Do not count on another one: this index is " + lost + ", and one on the same keys may not do that job.";
  if (cover === undefined) return "No other plain index starts with the same keys" + (spec.hidden ? "." : ", so a query that needs this one would lose it.");
  return named(cover) + " starts with the same keys, so it can serve the same queries. A query that names this index with hint() fails once it is hidden or dropped.";
}

function hideText(spec, args) {
  if (spec?.hidden) return "It is already hidden. Unhiding brings it back at once; after a drop it has to be built again.";
  const kept = (spec?.unique ? ", and it still refuses duplicate values" : "") + (spec?.expireAfterSeconds === undefined ? "" : ", and it still deletes expired documents");
  return "Hiding is the safe test: queries stop using the index, while writes still keep it up to date" + kept + ". MongoDBot has no tool for it, and hiding starts the usage count again. Run this in mongosh, and the same with hidden: false to undo it: " + hideCommand(args);
}

export function dropFacts({ spec, uses, cover, sharded, args, clock }) {
  return [
    { label: "Uses counted", text: usesText(spec, uses, clock) },
    { label: "Covered by", text: coverText(spec, cover) + (sharded ? SHARD_KEY : "") },
    { label: "Hide it first", text: hideText(spec, args) },
  ];
}

export const hideFirst = (args) => ({ label: "Hide it first", text: hideText(undefined, args) });

// Under this many documents a scan is already cheap, and 64 indexes is MongoDB's limit for a collection (reference/limits).
const SMALL_COLLECTION = 1000;
const MAX_INDEXES = 64;
const grouped = (number) => number.toLocaleString("en-US");

// createIndex fails with IndexOptionsConflict beside an index on the same keys that differs only in being hidden,
// whatever the name; one that is unique, sparse, partial or has a collation or a wildcard projection is another index to it (MongoDB 9.0.9).
const refusesTwin = ({ unique, sparse, partialFilterExpression, collation, wildcardProjection }) => !unique && !sparse && partialFilterExpression === undefined && collation === undefined && wildcardProjection === undefined;

const inMongosh = ({ database, collection }) => "db.getSiblingDB(" + JSON.stringify(database) + ").getCollection(" + JSON.stringify(collection) + ")";

function blockedBy(keys, indexes, { database, collection }) {
  const on = " on " + database + "." + collection;
  const cover = indexes.find(({ spec }) => servesEveryQuery(spec) && startsWith(spec.key, keys));
  if (cover) return "the index " + named(cover) + on + " already starts with these keys, so it can serve the same queries. If one of them still scans, a missing index is not the cause";
  const twin = indexes.find(({ spec }) => JSON.stringify(spec.key) === JSON.stringify(keys) && refusesTwin(spec));
  if (twin?.spec.hidden) return "the index " + named(twin) + on + " has the same keys and is hidden, and MongoDB refuses a second one. To use it again, run " + inMongosh({ database, collection }) + ".unhideIndex(" + JSON.stringify(twin.name) + ") in mongosh";
  if (twin) return "the index " + named(twin) + on + " already has these keys";
  const count = new Set(indexes.map((index) => index.name)).size;
  return count >= MAX_INDEXES ? database + "." + collection + " already has " + count + " indexes, the most MongoDB allows. One must be dropped first" : undefined;
}

const holdsText = (documents) => "holds " + grouped(documents) + (documents === 1 ? " document" : " documents");

function priceText(count, writes, nodes) {
  const price = "Every insert, every delete and each update of its fields will also have to write this index. The collection has " + count + (count === 1 ? " index" : " indexes") + " now";
  if (writes === null) return price + ". How many writes it takes was not read.";
  if (writes === 0) return price + ". The node that answered counted no writes since it started; it may be one that only copies them, so this does not mean the index is cheap.";
  return price + ", and " + nodes + " counted " + grouped(writes) + (writes === 1 ? " write operation" : " write operations") + " since it started.";
}

const smallText = (joinSeen) =>
  joinSeen
    ? ", but a query MongoDBot ran or explained joins it, and a join can read all of it again for each outer document."
    : ". Reading all of them once is cheap today, so this index will not make anything faster yet, unless a join ($lookup) reads the collection again and again. It also makes sense if the collection is going to grow.";

// What the live index list and the collection's load say of a new classic index: { reason } to refuse it, or { highlights }.
// An owner who designs a collection creates its indexes while it is empty, so a small one stops only what the owner did not ask for,
// and not that where the agent's code saw a join of it.
export function judgeNewIndex({ keys, indexes, load: { documents, writes }, args, byOwner, joinSeen }) {
  const reason = blockedBy(keys, indexes, args);
  if (reason) return { reason };
  // A time series collection has no _id index, and its count is of buckets.
  const small = documents !== null && documents < SMALL_COLLECTION && indexes.some(({ name }) => name === "_id_");
  if (small && !byOwner && !joinSeen) return { reason: args.database + "." + args.collection + " " + holdsText(documents) + ", and reading all of them once is cheap. If a join ($lookup) reads it again and again, ask for this index in your own chat, or run " + inMongosh(args) + ".createIndex(" + JSON.stringify(keys) + ") in mongosh" };
  const replaced = indexes.filter(({ name, spec }) => name !== "_id_" && !spec.unique && isPlain(spec) && startsWith(keys, spec.key));
  const names = [...new Set(replaced.map(named))];
  return {
    highlights: [
      { label: "Price", text: priceText(new Set(indexes.map((index) => index.name)).size, writes, nodesOf(indexes.filter(({ name }) => name === indexes[0].name))) },
      ...(small ? [{ label: "Small collection", text: "It " + holdsText(documents) + smallText(joinSeen) }] : []),
      ...(names.length > 0 ? [{ label: "Makes another redundant", text: "This index starts with the same keys as " + names.join(" and ") + ". Once it is built, " + (names.length === 1 ? "that one may no longer be needed: hide it first, and drop it" : "those may no longer be needed: hide them first, and drop them") + " only if nothing slows down." }] : []),
    ],
  };
}
