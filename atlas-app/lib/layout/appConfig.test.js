"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

const APP = path.resolve(__dirname, "../..");
const FUNCTION_NAMES = ["advisor", "brief", "deadman", "deliver", "gate", "reconcile", "sweep", "telegramPoll"];

function read(rel) {
  return fs.readFileSync(path.join(APP, rel), "utf8");
}

function readJson(rel) {
  return JSON.parse(read(rel));
}

function jsonFiles(dir) {
  return fs
    .readdirSync(path.join(APP, dir))
    .filter((name) => name.endsWith(".json") && name !== "config.json")
    .sort();
}

function functionSource(name) {
  return read("functions/" + name + ".js");
}

const PLACEHOLDER = /<REPLACE:[A-Za-z0-9_.]+>/g;

function configFiles() {
  const files = ["root_config.json", "functions/config.json", "data_sources/mongodb-atlas/config.json"];
  jsonFiles("triggers").forEach((name) => files.push("triggers/" + name));
  jsonFiles("values").forEach((name) => files.push("values/" + name));
  return files;
}

test("root_config.json has the five documented fields (reference/config/app)", () => {
  const root = readJson("root_config.json");
  assert.deepStrictEqual(Object.keys(root).sort(), ["allowed_request_origins", "deployment_model", "environment", "name", "provider_region"]);
  assert.match(root.name, /^[A-Za-z0-9_-]{1,32}$/);
  assert.ok(["GLOBAL", "LOCAL"].includes(root.deployment_model));
  assert.ok(["", "development", "testing", "qa", "production"].includes(root.environment));
  assert.ok(Array.isArray(root.allowed_request_origins));
  assert.strictEqual(typeof root.provider_region, "string");
});

test("functions/config.json lists every function file once, with only documented fields, and each file exports the async form", () => {
  const manifest = readJson("functions/config.json");
  assert.ok(Array.isArray(manifest));
  const documented = ["name", "private", "can_evaluate", "disable_arg_logs", "run_as_system", "run_as_user_id", "run_as_user_id_script_source"];
  manifest.forEach((entry) => {
    Object.keys(entry).forEach((key) => assert.ok(documented.includes(key), "undocumented field " + key));
    assert.strictEqual(typeof entry.private, "boolean");
  });
  assert.deepStrictEqual(manifest.map((entry) => entry.name).sort(), FUNCTION_NAMES);
  const onDisk = fs
    .readdirSync(path.join(APP, "functions"))
    .filter((name) => name.endsWith(".js"))
    .map((name) => name.slice(0, -3))
    .sort();
  assert.deepStrictEqual(onDisk, FUNCTION_NAMES);
  FUNCTION_NAMES.forEach((name) => assert.match(functionSource(name), /^exports = async function\s*\(/, name + " must start with the documented exports form"));
});

test("functions folder has no package.json: the docs make the package.json and node_modules methods exclusive", () => {
  assert.strictEqual(fs.existsSync(path.join(APP, "functions/package.json")), false);
});

test("data source config matches reference/config/data_sources and the name the Functions use", () => {
  const source = readJson("data_sources/mongodb-atlas/config.json");
  assert.deepStrictEqual(Object.keys(source).sort(), ["config", "name", "type"]);
  assert.strictEqual(source.type, "mongodb-atlas");
  assert.match(source.name, /^[A-Za-z0-9_-]{1,64}$/);
  assert.deepStrictEqual(Object.keys(source.config).sort(), ["clusterName", "readPreference", "wireProtocolEnabled"]);
  assert.strictEqual(typeof source.config.clusterName, "string");
  assert.ok(["primary", "primaryPreferred", "secondary", "secondaryPreferred", "nearest"].includes(source.config.readPreference));
  assert.strictEqual(typeof source.config.wireProtocolEnabled, "boolean");
  FUNCTION_NAMES.forEach((name) => {
    const used = functionSource(name).match(/context\.services\.get\("([^"]+)"\)/g) || [];
    used.forEach((call) => assert.strictEqual(call, 'context.services.get("' + source.name + '")'));
  });
});

const CRON = { advisor: "*/15 * * * *", brief: "*/15 * * * *", gate: "*/5 * * * *", sweep: "2,32 * * * *", telegramPoll: "* * * * *", reconcile: "* * * * *", deadman: "0 * * * *" };

test("eight triggers, each naming an existing Function, with the expected schedules", () => {
  assert.deepStrictEqual(jsonFiles("triggers"), ["advisor.json", "brief.json", "deadman.json", "deliver.json", "gate.json", "reconcile.json", "sweep.json", "telegramPoll.json"]);
  const manifest = readJson("functions/config.json").map((entry) => entry.name);
  jsonFiles("triggers").forEach((file) => {
    const trigger = readJson("triggers/" + file);
    assert.match(trigger.name, /^[A-Za-z0-9_-]{1,64}$/);
    assert.strictEqual(trigger.name + ".json", file);
    assert.strictEqual(typeof trigger.disabled, "boolean");
    assert.deepStrictEqual(Object.keys(trigger.event_processors), ["FUNCTION"]);
    const fn = trigger.event_processors.FUNCTION.config.function_name;
    assert.ok(manifest.includes(fn), file + " names a function that does not exist: " + fn);
    assert.strictEqual(trigger.function_name, undefined, "one form only: event_processors.FUNCTION");
    assert.ok(!JSON.stringify(trigger).includes("skip_catchup"), "skip_catchup_event(s) is left out: the doc pages disagree on its name and place");
    if (trigger.type === "SCHEDULED") {
      assert.deepStrictEqual(Object.keys(trigger.config), ["schedule"]);
      assert.match(trigger.config.schedule, /^\S+ \S+ \S+ \S+ \S+$/);
      assert.strictEqual(trigger.config.schedule, CRON[fn], file);
      assert.strictEqual(trigger.name, fn);
    }
  });
  assert.deepStrictEqual(Object.keys(CRON).sort(), jsonFiles("triggers").map((file) => file.slice(0, -5)).filter((name) => name !== "deliver").sort());
});

test("deliver trigger is a DATABASE trigger on INSERT only for mongodbot.outbox and keeps documentKey", () => {
  const trigger = readJson("triggers/deliver.json");
  const source = readJson("data_sources/mongodb-atlas/config.json");
  assert.strictEqual(trigger.type, "DATABASE");
  assert.strictEqual(trigger.event_processors.FUNCTION.config.function_name, "deliver");
  assert.strictEqual(trigger.config.database, "mongodbot");
  assert.strictEqual(trigger.config.collection, "outbox");
  assert.deepStrictEqual(trigger.config.operation_types, ["INSERT"]);
  assert.strictEqual(trigger.config.service_name, source.name);
  assert.strictEqual(trigger.config.service_id, undefined, "service_id exists only after the service is created");
  assert.strictEqual(trigger.config.project, undefined, "deliver.js reads documentKey._id; a project could drop it");
  assert.match(functionSource("deliver"), /changeEvent\.documentKey\._id/);
});

test("one Value per name the Functions read, Secret-backed for credentials", () => {
  const read_ = new Set();
  FUNCTION_NAMES.forEach((name) => {
    (functionSource(name).match(/context\.values\.get\("([^"]+)"\)/g) || []).forEach((call) => read_.add(call.slice(20, -2)));
  });
  const files = jsonFiles("values");
  assert.deepStrictEqual(files.map((file) => file.slice(0, -5)).sort(), Array.from(read_).sort());
  const secretBacked = [];
  files.forEach((file) => {
    const value = readJson("values/" + file);
    Object.keys(value).forEach((key) => assert.ok(["id", "name", "from_secret", "value"].includes(key), "undocumented field " + key));
    assert.strictEqual(value.name + ".json", file);
    assert.strictEqual(typeof value.from_secret, "boolean");
    if (value.from_secret) {
      secretBacked.push(value.name);
      assert.match(value.value, /^[A-Za-z][A-Za-z0-9_]*$/, "a Secret-backed Value carries only the Secret's name");
      assert.notStrictEqual(value.value, value.name);
    }
  });
  assert.deepStrictEqual(secretBacked.sort(), ["agentEngineClientSecret", "atlasSignalClientSecret", "telegramBotToken"]);
});

test("Value contents satisfy what the code validates at start", () => {
  const values = {};
  jsonFiles("values").forEach((file) => {
    const value = readJson("values/" + file);
    values[value.name] = value.value;
  });
  const invoke = require("../invoke/index");
  const noop = () => {};
  invoke.createInvokeClient({ request: noop, clock: { setTimeout: noop, clearTimeout: noop }, getToken: noop, bindExecution: noop }, values.invokeConfig);
  ["groupId", "clusterName", "databaseName"].forEach((key) => assert.ok(values.gateConfig[key]));
  ["chatId", "userId"].forEach((key) => assert.ok(values.pollConfig[key]));
  assert.ok(values.telegramChatId);
});

test("pollConfig.leaseSeconds is above the 300 s Function cap", () => {
  assert.strictEqual(readJson("values/pollConfig.json").value.leaseSeconds, 330);
  assert.ok(readJson("values/pollConfig.json").value.leaseSeconds > 300);
});

const EXPECTED_PLACEHOLDERS = [
  "<REPLACE:agentEngineClientId>",
  "<REPLACE:atlasSignalClientId>",
  "<REPLACE:dataSource.clusterName>",
  "<REPLACE:gateConfig.clusterName>",
  "<REPLACE:gateConfig.databaseName>",
  "<REPLACE:gateConfig.groupId>",
  "<REPLACE:invokeConfig.projectId>",
  "<REPLACE:invokeConfig.workspaceId>",
  "<REPLACE:pollConfig.chatId>",
  "<REPLACE:pollConfig.userId>",
  "<REPLACE:root.provider_region>",
  "<REPLACE:telegramChatId>",
];

test("every value only the owner has is one findable placeholder form, and no other angle-bracket stand-in remains", () => {
  const found = [];
  configFiles().forEach((file) => {
    const text = read(file);
    (text.match(PLACEHOLDER) || []).forEach((hit) => found.push(hit));
    assert.strictEqual(text.replace(PLACEHOLDER, "").match(/"<[^"]*>"/), null, file + " holds a stand-in in another form");
  });
  assert.deepStrictEqual(found.sort(), EXPECTED_PLACEHOLDERS);
});
