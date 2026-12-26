// The weekly update job's decisions, with every external effect passed in (registry, GitHub, CLI probes, shell
// steps, systemctl, the clock, the database). updateEffects.mjs builds the real ones; the tests pass fakes.

export const SUITES = ["atlas-app", "mongodbot-agent", "agents-mongodbot", "agents-mongodbot-gate", "mongodbot-local", "mongodbot-trace", "evals"];
// The one failure the suite owner knows about (agents/mongodbot): tolerated by exact test name only.
export const TOLERATED_FAILURES = {
  "agents-mongodbot": ["keeps the shipped config's watched target empty and the input guard on"],
};
export const UNITS = ["mongodbot-stack", "mongodbot-runner"];
// Available memory a run asks for before it changes anything: two node processes at the heap cap of 2 GB (a suite's runner
// and its one worker, updateEffects.mjs; the pnpm that starts a vitest suite is a third, small one, and the typecheck's
// native tsc is held by no cap) and room for the live install beside them. A machine with less memory in all is
// asked for 60% of it. The kernel killed the install's database during an update run that started its suites at 3.4 GB
// available (2026-12-06).
export const NEEDED_MB = 5000;
const NEEDED_SHARE = 0.6;
// Packages the job reports but does not move, each with the failing evidence. A peer range cannot show these, so a run
// would only go red on them every week.
const BAND_EVIDENCE =
  "held to move only as one unit with the CLI: the dev container installs the SDK tarballs of the CLI's base image over these pins, so a band moved alone runs against another SDK; the live failures of 2026-12-02 were SDK 0.11.16 (CLI 0.1.127 image) under deepagents 1.17.1, throwing \"LangGraph messages channel must be an array\"; lift when the updater moves CLI, SDK tarballs and band together";
export const HELD = {
  "@langchain/langgraph": BAND_EVIDENCE,
  deepagents: BAND_EVIDENCE,
  langchain: BAND_EVIDENCE,
  "@langchain/core": BAND_EVIDENCE,
  "@langchain/anthropic": BAND_EVIDENCE,
  "@langchain/openai": BAND_EVIDENCE,
  "@langchain/google": BAND_EVIDENCE,
  "@langchain/google-genai": BAND_EVIDENCE,
  "@opentelemetry/api": BAND_EVIDENCE,
  "@opentelemetry/core": "core 3.1.2 under exporter-trace-otlp-proto 0.205.0 failed a span export on 2026-12-05 with \"Cannot read properties of undefined (reading 'now')\", and agent-engine-runner-shared 0.11.17 requires core ^2.0.0 with that exporter; the hold also stops newer 2.x releases, so move those by hand; lift when runner-shared takes core 3",
  zod: BAND_EVIDENCE,
  mongodb: "driver 8.0.0 refuses the ids that MongoDB's MCP packages build: mcp-core 3.6.0 depends on bson 7, and a find by _id failed on 2026-12-26 with \"BSONVersionError: Unsupported BSON version, bson types must be from bson 8.x.x\" while every suite stayed green; the hold also stops newer 7.x releases, so move those by hand; lift when mcp-core takes bson 8",
  "@mongodb-js/agent-engine-sdk": BAND_EVIDENCE,
  "@mongodb-js/agent-engine-sdk-langgraph": BAND_EVIDENCE,
  "@mongodb-js/agent-engine-runner-shared": BAND_EVIDENCE,
};
// The other half of that unit: a CLI named here is reported as manual, because the morning brief shows the owner only
// manual CLIs, so keep the reason to one short line.
export const HELD_CLIS = { agentengine: "held with the SDK pins and library band: move the three by hand as one unit" };

import { failureText } from "./failureText.mjs";
import { registryName } from "./updateManifests.mjs";

const STABLE = /^\d+\.\d+\.\d+$/;

function parts(version) {
  return version.split(".").map(Number);
}

export function isNewer(candidate, current) {
  if (!STABLE.test(candidate) || !STABLE.test(current)) return false;
  const a = parts(candidate);
  const b = parts(current);
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

const WAIT = "newer than the minimum release age, a later update takes it";
const UNDATED = "no publication date, move it by hand";
const younger = (time, now, minimumAgeMinutes) => now - time < minimumAgeMinutes * 60_000;
const newestFirst = (releases) => [...releases].sort((a, b) => (isNewer(a.version, b.version) ? -1 : 1));

// The releases a choice passes over, each reason once with the newest release it applies to.
function holds() {
  const found = new Map();
  return { add: (release, byHand, reason) => found.has(reason) || found.set(reason, { to: release.version, byHand, reason }), list: () => [...found.values()] };
}

// Which release an npm pin may move to: the newest one up to the registry's latest that is old enough and not
// deprecated. pnpm does not make an exact pin wait: its install takes a young one and exempts it from the age rule in
// pnpm-workspace.yaml, so the choice is made here.
export async function npmChoice({ from, latest, releases, deprecated, now, minimumAgeMinutes }) {
  const held = holds();
  for (const release of newestFirst(releases.filter((candidate) => isNewer(candidate.version, from) && !isNewer(candidate.version, latest)))) {
    const published = Date.parse(release.published);
    if (Number.isNaN(published)) held.add(release, true, UNDATED);
    else if (younger(published, now, minimumAgeMinutes)) held.add(release, false, WAIT);
    else if (release.version === latest || !(await deprecated(release.version))) return { move: release.version, held: held.list() };
  }
  return { move: null, held: held.list() };
}

// Which release an action's pin may move to, and the newer ones it does not take. It waits like an npm package; a new
// major can change what a step does, which no suite here runs. tagged(tag) reads the commit a tag points to now and
// when that commit says it was made.
export async function actionChoice({ from, releases, tagged, now, minimumAgeMinutes }) {
  const young = (time) => younger(time, now, minimumAgeMinutes);
  const sameMajor = (version) => parts(version)[0] === parts(from)[0];
  const newer = newestFirst(releases.filter((release) => isNewer(release.version, from)));
  const held = holds();
  const major = newer.find((release) => !sameMajor(release.version));
  if (major) held.add(major, true, "new major version, move it by hand");
  for (const release of newer.filter((candidate) => sameMajor(candidate.version))) {
    const published = Date.parse(release.published);
    if (Number.isNaN(published)) held.add(release, true, UNDATED);
    else if (young(published)) held.add(release, false, WAIT);
    else {
      const commit = await tagged(release.tag);
      const committed = Date.parse(commit.committed);
      if (Number.isNaN(committed)) held.add(release, true, "its commit has no date, check it");
      else if (young(committed)) held.add(release, true, "its tag points to a newer commit than the minimum release age, check it");
      else return { move: { to: release.version, sha: commit.sha }, held: held.list() };
    }
  }
  return { move: null, held: held.list() };
}

class StepFailed extends Error {
  constructor(step, reason) {
    super(reason);
    this.step = step;
  }
}

const messageOf = (err) => (err && err.message ? failureText(err) : String(err)).slice(0, 1000);

async function snapshot(effects) {
  const deps = {};
  for (const pin of await effects.deps.read()) deps[pin.name] = pin.version;
  const clis = {};
  for (const cli of await effects.clis.probe()) clis[cli.name] = cli.installed;
  return { deps, clis, skillsCommit: (await effects.skills.read()).commit, mcpTools: await effects.catalogue.count() };
}

export async function buildPlan(effects) {
  const deps = [];
  const held = [];
  const seen = new Set();
  for (const pin of await effects.deps.read()) {
    const key = pin.name + "@" + pin.version;
    if (seen.has(key)) continue;
    seen.add(key);
    const newest = await effects.registry.latest(registryName(pin.name));
    if (typeof newest !== "string" || !isNewer(newest, pin.version)) continue;
    if (HELD[pin.name]) {
      held.push({ name: pin.name, from: pin.version, to: newest, reason: HELD[pin.name] });
      continue;
    }
    const name = registryName(pin.name);
    const choice = await npmChoice({
      from: pin.version,
      latest: newest,
      releases: await effects.registry.releases(name),
      deprecated: (version) => effects.registry.deprecated(name, version),
      now: effects.now(),
      minimumAgeMinutes: await effects.actions.minimumAgeMinutes(),
    });
    for (const entry of choice.held) held.push({ name: pin.name, from: pin.version, to: entry.to, reason: entry.reason });
    if (choice.move) deps.push({ name: pin.name, from: pin.version, to: choice.move });
  }
  // CI actions travel with the dependencies, so the brief lists a moved one among what changed.
  const asked = new Set();
  for (const action of await effects.actions.read()) {
    if (asked.has(action.name)) continue;
    asked.add(action.name);
    const choice = await actionChoice({
      from: action.version,
      releases: await effects.actions.releases(action.name),
      tagged: (tag) => effects.actions.tagged(action.name, tag),
      now: effects.now(),
      minimumAgeMinutes: await effects.actions.minimumAgeMinutes(),
    });
    for (const entry of choice.held) held.push({ name: action.name, from: action.version, to: entry.to, reason: entry.reason });
    if (choice.move) deps.push({ kind: "action", name: action.name, from: action.version, ...choice.move });
  }
  const clis = (await effects.clis.probe())
    .filter((cli) => isNewer(cli.newest, cli.installed))
    .map((cli) => ({ name: cli.name, from: cli.installed, to: cli.newest, mode: HELD_CLIS[cli.name] ? "manual" : cli.mode, reason: HELD_CLIS[cli.name] ?? (cli.reason || "") }));
  try {
    clis.push(...(await effects.freshness.notices()));
  } catch (err) {
    clis.push({ name: "freshness check", from: "due", to: "not run", mode: "manual", kind: "notice", reason: messageOf(err).slice(0, 80) });
  }
  const current = await effects.skills.read();
  const newest = await effects.skills.newest();
  const skills = newest.commit !== current.commit ? { from: current.commit, to: newest.commit, date: newest.date, subject: newest.subject } : null;
  const live = await effects.catalogue.fetchLive();
  const diff = await effects.catalogue.diff(live);
  const changed = diff.added.length + diff.removed.length + diff.changed.length > 0;
  const catalogue = changed ? { added: diff.added, removed: diff.removed, changed: diff.changed, total: diff.total } : null;
  return { plan: { deps, held, clis, skills, catalogue }, live };
}

export function formatPlan(plan) {
  const lines = [];
  for (const dep of plan.deps) lines.push((dep.kind === "action" ? "action: " : "npm: ") + dep.name + " " + dep.from + " -> " + dep.to);
  for (const dep of plan.held || []) lines.push("held: " + dep.name + " " + dep.from + " -> " + dep.to + " (" + dep.reason + ")");
  for (const cli of plan.clis) {
    const change = cli.name + " " + cli.from + " -> " + cli.to;
    lines.push(cli.kind === "notice" ? "not newest: " + change + " (" + cli.reason + ")" : "CLI: " + change + " (" + (cli.mode === "auto" ? "auto" : "manual: " + cli.reason) + ")");
  }
  if (plan.skills) lines.push("skills: mongodb/agent-skills " + plan.skills.from + " -> " + plan.skills.to + (plan.skills.subject ? " (" + plan.skills.subject + ")" : ""));
  if (plan.catalogue) {
    const bits = [];
    if (plan.catalogue.added.length) bits.push(plan.catalogue.added.length + " new (" + plan.catalogue.added.join(", ") + ", written as write class)");
    if (plan.catalogue.removed.length) bits.push(plan.catalogue.removed.length + " removed (" + plan.catalogue.removed.join(", ") + ")");
    if (plan.catalogue.changed.length) bits.push(plan.catalogue.changed.length + " changed (" + plan.catalogue.changed.join(", ") + ")");
    lines.push("MCP tools: " + bits.join("; "));
  }
  return lines.length ? lines : ["nothing newer"];
}

const hasApplicableChange = (plan) => plan.deps.length > 0 || plan.skills !== null || plan.catalogue !== null || plan.clis.some((cli) => cli.mode === "auto");

// Why the suites must not start now, or null. Memory that cannot be read does not stop a run.
async function memoryShortfall(effects) {
  const memory = await effects.memory.read();
  if (!memory) return null;
  const needed = Math.min(NEEDED_MB, Math.floor(memory.totalMb * NEEDED_SHARE));
  if (memory.availableMb >= needed) return null;
  return "available memory is " + memory.availableMb + " MB and the suites need " + needed + " MB; nothing was changed, the next run tries again";
}

async function checkHealth(effects, since) {
  const verdict = await effects.health.check({ since });
  if (!verdict.ok) throw new StepFailed("health", verdict.reason || "the health check failed");
}

async function restartAll(effects) {
  const since = effects.now();
  for (const unit of UNITS) if (!(await effects.services.resting(unit))) await effects.services.restart(unit);
  return since;
}

async function runSuite(effects, name) {
  const result = await effects.suites.run(name);
  if (result.ok) return;
  const tolerated = TOLERATED_FAILURES[name] || [];
  if (result.failed.length > 0 && result.failed.every((test) => tolerated.includes(test))) return;
  const unexpected = result.failed.filter((test) => !tolerated.includes(test));
  const shown = unexpected.slice(0, 5).map((title) => (title.length > 160 ? title.slice(0, 157) + "..." : title));
  const more = unexpected.length > shown.length ? "; and " + (unexpected.length - shown.length) + " more" : "";
  throw new StepFailed("suite:" + name, (unexpected.length ? "failed: " + shown.join("; ") + more : "the suite failed") + (result.detail ? " (" + result.detail + ")" : ""));
}

async function applyAll(effects, plan, live, step, pin) {
  const run = async (name, fn) => {
    step.current = name;
    try {
      await fn();
    } catch (err) {
      if (err instanceof StepFailed) throw err;
      throw new StepFailed(name, messageOf(err));
    }
  };
  const { packages } = step;
  const actions = plan.deps.filter((dep) => dep.kind === "action");
  await run("deps", async () => packages.length && effects.deps.apply(packages));
  await run("actions", async () => actions.length && effects.actions.apply(actions));
  await run("skills", async () => {
    if (!plan.skills) return;
    const { to: commit, date, subject } = plan.skills;
    const inventory = await effects.skills.apply({ commit, date, subject });
    if (inventory?.ok === false) holdSkills(effects, plan, inventory);
  });
  if (!hasApplicableChange(plan)) return null;
  await run("catalogue", async () => plan.catalogue && effects.catalogue.apply(live));
  await run("tool-skill", async () => effects.catalogue.regenerateSkill());
  await run("install", async () => effects.steps.install({ locks: step.locks }));
  await run("build", async () => effects.steps.build());
  let review = null;
  await run("skill-review", async () => plan.skills && (review = await effects.skills.review()));
  if (review && !review.ok) return review;
  for (const name of SUITES) await run("suite:" + name, async () => runSuite(effects, name));
  for (const cli of plan.clis.filter((entry) => entry.mode === "auto")) await run("cli:" + cli.name, async () => effects.clis.upgrade(cli.name));
  let since;
  // Before the restart, which starts the runner that compares the pin with the checkout.
  if (plan.catalogue && pin.mayMove) {
    await run("pin", async () => {
      await effects.pin.move();
      pin.moved = true;
    });
  }
  await run("restart", async () => {
    since = await restartAll(effects);
  });
  await run("health", async () => checkHealth(effects, since));
  return null;
}

// The brief shows only the first few entries that need the owner, so a held skill update goes in front of them.
function holdSkills(effects, plan, review) {
  const entry = { name: "agent skills", from: plan.skills.from.slice(0, 7), to: plan.skills.to.slice(0, 7), reason: review.reason ?? "held: its skill check failed, review it in vendoredAgentSkills.test.ts" };
  plan.held.push({ ...entry, failed: review.failed.slice(0, 5) });
  plan.clis.unshift({ ...entry, mode: "manual", kind: "notice" });
  plan.skills = null;
  effects.log("held: " + entry.name + " " + entry.from + " -> " + entry.to + " (" + entry.reason + ")");
}

// A skill update waits for the owner's review without holding back the rest: everything is put back and applied again
// without it, so no path of the held update stays behind and the suites run on exactly what stays. Returns whether
// anything was applied.
async function applyHoldingSkills(effects, plan, live, handle, step, pin) {
  const refused = await applyAll(effects, plan, live, step, pin);
  if (!refused) return hasApplicableChange(plan);
  step.current = "restore";
  await effects.store.restore(handle);
  holdSkills(effects, plan, refused);
  if (hasApplicableChange(plan)) {
    await applyAll(effects, plan, live, step, pin);
    return true;
  }
  step.current = "install";
  await effects.steps.install({});
  step.current = "build";
  await effects.steps.build();
  return false;
}

async function rollBack(effects, handle, pin) {
  const step = { current: "restore" };
  const run = async (name, fn) => {
    step.current = name;
    await fn();
  };
  try {
    await run("restore", async () => effects.store.restore(handle));
    await run("install", async () => effects.steps.install({}));
    await run("build", async () => effects.steps.build());
    if (pin.moved) await run("pin", async () => effects.pin.move());
    let since;
    await run("restart", async () => {
      since = await restartAll(effects);
    });
    await run("health", async () => checkHealth(effects, since));
    return { ok: true };
  } catch (err) {
    return { ok: false, failedStep: step.current, reason: messageOf(err) };
  }
}

// Whatever breaks on the way is recorded too: without a record the brief goes on showing the last run that did finish.
export async function runUpdate({ dryRun, effects }) {
  const run = { started: effects.now(), dryRun: Boolean(dryRun) };
  const finish = async (fields) => {
    Object.assign(run, fields, { finished: effects.now() });
    await effects.db.record(run);
    return { exitCode: run.outcome === "red" ? 1 : 0, run };
  };

  let built;
  try {
    run.versionsBefore = await snapshot(effects);
    built = await buildPlan(effects);
  } catch (err) {
    return finish({ outcome: "red", plan: null, failedStep: "plan", reason: messageOf(err), versionsAfter: null, applied: false });
  }
  const where = { failedStep: "prepare", applied: false };
  try {
    return await change(effects, dryRun, run, built, finish, where);
  } catch (err) {
    // Not once more: what failed may be the record itself.
    if (run.finished) throw err;
    return finish({ outcome: "red", failedStep: where.failedStep, reason: messageOf(err), versionsAfter: null, applied: where.applied });
  }
}

async function change(effects, dryRun, run, built, finish, where) {
  const { plan, live } = built;
  run.plan = plan;
  for (const line of formatPlan(plan)) effects.log(line);
  if (dryRun) return finish({ outcome: "dry-run", versionsAfter: run.versionsBefore, applied: false });
  if (!hasApplicableChange(plan)) return finish({ outcome: "green", versionsAfter: run.versionsBefore, applied: false });

  // Asked before the first change: a missing unit would fail the restart, and then the rollback's restart too.
  const missing = await effects.services.missing(UNITS);
  if (missing.length > 0) {
    return finish({ outcome: "red", failedStep: "units", reason: "systemd cannot load " + missing.join(" and ") + ": write the units with pnpm run local:units", versionsAfter: run.versionsBefore, applied: false });
  }

  const short = await memoryShortfall(effects);
  if (short) return finish({ outcome: "red", failedStep: "memory", reason: short, versionsAfter: run.versionsBefore, applied: false });

  let packages = plan.deps.filter((dep) => dep.kind !== "action");
  where.failedStep = "stage";
  let locks = null;
  if (packages.length) {
    try {
      locks = await effects.deps.stage(packages);
    } catch (err) {
      if (!plan.skills && !plan.catalogue) throw err;
      const reason = "package staging failed, kept installed versions";
      effects.log(reason + ": " + messageOf(err));
      plan.held.unshift(...packages.map((dep) => ({ ...dep, reason })));
      plan.deps = plan.deps.filter((dep) => dep.kind === "action");
      packages = [];
    }
  }
  const autoClis = plan.clis.filter((cli) => cli.mode === "auto").map((cli) => cli.name);
  // A pin that already differed from the checkout is the owner's to accept, not this run's.
  where.failedStep = "pin";
  const pin = { mayMove: Boolean(plan.catalogue) && (await effects.pin.current()), moved: false };
  where.failedStep = "backup";
  const handle = await effects.store.backup({ binaries: autoClis });
  const step = { current: "deps", packages, locks };
  let applied;
  try {
    applied = await applyHoldingSkills(effects, plan, live, handle, step, pin);
  } catch (err) {
    const rollback = await rollBack(effects, handle, pin);
    let after = null;
    try {
      after = await snapshot(effects);
    } catch (snapErr) {
      after = null;
    }
    return finish({ outcome: "red", failedStep: err.step || step.current, reason: messageOf(err), rollback, versionsAfter: after, applied: true });
  }
  where.failedStep = "snapshot";
  where.applied = applied;
  return finish({ outcome: "green", versionsAfter: await snapshot(effects), applied });
}
