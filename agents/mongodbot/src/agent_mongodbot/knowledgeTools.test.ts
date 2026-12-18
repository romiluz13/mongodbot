// Both knowledge tools run through the server stub this agent gives them: mcp-core 3.2.0 and later read
// server.metrics when a tool is built, which the stub of atlas-agents-core does not hold. A local server stands in
// for knowledge.mongodb.com.

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { LIST_KNOWLEDGE_SOURCES_TOOL_NAME, SEARCH_KNOWLEDGE_TOOL_NAME } from "@mongodb-js/atlas-agents-core";
import { ListKnowledgeSourcesTool, SearchKnowledgeTool } from "@mongodb-js/mcp-tools-assistant";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createKnowledgeTools, knowledgeToolServer, registerKnowledgeTools } from "./knowledgeTools.js";

const requests: { method: string; url: string; body: string }[] = [];
let failing = false;
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    requests.push({ method: request.method ?? "", url: request.url ?? "", body });
    if (failing) {
      response.writeHead(503, "Service Unavailable").end();
      return;
    }
    const answer = request.url?.endsWith("content/search")
      ? { results: [{ url: "https://www.mongodb.com/docs/x", title: "Indexes", text: "an index entry" }] }
      : { dataSources: [{ id: "mongodb-manual", versions: [{ label: "8.0", isCurrent: true }] }] };
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
  });
});
let baseUrl = "";

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

/** `value` as the library sees it, noting every property the library asks for that it does not hold. */
function watched<T>(value: T, at: string, missing: string[]): T {
  if ((typeof value !== "object" || value === null) && typeof value !== "function") return value;
  return new Proxy(value as object, {
    get(target, key) {
      if (typeof key !== "string") return Reflect.get(target, key);
      if (!(key in target)) missing.push(`${at}.${key}`);
      return watched(Reflect.get(target, key), `${at}.${key}`, missing);
    },
    apply: (target, self, args) => watched(Reflect.apply(target as (...all: unknown[]) => unknown, self, args), `${at}()`, missing),
  }) as T;
}

const toolNamed = (name: string) => createKnowledgeTools({ assistantBaseUrl: baseUrl }).find((tool) => tool.name === name)!;

describe("the knowledge tools", () => {
  it("searches the knowledge base and returns the results as untrusted data", async () => {
    const answer = await toolNamed(SEARCH_KNOWLEDGE_TOOL_NAME).invoke({ query: "what is an index" });

    expect(answer).toContain("Found 1 results in the MongoDB Assistant knowledge base.");
    expect(answer).toContain("an index entry");
    expect(answer).toContain("<untrusted-user-data-");
    expect(requests.at(-1)).toMatchObject({ method: "POST", url: "/api/v1/content/search" });
    expect(JSON.parse(requests.at(-1)!.body)).toEqual({ query: "what is an index", limit: 5 });
  });

  it("lists the knowledge sources with the current version", async () => {
    const answer = await toolNamed(LIST_KNOWLEDGE_SOURCES_TOOL_NAME).invoke({});

    expect(answer).toContain("Found 1 data sources");
    expect(answer).toContain("currentVersion: \"8.0\"");
    expect(requests.at(-1)).toMatchObject({ method: "GET", url: "/api/v1/content/sources" });
  });

  it("fails with the server's status when the knowledge base refuses", async () => {
    failing = true;
    try {
      await expect(toolNamed(SEARCH_KNOWLEDGE_TOOL_NAME).invoke({ query: "q" })).rejects.toThrow("Failed to search knowledge base: Service Unavailable");
    } finally {
      failing = false;
    }
  });

  // The agent calls execute, so only the library's own invoke reaches the metrics read after a call.
  it("holds every part of server.metrics that mcp-core reads when it builds and invokes the tools", async () => {
    const missing: string[] = [];
    for (const [Tool, args] of [[SearchKnowledgeTool, { query: "q", limit: 5 }], [ListKnowledgeSourcesTool, {}]] as const) {
      const stub = knowledgeToolServer({ assistantBaseUrl: baseUrl });
      // Besides the metrics, invoke reads these from a full server; the agent's own path needs none of them.
      const server = {
        ...stub,
        config: { ...stub.config, confirmationRequiredTools: [], previewFeatures: [] },
        logger: { ...stub.logger, error() {} },
        telemetry: { isTelemetryEnabled: () => false },
        keychain: { redact: (text: string) => text },
        metrics: watched(stub.metrics, "metrics", missing),
      };
      const tool = new Tool({ server: server as never });
      const result = await (tool as unknown as { invoke(input: unknown, context: unknown): Promise<{ isError?: boolean }> }).invoke(args, { request: {} });

      expect(result.isError, `${tool.name}: ${JSON.stringify(result)}`).toBeFalsy();
    }
    expect(missing).toEqual([]);
  });

  it("registers both under the names and the one network host the policy knows", () => {
    const registered: { name: string; isLocal?: boolean; network?: string[] }[] = [];
    registerKnowledgeTools({ tool: (options: (typeof registered)[number]) => (registered.push(options), (run: unknown) => run) } as never);

    expect(registered.map(({ name, isLocal, network }) => ({ name, isLocal, network }))).toEqual(
      [SEARCH_KNOWLEDGE_TOOL_NAME, LIST_KNOWLEDGE_SOURCES_TOOL_NAME].map((name) => ({ name, isLocal: false, network: ["knowledge.mongodb.com"] })),
    );
  });
});
