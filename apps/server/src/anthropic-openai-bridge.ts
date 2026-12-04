/**
 * Wire-format bridge for a "Claude-compatible gateway": an upstream that only
 * speaks OpenAI's `/chat/completions` shape, exposed to Claude Code / opencode
 * as if it spoke Anthropic's `/v1/messages` API.
 *
 * Scope is deliberately narrow — the subset Claude Code / opencode actually
 * send: text blocks, tool_use/tool_result blocks, system prompt, max_tokens,
 * temperature, and streaming SSE. Anthropic features with no OpenAI chat
 * analog (e.g. image blocks, extended thinking) are NOT translated; a request
 * using them fails loudly rather than silently dropping content.
 */

export interface AnthropicTextBlock {
  type: "text";
  text: string;
}

export interface AnthropicToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: unknown;
}

export interface AnthropicToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  content?: string | AnthropicTextBlock[];
  is_error?: boolean;
}

export type AnthropicContentBlock = AnthropicTextBlock | AnthropicToolUseBlock | AnthropicToolResultBlock;

export interface AnthropicMessage {
  role: "user" | "assistant";
  content: string | AnthropicContentBlock[];
}

export interface AnthropicMessagesRequest {
  model: string;
  messages: AnthropicMessage[];
  system?: string | Array<{ type: "text"; text: string }>;
  max_tokens: number;
  temperature?: number;
  stream?: boolean;
  tools?: Array<{ name: string; description?: string; input_schema: unknown }>;
}

export interface OpenAIChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  refusal?: string | null;
  tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
}

export interface OpenAIChatRequest {
  model: string;
  messages: OpenAIChatMessage[];
  max_tokens?: number;
  temperature?: number;
  stream?: boolean;
  tools?: Array<{ type: "function"; function: { name: string; description?: string; parameters: unknown } }>;
}

export class BridgeUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BridgeUnsupportedError";
  }
}

/** Claude Code's rolling billing checksum is metadata, not part of the system prompt. */
export function copilotSystemPrompt(system: AnthropicMessagesRequest["system"]): AnthropicMessagesRequest["system"] {
  const withoutBillingHeader = (text: string) => text.replace(/^x-anthropic-billing-header:[^\r\n]*\bcch=[^\r\n]*(?:\r?\n|$)/i, "");
  if (typeof system === "string") return withoutBillingHeader(system);
  return system?.flatMap((block, index) => {
    const text = index === 0 ? withoutBillingHeader(block.text) : block.text;
    return text ? [{ ...block, text }] : [];
  });
}

export interface CopilotMessagesRequest extends AnthropicMessagesRequest {
  output_config?: { effort?: string };
  tool_choice?: { type: "auto" | "any" | "none" | "tool"; name?: string; disable_parallel_tool_use?: boolean };
}

export function assertCopilotTextToolResults(messages: AnthropicMessage[]): void {
  for (const message of messages) {
    if (typeof message.content === "string") continue;
    for (const block of message.content) {
      if (block.type === "tool_result" && Array.isArray(block.content) &&
          block.content.some((part) => part?.type !== "text" || typeof part.text !== "string")) {
        throw new BridgeUnsupportedError("Copilot cannot convert non-text tool results");
      }
    }
  }
}

function systemTextOf(system: AnthropicMessagesRequest["system"]): string | undefined {
  if (!system) return undefined;
  if (typeof system === "string") return system;
  return system.map((block) => block.text).join("\n\n") || undefined;
}

function anthropicContentToText(content: string | AnthropicTextBlock[]): string {
  if (typeof content === "string") return content;
  return content.map((block) => block.text).join("");
}

/** Anthropic `messages` (+ optional `system`/`tools`) → OpenAI `chat/completions` request body. */
export function anthropicRequestToOpenAI(request: AnthropicMessagesRequest): OpenAIChatRequest {
  const messages: OpenAIChatMessage[] = [];
  const system = systemTextOf(request.system);
  if (system) {
    messages.push({ role: "system", content: system });
  }
  for (const message of request.messages) {
    if (typeof message.content === "string") {
      messages.push({ role: message.role, content: message.content });
      continue;
    }
    // Blocks are walked in order so a tool_result followed by trailing user
    // text (e.g. "fixed it, please re-check") survives as its own message —
    // OpenAI's `tool` role message cannot carry that text itself, so it
    // becomes a following user turn instead of being silently dropped.
    let textBuffer = "";
    const toolUses: AnthropicToolUseBlock[] = [];
    const flushText = () => {
      if (textBuffer) {
        messages.push({ role: message.role, content: textBuffer });
        textBuffer = "";
      }
    };
    for (const block of message.content) {
      if (block.type === "text") {
        textBuffer += block.text;
      } else if (block.type === "tool_use") {
        toolUses.push(block);
      } else if (block.type === "tool_result") {
        flushText();
        messages.push({ role: "tool", tool_call_id: block.tool_use_id, content: anthropicContentToText(block.content ?? "") });
      } else {
        // Anthropic features with no OpenAI chat analog (image, document,
        // thinking, ...) — fail loudly rather than silently dropping content
        // the model never saw, per this file's stated scope.
        throw new BridgeUnsupportedError(`unsupported Anthropic content block type: ${(block as { type: string }).type}`);
      }
    }
    if (toolUses.length > 0) {
      messages.push({
        role: message.role,
        content: textBuffer || null,
        tool_calls: toolUses.map((use) => ({
          id: use.id,
          type: "function" as const,
          function: { name: use.name, arguments: JSON.stringify(use.input ?? {}) },
        })),
      });
    } else {
      flushText();
    }
  }
  return {
    model: request.model,
    messages,
    max_tokens: request.max_tokens,
    ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    ...(request.stream !== undefined ? { stream: request.stream } : {}),
    ...(request.tools
      ? {
        tools: request.tools.map((tool) => ({
          type: "function" as const,
          function: { name: tool.name, description: tool.description, parameters: tool.input_schema },
        })),
      }
      : {}),
  };
}

export interface OpenAIChatChoice {
  message: OpenAIChatMessage;
  finish_reason: string | null;
}

interface OpenAIChatUsage {
  prompt_tokens: number;
  completion_tokens: number;
  prompt_tokens_details?: { cached_tokens?: number };
}

export interface OpenAIChatCompletion {
  id: string;
  model: string;
  choices: OpenAIChatChoice[];
  usage?: OpenAIChatUsage | null;
}

export interface AnthropicMessagesResponse {
  id: string;
  type: "message";
  role: "assistant";
  model: string;
  content: AnthropicContentBlock[];
  stop_reason: "end_turn" | "tool_use" | "max_tokens" | "refusal";
  usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number };
}

export function anthropicTokenUsage(input: number | undefined, output: number | undefined, cached: number | undefined) {
  const count = (value: number | undefined) => typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
  const inputTokens = count(input);
  const cachedTokens = Math.min(inputTokens, count(cached));
  return {
    input_tokens: inputTokens - cachedTokens,
    output_tokens: count(output),
    ...(typeof cached === "number" ? { cache_read_input_tokens: cachedTokens } : {}),
  };
}

function chatTokenUsage(usage: OpenAIChatUsage | null | undefined) {
  return anthropicTokenUsage(usage?.prompt_tokens, usage?.completion_tokens, usage?.prompt_tokens_details?.cached_tokens);
}

const FINISH_REASON_TO_STOP_REASON: Record<string, AnthropicMessagesResponse["stop_reason"]> = {
  stop: "end_turn",
  tool_calls: "tool_use",
  length: "max_tokens",
};

/**
 * `stop`/`tool_calls`/`length` are the only finish reasons this bridge knows
 * how to represent honestly as an Anthropic `stop_reason`. Anything else —
 * `content_filter` (safety truncation), a genuinely unknown provider-specific
 * value, or a missing reason where one was required — must not be silently
 * reported as `end_turn`: Claude/opencode would then treat a censored or
 * truncated answer as a complete one and act on half a plan or half a diff.
 */
function stopReasonFor(finishReason: string | null | undefined, context: string): AnthropicMessagesResponse["stop_reason"] {
  if (finishReason === "content_filter") {
    throw new BridgeUnsupportedError(`upstream ${context} was truncated by a content filter (finish_reason=content_filter)`);
  }
  const mapped = finishReason ? FINISH_REASON_TO_STOP_REASON[finishReason] : undefined;
  if (!mapped) {
    throw new BridgeUnsupportedError(`upstream ${context} ended with an unsupported finish_reason: ${finishReason ?? "(none)"}`);
  }
  return mapped;
}

function copilotStopReason(finishReason: string | null, refused: boolean, hasCalls: boolean, context: string) {
  if (refused || finishReason === "content_filter" || finishReason === "refusal") return "refusal";
  if (finishReason === "stop" && hasCalls) return "tool_use";
  return stopReasonFor(finishReason, context);
}

function toolBlock(id: string, name: string, args: string, copilot: boolean): AnthropicToolUseBlock {
  let input: unknown;
  try {
    input = JSON.parse(args);
  } catch {
    throw new BridgeUnsupportedError(`upstream tool call arguments are not valid JSON: ${name}`);
  }
  if (copilot && (!id || !name || !input || typeof input !== "object" || Array.isArray(input))) {
    throw new BridgeUnsupportedError("Copilot Chat returned an incomplete tool call");
  }
  return { type: "tool_use", id, name, input };
}

/** Non-streaming OpenAI `chat.completion` → Anthropic `messages` response. */
export function openAIResponseToAnthropic(completion: OpenAIChatCompletion, copilot = false): AnthropicMessagesResponse {
  const choice = completion.choices[0];
  if (!choice) throw new BridgeUnsupportedError("upstream returned no choices");
  const content: AnthropicContentBlock[] = [];
  const refusal = copilot ? choice.message.refusal : undefined;
  const stopReason = copilot ? copilotStopReason(choice.finish_reason, Boolean(refusal), Boolean(choice.message.tool_calls?.length), "response") : undefined;
  const text = refusal || choice.message.content;
  if (text) content.push({ type: "text", text });
  if (!copilot || stopReason === "tool_use") {
    const calls = choice.message.tool_calls ?? [];
    if (copilot && !calls.length) throw new BridgeUnsupportedError("Copilot Chat completed with no tool calls");
    for (const call of calls) content.push(toolBlock(call.id, call.function.name, call.function.arguments, copilot));
  }
  return {
    id: completion.id,
    type: "message",
    role: "assistant",
    model: completion.model,
    content,
    stop_reason: stopReason ?? stopReasonFor(choice.finish_reason, "response"),
    usage: copilot ? chatTokenUsage(completion.usage) : {
      input_tokens: completion.usage?.prompt_tokens ?? 0,
      output_tokens: completion.usage?.completion_tokens ?? 0,
    },
  };
}

interface OpenAIChunkDelta {
  content?: string;
  refusal?: string;
  tool_calls?: Array<{ index: number; id?: string; function?: { name?: string; arguments?: string } }>;
}

interface OpenAIChatChunk {
  id: string;
  model: string;
  choices?: Array<{ delta: OpenAIChunkDelta; finish_reason: string | null }> | null;
  error?: unknown;
  usage?: OpenAIChatUsage | null;
}

/**
 * Streaming bridge: consumes an OpenAI SSE stream (`data: {...}\n\n` lines,
 * terminated by `data: [DONE]`) and yields Anthropic SSE events
 * (`event: ...\ndata: {...}\n\n`) covering the subset Claude Code's stream
 * parser needs: message_start, one content_block per text run / tool call,
 * content_block_delta, content_block_stop, message_delta, message_stop.
 *
 * Text is streamed incrementally as it arrives (single running block: models
 * emit at most one text run before/after their tool calls in practice, and
 * Anthropic block boundaries are strictly sequential — there is no wire
 * representation for two blocks open at once). Tool calls are buffered by
 * their OpenAI `index` and only emitted, in first-seen order, once the
 * upstream stream ends: OpenAI's own indices are not guaranteed to appear
 * one-at-a-time (some providers interleave multiple in-flight tool calls
 * across chunks), and reusing a single running block index for whichever
 * index most recently produced a delta silently corrupts a DIFFERENT tool
 * call's argument JSON. Buffering trades per-token latency on tool-call
 * arguments (which Claude Code doesn't render incrementally anyway) for
 * correctness.
 */
export async function* translateOpenAIStreamToAnthropic(
  upstream: AsyncIterable<string>,
  copilot = false,
): AsyncGenerator<string> {
  let buffer = "";
  let started = false;
  let blockIndex = -1;
  let textBlockOpen = false;
  const toolOrder: number[] = [];
  const toolCalls = new Map<number, { id: string; name: string; args: string }>();
  const messageId = `bridge_${Math.random().toString(36).slice(2)}`;
  let model = "";
  let finishReason: string | null = null;
  let usage: OpenAIChatUsage | undefined;
  let done = false;
  let refused = false;

  const emitStart = function* (): Generator<string> {
    if (started) return;
    started = true;
    yield sseEvent("message_start", {
      type: "message_start",
      message: {
        id: messageId,
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        usage: copilot ? { ...chatTokenUsage(usage), output_tokens: 0 } : { input_tokens: 0, output_tokens: 0 },
      },
    });
  };

  const closeTextBlock = function* (): Generator<string> {
    if (!textBlockOpen) return;
    textBlockOpen = false;
    yield sseEvent("content_block_stop", { type: "content_block_stop", index: blockIndex });
  };

  upstreamChunks: for await (const raw of upstream) {
    buffer += raw;
    let newlineAt: number;
    while ((newlineAt = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newlineAt).trim();
      buffer = buffer.slice(newlineAt + 1);
      if (!line.startsWith("data:")) continue;
      const payload = line.slice("data:".length).trim();
      if (payload === "[DONE]") {
        if (!copilot) continue;
        done = true;
        break upstreamChunks;
      }
      let chunk: OpenAIChatChunk;
      try {
        chunk = JSON.parse(payload);
      } catch {
        continue;
      }
      if (copilot && chunk.error != null) throw new BridgeUnsupportedError("Copilot Chat returned an upstream stream error");
      model = chunk.model || model;
      if (chunk.usage) usage = chunk.usage;
      const choice = chunk.choices?.[0];
      if (!copilot || choice) yield* emitStart();
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const refusal = copilot ? choice.delta?.refusal : undefined;
      if (refusal) refused = true;
      const text = refusal || choice.delta?.content;
      if (text) {
        if (!textBlockOpen) {
          blockIndex += 1;
          textBlockOpen = true;
          yield sseEvent("content_block_start", {
            type: "content_block_start",
            index: blockIndex,
            content_block: { type: "text", text: "" },
          });
        }
        yield sseEvent("content_block_delta", {
          type: "content_block_delta",
          index: blockIndex,
          delta: { type: "text_delta", text },
        });
      }
      for (const call of choice.delta?.tool_calls ?? []) {
        let existing = toolCalls.get(call.index);
        if (!existing) {
          existing = { id: call.id ?? (copilot ? "" : `call_${call.index}`), name: call.function?.name ?? "", args: "" };
          toolCalls.set(call.index, existing);
          toolOrder.push(call.index);
        } else {
          if (call.id) existing.id = call.id;
          if (call.function?.name) existing.name = call.function.name;
        }
        if (call.function?.arguments) existing.args += call.function.arguments;
      }
    }
  }
  if (copilot && !done) throw new BridgeUnsupportedError("Copilot Chat returned a truncated event stream");
  const stopReason = copilot ? copilotStopReason(finishReason, refused, toolOrder.length > 0, "stream") : undefined;
  const blocks = function* () {
    if (copilot && stopReason !== "tool_use") return;
    if (copilot && !toolOrder.length) throw new BridgeUnsupportedError("Copilot Chat completed with no tool calls");
    for (const index of toolOrder) {
      const call = toolCalls.get(index)!;
      yield toolBlock(call.id, call.name, copilot ? call.args : call.args || "{}", copilot);
    }
  };
  // Validate all buffered Copilot calls before any tool block can reach Claude.
  const tools = copilot ? [...blocks()] : blocks();
  yield* closeTextBlock();
  for (const block of tools) {
    blockIndex += 1;
    yield sseEvent("content_block_start", {
      type: "content_block_start",
      index: blockIndex,
      content_block: { ...block, input: {} },
    });
    yield sseEvent("content_block_delta", {
      type: "content_block_delta",
      index: blockIndex,
      delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
    });
    yield sseEvent("content_block_stop", { type: "content_block_stop", index: blockIndex });
  }
  yield sseEvent("message_delta", {
    type: "message_delta",
    delta: { stop_reason: stopReason ?? stopReasonFor(finishReason, "stream") },
    usage: copilot ? chatTokenUsage(usage) : { output_tokens: 0 },
  });
  yield sseEvent("message_stop", { type: "message_stop" });
}

function sseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}
