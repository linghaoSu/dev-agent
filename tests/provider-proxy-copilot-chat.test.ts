import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerProviderProxy } from "../apps/server/src/http/provider-proxy.ts";
import type { CopilotAuthManager } from "../apps/server/src/provider-auth.ts";

const MODEL = "gemini-3.8-flash";
const ROUTE = "/proxy/copilot/v1/messages?beta=true";
const HEADERS = { authorization: "Bearer scoped-token", "content-type": "application/json" };
const REQUEST = { model: MODEL, max_tokens: 128, messages: [{ role: "user", content: "Use the probe" }] };
const USAGE = { prompt_tokens: 40, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 10 } };
const CALL = { id: "call_probe", type: "function", function: { name: "probe", arguments: '{"file":"demo"}' } };
let close: (() => Promise<void>) | undefined;
afterEach(async () => { await close?.(); close = undefined; });

async function proxyWith(upstream: (url: string, init: RequestInit) => Response) {
  const app = Fastify();
  close = () => app.close();
  const fetcher = vi.fn(async (url: string, init: RequestInit) => upstream(url, init));
  const copilot = {
    getBearerForCredential: vi.fn(async () => "scoped-bearer"),
    modelsForInference: vi.fn(async () => ({
      models: [
        { id: MODEL, supportedEndpoints: ["/chat/completions"] },
        { id: "mai-code-2", supportedEndpoints: ["/chat/completions", "/responses"] },
        { id: "anthropic-native", supportedEndpoints: ["/chat/completions", "/v1/messages"] },
        { id: "unknown" },
        { id: "claude-legacy", vendor: "Anthropic" },
        { id: "gpt-4.1", vendor: "Azure OpenAI" },
        { id: "gpt-4-other", vendor: "Other" },
        { id: "gpt-5", vendor: "OpenAI" },
      ],
    })),
  };
  await registerProviderProxy(app, {
    copilot: copilot as unknown as CopilotAuthManager,
    taskTokens: { resolve: async () => ({ credentialId: "cred", taskId: "task" }) },
    fetcher: fetcher as unknown as typeof fetch,
  });
  const send = (payload: object | string) => app.inject({ method: "POST", url: ROUTE, headers: HEADERS, payload });
  return { send, fetcher };
}

function chatStream(chunks: object[], done = true): Response {
  return new Response(
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\r\n\r\n`).join("") + (done ? "data: [DONE]\r\n\r\n" : ""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function events(body: string): Array<{ type: string; [key: string]: unknown }> {
  return body.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
}

describe("Copilot Chat-only Messages bridge", () => {
  it("feeds a streamed function call back as Chat history with a matching tool response", async () => {
    let turn = 0;
    const { send, fetcher } = await proxyWith(() => {
      const first = turn++ === 0;
      return chatStream([
        { model: MODEL, choices: [{ delta: first ? { tool_calls: [{ index: 0, ...CALL }] } : { content: "OK" }, finish_reason: null }] },
        { model: MODEL, choices: [{ delta: {}, finish_reason: first ? "tool_calls" : "stop" }] },
        { model: MODEL, choices: [], usage: USAGE },
      ]);
    });
    const tools = [{ name: "probe", input_schema: { type: "object", properties: { file: { type: "string" } } } }];
    const turn1 = await send({
      ...REQUEST, stream: true, tools, tool_choice: { type: "tool", name: "probe", disable_parallel_tool_use: true },
      system: [{ type: "text", text: "x-anthropic-billing-header: cch=old;" }, { type: "text", text: "stable system" }],
    });
    expect(turn1.statusCode).toBe(200);
    expect(events(turn1.body)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "content_block_start", content_block: { type: "tool_use", id: CALL.id, name: "probe", input: {} } }),
      expect.objectContaining({ type: "message_delta", delta: { stop_reason: "tool_use" },
        usage: { input_tokens: 30, output_tokens: 3, cache_read_input_tokens: 10 } }),
    ]));
    const turn2 = await send({
      ...REQUEST, stream: true, tools,
      system: [{ type: "text", text: "x-anthropic-billing-header: cch=new;" }, { type: "text", text: "stable system" }],
      messages: [
        ...REQUEST.messages,
        { role: "assistant", content: [{ type: "tool_use", id: CALL.id, name: "probe", input: { file: "demo" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: CALL.id, content: "synthetic result" }] },
      ],
    });

    expect(turn2.statusCode).toBe(200);
    expect(events(turn2.body).map(({ type }) => type)).toEqual([
      "message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop",
    ]);
    expect(events(turn2.body)[2]).toMatchObject({ delta: { text: "OK" } });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      "https://api.githubcopilot.com/chat/completions", "https://api.githubcopilot.com/chat/completions",
    ]);
    const [first, second] = fetcher.mock.calls.map(([, init]) => JSON.parse(String(init.body)));
    expect(first).toMatchObject({
      model: MODEL, max_tokens: 128, stream_options: { include_usage: true },
      tool_choice: { type: "function", function: { name: "probe" } }, parallel_tool_calls: false,
      messages: [{ role: "system", content: "stable system" }, ...REQUEST.messages],
    });
    expect(second.messages).toEqual([
      ...first.messages,
      { role: "assistant", content: null, tool_calls: [CALL] },
      { role: "tool", tool_call_id: CALL.id, content: "synthetic result" },
    ]);
    expect(first.prompt_cache_key).toMatch(/^[a-f0-9]{64}$/);
    expect(second.prompt_cache_key).toBe(first.prompt_cache_key);
  });

  it("maps JSON finish and documented cached token usage", async () => {
    const { send } = await proxyWith(() => Response.json({
      id: "chat", model: MODEL, choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }], usage: USAGE,
    }));
    const response = await send(REQUEST);
    expect(response.json()).toMatchObject({
      content: [{ type: "text", text: "OK" }], stop_reason: "end_turn",
      usage: { input_tokens: 30, output_tokens: 3, cache_read_input_tokens: 10 },
    });
  });

  it("preserves an explicit refusal in both Chat response formats", async () => {
    const refusal = "I cannot help with that.";
    const { send } = await proxyWith((_url, init) => JSON.parse(String(init.body)).stream
      ? chatStream([{ model: MODEL, choices: [{ delta: { refusal }, finish_reason: "stop" }] }])
      : Response.json({
        id: "chat", model: MODEL, choices: [{ message: { role: "assistant", content: null, refusal }, finish_reason: "stop" }],
      }));

    const json = await send(REQUEST);
    expect(json.json()).toMatchObject({ content: [{ type: "text", text: refusal }], stop_reason: "refusal" });
    const stream = await send({ ...REQUEST, stream: true });
    expect(events(stream.body)).toContainEqual(expect.objectContaining({ type: "message_delta", delta: { stop_reason: "refusal" } }));
  });

  it("keeps streaming after Copilot reference metadata that omits choices", async () => {
    const { send } = await proxyWith(() => chatStream([
      { choices: null, copilot_references: [{ type: "reference" }] },
      { copilot_references: [] },
      { model: MODEL, choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] },
      { choices: [], usage: USAGE },
    ]));
    const output = events((await send({ ...REQUEST, stream: true })).body);
    expect(output[0]).toMatchObject({ type: "message_start", message: { model: MODEL } });
    expect(output).toContainEqual(expect.objectContaining({ type: "content_block_delta", delta: { type: "text_delta", text: "OK" } }));
    expect(output.at(-1)?.type).toBe("message_stop");
  });

  it("ends with an error when the upstream sends an explicit SSE error despite a finish marker", async () => {
    const { send } = await proxyWith(() => chatStream([
      { model: MODEL, choices: [{ delta: { content: "partial" }, finish_reason: "stop" }] },
      { choices: null, error: { message: "upstream error" } },
    ]));
    const output = events((await send({ ...REQUEST, stream: true })).body);
    expect(output.at(-1)?.type).toBe("error");
    expect(output.some(({ type }) => type === "message_stop")).toBe(false);
  });

  it.each([
    ["length", "max_tokens"],
    ["content_filter", "refusal"],
    ["refusal", "refusal"],
  ])("suppresses all tools on %s in JSON and SSE", async (reason, stopReason) => {
    const partial = { ...CALL, function: { ...CALL.function, arguments: '{ "file":' } };
    const { send } = await proxyWith((_url, init) => JSON.parse(String(init.body)).stream
      ? chatStream([
        { model: MODEL, choices: [{ delta: { content: "partial", tool_calls: [{ index: 0, ...CALL }, { index: 1, ...partial }] }, finish_reason: reason }] },
        { choices: [], usage: USAGE },
      ])
      : Response.json({
        id: "chat", model: MODEL, usage: USAGE,
        choices: [{ message: { role: "assistant", content: "partial", tool_calls: [CALL, partial] }, finish_reason: reason }],
      }));

    const json = await send(REQUEST);
    expect(json.statusCode).toBe(200);
    expect(json.json()).toMatchObject({
      content: [{ type: "text", text: "partial" }], stop_reason: stopReason,
      usage: { input_tokens: 30, output_tokens: 3, cache_read_input_tokens: 10 },
    });
    const stream = await send({ ...REQUEST, stream: true });
    expect(stream.body).not.toContain('"type":"tool_use"');
    const output = events(stream.body);
    expect(output).toContainEqual(expect.objectContaining({ type: "content_block_delta", delta: { type: "text_delta", text: "partial" } }));
    expect(output).toContainEqual(expect.objectContaining({
      type: "message_delta", delta: { stop_reason: stopReason },
      usage: { input_tokens: 30, output_tokens: 3, cache_read_input_tokens: 10 },
    }));
    expect(output.at(-1)?.type).toBe("message_stop");
  });

  it("returns tool_use when Copilot finishes complete tool calls with stop", async () => {
    const { send } = await proxyWith((_url, init) => JSON.parse(String(init.body)).stream
      ? chatStream([
        { model: MODEL, choices: [{ delta: { tool_calls: [{ index: 0, ...CALL }] }, finish_reason: null }] },
        { model: MODEL, choices: [{ delta: {}, finish_reason: "stop" }] },
      ])
      : Response.json({
        id: "chat", model: MODEL,
        choices: [{ message: { role: "assistant", content: null, tool_calls: [CALL] }, finish_reason: "stop" }],
      }));
    const toolUse = { type: "tool_use", id: CALL.id, name: CALL.function.name };
    const json = await send(REQUEST);
    expect(json.json()).toMatchObject({ content: [{ ...toolUse, input: { file: "demo" } }], stop_reason: "tool_use" });
    const output = events((await send({ ...REQUEST, stream: true })).body);
    expect(output).toContainEqual(expect.objectContaining({ type: "content_block_start", content_block: { ...toolUse, input: {} } }));
    expect(output).toContainEqual(expect.objectContaining({ type: "message_delta", delta: { stop_reason: "tool_use" } }));
    expect(output.at(-1)?.type).toBe("message_stop");
  });

  it.each(["tool_calls", "stop"])("validates the whole tool batch before emitting any tool events on %s", async (reason) => {
    const partial = { ...CALL, id: "call_incomplete", function: { ...CALL.function, arguments: '{' } };
    const { send } = await proxyWith((_url, init) => JSON.parse(String(init.body)).stream
      ? chatStream([{
        model: MODEL, choices: [{ delta: { tool_calls: [{ index: 0, ...CALL }, { index: 1, ...partial }] }, finish_reason: reason }],
      }])
      : Response.json({
        id: "chat", model: MODEL,
        choices: [{ message: { role: "assistant", content: null, tool_calls: [CALL, partial] }, finish_reason: reason }],
      }));
    const json = await send(REQUEST);
    expect(json.statusCode).toBe(502);
    expect(json.body).not.toContain('"type":"tool_use"');
    const response = await send({ ...REQUEST, stream: true });
    expect(response.body).not.toContain('"type":"tool_use"');
    expect(events(response.body).at(-1)?.type).toBe("error");
  });

  it("does not announce completion after a truncated Chat stream", async () => {
    const { send } = await proxyWith(() => chatStream([
      { model: MODEL, choices: [{ delta: { content: "partial" }, finish_reason: "stop" }] },
    ], false));
    const output = events((await send({ ...REQUEST, stream: true })).body);
    expect(output.at(-1)?.type).toBe("error");
    expect(output.some(({ type }) => type === "message_stop")).toBe(false);
  });

  it.each([
    ["mai-code-2", "/responses"],
    ["anthropic-native", "/v1/messages?beta=true"],
    ["unknown", "/v1/messages?beta=true"],
    ["gpt-4.1", "/chat/completions"],
    ["gpt-4o-absent", "/v1/messages?beta=true"],
    ["gpt-4-other", "/v1/messages?beta=true"],
    ["gpt-5", "/v1/messages?beta=true"],
    ["claude-legacy", "/v1/messages?beta=true"],
  ])("keeps protocol precedence for %s", async (model, path) => {
    const { send, fetcher } = await proxyWith(() => new Response(null, { status: 400 }));
    const body = JSON.stringify({ ...REQUEST, model });
    await send(body);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe(`https://api.githubcopilot.com${path}`);
    if (path.startsWith("/v1/messages")) expect(Buffer.from(init.body as Uint8Array).toString()).toBe(body);
  });
});
