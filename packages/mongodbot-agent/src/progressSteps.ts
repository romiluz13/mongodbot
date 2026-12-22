/**
 * Says what a run is doing before a read that can take long, as a `step` chunk
 * the owner's page shows (deploy/invoke-agent.md, chunk types). The sender is
 * the platform's `emitStep`, which main.ts passes in: it never fails a tool.
 * Innermost on the tool call, so a call the guards refuse says nothing.
 */

import { SEARCH_KNOWLEDGE_TOOL_NAME } from "@mongodb-js/atlas-agents-core";
import { createMiddleware, type AgentMiddleware } from "langchain";

import { MONGODB_DOCS_FETCH_TOOL, WEB_SEARCH_TOOL } from "./docsAndWeb.js";
import { skillAt } from "./expertOpening.js";
import { CLUSTER_METRICS_TOOL, LOCAL_SERVER_TOOL } from "./localTools.js";
import { MCP_TOOL_PREFIX } from "./operationRegistry.js";

const STEP_LIMIT = 120;

const STEPS: Readonly<Record<string, string>> = {
  [SEARCH_KNOWLEDGE_TOOL_NAME]: "Searching the MongoDB knowledge base",
  [MONGODB_DOCS_FETCH_TOOL]: "Reading a MongoDB documentation page",
  [WEB_SEARCH_TOOL]: "Searching the web",
  task: "A helper is observing",
  [LOCAL_SERVER_TOOL]: "Asking the local MongoDB server",
  [CLUSTER_METRICS_TOOL]: "Reading the cluster's metrics",
};

function stepFor(tool: string, args: Record<string, unknown>): string | undefined {
  if (Object.hasOwn(STEPS, tool)) return STEPS[tool];
  const skill = tool === "read_file" ? skillAt(args["file_path"]) : undefined;
  if (skill !== undefined) return `Reading MongoDB's ${skill} skill`;
  if (!tool.startsWith(MCP_TOOL_PREFIX)) return undefined;
  const name = tool.slice(MCP_TOOL_PREFIX.length);
  if (name.startsWith("atlas_")) return `Reading Atlas: ${name}`;
  const target = [args["database"], args["collection"]].filter((part) => typeof part === "string" && part !== "").join(".");
  const step = target === "" ? `Running ${name}` : `Reading ${target}: ${name}`;
  return step.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").slice(0, STEP_LIMIT);
}

export function progressStepsMiddleware(send: (message: string) => Promise<void>): AgentMiddleware {
  return createMiddleware({
    name: "progressSteps",
    wrapToolCall: async (request, handler) => {
      const step = stepFor(request.toolCall.name, request.toolCall.args ?? {});
      if (step !== undefined) await send(step);
      return handler(request);
    },
  });
}
