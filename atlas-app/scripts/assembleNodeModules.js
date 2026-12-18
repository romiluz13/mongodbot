"use strict";

// Assembles functions/node_modules from lib/<name>/package.json "files" lists, so the source stays in lib/.
// Every package is validated before anything is written; the output is then built beside the target and swapped in,
// so a stale package never survives and a failure leaves the previous output untouched.
const fs = require("fs");
const path = require("path");

const LIMIT_BYTES = 15 * 1024 * 1024;
const USAGE = "usage: node scripts/assembleNodeModules.js [--lib <dir>] [--out <dir named node_modules>]";

function fail(message) {
  process.stderr.write("assembleNodeModules: " + message + "\n");
  process.exit(1);
}

function parseArgs(argv) {
  const options = { lib: path.resolve(__dirname, "../lib"), out: path.resolve(__dirname, "../functions/node_modules") };
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i];
    if ((name !== "--lib" && name !== "--out") || argv[i + 1] === undefined || argv[i + 1].startsWith("--")) fail((name || "") + " needs a value\n" + USAGE);
    options[name.slice(2)] = path.resolve(argv[i + 1]);
  }
  return options;
}

const { lib, out } = parseArgs(process.argv.slice(2));
const inside = (child, parent) => child === parent || child.startsWith(parent + path.sep);

if (path.basename(out) !== "node_modules") fail("refusing to empty " + out + ": the output directory must be named node_modules");
if (inside(lib, out) || inside(out, lib)) fail("the output directory and the lib directory must not contain each other");

function plan(dir) {
  const pkgPath = path.join(lib, dir, "package.json");
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  } catch (err) {
    fail(pkgPath + ": cannot read package.json: " + err.message);
  }
  if (pkg.name !== "mongodbot-" + dir) fail(pkgPath + ": name must be mongodbot-" + dir + ", got " + pkg.name);
  if (!Array.isArray(pkg.files) || pkg.files.indexOf(pkg.main) === -1) fail(pkgPath + ": main must be listed in files");
  const entries = [{ to: path.join(pkg.name, "package.json"), from: pkgPath }];
  pkg.files.forEach((file) => {
    if (typeof file !== "string" || path.isAbsolute(file) || path.normalize(file).split(path.sep)[0] === "..") fail(pkgPath + ": files entry must stay inside the package: " + file);
    const from = path.join(lib, dir, file);
    if (!fs.existsSync(from) || !fs.statSync(from).isFile()) fail(pkgPath + ": listed file is missing: " + file);
    entries.push({ to: path.join(pkg.name, file), from });
    if (file.endsWith(".json")) {
      // A JS twin for JSON a module loads with require: the docs do not say the hosted runtime loads .json.
      let data;
      try {
        data = JSON.parse(fs.readFileSync(from, "utf8"));
      } catch (err) {
        fail(from + ": not valid JSON: " + err.message);
      }
      entries.push({ to: path.join(pkg.name, file.slice(0, -2)), text: "module.exports = " + JSON.stringify(data) + ";\n" });
    }
  });
  return entries;
}

const dirs = fs
  .readdirSync(lib, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(lib, entry.name, "package.json")))
  .map((entry) => entry.name)
  .sort();
if (dirs.length === 0) fail("no package.json under " + lib);

const entries = [];
dirs.forEach((dir) => plan(dir).forEach((entry) => entries.push(entry)));
const total = entries.reduce((sum, entry) => sum + (entry.text === undefined ? fs.statSync(entry.from).size : Buffer.byteLength(entry.text)), 0);
if (total >= LIMIT_BYTES) fail("assembled size " + total + " bytes is not under the 15 MB dependency limit; nothing was written");

const staging = out + ".assembling";
try {
  fs.rmSync(staging, { recursive: true, force: true });
  entries.forEach((entry) => {
    const target = path.join(staging, entry.to);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (entry.text === undefined) fs.copyFileSync(entry.from, target);
    else fs.writeFileSync(target, entry.text);
  });
  fs.rmSync(out, { recursive: true, force: true });
  fs.renameSync(staging, out);
} catch (err) {
  fs.rmSync(staging, { recursive: true, force: true });
  fail("write failed: " + err.message);
}
process.stdout.write("assembled " + dirs.length + " packages into " + out + ": " + total + " bytes\n");
