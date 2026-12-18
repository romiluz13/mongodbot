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

const PLACEHOLDER = /^<REPLACE:[A-Za-z0-9_.]+>$/;

// Second net: a token-shaped string is a secret candidate wherever it sits. The Value allowlist below is the first net.
const SECRET_SHAPES = [
  /\b\d{8,}:[A-Za-z0-9_-]{30,}/,
  /mdb_sa_(?:id|sk)_[A-Za-z0-9]+/,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{16,}/i,
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
  /\b[A-Fa-f0-9]{32,}\b/,
  // About 32 or more token characters holding a digit and a letter: random-looking, unlike an identifier or a sentence.
  /(?<![A-Za-z0-9+/_-])(?=[A-Za-z0-9+/_-]*\d)(?=[A-Za-z0-9+/_-]*[A-Za-z])[A-Za-z0-9+/_-]{32,}={0,2}(?![A-Za-z0-9+/_-])/,
];

function secretShaped(text) {
  return SECRET_SHAPES.some((shape) => shape.test(text));
}

const fake = (n, chars) => Array.from({ length: n }, (_, i) => chars[(i * 7 + 3) % chars.length]).join("");
const ALNUM = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";

// The six shapes an earlier scan missed, plus the shapes it already caught.
const MISSED_BEFORE = {
  "Telegram token, 11-digit bot id": "71234567890:" + fake(35, ALNUM + "_-"),
  "32-char alphanumeric secret": "X" + fake(31, ALNUM),
  "36-char UUID (Atlas API private key shape)": "3f2b1c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
  "32-char hex secret": fake(32, "0123456789abcdef"),
  "39-char base64-like secret": fake(39, ALNUM + "+/"),
  "lowercase bearer": "bearer " + fake(30, ALNUM),
};
const CAUGHT_BEFORE = {
  "Telegram token, 10-digit bot id": "7123456789:" + fake(35, ALNUM + "_-"),
  "service account secret": "mdb_sa_sk_" + fake(20, ALNUM),
  "PEM header": "-----BEGIN PRIVATE KEY-----",
  "Basic auth header": "Basic " + Buffer.from("client:" + fake(24, ALNUM)).toString("base64"),
};

test("the secret scan flags each shape an earlier scan missed, and the shapes it already caught", () => {
  Object.keys(MISSED_BEFORE)
    .concat(Object.keys(CAUGHT_BEFORE))
    .forEach((name) => {
      const sample = MISSED_BEFORE[name] || CAUGHT_BEFORE[name];
      assert.ok(secretShaped(JSON.stringify({ value: sample })), name + " was not flagged");
      assert.ok(secretShaped("const token = \"" + sample + "\";"), name + " was not flagged in JS");
    });
});

test("the secret scan does not flag names, placeholders, identifiers or plain prose", () => {
  [
    "APP_SECRET_TELEGRAM_BOT_TOKEN",
    "<REPLACE:invokeConfig.projectId>",
    "2026-09-20-preview",
    "agentEngineClientSecret",
    "createTelegramApi",
    "https://api.telegram.org/bot",
    "Telegram sendMessage failed: HTTP 429",
  ].forEach((sample) => assert.ok(!secretShaped(sample), sample + " was flagged"));
});

const SECRET_NAMES = {
  telegramBotToken: "APP_SECRET_TELEGRAM_BOT_TOKEN",
  atlasSignalClientSecret: "APP_SECRET_ATLAS_SIGNAL_CLIENT_SECRET",
  agentEngineClientSecret: "APP_SECRET_AGENT_ENGINE_CLIENT_SECRET",
};
const SECRET_NAME_RULE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PLAIN_STRINGS = ["2026-09-20-preview"];
const PLAIN_KEYS = {
  telegramChatId: null,
  atlasSignalClientId: null,
  agentEngineClientId: null,
  gateConfig: ["groupId", "clusterName", "databaseName"],
  invokeConfig: ["projectId", "workspaceId", "apiVersion", "idleTimeoutMs", "absoluteTimeoutMs", "maxBytes"],
  pollConfig: ["chatId", "userId", "leaseSeconds"],
  deliverConfig: [],
  reconcileConfig: [],
};

// Returns the first string field a plain Value may not hold, or null. A plain Value holds placeholders and the listed non-secret settings only.
function unaccountedField(name, value) {
  if (typeof value === "string") return PLACEHOLDER.test(value) || PLAIN_STRINGS.includes(value) ? null : value;
  if (value === null || typeof value !== "object") return null;
  const allowed = PLAIN_KEYS[name];
  const keys = Object.keys(value);
  const stray = keys.find((key) => !allowed || !allowed.includes(key));
  if (stray !== undefined) return "key " + stray;
  for (const key of keys) {
    const found = unaccountedField(name, value[key]);
    if (found !== null) return found;
  }
  return null;
}

function checkValue(value) {
  if (value.from_secret) {
    assert.strictEqual(value.value, SECRET_NAMES[value.name], value.name + ": a Secret-backed Value carries exactly its Secret's name");
    assert.match(value.value, SECRET_NAME_RULE);
    assert.ok(!secretShaped(value.value));
  } else {
    assert.ok(Object.prototype.hasOwnProperty.call(PLAIN_KEYS, value.name), value.name + " is not an expected plain Value");
    assert.strictEqual(unaccountedField(value.name, value.value), null, value.name + " holds a string the allowlist cannot account for");
  }
}

test("each Secret-backed Value carries exactly its expected Secret name, and each plain Value holds only placeholders and listed settings", () => {
  const names = jsonFiles("values").map((file) => readJson("values/" + file));
  assert.deepStrictEqual(names.filter((v) => v.from_secret).map((v) => v.name).sort(), Object.keys(SECRET_NAMES).sort());
  names.forEach(checkValue);
});

test("the Value check rejects a pasted credential in a Secret-backed Value, a plain Value string, a nested field and a stray key", () => {
  const credential = "X" + fake(31, ALNUM);
  assert.throws(() => checkValue({ name: "telegramBotToken", from_secret: true, value: credential }));
  assert.throws(() => checkValue({ name: "telegramBotToken", from_secret: true, value: "APP_SECRET_SOMETHING_ELSE" }));
  assert.throws(() => checkValue({ name: "telegramChatId", from_secret: false, value: credential }));
  assert.throws(() => checkValue({ name: "pollConfig", from_secret: false, value: { chatId: "<REPLACE:pollConfig.chatId>", userId: credential, leaseSeconds: 330 } }));
  assert.throws(() => checkValue({ name: "gateConfig", from_secret: false, value: { groupId: "<REPLACE:gateConfig.groupId>", clusterName: "<REPLACE:gateConfig.clusterName>", apiKey: "<REPLACE:x>" } }));
  assert.throws(() => checkValue({ name: "invokeConfig", from_secret: false, value: { apiVersion: "2026-09-20-preview", projectId: "a real project id" } }));
  checkValue({ name: "telegramChatId", from_secret: false, value: "<REPLACE:telegramChatId>" });
});

function shippedFiles(root) {
  const list = (dir) => (fs.existsSync(path.join(root, dir)) ? fs.readdirSync(path.join(root, dir)).filter((name) => name.endsWith(".json") && name !== "config.json").sort() : []);
  const files = ["root_config.json", "functions/config.json", "data_sources/mongodb-atlas/config.json"].filter((file) => fs.existsSync(path.join(root, file)));
  list("triggers").forEach((name) => files.push("triggers/" + name));
  list("values").forEach((name) => files.push("values/" + name));
  if (fs.existsSync(path.join(root, "functions"))) {
    fs.readdirSync(path.join(root, "functions")).filter((name) => name.endsWith(".js")).forEach((name) => files.push("functions/" + name));
  }
  fs.readdirSync(path.join(root, "lib"), { withFileTypes: true }).forEach((entry) => {
    const pkgPath = path.join("lib", entry.name, "package.json");
    if (!entry.isDirectory() || !fs.existsSync(path.join(root, pkgPath))) return;
    files.push(pkgPath);
    JSON.parse(fs.readFileSync(path.join(root, pkgPath), "utf8")).files.forEach((file) => files.push(path.join("lib", entry.name, file)));
  });
  return files;
}

// Every problem the two nets find under a push tree: token-shaped lines in any shipped file, and Value contents outside the allowlists.
function scanTree(root) {
  const problems = [];
  shippedFiles(root).forEach((file) => {
    const text = fs.readFileSync(path.join(root, file), "utf8");
    text.split("\n").forEach((line, i) => {
      if (secretShaped(line)) problems.push(file + ":" + (i + 1) + " token-shaped");
    });
    if (/^values\/.*\.json$/.test(file)) {
      try {
        checkValue(JSON.parse(text));
      } catch (err) {
        problems.push(file + " " + err.message.split("\n")[0]);
      }
    }
  });
  return problems;
}

test("the shipped tree is covered: config files, functions, and every file in each lib package's files list", () => {
  const files = shippedFiles(APP);
  ["lib/gate/gateCore.js", "lib/deliver/render.js", "lib/reconcile/result.schema.json", "lib/invoke/invokeClient.js", "functions/gate.js", "values/pollConfig.json"].forEach((file) => assert.ok(files.includes(file), file));
  assert.ok(!files.some((file) => /\.test\.js$/.test(file)));
});

test("the current tree has no token-shaped string and no Value content outside the allowlists", () => {
  assert.deepStrictEqual(scanTree(APP), []);
});

test("a credential pasted into a shipped lib file, a Value or a Secret-backed Value is found by the tree scan", () => {
  const root = fs.mkdtempSync(path.join(require("os").tmpdir(), "mongodbot-scan-"));
  const put = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  put("lib/demo/package.json", JSON.stringify({ name: "mongodbot-demo", main: "index.js", files: ["index.js", "extra.js"] }));
  put("lib/demo/index.js", "module.exports = {};\n");
  put("lib/demo/extra.js", "const token = \"71234567890:" + fake(35, ALNUM + "_-") + "\";\n");
  put("lib/demo/notShipped.js", "const token = \"71234567890:" + fake(35, ALNUM + "_-") + "\";\n");
  put("values/telegramChatId.json", JSON.stringify({ name: "telegramChatId", from_secret: false, value: "X" + fake(31, ALNUM) }));
  put("values/telegramBotToken.json", JSON.stringify({ name: "telegramBotToken", from_secret: true, value: "X" + fake(31, ALNUM) }));
  const problems = scanTree(root);
  assert.ok(problems.some((p) => p.startsWith("lib/demo/extra.js:1")), problems.join("\n"));
  assert.ok(problems.some((p) => p.startsWith("values/telegramChatId.json")), problems.join("\n"));
  assert.ok(problems.some((p) => p.startsWith("values/telegramBotToken.json")), problems.join("\n"));
  assert.ok(!problems.some((p) => p.includes("notShipped")), "a file outside the files list is not pushed");
});
