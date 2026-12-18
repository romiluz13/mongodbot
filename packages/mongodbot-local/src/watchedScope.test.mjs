import assert from "node:assert";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { CATALOGUE_FILE, movePin, pinMatches, pinnedCatalogue, targetMismatch, writeScopeOf } from "./watchedScope.mjs";
import { tempDir } from "./testSupport.mjs";

const GATE = { groupId: "64a1f3c2e8b94d0012c7a5e1", clusterName: "watched-cluster", databaseName: "shop" };

test("the write gate's limits are the runner directory's own gate config and scratch list", () => {
  assert.deepStrictEqual(writeScopeOf(GATE), { target: { projectId: GATE.groupId, clusterName: "watched-cluster", databaseName: "shop" }, scratchDatabases: ["mongodbot_scratch"] });
  assert.deepStrictEqual(writeScopeOf(GATE, []).scratchDatabases, []);
});

test("a half-filled gate config or a malformed scratch list gives no scope, so the gate runs nothing (fail closed)", () => {
  for (const gate of [undefined, {}, { ...GATE, databaseName: "" }, { ...GATE, databaseName: undefined }, { ...GATE, groupId: 5 }]) assert.strictEqual(writeScopeOf(gate), undefined);
  for (const scratch of ["mongodbot_scratch", [""], [5]]) assert.strictEqual(writeScopeOf(GATE, scratch), undefined);
});

test("the catalogue is pinned on first sight; a changed one is reported with the command that fixes it, and the pin stays", () => {
  const agent = tempDir();
  const runner = tempDir();
  try {
    writeFileSync(path.join(agent.dir, CATALOGUE_FILE), '{"tools":[]}\n');
    const read = () => pinnedCatalogue({ agentDir: agent.dir, runnerDir: runner.dir });
    assert.deepStrictEqual(read(), { catalogue: { tools: [] }, mismatch: null });
    const pin = path.join(runner.dir, CATALOGUE_FILE);
    assert.strictEqual(statSync(pin).mode & 0o777, 0o600);
    assert.strictEqual(read().mismatch, null);
    assert.strictEqual(pinMatches({ agentDir: agent.dir, runnerDir: runner.dir }), true);
    writeFileSync(path.join(agent.dir, CATALOGUE_FILE), '{"tools":[{"name":"drop-database","class":"write"}]}\n');
    const changed = read();
    assert.deepStrictEqual(changed.catalogue, { tools: [] });
    assert.match(changed.mismatch.reason, /differs from the one the runner pinned.*pnpm run local:pin-catalogue/);
    assert.strictEqual(readFileSync(pin, "utf8"), '{"tools":[]}\n');
    assert.strictEqual(pinMatches({ agentDir: agent.dir, runnerDir: runner.dir }), false);
    movePin({ agentDir: agent.dir, runnerDir: runner.dir });
    assert.strictEqual(read().mismatch, null);
    assert.strictEqual(statSync(pin).mode & 0o777, 0o600);
  } finally {
    agent.remove();
    runner.remove();
  }
});

test("an agent .env that names another project, cluster or database than the gate config is said, names only", () => {
  const gate = { groupId: "p1", clusterName: "c1", databaseName: "shop" };
  const env = (database) => "ANTHROPIC_API_KEY=sk-secret\nMONGODBOT_PROJECT_ID=p1\nMONGODBOT_CLUSTER_NAME=c1\nMONGODBOT_DATABASE_NAME=" + database + "\n";
  assert.strictEqual(targetMismatch(env("shop"), gate), undefined);
  assert.strictEqual(targetMismatch(null, gate), undefined);
  assert.strictEqual(targetMismatch("", gate), undefined);
  const said = targetMismatch(env("payroll"), gate);
  assert.match(said, /MONGODBOT_DATABASE_NAME.*databaseName/);
  assert.ok(!/payroll|shop|sk-secret|CLUSTER/.test(said));
});
