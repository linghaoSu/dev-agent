import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { translateResponsesStreamToAnthropic } from "../apps/server/src/anthropic-responses-bridge.ts";
import { registerProviderProxy } from "../apps/server/src/http/provider-proxy.ts";
import type { CopilotAuthManager } from "../apps/server/src/provider-auth.ts";

const route = "/proxy/copilot/v1/messages?beta=true";
const request = {
  model: "mai-code-2",
  max_tokens: 64,
  messages: [{ role: "user", content: "Reply OK" }],
};

let app: ReturnType<typeof Fastify> | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function createProxy(respond: () => Response, reasoningEfforts?: string[]) {
  const proxy = Fastify();
  app = proxy;
  const getBearer = vi.fn(async () => "synthetic-static-bearer");
  const getBearerForCredential = vi.fn(async (_id: string) => "synthetic-scoped-bearer");
  const modelsForInference = vi.fn(async () => ({
    models: [
      { id: "mai-code-2", supportedEndpoints: ["/chat/completions", "/responses"], reasoningEfforts },
      { id: "claude-sonnet-5.5", supportedEndpoints: ["/v1/messages", "/responses"] },
    ],
    fetchedAt: "",
  }));
  const upstream = vi.fn(async (_url: string, _init: RequestInit) => respond());
  await registerProviderProxy(proxy, {
    copilot: { getBearer, getBearerForCredential, modelsForInference } as unknown as CopilotAuthManager,
    proxyToken: "synthetic-static-token",
    taskTokens: {
      resolve: async (token) => token === "synthetic-scoped-token"
        ? { taskId: "task-1", credentialId: "cred-1" }
        : token === "synthetic-other-task" ? { taskId: "task-2", credentialId: "cred-1" }
        : token === "synthetic-other-credential" ? { taskId: "task-1", credentialId: "cred-2" }
        : token === "synthetic-session" ? { taskId: "task-1", credentialId: "cred-1", sessionId: "session-1" }
        : token === "synthetic-reopened-session" ? { taskId: "task-1", credentialId: "cred-1", sessionId: "session-2" }
        : undefined,
    },
    fetcher: upstream as unknown as typeof fetch,
  });
  return { proxy, upstream, getBearer, getBearerForCredential };
}

function headers(token = "synthetic-scoped-token") {
  return { authorization: `Bearer ${token}`, "content-type": "application/json", "anthropic-version": "2023-06-01" };
}

function parsed(body: RequestInit["body"]) {
  return JSON.parse(Buffer.from(body as Uint8Array).toString("utf8"));
}

function sse(...events: Array<Record<string, unknown>>) {
  return new Response(events.map((event) => `event: ${event.type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`).join(""),
    { headers: { "content-type": "text/event-stream" } });
}

function downstreamEvents(body: string) {
  return body.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
}

const textItem = { type: "message", content: [{ type: "output_text", text: "OK" }] };
const toolItem = { type: "function_call", call_id: "call_1", name: "read_probe", arguments: '{"value":"test"}' };

function completed(output: unknown[], cachedTokens = 12) {
  return {
    id: "resp_test", model: "mai-code-2", status: "completed", output,
    usage: { input_tokens: 40, output_tokens: 3, input_tokens_details: { cached_tokens: cachedTokens } },
  };
}

describe("Copilot mai-code-2 Responses bridge", () => {
  it("sends a Messages request to Responses under the selected credential and maps text, tools and usage", async () => {
    const { proxy, upstream, getBearer, getBearerForCredential } = await createProxy(
      () => Response.json(completed([textItem, toolItem])), ["high"],
    );
    const response = await proxy.inject({
      method: "POST", url: route, headers: headers(),
      payload: {
        ...request,
        stream: false,
        output_config: { effort: "high" },
        system: [
          { type: "text", text: "x-anthropic-billing-header: cc_entrypoint=cli; cch=synthetic;" },
          { type: "text", text: "Stable instructions", cache_control: { type: "ephemeral" } },
        ],
        messages: [
          ...request.messages,
          { role: "assistant", content: [{ type: "tool_use", id: "call_0", name: "read_probe", input: {} }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "call_0", content: "synthetic result" }] },
        ],
        tools: [{ name: "read_probe", input_schema: { type: "object", properties: {} } }],
      },
    });

    expect(getBearerForCredential).toHaveBeenCalledTimes(1);
    expect(getBearerForCredential).toHaveBeenCalledWith("cred-1");
    expect(getBearer).not.toHaveBeenCalled();
    const [url, init] = upstream.mock.calls[0]!;
    expect(url).toBe("https://api.githubcopilot.com/responses");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer synthetic-scoped-bearer");
    expect(parsed(init.body)).toMatchObject({
      model: "mai-code-2", instructions: "Stable instructions", stream: false, max_output_tokens: 64,
      reasoning: { effort: "high" },
      input: [
        { role: "user", content: "Reply OK" },
        { type: "function_call", call_id: "call_0", name: "read_probe", arguments: "{}" },
        { type: "function_call_output", call_id: "call_0", output: "synthetic result" },
      ],
      tools: [{ type: "function", name: "read_probe", parameters: { type: "object", properties: {} } }],
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      type: "message", model: "mai-code-2", stop_reason: "tool_use",
      content: [{ type: "text", text: "OK" }, { type: "tool_use", id: "call_1", name: "read_probe", input: { value: "test" } }],
      usage: { input_tokens: 28, output_tokens: 3, cache_read_input_tokens: 12 },
    });
  });

  it("preserves the Responses cache prefix across changing billing metadata and follow-up prompts", async () => {
    const { proxy, upstream } = await createProxy(() => Response.json(completed([textItem], 60)));
    for (const tail of ["first", "second"]) {
      const response = await proxy.inject({
        method: "POST", url: route, headers: headers(),
        payload: {
          ...request,
          system: [
            { type: "text", text: `x-anthropic-billing-header: cc_entrypoint=cli; cch=${tail};` },
            { type: "text", text: "Fixed instructions", cache_control: { type: "ephemeral" } },
          ],
          messages: [
            { role: "user", content: [{ type: "text", text: "Fixed prefix", cache_control: { type: "ephemeral" } }] },
            { role: "assistant", content: "Ready" },
            { role: "user", content: tail },
          ],
        },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().usage).toMatchObject({ input_tokens: 0, cache_read_input_tokens: 40 });
    }
    const [first, second] = upstream.mock.calls.map(([, init]) => parsed(init.body));
    expect(first.prompt_cache_key).toEqual(expect.any(String));
    expect(first.prompt_cache_key).toBe(second.prompt_cache_key);
    expect(first.instructions).toBe("Fixed instructions");
    expect(first.instructions).toBe(second.instructions);
    expect(first.input.slice(0, -1)).toEqual(second.input.slice(0, -1));
    expect(first.input.at(-1)).not.toEqual(second.input.at(-1));

    for (const token of ["synthetic-other-task", "synthetic-other-credential", "synthetic-session", "synthetic-reopened-session"]) {
      const response = await proxy.inject({ method: "POST", url: route, headers: headers(token), payload: request });
      expect(response.statusCode).toBe(200);
    }
    const cacheKeys = upstream.mock.calls.map(([, init]) => parsed(init.body).prompt_cache_key);
    expect(new Set(cacheKeys).size).toBe(5);
  });

  it("reconstructs a complete Anthropic stream with text, tool arguments and cache usage", async () => {
    const open = { id: "resp_test", model: "mai-code-2", status: "in_progress", output: [] };
    const { proxy, upstream } = await createProxy(() => sse(
      { type: "response.created", response: open },
      { type: "response.in_progress", response: open },
      { type: "response.output_text.delta", delta: "O" },
      { type: "response.output_text.delta", delta: "K" },
      { type: "response.output_item.added", item: { ...toolItem, arguments: "" } },
      { type: "response.function_call_arguments.delta", delta: '{"value":' },
      { type: "response.function_call_arguments.done", arguments: toolItem.arguments },
      { type: "response.output_item.done", item: toolItem },
      { type: "response.completed", response: completed([textItem, toolItem]) },
    ));
    const response = await proxy.inject({
      method: "POST", url: route, headers: headers(), payload: { ...request, stream: true },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/event-stream");
    expect(parsed(upstream.mock.calls[0]![1].body).stream).toBe(true);
    const events = downstreamEvents(response.body);
    expect(events.map((event) => event.type)).toEqual([
      "message_start", "content_block_start", "content_block_delta", "content_block_stop",
      "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop",
    ]);
    expect(events[2].delta.text).toBe("OK");
    expect(events[4]).toMatchObject({ index: 1, content_block: { type: "tool_use", id: "call_1", name: "read_probe", input: {} } });
    expect(JSON.parse(events[5].delta.partial_json)).toEqual({ value: "test" });
    expect(events[7]).toMatchObject({ delta: { stop_reason: "tool_use" }, usage: { input_tokens: 28, output_tokens: 3, cache_read_input_tokens: 12 } });
  });

  it("preserves a parallel MAI stream when another task times out waiting for headers", async () => {
    const stream = new TransformStream<Uint8Array, Uint8Array>();
    const writer = stream.writable.getWriter();
    const { proxy, upstream } = await createProxy(() => new Response(stream.readable, {
      headers: { "content-type": "text/event-stream" },
    }));
    let signalStalledRequest!: () => void;
    const stalledRequestStarted = new Promise<void>(resolve => { signalStalledRequest = resolve; });
    upstream.mockImplementationOnce(async (_url, init) => new Promise<Response>((_resolve, reject) => {
      const signal = init.signal!;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      signalStalledRequest();
    }));
    const options = { method: "POST" as const, url: route, payload: { ...request, stream: true } };
    const start = sse({
      type: "response.created", response: { id: "resp_test", model: "mai-code-2", status: "in_progress", output: [] },
    });
    const end = sse(
      { type: "response.output_text.delta", delta: "OK" },
      { type: "response.completed", response: completed([textItem]) },
    );

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const stalled = proxy.inject({ ...options, headers: headers() }).then(response => response);
      await stalledRequestStarted;
      const healthy = proxy.inject({ ...options, headers: headers("synthetic-other-task") }).then(response => response);
      await writer.write(new Uint8Array(await start.arrayBuffer()));

      await vi.advanceTimersByTimeAsync(120_000);
      const timedOut = await stalled;
      await writer.write(new Uint8Array(await end.arrayBuffer()));
      await writer.close();
      const streamed = await healthy;

      expect(timedOut.statusCode).toBe(504);
      expect(timedOut.headers["x-should-retry"]).toBe("false");
      expect(streamed.statusCode).toBe(200);
      expect(streamed.headers["content-type"]).toContain("text/event-stream");
      const events = downstreamEvents(streamed.body);
      expect(events).toContainEqual(expect.objectContaining({ type: "content_block_delta", delta: { type: "text_delta", text: "OK" } }));
      expect(events).toContainEqual(expect.objectContaining({
        type: "message_delta", usage: expect.objectContaining({ cache_read_input_tokens: 12 }),
      }));
      expect(events.at(-1)?.type).toBe("message_stop");

      const [first, second] = upstream.mock.calls.map(([, init]) => parsed(init.body));
      expect(first.prompt_cache_key).toMatch(/^[a-f0-9]{64}$/);
      expect(second.prompt_cache_key).toMatch(/^[a-f0-9]{64}$/);
      expect(second.prompt_cache_key).not.toBe(first.prompt_cache_key);
    } finally {
      vi.useRealTimers();
    }
  });

  it("emits text and tools in output order even when an upstream text delta arrives ahead of a tool", async () => {
    const { proxy } = await createProxy(() => sse(
      { type: "response.created", response: { id: "resp_test", model: "mai-code-2", output: [] } },
      { type: "response.output_text.delta", output_index: 1, content_index: 0, delta: "OK" },
      { type: "response.completed", response: completed([toolItem, textItem]) },
    ));
    const response = await proxy.inject({
      method: "POST", url: route, headers: headers(), payload: { ...request, stream: true },
    });

    const blocks = downstreamEvents(response.body).filter((event) => event.type === "content_block_start");
    expect(blocks.map((event) => [event.index, event.content_block.type])).toEqual([[0, "tool_use"], [1, "text"]]);
  });

  it.each(["xhigh", "max"])("forwards the advertised effort %s verbatim", async (effort) => {
    const { proxy, upstream } = await createProxy(() => Response.json(completed([textItem])), [effort]);
    const response = await proxy.inject({
      method: "POST", url: route, headers: headers(), payload: { ...request, output_config: { effort } },
    });

    expect(response.statusCode).toBe(200);
    expect(parsed(upstream.mock.calls[0]![1].body).reasoning).toEqual({ effort });
  });

  it("rejects an unsupported explicit reasoning effort before forwarding", async () => {
    const { proxy, upstream } = await createProxy(() => Response.json(completed([textItem])), ["high"]);
    const response = await proxy.inject({
      method: "POST", url: route, headers: headers(), payload: { ...request, output_config: { effort: "max" } },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain("reasoning effort");
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each([
    { description: "explicit empty", reasoningEfforts: [] },
    { description: "missing", reasoningEfforts: undefined },
  ])("omits the optional reasoning hint for $description capability metadata", async ({ reasoningEfforts }) => {
    const { proxy, upstream } = await createProxy(() => Response.json(completed([textItem])), reasoningEfforts);
    const response = await proxy.inject({
      method: "POST", url: route, headers: headers(), payload: { ...request, output_config: { effort: "high" } },
    });

    expect(response.statusCode).toBe(200);
    expect(parsed(upstream.mock.calls[0]![1].body)).not.toHaveProperty("reasoning");
  });

  it("forwards a tool result whose optional content is omitted", async () => {
    const { proxy, upstream } = await createProxy(() => Response.json(completed([textItem])));
    const response = await proxy.inject({
      method: "POST", url: route, headers: headers(), payload: {
        ...request,
        messages: [...request.messages, {
          role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "read_probe", input: {} }],
        }, {
          role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", is_error: true }],
        }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(parsed(upstream.mock.calls[0]![1].body).input.at(-1)).toEqual({
      type: "function_call_output", call_id: "call_1", output: "",
    });
  });

  it.each([false, true])("preserves a completed model refusal with stream=%s", async (stream) => {
    const refusal = "I cannot complete this request.";
    const partialTool = { ...toolItem, arguments: '{"partial":' };
    const result = completed([partialTool, { type: "message", content: [{ type: "refusal", refusal }] }]);
    const { proxy } = await createProxy(() => stream
      ? sse(
        { type: "response.created", response: { id: "resp_test", model: "mai-code-2", output: [] } },
        { type: "response.output_item.added", item: partialTool, output_index: 0 },
        { type: "response.function_call_arguments.delta", delta: partialTool.arguments, output_index: 0 },
        { type: "response.refusal.delta", delta: refusal, output_index: 1, content_index: 0 },
        { type: "response.completed", response: result },
      )
      : Response.json(result));
    const response = await proxy.inject({ method: "POST", url: route, headers: headers(), payload: { ...request, stream } });

    expect(response.statusCode).toBe(200);
    if (stream) {
      const events = downstreamEvents(response.body);
      expect(events.map((event) => event.type)).toEqual([
        "message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop",
      ]);
      expect(events[2].delta).toEqual({ type: "text_delta", text: refusal });
      expect(events[4].delta.stop_reason).toBe("refusal");
    } else {
      expect(response.json()).toMatchObject({
        content: [{ type: "text", text: refusal }], stop_reason: "refusal",
      });
    }
  });

  it.each([false, true])("ends a content-filtered response as a refusal without delivering tools, stream=%s", async (stream) => {
    const refusal = "The response was filtered.";
    const withdrawnText = "withdrawn-text-marker";
    const partialTool = { ...toolItem, call_id: "withdrawn-tool-id", name: "withdrawn_tool_name", status: "in_progress", arguments: "withdrawn-argument-marker" };
    const result = {
      ...completed([
        { ...toolItem, status: "completed" },
        partialTool,
        { type: "message", content: [{ type: "refusal", refusal }] },
      ]),
      status: "incomplete",
      incomplete_details: { reason: "content_filter" },
    };
    const { proxy } = await createProxy(() => stream
      ? sse(
        { type: "response.created", response: { id: "resp_test", model: "mai-code-2", output: [] } },
        { type: "response.output_text.delta", delta: withdrawnText, output_index: 0, content_index: 0 },
        { type: "response.output_item.added", item: partialTool, output_index: 1 },
        { type: "response.function_call_arguments.delta", delta: partialTool.arguments, output_index: 1 },
        { type: "response.incomplete", response: result },
      )
      : Response.json(result));
    const response = await proxy.inject({ method: "POST", url: route, headers: headers(), payload: { ...request, stream } });

    expect(response.statusCode).toBe(200);
    if (stream) {
      const events = downstreamEvents(response.body);
      expect(events.map((event) => event.type)).toEqual([
        "message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop",
      ]);
      expect(events[2].delta).toEqual({ type: "text_delta", text: refusal });
      expect(events[4].delta.stop_reason).toBe("refusal");
      for (const value of [withdrawnText, partialTool.call_id, partialTool.name, partialTool.arguments, toolItem.call_id]) {
        expect(response.body).not.toContain(value);
      }
    } else {
      expect(response.json()).toMatchObject({
        content: [{ type: "text", text: refusal }], stop_reason: "refusal",
      });
    }
  });

  it("rejects a screenshot in a tool result before sending any partial turn upstream", async () => {
    const { proxy, upstream } = await createProxy(() => Response.json(completed([textItem])));
    const response = await proxy.inject({
      method: "POST", url: route, headers: headers(), payload: {
        ...request,
        messages: [...request.messages, {
          role: "user", content: [{
            type: "tool_result", tool_use_id: "call_screenshot",
            content: [{ type: "text", text: "Screenshot" }, {
              type: "image", source: { type: "base64", media_type: "image/png", data: "c2NyZWVuc2hvdA==" },
            }],
          }],
        }],
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain("non-text tool results");
    expect(upstream).not.toHaveBeenCalled();
  });

  it("does not report a completed turn after an upstream stream failure", async () => {
    const { proxy } = await createProxy(() => sse(
      { type: "response.created", response: { id: "resp_test", model: "mai-code-2", output: [] } },
      { type: "response.output_text.delta", delta: "aborted-text-marker" },
      { type: "response.output_item.added", item: toolItem },
      { type: "response.failed", response: { status: "failed" } },
    ));
    const response = await proxy.inject({
      method: "POST", url: route, headers: headers(), payload: { ...request, stream: true },
    });

    expect(downstreamEvents(response.body).map((event) => event.type)).toEqual(["message_start", "error"]);
    expect(response.body).not.toContain("aborted-text-marker");
    expect(response.body).not.toContain(toolItem.call_id);
  });

  it("cancels the upstream stream without reporting a completed turn", async () => {
    const cancel = vi.fn();
    const controller = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        const created = { type: "response.created", response: { id: "resp_test", model: "mai-code-2" } };
        stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(created)}\n\n`));
      },
      cancel,
    });
    const events = translateResponsesStreamToAnthropic(body, "mai-code-2", controller.signal);

    expect((await events.next()).value).toContain("message_start");
    const waiting = events.next();
    controller.abort();

    expect(await waiting).toMatchObject({ done: true });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("preserves upstream error status and body for a translated request", async () => {
    const { proxy, upstream } = await createProxy(
      () => new Response("model unavailable", { status: 400 }),
    );
    const response = await proxy.inject({
      method: "POST", url: route, headers: headers(), payload: request,
    });

    expect(response.statusCode).toBe(400);
    expect(response.body).toBe("model unavailable");
    expect(upstream.mock.calls[0]![0]).toBe("https://api.githubcopilot.com/responses");
  });

  it.each([
    [route, "claude-sonnet-5.5", "/v1/messages?beta=true", "synthetic-scoped-token"],
    [route, "mai-code-2", "/v1/messages?beta=true", "synthetic-static-token"],
    ["/proxy/copilot/responses?keep=1", "mai-code-2", "/responses?keep=1", "synthetic-scoped-token"],
  ])("leaves native request bytes intact for %s with %s", async (url, model, upstreamPath, token) => {
    const { proxy, upstream } = await createProxy(() => Response.json({ unchanged: true }));
    const body = `{ "model": "${model}", "system" : [{"type":"text", "text":"prefix", "cache_control":{"type":"ephemeral"}}] }\n`;
    const response = await proxy.inject({ method: "POST", url, headers: headers(token), payload: body });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ unchanged: true });
    const [forwarded, init] = upstream.mock.calls[0]!;
    expect(forwarded).toBe(`https://api.githubcopilot.com${upstreamPath}`);
    expect(Buffer.from(init.body as Uint8Array).toString("utf8")).toBe(body);
    expect(new Headers(init.headers).get("authorization")).toBe(
      token === "synthetic-static-token" ? "Bearer synthetic-static-bearer" : "Bearer synthetic-scoped-bearer",
    );
  });
});
