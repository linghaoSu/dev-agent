import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerSubstrateCodexGateway, SUBSTRATE_CODEX_GATEWAY_BASE_PATH } from "../apps/server/src/http/gateway-proxy.ts";

import { observeReviewModelUsage, type ReviewModelUsage } from "../apps/server/src/runtime/substrate/review-usage.ts";

const model = "fixture-model";
const actorToken = "synthetic.actor.jwt";
const bearer = "synthetic-oauth-bearer";
const accountId = "synthetic-account";

const missed = "Native Codex review usage not observed";
const failed = "Could not record native review model token usage";

function usageDiagnostics(lines: string[]) {
  // The same sink receives Fastify request logs when the response stream closes.
  // Only gateway usage diagnostics must be unbound. Check secrets across the entire sink.
  const output = lines.join("");
  for (const sensitive of ["private-data", "sensitive failure", "resp_1", actorToken, accountId, bearer, model]) {
    expect(output).not.toContain(sensitive);
  }
  const diagnostics = lines.map(line => JSON.parse(line))
    .filter(entry => entry.msg === missed || entry.msg === failed);
  expect(JSON.stringify(diagnostics)).not.toContain("reqId");
  return diagnostics.map(({ msg, reason }) => ({ msg, reason }));
}

async function gateway(options: { lane?: "session"; isActive?: () => Promise<boolean>; fetch?: typeof fetch; recordUsage?: (usage: ReviewModelUsage) => Promise<void> } = {}) {
  const lines: string[] = [];
  const app = Fastify({ logger: { level: "warn", stream: { write(line: string) { lines.push(line); } } } });
  const authorize = vi.fn(async (token: string) => token === actorToken ? {
    model, authorization: { bearer, accountId }, isActive: options.isActive ?? (async () => true),
    recordUsage: options.recordUsage,
  } : undefined);
  const upstream = vi.fn<typeof fetch>(options.fetch ?? (async () => new Response("data: completed\n\n", {
    headers: { "content-type": "text/event-stream" },
  })));
  await registerSubstrateCodexGateway(app, { lane: options.lane, authorize, modelUpstream: { fetch: upstream } });
  const post = (payload: Record<string, unknown>, token = actorToken) => app.inject({
    method: "POST", url: options.lane ? "/internal/substrate/session/model/v1/responses" : `${SUBSTRATE_CODEX_GATEWAY_BASE_PATH}/responses`,
    headers: { authorization: `Bearer ${token}`, accept: "text/event-stream", "chatgpt-account-id": "injected", "x-api-key": "injected" },
    payload,
  });
  return { app, authorize, post, upstream, lines };
}

describe("Substrate native OAuth Responses route", () => {
  it.each(["cancel", "abort", "close"] as const)("retains only the last complete provider snapshot on stream %s", async end => {
    const usage = vi.fn(async (_usage: ReviewModelUsage) => undefined);
    const miss = vi.fn();
    const stream = observeReviewModelUsage(true, usage, miss);
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();
    const frame = (tokens: number) => `data: ${JSON.stringify({
      type: "response.in_progress",
      response: { id: "resp_partial", usage: { input_tokens: 8, output_tokens: tokens } },
    })}\n\n`;
    const bytes = new TextEncoder().encode(frame(1) + frame(3) + frame(-1) + frame(99).trimEnd());
    const [, first] = await Promise.all([writer.write(bytes), reader.read()]);
    expect(first.value).toEqual(bytes);
    expect(usage).not.toHaveBeenCalled();
    if (end === "cancel") await reader.cancel();
    else if (end === "abort") await writer.abort();
    else await writer.close();
    expect(usage).toHaveBeenCalledTimes(1);
    expect(usage).toHaveBeenCalledWith(expect.objectContaining({
      responseId: "resp_partial", inputTokens: 8, outputTokens: 3, totalTokens: 11,
    }), false);
    expect(miss).not.toHaveBeenCalled();
  });

  it("prefers the final cancelled usage, and records no estimate when usage was missing", async () => {
    const body = (usage?: number) => [
      ["response.in_progress", 1], ["response.cancelled", 5],
    ].map(([type, output]) => `data: ${JSON.stringify({
      type, response: { id: "resp_cancelled", usage: usage ? { input_tokens: usage, output_tokens: output } : null },
    })}\n\n`).join("");
    for (const input of [9, undefined]) {
      const recordUsage = vi.fn(async (_usage: ReviewModelUsage) => undefined);
      const { app, post, lines } = await gateway({
        recordUsage,
        fetch: async () => new Response(body(input), { headers: { "content-type": "text/event-stream" } }),
      });
      try {
        expect((await post({ model, stream: true })).body).toBe(body(input));
        if (input) {
          expect(recordUsage).toHaveBeenCalledTimes(1);
          expect(recordUsage).toHaveBeenCalledWith(expect.objectContaining({ totalTokens: 14 }));
        } else {
          expect(recordUsage).not.toHaveBeenCalled();
          expect(usageDiagnostics(lines)).toEqual([{ msg: missed, reason: "usage_missing" }]);
        }
      } finally { await app.close(); }
    }
  });

  it("keeps a local refusal in the server log only", async () => {
    const lines: string[] = [];
    const app = Fastify({ logger: { level: "warn", stream: { write(line: string) { lines.push(line); } } } });
    const upstream = vi.fn<typeof fetch>();
    await registerSubstrateCodexGateway(app, {
      async authorize(_token, _signal, denied) {
        denied?.("oauth_refresh_rejected", "task-1");
        return undefined;
      },
      modelUpstream: { fetch: upstream },
    });
    try {
      const reply = await app.inject({
        method: "POST", url: SUBSTRATE_CODEX_GATEWAY_BASE_PATH + "/responses",
        headers: { authorization: "Bearer " + actorToken }, payload: { model, input: "private-input" },
      });
      expect(reply.statusCode).toBe(401);
      expect(reply.body).toBe('{"error":"Invalid gateway credential"}');
      expect(lines.map(line => JSON.parse(line))).toEqual([expect.objectContaining({
        reason: "oauth_refresh_rejected", taskId: "task-1",
      })]);
      expect(lines.join("")).not.toContain(actorToken);
      expect(lines.join("")).not.toContain("private-input");
      expect(upstream).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it("forwards only the bound model using server-held credentials on the fixed endpoint", async () => {
    const { app, post, upstream } = await gateway();
    try {
      const result = await post({ model, input: "hello", stream: true, store: true });
      expect(result.statusCode).toBe(200);
      expect(result.body).toBe("data: completed\n\n");
      const [url, request] = upstream.mock.calls[0]!;
      expect(url).toBe("https://chatgpt.com/backend-api/codex/responses");
      expect(request?.redirect).toBe("error");
      expect(request?.headers).toEqual({
        authorization: `Bearer ${bearer}`, "chatgpt-account-id": accountId,
        "content-type": "application/json", accept: "text/event-stream",
      });
      expect(JSON.parse(Buffer.from(request?.body as Uint8Array).toString("utf8"))).toEqual({
        model, input: "hello", stream: true, store: false,
      });
    } finally { await app.close(); }
  });

  it.each([
    ["content_type", "application/vnd.private-data", "private-data"],
    ["invalid_json", "application/json", "private-data"],
    ["no_terminal", "text/event-stream", "data: [DONE]\n\n"],
    ["response_id_missing", "application/json", '{"status":"completed"}'],
    ["response_id_format", "text/event-stream", 'data: {"type":"response.completed","response":{"id":"private-data"}}\n\n'.repeat(2)],
    ["usage_missing", "application/json", '{"status":"completed","id":"resp_private-data"}'],
    ["token_counts", "application/json", '{"status":"completed","id":"resp_private-data","usage":{"input_tokens":-1}}'],
    ["total_mismatch", "application/json", '{"status":"completed","id":"resp_private-data","usage":{"input_tokens":1,"output_tokens":1,"total_tokens":3}}'],
  ])("emits one bounded %s signal, keeping provider data out of logs and accounting", async (reason, contentType, body) => {
    const recordUsage = vi.fn(async () => undefined);
    const { app, post, lines } = await gateway({
      recordUsage, fetch: async () => new Response(body, { headers: { "content-type": contentType } }),
    });
    try {
      const result = await post({ model, input: "private-data" });
      expect(result.statusCode).toBe(200);
      expect(result.body).toBe(body);
      expect(recordUsage).not.toHaveBeenCalled();
      expect(usageDiagnostics(lines)).toEqual([{ msg: missed, reason }]);
    } finally { await app.close(); }
  });

  it("does not report a missed frame when a later frame supplies usage, and bounds write failures", async () => {
    const body = 'data: {"type":"response.completed","response":{}}\n\n' +
      'data: {"type":"response.completed","response":{"id":"resp_1","usage":{"input_tokens":1,"output_tokens":2}}}\n\n'.repeat(2);
    for (const fail of [true, false]) {
      const { app, post, lines } = await gateway({
        recordUsage: async () => { if (fail) throw new Error("sensitive failure"); },
        fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
      });
      try {
        expect((await post({ model })).body).toBe(body);
        expect(usageDiagnostics(lines)).toEqual(fail ? [{ msg: failed, reason: "write_failed" }] : []);
      } finally { await app.close(); }
    }
  });

  it("records terminal upstream SSE usage across streamed chunks without changing the response", async () => {
    const recordUsage = vi.fn<(usage: ReviewModelUsage) => Promise<void>>(async () => undefined);
    const response = {
      id: "resp_completed", model: "resolved-model-001",
      usage: { input_tokens: 12, output_tokens: 9, total_tokens: 21, input_tokens_details: { cached_tokens: 2 } },
    };
    const sse = [
      `data: ${JSON.stringify({ type: "response.in_progress", response })}\r\n\r\n`,
      `data: ${JSON.stringify({ type: "response.completed", response })}\r\n\r\n`,
      `data: ${JSON.stringify({ type: "response.failed", response: { ...response, id: "resp_failed", model: undefined } })}\r\n\r\n`,
      `data: ${JSON.stringify({ type: "response.incomplete", response: { ...response, id: "resp_incomplete" } })}\r\n\r\n`,
    ].join("");
    const bytes = new TextEncoder().encode(sse);
    const { app, post } = await gateway({
      recordUsage,
      fetch: async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          for (let offset = 0; offset < bytes.length; offset += 19) controller.enqueue(bytes.slice(offset, offset + 19));
          controller.close();
        },
      }), { headers: { "content-type": "text/event-stream; charset=utf-8" } }),
    });
    try {
      const result = await post({ model, stream: true, usage: { input_tokens: 999 } });
      expect(result.statusCode).toBe(200);
      expect(result.body).toBe(sse);
      expect(recordUsage.mock.calls).toEqual([
        [{ responseId: "resp_completed", model: response.model, inputTokens: 12, outputTokens: 9, cachedInputTokens: 2, totalTokens: 21 }],
        [{ responseId: "resp_failed", model: undefined, inputTokens: 12, outputTokens: 9, cachedInputTokens: 2, totalTokens: 21 }],
        [{ responseId: "resp_incomplete", model: response.model, inputTokens: 12, outputTokens: 9, cachedInputTokens: 2, totalTokens: 21 }],
      ]);
    } finally { await app.close(); }
  });

  it("rejects an invalid Actor, model substitution and revoked lease before forwarding", async () => {
    const { app, post, upstream } = await gateway({ isActive: async () => false });
    try {
      expect((await post({ model }, "synthetic.other.jwt")).statusCode).toBe(401);
      expect((await post({ model: "different" })).statusCode).toBe(403);
      expect((await post({ model })).statusCode).toBe(403);
      expect(upstream).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it("aborts an in-flight upstream call after the Actor loses its lease", async () => {
    const isActive = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(true).mockResolvedValue(false);
    let observedAbort = false;
    const recordUsage = vi.fn(async () => undefined);
    const { app, post, upstream } = await gateway({
      isActive, recordUsage,
      fetch: async (_url, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          observedAbort = true;
          reject(init.signal?.reason);
        }, { once: true });
      }),
    });
    try {
      const result = await post({ model, stream: true });
      expect(upstream).toHaveBeenCalledOnce();
      expect(observedAbort).toBe(true);
      expect(recordUsage).not.toHaveBeenCalled();
      expect(result.statusCode).toBe(403);
    } finally { await app.close(); }
  });
});

it("stops pending gateway admission on server close and never calls a model", async () => {
  const app = Fastify();
  let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const upstream = vi.fn<typeof fetch>();
  await registerSubstrateCodexGateway(app, {
    async authorize(_token, cancellation) {
      if (!cancellation) throw new Error("Missing request lifetime");
      entered();
      await new Promise<void>(resolve => cancellation.addEventListener("abort", () => resolve(), { once: true }));
      return undefined;
    },
    modelUpstream: { fetch: upstream },
  });
  const response = app.inject({
    method: "POST", url: `${SUBSTRATE_CODEX_GATEWAY_BASE_PATH}/responses`,
    headers: { authorization: `Bearer ${actorToken}` }, payload: { model },
  }).then(reply => reply.statusCode);
  await ready;
  await app.close();
  expect(await response).toBe(401);
  expect(upstream).not.toHaveBeenCalled();
});

describe("native review usage for streamed Responses with a generic media type", () => {
  const response = {
    id: "resp_1", status: "completed",
    usage: { input_tokens: 17, output_tokens: 3, total_tokens: 20, input_tokens_details: { cached_tokens: 4 } },
  };
  const data = JSON.stringify({ type: "response.completed", response });
  const terminal = `data: ${data}\r\n\r\n`;

  it.each([undefined, "text/plain; charset=utf-8", "application/octet-stream", "Text/Event-Stream; charset=UTF-8"])(
    "relays original bytes and accepts only a complete upstream terminal frame (%s)", async contentType => {
      const recordUsage = vi.fn(async () => undefined);
      const metadata = JSON.stringify({ type: "codex.response.metadata", response });
      const wire = ': keepalive\r\n\r\ndata: {"type":"response.created"}\r\n\r\n' +
        `event: codex.response.metadata\r\ndata: ${metadata}\r\n\r\n` +
        "event: response.completed\r\n" + terminal + "data: [DONE]\n\n";
      const bytes = new TextEncoder().encode(wire);
      const { app, post, lines, upstream } = await gateway({
        recordUsage,
        fetch: async () => new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3));
            controller.close();
          },
        }), { headers: contentType ? { "content-type": contentType } : {} }),
      });
      try {
        const result = await post({ model, stream: true, usage: { input_tokens: 999 } });
        expect(result.statusCode).toBe(200);
        expect(result.body).toBe(wire);
        expect(upstream.mock.calls[0]?.[1]?.redirect).toBe("error");
        expect(recordUsage.mock.calls).toEqual([[{
          responseId: response.id, inputTokens: 17, outputTokens: 3, totalTokens: 20, cachedInputTokens: 4,
        }]]);
        expect(usageDiagnostics(lines)).toEqual([]);
      } finally { await app.close(); }
    },
  );

  it.each([
    { label: "not streaming", stream: false },
    { label: "string flag", stream: "true" },
    { label: "session", lane: "session" as const },
    { label: "HTML", mime: "text/html" },
    { label: "unknown format", mime: "application/vnd.private-data" },
    { label: "embedded text", wire: "private-data\n\n" + terminal },
    { label: "prefixed error", wire: "data: {\"error\":\"private-data\"}\n\n" + terminal },
    { label: "JSON without SSE", wire: JSON.stringify(response) },
    { label: "terminated stream", wire: "data: [DONE]\n\n" + terminal },
    { label: "metadata mislabeled as a terminal", wire: "event: codex.response.metadata\n" + terminal },
    { label: "untrusted mismatch", wire: "event: response.created\n" + terminal },
    { label: "open frame", wire: terminal.trimEnd() },
    { label: "unknown ID", wire: terminal.replace("resp_1", "private-data") },
    { label: "invalid total", wire: terminal.replace('"total_tokens":20', '"total_tokens":99') },
    { label: "error response", status: 500 },
  ])("skips $label", async ({ stream = true, lane, mime = "text/plain", wire = terminal, status = 200 }) => {
    const recordUsage = vi.fn(async () => undefined);
    const { app, post, lines } = await gateway({
      lane, recordUsage,
      fetch: async () => new Response(wire, { status, headers: { "content-type": mime } }),
    });
    try {
      const result = await post({ model, stream, usage: response.usage });
      expect(result.statusCode).toBe(status);
      if (status === 200) expect(result.body).toBe(wire);
      expect(recordUsage).not.toHaveBeenCalled();
      expect(usageDiagnostics(lines).length).toBeLessThanOrEqual(1);
      if (!lane && status === 200 && (stream !== true || mime !== "text/plain")) {
        expect(lines.map(line => JSON.parse(line)).find(item => item.msg === missed)).toMatchObject({
          reason: "content_type", requestStream: stream === true,
          mediaKind: mime === "text/html" ? "html" : mime === "text/plain" ? "plain" : "other",
        });
      }
    } finally { await app.close(); }
  });
});
