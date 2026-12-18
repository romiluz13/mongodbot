import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { tempDir } from "./testSupport.mjs";

const SETUP = path.join(import.meta.dirname, "setup.mjs");

test("setup refuses a move when a key name of the old .env is missing from the new one", (t) => {
  const tmp = tempDir();
  t.after(() => tmp.remove());
  const file = (name, text) => {
    writeFileSync(path.join(tmp.dir, name), text);
    return path.join(tmp.dir, name);
  };
  const old = file("old.env", "ANTHROPIC_API_KEY=OLDSECRET\nexport VOYAGE_API_KEY=OLDSECRET\n# COMMENTED=1\n MONID_API_KEY = OLDSECRET\n");
  const short = file("short.env", "ANTHROPIC_API_KEY=NEWSECRET\nMONID_API_KEY=\n");
  const whole = file("whole.env", "ANTHROPIC_API_KEY=NEWSECRET\nVOYAGE_API_KEY=NEWSECRET\nMONID_API_KEY=\nADDED=1\n");
  const checkout = path.join(tmp.dir, "checkout");
  mkdirSync(path.join(checkout, "agents/mongodbot"), { recursive: true });
  const written = path.join(checkout, "agents/mongodbot/.env");
  const move = (from, values, extra) => spawnSync(process.execPath, [SETUP, "--move-env", from, values, "--to", checkout], { encoding: "utf8", env: { HOME: tmp.dir, PATH: "/usr/bin:/bin", ...extra } });

  const refused = move(old, short);
  assert.strictEqual(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /lacks VOYAGE_API_KEY/);
  assert.doesNotMatch(refused.stdout + refused.stderr, /SECRET/);
  assert.strictEqual(existsSync(written), false);

  symlinkSync(old, path.join(tmp.dir, "linked.env"));
  assert.match(move(path.join(tmp.dir, "linked.env"), whole).stderr, /not a plain file/);
  assert.strictEqual(existsSync(written), false);

  const done = move(old, whole);
  assert.strictEqual(done.status, 0, done.stderr);
  assert.doesNotMatch(done.stdout + done.stderr, /SECRET/);
  assert.strictEqual(readFileSync(written, "utf8"), readFileSync(whole, "utf8"));
  assert.strictEqual(statSync(written).mode & 0o777, 0o600);

  assert.match(move(old, whole).stderr, /already/);

  mkdirSync(path.join(checkout, "agents/v8other"), { recursive: true });
  assert.strictEqual(move(old, whole, { MONGODBOT_STACK_PROJECT: "v8other" }).status, 0);
  assert.ok(existsSync(path.join(checkout, "agents/v8other/.env")), "the agent folder is the one the stack is started from");
});
