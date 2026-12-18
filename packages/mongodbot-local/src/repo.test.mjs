import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, globSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { parseEnv } from "node:util";

import { loadConfig } from "./config.mjs";
import { tempDir } from "./testSupport.mjs";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const json = (file) => JSON.parse(readFileSync(file, "utf8"));

function workspacePackages() {
  return ["agents", "packages"].flatMap((group) =>
    readdirSync(path.join(ROOT, group), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(group, entry.name))
      .filter((dir) => readdirSync(path.join(ROOT, dir)).includes("package.json")),
  );
}

// The real pnpm resolves each root script in a copy of the workspace whose package scripts only say that they ran.
const noPnpm = spawnSync("pnpm", ["--version"], { env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: "1" } }).error ? "no pnpm on PATH" : false;

test("every root script reaches the package scripts it names, and none is taken by a pnpm command of the same name", { skip: noPnpm }, () => {
  const tmp = tempDir();
  try {
    const workspace = path.join(tmp.dir, "workspace");
    const home = path.join(tmp.dir, "home");
    mkdirSync(home, { recursive: true });
    const { scripts } = json(path.join(ROOT, "package.json"));
    const copy = (dir, manifest) => {
      mkdirSync(path.join(workspace, dir), { recursive: true });
      writeFileSync(path.join(workspace, dir, "package.json"), JSON.stringify(manifest));
    };
    copy(".", { name: "workspace-copy", private: true, scripts });
    writeFileSync(path.join(workspace, "pnpm-workspace.yaml"), 'packages:\n  - "agents/*"\n  - "packages/*"\n');
    for (const dir of workspacePackages()) {
      const { name, scripts: own = {} } = json(path.join(ROOT, dir, "package.json"));
      copy(dir, { name, version: "0.0.0", scripts: Object.fromEntries(Object.keys(own).filter((script) => !script.startsWith("pre")).map((script) => [script, "echo ran:" + name + ":" + script])) });
    }
    assert.ok(Object.keys(scripts).includes("local:setup"));
    for (const [name, command] of Object.entries(scripts)) {
      const wanted = command.split("&&").map((part) => {
        const found = /^pnpm --filter (\S+?)(?:\.\.\.)? (?:run )?([\w:-]+)$/.exec(part.trim());
        assert.ok(found, name + " is not a pnpm --filter script: " + part);
        return "ran:" + found[1] + ":" + found[2];
      });
      const run = spawnSync("pnpm", ["run", name], {
        cwd: workspace,
        encoding: "utf8",
        timeout: 60000,
        env: { PATH: process.env.PATH, HOME: home, SHELL: "/bin/sh", npm_config_verify_deps_before_run: "false", NODE_DISABLE_COMPILE_CACHE: "1" },
      });
      const lines = run.stdout.split("\n");
      for (const marker of wanted) assert.ok(lines.some((line) => line.endsWith(marker) && !line.includes("echo ")), name + " did not run " + marker + ":\n" + run.stdout + run.stderr);
      assert.strictEqual(run.status, 0, name + ": " + run.stderr);
    }
  } finally {
    tmp.remove();
  }
});

test("git ignores a local run directory, a secrets file and run output wherever they are put in the tree", () => {
  const tmp = tempDir();
  try {
    mkdirSync(path.join(tmp.dir, "agents/mongodbot"), { recursive: true });
    for (const file of [".gitignore", "agents/mongodbot/.gitignore"]) writeFileSync(path.join(tmp.dir, file), readFileSync(path.join(ROOT, file)));
    const env = { PATH: process.env.PATH, HOME: tmp.dir, GIT_CONFIG_NOSYSTEM: "1" };
    assert.strictEqual(spawnSync("git", ["init", "-q"], { cwd: tmp.dir, env }).status, 0);
    const ignored = (file) => spawnSync("git", ["check-ignore", "-q", "--no-index", file], { cwd: tmp.dir, env }).status === 0;
    for (const file of [".local-run/values.json", "packages/mongodbot-local/.local-run/values.json", "secrets.env", "packages/mongodbot-local/secrets.env", "nohup.out", "agents/mongodbot/run.out", "agents/mongodbot/.env", "agents/mongodbot/.env.example", ".env.example", "agents/mongodbot/mcp-config.json", "agents/mongodbot/mcp-secret.json"]) {
      assert.ok(ignored(file), file + " is not ignored");
    }
    for (const file of ["packages/mongodbot-local/values.example.json", "packages/mongodbot-local/secrets.sample", "agents/mongodbot/env.sample", "agents/mongodbot/mcp-config.example.json", "agents/mongodbot/mcp-secret-metadata.example.json"]) {
      assert.ok(!ignored(file), file + " must stay in the tree");
    }
  } finally {
    tmp.remove();
  }
});

test("the values template is refused untouched, loads once its placeholders are filled, and holds every value the Functions are given", () => {
  const tmp = tempDir();
  try {
    const untouched = readFileSync(path.join(ROOT, "packages/mongodbot-local/values.example.json"), "utf8");
    writeFileSync(path.join(tmp.dir, "values.json"), untouched);
    assert.throws(() => loadConfig({}, tmp.dir), /gateConfig\.groupId, gateConfig\.clusterName, gateConfig\.databaseName, atlasSignalClientId, invokeConfig\.projectId, invokeConfig\.workspaceId/);
    writeFileSync(path.join(tmp.dir, "values.json"), untouched.replace(/<REPLACE:[^">]*>/g, "filled1"));
    const config = loadConfig({}, tmp.dir);
    assert.strictEqual(config.telegram, "stand-in");
    assert.deepStrictEqual(config.stack, {});

    const app = path.join(ROOT, "atlas-app");
    const template = json(path.join(tmp.dir, "values.json"));
    const declared = readdirSync(path.join(app, "values")).map((file) => json(path.join(app, "values", file)));
    for (const value of declared.filter((value) => !value.from_secret)) {
      assert.ok(template[value.name] !== undefined, value.name + " is missing from the template");
      if (typeof value.value === "object") assert.deepStrictEqual(Object.keys(value.value).filter((key) => template[value.name][key] === undefined), [], value.name + " is missing keys");
    }
    const { createInvokeClient } = createRequire(import.meta.url)(path.join(app, "lib/invoke/index.js"));
    const noop = () => {};
    createInvokeClient({ request: noop, getToken: noop, bindExecution: noop, clock: { setTimeout: noop, clearTimeout: noop } }, config.values.invokeConfig);
  } finally {
    tmp.remove();
  }
});

// Node expands a quoted glob itself from 21 on; a bare directory argument runs its tests only on some of the versions the tree allows.
test("a package's node --test script and CONTRIBUTING.md name test files by a quoted glob that matches them", () => {
  const scripts = workspacePackages()
    .map((dir) => [dir, json(path.join(ROOT, dir, "package.json")).scripts?.test ?? ""])
    .filter(([, script]) => /^node .*--test(?= |$)/.test(script));
  assert.deepStrictEqual(scripts.map(([dir]) => dir).sort(), ["packages/mongodbot-local", "packages/mongodbot-trace"]);
  for (const [dir, script] of scripts) {
    const found = /^node --require \.\.\/\.\.\/scripts\/test-guard\.cjs --test(?: --test-concurrency=1)? "([^"]*\*[^"]*)"$/.exec(script);
    assert.ok(found, dir + ": " + script);
    assert.ok(globSync(found[1], { cwd: path.join(ROOT, dir) }).length > 0, dir + ": " + found[1] + " matches nothing");
  }
  const commands = [...readFileSync(path.join(ROOT, "CONTRIBUTING.md"), "utf8").matchAll(/node(?: --require \S+)? --test([^)\n#]*)/g)];
  assert.ok(commands.length > 0, "CONTRIBUTING.md names no node --test command");
  for (const [, args] of commands) {
    assert.ok(/^\s*("[^"]*\*[^"]*")?\s*$/.test(args), "CONTRIBUTING.md: node --test" + args);
  }
});

const text = (file) => readFileSync(path.join(ROOT, file), "utf8");

// The shape is the Atlas Admin API's CreateGroupMcpConfigRequest and ServiceAccountSecretRequest.
test("the shipped MCP configuration example asks for a read-only role in the shape the Atlas API takes, and the setup guide creates it", () => {
  const config = json(path.join(ROOT, "agents/mongodbot/mcp-config.example.json"));
  assert.deepStrictEqual(Object.keys(config).sort(), ["ipAccessList", "mcpConfigName", "roles"]);
  assert.match(config.mcpConfigName, /^[\p{L}\p{N}\-_.,' ]{1,64}$/u);
  assert.deepStrictEqual(config.roles, ["GROUP_DATA_ACCESS_READ_ONLY"]);
  assert.deepStrictEqual(config.ipAccessList.map((entry) => Object.keys(entry)), [["ipAddress"]]);
  assert.match(config.ipAccessList[0].ipAddress, /^<REPLACE:[^>]+>$/);
  const secret = json(path.join(ROOT, "agents/mongodbot/mcp-secret-metadata.example.json"));
  assert.deepStrictEqual(Object.keys(secret), ["secretExpiresAfterHours"]);
  assert.ok(Number.isInteger(secret.secretExpiresAfterHours) && secret.secretExpiresAfterHours > 0);
  const setup = text("docs/setup.md");
  for (const needed of ["mcp-config.example.json", "mcp-secret-metadata.example.json", "createGroupMcpConfig", "createGroupMcpSecret"]) assert.ok(setup.includes(needed), "docs/setup.md does not mention " + needed);
});

// The anchors GitHub gives headings: lower case, spaces to hyphens, other punctuation removed, a repeat numbered.
function anchorsOf(markdown) {
  const seen = new Map();
  const anchors = new Set();
  for (const [, title] of markdown.replace(/^(```|~~~)[\s\S]*?^\1/gm, "").matchAll(/^#{1,6}[ \t]+(.+?)[ \t]*$/gm)) {
    const slug = title.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "").replaceAll(" ", "-");
    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    anchors.add(count ? slug + "-" + count : slug);
  }
  return anchors;
}

function linksOf(root) {
  const read = (file) => readFileSync(path.join(root, file), "utf8");
  const documents = ["*.md", "docs/**/*.md", ".github/**/*.md"].flatMap((pattern) => globSync(pattern, { cwd: root }));
  const broken = [];
  for (const file of documents) {
    for (const [, target] of read(file).matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^[a-z]+:/.test(target)) continue;
      const [linked, anchor] = target.split("#");
      // Only the root README may link out of the tree: its CI badge reaches the repository's own pages as ../../ on GitHub.
      const workflow = file === "README.md" && /^\.\.\/\.\.\/actions\/workflows\/([^/?]+)(?:\/badge\.svg)?(?:\?.*)?$/.exec(linked);
      const reached = workflow ? path.join(".github/workflows", workflow[1]) : linked ? path.join(path.dirname(file), linked) : file;
      if (!existsSync(path.join(root, reached))) broken.push(file + " links to " + target);
      else if (anchor !== undefined && reached.endsWith(".md") && !anchorsOf(read(reached)).has(anchor)) broken.push(file + " links to a heading that is not there: " + target);
    }
  }
  return { documents, broken };
}

test("AGENTS.md says where each skill it names comes from, and every relative link in the docs reaches a file and a heading", () => {
  const agents = text("AGENTS.md");
  for (const skill of ["atlas-agent-engine-docs", "atlas-agent-engine"]) {
    assert.ok(agents.includes("(https://github.com/mongodb/agents/tree/4eea8f3309a4212d0b47095583a2c847f9e60093/.agents/skills/" + skill + ")"), "AGENTS.md has no source for " + skill);
  }
  const { documents, broken } = linksOf(ROOT);
  assert.ok(documents.includes("README.md"));
  assert.deepStrictEqual(broken, []);
});

test("only the README at the root may link to a workflow's page above the tree", () => {
  const tmp = tempDir();
  try {
    mkdirSync(path.join(tmp.dir, ".github/workflows"), { recursive: true });
    mkdirSync(path.join(tmp.dir, "docs"));
    writeFileSync(path.join(tmp.dir, ".github/workflows/ci.yml"), "name: ci\n");
    const link = "../../actions/workflows/ci.yml";
    writeFileSync(path.join(tmp.dir, "README.md"), "[![ci](" + link + "/badge.svg)](" + link + ") [gone](../../actions/workflows/gone.yml)\n");
    for (const file of ["CONTRIBUTING.md", "docs/a.md", ".github/b.md"]) writeFileSync(path.join(tmp.dir, file), "[ci](" + link + ")\n");
    assert.deepStrictEqual(linksOf(tmp.dir).broken.sort(), [
      ".github/b.md links to " + link,
      "CONTRIBUTING.md links to " + link,
      "README.md links to ../../actions/workflows/gone.yml",
      "docs/a.md links to " + link,
    ]);
  } finally {
    tmp.remove();
  }
});

test("a heading's anchor is the one GitHub makes, and a comment in a code block is no heading", () => {
  const markdown = ["# MongoDBot", "### `agents/mongodbot/.env`", "### 1. Clone, install, build", "## [Why](x.md) it can't: `$queryStats` and a_b", "## Stop", "## Stop", "```bash", "# not a heading", "```"].join("\n");
  assert.deepStrictEqual([...anchorsOf(markdown)], ["mongodbot", "agentsmongodbotenv", "1-clone-install-build", "why-it-cant-querystats-and-a_b", "stop", "stop-1"]);
});

test("the runner's secrets sample, once filled in, gives the runner every variable it reads and leaves none for a child", () => {
  const tmp = tempDir();
  try {
    writeFileSync(path.join(tmp.dir, "values.json"), text("packages/mongodbot-local/values.example.json").replace(/<REPLACE:[^">]*>/g, "filled1"));
    const sample = text("packages/mongodbot-local/secrets.sample");
    assert.deepStrictEqual(Object.values(parseEnv(sample)).filter((value) => value !== ""), [], "the sample must carry no value");
    const env = parseEnv(sample.replace(/^#\s*(?=[A-Z_]+=$)/gm, "").replace(/^([A-Z_]+)=$/gm, "$1=filled-$1"));
    const target = [];
    const config = loadConfig(env, tmp.dir);
    assert.strictEqual(config.secrets.atlasSignalClientSecret, "filled-ATLAS_SIGNAL_CLIENT_SECRET");
    assert.deepStrictEqual(config.writeGate, { anthropicApiKey: "filled-ANTHROPIC_API_KEY", geminiApiKey: "filled-GEMINI_API_KEY", writeClientId: "filled-ATLAS_MCP_WRITE_CLIENT_ID", writeClientSecret: "filled-ATLAS_MCP_WRITE_CLIENT_SECRET", agentClientId: "filled-ATLAS_MCP_CLIENT_ID", agentClientSecret: undefined, removalClientId: "filled-ATLAS_REMOVAL_CLIENT_ID", removalClientSecret: "filled-ATLAS_REMOVAL_CLIENT_SECRET" });
    assert.deepStrictEqual(Object.keys(env).sort(), target);
  } finally {
    tmp.remove();
  }
});

test("the agent's env sample names every secret agent.yaml lists, carries no value that must be secret, and never the write credential", () => {
  const sample = text("agents/mongodbot/env.sample");
  const named = [...sample.matchAll(/^#?\s*([A-Z_]+)=/gm)].map((found) => found[1]);
  const manifest = [...text("agents/mongodbot/agent.yaml").matchAll(/^\s+- ([A-Z][A-Z_]+)$/gm)].map((found) => found[1]);
  assert.ok(manifest.includes("ATLAS_MCP_CLIENT_SECRET"));
  assert.deepStrictEqual([...new Set([...manifest, "VOYAGE_API_KEY"])].filter((name) => !named.includes(name)), []);
  assert.deepStrictEqual(named.filter((name) => name.startsWith("ATLAS_MCP_WRITE")), []);
  assert.deepStrictEqual(Object.keys(parseEnv(sample)).filter((name) => /KEY|SECRET|CLIENT/.test(name) && parseEnv(sample)[name] !== "" && !(["MONID_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"].includes(name) && parseEnv(sample)[name] === "none")), []);
});

// `agentengine dev up` refuses to start while a name a sandbox's secrets list holds is empty in .env. Failures name
// settings only, never a value of the sample.
test("filling what the configuration page calls required is enough: every other name agent.yaml lists ships a value", () => {
  const sample = parseEnv(text("agents/mongodbot/env.sample"));
  const page = text("docs/configuration.md");
  const section = page.slice(page.indexOf("## `agents/mongodbot/.env`"), page.indexOf("## `secrets.env`"));
  const rows = [...section.matchAll(/^\| (`.+?) \| (.+?) \|$/gm)].map(([, names, need]) => ({ names: [...names.matchAll(/`([A-Z_]+)`/g)].map((found) => found[1]), need }));
  const listed = [...new Set([...text("agents/mongodbot/agent.yaml").matchAll(/^\s+- ([A-Z][A-Z_]+)$/gm)].map((found) => found[1]))];
  const need = (name) => rows.find((row) => row.names.includes(name))?.need ?? "";
  const ships = (name) => (sample[name] ?? "").trim() !== "";
  assert.deepStrictEqual(listed.filter((name) => !need(name).startsWith("required") && !ships(name)), [], "neither shipped with a value nor documented as required");
  const optional = { MONGODBOT_OWNER_NAME: "the owner", MONGODBOT_TIME_ZONE: "UTC", MONGODBOT_TIME_ZONE_LABEL: "none", MONID_API_KEY: "none", MONGODBOT_MODEL: "none", MONGODBOT_BACKUP_MODEL: "none", ANTHROPIC_API_KEY: "none", GEMINI_API_KEY: "none" };
  assert.deepStrictEqual(listed.filter((name) => need(name).startsWith("optional")).sort(), Object.keys(optional).sort());
  assert.deepStrictEqual(Object.keys(optional).filter((name) => sample[name] !== optional[name]), [], "an optional setting does not ship as not set");
});
