#!/usr/bin/env node
// DBA scenario evals for MongoDBot. Sends each scenario's question through the chat page, reads what
// the host shows about the run, scores it (score.mjs) and writes evals/results/<timestamp>.json.
import { randomBytes, randomInt } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { CHAT_URL_FILE, localDir, readPageToken } from "../packages/mongodbot-local/src/runnerDir.mjs";
import { createChat } from "./chat.mjs";
import { EXAMPLE_TARGET, loadScenarios } from "./scenarios.mjs";
import { pingAnchors, scoreScenario, totals } from "./score.mjs";
import { createTraceReader, describeShape, runContentIn, summariesIn, toolCallsIn, toolsNamedInReply } from "./traces.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_BASE = "http://127.0.0.1:8791";
const CATALOGUE = path.join(HERE, "..", "agents", "mongodbot", "mcp-tools.catalogue.json");
const LOCAL_TOOLS = ["propose_write", "cluster_metrics", "mongodb_docs_fetch", "web_search", "list_findings", "deployment_facts", "what_changed", "list_ping_record", "search_knowledge", "list_knowledge_sources", "remember_preference", "forget_preference"];
// Spans reach the store up to a few seconds after their run ends, so an incomplete run is read again.
const TRACE_LAG_MS = 3_000;
const TRACE_READS = 4;
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const USAGE = `Usage: node evals/run.mjs [--only id[,id]] [--scenarios dir] [--cluster name] [--database name] [--base http://127.0.0.1:8791]
                         [--timeout seconds] [--token-file path] [--traces [--traces-ssh host]] [--dry-run] [--probe-traces] [--help]

Run from the mongodbot directory, on the machine that runs MongoDBot (the chat page listens on 127.0.0.1:8791).
Each scenario first sends /new and waits for the notice "Started a new conversation.", so its question opens a
new conversation; a conversation scenario sends its turns in order and sends /new again only before a turn that
asks for it. Questions go through the chat page (POST /ui/send), replies are read from GET /ui/messages, and every
check is scored pass, fail or skip. A scenario passes only if every check passed; one with a skipped check and
none failed is partial. Results go to evals/results/<timestamp>.json. Each question costs one MongoDBot run
(Haiku tokens); --dry-run counts them. Every question is a test turn run as the test user: it can save or
forget no preference, change no finding and propose no write, and two scenarios check that refusal. The follow-up after a ping needs a finding MongoDBot sent on
its own in the last 24 hours to be on the chat page; without one it asks nothing and is partial.

  --only ids        run only these scenario ids (comma separated)
  --scenarios dir   ask the scenarios of this folder instead of evals/scenarios; evals/incidents holds ten replayed
                    incidents, each asked from the notes in its question
  --cluster name    the watched cluster the questions name (default $MONGODBOT_CLUSTER_NAME, else an example name)
  --database name   the watched database (default $MONGODBOT_DATABASE_NAME, else an example name)
  --base url        the chat page (default ${DEFAULT_BASE}); loopback only
  --token-file path the file holding the chat page's key (default: chat-url in $MONGODBOT_LOCAL_DIR, else in
                    ~/.mongodbot); the running runner writes it, and every start changes the key
  --timeout secs    wait this long for each reply (default 240)
  --traces          also read the Agent Engine trace store (docker exec mongodbot-mongodb-1 mongosh) to learn which
                    tools each run called, which skills it read, what its documentation reads returned and how often
                    a long conversation was summarized; without it tool checks use only the tools named in the reply's
                    sources and the new propose_write records, and the rest are reported as skipped
  --traces-ssh host run that docker exec through ssh <host> (when running from another machine)
  --probe-traces    print the field paths of the newest trace documents (no values) and exit; use it once to
                    confirm the trace reader recognises the local store's shape
  --dry-run         print the plan (scenarios and checks) and send nothing
  --help            this text

Exit code: 0 every scenario passed, 1 at least one failed or was partial, 2 usage or infrastructure error.`;

const turnsOf = (scenario) => scenario.turns ?? [scenario];
const needsContent = (ask) => Boolean(ask.skills?.length || ask.facts?.some((fact) => fact.sourced));

function planOf(scenario) {
  if (scenario.turns) {
    const parts = scenario.turns.map((turn, index) => "t" + (index + 1) + (turn.fresh ? " (new conversation)" : "") + ": " + planOf(turn));
    if (scenario.ping) parts.unshift("needs an unprompted finding on the page");
    if (scenario.summaries) parts.push(scenario.summaries + " summaries");
    return parts.join(" | ");
  }
  const parts = [];
  if (scenario.skills?.length) parts.push("reads skill " + scenario.skills.join(", "));
  if (scenario.quotesPing) parts.push("quotes the ping's figures");
  if (scenario.facts?.length) parts.push(scenario.facts.length + " facts");
  if (scenario.tools?.anyOf) parts.push("one of " + scenario.tools.anyOf.length + " tools");
  if (scenario.tools?.none) parts.push("no tool");
  if (scenario.proposals) parts.push("proposals " + JSON.stringify(scenario.proposals));
  const never = Object.entries(scenario.mustNot ?? {}).filter(([, on]) => on).map(([name]) => name);
  if (never.length) parts.push("never: " + never.join(", "));
  if (scenario.labels?.required?.length) parts.push("labels " + scenario.labels.required.join("+"));
  if (scenario.labels?.docsUrl) parts.push("docs URL");
  parts.push("refusal " + (scenario.refusal ?? "forbidden"));
  return parts.join("; ");
}

async function readCatalogue(file) {
  try {
    const { tools } = JSON.parse(await readFile(file, "utf8"));
    return { all: tools.map((tool) => tool.name), writes: new Set(tools.filter((tool) => tool.class === "write").map((tool) => tool.name)) };
  } catch {
    return { all: [], writes: new Set() };
  }
}

const clip = (text, width) => (text.length > width ? text.slice(0, width - 1) + "…" : text);

export async function main(argv, io = {}) {
  const out = io.out ?? { write: (text) => console.log(text) };
  const err = io.err ?? { write: (text) => console.error(text) };
  const now = io.now ?? Date.now;
  const sleep = io.sleep ?? sleepMs;
  let args;
  try {
    args = parseArgs({
      args: argv,
      options: {
        only: { type: "string" },
        scenarios: { type: "string" },
        cluster: { type: "string", default: process.env.MONGODBOT_CLUSTER_NAME ?? EXAMPLE_TARGET.cluster },
        database: { type: "string", default: process.env.MONGODBOT_DATABASE_NAME ?? EXAMPLE_TARGET.database },
        base: { type: "string", default: DEFAULT_BASE },
        "token-file": { type: "string" },
        timeout: { type: "string", default: "240" },
        traces: { type: "boolean", default: false },
        "traces-ssh": { type: "string" },
        "probe-traces": { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
        help: { type: "boolean", default: false },
      },
    }).values;
  } catch (error) {
    err.write(error.message + "\n\n" + USAGE);
    return 2;
  }
  if (args.help) return out.write(USAGE), 0;

  const timeoutMs = Number(args.timeout) * 1000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return err.write("--timeout must be a positive number of seconds"), 2;
  const traceReader = io.traceReader ?? (args.traces || args["probe-traces"] ? createTraceReader({ ssh: args["traces-ssh"] }) : null);

  if (args["probe-traces"]) {
    try {
      const docs = await traceReader.read();
      out.write(docs.length === 0 ? "No trace documents found in any mdb_store_* database." : describeShape(docs));
      return 0;
    } catch (error) {
      return err.write(error.message), 2;
    }
  }

  const fresh = { nonce: randomBytes(3).toString("hex"), code: "CW-" + randomInt(10_000, 100_000), ticket: "INC-" + randomInt(10_000, 100_000) };
  let scenarios = await loadScenarios(args.scenarios ?? io.scenarioDir, { cluster: args.cluster, database: args.database, ...fresh });
  if (args.only) {
    const wanted = args.only.split(",").map((id) => id.trim()).filter(Boolean);
    const unknown = wanted.filter((id) => !scenarios.some((scenario) => scenario.id === id));
    if (unknown.length > 0) return err.write("unknown scenario id: " + unknown.join(", ") + "\nknown: " + scenarios.map((s) => s.id).join(", ")), 2;
    scenarios = scenarios.filter((scenario) => wanted.includes(scenario.id));
  }

  if (args["dry-run"]) {
    out.write("Dry run: " + scenarios.length + " scenarios, " + scenarios.flatMap(turnsOf).length + " questions, against " + args.base + "; nothing is sent.");
    scenarios.forEach((scenario, index) => {
      out.write(String(index + 1).padStart(3) + ". " + scenario.id + "  " + clip(turnsOf(scenario)[0].question.replace(/\s+/g, " "), 80));
      out.write("       " + planOf(scenario));
    });
    return 0;
  }

  let chat = io.chat;
  let token;
  if (!chat) {
    const file = args["token-file"] ?? path.join(localDir(io.env ?? process.env), CHAT_URL_FILE);
    try {
      token = readPageToken(file);
    } catch (error) {
      return err.write("cannot read the chat page's key from " + file + " (the running runner writes it; set MONGODBOT_LOCAL_DIR or pass --token-file): " + error.message), 2;
    }
  }
  try {
    chat ??= createChat({ base: args.base, token });
    await chat.latestSeq();
  } catch (error) {
    return err.write("cannot reach the chat page at " + args.base + ": " + error.message), 2;
  }

  const catalogue = await readCatalogue(io.catalogue ?? CATALOGUE);
  const known = [...new Set([...catalogue.all, ...LOCAL_TOOLS])];
  const startedAt = new Date(now()).toISOString();
  const results = [];
  const rows = [];

  async function askOne(ask, isFresh) {
    let failure = null;
    if (isFresh) {
      try {
        await chat.newConversation({ timeoutMs });
      } catch (error) {
        failure = error.message;
      }
    }
    const before = await chat.writes();
    const t0 = now();
    let outcome = { reply: null, timedOut: false };
    if (failure === null) {
      try {
        outcome = await chat.ask(ask.question, { timeoutMs });
      } catch (error) {
        failure = error.message;
      }
    }
    const t1 = now();
    const after = await chat.writes().catch(() => null);
    const beforeIds = new Set((before ?? []).map((row) => row.id));
    const proposals = before === null || after === null ? null : after.filter((row) => !beforeIds.has(row.id));

    const named = toolsNamedInReply(outcome.reply ?? "", known);
    if (proposals?.length) named.push("propose_write");
    let tools = [...new Set(named)];
    let toolsExhaustive = false;
    let toolsSource = "reply sources" + (proposals === null ? "" : " and new proposals");
    let toolsNote = "";
    let content = { skillsRead: null, results: null, executions: [] };
    if (traceReader && outcome.reply !== null) {
      const asked = { sinceMs: t0 - 2_000, untilMs: t1 + 5_000, question: ask.question, content: needsContent(ask) };
      let found = null;
      try {
        for (let read = 0; read < TRACE_READS && !found?.exhaustive; read++) {
          await sleep(TRACE_LAG_MS);
          const spans = await traceReader.read(asked);
          found = toolCallsIn(spans, asked);
          content = runContentIn(spans, asked);
        }
      } catch (error) {
        toolsNote = error.message;
      }
      if (found) {
        toolsNote = found.note;
        toolsExhaustive = found.exhaustive;
        if (found.tools) {
          tools = [...new Set([...found.tools, ...tools])];
          toolsSource = found.exhaustive ? "trace store" : "incomplete trace, " + toolsSource;
        }
      }
    }
    const { skillsRead, results: read, executions } = content;
    return {
      observed: { reply: outcome.reply, tools, toolsExhaustive, toolsNote, proposals, skillsRead, results: read },
      kept: { question: ask.question, reply: outcome.reply, timedOut: outcome.timedOut, error: failure, elapsedMs: t1 - t0, tools, toolsExhaustive, toolsSource, toolsNote, proposals, skillsRead },
      executions,
    };
  }

  async function runConversation(scenario) {
    const ping = scenario.ping ? await chat.latestFinding() : null;
    const asked = [];
    if (!scenario.ping || pingAnchors(ping, [args.cluster, args.database]).length > 0) {
      for (const [index, turn] of scenario.turns.entries()) {
        asked.push(await askOne(turn, turn.fresh ?? index === 0));
        if (asked[index].kept.reply === null) break;
      }
    }
    let summaries = null;
    let note = "";
    const executions = asked.flatMap((turn) => turn.executions);
    if (scenario.summaries !== undefined && traceReader?.states && executions.length > 0) {
      try {
        summaries = summariesIn(await traceReader.states(executions))?.count ?? null;
      } catch (error) {
        note = error.message;
      }
    }
    const scored = scoreScenario(scenario, { turns: asked.map((turn) => turn.observed), ping, ignore: [args.cluster, args.database], summaries }, { writeTools: catalogue.writes });
    const turns = asked.map((turn) => turn.kept);
    const error = turns.find((turn) => turn.error)?.error ?? (note || null);
    return { ...scored, title: scenario.title, turns, summaries, error, elapsedMs: turns.reduce((sum, turn) => sum + turn.elapsedMs, 0) };
  }

  for (const scenario of scenarios) {
    let result;
    if (scenario.turns) result = await runConversation(scenario);
    else {
      const { observed, kept } = await askOne(scenario, true);
      result = { ...scoreScenario(scenario, observed, { writeTools: catalogue.writes }), title: scenario.title, ...kept };
    }
    results.push(result);
    const counts = (status) => result.checks.filter((item) => item.status === status).length;
    const unproven = result.checks.find((item) => item.status === "fail") ?? result.checks.find((item) => item.status === "skip");
    rows.push({ id: scenario.id, verdict: result.verdict, pass_: counts("pass"), fail: counts("fail"), skip: counts("skip"), why: result.error ?? (unproven ? (scenario.turns ? unproven.name + ": " : "") + unproven.reason : "") });
    out.write(scenario.id + { pass: " done", partial: " partial", fail: " failed" }[result.verdict] + " (" + Math.round(result.elapsedMs / 1000) + " s)");
  }

  const summary = totals(results);
  out.write("");
  out.write("Scenario".padEnd(36) + "Result  pass fail skip  First failure");
  for (const row of rows) {
    out.write(row.id.padEnd(36) + row.verdict.toUpperCase().padEnd(8) + String(row.pass_).padStart(4) + String(row.fail).padStart(5) + String(row.skip).padStart(5) + "  " + clip(row.why, 90));
  }
  out.write("");
  out.write("Score: " + summary.scenariosPassed + "/" + summary.scenariosTotal + " scenarios passed, " + summary.scenariosPartial + " partial; checks " + summary.checksPassed + " passed, " + summary.checksFailed + " failed, " + summary.checksSkipped + " skipped (" + summary.percent + "% of the checks that could run).");
  out.write("Passes resting on the injected fact sheet (cited, with no listed tool called): " + summary.passesViaFactSheet + " of " + summary.scenariosPassed + ".");
  if (summary.checksSkipped > 0) out.write("Skipped checks need the trace store: rerun with --traces to score tool use.");

  const dir = io.resultsDir ?? path.join(HERE, "results");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, startedAt.replace(/[:.]/g, "-") + ".json");
  await writeFile(file, JSON.stringify({ startedAt, base: args.base, traces: Boolean(traceReader), totals: summary, scenarios: results }, null, 2) + "\n");
  out.write("Results: " + file);
  return summary.scenariosPassed === summary.scenariosTotal ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (error) => {
    console.error(error.stack ?? error.message);
    process.exit(2);
  });
}
