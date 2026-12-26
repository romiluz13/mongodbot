import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";

import { scratchDir } from "./testSupport.mjs";
import { formatPlan, HELD, runUpdate, TOLERATED_FAILURES } from "./updateCore.mjs";
import { createSkills } from "./updateSkills.mjs";

const { greenLine, redLine } = createRequire(import.meta.url)("../../../atlas-app/lib/gate/maintenanceLine.js");
const briefOf = (run) => greenLine(run, { utcOffsetMinutes: 0 });

const T0 = new Date("2026-12-06T00:30:00Z");
const HOUR_AGO = "2026-12-05T23:30:00Z";
const release = (version, published = "2026-12-01T00:00:00Z") => ({ tag: "v" + version, version, published });

// A fake machine: `disk` is every file the job may touch, `calls` is every effect in order.
function fakeMachine(options = {}) {
  const disk = {
    "agents/mongodbot/package.json": '{"fakepkg":"1.16.2","sdk":"0.11.16"}\n',
    "pnpm-lock.yaml": "lock-v1\n",
    "mcp-tools.catalogue.json": "catalogue-v1\n",
    "skills/VENDORED.md": "commit c0\n",
    "skills/mongodb-mcp-tools/SKILL.md": "tools-skill-v1\n",
  };
  const pins = { fakepkg: "1.16.2", sdk: "0.11.16", zod: "4.6.7", ...options.extraPins };
  const latest = { ...(options.latest ?? { fakepkg: "1.17.1", sdk: "0.11.17", zod: "4.6.7" }), ...options.extraLatest };
  const state = { skills: "c0", tools: 44, clis: { agentengine: "0.1.126", atlas: "1.60.1" }, runs: [], healthy: true, restartedAt: [] };
  const actionPins = { "actions/checkout": "7.0.1" };
  disk["ci.yml"] = "ci-v1\n";
  const calls = [];
  let tick = 0;
  const log = (name, ...rest) => calls.push([name, ...rest].join(" "));
  const effects = {
    now: () => new Date(T0.getTime() + tick++ * 1000),
    log: () => {},
    registry: {
      latest: async (name) => {
        log("registry.latest", name);
        if (options.registryDown) throw new Error("registry unreachable");
        return latest[name];
      },
      releases: async (name) => options.npmReleases?.[name] ?? [{ version: latest[name], published: "2026-12-01T00:00:00Z" }],
      deprecated: async (name, version) => options.deprecated?.[name + "@" + version] ?? "",
    },
    deps: {
      stage: async () => ({ pnpm: "lock-v2", npm: "agent-lock-v2" }),
      read: async () => Object.entries(pins).map(([name, version]) => ({ name, version })),
      apply: async (changes) => {
        log("deps.apply", changes.map((c) => `${c.name}:${c.from}->${c.to}`).join(","));
        for (const c of changes) {
          pins[c.name] = c.to;
          disk["agents/mongodbot/package.json"] = disk["agents/mongodbot/package.json"].replace(c.from, c.to);
        }
        disk["pnpm-lock.yaml"] = "lock-v2\n";
      },
    },
    clis: {
      probe: async () => {
        log("clis.probe");
        return [
          { name: "agentengine", installed: state.clis.agentengine, newest: options.cliNewest ?? "0.1.128", mode: "auto", reason: "" },
          { name: "atlas", installed: state.clis.atlas, newest: "1.61.0", mode: options.atlasMode ?? "auto", reason: options.atlasReason ?? "" },
        ];
      },
      upgrade: async (name) => {
        log("clis.upgrade", name);
        if (name !== "atlas" || options.atlasMode === "manual") throw new Error("a manual or held CLI must never be run: " + name);
        state.clis.atlas = "1.61.0";
      },
    },
    skills: {
      read: async () => ({ commit: state.skills }),
      newest: async () => ({ commit: options.skillsNewest ?? "c1", date: "2026-12-01T10:00:00Z", subject: "feat: x" }),
      apply: async (newest) => {
        log("skills.apply", newest.commit);
        state.skills = newest.commit;
        disk["skills/VENDORED.md"] = "commit " + newest.commit + "\n";
      },
      review: async () => {
        log("skills.review", state.skills);
        if (options.refusedFence && state.skills === "c1") return { ok: false, failed: [options.refusedFence], detail: "1 failed" };
        return { ok: true, failed: [], detail: "ok" };
      },
    },
    catalogue: {
      fetchLive: async () => {
        log("catalogue.fetchLive");
        return { tools: options.liveTools ?? 45 };
      },
      diff: async (live) => ({ added: live.tools > state.tools ? ["atlas-new-tool"] : [], removed: [], changed: [], total: live.tools }),
      apply: async (live) => {
        log("catalogue.apply", live.tools);
        state.tools = live.tools;
        disk["mcp-tools.catalogue.json"] = "catalogue-v2\n";
      },
      count: async () => state.tools,
      regenerateSkill: async () => {
        log("catalogue.regenerateSkill");
        disk["skills/mongodb-mcp-tools/SKILL.md"] = "tools-skill-v2\n";
      },
    },
    store: {
      backup: async (request) => {
        log("store.backup", JSON.stringify(request));
        const copy = JSON.parse(JSON.stringify(disk));
        const saved = { pins: { ...pins }, skills: state.skills, tools: state.tools, clis: { ...state.clis } };
        return { copy, saved };
      },
      restore: async (handle) => {
        log("store.restore");
        for (const key of Object.keys(disk)) delete disk[key];
        Object.assign(disk, JSON.parse(JSON.stringify(handle.copy)));
        Object.assign(pins, handle.saved.pins);
        state.skills = handle.saved.skills;
        state.tools = handle.saved.tools;
        state.clis = { ...handle.saved.clis };
      },
    },
    steps: {
      install: async ({ locks }) => {
        log("install", locks ? "update" : "frozen");
        if (options.installFails && locks) throw new Error("ERESOLVE could not resolve peer fakepkg");
      },
      build: async () => {
        log("build");
      },
    },
    suites: {
      run: async (name) => {
        log("suite", name);
        const forced = options.failSuite === name;
        if (forced && state.skills === "c1") return { ok: false, failed: options.failedTitles ?? ["a real failing test"], detail: "1 failed" };
        if (name === "agents-mongodbot") return { ok: false, failed: options.knownFailureOnly === false ? ["another test"] : [TOLERATED_FAILURES["agents-mongodbot"][0]], detail: "1 failed" };
        return { ok: true, failed: [], detail: "ok" };
      },
    },
    memory: { read: async () => ("memory" in options ? options.memory : { availableMb: 9000, totalMb: 15000 }) },
    services: {
      missing: async (units) => {
        log("services.missing", units.join(","));
        return options.missingUnits ?? [];
      },
      restart: async (unit) => {
        log("services.restart", unit);
        state.restartedAt.push(unit);
      },
      resting: async (unit) => (options.resting ?? []).includes(unit),
    },
    pin: {
      current: async () => options.pinCurrent ?? true,
      move: async () => log("pin.move", disk["mcp-tools.catalogue.json"].trim()),
    },
    actions: {
      read: async () => Object.entries(actionPins).map(([name, version]) => ({ name, version })),
      releases: async (name) => options.releases ?? [release(options.actionNewest?.[name] ?? actionPins[name], "actionPublished" in options ? options.actionPublished : undefined)],
      tagged: async (name, tag) => ({ sha: (options.shas?.[tag] ?? "b").repeat(40), committed: tag in (options.committed ?? {}) ? options.committed[tag] : "2026-11-01T00:00:00Z" }),
      minimumAgeMinutes: async () => options.minimumAgeMinutes ?? 1440,
      apply: async (changes) => {
        log("actions.apply", changes.map((c) => `${c.name}:${c.from}->${c.to}@${c.sha.slice(0, 3)}`).join(","));
        disk["ci.yml"] = "ci-v2\n";
      },
    },
    freshness: {
      notices: async () => {
        if (options.freshnessDown) throw new Error("freshness unreadable");
        return options.notices ?? [];
      },
    },
    health: {
      check: async ({ since }) => {
        log("health.check");
        assert.ok(since instanceof Date);
        if (options.healthFailsOnce && !state.healthFailed) {
          state.healthFailed = true;
          return { ok: false, reason: 'the logs hold "tools/list failed"' };
        }
        return { ok: state.healthy, reason: "" };
      },
    },
    db: {
      record: async (run) => {
        state.runs.push(run);
      },
    },
  };
  return { effects, disk, pins, state, calls };
}

test("a dry run lists the newer versions, writes no file and records outcome dry-run", async () => {
  const m = fakeMachine();
  const before = JSON.parse(JSON.stringify(m.disk));
  const result = await runUpdate({ dryRun: true, effects: m.effects });
  assert.equal(result.exitCode, 0);
  const run = m.state.runs[0];
  assert.equal(run.outcome, "dry-run");
  assert.deepEqual(run.plan.deps, [
    { name: "fakepkg", from: "1.16.2", to: "1.17.1" },
    { name: "sdk", from: "0.11.16", to: "0.11.17" },
  ]);
  assert.deepEqual(run.plan.skills, { from: "c0", to: "c1", date: "2026-12-01T10:00:00Z", subject: "feat: x" });
  assert.deepEqual(run.plan.catalogue.added, ["atlas-new-tool"]);
  assert.deepEqual(m.disk, before);
  const mutating = m.calls.filter((c) => /^(deps\.apply|skills\.apply|catalogue\.apply|catalogue\.regenerateSkill|store\.|install|build|suite|services|clis\.upgrade)/.test(c));
  assert.deepEqual(mutating, []);
  const text = formatPlan(run.plan).join("\n");
  assert.match(text, /fakepkg 1\.16\.2 -> 1\.17\.1/);
  assert.match(text, /agentengine 0\.1\.126 -> 0\.1\.128 \(manual: held with the SDK pins/);
  assert.match(text, /atlas 1\.60\.1 -> 1\.61\.0 \(auto\)/);
  assert.match(text, /mongodb\/agent-skills c0 -> c1/);
  assert.match(text, /MCP tools: 1 new \(atlas-new-tool, written as write class\)/);
});

test("a forced failing suite restores every backed-up file byte for byte and records red with the step", async () => {
  const m = fakeMachine({ failSuite: "atlas-app" });
  const before = JSON.parse(JSON.stringify(m.disk));
  const result = await runUpdate({ dryRun: false, effects: m.effects });
  assert.equal(result.exitCode, 1);
  assert.deepEqual(m.disk, before);
  assert.equal(m.pins.fakepkg, "1.16.2");
  const run = m.state.runs[0];
  assert.equal(run.outcome, "red");
  assert.equal(run.failedStep, "suite:atlas-app");
  assert.match(run.reason, /a real failing test/);
  assert.equal(run.rollback.ok, true);
  assert.deepEqual(run.versionsAfter, run.versionsBefore);
  const afterRestore = m.calls.slice(m.calls.indexOf("store.restore")).filter((c) => c !== "clis.probe");
  assert.deepEqual(afterRestore, ["store.restore", "install frozen", "build", "services.restart mongodbot-stack", "services.restart mongodbot-runner", "health.check"]);
  assert.equal(m.calls.includes("clis.upgrade atlas"), false, "the suites failed before any CLI upgrade");
});

test("a failed install rolls back and names the install step", async () => {
  const m = fakeMachine({ installFails: true });
  const result = await runUpdate({ dryRun: false, effects: m.effects });
  assert.equal(result.exitCode, 1);
  assert.equal(m.state.runs[0].failedStep, "install");
  assert.match(m.state.runs[0].reason, /ERESOLVE/);
  assert.equal(m.pins.fakepkg, "1.16.2");
});

test("the known agents/mongodbot failure is tolerated by name only", async () => {
  const tolerated = fakeMachine();
  assert.equal((await runUpdate({ dryRun: false, effects: tolerated.effects })).exitCode, 0);
  const other = fakeMachine({ knownFailureOnly: false });
  const result = await runUpdate({ dryRun: false, effects: other.effects });
  assert.equal(result.exitCode, 1);
  assert.equal(other.state.runs[0].failedStep, "suite:agents-mongodbot");
  assert.match(other.state.runs[0].reason, /another test/);
});

test("a green run restarts the stack then the runner, checks health since the restart and records the new versions", async () => {
  const m = fakeMachine();
  const result = await runUpdate({ dryRun: false, effects: m.effects });
  assert.equal(result.exitCode, 0);
  const run = m.state.runs[0];
  assert.equal(run.outcome, "green");
  assert.equal(run.failedStep, undefined);
  assert.equal(run.versionsBefore.deps.fakepkg, "1.16.2");
  assert.equal(run.versionsAfter.deps.fakepkg, "1.17.1");
  assert.equal(run.versionsAfter.clis.atlas, "1.61.0");
  assert.equal(run.versionsAfter.skillsCommit, "c1");
  assert.equal(run.versionsAfter.mcpTools, 45);
  const order = m.calls.filter((c) => /^(install|build|suite|clis\.upgrade|services|health)/.test(c));
  assert.deepEqual(order, [
    "services.missing mongodbot-stack,mongodbot-runner",
    "install update",
    "build",
    "suite atlas-app",
    "suite mongodbot-agent",
    "suite agents-mongodbot",
    "suite agents-mongodbot-gate",
    "suite mongodbot-local",
    "suite mongodbot-trace",
    "suite evals",
    "clis.upgrade atlas",
    "services.restart mongodbot-stack",
    "services.restart mongodbot-runner",
    "health.check",
  ]);
  const regen = m.calls.indexOf("catalogue.regenerateSkill");
  assert.ok(regen > m.calls.indexOf("catalogue.apply 45") && regen < m.calls.indexOf("install update"));
});

test("a failing health check after the restart rolls back and restarts again on the old tree", async () => {
  const m = fakeMachine({ healthFailsOnce: true });
  const result = await runUpdate({ dryRun: false, effects: m.effects });
  assert.equal(result.exitCode, 1);
  const run = m.state.runs[0];
  assert.equal(run.failedStep, "health");
  assert.match(run.reason, /tools\/list failed/);
  assert.equal(run.rollback.ok, true);
  assert.equal(m.state.restartedAt.length, 4);
  assert.equal(m.state.clis.atlas, "1.60.1", "the upgraded CLI binary is restored");
});

test("a manual CLI is listed in the plan and never run", async () => {
  const m = fakeMachine({ atlasMode: "manual", atlasReason: "installed by hand" });
  const result = await runUpdate({ dryRun: false, effects: m.effects });
  assert.equal(result.exitCode, 0);
  assert.equal(m.calls.some((c) => c.startsWith("clis.upgrade")), false);
  assert.ok(m.state.runs[0].plan.clis.some((c) => c.name === "atlas" && c.mode === "manual" && c.reason === "installed by hand"));
  assert.match(formatPlan(m.state.runs[0].plan).join("\n"), /atlas 1\.60\.1 -> 1\.61\.0 \(manual: installed by hand\)/);
  assert.match(m.calls.find((c) => c.startsWith("store.backup")), /"binaries":\[\]/);
});

test("a unit the update restarts that systemd cannot load stops the run before anything changes", async () => {
  for (const missingUnits of [["mongodbot-runner"], ["mongodbot-stack", "mongodbot-runner"]]) {
    const m = fakeMachine({ missingUnits });
    const before = JSON.parse(JSON.stringify(m.disk));
    const result = await runUpdate({ dryRun: false, effects: m.effects });
    assert.equal(result.exitCode, 1);
    const run = m.state.runs[0];
    assert.deepEqual([run.outcome, run.failedStep, run.applied, run.rollback], ["red", "units", false, undefined]);
    for (const unit of missingUnits) assert.ok(run.reason.includes(unit), run.reason);
    assert.match(run.reason, /pnpm run local:units/);
    // The morning brief leaves out a longer reason (atlas-app lib/gate/maintenanceLine.js).
    assert.ok(run.reason.length <= 150 && !run.reason.includes("\n"), run.reason);
    assert.deepEqual(m.disk, before);
    assert.deepEqual(m.calls.filter((c) => /^(store|deps\.apply|skills\.apply|catalogue\.(apply|regenerate)|install|build|suite|clis\.upgrade|services\.restart)/.test(c)), []);
  }
});

test("too little available memory stops the run before anything changes, tells how much, and the next run goes on", async () => {
  const m = fakeMachine({ memory: { availableMb: 3012, totalMb: 15000 } });
  const before = JSON.parse(JSON.stringify(m.disk));
  const result = await runUpdate({ dryRun: false, effects: m.effects });
  assert.equal(result.exitCode, 1);
  const run = m.state.runs[0];
  assert.deepEqual([run.outcome, run.failedStep, run.applied, run.rollback], ["red", "memory", false, undefined]);
  assert.match(run.reason, /3012 MB.*5000 MB.*nothing was changed.*next run/);
  // The morning brief leaves out a longer reason (atlas-app lib/gate/maintenanceLine.js).
  assert.ok(run.reason.length <= 150 && !/[\n|]/.test(run.reason), run.reason);
  assert.deepEqual(m.disk, before);
  assert.deepEqual(m.calls.filter((c) => /^(store|deps\.apply|skills\.apply|catalogue\.(apply|regenerate)|install|build|suite|clis\.upgrade|services\.restart)/.test(c)), []);
  const later = fakeMachine({ memory: { availableMb: 9000, totalMb: 15000 } });
  assert.equal((await runUpdate({ dryRun: false, effects: later.effects })).exitCode, 0);
  assert.equal(later.state.runs[0].outcome, "green");
});

test("the memory a run needs never goes past what a small machine has, and a machine that cannot tell is not stopped", async () => {
  for (const memory of [{ availableMb: 2500, totalMb: 4000 }, null]) {
    const m = fakeMachine({ memory });
    assert.equal((await runUpdate({ dryRun: false, effects: m.effects })).exitCode, 0, JSON.stringify(memory));
  }
  const tight = fakeMachine({ memory: { availableMb: 1500, totalMb: 4000 } });
  assert.equal((await runUpdate({ dryRun: false, effects: tight.effects })).exitCode, 1);
  assert.match(tight.state.runs[0].reason, /1500 MB.*2400 MB/);
});

test("a dry run and a run with nothing to apply do not ask for memory", async () => {
  const dry = fakeMachine({ memory: { availableMb: 100, totalMb: 15000 } });
  assert.equal((await runUpdate({ dryRun: true, effects: dry.effects })).exitCode, 0);
  const idle = fakeMachine({ latest: { fakepkg: "1.16.2", sdk: "0.11.16", zod: "4.6.7" }, skillsNewest: "c0", liveTools: 44, cliNewest: "0.1.126", memory: { availableMb: 100, totalMb: 15000 } });
  idle.effects.clis.probe = async () => [{ name: "agentengine", installed: "0.1.126", newest: "0.1.126", mode: "auto", reason: "" }];
  assert.equal((await runUpdate({ dryRun: false, effects: idle.effects })).exitCode, 0);
});

test("with nothing newer a run is green, touches nothing and restarts nothing", async () => {
  const m = fakeMachine({ latest: { fakepkg: "1.16.2", sdk: "0.11.16", zod: "4.6.7" }, skillsNewest: "c0", liveTools: 44, cliNewest: "0.1.126" });
  m.effects.clis.probe = async () => [{ name: "agentengine", installed: "0.1.126", newest: "0.1.126", mode: "auto", reason: "" }];
  const result = await runUpdate({ dryRun: false, effects: m.effects });
  assert.equal(result.exitCode, 0);
  assert.equal(m.state.runs[0].outcome, "green");
  assert.equal(m.state.runs[0].applied, false);
  assert.equal(m.calls.some((c) => /^(store|install|services)/.test(c)), false);
});

test("a prerelease or an older registry version is not a candidate", async () => {
  const m = fakeMachine({ latest: { fakepkg: "1.18.0-rc.1", sdk: "0.11.15", zod: "4.6.7" }, skillsNewest: "c0", liveTools: 44 });
  await runUpdate({ dryRun: true, effects: m.effects });
  assert.deepEqual(m.state.runs[0].plan.deps, []);
});

test("an unreachable registry is a red run at the plan step with nothing touched", async () => {
  const m = fakeMachine({ registryDown: true });
  const result = await runUpdate({ dryRun: false, effects: m.effects });
  assert.equal(result.exitCode, 1);
  const run = m.state.runs[0];
  assert.equal(run.outcome, "red");
  assert.equal(run.failedStep, "plan");
  assert.match(run.reason, /registry unreachable/);
  assert.equal(m.calls.some((c) => /^(store|install|services)/.test(c)), false);
});

test("a plan that fails on the network is recorded with the host and the cause, not only 'fetch failed'", async () => {
  const cause = Object.assign(new Error("getaddrinfo ENOTFOUND api.github.com"), { code: "ENOTFOUND", hostname: "api.github.com" });
  const m = fakeMachine();
  m.effects.registry.latest = async () => {
    throw Object.assign(new TypeError("fetch failed"), { cause });
  };
  await runUpdate({ dryRun: false, effects: m.effects });
  assert.equal(m.state.runs[0].failedStep, "plan");
  assert.equal(m.state.runs[0].reason, "fetch failed (api.github.com: ENOTFOUND)");
  assert.ok(m.state.runs[0].reason.length <= 150, "the morning brief shows it");
});

test("an override-only pin is looked up under its package name, not pnpm's parent>child key", async () => {
  const m = fakeMachine({ extraPins: { "fakeparent>langsmith": "0.9.0" }, extraLatest: { langsmith: "0.14.2" } });
  await runUpdate({ dryRun: true, effects: m.effects });
  assert.ok(m.calls.includes("registry.latest langsmith"));
  assert.equal(m.calls.some((call) => call.includes(">")), false);
  assert.deepEqual(m.state.runs[0].plan.deps.find((dep) => dep.name === "fakeparent>langsmith"), { name: "fakeparent>langsmith", from: "0.9.0", to: "0.14.2" });
});

test("a held package with a newer release is listed in the plan with its reason and never applied", async () => {
  const [name] = Object.keys(HELD);
  assert.ok(name, "HELD names at least one package");
  const m = fakeMachine({ extraPins: { [name]: "3.1.0" }, extraLatest: { [name]: "3.4.0" } });
  const result = await runUpdate({ dryRun: false, effects: m.effects });
  assert.equal(result.exitCode, 0);
  const run = m.state.runs[0];
  assert.equal(run.plan.deps.some((dep) => dep.name === name), false);
  assert.deepEqual(run.plan.held, [{ name, from: "3.1.0", to: "3.4.0", reason: HELD[name] }]);
  assert.equal(m.pins[name], "3.1.0");
  assert.match(formatPlan(run.plan).join("\n"), new RegExp("held: " + name.replace(/[/.]/g, "\\$&") + " 3\\.1\\.0 -> 3\\.4\\.0 \\(" ));
});

test("holds @opentelemetry/core at the pinned version, quoting what failed with the next major", async () => {
  const name = "@opentelemetry/core";
  const m = fakeMachine({ extraPins: { [name]: "2.12.1" }, extraLatest: { [name]: "3.1.2" } });
  await runUpdate({ dryRun: false, effects: m.effects });
  assert.equal(m.pins[name], "2.12.1");
  assert.deepEqual(m.state.runs[0].plan.held.map((dep) => [dep.name, dep.from, dep.to]), [[name, "2.12.1", "3.1.2"]]);
  assert.match(m.state.runs[0].plan.held[0].reason, /core 3\.1\.2 .*"Cannot read properties of undefined \(reading 'now'\)"/);
});

test("holds the driver below the major that refuses the MCP server's ids", async () => {
  const m = fakeMachine({ extraPins: { mongodb: "7.10.1" }, extraLatest: { mongodb: "8.0.0" } });
  await runUpdate({ dryRun: false, effects: m.effects });
  assert.equal(m.pins.mongodb, "7.10.1");
  assert.match(m.state.runs[0].plan.held.find((dep) => dep.name === "mongodb").reason, /mcp-core 3\.6\.0 .*bson 7.*BSONVersionError.*every suite stayed green/);
});

test("a red record names the failing test titles, the first few in full and a count of the rest", async () => {
  const titles = Array.from({ length: 9 }, (_, i) => `the runbook states pinned version number ${i + 1} of the band exactly`);
  const m = fakeMachine({ failSuite: "atlas-app", failedTitles: titles });
  await runUpdate({ dryRun: false, effects: m.effects });
  const run = m.state.runs[0];
  assert.equal(run.failedStep, "suite:atlas-app");
  for (const title of titles.slice(0, 5)) assert.ok(run.reason.includes(title), "names " + title);
  assert.match(run.reason, /and 4 more/);
  assert.ok(run.reason.length < 900);
});

test("runs every workspace suite, including the trace package, the evals and the checkpoint gate (lessons 2026-12-02: a package outside the list went red unseen)", async () => {
  const { SUITES } = await import("./updateCore.mjs");
  for (const name of ["atlas-app", "mongodbot-agent", "agents-mongodbot", "agents-mongodbot-gate", "mongodbot-local", "mongodbot-trace", "evals"]) {
    assert.ok(SUITES.includes(name), name);
  }
});

test("holds the SDK trio and the library band as one unit with the CLI, naming what actually failed on 2026-12-02", () => {
  for (const name of ["@langchain/langgraph", "deepagents", "langchain", "@mongodb-js/agent-engine-sdk", "@mongodb-js/agent-engine-sdk-langgraph", "@mongodb-js/agent-engine-runner-shared"]) {
    assert.match(HELD[name] ?? "", /one unit with the CLI/, name);
    assert.match(HELD[name] ?? "", /SDK 0\.11\.16.*messages channel must be an array/, name);
  }
  assert.equal("deepagents>langsmith" in HELD, false, "the split langsmith override is gone, so nothing is left to hold");
});

const nothingElseNewer = { latest: { fakepkg: "1.16.2", sdk: "0.11.16", zod: "4.6.7" }, skillsNewest: "c0", liveTools: 44 };

test("a new CLI alone is not applied while the band is held", async () => {
  const m = fakeMachine({ ...nothingElseNewer, atlasMode: "manual" });
  const result = await runUpdate({ dryRun: false, effects: m.effects });
  assert.equal(result.exitCode, 0);
  assert.equal(m.calls.some((c) => c.startsWith("clis.upgrade")), false);
  assert.equal(m.calls.some((c) => /^(store|install|services)/.test(c)), false);
  const run = m.state.runs[0];
  assert.equal(run.applied, false);
  const cli = run.plan.clis.find((entry) => entry.name === "agentengine");
  assert.equal(cli.mode, "manual", "the brief shows only a manual CLI under \"Needs you\"");
  assert.match(cli.reason, /held with the SDK pins and library band/);
});

test("a run with other changes neither upgrades nor backs up the held CLI", async () => {
  const m = fakeMachine();
  assert.equal((await runUpdate({ dryRun: false, effects: m.effects })).exitCode, 0);
  assert.equal(m.calls.includes("clis.upgrade agentengine"), false);
  assert.doesNotMatch(m.calls.find((c) => c.startsWith("store.backup")), /agentengine/);
  assert.equal(m.state.runs[0].versionsAfter.clis.agentengine, "0.1.126");
});

test("every package that moves only with the CLI is held, not just the SDK and the agent frameworks", () => {
  for (const name of ["@langchain/core", "@langchain/anthropic", "@langchain/openai", "@langchain/google-genai", "@opentelemetry/api", "zod"]) {
    assert.match(HELD[name] ?? "", /one unit with the CLI/, name);
  }
});

test("moves the assistant tools again: the agent builds the knowledge tools with its own metrics stub", () => {
  assert.equal("@mongodb-js/mcp-tools-assistant" in HELD, false);
});

test("a newer release of a CI action is applied with the update, as its own commit pin", async () => {
  const m = fakeMachine({ actionNewest: { "actions/checkout": "7.0.2" } });
  assert.equal((await runUpdate({ dryRun: false, effects: m.effects })).exitCode, 0);
  assert.ok(m.calls.includes("actions.apply actions/checkout:7.0.1->7.0.2@bbb"));
  assert.equal(m.calls.find((c) => c.startsWith("deps.apply")).includes("checkout"), false);
  const plan = m.state.runs[0].plan;
  assert.ok(plan.deps.some((dep) => dep.name === "actions/checkout" && dep.kind === "action"), "the brief lists what changed from plan.deps");
  assert.match(formatPlan(plan).join("\n"), /action: actions\/checkout 7\.0\.1 -> 7\.0\.2/);
});

test("a newer action alone is applied, and a failed run puts the workflow back", async () => {
  const m = fakeMachine({ ...nothingElseNewer, atlasMode: "manual", actionNewest: { "actions/checkout": "7.0.2" }, healthFailsOnce: true });
  const result = await runUpdate({ dryRun: false, effects: m.effects });
  assert.equal(result.exitCode, 1);
  assert.equal(m.calls.some((c) => c.startsWith("deps.apply")), false);
  assert.equal(m.disk["ci.yml"], "ci-v1\n");
});

for (const [title, options, reason] of [
  ["released an hour ago", { actionPublished: HOUR_AGO }, /minimum release age/],
  ["whose tag points to a commit made an hour ago", { committed: { "v7.0.2": HOUR_AGO } }, /tag points to a newer commit/],
  ["whose commit has no date", { committed: { "v7.0.2": undefined } }, /commit has no date/],
  ["younger than a longer age the repository sets", { minimumAgeMinutes: 14 * 1440 }, /minimum release age/],
  ["without a publication date", { actionPublished: null }, /no publication date/],
  ["of a new major version", { actionNewest: { "actions/checkout": "8.0.0" } }, /new major version/],
]) {
  test("a CI action release " + title + " is reported and the pin stays", async () => {
    const m = fakeMachine({ ...nothingElseNewer, atlasMode: "manual", actionNewest: { "actions/checkout": "7.0.2" }, ...options });
    assert.equal((await runUpdate({ dryRun: false, effects: m.effects })).exitCode, 0);
    assert.equal(m.calls.some((c) => c.startsWith("actions.apply")), false);
    assert.equal(m.disk["ci.yml"], "ci-v1\n");
    const { plan } = m.state.runs[0];
    assert.deepEqual(plan.deps, []);
    const [held] = plan.held.filter((entry) => entry.name === "actions/checkout");
    assert.match(held?.reason ?? "", reason);
    assert.match(formatPlan(plan).join("\n"), /held: actions\/checkout 7\.0\.1 -> /);
  });
}

test("while a new major is the newest release, the pin still moves along its own major to the newest release old enough", async () => {
  const m = fakeMachine({ ...nothingElseNewer, atlasMode: "manual", releases: [release("7.0.2"), release("8.0.0"), release("7.0.3", HOUR_AGO), release("8.1.0", HOUR_AGO), release("7.0.0")], shas: { "v7.0.2": "d" } });
  assert.equal((await runUpdate({ dryRun: false, effects: m.effects })).exitCode, 0);
  assert.ok(m.calls.includes("actions.apply actions/checkout:7.0.1->7.0.2@ddd"), m.calls.join("\n"));
  const lines = formatPlan(m.state.runs[0].plan).join("\n");
  assert.match(lines, /held: actions\/checkout 7\.0\.1 -> 8\.1\.0 \(new major version/);
  assert.match(lines, /held: actions\/checkout 7\.0\.1 -> 7\.0\.3 \(newer than the minimum release age/);
});

test("a release whose tag was pointed at a new commit is reported, and the newest sound one before it is taken", async () => {
  const m = fakeMachine({ ...nothingElseNewer, atlasMode: "manual", releases: [release("7.0.3"), release("7.0.2")], committed: { "v7.0.3": HOUR_AGO }, shas: { "v7.0.2": "d", "v7.0.3": "e" } });
  assert.equal((await runUpdate({ dryRun: false, effects: m.effects })).exitCode, 0);
  assert.ok(m.calls.includes("actions.apply actions/checkout:7.0.1->7.0.2@ddd"), m.calls.join("\n"));
  assert.match(formatPlan(m.state.runs[0].plan).join("\n"), /held: actions\/checkout 7\.0\.1 -> 7\.0\.3 \(its tag points to a newer commit/);
});

const notice = { name: "mongodb-diagnose", from: "834bcbd", to: "abc1234", mode: "manual", kind: "notice", reason: "review the diff before re-vendoring" };

test("what the freshness check cannot move reaches the brief as something that needs the owner, and applies nothing", async () => {
  const m = fakeMachine({ ...nothingElseNewer, cliNewest: "0.1.126", atlasMode: "manual", notices: [notice] });
  assert.equal((await runUpdate({ dryRun: false, effects: m.effects })).exitCode, 0);
  const run = m.state.runs[0];
  assert.equal(run.applied, false);
  assert.deepEqual(run.plan.clis.filter((cli) => cli.kind === "notice"), [notice]);
  assert.match(formatPlan(run.plan).join("\n"), /not newest: mongodb-diagnose 834bcbd -> abc1234 \(review the diff before re-vendoring\)/);
  assert.equal(m.calls.some((c) => c.startsWith("clis.upgrade")), false);
});

test("a freshness check that cannot run is told, and never turns the update red", async () => {
  const m = fakeMachine({ freshnessDown: true });
  assert.equal((await runUpdate({ dryRun: false, effects: m.effects })).exitCode, 0);
  const failed = m.state.runs[0].plan.clis.find((cli) => cli.kind === "notice");
  assert.equal(failed.name, "freshness check");
  assert.match(failed.reason, /freshness unreadable/);
});

const FENCE_TEST = "ship in those two skills only code fences that were approved, each command marked as the owner's";

test("a skill update with a fence nobody approved is held alone: the rest is applied and verified, and the brief names the hold", async () => {
  const m = fakeMachine({ refusedFence: FENCE_TEST, notices: [1, 2, 3].map((at) => ({ ...notice, name: "notice-" + at })), atlasMode: "auto" });
  assert.equal((await runUpdate({ dryRun: false, effects: m.effects })).exitCode, 0);
  const run = m.state.runs[0];
  assert.equal(run.outcome, "green");
  assert.equal(run.applied, true);
  assert.equal(m.state.skills, "c0");
  assert.equal(m.disk["skills/VENDORED.md"], "commit c0\n");
  assert.equal(m.pins.fakepkg, "1.17.1");
  assert.equal(m.disk["mcp-tools.catalogue.json"], "catalogue-v2\n");
  assert.equal(m.state.clis.atlas, "1.61.0");
  assert.equal(run.versionsAfter.skillsCommit, "c0");
  assert.equal(run.plan.skills, null);
  assert.deepEqual(run.plan.held.find((entry) => entry.name === "agent skills").failed, [FENCE_TEST]);
  const applied = m.calls.slice(m.calls.indexOf("store.restore"));
  assert.equal(m.calls.filter((c) => c.startsWith("skills.apply")).length, 1);
  assert.ok(applied.includes("deps.apply fakepkg:1.16.2->1.17.1,sdk:0.11.16->0.11.17"), applied.join("\n"));
  assert.equal(applied.filter((c) => c.startsWith("suite ")).length, m.calls.filter((c) => c.startsWith("suite ")).length, "every suite ran on the tree without the held update");
  assert.ok(applied.filter((c) => c.startsWith("suite ")).length >= 7);
  assert.deepEqual(m.state.restartedAt, ["mongodbot-stack", "mongodbot-runner"]);
  const brief = briefOf(run);
  assert.match(brief, /green\. Changed fakepkg 1\.16\.2 to 1\.17\.1/);
  assert.doesNotMatch(brief.split("Needs you")[0], /skills/);
  assert.match(brief, /Needs you: agent skills c0 to c1 \(held: its skill check failed, review it in vendoredAgentSkills\.test\.ts\)/);
});

test("when the held skill update was all there was, the tree is put back, nothing restarts and the brief says nothing was applied", async () => {
  const m = fakeMachine({ ...nothingElseNewer, skillsNewest: "c1", cliNewest: "0.1.126", atlasMode: "manual", refusedFence: FENCE_TEST });
  const before = JSON.parse(JSON.stringify(m.disk));
  assert.equal((await runUpdate({ dryRun: false, effects: m.effects })).exitCode, 0);
  const run = m.state.runs[0];
  assert.equal(run.outcome, "green");
  assert.equal(run.applied, false);
  assert.deepEqual(m.disk, before);
  assert.deepEqual(m.calls.slice(m.calls.indexOf("store.restore")).filter((c) => c !== "clis.probe"), ["store.restore", "install frozen", "build"]);
  assert.deepEqual(m.state.restartedAt, []);
  assert.match(briefOf(run), /green, nothing to apply\. Needs you: agent skills c0 to c1 \(held: /);
});

test("a failure after the skill update was held still rolls the whole update back", async () => {
  const m = fakeMachine({ refusedFence: FENCE_TEST, healthFailsOnce: true });
  const before = JSON.parse(JSON.stringify(m.disk));
  assert.equal((await runUpdate({ dryRun: false, effects: m.effects })).exitCode, 1);
  const run = m.state.runs[0];
  assert.equal(run.outcome, "red");
  assert.equal(run.failedStep, "health");
  assert.equal(run.rollback.ok, true);
  assert.deepEqual(m.disk, before);
  assert.equal(m.pins.fakepkg, "1.16.2");
  assert.equal(m.calls.filter((c) => c === "store.restore").length, 2);
});

test("a skill update that passes its check is applied, and the check runs on the installed tree before the suites", async () => {
  const m = fakeMachine();
  assert.equal((await runUpdate({ dryRun: false, effects: m.effects })).exitCode, 0);
  assert.equal(m.state.skills, "c1");
  const review = m.calls.indexOf("skills.review c1");
  assert.ok(review > m.calls.indexOf("build") && review < m.calls.findIndex((c) => c.startsWith("suite ")), m.calls.join("\n"));
  assert.equal(m.calls.includes("store.restore"), false);
});

test("an applied skill update records the upstream commit date in skills/VENDORED.md", async () => {
  const dir = scratchDir("skill-date-");
  try {
    const [from, to] = ["a".repeat(40), "c".repeat(40)];
    const put = (file, text) => {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), text);
    };
    put("agent/skills/VENDORED.md", `- Commit: ${from} (2026-11-25T10:22:13Z, "old")\n- Fetched: 2026-11-26\n`);
    put("agent/src/agent_mongodbot/fixtures/mongodb-agent-skills-aaaaaaa.git-blobs", "x  mongodb-connection/SKILL.md\n");
    put("agent/src/agent_mongodbot/vendoredAgentSkills.test.ts", `const PIN = "${from}";\n`);
    put("clone/skills/mongodb-connection/SKILL.md", "new\n");
    put("clone/LICENSE", "license\n");
    const skills = createSkills({
      agentDir: path.join(dir, "agent"),
      exec: async () => ({ status: 0, stdout: `100644 blob ${"d".repeat(40)}\tskills/mongodb-connection/SKILL.md\n`, stderr: "" }),
      cloneInto: async () => path.join(dir, "clone"),
      now: () => T0,
    });
    const m = fakeMachine();
    Object.assign(m.effects.skills, { read: () => skills.read(), apply: (newest) => skills.apply(newest), newest: async () => ({ commit: to, date: "2026-12-01T10:00:00Z", subject: "feat: x" }) });
    assert.equal((await runUpdate({ dryRun: false, effects: m.effects })).exitCode, 0);
    const written = readFileSync(path.join(dir, "agent/skills/VENDORED.md"), "utf8");
    assert.equal(written.split("\n")[0], `- Commit: ${to} (2026-12-01T10:00:00Z, "feat: x")`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const npm = (version, published = "2026-12-01T00:00:00Z") => ({ version, published });
const NOW_YOUNG = "newer than the minimum release age, a later update takes it";
const onlyFakepkg = { ...nothingElseNewer, atlasMode: "manual", latest: { fakepkg: "1.17.1", sdk: "0.11.16", zod: "4.6.7" } };
const movedTo = (run) => run.plan.deps.filter((dep) => dep.name === "fakepkg").map((dep) => dep.to);
const heldFor = (run) => run.plan.held.filter((entry) => entry.name === "fakepkg").map((entry) => [entry.to, entry.reason]);

test("an npm pin moves to the newest release older than the minimum release age, and the younger one is held and named", async () => {
  const m = fakeMachine({ ...onlyFakepkg, npmReleases: { fakepkg: [npm("1.16.2"), npm("1.16.3"), npm("1.17.0"), npm("1.17.1", HOUR_AGO)] } });
  assert.equal((await runUpdate({ dryRun: false, effects: m.effects })).exitCode, 0);
  const run = m.state.runs[0];
  assert.deepEqual(movedTo(run), ["1.17.0"]);
  assert.deepEqual(heldFor(run), [["1.17.1", NOW_YOUNG]]);
  assert.ok(m.calls.includes("deps.apply fakepkg:1.16.2->1.17.0"), m.calls.join("\n"));
  assert.match(formatPlan(run.plan).join("\n"), /held: fakepkg 1\.16\.2 -> 1\.17\.1 \(newer than the minimum release age/);
});

test("when every newer npm release is younger than the minimum age, nothing is written for it", async () => {
  const m = fakeMachine({ ...onlyFakepkg, npmReleases: { fakepkg: [npm("1.16.2"), npm("1.17.0", HOUR_AGO), npm("1.17.1", HOUR_AGO)] } });
  assert.equal((await runUpdate({ dryRun: false, effects: m.effects })).exitCode, 0);
  const run = m.state.runs[0];
  assert.equal(run.applied, false);
  assert.deepEqual(movedTo(run), []);
  assert.deepEqual(heldFor(run), [["1.17.1", NOW_YOUNG]]);
});

test("an npm release above the latest tag, a deprecated one and an undated one are not taken", async () => {
  const m = fakeMachine({
    ...onlyFakepkg,
    npmReleases: { fakepkg: [npm("1.16.9"), npm("1.17.0"), npm("1.17.1", HOUR_AGO), npm("2.0.0"), npm("1.16.10", undefined)].map((entry) => (entry.version === "1.16.10" ? { version: "1.16.10" } : entry)) },
    deprecated: { "fakepkg@1.17.0": "broken, use 1.17.1" },
  });
  assert.equal((await runUpdate({ dryRun: false, effects: m.effects })).exitCode, 0);
  const run = m.state.runs[0];
  assert.deepEqual(movedTo(run), ["1.16.9"]);
  assert.deepEqual(heldFor(run), [["1.17.1", NOW_YOUNG], ["1.16.10", "no publication date, move it by hand"]]);
});

test("a workspace that sets no minimum age takes the latest npm release at once", async () => {
  const m = fakeMachine({ ...onlyFakepkg, minimumAgeMinutes: 0, npmReleases: { fakepkg: [npm("1.17.0"), npm("1.17.1", HOUR_AGO)] } });
  assert.equal((await runUpdate({ dryRun: false, effects: m.effects })).exitCode, 0);
  assert.deepEqual(movedTo(m.state.runs[0]), ["1.17.1"]);
});

test("a runner stopped on purpose is left stopped, by the update and by its rollback", async () => {
  const green = fakeMachine({ resting: ["mongodbot-runner"] });
  assert.equal((await runUpdate({ dryRun: false, effects: green.effects })).run.outcome, "green");
  assert.deepEqual(green.state.restartedAt, ["mongodbot-stack"]);
  const red = fakeMachine({ resting: ["mongodbot-runner"], healthFailsOnce: true });
  await runUpdate({ dryRun: false, effects: red.effects });
  assert.deepEqual(red.state.restartedAt, ["mongodbot-stack", "mongodbot-stack"]);
});

test("the catalogue pin moves before the restart when the update changed the catalogue, and back on a rollback", async () => {
  const green = fakeMachine();
  await runUpdate({ dryRun: false, effects: green.effects });
  assert.deepEqual(green.calls.filter((c) => /^(pin|services\.restart mongodbot-runner)/.test(c)), ["pin.move catalogue-v2", "services.restart mongodbot-runner"]);
  const red = fakeMachine({ healthFailsOnce: true });
  await runUpdate({ dryRun: false, effects: red.effects });
  assert.deepEqual(red.calls.filter((c) => c.startsWith("pin")), ["pin.move catalogue-v2", "pin.move catalogue-v1"]);
});

test("the pin stays where it is when the catalogue did not change, or differed from the pin before the update", async () => {
  for (const options of [{ liveTools: 44 }, { pinCurrent: false }]) {
    const m = fakeMachine(options);
    await runUpdate({ dryRun: false, effects: m.effects });
    assert.deepEqual(m.calls.filter((c) => c.startsWith("pin")), [], JSON.stringify(options));
  }
});

test("a backup that cannot be written is recorded as a failed update", async () => {
  const machine = fakeMachine();
  machine.effects.store.backup = async () => {
    throw new Error("ENOSPC: no space left on device");
  };
  const { exitCode, run } = await runUpdate({ dryRun: false, effects: machine.effects });
  assert.equal(exitCode, 1);
  assert.deepEqual([run.outcome, run.failedStep, run.applied], ["red", "backup", false]);
  assert.match(run.reason, /ENOSPC/);
});

test("a final snapshot failure after changes were applied does not tell the owner nothing changed", async () => {
  const machine = fakeMachine();
  const read = machine.effects.skills.read;
  let calls = 0;
  machine.effects.skills.read = () => {
    calls += 1;
    if (calls >= 3) throw new Error("snapshot disk read failed");
    return read();
  };
  const { exitCode, run } = await runUpdate({ dryRun: false, effects: machine.effects });
  assert.equal(exitCode, 1);
  assert.deepEqual([run.outcome, run.failedStep, run.applied, run.rollback], ["red", "snapshot", true, undefined]);
  const line = redLine(run, { utcOffsetMinutes: 0 });
  assert.doesNotMatch(line, /before anything changed/i);
  assert.match(line, /after changes were applied.*without rolling them back/i);
});

test("a Google adapter requiring a newer held core cannot trigger an install or restart", async () => {
  const m = fakeMachine({
    ...nothingElseNewer,
    atlasMode: "manual",
    extraPins: { "@langchain/google": "0.2.21", "@langchain/core": "1.5.5" },
    extraLatest: { "@langchain/google": "0.2.22", "@langchain/core": "1.5.6" },
  });
  const result = await runUpdate({ dryRun: false, effects: m.effects });
  assert.equal(result.exitCode, 0);
  assert.equal(m.pins["@langchain/google"], "0.2.21");
  assert.equal(m.state.runs[0].applied, false);
  assert.deepEqual(m.state.runs[0].plan.held.map((dep) => dep.name).sort(), ["@langchain/core", "@langchain/google"]);
  assert.equal(m.calls.some((c) => /^(store|install|services)/.test(c)), false);
});

test("a changed skill inventory waits for review without installing or restarting", async () => {
  const m = fakeMachine({ ...nothingElseNewer, skillsNewest: "c1", atlasMode: "manual" });
  m.effects.skills.apply = async () => ({ ok: false, failed: ["added mongodb-example"], reason: "held: review changed skill folders" });
  assert.equal((await runUpdate({ dryRun: false, effects: m.effects })).exitCode, 0);
  const run = m.state.runs[0];
  assert.equal(run.applied, false);
  assert.deepEqual(run.plan.held.find((entry) => entry.name === "agent skills").failed, ["added mongodb-example"]);
  assert.match(briefOf(run), /review changed skill folders/);
  assert.equal(m.calls.some((c) => c.startsWith("install")), false);
  assert.deepEqual(m.state.restartedAt, []);
});

test("a staging failure leaves the active install, locks and running services alone", async () => {
  const m = fakeMachine(onlyFakepkg);
  const before = structuredClone(m.disk);
  m.effects.deps.stage = async () => { throw new Error("provider import failed"); };
  const { run } = await runUpdate({ dryRun: false, effects: m.effects });
  assert.equal(run.failedStep, "stage");
  assert.match(run.reason, /provider import failed/);
  assert.equal(run.applied, false);
  assert.deepEqual(m.disk, before);
  assert.equal(m.calls.some((call) => /^(store|install|services.restart|deps.apply)/.test(call)), false);
});

test("a catalogue pin read failure is distinguished from a dependency staging failure", async () => {
  const m = fakeMachine({ ...nothingElseNewer, liveTools: 45, atlasMode: "manual" });
  m.effects.pin.current = async () => { throw new Error("unreadable catalogue pin"); };
  const { run } = await runUpdate({ dryRun: false, effects: m.effects });
  assert.equal(run.failedStep, "pin");
  assert.equal(run.applied, false);
  assert.deepEqual(m.state.restartedAt, []);
});

test("independent skills and catalogue updates can pass on the current packages after a staging failure", async () => {
  const m = fakeMachine();
  const before = structuredClone(m.pins);
  m.effects.deps.stage = async () => { throw new Error("provider import failed"); };
  const { run } = await runUpdate({ dryRun: false, effects: m.effects });
  assert.equal(run.outcome, "green");
  assert.equal(run.applied, true);
  assert.deepEqual(m.pins, before);
  assert.equal(m.state.skills, "c1");
  assert.equal(m.disk["mcp-tools.catalogue.json"], "catalogue-v2\n");
  assert.ok(m.calls.filter((call) => call.startsWith("suite ")).length >= 7);
  assert.equal(m.calls.some((call) => call.startsWith("deps.apply")), false);
  assert.match(briefOf(run), /Held: fakepkg .*staging failed/);
});
