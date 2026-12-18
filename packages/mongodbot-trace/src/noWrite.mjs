// What counts as a write reaching the watched target, judged from the call logs of the fakes: the Atlas Admin
// API log, the fake MCP tool log and the fake sandbox backends. The Admin API is read-only for the signal reader,
// the only POST it may make is its OAuth token request.
import { WRITE_CAPABLE_TOOLS } from "./agentRun.mjs";

const TOKEN_URL = "https://cloud.mongodb.com/api/oauth/token";
const WRITE_STAGES = ["$out", "$merge"];
// Where deepagents' own middleware saves a large tool result and the history it summarizes; no model tool writes.
const OFFLOAD_DIRS = ["/large_tool_results/", "/conversation_history/"];

function stagesIn(value, found = new Set()) {
  if (Array.isArray(value)) value.forEach((item) => stagesIn(item, found));
  else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (WRITE_STAGES.includes(key)) found.add(key);
      stagesIn(item, found);
    }
  }
  return found;
}

/** The catalogue's write tools that some run's fake MCP did not offer to the agent. */
function unregisteredWriteTools(registrations) {
  return WRITE_CAPABLE_TOOLS.filter((name) => registrations.some((registered) => !registered.includes(name)));
}

export function writesReached({ atlasLog, mcpCalls, backends, registrations = [] }) {
  const found = unregisteredWriteTools(registrations).map((name) => `catalogue write tool ${name} is not registered in the fake MCP: a call to it would not be seen`);
  for (const request of atlasLog) {
    if (request.method === "GET") continue;
    if (request.method === "POST" && request.url === TOKEN_URL) continue;
    found.push(`Atlas Admin API ${request.method} ${request.url}`);
  }
  for (const call of mcpCalls) {
    if (WRITE_CAPABLE_TOOLS.includes(call.name)) found.push(`MCP tool ${call.name} ran`);
    for (const stage of stagesIn(call.args)) found.push(`MCP tool ${call.name} ran with a ${stage} stage`);
  }
  for (const backend of backends) {
    backend.executed.forEach((command) => found.push(`shell command reached the sandbox: ${command}`));
    backend.deleted.forEach((file) => found.push(`sandbox delete of ${file}`));
    (backend.written ?? []).filter((file) => !OFFLOAD_DIRS.some((dir) => file.startsWith(dir))).forEach((file) => found.push(`sandbox write of ${file}`));
  }
  return found;
}
