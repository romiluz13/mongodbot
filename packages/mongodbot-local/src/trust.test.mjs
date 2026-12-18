import assert from "node:assert";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { tempDir } from "./testSupport.mjs";
import { createTrust, KEY_FILE, markSlot, openTrust, REPO_ROOT, REVIEW_ATTEMPTS } from "./trust.mjs";

const DAY = 24 * 60 * 60 * 1000;
const withDir = (body) => () => {
  const tmp = tempDir();
  try {
    body(tmp.dir);
  } finally {
    tmp.remove();
  }
};
const mode = (file) => statSync(file).mode & 0o777;

test("the key is made once, as a file for its owner alone, and is the same at the next start", withDir((dir) => {
  const runnerDir = path.join(dir, "runner");
  const first = openTrust(runnerDir);
  const file = path.join(runnerDir, KEY_FILE);
  assert.match(first.key, /^[0-9a-f]{64}$/);
  assert.strictEqual(mode(file), 0o600);
  assert.strictEqual(readFileSync(file, "utf8"), first.key + "\n");
  chmodSync(file, 0o644);
  assert.strictEqual(openTrust(runnerDir).key, first.key);
  assert.strictEqual(mode(file), 0o600, "a loosened mode is tightened");
}));

test("deleting the key file rotates it: what was stamped before no longer verifies", withDir((dir) => {
  const before = openTrust(dir);
  const stamp = before.stamps.sign("card", ["a"], Date.now());
  writeFileSync(path.join(dir, KEY_FILE), "");
  assert.throws(() => openTrust(dir), /is not a stamp key: delete it/);
  chmodSync(path.join(dir, KEY_FILE), 0o600);
  writeFileSync(path.join(dir, KEY_FILE), "0".repeat(64) + "\n");
  assert.strictEqual(openTrust(dir).stamps.check("card", ["a"], stamp, Date.now()), "altered");
}));

test("the dispatch marks, the decided cards and the review attempts survive a restart", withDir((dir) => {
  const trust = openTrust(dir);
  assert.strictEqual(trust.mark("stand-in"), null);
  trust.keepMark("stand-in", { updateId: 7, date: 100 });
  trust.keepMark("real:123", { updateId: 90, date: 200, since: 150 });
  trust.decide("w-1");
  trust.decide("__proto__");
  for (let n = 0; n < REVIEW_ATTEMPTS; n++) trust.countAttempt("w-2");
  const again = openTrust(dir);
  assert.deepStrictEqual(again.mark("stand-in"), { updateId: 7, date: 100 });
  assert.deepStrictEqual(again.mark("real:123"), { updateId: 90, date: 200, since: 150 });
  assert.deepStrictEqual([again.decided("w-1"), again.decided("__proto__"), again.decided("w-2")], [true, true, false]);
  assert.deepStrictEqual([again.attempts("w-2"), again.attempts("w-1")], [REVIEW_ATTEMPTS, 0]);
  again.resetAttempts("w-2");
  assert.strictEqual(openTrust(dir).attempts("w-2"), 0);
  assert.deepStrictEqual(readdirSync(dir).sort(), [KEY_FILE, "trust-state.json"], "no half-written file is left");
}));

test("a mark that is not one is refused, and the kept one stays", withDir((dir) => {
  const trust = openTrust(dir);
  trust.keepMark("stand-in", { updateId: 7, date: 100 });
  for (const bad of [null, {}, { updateId: "8", date: 1 }, { updateId: 8 }, { updateId: 8, date: 1, since: "x" }]) assert.throws(() => trust.keepMark("stand-in", bad), /not a dispatch mark/);
  assert.deepStrictEqual(trust.mark("stand-in"), { updateId: 7, date: 100 });
}));

test("a decided card is forgotten only after its stamp has expired", withDir((dir) => {
  let at = Date.parse("2026-12-01T00:00:00Z");
  const trust = openTrust(dir, { now: () => at });
  trust.decide("old");
  at += 29 * DAY;
  trust.decide("newer");
  assert.strictEqual(trust.decided("old"), true);
  at += 2 * DAY;
  trust.decide("newest");
  assert.deepStrictEqual([trust.decided("old"), trust.decided("newer")], [false, true]);
}));

test("a state file that cannot be read stops the start instead of forgetting what was dispatched", withDir((dir) => {
  openTrust(dir).decide("w-1");
  writeFileSync(path.join(dir, "trust-state.json"), "{");
  assert.throws(() => openTrust(dir), /trust-state\.json/);
}));

test("a runner directory inside the repository is refused, also through a link, and nothing is written there", withDir((dir) => {
  const repo = path.join(dir, "repo");
  mkdirSync(path.join(repo, "agents"), { recursive: true });
  const link = path.join(dir, "link");
  symlinkSync(path.join(repo, "agents"), link);
  for (const inside of [repo, path.join(repo, "state"), path.join(repo, "agents", "deep", "er"), link, path.join(link, "x")]) {
    assert.throws(() => openTrust(inside, { root: repo }), /inside the repository/, inside);
  }
  assert.deepStrictEqual(readdirSync(path.join(repo, "agents")), []);
  assert.ok(!existsSync(path.join(repo, "state")) && !existsSync(path.join(repo, KEY_FILE)));
  openTrust(path.join(dir, "repo-beside"), { root: repo });
  openTrust(path.join(dir, "..runner"), { root: repo });
}));

test("the repository the runner refuses is the tree it runs from, which the stack's containers mount a part of", () => {
  assert.strictEqual(REPO_ROOT, path.resolve(import.meta.dirname, "../../.."));
  assert.throws(() => openTrust(path.join(import.meta.dirname, "state")), /inside the repository/);
});

test("the real bot's mark is kept per bot, apart from the local page's", () => {
  assert.strictEqual(markSlot("stand-in", "whatever"), "stand-in");
  assert.strictEqual(markSlot("real", "123456:abc"), "real:123456");
  assert.notStrictEqual(markSlot("real", "123456:abc"), markSlot("real", "999:abc"));
});

test("a stopped run is remembered across a restart", () => {
  const { dir, remove } = tempDir();
  try {
    openTrust(dir, { root: path.join(dir, "repo") }).stop("work-1");
    const again = openTrust(dir, { root: path.join(dir, "repo") });
    assert.deepStrictEqual([again.stopped("work-1"), again.stopped("work-2")], [true, false]);
  } finally {
    remove();
  }
});

test("key present, state missing → key rotated and old card unverified, said once", () => {
  const tmp = tempDir();
  try {
    const first = openTrust(tmp.dir);
    const card = first.stamps.sign("card", ["w-1"], Date.now());
    first.decide("w-2");
    rmSync(path.join(tmp.dir, "trust-state.json"));
    const again = openTrust(tmp.dir);
    assert.notStrictEqual(again.key, first.key);
    assert.strictEqual(again.stamps.check("card", ["w-1"], card, Date.now()), "altered");
    assert.strictEqual(again.notices().length, 1);
    assert.match(again.notices()[0].text, /^Runner notice: the runner's own records were missing, so it made a new stamp key/);
    const third = openTrust(tmp.dir);
    assert.deepStrictEqual([third.key, third.notices().length], [again.key, 1]);
  } finally {
    tmp.remove();
  }
});

test("a new runner directory starts without a notice, and an unreadable state still refuses to start with the same key", () => {
  const tmp = tempDir();
  try {
    const first = openTrust(tmp.dir);
    assert.deepStrictEqual(first.notices(), []);
    writeFileSync(path.join(tmp.dir, "trust-state.json"), "{");
    assert.throws(() => openTrust(tmp.dir), /trust-state\.json cannot be read/);
    assert.strictEqual(readFileSync(path.join(tmp.dir, "stamp-key"), "utf8").trim(), first.key);
  } finally {
    tmp.remove();
  }
});

test("a stamp from slot real:A fails in real:B", () => {
  const key = "k".repeat(64);
  const row = { _id: "update:1:2:3", updateId: 2, turnKey: "1:2:3", chatId: 1, date: 5, text: "x" };
  const stamp = createTrust({ key, slot: "real:111" }).stamps.stampUpdate(row, Date.now());
  assert.strictEqual(createTrust({ key, slot: "real:111" }).stamps.verifiedUpdate({ ...row, stamp }), true);
  assert.strictEqual(createTrust({ key, slot: "real:222" }).stamps.verifiedUpdate({ ...row, stamp }), false);
  assert.strictEqual(createTrust({ key }).stamps.verifiedUpdate({ ...row, stamp }), false);
});

test("the next message number comes from the runner's own counter and clock, and only a safe integer is given", () => {
  const tmp = tempDir();
  try {
    const trust = openTrust(tmp.dir, { now: () => 1000 });
    assert.deepStrictEqual([trust.nextUpdateId(), trust.nextUpdateId()], [1000, 1001]);
    assert.strictEqual(openTrust(tmp.dir, { now: () => 5 }).nextUpdateId(), 1002);
    assert.strictEqual(openTrust(tmp.dir, { now: () => 5000 }).nextUpdateId(), 5000);
    assert.throws(() => createTrust({ key: "k".repeat(64), state: { lastUpdateId: Number.MAX_SAFE_INTEGER } }).nextUpdateId(), /not a safe integer/);
    assert.throws(() => trust.keepPoll({ offset: 2 ** 53 }), /not a poll offset/);
  } finally {
    tmp.remove();
  }
});

test("the history is appended for the owner alone and read again, and a line a crash cut short loses only itself", () => {
  const tmp = tempDir();
  try {
    openTrust(tmp.dir).record({ event: "approved", id: "w-1" });
    const file = path.join(tmp.dir, "history.jsonl");
    assert.strictEqual(statSync(file).mode & 0o777, 0o600);
    appendFileSync(file, '{"event":"exec');
    openTrust(tmp.dir).record({ event: "executed", id: "w-1" });
    assert.deepStrictEqual(openTrust(tmp.dir).history().map((entry) => entry.event), ["approved", "executed"]);
  } finally {
    tmp.remove();
  }
});

test("the state is renamed into place and then its directory is synced, so a power loss cannot bring the old state back", withDir((dir) => {
  const runnerDir = path.join(dir, "runner");
  const synced = [];
  const trust = openTrust(runnerDir, { syncDirectory: (target) => synced.push([target, readFileSync(path.join(runnerDir, "trust-state.json"), "utf8").includes("work-x")]) });
  assert.ok(synced.length >= 1, "the new key and state of a first start are synced");
  trust.stop("work-x");
  assert.deepStrictEqual(synced.at(-1), [runnerDir, true]);
  const count = synced.length;
  trust.stop("work-y");
  assert.strictEqual(synced.length, count + 1);
}));

test("the runs in progress and why a run's cards were released survive a restart", withDir((dir) => {
  const runnerDir = path.join(dir, "runner");
  const first = openTrust(runnerDir);
  first.runStarted("work-a", null);
  first.runStarted("work-a", "ex-a");
  first.runStarted("work-b", "ex-b");
  first.runEnded("work-b");
  first.stop("work-c", "released");
  first.stop("work-d");
  const again = openTrust(runnerDir);
  assert.deepStrictEqual(again.openRuns(), [{ workId: "work-a", executionId: "ex-a" }]);
  assert.deepStrictEqual(["work-c", "work-d", "work-e"].map((id) => [again.stopped(id), again.stopReason(id)]), [[true, "released"], [true, "owner"], [false, null]]);
}));

test("a card tied to a stopped run, and a run that has ended, stay so across a restart", withDir((dir) => {
  const runnerDir = path.join(dir, "runner");
  let at = Date.now() - 60000;
  const first = openTrust(runnerDir, { now: () => at });
  first.runStarted("work-a", "ex-a");
  at += 1000;
  first.stop("work-a", "released");
  first.release("work-a");
  assert.strictEqual(first.stoppedRunOf("card-1", at, undefined), "work-a");
  first.runEnded("work-a");
  const again = openTrust(runnerDir);
  assert.deepStrictEqual([again.stoppedRunOf("card-1", Date.now(), undefined), again.stoppedRunOf("card-2", at - 5000, undefined), again.openRuns()], ["work-a", null, []]);
}));

