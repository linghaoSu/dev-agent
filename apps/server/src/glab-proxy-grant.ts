import { createHash } from "node:crypto";

import type { Task } from "@ci-agent/shared";

import type { AppConfig } from "./config.ts";
import { runnerCallbackBaseUrl } from "./provider-config.ts";
import { decrypt, encrypt } from "./token-cipher.ts";

/**
 * Server-issued scoped token for `glab` inside agent containers.
 *
 * Containers never receive raw GitLab tokens for `glab`. Instead, `glab` is
 * configured with `api_host` pointing at the CI-Agent server and authenticates
 * with an encrypted grant token (`ci-agent-glab-...`). The server validates
 * that the task/session is still live, enforces read-only access for every
 * project other than the current task's project, and forwards requests to
 * upstream GitLab using the server-held actor or bot token.
 */
export const GLAB_PROXY_GRANT_PREFIX = "ci-agent-glab-";
export const GLAB_PROXY_GRANT_TTL_MS = 24 * 60 * 60 * 1000;
export const GLAB_PRIVATE_QUESTION_GRANT_TTL_MS = 5 * 60 * 1000;

export const GLAB_API_HOST_ENV = "CI_AGENT_GLAB_API_HOST";
export const GLAB_API_PROTOCOL_ENV = "CI_AGENT_GLAB_API_PROTOCOL";
export const GLAB_TOKEN_ENV = "CI_AGENT_GLAB_TOKEN";
export const GLAB_PROXY_ENABLED_ENV = "CI_AGENT_GLAB_PROXY";

export type GlabProxyGrantKind = "task" | "session" | "private-question";

export interface GlabProxyGrant {
  kind: GlabProxyGrantKind;
  taskId: string;
  projectId: number;
  projectPath: string;
  sourceProjectId?: number;
  sourceProjectPath?: string;
  /** Whether write requests (POST/PUT/PATCH/DELETE) are permitted on the current project. */
  allowCurrentProjectWrite: boolean;
  /** Optional actor GitLab user ID so upstream requests use the actor's OAuth token. */
  gitlabUserId?: number;
  /** Optional Substrate Actor UID for defense-in-depth binding. */
  actorUid?: string;
  /** Session ID when kind === "session". */
  sessionId?: string;
  /** Worker run owner when kind === "task" (classic Docker). */
  runOwner?: string;
}

export interface GlabClientConfig {
  host: string;
  apiHost: string;
  apiProtocol: "http" | "https";
  token: string;
}

interface GrantPayload extends GlabProxyGrant {
  v: 1;
  exp: number;
}

const VALID_KINDS = new Set<GlabProxyGrantKind>(["task", "session", "private-question"]);
const REPO_PATH_PATTERN = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/;

function isValidProjectPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 512 &&
    REPO_PATH_PATTERN.test(value) &&
    !value.split("/").some((segment) => segment === "." || segment === "..")
  );
}

/**
 * Derives a dedicated 32-byte AES-256 key for `glab` proxy grants.
 * Uses the shared OAuth encryption key when configured (so multi-replica
 * deployments share one key), falling back to a domain-separated digest of
 * `gitlabToken` for deployments running without OAuth.
 */
export function deriveGlabProxyKey(
  config: Pick<AppConfig, "gitlabToken">,
  credentialEncryptionKey?: Buffer,
): Buffer {
  const hash = createHash("sha256").update("ci-agent-glab-proxy-v1\0");
  if (credentialEncryptionKey) {
    hash.update(credentialEncryptionKey);
  } else {
    hash.update(config.gitlabToken || "ci-agent-glab-fallback");
  }
  return hash.digest();
}

export function issueGlabProxyGrant(
  input: GlabProxyGrant & { now?: Date; ttlMs?: number },
  key: Buffer,
): string {
  const now = input.now ?? new Date();
  const defaultTtl = input.kind === "private-question"
    ? GLAB_PRIVATE_QUESTION_GRANT_TTL_MS
    : GLAB_PROXY_GRANT_TTL_MS;
  const payload: GrantPayload = {
    v: 1,
    kind: input.kind,
    taskId: input.taskId,
    projectId: input.projectId,
    projectPath: input.projectPath,
    ...(input.sourceProjectId !== undefined ? { sourceProjectId: input.sourceProjectId } : {}),
    ...(input.sourceProjectPath !== undefined ? { sourceProjectPath: input.sourceProjectPath } : {}),
    allowCurrentProjectWrite: input.allowCurrentProjectWrite,
    ...(input.gitlabUserId !== undefined ? { gitlabUserId: input.gitlabUserId } : {}),
    ...(input.actorUid !== undefined ? { actorUid: input.actorUid } : {}),
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    ...(input.runOwner !== undefined ? { runOwner: input.runOwner } : {}),
    exp: now.getTime() + (input.ttlMs ?? defaultTtl),
  };
  return `${GLAB_PROXY_GRANT_PREFIX}${encrypt(JSON.stringify(payload), key)}`;
}

/** Unknown, tampered, malformed and expired grants resolve to undefined. */
export function readGlabProxyGrant(
  candidate: string | undefined,
  key: Buffer,
  now: Date = new Date(),
): GlabProxyGrant | undefined {
  if (!candidate?.startsWith(GLAB_PROXY_GRANT_PREFIX) || candidate.length > 4096) {
    return undefined;
  }
  let payload: Partial<GrantPayload>;
  try {
    payload = JSON.parse(decrypt(candidate.slice(GLAB_PROXY_GRANT_PREFIX.length), key)) as Partial<GrantPayload>;
  } catch {
    return undefined;
  }
  if (
    typeof payload !== "object" || payload === null ||
    payload.v !== 1 ||
    !payload.kind || !VALID_KINDS.has(payload.kind) ||
    typeof payload.taskId !== "string" || !payload.taskId ||
    typeof payload.projectId !== "number" || !Number.isSafeInteger(payload.projectId) || payload.projectId <= 0 ||
    !isValidProjectPath(payload.projectPath) ||
    typeof payload.allowCurrentProjectWrite !== "boolean" ||
    typeof payload.exp !== "number" || !Number.isSafeInteger(payload.exp) || payload.exp <= now.getTime()
  ) {
    return undefined;
  }
  if (payload.sourceProjectId !== undefined && (!Number.isSafeInteger(payload.sourceProjectId) || payload.sourceProjectId <= 0)) {
    return undefined;
  }
  if (payload.sourceProjectPath !== undefined && !isValidProjectPath(payload.sourceProjectPath)) {
    return undefined;
  }
  if (payload.gitlabUserId !== undefined && (!Number.isSafeInteger(payload.gitlabUserId) || payload.gitlabUserId <= 0)) {
    return undefined;
  }
  if (payload.actorUid !== undefined && (typeof payload.actorUid !== "string" || !payload.actorUid)) {
    return undefined;
  }
  if (payload.sessionId !== undefined && (typeof payload.sessionId !== "string" || !payload.sessionId)) {
    return undefined;
  }
  if (payload.runOwner !== undefined && (typeof payload.runOwner !== "string" || !payload.runOwner)) {
    return undefined;
  }
  if (payload.kind === "session" && !payload.sessionId) {
    return undefined;
  }
  return {
    kind: payload.kind,
    taskId: payload.taskId,
    projectId: payload.projectId,
    projectPath: payload.projectPath,
    ...(payload.sourceProjectId !== undefined ? { sourceProjectId: payload.sourceProjectId } : {}),
    ...(payload.sourceProjectPath !== undefined ? { sourceProjectPath: payload.sourceProjectPath } : {}),
    allowCurrentProjectWrite: payload.allowCurrentProjectWrite,
    ...(payload.gitlabUserId !== undefined ? { gitlabUserId: payload.gitlabUserId } : {}),
    ...(payload.actorUid !== undefined ? { actorUid: payload.actorUid } : {}),
    ...(payload.sessionId !== undefined ? { sessionId: payload.sessionId } : {}),
    ...(payload.runOwner !== undefined ? { runOwner: payload.runOwner } : {}),
  };
}

export function gitlabHostFromUrl(gitlabUrl: string): string {
  try {
    return new URL(gitlabUrl).host;
  } catch {
    return gitlabUrl.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  }
}

export function glabClientConfigForOrigin(
  gitlabUrl: string,
  proxyOrigin: string,
  token: string,
): GlabClientConfig | undefined {
  const parsed = URL.parse(proxyOrigin);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.host) {
    return undefined;
  }
  const host = gitlabHostFromUrl(gitlabUrl);
  if (!host) return undefined;
  return {
    host,
    apiHost: parsed.host,
    apiProtocol: parsed.protocol === "http:" ? "http" : "https",
    token,
  };
}

export function glabProxyEnv(client: GlabClientConfig): Record<string, string> {
  return {
    [GLAB_API_HOST_ENV]: client.apiHost,
    [GLAB_API_PROTOCOL_ENV]: client.apiProtocol,
    [GLAB_TOKEN_ENV]: client.token,
    [GLAB_PROXY_ENABLED_ENV]: "1",
    GITLAB_HOST: client.host,
    GL_HOST: client.host,
    GLAB_NO_PROMPT: "true",
  };
}

export function taskGlabProxyEnv(
  config: Pick<AppConfig, "gitlabUrl" | "publicBaseUrl" | "gitlabToken">,
  key: Buffer,
): (
  task: Pick<Task, "id" | "project" | "mergeRequest">,
  options: {
    allowCurrentProjectWrite: boolean;
    gitlabUserId?: number;
    runOwner?: string;
    proxyOrigin?: string;
  },
) => Record<string, string> {
  return (task, options) => {
    const sourceProject = task.mergeRequest?.sourceProject;
    const token = issueGlabProxyGrant({
      kind: "task",
      taskId: task.id,
      projectId: task.project.id,
      projectPath: task.project.pathWithNamespace,
      ...(sourceProject ? { sourceProjectId: sourceProject.id, sourceProjectPath: sourceProject.pathWithNamespace } : {}),
      allowCurrentProjectWrite: options.allowCurrentProjectWrite,
      ...(options.gitlabUserId !== undefined ? { gitlabUserId: options.gitlabUserId } : {}),
      ...(options.runOwner !== undefined ? { runOwner: options.runOwner } : {}),
    }, key);
    const client = glabClientConfigForOrigin(
      config.gitlabUrl,
      options.proxyOrigin ?? runnerCallbackBaseUrl(config),
      token,
    );
    return client ? glabProxyEnv(client) : {};
  };
}

export function sessionGlabProxyEnv(
  config: Pick<AppConfig, "gitlabUrl" | "publicBaseUrl" | "gitlabToken">,
  key: Buffer,
  task: Pick<Task, "id" | "project" | "mergeRequest">,
  sessionId: string,
  gitlabUserId?: number,
  proxyOrigin?: string,
): Record<string, string> {
  const sourceProject = task.mergeRequest?.sourceProject;
  const token = issueGlabProxyGrant({
    kind: "session",
    taskId: task.id,
    projectId: task.project.id,
    projectPath: task.project.pathWithNamespace,
    ...(sourceProject ? { sourceProjectId: sourceProject.id, sourceProjectPath: sourceProject.pathWithNamespace } : {}),
    allowCurrentProjectWrite: true,
    ...(gitlabUserId !== undefined ? { gitlabUserId } : {}),
    sessionId,
  }, key);
  const client = glabClientConfigForOrigin(
    config.gitlabUrl,
    proxyOrigin ?? runnerCallbackBaseUrl(config),
    token,
  );
  return client ? glabProxyEnv(client) : {};
}
