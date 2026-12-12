import { randomBytes } from "node:crypto";

import { createShapeRedactor, type SecretRedactor } from "@ci-agent/shared";

import { hashToken } from "./session.ts";
import type { AgentCredentialStore, CreateProxyTaskTokenInput, ProxyTaskTokenRecord, ProxyTaskTokenFilter, SessionStore } from "./store.ts";

/**
 * Fixed rather than derived from a task timeout: this repository has no task
 * timeout setting to follow, and 24h comfortably outlives any single run. A
 * persistent merge-request container re-issues on every task start (issue()
 * revokes the task's older tokens first), so the window never accumulates.
 */
export const PROXY_TASK_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Distinguishes a per-task token from the deployment-wide static one
 * (`ci-agent-proxy-`) at a glance in operations. The prefix carries no
 * security weight — the 32 random bytes after it do.
 */
export const PROXY_TASK_TOKEN_PREFIX = "ci-agent-task-";

/** Every per-task token's shape: the prefix and 32 random bytes in base64url (43 characters), as issue() mints it. */
const PROXY_TASK_TOKEN_SHAPE = /(?<![A-Za-z0-9_-])ci-agent-(?:task|session-model)-[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g;

/**
 * Redacts per-task proxy tokens by their shape (phase2 2.8 N4). Only a hash is stored, so a run that did not issue the
 * token itself (a recovered execution or its terminal cleanup) cannot redact it by value. Always on, unlike the
 * deployment's optional generic shape redaction (SECRET_PATTERN_REDACTION_ENABLED): this is the server's own format.
 */
export function createProxyTaskTokenRedactor(): SecretRedactor {
  return createShapeRedactor([PROXY_TASK_TOKEN_SHAPE]);
}

export interface IssuedProxyTaskToken {
  /** Plaintext, returned exactly once. The caller redacts it and (P3-3) writes it into the container. */
  token: string;
  tokenHash: string;
  expiresAt: string;
}

export interface ResolvedProxyTaskToken {
  credentialId: string;
  taskId: string;
  sessionId?: string;
}

export interface ProxyTaskTokenService {
  /** Rotates only the requested business or authenticated Session scope. */
  issue(input: {
    taskId: string;
    credentialId: string;
    containerId?: string;
    session?: { id: string; gitlabUserId: number; accessTokenExpiresAt: string };
    /**
     * Default true: revoke the scope's older tokens first. Concurrent Session
     * startups on different replicas pass false so a losing attempt cannot revoke
     * the claim winner's token; each attempt then revokes only its exact hash.
     */
    rotate?: boolean;
    now?: Date;
  }): Promise<IssuedProxyTaskToken>;
  revoke(filter: ProxyTaskTokenFilter): Promise<number>;
  /** Unknown / revoked / expired all resolve to undefined; the caller cannot tell them apart. */
  resolve(candidate: string): Promise<ResolvedProxyTaskToken | undefined>;
}

export type ProxyTaskTokenStore = Pick<
  AgentCredentialStore,
  "createProxyTaskToken" | "getProxyTaskToken" | "revokeProxyTaskTokens"
> & Partial<Pick<SessionStore, "getSession">>;

type ModelSession = { taskId: string; sessionId: string; gitlabUserId: number };

export interface ProxyTaskTokenServiceOptions {
  ttlMs?: number;
  now?: () => Date;
}

export function createProxyTaskTokenService(
  store: ProxyTaskTokenStore,
  options: ProxyTaskTokenServiceOptions = {},
): ProxyTaskTokenService {
  const ttlMs = options.ttlMs ?? PROXY_TASK_TOKEN_TTL_MS;
  const clock = options.now ?? (() => new Date());
  const openSession = async ({ taskId, sessionId, gitlabUserId }: ModelSession) => {
    const session = await store.getSession?.(taskId);
    return session?.id === sessionId && session.status === "OPEN" && session.gitlabUserId === gitlabUserId &&
      Date.parse(session.expiresAt) > clock().getTime();
  };

  return {
    async issue(input) {
      const now = input.now ?? clock();
      let expiresAt = now.getTime() + ttlMs;
      if (input.session) {
        const session = await store.getSession?.(input.taskId);
        const oauthExpiry = Date.parse(input.session.accessTokenExpiresAt);
        expiresAt = Math.min(expiresAt, Date.parse(session?.expiresAt ?? ""), oauthExpiry);
        if (!session || session.id !== input.session.id || session.status !== "OPEN" ||
            session.gitlabUserId !== input.session.gitlabUserId || !Number.isSafeInteger(input.session.gitlabUserId) ||
            input.session.gitlabUserId <= 0 || !Number.isFinite(expiresAt) || expiresAt <= now.getTime() ||
            !Number.isFinite(oauthExpiry) || oauthExpiry <= now.getTime()) {
          throw new Error("Proxy token requires its open authenticated Session");
        }
      }
      if (input.rotate !== false) {
        await store.revokeProxyTaskTokens({ taskId: input.taskId, ...(input.session ? { sessionId: input.session.id } : {}) }, now.toISOString());
      }
      const token = `${PROXY_TASK_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
      const record: CreateProxyTaskTokenInput = {
        tokenHash: hashToken(token),
        taskId: input.taskId,
        credentialId: input.credentialId,
        ...(input.containerId !== undefined ? { containerId: input.containerId } : {}),
        ...(input.session ? { sessionId: input.session.id, gitlabUserId: input.session.gitlabUserId } : {}),
        expiresAt: new Date(expiresAt).toISOString(),
      };
      const created = await store.createProxyTaskToken(record);
      return { token, tokenHash: created.tokenHash, expiresAt: created.expiresAt };
    },

    async revoke(filter) {
      return store.revokeProxyTaskTokens(filter);
    },

    async resolve(candidate) {
      if (!candidate?.startsWith(PROXY_TASK_TOKEN_PREFIX)) return undefined;
      const tokenHash = hashToken(candidate);
      const row = await store.getProxyTaskToken(tokenHash);
      if (!row || !usableProxyTaskToken(row, tokenHash, clock())) {
        return undefined;
      }
      if (row.sessionId === undefined && row.gitlabUserId !== undefined) return undefined;
      if (row.sessionId !== undefined) {
        if (row.gitlabUserId === undefined) return undefined;
        const scope = { taskId: row.taskId, sessionId: row.sessionId, gitlabUserId: row.gitlabUserId };
        if (!await openSession(scope)) return undefined;
      }
      return { credentialId: row.credentialId, taskId: row.taskId, ...(row.sessionId ? { sessionId: row.sessionId } : {}) };
    },
  };
}

/**
 * The tokenHash comparison is a defence-in-depth check on hash-format
 * consistency, NOT a timing defence: a primary-key read returns a row whose
 * tokenHash is by construction identical to the key, and the index lookup's own
 * timing is not ours to control. It exists so that if some future write path
 * ever produced a differently-encoded hash (case, digest encoding), the
 * mismatch becomes a miss rather than a wrong hit.
 */
function usableProxyTaskToken(row: ProxyTaskTokenRecord, tokenHash: string, now: Date): boolean {
  return row.tokenHash === tokenHash &&
    row.revokedAt === undefined &&
    new Date(row.expiresAt).getTime() > now.getTime();
}
