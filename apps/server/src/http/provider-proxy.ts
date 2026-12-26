import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import type { FastifyInstance, FastifyRequest } from "fastify";

import {
  COPILOT_API_BASE,
  COPILOT_EDITOR_VERSION,
  COPILOT_INTEGRATION_ID,
  COPILOT_USER_AGENT,
  type CopilotAuthManager,
  type CopilotCatalogModel,
  CopilotCredentialMethodMismatchError,
  CopilotCredentialUnusableError,
} from "../provider-auth.ts";
import type { CredentialDelivery } from "../credential-delivery.ts";
import {
  anthropicRequestToResponses, responsesResultToAnthropic, translateResponsesStreamToAnthropic,
} from "../anthropic-responses-bridge.ts";
import { BridgeUnsupportedError } from "../anthropic-openai-bridge.ts";
import {
  anthropicRequestToCopilotChat, copilotChatResultToAnthropic, translateCopilotChatStreamToAnthropic,
} from "../anthropic-copilot-chat-bridge.ts";
import { messagesHeadersTimeout, readJsonBody, UPSTREAM_HEADERS_TIMEOUT_MS } from "./gateway-proxy.ts";
import { tokensEqual } from "./operator-auth.ts";

/**
 * The per-task token check: the credential delivery's `resolve` (credential-delivery.ts, consolidation-plan-2026-11
 * 「1.6 的 MR 拆分」C4). Unknown / revoked / expired all give undefined; a hit names the bound credential.
 */
export type ProviderProxyTokenLookup = Pick<CredentialDelivery, "resolve">;

/** Which of the two independent token families let the request through. */
type ProxyAuthorization =
  | { kind: "task"; credentialId: string; taskId: string; sessionId?: string }
  | { kind: "static" };

/**
 * Pass-through inference proxy for GitHub Copilot.
 *
 * Runner CLIs are configured (provider-config.ts) with base URL
 * `<server>/proxy/copilot` and the deployment's stable proxy token as their
 * API key. This route swaps that token for a fresh short-lived Copilot bearer
 * on every request and forwards the body verbatim. Tasks can outlive the
 * upstream bearer because the runner does not retain it.
 *
 * Native endpoints stay byte-exact. A bound model advertising only OpenAI
 * endpoints uses a protocol bridge, preferring Responses over Chat.
 */
/** Distinguishes our own headers deadline from a client disconnect in abort.reason. */
const HEADERS_TIMEOUT_SENTINEL = Symbol("copilot-headers-timeout");

export async function registerProviderProxy(
  fastify: FastifyInstance,
  input: {
    copilot: CopilotAuthManager;
    /** Deployment-wide transitional token; removed by P3-5. */
    proxyToken?: string;
    /** Absent means pure static-token mode — exactly today's behaviour. */
    taskTokens?: ProviderProxyTokenLookup;
    /**
     * Called when a task token authenticates but the credential behind it is
     * unusable. Absent = no audit (pure static-token deployments, and every
     * existing test, need no wiring).
     */
    recordCredentialDenied?: (input: { taskId: string; credentialId: string; message: string }) => Promise<void>;
    observeQuota?: import("../credential-quota.ts").QuotaObserver;
    fetcher?: typeof fetch;
  },
): Promise<void> {
  const fetcher = input.fetcher ?? fetch;

  // #82 P3-5: the deployment-wide static proxy token is transitional (P3-2
  // replaces it with per-task tokens, P4-3 deletes it). One warn per process,
  // not per request — /proxy/copilot is on every inference call, and "this
  // deployment still uses the static token" is a boolean fact.
  let legacyTokenWarned = false;
  const warnLegacyStaticToken = (request: FastifyRequest): void => {
    if (legacyTokenWarned) return;
    legacyTokenWarned = true;
    request.log.warn(
      { deprecation: "provider_proxy_static_token" },
      "/proxy/copilot 仍在使用部署级静态 proxy-token 鉴权（过渡期能力，PROVIDER_PROXY_LEGACY_TOKEN=off 可提前关闭，将在后续版本移除）",
    );
  };

  // Encapsulated scope: body parsing is replaced with raw buffers ONLY under
  // /proxy/copilot, so forwarding is byte-exact (no reparse/reserialize, which
  // could disturb streaming or unicode edge cases upstream) and the rest of
  // the app keeps Fastify's normal JSON parser.
  await fastify.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: 64 * 1024 * 1024 }, (_request, payload, done) => {
      done(null, payload);
    });

    scope.all("/*", async (request, reply) => {
      const authorization = await authorized(request, input.taskTokens, input.proxyToken);
      if (!authorization) {
        return reply.code(401).send({ error: "Invalid provider proxy token" });
      }
      request.log.debug({ proxyTokenKind: authorization.kind }, "Provider proxy authorized");
      if (authorization.kind !== "task") {
        warnLegacyStaticToken(request);
      }

      let bearer: string;
      try {
        bearer = authorization.kind === "task"
          ? await input.copilot.getBearerForCredential(authorization.credentialId)
          // No credentialId lookup on this branch: the static token predates
          // per-credential tokens and must keep resolving through the
          // deployment-level credential file, or every legacy container breaks.
          : await input.copilot.getBearer();
      } catch (error) {
        // phase 2 2.8 N5: a per-task token whose credential is not a Copilot one (a custom gateway credential's token) is
        // not a token this route accepts: the same 401 and text as any other refused token, no audit row, no upstream
        // call. Read off the credential row getBearerForCredential already loads, so the hot path gains no read.
        if (authorization.kind === "task" && error instanceof CopilotCredentialMethodMismatchError) {
          return reply.code(401).send({ error: "Invalid provider proxy token" });
        }
        // The token itself authenticated; what failed is the credential behind
        // it. Only this case is audited — CopilotUnreachableError is an
        // upstream wobble unrelated to the credential, and auditing it would
        // write one row per inference call during any GitHub incident.
        if (authorization.kind === "task" && error instanceof CopilotCredentialUnusableError) {
          await input.recordCredentialDenied?.({
            taskId: authorization.taskId,
            credentialId: authorization.credentialId,
            message: error.message,
          }).catch((auditError: unknown) => {
            request.log.warn({ err: auditError }, "failed to record credential_denied audit event");
          });
        }
        // ProviderAuthError, CopilotUnreachableError and
        // CopilotCredentialUnusableError all carry a status written for this
        // response. Matching on the field rather than on ProviderAuthError
        // alone keeps "Copilot unavailable" a 503: falling through to
        // Fastify's default handler would answer 500, which runner CLIs
        // retry differently.
        const statusCode = (error as { statusCode?: unknown }).statusCode;
        if (typeof statusCode === "number" && statusCode >= 400 && statusCode < 600) {
          return reply.code(statusCode).send({ error: error instanceof Error ? error.message : String(error) });
        }
        throw error;
      }

      const suffix = requestPath(request).slice("/proxy/copilot".length) || "/";
      const search = request.url.includes("?") ? request.url.slice(request.url.indexOf("?")) : "";
      const rawBody = (request.body as Buffer | undefined) ?? Buffer.alloc(0);
      let bridge: {
        endpoint: string;
        format: "responses" | "chat";
        request: ReturnType<typeof anthropicRequestToResponses> | ReturnType<typeof anthropicRequestToCopilotChat>;
      } | undefined;
      const isMessages = request.method === "POST" && suffix === "/v1/messages";
      if (authorization.kind === "task" && isMessages) {
        const messages = parseMessages(rawBody);
        if (messages) {
          const catalog = await input.copilot.modelsForInference(authorization.credentialId);
          const model = catalog?.models.find(({ id }) => id === messages.model);
          const transport = copilotMessagesTransport(model);
          if (transport) {
            const key = createHash("sha256").update(JSON.stringify([
              authorization.credentialId, authorization.taskId, authorization.sessionId ?? null,
            ])).digest("hex");
            try {
              bridge = {
                ...transport,
                request: transport.format === "responses"
                  ? anthropicRequestToResponses(messages, key, model?.reasoningEfforts)
                  : anthropicRequestToCopilotChat(messages, key, model?.reasoningEfforts),
              };
            } catch (error) {
              return reply.code(400).send({ type: "error", error: { type: "invalid_request_error",
                message: error instanceof BridgeUnsupportedError ? error.message : "Copilot cannot convert this Anthropic Messages request" } });
            }
          }
        }
      }
      // Catalog discovery can outlive the client connection.
      if (reply.raw.destroyed) return reply;
      // A cancelled task closes the runner's connection; the upstream fetch
      // must die with it or repeated cancels pile up outbound connections
      // (a previous review review). The disconnect signal is the RESPONSE socket's
      // close: `request.raw` fires `close` on normal completion too once the
      // body is consumed (end → close), which would abort every healthy call.
      // `reply.raw.close` without `writableFinished` is a real client abort.
      const abort = new AbortController();
      const onClose = () => {
        if (!reply.raw.writableFinished) {
          abort.abort();
        }
      };
      reply.raw.once("close", onClose);
      // Clearable timer, NOT AbortSignal.timeout: the deadline must stop
      // counting once headers arrive, or it would sever streaming responses
      // (SSE routinely outlives 120s) mid-body.
      const headersStartedAt = performance.now();
      const transport = bridge?.format ?? "native";
      const taskId = authorization.kind === "task" ? authorization.taskId : undefined;
      const headersTimer = setTimeout(() => abort.abort(HEADERS_TIMEOUT_SENTINEL), UPSTREAM_HEADERS_TIMEOUT_MS);
      let upstream: Response;
      try {
        upstream = await fetcher(`${COPILOT_API_BASE}${bridge?.endpoint ?? `${suffix}${search}`}`, {
          method: request.method,
          headers: {
            authorization: `Bearer ${bearer}`,
            "content-type": bridge ? "application/json" : headerValue(request.headers["content-type"]) ?? "application/json",
            accept: bridge?.request.stream ? "text/event-stream" : headerValue(request.headers.accept) ?? "application/json",
            "editor-version": COPILOT_EDITOR_VERSION,
            "copilot-integration-id": COPILOT_INTEGRATION_ID,
            "user-agent": COPILOT_USER_AGENT,
            // Claude Code sends anthropic-* protocol headers that upstream needs.
            ...(!bridge ? passthroughHeaders(request, ["anthropic-version", "anthropic-beta"]) : {}),
          },
          body: request.method === "GET" || request.method === "HEAD"
            ? undefined
            : bridge ? JSON.stringify(bridge.request) : new Uint8Array(rawBody),
          signal: abort.signal,
        });
      } catch (error) {
        clearTimeout(headersTimer);
        reply.raw.off("close", onClose);
        if (abort.signal.aborted) {
          if (abort.signal.reason === HEADERS_TIMEOUT_SENTINEL) {
            request.log.warn({ taskId, transport, elapsedMs: Math.round(performance.now() - headersStartedAt),
              timeoutMs: UPSTREAM_HEADERS_TIMEOUT_MS }, "Copilot upstream response headers timed out");
            if (isMessages) return messagesHeadersTimeout(reply);
            return reply.code(504).send({ error: "Copilot upstream did not respond in time" });
          }
          // Client is gone; nothing to answer.
          return reply;
        }
        throw error;
      }
      // Headers arrived: stop the deadline so long streams are never cut; the
      // client-disconnect listener stays armed for the body.
      clearTimeout(headersTimer);
      if (authorization.kind === "task") input.observeQuota?.(authorization.credentialId, upstream.headers, "copilot");
      if (upstream.status >= 500) {
        request.log.warn({ taskId, transport, upstreamStatus: upstream.status, elapsedMs: Math.round(performance.now() - headersStartedAt) },
          "Copilot upstream returned a server error");
      }

      if (bridge && upstream.ok) {
        if (bridge.request.stream && upstream.body && upstream.headers.get("content-type")?.includes("text/event-stream")) {
          const events = bridge.format === "responses"
            ? translateResponsesStreamToAnthropic(upstream.body, bridge.request.model, abort.signal)
            : translateCopilotChatStreamToAnthropic(upstream.body, abort.signal);
          return reply.type("text/event-stream").send(Readable.from(events));
        }
        try {
          if (bridge.request.stream) {
            await upstream.body?.cancel();
            throw new Error("Copilot did not return an event stream");
          }
          const result = await readJsonBody(upstream.body, abort.signal);
          return reply.send(bridge.format === "responses"
            ? responsesResultToAnthropic(result as Parameters<typeof responsesResultToAnthropic>[0])
            : copilotChatResultToAnthropic(result as Parameters<typeof copilotChatResultToAnthropic>[0]));
        } catch {
          if (abort.signal.aborted) return reply;
          return reply.code(502).send({ type: "error", error: { type: "api_error",
            message: "Copilot returned an invalid response" } });
        } finally {
          reply.raw.off("close", onClose);
        }
      }

      reply.code(upstream.status);
      for (const name of ["content-type", "cache-control"]) {
        const value = upstream.headers.get(name);
        if (value) {
          reply.header(name, value);
        }
      }
      // Convert to a Node stream (same as plannotator-proxy.ts): Fastify 4.x
      // does not apply backpressure to Web ReadableStreams
      // (GHSA-mrq3-vjjr-p77c), so a slow-reading runner could grow the buffer
      // unboundedly while Copilot keeps streaming. Node streams pipe with
      // backpressure and keep SSE incremental.
      return reply.send(upstream.body ? Readable.fromWeb(upstream.body as unknown as NodeReadableStream) : undefined);
    });
  }, { prefix: "/proxy/copilot" });
}

function parseMessages(body: Buffer): Parameters<typeof anthropicRequestToResponses>[0] | undefined {
  try {
    const parsed = JSON.parse(body.toString("utf8")) as Parameters<typeof anthropicRequestToResponses>[0];
    if (typeof parsed?.model === "string") return parsed;
  } catch {
    // Let the original endpoint handle malformed requests.
  }
  return undefined;
}

function copilotMessagesTransport(model: CopilotCatalogModel | undefined): { endpoint: string; format: "responses" | "chat" } | undefined {
  if (!model) return undefined;
  if (!model.supportedEndpoints?.length) {
    // CAPI's legacy GPT-3.5/4 catalog omits endpoints. VS Code uses Chat in this case.
    const legacyGpt = /^gpt-(?:3\.5(?:-|$)|4(?:[.-]|o(?:-|$)|$))/i.test(model.id);
    if (legacyGpt && /^(?:azure )?openai$/i.test(model.vendor ?? "")) return { endpoint: "/chat/completions", format: "chat" };
    return undefined;
  }
  const paths = model.supportedEndpoints.map((path) => path.replace(/\/+$/, ""));
  if (paths.includes("/v1/messages") || paths.includes("/messages")) return undefined;
  const responses = paths.find((path) => path === "/responses") ?? paths.find((path) => path === "/v1/responses");
  if (responses) return { endpoint: responses, format: "responses" };
  const chat = paths.find((path) => path === "/chat/completions") ?? paths.find((path) => path === "/v1/chat/completions");
  return chat ? { endpoint: chat, format: "chat" } : undefined;
}

/**
 * The two token families are independent branches, not a fallback chain: a
 * per-task token names its own credential, a static token names the deployment's.
 * A request that matches neither is the only way to get a 401.
 */
async function authorized(
  request: FastifyRequest,
  taskTokens: ProviderProxyTokenLookup | undefined,
  proxyToken: string | undefined,
): Promise<ProxyAuthorization | undefined> {
  const candidates = [
    bearerToken(headerValue(request.headers.authorization)),
    headerValue(request.headers["x-api-key"]),
  ];
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    if (taskTokens) {
      // A lookup failure must degrade to "no task token matched", never to a
      // 500: `resolve` reads the database, and this route is the hot path for
      // every inference call. A connection-pool wobble — or the window between
      // deploying this code and running `prisma migrate deploy`, where the
      // table does not exist yet — would otherwise take down Copilot for the
      // containers that carry the static token too, since the static branch
      // sits after this one. Under enforce the outcome is still fail-closed:
      // no static token configured (or a mismatch) ends in 401.
      const hit = await taskTokens.resolve(candidate).catch((error: unknown) => {
        request.log.warn({ err: error }, "proxy task token lookup failed; falling through to the static token");
        return undefined;
      });
      if (hit) {
        return { kind: "task", ...hit };
      }
    }
    if (proxyToken && tokensEqual(candidate, proxyToken)) {
      return { kind: "static" };
    }
  }
  return undefined;
}

function bearerToken(value: string | undefined): string | undefined {
  return value?.startsWith("Bearer ") ? value.slice("Bearer ".length).trim() : undefined;
}

function passthroughHeaders(request: FastifyRequest, names: string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of names) {
    const value = headerValue(request.headers[name]);
    if (value) {
      result[name] = value;
    }
  }
  return result;
}

function requestPath(request: FastifyRequest): string {
  return request.url.split("?")[0] ?? "";
}

function headerValue(value: string | string[] | undefined): string | undefined {
  const candidate = Array.isArray(value) ? value[0] : value;
  return candidate?.trim() || undefined;
}
