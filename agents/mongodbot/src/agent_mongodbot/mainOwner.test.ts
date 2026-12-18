// The config's ownerName and timeZone reach what main.ts assembles: the tool descriptions and the system prompt.

import { describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  descriptions: [] as string[],
  deepAgentOptions: undefined as Record<string, unknown> | undefined,
  builder: undefined as (() => unknown) | undefined,
}));

vi.mock("@mongodb-js/agent-engine-sdk-langgraph", () => ({
  AgentEngineToolSandboxBackend: class {},
  withCallInterruptSupport: <F>(tool: F) => tool,
  App: class {
    get agentConfig() {
      return { mcp: { servers: {} }, features: { memory: true } };
    }
    tool(options: { description?: string } = {}) {
      harness.descriptions.push(options.description ?? "");
      return (fn: unknown) => fn;
    }
    entrypoint(fn: () => unknown) {
      harness.builder = fn;
      return fn;
    }
    prepareAgentInput(fn: unknown) {
      return fn;
    }
    getTools() {
      return [];
    }
    checkpointer() {
      return null;
    }
    deepAgent(_model: unknown, options: Record<string, unknown>) {
      harness.deepAgentOptions = options;
      return {};
    }
    ready() {
      return Promise.resolve();
    }
    run() {}
  },
}));

vi.mock("./config.js", () => ({
  mongodbotConfig: {
    llm: { provider: "anthropic", model: "stub", maxTokens: 1000 },
    ownerName: "Dana",
    timeZone: "Europe/Paris",
    timeZoneLabel: "Paris time",
    watchedTarget: { projectId: "", clusterName: "", databaseName: "" },
    writeGate: { scratchDatabases: [] },
    diagnostics: { logRuntimeLifecycle: false },
    inputGuard: { mode: "enforce" },
  },
}));

vi.mock("@mongodbot/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@mongodbot/agent")>()),
  buildLLM: () => ({}),
}));

describe("main.ts with an owner name and a time zone in the config", () => {
  it("names the owner in every local tool description and in the system prompt, and tells times in their zone", async () => {
    await import("./main.js");
    harness.builder!();

    const named = harness.descriptions.filter((text) => text.includes("Dana"));
    expect(named.length).toBeGreaterThanOrEqual(7);
    expect(harness.descriptions.join("\n")).not.toContain("the owner");
    const prompt = String(harness.deepAgentOptions!["systemPrompt"]);
    expect(prompt).toContain("for Dana and reports what it finds");
    expect(prompt).toContain("in the zone Europe/Paris, in the form YYYY-MM-DD HH:MM Paris time");
  }, 60_000);
});
