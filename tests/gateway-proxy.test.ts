import Fastify from "fastify";
import dns, { type LookupAddress } from "node:dns";
import { EventEmitter } from "node:events";
import http, { type RequestListener } from "node:http";
import net, { type AddressInfo, type LookupFunction, type NetConnectOpts, type Socket, type TcpNetConnectOpts } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { readJsonBody, registerGatewayProxy, safeFetch, waitForDrainOrClose } from "../apps/server/src/http/gateway-proxy.ts";
import { encryptCustomProviderSecret } from "../apps/server/src/custom-provider.ts";
import { createProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

const KEY = Buffer.alloc(32, 3);

let app: ReturnType<typeof Fastify> | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function buildApp(fetcher: typeof fetch) {
  const store = new InMemoryStore();
  const credential = await store.createCredential({
    method: "openai_chat_as_anthropic",
    label: "Bridged",
    ownerGitlabUserId: 1,
    ownerUsername: "alice",
    encryptedMaterial: encryptCustomProviderSecret({ baseUrl: "https://upstream.example/v1", apiKey: "secret-key" }, KEY),
  });
  app = Fastify();
  const tokens = createProxyTaskTokenService(store);
  const { token } = await tokens.issue({ taskId: "task-1", credentialId: credential.id });
  await registerGatewayProxy(app, { store, encryptionKey: KEY, fetcher, taskTokens: tokens });
  await app.ready();
  return { app, credentialId: credential.id, token };
}

/**
 * A public-looking upstream for the safeFetch cases, without touching the
 * public network (CI egress is unreliable and must not decide a unit test).
 *
 * `dns.lookup` is stubbed so PUBLIC_LOOKALIKE_HOST resolves to a public
 * documentation address (TEST-NET-3, never routable). safeFetch's own guarded
 * lookup runs unchanged against that answer — so the real isBlockedAddress
 * decision is exercised on a non-loopback, non-link-local address. Only after
 * the guard has approved it is that one socket rerouted to a local server,
 * which then controls when headers and body are sent. Every other hostname
 * and connection passes straight through to the real implementations.
 */
const PUBLIC_LOOKALIKE_HOST = "upstream.public-lookalike.example";
const PUBLIC_LOOKALIKE_ADDRESS = "203.0.113.10";

type LookalikeContext = {
  url: string;
  seen: { guardedAddresses: string[]; hostHeaders: string[]; port: number };
};

async function withPublicLookalike(
  handler: RequestListener,
  run: (context: LookalikeContext) => Promise<void>,
): Promise<void> {
  const seen: LookalikeContext["seen"] = { guardedAddresses: [], hostHeaders: [], port: 0 };
  const server = http.createServer((request, response) => {
    seen.hostHeaders.push(request.headers.host ?? "");
    handler(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  seen.port = (server.address() as AddressInfo).port;

  const realLookup = dns.lookup;
  const lookupSpy = vi.spyOn(dns, "lookup").mockImplementation(((...args: unknown[]) => {
    if (args[0] !== PUBLIC_LOOKALIKE_HOST) {
      return (realLookup as (...rest: unknown[]) => void).apply(dns, args);
    }
    const callback = args[args.length - 1] as (error: null, addresses: LookupAddress[]) => void;
    process.nextTick(() => callback(null, [{ address: PUBLIC_LOOKALIKE_ADDRESS, family: 4 }]));
  }) as unknown as typeof dns.lookup);

  const realConnect = net.connect;
  const connectSpy = vi.spyOn(net, "connect").mockImplementation(((...args: unknown[]) => {
    const options = args[0] as TcpNetConnectOpts | undefined;
    const guardedLookup = typeof options === "object" && options?.host === PUBLIC_LOOKALIKE_HOST ? options.lookup : undefined;
    if (!options || !guardedLookup) {
      return (realConnect as (...rest: unknown[]) => Socket).apply(net, args);
    }
    const rerouted: LookupFunction = (hostname, lookupOptions, callback) => {
      guardedLookup(hostname, lookupOptions, (error, addresses, family) => {
        if (error) return callback(error, addresses, family);
        seen.guardedAddresses.push(...(Array.isArray(addresses) ? addresses.map((entry) => entry.address) : [addresses]));
        if (Array.isArray(addresses)) return callback(null, [{ address: "127.0.0.1", family: 4 }]);
        callback(null, "127.0.0.1", 4);
      });
    };
    return (realConnect as (connectOptions: NetConnectOpts) => Socket).call(net, { ...options, lookup: rerouted });
  }) as unknown as typeof net.connect);

  try {
    await run({ url: `http://${PUBLIC_LOOKALIKE_HOST}:${seen.port}/v1/chat/completions`, seen });
  } finally {
    lookupSpy.mockRestore();
    connectSpy.mockRestore();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("gateway proxy (openai_chat_as_anthropic bridge)", () => {
  it("translates an Anthropic request into OpenAI shape, forwards it, and translates the response back", async () => {
    let capturedBody: unknown;
    const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body));
      expect(url).toBe("https://upstream.example/v1/chat/completions");
      expect((init?.headers as Record<string, string>).authorization).toBe("Bearer secret-key");
      return new Response(JSON.stringify({
        id: "chatcmpl-1",
        model: "gpt-4o",
        choices: [{ message: { role: "assistant", content: "hi there" }, finish_reason: "stop" }],
      }), { status: 200 });
    }) as typeof fetch;
    const { app: instance, credentialId, token } = await buildApp(fetcher);

    const response = await instance.inject({
      method: "POST",
      url: `/proxy/gateway/${credentialId}/v1/messages`,
      headers: { "x-api-key": token },
      payload: { model: "gpt-4o", max_tokens: 100, messages: [{ role: "user", content: "hello" }] },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.content).toEqual([{ type: "text", text: "hi there" }]);
    expect(capturedBody).toEqual({ model: "gpt-4o", messages: [{ role: "user", content: "hello" }], max_tokens: 100 });
  });

  it("rejects a request with no x-api-key, without ever calling the upstream", async () => {
    const fetcher = (async () => {
      throw new Error("must not be called");
    }) as typeof fetch;
    const { app: instance, credentialId } = await buildApp(fetcher);

    const response = await instance.inject({
      method: "POST",
      url: `/proxy/gateway/${credentialId}/v1/messages`,
      payload: { model: "gpt-4o", max_tokens: 100, messages: [] },
    });
    expect(response.statusCode).toBe(401);
  });

  it("rejects a request whose x-api-key is not a valid task token", async () => {
    const fetcher = (async () => {
      throw new Error("must not be called");
    }) as typeof fetch;
    const { app: instance, credentialId } = await buildApp(fetcher);

    // Knowing the credential id alone (it appears in bindings, task
    // attribution, audit events — none of them secret) must not be enough to
    // spend this credential's upstream budget.
    const response = await instance.inject({
      method: "POST",
      url: `/proxy/gateway/${credentialId}/v1/messages`,
      headers: { "x-api-key": "someone-elses-guess" },
      payload: { model: "gpt-4o", max_tokens: 100, messages: [] },
    });
    expect(response.statusCode).toBe(401);
  });

  it("still 401s a bare credential-id probe against a non-bridged credential (does not leak which ids are bridged)", async () => {
    const store = new InMemoryStore();
    const credential = await store.createCredential({
      method: "anthropic_messages",
      label: "Direct",
      ownerGitlabUserId: 1,
      ownerUsername: "alice",
      encryptedMaterial: encryptCustomProviderSecret({ baseUrl: "https://upstream.example/v1", apiKey: "secret-key" }, KEY),
    });
    app = Fastify();
    await registerGatewayProxy(app, { store, encryptionKey: KEY });
    await app.ready();

    const response = await app.inject({
      method: "POST",
      url: `/proxy/gateway/${credential.id}/v1/messages`,
      payload: { model: "m", max_tokens: 1, messages: [] },
    });
    expect(response.statusCode).toBe(401);
  });

  it("rejects a credential that is neither the bridged method nor anthropic_messages (D-70), once authenticated", async () => {
    const store = new InMemoryStore();
    const credential = await store.createCredential({
      method: "openai_chat",
      label: "Direct",
      ownerGitlabUserId: 1,
      ownerUsername: "alice",
      encryptedMaterial: encryptCustomProviderSecret({ baseUrl: "https://upstream.example/v1", apiKey: "secret-key" }, KEY),
    });
    app = Fastify();
    const tokens = createProxyTaskTokenService(store);
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: credential.id });
    await registerGatewayProxy(app, { store, encryptionKey: KEY, taskTokens: tokens });
    await app.ready();

    const response = await app.inject({
      method: "POST",
      url: `/proxy/gateway/${credential.id}/v1/messages`,
      headers: { "x-api-key": token },
      payload: { model: "m", max_tokens: 1, messages: [] },
    });
    expect(response.statusCode).toBe(400);
  });

  it("does not cut off a stream that runs past the headers timeout once headers have arrived", async () => {
    const fetcher = (async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode(
            `data: ${JSON.stringify({ id: "c1", model: "gpt-4o", choices: [{ delta: { content: "hi" }, finish_reason: "stop" }] })}\n\n`,
          ));
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    }) as typeof fetch;
    const { app: instance, credentialId, token } = await buildApp(fetcher);

    const response = await instance.inject({
      method: "POST",
      url: `/proxy/gateway/${credentialId}/v1/messages`,
      headers: { "x-api-key": token },
      payload: { model: "gpt-4o", max_tokens: 100, messages: [{ role: "user", content: "hello" }], stream: true },
    });
    expect(response.statusCode).toBe(200);
    expect(response.payload).toContain("event: message_stop");
  });

  it("cancels the reader (and stops consuming the upstream) when the signal aborts mid-body", async () => {
    let cancelled = false;
    const chunk = new TextEncoder().encode('{"partial"');
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        // Never finishes on its own — only cancellation ends this stream,
        // exactly like an upstream that's still generating when the caller
        // gives up.
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const controller = new AbortController();
    const readPromise = readJsonBody(body, controller.signal);
    controller.abort();
    await expect(readPromise).rejects.toThrow();
    expect(cancelled).toBe(true);
  });

  it("does not read the body at all when already aborted", async () => {
    let pulled = false;
    const body = new ReadableStream<Uint8Array>({
      pull() {
        pulled = true;
      },
    });
    const controller = new AbortController();
    controller.abort();
    await expect(readJsonBody(body, controller.signal)).rejects.toThrow();
    expect(pulled).toBe(false);
  });

  it("refuses to connect when the endpoint resolves to a blocked address, even via a plausible hostname (DNS rebinding / SSRF)", async () => {
    // "localhost" is not on the console's own save-time hostname blocklist
    // check by string in this test — the point is that safeFetch does its
    // OWN resolution and rejects based on the resolved IP, independent of
    // what the console validated when the credential was created (a hostname
    // that resolved to a public IP at save time can repoint to 127.0.0.1
    // later, and normalizeProviderBaseUrl never runs again at request time).
    let caught: unknown;
    try {
      await safeFetch("http://localhost:8321/v1/chat/completions", { method: "POST" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeDefined();
    // undici wraps the dispatcher's connect error as fetch's generic
    // "fetch failed" with the real reason on .cause.
    const cause = (caught as { cause?: unknown })?.cause;
    expect(String(cause instanceof Error ? cause.message : cause)).toMatch(/blocked/);
  });

  it("safeFetch still reaches a genuinely public endpoint", async () => {
    // The point is to prove the guard isn't blocking everything
    // indiscriminately: a hostname that resolves to a public address must be
    // let through by the real guard and the request must actually go out.
    // No public network is touched — see withPublicLookalike.
    await withPublicLookalike((_request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("reached");
    }, async ({ url, seen }) => {
      const response = await safeFetch(url, { method: "GET" });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("reached");
      // The guard ran against the public address (not loopback), and the
      // request really arrived at a server with the public hostname intact.
      expect(seen.guardedAddresses).toEqual([PUBLIC_LOOKALIKE_ADDRESS]);
      expect(seen.hostHeaders).toEqual([`${PUBLIC_LOOKALIKE_HOST}:${seen.port}`]);
    });
  });

  it("safeFetch returns once headers arrive, without waiting for a slow/long-lived response body", async () => {
    // Regression: an earlier version created a per-call undici Agent and
    // called agent.close() in a `finally` around the fetch — but Agent#close
    // waits for in-flight dispatches, INCLUDING the response body, to finish.
    // For a streaming completion that stays open for minutes, that held
    // safeFetch's own promise from settling until the whole upstream stream
    // had already ended, defeating streaming entirely. The local server here
    // sends headers and a first chunk, then holds the body open until the
    // test releases it — so if safeFetch waited for the body it would never
    // settle and this case would time out, independent of network speed.
    let releaseBody!: () => void;
    const bodyReleased = new Promise<void>((resolve) => {
      releaseBody = resolve;
    });
    let bodyEnded = false;
    await withPublicLookalike((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: first\n\n");
      void bodyReleased.then(() => {
        bodyEnded = true;
        response.end("data: last\n\n");
      });
    }, async ({ url }) => {
      const response = await safeFetch(url, { method: "GET" });
      expect(response.status).toBe(200);
      expect(bodyEnded).toBe(false);
      releaseBody();
      expect(await response.text()).toBe("data: first\n\ndata: last\n\n");
      expect(bodyEnded).toBe(true);
    });
  });

  it("waitForDrainOrClose removes all its listeners after settling on drain, close, or error, across many rounds", async () => {
    const raw = new EventEmitter() as unknown as import("node:http").ServerResponse;

    for (let round = 0; round < 50; round += 1) {
      const settled = waitForDrainOrClose(raw);
      raw.emit("drain");
      await settled;
    }
    expect(raw.listenerCount("drain")).toBe(0);
    expect(raw.listenerCount("close")).toBe(0);
    expect(raw.listenerCount("error")).toBe(0);

    const settledOnClose = waitForDrainOrClose(raw);
    raw.emit("close");
    await settledOnClose;
    expect(raw.listenerCount("drain")).toBe(0);
    expect(raw.listenerCount("close")).toBe(0);
    expect(raw.listenerCount("error")).toBe(0);
  });

  it("waitForDrainOrClose resolves immediately (never hangs) when the response is already destroyed before it's called", () => {
    // Regression: `close` fires at most once. If the client disconnected
    // between `write()` returning false and this function being called, the
    // event is already gone — registering listeners afterwards would wait
    // forever for an event that will never fire again.
    const raw = new EventEmitter() as unknown as import("node:http").ServerResponse;
    (raw as unknown as { destroyed: boolean }).destroyed = true;
    return expect(waitForDrainOrClose(raw)).resolves.toBeUndefined();
  });

  it("cancels the upstream error response body instead of leaving it for undici to keep draining", async () => {
    let cancelled = false;
    const errorBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        // Never finishes on its own — like a slow/unbounded error body from
        // a struggling upstream.
        controller.enqueue(new TextEncoder().encode("still writing error details..."));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetcher = (async () => new Response(errorBody, { status: 500 })) as typeof fetch;
    const { app: instance, credentialId, token } = await buildApp(fetcher);

    const response = await instance.inject({
      method: "POST",
      url: `/proxy/gateway/${credentialId}/v1/messages`,
      headers: { "x-api-key": token },
      payload: { model: "gpt-4o", max_tokens: 100, messages: [] },
    });
    expect(response.statusCode).toBe(500);
    expect(cancelled).toBe(true);
  });
});
