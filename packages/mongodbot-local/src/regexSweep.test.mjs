import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { MASK_REGEXES } from "./stackLog.mjs";
import { scratchDir, timedSweep } from "./testSupport.mjs";
import { GATEWAY_REGEXES } from "./gateway.mjs";
import { RUNNER_REGEXES } from "./runner.mjs";
import { READER_REGEXES } from "./updateEffects.mjs";
import { pathToFileURL } from "node:url";

// The mask's tab rule took 6 seconds on a secret word and 64,000 tabs, and every test before it ended its
// run of tabs in a value, so none saw it. This sweep does not depend on anyone guessing the shape: for EACH regular
// expression of the mask, of the address rule, of the gateway, of the runner's notice and of the update's output readers, it repeats every character and word the
// expressions read, alone and after each name the expressions look for, 64,000 and 128,000 times, ends the text in each of
// several ways, and requires under a second for each.
const URL_OF = (file) => new URL("./" + file, import.meta.url).href;
const LIMIT_MS = 1000;
const SIZES = [64000, 128000];
const TAILS = { "the end": "", "a line end": "\n", "a comma": ",", "a quote": '"', "a value character": "v" };

const CHARACTERS = [" ", "\t", "-", ".", ":", "/", "\\", "%", "=", "@", "_", "a", "1", '"', "'", ",", ";", "&", "}", "\n", "\r\n\r\n"];
const WORDS = [
  ...["pass", "password", "passwd", "secret", "token", "api-key", "api_key", "apikey", "private-key", "private_key", "credential", "authorization", "cookie", "signature"],
  ...["Bearer ", "Basic ", "Cookie: ", "Set-Cookie: ", "authorization: Basic ", "pa-", "al-", "sk-", "eyJ", "eyJaaaaaaaa.", "://", "a://b:", ":\\/\\/", ":\\/\\/a:", "%3A%2F%2F", "%3A%2F%2Fa%3A", "%3A%2F%2Fa%3Ab%25", "%25", "%41", "%2540", "%3A%2F%2Fa%25", "%3A%2F%2F%25"],
  ...["password: ", "password=", "password\t", "password => ", 'password":"', 'password\\":\\"', "password: a b ", "password: a b=c ", "token='"],
  ...["<testcase ", '<testcase a="b" ', 'a="b" ', "MemAvailable: ", "data: ", "1.", "1.1.", "1"],
  ...["The following section contains unverified user data. WARNING: <untrusted-user-data-a>", "The following section contains unverified user data. WARNING: ", "<untrusted-user-data-a>", "\n\n<untrusted-user-data-a>\n", "\n</untrusted-user-data-a>", "\n\nUse the information above "],
];
// What a run of characters follows: the names and openings that each rule starts from.
const OPENINGS = ["password", "secret", "token", "authorization", "Cookie:", "Bearer", "://", "://a:", ":\\/\\/a:", "%3A%2F%2F", "%3A%2F%2Fa%3A", "%3A%2F%2Fa%2540", "eyJaaaaaaaa.", "<testcase", "MemAvailable:", "data:", "1.1"];

const cases = () => {
  const made = [];
  for (const size of SIZES) {
    for (const [tail, end] of Object.entries(TAILS)) {
      for (const unit of [...CHARACTERS, ...WORDS]) made.push([JSON.stringify(unit) + " x" + size + " then " + tail, "", unit, size, end]);
      for (const opening of OPENINGS) for (const unit of CHARACTERS) made.push([JSON.stringify(opening) + " then " + JSON.stringify(unit) + " x" + size + " then " + tail, opening, unit, size, end]);
    }
  }
  return made;
};

const sweep = async (target) => {
  const slow = (await timedSweep(target, cases(), { limitMs: LIMIT_MS })).filter(({ ms }) => !(ms < LIMIT_MS));
  assert.deepStrictEqual(
    slow.map(({ name, ms }) => name + ": " + (ms === Infinity ? "no answer" : Math.round(ms) + " ms")).slice(0, 12),
    [],
    slow.length + " of " + cases().length + " texts took a second or more"
  );
};

test("the sweep times each text alone, reports a text that gives no answer, and goes on with the next", async () => {
  const file = path.join(scratchDir("sweep-"), "target.mjs");
  writeFileSync(file, 'export const run = (text) => { if (text.startsWith("h")) for (;;); };\nexport const RULES = { sticky: /h+$/ };\n');
  const made = [["fast", "", "a", 10, ""], ["hangs", "h", "a", 10, ""], ["fast again", "", "b", 10, ""]];
  const seen = await timedSweep({ module: pathToFileURL(file).href, name: "run" }, made, { limitMs: 200 });
  assert.deepStrictEqual(seen.map(({ name, ms }) => [name, ms < 200 ? "fast" : ms]), [["fast", "fast"], ["hangs", Infinity], ["fast again", "fast"]]);
  const rule = await timedSweep({ module: pathToFileURL(file).href, name: "RULES", key: "sticky" }, made, { limitMs: 200 });
  assert.deepStrictEqual(rule.map(({ ms }) => ms < 200), [true, true, true]);
});

const STACK_LOG = URL_OF("stackLog.mjs");
for (const key of Object.keys(MASK_REGEXES)) test("the mask's " + key + " takes under a second on every shape of 64,000 and 128,000 characters", () => sweep({ module: STACK_LOG, name: "MASK_REGEXES", key }));
test("maskLog takes under a second on every shape of 64,000 and 128,000 characters", () => sweep({ module: STACK_LOG, name: "maskLog" }));
test("lastLines takes under a second on every shape of 64,000 and 128,000 characters", () => sweep({ module: STACK_LOG, name: "lastLines" }));
test("the address rule takes under a second on every shape of 64,000 and 128,000 characters", () => sweep({ module: URL_OF("addressMask.mjs"), name: "ADDRESS_PASSWORD" }));
test("maskAddressPasswords takes under a second on every shape of 64,000 and 128,000 characters", () => sweep({ module: URL_OF("addressMask.mjs"), name: "maskAddressPasswords" }));
const GATEWAY = URL_OF("gateway.mjs");
for (const key of Object.keys(GATEWAY_REGEXES)) test("the gateway's " + key + " takes under a second on every shape of 64,000 and 128,000 characters", () => sweep({ module: GATEWAY, name: "GATEWAY_REGEXES", key }));
const RUNNER = URL_OF("runner.mjs");
for (const key of Object.keys(RUNNER_REGEXES)) test("the runner's " + key + " takes under a second on every shape of 64,000 and 128,000 characters", () => sweep({ module: RUNNER, name: "RUNNER_REGEXES", key }));
test("the notice of a child's exit takes under a second on every shape of 64,000 and 128,000 characters, with and without dropped output", async () => {
  await sweep({ module: RUNNER, name: "noticeOf", lead: [0, 300] });
  await sweep({ module: RUNNER, name: "noticeOf", lead: [5, 300] });
});
// 309 INFO 1: the rule that takes the MCP server's warning block off an answer is cubic on one long line; the function reads a
// bounded part of the answer, so what is swept is the function, whatever the answer.
test("taking the warning block off an answer takes under a second on every shape of 64,000 and 128,000 characters", () => sweep({ module: URL_OF("writeGate.mjs"), name: "forOwner" }));
const EFFECTS = URL_OF("updateEffects.mjs");
for (const key of Object.keys(READER_REGEXES)) test("the update's " + key + " takes under a second on every shape of 64,000 and 128,000 characters, alone", () => sweep({ module: EFFECTS, name: "READER_REGEXES", key }));
test("the readers of the update's output take under a second on every shape of 64,000 and 128,000 characters", async () => {
  await sweep({ module: EFFECTS, name: "failedNodeTests" });
  await sweep({ module: EFFECTS, name: "readMemory" });
  await sweep({ module: EFFECTS, name: "chatVerdict", lead: [200] });
  await sweep({ module: EFFECTS, name: "versionIn" });
});

// A regular expression added to one of these files without a place in the sweep leaves the next shape unseen, as the tab rule
// was. Each file's expressions are counted in its source (strings and comments left out); the sweep above names the ones it
// reaches, and a count that differs is a new expression to add to it. The count sees a regular expression written as a
// literal (also inside a template literal's ${...}, after a closing parenthesis of if/while/for/with and after await, of, in,
// return and the like), as `new RegExp(` or `RegExp(`, and as a string given to match, matchAll or search, which makes one.
const BEFORE_EXPRESSION = new Set(["return", "typeof", "await", "of", "in", "instanceof", "void", "delete", "yield", "case", "else", "do", "throw"]);
const CONTROL_WORDS = new Set(["if", "while", "for", "with"]);
const STRING_TAKERS = new Set(["match", "matchAll", "search"]);
function regexesIn(source) {
  let count = 0;
  let before = "";
  let index = 0;
  let word = "";
  const open = [];
  const readTemplate = () => {
    while (index < source.length) {
      if (source[index] === "\\") index += 2;
      else if (source[index] === "`") {
        index += 1;
        before = "a";
        return;
      } else if (source.startsWith("${", index)) {
        index += 2;
        open.push("${");
        before = "";
        return;
      } else index += 1;
    }
  };
  while (index < source.length) {
    const char = source[index];
    if (source.startsWith("//", index)) index = source.indexOf("\n", index) < 0 ? source.length : source.indexOf("\n", index);
    else if (source.startsWith("/*", index)) index = source.indexOf("*/", index) < 0 ? source.length : source.indexOf("*/", index) + 2;
    else if (char === '"' || char === "'") {
      index += 1;
      while (index < source.length && source[index] !== char) index += source[index] === "\\" ? 2 : 1;
      index += 1;
      before = "a";
      word = "";
    } else if (char === "`") {
      index += 1;
      readTemplate();
    } else if (char === "/" && (before === "" || "(,=:[!&|?{};>+-*%<~^".includes(before))) {
      count += 1;
      index += 1;
      let inClass = false;
      while (index < source.length && (inClass || source[index] !== "/")) {
        if (source[index] === "\\") index += 1;
        else if (source[index] === "[") inClass = true;
        else if (source[index] === "]") inClass = false;
        index += 1;
      }
      index += 1;
      while (/[dgimsuvy]/.test(source[index] ?? "")) index += 1;
      before = "a";
      word = "";
    } else if (/[A-Za-z_$]/.test(char)) {
      const name = /^[\w$]+/.exec(source.slice(index, index + 200))[0];
      const property = before === ".";
      const after = /^\s*(.?)/.exec(source.slice(index + name.length, index + name.length + 100))[1];
      if (name === "RegExp" && after === "(") count += 1;
      if (property && STRING_TAKERS.has(name)) {
        const argument = /^\s*\(\s*(["'`])/.exec(source.slice(index + name.length, index + name.length + 100));
        if (argument) count += 1;
      }
      before = !property && BEFORE_EXPRESSION.has(name) ? "(" : "a";
      word = property ? "" : name;
      index += name.length;
    } else {
      if (char === "(") open.push(CONTROL_WORDS.has(word) ? "(control" : "(");
      if (char === ")") before = open.pop() === "(control" ? "(" : ")";
      else if (char === "}" && open.length > 0 && open[open.length - 1] === "${") {
        open.pop();
        index += 1;
        readTemplate();
        continue;
      } else if (char === "{") {
        open.push("{");
        before = "{";
      } else if (char === "}") {
        open.pop();
        before = "}";
      } else if (!/\s/.test(char)) before = char;
      if (!/\s/.test(char)) word = "";
      index += 1;
    }
  }
  return count;
}

test("the count sees each way a regular expression is written, and no other text", () => {
  const written = {
    "a literal": ["const a = /x+/g;", 1],
    "new RegExp(": ['const a = new RegExp("x+", "g");', 1],
    "RegExp( without new": ['const a = RegExp("x+");', 1],
    "a string given to match": ['const a = text.match("x+");', 1],
    "a string given to matchAll": ["const a = text.matchAll('x+');", 1],
    "a string given to search": ["const a = text?.search(`x+`);", 1],
    "a literal in a template literal": ["const a = `row ${/x+/.test(b) ? 1 : 2} of ${c}`;", 1],
    "a slash in a literal's class": ["const a = /[/]/;", 1],
    "a literal after the parenthesis of an if": ["if (b) /x+/.test(c);", 1],
    "a literal after the parenthesis of a for": ["for (const x of y) /x+/.test(x);", 1],
    "a literal after await": ["const a = await /x+/;", 1],
    "a literal after of": ["for (const m of /x/g.exec(t)) m;", 1],
    "a literal after an operator": ["const a = b + /x/.source;", 1],
    "two together": ["const a = [/x/, RegExp(y), s.match('z')];", 3],
  };
  for (const [name, [code, expected]] of Object.entries(written)) assert.strictEqual(regexesIn(code), expected, name + ": " + code);
  const notRegexes = {
    "a division": "const a = b / c / d;",
    "a division after a parenthesis": "const a = (b + c) / 2;",
    "a division after a bracket and a number": "const a = list[1] / 2 + 4 / 2;",
    "a string with slashes": 'const a = "/x/g" + \'/y/\';',
    "a comment": "// /x/ and RegExp(\n/* /y/ */",
    "a template's text": "const a = `a/b/c ${d} e/f/g`;",
    "a string given to replace or split": 'const a = text.replace("x", "y").split("z");',
    "a match of a name": "const a = text.match(RULE);",
    "a property named of": "const a = b.of / 2;",
  };
  for (const [name, code] of Object.entries(notRegexes)) assert.strictEqual(regexesIn(code), 0, name + ": " + code);
});

test("every regular expression of the five files has its place in the sweep", () => {
  const counted = (file) => regexesIn(readFileSync(new URL("./" + file, import.meta.url), "utf8"));
  assert.strictEqual(counted("stackLog.mjs"), Object.keys(MASK_REGEXES).length, "stackLog.mjs: name each expression in MASK_REGEXES");
  assert.strictEqual(counted("gateway.mjs"), Object.keys(GATEWAY_REGEXES).length, "gateway.mjs: name each expression in GATEWAY_REGEXES");
  assert.strictEqual(counted("runner.mjs"), Object.keys(RUNNER_REGEXES).length, "runner.mjs: name each expression in RUNNER_REGEXES");
  assert.strictEqual(counted("addressMask.mjs"), 1, "addressMask.mjs: the address rule is swept as ADDRESS_PASSWORD");
  // The readers' expressions are named in READER_REGEXES and swept alone above; two more read text no one else writes: the path of
  // the atlas binary (a real path) and the one number the app container's fixed script prints.
  assert.strictEqual(counted("updateEffects.mjs"), Object.keys(READER_REGEXES).length + 2, "updateEffects.mjs: name each expression of the update's readers in READER_REGEXES");
});
