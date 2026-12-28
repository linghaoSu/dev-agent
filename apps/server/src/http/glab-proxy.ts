import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";

import type { Task } from "@ci-agent/shared";

import type { ActorWriteAuthUser } from "../actor-identity.ts";
import { GLAB_PROXY_GRANT_PREFIX, readGlabProxyGrant, type GlabProxyGrant } from "../glab-proxy-grant.ts";

export interface GlabProxyRouteInput {
  gitlabUrl: string;
  gitlabToken: string;
  key: Buffer;
  getTask(id: string): Promise<Task | undefined>;
  authenticateUserId?(gitlabUserId: number): Promise<ActorWriteAuthUser | undefined>;
  isSessionLive?(taskId: string, sessionId: string): Promise<boolean>;
  isActorLive?(taskId: string, actorUid: string): Promise<boolean>;
  fetcher?: typeof fetch;
  now?: () => Date;
}

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Sensitive GitLab endpoints that are never exposed through the container glab
 * proxy, even for read requests, to avoid leaking tokens, keys, or CI secrets.
 */
const BLOCKED_READ_PATTERNS = [
  /^\/api\/v4\/personal_access_tokens(?:\/|$)/i,
  /^\/api\/v4\/user\/(?:keys|gpg_keys|impersonation_tokens)(?:\/|$)/i,
  /^\/api\/v4\/users\/[^/]+\/(?:impersonation_tokens|personal_access_tokens)(?:\/|$)/i,
  /^\/api\/v4\/admin(?:\/|$)/i,
  /^\/api\/v4\/application(?:\/|$)/i,
  /^\/api\/v4\/projects\/[^/]+\/(?:access_tokens|variables|deploy_tokens|triggers)(?:\/|$)/i,
  /^\/api\/v4\/groups\/[^/]+\/(?:access_tokens|variables|deploy_tokens)(?:\/|$)/i,
];

/**
 * Sensitive project-level write sub-paths that containers should never mutate
 * even on their own current project.
 */
const BLOCKED_PROJECT_WRITE_SUBPATHS = new Set([
  "access_tokens",
  "variables",
  "hooks",
  "deploy_keys",
  "deploy_tokens",
  "triggers",
  "members",
  "transfer",
  "housekeeping",
  "protected_branches",
  "protected_tags",
  "push_rule",
  "fork",
  "share",
  "mirror",
  "export",
  "import",
]);

/**
 * Project-scoped write sub-path actions that can mutate another project
 * (e.g. `POST /projects/:id/issues/:iid/clone?to_project_id=999` or `move`).
 */
const BLOCKED_CROSS_PROJECT_WRITE_ACTION = /(?:^|\/)(?:clone|move|fork|share|transfer|promote)(?:\/|$)/i;

/**
 * Sensitive GraphQL fields that could expose credentials or CI secrets even
 * through a read-only `query`.
 */
const BLOCKED_GRAPHQL_FIELDS = new Set([
  "civariables",
  "groupcivariables",
  "personalaccesstokens",
  "projectaccesstokens",
  "groupaccesstokens",
  "accesstokens",
  "deploytokens",
  "pipelinetriggers",
  "triggers",
  "impersonationtokens",
  "gpgkeys",
  "sshkeys",
  "runners",
  "runner",
]);

const RESPONSE_HEADERS_ALLOWLIST = new Set([
  "content-type",
  "etag",
  "last-modified",
  "link",
  "x-next-page",
  "x-page",
  "x-per-page",
  "x-prev-page",
  "x-total",
  "x-total-pages",
  "x-request-id",
  "retry-after",
  "ratelimit-limit",
  "ratelimit-observed",
  "ratelimit-remaining",
  "ratelimit-reset",
  "ratelimit-resettime",
  "x-gitlab-meta",
]);

const REQUEST_HEADERS_ALLOWLIST = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "content-type",
  "if-match",
  "if-none-match",
  "if-modified-since",
  "user-agent",
]);

function extractGrantToken(request: FastifyRequest): string | undefined {
  const privateToken = request.headers["private-token"];
  if (typeof privateToken === "string" && privateToken.startsWith(GLAB_PROXY_GRANT_PREFIX)) {
    return privateToken.trim();
  }
  const authorization = request.headers.authorization;
  if (typeof authorization === "string" && authorization.startsWith("Bearer ")) {
    const bearer = authorization.slice("Bearer ".length).trim();
    if (bearer.startsWith(GLAB_PROXY_GRANT_PREFIX)) {
      return bearer;
    }
  }
  return undefined;
}

function hasUnsafePathSequence(rawPath: string): boolean {
  if (rawPath.includes("\\") || rawPath.includes("\0")) return true;
  if (/(?:^|\/)\.\.(?:\/|$)/.test(rawPath)) return true;
  if (/%2e/i.test(rawPath) || /%25/i.test(rawPath) || /%5c/i.test(rawPath)) return true;
  return false;
}

function normalizeProjectPath(path: string): string {
  return path.replace(/^\/+|\/+$/g, "").toLowerCase();
}

function matchesAllowedProject(rawProjectRef: string, grant: GlabProxyGrant): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawProjectRef);
  } catch {
    return false;
  }
  if (!decoded || decoded.includes("..") || decoded.includes("\\")) return false;
  if (/^\d+$/.test(decoded)) {
    const numericId = Number(decoded);
    return numericId === grant.projectId || (grant.sourceProjectId !== undefined && numericId === grant.sourceProjectId);
  }
  const normalized = normalizeProjectPath(decoded);
  if (normalized === normalizeProjectPath(grant.projectPath)) return true;
  if (grant.sourceProjectPath && normalized === normalizeProjectPath(grant.sourceProjectPath)) return true;
  return false;
}

/**
 * Single-pass GraphQL lexical scanner that checks top-level operation types.
 * Handles comments (`# ...`), block strings (`"""..."""`), and quoted strings
 * (`"..."`) in one left-to-right pass so comment/string delimiters cannot mask
 * each other (e.g. `# """`). Only `query` (or shorthand `{ ... }`) operations
 * and `fragment` definitions are permitted; any `mutation`, `subscription`, or
 * malformed/unterminated literal is rejected.
 */
export function isReadOnlyGraphQLBody(rawBody: Buffer): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const query = (parsed as { query?: unknown }).query;
  if (typeof query !== "string" || !query.trim()) return false;

  const length = query.length;
  let i = 0;
  let braceDepth = 0;
  let sawOperation = false;

  while (i < length) {
    const ch = query[i]!;
    // Whitespace and insignificant commas (GraphQL Ignored tokens)
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "," || ch === "\ufeff") {
      i++;
      continue;
    }
    // Line comment
    if (ch === "#") {
      while (i < length && query[i] !== "\n" && query[i] !== "\r") i++;
      continue;
    }
    // Block string """..."""
    if (ch === '"' && query[i + 1] === '"' && query[i + 2] === '"') {
      i += 3;
      let closed = false;
      while (i < length) {
        if (query[i] === "\\" && query[i + 1] === '"' && query[i + 2] === '"' && query[i + 3] === '"') {
          i += 4;
          continue;
        }
        if (query[i] === '"' && query[i + 1] === '"' && query[i + 2] === '"') {
          i += 3;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return false;
      continue;
    }
    // Single-line string "..."
    if (ch === '"') {
      i++;
      let closed = false;
      while (i < length) {
        if (query[i] === "\n" || query[i] === "\r") return false;
        if (query[i] === "\\") {
          i += 2;
          continue;
        }
        if (query[i] === '"') {
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return false;
      continue;
    }
    if (ch === "{") {
      if (braceDepth === 0) sawOperation = true;
      braceDepth++;
      i++;
      continue;
    }
    if (ch === "}") {
      braceDepth--;
      if (braceDepth < 0) return false;
      i++;
      continue;
    }
    // Identifier / keyword
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i++;
      while (i < length && /[A-Za-z0-9_]/.test(query[i]!)) i++;
      const word = query.slice(start, i);
      if (BLOCKED_GRAPHQL_FIELDS.has(word.toLowerCase())) {
        return false;
      }
      if (braceDepth === 0) {
        if (word === "mutation" || word === "subscription") {
          return false;
        }
        if (word === "query") {
          sawOperation = true;
        }
      }
      continue;
    }
    i++;
  }

  return braceDepth === 0 && sawOperation;
}

export function evaluateGlabProxyPolicy(
  method: string,
  rawPath: string,
  grant: GlabProxyGrant,
  rawBody?: Buffer,
): { allowed: true } | { allowed: false; status: number; message: string } {
  const upperMethod = method.toUpperCase();
  if (hasUnsafePathSequence(rawPath)) {
    return { allowed: false, status: 400, message: "Invalid GitLab API path" };
  }

  if (rawPath === "/api/graphql") {
    if (upperMethod !== "POST") {
      return { allowed: false, status: 405, message: "GraphQL endpoint requires POST" };
    }
    if (!rawBody || !isReadOnlyGraphQLBody(rawBody)) {
      return {
        allowed: false,
        status: 403,
        message: "glab proxy: GraphQL mutations are not permitted; use project-scoped REST API for current-project writes",
      };
    }
    return { allowed: true };
  }

  if (!rawPath.startsWith("/api/v4/") && rawPath !== "/api/v4") {
    return { allowed: false, status: 404, message: "Unsupported GitLab API path" };
  }

  // GitLab accepts optional format suffixes like `.json` on REST routes;
  // normalize trailing format extensions before checking denylists.
  const normalizedPath = rawPath.replace(/\.(?:json|xml|yaml|yml|atom|txt)$/i, "");
  for (const pattern of BLOCKED_READ_PATTERNS) {
    if (pattern.test(normalizedPath)) {
      return { allowed: false, status: 403, message: "glab proxy: access to sensitive GitLab endpoint is not permitted" };
    }
  }

  if (READ_METHODS.has(upperMethod)) {
    return { allowed: true };
  }

  if (!WRITE_METHODS.has(upperMethod)) {
    return { allowed: false, status: 405, message: "Unsupported HTTP method" };
  }

  if (!grant.allowCurrentProjectWrite) {
    return {
      allowed: false,
      status: 403,
      message: "glab proxy: this task has read-only GitLab API access",
    };
  }

  const projectMatch = /^\/api\/v4\/projects\/([^/]+)\/(.+)$/.exec(normalizedPath);
  if (!projectMatch) {
    return {
      allowed: false,
      status: 403,
      message: "glab proxy: write operations are only permitted on the current project; other projects are read-only",
    };
  }

  const [, rawProjectRef, subPath] = projectMatch;
  if (!rawProjectRef || !subPath || !matchesAllowedProject(rawProjectRef, grant)) {
    return {
      allowed: false,
      status: 403,
      message: "glab proxy: write operations are only permitted on the current project; other projects are read-only",
    };
  }

  const firstSubSegment = (subPath.split("/")[0] ?? "").replace(/\.[a-z0-9]+$/i, "").toLowerCase();
  if (BLOCKED_PROJECT_WRITE_SUBPATHS.has(firstSubSegment) || BLOCKED_CROSS_PROJECT_WRITE_ACTION.test(subPath)) {
    return {
      allowed: false,
      status: 403,
      message: "glab proxy: modifying sensitive or cross-project endpoints is not permitted",
    };
  }

  return { allowed: true };
}

export function registerGlabProxyRoutes(fastify: FastifyInstance, input: GlabProxyRouteInput): void {
  const gitlabOrigin = input.gitlabUrl.replace(/\/+$/, "");
  const upstreamFetch = input.fetcher ?? fetch;
  const now = () => input.now?.() ?? new Date();

  async function isGrantLive(grant: GlabProxyGrant): Promise<boolean> {
    const task = await input.getTask(grant.taskId);
    if (!task || task.project.id !== grant.projectId) return false;
    if (task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" && grant.allowCurrentProjectWrite) return false;
    if (grant.kind === "session") {
      if (!grant.sessionId) return false;
      if (input.isSessionLive) {
        return input.isSessionLive(grant.taskId, grant.sessionId);
      }
      return true;
    }
    if (grant.kind === "private-question") {
      return true;
    }
    if (task.status !== "RUNNING") return false;
    if (task.runClaimUntil && new Date(task.runClaimUntil).getTime() <= now().getTime()) return false;
    if (grant.runOwner && task.runOwner && task.runOwner !== grant.runOwner) return false;
    if (grant.actorUid && input.isActorLive && !(await input.isActorLive(grant.taskId, grant.actorUid))) return false;
    return true;
  }

  async function resolveUpstreamAuthHeader(
    grant: GlabProxyGrant,
    isReadOnlyRequest: boolean,
  ): Promise<{ header: string; value: string } | undefined> {
    if (grant.gitlabUserId !== undefined && input.authenticateUserId) {
      const user = await input.authenticateUserId(grant.gitlabUserId);
      if (user?.accessToken) {
        return { header: "Authorization", value: `Bearer ${user.accessToken}` };
      }
      if (!isReadOnlyRequest) {
        return undefined;
      }
    }
    if (input.gitlabToken) {
      return { header: "PRIVATE-TOKEN", value: input.gitlabToken };
    }
    return undefined;
  }

  async function handleProxy(request: FastifyRequest, reply: FastifyReply): Promise<unknown> {
    reply.header("cache-control", "no-store");
    const candidate = extractGrantToken(request);
    const grant = readGlabProxyGrant(candidate, input.key, now());
    if (!grant) {
      return reply.code(401).send({ message: "401 Unauthorized" });
    }

    if (!(await isGrantLive(grant))) {
      return reply.code(403).send({ message: "glab proxy grant is no longer active" });
    }

    const rawUrl = request.raw.url ?? request.url;
    const queryIndex = rawUrl.indexOf("?");
    const rawPath = queryIndex >= 0 ? rawUrl.slice(0, queryIndex) : rawUrl;
    const rawQuery = queryIndex >= 0 ? rawUrl.slice(queryIndex) : "";
    const rawBody = Buffer.isBuffer(request.body) ? request.body : undefined;

    const decision = evaluateGlabProxyPolicy(request.method, rawPath, grant, rawBody);
    if (!decision.allowed) {
      return reply.code(decision.status).send({ message: decision.message });
    }

    const isReadOnlyRequest = READ_METHODS.has(request.method.toUpperCase()) || rawPath === "/api/graphql";
    let upstreamAuth: { header: string; value: string } | undefined;
    try {
      upstreamAuth = await resolveUpstreamAuthHeader(grant, isReadOnlyRequest);
    } catch {
      return reply.code(503).send({ message: "GitLab authentication is temporarily unavailable" });
    }
    if (!upstreamAuth) {
      return reply.code(403).send({ message: "GitLab upstream authorization is unavailable" });
    }

    const forwardHeaders = new Headers();
    for (const [key, value] of Object.entries(request.headers)) {
      const lower = key.toLowerCase();
      if (!REQUEST_HEADERS_ALLOWLIST.has(lower) || value === undefined) continue;
      if (Array.isArray(value)) {
        for (const entry of value) forwardHeaders.append(lower, entry);
      } else {
        forwardHeaders.set(lower, value);
      }
    }
    forwardHeaders.set(upstreamAuth.header, upstreamAuth.value);

    const upstreamUrl = `${gitlabOrigin}${rawPath}${rawQuery}`;
    const hasBody = !READ_METHODS.has(request.method.toUpperCase()) && rawBody && rawBody.length > 0;
    let upstreamResponse: Response;
    try {
      upstreamResponse = await upstreamFetch(upstreamUrl, {
        method: request.method,
        headers: forwardHeaders,
        redirect: "manual",
        ...(hasBody ? { body: new Uint8Array(rawBody) } : {}),
      });
    } catch {
      return reply.code(502).send({ message: "Upstream GitLab API request failed" });
    }

    reply.code(upstreamResponse.status);
    upstreamResponse.headers.forEach((value, key) => {
      if (RESPONSE_HEADERS_ALLOWLIST.has(key.toLowerCase())) {
        reply.header(key, value);
      }
    });

    if (!upstreamResponse.body || request.method.toUpperCase() === "HEAD") {
      await upstreamResponse.body?.cancel().catch(() => undefined);
      return reply.send();
    }
    return reply.send(Readable.fromWeb(upstreamResponse.body as unknown as NodeReadableStream));
  }

  void fastify.register(async (scope) => {
    // Capture raw request body as Buffer for all content types so JSON/form/multipart
    // payloads are forwarded byte-for-byte to upstream GitLab.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: 10 * 1024 * 1024 }, (_request, body, done) => {
      done(null, body);
    });

    const methods = ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"] as const;
    scope.route({ method: [...methods], url: "/api/v4", handler: handleProxy });
    scope.route({ method: [...methods], url: "/api/v4/*", handler: handleProxy });
    scope.route({ method: [...methods], url: "/api/graphql", handler: handleProxy });
  });
}
