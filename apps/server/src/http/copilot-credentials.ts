import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import { actorIdentityFromOAuth } from "../actor-identity.ts";
import type { AppConfig } from "../config.ts";
import { isReservedMigrationLabel } from "../credential-migration.ts";
import { CopilotAuthManager, copilotTokenFingerprint } from "../provider-auth.ts";
import type { AgentCredentialRecord, TaskStore } from "../store.ts";
import { parseEncryptionKey } from "../token-cipher.ts";
import { createCredentialOwnerGate, toCredentialView, type CredentialView } from "./credentials.ts";
import { hasWriteScope, oauthUserFromRequest, type AuthenticatedGitLabUser, type GitLabUserAuth } from "./gitlab-user-auth.ts";

/**
 * 「连接我的 Copilot」(#82 P3-1): a personal GitHub device flow whose token is
 * stored AES-GCM-encrypted on the credential row, not in the deployment-wide
 * `github-copilot.json`. Deliberately its own module rather than more routes in
 * `credentials.ts`: that one serves the generic create/verify/delete surface,
 * which by contract cannot produce encrypted material.
 *
 * Nothing here asserts `PROVIDER_AUTH_DIR`. The token never touches the disk,
 * so a deployment without a provider directory must be able to run this flow
 * end to end.
 */

const CREDENTIAL_AUDIT_PROJECT_ID = 0;

/** Same rule as `parseCreateBody`'s label. */
const LABEL_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

/** A row is pending until the poll writes its ciphertext; also shown by the console. */
export const COPILOT_PENDING_REASON = "copilot_pending";

export interface CopilotCredentialRoutesDeps {
  store: Pick<
    TaskStore,
    | "createCredential"
    | "getCredential"
    | "updateCredential"
    | "deleteCredential"
    | "listCredentialsByOwner"
    | "createAuditEvent"
  >;
  config: Pick<AppConfig, "gitlabUrl" | "gitlabUserTokenEncryptionKey">;
  userAuth: Pick<GitLabUserAuth, "enabled">;
  copilot: CopilotAuthManager;
}

class CopilotRouteError extends Error {
  constructor(readonly statusCode: number, message: string, readonly code: string) {
    super(message);
  }
}

function requireWrite(user: AuthenticatedGitLabUser) {
  if (!hasWriteScope(user)) throw new CopilotRouteError(403, "需要 GitLab 写权限才能连接 Copilot", "forbidden");
}

function canContinue(row: AgentCredentialRecord) {
  return toCredentialView(row).copilotPending && (!row.disabledReason || row.disabledReason === COPILOT_PENDING_REASON);
}

// The pending fingerprint belongs to one device flow. A successful poll replaces it with the token fingerprint.
function pendingFingerprint(deviceCode: string) {
  return `copilot-flow:${copilotTokenFingerprint(deviceCode)}`;
}

function staleFlow() {
  return new CopilotRouteError(409, "授权状态已变更，请刷新凭证后重试", "copilot_flow_changed");
}

/** Default label for a first connection; truncated to the 32-char label limit. */
export function defaultCopilotLabel(username: string): string {
  const sanitized = username.replace(/[^A-Za-z0-9_-]/g, "-");
  return `copilot-${sanitized}`.slice(0, 32);
}

/**
 * A free default label for this owner. The console has no name field on the
 * Copilot flow, so a plain `copilot-<user>` would make every connection after
 * the first a dead end: the user would read "该名称已被占用" with nothing to
 * change. Suffixes are appended (and the base trimmed) to stay within 32 chars.
 */
export function nextFreeCopilotLabel(username: string, taken: readonly string[]): string {
  const base = defaultCopilotLabel(username);
  if (!taken.includes(base)) return base;
  for (let n = 2; n <= 100; n += 1) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, 32 - suffix.length)}${suffix}`;
    if (!taken.includes(candidate)) return candidate;
  }
  return `${base.slice(0, 32 - 14)}-${Date.now().toString(36).slice(-13)}`;
}

export function registerCopilotCredentialRoutes(
  fastify: FastifyInstance,
  deps: CopilotCredentialRoutesDeps,
): void {
  const { store, config, userAuth, copilot } = deps;
  const requireOwner = createCredentialOwnerGate(deps);
  // Parsed once, like GitLabUserAuth does: re-deriving it per request buys
  // nothing and `parseEncryptionKey` throws on a malformed value.
  const encryptionKey = parseEncryptionKey(config.gitlabUserTokenEncryptionKey);

  const requireUser = (request: FastifyRequest): AuthenticatedGitLabUser => {
    if (!userAuth.enabled) {
      throw new CopilotRouteError(503, "凭证管理需要配置 GitLab OAuth", "oauth_required");
    }
    const user = oauthUserFromRequest(request);
    if (!user) throw new CopilotRouteError(401, "需要 GitLab 登录", "unauthorized");
    return user;
  };

  /**
   * Checked before any GitHub call and before any row exists: without a key the
   * flow can only end in a row whose material cannot be written. The message is
   * Chinese by design — `MissingEncryptionKeyError`'s English text is the only
   * other thing the user would see.
   */
  const requireEncryption = (): Buffer => {
    if (!encryptionKey) {
      throw new CopilotRouteError(
        503,
        "本部署未配置凭证加密密钥（GITLAB_USER_TOKEN_ENCRYPTION_KEY），无法连接 Copilot",
        "encryption_key_missing",
      );
    }
    return encryptionKey;
  };

  fastify.post("/api/credentials/copilot/device-flow", async (request, reply) =>
    guard(reply, async () => {
      const user = requireUser(request);
      requireWrite(user);
      requireEncryption();
      const raw = (request.body ?? {}) as Record<string, unknown>;
      if (raw.credentialId !== undefined && (typeof raw.credentialId !== "string" || !raw.credentialId.trim() || raw.label !== undefined)) {
        throw new CopilotRouteError(400, "请选择一条待授权的 Copilot 凭证", "invalid_request");
      }
      const target = typeof raw.credentialId === "string" ? raw.credentialId.trim() : undefined;
      const requestedLabel = typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : undefined;
      if (requestedLabel !== undefined && !LABEL_PATTERN.test(requestedLabel)) {
        throw new CopilotRouteError(400, "名称只能是 1-32 位字母、数字、下划线或短横线", "invalid_label");
      }
      // Reserved for the startup migration's deployment-level rows; the default
      // label (`copilot-<user>`) never collides with them.
      if (requestedLabel !== undefined && isReservedMigrationLabel(requestedLabel)) {
        throw new CopilotRouteError(400, "该名称为系统迁移保留，请换一个", "invalid_label");
      }
      const existing = await store.listCredentialsByOwner(user.id);
      if (requestedLabel !== undefined && existing.some((row) => row.label === requestedLabel)) {
        throw new CopilotRouteError(400, "该名称已被你的其他凭证占用", "invalid_label");
      }
      // An abandoned flow (dialog closed before authorizing) leaves a pending
      // row. Reusing it rather than minting another keeps repeated attempts
      // from piling up dead rows the user then has to clean by hand.
      const selected = target ? existing.find(row => row.id === target) : undefined;
      if (target && !selected) return reply.code(404).send({ error: "Credential not found" });
      if (selected && !canContinue(selected)) throw staleFlow();
      const reusable = selected ?? (requestedLabel ? undefined : existing.find(canContinue));
      const label = requestedLabel
        ?? reusable?.label
        ?? nextFreeCopilotLabel(user.username, existing.map((row) => row.label));
      // Device flow first, row second: a GitHub outage then leaves no pending
      // row behind. The user code and the row id come back together, so there
      // is no window in which the console holds one without the other.
      const flow = await copilot.startDeviceFlow();
      const fingerprint = pendingFingerprint(flow.deviceCode);
      if (reusable) {
        if (!await store.updateCredential(reusable.id, { fingerprint }, reusable)) throw staleFlow();
        copilot.forgetCredential(reusable.id);
        await audit(deps, user, "credential_create", reusable.id, `copilot:${COPILOT_PENDING_REASON}`);
        return reply.code(201).send({ credentialId: reusable.id, ...flow });
      }
      const created = await store.createCredential({
        method: "copilot",
        fingerprint,
        label,
        ownerGitlabUserId: user.id,
        ownerUsername: user.username,
        disabledReason: COPILOT_PENDING_REASON,
      });
      await audit(deps, user, "credential_create", created.id, `copilot:${COPILOT_PENDING_REASON}`);
      return reply.code(201).send({ credentialId: created.id, ...flow });
    }));

  async function activeFlow(request: FastifyRequest, reply: FastifyReply) {
    const gate = await requireOwner(request, reply);
    if (!gate) return;
    const { credential, user } = gate;
    requireWrite(user);
    if (credential.method !== "copilot") throw new CopilotRouteError(400, "该凭证不是 Copilot 凭证", "not_copilot");
    const raw = (request.body ?? {}) as Record<string, unknown>;
    const deviceCode = typeof raw.deviceCode === "string" ? raw.deviceCode.trim() : "";
    if (!deviceCode) throw new CopilotRouteError(400, "缺少设备码", "invalid_request");
    if (!canContinue(credential) || credential.fingerprint !== pendingFingerprint(deviceCode)) throw staleFlow();
    return { credential, user, deviceCode };
  }

  fastify.post("/api/credentials/:id/copilot/device-flow/cancel", async (request, reply) =>
    guard(reply, async () => {
      const flow = await activeFlow(request, reply);
      if (!flow) return reply;
      const { credential } = flow;
      if (!await store.updateCredential(credential.id, { fingerprint: null }, credential)) throw staleFlow();
      copilot.forgetCredential(credential.id);
      return reply.code(204).send();
    }));

  fastify.post("/api/credentials/:id/copilot/device-flow/poll", async (request, reply) =>
    guard(reply, async () => {
      const flow = await activeFlow(request, reply);
      if (!flow) return reply;
      const { credential, user, deviceCode } = flow;
      requireEncryption();
      const result = await copilot.pollDeviceFlowForCredential(credential.id, deviceCode, credential);
      if (result.pending) {
        return { pending: true, slowDown: result.slowDown };
      }
      await audit(deps, user, "credential_verify", credential.id, "copilot:ok");
      const updated = await store.getCredential(credential.id);
      return {
        pending: false,
        credential: toCredentialView(updated ?? credential),
      } satisfies { pending: false; credential: CredentialView };
    }));
}

async function guard<T>(reply: FastifyReply, run: () => Promise<T>): Promise<T | FastifyReply> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof CopilotRouteError) {
      return reply.code(error.statusCode).send({ error: error.message, code: error.code });
    }
    // ProviderAuthError / CopilotUnreachableError / CopilotCredentialUnusableError
    // all carry a statusCode and a message written for this response.
    const statusCode = (error as { statusCode?: unknown }).statusCode;
    if (typeof statusCode === "number" && statusCode >= 400 && statusCode < 600) {
      return reply.code(statusCode).send({
        error: error instanceof Error ? error.message : String(error),
        code: "copilot_device_flow_failed",
      });
    }
    throw error;
  }
}

async function audit(
  deps: CopilotCredentialRoutesDeps,
  user: AuthenticatedGitLabUser,
  action: "credential_create" | "credential_verify",
  credentialId: string,
  result: string,
): Promise<void> {
  await deps.store.createAuditEvent({
    actor: actorIdentityFromOAuth(user, deps.config.gitlabUrl),
    action,
    source: "console",
    result,
    projectId: CREDENTIAL_AUDIT_PROJECT_ID,
    credentialId,
  }).catch(() => undefined);
}
