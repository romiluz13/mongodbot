// With durable_workflow on and no jsonSafeSkills, every turn fails with
// "LangGraph application state must be a JSON object". deepagents' skills
// middleware (1.16.2, still in 1.17.1) returns skillsMetadata entries with
// `module: undefined`, and the SDK's durable state check (agent-engine-sdk-langgraph
// 0.11.15 and 0.11.16 workflow_json.js requireJsonObject) rejects undefined.
import { readdirSync } from "node:fs";
import path from "node:path";
import { JsonValueSchema } from "@mongodb-js/agent-engine-sdk";
import { jsonSafeSkillsMiddleware } from "@mongodbot/agent";
import { FilesystemBackend } from "deepagents";
import { describe, expect, it } from "vitest";

const agentDir = path.resolve(import.meta.dirname, "../..");
const skillsDir = path.join(agentDir, "skills");

async function firstUpdate() {
  const middleware = jsonSafeSkillsMiddleware({
    backend: new FilesystemBackend({ rootDir: "/", virtualMode: false }),
    sources: [skillsDir],
  });
  const beforeModel = middleware.beforeModel as (state: Record<string, unknown>, runtime: unknown) => Promise<Record<string, unknown> | undefined>;
  return beforeModel({ messages: [] }, {});
}

describe("the skills middleware's state update", () => {
  it("loads every skill folder, MongoDBot's own and the vendored ones (skillsLoading.test.ts lists them)", async () => {
    const update = await firstUpdate();
    const names = (update?.["skillsMetadata"] as { name: string }[]).map((skill) => skill.name).sort();
    expect(names).toEqual(readdirSync(skillsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort());
    expect(names).toEqual(expect.arrayContaining(["mongodb-mcp-tools", "watch-mode"]));
  });

  it("is JSON the durable workflow can store", async () => {
    const update = await firstUpdate();
    expect(JsonValueSchema.safeParse(update).success).toBe(true);
  });

  it("keeps every field that has a value", async () => {
    const update = await firstUpdate();
    for (const skill of update?.["skillsMetadata"] as Record<string, unknown>[]) {
      expect(Object.keys(skill)).toEqual(expect.arrayContaining(["name", "description", "path", "metadata", "license", "compatibility", "allowedTools"]));
      expect(Object.values(skill)).not.toContain(undefined);
    }
  });
});
