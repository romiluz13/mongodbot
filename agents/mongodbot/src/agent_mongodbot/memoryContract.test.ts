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

// The memory tools against answers recorded from a real memory server, parsed by the memory client the installed
// sdk-langgraph builds for `app.memory` (its `Memory` facade, aliased routes under /api/v1/memory). Only the
// transport and the ambient user differ from a platform run. The assertions hold on an SDK that cannot read a search
// hit and on one that can, so the weekly update does not reject the release that fixes it.

import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { registerMemoryTools, registerPreferenceTool, type MemoryToolHost, withOwnerMessage } from "@mongodbot/agent";
import { describe, expect, it, vi } from "vitest";

const recorded = JSON.parse(readFileSync(new URL("./fixtures/memory-server-answers.json", import.meta.url), "utf8")) as Record<string, unknown>;

const USER = "contract-test";

interface Facade {
  buildContext(args: Record<string, unknown>): Promise<{ formatted_context: unknown }>;
  searchSemantic(args: Record<string, unknown>): Promise<readonly { content: string }[]>;
  saveSemantic(args: Record<string, unknown>): Promise<{ acknowledged?: boolean }>;
}

async function installedMemory(fetchImpl: typeof fetch): Promise<Facade> {
  // sdk-memory is not a dependency of this package: it is reached the way the runtime reaches it, beside sdk-langgraph.
  const langgraph = realpathSync(fileURLToPath(new URL("../../node_modules/@mongodb-js/agent-engine-sdk-langgraph", import.meta.url)));
  const entry = path.join(langgraph, "..", "agent-engine-sdk-memory", "dist", "index.js");
  const { Memory } = (await import(pathToFileURL(entry).href)) as { Memory: new (options: object) => Facade };
  return new Memory({ baseUrl: "http://memory.test", fetchImpl });
}

async function tools(answers: { context: string; search?: string }) {
  const requests: { path: string; body: Record<string, unknown> }[] = [];
  const answer = (name: string) => new Response(JSON.stringify(recorded[name]), { status: 200, headers: { "Content-Type": "application/json" } });
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(url));
    requests.push({ path: pathname, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
    if (pathname === "/api/v1/memory/context") return answer(answers.context);
    if (pathname === "/api/v1/memory/search" && answers.search) return answer(answers.search);
    if (pathname === "/api/v1/memory/semantic") return answer("semanticQueued");
    return new Response("not recorded", { status: 404 });
  }) as typeof fetch;
  const memory = await installedMemory(fetchImpl);
  const run: Record<string, (args: object) => Promise<string>> = {};
  const app = {
    agentConfig: { features: { memory: true } },
    memory: {
      buildContext: (args: object) => memory.buildContext({ ...args, userId: USER }),
      searchSemantic: (args: object) => memory.searchSemantic({ ...args, userId: USER }),
      saveSemantic: (args: object) => memory.saveSemantic({ ...args, userId: USER }),
    },
    tool: (options: { name?: string } = {}) => <F>(fn: F): F => {
      run[options.name!] = fn as never;
      return fn;
    },
  };
  registerMemoryTools(app as unknown as MemoryToolHost);
  const written = { collection: () => ({ updateOne: async () => ({}), find: () => ({ toArray: async () => [] }), deleteMany: async () => ({}), findOneAndUpdate: async () => ({ next: 1 }), createIndex: async () => "userId_1_number_1" }) };
  registerPreferenceTool(app as never, { env: { MONGODB_URI: "mongodb://unused", MONGODB_DATABASE: "mongodbot" }, openDatabase: () => written, currentUser: () => USER });
  return { run, requests };
}

async function quietly<T>(work: () => Promise<T>): Promise<T> {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    return await work();
  } finally {
    warn.mockRestore();
  }
}

describe("the memory tools against a recorded memory server", () => {
  it.each([["recall_memory", 2], ["recall_episodes", 1]])("%s reads a recorded context", async (tool, builds) => {
    const { run, requests } = await tools({ context: "context" });

    const result = JSON.parse(await run[tool]!({ query: "lighthouse" })) as { found: boolean; context: string };

    expect(result.found).toBe(true);
    expect(result.context).toContain("repaint the lighthouse teal");
    expect(requests.map((request) => request.path)).toEqual(Array(builds).fill("/api/v1/memory/context"));
  });

  it("recall_episodes asks the wire for episodes alone", async () => {
    const { run, requests } = await tools({ context: "context" });

    await run["recall_episodes"]!({ query: "lighthouse" });

    expect(requests[0]!.body["enabled_sources"]).toEqual(["episodic"]);
  });

  it("recall_memory's fallback gives the recorded hit, or says it could not read the search", async () => {
    const { run, requests } = await tools({ context: "contextEmpty", search: "semantic" });

    const result = JSON.parse(await quietly(() => run["recall_memory"]!({ query: "lighthouse" }))) as { found: boolean; message?: string; context?: string };

    expect(requests.map((request) => request.path)).toEqual(["/api/v1/memory/context", "/api/v1/memory/search", "/api/v1/memory/context"]);
    if (result.found) expect(result.context).toContain("the lighthouse is painted teal");
    else expect(result.message).toBe("Memory returned no context and the fallback search could not be read. This is not proof that nothing is stored.");
  });

  it("recall_memory says nothing is stored only when the search answered with nothing", async () => {
    const { run } = await tools({ context: "contextEmpty", search: "semanticEmpty" });

    expect(JSON.parse(await run["recall_memory"]!({ query: "lighthouse" }))).toEqual({ found: false, message: "Nothing relevant is stored." });
  });

  it("recall_episodes says no earlier session matches a recorded empty context", async () => {
    const { run } = await tools({ context: "contextEmpty" });

    expect(JSON.parse(await run["recall_episodes"]!({ query: "lighthouse" }))).toEqual({ found: false, message: "No earlier session matches." });
  });

  it("remember_preference saves without sending the memory server anything", async () => {
    const { run, requests } = await tools({ context: "context" });

    expect(await withOwnerMessage("Remember: call the weekly review the heron-check.", () => run["remember_preference"]!({}))).toBe("saved: Remember: call the weekly review the heron-check.");
    expect(requests.map((request) => request.path)).toEqual([]);
  });
});
