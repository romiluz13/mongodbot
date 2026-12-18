import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { inspectLine, stackContainers, tempDir, timedCall } from "./testSupport.mjs";
import { forgetStops, keepFailedStartLog, lastLines, maskLog, recordStops, START_LOG, STOPS_FILE } from "./stackLog.mjs";

const MODULE_URL = new URL("./stackLog.mjs", import.meta.url).href;
const LIMIT_MS = 1000;

const timedMask = (text) => timedCall(MODULE_URL, "maskLog", text);

const lineOf = (unit, length) => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
const lines = (line, count) => Array.from({ length: count }, () => line).join("\n");

// What an agent can write into its own container's log: no secret word ends in a colon or an equals sign, so a mask that
// backtracks over such text takes time that grows with the cube of the line.
const SHAPES = {
  "pass repeated": (n) => lineOf("pass", n),
  "token- repeated": (n) => lineOf("token-", n),
  "pass. repeated": (n) => lineOf("pass.", n),
  "secret and spaces": (n) => lineOf("secret          ", n),
  "scheme and colon": (n) => lineOf("a://b:", n),
  "eyJ and dash": (n) => lineOf("eyJ-", n),
  "Bearer and space": (n) => lineOf("Bearer ", n),
  "quoted secret names": (n) => lineOf('token="', n),
  "unclosed quotes": (n) => lineOf("password='", n),
  "authorization and Basic": (n) => lineOf("authorization: Basic ", n),
  "escaped JSON names": (n) => lineOf('{\\"password\\":\\"', n),
  "escaped quotes and words": (n) => lineOf('password:\\"a b ', n),
  "arrows": (n) => lineOf("password => ", n),
  "arrows and words": (n) => lineOf("password => a b ", n),
  "secret and many words": (n) => lineOf("password: a b c d e f g h ", n),
  "words and equals signs": (n) => lineOf("password: a b=c d ", n),
  "cookies": (n) => lineOf("Cookie: a=b; ", n),
  "cookie names alone": (n) => lineOf("cookie ", n),
  "JWT parts": (n) => lineOf("eyJaaaaaaaa.", n),
  "JWT dashes and dots": (n) => lineOf("eyJ-aaaaaaaa.", n),
  "JWT long middle": (n) => "eyJaaaaaaaa." + lineOf("b", n),
  "scheme and slashes": (n) => lineOf("://", n),
  "scheme user and colon": (n) => lineOf("://a:", n),
  "scheme user colons": (n) => lineOf("://a:b:", n),
  "names and many backslashes": (n) => lineOf("password" + "\\".repeat(40), n),
  "names and backslashes without a quote": (n) => "password" + "\\".repeat(n),
  "names and tabs": (n) => lineOf("password\t", n),
  "a name and a long run of tabs and spaces": (n) => "password" + " \t".repeat(n / 2) + "x",
  "escaped slashes": (n) => lineOf(":\\/\\/a:", n),
  "escaped slashes and a long run": (n) => ":\\/\\/a:" + "b".repeat(n),
  "percent-encoded scheme": (n) => lineOf("%3A%2F%2Fa%3A", n),
  "percent-encoded scheme and a long run": (n) => "%3A%2F%2Fa%3A" + "b%25".repeat(n / 4),
  "percent-encoded name run": (n) => "%3A%2F%2F" + "a".repeat(n),
  "a plain line": (n) => lineOf("a", n),
  "an ordinary log": (n) => lineOf("2026-12-06T10:00:00Z INFO request handled in 12 ms\n", n),
};

test("the mask takes under a second on one line of 64,000 and of 128,000 characters, whatever the line repeats", async () => {
  for (const size of [64000, 128000]) {
    for (const [name, make] of Object.entries(SHAPES)) {
      const { ms } = await timedMask(make(size));
      assert.ok(ms < LIMIT_MS, name + " at " + size + ": " + ms + " ms");
    }
  }
});

test("the mask takes under a second on 20 lines of 8,000 characters, whatever the lines repeat", async () => {
  for (const [name, make] of Object.entries(SHAPES)) {
    const { ms } = await timedMask(lines(make(8000), 20));
    assert.ok(ms < LIMIT_MS, name + ": " + ms + " ms");
  }
});

test("every named secret is still masked, whatever the name around its secret word", () => {
  const given = [
    "client_secret=abc123secretvalue",
    "ATLAS_MCP_CLIENT_SECRET=mdb_sa_sk_secretvalue123",
    "TELEGRAM_BOT_TOKEN=123456:ABC-def",
    "MONGODB_PASSWORD: hunter2hunter2",
    "password: 'p w'",
    '{"clientSecret":"s3cr3tvalue"}',
    '{"api_key": "k3yvalue000"}',
    "x-api-key=k3yvalue000",
    "private-key=k3yvalue000",
    "Set-Cookie: sid=cookievalue000",
    "request.header.authorization=Bearer tokenvalue000000",
    "db.credentials.passwd=hunter2hunter2",
    "x".repeat(60) + "_token=longnamevalue000",
    "token" + "y".repeat(60) + "=longnamevalue000",
  ];
  for (const text of given) {
    const secret = text.split(/[:=]\s*/).at(-1).replace(/^(?:Bearer\s+|["'])|["'}]+$/g, "");
    const masked = maskLog(text);
    assert.ok(!masked.includes(secret), secret + " in " + masked);
    assert.ok(masked.includes("***"), masked);
  }
  assert.strictEqual(maskLog("listening on 0.0.0.0:3000\nretrying in 5 s\npassing 3 tokens in 5 s"), "listening on 0.0.0.0:3000\nretrying in 5 s\npassing 3 tokens in 5 s");
});

test("the shapes of this project's own secrets, a bot token and the Basic header are masked where they stand alone", () => {
  const secrets = [
    ["an Atlas service account secret", "oauth failed for ", "mdb_sa_sk_" + "0123456789abcdefghijklmnopqrstuv"],
    ["an Atlas service account id", "client ", "mdb_sa_id_" + "0123456789abcdefghijklmnopqrstuv"],
    ["an Agent Engine invoker secret", "invoke with ", "ae_sa_sk_" + "0123456789abcdefghijklmnopqrstuv"],
    ["a Telegram bot token", "bot ", "1234567890:" + "AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw0"],
    ["the example token of the Telegram docs", "bot ", "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11"],
    ["a Voyage key", "voyage: ", "pa-" + "0123456789abcdefghijklmnopqrstuvwxyzABCD"],
    ["a model API key made in Atlas", "voyage: ", "al-" + "0123456789abcdefghijklmnopqrstuvwxyzABCD"],
    ["the base64 after Authorization: Basic", "Authorization: Basic ", "bWRiX3NhX2lkX3g6bWRiX3NhX3NrX3NlY3JldHZhbHVl"],
    ["the base64 after a lower-case proxy header", "proxy-authorization: basic ", "bWRiX3NhX2lkX3g6bWRiX3NhX3NrX3NlY3JldHZhbHVl"],
  ];
  for (const [name, before, secret] of secrets) {
    const masked = maskLog(before + secret + " ended");
    assert.ok(!masked.includes(secret.slice(8)), name + ": " + masked);
    assert.match(masked, /\*\*\* ended$/, name);
  }
  assert.strictEqual(maskLog("Authorization: Basic bWRiX3NhX2lkX3g6bWRi\nnext line"), "Authorization: ***\nnext line");
});

test("ordinary words and numbers beside the new shapes are left as written", () => {
  const ordinary = [
    "Basic configuration loaded in 12 ms",
    "the Basic authentication page",
    "listening on port 3000, pid 12345678:ok",
    "2026-12-06T10:00:00Z INFO 12345678:90 handled",
    "pa-based and al-Khwarizmi wrote this",
    "mdb_sa is not a key; ae_sa neither",
    "a spa-day-treatment-plan with a very-long-hyphenated-compound-word-here",
  ];
  for (const text of ordinary) assert.strictEqual(maskLog(text), text);
});

// Forms once found unmasked. Each secret is built from two parts, so that no scanner takes this file for one.
test("escaped JSON, an arrow, the words after the first in an unquoted value and every pair of a cookie are masked", () => {
  const cases = [
    ['{\\"pass' + 'word\\":\\"hunter2-secret\\"}', "hunter2-secret"],
    ['{\\"client_sec' + 'ret\\": \\"cs-value-123\\",\\"ok\\":1}', "cs-value-123"],
    ["pass" + "word => 'hunter2xyz'", "hunter2xyz"],
    [":pass" + "word => \"hunter2xyz\"", "hunter2xyz"],
    ["pass" + "word: my secret phrase here", "secret phrase"],
    ["PASS" + "WORD=correct horse battery staple", "horse"],
    ["Cookie: session=abc123; auth=def456secret", "def456secret"],
    ["Set-Cookie: sid=abc123; Path=/; auth=def456secret; HttpOnly", "def456secret"],
    ['{"pass' + 'word":"a \\"quoted\\" secret"}', "secret"],
  ];
  for (const [text, secret] of cases) {
    const masked = maskLog(text);
    assert.ok(!masked.includes(secret), secret + " in " + masked);
    assert.ok(masked.includes("***"), masked);
  }
  assert.strictEqual(maskLog("pass" + "word: my secret phrase"), "pass" + "word: ***");
});

test("what follows an unquoted secret on its line stays readable when it is another pair, or after a comma or a quote", () => {
  assert.strictEqual(maskLog("pass" + "word=hunter2 user=bob host=db sslmode=disable"), "pass" + "word=*** user=bob host=db sslmode=disable");
  assert.strictEqual(maskLog("tok" + "en: expired, retry in 5 s"), "tok" + "en: ***, retry in 5 s");
  assert.strictEqual(maskLog("pass" + "word: hunter2; retry in 5 s"), "pass" + "word: ***; retry in 5 s");
  assert.strictEqual(maskLog("pass" + "word: hunter2\nnext line is ordinary"), "pass" + "word: ***\nnext line is ordinary");
});

const MORE_FORMS = {
  "JSON escaped twice": String.raw`{\\\"password\\\":\\\"S3CR3T-a\\\",\\\"user\\\":\\\"bob\\\"}`,
  "JSON escaped three times": String.raw`{\\\\\\\"client_secret\\\\\\\": \\\\\\\"S3CR3T-b\\\\\\\"}`,
  "an address with escaped slashes": String.raw`connect mongodb:\/\/user:S3CR3T-c@host:27017\/db failed`,
  "an SRV address with escaped slashes": String.raw`{"uri":"mongodb+srv:\/\/user:S3CR3T-d@cluster0.example.net\/db"}`,
  "a percent-encoded address": "connect mongodb%3A%2F%2Fuser%3AS3CR3T-e%40host%3A27017%2Fdb failed",
  "a percent-encoded address in lower case": "connect mongodb%3a%2f%2fuser%3aS3CR3T-f%40host failed",
  "a tab between the name and the value": "password\tS3CR3T-g",
  "tabs and spaces between the name and the value": "DB_PASSWORD \t\t S3CR3T-h",
};

test("a secret in doubly escaped JSON, an address with escaped slashes or percent-encoded, or after a tab, is masked", () => {
  for (const [label, text] of Object.entries(MORE_FORMS)) {
    const masked = maskLog(text);
    assert.ok(!masked.includes("S3CR3T"), label + ": " + masked);
    assert.ok(masked.includes("***"), label + ": " + masked);
  }
  assert.match(maskLog(String.raw`{\\\"password\\\":\\\"S3CR3T-a\\\",\\\"user\\\":\\\"bob\\\"}`), /user.*bob/, "the next pair stays readable");
  assert.match(maskLog(String.raw`mongodb:\/\/user:S3CR3T@host:27017\/db`), /^mongodb:\\\/\\\/user:\*\*\*@host:27017\\\/db$/);
  assert.strictEqual(maskLog("mongodb%3A%2F%2Fuser%3AS3CR3T%40host%3A27017"), "mongodb%3A%2F%2Fuser%3A***%40host%3A27017");
  assert.strictEqual(maskLog("see %3A%2F%2F and 100%25 and %3A%2F%2Fa%3A without an end"), "see %3A%2F%2F and 100%25 and %3A%2F%2Fa%3A without an end");
});

test("a plain address and a single space after a secret word are left as written", () => {
  assert.strictEqual(maskLog("password S3CR3T-i and passing 3 tokens"), "password S3CR3T-i and passing 3 tokens", "a flag with a space is named in the docs as not masked");
  assert.strictEqual(maskLog("http://example.com/a\\/b and mongodb://host:27017/db"), "http://example.com/a\\/b and mongodb://host:27017/db");
});

test("a name followed by more than 200 blanks at the end of a line cut away still hides the value on the next line (299 INFO)", () => {
  const cut = lastLines("x".repeat(40) + "\nPASS" + "WORD:" + " ".repeat(300) + "\nhunter2-after-cut\nlast line", 30);
  assert.ok(!cut.includes("PASSWORD"), "the name line is outside the cut: " + cut);
  assert.ok(!maskLog(cut).includes("hunter2"), maskLog(cut));
  const tabbed = lastLines("x".repeat(40) + "\nPASS" + "WORD\t" + "\t ".repeat(150) + "\nhunter2-after-cut\nlast line", 30);
  assert.ok(!maskLog(tabbed).includes("hunter2"), maskLog(tabbed));
  assert.ok(maskLog(cut).includes("last line"));
});

test("the cut takes under a second on a 128,000-character line of blanks after a name, and on 20,000 lines of one name each", () => {
  for (const text of ["pass" + "word:" + " ".repeat(128000), "password\t".repeat(16000), Array.from({ length: 20000 }, () => "password:" + " ".repeat(250)).join("\n")]) {
    const started = performance.now();
    maskLog(lastLines(text));
    assert.ok(performance.now() - started < LIMIT_MS, text.length + " characters");
  }
});

test("a JWT is masked whatever the length of its middle part, and a scheme of any length does not hide the password after it", () => {
  for (const middle of [40, 4096, 4097, 9000]) {
    const jwt = "eyJhbGciOiJIUzI1NiJ9." + "a".repeat(middle) + ".c2lnbmF0dXJl";
    const masked = maskLog("sent " + jwt + " ended");
    assert.strictEqual(masked, "sent *** ended", "middle " + middle);
  }
  for (const scheme of [3, 31, 32, 33, 64, 300]) {
    const masked = maskLog("see " + "a".repeat(scheme) + "://user:hunter2@host/db ok");
    assert.strictEqual(masked, "see " + "a".repeat(scheme) + "://user:***@host/db ok", "scheme " + scheme);
  }
});

test("a value whose name line fell outside the cut is masked, and the cut does not move a name from its value", () => {
  const cut = lastLines("x".repeat(40) + "\nPASS" + "WORD:\nhunter2-after-cut\nlast line", 30);
  assert.ok(!cut.includes("PASSWORD"), "the name line is outside the cut: " + cut);
  assert.ok(!maskLog(cut).includes("hunter2"), maskLog(cut));
  assert.ok(maskLog(cut).includes("last line"));
  const long = lastLines("y".repeat(200) + " pass" + "word =\nhunter2-after-cut\nlast line", 40);
  assert.ok(!maskLog(long).includes("hunter2"), maskLog(long));
  assert.strictEqual(maskLog(lastLines("plain line\nsecond line\nlast line", 20)), "[23 characters of earlier lines left out]\nlast line");
});

function stand(t, { text }) {
  const tmp = tempDir();
  t.after(tmp.remove);
  const home = tmp.dir;
  const failed = { ...stackContainers(home, { project: "kept289" })[0], state: "exited", health: "", exitCode: 1 };
  const run = async (cmd, args) => {
    if (args[0] === "ps") return failed.id + "\n";
    if (args[0] === "inspect") return inspectLine(failed) + "\n";
    if (args[0] === "logs") return text;
    return "";
  };
  return { run, runnerDir: path.join(home, "runner"), paths: { project: "kept289" } };
}

test("the kept log holds the last 64 KiB of a failed container's log, from the start of a line, and masks that", async (t) => {
  const filler = Array.from({ length: 200 }, (_, i) => "line " + String(i).padStart(3, "0") + " " + "x".repeat(600)).join("\n");
  const text = filler + "\nMONGODB_PASSWORD=hunter2hunter2\nError: Cannot find module './main.bundle.js'\n";
  const kept = stand(t, { text });
  const file = await keepFailedStartLog(kept);
  assert.strictEqual(path.basename(file), START_LOG);
  const written = readFileSync(file, "utf8");
  const body = written.slice(written.indexOf("\n", written.indexOf("\n==") + 1) + 1);
  assert.ok(body.length < 64 * 1024 + 400, String(body.length));
  assert.match(body, /Error: Cannot find module '\.\/main\.bundle\.js'/);
  assert.ok(!body.includes("hunter2"), body);
  assert.ok(!body.includes("line 000"), "the oldest lines are left out");
  const [note, ...rest] = body.split("\n");
  assert.match(note, /^\[\d+ characters of earlier lines left out\]$/);
  assert.match(rest[0], /^line \d{3} x{600}$/, "the first line kept is whole");
});

test("a last line longer than 64 KiB is left out and said so, and the line before it is kept", async (t) => {
  const text = "Error: the app crashed on start\n" + "pass".repeat(40000) + "\n";
  const file = await keepFailedStartLog(stand(t, { text }));
  const written = readFileSync(file, "utf8");
  assert.match(written, /left out/);
  assert.ok(!written.includes("passpass"), "none of the long line is kept");
  assert.ok(written.length < 2000, String(written.length));
});

test("a failed start whose container wrote a 64,000-character line keeps its log in under a second", async (t) => {
  const started = performance.now();
  const file = await keepFailedStartLog(stand(t, { text: "Error: boom\n" + "pass".repeat(16000) + "\n" }));
  assert.ok(performance.now() - started < LIMIT_MS);
  assert.ok(file);
});

function standWith(t, { service, exitCode, oomKilled = false, recorded = false, startedAt }) {
  const tmp = tempDir();
  t.after(tmp.remove);
  const container = stackContainers(tmp.dir, { project: "kept273" }).find((c) => c.service === service);
  const stopped = { ...container, state: "exited", health: "", exitCode, oomKilled };
  const stoppedRun = { id: stopped.id, startedAt: stopped.startedAt };
  if (startedAt !== undefined) stopped.startedAt = startedAt;
  const run = async (cmd, args) => {
    if (args[0] === "ps") return stopped.id + "\n";
    if (args[0] === "inspect") return inspectLine(stopped) + "\n";
    if (args[0] === "logs") return "routine line\n";
    return "";
  };
  const runnerDir = path.join(tmp.dir, "runner");
  if (recorded) recordStops(runnerDir, [stoppedRun]);
  return { run, runnerDir, paths: { project: "kept273" } };
}

test("a container the runner stopped is not a failed start, whatever code it ended with, and one it did not stop is", async (t) => {
  for (const service of ["mongodb", "app"]) {
    for (const exitCode of [1, 2, 3, 139]) {
      assert.strictEqual(await keepFailedStartLog(standWith(t, { service, exitCode, recorded: true })), null, service + " " + exitCode + " after our stop");
      assert.ok(await keepFailedStartLog(standWith(t, { service, exitCode })), service + " " + exitCode + " that nobody stopped");
    }
  }
});

test("a container the runner stopped but that the kernel killed for lack of memory is still a failure", async (t) => {
  assert.ok(await keepFailedStartLog(standWith(t, { service: "mongodb", exitCode: 137, oomKilled: true, recorded: true })));
});

test("a record of stops that is damaged, or holds other containers, hides nothing", async (t) => {
  const bad = standWith(t, { service: "mongodb", exitCode: 2 });
  mkdirSync(bad.runnerDir, { recursive: true });
  for (const text of ["{not json", "[1,2]", '{"ids":"mongodb"}', '{"ids":[7,null]}', '{"ids":["kept273-mongodb-1"],"started":"x"}', '{"ids":["kept273-mongodb-1"],"started":{"kept273-mongodb-1":7}}', ""]) {
    writeFileSync(path.join(bad.runnerDir, STOPS_FILE), text);
    assert.ok(await keepFailedStartLog(bad), JSON.stringify(text));
  }
  const other = standWith(t, { service: "mongodb", exitCode: 2 });
  recordStops(other.runnerDir, [{ id: "a-container-that-is-gone", startedAt: "2026-12-06T10:00:00.000000000Z" }]);
  assert.ok(await keepFailedStartLog(other));
});

test("a stop is tied to the run that was stopped: the same container started again by compose is not a stop of ours", async (t) => {
  for (const exitCode of [2, 1]) {
    assert.strictEqual(await keepFailedStartLog(standWith(t, { service: "mongodb", exitCode, recorded: true })), null, "the run that was stopped, exit " + exitCode);
    assert.ok(await keepFailedStartLog(standWith(t, { service: "mongodb", exitCode, recorded: true, startedAt: "2026-12-06T11:00:00.000000000Z" })), "a new run under the same id, exit " + exitCode);
  }
});

test("a record that holds ids alone, as earlier versions wrote it, ties no stop to any run and hides nothing", async (t) => {
  const s = standWith(t, { service: "mongodb", exitCode: 2 });
  mkdirSync(s.runnerDir, { recursive: true });
  writeFileSync(path.join(s.runnerDir, STOPS_FILE), JSON.stringify({ ids: ["kept273-mongodb-1"] }));
  assert.ok(await keepFailedStartLog(s));
});

test("a container with no time of its start, or Docker's zero time, is not recorded: its failure keeps the log", async (t) => {
  for (const startedAt of ["", "0001-01-01T00:00:00Z", undefined]) {
    const s = standWith(t, { service: "mongodb", exitCode: 2 });
    recordStops(s.runnerDir, [{ id: "kept273-mongodb-1", startedAt }]);
    assert.ok(await keepFailedStartLog(s), String(startedAt));
    assert.ok(!existsSync(path.join(s.runnerDir, STOPS_FILE)) || JSON.parse(readFileSync(path.join(s.runnerDir, STOPS_FILE), "utf8")).ids.length === 0);
  }
});

test("forgetStops takes back a recorded run, and only that run", (t) => {
  const tmp = tempDir();
  t.after(tmp.remove);
  const runnerDir = path.join(tmp.dir, "runner");
  recordStops(runnerDir, [{ id: "a", startedAt: "2026-12-06T10:00:00.000000000Z" }, { id: "b", startedAt: "2026-12-06T10:00:01.000000000Z" }]);
  forgetStops(runnerDir, [{ id: "a", startedAt: "2026-12-06T10:00:00.000000000Z" }, { id: "b", startedAt: "2026-12-06T12:00:00.000000000Z" }]);
  assert.deepStrictEqual(JSON.parse(readFileSync(path.join(runnerDir, STOPS_FILE), "utf8")), { ids: ["b"], started: { b: "2026-12-06T10:00:01.000000000Z" } });
});

test("the record of stops keeps the newest 64 ids, adds to what an earlier stop recorded, and is private to the owner", (t) => {
  const tmp = tempDir();
  t.after(tmp.remove);
  const runnerDir = path.join(tmp.dir, "runner");
  const run = (id) => ({ id, startedAt: "2026-12-06T10:00:00.000000000Z" });
  recordStops(runnerDir, [run("first")]);
  recordStops(runnerDir, Array.from({ length: 70 }, (_, i) => run("id" + i)));
  const held = JSON.parse(readFileSync(path.join(runnerDir, STOPS_FILE), "utf8"));
  assert.strictEqual(held.ids.length, 64);
  assert.ok(held.ids.includes("id69") && !held.ids.includes("first") && !held.ids.includes("id0"), held.ids.join());
  assert.deepStrictEqual(Object.keys(held.started), held.ids);
  assert.strictEqual(statSync(path.join(runnerDir, STOPS_FILE)).mode & 0o777, 0o600);
  recordStops(runnerDir, []);
  assert.strictEqual(JSON.parse(readFileSync(path.join(runnerDir, STOPS_FILE), "utf8")).ids.length, 64);
});

// A secret word and a long run of tabs, with no value after it, took 6 to 7 seconds at 64,000 characters,
// because the tab rule gave back its blanks one by one and the whitespace after it again for each. Every other test ended its
// run of tabs in a value, which is found at once.
test("a secret word and 64,000 tabs or spaces take under a second, whatever ends the text", async () => {
  for (const blanks of ["\t".repeat(64000), " ".repeat(64000), " \t".repeat(32000), "\t ".repeat(32000), " ".repeat(63999) + "\t"]) {
    for (const end of ["", ",", '"', "v", "\n", "v\n"]) {
      const { ms } = await timedMask("password" + blanks + end);
      assert.ok(ms < LIMIT_MS, JSON.stringify(blanks.slice(0, 4)) + " x " + blanks.length + " then " + JSON.stringify(end) + ": " + ms + " ms");
    }
  }
});

const TABBED = {
  "a tab": ["password\thunter2", "password\t***"],
  "blanks and a tab": ["password  \t hunter2 next", "password  \t ***"],
  "tabs only": ["password\t\t\thunter2", "password\t\t\t***"],
  "a tab, a line end and the next line": ["password\t\nhunter2", "password\t\n***"],
  "a tab before a quote": ['password\t"two words" x', "password\t*** x"],
  "a tab before a scheme": ["authorization\tBasic dXNlcjpwYXNz", "authorization\t***"],
  "a colon and tabs": ["password:\t\thunter2", "password:\t\t***"],
  "an equals sign and a line end": ["password =\n\thunter2", "password =\n\t***"],
  "a name with a tail": ["db_password_old\thunter2", "db_password_old\t***"],
};

test("every form with a tab after the name is masked as before the rule was made linear", () => {
  for (const [label, [text, masked]] of Object.entries(TABBED)) assert.strictEqual(maskLog(text), masked, label);
});

test("a single space after a name, or blanks and no tab, still show the next word, as the docs say", () => {
  assert.strictEqual(maskLog("password hunter2"), "password hunter2");
  assert.strictEqual(maskLog("password    hunter2"), "password    hunter2");
});

test("a password in an address after an empty user name is hidden in the escaped and the percent-encoded spelling", () => {
  assert.strictEqual(maskLog("redis%3A%2F%2F%3Apw%40host"), "redis%3A%2F%2F%3A***%40host");
  assert.strictEqual(maskLog("rediss%3a%2f%2f%3aS3CR3T%40host%3A6379%2F0 up"), "rediss%3a%2f%2f%3a***%40host%3A6379%2F0 up");
  assert.strictEqual(maskLog(String.raw`redis:\/\/:pw@host`), String.raw`redis:\/\/:***@host`);
  assert.strictEqual(maskLog("redis://:pw@host"), "redis://:***@host");
  assert.strictEqual(maskLog("see %3A%2F%2F%3A and %3A%2F%2F%3Apw without an end"), "see %3A%2F%2F%3A and %3A%2F%2F%3Apw without an end");
});
