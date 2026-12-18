// Scans Atlas Function runtime sources for what the Atlas Functions JavaScript support page marks unsupported
// (https://www.mongodb.com/docs/atlas/atlas-ui/triggers/functions/javascript-support/), found
// by dot access, bracket access, alias access, destructuring and a global alias. A second rule set, labelled
// "post-node-10", covers APIs the page does not list but Node 10.18.1 lacks, because the page defers to the
// Node 10.18.1 API ("Avoid using APIs ... introduced after ... Node 10.18.1").
// Limits: it reads tokens, not types, so a computed key such as Math["fl" + "oor"] and an API reached through
// a function parameter are not seen; the Node 10.18.1 `vm` evaluation in node10.mjs is the runtime backstop.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const APP = path.resolve(import.meta.dirname, "../../../atlas-app");

const KEYWORDS_BEFORE_REGEX = new Set(["return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "else", "do", "instanceof", "yield", "await"]);

function lex(source) {
  const tokens = [];
  const braces = [];
  let i = 0;
  let line = 1;
  const push = (t, v, extra) => tokens.push({ t, v, line, ...extra });
  const isIdStart = (c) => /[A-Za-z_$]/.test(c);
  const isIdPart = (c) => /[\w$]/.test(c);
  function readTemplate() {
    // positioned after the opening backtick or after the closing brace of a ${ }
    let text = "";
    while (i < source.length) {
      const c = source[i];
      if (c === "\\") {
        text += source[i + 1] === undefined ? "" : source[i + 1];
        if (source[i + 1] === "\n") line += 1;
        i += 2;
        continue;
      }
      if (c === "`") {
        i += 1;
        push("str", text);
        return;
      }
      if (c === "$" && source[i + 1] === "{") {
        i += 2;
        push("str", text);
        braces.push("tpl");
        return;
      }
      if (c === "\n") line += 1;
      text += c;
      i += 1;
    }
  }
  while (i < source.length) {
    const c = source[i];
    if (c === "\n") {
      line += 1;
      i += 1;
    } else if (/\s/.test(c)) {
      i += 1;
    } else if (c === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
    } else if (c === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end === -1 ? source.length : end + 2;
      for (let k = i; k < stop; k += 1) if (source[k] === "\n") line += 1;
      i = stop;
    } else if (c === '"' || c === "'") {
      let text = "";
      i += 1;
      while (i < source.length && source[i] !== c) {
        if (source[i] === "\\") {
          text += source[i + 1];
          i += 2;
        } else {
          text += source[i];
          i += 1;
        }
      }
      i += 1;
      push("str", text);
    } else if (c === "`") {
      i += 1;
      readTemplate();
    } else if (c === "}" && braces[braces.length - 1] === "tpl") {
      braces.pop();
      i += 1;
      readTemplate();
    } else if (isIdStart(c)) {
      let k = i;
      while (k < source.length && isIdPart(source[k])) k += 1;
      push("id", source.slice(i, k));
      i = k;
    } else if (/[0-9]/.test(c)) {
      let k = i;
      while (k < source.length && /[\w.]/.test(source[k])) k += 1;
      push("num", source.slice(i, k));
      i = k;
    } else if (c === "/") {
      const prev = tokens[tokens.length - 1];
      const regexAllowed =
        prev === undefined ||
        (prev.t === "p" && ![")", "]", "}"].includes(prev.v)) ||
        (prev.t === "id" && KEYWORDS_BEFORE_REGEX.has(prev.v));
      if (!regexAllowed) {
        push("p", "/");
        i += 1;
        continue;
      }
      let k = i + 1;
      let inClass = false;
      while (k < source.length && (source[k] !== "/" || inClass) && source[k] !== "\n") {
        if (source[k] === "\\") k += 1;
        else if (source[k] === "[") inClass = true;
        else if (source[k] === "]") inClass = false;
        k += 1;
      }
      let flagEnd = k + 1;
      while (flagEnd < source.length && /[a-z]/.test(source[flagEnd])) flagEnd += 1;
      push("re", source.slice(i, k + 1), { flags: source.slice(k + 1, flagEnd) });
      i = flagEnd;
    } else {
      if (c === "{") braces.push("{");
      if (c === "}") braces.pop();
      push("p", c);
      i += 1;
    }
  }
  return tokens;
}

const UNSUPPORTED_MODULES = new Set(["child_process", "cluster", "domain", "readline", "v8", "vm"]);
const ARRAY_STATICS = new Set(["isArray", "from", "of", "fromAsync"]);
const NUMBER_STATICS = new Set(["isFinite", "isInteger", "isNaN", "isSafeInteger", "parseFloat", "parseInt", "EPSILON", "MAX_SAFE_INTEGER", "MIN_SAFE_INTEGER", "MAX_VALUE", "MIN_VALUE", "POSITIVE_INFINITY", "NEGATIVE_INFINITY", "NaN"]);
const FS_ALLOWED = new Set(["accessSync", "constants", "lstatSync", "readFileSync", "statSync"]);
const PROCESS_ALLOWED = new Set(["hrTime", "nextTick", "version", "versions"]);
const REGEXP_PROPERTIES = new Set(["flags", "global", "ignoreCase", "multiline", "source", "sticky", "unicode", "lastIndex", "dotAll", "hasIndices"]);
const WHOLE_BANNED = { BigInt: "bigint", Proxy: "proxy", Reflect: "reflect", WeakSet: "weakset" };
const POST_NODE_10_GLOBALS = new Set(["fetch", "AbortController", "TextEncoder", "TextDecoder", "structuredClone", "queueMicrotask", "globalThis"]);
const POST_NODE_10_METHODS = new Set(["flat", "flatMap", "matchAll", "replaceAll", "at"]);
const RECEIVERS = new Set(["Math", "Array", "Number", "Object", "Promise", "process"]);

// The rule a `receiver.member` access breaks, or null.
function memberRule(receiver, member) {
  if (receiver === "Math") return "math";
  if (receiver === "Array") return ARRAY_STATICS.has(member) ? "array-static" : null;
  if (receiver === "Number") return NUMBER_STATICS.has(member) ? "number-static" : null;
  if (receiver === "Object") return member === "fromEntries" || member === "hasOwn" ? "post-node-10" : null;
  if (receiver === "Promise") return member === "allSettled" || member === "any" ? "post-node-10" : null;
  if (receiver === "process") return PROCESS_ALLOWED.has(member) ? null : "process-member";
  if (receiver === "module:fs") return FS_ALLOWED.has(member) ? null : "fs-member";
  if (receiver === "module:http" || receiver === "module:https") return member === "createServer" || member === "Server" ? "http-server" : null;
  if (receiver === "module:http2") return ["createServer", "createSecureServer", "Server"].includes(member) ? "http-server" : null;
  if (receiver === "module:util") return member === "TextEncoder" || member === "TextDecoder" ? "util-text-codec" : null;
  if (receiver === "module:crypto") return ["createDiffieHellman", "createDiffieHellmanGroup", "createECDH"].includes(member) ? "crypto-unsupported" : null;
  if (receiver === "module:dns") return member === "promises" ? "dns-unsupported" : null;
  return null;
}

export function scanSource(source, file) {
  const tokens = lex(source);
  const findings = [];
  const skip = new Set();
  const alias = new Map();
  const regexVars = new Set();
  const flag = (token, rule, detail) => findings.push({ file, line: token.line, rule, detail });
  const at = (index) => tokens[index] || { t: "end", v: "" };
  const isP = (index, v) => at(index).t === "p" && at(index).v === v;

  // What the token run starting at `index` names: a receiver, `global.Receiver`, `require("mod")` or an alias.
  function resolve(index) {
    const token = at(index);
    if (token.t !== "id") return null;
    if ((token.v === "global" || token.v === "globalThis") && isP(index + 1, ".") && at(index + 2).t === "id" && RECEIVERS.has(at(index + 2).v)) {
      return { receiver: at(index + 2).v, length: 3 };
    }
    if (token.v === "require" && isP(index + 1, "(") && at(index + 2).t === "str" && isP(index + 3, ")")) {
      return { receiver: "module:" + at(index + 2).v, length: 4 };
    }
    if (alias.has(token.v)) return { receiver: alias.get(token.v), length: 1 };
    if (RECEIVERS.has(token.v) && !isP(index - 1, ".")) return { receiver: token.v, length: 1 };
    return null;
  }

  // Pass 1: aliases and regexp variables, repeated so an alias of an alias resolves.
  for (let pass = 0; pass < 3; pass += 1) {
    for (let i = 0; i < tokens.length; i += 1) {
      if (!(at(i).t === "id" && ["const", "let", "var"].includes(at(i).v))) continue;
      if (at(i + 1).t === "id" && isP(i + 2, "=")) {
        const name = at(i + 1).v;
        const rhs = resolve(i + 3);
        if (rhs && !isP(i + 3 + rhs.length, ".") && !isP(i + 3 + rhs.length, "[")) {
          alias.set(name, rhs.receiver);
          skip.add(i + 1);
          for (let k = 0; k < rhs.length; k += 1) skip.add(i + 3 + k);
        } else if (at(i + 3).t === "re" || (at(i + 3).v === "new" && at(i + 4).v === "RegExp")) {
          regexVars.add(name);
        }
      } else if (isP(i + 1, "{")) {
        let close = i + 2;
        while (close < tokens.length && !isP(close, "}")) close += 1;
        if (!isP(close + 1, "=")) continue;
        const rhs = resolve(close + 2);
        if (!rhs || isP(close + 2 + rhs.length, ".")) continue;
        for (let k = 0; k < rhs.length; k += 1) skip.add(close + 2 + k);
        for (let k = i + 2; k < close; k += 1) if (at(k).t === "id") skip.add(k);
        if (pass > 0) continue;
        for (let k = i + 2; k < close; k += 1) {
          const entry = at(k);
          if (entry.t !== "id" || at(k - 1).v === ":" || at(k - 1).v === "=") continue;
          const rule = memberRule(rhs.receiver, entry.v);
          if (rule) flag(entry, rule, `${rhs.receiver} member ${entry.v} reached by destructuring`);
        }
      }
    }
  }

  // Pass 2: every use.
  for (let i = 0; i < tokens.length; i += 1) {
    const token = at(i);
    const afterDot = isP(i - 1, ".");
    if (token.t === "re") {
      if (/[uy]/.test(token.flags)) flag(token, "regexp-flag", `regular expression flag in ${token.v}${token.flags}`);
      if (isP(i + 1, ".") && REGEXP_PROPERTIES.has(at(i + 2).v)) flag(token, "regexp-property", `RegExp.${at(i + 2).v}`);
      continue;
    }
    if (token.t === "str" && at(i - 1).v === "," && isP(i - 3, "(") && at(i - 4).v === "RegExp" && at(i - 5).v === "new" && /[uy]/.test(token.v)) {
      flag(token, "regexp-flag", `RegExp constructor flags ${token.v}`);
    }
    if (token.t === "num" && /^\d+n$/.test(token.v)) flag(token, "bigint", "BigInt literal " + token.v);
    if (token.t !== "id") continue;
    if (afterDot) {
      if (POST_NODE_10_METHODS.has(token.v) && isP(i + 1, "(")) flag(token, "post-node-10", `.${token.v}() arrived after Node 10.18.1`);
      continue;
    }
    if (isP(i + 1, ":") && (isP(i - 1, "{") || isP(i - 1, ","))) continue;
    if (Object.prototype.hasOwnProperty.call(WHOLE_BANNED, token.v)) {
      flag(token, WHOLE_BANNED[token.v], `${token.v} is unsupported`);
      continue;
    }
    if (POST_NODE_10_GLOBALS.has(token.v) && !(at(i - 1).v === "function")) {
      flag(token, "post-node-10", `${token.v} arrived after Node 10.18.1`);
      continue;
    }
    if (regexVars.has(token.v) && isP(i + 1, ".") && REGEXP_PROPERTIES.has(at(i + 2).v)) {
      flag(token, "regexp-property", `RegExp.${at(i + 2).v} on ${token.v}`);
      continue;
    }
    if (token.v === "require" && isP(i + 1, "(")) {
      const arg = at(i + 2);
      if (arg.t !== "str" || !isP(i + 3, ")")) {
        flag(token, "dynamic-require", "require with a computed argument cannot be scanned");
        continue;
      }
      if (arg.v.startsWith("node:")) flag(token, "node-prefix-module", `${arg.v} needs a Node newer than 10.18.1`);
      else if (UNSUPPORTED_MODULES.has(arg.v)) flag(token, "unsupported-module", `${arg.v} is an unsupported module`);
    }
    if (skip.has(i)) continue;
    const named = resolve(i);
    if (!named) continue;
    const next = i + named.length;
    if (isP(next, ".") && at(next + 1).t === "id") {
      const rule = memberRule(named.receiver, at(next + 1).v);
      if (rule) flag(token, rule, `${named.receiver.replace("module:", "")}.${at(next + 1).v}`);
    } else if (isP(next, "[")) {
      const member = at(next + 1);
      const rule = member.t === "str" && isP(next + 2, "]") ? memberRule(named.receiver, member.v) : memberRule(named.receiver, "<computed>");
      if (rule && (member.t === "str" || named.receiver === "Math" || named.receiver === "process" || named.receiver.startsWith("module:fs"))) {
        flag(token, rule, `${named.receiver.replace("module:", "")}[${member.t === "str" ? JSON.stringify(member.v) : "computed"}]`);
      }
    } else if (named.receiver === "Math") {
      flag(token, "math", "Math used as a value");
    }
  }
  return findings;
}

// Every runtime file of the Atlas app: the Functions, and each file a lib package ships (its package.json "files").
export function atlasRuntimeFiles() {
  const files = readdirSync(path.join(APP, "functions"))
    .filter((name) => name.endsWith(".js"))
    .map((name) => path.join(APP, "functions", name));
  const lib = path.join(APP, "lib");
  for (const entry of readdirSync(lib, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifest = path.join(lib, entry.name, "package.json");
    let listed;
    try {
      listed = JSON.parse(readFileSync(manifest, "utf8")).files;
    } catch {
      continue;
    }
    for (const name of listed) if (name.endsWith(".js")) files.push(path.join(lib, entry.name, name));
  }
  return files.sort();
}
