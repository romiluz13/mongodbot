import { createSkillsMiddleware, type SkillsMiddlewareOptions } from "deepagents";

type StateUpdate = Record<string, unknown> | undefined | void;
type BeforeModel = (...args: unknown[]) => StateUpdate | Promise<StateUpdate>;

// deepagents' skills middleware (1.17.3) returns skillsMetadata
// entries with `module: undefined` for skills that are not code modules. The
// durable workflow stores graph state as JSON and rejects undefined
// (agent-engine-sdk-langgraph 0.11.18, workflow_json.js
// requireJsonObject), so every durable turn failed. Dropping the undefined keys
// keeps the same meaning: deepagents reads `skill.module !== undefined`.
function withoutUndefined(entry: unknown): unknown {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return entry;
  return Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined));
}

/**
 * deepagents' SkillsMiddleware, built here instead of through `skills:` so its
 * state update is JSON the durable workflow can store.
 */
export function jsonSafeSkillsMiddleware(options: SkillsMiddlewareOptions) {
  const inner = createSkillsMiddleware(options);
  const beforeModel = inner.beforeModel as BeforeModel | undefined;
  if (typeof beforeModel !== "function") return inner;
  return {
    ...inner,
    async beforeModel(...args: unknown[]) {
      const update = await beforeModel.apply(inner, args);
      if (!update || !Array.isArray(update["skillsMetadata"])) return update;
      return { ...update, skillsMetadata: update["skillsMetadata"].map(withoutUndefined) };
    },
  } as typeof inner;
}
