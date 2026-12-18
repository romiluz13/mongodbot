"use strict";
// Loaded by every command that runs tests (scripts/test-guard.test.mjs holds each to it). Someone runs these tests
// beside their own MongoDBot, so no test reaches this machine's docker, agentengine or systemctl, or the ports a running
// install listens on. A try is refused, and fails the run even when the test swallows the refusal. The Node 10 children
// load this too. Nor does any test reach the real Telegram. Not seen: a script file that calls one of the tools by its path.

const childProcess = require("child_process");
const fs = require("fs");
const Module = require("module");
const net = require("net");
const os = require("os");
const path = require("path");
const util = require("util");
const { URL } = require("url");

const TOOLS = ["docker", "docker-compose", "podman", "agentengine", "systemctl"];
// MongoDB, the playground, the orchestration engine, the runner's gateway and its chat page.
const INSTALL_PORTS = [27117, 3000, 8000, 8790, 8791];
const PREFIX = "mongodbot-test-guard-";
const REFUSED = "refused.log";
const LOCAL_NAME = /^(?:|(?:.+\.)?localhost|localhost6|localhost\.localdomain|ip6-localhost|ip6-loopback|0\.0\.0\.0|::1?|127\.[\d.]+|::ffff:7f[\da-f]{2}:[\da-f]{1,4}|::ffff:0:0)$/;

// One spelling for every way an address can be written, as the URL standard reads it.
function canonicalHost(host) {
  const given = String(host || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  try {
    return new URL("http://" + (given.indexOf(":") === -1 ? given : "[" + given + "]")).hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  } catch (error) {
    return given;
  }
}

function thisMachine(host) {
  const wanted = canonicalHost(host);
  if (LOCAL_NAME.test(wanted) || wanted === canonicalHost(os.hostname())) return true;
  return Object.values(os.networkInterfaces()).some((list) => (list || []).some((entry) => canonicalHost(entry.address) === wanted));
}

// The checkpoint gate needs a real server: it may start and remove its own container, with exactly these commands.
const GATE_CONTAINER = "mongodbot-checkpoint-gate";
const GATE_COMMANDS = [
  ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
  ["info", "--format", "{{.ServerVersion}}"],
  ["run", "-d", "--name", GATE_CONTAINER, "-p", "127.0.0.1:27119:27017", /^mongodb\/mongodb-atlas-local:[\w.-]+$/],
  ["rm", "-f", "-v", GATE_CONTAINER],
];

function real(file) {
  try {
    return fs.realpathSync(file);
  } catch (error) {
    return path.resolve(file);
  }
}

function within(dir, file) {
  const from = path.relative(real(dir), real(file));
  return from !== ".." && !from.startsWith(".." + path.sep) && !path.isAbsolute(from);
}

function install() {
  const inherited = process.env.MONGODBOT_TEST_GUARD;
  const first = !inherited || !fs.existsSync(inherited);
  const dir = first ? fs.mkdtempSync(path.join(os.tmpdir(), PREFIX)) : inherited;
  const log = path.join(dir, REFUSED);
  const record = (what) => fs.appendFileSync(log, what + "\n");

  if (first) {
    for (const tool of TOOLS) fs.writeFileSync(path.join(dir, tool), "#!/bin/sh\necho \"" + tool + " $*\" >> '" + log + "'\necho 'test guard: no test may run " + tool + "' >&2\nexit 97\n", { mode: 0o755 });
    process.on("exit", () => {
      let refused = "";
      try {
        refused = fs.readFileSync(log, "utf8");
      } catch (error) {}
      if (refused) {
        process.stderr.write("test guard: a test reached for what no test may touch, so this run fails:\n" + refused);
        process.exitCode = 1;
      }
      for (const name of TOOLS.concat(REFUSED)) {
        try {
          fs.unlinkSync(path.join(dir, name));
        } catch (error) {}
      }
      try {
        fs.rmdirSync(dir);
      } catch (error) {}
    });
  }

  // What a test wrote itself, in a temporary folder, is its own fake and may run.
  const owned = (file) => within(os.tmpdir(), file) || within(path.dirname(dir), file);
  const withoutStubs = (value) => (value === undefined ? "/usr/bin:/bin" : value).split(path.delimiter).filter((entry) => !path.basename(entry).startsWith(PREFIX));

  // The refusing stand-ins come after a test's own folders and before the machine's, so a shell finds them too.
  function guardedPath(value) {
    const entries = withoutStubs(value);
    const at = entries.findIndex((entry) => !(path.isAbsolute(entry) && owned(entry)));
    entries.splice(at === -1 ? entries.length : at, 0, dir);
    return entries.join(path.delimiter);
  }

  function nodeOptions(value) {
    const kept = (value || "").replace(/--require[ =](?:"[^"]*test-guard\.cjs"|\S*test-guard\.cjs)/g, "").trim();
    return (kept ? kept + " " : "") + "--require " + (/\s/.test(__filename) ? JSON.stringify(__filename) : __filename);
  }

  function guardedEnv(given) {
    const env = Object.assign({}, given || process.env);
    env.PATH = guardedPath(env.PATH);
    env.NODE_OPTIONS = nodeOptions(env.NODE_OPTIONS);
    if (env.MONGODBOT_TEST_GUARD === undefined) env.MONGODBOT_TEST_GUARD = dir;
    // A child keeps the temporary folder, or it would take another one for the place of a test's own fakes.
    if (env.TMPDIR === undefined && process.env.TMPDIR !== undefined) env.TMPDIR = process.env.TMPDIR;
    return env;
  }

  function gateAllows(args) {
    const rest = args[0] === "--host" && /^unix:\/\//.test(args[1]) ? args.slice(2) : args;
    return GATE_COMMANDS.some((shape) => shape.length === rest.length && shape.every((part, at) => (part instanceof RegExp ? part.test(rest[at]) : part === rest[at])));
  }

  function refuse(what) {
    record(what);
    throw new Error("test guard: no test may run " + what);
  }

  const words = (text) => String(text).split(/[\s;&|()"'`=<>{}$,:]+/);
  const toolByPath = (word, cwd) => word.indexOf(path.sep) !== -1 && TOOLS.indexOf(path.basename(word)) !== -1 && !owned(path.resolve(cwd, word));

  // Whatever a command line or the environment given with it names by path, a shell or `env` can run without a look
  // at PATH, so the stand-ins there would not see it. A line that sets PATH itself gets past them with a bare name too.
  function lineGuarded(texts, options, what) {
    const cwd = (options && options.cwd && String(options.cwd)) || process.cwd();
    const given = (options && options.env) || {};
    const values = Object.keys(given).filter((key) => given[key] !== process.env[key]).map((key) => given[key]);
    const named = texts.concat(values).some((text) => words(text).some((word) => toolByPath(word, cwd)));
    const line = texts.join(" ");
    const ownPath = /(?:^|[\s;&|])PATH=|\benv\s+(?:-i|--ignore-environment)\b/.test(line) && words(line).some((word) => TOOLS.indexOf(word) !== -1);
    if (named || ownPath) refuse(what);
  }

  function guarded(file, args, options) {
    const env = guardedEnv(options && options.env);
    const cwd = (options && options.cwd && String(options.cwd)) || process.cwd();
    if (file === "docker" && env.MONGODBOT_TEST_GATE === "checkpoint" && gateAllows(args)) env.PATH = withoutStubs(env.PATH).join(path.delimiter);
    else if (TOOLS.indexOf(path.basename(file)) !== -1 && file.indexOf(path.sep) !== -1 && !owned(path.resolve(cwd, file))) refuse([file].concat(args).join(" "));
    // A Node child loads this guard itself, and its program text may speak of a tool without running it.
    lineGuarded(path.basename(file) === "node" || file === process.execPath ? [] : args, options, [file].concat(args).join(" "));
    return Object.assign({}, options, { env });
  }

  function shellGuarded(command, options) {
    lineGuarded([String(command)], options, command);
    return Object.assign({}, options, { env: guardedEnv(options && options.env) });
  }

  // (file, args?, options?, callback?) as the arguments the original gets.
  function withFile(given) {
    const file = String(given[0]);
    let at = 1;
    const args = Array.isArray(given[at]) ? given[at++] : [];
    let options;
    if (given[at] === undefined || given[at] === null) at += 1;
    else if (typeof given[at] === "object") options = given[at++];
    const checked = options && options.shell ? shellGuarded([file].concat(args).join(" "), options) : guarded(file, args.map(String), options);
    return [given[0], args, checked].concat(Array.prototype.slice.call(given, at));
  }

  function withCommand(given) {
    let at = 1;
    let options;
    if (given[at] === undefined || given[at] === null) at += 1;
    else if (typeof given[at] === "object") options = given[at++];
    return [given[0], shellGuarded(given[0], options)].concat(Array.prototype.slice.call(given, at));
  }

  function wrap(name, shape) {
    const original = childProcess[name];
    const replaced = function () {
      return original.apply(this, shape(arguments));
    };
    const promised = original[util.promisify.custom];
    if (promised) {
      replaced[util.promisify.custom] = function () {
        return promised.apply(this, shape(arguments));
      };
    }
    childProcess[name] = replaced;
  }

  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"]) wrap(name, withFile);
  for (const name of ["exec", "execSync"]) wrap(name, withCommand);
  const fork = childProcess.fork;
  childProcess.fork = function (file, args, options) {
    const list = Array.isArray(args) ? args : [];
    const given = Array.isArray(args) ? options : args;
    return fork.call(this, file, list, Object.assign({}, given, { env: guardedEnv(given && given.env) }));
  };

  function target(given) {
    const first = Array.isArray(given[0]) ? given[0][0] : given[0];
    if (first !== null && typeof first === "object") return first;
    if (typeof first === "string" && Number.isNaN(Number(first))) return { path: first };
    return { port: first, host: typeof given[1] === "string" ? given[1] : "" };
  }

  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function () {
    const to = target(arguments);
    const socketFile = to.path && /(?:docker|podman)\.sock$/.test(to.path) ? to.path : null;
    const install = !to.path && INSTALL_PORTS.indexOf(Number(to.port)) !== -1 && thisMachine(to.host);
    const telegram = !to.path && canonicalHost(to.host) === "api.telegram.org";
    if (!socketFile && !install && !telegram) return connect.apply(this, arguments);
    const what = "connect to " + (socketFile || (to.host || "localhost") + ":" + to.port);
    record(what);
    const error = new Error("test guard: no test may " + what);
    error.code = "ECONNREFUSED";
    process.nextTick(() => this.destroy(error));
    return this;
  };

  if (Module.syncBuiltinESMExports) Module.syncBuiltinESMExports();
  process.env.MONGODBOT_TEST_GUARD = dir;
  process.env.PATH = guardedPath(process.env.PATH);
  process.env.NODE_OPTIONS = nodeOptions(process.env.NODE_OPTIONS);
}

const INSTALLED = Symbol.for("mongodbot.testGuard");
if (!global[INSTALLED]) {
  global[INSTALLED] = true;
  install();
}
