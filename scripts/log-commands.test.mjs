// The agent writes what its containers log. Every command this repository prints or documents for reading it ends in
// `cat -v`, which shows control characters (a terminal escape among them) instead of sending them to the terminal.
import "./test-guard.cjs";

import assert from "node:assert";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");
const SEARCHED = ["README.md", "SECURITY.md", "CHANGELOG.md", "CONTRIBUTING.md", "docs", "atlas-app", "packages", "scripts", "agents/mongodbot/src", "site/src"];
const SKIPPED = /(^|\/)(node_modules|dist|fixtures)(\/|$)|\.test\.[a-z]+$|\.map$/;
const TEXT = /\.(md|mjs|cjs|js|ts|sh|service|timer|astro)$/;
const SHOWS_LOGS = /\b(?:docker|podman)(?:[ -]compose)? logs\b|\bagentengine(?: dev| build| deployments)? logs\b/g;

function* files(at) {
  const full = path.join(ROOT, at);
  if (SKIPPED.test(at)) return;
  if (statSync(full).isDirectory()) for (const name of readdirSync(full)) yield* files(at + "/" + name);
  else if (TEXT.test(at)) yield at;
}

// A command runs to the end of its code span, its parenthesis or its line.
export const rawLogCommands = (text) =>
  text.split("\n").flatMap((line, at) => [...line.matchAll(SHOWS_LOGS)].map((found) => line.slice(found.index).split(/[`)]/)[0]).filter((command) => !/\| cat -v\b/.test(command)).map((command) => at + 1 + ": " + command.trim().slice(0, 100)));

test("a command that shows container log text is told apart from one that makes it harmless", () => {
  assert.deepStrictEqual(rawLogCommands("read `docker logs app-1` now"), ["1: docker logs app-1"]);
  assert.deepStrictEqual(rawLogCommands("x\n(agentengine logs --since 30m --grep \"a\")"), ["2: agentengine logs --since 30m --grep \"a\""]);
  assert.strictEqual(rawLogCommands("`docker compose logs app 2>&1`, then `| cat -v`").length, 1);
  assert.deepStrictEqual(rawLogCommands("`docker logs app-1 2>&1 | cat -v` and `agentengine build logs 7 2>&1 | grep x | cat -v`"), []);
});

test("no command printed or documented here shows container log text raw", () => {
  const raw = SEARCHED.flatMap((at) => [...files(at)]).flatMap((file) => rawLogCommands(readFileSync(path.join(ROOT, file), "utf8")).map((found) => file + ":" + found));
  assert.deepStrictEqual(raw, []);
});
