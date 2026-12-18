import "./test-guard.cjs";

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { account, hostedCatalogue, localTools, registry } from "./tool-accounting.mjs";

const SCRIPT = path.join(import.meta.dirname, "tool-accounting.mjs");
const lists = async () => ({ hosted: hostedCatalogue(), local: await localTools() });
const markedOn = (rows, server, mark) => rows.filter((row) => row[server] === mark).map((row) => row.tool);

test("every tool of the pinned hosted list and of the installed local server is accounted for", async () => {
  const { rows, problems } = account(await lists(), registry);
  assert.deepEqual(problems, []);
  assert.deepEqual(markedOn(rows, "local", "read"), ["atlas-local-connect-deployment", "atlas-local-list-deployments", "connect", "disconnect", "export", "list-connections", "mongodb-logs"]);
  assert.deepEqual(markedOn(rows, "local", "gated write"), ["atlas-local-create-deployment", "atlas-local-delete-deployment"]);
  assert.deepEqual(markedOn(rows, "local", "never run"), ["atlas-connect-cluster"]);
  assert.equal(markedOn(rows, "local", "disabled").length, 48);
  assert.equal(rows.filter((row) => row.hosted !== "-").length, 44);
  assert.equal(rows.filter((row) => row.local !== "-").length, 58);
  assert.deepEqual(markedOn(rows, "hosted", "never run"), ["atlas-create-cluster", "atlas-create-free-cluster", "atlas-create-project", "atlas-load-sample-dataset", "atlas-pause-resume-cluster", "atlas-streams-build", "atlas-streams-manage", "atlas-streams-teardown", "atlas-upgrade-cluster"]);
  assert.equal(markedOn(rows, "hosted", "read").length, 24);
  assert.equal(markedOn(rows, "hosted", "gated write").length, 11);
});

test("a tool nobody accounted for fails, on either server", async () => {
  const { hosted, local } = await lists();
  for (const [changed, message] of [
    [{ hosted: [...hosted, { name: "drop-everything", class: "write" }], local }, /hosted drop-everything: not accounted for/],
    [{ hosted: [...hosted, { name: "peek-everything", class: "read" }], local }, /hosted peek-everything: not accounted for/],
    [{ hosted, local: [...local, "atlas-local-format-disk"] }, /local atlas-local-format-disk: not accounted for/],
    [{ hosted, local: local.filter((name) => name !== "export") }, /local export: listed here but not in the installed server/],
    [{ hosted: hosted.map((tool) => (tool.name === "find" ? { ...tool, class: "write" } : tool)), local }, /hosted find: the live list calls it write, the registry read/],
  ]) {
    assert.match(account(changed, registry).problems.join("\n"), message);
  }
});

test("a registry that marks a tool twice fails", async () => {
  const twice = { ...registry, local: (name) => (name === "export" ? ["read", "disabled"] : registry.local(name)) };
  assert.match(account(await lists(), twice).problems.join("\n"), /local export: marked read and disabled/);
});

test("the command prints the table and exits by what it found", () => {
  const table = execFileSync(process.execPath, [SCRIPT], { encoding: "utf8" });
  assert.match(table, /^\| tool \| hosted \| local \|$/m);
  assert.match(table, /^\| atlas-connect-cluster \| - \| never run \|$/m);
  assert.match(table, /^\| find \| read \| disabled \|$/m);
  const dir = mkdtempSync(path.join(tmpdir(), "accounting-"));
  const catalogue = JSON.parse(readFileSync(path.join(import.meta.dirname, "../agents/mongodbot/mcp-tools.catalogue.json"), "utf8"));
  const file = path.join(dir, "hosted.json");
  writeFileSync(file, JSON.stringify({ ...catalogue, tools: [...catalogue.tools, { name: "drop-everything", class: "write" }] }));
  const failed = spawnSync(process.execPath, [SCRIPT, "--hosted", file], { encoding: "utf8" });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /hosted drop-everything: not accounted for/);
});
