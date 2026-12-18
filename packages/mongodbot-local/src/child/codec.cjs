"use strict";
// The child's half of the IPC codec (see ../codec.mjs). Dates travel as { $date: iso } and ObjectIds as a
// stand-in that encodes back to { $oid: hex }. Any other $-typed value throws unsupported.
// A Function runs in a vm realm, so every type test here is realm-neutral (toString tags, not instanceof).

var TYPED = ["$oid", "$date", "$numberInt", "$numberLong", "$numberDouble", "$numberDecimal", "$binary", "$uuid", "$regularExpression", "$timestamp", "$minKey", "$maxKey", "$undefined", "$symbol", "$code", "$scope", "$dbPointer", "$ref", "$id", "$db"];

function unsupported(what) {
  return new Error("unsupported: " + what);
}

function ObjectIdRef(hex) {
  this.hex = hex;
}
ObjectIdRef.prototype.toHexString = function () {
  return this.hex;
};
ObjectIdRef.prototype.toString = function () {
  return this.hex;
};
ObjectIdRef.prototype.toJSON = function () {
  return this.hex;
};
ObjectIdRef.prototype.equals = function (other) {
  return other instanceof ObjectIdRef && other.hex === this.hex;
};

function tag(value) {
  return Object.prototype.toString.call(value);
}

function isPlain(value) {
  if (tag(value) !== "[object Object]") return false;
  var proto = Object.getPrototypeOf(value);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

function encode(value) {
  if (value === undefined || value === null) return null;
  var type = typeof value;
  if (type === "string" || type === "boolean") return value;
  if (type === "number") {
    if (!isFinite(value)) throw unsupported("a non-finite number");
    return value;
  }
  if (value instanceof ObjectIdRef) return { $oid: value.hex };
  if (tag(value) === "[object Date]") {
    if (isNaN(value.getTime())) throw unsupported("an invalid Date");
    return { $date: value.toISOString() };
  }
  if (Array.isArray(value)) return value.map(encode);
  if (isPlain(value)) {
    var out = {};
    Object.keys(value).forEach(function (key) {
      if (TYPED.indexOf(key) !== -1) throw unsupported("Extended JSON type " + key);
      out[key] = encode(value[key]);
    });
    return out;
  }
  throw unsupported("a value of type " + tag(value));
}

function decode(value) {
  if (Array.isArray(value)) return value.map(decode);
  if (value === null || typeof value !== "object") return value;
  var keys = Object.keys(value);
  var typed = keys.filter(function (key) {
    return TYPED.indexOf(key) !== -1;
  });
  if (typed.length > 0) {
    if (keys.length === 1 && typed[0] === "$date" && typeof value.$date === "string") return new Date(value.$date);
    if (keys.length === 1 && typed[0] === "$oid" && typeof value.$oid === "string") return new ObjectIdRef(value.$oid);
    throw unsupported("Extended JSON type " + typed[0]);
  }
  var out = {};
  keys.forEach(function (key) {
    out[key] = decode(value[key]);
  });
  return out;
}

module.exports = { encode: encode, decode: decode, ObjectIdRef: ObjectIdRef };
