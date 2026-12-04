import { describe, expect, it } from "vitest";

import {
  anthropicRequestToOpenAI,
  openAIResponseToAnthropic,
  translateOpenAIStreamToAnthropic,
  BridgeUnsupportedError,
  type AnthropicMessagesRequest,
} from "../apps/server/src/anthropic-openai-bridge.ts";

describe("anthropic-openai-bridge", () => {
  it("translates a simple text request into OpenAI chat shape", () => {
    const request: AnthropicMessagesRequest = {
      model: "gpt-4o",
      system: "You are helpful.",
      max_tokens: 1024,
      messages: [{ role: "user", content: "hello" }],
    };
    expect(anthropicRequestToOpenAI(request)).toEqual({
      model: "gpt-4o",
      messages: [
        { role: "system", content: "You are helpful." },
        { role: "user", content: "hello" },
      ],
      max_tokens: 1024,
    });
  });

  it("translates tool_use/tool_result blocks into OpenAI tool_calls/tool messages", () => {
    const request: AnthropicMessagesRequest = {
      model: "gpt-4o",
      max_tokens: 100,
      messages: [
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "call_1", name: "read_file", input: { path: "a.ts" } }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "call_1", content: "file contents" }],
        },
      ],
    };
    const openai = anthropicRequestToOpenAI(request);
    expect(openai.messages[0]).toEqual({
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "a.ts" }) } }],
    });
    expect(openai.messages[1]).toEqual({ role: "tool", tool_call_id: "call_1", content: "file contents" });
  });

  it("keeps trailing user text after a tool_result instead of dropping it", () => {
    const request: AnthropicMessagesRequest = {
      model: "gpt-4o",
      max_tokens: 100,
      messages: [
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "call_1", content: "file contents" },
            { type: "text", text: "fixed it, please re-check" },
          ],
        },
      ],
    };
    const openai = anthropicRequestToOpenAI(request);
    expect(openai.messages).toEqual([
      { role: "tool", tool_call_id: "call_1", content: "file contents" },
      { role: "user", content: "fixed it, please re-check" },
    ]);
  });

  it("fails loudly on an unsupported content block instead of silently dropping it", () => {
    const request: AnthropicMessagesRequest = {
      model: "gpt-4o",
      max_tokens: 100,
      messages: [{
        role: "user",
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        content: [{ type: "image", source: {} } as any],
      }],
    };
    expect(() => anthropicRequestToOpenAI(request)).toThrow(BridgeUnsupportedError);
  });

  it("translates a non-streaming OpenAI completion back into Anthropic shape", () => {
    const anthropic = openAIResponseToAnthropic({
      id: "chatcmpl-1",
      model: "gpt-4o",
      choices: [{ message: { role: "assistant", content: "hi there" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    });
    expect(anthropic).toEqual({
      id: "chatcmpl-1",
      type: "message",
      role: "assistant",
      model: "gpt-4o",
      content: [{ type: "text", text: "hi there" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 5 },
    });
  });

  it("translates a tool-call completion into a tool_use content block", () => {
    const anthropic = openAIResponseToAnthropic({
      id: "chatcmpl-2",
      model: "gpt-4o",
      choices: [{
        message: { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }] },
        finish_reason: "tool_calls",
      }],
    });
    expect(anthropic.content).toEqual([{ type: "tool_use", id: "call_1", name: "read_file", input: { path: "a.ts" } }]);
    expect(anthropic.stop_reason).toBe("tool_use");
  });

  it("fails loudly on a content_filter finish_reason instead of reporting a truncated answer as complete", () => {
    expect(() => openAIResponseToAnthropic({
      id: "chatcmpl-3",
      model: "gpt-4o",
      choices: [{ message: { role: "assistant", content: "partial" }, finish_reason: "content_filter" }],
    })).toThrow(BridgeUnsupportedError);
  });

  it("fails loudly on a missing/unknown finish_reason instead of defaulting to end_turn", () => {
    expect(() => openAIResponseToAnthropic({
      id: "chatcmpl-4",
      model: "gpt-4o",
      choices: [{ message: { role: "assistant", content: "hi" }, finish_reason: null }],
    })).toThrow(BridgeUnsupportedError);
    expect(() => openAIResponseToAnthropic({
      id: "chatcmpl-5",
      model: "gpt-4o",
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      choices: [{ message: { role: "assistant", content: "hi" }, finish_reason: "some_new_provider_reason" as any }],
    })).toThrow(BridgeUnsupportedError);
  });

  async function* sseFrom(lines: string[]): AsyncGenerator<string> {
    for (const line of lines) yield line;
  }

  it("fails loudly on a streamed content_filter finish_reason", async () => {
    const stream = sseFrom([
      `data: ${JSON.stringify({ id: "c1", model: "gpt-4o", choices: [{ delta: { content: "partial" }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ id: "c1", model: "gpt-4o", choices: [{ delta: {}, finish_reason: "content_filter" }] })}\n\n`,
      "data: [DONE]\n\n",
    ]);
    await expect(async () => {
      for await (const _ of translateOpenAIStreamToAnthropic(stream)) { /* drain */ }
    }).rejects.toThrow(BridgeUnsupportedError);
  });

  it("fails loudly on a stream that ends with no recognized finish_reason (clean EOF, no terminal chunk)", async () => {
    const stream = sseFrom([
      `data: ${JSON.stringify({ id: "c1", model: "gpt-4o", choices: [{ delta: { content: "partial" }, finish_reason: null }] })}\n\n`,
      // No finish_reason chunk at all before EOF — a truncated proxy/connection drop.
    ]);
    await expect(async () => {
      for await (const _ of translateOpenAIStreamToAnthropic(stream)) { /* drain */ }
    }).rejects.toThrow(BridgeUnsupportedError);
  });

  it("translates a streaming OpenAI SSE text response into Anthropic SSE events", async () => {
    const events: string[] = [];
    const stream = sseFrom([
      `data: ${JSON.stringify({ id: "c1", model: "gpt-4o", choices: [{ delta: { content: "Hel" }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ id: "c1", model: "gpt-4o", choices: [{ delta: { content: "lo" }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ id: "c1", model: "gpt-4o", choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
      "data: [DONE]\n\n",
    ]);
    for await (const event of translateOpenAIStreamToAnthropic(stream)) events.push(event);
    const joined = events.join("");
    expect(joined).toContain("event: message_start");
    expect(joined).toContain('"text_delta","text":"Hel"');
    expect(joined).toContain('"text_delta","text":"lo"');
    expect(joined).toContain("event: content_block_stop");
    expect(joined).toContain('"stop_reason":"end_turn"');
    expect(joined).toContain("event: message_stop");
  });

  it("translates a streaming tool-call response into a tool_use content block", async () => {
    const events: string[] = [];
    const stream = sseFrom([
      `data: ${JSON.stringify({
        id: "c1",
        model: "gpt-4o",
        choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "read_file", arguments: "" } }] }, finish_reason: null }],
      })}\n\n`,
      `data: ${JSON.stringify({
        id: "c1",
        model: "gpt-4o",
        choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":"a.ts"}' } }] }, finish_reason: "tool_calls" }],
      })}\n\n`,
      "data: [DONE]\n\n",
    ]);
    for await (const event of translateOpenAIStreamToAnthropic(stream)) events.push(event);
    const joined = events.join("");
    expect(joined).toContain('"type":"tool_use","id":"call_1","name":"read_file"');
    expect(joined).toContain('"input_json_delta","partial_json":"{\\"path\\":\\"a.ts\\"}"');
    expect(joined).toContain('"stop_reason":"tool_use"');
  });

  it("keeps two interleaved parallel tool calls' arguments intact instead of cross-writing them", async () => {
    const events: string[] = [];
    // Upstream interleaves index 0 and index 1 across chunks, as some
    // providers do for parallel tool calls — this is exactly the shape that
    // corrupted the previous single-running-block implementation.
    const stream = sseFrom([
      `data: ${JSON.stringify({
        id: "c1", model: "gpt-4o",
        choices: [{ delta: { tool_calls: [{ index: 0, id: "call_0", function: { name: "read_file", arguments: "" } }] }, finish_reason: null }],
      })}\n\n`,
      `data: ${JSON.stringify({
        id: "c1", model: "gpt-4o",
        choices: [{ delta: { tool_calls: [{ index: 1, id: "call_1", function: { name: "write_file", arguments: "" } }] }, finish_reason: null }],
      })}\n\n`,
      `data: ${JSON.stringify({
        id: "c1", model: "gpt-4o",
        choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":"a.ts"}' } }] }, finish_reason: null }],
      })}\n\n`,
      `data: ${JSON.stringify({
        id: "c1", model: "gpt-4o",
        choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: '{"path":"b.ts"}' } }] }, finish_reason: "tool_calls" }],
      })}\n\n`,
      "data: [DONE]\n\n",
    ]);
    for await (const event of translateOpenAIStreamToAnthropic(stream)) events.push(event);
    const joined = events.join("");
    // Each tool call's own arguments, not the other's.
    expect(joined).toContain('"id":"call_0","name":"read_file"');
    expect(joined).toContain('"partial_json":"{\\"path\\":\\"a.ts\\"}"');
    expect(joined).toContain('"id":"call_1","name":"write_file"');
    expect(joined).toContain('"partial_json":"{\\"path\\":\\"b.ts\\"}"');
    // Never crossed: call_0's block must not carry b.ts, nor call_1's a.ts.
    const call0Start = joined.indexOf('"id":"call_0"');
    const call0Stop = joined.indexOf("content_block_stop", call0Start);
    expect(joined.slice(call0Start, call0Stop)).not.toContain("b.ts");
    const call1Start = joined.indexOf('"id":"call_1"');
    const call1Stop = joined.indexOf("content_block_stop", call1Start);
    expect(joined.slice(call1Start, call1Stop)).not.toContain("a.ts");
  });
});
