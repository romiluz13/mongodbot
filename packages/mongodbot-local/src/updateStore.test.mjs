import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { scratchDir } from "./testSupport.mjs";
import { createStore } from "./updateStore.mjs";

function tree(root) {
  const out = {};
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[path.relative(root, full)] = readFileSync(full).toString("base64");
    }
  };
  walk(root);
  return out;
}

function fixture() {
  const root = scratchDir("store-root-");
  const backups = scratchDir("store-backups-");
  const bin = scratchDir("store-bin-");
  mkdirSync(path.join(root, "agents/mongodbot/skills/one"), { recursive: true });
  mkdirSync(path.join(root, "packages/a"), { recursive: true });
  writeFileSync(path.join(root, "pnpm-lock.yaml"), "lock\u0000ÿ-bytes\n");
  writeFileSync(path.join(root, "packages/a/package.json"), '{"a":1}\n');
  writeFileSync(path.join(root, "agents/mongodbot/skills/VENDORED.md"), "v1\n");
  writeFileSync(path.join(root, "agents/mongodbot/skills/one/SKILL.md"), "one\n");
  writeFileSync(path.join(bin, "agentengine"), Buffer.from([0, 1, 2, 255, 254]));
  chmodSync(path.join(bin, "agentengine"), 0o755);
  const store = createStore({ root, backupDir: backups, files: ["pnpm-lock.yaml", "packages/a/package.json", "agents/mongodbot/no-such-file.txt"], dirs: ["agents/mongodbot/skills"], binaries: { agentengine: path.join(bin, "agentengine") } });
  return { root, backups, bin, store };
}

test("restore returns every backed-up file and folder to its exact bytes, removes what the job added and puts back what it deleted", async () => {
  const { root, bin, store } = fixture();
  const before = tree(root);
  const beforeBin = readFileSync(path.join(bin, "agentengine"));
  const handle = await store.backup({ binaries: ["agentengine"] });

  writeFileSync(path.join(root, "pnpm-lock.yaml"), "changed\n");
  writeFileSync(path.join(root, "packages/a/package.json"), "changed\n");
  writeFileSync(path.join(root, "agents/mongodbot/no-such-file.txt"), "created by the job\n");
  writeFileSync(path.join(root, "agents/mongodbot/skills/VENDORED.md"), "v2\n");
  writeFileSync(path.join(root, "agents/mongodbot/skills/new.md"), "new\n");
  writeFileSync(path.join(bin, "agentengine"), "new binary");
  await import("node:fs").then((fs) => fs.rmSync(path.join(root, "agents/mongodbot/skills/one"), { recursive: true }));

  await store.restore(handle);
  assert.deepEqual(tree(root), before);
  assert.equal(existsSync(path.join(root, "agents/mongodbot/no-such-file.txt")), false);
  assert.deepEqual(readFileSync(path.join(bin, "agentengine")), beforeBin);
  assert.equal(statSync(path.join(bin, "agentengine")).mode & 0o777, 0o755);
});

test("a binary is backed up only when the plan asks for it", async () => {
  const { store, backups } = fixture();
  const handle = await store.backup({ binaries: [] });
  assert.equal(existsSync(path.join(handle.dir, "binaries")), false);
  assert.ok(handle.dir.startsWith(backups));
});

test("only the newest four backups are kept", async () => {
  const { store, backups } = fixture();
  for (let i = 0; i < 6; i += 1) await store.backup({ binaries: [] });
  assert.equal(readdirSync(backups).length, 4);
});
