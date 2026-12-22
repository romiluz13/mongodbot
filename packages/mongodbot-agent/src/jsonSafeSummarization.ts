import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { type AIMessage, type BaseMessage, HumanMessage } from "@langchain/core/messages";
import { Command } from "@langchain/langgraph";
import { createSummarizationMiddleware } from "deepagents";
import { createMiddleware } from "langchain";
import { z } from "zod";

import { mayAskBackup } from "./backupModel.js";
import { failedRunAnswer } from "./resultValidator.js";

type Options = Parameters<typeof createSummarizationMiddleware>[0];
type WrapModelCall = (request: { state: Record<string, unknown> }, handler: unknown) => Promise<AIMessage | Command>;
type Event = { cutoffIndex: number; summaryMessage: unknown; filePath: string | null };

// deepagents 1.17.3 keeps `_summarizationEvent.summaryMessage`
// as a HumanMessage instance (SummarizationEventSchema, z.instanceof(HumanMessage))
// and returns it in a Command. The durable workflow stores graph state as JSON
// and rejects it (agent-engine-sdk-langgraph 0.11.18, workflow_state.js
// channelValuesToStateSnapshot -> workflow_json.js requireJsonObject), so every
// turn after the first summary failed. `type: "human"` keeps the stored form a
// valid message-like for deepagents' fork paths, which put it back into messages.
const jsonSummaryMessage = z.object({
  type: z.literal("human"),
  content: z.union([z.string(), z.array(z.record(z.string(), z.unknown()))]),
  additional_kwargs: z.record(z.string(), z.unknown()),
  response_metadata: z.record(z.string(), z.unknown()),
  id: z.string().optional(),
  name: z.string().optional(),
});

const stateSchema = z.object({
  _summarizationSessionId: z.string().optional(),
  _summarizationEvent: z
    .object({
      cutoffIndex: z.number(),
      summaryMessage: jsonSummaryMessage,
      filePath: z.string().nullable(),
      historyWritten: z.boolean().optional(),
    })
    .optional(),
});

function toJson(message: unknown): unknown {
  if (!HumanMessage.isInstance(message)) return message;
  const { content, additional_kwargs, response_metadata, id, name } = message;
  return JSON.parse(
    JSON.stringify({ type: "human", content, additional_kwargs, response_metadata, id, name }),
  );
}

function revive(message: unknown): unknown {
  if (HumanMessage.isInstance(message) || message === null || typeof message !== "object") return message;
  const { content, additional_kwargs, response_metadata, id, name } = message as Record<string, never>;
  return new HumanMessage({ content, additional_kwargs, response_metadata, id, name });
}

// A summary is itself in every later call: past about 11,000 tokens it and the kept messages set off the next summary at once.
const SUMMARY_LIMIT = 16_000;
const CUT_NOTE = "\n[The middle of this summary was too long and is left out here.]\n";

/** Cut in the middle, on line ends: a summary begins with the question and ends with the steps still open. */
function shortened(message: unknown): unknown {
  if (!HumanMessage.isInstance(message) || typeof message.content !== "string" || message.content.length <= SUMMARY_LIMIT) return message;
  const { content, additional_kwargs, response_metadata, id, name } = message;
  const half = (SUMMARY_LIMIT - CUT_NOTE.length) / 2;
  const head = content.slice(0, half);
  const tail = content.slice(-half);
  const kept = head.slice(0, head.lastIndexOf("\n") + 1 || half) + CUT_NOTE + tail.slice(tail.indexOf("\n") + 1);
  return new HumanMessage({ content: kept, additional_kwargs, response_metadata, id, name });
}

function withSummary(event: Event, convert: (message: unknown) => unknown): Event {
  return { ...event, summaryMessage: convert(event.summaryMessage) };
}

/**
 * deepagents' SummarizationMiddleware with its state stored as JSON the durable
 * workflow can keep. Same name, so passing it replaces the default one; it
 * revives the HumanMessage before deepagents reads state and converts the
 * summary back to JSON on the way out, so the effective messages (summary plus
 * the messages after the cutoff) are unchanged.
 */
/** `backup` writes the summary when the run's model fails: that call is made here, past any model fallback. */
export function jsonSafeSummarizationMiddleware(options: Options, backup?: BaseChatModel) {
  const inner = createSummarizationMiddleware(options);
  const wrapModelCall = inner.wrapModelCall as WrapModelCall | undefined;
  if (typeof wrapModelCall !== "function") return inner;
  return createMiddleware({
    name: inner.name,
    stateSchema,
    async wrapModelCall(request, handler) {
      const state = request.state as Record<string, unknown>;
      const event = state["_summarizationEvent"] as Event | undefined;
      const revived = event ? { ...state, _summarizationEvent: withSummary(event, revive) } : state;
      let result: Awaited<ReturnType<WrapModelCall>>;
      try {
        // An error out of `handler` is the agent's own call, which the backup middleware inside it has already had.
        let fromAgentCall: unknown;
        const call: typeof handler = async (made) => {
          try {
            return await handler(made);
          } catch (error) {
            fromAgentCall = error;
            throw error;
          }
        };
        const run = (model: object) => Promise.resolve(wrapModelCall.call(inner, { ...request, ...model, state: revived }, call));
        result = await run({}).catch((error: unknown) => {
          const { signal } = (request as { runtime?: { signal?: AbortSignal } }).runtime ?? {};
          if (backup === undefined || error === fromAgentCall || !mayAskBackup(error, signal)) throw error;
          return run({ model: backup });
        });
      } catch (error) {
        // Summarizing calls the model outside the result shaper, so a failure here must end the run the same way.
        const { state: turn, runtime } = request as { state: { messages?: BaseMessage[] }; runtime?: { signal?: AbortSignal } };
        return failedRunAnswer(error, turn.messages ?? [], runtime?.signal);
      }
      const update = result instanceof Command ? (result.update as Record<string, unknown> | undefined) : undefined;
      const written = update?.["_summarizationEvent"] as Event | undefined;
      if (!(result instanceof Command) || !written) return result;
      return new Command({
        graph: result.graph,
        resume: result.resume,
        goto: result.goto,
        update: { ...update, _summarizationEvent: withSummary(written, (message) => toJson(shortened(message))) },
      });
    },
  }) as unknown as typeof inner;
}
