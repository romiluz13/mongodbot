"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

const APP = path.resolve(__dirname, "../..");
const RUNBOOK = process.env.RUNBOOK_PATH || path.resolve(APP, "../docs/deploy-runbook.md");
const PROBES = ["P1", "P2", "P3", "P4", "P5"];
const PLACEHOLDER = /<REPLACE:[A-Za-z0-9_.]+>/g;

function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(APP, rel), "utf8"));
}

function jsonIn(dir) {
  return fs
    .readdirSync(path.join(APP, dir))
    .filter((name) => name.endsWith(".json") && name !== "config.json")
    .sort()
    .map((name) => dir + "/" + name);
}

function configFiles() {
  return ["root_config.json", "functions/config.json", "data_sources/mongodb-atlas/config.json"].concat(jsonIn("triggers"), jsonIn("values"));
}

function runbook() {
  assert.ok(fs.existsSync(RUNBOOK), "the runbook does not exist: " + RUNBOOK);
  return fs.readFileSync(RUNBOOK, "utf8");
}

function placeholders() {
  const found = new Set();
  configFiles().forEach((rel) => {
    (fs.readFileSync(path.join(APP, rel), "utf8").match(PLACEHOLDER) || []).forEach((item) => found.add(item));
  });
  return Array.from(found).sort();
}

function valueFiles() {
  return jsonIn("values").map(readJson);
}

function missing(text, needles, wrap) {
  return needles.filter((needle) => text.indexOf(wrap(needle)) === -1);
}

const literal = (needle) => needle;
const code = (needle) => "`" + needle + "`";

test("the tree still has placeholders, Secrets, Values and triggers to check (the sync test is not vacuous)", () => {
  assert.ok(placeholders().length > 0, "no <REPLACE:...> placeholder found in the atlas-app config files");
  assert.ok(valueFiles().some((value) => value.from_secret === true), "no Secret-backed Value found");
  assert.ok(jsonIn("values").length > 0);
  assert.ok(jsonIn("triggers").length > 0);
});

test("the runbook exists", () => {
  assert.ok(runbook().length > 0);
});

test("the runbook names every <REPLACE:...> placeholder in the atlas-app config files", () => {
  assert.deepStrictEqual(missing(runbook(), placeholders(), literal), []);
});

test("the runbook names every Secret that a Secret-backed Value carries, in code font", () => {
  const secrets = valueFiles()
    .filter((value) => value.from_secret === true)
    .map((value) => value.value);
  assert.deepStrictEqual(missing(runbook(), secrets, code), []);
});

test("the runbook names every Value, in code font", () => {
  const names = valueFiles().map((value) => value.name);
  assert.deepStrictEqual(missing(runbook(), names, code), []);
});

test("the runbook names every trigger, in code font", () => {
  const names = jsonIn("triggers").map((rel) => readJson(rel).name);
  assert.deepStrictEqual(missing(runbook(), names, code), []);
});

test("the runbook has a section for each live probe P1 to P5", () => {
  const text = runbook();
  const absent = PROBES.filter((probe) => !new RegExp("^#{2,4} " + probe + "\\b", "m").test(text));
  assert.deepStrictEqual(absent, []);
});

const REPO = path.resolve(APP, "..");
const AGENT = path.join(REPO, "agents/mongodbot");

function sectionOf(text, headingPattern) {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => /^#{2,4} /.test(line) && headingPattern.test(line));
  assert.ok(start !== -1, "no heading matches " + headingPattern);
  const level = lines[start].match(/^#+/)[0].length;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const found = lines[i].match(/^(#{2,4}) /);
    if (found && found[1].length <= level) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

const MONGODBOT_NAMES = ["MONGODBOT_PROJECT_ID", "MONGODBOT_CLUSTER_NAME", "MONGODBOT_DATABASE_NAME", "MONGODBOT_OWNER_NAME", "MONGODBOT_TIME_ZONE", "MONGODBOT_TIME_ZONE_LABEL"];

function fenced(text, language, marker) {
  const blocks = text.split("```");
  for (let i = 1; i < blocks.length; i += 2) {
    const body = blocks[i];
    if (body.startsWith(language + "\n") && body.indexOf(marker) !== -1) return body.slice(language.length + 1);
  }
  return null;
}

test("the runbook has a heading 'Rotate the agent invoker key', and section 3.3 points to it", () => {
  const text = runbook();
  assert.match(text, /^#{2,4} Rotate the agent invoker key$/m);
  assert.ok(sectionOf(text, /^#{2,4} 3\.3 /).indexOf("Rotate the agent invoker key") !== -1);
});

test("the notices that point the owner to the rotation step are quoted in the runbook and still say it in the code", () => {
  const phrase = "the rotation step in the deploy runbook";
  const notice = sectionOf(runbook(), /^#{2,4} Rotate the agent invoker key$/m);
  assert.ok(notice.indexOf(phrase) !== -1, "the rotation section does not quote the notice");
  ["lib/gate/gateCore.js", "lib/poll/pollCore.js"].forEach((rel) => {
    assert.ok(fs.readFileSync(path.join(APP, rel), "utf8").indexOf(phrase) !== -1, rel + " no longer carries the pointer the runbook quotes");
  });
});

test("the runbook has a step before 4.5 that sets the watched target, the owner and the zone from the six MONGODBOT_ names", () => {
  const text = runbook();
  const step = sectionOf(text, /^#{2,4} 4\.4a /);
  ["watchedTarget", "projectId", "clusterName", "databaseName", "agents/mongodbot/src/agent_mongodbot/config.ts", "gateConfig", "timeZone", "utcOffsetMinutes", "timeZoneLabel"].forEach((needle) => {
    assert.ok(step.indexOf(needle) !== -1, "step 4.4a does not mention " + needle);
  });
  assert.ok(text.indexOf("### 4.4a ") !== -1 && text.indexOf("### 4.4a ") < text.indexOf("### 4.5 "), "4.4a must come before 4.5");
  const config = fs.readFileSync(path.join(AGENT, "src/agent_mongodbot/config.ts"), "utf8");
  MONGODBOT_NAMES.forEach((name) => {
    assert.ok(config.indexOf(name) !== -1, "config.ts no longer reads " + name);
    assert.ok(step.indexOf("agentengine secret set " + name) !== -1, "step 4.4a does not set " + name);
  });
});

test("the runbook has a question for the owner about which database to watch", () => {
  const questions = sectionOf(runbook(), /^## Questions for the operator/);
  assert.match(questions, /which database/i);
  assert.ok(questions.indexOf("databaseName") !== -1);
});

test("the target agreement check in the runbook runs, passes on matching values and fails on any mismatch", () => {
  const { spawnSync } = require("child_process");
  const os = require("os");
  const script = fenced(runbook(), "js", "watchedTarget");
  assert.ok(script !== null, "no js block with the agreement check");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runbook-target-"));
  try {
    const checker = path.join(dir, "check-target.js");
    fs.writeFileSync(checker, script);
    const gateFile = path.join(dir, "gateConfig.json");
    fs.writeFileSync(gateFile, JSON.stringify({ name: "gateConfig", from_secret: false, value: { groupId: "0123456789abcdef01234567", clusterName: "Cluster0", databaseName: "shop" } }));
    const mine = { MONGODBOT_PROJECT_ID: "0123456789abcdef01234567", MONGODBOT_CLUSTER_NAME: "Cluster0", MONGODBOT_DATABASE_NAME: "shop" };
    const run = (env, args) => spawnSync(process.execPath, [checker].concat(args), { encoding: "utf8", env: Object.assign({ PATH: process.env.PATH }, env) });
    assert.strictEqual(run(mine, [gateFile]).status, 0);
    assert.strictEqual(run(mine, []).status, 0);
    assert.notStrictEqual(run(Object.assign({}, mine, { MONGODBOT_CLUSTER_NAME: "Other" }), [gateFile]).status, 0);
    assert.notStrictEqual(run(Object.assign({}, mine, { MONGODBOT_DATABASE_NAME: "other" }), [gateFile]).status, 0);
    assert.notStrictEqual(run({}, []).status, 0);
    assert.notStrictEqual(run(Object.assign({}, mine, { MONGODBOT_PROJECT_ID: "nothex" }), []).status, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the runbook has a memory step with configure, apply and status, and a guardrails and policy checklist before the deploy", () => {
  const text = runbook();
  const memory = sectionOf(text, /^#{2,4} 4\.3a /);
  ["agentengine memory configure", "agentengine memory apply", "agentengine memory status", "Atlas Flex", "VOYAGE_API_KEY"].forEach((needle) => {
    assert.ok(memory.indexOf(needle) !== -1, "step 4.3a does not mention " + needle);
  });
  const checklist = sectionOf(text, /^#{2,4} 4\.5a /);
  ["output_validation", "AUTHORIZED_TOOLS", "AUTHORIZED_MODELS", "MAX_TOOL_CALLS_PER_EXECUTION", "MAX_TOKENS_PER_SESSION", "inputGuard"].forEach((needle) => {
    assert.ok(checklist.indexOf(needle) !== -1, "step 4.5a does not mention " + needle);
  });
  assert.ok(text.indexOf("### 4.5a ") < text.indexOf("### 4.6 "), "4.5a must come before the deploy in 4.6");
});

test("step 4.6 checks lockfile_mode, executor_type and the pinned deepagents version", () => {
  const step = sectionOf(runbook(), /^#{2,4} 4\.6 /);
  ["lockfile_mode", "executor_type", "agentengine build --json", "agentengine build logs"].forEach((needle) => {
    assert.ok(step.indexOf(needle) !== -1, "step 4.6 does not mention " + needle);
  });
  const pinned = JSON.parse(fs.readFileSync(path.join(AGENT, "package.json"), "utf8")).dependencies.deepagents;
  assert.ok(step.indexOf("deepagents " + pinned) !== -1 || step.indexOf("`deepagents` " + pinned) !== -1, "step 4.6 does not state the pinned deepagents " + pinned);
});

// The runbook names the pinned band in prose and as a package.json line. Every version it gives for a package that
// package.json pins (as a dependency or an override) must be the pin, so the weekly update job rewriting the pins
// cannot leave the runbook describing the old band. The `Status:` header is history and is not checked.
test("every version the runbook states for a pinned package is the pin in package.json", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(AGENT, "package.json"), "utf8"));
  const exact = /^\d+\.\d+\.\d+$/;
  const pins = {};
  Object.keys(pkg.dependencies || {}).forEach((name) => {
    if (exact.test(pkg.dependencies[name])) pins[name] = pkg.dependencies[name];
  });
  Object.keys(pkg.overrides || {}).forEach((name) => {
    const value = pkg.overrides[name];
    if (typeof value === "string" && exact.test(value)) pins[name] = pins[name] || value;
  });
  assert.ok(Object.keys(pins).length >= 5, "package.json pins too few packages for this check to mean anything");
  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const lines = runbook().split("\n").filter((line) => !line.startsWith("Status:"));
  const wrong = [];
  let mentions = 0;
  Object.keys(pins).forEach((name) => {
    const prose = new RegExp("(?<![\\w@/>-])`?" + escape(name) + "`?(?: (?:must be|is))? `?(\\d+\\.\\d+\\.\\d+)", "g");
    const json = new RegExp("\"" + escape(name) + "\":\\s*\"(\\d+\\.\\d+\\.\\d+)\"", "g");
    lines.forEach((line) => {
      [prose, json].forEach((pattern) => {
        pattern.lastIndex = 0;
        let hit;
        while ((hit = pattern.exec(line)) !== null) {
          mentions += 1;
          if (hit[1] !== pins[name]) wrong.push(name + " " + hit[1] + " (package.json pins " + pins[name] + ")");
        }
      });
    });
  });
  assert.ok(mentions >= 5, "the runbook states fewer than five pinned versions, so this check is vacuous");
  assert.deepStrictEqual(wrong, []);
});

test("probe P1 has the manual check that each claim's '(from <tool>)' label fits the claim", () => {
  const probe = sectionOf(runbook(), /^#{2,4} P1\b/);
  assert.ok(probe.indexOf("(from <tool>)") !== -1);
  assert.match(probe, /replication/i);
  assert.match(probe, /fail/i);
});

test("the runbook has one note on egress that quotes the docs and the CLI refusal and gives the honest fallback", () => {
  const text = runbook();
  assert.ok(text.indexOf("Deploy is refused if the file does not declare an egress policy") !== -1);
  assert.ok(text.indexOf("agent.yaml has no network egress policy. Add network.egress_mode (deny_all, allow_list, or allow_all), destinations under network.egress, or sandbox network egress before deploying.") !== -1);
  assert.ok(text.indexOf("stop and report the refusal text") !== -1, "the fallback must report the refusal text, not run the egress command again");
  assert.ok(text.indexOf("agentengine agent egress mode") === -1, "both manifests already declare allow_list, so the mode command cannot clear a refusal");
  assert.ok(text.indexOf("never add `--yes`") !== -1);
  assert.ok(text.indexOf("a manifest change the operator decides") !== -1, "moving to a top-level network block is the operator's decision, in both manifests");
  assert.ok(text.indexOf("`network.egress`") !== -1);
});

test("the runbook tells the owner never to paste a Telegram bot token or an ae_sa_sk_ secret into chat", () => {
  const text = runbook();
  assert.ok(text.indexOf("`ae_sa_sk_`") !== -1);
  assert.match(text, /never paste/i);
  assert.match(text, /bot token/i);
  assert.match(text, /redact/i);
});

test("P2 names the recall tools the agent registers and runs as the configured owner id", () => {
  const probe = sectionOf(runbook(), /^#{2,4} P2\b/);
  const source = fs.readFileSync(path.resolve(REPO, "packages/mongodbot-agent/src/memoryTools.ts"), "utf8");
  const names = [source.match(/MEMORY_CONTEXT_TOOL = "([a-z_]+)"/)[1], source.match(/MEMORY_EPISODES_TOOL = "([a-z_]+)"/)[1]];
  assert.deepStrictEqual(names, ["recall_memory", "recall_episodes"]);
  names.forEach((name) => assert.ok(probe.indexOf("`" + name + "`") !== -1, "P2 does not name " + name));
  assert.ok(probe.indexOf("--user-id <agentUserId>") !== -1);
  assert.doesNotMatch(probe, /--user-id (?!<agentUserId>)[a-z]/);
});

test("the runbook explains the runtime diagnostics setting where it covers logs", () => {
  const text = runbook();
  const reading = text.slice(text.indexOf("Reading the state."));
  assert.ok(reading.indexOf("diagnostics.logRuntimeLifecycle") !== -1);
  assert.ok(reading.indexOf("[runtime-diag]") !== -1);
  const config = fs.readFileSync(path.join(AGENT, "src/agent_mongodbot/config.ts"), "utf8");
  assert.ok(config.indexOf("logRuntimeLifecycle") !== -1);
});

test("the runbook and both manifests cite main.ts by a symbol that exists, never by a line number", () => {
  const main = fs.readFileSync(path.join(AGENT, "src/agent_mongodbot/main.ts"), "utf8");
  for (const [name, text] of [
    ["deploy-runbook.md", runbook()],
    ["agent.yaml", fs.readFileSync(path.join(AGENT, "agent.yaml"), "utf8")],
    ["agent.canary.yaml", fs.readFileSync(path.join(AGENT, "agent.canary.yaml"), "utf8")],
  ]) {
    assert.doesNotMatch(text, /main\.ts:\d/, `${name} cites main.ts by line; every edit to main.ts moves it`);
  }
  for (const call of ["new AgentEngineToolSandboxBackend(", "registerMemoryTools(app, { owner })"]) {
    assert.ok(main.indexOf(call) !== -1, `main.ts no longer calls ${call}, which the runbook and manifests cite`);
  }
});

test("the runbook names every trigger file's function and states the shipped trigger and Function counts", () => {
  const text = runbook();
  const words = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
  const triggers = jsonIn("triggers").map(readJson);
  const functions = readJson("functions/config.json").map((entry) => entry.name);
  assert.deepStrictEqual(triggers.map((trigger) => trigger.event_processors.FUNCTION.config.function_name).sort(), functions.slice().sort());
  assert.deepStrictEqual(missing(text, functions, code), []);
  const count = words[triggers.length];
  const stale = (text.match(/(?<!one of )\b(zero|one|two|three|four|five|six|seven|nine|ten|eleven|twelve) (triggers|Functions)\b/g) || []).filter((phrase) => phrase.split(" ")[0] !== count);
  assert.deepStrictEqual(stale, []);
  ["all " + count + " Functions private", "The " + count + " Functions run as system", "all " + count + " triggers show enabled", count + " triggers and eleven Values"].forEach((phrase) =>
    assert.ok(text.indexOf(phrase) !== -1, "the runbook does not say: " + phrase),
  );
});

test("the runbook provisions and enumerates every secret the agent manifest declares", () => {
  const text = runbook();
  const manifest = fs.readFileSync(path.join(AGENT, "agent.yaml"), "utf8");
  const blocks = manifest.split(/^\s+secrets:\n/m).slice(1);
  const lists = blocks.map((block) => block.split("\n").map((line) => line.match(/^\s+- ([A-Z][A-Z0-9_]*)\s*$/)).filter(Boolean).map((match) => match[1]));
  assert.ok(lists.length >= 2 && lists.every((list) => list.length > 0), "agent.yaml sandbox secret lists were not found");
  const names = Array.from(new Set([].concat(...lists))).sort();
  assert.ok(names.indexOf("MONGODB_DATABASE") !== -1);
  assert.deepStrictEqual(missing(text, names.map((name) => "agentengine secret set " + name), literal), []);
  assert.ok(text.indexOf("agentengine secret set MONGODB_DATABASE --workspace-scope") !== -1);
  const pass = sectionOf(text, /^#{2,4} 4\.1 /);
  ["agent", "tool"].forEach((sandbox, index) => {
    const enumeration = lists[index].map((name) => "`" + name + "`").join(", ");
    assert.ok(pass.indexOf("`sandboxes." + sandbox + ".secrets`") !== -1 && pass.indexOf(enumeration) !== -1, "4.1 does not enumerate the " + sandbox + " sandbox secrets: " + enumeration);
  });
});

test("the runbook states the idle TTLs, the two conversation settings, the known pool limit and the eval setting", () => {
  const step = sectionOf(runbook(), /^#{2,4} Chat conversations and the sandbox pool$/);
  const manifest = fs.readFileSync(path.join(REPO, "agents/mongodbot/agent.yaml"), "utf8");
  assert.strictEqual(manifest.match(/tool_idle_ttl_seconds: (\d+)/)[1], "1800");
  ["1800", "`chatIdleMinutes`", "`chatMaxTurns`", "`/new`", "pool full", "up to 30 minutes", "second `/new` within 30 minutes", "fails or suspends", "costs money", "operator's call", "`\"chatMaxTurns\": 1`", "restart mongodbot-runner"].forEach((needle) => {
    assert.ok(step.indexOf(needle) !== -1, "the step does not say " + needle);
  });
  assert.strictEqual(runbook().indexOf("idle TTL 3600"), -1);
});

test("P3's pass line forbids no tool the agent manifest allows", () => {
  const pass = sectionOf(runbook(), /^#{2,4} P3\b/).split("\n").find((line) => line.startsWith("- Pass:"));
  const manifest = fs.readFileSync(path.join(AGENT, "agent.yaml"), "utf8");
  const allowed = manifest.split(/^\s+allowed_tools:\n/m)[1].split("\n").map((line) => line.match(/^\s+- ([a-z-]+)\s*$/)).filter(Boolean).map((match) => "mongodb__" + match[1].replace(/-/g, "_"));
  assert.ok(allowed.length >= 15 && allowed.indexOf("mongodb__find") !== -1);
  assert.deepStrictEqual(allowed.filter((tool) => pass.indexOf("`" + tool + "`") !== -1), []);
  assert.ok(pass.indexOf("`mongodb__atlas_connect_cluster` is not callable") !== -1);
});

test("the runbook points at nothing that exists only on the author's machine", () => {
  const text = runbook();
  assert.doesNotMatch(text, /\/Users\//);
  assert.doesNotMatch(text, /\.team|\.ddd|research\/|\b[Tt]asks?[ \/][0-9]|\b[Rr]eview [0-9]|\b[Tt]ickets? [0-9]|\b[Pp]lan [A-Z][0-9]|SKILL\.md:[0-9]/);
});
