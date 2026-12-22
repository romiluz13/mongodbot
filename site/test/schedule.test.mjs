import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { copy } from "../src/data/copy.mjs";
import { rows, schedule, triggers } from "../src/data/schedule.mjs";

// SITE_SOURCE_ROOT points the check at a copy of the bot's tree, so its failure can be shown without editing the real sources.
const ROOT = process.env.SITE_SOURCE_ROOT ?? fileURLToPath(new URL("../..", import.meta.url));
const text = (file) => readFileSync(path.join(ROOT, file), "utf8");
const one = (file, pattern) => {
  const found = text(file).match(pattern);
  assert.ok(found, file + " no longer matches " + pattern);
  return found;
};

test("the scheduled triggers are the ones the site states", () => {
  const dir = path.join(ROOT, "atlas-app/triggers");
  const actual = Object.fromEntries(
    readdirSync(dir)
      .filter((file) => file.endsWith(".json"))
      .map((file) => JSON.parse(readFileSync(path.join(dir, file), "utf8")))
      .filter((trigger) => trigger.type === "SCHEDULED" && trigger.disabled !== true)
      .map((trigger) => [trigger.name, trigger.config.schedule]),
  );
  assert.deepEqual(actual, triggers);
});

test("the stated times follow the cron expressions", () => {
  assert.equal(triggers.gate, "*/" + schedule.alertEveryMinutes + " * * * *");
  assert.equal(triggers.sweep, schedule.sweepMinutes.join(",") + " * * * *");
  // Zone offsets are whole quarter hours, so a daily job fires every quarter hour and its function runs it from its time on.
  for (const time of [schedule.advisorAt, schedule.briefAt]) assert.equal(Number(time.split(":")[1]) % 15, 0);
  assert.equal(triggers.advisor, "*/15 * * * *");
  assert.equal(triggers.brief, "*/15 * * * *");
  assert.equal(triggers.deadman, "0 * * * *");
  assert.equal(triggers.telegramPoll, "* * * * *");
});

test("the daily times are the runWindow literals of the Functions", () => {
  const call = /gate\.runWindow\(Date\.now\(\), gateConfig, "(\d\d:\d\d)"\)/;
  assert.equal(one("atlas-app/functions/advisor.js", call)[1], schedule.advisorAt);
  assert.equal(one("atlas-app/functions/brief.js", call)[1], schedule.briefAt);
});

const sources = (dir) =>
  readdirSync(path.join(ROOT, dir), { recursive: true })
    .map((file) => path.posix.join(dir, String(file)))
    .filter((file) => /\.(?:js|mjs|ts)$/.test(file) && !/\.test\.|Scenario\.js$|\/node_modules\/|\/dist\//.test(file));

test("every quiet-hours default in the bot is the one the site states", () => {
  const holding = [];
  const drifted = [];
  for (const file of ["atlas-app/functions", "atlas-app/lib", "packages/mongodbot-local/src", "packages/mongodbot-agent/src"].flatMap(sources)) {
    const written = text(file).match(/quietHours\s*[:=]\s*\{/g)?.length ?? 0;
    if (written === 0) continue;
    holding.push(file);
    const read = [...text(file).matchAll(/quietHours: \{ start: "(\d\d:\d\d)", end: "(\d\d:\d\d)" \}/g)];
    assert.equal(read.length, written, file + " writes a quiet-hours default in a form this test cannot read");
    for (const [, start, end] of read) if (start !== schedule.quiet.start || end !== schedule.quiet.end) drifted.push(file + ": " + start + " to " + end);
  }
  // A default that moves or goes must be seen too.
  assert.deepEqual(holding.sort(), [
    ...["advisor", "brief", "deliver", "gate", "reconcile", "sweep"].map((name) => "atlas-app/functions/" + name + ".js"),
    "packages/mongodbot-local/src/start.mjs",
  ]);
  assert.deepEqual(drifted, []);
});

test("the home page's rhythm is the schedule's", () => {
  assert.ok(copy.watch.text.text.startsWith("Alerts every " + schedule.alertEveryMinutes + " minutes."));
  assert.equal(schedule.sweepMinutes[1] - schedule.sweepMinutes[0], 30);
  assert.ok(copy.watch.text.text.endsWith("every 30."));
  assert.ok(copy.brief.heading.text.includes(schedule.briefAt));
});

test("the README table and quiet-hours sentence say what the site says", () => {
  const lines = text("README.md").split("\n");
  const head = lines.indexOf("| When | What it looks at |");
  assert.ok(head >= 0, "README.md has no '| When | What it looks at |' table");
  const table = [];
  for (let i = head + 2; lines[i]?.startsWith("|"); i++) table.push(lines[i].split("|").slice(1, -1).map((cell) => cell.trim()));
  assert.deepEqual(table, rows.map((row) => [row.when, row.what]));
  const [, start, end] = one("README.md", /New alerts and findings wait during quiet hours \((\d\d:\d\d) to (\d\d:\d\d) by default\)/);
  assert.deepEqual({ start, end }, schedule.quiet);
});
