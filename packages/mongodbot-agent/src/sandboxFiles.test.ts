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

// Which folders the model's read_file and grep reach, at the backend seam both go through.

import type { BackendProtocolV2 } from "deepagents";
import { describe, expect, it } from "vitest";

import { assembleDeepAgent } from "./deepAgentAssembly.js";
import { buildMongoDBotAgentOptions } from "./index.js";
import { resolveOwner, type Owner } from "./owner.js";
import { sandboxFiles } from "./sandboxFiles.js";

const FILES: Record<string, string> = {
  "/app/skills/watch-mode/SKILL.md": "MARK in a skill",
  "/app/reference/mongodb-diagnose/SKILL.md": "MARK in the reference",
  "/large_tool_results/call-1": "MARK in a saved result",
  "/conversation_history/thread.md": "MARK in the history",
  "/proc/self/environ": "ANTHROPIC_API_KEY=MARK",
  "/app/agent.yaml": "MARK outside",
};

// A backend that would answer anything it is asked, and records every path that reached it.
function openBackend() {
  const asked: string[] = [];
  const under = (directory: string) => Object.keys(FILES).filter((file) => file.startsWith(directory.endsWith("/") ? directory : `${directory}/`));
  const backend = {
    async read(filePath: string) {
      asked.push(filePath);
      return { content: FILES[filePath] ?? "MARK anything" };
    },
    async grep(pattern: string, searched = "/") {
      asked.push(searched);
      const files = FILES[searched] === undefined ? under(searched === "/" ? "" : searched) : [searched];
      return { matches: files.filter((file) => FILES[file]!.includes(pattern)).map((file) => ({ path: file, line: 1, text: FILES[file]! })) };
    },
    async ls(directory: string) {
      asked.push(directory);
      return { files: under(directory).map((file) => ({ path: file, is_dir: false })) };
    },
    async downloadFiles(paths: string[]) {
      asked.push(...paths);
      return paths.map((file) => ({ path: file, content: FILES[file] === undefined ? null : new TextEncoder().encode(FILES[file]), error: null }));
    },
  };
  return { backend, asked };
}

const OUTSIDE = [
  "/proc/self/environ",
  "/app/agent.yaml",
  "/app/skills/../agent.yaml",
  "/large_tool_results/../proc/self/environ",
  "/app/skills-other/x",
  "/tmp/large_tool_results/x",
  "conversation_history/../../proc/self/environ",
];

function files() {
  const { backend, asked } = openBackend();
  const wrapped = sandboxFiles(backend, ["/app/skills/", "/app/reference"]) as unknown as BackendProtocolV2;
  return { wrapped, asked };
}

describe("the file tools reach only the skills, the reference, the saved results and the history", () => {
  it.each(OUTSIDE)("refuses to read or search %s, without asking the sandbox", async (filePath) => {
    const { wrapped, asked } = files();
    expect((await wrapped.read(filePath, 0, 100)).error).toMatch(/may not be read/);
    expect((await wrapped.grep("MARK", filePath)).error).toMatch(/may not be read/);
    expect(asked).toEqual([]);
  });

  it.each(Object.keys(FILES).slice(0, 4).concat("conversation_history/thread.md"))("reads %s", async (filePath) => {
    const { wrapped } = files();
    expect((await wrapped.read(filePath, 0, 100)).error).toBeUndefined();
  });

  it.each([undefined, ".", "/"])("searches only the allowed folders for a grep of %j", async (searched) => {
    const { wrapped, asked } = files();
    const found = await wrapped.grep("MARK", searched);
    expect(found.matches?.map((match) => match.path).sort()).toEqual(["/app/reference/mongodb-diagnose/SKILL.md", "/app/skills/watch-mode/SKILL.md", "/conversation_history/thread.md", "/large_tool_results/call-1"]);
    expect(asked.filter((filePath) => !/^\/(app\/(skills|reference)|large_tool_results|conversation_history)\//.test(filePath))).toEqual([]);
  });

  // The platform's sandbox answers a search with the real path inside the session's folder.
  it("names a match by the path read_file accepts, not by where the sandbox keeps it", async () => {
    const { backend } = openBackend();
    const real = "/work/.sessions/ab12/conversation_history/thread.md";
    backend.grep = async (_pattern: string, searched = "/") => ({ matches: searched.startsWith("/conversation_history") ? [{ path: real, line: 1, text: "MARK" }] : [] });
    const wrapped = sandboxFiles(backend, []) as unknown as BackendProtocolV2;
    for (const searched of [undefined, "/conversation_history/"]) {
      expect((await wrapped.grep("MARK", searched)).matches?.map((match) => match.path)).toContain("/conversation_history/thread.md");
      expect((await wrapped.grep("MARK", searched)).matches?.map((match) => match.path)).not.toContain(real);
    }
  });

  it("refuses a glob that climbs out of the folder searched", async () => {
    const { wrapped, asked } = files();
    expect((await wrapped.grep("MARK", "/large_tool_results/", "../../proc/*")).error).toMatch(/may not be read/);
    expect(asked).toEqual([]);
  });
});

describe("the assembled agent", () => {
  const promptWith = (owner?: Owner) => {
    const options = buildMongoDBotAgentOptions({ config: { llm: { provider: "anthropic", model: "test-model" }, watchedTarget: { projectId: "64a1f3c2e8b94d0012c7a5e1", clusterName: "watched-cluster", databaseName: "shop" }, inputGuard: { mode: "enforce" }, diagnostics: { logRuntimeLifecycle: false } }, tools: [] });
    const watchMode = "---\nname: watch-mode\n---\nCPU was 91% at 14:10 UTC, first seen at 14:02 UTC. Read a bare UTC stamp as UTC.";
    return JSON.stringify(assembleDeepAgent(options, { backend: openBackend().backend as never, skillSources: () => ["/app/skills"], watchMode, onStep: async () => {}, ...(owner === undefined ? {} : { owner }) }));
  };

  it("writes the clocks of the skill's example in the owner's zone, and only those", () => {
    expect(promptWith(resolveOwner({ timeZone: "Europe/Paris", timeZoneLabel: "Paris time" }))).toContain("CPU was 91% at 14:10 Paris time, first seen at 14:02 Paris time. Read a bare UTC stamp as UTC.");
    expect(promptWith()).toContain("CPU was 91% at 14:10 UTC, first seen at 14:02 UTC. Read a bare UTC stamp as UTC.");
  });

  it("allows its own skill folders and the reference folder beside them", async () => {
    const { backend } = openBackend();
    const options = buildMongoDBotAgentOptions({ config: { llm: { provider: "anthropic", model: "test-model" }, watchedTarget: { projectId: "64a1f3c2e8b94d0012c7a5e1", clusterName: "watched-cluster", databaseName: "shop" }, inputGuard: { mode: "enforce" }, diagnostics: { logRuntimeLifecycle: false } }, tools: [] });
    const assembled = assembleDeepAgent(options, { backend: backend as never, skillSources: () => ["/app/skills"], watchMode: "watch", onStep: async () => {} });
    const wrapped = assembled.backend as unknown as BackendProtocolV2;
    expect((await wrapped.read("/app/reference/mongodb-diagnose/SKILL.md", 0, 100)).error).toBeUndefined();
    expect((await wrapped.read("/app/skills/watch-mode/SKILL.md", 0, 100)).error).toBeUndefined();
    expect((await wrapped.read("/app/agent.yaml", 0, 100)).error).toMatch(/may not be read/);
  });
});
