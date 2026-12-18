import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import { ChatGoogle } from "@langchain/google";
import { buildLLM, enableContextEditing, type MongoDBotConfig } from "@mongodbot/agent";

type Env = Readonly<Record<string, string | undefined>>;
type ModelSetting = MongoDBotConfig["llm"];
type GoogleFields = ConstructorParameters<typeof ChatGoogle>[0];

/**
 * @langchain/google 0.2.20 converts a message Google did not write as it lies: a call with no text is dropped, and
 * Claude's own blocks are sent as parts Google refuses. Its standard form keeps the text and the calls.
 */
function readable(messages: BaseMessage[]): BaseMessage[] {
  return messages.map((message) =>
    AIMessage.isInstance(message) && message.tool_calls?.length && message.response_metadata?.["model_provider"] !== "google"
      ? new AIMessage({
          content: message.text === "" ? [] : [{ type: "text", text: message.text }],
          tool_calls: message.tool_calls,
          ...(message.id === undefined ? {} : { id: message.id }),
          response_metadata: { output_version: "v1" },
        })
      : message,
  );
}

class GoogleModel extends ChatGoogle {
  override _generate(messages: BaseMessage[], ...rest: [Parameters<ChatGoogle["_generate"]>[1], Parameters<ChatGoogle["_generate"]>[2]?]) {
    return super._generate(readable(messages), ...rest);
  }

  override _streamResponseChunks(messages: BaseMessage[], ...rest: [Parameters<ChatGoogle["_streamResponseChunks"]>[1], Parameters<ChatGoogle["_streamResponseChunks"]>[2]?]) {
    return super._streamResponseChunks(readable(messages), ...rest);
  }

  override _streamChatModelEvents(messages: BaseMessage[], ...rest: [Parameters<ChatGoogle["_streamChatModelEvents"]>[1], Parameters<ChatGoogle["_streamChatModelEvents"]>[2]?]) {
    return super._streamChatModelEvents(readable(messages), ...rest);
  }
}

/**
 * Claude comes from the platform's `buildLLM`. A Google model is `@langchain/google`, not the `@langchain/google-genai`
 * that `buildLLM` uses: that one sends Gemini schema keywords it refuses and, for gemini-4, a tool call without a
 * thought signature.
 */
export function buildModel(setting: ModelSetting, env: Env = process.env, apiClient?: NonNullable<Exclude<GoogleFields, string>>["apiClient"]) {
  const { provider, model, maxTokens } = setting;
  if (provider === "google") {
    const apiKey = env["GEMINI_API_KEY"]?.trim();
    // `agentengine dev up` refuses an empty listed secret, so "not set" is written `none`.
    if (!apiKey || apiKey === "none") throw new Error(`the model ${provider}/${model} needs GEMINI_API_KEY, which is not set`);
    console.log(`[mongodbot] Using Google LLM: ${model}`);
    return new GoogleModel({ model, apiKey, ...(maxTokens === undefined ? {} : { maxOutputTokens: maxTokens }), ...(apiClient ? { apiClient } : {}) });
  }
  // buildLLM reads the key from the process's environment, and `env.sample` writes a provider that is not in use as
  // `none`, because the platform refuses an empty listed secret: that word is not a key, and the client would send it
  // and fail at the provider. An empty one is left to the client, which already says the key is missing.
  if (process.env["ANTHROPIC_API_KEY"]?.trim().toLowerCase() === "none") throw new Error(`the model ${provider}/${model} needs ANTHROPIC_API_KEY, which is set to the placeholder none`);
  const llm = buildLLM({ provider, model, logPrefix: "mongodbot" });
  // buildLLM takes no output cap or context editing; ChatAnthropic reads both on each call. Streaming, because the
  // Anthropic SDK refuses a plain call at this cap before it sends it.
  Object.assign(llm, { maxTokens, streaming: true });
  enableContextEditing(llm);
  return llm;
}
