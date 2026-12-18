// Compares both MongoDB MCP servers' tool lists with what MongoDBot does about each tool, and fails on a tool nothing
// accounts for. Hosted: the live list pinned in agents/mongodbot/mcp-tools.catalogue.json, or `--hosted <file>` of the
// same shape. Local: the list of the installed mongodb-mcp-server. Needs the built packages; starts and reaches nothing.
//   node scripts/tool-accounting.mjs
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { EXCLUDED_MCP_TOOLS, READ_ONLY_MCP_TOOLS, WRITE_MCP_TOOLS } from "../packages/mongodbot-agent/dist/index.js";
import { GATED_WRITE_TOOLS } from "../packages/mongodbot-local/src/gatedScope.mjs";
import { LOCAL_DISABLED_TOOLS, LOCAL_NEVER_RUN, LOCAL_READ_TOOLS, LOCAL_WRITE_TOOLS } from "../packages/mongodbot-local/src/localScope.mjs";
import { installedTools } from "../packages/mongodbot-local/src/localServer.mjs";

const CATALOGUE = path.join(import.meta.dirname, "../agents/mongodbot/mcp-tools.catalogue.json");
const WRITES = ["gated write", "never run"];

export const hostedCatalogue = (file = CATALOGUE) => JSON.parse(readFileSync(file, "utf8")).tools;
export const localTools = installedTools;

// A gated write marked "never run" is one MongoDBot proposes but we have never run against a real account.
export const registry = {
  hosted(name) {
    const own = name.replaceAll("-", "_");
    const marks = [];
    if (READ_ONLY_MCP_TOOLS.has("mongodb__" + own) || READ_ONLY_MCP_TOOLS.has(own)) marks.push("read");
    if (Object.hasOwn(WRITE_MCP_TOOLS, name)) marks.push(GATED_WRITE_TOOLS.has(name) ? "never run" : "gated write");
    else if (EXCLUDED_MCP_TOOLS.has("mongodb__" + own)) marks.push("disabled");
    return marks;
  },
  local(name) {
    const marks = [];
    if (LOCAL_READ_TOOLS.includes(name)) marks.push("read");
    if (LOCAL_WRITE_TOOLS.has(name)) marks.push(LOCAL_NEVER_RUN.has(name) ? "never run" : "gated write");
    if (LOCAL_DISABLED_TOOLS.includes(name)) marks.push("disabled");
    return marks;
  },
  localNames: [...LOCAL_READ_TOOLS, ...LOCAL_WRITE_TOOLS, ...LOCAL_DISABLED_TOOLS],
};

export function account({ hosted, local }, known) {
  const problems = [];
  const rows = new Map();
  const mark = (server, name, marks) => {
    const row = rows.get(name) ?? { tool: name, hosted: "-", local: "-" };
    rows.set(name, row);
    row[server] = marks.join(" and ") || "UNACCOUNTED";
    if (marks.length === 0) problems.push(server + " " + name + ": not accounted for");
    if (marks.length > 1) problems.push(server + " " + name + ": marked " + marks.join(" and "));
  };
  for (const tool of hosted) {
    const marks = known.hosted(tool.name);
    mark("hosted", tool.name, marks);
    const calls = marks[0] === "read" ? "read" : WRITES.includes(marks[0]) ? "write" : tool.class;
    if (marks.length === 1 && calls !== tool.class) problems.push("hosted " + tool.name + ": the live list calls it " + tool.class + ", the registry " + marks[0]);
  }
  for (const name of local) mark("local", name, known.local(name));
  for (const name of known.localNames) if (!local.includes(name)) problems.push("local " + name + ": listed here but not in the installed server");
  return { rows: [...rows.values()].sort((a, b) => a.tool.localeCompare(b.tool)), problems };
}

async function main() {
  const { values } = parseArgs({ options: { hosted: { type: "string" } } });
  const { rows, problems } = account({ hosted: hostedCatalogue(values.hosted), local: await localTools() }, registry);
  console.log("| tool | hosted | local |\n|---|---|---|");
  for (const row of rows) console.log("| " + row.tool + " | " + row.hosted + " | " + row.local + " |");
  for (const problem of problems) console.error(problem);
  process.exitCode = problems.length > 0 ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
