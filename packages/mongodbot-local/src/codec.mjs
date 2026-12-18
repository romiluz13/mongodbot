import { BSON } from "mongodb";

const { EJSON } = BSON;

// The Extended JSON type wrappers (bson 6 EJSON spec keys). Only $date and $oid cross the IPC boundary;
// $regex, $in and the other query and update operators are not wrappers and pass through.
const TYPED = new Set([
  "$oid", "$date", "$numberInt", "$numberLong", "$numberDouble", "$numberDecimal", "$binary", "$uuid", "$regularExpression",
  "$timestamp", "$minKey", "$maxKey", "$undefined", "$symbol", "$code", "$scope", "$dbPointer", "$ref", "$id", "$db",
]);

const unsupported = (what) => new Error("unsupported: " + what);

function check(value) {
  if (Array.isArray(value)) {
    value.forEach(check);
    return;
  }
  if (value === null || typeof value !== "object") return;
  const keys = Object.keys(value);
  const typed = keys.filter((key) => TYPED.has(key));
  if (typed.length > 0) {
    const ok = keys.length === 1 && ((typed[0] === "$date" && typeof value.$date === "string") || (typed[0] === "$oid" && typeof value.$oid === "string"));
    if (!ok) throw unsupported("Extended JSON type " + typed[0]);
    return;
  }
  if (keys.includes("$regex") && keys.some((key) => key !== "$regex" && key !== "$options")) throw unsupported("$regex beside other operators");
  keys.forEach((key) => check(value[key]));
}

// Relaxed EJSON turns every Long into a plain number, silently rounding past 2^53, so a Long is checked first:
// a safe one becomes a number, any other one is refused. Every other BSON type except Date and ObjectId is refused.
function prepare(value) {
  if (Array.isArray(value)) return value.map(prepare);
  if (value === null || typeof value !== "object" || value instanceof Date) return value;
  const bsonType = value._bsontype;
  if (bsonType === "ObjectId") return value;
  if (bsonType === "Long") {
    if (!Number.isSafeInteger(value.toNumber())) throw unsupported("a 64-bit integer beyond 2^53");
    return value.toNumber();
  }
  if (bsonType !== undefined) throw unsupported("BSON type " + bsonType);
  return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, prepare(inner)]));
}

// Parent to child: a driver value as relaxed Extended JSON. Only Dates and ObjectIds may carry a type.
export function encode(value) {
  const plain = EJSON.serialize(value === undefined ? null : prepare(value), { relaxed: true });
  check(plain);
  return plain;
}

// Child to parent: the same wire form back to driver values.
export function decode(plain) {
  check(plain);
  return EJSON.deserialize(plain, { relaxed: true });
}
