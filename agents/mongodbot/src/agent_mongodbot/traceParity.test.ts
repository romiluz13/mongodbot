// The end-to-end trace (packages/mongodbot-trace) stands for the shipped agent
// only if it builds the same graph. Both reach the SDK's deep agent factory, so
// what each hands it is compared there.

import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterAll, describe, expect, it, vi } from "vitest";

type Named = { name: string };
type Options = { middleware: Named[]; subagents: { middleware: Named[] }[]; skills?: unknown };

const captured = vi.hoisted(() => ({
  builder: undefined as (() => unknown) | undefined,
  main: [] as unknown[],
  trace: [] as unknown[],
}));

vi.mock("@mongodb-js/agent-engine-sdk-langgraph", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@mongodb-js/agent-engine-sdk-langgraph")>();
  return {
    ...actual,
    createAgentEngineDeepAgent: (...args: Parameters<typeof actual.createAgentEngineDeepAgent>) => {
      captured.trace.push(args[2]);
      return actual.createAgentEngineDeepAgent(...args);
    },
    App: class extends actual.App {
      override entrypoint<T>(fn: T): T {
        captured.builder = fn as () => unknown;
        return fn;
      }
      override deepAgent(...args: Parameters<InstanceType<typeof actual.App>["deepAgent"]>): never {
        captured.main.push(args[1]);
        return {} as never;
      }
    },
  };
});

vi.mock("@mongodbot/agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@mongodbot/agent")>();
  return { ...actual, buildLLM: () => ({}) };
});

const traceModule = pathToFileURL(
  path.resolve(import.meta.dirname, "../../../../packages/mongodbot-trace/src/agentRun.mjs"),
).href;

const names = (chain: Named[]) => chain.map((item) => item.name);

const agentDir = path.resolve(import.meta.dirname, "../..");
vi.stubEnv("AGENTIC_AGENT_CONFIG_PATH", path.join(agentDir, "agent.yaml"));
vi.stubEnv("RUNNER_MODE", "aer");
afterAll(() => vi.unstubAllEnvs());

describe("the graph the end-to-end trace builds", () => {
  it("binds the middleware main.ts binds, for the main agent and the helper", async () => {
    await import("./main.js");
    captured.builder!();
    const { runRealAgent } = (await import(/* @vite-ignore */ traceModule)) as {
      runRealAgent: (options: unknown) => Promise<unknown>;
    };
    await runRealAgent({
      input: { payload: { kind: "chat", workId: "w1" }, message: "How is the cluster?" },
      steps: [{ final: { kind: "unavailable", workId: "unknown", summary: "none", coverageGaps: [], claims: [] } }],
    });

    expect(captured.main).toHaveLength(1);
    expect(captured.trace).toHaveLength(1);
    const main = captured.main[0] as Options;
    const trace = captured.trace[0] as Options;
    expect(names(trace.middleware)).toEqual(names(main.middleware));
    expect(trace.subagents.map((helper) => names(helper.middleware))).toEqual(
      main.subagents.map((helper) => names(helper.middleware)),
    );
    expect("skills" in trace).toBe("skills" in main);
  // The first import loads the whole agent, which takes longer than the default 5 s on a loaded machine.
  }, 30_000);
});
