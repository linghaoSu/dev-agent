import Fastify from "fastify";
import { randomBytes } from "node:crypto";
import dns, { type LookupAddress } from "node:dns";
import { mkdtemp, rm } from "node:fs/promises";
import http, { type RequestListener } from "node:http";
import net, { type AddressInfo, type LookupFunction, type NetConnectOpts, type Socket, type TcpNetConnectOpts } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";

import { createServerApp } from "../apps/server/src/app.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { encryptCustomProviderSecret } from "../apps/server/src/custom-provider.ts";
import { registerGatewayProxy } from "../apps/server/src/http/gateway-proxy.ts";
import { createProxyTaskTokenService, PROXY_TASK_TOKEN_PREFIX } from "../apps/server/src/proxy-task-token.ts";
import { hashToken, type SessionManager } from "../apps/server/src/session.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { TaskLaunchGate } from "../apps/server/src/task-launch-request.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";

/**
 * phase 2 2.8 N6: the gateway route's OpenAI-shaped pass-through endpoints. Same authentication as /v1/messages (the
 * bound per-task token as `Authorization: Bearer`), checked before the method; the upstream is
 * the credential's baseUrl plus a fixed path through safeFetch; only allow-listed headers cross either way.
 *
 * Synthetic placeholders only: no value in this file is a real secret.
 */
const KEY = Buffer.alloc(32, 9);
const REAL_KEY = "synthetic-upstream-gateway-key";
const REFUSED = { error: "Invalid gateway credential" };

const ENDPOINTS = [
  { route: "/v1/chat/completions", upstreamPath: "/chat/completions", method: "openai_chat", other: "openai_responses",
    wrongMethod: "此凭证不是 OpenAI Chat 兼容网关" },
  { route: "/v1/responses", upstreamPath: "/responses", method: "openai_responses", other: "openai_chat",
    wrongMethod: "此凭证不是 OpenAI Responses 兼容网关" },
] as const;
type Endpoint = (typeof ENDPOINTS)[number];
type GatewayMethod = "openai_chat" | "openai_responses" | "openai_chat_as_anthropic" | "anthropic_messages";

let closeApp: (() => Promise<void>) | undefined;
let workDir: string | undefined;

afterEach(async () => {
  await closeApp?.();
  closeApp = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (workDir) await rm(workDir, { recursive: true, force: true });
  workDir = undefined;
});

function credential(store: InMemoryStore, method: GatewayMethod, baseUrl = "https://upstream.example/v1", apiKey = REAL_KEY) {
  return store.createCredential({
    method,
    label: method,
    ownerGitlabUserId: 1,
    ownerUsername: "alice",
    encryptedMaterial: encryptCustomProviderSecret({ baseUrl, apiKey }, KEY),
  });
}

type UpstreamFn = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;
type Upstream = Mock<UpstreamFn>;

/** The route with an injected upstream and the real token service over an in-memory store. */
async function route(options: { upstream?: Upstream; real?: boolean; baseUrl?: string } = {}) {
  const store = new InMemoryStore();
  const tokens = createProxyTaskTokenService(store);
  const upstream: Upstream = options.upstream ?? vi.fn<UpstreamFn>(async () => new Response(JSON.stringify({ id: "x" }), {
    status: 200, headers: { "content-type": "application/json" },
  }));
  const app = Fastify();
  await registerGatewayProxy(app, {
    store, encryptionKey: KEY, taskTokens: tokens,
    ...(options.real ? {} : { fetcher: upstream as unknown as typeof fetch }),
  });
  await app.ready();
  closeApp = async () => { await app.close(); };
  const post = (credentialId: string, endpoint: Endpoint, headers: Record<string, string>, payload: string | Buffer = '{"model":"m","stream":false}') =>
    app.inject({ method: "POST", url: `/proxy/gateway/${credentialId}${endpoint.route}`,
      headers: { "content-type": "application/json", ...headers }, payload });
  return { app, store, tokens, upstream, post };
}

describe.each(ENDPOINTS)("$route", (endpoint) => {
  it("passes the body through byte-exact with the real key, to baseUrl plus the fixed path, with allow-listed headers only", async () => {
    const { tokens, store, upstream, post } = await route();
    const own = await credential(store, endpoint.method);
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: own.id });
    const body = '{"model":"m",  "input":"héllo","extra":[1,2]}';

    const response = await post(own.id, endpoint, {
      authorization: `Bearer ${token}`,
      accept: "text/event-stream",
      // None of these may reach the upstream.
      "x-api-key": "client-supplied-key",
      cookie: "session=abc",
      "x-forwarded-for": "10.0.0.1",
      "openai-organization": "org-client",
    }, body);

    expect(response.statusCode).toBe(200);
    expect(upstream).toHaveBeenCalledOnce();
    const [url, init] = upstream.mock.calls[0]!;
    expect(url).toBe(`https://upstream.example/v1${endpoint.upstreamPath}`);
    expect(init!.headers).toEqual({ authorization: `Bearer ${REAL_KEY}`, "content-type": "application/json", accept: "text/event-stream" });
    expect(Buffer.from(init!.body as Uint8Array).toString("utf8")).toBe(body);
  });

  it("accepts a per-task token bound to the credential, and still sends only the real key upstream", async () => {
    const { store, tokens, upstream, post } = await route();
    const own = await credential(store, endpoint.method);
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: own.id });

    const response = await post(own.id, endpoint, { authorization: `Bearer ${token}` });

    expect(response.statusCode).toBe(200);
    const init = upstream.mock.calls[0]![1]!;
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${REAL_KEY}`);
    expect(JSON.stringify(init.headers)).not.toContain(token);
  });

  it.each([
    ["a wrong key", { authorization: "Bearer someone-elses-guess" }],
    ["the upstream key as Bearer", { authorization: `Bearer ${REAL_KEY}` }],
    ["no key at all", {}],
    ["the real key in x-api-key instead of Authorization", { "x-api-key": REAL_KEY }],
    ["the real key without the Bearer scheme", { authorization: REAL_KEY }],
  ])("refuses %s with the one 401, without calling the upstream", async (_label, headers) => {
    const { store, upstream, post } = await route();
    const own = await credential(store, endpoint.method);
    const response = await post(own.id, endpoint, headers);
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual(REFUSED);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("refuses a token bound to another credential", async () => {
    const { store, tokens, upstream, post } = await route();
    const own = await credential(store, endpoint.method);
    const other = await credential(store, endpoint.method);
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: other.id });
    const response = await post(own.id, endpoint, { authorization: `Bearer ${token}` });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual(REFUSED);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("authenticates before reading the body: an unauthenticated request is answered while its declared body is still unsent", async () => {
    const { app, store, upstream } = await route();
    const own = await credential(store, endpoint.method);
    await app.listen({ port: 0, host: "127.0.0.1" });
    const port = (app.server.address() as AddressInfo).port;

    // Headers only, declaring a body that is never sent. If authentication ran after the body is read, the server would
    // keep waiting for those bytes and never answer: the explicit deadline turns that into a failure instead of a hang.
    const request = http.request({ host: "127.0.0.1", port, method: "POST", path: `/proxy/gateway/${own.id}${endpoint.route}`,
      headers: { authorization: "Bearer someone-elses-guess", "content-type": "application/json", "content-length": "1000" } });
    request.on("error", () => undefined);
    request.flushHeaders();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const answered = await Promise.race([
        new Promise<{ status: number; body: string }>((resolve) => {
          request.once("response", (response) => {
            let body = "";
            response.setEncoding("utf8");
            response.on("data", (chunk: string) => { body += chunk; });
            response.once("end", () => resolve({ status: response.statusCode ?? 0, body }));
          });
        }),
        new Promise<never>((_resolve, reject) => {
          deadline = setTimeout(() => reject(new Error("no response before the body was sent: authentication waits for the body")), 5_000);
        }),
      ]);
      expect(answered.status).toBe(401);
      expect(JSON.parse(answered.body)).toEqual(REFUSED);
      expect(upstream).not.toHaveBeenCalled();
    } finally {
      clearTimeout(deadline);
      request.destroy();
    }
  });

  it.each([endpoint.other, "openai_chat_as_anthropic"] as const)("answers a %s credential with its own 400 once authenticated, and 401 before", async (method) => {
    const { tokens, store, upstream, post } = await route();
    const wrong = await credential(store, method);
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: wrong.id });

    const authenticated = await post(wrong.id, endpoint, { authorization: `Bearer ${token}` });
    expect(authenticated.statusCode).toBe(400);
    expect(authenticated.json()).toEqual({ error: endpoint.wrongMethod });

    // Authentication comes first, so the status code alone does not tell an unauthenticated caller the credential's kind.
    const unauthenticated = await post(wrong.id, endpoint, { authorization: "Bearer someone-elses-guess" });
    expect(unauthenticated.statusCode).toBe(401);
    expect(unauthenticated.json()).toEqual(REFUSED);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("returns only allow-listed response headers and streams an SSE body through unchanged", async () => {
    const sse = "data: {\"a\":1}\n\ndata: [DONE]\n\n";
    const upstream: Upstream = vi.fn<UpstreamFn>(async () => new Response(sse, {
      status: 200,
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache", "set-cookie": "upstream=1", "x-upstream-secret": "s" },
    }));
    const { tokens, store, post } = await route({ upstream });
    const own = await credential(store, endpoint.method);
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: own.id });

    const response = await post(own.id, endpoint, { authorization: `Bearer ${token}` }, '{"model":"m","stream":true}');

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe(sse);
    expect(response.headers["content-type"]).toBe("text/event-stream");
    expect(response.headers["cache-control"]).toBe("no-cache");
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(response.headers["x-upstream-secret"]).toBeUndefined();
  });

  it("answers an upstream error whose body cannot be read in full with its status and this route's own text, cancelling the upstream body", async () => {
    let cancelled = false;
    const upstream: Upstream = vi.fn<UpstreamFn>(async () => new Response(new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new TextEncoder().encode("upstream error details")); },
      cancel() { cancelled = true; },
    }), { status: 429 }));
    const { tokens, store, post } = await route({ upstream });
    const own = await credential(store, endpoint.method);
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: own.id });

    const response = await post(own.id, endpoint, { authorization: `Bearer ${token}` });

    expect(response.statusCode).toBe(429);
    // debt-list D-69: an endless body is read only up to its limit, then cancelled; nothing of it is relayed.
    expect(response.json()).toEqual({ error: { message: "网关返回 HTTP 429", type: null, code: null } });
    expect(cancelled).toBe(true);
  });

  it("aborts the upstream request when the client disconnects mid-stream", async () => {
    let upstreamSignal: AbortSignal | undefined;
    const upstream: Upstream = vi.fn<UpstreamFn>(async (_url, init) => {
      upstreamSignal = init!.signal!;
      const signal = upstreamSignal;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode("data: first\n\n")); },
        // Never ends on its own; errors once the route aborts the upstream request (as a real fetch body does).
        pull(controller) {
          return new Promise<void>((resolve) => {
            signal.addEventListener("abort", () => { controller.error(signal.reason); resolve(); }, { once: true });
          });
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const { tokens, app, store } = await route({ upstream });
    const own = await credential(store, endpoint.method);
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: own.id });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const port = (app.server.address() as AddressInfo).port;

    await new Promise<void>((resolve, reject) => {
      const request = http.request({ host: "127.0.0.1", port, method: "POST", path: `/proxy/gateway/${own.id}${endpoint.route}`,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } }, (response) => {
        response.once("data", () => {
          request.destroy();
          resolve();
        });
      });
      request.on("error", () => undefined);
      request.once("timeout", () => reject(new Error("no first chunk")));
      request.end('{"model":"m","stream":true}');
    });
    await vi.waitFor(() => expect(upstreamSignal?.aborted).toBe(true));
  });
});

/**
 * A public-looking upstream without touching the network (same approach as tests/gateway-proxy.test.ts): dns.lookup
 * answers a documentation address for PUBLIC_HOST so safeFetch's real guard approves it, and only then is that one
 * socket rerouted to a local server. BLOCKED_HOST resolves to loopback, which the guard must refuse.
 */
const PUBLIC_HOST = "upstream.public-lookalike.example";
const BLOCKED_HOST = "upstream.rebinds-to-loopback.example";

async function withLookalikes(handler: RequestListener, run: (baseUrl: string) => Promise<void>): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const realLookup = dns.lookup;
  vi.spyOn(dns, "lookup").mockImplementation(((...args: unknown[]) => {
    const answer = args[0] === PUBLIC_HOST ? "203.0.113.10" : args[0] === BLOCKED_HOST ? "127.0.0.1" : undefined;
    if (!answer) return (realLookup as (...rest: unknown[]) => void).apply(dns, args);
    const callback = args[args.length - 1] as (error: null, addresses: LookupAddress[]) => void;
    process.nextTick(() => callback(null, [{ address: answer, family: 4 }]));
  }) as unknown as typeof dns.lookup);
  const realConnect = net.connect;
  vi.spyOn(net, "connect").mockImplementation(((...args: unknown[]) => {
    const options = args[0] as TcpNetConnectOpts | undefined;
    const guardedLookup = typeof options === "object" && options?.host === PUBLIC_HOST ? options.lookup : undefined;
    if (!options || !guardedLookup) return (realConnect as (...rest: unknown[]) => Socket).apply(net, args);
    const rerouted: LookupFunction = (hostname, lookupOptions, callback) => {
      guardedLookup(hostname, lookupOptions, (error, addresses, family) => {
        if (error) return callback(error, addresses, family);
        if (Array.isArray(addresses)) return callback(null, [{ address: "127.0.0.1", family: 4 }]);
        callback(null, "127.0.0.1", 4);
      });
    };
    return (realConnect as (connectOptions: NetConnectOpts) => Socket).call(net, { ...options, lookup: rerouted });
  }) as unknown as typeof net.connect);
  try {
    await run(`http://${PUBLIC_HOST}:${port}/v1`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe.each(ENDPOINTS)("$route through the real safeFetch", (endpoint) => {

  it("refuses an endpoint whose hostname resolves to a blocked address, answering 502", async () => {
    await withLookalikes((_request, response) => { response.end("must not be reached"); }, async () => {
      const { tokens, store, post } = await route({ real: true });
      const own = await credential(store, endpoint.method, `http://${BLOCKED_HOST}/v1`);
      const { token } = await tokens.issue({ taskId: "task-1", credentialId: own.id });
      const response = await post(own.id, endpoint, { authorization: `Bearer ${token}` });
      expect(response.statusCode).toBe(502);
      expect(response.json().error).toMatch(/^无法连接网关：/);
      expect(response.body).not.toContain(REAL_KEY);
    });
  });

  it("refuses to follow an upstream redirect (towards an internal address), answering 502", async () => {
    const internalHits: string[] = [];
    await withLookalikes((request, response) => {
      if (request.url?.startsWith("/internal")) {
        internalHits.push(request.url);
        response.end("internal");
        return;
      }
      response.writeHead(302, { location: `http://127.0.0.1:${(request.socket.localPort ?? 0)}/internal` });
      response.end();
    }, async (baseUrl) => {
      const { tokens, store, post } = await route({ real: true });
      const own = await credential(store, endpoint.method, baseUrl);
      const { token } = await tokens.issue({ taskId: "task-1", credentialId: own.id });
      const response = await post(own.id, endpoint, { authorization: `Bearer ${token}` });
      expect(response.statusCode).toBe(502);
      expect(internalHits).toEqual([]);
    });
  });
});

/**
 * debt-list D-69: a non-2xx upstream answer reaches the agent as the OpenAI error envelope with only message, type and
 * code (redacted, bounded) and the retry advice headers. codex reads error.type / error.code / error.message and
 * Retry-After; opencode reads error.message, codes, retry-after-ms then Retry-After.
 */
const SHAPED_TOKEN = `${PROXY_TASK_TOKEN_PREFIX}${"A".repeat(43)}`;
const upstreamError = (status: number, body: unknown, headers: Record<string, string> = {}): Upstream =>
  vi.fn<UpstreamFn>(async () => new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status, headers: { "content-type": "application/json", ...headers } }));

describe.each(ENDPOINTS)("$route upstream errors (D-69)", (endpoint) => {

  it("never relays a real key shorter than the shared redactor's minimum to a client holding a per-task token", async () => {
    const shortKey = "sk-short";
    const { store, tokens, post } = await route({ upstream: upstreamError(401, {
      error: { message: `Invalid key ${shortKey}`, type: `bad ${shortKey}`, code: shortKey } }) });
    const own = await credential(store, endpoint.method, undefined, shortKey);
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: own.id });

    const response = await post(own.id, endpoint, { authorization: `Bearer ${token}` });

    expect(response.statusCode).toBe(401);
    expect(response.body).not.toContain(shortKey);
    expect(response.json().error.message).toBe("Invalid key [REDACTED]");
  });

  it("redacts a short real key also in its URL-encoded form", async () => {
    const shortKey = "k/y+z=1";
    const { store, tokens, post } = await route({ upstream: upstreamError(401, {
      error: { message: `Bad key at https://up.example/v1?key=${encodeURIComponent(shortKey)} (${shortKey})` } }) });
    const own = await credential(store, endpoint.method, undefined, shortKey);
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: own.id });

    const response = await post(own.id, endpoint, { authorization: `Bearer ${token}` });

    expect(response.json().error.message).toBe("Bad key at https://up.example/v1?key=[REDACTED] ([REDACTED])");
    expect(response.body).not.toContain(encodeURIComponent(shortKey));
  });

  it("drops a numeric code and retry headers that echo an all-digit real key", async () => {
    const digitKey = "123456789";
    const { store, tokens, post } = await route({ upstream: upstreamError(429, { error: { message: "slow down", code: 123456789 } },
      { "retry-after": digitKey, "retry-after-ms": digitKey }) });
    const own = await credential(store, endpoint.method, undefined, digitKey);
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: own.id });

    const response = await post(own.id, endpoint, { authorization: `Bearer ${token}` });

    expect(response.statusCode).toBe(429);
    expect(response.json()).toEqual({ error: { message: "slow down", type: null, code: null } });
    expect(response.headers["retry-after"]).toBeUndefined();
    expect(response.headers["retry-after-ms"]).toBeUndefined();
    expect(response.body).not.toContain(digitKey);
  });

  it("answers with the status and retry advice when the error body stalls, after its own deadline", async () => {
    let cancelled = false;
    const upstream: Upstream = vi.fn<UpstreamFn>(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode('{"error":{"message":"slow')); },
      pull() { return new Promise<void>(() => undefined); }, // never sends the rest
      cancel() { cancelled = true; },
    }), { status: 429, headers: { "content-type": "application/json", "retry-after": "5" } }));
    const { tokens, store, post } = await route({ upstream });
    const own = await credential(store, endpoint.method);
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: own.id });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = post(own.id, endpoint, { authorization: `Bearer ${token}` });
      let settled = false;
      void pending.then(() => { settled = true; }, () => { settled = true; });
      for (let step = 0; step < 30 && !settled; step += 1) await vi.advanceTimersByTimeAsync(1_000);
      const response = await pending;

      expect(response.statusCode).toBe(429);
      expect(response.json()).toEqual({ error: { message: "网关返回 HTTP 429", type: null, code: null } });
      expect(response.headers["retry-after"]).toBe("5");
      expect(cancelled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("relays only message, type and code, redacting the real key, the presented token and any per-task token shape", async () => {
    const holder: { token?: string } = {};
    const upstream: Upstream = vi.fn<UpstreamFn>(async () => new Response(JSON.stringify({
      error: { message: `Rate limited for key ${REAL_KEY}; you sent ${holder.token}; also ${SHAPED_TOKEN}`, type: "rate_limit_error",
        code: "rate_limit_exceeded", param: null, echoed_prompt: "the user's prompt" },
      request_echo: { authorization: `Bearer ${REAL_KEY}` },
    }), { status: 429, headers: { "content-type": "application/json", "retry-after": "7", "retry-after-ms": "6500",
      "x-request-id": "req-1", "set-cookie": "a=b" } }));
    const { store, tokens, post } = await route({ upstream });
    const own = await credential(store, endpoint.method);
    holder.token = (await tokens.issue({ taskId: "task-1", credentialId: own.id })).token;

    const response = await post(own.id, endpoint, { authorization: `Bearer ${holder.token}` });

    expect(response.statusCode).toBe(429);
    const body = response.json();
    expect(Object.keys(body)).toEqual(["error"]);
    expect(Object.keys(body.error).sort()).toEqual(["code", "message", "type"]);
    expect(body.error.type).toBe("rate_limit_error");
    expect(body.error.code).toBe("rate_limit_exceeded");
    expect(body.error.message).toMatch(/^Rate limited for key /);
    for (const secret of [REAL_KEY, holder.token, SHAPED_TOKEN, "the user's prompt"]) expect(response.body).not.toContain(secret);
    expect(response.headers["retry-after"]).toBe("7");
    expect(response.headers["retry-after-ms"]).toBe("6500");
    expect(response.headers["x-request-id"]).toBeUndefined();
    expect(response.headers["set-cookie"]).toBeUndefined();
  });

  it("bounds each field, keeps a numeric code, and passes an HTTP-date Retry-After", async () => {
    const date = "Wed, 21 Oct 2026 07:28:00 GMT";
    const { tokens, store, post } = await route({ upstream: upstreamError(503, { error: { message: "x".repeat(5_000), type: "t".repeat(500), code: 503 } },
      { "retry-after": date }) });
    const own = await credential(store, endpoint.method);
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: own.id });

    const response = await post(own.id, endpoint, { authorization: `Bearer ${token}` });

    expect(response.statusCode).toBe(503);
    expect(response.json().error.message).toHaveLength(2_000);
    expect(response.json().error.type).toHaveLength(128);
    expect(response.json().error.code).toBe(503);
    expect(response.headers["retry-after"]).toBe(date);
  });

  it.each([
    ["a non-JSON body", "<html>Bad Gateway</html>", {}],
    ["a JSON body without an error", { detail: "nope" }, {}],
    ["malformed retry advice", { error: "plain string error" }, { "retry-after": "5; rm -rf /", "retry-after-ms": "soon" }],
  ] as const)("falls back safely on %s", async (name, body, headers) => {
    const { tokens, store, post } = await route({ upstream: upstreamError(502, body, headers) });
    const own = await credential(store, endpoint.method);
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: own.id });

    const response = await post(own.id, endpoint, { authorization: `Bearer ${token}` });

    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({ error: { message: name === "malformed retry advice" ? "plain string error" : "网关返回 HTTP 502", type: null, code: null } });
    expect(response.headers["retry-after"]).toBeUndefined();
    expect(response.headers["retry-after-ms"]).toBeUndefined();
  });
});

/**
 * debt-list D-70: /v1/messages passes an `anthropic_messages` credential's requests through as they are, with the real key
 * added by the server as x-api-key; the openai_chat_as_anthropic bridge is unchanged (tests/gateway-proxy.test.ts).
 */
describe("/v1/messages for an anthropic_messages credential (D-70)", () => {
  const messages = async (options: Parameters<typeof route>[0] = {}) => {
    const { app, store, tokens, upstream } = await route(options);
    const post = (credentialId: string, headers: Record<string, string>, payload: unknown = { model: "m", max_tokens: 1, messages: [] }) =>
      app.inject({ method: "POST", url: `/proxy/gateway/${credentialId}/v1/messages`, headers, payload: payload as object });
    return { store, tokens, upstream, post };
  };

  it("forwards to baseUrl/messages with the real key and allow-listed headers only, and streams the answer back", async () => {
    const sse = "event: message_start\ndata: {}\n\n";
    const upstream: Upstream = vi.fn<UpstreamFn>(async () => new Response(sse, { status: 200,
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache", "set-cookie": "a=b" } }));
    const { tokens, store, post } = await messages({ upstream });
    const own = await credential(store, "anthropic_messages");
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: own.id });
    const payload = { model: "claude-x", max_tokens: 10, stream: true, messages: [{ role: "user", content: "héllo" }] };

    const response = await post(own.id, { "x-api-key": token, "anthropic-version": "2023-06-01", "anthropic-beta": "tools-2024",
      accept: "text/event-stream", authorization: "Bearer client-supplied", cookie: "session=abc", "x-forwarded-for": "10.0.0.1" }, payload);

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe(sse);
    expect(response.headers["content-type"]).toBe("text/event-stream");
    expect(response.headers["set-cookie"]).toBeUndefined();
    const [url, init] = upstream.mock.calls[0]!;
    expect(url).toBe("https://upstream.example/v1/messages");
    expect(init!.headers).toEqual({ "x-api-key": REAL_KEY, "content-type": "application/json", "anthropic-version": "2023-06-01",
      "anthropic-beta": "tools-2024", accept: "text/event-stream" });
    expect(Buffer.from(init!.body as Uint8Array).toString("utf8")).toBe(JSON.stringify(payload));
  });

  it.each([
    ["/anthropic", "/claude", "/anthropic/v1/messages"],
    ["/anthropic/v1", "/claude", "/anthropic/v1/messages"],
    ["/custom/anthropic", "", "/custom/anthropic/messages"],
  ])("forwards the stored path %s with the proxy route suffix %s", async (basePath, clientPath, upstreamPath) => {
    const { app, store, tokens, upstream } = await route();
    const own = await credential(store, "anthropic_messages", `https://upstream.example${basePath}`);
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: own.id });

    const response = await app.inject({
      method: "POST",
      url: `/proxy/gateway/${own.id}${clientPath}/v1/messages`,
      headers: { "x-api-key": token },
      payload: { model: "m", max_tokens: 1, messages: [] },
    });

    expect(response.statusCode).toBe(200);
    expect(upstream.mock.calls[0]![0]).toBe(`https://upstream.example${upstreamPath}`);
  });

  it.each(["/anthropic", "/anthropic/v1"])("forwards Claude token count using the stored path %s", async (basePath) => {
    const { app, store, tokens, upstream } = await route({
      upstream: vi.fn<UpstreamFn>(async () => Response.json({ input_tokens: 17 })),
    });
    const own = await credential(store, "anthropic_messages", `https://upstream.example${basePath}`);
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: own.id });
    const payload = { model: "m", messages: [{ role: "user", content: "count this" }] };
    const url = `/proxy/gateway/${own.id}/claude/v1/messages/count_tokens?beta=true&discard=1`;

    expect((await app.inject({ method: "POST", url, headers: { "x-api-key": "wrong" }, payload })).statusCode).toBe(401);
    expect(upstream).not.toHaveBeenCalled();

    const response = await app.inject({ method: "POST", url, headers: { "x-api-key": token }, payload });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ input_tokens: 17 });
    const [upstreamUrl, init] = upstream.mock.calls[0]!;
    expect(upstreamUrl).toBe("https://upstream.example/anthropic/v1/messages/count_tokens?beta=true");
    expect(new Headers(init?.headers).get("x-api-key")).toBe(REAL_KEY);
    expect(Buffer.from(init!.body as Uint8Array).toString("utf8")).toBe(JSON.stringify(payload));
  });

  it("does not route token counting through the OpenAI bridge", async () => {
    const { app, store, tokens, upstream } = await route();
    const own = await credential(store, "openai_chat_as_anthropic");
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: own.id });
    const response = await app.inject({ method: "POST", url: `/proxy/gateway/${own.id}/claude/v1/messages/count_tokens`,
      headers: { "x-api-key": token }, payload: { model: "m", messages: [] } });

    expect(response.statusCode).toBe(404);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("forwards a request body over Fastify's 1 MiB default byte for byte (long-context requests)", async () => {
    const { tokens, store, upstream, post } = await messages();
    const own = await credential(store, "anthropic_messages");
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: own.id });
    const big = `{"model":"m","max_tokens":1,"messages":[{"role":"user","content":"${"x".repeat(3 * 1024 * 1024)}"}],  "pad":1}`;

    const response = await post(own.id, { "x-api-key": token, "content-type": "application/json" }, big);

    expect(response.statusCode).toBe(200);
    expect(Buffer.from(upstream.mock.calls[0]![1]!.body as Uint8Array).toString("utf8")).toBe(big);
  });

  it("keeps the bridge's 1 MiB request limit and refuses a body that is not JSON, without calling upstream", async () => {
    const { tokens, store, upstream, post } = await messages();
    const bridged = await credential(store, "openai_chat_as_anthropic");
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: bridged.id });

    const tooBig = await post(bridged.id, { "x-api-key": token, "content-type": "application/json" },
      `{"model":"m","messages":[],"pad":"${"x".repeat(1024 * 1024)}"}`);
    expect(tooBig.statusCode).toBe(413);
    const notJson = await post(bridged.id, { "x-api-key": token, "content-type": "application/json" }, "{not json");
    expect(notJson.statusCode).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
    // A UTF-8 BOM before the JSON is still accepted, as Fastify's JSON parser did.
    const withBom = await post(bridged.id, { "x-api-key": token, "content-type": "application/json" }, '\uFEFF{"model":"m","max_tokens":1,"messages":[]}');
    expect(withBom.statusCode).not.toBe(400);
    expect(upstream).toHaveBeenCalledOnce();
  });

  it("refuses a wrong key on a large body before reading it", async () => {
    const { store, upstream, post } = await messages();
    const own = await credential(store, "anthropic_messages");

    const response = await post(own.id, { "x-api-key": "someone-elses-guess", "content-type": "application/json" }, "x".repeat(2 * 1024 * 1024));

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual(REFUSED);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("accepts a per-task token bound to the credential, sends the real key upstream, and sets a default anthropic-version", async () => {
    const { store, tokens, upstream, post } = await messages();
    const own = await credential(store, "anthropic_messages");
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: own.id });

    const response = await post(own.id, { "x-api-key": token });

    expect(response.statusCode).toBe(200);
    expect(upstream.mock.calls[0]![1]!.headers).toEqual({ "x-api-key": REAL_KEY, "content-type": "application/json", "anthropic-version": "2023-06-01" });
  });

  it("refuses a missing key, a wrong key and a token bound to another credential before any upstream call", async () => {
    const { store, tokens, upstream, post } = await messages();
    const own = await credential(store, "anthropic_messages");
    const other = await credential(store, "anthropic_messages");
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: other.id });

    for (const headers of [{} as Record<string, string>, { "x-api-key": "someone-elses-guess" }, { "x-api-key": token }, { "x-api-key": REAL_KEY }, { authorization: `Bearer ${REAL_KEY}` }]) {
      const response = await post(own.id, headers);
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual(REFUSED);
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it("relays an upstream error in Anthropic's envelope, redacted, with its retry advice", async () => {
    const { tokens, store, post } = await messages({ upstream: upstreamError(529, {
      type: "error", error: { type: "overloaded_error", message: `Overloaded (key ${REAL_KEY})` }, request: { prompt: "secret prompt" },
    }, { "retry-after": "3" }) });
    const own = await credential(store, "anthropic_messages");
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: own.id });

    const response = await post(own.id, { "x-api-key": token });

    expect(response.statusCode).toBe(529);
    expect(response.json()).toEqual({ type: "error", error: { type: "overloaded_error", message: expect.stringMatching(/^Overloaded \(key /) } });
    expect(response.body).not.toContain(REAL_KEY);
    expect(response.body).not.toContain("secret prompt");
    expect(response.headers["retry-after"]).toBe("3");
  });

  it("forwards Claude Code's ?beta=true to the upstream and no other query parameter", async () => {
    const { tokens, app, store, upstream } = await route();
    const own = await credential(store, "anthropic_messages");
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: own.id });
    const send = (query: string) => app.inject({ method: "POST", url: `/proxy/gateway/${own.id}/v1/messages${query}`,
      headers: { "x-api-key": token }, payload: { model: "m", max_tokens: 1, messages: [] } });

    expect((await send("?beta=true&extra=1")).statusCode).toBe(200);
    expect((await send("?extra=1")).statusCode).toBe(200);
    expect((await send("?beta=a%26b%3Dc")).statusCode).toBe(200);
    expect(upstream.mock.calls.map(([url]) => url)).toEqual(["https://upstream.example/v1/messages?beta=true",
      "https://upstream.example/v1/messages", "https://upstream.example/v1/messages"]);
  });

  it.each(["anthropic_messages", "openai_chat_as_anthropic"] as const)(
    "never quotes a stored key with an inner newline back in the 502 a rejected header causes (%s)", async (method) => {
      const badKey = " abc-first\nsecond-half ";
      // fetch validates header values like this before connecting; its TypeError quotes the (trimmed) value.
      const upstream: Upstream = vi.fn<UpstreamFn>(async (_url, init) => {
        new Headers(init!.headers as HeadersInit);
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      });
      const { store, tokens, post } = await messages({ upstream });
      const own = await credential(store, method, undefined, badKey);
      const { token } = await tokens.issue({ taskId: "task-1", credentialId: own.id });

      const response = await post(own.id, { "x-api-key": token });

      expect(response.statusCode).toBe(502);
      expect(response.json().error).toMatch(/^无法连接网关：.*\[REDACTED\]/s);
      for (const part of ["abc-first", "second-half"]) expect(response.body).not.toContain(part);
    });

  it("still refuses a credential that is neither bridged nor anthropic_messages", async () => {
    const { tokens, store, upstream, post } = await messages();
    const chat = await credential(store, "openai_chat");
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: chat.id });
    const response = await post(chat.id, { "x-api-key": token });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "此凭证不是 Claude 兼容网关" });
    expect(upstream).not.toHaveBeenCalled();
  });

  it("goes through the real safeFetch: a hostname resolving to a blocked address is refused with 502", async () => {
    await withLookalikes((_request, response) => { response.end("must not be reached"); }, async () => {
      const { tokens, store, post } = await messages({ real: true });
      const own = await credential(store, "anthropic_messages", `http://${BLOCKED_HOST}/v1`);
      const { token } = await tokens.issue({ taskId: "task-1", credentialId: own.id });
      const response = await post(own.id, { "x-api-key": token });
      expect(response.statusCode).toBe(502);
      expect(response.body).not.toContain(REAL_KEY);
    });
  });

  it("goes through the real safeFetch: an upstream redirect (towards an internal address) is not followed", async () => {
    const internalHits: string[] = [];
    await withLookalikes((request, response) => {
      if (request.url?.startsWith("/internal")) { internalHits.push(request.url); response.end("internal"); return; }
      response.writeHead(302, { location: `http://127.0.0.1:${request.socket.localPort ?? 0}/internal` });
      response.end();
    }, async (baseUrl) => {
      const { tokens, store, post } = await messages({ real: true });
      const own = await credential(store, "anthropic_messages", baseUrl);
      const { token } = await tokens.issue({ taskId: "task-1", credentialId: own.id });
      const response = await post(own.id, { "x-api-key": token });
      expect(response.statusCode).toBe(502);
      expect(internalHits).toEqual([]);
    });
  });
});

/** Production wiring: createServerApp → http/provider-assembly.ts → registerGatewayProxy, with the real token service and safeFetch. */
describe("through createServerApp", () => {

  it("authenticates by stored token, checks the method, and forwards through safeFetch (refused here by its address guard)", async () => {
    workDir = await mkdtemp(path.join(tmpdir(), "gateway-openai-"));
    const config: AppConfig = {
      port: 8787,
      publicBaseUrl: "http://localhost:8787",
      gitlabUrl: "https://gitlab.example",
      gitlabToken: "token",
      botUsername: "labmate",
      agentGitUserName: "dev-agent-bot",
      agentGitUserEmail: "dev-agent@users.noreply.github.com",
      ignoredUsers: [],
      mrAutoFixEnabled: false,
      defaultAgent: "codex",
      runnerImage: "runner:latest",
      workspaceRoot: "/tmp/ci-agent",
      defaultBranch: "main",
      providerAuthDir: path.join(workDir, "providers"),
      codexHome: path.join(workDir, "codex-home"),
      claudeConfigDir: path.join(workDir, "claude"),
      providerProxyToken: `ci-agent-proxy-${randomBytes(24).toString("base64url")}`,
      gitlabOAuthClientId: "client-id",
      gitlabOAuthClientSecret: "client-secret",
      gitlabUserTokenEncryptionKey: KEY.toString("base64"),
    };
    const queue: TaskQueueAdapter = {
      enqueue: vi.fn(async () => undefined),
      enqueueReportRetry: vi.fn(async () => undefined),
      start: vi.fn(),
      close: vi.fn(async () => undefined),
    };
    const store = new InMemoryStore();
    const app = await createServerApp({
      config, store, queue,
      runner: {} as DockerAgentRunner,
      sessions: { setAuthorizationValidator: vi.fn() } as unknown as SessionManager,
      launchGate: {
        preflight: async () => ({ admit: true, payload: {} }),
        resolvePreferredAgent: async () => undefined,
      } satisfies TaskLaunchGate,
    });
    closeApp = async () => { await app.close(); };

    await withLookalikes((_request, response) => { response.end("must not be reached"); }, async () => {
      const chat = await credential(store, "openai_chat", `http://${BLOCKED_HOST}/v1`);
      const token = `${PROXY_TASK_TOKEN_PREFIX}${randomBytes(32).toString("hex")}`;
      await store.createProxyTaskToken({ tokenHash: hashToken(token), taskId: "task-1", credentialId: chat.id,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString() });
      const post = (route: string, authorization: string) => app.inject({ method: "POST", url: `/proxy/gateway/${chat.id}${route}`,
        headers: { authorization, "content-type": "application/json" }, payload: '{"model":"m"}' });

      // Past authentication and the method check, into safeFetch, whose guard refuses the loopback answer: no network.
      const forwarded = await post("/v1/chat/completions", `Bearer ${token}`);
      expect(forwarded.statusCode).toBe(502);
      expect(forwarded.json().error).toMatch(/^无法连接网关：/);

      const refused = await post("/v1/chat/completions", "Bearer someone-elses-guess");
      expect(refused.statusCode).toBe(401);
      expect(refused.json()).toEqual(REFUSED);

      const wrongEndpoint = await post("/v1/responses", `Bearer ${token}`);
      expect(wrongEndpoint.statusCode).toBe(400);
      expect(wrongEndpoint.json()).toEqual({ error: "此凭证不是 OpenAI Responses 兼容网关" });
    });
  });
});
