"use strict";

// Validates a value against the draft-07 result schema that the agent package exports
// (packages/mongodbot-agent/schema/result.schema.json). It implements exactly the
// keywords that schema uses and refuses to compile a schema that uses another one,
// so a changed schema cannot be silently half-checked.
const KEYWORDS = [
  "$schema",
  "oneOf",
  "type",
  "const",
  "enum",
  "properties",
  "required",
  "additionalProperties",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "items",
];
const TYPES = ["object", "string", "array"];

function isArray(value) {
  return Object.prototype.toString.call(value) === "[object Array]";
}

function isObject(value) {
  return value !== null && typeof value === "object" && !isArray(value);
}

function has(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function compile(schema, where) {
  if (!isObject(schema)) throw new Error("result schema: " + where + " is not an object");
  Object.keys(schema).forEach((key) => {
    if (KEYWORDS.indexOf(key) === -1) throw new Error("result schema: unsupported keyword " + key + " at " + where);
  });
  if (has(schema, "type") && TYPES.indexOf(schema.type) === -1) {
    throw new Error("result schema: unsupported type " + schema.type + " at " + where);
  }
  if (has(schema, "additionalProperties") && schema.additionalProperties !== false) {
    throw new Error("result schema: additionalProperties must be false at " + where);
  }
  if (has(schema, "oneOf")) schema.oneOf.forEach((sub, i) => compile(sub, where + ".oneOf[" + i + "]"));
  if (has(schema, "properties")) {
    Object.keys(schema.properties).forEach((name) => compile(schema.properties[name], where + "." + name));
  }
  if (has(schema, "items")) compile(schema.items, where + "[]");
}

function typeOk(type, value) {
  if (type === "object") return isObject(value);
  if (type === "string") return typeof value === "string";
  return isArray(value);
}

// Returns null when the value satisfies the schema, else a short description of the first failure.
function check(schema, value, path) {
  if (has(schema, "type") && !typeOk(schema.type, value)) return path + ": expected " + schema.type;
  if (has(schema, "const") && value !== schema.const) return path + ": expected " + JSON.stringify(schema.const);
  if (has(schema, "enum") && schema.enum.indexOf(value) === -1) return path + ": not one of the allowed values";
  if (typeof value === "string") {
    if (has(schema, "minLength") && value.length < schema.minLength) return path + ": shorter than " + schema.minLength;
    if (has(schema, "maxLength") && value.length > schema.maxLength) return path + ": longer than " + schema.maxLength;
  }
  if (isArray(value)) {
    if (has(schema, "minItems") && value.length < schema.minItems) return path + ": fewer than " + schema.minItems + " items";
    if (has(schema, "maxItems") && value.length > schema.maxItems) return path + ": more than " + schema.maxItems + " items";
    if (has(schema, "items")) {
      for (let i = 0; i < value.length; i++) {
        const problem = check(schema.items, value[i], path + "[" + i + "]");
        if (problem) return problem;
      }
    }
  }
  if (isObject(value)) {
    const properties = schema.properties || {};
    const required = schema.required || [];
    for (let i = 0; i < required.length; i++) {
      if (!has(value, required[i])) return path + "." + required[i] + ": missing";
    }
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) {
      if (has(properties, keys[i])) {
        const problem = check(properties[keys[i]], value[keys[i]], path + "." + keys[i]);
        if (problem) return problem;
      } else if (schema.additionalProperties === false) {
        return path + "." + keys[i] + ": not allowed";
      }
    }
  }
  if (has(schema, "oneOf")) {
    const problems = [];
    let matched = 0;
    schema.oneOf.forEach((sub) => {
      const problem = check(sub, value, path);
      if (problem === null) matched += 1;
      else problems.push(problem);
    });
    if (matched !== 1) {
      return path + ": no result shape matched (" + problems.join(" | ").slice(0, 300) + ")";
    }
  }
  return null;
}

function createValidator(schema) {
  compile(schema, "$");
  return {
    validate(value) {
      const problem = check(schema, value, "$");
      return problem === null ? { ok: true } : { ok: false, error: problem };
    },
  };
}

module.exports = { createValidator };
