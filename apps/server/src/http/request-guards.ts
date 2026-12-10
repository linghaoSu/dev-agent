// Request guards for every route: no-store headers on CLI responses and the
// GitLab OAuth / scope / origin checks run in preValidation. Moved out of
// createServerApp (app.ts) together with the route classifiers they use
// (consolidation-plan-2026-11 §5 1.1).
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppConfig } from "../config.ts";
import { clearGitLabSessionCookie, hasReadScope, hasWriteScope, setOauthUser, type GitLabUserAuth } from "./gitlab-user-auth.ts";
import { hasSameOrigin, requiresSameOriginCookieAuth } from "./operator-auth.ts";
import { isUsernameInList } from "./credentials.ts";
import { isPlaywrightPreviewFramePath } from "./playwright-preview.ts";

export interface RequestGuardDeps {
  userAuth: Pick<GitLabUserAuth, "enabled" | "authenticate">;
  config: AppConfig;
  /** Only its presence matters: CLI control bearer requests skip OAuth when control is configured. */
  cliControl?: unknown;
  /** POST routes that only read (a capability module's reader endpoints) and so need read scope, not write. */
  isReaderPost: (method: string, path: string) => boolean;
}

export function registerRequestGuards(fastify: FastifyInstance, { userAuth, config, cliControl, isReaderPost }: RequestGuardDeps): void {
  fastify.addHook("onRequest", async (request, reply) => {
    const path = request.url.split("?")[0] ?? "";
    if (path.startsWith("/api/cli/") || /^\/api\/tasks\/[^/]+\/watch$/.test(path)) {
      reply.header("cache-control", "no-store");
      reply.header("referrer-policy", "no-referrer");
      reply.header("x-content-type-options", "nosniff");
    }
  });
  fastify.addHook("preValidation", async (request, reply) => {
    const path = request.url.split("?")[0] ?? "";
    const artifactManagementRoute = isArtifactManagementRoute(path);
    const artifactAuthError = (status: number, code: string, message: string, extra?: Record<string, string>) => {
      // Artifact management contract requires {code,message} for all non-2xx.
      if (artifactManagementRoute) {
        return reply.code(status).send({ code, message, ...extra });
      }
      return reply.code(status).send({ error: message, ...extra });
    };

    if (artifactManagementRoute && !userAuth.enabled) {
      return artifactAuthError(
        503,
        "unavailable",
        "GitLab OAuth is required for artifact source management",
      );
    }

    // Deployments either configure GitLab OAuth or run the console fully
    // open (trusted network). The legacy operator-token mode is removed.
    if (!userAuth.enabled) {
      return;
    }
    // These exact routes independently revalidate task-scoped grants. The
    // control service never accepts watch grants or cookie-only writes.
    if (isCliWatchBearerRequest(request) || cliControl && isCliControlBearerRequest(request)) return;
    const protectedRoute = isGitLabUserProtectedRoute(request);
    const logoutRoute = path === "/api/auth/gitlab/logout";
    if (!protectedRoute && !logoutRoute) return;
    if (requiresSameOriginCookieAuth(request) && !hasSameOrigin(request, config)) {
      return artifactManagementRoute
        ? artifactAuthError(403, "forbidden", "GitLab origin rejected")
        : reply.code(403).send({ error: "GitLab origin rejected" });
    }
    if (!protectedRoute) return;
    let user;
    try {
      user = request.method === "GET" && isPlaywrightPreviewFramePath(path)
        ? await userAuth.authenticate(request, { previewFrame: true })
        : await userAuth.authenticate(request);
    } catch (error) {
      if (isGitLabAuthUnavailable(error)) {
        return artifactManagementRoute
          ? artifactAuthError(503, "unavailable", error.message)
          : reply.code(503).send({ error: error.message });
      }
      throw error;
    }
    if (!user) {
      clearGitLabSessionCookie(request, reply, config);
      if (isBrowserNavigationToWebPage(request)) {
        return reply.redirect(`/api/auth/gitlab/start?returnTo=${encodeURIComponent(request.url)}`);
      }
      return artifactManagementRoute
        ? artifactAuthError(401, "unauthorized", "GitLab authentication required")
        : reply.code(401).send({ error: "GitLab authentication required" });
    }
    if (!hasReadScope(user)) {
      return artifactManagementRoute
        ? artifactAuthError(403, "forbidden", "GitLab read authorization required")
        : reply.code(403).send({ error: "GitLab read authorization required" });
    }
    if ((artifactManagementRoute || requiresGitLabWriteScope(request, isReaderPost)) && !hasWriteScope(user)) {
      const upgradeUrl = `/api/auth/gitlab/start?returnTo=${encodeURIComponent(request.url)}`;
      return artifactManagementRoute
        ? artifactAuthError(403, "forbidden", "GitLab write authorization required", { upgradeUrl })
        : reply.code(403).send({ error: "GitLab write authorization required", upgradeUrl });
    }
    setOauthUser(request, user);
    if (
      artifactManagementRoute &&
      !isUsernameInList(user.username, config.artifactManagerUsers)
    ) {
      return artifactAuthError(403, "forbidden", "GitLab user is not an artifact source manager");
    }
  });
}

function isGitLabUserProtectedRoute(request: FastifyRequest): boolean {
  if (request.method === "OPTIONS") return false;
  const path = request.url.split("?")[0] ?? "";
  if (path === "/healthz" || path === "/gitlab/webhook") return false;
  if (path === "/api/locale" && (request.method === "GET" || request.method === "HEAD")) return false;
  if (path === "/api/auth/gitlab/start" || path === "/api/auth/gitlab/callback" || path === "/api/auth/gitlab/logout") return false;
  // The CLI has no identity before pairing: only creation and poll-secret polling are anonymous.
  if (request.method === "POST" && (/^\/api\/cli\/(?:control-)?pairings$/.test(path) || /^\/api\/cli\/(?:control-)?pairings\/[^/]+\/poll$/.test(path))) return false;
  if (path.startsWith("/api/assets/")) return false;
  if (isSessionAttachTokenRequest(request)) return false;
  if (/^\/web\/plans\/[^/]+\/source\.md$/.test(path)) return false;
  return path.startsWith("/api/") || path.startsWith("/web/plans/") ||
    path.startsWith("/web/plannotator/") || path.startsWith("/web/tasks/");
}

/**
 * A top-level browser navigation to one of the server-rendered pages
 * (Plannotator, plan archive, terminal). A JSON 401 leaves the operator on a
 * blank tab with no way forward; these are the only requests where the
 * browser will follow a redirect into the OAuth flow and come back to the
 * page it wanted. XHR/fetch from the console and the pages' own API calls
 * keep the 401 so clients can handle it.
 */
function isBrowserNavigationToWebPage(request: FastifyRequest): boolean {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  const path = request.url.split("?")[0] ?? "";
  if (!path.startsWith("/web/") && !/^\/api\/cli\/(?:control-)?pairings\/[^/]+$/.test(path)) return false;
  const mode = request.headers["sec-fetch-mode"];
  const dest = request.headers["sec-fetch-dest"];
  if (mode && mode !== "navigate") return false;
  if (dest && dest !== "document" && dest !== "iframe") return false;
  return String(request.headers.accept ?? "").includes("text/html");
}

function requiresGitLabWriteScope(request: FastifyRequest, isReaderPost: RequestGuardDeps["isReaderPost"]): boolean {
  const path = request.url.split("?")[0] ?? "";
  // Approving read-only watch needs only read scope; control approval needs write.
  if (request.method === "POST" && /^\/api\/cli\/pairings\/[^/]+\/approve$/.test(path)) return false;
  // A personal star is local to the console and never writes to GitLab.
  if (request.method === "PUT" && /^\/api\/project-stars\/[1-9]\d*$/.test(path)) return false;
  if (isReaderPost(request.method, path)) return false;
  return request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS" ||
    path === "/api/tasks/" ||
    /^\/api\/tasks\/[^/]+\/session$/.test(path) ||
    /^\/api\/cli\/control-pairings\/[^/]+$/.test(path) ||
    /^\/web\/tasks\/[^/]+\/terminal$/.test(path);
}

const SESSION_ROUTE = /^\/api\/tasks\/[^/]+\/session$/;
// Session attach tokens are randomBytes(24).toString("base64url"): exactly 32
// characters. CLI watch/control grants are 43, so neither Bearer exemption
// below can be satisfied with the other's credential.
const SESSION_BEARER = /^Bearer ([A-Za-z0-9_-]{32})$/;

/**
 * The attach token a Session WebSocket presents: `Authorization: Bearer` from
 * the CLI clients, `?token=` from the browser link and older clients. When
 * both are present they must be identical (`conflict` otherwise). A header
 * that does not have the exact Bearer shape is not a token source at all.
 */
export function sessionAttachToken(request: FastifyRequest): { token?: string; conflict: boolean } {
  const query = (request.query as { token?: unknown }).token;
  const fromQuery = typeof query === "string" && query ? query : undefined;
  const fromHeader = SESSION_BEARER.exec(request.headers.authorization ?? "")?.[1];
  return { token: fromHeader ?? fromQuery, conflict: Boolean(fromHeader && fromQuery && fromHeader !== fromQuery) };
}

/**
 * Skips the OAuth preValidation for the Session WebSocket only when it carries
 * an attach token, which the route then validates itself (consumeCliToken /
 * the open-mode attach token). The `?token=` branch is unchanged; the header
 * branch adds only GET on this one path with an exact-shape Bearer value.
 */
function isSessionAttachTokenRequest(request: FastifyRequest): boolean {
  const path = request.url.split("?")[0] ?? "";
  if (!SESSION_ROUTE.test(path)) return false;
  if ((request.query as { token?: unknown }).token) return true;
  return request.method === "GET" && SESSION_BEARER.test(request.headers.authorization ?? "");
}

export function isCliControlBearerRequest(request: FastifyRequest): boolean {
  const path = request.url.split("?")[0] ?? "";
  return /^Bearer [A-Za-z0-9_-]{43}$/.test(request.headers.authorization ?? "") &&
    ((request.method === "GET" || request.method === "POST") && /^\/api\/tasks\/[^/]+\/control$/.test(path)
      || request.method === "GET" && /^\/api\/tasks\/[^/]+\/control\/operations\/[^/]+$/.test(path));
}

export function isCliWatchBearerRequest(request: FastifyRequest): boolean {
  return (request.method === "GET" || request.method === "HEAD") &&
    /^\/api\/tasks\/[^/]+\/watch$/.test(request.url.split("?")[0] ?? "") &&
    /^Bearer [A-Za-z0-9_-]{43}$/.test(request.headers.authorization ?? "");
}

function isArtifactManagementRoute(path: string): boolean {
  return path === "/api/artifacts/v1/sources" ||
    path === "/api/artifacts/v1/gc" ||
    /^\/api\/artifacts\/v1\/sources\/[^/]+(?:\/(?:sync|enabled))?$/.test(path);
}

function isGitLabAuthUnavailable(error: unknown): error is Error & { statusCode: 503 } {
  return error instanceof Error
    && "statusCode" in error
    && (error as Error & { statusCode?: number }).statusCode === 503;
}
