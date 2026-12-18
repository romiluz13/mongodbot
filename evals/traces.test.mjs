import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

import { TRACE_SCRIPT, commandFor, createTraceReader, describeShape, runContentIn, stateScript, summariesIn, toolCallsIn, toolsNamedInReply, windowScript } from "./traces.mjs";

// One run captured from a local Agent Engine trace store (mdb_store_*.traces, one document per OpenTelemetry span) on
// 2026-12-04, cut to the spans and fields the reader uses, with every text a user or model wrote replaced.
const SAMPLE = JSON.parse(readFileSync(new URL("./fixtures/trace-run.json", import.meta.url), "utf8"));
const QUESTION = "In our example documents there is a list that gets one more entry for every event. Is that a schema problem?";
const STARTED = SAMPLE.find((span) => span.name === "LangGraph").start_time_ns / 1e6;
const window = { sinceMs: STARTED - 5_000, untilMs: STARTED + 120_000, question: QUESTION };
const without = (name, from = SAMPLE) => from.filter((span) => span.name !== name);
const changed = (name, change) => SAMPLE.map((span) => (span.name === name ? change(span) : span));
// The same run as another one in the same window, such as a scheduled watch run beside the question.
const another = (question, tool) => [
  ...SAMPLE.filter((span) => ["aer.execute", "LangGraph"].includes(span.name)).map((span) => ({ ...span, execution_id: "other", span_id: "o-" + span.span_id, parent_span_id: undefined, attributes: { ...span.attributes, ...(span.name === "LangGraph" ? { "input.value": JSON.stringify({ messages: [{ lc: 1, type: "constructor", kwargs: { type: "human", content: question } }] }) } : {}) } })),
  { execution_id: "other", span_id: "o-tool", name: tool, start_time_ns: STARTED * 1e6, status: { code: "OK" }, attributes: { "openinference.span.kind": "TOOL", "tool.name": tool } },
];

test("toolCallsIn reads every tool of a stored run: those that ran, and those the model asked for that never ran", () => {
  const { tools, exhaustive, note } = toolCallsIn(SAMPLE, window);
  assert.deepEqual(tools.sort(), ["deployment_facts", "mongodb__aggregate", "mongodb__collection_schema", "mongodb__count", "mongodb__find", "mongodb__list_collections", "mongodb__remote_atlas_connect", "search_knowledge"]);
  assert.equal(SAMPLE.some((span) => span.name === "mongodb__aggregate"), false, "the sample holds a call that was refused before it ran");
  assert.equal(exhaustive, true, note);
});

test("a stored run that asked for no tool proves that none beyond the injected facts was called", () => {
  const quiet = SAMPLE.filter((span) => span.attributes["openinference.span.kind"] !== "TOOL" || span.attributes["tool.name"] === "deployment_facts").map((span) =>
    span.name === "ChatAnthropic" ? { ...span, attributes: { ...span.attributes, "output.value": JSON.stringify({ generations: [[{ message: { kwargs: { tool_calls: [] } } }]] }) } } : span
  );
  const parents = new Set(quiet.map((span) => span.span_id));
  const result = toolCallsIn(quiet.filter((span) => !span.parent_span_id || parents.has(span.parent_span_id)), window);
  assert.deepEqual(result.tools, ["deployment_facts"]);
  assert.equal(result.exhaustive, true, result.note);
});

test("another run in the same window adds no tool to the question's run", () => {
  const result = toolCallsIn([...SAMPLE, ...another("Findings changed since the last watch run.", "drop-index")], window);
  assert.equal(result.tools.includes("drop-index"), false);
  assert.equal(result.exhaustive, true, result.note);
});

test("a second run of the same question in the window counts too", () => {
  const result = toolCallsIn([...SAMPLE, ...another(QUESTION, "mongodb__drop_index")], window);
  assert.ok(result.tools.includes("mongodb__drop_index"));
  assert.equal(result.exhaustive, false, "that second run holds no model call span");
});

test("the question's run is unknown, not empty, when the store holds none inside the window", () => {
  for (const [docs, win] of [
    [[], window],
    [SAMPLE, { ...window, question: "Something nobody asked." }],
    [SAMPLE, { ...window, sinceMs: STARTED + 60_000, untilMs: STARTED + 90_000 }],
  ]) {
    const result = toolCallsIn(docs, win);
    assert.equal(result.tools, null);
    assert.equal(result.exhaustive, false);
    assert.match(result.note, /no run/);
  }
});

for (const [name, docs, why] of [
  ["a run still being written", without("aer.execute").map((span) => ({ ...span, parent_span_id: undefined })), /aer\.execute/],
  ["a run that ended in an error", changed("LangGraph", (span) => ({ ...span, status: { code: "ERROR" } })), /ERROR/],
  ["a model call whose span is gone", SAMPLE.filter((span) => span !== SAMPLE.findLast((item) => item.name === "ChatAnthropic")), /model call/],
  ["a model call whose output cannot be read", changed("ChatAnthropic", (span) => ({ ...span, attributes: { ...span.attributes, "output.value": "{\"generations\":" } })), /output/],
  ["a parent span that is gone", without("tools"), /parent/],
  ["a store that records no model calls", without("tool.invoke_llm.stream", without("model_request", without("ChatAnthropic"))).map((span) => ({ ...span, parent_span_id: undefined })), /model call/],
]) {
  test("the list is partial, and says why, for " + name, () => {
    const result = toolCallsIn(docs, window);
    assert.equal(result.exhaustive, false);
    assert.match(result.note, why);
    assert.ok(result.tools.includes("mongodb__find"), "what it does show still counts");
  });
}

test("the window script returns the spans of runs that started inside it, without prompts or tool results", () => {
  const stored = [...SAMPLE, ...another("An older question.", "find").map((span) => ({ ...span, execution_id: "old", start_time_ns: (STARTED - 3_600_000) * 1e6 }))].map((span) => ({
    ...span,
    resource: { "service.name": "x" },
    attributes: { ...span.attributes, "output.value": span.attributes["output.value"] ?? "a tool result", "input.value": span.attributes["input.value"] ?? "a prompt" },
  }));
  const traces = {
    distinct: (field, filter) => [...new Set(stored.filter((span) => span.name === filter.name && span.start_time_ns >= filter.start_time_ns.$gte && span.start_time_ns <= filter.start_time_ns.$lte).map((span) => span[field]))],
    find: (filter) => ({ forEach: (each) => stored.filter((span) => filter.execution_id.$in.includes(span.execution_id)).forEach(each) }),
  };
  const printed = [];
  const db = { adminCommand: () => ({ databases: [{ name: "mdb_store_1" }, { name: "other" }] }), getSiblingDB: (name) => (assert.equal(name, "mdb_store_1"), { getCollection: () => traces }) };
  const script = windowScript(window);
  assert.equal(script.includes("\n"), false);
  assert.equal(script.includes(QUESTION), false, "the question never reaches the shell");
  vm.runInNewContext(script, { db, print: (line) => printed.push(line), EJSON: { stringify: (value) => JSON.stringify(value) } });
  const read = JSON.parse(printed[0]);
  assert.equal(read.length, SAMPLE.length);
  assert.doesNotMatch(printed[0], /a tool result|a prompt|service\.name/);
  assert.deepEqual(toolCallsIn(read, window), toolCallsIn(SAMPLE, window));
});

test("the reader sends the window's script when given a window, and the probe script otherwise", async () => {
  const sent = [];
  const reader = createTraceReader({ run: async (cmd, args, input) => (sent.push(input), { code: 0, stdout: "[]", stderr: "" }) });
  await reader.read(window);
  await reader.read();
  assert.deepEqual(sent, [windowScript(window), TRACE_SCRIPT]);
});

test("describeShape prints field paths and types, never values", () => {
  const shape = describeShape([{ _id: "s1", secret: "hunter2", runs: [{ steps: [{ kind: "tool_call", name: "find" }] }] }]);
  assert.match(shape, /runs\[\]\.steps\[\]\.kind: string/);
  assert.doesNotMatch(shape, /hunter2|tool_call/);
});

test("toolsNamedInReply knows a catalogue tool by the name the runtime gives it, with underscores", () => {
  const reply = "x\n\nClaims:\n1. [MEASURED] a (from mongodb__atlas_list_db_users, list_findings)";
  assert.deepEqual(toolsNamedInReply(reply, ["atlas-list-db-users", "list_findings", "atlas-list-orgs"]), ["atlas-list-db-users", "list_findings"]);
});

test("toolsNamedInReply finds known tool names in a claim's source and nothing else", () => {
  const reply = "x\n\nClaims:\n1. [MEASURED] a (from mongodb__count)\n2. [INFERRED] mentions find in prose (no evidence ids cited)";
  assert.deepEqual(toolsNamedInReply(reply, ["count", "find", "aggregate"]), ["count"]);
});

test("the mongosh command runs in the container, locally or through ssh, with the script on stdin", () => {
  assert.deepEqual(commandFor({}), { cmd: "docker", args: ["exec", "-i", "mongodbot-mongodb-1", "mongosh", "--quiet"] });
  assert.deepEqual(commandFor({ ssh: "myhost" }), { cmd: "ssh", args: ["myhost", "docker exec -i mongodbot-mongodb-1 mongosh --quiet"] });
  assert.match(TRACE_SCRIPT, /mdb_store_/);
  assert.match(TRACE_SCRIPT, /traces/);
});

test("the reader parses the script's EJSON output and reports a failed command", async () => {
  const good = createTraceReader({ run: async () => ({ code: 0, stdout: JSON.stringify([SAMPLE[0]]), stderr: "" }) });
  assert.equal((await good.read()).length, 1);
  const bad = createTraceReader({ run: async () => ({ code: 1, stdout: "", stderr: "no such container" }) });
  await assert.rejects(bad.read(), /no such container/);
  const junk = createTraceReader({ run: async () => ({ code: 0, stdout: "warning\n", stderr: "" }) });
  await assert.rejects(junk.read(), /not JSON/);
});

test("sends the trace script as one line, because mongosh reads piped stdin as REPL lines and runs a chained call's first line alone", () => {
  assert.equal(TRACE_SCRIPT.trim().includes("\n"), false);
});

test("reads the JSON that mongosh prints after its REPL prompt on the same line", async () => {
  const reader = createTraceReader({ run: async () => ({ code: 0, stdout: "AtlasLocalDev mongodb [direct: primary] test> \nAtlasLocalDev mongodb [direct: primary] test> [{\"name\":\"aer.execute\"}]\nPrompt test> ", stderr: "" }) });
  assert.deepEqual(await reader.read(), [{ name: "aer.execute" }]);
});

// The TOOL spans of read_file, search_knowledge and mongodb_docs_fetch as the local store held them on 2026-12-04: the
// call's arguments as input.value (JSON, or the bare URL for the docs fetch) and the ToolMessage the tool returned as
// output.value. Paths are the ones seen live; every text is made up.
const toolSpan = (id, name, input, kwargs) => ({
  execution_id: "sample-execution", span_id: id, parent_span_id: "span003", name, start_time_ns: STARTED * 1e6, status: { code: "OK" },
  attributes: { "openinference.span.kind": "TOOL", "tool.name": name, "input.value": typeof input === "string" ? input : JSON.stringify(input), "output.value": JSON.stringify({ output: { lc: 1, type: "constructor", id: ["langchain_core", "messages", "ToolMessage"], kwargs: { name, tool_call_id: "toolu_" + id, ...kwargs } } }) },
});
const SKILL_READ = toolSpan("r1", "read_file", { file_path: "/app/skills/mongodb-schema-design/SKILL.md", limit: 100, offset: 0 }, { status: "success", content: [{ type: "text", text: "@@ lines 1-100 @@\ndocuments hit the hard 16MB limit" }] });
const SEARCH = toolSpan("r2", "search_knowledge", { query: "unbounded arrays" }, { content: "Avoid unbounded arrays: documents might exceed the BSON document size limit." });
const FETCH = toolSpan("r3", "mongodb_docs_fetch", "https://www.mongodb.com/docs/manual/reference/limits.md", { content: "The maximum BSON document size is 16 mebibytes." });
const withSpans = (...extra) => [...SAMPLE, ...extra];

test("a skill counts as read only when its SKILL.md was returned by read_file, whatever the reply says", () => {
  assert.deepEqual(runContentIn(withSpans(SKILL_READ, SEARCH), window).skillsRead, ["mongodb-schema-design"]);
  assert.deepEqual(runContentIn(SAMPLE, window).skillsRead, []);
  const missed = toolSpan("r4", "read_file", { file_path: "/app/skills/mongodb-connection/SKILL.md" }, { status: "error", content: "Error: ENOENT: no such file or directory" });
  const reference = toolSpan("r5", "read_file", { file_path: "/app/skills/mongodb-query-optimizer/references/core-indexing-principles.md" }, { status: "success", content: "ESR" });
  const lookalike = toolSpan("r6", "read_file", { file_path: "/large_tool_results/skills-note.txt" }, { status: "success", content: "/skills/watch-mode/SKILL.md" });
  assert.deepEqual(runContentIn(withSpans(missed, reference, lookalike), window).skillsRead, []);
});

test("the run's results are the texts its documentation and file reads returned, each with its tool", () => {
  const { results, exhaustive } = runContentIn(withSpans(SKILL_READ, SEARCH, FETCH), window);
  assert.deepEqual(results.map((r) => r.tool), ["read_file", "search_knowledge", "mongodb_docs_fetch"]);
  assert.match(results[0].text, /16MB/);
  assert.doesNotMatch(results[1].text, /16/);
  assert.match(results[2].text, /16 mebibytes/);
  assert.equal(exhaustive, true);
});

test("another run's skill read is not this run's, and an unknown run reads as unknown, not as no skill", () => {
  const other = { ...SKILL_READ, execution_id: "other" };
  assert.deepEqual(runContentIn(withSpans(other), window).skillsRead, []);
  const none = runContentIn(withSpans(SKILL_READ), { ...window, question: "Something nobody asked." });
  assert.deepEqual([none.skillsRead, none.results, none.exhaustive], [null, null, false]);
});

test("the window script returns tool arguments and results only when a scenario asks for them", () => {
  const plain = windowScript({ sinceMs: 1000, untilMs: 2000 });
  const asking = windowScript({ sinceMs: 1000, untilMs: 2000, content: true });
  const spans = [SKILL_READ, SEARCH, toolSpan("r7", "mongodb__find", { filter: {} }, { content: "a document of the watched database" })];
  const run = (script) => {
    let printed;
    const traces = { distinct: () => ["sample-execution"], find: () => ({ forEach: (f) => spans.forEach(f) }) };
    vm.runInNewContext(script, { db: { adminCommand: () => ({ databases: [{ name: "mdb_store_x" }] }), getSiblingDB: () => ({ getCollection: () => traces }) }, EJSON: { stringify: JSON.stringify }, print: (text) => (printed = text) });
    return JSON.parse(printed);
  };
  assert.deepEqual(run(plain).map((s) => [s.attributes["input.value"], s.attributes["output.value"]]), [[undefined, undefined], [undefined, undefined], [undefined, undefined]]);
  const got = run(asking);
  assert.ok(got[0].attributes["input.value"] && got[0].attributes["output.value"] && got[1].attributes["output.value"]);
  assert.deepEqual([got[2].attributes["input.value"], got[2].attributes["output.value"]], [undefined, undefined], "no read of the watched database leaves the store");
});

const stored = (execution_id, session_id, summarization) => ({ execution_id, session_id, summarization });
const event = (cutoffIndex, filePath = "/conversation_history/session_x.md") => ({ cutoffIndex, filePath });

test("a conversation's summaries are the distinct cut points its stored runs end with, in the last run's session", () => {
  const states = [stored("a", "s1", null), stored("b", "s1", event(23)), stored("c", "s1", event(23)), stored("d", "s1", event(41))];
  assert.deepEqual(summariesIn(states), { count: 2, unsaved: 0 });
  assert.deepEqual(summariesIn([...states, stored("e", "s2", null)]), { count: 0, unsaved: 0 }, "a new session starts again");
  assert.deepEqual(summariesIn([stored("a", "s1", event(23)), stored("b", "s1", event(41, null))]), { count: 2, unsaved: 1 });
  assert.equal(summariesIn([]), null);
});

test("the state script returns the completed runs asked for, from the workflow events, read only", () => {
  const completed = { execution_id: "a", session_id: "s1", payload: { state: { properties: { _summarizationEvent: { cutoffIndex: 23, filePath: null, summaryMessage: { content: "private" } } }, messages: [{ role: "tool", name: "grep", content: "No matches found for pattern 'x'", tool_call_id: "t1", is_error: true, extra: "dropped" }] } } };
  const run = (script) => {
    let printed;
    let asked;
    const events = { find: (filter) => ((asked = filter), { forEach: (f) => f(completed) }) };
    vm.runInNewContext(script, { db: { adminCommand: () => ({ databases: [{ name: "mdb_store_x" }] }), getSiblingDB: () => ({ getCollection: (name) => (assert.equal(name, "workflow_events"), events) }) }, EJSON: { stringify: JSON.stringify }, print: (text) => (printed = text) });
    return { asked: JSON.parse(JSON.stringify(asked)), out: JSON.parse(printed) };
  };
  const plain = run(stateScript(["a", "b"]));
  assert.deepEqual(plain.asked, { event_type: "execution.completed", execution_id: { $in: ["a", "b"] } });
  assert.deepEqual(plain.out, [{ execution_id: "a", session_id: "s1", summarization: { cutoffIndex: 23, filePath: null } }]);
  assert.deepEqual(run(stateScript(["a"], { messages: true })).out[0].messages, [{ role: "tool", name: "grep", content: "No matches found for pattern 'x'", tool_call_id: "t1", is_error: true }]);
  assert.doesNotMatch(stateScript(["a"]), /insert|update|delete|drop/i);
});
