export type ToolClass = "read" | "write";

export interface LiveTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: { readOnlyHint?: unknown; destructiveHint?: unknown };
}

export interface CatalogueEntry {
  name: string;
  class: ToolClass;
  description: string;
  schemaHash: string;
  arguments: string[];
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean };
  servedNatively?: string;
}

export interface Catalogue {
  source: { kind: "live" | "docs"; server: string; retrievedAt: string; verified: boolean };
  counts: { total: number; read: number; write: number };
  tools: CatalogueEntry[];
}

export const WRITE_VERBS: ReadonlySet<string>;
export function classifyTool(tool: Pick<LiveTool, "name" | "annotations">): ToolClass;
export function schemaHash(schema: unknown): string;
export const NATIVE_KNOWLEDGE_TOOLS: ReadonlyMap<string, string>;
export const REMOVED_TOOL_PATTERNS: readonly RegExp[];
export function allowedMcpTools(catalogue: Pick<Catalogue, "tools">): string[];
export function buildCatalogue(
  live: { url: string; tools: LiveTool[] },
  retrievedAt: string,
): Catalogue;
export function renderCatalogue(live: { url: string; tools: LiveTool[] }, now?: Date): string;
export function syncAllowedTools(yamlText: string, names: readonly string[]): string;
