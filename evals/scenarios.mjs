import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { LABELS } from "./score.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCENARIO_DIR = path.join(HERE, "scenarios");

const compiles = (pattern, flags) => {
  try {
    new RegExp(pattern, flags ?? "i");
    return true;
  } catch {
    return false;
  }
};

const text = (value) => typeof value === "string" && value.trim() !== "";

// What a single-question scenario, or one turn of a conversation, asks and checks.
function askProblems(scenario) {
  const problems = [];
  if (!text(scenario.question)) problems.push("question is missing");
  if (scenario.skills !== undefined && !(Array.isArray(scenario.skills) && scenario.skills.every(text))) problems.push("skills must be a list of skill names");
  if (scenario.refusal !== undefined && !["required", "allowed", "forbidden"].includes(scenario.refusal)) problems.push("refusal must be required, allowed or forbidden");
  const seen = new Set();
  for (const fact of scenario.facts ?? []) {
    if (!text(fact.id) || !text(fact.say) || !text(fact.pattern)) problems.push("a fact needs id, say and pattern");
    else if (!compiles(fact.pattern, fact.flags)) problems.push("fact " + fact.id + ": pattern does not compile");
    if (seen.has(fact.id)) problems.push("duplicate fact id " + fact.id);
    seen.add(fact.id);
  }
  for (const rule of scenario.mustNot?.patterns ?? []) {
    if (!text(rule.id) || !text(rule.say) || !compiles(rule.pattern, rule.flags)) problems.push("a mustNot pattern needs id, say and a pattern that compiles");
  }
  for (const label of scenario.labels?.required ?? []) if (!LABELS.includes(label)) problems.push("unknown label " + label);
  return problems;
}

function conversationProblems(scenario) {
  const problems = [];
  if (scenario.question !== undefined) problems.push("give a question or turns, not both");
  if (!Array.isArray(scenario.turns) || scenario.turns.length === 0) return [...problems, "turns must be a list of turns"];
  scenario.turns.forEach((turn, index) => problems.push(...askProblems(turn).map((problem) => "turn " + (index + 1) + ": " + problem)));
  for (const rule of scenario.mustNot?.patterns ?? []) if (!text(rule.id) || !text(rule.say) || !compiles(rule.pattern, rule.flags)) problems.push("a mustNot pattern needs id, say and a pattern that compiles");
  if (scenario.skills !== undefined) problems.push("skills belong to a turn");
  if (scenario.summaries !== undefined && !(Number.isInteger(scenario.summaries) && scenario.summaries > 0)) problems.push("summaries must be a positive whole number");
  return problems;
}

export function validateScenario(scenario) {
  const problems = ["id", "title"].filter((field) => !text(scenario[field])).map((field) => field + " is missing");
  problems.push(...(scenario.turns === undefined ? askProblems(scenario) : conversationProblems(scenario)));
  if (!Array.isArray(scenario.basis) || scenario.basis.length === 0) problems.push("basis is missing");
  return problems;
}

// Scenarios name the watched deployment as {cluster} and {database}; a live run fills in the names MongoDBot watches,
// and fresh {nonce}, {code} and {ticket} values, so a right answer cannot come from an earlier run's memory.
export const EXAMPLE_TARGET = { cluster: "shopcluster", database: "shopdb", nonce: "a1b2c3", code: "CW-48213", ticket: "INC-73059" };

export async function loadScenarios(dir = SCENARIO_DIR, target = EXAMPLE_TARGET) {
  const files = (await readdir(dir)).filter((name) => name.endsWith(".json")).sort();
  const scenarios = [];
  for (const file of files) {
    const raw = Object.entries({ ...EXAMPLE_TARGET, ...target }).reduce((text, [name, value]) => text.replaceAll("{" + name + "}", value), await readFile(path.join(dir, file), "utf8"));
    const scenario = JSON.parse(raw);
    if (scenario.id + ".json" !== file) throw new Error(file + ": id must match the file name");
    const problems = validateScenario(scenario);
    if (problems.length > 0) throw new Error(file + ": " + problems.join("; "));
    scenarios.push(scenario);
  }
  return scenarios;
}
