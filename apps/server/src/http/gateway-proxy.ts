import type { QuotaObserver } from "../credential-quota.ts";
import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import dns from "node:dns";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { setTimeout as delay } from "node:timers/promises";
import { Agent } from "undici";

import { composeRedactors, createTaskRedactor, type SecretRedactor } from "@ci-agent/shared";

import {
  anthropicRequestToOpenAI,
  openAIResponseToAnthropic,
  translateOpenAIStreamToAnthropic,
  type AnthropicMessagesRequest,
  type OpenAIChatCompletion,
} from "../anthropic-openai-bridge.ts";
import { claudeAnthropicBaseUrl, CustomProviderError, isBlockedAddress, loadCustomProvider, type CustomProviderMethod } from "../custom-provider.ts";
import { addonCredentialIssue, REVIEW_API_KEY_ORIGINS, usesDockerGeminiReview } from "../coding-agent-addons.ts";
import { groupPathsOf } from "../credential-resolver.ts";
import { credentialCandidatesForAgent } from "../credential-system-fallback.ts";
import type { CredentialDelivery } from "../credential-delivery.ts";
import { credentialServerDir } from "../credential-dirs.ts";
import { readAddonApiKey, readNativeClaudeApiKey, readNativeCodexApiKey } from "../credential-storage.ts";
import { DOCKER_GEMINI_REVIEW_PATH, providerResolvedFromTask } from "../provider-config.ts";
import type { ReviewApiKeyGateway } from "../runtime/substrate/review-claude-binding.ts";
import type { ReviewModelDenial } from "../runtime/substrate/review-model-binding.ts";
import type { NativeCodexModelAuthorization, OAuthDenial } from "../agents/codex/native-oauth-gateway.ts";
import type { AppConfig } from "../config.ts";
import type { ModelUpstream } from "../outbound-http.ts";
import { observeReviewModelUsage, type ReviewModelUsage, type ReviewUsageMiss } from "../runtime/substrate/review-usage.ts";
import { modelRequestReceipt, type ModelRequestReceipt, type RequestGateway } from "../model-request.ts";
import { createProxyTaskTokenRedactor } from "../proxy-task-token.ts";
import type { AgentCredentialRecord, AgentCredentialStore, TaskStore } from "../store.ts";
import { headerValue, tokensEqual } from "./operator-auth.ts";

/**
 * A `fetch` that resolves DNS itself and pins the TCP connection to whichever
 * addresses it just validated — the same `isBlockedAddress` rule
 * `normalizeProviderBaseUrl` applies to the literal string the user typed,
 * but applied to what the hostname ACTUALLY resolves to at connect time.
 *
 * Validating the string alone (as the console-side save-time check does) is
 * not enough here: a gateway endpoint is an arbitrary hostname supplied by
 * any logged-in user, and the server does the fetching. A hostname can
 * resolve to a private/link-local address today, or be repointed there later
 * (DNS rebinding) — either way this server would then be an SSRF proxy into
 * its own network, forwarding the credential's real API key along with it.
 * Undici's own DNS resolution happens AFTER this kind of check would run in
 * a naive wrapper, so the fix is to own the resolution: look up the address
 * ourselves, reject if any candidate is blocked, and hand undici the
 * already-validated address list as a custom `lookup` — it connects to
 * exactly that, never re-resolving the hostname mid-request.
 *
 * The Agent is a module-level singleton, not created-and-closed per call: an
 * earlier version closed it in a `finally` right after `fetch` resolved, but
 * undici's `Agent.close()` waits for in-flight dispatches (including the
 * response BODY, not just headers) to finish — for a streaming completion
 * that can run for minutes, this held `safeFetch` itself from returning until
 * the entire upstream stream had already ended, which defeated true
 * streaming (no bytes could reach the client before the whole response was
 * buffered) and could hold the connection open past this route's own 120s
 * headers-only timeout. A long-lived, reused Agent has no such lifecycle to
 * race against; it is simply the connection pool this route always uses.
 */
const safeFetchAgent = new Agent({
  connect: {
    lookup: (host, _options, callback) => {
      dns.lookup(host, { all: true, verbatim: true }, (error, addresses) => {
        if (error) return callback(error, []);
        const blocked = addresses.find((entry) => isBlockedAddress(entry.address));
        if (blocked) {
          return callback(new Error(`resolved address is blocked: ${blocked.address}`), []);
        }
        callback(null, addresses);
      });
    },
  },
});

export async function safeFetch(url: string, init: RequestInit): Promise<Response> {
  // Undici's own hostname-literal check (isIP) is not enough on its own — the
  // lookup above is what actually pins the connection — but redirects are
  // still followed by fetch's default handling on the RESPONSE, so "error"
  // here ensures a redirect to a blocked address is rejected outright rather
  // than silently followed.
  return fetch(url, { ...init, redirect: "error", dispatcher: safeFetchAgent } as RequestInit);
}

/** Upper bound on time-to-response-HEADERS from the upstream; streaming is unbounded. */
export const UPSTREAM_HEADERS_TIMEOUT_MS = 120_000;

// Claude Code would otherwise repeat the entire header wait on every automatic retry.
export function messagesHeadersTimeout(reply: FastifyReply) {
  return reply.code(504).header("x-should-retry", "false").send({
    type: "error", error: { type: "api_error", message: `模型服务在 ${UPSTREAM_HEADERS_TIMEOUT_MS / 1000} 秒内未返回响应头，请稍后重试。` },
  });
}

/** Distinguishes our own headers deadline from a client disconnect in abort.reason. */
const HEADERS_TIMEOUT_SENTINEL = Symbol("gateway-headers-timeout");

/** Accept only a live task or session token bound to the credential named by the route. */
async function resolveGatewayTaskToken(
  taskTokens: Pick<CredentialDelivery, "resolve"> | undefined,
  presented: string,
  credentialId: string,
  log: FastifyBaseLogger,
): ReturnType<CredentialDelivery["resolve"]> {
  if (!taskTokens) return undefined;
  const hit = await taskTokens.resolve(presented).catch((error: unknown) => {
    log.warn({ err: error }, "gateway task token lookup failed; refusing the request");
    return undefined;
  });
  return hit && tokensEqual(hit.credentialId, credentialId) ? hit : undefined;
}

type GatewayProvider = Awaited<ReturnType<typeof loadCustomProvider>> & { fetcher?: GatewayFetcher };

/**
 * How the gateway calls its upstream: always a string URL plus an init. safeFetch has exactly this shape, and an injected
 * `fetch` (tests) accepts it too, so both fit without widening safeFetch.
 */
type GatewayFetcher = (url: string, init: RequestInit) => Promise<Response>;
type NativeClaudeGateway = { config: Pick<AppConfig, "credentialsRoot">; modelUpstream: Pick<ModelUpstream, "fetch"> };

function observeHeaders(fetcher: GatewayFetcher, request: FastifyRequest, observe?: QuotaObserver, source: "codex" | "api" = "api"): GatewayFetcher {
  return async (url, init) => {
    const response = await fetcher(url, init);
    observe?.((request.params as { credentialId: string }).credentialId, response.headers, source);
    return response;
  };
}

interface GatewayAuthDeps {
  observeQuota?: QuotaObserver;
  store: Pick<AgentCredentialStore, "getCredential">;
  encryptionKey: Buffer | undefined;
  taskTokens?: Pick<CredentialDelivery, "resolve">;
}

/** Authenticate the binding before reading or decrypting the upstream credential. */
async function authorizeGatewayRequest(
  deps: GatewayAuthDeps,
  credentialId: string,
  presented: string | undefined,
  log: FastifyBaseLogger,
  nativeClaude?: NativeClaudeGateway,
): Promise<{ ok: true; provider: GatewayProvider } | { ok: false; statusCode: number; error: string }> {
  if (!presented || !await resolveGatewayTaskToken(deps.taskTokens, presented, credentialId, log)) {
    return { ok: false, statusCode: 401, error: "Invalid gateway credential" };
  }
  let provider: GatewayProvider;
  try {
    provider = await loadCustomProvider(deps.store, credentialId, deps.encryptionKey);
  } catch (error) {
    if (nativeClaude && error instanceof CustomProviderError && error.statusCode === 404) {
      try {
        const row = await deps.store.getCredential(credentialId);
        if (row?.agent === "claude" && row.method === "apikey") {
          if (row.disabledReason !== undefined) return { ok: false, statusCode: 401, error: "Invalid gateway credential" };
          const apiKey = await readNativeClaudeApiKey(credentialServerDir(nativeClaude.config, row.storageDir ?? row.id));
          if (apiKey) return { ok: true, provider: {
            method: "anthropic_messages", secret: { apiKey, baseUrl: "https://api.anthropic.com/v1" },
            fetcher: (url, init) => nativeClaude.modelUpstream.fetch(url, { ...init, redirect: "error" }),
          } };
          return { ok: false, statusCode: 401, error: "Claude API key unavailable. Use an Anthropic Messages credential for a custom endpoint." };
        }
      } catch {
        return { ok: false, statusCode: 401, error: "Invalid gateway credential" };
      }
    }
    if (error instanceof CustomProviderError) return { ok: false, statusCode: error.statusCode, error: error.message };
    throw error;
  }
  return { ok: true, provider };
}

/**
 * Proxy for the "Claude-compatible gateway" credential kind
 * (`openai_chat_as_anthropic`): the credential's own upstream only speaks
 * OpenAI's `/chat/completions`, but Claude Code / opencode were launched
 * pointed at THIS route as their `ANTHROPIC_BASE_URL` (provider-config.ts).
 * It translates the Anthropic-shaped request into an OpenAI-shaped one,
 * forwards it, and translates the response back — unlike /proxy/copilot,
 * which is a pure byte pass-through because Copilot natively serves both
 * wire formats.
 *
 * The CLI presents an issued task or session token in x-api-key. The server
 * adds the upstream key only after authenticating the token's binding.
 */
export async function registerGatewayProxy(
  fastify: FastifyInstance,
  input: {
    store: Pick<AgentCredentialStore, "getCredential">;
    encryptionKey: Buffer | undefined;
    fetcher?: typeof fetch;
    /** Without a resolver, gateway requests fail closed. */
    taskTokens?: Pick<CredentialDelivery, "resolve">;
    nativeClaude?: NativeClaudeGateway;
    observeQuota?: QuotaObserver;
  },
): Promise<void> {
  const fetcher: GatewayFetcher = input.fetcher ?? safeFetch;

  await registerOpenAIPassthrough(fastify, input, fetcher);

  // Like the OpenAI pass-through scope: the body is taken as raw bytes (up to PASSTHROUGH_BODY_LIMIT, so a long-context
  // Anthropic request is not refused by Fastify's 1 MiB default before it reaches the pass-through), and authentication
  // runs in onRequest, before Fastify reads the body at all.
  const authorized = new WeakMap<FastifyRequest, GatewayProvider>();
  await fastify.register(async (scope) => {
    registerRawBodyParser(scope);
    const claudeMessagesRoute = "/proxy/gateway/:credentialId/claude/v1/messages";
    const claudeCountTokensRoute = `${claudeMessagesRoute}/count_tokens`;
    const options = {
      // Checked before the method check below: a wrong x-api-key must fail the same way regardless of what kind of
      // credential this id names, or the response code alone would tell an unauthenticated caller which ids are
      // bridged gateways.
      onRequest: async (request: FastifyRequest, reply: FastifyReply) => {
        const { credentialId } = request.params as { credentialId: string };
        const claude = request.routeOptions.url === claudeMessagesRoute || request.routeOptions.url === claudeCountTokensRoute;
        const auth = await authorizeGatewayRequest(input, credentialId, headerValue(request.headers["x-api-key"]), request.log,
          claude ? input.nativeClaude : undefined);
        if (!auth.ok) return reply.code(auth.statusCode).send({ error: auth.error });
        if (request.routeOptions.url === claudeCountTokensRoute && auth.provider.method !== "anthropic_messages") {
          return reply.code(404).send({ error: "该网关不支持 Anthropic token 计数" });
        }
        // The bridge's own limit, before the body is read when the request declares its length (a chunked upload is
        // still read up to PASSTHROUGH_BODY_LIMIT, the bound every authenticated pass-through request has).
        if (auth.provider.method === "openai_chat_as_anthropic" && Number(request.headers["content-length"]) > BRIDGE_BODY_LIMIT) {
          return reply.code(413).send({ error: "请求体过大" });
        }
        authorized.set(request, auth.provider);
      },
    };
    const handleMessages = async (request: FastifyRequest, reply: FastifyReply) => {
      const provider = authorized.get(request);
      if (!provider) return reply.code(401).send({ error: "Invalid gateway credential" });
      const bytes = (request.body as Buffer | undefined) ?? Buffer.alloc(0);
      // debt-list D-70: a credential whose upstream itself speaks Anthropic Messages is passed through as it is, with the
      // real key added here (it never reaches the sandbox). The bridge below is unchanged.
      if (provider.method === "anthropic_messages") {
        const headers: Record<string, string> = { "x-api-key": provider.secret.apiKey, "content-type": "application/json",
          "anthropic-version": "2023-06-01" };
        for (const name of ANTHROPIC_PASSTHROUGH_REQUEST_HEADERS) {
          const value = headerValue(request.headers[name]);
          if (value) headers[name] = value;
        }
        // Claude Code calls /v1/messages?beta=true; only that query parameter is forwarded, and only in a plain shape.
        const beta = (request.query as Record<string, unknown> | undefined)?.beta;
        const query = typeof beta === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(beta) ? `?beta=${beta}` : "";
        // Claude appends /v1/messages to its configured base URL. Other clients append /messages to the stored path.
        const countTokens = request.routeOptions.url === claudeCountTokensRoute;
        const baseUrl = countTokens || request.routeOptions.url === claudeMessagesRoute
          ? `${claudeAnthropicBaseUrl(provider.secret.baseUrl)}/v1`
          : provider.secret.baseUrl;
        const path = countTokens ? "/messages/count_tokens" : "/messages";
        return forwardPassthrough(reply, observeHeaders(provider.fetcher ?? fetcher, request, input.observeQuota), `${baseUrl}${path}${query}`, headers, new Uint8Array(bytes),
          upstreamErrorRedactor(provider.secret.apiKey, headerValue(request.headers["x-api-key"])), "anthropic");
      }
      if (provider.method !== "openai_chat_as_anthropic") {
        return reply.code(400).send({ error: "此凭证不是 Claude 兼容网关" });
      }

      // The bridge keeps the request limit and JSON-only body it had under Fastify's default parser.
      if (bytes.length > BRIDGE_BODY_LIMIT) return reply.code(413).send({ error: "请求体过大" });
      let anthropicRequest: AnthropicMessagesRequest;
      try {
        anthropicRequest = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, "")) as AnthropicMessagesRequest;
      } catch {
        return reply.code(400).send({ error: "请求体不是合法的 JSON" });
      }
      const openaiRequest = anthropicRequestToOpenAI(anthropicRequest);

      // Same discipline as /proxy/copilot: the deadline bounds only the wait
      // for response HEADERS. A long-lived stream that has already started
      // must not be cut off mid-body just because it outlives 120s.
      const abort = new AbortController();
      const onClose = () => {
        if (!reply.raw.writableFinished) abort.abort();
      };
      reply.raw.once("close", onClose);
      const headersTimer = setTimeout(() => abort.abort(HEADERS_TIMEOUT_SENTINEL), UPSTREAM_HEADERS_TIMEOUT_MS);

      let upstream: Response;
      try {
        upstream = await observeHeaders(fetcher, request, input.observeQuota)(`${provider.secret.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${provider.secret.apiKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(openaiRequest),
          signal: abort.signal,
        });
      } catch (error) {
        clearTimeout(headersTimer);
        reply.raw.off("close", onClose);
        if (abort.signal.aborted) {
          if (abort.signal.reason === HEADERS_TIMEOUT_SENTINEL) {
            return messagesHeadersTimeout(reply);
          }
          return reply; // client is gone
        }
        // The error can quote a header value this route set (the real key, e.g. one stored with an inner newline).
        const { detail, code } = describeUpstreamFetchError(error, upstreamErrorRedactor(provider.secret.apiKey, headerValue(request.headers["x-api-key"])));
        request.log.warn({ ...(code ? { code } : {}) }, "Gateway upstream fetch failed");
        return reply.code(502).send({ error: `无法连接网关：${detail}` });
      }
      // Headers arrived: stop the deadline so a long stream is never cut off;
      // the client-disconnect listener stays armed for the body.
      clearTimeout(headersTimer);

      if (!upstream.ok) {
        reply.raw.off("close", onClose);
        // The client already got its error status below; the upstream body
        // (which can be slow or unbounded on a 429/500) must not be left for
        // undici to keep draining on this server's behalf — that pins the
        // connection (and, under a connection-pool limit, eventually the file
        // descriptor) long after the response this handler cares about is done.
        await upstream.body?.cancel().catch(() => undefined);
        return reply.code(upstream.status).send({ error: `网关返回 HTTP ${upstream.status}` });
      }

      if (!anthropicRequest.stream) {
        // The close listener stays armed through the body read (unlike the
        // earlier version, which dropped it right after headers arrived): a
        // slow non-streaming completion can still take many seconds to finish
        // generating, and a task cancel / client disconnect during that window
        // must actually stop consuming the upstream response instead of
        // leaving an orphaned request running against the provider's quota.
        let body: unknown;
        try {
          body = await readJsonBody(upstream.body, abort.signal);
        } catch (error) {
          reply.raw.off("close", onClose);
          if (abort.signal.aborted) return reply; // client is gone; nothing to answer
          return reply.code(502).send({ error: `网关响应读取失败：${error instanceof Error ? error.message : String(error)}` });
        }
        reply.raw.off("close", onClose);
        return reply.send(openAIResponseToAnthropic(body as OpenAIChatCompletion));
      }

      reply.header("content-type", "text/event-stream");
      reply.raw.writeHead(200);
      const lines = sseLines(upstream.body);
      try {
        for await (const event of translateOpenAIStreamToAnthropic(lines)) {
          // `write` returning false means the socket's kernel buffer is full;
          // continuing to translate and buffer events in THIS process without
          // waiting for `drain` turns one slow reader into unbounded memory
          // growth (the same backpressure hazard `provider-proxy.ts` calls out
          // for the Copilot path, which sidesteps it by handing the whole
          // upstream stream to Node's pipe machinery instead of a manual loop).
          if (!reply.raw.write(event)) {
            // A bare `await once(reply.raw, "drain")` never settles if the
            // client disconnects before the socket drains — `onClose` already
            // aborted the upstream fetch, but this loop would stay parked here
            // forever instead of reaching the `finally` that ends the response
            // and detaches the listener. Racing drain against close/error
            // unblocks the loop on disconnect too — but `waitForDrainOrClose`
            // owns tearing its OWN three listeners down once one of them fires,
            // so repeated backpressure over one long stream does not pile up
            // listeners on `reply.raw` (each bare `once()` here would leave the
            // other two armed forever, eventually tripping Node's
            // MaxListenersExceededWarning on a socket with many slow rounds).
            await waitForDrainOrClose(reply.raw);
            if (reply.raw.destroyed) break;
          }
        }
      } finally {
        reply.raw.off("close", onClose);
        reply.raw.end();
      }
      return reply;
    };
    scope.post("/proxy/gateway/:credentialId/v1/messages", options, handleMessages);
    scope.post(claudeMessagesRoute, options, handleMessages);
    scope.post(claudeCountTokensRoute, options, handleMessages);
  });
}

/** The pass-through request limit: raw bytes, forwarded as they are. */
const PASSTHROUGH_BODY_LIMIT = 64 * 1024 * 1024;
/** The Claude bridge's request limit: Fastify's default, which it had before it moved into a raw-body scope. */
const BRIDGE_BODY_LIMIT = 1024 * 1024;

/** In an encapsulated scope: every content type is taken as raw bytes, nothing is parsed. */
function registerRawBodyParser(scope: FastifyInstance): void {
  scope.removeAllContentTypeParsers();
  scope.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: PASSTHROUGH_BODY_LIMIT }, (_request, payload, done) => {
    done(null, payload);
  });
}

/**
 * phase 2 2.8 N6: OpenAI-shaped pass-through endpoints, so a launch can point an OpenAI wire client at this route instead
 * of handing the sandbox the upstream key (N7 makes launches do that; until then no launch configuration calls these).
 * Each endpoint serves exactly the credential methods whose upstream speaks that wire format; the upstream URL is the
 * credential's own `baseUrl` plus a fixed path, nothing from the request.
 */
const OPENAI_PASSTHROUGH: ReadonlyArray<{
  route: string;
  upstreamPath: string;
  methods: readonly CustomProviderMethod[];
  wrongMethod: string;
}> = [
  { route: "/v1/chat/completions", upstreamPath: "/chat/completions", methods: ["openai_chat"], wrongMethod: "此凭证不是 OpenAI Chat 兼容网关" },
  { route: "/v1/responses", upstreamPath: "/responses", methods: ["openai_responses"], wrongMethod: "此凭证不是 OpenAI Responses 兼容网关" },
];

/** Request headers forwarded upstream (values only); the client's own credentials never are. */
const PASSTHROUGH_REQUEST_HEADERS = ["content-type", "accept"] as const;
/** The same for the Anthropic Messages pass-through (D-70): its wire format's version and beta headers, never x-api-key. */
const ANTHROPIC_PASSTHROUGH_REQUEST_HEADERS = ["accept", "anthropic-version", "anthropic-beta"] as const;
/** Response headers handed back to the client. */
const PASSTHROUGH_RESPONSE_HEADERS = ["content-type", "cache-control"] as const;

function bearerValue(header: string | undefined): string | undefined {
  return header?.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() || undefined : undefined;
}

async function registerOpenAIPassthrough(fastify: FastifyInstance, deps: GatewayAuthDeps, fetcher: GatewayFetcher): Promise<void> {
  const authorized = new WeakMap<FastifyRequest, { provider: GatewayProvider; presented: string | undefined }>();
  // Encapsulated: only these routes take the body as raw bytes, forwarded byte-exact (nothing is parsed). Authentication
  // runs in onRequest, before Fastify reads the body at all, so an unauthenticated caller cannot make this server buffer
  // or parse anything.
  await fastify.register(async (scope) => {
    registerRawBodyParser(scope);
    for (const endpoint of OPENAI_PASSTHROUGH) {
      scope.post(`/proxy/gateway/:credentialId${endpoint.route}`, {
        // OpenAI clients present the task token in Authorization; Anthropic clients use x-api-key.
        onRequest: async (request, reply) => {
          const { credentialId } = request.params as { credentialId: string };
          const presented = bearerValue(headerValue(request.headers.authorization));
          const auth = await authorizeGatewayRequest(deps, credentialId, presented, request.log);
          if (!auth.ok) return reply.code(auth.statusCode).send({ error: auth.error });
          authorized.set(request, { provider: auth.provider, presented });
        },
      }, async (request, reply) => {
        const entry = authorized.get(request);
        if (!entry) return reply.code(401).send({ error: "Invalid gateway credential" });
        const { provider } = entry;
        if (!endpoint.methods.includes(provider.method)) return reply.code(400).send({ error: endpoint.wrongMethod });
        const headers: Record<string, string> = { authorization: `Bearer ${provider.secret.apiKey}`, "content-type": "application/json" };
        for (const name of PASSTHROUGH_REQUEST_HEADERS) {
          const value = headerValue(request.headers[name]);
          if (value) headers[name] = value;
        }
        return forwardPassthrough(reply, observeHeaders(fetcher, request, deps.observeQuota), `${provider.secret.baseUrl}${endpoint.upstreamPath}`, headers,
          new Uint8Array((request.body as Buffer | undefined) ?? Buffer.alloc(0)), upstreamErrorRedactor(provider.secret.apiKey, entry.presented), "openai");
      });
    }
  });
}

/** Codex gateway with fixed Responses destinations and server-held credentials. */
export async function registerCodexApiKeyGateway(fastify: FastifyInstance, deps: {
  store: Pick<AgentCredentialStore, "getCredential">;
  config: Pick<AppConfig, "credentialsRoot">;
  getNativeCodexOAuth?: (credential: AgentCredentialRecord, scope: { taskId: string; sessionId?: string },
    denied: (reason: OAuthDenial) => void) =>
    Promise<NativeCodexModelAuthorization | undefined>;
  taskTokens: Pick<CredentialDelivery, "resolve">;
  modelUpstream: Pick<ModelUpstream, "fetch">;
  observeQuota?: QuotaObserver;
  recordModelRequest?(receipt: ModelRequestReceipt): Promise<void>;
}): Promise<void> {
  const authenticated = new WeakMap<FastifyRequest, CodexResponsesAuthorization & { taskId: string; taskCredentialId?: string }>();
  const fetcher: GatewayFetcher = (url, init) => deps.modelUpstream.fetch(url, { ...init, redirect: "error" });
  await fastify.register(async (scope) => {
    registerRawBodyParser(scope);
    const responsesPath = "/proxy/openai/:credentialId/v1/responses";
    scope.get(responsesPath, {
      async onRequest({ headers }, reply) {
        if (headerValue(headers.upgrade)?.toLowerCase() === "websocket" && headers["sec-websocket-version"] === "13" && headers["sec-websocket-key"]) return reply.code(426).send();
      },
    }, (_, reply) => reply.callNotFound());
    scope.post(responsesPath, {
      onRequest: async (request, reply) => {
        const { credentialId } = request.params as { credentialId: string };
        const presented = bearerValue(headerValue(request.headers.authorization));
        const bound = presented ? await resolveGatewayTaskToken(deps.taskTokens, presented, credentialId, request.log) : undefined;
        if (!presented || !bound) {
          return reply.code(401).send({ error: "Invalid gateway credential" });
        }
        let bearer: string | undefined;
        let nativeOAuth: NativeCodexModelAuthorization | undefined;
        let isActive: CodexResponsesAuthorization["isActive"] | undefined;
        try {
          const row = await deps.store.getCredential(credentialId);
          if (row?.agent === "codex" && row.disabledReason === undefined) {
            isActive = async () => {
              const current = await resolveGatewayTaskToken(deps.taskTokens, presented, credentialId, request.log);
              if (!current || current.taskId !== bound.taskId || current.sessionId !== bound.sessionId) return false;
              const live = await deps.store.getCredential(credentialId);
              return !!live && live.agent === row.agent && live.method === row.method && live.disabledReason === undefined &&
                live.storageDir === row.storageDir && live.ownerGitlabUserId === row.ownerGitlabUserId;
            };
            if (row.method === "apikey") {
              bearer = await readNativeCodexApiKey(credentialServerDir(deps.config, row.storageDir ?? row.id));
            } else if (row.method === "oauth") {
              let refusal: OAuthDenial | undefined;
              nativeOAuth = await deps.getNativeCodexOAuth?.(row, bound, reason => { refusal = reason; });
              if (!nativeOAuth && refusal) {
                request.log.warn({ reason: refusal, taskId: bound.taskId }, "Native Codex OAuth authorization failed");
                if (refusal === "oauth_writer_busy" || refusal === "oauth_refresh_timeout") {
                  return reply.code(503).send({ error: "Gateway temporarily unavailable" });
                }
              }
              bearer = nativeOAuth?.bearer;
            }
          }
        } catch {
          // Do not disclose or log file contents, paths or credential metadata.
        }
        if (!bearer || !isActive) return reply.code(401).send({ error: "Invalid gateway credential" });
        authenticated.set(request, { bearer, presented, nativeOAuth, isActive, taskId: bound.taskId,
          taskCredentialId: bound.sessionId === undefined ? credentialId : undefined });
      },
    }, async (request, reply) => {
      const entry = authenticated.get(request);
      if (!entry || !await entry.isActive().catch(() => false)) return reply.code(401).send({ error: "Invalid gateway credential" });
      const withQuota = observeHeaders(fetcher, request, deps.observeQuota, entry.nativeOAuth ? "codex" : "api");
      const body = (request.body as Buffer | undefined) ?? Buffer.alloc(0);
      const upstream = observeCodexRequests(withQuota, fastify.log, {
        taskId: entry.taskId, gateway: "task_token", recordModelRequest: deps.recordModelRequest,
        taskCredentialId: entry.taskCredentialId, taskBody: entry.nativeOAuth && entry.taskCredentialId ? body : undefined,
      });
      // Either the task or its independent terminal grant can end before the
      // client disconnects. Recheck the original token without reauthorizing.
      if (entry.nativeOAuth && reply.raw.destroyed) return reply.code(503).send();
      const lease = entry.nativeOAuth ? reviewLeaseSignal(reply, entry) : undefined;
      return forwardCodexResponses(request, reply, upstream, entry, new Uint8Array(body), lease);
    });
  });
}

type CodexResponsesAuthorization = {
  bearer: string;
  presented: string;
  nativeOAuth?: NativeCodexModelAuthorization;
  isActive(): Promise<boolean>;
};

const nativeCodexResponses = "https://chatgpt.com/backend-api/codex/responses";

type CodexAttempt = {
  fetch(url: string, init: RequestInit, redactor: SecretRedactor): Promise<Response>;
  expired?(): void;
  finish?(): Promise<void>;
};

function codexConnectTimeout(error: unknown): boolean {
  const cause = error instanceof TypeError ? error.cause : undefined;
  return cause instanceof Error && "code" in cause && cause.code === "UND_ERR_CONNECT_TIMEOUT";
}

function taskRequestsStream(body: Buffer): boolean {
  try { return JSON.parse(body.toString("utf8"))?.stream === true; }
  catch { return false; }
}

/** Observe each upstream attempt. Docker meters completed turns from CLI
 * output, while Substrate has its own per-response ledger writer. */
function observeCodexRequests(fetcher: GatewayFetcher, log: FastifyBaseLogger, scope: {
  taskId?: string;
  gateway: RequestGateway;
  recordModelRequest?(receipt: ModelRequestReceipt): Promise<void>;
  recordUsage?(usage: ReviewModelUsage): Promise<void>;
  reviewStream?: boolean;
  taskCredentialId?: string;
  taskBody?: Buffer;
}): CodexAttempt {
  const { recordModelRequest, recordUsage, taskId } = scope;
  const bound = taskId && recordModelRequest;
  if (!bound && !recordUsage && scope.reviewStream === undefined) return { fetch: fetcher };
  // One observer per inbound request. Only the paths that might retry or
  // hit a bearer deadline need a separate record, even if no POST follows.
  let dispatchRef: string | null = null;
  let dispatches = 0, expiredAuthorizationCount = 0;
  const write = async (receipt: ModelRequestReceipt) => {
    try { await recordModelRequest?.(receipt); }
    catch { log.error({ reason: "write_failed" }, "Could not record model request receipt"); }
  };
  const attempt: CodexAttempt["fetch"] = async (url, init, redactor) => {
    const start = performance.now();
    const record = async (outcome: Parameters<typeof modelRequestReceipt>[3], interrupted?: ModelRequestReceipt["interrupted"]) => {
      if (!taskId || !recordModelRequest) return;
      const receipt = modelRequestReceipt(taskId, scope.gateway, performance.now() - start, outcome, dispatchRef);
      if (interrupted) receipt.interrupted = interrupted;
      await write(receipt);
    };
    let response: Response;
    dispatches++;
    try { response = await fetcher(url, init); }
    catch (error) {
      if (codexConnectTimeout(error)) dispatchRef ??= randomUUID();
      await record({ result: "unconfirmed" });
      throw error;
    }
    if (!response.ok) {
      if (response.status === 401) dispatchRef ??= randomUUID();
      if (response.status === 429) {
        await record({ result: "rejected", rateLimitRetryAt: rateLimitRetryAt(response.headers, redactor) });
      } else {
        await record({ result: response.status >= 400 && response.status < 500 ? "rejected" : "unconfirmed" });
      }
      return response;
    }
    const native = url === nativeCodexResponses;
    const review = scope.reviewStream !== undefined && native;
    const requestStream = scope.reviewStream === true;
    const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    const mediaKind = !contentType ? "missing" : contentType === "text/plain" ? "plain"
      : contentType === "application/octet-stream" ? "binary" : contentType === "text/event-stream" ? "sse"
        : contentType === "application/json" ? "json" : contentType === "text/html" ? "html" : "other";
    // Keep the raw task request opaque unless a successful native response needs SSE detection.
    const checkFrames = !!response.body && native && ["missing", "binary", "plain"].includes(mediaKind)
      && (requestStream || (scope.taskBody !== undefined && taskRequestsStream(scope.taskBody)));
    const miss = (reason: ReviewUsageMiss | "unbound" | "empty_body" | "content_type") => {
      if (review) log.warn({ reason, mediaKind, requestStream }, "Native Codex review usage not observed");
    };
    if (!response.body || (!recordUsage && !bound) ||
        (!checkFrames && contentType !== "text/event-stream" && contentType !== "application/json")) {
      miss(!recordUsage ? "unbound" : !response.body ? "empty_body" : "content_type");
      await record({ result: "usage_missing" });
      return response;
    }
    let writeFailed = false;
    const observed = response.body.pipeThrough(observeReviewModelUsage(checkFrames ? "strict-sse" : contentType === "text/event-stream", async (usage, completed) => {
      const { responseId, ...counts } = usage;
      const receipt = record({ result: "processed", responseId, totalTokens: usage.totalTokens },
        !completed && scope.taskCredentialId ? { ...counts, credentialId: scope.taskCredentialId } : undefined);
      try { await recordUsage?.(usage); }
      catch {
        if (!writeFailed) log.error({ reason: "write_failed" }, "Could not record native review model token usage");
        writeFailed = true;
      }
      await receipt;
    }, async (reason, responseId) => {
      miss(reason);
      await record({ result: "usage_missing", responseId });
    }));
    return new Response(observed, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
  return {
    fetch: attempt,
    expired() {
      dispatchRef ??= randomUUID();
      expiredAuthorizationCount++;
    },
    async finish() {
      if (!dispatchRef || !taskId || !recordModelRequest) return;
      await write({
        id: dispatchRef, taskId, action: "model_dispatch", source: "system", result: "observed",
        detail: JSON.stringify({ gateway: scope.gateway, retryCount: Math.max(0, dispatches - 1), expiredAuthorizationCount }),
      });
    },
  };
}

function forwardCodexResponses(request: FastifyRequest, reply: FastifyReply, fetcher: CodexAttempt,
  entry: CodexResponsesAuthorization, body: Uint8Array<ArrayBuffer>, lease?: AbortSignal) {
  const headers: Record<string, string> = { authorization: `Bearer ${entry.bearer}`, "content-type": "application/json" };
  for (const name of PASSTHROUGH_REQUEST_HEADERS) {
    const value = headerValue(request.headers[name]);
    if (value) headers[name] = value;
  }
  if (entry.nativeOAuth?.accountId) headers["chatgpt-account-id"] = entry.nativeOAuth.accountId;
  if (entry.nativeOAuth) {
    for (const name of ["originator", "session_id", "conversation_id", "openai-beta"] as const) {
      const value = headerValue(request.headers[name]);
      if (value) headers[name] = value;
    }
  }
  const endpoint = entry.nativeOAuth ? nativeCodexResponses : "https://api.openai.com/v1/responses";
  let redactor = upstreamErrorRedactor(entry.bearer, entry.presented);
  // A Responses POST may already have run after any other transport error.
  // Only retry an undici connection timeout, under the original deadline.
  const denied = () => Response.json({ error: "Invalid gateway credential" }, { status: 403 });
  const connect = async (url: string, init: RequestInit, authorization?: NativeCodexModelAuthorization): Promise<Response> => {
    for (let attempt = 0; ; attempt++) {
      if (attempt > 0 && !await entry.isActive().catch(() => false)) return denied();
      if (init.signal?.aborted) throw init.signal.reason ?? new Error("Aborted");
      if (authorization?.expiresAt !== undefined && !(authorization.expiresAt > Date.now())) {
        // Use the same bounded refresh path as a remote rejection, without
        // sending the expired bearer or replaying a completed model request.
        fetcher.expired?.();
        return Response.json({ error: "Expired gateway credential" }, { status: 401 });
      }
      try {
        return await fetcher.fetch(url, init, redactor);
      } catch (error) {
        if (init.signal?.aborted || !codexConnectTimeout(error)) throw error;
        if (attempt > 0) throw new Error("模型上游连接超时，已重试一次");
      }
    }
  };
  const send: GatewayFetcher = async (url, init) => {
    const response = await connect(url, init, entry.nativeOAuth);
    if (response.status !== 401 || init.signal?.aborted || !entry.nativeOAuth?.refreshAfterUnauthorized) {
      return response;
    }
    if (!await entry.isActive().catch(() => false) || init.signal?.aborted) {
      await response.body?.cancel().catch(() => undefined);
      return denied();
    }
    let refusal: OAuthDenial | undefined;
    const refreshed = await entry.nativeOAuth.refreshAfterUnauthorized(reason => { refusal = reason; });
    if (init.signal?.aborted) {
      await response.body?.cancel().catch(() => undefined);
      throw init.signal.reason ?? new Error("Aborted");
    }
    if (!refreshed || refreshed.bearer === entry.bearer || refreshed.accountId !== entry.nativeOAuth.accountId) {
      request.log.warn({ reason: refusal ?? "oauth_no_valid_bearer" }, "Native Codex OAuth refresh after upstream 401 failed");
      return response;
    }
    await response.body?.cancel().catch(() => undefined);
    if (!await entry.isActive().catch(() => false)) return denied();
    redactor = composeRedactors(redactor, upstreamErrorRedactor(refreshed.bearer, entry.presented));
    const retryHeaders: Record<string, string> = {
      ...(init.headers as Record<string, string>),
      authorization: `Bearer ${refreshed.bearer}`,
    };
    if (refreshed.accountId) retryHeaders["chatgpt-account-id"] = refreshed.accountId;
    return connect(url, { ...init, headers: retryHeaders }, refreshed);
  };
  const dynamicRedactor: SecretRedactor = {
    get active() { return redactor.active; },
    get rewrites() { return redactor.rewrites; },
    redact: (text) => redactor.redact(text),
    redactUnknown: (value) => redactor.redactUnknown(value),
  };
  return forwardPassthrough(reply, (url, init) => send(url, init).finally(fetcher.finish),
    endpoint, headers, body, dynamicRedactor, "openai", lease);
}

interface SubstrateCodexLease {
  taskId?: string;
  credentialId?: string;
  model: string;
  authorization: NativeCodexModelAuthorization;
  isActive(): Promise<boolean>;
  recordUsage?(usage: ReviewModelUsage): Promise<void>;
}

export const SUBSTRATE_CODEX_GATEWAY_BASE_PATH = "/internal/substrate/model/v1";

/** Register separately from public credentials. The caller binds the signed Actor to a live, frozen review model. */
export async function registerSubstrateCodexGateway(fastify: FastifyInstance, deps: {
  lane?: "session";
  authorize(token: string, cancellation?: AbortSignal,
    denied?: (reason: ReviewModelDenial, taskId?: string) => void): Promise<SubstrateCodexLease | undefined>;
  modelUpstream: Pick<ModelUpstream, "fetch">;
  observeQuota?: QuotaObserver;
  recordModelRequest?(receipt: ModelRequestReceipt): Promise<void>;
}): Promise<void> {
  const authenticated = new WeakMap<FastifyRequest, { presented: string; lease: SubstrateCodexLease }>();
  const fetcher: GatewayFetcher = (url, init) => deps.modelUpstream.fetch(url, { ...init, redirect: "error" });
  await fastify.register(async scope => {
    registerRawBodyParser(scope);
    scope.setErrorHandler((error, _request, reply) => {
      const status = error.statusCode && error.statusCode < 500 ? error.statusCode : 503;
      return reply.code(status).send({ error: "Substrate model request failed" });
    });
    const closing = new AbortController();
    scope.addHook("preClose", async () => { closing.abort(); });
    const route = deps.lane === "session" ? "/internal/substrate/session/model/v1/responses"
      : `${SUBSTRATE_CODEX_GATEWAY_BASE_PATH}/responses`;
    scope.post(route, {
      onRequest: async (request, reply) => {
        const token = /^Bearer ([A-Za-z0-9_.-]{1,8192})$/.exec(headerValue(request.headers.authorization) ?? "")?.[1];
        if (!token) return reply.code(401).send({ error: "Invalid gateway credential" });
        const disconnected = new AbortController();
        const stop = () => disconnected.abort();
        reply.raw.once("close", stop);
        try {
          const signal = AbortSignal.any([closing.signal, disconnected.signal]);
          const lease = await deps.authorize(token, signal, (reason, taskId) => {
            request.log.warn({ reason, taskId }, "Native Codex review authorization denied");
          });
          if (!lease || signal.aborted) return reply.code(401).send({ error: "Invalid gateway credential" });
          authenticated.set(request, { presented: token, lease });
        } finally { reply.raw.off("close", stop); }
      },
    }, async (request, reply) => {
      const entry = authenticated.get(request);
      if (!entry) return reply.code(401).send({ error: "Invalid gateway credential" });
      let body: unknown;
      try { body = JSON.parse((request.body as Buffer | undefined)?.toString("utf8") ?? ""); }
      catch { return reply.code(400).send({ error: "Invalid Responses request" }); }
      if (!body || typeof body !== "object" || Array.isArray(body) || (body as { model?: unknown }).model !== entry.lease.model) {
        return reply.code(403).send({ error: "Model is outside the review binding" });
      }
      if (!await entry.lease.isActive()) return reply.code(403).send({ error: deps.lane ? "Session model lease ended" : "Review model lease ended" });
      if (closing.signal.aborted || reply.raw.destroyed) return reply.code(503).send();
      const signal = reviewLeaseSignal(reply, entry.lease);
      const { authorization, recordUsage } = entry.lease;
      const observeUpstream = observeCodexRequests(async (url, init) => {
        const response = await fetcher(url, init);
        if (entry.lease.credentialId) deps.observeQuota?.(entry.lease.credentialId, response.headers, "codex");
        return response;
      }, fastify.log, {
        taskId: entry.lease.taskId, gateway: "substrate_actor", recordModelRequest: deps.recordModelRequest, recordUsage,
        reviewStream: deps.lane ? undefined : (body as { stream?: unknown }).stream === true,
      });
      return forwardCodexResponses(request, reply, observeUpstream, {
        bearer: authorization.bearer, presented: entry.presented, nativeOAuth: authorization, isActive: () => entry.lease.isActive(),
      }, new Uint8Array(Buffer.from(JSON.stringify({ ...body, store: false }))), signal);
    });
  });
}

interface ReviewApiKeyLease {
  credentialId?: string;
  model: string;
  apiKey: string;
  isActive(): Promise<boolean>;
}

// Both review protocols use the supervisor's existing actor-authenticated ingress.
const reviewGatewayBase = "/internal/substrate/claude";
export const SUBSTRATE_CLAUDE_GATEWAY_BASE_PATH = reviewGatewayBase + "/v1";

interface ReviewApiKeyGatewayDeps {
  authorize(token: string, gateway: ReviewApiKeyGateway): Promise<ReviewApiKeyLease | undefined>;
  modelUpstream: Pick<ModelUpstream, "fetch">;
  observeQuota?: QuotaObserver;
}

export function registerSubstrateClaudeGateway(fastify: FastifyInstance, deps: ReviewApiKeyGatewayDeps): Promise<void> {
  return registerReviewApiKeyGateway(fastify, deps, reviewGatewayBase);
}

/** Docker has no Actor. The task token identifies the review and its single original grant. */
export function registerDockerGeminiReviewGateway(fastify: FastifyInstance, deps: {
  config: Pick<AppConfig, "credentialsRoot" | "codingAgentAddons">;
  store: Pick<TaskStore, "getTask" | "getCredential" | "listCredentialBindingsForTargets">;
  taskTokens: Pick<CredentialDelivery, "resolve">;
  modelUpstream: Pick<ModelUpstream, "fetch">;
  observeQuota?: QuotaObserver;
}): Promise<void> {
  const binding = async (token: string) => {
    const grant = await deps.taskTokens.resolve(token);
    if (!grant || grant.sessionId) return;
    const task = await deps.store.getTask(grant.taskId);
    if (!task || task.status !== "RUNNING" || !task.runOwner || !(Date.parse(task.runClaimUntil ?? "") > Date.now()) ||
        !usesDockerGeminiReview(deps.config, task)) return;
    const saved = providerResolvedFromTask(task);
    if (saved?.actual !== "custom" || saved.gateway !== "gemini-apikey" || !saved.model ||
        saved.credentialId !== grant.credentialId || !saved.addonBindingId) return;
    const [row, bindings] = await Promise.all([
      deps.store.getCredential(grant.credentialId),
      deps.store.listCredentialBindingsForTargets([
        { targetKind: "project", targetRef: String(task.project.id) },
        ...groupPathsOf(task.project.pathWithNamespace).map(targetRef => ({ targetKind: "group" as const, targetRef })),
        { targetKind: "system" },
      ]),
    ]);
    if (row?.agent !== "addon-agy" || row.method !== "apikey" || row.disabledReason !== undefined ||
        addonCredentialIssue(deps.config, row) || !credentialCandidatesForAgent(bindings, task.agent).some(item =>
          item.id === saved.addonBindingId && item.credentialId === row.id && item.boundByUserId === row.ownerGitlabUserId)) return;
    return { taskId: task.id, owner: task.runOwner, model: saved.model, bindingId: saved.addonBindingId, row };
  };
  return registerReviewApiKeyGateway(fastify, {
    modelUpstream: deps.modelUpstream, observeQuota: deps.observeQuota,
    async authorize(token) {
      const initial = await binding(token);
      if (!initial) return;
      const { row, model } = initial;
      const apiKey = await readAddonApiKey(credentialServerDir(deps.config, row.storageDir ?? row.id));
      if (!apiKey) return;
      return { credentialId: row.id, apiKey, model, async isActive() {
        const live = await binding(token);
        return !!live && live.taskId === initial.taskId && live.owner === initial.owner && live.model === model &&
          live.bindingId === initial.bindingId && live.row.id === row.id && live.row.storageDir === row.storageDir &&
          live.row.ownerGitlabUserId === row.ownerGitlabUserId && live.row.fingerprint === row.fingerprint;
      } };
    },
  }, DOCKER_GEMINI_REVIEW_PATH);
}

async function registerReviewApiKeyGateway(fastify: FastifyInstance, deps: ReviewApiKeyGatewayDeps,
  base: typeof reviewGatewayBase | typeof DOCKER_GEMINI_REVIEW_PATH): Promise<void> {
  const docker = base === DOCKER_GEMINI_REVIEW_PATH;
  const authenticated = new WeakMap<FastifyRequest, { presented: string; lease: ReviewApiKeyLease }>();
  const fetcher: GatewayFetcher = (url, init) => deps.modelUpstream.fetch(url, { ...init, redirect: "error" });
  await fastify.register(async scope => {
    registerRawBodyParser(scope);
    scope.setErrorHandler((error, _request, reply) => {
      const status = error.statusCode && error.statusCode < 500 ? error.statusCode : 503;
      return reply.code(status).send({ error: docker ? "Gemini review request failed" : "Substrate model request failed" });
    });
    for (const [path, gateway] of [
      ["/v1/messages", "claude-apikey"],
      ["/v1/messages/count_tokens", "claude-apikey"],
      ["/v1beta/models/*", "gemini-apikey"],
    ] as const) {
      if (docker && gateway !== "gemini-apikey") continue;
      scope.post(base + path, {
        onRequest: async (request, reply) => {
          const token = docker ? headerValue(request.headers["x-goog-api-key"]) :
            /^Bearer ([A-Za-z0-9_.-]{1,8192})$/.exec(headerValue(request.headers.authorization) ?? "")?.[1];
          const lease = token && await deps.authorize(token, gateway);
          if (!token || !lease) return reply.code(401).send({ error: "Invalid gateway credential" });
          authenticated.set(request, { presented: token, lease });
        },
      }, async (request, reply) => {
        const entry = authenticated.get(request);
        if (!entry) return reply.code(401).send({ error: "Invalid gateway credential" });
        const bytes = (request.body as Buffer | undefined) ?? Buffer.alloc(0);
        let body: unknown;
        try { body = JSON.parse(bytes.toString("utf8")); }
        catch { return reply.code(400).send({ error: "Invalid model request" }); }
        const { apiKey, model } = entry.lease;
        const denied = () => reply.code(403).send({ error: "Model is outside the review binding" });
        if (!body || typeof body !== "object" || Array.isArray(body)) return denied();
        const requestedModel = "model" in body ? body.model : undefined;
        const headers: Record<string, string> = { "content-type": "application/json" };
        let endpoint: string;
        if (gateway === "gemini-apikey") {
          const resource = `/v1beta/models/${model}`;
          const operation = [":generateContent", ":streamGenerateContent?alt=sse"]
            .find(suffix => request.url === base + resource + suffix);
          if (!operation || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(model) ||
              (requestedModel !== undefined && requestedModel !== model && requestedModel !== `models/${model}`)) return denied();
          endpoint = REVIEW_API_KEY_ORIGINS[gateway] + resource + operation;
          headers["x-goog-api-key"] = apiKey;
        } else {
          if (requestedModel !== model) return denied();
          const beta = (request.query as Record<string, unknown> | undefined)?.beta;
          endpoint = REVIEW_API_KEY_ORIGINS[gateway] + path + (beta === "true" ? "?beta=true" : "");
          headers["x-api-key"] = apiKey;
          headers["anthropic-version"] = "2023-06-01";
          for (const name of ANTHROPIC_PASSTHROUGH_REQUEST_HEADERS) {
            const value = headerValue(request.headers[name]);
            if (value) headers[name] = value;
          }
        }
        const serialized = JSON.stringify(body);
        // A tool may have echoed the environment back into the next model turn.
        if (docker && serialized.includes(entry.presented)) return denied();
        if (!await entry.lease.isActive()) return reply.code(403).send({ error: "Review model lease ended" });
        const observedFetcher: GatewayFetcher = async (url, init) => {
          const response = await fetcher(url, init);
          if (entry.lease.credentialId) deps.observeQuota?.(entry.lease.credentialId, response.headers, "api");
          return response;
        };
        return forwardPassthrough(reply, observedFetcher, endpoint, headers,
          new Uint8Array(Buffer.from(serialized)), upstreamErrorRedactor(apiKey, entry.presented),
          gateway === "gemini-apikey" ? "gemini" : "anthropic",
          reviewLeaseSignal(reply, entry.lease));
      });
    }
  });
}

function reviewLeaseSignal(reply: FastifyReply, lease: { isActive(): Promise<boolean> }): AbortSignal {
  const stream = new AbortController();
  const stop = () => {
    reply.raw.off("close", stop);
    reply.raw.off("finish", stop);
    stream.abort();
  };
  reply.raw.once("close", stop);
  reply.raw.once("finish", stop);
  void (async () => {
    while (!stream.signal.aborted) {
      await delay(2000, undefined, { signal: stream.signal, ref: false });
      if (!await lease.isActive()) stop();
    }
  })().catch(stop);
  return stream.signal;
}

/**
 * The pass-through endpoints' one upstream call (the OpenAI endpoints and, D-70, Anthropic Messages): the URL and headers
 * are the caller's (the credential's own base URL and key, whitelisted request headers), the body is forwarded as given.
 * Same discipline as the bridge and /proxy/copilot: the deadline bounds only the wait for response HEADERS, and a client
 * disconnect aborts the upstream request (and with it the body being piped). A success is piped back as a Node stream
 * (Fastify 4 applies no backpressure to Web ReadableStreams); a failure goes through relayUpstreamError.
 */
async function forwardPassthrough(reply: FastifyReply, fetcher: GatewayFetcher, url: string, headers: Record<string, string>,
  body: string | Uint8Array<ArrayBuffer>, redactor: SecretRedactor, shape: UpstreamErrorShape, lease?: AbortSignal): Promise<FastifyReply> {
  const abort = new AbortController();
  const signal = lease ? AbortSignal.any([abort.signal, lease]) : abort.signal;
  const onClose = () => {
    if (!reply.raw.writableFinished) abort.abort();
  };
  reply.raw.once("close", onClose);
  const headersTimer = setTimeout(() => abort.abort(HEADERS_TIMEOUT_SENTINEL), UPSTREAM_HEADERS_TIMEOUT_MS);
  let upstream: Response;
  try {
    upstream = await fetcher(url, { method: "POST", headers, body, signal });
  } catch (error) {
    clearTimeout(headersTimer);
    reply.raw.off("close", onClose);
    if (abort.signal.aborted) {
      if (abort.signal.reason === HEADERS_TIMEOUT_SENTINEL) {
        if (shape === "anthropic" && reply.request.routeOptions.url?.endsWith("/messages")) return messagesHeadersTimeout(reply);
        return reply.code(504).send({ error: "网关未在规定时间内响应" });
      }
      return reply; // client is gone
    }
    if (lease?.aborted) return reply.code(403).send({ error: "Review model lease ended" });
    const { detail, code } = describeUpstreamFetchError(error, redactor);
    reply.request.log.warn({ ...(code ? { code } : {}) }, "Gateway upstream fetch failed");
    return reply.code(502).send({ error: `无法连接网关：${detail}` });
  }
  clearTimeout(headersTimer);
  if (!upstream.ok) {
    try {
      return await relayUpstreamError(reply, upstream, signal, redactor, shape);
    } finally {
      reply.raw.off("close", onClose);
    }
  }
  reply.code(upstream.status);
  for (const name of PASSTHROUGH_RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) reply.header(name, value);
  }
  return reply.send(upstream.body ? Readable.fromWeb(upstream.body as unknown as NodeReadableStream, lease ? { signal } : undefined) : undefined);
}

const SAFE_ERROR_CODE = /^[A-Z][A-Z0-9_]{1,63}$/;

function extractSafeErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current && typeof current === "object"; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && SAFE_ERROR_CODE.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * Classifies an upstream fetch transport failure by its safe error code only.
 * Never relays `error.cause.message`, which can expose private proxy addresses or ports.
 */
function describeUpstreamFetchError(error: unknown, redactor: SecretRedactor): { detail: string; code?: string } {
  const code = extractSafeErrorCode(error);
  const rawMessage = error instanceof Error ? error.message : String(error);
  if (rawMessage !== "fetch failed") {
    return { detail: redactor.redact(rawMessage), ...(code ? { code } : {}) };
  }
  if (!code) return { detail: "模型上游或出口代理连接失败 (fetch failed)" };
  if (code === "UND_ERR_CONNECT_TIMEOUT" || code === "ETIMEDOUT") {
    return { detail: `模型上游或出口代理连接超时 (${code})`, code };
  }
  if (code === "UND_ERR_HEADERS_TIMEOUT") {
    return { detail: `模型上游响应头超时 (${code})`, code };
  }
  if (code === "UND_ERR_SOCKET" || code === "ECONNRESET" || code === "EPIPE") {
    return { detail: `模型上游或出口代理连接中断 (${code})`, code };
  }
  if (code === "ECONNREFUSED") {
    return { detail: `模型上游或出口代理拒绝连接 (${code})`, code };
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return { detail: `模型上游或出口代理域名解析失败 (${code})`, code };
  }
  if (code === "EHOSTUNREACH" || code === "ENETUNREACH") {
    return { detail: `模型上游或出口代理网络不可达 (${code})`, code };
  }
  if (code.startsWith("CERT_") || code.startsWith("ERR_TLS_") ||
      code === "DEPTH_ZERO_SELF_SIGNED_CERT" || code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" ||
      code === "SELF_SIGNED_CERT_IN_CHAIN") {
    return { detail: `模型上游 TLS 握手失败 (${code})`, code };
  }
  return { detail: `模型上游或出口代理传输失败 (${code})`, code };
}

/** Which wire format's error envelope a pass-through endpoint answers with. */
type UpstreamErrorShape = "openai" | "anthropic" | "gemini";

/** How much of an upstream error body is read (the rest is cancelled, not drained), and how long each relayed field is. */
const UPSTREAM_ERROR_BODY_LIMIT_BYTES = 64 * 1024;
const UPSTREAM_ERROR_MESSAGE_CHARS = 2_000;
const UPSTREAM_ERROR_FIELD_CHARS = 128;
/** How long the error body may take once the status arrived: past it the status and retry advice go out with the generic message. */
const UPSTREAM_ERROR_BODY_DEADLINE_MS = 10_000;
/** Retry advice the agents read (codex: Retry-After; opencode and the Anthropic SDK: retry-after-ms, then Retry-After). */
const RETRY_ADVICE_HEADERS = [
  { name: "retry-after", valid: (value: string) => /^\d{1,10}$/.test(value) || (/^[A-Za-z0-9 ,:]+$/.test(value) && !Number.isNaN(Date.parse(value))) },
  { name: "retry-after-ms", valid: (value: string) => /^\d{1,12}(?:\.\d{1,3})?$/.test(value) },
] as const;

function retryAdvice(headers: Headers, redactor: SecretRedactor) {
  const safe: Record<string, string> = {};
  for (const { name, valid } of RETRY_ADVICE_HEADERS) {
    const value = headers.get(name)?.trim();
    // A numeric key may be echoed as an otherwise valid retry delay.
    if (value && valid(value) && redactor.redact(value) === value) safe[name] = value;
  }
  return safe;
}

/** A provider hint for this one rejected attempt. Never schedule a task from it. */
function rateLimitRetryAt(headers: Headers, redactor: SecretRedactor): string | null {
  const advice = retryAdvice(headers, redactor);
  const now = Date.now();
  const retry = advice["retry-after"];
  const ms = advice["retry-after-ms"];
  let next = ms ? now + Math.ceil(Number(ms)) : -Infinity;
  // Respect both hints if the provider sends them together.
  if (retry && /^\d+$/.test(retry)) next = Math.max(next, now + Number(retry) * 1_000);
  else if (retry) {
    const date = new Date(retry);
    if (date.toUTCString() === retry) next = Math.max(next, date.getTime());
  }
  return next >= now ? new Date(next).toISOString() : null;
}

/**
 * Redacts what an upstream error relays: it may echo the request, including the real key this server added and the key
 * or per-task token the client presented. Both by value, every per-task token by its shape, and the generic secret shapes.
 */
function upstreamErrorRedactor(apiKey: string, presented: string | undefined): SecretRedactor {
  const shared = composeRedactors(createTaskRedactor({ secrets: [apiKey, presented] }), createProxyTaskTokenRedactor());
  // The shared value redactor skips values shorter than its minimum length; a gateway key can be that short, and a client
  // holding only a per-task token must never read it back. So both are also replaced exactly, whatever their length.
  // Each also trimmed (fetch trims a header value before it rejects one, e.g. a key stored with an inner newline, and its
  // error message then carries that value) and in its encodeURIComponent form (an upstream may echo it inside a URL).
  const exact = [apiKey, presented].filter((value): value is string => Boolean(value))
    .flatMap((value) => [value, value.trim(), encodeURIComponent(value)].filter((form) => form.length > 0))
    .filter((form, index, forms) => forms.indexOf(form) === index)
    .sort((left, right) => right.length - left.length);
  const redact = (text: string) => exact.reduce((result, value) => result.split(value).join("[REDACTED]"), shared.redact(text));
  return { ...shared, redact, redactUnknown: (value) => typeof value === "string" ? redact(value) : shared.redactUnknown(value), active: true };
}

/**
 * debt-list D-69: a non-2xx upstream answer reaches the agent as its own wire format's error envelope, carrying only the
 * upstream error's message, type and code (redacted, each bounded) and its retry advice headers, so an agent can tell a
 * rate limit, an exhausted quota or an oversized context apart and back off as told. Nothing else of the body is relayed
 * (it may echo the prompt). An unreadable or unrecognised body gives the old text, "网关返回 HTTP <status>", as message.
 */
async function relayUpstreamError(reply: FastifyReply, upstream: Response, signal: AbortSignal, redactor: SecretRedactor,
  shape: UpstreamErrorShape): Promise<FastifyReply> {
  for (const [name, value] of Object.entries(retryAdvice(upstream.headers, redactor))) reply.header(name, value);
  const fields = await readUpstreamErrorFields(upstream.body, signal).catch(() => undefined);
  if (signal.aborted) return reply; // client is gone
  const bounded = (value: string | undefined, limit: number) => value === undefined ? undefined : redactor.redact(value).slice(0, limit);
  const message = bounded(fields?.message, UPSTREAM_ERROR_MESSAGE_CHARS) || `网关返回 HTTP ${upstream.status}`;
  if (shape === "gemini") return reply.code(upstream.status).send({
    error: { code: upstream.status, message, status: bounded(fields?.status, UPSTREAM_ERROR_FIELD_CHARS) },
  });
  const type = bounded(fields?.type, UPSTREAM_ERROR_FIELD_CHARS);
  // A numeric code is relayed only when its text holds nothing redaction would change (a gateway key may be all digits).
  const code = typeof fields?.code === "number"
    ? (redactor.redact(String(fields.code)) === String(fields.code) ? fields.code : undefined)
    : bounded(fields?.code, UPSTREAM_ERROR_FIELD_CHARS);
  reply.code(upstream.status);
  return shape === "openai"
    ? reply.send({ error: { message, type: type ?? null, code: code ?? null } })
    : reply.send({ type: "error", error: { type: type ?? "api_error", message, ...(code !== undefined ? { code } : {}) } });
}

/**
 * The message, type and code of an upstream error body: `{ error: { message, type, code } }` (OpenAI, and Anthropic's
 * `{ type: "error", error: { type, message } }`), or a top-level string `error` / `message`. At most
 * UPSTREAM_ERROR_BODY_LIMIT_BYTES are read; a larger or non-JSON body yields nothing, and the rest is cancelled.
 */
async function readUpstreamErrorFields(body: ReadableStream<Uint8Array> | null, signal: AbortSignal):
  Promise<{ message?: string; type?: string; code?: string | number; status?: string } | undefined> {
  if (!body) return undefined;
  const reader = body.getReader();
  const onAbort = () => void reader.cancel().catch(() => undefined);
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  // A cancelled read ends the loop as done; the partial body then fails to parse and yields nothing.
  const deadline = setTimeout(onAbort, UPSTREAM_ERROR_BODY_DEADLINE_MS);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > UPSTREAM_ERROR_BODY_LIMIT_BYTES) return undefined;
      chunks.push(value);
    }
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener("abort", onAbort);
    await reader.cancel().catch(() => undefined);
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  if (!parsed || typeof parsed !== "object") return undefined;
  const record = parsed as Record<string, unknown>;
  const text = (value: unknown) => typeof value === "string" ? value : undefined;
  if (record.error && typeof record.error === "object") {
    const error = record.error as Record<string, unknown>;
    const code = typeof error.code === "number" && Number.isFinite(error.code) ? error.code : text(error.code);
    return { message: text(error.message), type: text(error.type), code, status: text(error.status) };
  }
  const message = text(record.error) ?? text(record.message);
  return message === undefined ? undefined : { message };
}

async function* sseLines(body: ReadableStream<Uint8Array> | null): AsyncGenerator<string> {
  if (!body) return;
  const decoder = new TextDecoder();
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    yield decoder.decode(value, { stream: true });
  }
}

/**
 * Resolves on whichever of `drain` / `close` / `error` fires first, then
 * removes all three listeners it registered — so N rounds of backpressure
 * over one long-lived stream leave the socket with the same listener count
 * it started with, instead of the two losing listeners from EVERY round
 * accumulating for the life of the connection (MaxListenersExceededWarning,
 * and each closure keeping its captured state alive until the response ends).
 *
 * Resolves immediately, without registering anything, if the response is
 * already destroyed/ended by the time this is called — `close` fires (at
 * most) once, so if the disconnect landed between `write()` returning false
 * and this function running, the event is already gone and a listener
 * registered afterwards would never see it, hanging the caller forever.
 *
 * Exported for unit testing (the accumulation, and the disconnect race, only
 * show up on a real socket over many rounds, which `fastify.inject` cannot
 * simulate).
 */
export function waitForDrainOrClose(raw: ServerResponse): Promise<void> {
  if (raw.destroyed || raw.writableEnded) return Promise.resolve();
  return new Promise((resolve) => {
    const cleanup = () => {
      raw.off("drain", onSettle);
      raw.off("close", onSettle);
      raw.off("error", onSettle);
    };
    const onSettle = () => {
      cleanup();
      resolve();
    };
    raw.once("drain", onSettle);
    raw.once("close", onSettle);
    raw.once("error", onSettle);
  });
}

/** Bounds a non-streaming completion body; a runaway upstream must not grow this process's memory. */
const NON_STREAMING_BODY_LIMIT_BYTES = 16 * 1024 * 1024;

/**
 * Reads a (non-streaming) response body to completion, honoring `signal` —
 * a client disconnect or task cancel aborts the READ, which cancels the
 * underlying stream and releases the upstream connection, rather than
 * silently continuing to consume it after the caller has stopped listening.
 *
 * Exported for unit testing (the reader-cancellation path is awkward to
 * exercise through `fastify.inject`, which has no real socket to close
 * mid-body).
 */
export async function readJsonBody(body: ReadableStream<Uint8Array> | null, signal: AbortSignal): Promise<unknown> {
  if (!body) throw new Error("empty response body");
  const reader = body.getReader();
  const onAbort = () => void reader.cancel().catch(() => undefined);
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > NON_STREAMING_BODY_LIMIT_BYTES) {
        await reader.cancel();
        throw new Error("响应体过大");
      }
      chunks.push(value);
    }
    if (signal.aborted) throw new DOMException("aborted", "AbortError");
    return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
