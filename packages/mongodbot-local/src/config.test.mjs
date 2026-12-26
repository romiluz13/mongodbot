import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { loadConfig } from "./config.mjs";
import { STAND_IN_TOKEN } from "./telegramStandIn.mjs";
import { runnerClaim, tempDir } from "./testSupport.mjs";

// secrets.env may be written the way env.sample is, where a setting that is not set is the word `none`. A key that is
// the word `none` is not a key: the Sentinel must skip that provider instead of sending `none` as its credential.
test("a model key written none counts as not set, so the write gate is not handed the word none as a key", () => {
  const tmp = tempDir();
  try {
    writeFileSync(path.join(tmp.dir, "values.json"), JSON.stringify({ _telegram: "real", pollConfig: {}, gateConfig: {}, telegramChatId: "1", invokeConfig: {}, agentEngineClientId: "local-stub", agentEngineClientSecret: "local-stub" }));
    const config = loadConfig({ ANTHROPIC_API_KEY: "none", GEMINI_API_KEY: "goog-gate", TELEGRAM_BOT_TOKEN: "fake-token", PATH: "/usr/bin" }, tmp.dir);
    assert.deepStrictEqual([config.writeGate.anthropicApiKey, config.writeGate.geminiApiKey], [undefined, "goog-gate"]);
    const bothNone = loadConfig({ ANTHROPIC_API_KEY: "None", GEMINI_API_KEY: "NONE", TELEGRAM_BOT_TOKEN: "fake-token", PATH: "/usr/bin" }, tmp.dir);
    assert.deepStrictEqual([bothNone.writeGate.anthropicApiKey, bothNone.writeGate.geminiApiKey], [undefined, undefined]);
  } finally {
    tmp.remove();
  }
});

test("the secrets leave the environment once read, so no helper process the runner spawns inherits them", () => {
  const tmp = tempDir();
  try {
    const values = { _telegram: "real", pollConfig: {}, gateConfig: {}, telegramChatId: "1", invokeConfig: {}, agentEngineClientId: "local-stub", agentEngineClientSecret: "local-stub" };
    writeFileSync(path.join(tmp.dir, "values.json"), JSON.stringify(values));
    const env = { TELEGRAM_BOT_TOKEN: "fake-token", ATLAS_SIGNAL_CLIENT_SECRET: "fake-secret", PATH: "/usr/bin" };
    const config = loadConfig(env, tmp.dir);
    assert.deepStrictEqual(config.secrets, { telegramBotToken: "fake-token", atlasSignalClientSecret: "fake-secret" });
    assert.deepStrictEqual(env, { PATH: "/usr/bin" });
  } finally {
    tmp.remove();
  }
});

for (const mode of [{ _telegram: "real" }, { _telegramNotify: { chatId: "4242" } }]) test("no helper that start spawns inherits a secret, the first one included, with " + Object.keys(mode)[0], () => {
  const tmp = tempDir();
  try {
    const values = { ...mode, pollConfig: {}, gateConfig: {}, telegramChatId: "1", invokeConfig: {}, agentEngineClientId: "local-stub", agentEngineClientSecret: "local-stub" };
    writeFileSync(path.join(tmp.dir, "values.json"), JSON.stringify(values));
    writeFileSync(path.join(tmp.dir, "secrets.env"), "TELEGRAM_BOT_TOKEN=fake-token-start\nATLAS_SIGNAL_CLIENT_SECRET=fake-secret-start\n");
    const bin = path.join(tmp.dir, "bin");
    mkdirSync(bin);
    // Each fake helper records the environment it was given; docker then fails, so start stops before anything real.
    const record = (name, then) => `#!/bin/sh\nenv > "${path.join(tmp.dir, name + ".env")}"\n${then}\n`;
    writeFileSync(path.join(bin, "node10"), record("node10", "echo v10.18.1"), { mode: 0o755 });
    // A docker of the test's own: the machine's would show the runner whatever stack runs here.
    writeFileSync(path.join(bin, "docker"), record("docker", "exit 3"), { mode: 0o755 });
    const started = spawnSync(process.execPath, ["--env-file=" + path.join(tmp.dir, "secrets.env"), ...runnerClaim(tmp.dir), path.join(import.meta.dirname, "start.mjs")], {
      encoding: "utf8",
      timeout: 20000,
      env: { PATH: bin + ":/usr/bin:/bin", HOME: tmp.dir, NODE10: path.join(bin, "node10"), MONGODBOT_LOCAL_DIR: tmp.dir },
    });
    assert.strictEqual(started.status, 1, started.stderr);
    for (const helper of ["node10", "docker"]) {
      const seen = readFileSync(path.join(tmp.dir, helper + ".env"), "utf8");
      assert.ok(!seen.includes("fake-token-start") && !seen.includes("fake-secret-start"), helper + " inherited a secret");
    }
  } finally {
    tmp.remove();
  }
});

test("the runner refuses to start over an unset _telegram while a bot token is set, before it runs any helper", () => {
  const tmp = tempDir();
  try {
    writeFileSync(path.join(tmp.dir, "values.json"), JSON.stringify({ pollConfig: {}, gateConfig: {}, telegramChatId: "1", invokeConfig: {}, agentEngineClientId: "local-stub", agentEngineClientSecret: "local-stub" }));
    const started = spawnSync(process.execPath, [path.join(import.meta.dirname, "start.mjs")], {
      encoding: "utf8",
      timeout: 20000,
      env: { PATH: "/usr/bin:/bin", HOME: tmp.dir, MONGODBOT_LOCAL_DIR: tmp.dir, TELEGRAM_BOT_TOKEN: "123:real-token" },
    });
    assert.strictEqual(started.status, 1, started.stderr);
    assert.match(started.stderr, /^local runner: .*add "_telegram": "real"/);
    assert.ok(!(started.stdout + started.stderr).includes("123:real-token"));
  } finally {
    tmp.remove();
  }
});

function withValues(values, body) {
  const tmp = tempDir();
  try {
    writeFileSync(path.join(tmp.dir, "values.json"), JSON.stringify(values));
    return body(tmp.dir);
  } finally {
    tmp.remove();
  }
}

const BASE_VALUES = { pollConfig: { chatId: "555", userId: "555", leaseSeconds: 330 }, gateConfig: {}, telegramChatId: "555", invokeConfig: {}, agentEngineClientId: "local-stub", agentEngineClientSecret: "local-stub" };

test("stand-in mode needs no bot token, never passes on a real one, and gives the Functions the stand-in chat whatever values.json holds", () => {
  withValues({ ...BASE_VALUES, _telegram: "stand-in" }, (dir) => {
    const bare = loadConfig({ ATLAS_SIGNAL_CLIENT_SECRET: "s" }, dir);
    assert.strictEqual(bare.telegram, "stand-in");
    assert.strictEqual(bare.secrets.telegramBotToken, STAND_IN_TOKEN);

    const env = { TELEGRAM_BOT_TOKEN: "123:real-token", ATLAS_SIGNAL_CLIENT_SECRET: "s" };
    const config = loadConfig(env, dir);
    assert.strictEqual(config.secrets.telegramBotToken, STAND_IN_TOKEN);
    assert.ok(!JSON.stringify(config).includes("real-token"));
    assert.strictEqual(env.TELEGRAM_BOT_TOKEN, undefined, "the real token still leaves the environment");
    assert.deepStrictEqual(config.values.pollConfig, { chatId: "1000001", userId: "1000001", leaseSeconds: 330 });
    assert.strictEqual(config.values.telegramChatId, "1000001");
  });
});

test("the local stand-in is the default: with no _telegram and no bot token the runner needs no Telegram at all", () => {
  withValues(BASE_VALUES, (dir) => {
    const config = loadConfig({}, dir);
    assert.strictEqual(config.telegram, "stand-in");
    assert.strictEqual(config.secrets.telegramBotToken, STAND_IN_TOKEN);
    assert.strictEqual(config.values.telegramChatId, "1000001");
  });
});

test("an unset _telegram while the bot token variable is set is refused with the line to add, and the message never holds the token", () => {
  withValues(BASE_VALUES, (dir) => {
    assert.throws(
      () => loadConfig({ TELEGRAM_BOT_TOKEN: "123:real-token" }, dir),
      (err) => err.message.includes("TELEGRAM_BOT_TOKEN") && err.message.includes('add "_telegram": "real"') && err.message.includes('"_telegram": "stand-in"') && !err.message.includes("123:real-token"),
    );
  });
  withValues({ ...BASE_VALUES, _secretEnv: { telegramBotToken: "MY_BOT_TOKEN" } }, (dir) => {
    assert.throws(() => loadConfig({ MY_BOT_TOKEN: "123:real-token" }, dir), /MY_BOT_TOKEN/);
    assert.strictEqual(loadConfig({ TELEGRAM_BOT_TOKEN: "123:other" }, dir).telegram, "stand-in", "only the configured variable counts");
  });
});

test("the jobs that only read the config, setup and the weekly update, are not refused over an unset _telegram", () => {
  withValues(BASE_VALUES, (dir) => assert.strictEqual(loadConfig({ TELEGRAM_BOT_TOKEN: "123:real-token" }, dir, { needSecrets: false }).telegram, "stand-in"));
});

test("real mode is chosen in values.json and requires the bot token", () => {
  withValues({ ...BASE_VALUES, _telegram: "real" }, (dir) => {
    assert.throws(() => loadConfig({}, dir), /bot token is not set/);
    const config = loadConfig({ TELEGRAM_BOT_TOKEN: "123:real-token" }, dir);
    assert.strictEqual(config.telegram, "real");
    assert.strictEqual(config.secrets.telegramBotToken, "123:real-token");
    assert.strictEqual(config.values.telegramChatId, "555");
  });
  withValues({ ...BASE_VALUES, _telegram: "carrier-pigeon" }, (dir) => {
    assert.throws(() => loadConfig({ TELEGRAM_BOT_TOKEN: "t" }, dir), /_telegram must be "stand-in" or "real"/);
  });
});

test("the write gate's keys are read for the runner alone: they leave the environment and never reach the Functions' secrets", () => {
  const tmp = tempDir();
  try {
    const values = { _telegram: "real", pollConfig: {}, gateConfig: {}, telegramChatId: "1", invokeConfig: {}, agentEngineClientId: "local-stub", agentEngineClientSecret: "local-stub" };
    writeFileSync(path.join(tmp.dir, "values.json"), JSON.stringify(values));
    const env = { TELEGRAM_BOT_TOKEN: "t", ANTHROPIC_API_KEY: "sk-gate", GEMINI_API_KEY: "goog-gate", ATLAS_MCP_WRITE_CLIENT_ID: "write-id", ATLAS_MCP_WRITE_CLIENT_SECRET: "write-secret", ATLAS_MCP_CLIENT_ID: "agent-id", ATLAS_MCP_CLIENT_SECRET: "agent-secret", ATLAS_REMOVAL_CLIENT_ID: "removal-id", ATLAS_REMOVAL_CLIENT_SECRET: "removal-secret", PATH: "/usr/bin" };
    const config = loadConfig(env, tmp.dir);
    assert.deepStrictEqual(config.writeGate, { anthropicApiKey: "sk-gate", geminiApiKey: "goog-gate", writeClientId: "write-id", writeClientSecret: "write-secret", agentClientId: "agent-id", agentClientSecret: "agent-secret", removalClientId: "removal-id", removalClientSecret: "removal-secret" });
    assert.deepStrictEqual(config.secrets, { telegramBotToken: "t" });
    assert.deepStrictEqual(env, { PATH: "/usr/bin" });
    assert.deepStrictEqual(loadConfig({ TELEGRAM_BOT_TOKEN: "t" }, tmp.dir).writeGate, { anthropicApiKey: undefined, geminiApiKey: undefined, writeClientId: undefined, writeClientSecret: undefined, agentClientId: undefined, agentClientSecret: undefined, removalClientId: undefined, removalClientSecret: undefined });
  } finally {
    tmp.remove();
  }
});

const load = (dir) => loadConfig({ TELEGRAM_BOT_TOKEN: "t" }, dir);

test("identity: the runner refuses at load an empty id, a testUserId equal to agentUserId, and a poll config agentUserId that differs from the gate's", () => {
  const cases = [
    [{ gateConfig: { agentUserId: "" } }, /gate config: agentUserId must be a non-empty string/],
    [{ pollConfig: { ...BASE_VALUES.pollConfig, testUserId: "" } }, /testUserId must be a non-empty string/],
    [{ gateConfig: { agentUserId: "dana" }, pollConfig: { ...BASE_VALUES.pollConfig, testUserId: "dana" } }, /testUserId must differ from agentUserId/],
    [{ pollConfig: { ...BASE_VALUES.pollConfig, testUserId: "owner" } }, /testUserId must differ from agentUserId/],
    [{ gateConfig: { agentUserId: "mongodbot-test" } }, /testUserId must differ from agentUserId/],
    [{ gateConfig: { agentUserId: "dana" }, pollConfig: { ...BASE_VALUES.pollConfig, agentUserId: "lee" } }, /agentUserId differs from the gate's/],
    [{ pollConfig: { ...BASE_VALUES.pollConfig, agentUserId: "dana" } }, /agentUserId differs from the gate's/],
  ];
  for (const [over, message] of cases) {
    for (const mode of ["real", "stand-in"]) withValues({ ...BASE_VALUES, ...over, _telegram: mode }, (dir) => assert.throws(() => load(dir), message, mode + " " + JSON.stringify(over)));
  }
});

test("identity: the runner loads the defaults and a matching pair, and hands the Functions the values as written", () => {
  withValues({ ...BASE_VALUES, _telegram: "real" }, (dir) => assert.deepStrictEqual(load(dir).values.gateConfig, {}));
  const set = { ...BASE_VALUES, _telegram: "real", gateConfig: { agentUserId: "dana" }, pollConfig: { ...BASE_VALUES.pollConfig, agentUserId: "dana", testUserId: "probe-user" } };
  withValues(set, (dir) => {
    const { values } = load(dir);
    assert.deepStrictEqual([values.gateConfig, values.pollConfig], [set.gateConfig, set.pollConfig]);
  });
});

const REAL_VALUES = { _telegram: "real", pollConfig: { chatId: "1", userId: "1" }, gateConfig: { groupId: "g" }, telegramChatId: "1", invokeConfig: { projectId: "p", workspaceId: "w" }, agentEngineClientId: "local-stub", agentEngineClientSecret: "local-stub" };

function loadWritten(values, env, check) {
  const tmp = tempDir();
  try {
    if (values !== null) writeFileSync(path.join(tmp.dir, "values.json"), typeof values === "string" ? values : JSON.stringify(values));
    check(() => loadConfig({ ...env }, tmp.dir), tmp.dir);
  } finally {
    tmp.remove();
  }
}

const refusedNaming = (...words) => (err) => {
  for (const word of words) assert.ok(err.message.includes(word), word + " is not in: " + err.message);
  return true;
};

test("a placeholder left in a value that is read is refused at load, naming each key and the file", () => {
  const values = { ...REAL_VALUES, gateConfig: { groupId: "<REPLACE:24-hex id>", nested: { list: ["ok", "x <REPLACE:y>"] } }, _stack: { projectId: "<REPLACE:z>" } };
  loadWritten(values, { TELEGRAM_BOT_TOKEN: "t" }, (load, dir) => {
    assert.throws(load, refusedNaming(path.join(dir, "values.json"), "<REPLACE:", "gateConfig.groupId", "gateConfig.nested.list.1", "_stack.projectId"));
  });
});

test("a placeholder in a value only real mode reads is refused there and ignored by the local chat page", () => {
  const values = { ...REAL_VALUES, pollConfig: { chatId: "<REPLACE:chat>", userId: "<REPLACE:user>" }, telegramChatId: "<REPLACE:chat>" };
  loadWritten(values, { TELEGRAM_BOT_TOKEN: "t" }, (load) => assert.throws(load, refusedNaming("pollConfig.chatId", "pollConfig.userId", "telegramChatId")));
  loadWritten({ ...values, _telegram: "stand-in" }, {}, (load) => assert.strictEqual(load().telegram, "stand-in"));
});

test("a local failure to load names the file to fix and the variable that moves or fills it", () => {
  loadWritten(null, {}, (load, dir) => assert.throws(load, refusedNaming(path.join(dir, "values.json"), "MONGODBOT_LOCAL_DIR", "values.example.json")));
  loadWritten("{ not json", {}, (load, dir) => assert.throws(load, refusedNaming(path.join(dir, "values.json"), "not valid JSON")));
  loadWritten({ pollConfig: {} }, {}, (load, dir) => assert.throws(load, refusedNaming(path.join(dir, "values.json"), "is missing: gateConfig")));
  loadWritten(REAL_VALUES, {}, (load, dir) => assert.throws(load, refusedNaming("TELEGRAM_BOT_TOKEN", path.join(dir, "secrets.env"))));
  loadWritten({ ...REAL_VALUES, _telegram: "fax" }, {}, (load, dir) => assert.throws(load, refusedNaming(path.join(dir, "values.json"), "_telegram")));
});

test("the runner's directory is MONGODBOT_LOCAL_DIR, else .mongodbot in the home directory", () => {
  const dirFor = (env) => {
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", "console.log((await import(" + JSON.stringify(new URL("./config.mjs", import.meta.url).href) + ")).LOCAL_DIR)"], { encoding: "utf8", env });
    assert.strictEqual(run.status, 0, run.stderr);
    return run.stdout.trim();
  };
  assert.strictEqual(dirFor({ HOME: "/home/dana" }), "/home/dana/.mongodbot");
  assert.strictEqual(dirFor({ HOME: "/home/dana", MONGODBOT_LOCAL_DIR: "/srv/mongo bot" }), "/srv/mongo bot");
});

test("any IANA time zone is accepted, and a name that is none is refused at load", () => {
  const values = { pollConfig: {}, gateConfig: { timeZone: "America/New_York" }, telegramChatId: "1", invokeConfig: {}, agentEngineClientId: "local-stub", agentEngineClientSecret: "local-stub" };
  withValues(values, (dir) => assert.strictEqual(loadConfig({}, dir).values.gateConfig.timeZone, "America/New_York"));
  withValues({ ...values, gateConfig: { timeZone: "Mars/Olympus_Mons" } }, (dir) => assert.throws(() => loadConfig({}, dir), /"Mars\/Olympus_Mons" is not an IANA time zone/));
});

test("the memory canary is off unless values.json switches it on, and the example ships it off", () => {
  const tmp = tempDir();
  try {
    const values = { _telegram: "real", pollConfig: {}, gateConfig: {}, telegramChatId: "1", invokeConfig: {}, agentEngineClientId: "local-stub", agentEngineClientSecret: "local-stub" };
    const load = (extra) => {
      writeFileSync(path.join(tmp.dir, "values.json"), JSON.stringify({ ...values, ...extra }));
      return loadConfig({ TELEGRAM_BOT_TOKEN: "fake" }, tmp.dir);
    };
    assert.strictEqual(load({}).memoryCanary, false);
    assert.strictEqual(load({ _memoryCanary: true }).memoryCanary, true);
    assert.ok(!("_memoryCanary" in load({ _memoryCanary: true }).values));
    assert.throws(() => load({ _memoryCanary: "yes" }), /_memoryCanary must be true or false/);
    assert.strictEqual(JSON.parse(readFileSync(path.join(import.meta.dirname, "../values.example.json"), "utf8"))._memoryCanary, false);
  } finally {
    tmp.remove();
  }
});

const NOTIFY_VALUES = { pollConfig: {}, gateConfig: {}, telegramChatId: "1", invokeConfig: {}, agentEngineClientId: "local-stub", agentEngineClientSecret: "local-stub", _telegramNotify: { chatId: "4242" } };

function notifyDir(t, values, secrets = "TELEGRAM_BOT_TOKEN=1:fake\n") {
  const tmp = tempDir();
  t.after(() => tmp.remove());
  writeFileSync(path.join(tmp.dir, "values.json"), JSON.stringify(values));
  if (secrets) writeFileSync(path.join(tmp.dir, "secrets.env"), secrets);
  return tmp.dir;
}

test("_telegramNotify works beside the local chat page alone, with a positive private chat id and a token", (t) => {
  const load = (values, env = { TELEGRAM_BOT_TOKEN: "1:fake" }, secrets) => loadConfig(env, notifyDir(t, values, secrets));
  assert.deepStrictEqual(load(NOTIFY_VALUES).notify, { chatId: "4242", token: "1:fake" });
  assert.strictEqual(load({ ...NOTIFY_VALUES, _telegram: "stand-in" }).telegram, "stand-in");
  assert.throws(() => load({ ...NOTIFY_VALUES, _telegram: "real" }), /_telegramNotify.*only with the local chat page/);
  for (const bad of [{}, { chatId: "-100123" }, { chatId: "0" }, { chatId: "@me" }, "4242", null]) assert.throws(() => load({ ...NOTIFY_VALUES, _telegramNotify: bad }), /_telegramNotify/, JSON.stringify(bad));
  assert.throws(() => load(NOTIFY_VALUES, {}, ""), /TELEGRAM_BOT_TOKEN/);
  const { _telegramNotify, ...without } = NOTIFY_VALUES;
  assert.strictEqual(load(without, {}).notify, null);
  assert.throws(() => load(without), /does not set _telegram while TELEGRAM_BOT_TOKEN is set/);
});

test("the notify token is kept apart from the secrets the Functions get, and leaves the environment under either name", (t) => {
  const env = { TELEGRAM_BOT_TOKEN: "1:fake", PATH: "/usr/bin" };
  const config = loadConfig(env, notifyDir(t, NOTIFY_VALUES));
  assert.strictEqual(config.secrets.telegramBotToken, STAND_IN_TOKEN);
  assert.ok(![config.secrets, config.values, config.writeGate, config.localServer].some((part) => JSON.stringify(part).includes("1:fake")));
  assert.deepStrictEqual(env, { PATH: "/usr/bin" });
  const renamed = { MY_BOT: "2:fake", TELEGRAM_BOT_TOKEN: "3:other" };
  assert.strictEqual(loadConfig(renamed, notifyDir(t, { ...NOTIFY_VALUES, _secretEnv: { telegramBotToken: "MY_BOT" } }, "MY_BOT=2:fake\n")).notify.token, "2:fake");
  assert.deepStrictEqual(renamed, {});
});

test("the notify token is the one in secrets.env, never one the environment already held", (t) => {
  const env = { TELEGRAM_BOT_TOKEN: "9:inherited" };
  assert.strictEqual(loadConfig(env, notifyDir(t, NOTIFY_VALUES, "TELEGRAM_BOT_TOKEN=1:file\n")).notify.token, "1:file");
  assert.deepStrictEqual(env, {});
  assert.throws(() => loadConfig({ TELEGRAM_BOT_TOKEN: "9:inherited" }, notifyDir(t, NOTIFY_VALUES, "")), /put TELEGRAM_BOT_TOKEN in/);
});

test("a wrong workload card is refused at load with the file and the place that is wrong", () => {
  const withCard = (workload) => ({ pollConfig: {}, gateConfig: { workload }, telegramChatId: "1", invokeConfig: {}, agentEngineClientId: "local-stub", agentEngineClientSecret: "local-stub" });
  const right = { critical: ["orders"], batch: [{ name: "nightly-import", start: "02:00", end: "03:00" }] };
  withValues(withCard(right), (dir) => assert.deepStrictEqual(loadConfig({}, dir).values.gateConfig.workload, right));
  withValues(withCard({ batch: [{ name: "nightly-import", start: "2am", end: "03:00" }] }), (dir) => assert.throws(() => loadConfig({}, dir), /values\.json: gate config: workload\.batch\[0\]\.start must be a time such as 02:00/));
});
