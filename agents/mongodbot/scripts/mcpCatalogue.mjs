// Classification and catalogue building for the remote MongoDB MCP server's
// tool list. A tool is read-class only when the server marks it read-only and
// not destructive AND its name carries no write verb; everything else, including
// a tool with no annotations, is write-class.

import { createHash } from "node:crypto";

export const WRITE_VERBS = new Set([
  "build",
  "create",
  "delete",
  "drop",
  "grant",
  "import",
  "insert",
  "load",
  "manage",
  "pause",
  "remove",
  "rename",
  "restore",
  "revoke",
  "teardown",
  "update",
  "upgrade",
  "write",
]);

// Read-class tools the agent serves itself, so its MCP allowlist leaves them out.
export const NATIVE_KNOWLEDGE_TOOLS = new Map([
  ["search-knowledge", "search_knowledge"],
  ["list-knowledge-sources", "list_knowledge_sources"],
]);

/** The names no skill may send the agent to. `aggregateDB` is how a vendored reference spells aggregate-db. */
export const REMOVED_TOOL_PATTERNS = [/\b(atlas-connect-cluster|atlas_connect_cluster)\b/, /\baggregateDB\b/];

const NAME_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export function classifyTool(tool) {
  const name = tool?.name;
  if (typeof name !== "string" || !NAME_PATTERN.test(name)) return "write";
  if (name.split("-").some((word) => WRITE_VERBS.has(word))) return "write";
  const annotations = tool.annotations ?? {};
  if (annotations.readOnlyHint !== true) return "write";
  if (annotations.destructiveHint === true) return "write";
  return "read";
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function schemaHash(schema) {
  return createHash("sha256").update(canonical(schema)).digest("hex");
}

export function buildCatalogue(live, retrievedAt) {
  const seen = new Set();
  const tools = live.tools
    .map((tool) => {
      if (typeof tool.name !== "string" || tool.name === "") {
        throw new Error("a listed tool has no name");
      }
      if (seen.has(tool.name)) throw new Error(`duplicate tool name ${tool.name}`);
      seen.add(tool.name);
      const annotations = {};
      for (const key of ["readOnlyHint", "destructiveHint"]) {
        if (typeof tool.annotations?.[key] === "boolean") annotations[key] = tool.annotations[key];
      }
      const entry = {
        name: tool.name,
        class: classifyTool(tool),
        description: tool.description ?? "",
        schemaHash: schemaHash(tool.inputSchema ?? {}),
        arguments: Object.keys(tool.inputSchema?.properties ?? {}).sort(),
        annotations,
      };
      const native = NATIVE_KNOWLEDGE_TOOLS.get(tool.name);
      if (native && entry.class === "read") entry.servedNatively = native;
      return entry;
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const read = tools.filter((tool) => tool.class === "read").length;
  return {
    source: { kind: "live", server: live.url, retrievedAt, verified: true },
    counts: { total: tools.length, read, write: tools.length - read },
    tools,
  };
}

export function allowedMcpTools(catalogue) {
  return catalogue.tools
    .filter((tool) => tool.class === "read" && !tool.servedNatively)
    .map((tool) => tool.name)
    .sort();
}

export function renderCatalogue(live, now = new Date()) {
  return JSON.stringify(buildCatalogue(live, now.toISOString().slice(0, 10)), null, 2);
}

export function syncAllowedTools(yamlText, names) {
  const lines = yamlText.split("\n");
  const start = lines.findIndex((line) => /^\s*allowed_tools:\s*$/.test(line));
  if (start < 0) throw new Error("manifest has no allowed_tools block");
  const keyIndent = lines[start].match(/^\s*/)[0];
  let end = start + 1;
  while (end < lines.length && /^\s*-\s/.test(lines[end])) end += 1;
  const itemIndent = lines[start + 1]?.match(/^\s*/)[0] ?? `${keyIndent}    `;
  const items = [...names].sort().map((name) => `${itemIndent}- ${name}`);
  return [...lines.slice(0, start + 1), ...items, ...lines.slice(end)].join("\n");
}
