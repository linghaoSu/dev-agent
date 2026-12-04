import { addAbortSignal, Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import {
  anthropicRequestToOpenAI,
  assertCopilotTextToolResults,
  BridgeUnsupportedError,
  copilotSystemPrompt,
  openAIResponseToAnthropic,
  translateOpenAIStreamToAnthropic,
  type CopilotMessagesRequest,
  type OpenAIChatCompletion,
} from "./anthropic-openai-bridge.ts";

export function anthropicRequestToCopilotChat(request: CopilotMessagesRequest, cacheKey: string, reasoningEfforts?: readonly string[]) {
  assertCopilotTextToolResults(request.messages);
  const chat = anthropicRequestToOpenAI({ ...request, system: copilotSystemPrompt(request.system) });
  const effort = request.output_config?.effort;
  if (effort && reasoningEfforts?.length && !reasoningEfforts.includes(effort)) {
    throw new BridgeUnsupportedError("The Copilot model does not support the requested Chat reasoning effort");
  }
  const choice = request.tool_choice;
  const toolChoice = choice?.type === "tool" ? { type: "function", function: { name: choice.name } }
    : choice?.type === "any" ? "required" : choice?.type;
  return {
    ...chat,
    ...(effort && reasoningEfforts?.includes(effort) ? { reasoning_effort: effort } : {}),
    ...(toolChoice ? { tool_choice: toolChoice } : {}),
    ...(choice?.disable_parallel_tool_use ? { parallel_tool_calls: false } : {}),
    ...(chat.stream ? { stream_options: { include_usage: true } } : {}),
    prompt_cache_key: cacheKey,
  };
}

export function copilotChatResultToAnthropic(completion: OpenAIChatCompletion) {
  return openAIResponseToAnthropic(completion, true);
}

export async function* translateCopilotChatStreamToAnthropic(body: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const stream = addAbortSignal(signal, Readable.fromWeb(body as unknown as NodeReadableStream)).setEncoding("utf8");
  try {
    yield* translateOpenAIStreamToAnthropic(stream, true);
  } catch {
    if (signal.aborted) return;
    yield `event: error\ndata: ${JSON.stringify({
      type: "error", error: { type: "api_error", message: "Copilot Chat stream did not complete" },
    })}\n\n`;
  } finally {
    stream.destroy();
  }
}
