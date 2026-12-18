// `node src/setup.mjs` makes sure the state store has its indexes. For a move to a new checkout,
// `node src/setup.mjs --move-env <old .env> <your values file> [--to <new checkout>]` writes the new checkout's .env from
// the owner's own file and refuses when a setting the old one names is missing from it. Only names are compared or shown.
import { chmodSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const SETTING = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;

function plainFile(file) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw new Error(file + (stat ? " is not a plain file" : " does not exist"));
  return readFileSync(file);
}

const settingNames = (text) => new Set(String(text).split("\n").map((line) => SETTING.exec(line)?.[1]).filter(Boolean));

async function moveEnv([old, values, flag, checkout = path.resolve(import.meta.dirname, "../../..")]) {
  if (!old || !values || (flag !== undefined && flag !== "--to")) throw new Error("usage: setup.mjs --move-env <old .env> <your values file> [--to <new checkout>]");
  const given = plainFile(values);
  const present = settingNames(given);
  const needed = [...settingNames(plainFile(old))];
  const missing = needed.filter((name) => !present.has(name));
  if (missing.length > 0) throw new Error(values + " lacks " + missing.join(", ") + ", which " + old + " names. Add them from your own source; nothing was written.");
  const { stackPaths } = await import("./stack.mjs");
  const written = path.join(stackPaths(process.env, { checkout }).source, ".env");
  try {
    writeFileSync(written, given, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code === "EEXIST") throw new Error("there is already a " + written + ": nothing was written");
    throw error;
  }
  chmodSync(written, 0o600);
  process.stdout.write("wrote " + written + " from " + values + ": it names all " + needed.length + " settings of " + old + "\n");
}

async function ensureStore() {
  const { MongoClient } = await import("mongodb");
  const { loadConfig } = await import("./config.mjs");
  const { assertLoopbackStore } = await import("./guard.mjs");
  const { ensureIndexes } = await import("./indexes.mjs");
  const { parseStatus, readStack } = await import("./stack.mjs");
  const config = loadConfig(process.env, undefined, { needSecrets: false });
  const stack = parseStatus(await readStack(), config.stack);
  assertLoopbackStore(stack.mongoUri);
  const client = new MongoClient(stack.mongoUri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  try {
    const { missing } = await ensureIndexes(client.db("mongodbot"));
    if (missing.length > 0) throw new Error("indexes not listed by getIndexes: " + missing.join("; "));
    process.stdout.write("indexes ok in mongodbot\n");
  } finally {
    await client.close();
  }
}

try {
  const [flag, ...rest] = process.argv.slice(2);
  if (flag === "--move-env") await moveEnv(rest);
  else await ensureStore();
} catch (err) {
  process.stderr.write("local setup: " + err.message + "\n");
  process.exit(1);
}
