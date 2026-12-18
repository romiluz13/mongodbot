import assert from "node:assert";
import test from "node:test";

import { atlasRuntimeFiles, scanSource } from "./sourceScan.mjs";

const rules = (source) => scanSource(source, "planted.js").map((finding) => finding.rule);

test("planted dot access to each unsupported built-in is caught", () => {
  assert.deepStrictEqual(rules("const a = Math.floor(1.5);"), ["math"]);
  assert.deepStrictEqual(rules("if (Array.isArray(x)) {}"), ["array-static"]);
  assert.deepStrictEqual(rules("Number.isInteger(3);"), ["number-static"]);
  assert.deepStrictEqual(rules("new Proxy({}, {});"), ["proxy"]);
  assert.deepStrictEqual(rules("Reflect.get(o, 'k');"), ["reflect"]);
  assert.deepStrictEqual(rules("new WeakSet();"), ["weakset"]);
  assert.deepStrictEqual(rules("BigInt(1);"), ["bigint"]);
  assert.deepStrictEqual(rules("const n = 10n;"), ["bigint"]);
});

test("planted bracket access is caught", () => {
  assert.deepStrictEqual(rules('const a = Math["floor"](1.5);'), ["math"]);
  assert.deepStrictEqual(rules("const a = Array['isArray'](x);"), ["array-static"]);
  assert.deepStrictEqual(rules('Number["isNaN"](x);'), ["number-static"]);
  assert.deepStrictEqual(rules('const fs = require("fs"); fs["writeFileSync"]("a", "b");'), ["fs-member"]);
});

test("planted alias access is caught: a const alias, an alias of an alias, a destructured member and a global alias", () => {
  assert.deepStrictEqual(rules("const M = Math;\nconst a = M.floor(1.5);"), ["math"]);
  assert.deepStrictEqual(rules("const M = Math; const N = M; N.max(1, 2);"), ["math"]);
  assert.deepStrictEqual(rules("const { isArray } = Array;\nisArray(x);"), ["array-static"]);
  assert.deepStrictEqual(rules("const { floor: fl } = Math;\nfl(1.5);"), ["math"]);
  assert.deepStrictEqual(rules("const M = global.Math; M.min(1, 2);"), ["math"]);
  assert.deepStrictEqual(rules("const A = Array;\nA['from']([]);"), ["array-static"]);
  assert.deepStrictEqual(rules("const p = process; p.exit(1);"), ["process-member"]);
});

test("planted unsupported modules and partial-module members are caught", () => {
  assert.deepStrictEqual(rules('const cp = require("child_process");'), ["unsupported-module"]);
  assert.deepStrictEqual(rules("const vm = require('vm');"), ["unsupported-module"]);
  assert.deepStrictEqual(rules('require("node:fs");'), ["node-prefix-module"]);
  assert.deepStrictEqual(rules('const fs = require("fs"); fs.readFile("a", () => {});'), ["fs-member"]);
  assert.deepStrictEqual(rules('const f = require("fs"); const t = f.readFileSync("a");'), []);
  assert.deepStrictEqual(rules("process.exit(1);"), ["process-member"]);
  assert.deepStrictEqual(rules("process.env.X;"), ["process-member"]);
  assert.deepStrictEqual(rules("process.nextTick(f);"), []);
  assert.deepStrictEqual(rules('const https = require("https"); https.createServer();'), ["http-server"]);
  assert.deepStrictEqual(rules('const util = require("util"); new util.TextEncoder();'), ["util-text-codec"]);
  assert.deepStrictEqual(rules('const crypto = require("crypto"); crypto.createECDH("x");'), ["crypto-unsupported"]);
  assert.deepStrictEqual(rules("const n = require(name);"), ["dynamic-require"]);
});

test("planted RegExp flags and instance properties are caught", () => {
  assert.deepStrictEqual(rules("const r = /a/u;"), ["regexp-flag"]);
  assert.deepStrictEqual(rules("const r = /a/gy;"), ["regexp-flag"]);
  assert.deepStrictEqual(rules('const r = new RegExp("a", "u");'), ["regexp-flag"]);
  assert.deepStrictEqual(rules("const r = /a/g; const s = r.source;"), ["regexp-property"]);
  assert.deepStrictEqual(rules("const r = /a/g; r.lastIndex = 0;"), ["regexp-property"]);
  assert.deepStrictEqual(rules("const a = 10 / 2 / 5;"), []);
});

test("planted APIs that arrived after Node 10.18.1 are caught (beyond the support page)", () => {
  assert.deepStrictEqual(rules("fetch(url);"), ["post-node-10"]);
  assert.deepStrictEqual(rules("new AbortController();"), ["post-node-10"]);
  assert.deepStrictEqual(rules("Object.fromEntries(x);"), ["post-node-10"]);
  assert.deepStrictEqual(rules("list.flatMap((x) => x);"), ["post-node-10"]);
  assert.deepStrictEqual(rules("s.matchAll(/a/g);"), ["post-node-10"]);
  assert.deepStrictEqual(rules("globalThis.x = 1;"), ["post-node-10"]);
  assert.deepStrictEqual(rules("Promise.allSettled([]);"), ["post-node-10"]);
});

test("supported code and look-alikes are not flagged", () => {
  const clean = [
    '// Math.floor(1.5) in a comment',
    '/* Array.isArray(x) */',
    'const text = "Math.floor and Array.isArray and process.exit";',
    "const tpl = `Math.floor ${1}`;",
    "const o = { Math: 1 };\nconst v = o.Math;",
    "const Mathx = 1; Mathx.floor;",
    'Object.keys({}).forEach((k) => k);',
    'const { a, b } = { a: 1, b: 2 };',
    'const x = [1, 2].includes(1);',
    'const crypto = require("crypto"); crypto.createHash("sha256");',
    'const p = require("path"); p.join("a", "b");',
    "const r = /a/g; r.test('a');",
  ].join("\n");
  assert.deepStrictEqual(scanSource(clean, "clean.js"), []);
});

test("a finding names the file, the line and the rule", () => {
  const [finding] = scanSource("const a = 1;\nconst b = Math.floor(2);", "x.js");
  assert.deepStrictEqual({ file: finding.file, line: finding.line, rule: finding.rule }, { file: "x.js", line: 2, rule: "math" });
});

test("the runtime file list is every function and every file a lib package ships, and holds no test file", () => {
  const files = atlasRuntimeFiles().map((file) => file.replace(/^.*\/atlas-app\//, ""));
  for (const name of ["gate", "telegramPoll", "reconcile", "deliver", "deadman"]) assert.ok(files.includes(`functions/${name}.js`), name);
  for (const name of ["gate/gateCore.js", "invoke/invokeClient.js", "poll/pollCore.js", "reconcile/reconcileCore.js", "reconcile/executionReader.js", "deliver/render.js", "deadman/deadmanCore.js", "telegram/telegramApi.js"]) {
    assert.ok(files.includes(`lib/${name}`), name);
  }
  assert.ok(files.every((file) => !/\.test\.js$|[Ss]upport\.js$|Scenario\.js$/.test(file)), files.join());
});

test("every real atlas-app runtime file scans clean", () => {
  const found = atlasRuntimeFiles().flatMap((file) => scanSource(readText(file), file));
  assert.deepStrictEqual(found, []);
});

test("the scan is not vacuous: planting each unsupported form in every real runtime file is caught in that file", () => {
  const files = atlasRuntimeFiles();
  assert.ok(files.length >= 20, `only ${files.length} runtime files found`);
  const planted = ["\nconst a = Math.floor(1.5);", '\nconst b = Math["floor"](1.5);', "\nconst M = Math;\nM.floor(1.5);"];
  for (const file of files) {
    for (const plant of planted) {
      const rulesFound = scanSource(readText(file) + plant, file).map((finding) => finding.rule);
      assert.deepStrictEqual(rulesFound, ["math"], `${file} with ${JSON.stringify(plant)}`);
    }
  }
});

import { readFileSync } from "node:fs";
function readText(file) {
  return readFileSync(file, "utf8");
}
