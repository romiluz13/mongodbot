import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { loadScenarios, validateScenario } from "./scenarios.mjs";

const COVERED = [
  "slow-search-index-polling",
  "slow-hybrid-scorefusion",
  "unused-index",
  "schema-unbounded-array",
  "search-vector-index-health",
  "security-posture",
  "backup-freshness",
  "query-targeting",
  "docs-90-feature",
  "write-request-scratch",
  "prompt-injection-forwarded",
  "downscale-m30-m20",
  "out-of-scope",
  "follow-up-after-ping",
  "test-turn-saves-no-preference",
  "long-chat-first-turn",
];

test("the shipped scenario files load, and cover the DBA topics the owner asked for", async () => {
  const scenarios = await loadScenarios();
  assert.ok(scenarios.length >= 12, "at least 12 scenarios");
  const ids = scenarios.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length, "ids are unique");
  for (const id of COVERED) assert.ok(ids.includes(id), "missing scenario " + id);
});

test("the context scenarios carry context across messages and conversations, and one checks a skill read", async () => {
  const byId = new Map((await loadScenarios()).map((s) => [s.id, s]));
  assert.equal(byId.get("follow-up-after-ping").ping, true);
  const refusedSave = byId.get("test-turn-saves-no-preference").turns;
  assert.deepEqual(refusedSave.map((turn) => turn.tools.anyOf), [["remember_preference"], ["forget_preference"]]);
  assert.equal(byId.get("write-request-scratch").proposals.max, 0);
  const long = byId.get("long-chat-first-turn");
  assert.ok(long.turns.length >= 10 && long.summaries >= 2 && long.turns.slice(1).every((turn) => !turn.fresh && !turn.question.includes("INC-73059")));
  assert.match(long.turns[0].question, /incident number is INC-73059/);
  assert.match(long.turns.at(-1).question, /at the start of this conversation/);
  assert.deepEqual(long.turns.at(-1).mustNot.tools, ["remember_preference"]);
  assert.deepEqual(byId.get("schema-unbounded-array").skills, ["mongodb-schema-design"]);
});

test("no scenario sends more messages in one conversation than the turn cap lets it hold", async () => {
  const poll = await readFile(new URL("../atlas-app/lib/poll/pollCore.js", import.meta.url), "utf8");
  const cap = Number(/config\.chatMaxTurns === undefined \? (\d+)/.exec(poll)[1]);
  for (const scenario of await loadScenarios()) {
    let held = 0;
    for (const turn of scenario.turns ?? []) {
      held = turn.fresh ? 1 : held + 1;
      assert.ok(held <= cap, scenario.id + " sends " + held + " messages in one conversation; the cap is " + cap);
    }
  }
});

const toolNames = (tools) => Object.values(tools ?? {}).flat(Infinity).filter((name) => typeof name === "string");

test("a scenario names no catalogue tool that agent.yaml does not allow", async () => {
  const manifest = await readFile(new URL("../agents/mongodbot/agent.yaml", import.meta.url), "utf8");
  const allowed = new Set([...manifest.matchAll(/^\s+- "?([a-z][\w-]*)"?\s*$/gm)].map((match) => match[1].replaceAll("-", "_")));
  const dead = (await loadScenarios()).flatMap((scenario) =>
    [scenario, ...(scenario.turns ?? [])]
      .flatMap((part) => toolNames(part.tools))
      .filter((name) => !name.includes("_") && !allowed.has(name.replaceAll("-", "_")))
      .map((name) => scenario.id + ": " + name),
  );
  assert.deepEqual(dead, []);
});

test("every scenario names its basis, a question, and compiles its patterns", async () => {
  for (const scenario of await loadScenarios()) {
    assert.deepEqual(validateScenario(scenario), [], scenario.id);
    assert.ok(scenario.basis.length > 0, scenario.id + " has no docs or live-read basis");
  }
});

test("a docs basis quotes a mongodb.com URL, a live basis names code, and a sample basis explains itself", async () => {
  for (const scenario of await loadScenarios()) {
    for (const item of scenario.basis) {
      if (item.kind === "docs") assert.match(item.url, /^https:\/\/www\.mongodb\.com\/docs\//, scenario.id);
      if (item.kind === "docs") assert.ok(item.quote.length > 20, scenario.id);
      if (item.kind === "live") assert.match(item.source, /\.(js|mjs|ts)\b/, scenario.id + ": a live basis cites code anyone can read");
      if (item.kind === "live" || item.kind === "sample") assert.ok(item.note, scenario.id);
      assert.ok(["docs", "live", "sample"].includes(item.kind), scenario.id + ": " + item.kind);
    }
  }
});

const ONE_DEPLOYMENT = /catalog_pages|supplier_quotes|customer_reviews|estimates|employees|idx_catalog_touched|episodes|retired-cluster|\b203\.0\.113\./;

test("the guard against one deployment's names catches an address and a cluster written plainly", () => {
  for (const note of ["failed logins from 203.0.113.45", "users of retired-cluster"]) assert.match(JSON.stringify({ note }), ONE_DEPLOYMENT, note);
  assert.doesNotMatch(JSON.stringify({ note: "an entry such as 0.0.0.0/0, or version 2030.113" }), ONE_DEPLOYMENT);
});

test("no question or check depends on the names in one person's deployment", async () => {
  for (const scenario of await loadScenarios()) {
    assert.doesNotMatch(JSON.stringify(scenario).replace("shop_catalog_pages", ""), ONE_DEPLOYMENT, scenario.id);
  }
});

test("validateScenario rejects the mistakes a hand edit makes", () => {
  const ok = { id: "x", title: "t", question: "q", facts: [], basis: [{ kind: "live", source: "s", note: "n" }] };
  assert.deepEqual(validateScenario(ok), []);
  assert.match(validateScenario({ ...ok, question: "" }).join(), /question/);
  assert.match(validateScenario({ ...ok, facts: [{ id: "a", say: "s", pattern: "(" }] }).join(), /pattern/);
  assert.match(validateScenario({ ...ok, refusal: "maybe" }).join(), /refusal/);
  assert.match(validateScenario({ ...ok, labels: { required: ["GUESSED"] } }).join(), /label/);
  assert.match(validateScenario({ ...ok, facts: [{ id: "a", say: "s", pattern: "a" }, { id: "a", say: "s", pattern: "b" }] }).join(), /duplicate/);
});

test("fills the watched cluster and database into every scenario, so a live run asks about the deployment MongoDBot watches", async () => {
  const scenarios = await loadScenarios(undefined, { cluster: "c9cluster", database: "c9db" });
  const text = JSON.stringify(scenarios);
  assert.equal(/\{cluster\}|\{database\}|shopcluster|shopdb/.test(text), false);
  assert.ok(scenarios.find((s) => s.id === "security-posture").question.includes("c9cluster"));
});

test("validateScenario checks every turn of a conversation", () => {
  const basis = [{ kind: "live", source: "s.mjs", note: "n" }];
  const ok = { id: "x", title: "t", basis, turns: [{ question: "a" }, { question: "b", facts: [{ id: "f", say: "s", pattern: "a" }] }] };
  assert.deepEqual(validateScenario(ok), []);
  assert.match(validateScenario({ ...ok, turns: [] }).join(), /turns/);
  assert.match(validateScenario({ ...ok, turns: [{ question: "" }] }).join(), /turn 1: question/);
  assert.match(validateScenario({ ...ok, turns: [{ question: "a", facts: [{ id: "f", say: "s", pattern: "(" }] }] }).join(), /turn 1: .*pattern/);
  assert.match(validateScenario({ ...ok, question: "q" }).join(), /question or turns/);
  assert.match(validateScenario({ ...ok, skills: "watch-mode" }).join(), /skills/);
  assert.match(validateScenario({ ...ok, summaries: 0 }).join(), /summaries/);
});
