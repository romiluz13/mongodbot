// The weekly update job:
//
//   node packages/mongodbot-local/src/autoUpdate.mjs [--dry-run | --pin-catalogue]
//
// It plans every newer version (npm pins, agentengine and Atlas CLIs, the vendored mongodb/agent-skills commit, the MCP
// tool catalogue), and with --dry-run stops there. Otherwise it applies them, runs every suite, restarts the stack and
// the runner and checks health; any red step restores the backed-up files and restarts on the old tree. Every run
// writes one document to the `maintenance_runs` collection of MongoDBot's database. The decisions are in updateCore.mjs.

import { renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { MongoClient } from "mongodb";

import { AGENT_DIR, DEFAULT_SECRET_ENV, LOCAL_DIR, loadConfig } from "./config.mjs";
import { assertLoopbackStore } from "./guard.mjs";
import { parseStatus, readStack } from "./stack.mjs";
import { createEffects } from "./updateEffects.mjs";
import { runUpdate } from "./updateCore.mjs";
import { movePin, pinMatches } from "./watchedScope.mjs";
import { startTimeOf } from "./runnerDir.mjs";
import { LAST_UPDATE_FILE } from "./watchdog.mjs";

const ROOT = path.resolve(AGENT_DIR, "../..");

export function parseArgs(argv) {
  const unknown = argv.filter((arg) => arg !== "--dry-run" && arg !== "--pin-catalogue");
  if (unknown.length > 0) throw new Error("unknown argument " + unknown[0] + "; usage: autoUpdate.mjs [--dry-run | --pin-catalogue]");
  return { dryRun: argv.includes("--dry-run"), pinCatalogue: argv.includes("--pin-catalogue") };
}

// Installs, builds, suites and CLIs inherit this process's environment, so every secret the runner reads (a renamed one
// included) leaves it before the first of them starts (GITHUB_TOKEN too, by takeGithubToken). Returns the agent's pair, which only the tool list read gets back.
export function takeSecrets(env, dir) {
  const { writeGate } = loadConfig(env, dir, { needSecrets: false });
  // A renamed secret leaves its usual name unread.
  for (const name of Object.values(DEFAULT_SECRET_ENV)) delete env[name];
  return { ATLAS_MCP_CLIENT_ID: writeGate.agentClientId, ATLAS_MCP_CLIENT_SECRET: writeGate.agentClientSecret };
}

// The GitHub reader is the only part of the update that uses GITHUB_TOKEN, and it uses it for GitHub's API alone, so it takes
// the token here and no process the update starts (install, build, suites, CLIs) inherits it.
export function takeGithubToken(env) {
  const token = env.GITHUB_TOKEN;
  delete env.GITHUB_TOKEN;
  return token;
}

// The catalogue read signs in as the agent and takes the pair from the environment (generate-mcp-catalogue.mjs), so the
// pair is there only while the read runs, when the update is starting nothing else.
export function liveToolsReader(list, env, agent, dir) {
  return async () => {
    if (!agent.ATLAS_MCP_CLIENT_ID || !agent.ATLAS_MCP_CLIENT_SECRET) {
      throw new Error("the update reads the live tool list as the agent: put ATLAS_MCP_CLIENT_ID and ATLAS_MCP_CLIENT_SECRET in " + path.join(dir, "updater.env"));
    }
    Object.assign(env, agent);
    try {
      return await list();
    } finally {
      for (const name of Object.keys(agent)) delete env[name];
    }
  };
}

async function stackTarget() {
  const config = loadConfig(process.env, LOCAL_DIR, { needSecrets: false });
  const stack = parseStatus(await readStack(), config.stack);
  return { stack, config };
}

async function recordRun(run) {
  const { stack } = await stackTarget();
  assertLoopbackStore(stack.mongoUri);
  const client = new MongoClient(stack.mongoUri, { serverSelectionTimeoutMS: 10000 });
  try {
    await client.connect();
    await client.db("mongodbot").collection("maintenance_runs").insertOne(run);
  } catch (err) {
    console.error("could not record the run in maintenance_runs: " + err.message);
    console.error(JSON.stringify(run));
    throw err;
  } finally {
    await client.close();
  }
}

// Written before the run, so one that is killed or cannot record itself still leaves that it started.
export async function recordAttempt(runnerDir, work) {
  const file = path.join(runnerDir, LAST_UPDATE_FILE);
  const startedAt = new Date().toISOString();
  const write = (record) => {
    // A run by hand may overlap the weekly one.
    const fresh = file + "." + process.pid + ".tmp";
    writeFileSync(fresh, JSON.stringify(record) + "\n", { mode: 0o600 });
    renameSync(fresh, file);
  };
  write({ startedAt, pid: process.pid, started: startTimeOf(process.pid) });
  const done = await work();
  write({ startedAt, outcome: done.run.outcome, ...(done.run.failedStep ? { failedStep: done.run.failedStep } : {}) });
  return done;
}

export async function main(argv) {
  const { dryRun, pinCatalogue } = parseArgs(argv);
  if (pinCatalogue) {
    const hash = movePin({ agentDir: AGENT_DIR, runnerDir: LOCAL_DIR });
    console.log("pinned the tool catalogue of this checkout, sha256 " + hash + "; restart the runner");
    return 0;
  }
  const agent = takeSecrets(process.env, LOCAL_DIR);
  const githubToken = takeGithubToken(process.env);
  const { listLiveTools } = await import(path.join(AGENT_DIR, "scripts/generate-mcp-catalogue.mjs"));
  const effects = createEffects({
    root: ROOT,
    backupDir: path.join(LOCAL_DIR, "maintenance"),
    runnerDir: LOCAL_DIR,
    githubToken,
    pin: { current: async () => pinMatches({ agentDir: AGENT_DIR, runnerDir: LOCAL_DIR }), move: async () => movePin({ agentDir: AGENT_DIR, runnerDir: LOCAL_DIR }) },
    listLiveTools: liveToolsReader(listLiveTools, process.env, agent, LOCAL_DIR),
    chatTarget: async () => {
      const { stack, config } = await stackTarget();
      const workspaceId = config.values.invokeConfig && config.values.invokeConfig.workspaceId;
      if (!workspaceId) throw new Error(path.join(LOCAL_DIR, "values.json") + ": invokeConfig has no workspaceId");
      return { playgroundUrl: stack.playgroundUrl, projectId: stack.projectId, workspaceId };
    },
    record: recordRun,
  });
  const { exitCode, run } = dryRun ? await runUpdate({ dryRun, effects }) : await recordAttempt(LOCAL_DIR, () => runUpdate({ dryRun, effects }));
  console.log(`maintenance run ${run.outcome}` + (run.failedStep ? `: ${run.failedStep}: ${run.reason}` : "") + (run.rollback ? (run.rollback.ok ? " (rolled back)" : ` (rollback failed at ${run.rollback.failedStep}: ${run.rollback.reason})`) : ""));
  return exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(err.message);
      process.exit(1);
    },
  );
}
