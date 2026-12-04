import {
  anthropicRequestToOpenAI,
  anthropicTokenUsage,
  assertCopilotTextToolResults,
  BridgeUnsupportedError,
  copilotSystemPrompt,
  type CopilotMessagesRequest,
  type AnthropicMessagesResponse,
} from "./anthropic-openai-bridge.ts";

export function anthropicRequestToResponses(
  request: CopilotMessagesRequest,
  cacheKey: string,
  reasoningEfforts?: readonly string[],
) {
  // A Responses input is an ordered sequence of text turns, calls and results.
  const messages = request.messages.flatMap((message) => typeof message.content === "string"
    ? [message]
    : message.content.map((block) => ({ role: message.role, content: [block] })));
  assertCopilotTextToolResults(messages);
  const chat = anthropicRequestToOpenAI({ ...request, messages, system: copilotSystemPrompt(request.system) });
  const system = chat.messages[0]?.role === "system" ? chat.messages.shift()?.content : undefined;
  const input = chat.messages.flatMap((message): Record<string, unknown>[] => {
    if (message.role === "tool") {
      return [{ type: "function_call_output", call_id: message.tool_call_id, output: message.content }];
    }
    return [
      ...(message.content !== null ? [{ role: message.role, content: message.content }] : []),
      ...(message.tool_calls ?? []).map((tool) => ({
        type: "function_call", call_id: tool.id, name: tool.function.name, arguments: tool.function.arguments,
      })),
    ];
  });
  const effort = request.output_config?.effort;
  if (effort !== undefined && reasoningEfforts?.length && !reasoningEfforts.includes(effort)) {
    throw new BridgeUnsupportedError("The Copilot model does not support the requested Responses reasoning effort");
  }
  const choice = request.tool_choice;
  const toolChoice = choice?.type === "tool" ? { type: "function", name: choice.name }
    : choice?.type === "any" ? "required" : choice?.type;
  return {
    model: chat.model,
    input,
    ...(system ? { instructions: system } : {}),
    max_output_tokens: chat.max_tokens,
    stream: chat.stream,
    ...(chat.temperature !== undefined ? { temperature: chat.temperature } : {}),
    ...(chat.tools ? { tools: chat.tools.map(({ type, function: tool }) => ({ type, ...tool, strict: false })) } : {}),
    ...(toolChoice ? { tool_choice: toolChoice } : {}),
    ...(choice?.disable_parallel_tool_use ? { parallel_tool_calls: false } : {}),
    ...(effort && reasoningEfforts?.includes(effort) ? { reasoning: { effort } } : {}),
    prompt_cache_key: cacheKey,
    store: false,
  };
}

interface ResponsesResult {
  id: string;
  model: string;
  status: string;
  incomplete_details?: { reason: string } | null;
  output: Array<{
    type: string;
    status?: string;
    call_id?: string;
    name?: string;
    arguments?: string;
    content?: Array<{ type: string; text?: string; refusal?: string }>;
  }>;
  usage?: { input_tokens: number; output_tokens: number; input_tokens_details?: { cached_tokens?: number } } | null;
}

function usageOf(usage: ResponsesResult["usage"]) {
  return anthropicTokenUsage(usage?.input_tokens, usage?.output_tokens, usage?.input_tokens_details?.cached_tokens);
}

export function responsesResultToAnthropic(
  response: ResponsesResult,
): AnthropicMessagesResponse {
  const incompleteReason = response.status === "incomplete" ? response.incomplete_details?.reason : undefined;
  const contentFiltered = incompleteReason === "content_filter";
  if (response.status !== "completed" && incompleteReason !== "max_output_tokens" && !contentFiltered) {
    throw new BridgeUnsupportedError("Copilot Responses did not complete the request");
  }
  const refused = contentFiltered || response.output.some((item) =>
    item.type === "message" && item.content?.some((part) => part.type === "refusal" && typeof part.refusal === "string")
  );
  const content = response.output.flatMap((item): AnthropicMessagesResponse["content"] => {
    if (item.type === "reasoning") return [];
    if (item.type === "message") {
      return (item.content ?? []).map((part) => {
        if (part.type === "refusal" && typeof part.refusal === "string") {
          return { type: "text", text: part.refusal };
        }
        if (part.type !== "output_text" || typeof part.text !== "string") {
          throw new BridgeUnsupportedError("Copilot Responses returned an unsupported message block");
        }
        return { type: "text", text: part.text };
      });
    }
    if (item.type === "function_call" && (refused || (incompleteReason === "max_output_tokens" && item.status !== "completed"))) return [];
    if (item.type === "function_call" && item.call_id && item.name && typeof item.arguments === "string") {
      return [{ type: "tool_use", id: item.call_id, name: item.name, input: JSON.parse(item.arguments) }];
    }
    throw new BridgeUnsupportedError("Copilot Responses returned an unsupported output item");
  });
  return {
    id: response.id,
    model: response.model,
    type: "message",
    role: "assistant",
    content,
    stop_reason: refused ? "refusal"
      : incompleteReason === "max_output_tokens" ? "max_tokens"
      : content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn",
    usage: usageOf(response.usage),
  };
}

interface ResponsesEvent {
  type: string;
  response?: ResponsesResult;
}

async function* responsesEvents(body: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncGenerator<ResponsesEvent> {
  const reader = body.getReader();
  const cancel = () => void reader.cancel().catch(() => undefined);
  if (signal.aborted) cancel();
  else signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder();
  let pending = "";
  let data: string[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted) return;
      pending += done ? decoder.decode() + "\n\n" : decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = pending.indexOf("\n")) !== -1) {
        const line = pending.slice(0, newline).replace(/\r$/, "");
        pending = pending.slice(newline + 1);
        if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
        if (!line && data.length) {
          const payload = data.join("\n");
          data = [];
          if (payload !== "[DONE]") yield JSON.parse(payload) as ResponsesEvent;
        }
      }
      if (done) return;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function event(type: string, payload: Record<string, unknown> = {}): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
}

export async function* translateResponsesStreamToAnthropic(
  body: ReadableStream<Uint8Array>,
  requestedModel: string,
  signal: AbortSignal,
): AsyncGenerator<string> {
  let started = false;
  const start = (response: ResponsesResult) => event("message_start", {
    message: { id: response.id, model: response.model || requestedModel, type: "message", role: "assistant",
      content: [], stop_reason: null, stop_sequence: null, usage: { ...usageOf(response.usage), output_tokens: 0 } },
  });
  try {
    for await (const update of responsesEvents(body, signal)) {
      if (update.type === "response.created" && update.response && !started) {
        yield start(update.response);
        started = true;
      }
      if (update.type === "response.failed" || update.type === "error") break;
      // Only the terminal response confirms which text and tool calls were retained.
      if ((update.type !== "response.completed" && update.type !== "response.incomplete") || !update.response) continue;
      const result = responsesResultToAnthropic(update.response);
      if (!started) yield start(update.response);
      for (const [index, block] of result.content.entries()) {
        if (block.type === "text") {
          yield event("content_block_start", { index, content_block: { type: "text", text: "" } });
          if (block.text) yield event("content_block_delta", { index, delta: { type: "text_delta", text: block.text } });
        } else if (block.type === "tool_use") {
          yield event("content_block_start", { index, content_block: { ...block, input: {} } });
          yield event("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
        }
        yield event("content_block_stop", { index });
      }
      yield event("message_delta", { delta: { stop_reason: result.stop_reason, stop_sequence: null }, usage: result.usage });
      yield event("message_stop");
      return;
    }
  } catch {
    // Return a protocol error below so a broken upstream stream cannot look like a complete turn.
  }
  if (signal.aborted) return;
  yield event("error", { error: { type: "api_error", message: "Copilot Responses stream did not complete" } });
}
