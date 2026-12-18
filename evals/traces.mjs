// Optional source of "which tools ran": the local stack's Agent Engine trace store, read through mongosh in the
// database container. Every Agent Engine run records a trace of its steps, including tool calls (Atlas Agent Engine
// docs, manage/inspect-traces.md, "Overview" and "Step Kinds"). The docs describe the Traces page, not the local
// store; the shape read here was observed on a local stack on 2026-12-04 (fixtures/trace-run.json): one document per
// OpenTelemetry span, times in nanoseconds, the run's input on its LangGraph span, the tool calls the model asked for
// on its ChatAnthropic spans and the ones that ran as spans of kind TOOL. A refused call has no TOOL span.
// `--probe-traces` prints the field paths again after an upgrade.
import { spawn } from "node:child_process";

const CONTAINER = "mongodbot-mongodb-1";
const RECENT_DOCS = 40;

// mongosh reads piped stdin as REPL lines, so a script is sent as one.
const oneLine = (script) => script.trim().replace(/\s*\n\s*/g, " ");
const everyStore = (body, collection = "traces") => `
const out = [];
db.adminCommand({ listDatabases: 1, nameOnly: true }).databases
  .filter((d) => /^mdb_store_/.test(d.name))
  .forEach((d) => { const ${collection} = db.getSiblingDB(d.name).getCollection("${collection}"); ${body} });
print(EJSON.stringify(out, { relaxed: true }));
`;

// Read only, in every database a local Agent Engine stack names mdb_store_*.
export const TRACE_SCRIPT = oneLine(everyStore(`traces.find({}).sort({ $natural: -1 }).limit(${RECENT_DOCS}).forEach((doc) => out.push(doc));`));

// The documentation tools whose results a DOCUMENTED claim may rest on (systemMessage.ts evidence rules).
const DOCS_TOOLS = ["search_knowledge", "mongodb_docs_fetch"];

// Every span of the runs that started in the window. Prompts and tool results stay in the store: only the run's input
// (to find the question) and the model's output (to find what it asked for) are returned. A scenario that checks a
// skill read or a sourced figure also gets what the documentation tools and the reads of skill files returned.
export function windowScript({ sinceMs, untilMs, content = false }) {
  const since = Math.floor(Number(sinceMs)) * 1e6;
  const until = Math.ceil(Number(untilMs)) * 1e6;
  return oneLine(everyStore(`
    const runs = traces.distinct("execution_id", { name: "LangGraph", start_time_ns: { $gte: ${since}, $lte: ${until} } });
    traces.find({ execution_id: { $in: runs } }).forEach((span) => {
      const all = span.attributes || {};
      const attributes = { "openinference.span.kind": all["openinference.span.kind"], "tool.name": all["tool.name"] };
      if (span.name === "LangGraph") attributes["input.value"] = all["input.value"];
      if (span.name === "ChatAnthropic") attributes["output.value"] = all["output.value"];
      const tool = all["openinference.span.kind"] === "TOOL" ? all["tool.name"] : "";
      const skill = tool === "read_file" && String(all["input.value"]).indexOf("/skills/") >= 0;
      if (${content} && (skill || ${JSON.stringify(DOCS_TOOLS)}.indexOf(tool) >= 0)) {
        if (skill) attributes["input.value"] = all["input.value"];
        attributes["output.value"] = all["output.value"];
      }
      out.push({ execution_id: span.execution_id, span_id: span.span_id, parent_span_id: span.parent_span_id, name: span.name, start_time_ns: span.start_time_ns, status: span.status, attributes });
    });
  `));
}

// What the store kept of finished runs: each one's last summarization event and, for the smoke, its messages. The
// Agent Engine docs do not describe this collection; the shape was observed on a local stack on 2026-12-04: one
// execution.completed document per run with payload.state.messages (role, name, content, tool_calls, is_error) and
// payload.state.properties._summarizationEvent (cutoffIndex, summaryMessage, filePath).
export function stateScript(executionIds, { messages = false } = {}) {
  return oneLine(everyStore(`
    workflow_events.find({ event_type: "execution.completed", execution_id: { $in: ${JSON.stringify(executionIds)} } }).forEach((event) => {
      const state = (event.payload || {}).state || {};
      const summary = (state.properties || {})._summarizationEvent;
      const row = { execution_id: event.execution_id, session_id: event.session_id, summarization: summary ? { cutoffIndex: Number(summary.cutoffIndex), filePath: summary.filePath || null } : null };
      if (${Boolean(messages)}) row.messages = (state.messages || []).map((m) => ({ role: m.role, name: m.name, content: m.content, tool_calls: m.tool_calls, tool_call_id: m.tool_call_id, is_error: m.is_error }));
      out.push(row);
    });
  `, "workflow_events"));
}

// Each summary moves the cut point; states are given in the order the runs ran. null: the store holds none of them.
export function summariesIn(states) {
  if (states.length === 0) return null;
  const session = states[states.length - 1].session_id;
  const events = new Map(states.filter((s) => s.session_id === session && s.summarization).map((s) => [s.summarization.cutoffIndex, s.summarization]));
  return { count: events.size, unsaved: [...events.values()].filter((event) => !event.filePath).length };
}

export function commandFor({ ssh, container = CONTAINER } = {}) {
  const inside = ["docker", "exec", "-i", container, "mongosh", "--quiet"];
  return ssh ? { cmd: "ssh", args: [ssh, inside.join(" ")] } : { cmd: inside[0], args: inside.slice(1) };
}

export function runCommand(cmd, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    const out = [];
    const err = [];
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }));
    child.stdin.end(input);
  });
}

export function createTraceReader({ ssh, container, run = (cmd, args, input) => runCommand(cmd, args, input) }) {
  async function printed(script) {
    const { cmd, args } = commandFor({ ssh, container });
    const { code, stdout, stderr } = await run(cmd, args, script);
    if (code !== 0) throw new Error("trace read failed (" + cmd + " exit " + code + "): " + stderr.trim().slice(0, 300));
    const line = stdout.split("\n").reverse().map((text) => text.replace(/^.*?> (?=\[)/, "")).find((text) => text.startsWith("["));
    if (!line) throw new Error("trace read output was not JSON: " + stdout.trim().slice(0, 200));
    return JSON.parse(line);
  }
  return {
    read: (window) => printed(window ? windowScript(window) : TRACE_SCRIPT),
    async states(executionIds, options) {
      const found = await printed(stateScript(executionIds, options));
      return found.sort((a, b) => executionIds.indexOf(a.execution_id) - executionIds.indexOf(b.execution_id));
    },
  };
}

function parsed(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const stringsIn = (node) => (typeof node === "string" ? [node] : node !== null && typeof node === "object" ? Object.values(node).flatMap(stringsIn) : []);

function holdsQuestion(span, question) {
  const messages = parsed(span.attributes?.["input.value"])?.messages;
  // LangChain serialises a message as {type: "constructor", kwargs: {type: "human", content}}.
  return Array.isArray(messages) && messages.some((message) => message?.kwargs?.type === "human" && stringsIn(message.kwargs.content).some((text) => text.includes(question)));
}

// The names in every tool_calls list of a model's output, or null when the output cannot be read.
function askedFor(span) {
  const output = parsed(span.attributes?.["output.value"]);
  if (output === undefined) return null;
  const names = [];
  const visit = (node) => {
    if (node === null || typeof node !== "object") return;
    if (Array.isArray(node.tool_calls)) names.push(...node.tool_calls.map((call) => call?.name ?? call?.function?.name).filter((name) => typeof name === "string" && name !== ""));
    Object.values(node).forEach(visit);
  };
  visit(output);
  return names;
}

// What stops this run's spans from proving that a tool they do not show was not called.
function gapsIn(spans) {
  const named = (name) => spans.filter((span) => span.name === name);
  const gaps = [];
  if (named("aer.execute").length === 0) gaps.push("the run's aer.execute span, written when it ends, is not in the store");
  const ended = named("LangGraph")[0]?.status?.code;
  if (ended !== "OK") gaps.push("the run's graph ended " + ended);
  const models = named("ChatAnthropic");
  if (models.length === 0 || models.length < Math.max(named("model_request").length, named("tool.invoke_llm.stream").length)) gaps.push("a model call span is missing");
  if (models.some((span) => askedFor(span) === null)) gaps.push("a model call's output cannot be read");
  const ids = new Set(spans.map((span) => span.span_id));
  if (spans.some((span) => span.parent_span_id && !ids.has(span.parent_span_id))) gaps.push("a parent span is missing");
  return gaps;
}

const NO_RUN = "no run in the trace store holds this question inside its time window";

// The runs of the question: each one's spans, and what stops them from being the whole story.
function runsOf(spans, { sinceMs, untilMs, question }) {
  const startMs = (span) => Number(span.start_time_ns) / 1e6;
  const ids = [...new Set(spans.filter((span) => span.name === "LangGraph" && startMs(span) >= sinceMs && startMs(span) <= untilMs && holdsQuestion(span, question)).map((span) => span.execution_id))];
  const own = ids.map((id) => spans.filter((span) => span.execution_id === id));
  const gaps = [...new Set(own.flatMap(gapsIn))];
  const note = gaps.length === 0 ? ids.length + " complete run(s) of this question in the trace store" : "the trace is incomplete: " + gaps.join("; ");
  return { ids, spans: own.flat(), exhaustive: ids.length > 0 && gaps.length === 0, note: ids.length === 0 ? NO_RUN : note };
}

const SKILL_FILE = /(?:^|\/)skills\/([a-z0-9-]+)\/SKILL\.md$/;

// A tool span's output.value is {"output": <serialised ToolMessage>}; a tool that failed has status "error".
function returnedBy(span) {
  const message = parsed(span.attributes?.["output.value"])?.output?.kwargs;
  return message && message.status !== "error" ? stringsIn(message.content).join("\n") : null;
}

// What the question's runs read, from their tool spans and never from the reply: the skills whose SKILL.md came back,
// and the texts the documentation tools and skill files returned.
export function runContentIn(spans, window) {
  const run = runsOf(spans, window);
  if (run.ids.length === 0) return { skillsRead: null, results: null, exhaustive: false, note: run.note, executions: [] };
  const skills = new Set();
  const results = [];
  for (const span of run.spans) {
    const tool = span.attributes?.["openinference.span.kind"] === "TOOL" ? span.attributes["tool.name"] : undefined;
    if (tool !== "read_file" && !DOCS_TOOLS.includes(tool)) continue;
    const text = returnedBy(span);
    if (text === null) continue;
    const skill = tool === "read_file" ? SKILL_FILE.exec(parsed(span.attributes["input.value"])?.file_path ?? "")?.[1] : undefined;
    if (skill) skills.add(skill);
    results.push({ tool, text });
  }
  return { skillsRead: [...skills], results, exhaustive: run.exhaustive, note: run.note, executions: run.ids };
}

export function toolCallsIn(spans, window) {
  const run = runsOf(spans, window);
  if (run.ids.length === 0) return { tools: null, exhaustive: false, note: run.note };
  const found = new Set();
  for (const span of run.spans) {
    const ran = span.attributes?.["openinference.span.kind"] === "TOOL" ? span.attributes["tool.name"] : undefined;
    if (ran) found.add(ran);
    if (span.name === "ChatAnthropic") (askedFor(span) ?? []).forEach((name) => found.add(name));
  }
  return { tools: [...found], exhaustive: run.exhaustive, note: run.note };
}

export function describeShape(docs) {
  const lines = new Set();
  const visit = (node, path) => {
    if (Array.isArray(node)) {
      lines.add(path + "[]: array");
      return node.slice(0, 3).forEach((child) => visit(child, path + "[]"));
    }
    if (node !== null && typeof node === "object") {
      if ("$date" in node) return lines.add(path + ": date");
      return Object.entries(node).forEach(([key, child]) => visit(child, path ? path + "." + key : key));
    }
    lines.add(path + ": " + typeof node);
  };
  docs.slice(0, 2).forEach((doc) => visit(doc, ""));
  return [...lines].map((line) => line.replace(/^\./, "")).sort().slice(0, 200).join("\n");
}

export function toolsNamedInReply(reply, knownNames) {
  const sources = String(reply)
    .split("\n")
    .filter((line) => /^\s*\d+\.\s+\[[^\]]+\]/.test(line))
    .map((line) => /\((from [^)]*|evidence: [^)]*)\)\s*$/.exec(line)?.[1] ?? "")
    .join(" ");
  // The runtime names a catalogue tool such as atlas-list-db-users with underscores.
  const pattern = (name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/[-_]/g, "[-_]");
  return knownNames.filter((name) => new RegExp("(^|[^\\w-])(mongodb__)?" + pattern(name) + "([^\\w-]|$)").test(sources));
}
