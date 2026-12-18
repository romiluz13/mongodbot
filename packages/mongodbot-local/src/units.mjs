// Writes the systemd user units for the checkout this file is in: `pnpm run local:units`, or with
// `-- --to <directory>` for another folder than the user's unit folder. The samples name no clone: @CHECKOUT@ in them
// becomes this checkout's path. A unit already there is replaced; drop-ins beside it are left alone.
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isWithin, stackPaths } from "./stack.mjs";

const SAMPLES = path.resolve(import.meta.dirname, "../systemd");
const CHECKOUT = path.resolve(import.meta.dirname, "../../..");
// systemd splits a command at spaces and reads quotes, % and $ itself.
const UNSAFE = /[\s%$"'\\]/;

function unitFolder(env) {
  if (!env.XDG_CONFIG_HOME && !env.HOME) throw new Error("HOME is not set, so there is no user unit folder: name one with --to");
  return path.join(env.XDG_CONFIG_HOME || path.join(env.HOME, ".config"), "systemd/user");
}

export function writeUnits({ checkout = CHECKOUT, env = process.env, to = unitFolder(env) } = {}) {
  if (UNSAFE.test(checkout)) throw new Error("this checkout's path cannot go into a unit as it is: " + JSON.stringify(checkout) + ". Keep it under a path without spaces, quotes, %, $ or backslashes.");
  const runnerDir = env.MONGODBOT_LOCAL_DIR;
  if (runnerDir && (!path.isAbsolute(runnerDir) || UNSAFE.test(runnerDir))) throw new Error("MONGODBOT_LOCAL_DIR cannot go into a unit as it is: " + JSON.stringify(runnerDir) + ". Give an absolute path without spaces, quotes, %, $ or backslashes.");
  const node10 = env.NODE10;
  if (node10 && (!path.isAbsolute(node10) || UNSAFE.test(node10))) throw new Error("NODE10 cannot go into a unit as it is: " + JSON.stringify(node10) + ". Give an absolute path without spaces, quotes, %, $ or backslashes.");
  // The units run the checkout on the host.
  if (isWithin(stackPaths(env, { checkout }).root, checkout)) throw new Error(checkout + " is in the stack copy, which the containers can write: write the units from your own checkout");
  mkdirSync(to, { recursive: true });
  const names = readdirSync(SAMPLES).filter((name) => /\.(service|timer)$/.test(name)).sort();
  for (const name of names) {
    const target = path.join(to, name);
    const next = target + ".new-" + process.pid;
    let unit = readFileSync(path.join(SAMPLES, name), "utf8").replaceAll("@CHECKOUT@", checkout);
    if (runnerDir) unit = unit.replace(/^Environment=MONGODBOT_LOCAL_DIR=.*$/m, () => "Environment=MONGODBOT_LOCAL_DIR=" + runnerDir);
    if (node10 && name === "mongodbot-runner.service") unit = unit.replace(/^Environment=MONGODBOT_LOCAL_DIR=.*$/m, (line) => line + "\nEnvironment=NODE10=" + node10);
    writeFileSync(next, unit, { flag: "wx" });
    // Renamed into place, so a link there is replaced and never written through.
    renameSync(next, target);
  }
  return names;
}

function main(argv, env) {
  const args = argv.filter((arg) => arg !== "--");
  if (args.length > 0 && !(args.length === 2 && args[0] === "--to" && path.isAbsolute(args[1]))) throw new Error("usage: pnpm run local:units [-- --to <absolute directory>]");
  const to = args[1] ?? unitFolder(env);
  const names = writeUnits({ env, to });
  process.stdout.write("wrote " + names.join(", ") + " to " + to + " for the checkout " + CHECKOUT + "\nnow run: systemctl --user daemon-reload\n");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    main(process.argv.slice(2), process.env);
  } catch (error) {
    process.stderr.write("local units: " + error.message + "\n");
    process.exit(1);
  }
}
