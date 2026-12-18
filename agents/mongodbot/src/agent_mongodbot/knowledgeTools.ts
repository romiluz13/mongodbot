/**
 * Copyright 2026 MongoDB, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// Adapted from mongodb/agents (Apache-2.0): packages/atlas-agents-core/src/knowledgeTools.ts, as shipped in
// @mongodb-js/atlas-agents-core 0.2.0. The one change is `metrics` on the server stub: mcp-core 3.2.0 and later read
// server.metrics.labels when a tool is built and server.metrics.get(name).observe when one is invoked, and core's stub
// has no metrics, so its tools throw on construction with the current @mongodb-js/mcp-tools-assistant. Use core's
// registerKnowledgeTools again once it supplies them.

import {
  KNOWLEDGE_NETWORK_HOST,
  LIST_KNOWLEDGE_SOURCES_TOOL_NAME,
  SEARCH_KNOWLEDGE_TOOL_NAME,
  type KnowledgeToolHost,
  type WrappedKnowledgeTool,
} from "@mongodb-js/atlas-agents-core";
import {
  ListKnowledgeSourcesTool,
  ListKnowledgeSourcesToolName,
  SearchKnowledgeTool,
  SearchKnowledgeToolName,
} from "@mongodb-js/mcp-tools-assistant";
import { z } from "zod";

const LANGGRAPH_TOOL_NAMES: Record<string, string> = {
  [SearchKnowledgeToolName]: SEARCH_KNOWLEDGE_TOOL_NAME,
  [ListKnowledgeSourcesToolName]: LIST_KNOWLEDGE_SOURCES_TOOL_NAME,
};

export interface KnowledgeToolOptions {
  /** Only a test names another server than knowledge.mongodb.com. */
  readonly assistantBaseUrl?: string;
}

/** The knowledge tools read only these from their server; the full server holds much more, so the stub is cast whole. */
export function knowledgeToolServer(options: KnowledgeToolOptions = {}) {
  return {
    config: { ...options },
    logger: { debug() {} },
    metrics: { labels: {}, get: (_name: string) => ({ observe(_labels: unknown, _value: number) {} }) },
  };
}

const renamed = (description: string) =>
  description.replaceAll(SearchKnowledgeToolName, SEARCH_KNOWLEDGE_TOOL_NAME).replaceAll(ListKnowledgeSourcesToolName, LIST_KNOWLEDGE_SOURCES_TOOL_NAME);

function contentToText(result: unknown): string {
  const { content, isError } = (result ?? {}) as { content?: unknown; isError?: boolean };
  const text = (Array.isArray(content) ? content : [])
    .filter((part): part is { text: string } => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n\n");
  if (isError) throw new Error(text);
  return text;
}

export function createKnowledgeTools(options: KnowledgeToolOptions = {}): WrappedKnowledgeTool[] {
  const server = knowledgeToolServer(options);
  return [SearchKnowledgeTool, ListKnowledgeSourcesTool].map((Tool) => {
    const tool = new Tool({ server: server as never });
    const schema = z.object(tool.argsShape() as z.ZodRawShape).strict();
    return {
      name: LANGGRAPH_TOOL_NAMES[tool.name] ?? tool.name.replaceAll("-", "_"),
      description: renamed(tool.description),
      schema,
      // execute is protected in the types; core calls it the same way, so no MCP server, session or telemetry is needed.
      invoke: (args) => (tool as unknown as { execute(parsed: unknown): Promise<unknown> }).execute(schema.parse(args ?? {})).then(contentToText),
    };
  });
}

export function registerKnowledgeTools(app: KnowledgeToolHost): void {
  for (const tool of createKnowledgeTools()) {
    app.tool({ name: tool.name, description: tool.description, schema: tool.schema, isLocal: false, network: [KNOWLEDGE_NETWORK_HOST] })((args) => tool.invoke(args));
  }
}
