import { parseEnv } from "node:util";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

// The agent's folder here is the checkout's, which no container mounts (docs/adr/0002). The runner still imports nothing
// from it: the write gate's limits are the runner directory's own values.json, and the tool catalogue is a copy pinned there.
export const CATALOGUE_FILE = "mcp-tools.catalogue.json";
const DEFAULT_SCRATCH_DATABASES = ["mongodbot_scratch"];

const named = (value) => typeof value === "string" && value !== "";

// Anything half filled gives undefined, and the gate then refuses every record (writeGate.mjs policyReason).
export function writeScopeOf(gateConfig, scratchDatabases = DEFAULT_SCRATCH_DATABASES) {
  const { groupId: projectId, clusterName, databaseName } = gateConfig ?? {};
  if (![projectId, clusterName, databaseName].every(named) || !Array.isArray(scratchDatabases) || !scratchDatabases.every(named)) return undefined;
  return { target: { projectId, clusterName, databaseName }, scratchDatabases: [...scratchDatabases] };
}

const TARGET_NAMES = { MONGODBOT_PROJECT_ID: "groupId", MONGODBOT_CLUSTER_NAME: "clusterName", MONGODBOT_DATABASE_NAME: "databaseName" };

// The agent reads its watched target from its own .env and the checks and writes read gateConfig. Nothing else
// compares the two. Only the three names are looked at, and no value is repeated.
export function targetMismatch(agentEnv, gateConfig) {
  if (!agentEnv) return undefined;
  const env = parseEnv(agentEnv);
  const differing = Object.entries(TARGET_NAMES).filter(([name, key]) => env[name] && gateConfig?.[key] && env[name] !== gateConfig[key]);
  if (differing.length === 0) return undefined;
  return "the agent and the scheduled checks watch different things: " + differing.map(([name, key]) => name + " in the agent's .env is not gateConfig." + key + " in values.json").join("; ");
}

const hashOf = (text) => createHash("sha256").update(text).digest("hex");

function readIfThere(file) {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function read(agentDir, runnerDir) {
  return { source: path.join(agentDir, CATALOGUE_FILE), pin: path.join(runnerDir, CATALOGUE_FILE), current: readIfThere(path.join(agentDir, CATALOGUE_FILE)), pinned: readIfThere(path.join(runnerDir, CATALOGUE_FILE)) };
}

export function pinMatches({ agentDir, runnerDir }) {
  const { current, pinned } = read(agentDir, runnerDir);
  return pinned === null || (current !== null && hashOf(pinned) === hashOf(current));
}

// Only the updater moves a pin, from the checkout.
export function movePin({ agentDir, runnerDir }) {
  const source = path.join(agentDir, CATALOGUE_FILE);
  const pin = path.join(runnerDir, CATALOGUE_FILE);
  const text = readFileSync(source, "utf8");
  JSON.parse(text);
  mkdirSync(runnerDir, { recursive: true, mode: 0o700 });
  rmSync(pin + ".tmp", { force: true });
  writeFileSync(pin + ".tmp", text, { flag: "wx", mode: 0o600, flush: true });
  renameSync(pin + ".tmp", pin);
  return hashOf(text);
}

// The catalogue decides what the gate may run, so a change is the owner's to accept. Until then the pinned copy stays
// and the runner starts without writes: a runner that exited instead would be restarted for ever and tell nobody.
export function pinnedCatalogue({ agentDir, runnerDir, logger }) {
  const { source, pin, current, pinned } = read(agentDir, runnerDir);
  if (pinned === null) {
    if (current === null) throw new Error("there is no tool catalogue at " + source);
    writeFileSync(pin, current, { flag: "wx", mode: 0o600, flush: true });
    logger?.log("catalogue", { note: "pinned the tool catalogue in the runner directory, sha256 " + hashOf(current) });
    return { catalogue: JSON.parse(current), mismatch: null };
  }
  const hash = current === null ? "missing" : hashOf(current);
  const mismatch =
    hash === hashOf(pinned)
      ? null
      : { cause: "catalogue_changed:" + hash, reason: "The tool catalogue " + source + " differs from the one the runner pinned. If you changed or updated it yourself, run `pnpm run local:pin-catalogue` in " + path.resolve(agentDir, "../..") + " and restart the runner" };
  return { catalogue: JSON.parse(pinned), mismatch };
}
