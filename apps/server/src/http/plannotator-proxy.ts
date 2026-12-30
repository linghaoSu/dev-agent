import { isPlannotatorAssetPath, rewritePlannotatorAssets } from "../plannotator-assets.ts";
import { IssuePlanActionResult, PlanArchiveActionBody, PlanArtifact, isMergeRequestPlanArtifact, parsePlannotatorNativeAction, renderPlanArchiveReply } from "./plan-archive.ts";
import { isRecord, messageFromError } from "./task-enqueue.ts";
import { oauthUserFromRequest } from "./gitlab-user-auth.ts";
import { Readable } from "node:stream";
import type { AppConfig } from "../config.ts";
import type { LocalPlannotatorProxy, LocalPlannotatorSession } from "../local-plannotator.ts";
import type { IssuePlanArtifact, MergeRequestPlanArtifact, PlanArtifactStore, TaskStore } from "../store.ts";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";

export async function proxyLocalPlannotator(
  request: FastifyRequest,
  reply: FastifyReply,
  plannotatorProxy: LocalPlannotatorProxy | undefined,
  store: TaskStore,
  config: AppConfig,
  submitPlanAction?: (
    artifactId: string,
    body: PlanArchiveActionBody,
  ) => Promise<
    | { ok: true; result: IssuePlanActionResult }
    | { ok: false; statusCode: number; error: string }
  >,
): Promise<FastifyReply> {
  if (!plannotatorProxy) {
    return renderMissingPlannotatorSession(request, reply, store, config);
  }
  const artifactId = (request.params as { artifactId?: string }).artifactId;
  if (!artifactId) {
    return reply.code(404).send({ error: "Local Plannotator session not found" });
  }
  const session = await getOrRestartLocalPlannotatorSession(plannotatorProxy, store, config, artifactId);
  if (!session) {
    return renderMissingPlannotatorSession(request, reply, store, config);
  }

  const targetUrl = localPlannotatorTargetUrl(request, artifactId, session.localBaseUrl);
  if (!targetUrl) {
    return reply.code(404).send({ error: "Local Plannotator session not found" });
  }
  const nativeAction = parsePlannotatorNativeAction(request.method, targetUrl.pathname, request.body);
  const headers = proxyRequestHeaders(request.headers);
  // The public route checks permissions and CSRF; the CLI receives a loopback request.
  if (nativeAction) headers.set("origin", targetUrl.origin);
  const response = await fetch(targetUrl, {
    method: request.method,
    headers,
    body: proxyRequestBody(request),
  });
  if (response.ok && nativeAction && submitPlanAction) {
    const actionResult = await submitPlanAction(artifactId, nativeAction);
    if (!actionResult.ok) {
      return reply.code(actionResult.statusCode).send({ error: actionResult.error });
    }
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/html")) {
    const html = injectPlannotatorProxyScript(await response.text(), artifactId, undefined, oauthUserFromRequest(request)?.id);
    return reply
      .header("cache-control", "no-store")
      .code(response.status)
      .type(contentType)
      .send(html);
  }

  if (isPlannotatorAssetPath(targetUrl.pathname) && /\.(?:js|css)$/.test(targetUrl.pathname)) {
    return reply.code(response.status).type(contentType).send(rewritePlannotatorAssets(await response.text(), artifactId));
  }

  for (const [key, value] of response.headers) {
    if (!shouldForwardResponseHeader(key)) {
      continue;
    }
    reply.header(key, value);
  }
  reply.code(response.status);
  if (!response.body) {
    return reply.send();
  }
  return reply.send(Readable.fromWeb(response.body as unknown as NodeReadableStream));
}

const pendingPlannotatorRestarts = new WeakMap<
  LocalPlannotatorProxy,
  Map<string, Promise<LocalPlannotatorSession | undefined>>
>();

// Concurrent first opens of the same artifact share one restart; otherwise each
// would spawn its own Plannotator process and only the last one stays reachable.
export function getOrRestartLocalPlannotatorSession(
  plannotatorProxy: LocalPlannotatorProxy,
  store: PlanArtifactStore,
  config: AppConfig,
  artifactId: string,
): Promise<LocalPlannotatorSession | undefined> {
  let pending = pendingPlannotatorRestarts.get(plannotatorProxy);
  if (!pending) {
    pending = new Map();
    pendingPlannotatorRestarts.set(plannotatorProxy, pending);
  }
  const inFlight = pending.get(artifactId);
  if (inFlight) {
    return inFlight;
  }
  const restart = resolveLocalPlannotatorSession(plannotatorProxy, store, config, artifactId)
    .finally(() => {
      pending.delete(artifactId);
    });
  pending.set(artifactId, restart);
  return restart;
}

async function resolveLocalPlannotatorSession(
  plannotatorProxy: LocalPlannotatorProxy,
  store: PlanArtifactStore,
  config: AppConfig,
  artifactId: string,
): Promise<LocalPlannotatorSession | undefined> {
  const existing = plannotatorProxy.getSession(artifactId);
  if (existing) {
    const existingArtifact = await store.getIssuePlanArtifact(artifactId) ?? await store.getMergeRequestPlanArtifact(artifactId);
    if (existingArtifact && !(await isCurrentPendingPlanArtifact(store, existingArtifact))) {
      plannotatorProxy.stop(artifactId);
      return undefined;
    }
    return existing;
  }
  if (!config.plannotatorExecutable) {
    return undefined;
  }
  const artifact = await store.getIssuePlanArtifact(artifactId) ?? await store.getMergeRequestPlanArtifact(artifactId);
  if (!artifact || !(await isCurrentPendingPlanArtifact(store, artifact))) {
    return undefined;
  }
  try {
    const annotation = await plannotatorProxy.startAnnotation({
      artifactId,
      executable: config.plannotatorExecutable,
      sourcePath: artifact.sourcePath,
      publicBaseUrl: config.publicBaseUrl,
    });
    const currentArtifact = await store.getIssuePlanArtifact(artifactId) ?? await store.getMergeRequestPlanArtifact(artifactId);
    if (!currentArtifact || !(await isCurrentPendingPlanArtifact(store, currentArtifact))) {
      plannotatorProxy.stop(artifactId);
      return undefined;
    }
    if (isMergeRequestPlanArtifact(currentArtifact)) {
      await store.updateMergeRequestPlanArtifactAnnotation({
        artifactId,
        plannotatorUrl: annotation.url,
        plannotatorJson: annotation.json,
      });
    } else {
      await store.updateIssuePlanArtifactAnnotation({
        artifactId,
        plannotatorUrl: annotation.url,
        plannotatorJson: annotation.json,
      });
    }
    return plannotatorProxy.getSession(artifactId);
  } catch (error) {
    console.warn(`Failed to restart local Plannotator session for artifact ${artifactId}: ${messageFromError(error)}`);
    return undefined;
  }
}

export async function isCurrentPendingPlanArtifact(store: PlanArtifactStore, artifact: PlanArtifact): Promise<boolean> {
  // A read-only Issue plan stays unarchived until the user archives it, but has no editor to restart.
  if (artifact.approvalStatus !== "PENDING" || (isRecord(artifact.plannotatorJson) && artifact.plannotatorJson["readOnly"] === true)) {
    return false;
  }
  return isCurrentPlanArtifact(store, artifact);
}

export async function isCurrentIssuePlanArtifact(store: PlanArtifactStore, artifact: IssuePlanArtifact): Promise<boolean> {
  const latest = await store.getLatestIssuePlanArtifact(artifact.projectId, artifact.issueIid);
  return latest?.id === artifact.id;
}

export async function isCurrentMergeRequestPlanArtifact(
  store: PlanArtifactStore,
  artifact: MergeRequestPlanArtifact,
): Promise<boolean> {
  const latest = await store.getLatestMergeRequestPlanArtifact(
    artifact.projectId,
    artifact.mergeRequestIid,
    artifact.headSha,
    artifact.generation,
  );
  return latest?.id === artifact.id;
}

export async function isCurrentPlanArtifact(store: PlanArtifactStore, artifact: PlanArtifact): Promise<boolean> {
  return isMergeRequestPlanArtifact(artifact)
    ? isCurrentMergeRequestPlanArtifact(store, artifact)
    : isCurrentIssuePlanArtifact(store, artifact);
}

export async function renderMissingPlannotatorSession(
  request: FastifyRequest,
  reply: FastifyReply,
  store: TaskStore,
  config: AppConfig,
): Promise<FastifyReply> {
  const artifactId = (request.params as { artifactId?: string }).artifactId;
  if (!artifactId || !isPlannotatorRootRequest(request, artifactId)) {
    return reply.code(404).send({ error: "Local Plannotator session not found" });
  }
  return renderPlanArchiveReply(reply, store, config, artifactId, { localAnnotationUnavailable: true });
}

export function isPlannotatorRootRequest(request: FastifyRequest, artifactId: string): boolean {
  const url = new URL(request.url, "http://ci-agent.local");
  const prefix = `/web/plannotator/${artifactId}`;
  return request.method === "GET" && (url.pathname === prefix || url.pathname === `${prefix}/`);
}

export function localPlannotatorTargetPath(request: FastifyRequest, artifactId: string): string {
  const url = new URL(request.url, "http://ci-agent.local");
  const prefix = `/web/plannotator/${artifactId}`;
  const targetPath = url.pathname === prefix ? "/" : url.pathname.slice(prefix.length) || "/";
  // Collapse leading slashes/backslashes so "//host/x" can never be read as a
  // protocol-relative URL that points the proxy at another host.
  return `/${targetPath.replace(/^[/\\]+/, "")}${url.search}`;
}

export function localPlannotatorTargetUrl(
  request: FastifyRequest,
  artifactId: string,
  localBaseUrl: string,
): URL | undefined {
  const base = new URL(localBaseUrl);
  const target = new URL(localPlannotatorTargetPath(request, artifactId), base);
  return target.origin === base.origin ? target : undefined;
}

export function proxyRequestHeaders(headers: FastifyRequest["headers"]): Headers {
  const forwarded = new Headers();
  for (const [key, value] of Object.entries(headers)) {
    if (!shouldForwardRequestHeader(key) || value === undefined) {
      continue;
    }
    forwarded.set(key, Array.isArray(value) ? value.join(", ") : String(value));
  }
  return forwarded;
}

export function proxyRequestBody(request: FastifyRequest): BodyInit | undefined {
  if (request.method === "GET" || request.method === "HEAD") {
    return undefined;
  }
  const body = request.body;
  if (body === undefined) {
    return undefined;
  }
  if (typeof body === "string") {
    return body;
  }
  if (body instanceof Uint8Array) {
    const copy = new Uint8Array(body.byteLength);
    copy.set(body);
    return copy.buffer;
  }
  return JSON.stringify(body);
}

export function shouldForwardRequestHeader(key: string): boolean {
  // CI Agent's own session cookie and bearer token are never needed by the
  // local Plannotator process, so they must not leave this server.
  return ![
    "authorization",
    "connection",
    "content-length",
    "cookie",
    "host",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
  ].includes(key.toLowerCase());
}

export function shouldForwardResponseHeader(key: string): boolean {
  return ![
    "connection",
    "content-encoding",
    "content-length",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "set-cookie",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
  ].includes(key.toLowerCase());
}

// Drop a finished continuation so an explicit refresh starts a normal open.
export const CLEAR_PLAN_WAIT = "history.replaceState(history.state, '', location.pathname + location.hash);";

export function injectPlannotatorProxyScript(html: string, artifactId: string,
  native?: { nonce: string; actorUid: string; continued?: boolean }, viewerId?: number): string {
  const prefix = `/web/plannotator/${escapeScriptString(artifactId)}`;
  const script = [
    native ? `<script nonce="${escapeScriptString(native.nonce)}">` : "<script>",
    "(() => {",
    ...(native?.continued ? [CLEAR_PLAN_WAIT] : []),
    `  const prefix = "${prefix}";`,
    "  const rewrite = (value) => {",
    "    if (typeof value === 'string' && value.startsWith('/api/')) return prefix + value;",
    "    if (value instanceof URL && value.origin === location.origin && value.pathname.startsWith('/api/')) {",
    "      const next = new URL(value.href);",
    "      next.pathname = prefix + next.pathname;",
    "      return next;",
    "    }",
    "    return value;",
    "  };",
    "  const originalFetch = window.fetch.bind(window);",
    ...(native || viewerId !== undefined ? [
      "  window.fetch = async (input, init) => {",
      // The native editor omits external collaboration. Keep the pinned
      // client's fallback poll local while preserving its unsupported status.
      ...(native ? ["    if (input === '/api/external-annotations' && init === undefined) return new Response(null, { status: 404 });"] : []),
      "    const original = input instanceof Request ? new URL(input.url) : new URL(input, location.href);",
      "    const next = rewrite(original);",
      "    if (next === original) return originalFetch(input, init);",
      "    const request = input instanceof Request ? new Request(next, input) : new Request(next);",
      "    const headers = new Headers(init?.headers ?? request.headers);",
      native ? `    headers.set("x-ci-agent-plan-actor", "${escapeScriptString(native.actorUid)}");`
        : `    if (original.pathname.startsWith('/api/ai/') || original.pathname === '/api/draft') headers.set("x-ci-agent-plan-viewer", "${viewerId}");`,
      "    const result = await originalFetch(request, { ...init, headers });",
      "    if ((init?.method ?? request.method) === 'POST' && next.pathname === prefix + '/api/approve' && !result.ok) {",
      "      throw new Error('Approval was not accepted');",
      "    }",
      "    return result;",
      "  };",
    ] : [
    "  window.fetch = (input, init) => {",
    "    if (input instanceof Request) {",
    "      const nextUrl = rewrite(new URL(input.url));",
    "      const next = nextUrl === input.url ? input : new Request(nextUrl, input);",
    "      return originalFetch(next, init);",
    "    }",
    "    return originalFetch(rewrite(input), init);",
    "  };",
    ]),
    "  if (window.EventSource) {",
    "    const OriginalEventSource = window.EventSource;",
    "    window.EventSource = function(url, config) { return new OriginalEventSource(rewrite(url), config); };",
    "  }",
    "  if (window.WebSocket) {",
    "    const OriginalWebSocket = window.WebSocket;",
    "    window.WebSocket = function(url, protocols) {",
    "      const rewritten = rewrite(url);",
    "      const next = new URL(String(rewritten), location.href);",
    "      next.protocol = next.protocol === 'https:' ? 'wss:' : 'ws:';",
    "      return protocols === undefined ? new OriginalWebSocket(next) : new OriginalWebSocket(next, protocols);",
    "    };",
    "  }",
    "})();",
    "</script>",
  ].join("");
  return rewritePlannotatorAssets(html, artifactId).replace(/<head([^>]*)>/i, `<head$1>${script}`);
}

export function escapeScriptString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/</g, "\\x3c");
}
