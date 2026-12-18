"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createRequire } = require("module");
const { spawnSync } = require("child_process");

const APP = path.resolve(__dirname, "../..");
const LIB = path.join(APP, "lib");
const SCRIPT = path.join(APP, "scripts/assembleNodeModules.js");
const FUNCTION_FILES = ["advisor", "brief", "deadman", "deliver", "gate", "reconcile", "sweep", "telegramPoll"].map((name) => path.join(APP, "functions", name + ".js"));
const LIMIT_BYTES = 15 * 1024 * 1024;

function libraries() {
  return fs
    .readdirSync(LIB, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(LIB, entry.name, "package.json")))
    .map((entry) => entry.name)
    .sort();
}

function assemble(args) {
  return spawnSync(process.execPath, [SCRIPT].concat(args), { encoding: "utf8" });
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "mongodbot-assemble-"));
}

function walk(dir) {
  const out = [];
  fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full).forEach((file) => out.push(file));
    else out.push(full);
  });
  return out.sort();
}

function requiredNames(source) {
  const names = [];
  const pattern = /const (\w+) = require\("(mongodbot-[a-z]+)"\);/g;
  let match;
  while ((match = pattern.exec(source))) names.push({ variable: match[1], name: match[2] });
  return names;
}

const root = fs.realpathSync(tmpDir());
const out = path.join(root, "functions", "node_modules");
const run = assemble(["--out", out]);

test("assembly script exits 0 and fills the output directory", () => {
  assert.strictEqual(run.status, 0, run.stdout + run.stderr);
  assert.ok(fs.existsSync(out));
});

test("each lib is a package named mongodbot-<dir> with a main entry and a files list that holds no test file", () => {
  assert.deepStrictEqual(libraries(), ["deadman", "deliver", "gate", "invoke", "poll", "reconcile", "telegram"]);
  libraries().forEach((dir) => {
    const pkg = JSON.parse(fs.readFileSync(path.join(LIB, dir, "package.json"), "utf8"));
    assert.strictEqual(pkg.name, "mongodbot-" + dir);
    assert.strictEqual(pkg.main, "index.js");
    assert.ok(pkg.files.includes("index.js"));
    pkg.files.forEach((file) => {
      assert.ok(fs.existsSync(path.join(LIB, dir, file)), dir + " lists a missing file " + file);
      assert.ok(!/\.test\.js$|[Ss]upport\.js$|Scenario\.js$/.test(file), dir + " ships a test file " + file);
    });
  });
});

test("every require(\"mongodbot-*\") in functions/*.js resolves from the assembled functions/node_modules, and every member a Function calls is exported", () => {
  const probe = createRequire(path.join(root, "functions", "probe.js"));
  const seen = new Set();
  FUNCTION_FILES.forEach((file) => {
    const source = fs.readFileSync(file, "utf8");
    const required = requiredNames(source);
    assert.ok(required.length > 0, file);
    required.forEach(({ variable, name }) => {
      seen.add(name);
      assert.ok(probe.resolve(name).startsWith(out + path.sep), name + " resolved outside the assembled directory");
      const loaded = probe(name);
      const members = new Set();
      const use = new RegExp("\\b" + variable + "\\.(\\w+)", "g");
      let match;
      while ((match = use.exec(source))) members.add(match[1]);
      members.forEach((member) => assert.strictEqual(typeof loaded[member], "function", file + ": " + name + "." + member + " is not exported"));
    });
  });
  assert.deepStrictEqual(Array.from(seen).sort(), libraries().map((dir) => "mongodbot-" + dir).sort());
});

test("the output holds each package's package.json and listed files only", () => {
  libraries().forEach((dir) => {
    const pkg = JSON.parse(fs.readFileSync(path.join(LIB, dir, "package.json"), "utf8"));
    const got = walk(path.join(out, "mongodbot-" + dir)).map((file) => path.relative(path.join(out, "mongodbot-" + dir), file));
    const want = pkg.files.concat("package.json").concat(pkg.files.filter((file) => file.endsWith(".json")).map((file) => file.slice(0, -2)));
    assert.deepStrictEqual(got, Array.from(new Set(want)).sort());
  });
});

test("result schema: the JSON is byte-identical to the source, and a JS module twin carries the same object", () => {
  const source = fs.readFileSync(path.join(LIB, "reconcile/result.schema.json"));
  const copied = fs.readFileSync(path.join(out, "mongodbot-reconcile/result.schema.json"));
  assert.ok(source.equals(copied));
  const twin = createRequire(path.join(root, "functions", "probe.js"))("mongodbot-reconcile/result.schema.js");
  assert.deepStrictEqual(twin, JSON.parse(source.toString("utf8")));
});

// The seam: reconcileCore.js must load the schema as "./result.schema", so the assembled package takes the .js twin and never needs the hosted runtime to load .json.
function loadWithoutJsonLoader(nodeModules) {
  const script =
    'var path = require("path"); var asm = path.join(process.argv[1], "mongodbot-reconcile");' +
    'process.stdout.write(path.basename(require.resolve("./result.schema", { paths: [asm] })) + " ");' +
    'require.extensions[".json"] = function () { throw new Error("json loader disabled"); };' +
    'var r = require(asm); process.stdout.write(typeof r.runReconcile + " " + typeof r.createValidator);';
  return spawnSync(process.execPath, ["-e", script, nodeModules], { encoding: "utf8" });
}

test("seam: the assembled mongodbot-reconcile loads with the .json loader disabled, through the .js twin", () => {
  const loaded = loadWithoutJsonLoader(out);
  assert.strictEqual(loaded.status, 0, loaded.stdout + loaded.stderr);
  assert.strictEqual(loaded.stdout, "result.schema.js function function");
});

test("seam: reverting reconcileCore.js line 3 to require(\"./result.schema.json\") turns the seam check red", () => {
  const lib = path.join(tmpDir(), "lib");
  fs.cpSync(LIB, lib, { recursive: true });
  const core = path.join(lib, "reconcile/reconcileCore.js");
  const source = fs.readFileSync(core, "utf8");
  assert.ok(source.includes('require("./result.schema");'), "reconcileCore.js:3 is no longer the require without extension");
  fs.writeFileSync(core, source.replace('require("./result.schema");', 'require("./result.schema.json");'));
  const reverted = path.join(tmpDir(), "node_modules");
  assert.strictEqual(assemble(["--lib", lib, "--out", reverted]).status, 0);
  const loaded = loadWithoutJsonLoader(reverted);
  assert.notStrictEqual(loaded.status, 0);
  assert.match(loaded.stderr, /json loader disabled/);
});

test("the assembled tree is under 15 MB", () => {
  const bytes = walk(out).reduce((sum, file) => sum + fs.statSync(file).size, 0);
  assert.ok(bytes < LIMIT_BYTES, bytes + " bytes");
  assert.match(run.stdout, /bytes/);
});

test("no assembled file has a name the App Services config reserves (reference/config)", () => {
  walk(out).forEach((file) => assert.ok(!["stitch.json", "config.json", "root_config.json", "app_config.json"].includes(path.basename(file)), file));
});

test("a second run changes nothing", () => {
  const before = walk(out).map((file) => file + ":" + fs.readFileSync(file).toString("hex"));
  const again = assemble(["--out", out]);
  assert.strictEqual(again.status, 0, again.stderr);
  assert.deepStrictEqual(walk(out).map((file) => file + ":" + fs.readFileSync(file).toString("hex")), before);
});

function fixtureLib(pkg, files) {
  const lib = path.join(tmpDir(), "lib");
  fs.mkdirSync(path.join(lib, "demo"), { recursive: true });
  fs.writeFileSync(path.join(lib, "demo", "package.json"), JSON.stringify(pkg));
  Object.keys(files).forEach((name) => fs.writeFileSync(path.join(lib, "demo", name), files[name]));
  return lib;
}

test("failure paths: a wrong package name, a missing listed file and a missing main each exit non-zero and name the problem", () => {
  const good = { name: "mongodbot-demo", main: "index.js", files: ["index.js"] };
  const cases = [
    [Object.assign({}, good, { name: "demo" }), { "index.js": "" }, /name/],
    [Object.assign({}, good, { files: ["index.js", "gone.js"] }), { "index.js": "" }, /gone\.js/],
    [Object.assign({}, good, { files: ["other.js"] }), { "other.js": "" }, /main/],
  ];
  cases.forEach(([pkg, files, message]) => {
    const failed = assemble(["--lib", fixtureLib(pkg, files), "--out", path.join(tmpDir(), "node_modules")]);
    assert.notStrictEqual(failed.status, 0);
    assert.match(failed.stderr, message);
  });
  const ok = assemble(["--lib", fixtureLib(good, { "index.js": "" }), "--out", path.join(tmpDir(), "node_modules")]);
  assert.strictEqual(ok.status, 0, ok.stderr);
});

function snapshot(dir) {
  return fs.existsSync(dir) ? walk(dir).map((file) => path.relative(dir, file) + ":" + fs.readFileSync(file).toString("hex")) : null;
}

function twoPackageLib(second) {
  const lib = path.join(tmpDir(), "lib");
  ["aaa", "zzz"].forEach((name) => {
    fs.mkdirSync(path.join(lib, name), { recursive: true });
    fs.writeFileSync(path.join(lib, name, "index.js"), "module.exports = {};\n");
    fs.writeFileSync(path.join(lib, name, "package.json"), JSON.stringify({ name: "mongodbot-" + name, main: "index.js", files: ["index.js"] }));
  });
  if (second) second(lib);
  return lib;
}

test("assembly: a stale package from an earlier run does not survive", () => {
  const target = path.join(tmpDir(), "node_modules");
  fs.mkdirSync(path.join(target, "mongodbot-old"), { recursive: true });
  fs.writeFileSync(path.join(target, "mongodbot-old", "index.js"), "module.exports = 1;\n");
  const ran = assemble(["--lib", twoPackageLib(), "--out", target]);
  assert.strictEqual(ran.status, 0, ran.stderr);
  assert.deepStrictEqual(fs.readdirSync(target).sort(), ["mongodbot-aaa", "mongodbot-zzz"]);
  assert.strictEqual(fs.existsSync(target + ".assembling"), false);
});

test("assembly: a package that fails validation leaves no partial output and the previous output untouched", () => {
  const lib = twoPackageLib((dir) => fs.writeFileSync(path.join(dir, "zzz", "package.json"), JSON.stringify({ name: "mongodbot-zzz", main: "index.js", files: ["index.js", "gone.js"] })));
  const fresh = path.join(tmpDir(), "node_modules");
  const failed = assemble(["--lib", lib, "--out", fresh]);
  assert.notStrictEqual(failed.status, 0);
  assert.match(failed.stderr, /gone\.js/);
  assert.strictEqual(fs.existsSync(fresh), false, "aaa was written before zzz failed");
  assert.strictEqual(fs.existsSync(fresh + ".assembling"), false);
  const earlier = path.join(tmpDir(), "node_modules");
  fs.mkdirSync(path.join(earlier, "mongodbot-old"), { recursive: true });
  fs.writeFileSync(path.join(earlier, "mongodbot-old", "index.js"), "module.exports = 1;\n");
  const before = snapshot(earlier);
  assert.notStrictEqual(assemble(["--lib", lib, "--out", earlier]).status, 0);
  assert.deepStrictEqual(snapshot(earlier), before);
});

test("assembly: a size failure writes nothing", () => {
  const lib = twoPackageLib((dir) => {
    fs.writeFileSync(path.join(dir, "zzz", "big.js"), "x".repeat(LIMIT_BYTES));
    fs.writeFileSync(path.join(dir, "zzz", "package.json"), JSON.stringify({ name: "mongodbot-zzz", main: "index.js", files: ["index.js", "big.js"] }));
  });
  const target = path.join(tmpDir(), "node_modules");
  const failed = assemble(["--lib", lib, "--out", target]);
  assert.notStrictEqual(failed.status, 0);
  assert.match(failed.stderr, /15 MB/);
  assert.strictEqual(fs.existsSync(target), false);
});

test("assembly: a files entry in a subdirectory is copied, and one that escapes the package fails with a message", () => {
  const nested = twoPackageLib((dir) => {
    fs.mkdirSync(path.join(dir, "zzz", "sub"));
    fs.writeFileSync(path.join(dir, "zzz", "sub", "dep.js"), "module.exports = 2;\n");
    fs.writeFileSync(path.join(dir, "zzz", "package.json"), JSON.stringify({ name: "mongodbot-zzz", main: "index.js", files: ["index.js", "sub/dep.js"] }));
  });
  const target = path.join(tmpDir(), "node_modules");
  const ran = assemble(["--lib", nested, "--out", target]);
  assert.strictEqual(ran.status, 0, ran.stderr);
  assert.strictEqual(fs.readFileSync(path.join(target, "mongodbot-zzz", "sub", "dep.js"), "utf8"), "module.exports = 2;\n");
  const escaping = twoPackageLib((dir) => fs.writeFileSync(path.join(dir, "zzz", "package.json"), JSON.stringify({ name: "mongodbot-zzz", main: "index.js", files: ["index.js", "../aaa/index.js"] })));
  const failed = assemble(["--lib", escaping, "--out", path.join(tmpDir(), "node_modules")]);
  assert.notStrictEqual(failed.status, 0);
  assert.match(failed.stderr, /inside the package/);
  assert.doesNotMatch(failed.stderr, /at .*\(node:/);
  const missingDir = twoPackageLib((dir) => fs.writeFileSync(path.join(dir, "zzz", "package.json"), JSON.stringify({ name: "mongodbot-zzz", main: "index.js", files: ["index.js", "nope/dep.js"] })));
  const missing = assemble(["--lib", missingDir, "--out", path.join(tmpDir(), "node_modules")]);
  assert.notStrictEqual(missing.status, 0);
  assert.match(missing.stderr, /nope\/dep\.js/);
  assert.doesNotMatch(missing.stderr, /ENOENT|at .*\(node:/);
});

test("assembly: a missing value for --out or --lib, an unknown option, and an output not named node_modules each fail with a usage or reason line", () => {
  const lib = twoPackageLib();
  [["--out"], ["--lib"], ["--lib", lib, "--out"], ["--out", "--lib", lib], ["--bogus", "x"]].forEach((args) => {
    const failed = assemble(args);
    assert.notStrictEqual(failed.status, 0, args.join(" "));
    assert.match(failed.stderr, /usage: node scripts\/assembleNodeModules\.js/);
    assert.doesNotMatch(failed.stderr, /TypeError|at .*\(node:/);
  });
  const careful = path.join(tmpDir(), "precious");
  fs.mkdirSync(careful);
  fs.writeFileSync(path.join(careful, "keep.txt"), "keep");
  const refused = assemble(["--lib", lib, "--out", careful]);
  assert.notStrictEqual(refused.status, 0);
  assert.match(refused.stderr, /node_modules/);
  assert.strictEqual(fs.readFileSync(path.join(careful, "keep.txt"), "utf8"), "keep");
});

test("functions/ has no package.json and the assembled directory is git-ignored", () => {
  assert.strictEqual(fs.existsSync(path.join(APP, "functions/package.json")), false);
  assert.match(fs.readFileSync(path.join(APP, ".gitignore"), "utf8"), /^functions\/node_modules\/$/m);
});

// Documented as unsupported or Node-newer-than-10.18.1 (Atlas Functions JavaScript support).
const UNSUPPORTED = [
  /\bBigInt\b/,
  /\bProxy\b/,
  /\bReflect\b/,
  /\bWeakSet\b/,
  /\bArray\s*\.\s*(?:isArray|from|of)\b/,
  /\bNumber\s*\.\s*(?:isFinite|isInteger|isNaN|isSafeInteger|parseFloat|parseInt|EPSILON|MAX_SAFE_INTEGER|MIN_SAFE_INTEGER)\b/,
  /\bMath\s*\.\s*[A-Za-z_$][\w$]*/,
  /require\s*\(\s*['"](?:child_process|cluster|domain|readline|v8|vm)['"]\s*\)/,
  /\butil\s*\.\s*Text(?:Encoder|Decoder)\b/,
  /\bcrypto\s*\.\s*create(?:DiffieHellman|DiffieHellmanGroup|ECDH)\b/,
  /\bhttps?\s*\.\s*(?:createServer|Server)\b/,
];

test("the unsupported-API scan flags a sample and finds nothing in the assembled runtime files or the Functions", () => {
  assert.ok(UNSUPPORTED.some((shape) => shape.test("const x = Array.isArray(y);")));
  assert.ok(UNSUPPORTED.some((shape) => shape.test("Math.floor(1.5)")));
  assert.ok(!UNSUPPORTED.some((shape) => shape.test("Object.prototype.toString.call(value)")));
  walk(out)
    .filter((file) => file.endsWith(".js"))
    .concat(FUNCTION_FILES)
    .forEach((file) => {
      const source = fs.readFileSync(file, "utf8");
      UNSUPPORTED.forEach((shape) => assert.ok(!shape.test(source), file + " matches " + shape));
    });
});

test("the gate lib defines isArray and SEVERITY_RANK once, in a shared module its package ships", () => {
  const gate = path.join(LIB, "gate");
  const sources = fs
    .readdirSync(gate)
    .filter((name) => name.endsWith(".js") && !/\.test\.js$|[Ss]upport\.js$/.test(name))
    .map((name) => ({ name, source: fs.readFileSync(path.join(gate, name), "utf8") }));
  const defining = (pattern) => sources.filter((entry) => pattern.test(entry.source)).map((entry) => entry.name);
  assert.deepStrictEqual(defining(/^function isArray\(/m), ["gateShared.js"]);
  assert.deepStrictEqual(defining(/^const SEVERITY_RANK = /m), ["gateShared.js"]);
  assert.ok(JSON.parse(fs.readFileSync(path.join(gate, "package.json"), "utf8")).files.includes("gateShared.js"));
});
