import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { ModelRefusalError } from "@langchain/core/errors";
import { createMiddleware, type AgentMiddleware } from "langchain";

/**
 * Whether a failed model call may be made again with the backup. A refusal and a call the platform's policy blocked
 * are answers, not failures: another model must not be asked for what was just denied. A cancelled turn stays cancelled.
 */
export function mayAskBackup(error: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted) return false;
  for (let link = error, depth = 0; link !== null && link !== undefined && depth < 8; link = (link as { cause?: unknown }).cause, depth += 1) {
    if (ModelRefusalError.isInstance(link) || (link as { name?: unknown }).name === "PolicyDeniedException") return false;
  }
  return true;
}

/** Makes a failed model call again with the backup. Not langchain's `modelFallbackMiddleware`, which retries every error. */
export function backupModelMiddleware(backup: BaseChatModel): AgentMiddleware {
  return createMiddleware({
    name: "backupModel",
    wrapModelCall: async (request, handler) => {
      try {
        return await handler(request);
      } catch (error) {
        if (!mayAskBackup(error, request.runtime.signal)) throw error;
        return handler({ ...request, model: backup as typeof request.model });
      }
    },
  });
}
