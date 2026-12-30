import { isCodingAgentAddon } from "@ci-agent/shared";
import { addonCredentialIssue, addonCredentialMessages, codingAgentAddon, configuredAgents } from "../coding-agent-addons.ts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import { actorIdentityFromOAuth } from "../actor-identity.ts";
import type { AppConfig } from "../config.ts";
import {
  CustomProviderError,
  discoverCustomProviderModels,
  encryptCustomProviderSecret,
  isCustomProviderMethod,
  normalizeProviderBaseUrl,
  type CustomProviderMethod,
} from "../custom-provider.ts";
import { customProviderConnection } from "../gateway-registry.ts";
import { enrichCodexQuotaPlanType } from "../credential-quota.ts";
import { credentialServerDir } from "../credential-dirs.ts";
import type { OwnerCacheInvalidator } from "../credential-owner-sweep.ts";
import { isReservedMigrationLabel, MIGRATED_COPILOT_LABEL } from "../credential-migration.ts";
import { AX_BACKEND_STOPPED_WITHOUT_AUTH_SYNC, disabledReasonTextFor, systemFallbackCandidateIds } from "../credential-system-fallback.ts";
import {
  AgentAuthError,
  credentialFingerprintForDir,
  prepareCredentialDir,
  removeCredentialDir,
  writeCredentialMaterial,
  type AuthConfigurableAgent,
  type CredentialStorageMethod,
  type RemoveCredentialDirConfig,
} from "../credential-storage.ts";
import type { CredentialContainerInvalidator } from "../credential-container-invalidation.ts";
import { verificationTextFor } from "../credential-verify.ts";
import { serializeFileWrites } from "../file-write-queue.ts";
import { parseEncryptionKey } from "../token-cipher.ts";
import { InteractiveLoginError, type InteractiveLoginManager } from "../interactive-login.ts";
import { auditForOperatorApi } from "./operator-api.ts";
import type { CopilotAuthManager } from "../provider-auth.ts";
import { revokeConsoleTaskTokens, type CredentialDelivery } from "../credential-delivery.ts";
import {
  AUDIT_ACTIONS,
  CredentialInputError,
  type AgentCredentialRecord,
  type AgentCredentialStore,
  type AuditAction,
  type AuditEventFilter,
  type CredentialMethod,
  type MergeRequestLifecycle,
  type TaskStore,
} from "../store.ts";
import { hasWriteScope, oauthUserFromRequest, type AuthenticatedGitLabUser, type GitLabUserAuth } from "./gitlab-user-auth.ts";
import { credentialUsage } from "./credential-usage.ts";
import type { RouteAccess } from "./route-access.ts";
import { dayKey, parseShanghaiUsageRange } from "../token-usage-dashboard.ts";

// AuditEvent predates service-wide resources and requires a project id; zero
// denotes "not a GitLab project".
const CREDENTIAL_AUDIT_PROJECT_ID = 0;

/** Human-readable handle on a personal credential list; also the dedup key per owner. */
const LABEL_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

/** The reasons the owner sweep writes — the only ones the re-enable route clears. */
const SWEEP_DISABLED_REASONS = new Set(["owner_blocked", "owner_deleted"]);
const MIGRATION_DISABLED_REASONS = new Set(["migration_owner_missing", "migration_pending_cutover"]);

export interface CredentialRoutesDeps {
  removeCodexGatewayHistory?: (credentialId: string) => Promise<void>;
  store: Pick<
    TaskStore,
    | "createCredential"
    | "getCredential"
    | "updateCredential"
    | "deleteCredential"
    | "listCredentialsByOwner"
    | "listAllCredentials"
    | "listCredentialBindingsByCredential"
    | "listCredentialBindingsByTarget"
    | "createAuditEvent"
    | "listAuditEvents"
    | "listTasksByIds"
    | "listTokenUsageEvents"
    | "listUsageActorNames"
  >;
  filterByProjectAccess: RouteAccess["filterByProjectAccess"];
  config: Pick<AppConfig, "codingAgentAddons" | "gitlabUrl" | "agentAuthManagerUsers" | "gitlabUserTokenEncryptionKey"> & RemoveCredentialDirConfig;
  userAuth: Pick<GitLabUserAuth, "enabled">;
  /**
   * Owner-scoped resolver cache. Re-enabling a credential must drop the owner's
   * cached verdicts, or the row stays unusable for the cache TTL. Optional: a
   * deployment without it only degrades to waiting out that TTL.
   */
  credentialCache?: OwnerCacheInvalidator;
  /**
   * Only app.ts injects it. A delete must drop the row's cached bearer and bump
   * its epoch, or an in-flight device-flow poll would write material back onto
   * a credential the owner just removed.
   */
  copilot?: Pick<CopilotAuthManager, "forgetCredential">;
  /**
   * Only app.ts injects it. Containers started with the deleted credential keep
   * its directory mounted until they are stopped; the snapshot must be taken
   * before the row goes away, because the reverse lookup is by lifecycle row.
   */
  credentialContainers?: CredentialContainerInvalidator;
  /**
   * A separate field from `credentialContainers` on purpose (P2-7 §10): the
   * delete side effects are independent, and folding a second one into an
   * existing optional would make "wired for containers" and "wired for tokens"
   * the same switch. Revokes a deleted credential's per-task tokens; the credential delivery since 1.6 C4.
   */
  proxyTokens?: Pick<CredentialDelivery, "revoke">;
  /** Test seam only; production never passes it. Drives the write-failure compensation path. */
  writeMaterial?: typeof writeCredentialMaterial;
  /**
   * Interactive login (#82 P2-9). Optional: only app.ts wires it, and a
   * deployment without it simply has no login routes to offer.
   */
  interactiveLogin?: Pick<InteractiveLoginManager, "start" | "stop" | "get" | "abort">;
}

/** Outbound view. Never carries storageDir / fingerprint / raw verificationCode / material. */
export interface CredentialView {
  id: string;
  agent?: AgentCredentialRecord["agent"];
  /**
   * `apikey`/`oauth` are the only values this API can create, but a list may
   * also return `copilot` rows produced by the startup migration (P1-4) when
   * their owner happens to be the caller.
   */
  method: CredentialMethod;
  label: string;
  ownerGitlabUserId: number;
  ownerUsername: string;
  verifiedOk?: boolean;
  verifiedAt?: string;
  /** Already resolved to operator text; the raw code never crosses the wire. */
  verificationText?: string;
  disabledReason?: string;
  /** `disabledReason` rendered for operators; the console must not print the raw enum. */
  disabledReasonText?: string;
  interactiveLoginBlocked?: boolean;
  resumeLoginId?: string;
  /** Migration-produced row that cannot verify itself; the console must disable its 验证 button. */
  readOnlyMigrated?: boolean;
  /**
   * A copilot row whose device flow has not completed (structural test: no
   * encrypted material). The console shows 待授权 and offers deletion only.
   */
  copilotPending?: boolean;
  /** Pending for over 15 minutes. Rendered only — nothing is written to the row. */
  copilotPendingExpired?: boolean;
  /** Owner-configured reserve floor percentage for short (5h) or Copilot window (1..99). */
  reserveQuotaPercent?: number;
  /** Owner-configured reserve floor percentage for weekly window (Codex OAuth, 1..99). */
  reserveQuotaWeeklyPercent?: number;
  createdAt: string;
  updatedAt: string;
  bindingCount?: number;
}

class CredentialRouteError extends Error {
  constructor(readonly statusCode: number, message: string, readonly code: string) {
    super(message);
  }
}

/**
 * Case-insensitive, trimmed allowlist membership. Deliberately named after
 * neither list: it serves `agentAuthManagerUsers` and `artifactManagerUsers`
 * alike, and every copy of this three-liner is a chance for them to drift.
 */
export function isUsernameInList(username: string, list: readonly string[] | undefined): boolean {
  const normalized = username.trim().toLowerCase();
  return (list ?? []).some((candidate) => candidate.trim().toLowerCase() === normalized);
}

/**
 * Owner gate for the per-credential routes.
 *
 * Gate order is the security semantics. A deployment without OAuth has no
 * request user at all, so ownership cannot be established and the only honest
 * answer is 503: the agent-auth routes may run open because they manage
 * deployment-level credentials, but these belong to individuals. Everything
 * else — missing row, someone else's row — answers with the same 404 body, so
 * the response cannot be used to probe for a credential's existence. Not even
 * AGENT_AUTH_MANAGER_USERS is exempt.
 *
 * The 401 branch is depth, not contract: on an OAuth deployment the app-wide
 * `/api/**` preHandler already answered 401 before any of this runs, so no
 * client can observe `code: "unauthorized"` here and nothing should match on it.
 *
 * `options.managerUsernames` opts a single route into letting a manager past
 * the ownership check (`asManager: true`). Without it the gate behaves exactly
 * as before — not even AGENT_AUTH_MANAGER_USERS is exempt — and the CRUD routes
 * deliberately keep using an instance without it, so a manager can never reach
 * someone else's credential material through them.
 */
export function createCredentialOwnerGate(
  deps: { store: Pick<AgentCredentialStore, "getCredential">; userAuth: Pick<GitLabUserAuth, "enabled"> },
  options?: { managerUsernames?: readonly string[] },
): (
  request: FastifyRequest,
  reply: FastifyReply,
) => Promise<{ credential: AgentCredentialRecord; user: AuthenticatedGitLabUser; asManager: boolean } | undefined> {
  return async (request, reply) => {
    if (!deps.userAuth.enabled) {
      reply.code(503).send({ error: "GitLab OAuth is required for credential management", code: "oauth_required" });
      return undefined;
    }
    const user = oauthUserFromRequest(request);
    if (!user) {
      reply.code(401).send({ error: "GitLab authentication required", code: "unauthorized" });
      return undefined;
    }
    const id = (request.params as { id?: string }).id ?? "";
    const credential = await deps.store.getCredential(id);
    // `hasWriteScope` is not what reading an audit trail needs, but the
    // neighbouring /api/admin/credentials already defines "manager" that way,
    // and two definitions in one file is how the looser one spreads. A manager
    // holding only a read scope therefore falls through to the 404 below —
    // indistinguishable from a credential that does not exist.
    const asManager = credential !== undefined
      && hasWriteScope(user)
      && isUsernameInList(user.username, options?.managerUsernames);
    if (!credential || (credential.ownerGitlabUserId !== user.id && !asManager)) {
      reply.code(404).send({ error: "Credential not found" });
      return undefined;
    }
    return { credential, user, asManager };
  };
}

export function registerCredentialRoutes(fastify: FastifyInstance, deps: CredentialRoutesDeps): void {
  const { store, config, userAuth } = deps;
  const requireOwner = createCredentialOwnerGate(deps);

  // Deployment compatibility is a live projection. A rollback restores access without writing the account.
  const currentView = (row: AgentCredentialRecord, bindings?: number): CredentialView => {
    const view = toCredentialView(row, bindings);
    const reason = row.disabledReason === undefined && addonCredentialIssue(config, row);
    if (reason) {
      delete view.verifiedOk;
      view.disabledReason = reason;
      view.disabledReasonText = addonCredentialMessages[reason];
    }
    if (row.addonLoginMethod === "json") view.interactiveLoginBlocked = true;
    return view;
  };

  const requireUser = (request: FastifyRequest): AuthenticatedGitLabUser => {
    if (!userAuth.enabled) {
      throw new CredentialRouteError(503, "凭证管理需要配置 GitLab OAuth", "oauth_required");
    }
    // Depth only, same as the owner gate: the app-wide preHandler answers 401
    // first on every OAuth deployment.
    const user = oauthUserFromRequest(request);
    if (!user) throw new CredentialRouteError(401, "需要 GitLab 登录", "unauthorized");
    return user;
  };

  fastify.get("/api/credentials", async (request, reply) =>
    guard(reply, async () => {
      // Query parameters are ignored on purpose: the draft's `?all=1` became
      // GET /api/admin/credentials, and answering it with the caller's own
      // rows must not look like a failure.
      const user = requireUser(request);
      const rows = await store.listCredentialsByOwner(user.id);
      const credentials = await Promise.all(rows.map(async (row) => {
        const [bindingCount, quota] = await Promise.all([
          store.listCredentialBindingsByCredential(row.id).then((items) => items.length),
          enrichCodexQuotaPlanType(row, config, store),
        ]);
        // A refresh can race either socket disconnect or the final credential probe.
        const login = hasWriteScope(user) ? deps.interactiveLogin?.get(row.id, user.id) : undefined;
        return { ...currentView(row, bindingCount), ...(quota ? { quota } : {}),
          ...(login?.status === "running" || login?.status === "verifying" ? { resumeLoginId: login.sessionId } : {}) };
      }));
      return { credentials };
    }));

  // Not `isAgentAuthManager`'s "no OAuth waves everyone through": these rows
  // belong to people, and without OAuth there is no owner concept.
  const requireManager = (request: FastifyRequest): AuthenticatedGitLabUser => {
    const user = requireUser(request);
    if (!hasWriteScope(user) || !isUsernameInList(user.username, config.agentAuthManagerUsers)) {
      throw new CredentialRouteError(403, "需要凭证管理员权限", "forbidden");
    }
    return user;
  };

  fastify.get("/api/admin/credentials", async (request, reply) =>
    guard(reply, async () => {
      requireManager(request);
      // No `bindingCount`: a per-row fan-out over every credential in the
      // deployment is a different cost class, and 0 would be a lie.
      // `systemBound` is affordable because it is one query for the whole page,
      // and the console needs it: under enforce, deleting a system-bound
      // credential strips the fallback from every unbound project. The rule is
      // the resolver's candidate filter (`systemFallbackCandidateIds`), not the
      // auth-source card's display rule — a copilot row serves every agent, and
      // an older row still wins when the newest is excluded at evaluation time,
      // so both are rows whose deletion an operator must be warned about.
      const systemBound = systemFallbackCandidateIds((await store.listCredentialBindingsByTarget("system"))
        .filter(binding => !addonCredentialIssue(config, binding.credential)));
      return {
        credentials: (await store.listAllCredentials()).map((row) => ({
          ...currentView(row),
          systemBound: systemBound.has(row.id),
        })),
      };
    }));

  fastify.delete("/api/admin/credentials/:id", async (request, reply) =>
    guard(reply, async () => {
      const user = requireManager(request);
      const id = (request.params as { id?: string }).id ?? "";
      const credential = await store.getCredential(id);
      // 204 rather than the owner route's 404: a manager may read every row, so
      // there is no existence to hide and the delete is plainly idempotent.
      if (!credential) return reply.code(204).send();
      await deleteCredentialAndDir(deps, request, credential, `admin:${credential.method}:${credential.agent ?? "copilot"}`, user);
      return reply.code(204).send();
    }));

  // Re-enabling only. `disabledReason` is written by the startup migration and
  // the owner sweep, both of which act without a human; this is the single exit
  // from an automatic disable. Setting a reason is deliberately NOT accepted —
  // a manual-disable surface is a separate decision, not a side effect of the
  // recovery route.
  fastify.patch("/api/admin/credentials/:id", async (request, reply) =>
    guard(reply, async () => {
      const user = requireManager(request);
      const raw = (request.body ?? {}) as Record<string, unknown>;
      if (!("disabledReason" in raw) || raw.disabledReason !== null) {
        throw new CredentialRouteError(400, "只支持重新启用（disabledReason 必须为 null）", "invalid_patch");
      }
      const id = (request.params as { id?: string }).id ?? "";
      const credential = await store.getCredential(id);
      if (!credential) throw new CredentialRouteError(404, "凭证不存在", "not_found");
      if (credential.disabledReason === undefined) {
        // Idempotent: repeating the call must not manufacture a second audit row.
        return currentView(credential);
      }
      // Only the sweep's two reasons clear. `migration_owner_missing` means the
      // row has ownerGitlabUserId=0 / "unknown", so clearing it produces a
      // credential the console calls 可用 while resolution still fails owner
      // lookup on every task — such a legacy row should be deleted and recreated.
      if (!SWEEP_DISABLED_REASONS.has(credential.disabledReason)) {
        // The startup migration that used to heal these is retired: nothing
        // clears them any more, so waiting is not an option.
        const hint = credential.disabledReason === AX_BACKEND_STOPPED_WITHOUT_AUTH_SYNC
          ? "请在原凭证上验证或重新登录，验证通过后自动恢复"
          : MIGRATION_DISABLED_REASONS.has(credential.disabledReason)
          ? "该凭证来自已下线的启动迁移，请删除后重新录入"
          : "请修复所有者后由系统自动恢复";
        throw new CredentialRouteError(
          400,
          `该凭证的失效原因为「${disabledReasonTextFor(credential.disabledReason)}」，不能直接重新启用；${hint}`,
          "not_reenablable",
        );
      }
      const updated = await store.updateCredential(id, { disabledReason: null });
      if (!updated) throw new CredentialRouteError(404, "凭证不存在", "not_found");
      await audit(deps, user, "credential_update", id, "reenable");
      deps.credentialCache?.invalidateOwner(updated.ownerGitlabUserId);
      return currentView(updated);
    }));

  fastify.post("/api/credentials", async (request, reply) =>
    guard(reply, async () => {
      const user = requireUser(request);
      const body = parseCreateBody((request.body ?? {}) as Record<string, unknown>, config);
      const existing = await store.listCredentialsByOwner(user.id);
      if (existing.some((row) => row.label === body.label)) {
        throw new CredentialRouteError(400, "该名称已被你的其他凭证占用", "invalid_label");
      }
      const providerKey = body.kind === "custom" ? parseEncryptionKey(config.gitlabUserTokenEncryptionKey) : undefined;
      if (body.kind === "custom" && !providerKey) {
        throw new CredentialRouteError(503, "本部署未配置凭证加密密钥", "encryption_key_unavailable");
      }
      // storageDir must equal the id (v3 §2), and the id comes from the store,
      // so the row is created first. The reverse order would leave an ownerless
      // directory of plaintext secrets behind when the insert fails — an
      // orphan row is far cheaper than an orphan secret.
      const created = await store.createCredential({
        ...(body.kind === "native" ? {
          agent: body.agent, addonServiceId: codingAgentAddon(config, body.agent)?.serviceId,
          ...(isCodingAgentAddon(body.agent) && body.method === "oauth"
            ? { addonLoginMethod: body.source === "interactive" ? "interactive" : "json" } : {}),
        } : {}),
        method: body.method,
        label: body.label,
        ownerGitlabUserId: user.id,
        ownerUsername: user.username,
        ...(body.kind === "custom"
          ? { encryptedMaterial: encryptCustomProviderSecret(body, providerKey) }
          : {}),
      });
      if (body.kind === "custom") {
        await audit(deps, user, "credential_create", created.id, body.method);
        return reply.code(201).send(toCredentialView(created));
      }
      const write = deps.writeMaterial ?? writeCredentialMaterial;
      let record: AgentCredentialRecord;
      try {
        // Inside the try: `credentialServerDir` asserts the storage dir, and
        // an id the assertion rejects must still take the compensation path
        // rather than leaving a row nothing can ever verify.
        const dir = credentialServerDir(config, created.id);
        // An interactive row gets its directory only: the login container
        // bind-mounts it RW and the CLI writes the auth files itself.
        await serializeFileWrites(dir, () =>
          body.source === "interactive"
            ? prepareCredentialDir(dir)
            : write(dir, body.agent, body.storageMethod, body.value));
        const fingerprint = await credentialFingerprintForDir(dir, body.agent);
        record = await store.updateCredential(created.id, { storageDir: created.id, fingerprint }) ?? created;
      } catch (error) {
        // Without compensation the personal page would show a credential that
        // can never be verified. A failed rollback only returns to that same
        // state, so neither half is allowed to throw a second time.
        await store.deleteCredential(created.id).catch(() => undefined);
        await removeCredentialDir(config, created.id).catch(() => undefined);
        await audit(deps, user, "credential_delete", created.id, "rollback");
        if (isCodingAgentAddon(body.agent) && error instanceof AgentAuthError && error.statusCode === 400) {
          throw new CredentialRouteError(400, error.message, "invalid_value");
        }
        request.log.error({ error, credentialId: created.id }, "Credential material write failed");
        throw new CredentialRouteError(500, "凭证写入失败，请稍后重试", "storage_write_failed");
      }
      // `result` carries enum segments only — a user-supplied label has no
      // place in a log read this widely.
      await audit(deps, user, "credential_create", created.id, `${body.method}:${body.agent}${body.source === "interactive" ? ":interactive" : ""}`);
      return reply.code(201).send(currentView(record));
    }));

  fastify.post("/api/provider-models", async (request, reply) =>
    guard(reply, async () => {
      requireUser(request);
      const raw = (request.body ?? {}) as Record<string, unknown>;
      if (!isCustomProviderMethod(raw.method)) {
        throw new CredentialRouteError(400, "请选择支持的 Provider 协议", "unsupported_method");
      }
      const baseUrl = typeof raw.baseUrl === "string" ? normalizeProviderBaseUrl(raw.baseUrl) : "";
      const apiKey = typeof raw.apiKey === "string" ? raw.apiKey : "";
      const catalog = await discoverCustomProviderModels(raw.method, { baseUrl, apiKey });
      return { ...catalog, connection: customProviderConnection(raw.method) };
    }));

  fastify.patch("/api/credentials/:id", async (request, reply) =>
    guard(reply, async () => {
      const gate = await requireOwner(request, reply);
      if (!gate) return reply;
      const { credential, user } = gate;
      const raw = (request.body ?? {}) as Record<string, unknown>;
      const hasLabel = raw.label !== undefined;
      const hasReserve = raw.reserveQuotaPercent !== undefined;
      const hasWeeklyReserve = raw.reserveQuotaWeeklyPercent !== undefined;
      if (!hasLabel && !hasReserve && !hasWeeklyReserve) {
        throw new CredentialRouteError(400, "请提供要修改的字段", "invalid_request");
      }
      const patch: { label?: string; reserveQuotaPercent?: number | null; reserveQuotaWeeklyPercent?: number | null } = {};
      const auditParts: string[] = [];
      if (hasLabel) {
        const label = typeof raw.label === "string" ? raw.label.trim() : "";
        if (!LABEL_PATTERN.test(label)) {
          throw new CredentialRouteError(400, "名称只能是 1-32 位字母、数字、下划线或短横线", "invalid_label");
        }
        // Renaming is the other half of the reserved-label gate: without it a
        // user could rename a personal row to a reserved label and have it read
        // as a deployment-level credential.
        if (isReservedMigrationLabel(label)) {
          throw new CredentialRouteError(400, "该名称为系统迁移保留，请换一个", "invalid_label");
        }
        const others = await store.listCredentialsByOwner(user.id);
        if (others.some((row) => row.id !== credential.id && row.label === label)) {
          throw new CredentialRouteError(400, "该名称已被你的其他凭证占用", "invalid_label");
        }
        patch.label = label;
        auditParts.push("label");
      }
      const parseReserve = (value: unknown, supported: boolean, unsupportedMessage: string): number | null => {
        if (value === null || value === 0) return null;
        if (!supported) throw new CredentialRouteError(400, unsupportedMessage, "invalid_reserve_quota");
        if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 99) {
          throw new CredentialRouteError(400, "保底额度必须是 0 到 99 之间的整数百分比", "invalid_reserve_quota");
        }
        return value;
      };
      if (hasReserve) {
        const supportsReserve = (credential.agent === "codex" && credential.method === "oauth") || credential.method === "copilot";
        patch.reserveQuotaPercent = parseReserve(
          raw.reserveQuotaPercent,
          supportsReserve,
          "仅 Codex OAuth 和 GitHub Copilot 凭证支持设置保底额度",
        );
        auditParts.push("reserve_quota");
      }
      if (hasWeeklyReserve) {
        const supportsWeekly = credential.agent === "codex" && credential.method === "oauth";
        patch.reserveQuotaWeeklyPercent = parseReserve(
          raw.reserveQuotaWeeklyPercent,
          supportsWeekly,
          "仅 Codex OAuth 凭证支持设置周保底额度",
        );
        auditParts.push("reserve_quota_weekly");
      }
      // Only metadata: replacing key material is delete + recreate, so the
      // verification columns describe material that has not changed.
      const updated = await store.updateCredential(credential.id, patch);
      if (!updated) throw new CredentialRouteError(404, "凭证不存在", "not_found");
      await audit(deps, user, "credential_update", credential.id, auditParts.join(","));
      return {
        ...currentView(updated, (await store.listCredentialBindingsByCredential(updated.id)).length),
        ...(updated.quota ? { quota: updated.quota } : {}),
      };
    }));

  fastify.delete("/api/credentials/:id", async (request, reply) =>
    guard(reply, async () => {
      const gate = await requireOwner(request, reply);
      if (!gate) return reply;
      const { credential, user } = gate;
      await deleteCredentialAndDir(deps, request, credential, `${credential.method}:${credential.agent ?? "copilot"}`, user);
      return reply.code(204).send();
    }));

  /**
   * Interactive login (#82 P2-9). All three share `requireOwner`, so a
   * non-owner — AGENT_AUTH_MANAGER_USERS included — gets the same 404 as for a
   * credential that does not exist, and no OAuth gets the same 503
   * `oauth_required`, exactly as the CRUD routes do.
   */
  const requireInteractiveLogin = (): Pick<InteractiveLoginManager, "start" | "stop" | "get" | "abort"> => {
    if (!deps.interactiveLogin) {
      throw new CredentialRouteError(503, "本部署未启用交互登录", "interactive_login_unavailable");
    }
    return deps.interactiveLogin;
  };

  fastify.post("/api/credentials/:id/interactive-login", async (request, reply) =>
    guard(reply, async () => {
      const gate = await requireOwner(request, reply);
      if (!gate) return reply;
      const login = requireInteractiveLogin();
      return reply.code(201).send(await login.start(gate.credential, gate.user));
    }));

  fastify.get("/api/credentials/:id/interactive-login", async (request, reply) =>
    guard(reply, async () => {
      const gate = await requireOwner(request, reply);
      if (!gate) return reply;
      const login = requireInteractiveLogin();
      const session = login.get(gate.credential.id, gate.user.id);
      return session ? { session } : {};
    }));

  fastify.delete("/api/credentials/:id/interactive-login", async (request, reply) =>
    guard(reply, async () => {
      const gate = await requireOwner(request, reply);
      if (!gate) return reply;
      const login = requireInteractiveLogin();
      const query = request.query as { abandon?: string; sessionId?: string } | undefined;
      await login.stop(gate.credential.id, gate.user, { abandon: query?.abandon === "1", sessionId: query?.sessionId });
      return reply.code(204).send();
    }));

  /**
   * Both history views share the same owner or manager access.
   */
  const requireOwnerOrManager = createCredentialOwnerGate(deps, {
    managerUsernames: config.agentAuthManagerUsers,
  });

  fastify.get("/api/credentials/:id/usage", async (request, reply) =>
    guard(reply, async () => {
      const gate = await requireOwnerOrManager(request, reply);
      if (!gate) return reply;
      let { from, to } = request.query as { from?: string; to?: string };
      if (from === undefined && to === undefined) {
        const now = new Date();
        from = dayKey(new Date(now.getTime() - 29 * 86_400_000));
        to = dayKey(now);
      }
      const range = parseShanghaiUsageRange(from, to);
      if (!from || !to || !range) return reply.code(400).send({ error: "请选择有效日期，开始日期不能晚于结束日期。" });
      reply.header("Cache-Control", "private, no-store");
      return credentialUsage(deps, request, gate.credential.id, { from, to, ...range });
    }));

  fastify.get("/api/credentials/:id/audit", async (request, reply) =>
    guard(reply, async () => {
      const gate = await requireOwnerOrManager(request, reply);
      if (!gate) return reply;
      const query = parseAuditQuery((request.query ?? {}) as Record<string, unknown>);
      const filter: AuditEventFilter = {
        credentialId: gate.credential.id,
        order: "desc",
        limit: query.limit,
        ...(query.from ? { from: query.from } : {}),
        ...(query.to ? { to: query.to } : {}),
        ...(query.actions.length ? { actions: query.actions } : {}),
        ...(query.before ? { before: query.before } : {}),
      };
      const events = await store.listAuditEvents(filter);
      const last = events.at(-1);
      return {
        events: events.map(auditForOperatorApi),
        // Only when the page is full: a short page is the end of the data, and
        // offering a cursor there costs the console a guaranteed-empty request.
        ...(events.length === query.limit && last
          ? { nextCursor: { before: last.createdAt, beforeId: last.id } }
          : {}),
        window: { ...(query.from ? { from: query.from } : {}), ...(query.to ? { to: query.to } : {}) },
      };
    }));
}

const AUDIT_PAGE_DEFAULT = 100;
const AUDIT_PAGE_MAX = 1000;
const AUDIT_DEFAULT_WINDOW_MS = 30 * 24 * 60 * 60_000;

interface CredentialAuditQuery {
  limit: number;
  from?: string;
  to?: string;
  actions: AuditAction[];
  before?: { createdAt: string; id: string };
}

/**
 * The default 30-day window is computed from `now`, so it drifts between two
 * pages of the same scroll: a row created before the second page's `from` but
 * after the first page's would be excluded by the cursor on one side and by the
 * raised `from` on the other, and appear in neither page. Two rules keep that
 * from happening — the response echoes the window it actually used so the
 * console can send it back, and a cursored request without an explicit `from`
 * gets no default window at all. Returning extra rows is recoverable; silently
 * dropping audit rows is not.
 */
export function parseAuditQuery(query: Record<string, unknown>): CredentialAuditQuery {
  const beforeId = readSingle(query.beforeId);
  const rawBefore = readSingle(query.before);
  if ((rawBefore === undefined) !== (beforeId === undefined)) {
    throw new CredentialRouteError(400, "翻页游标必须同时提供 before 与 beforeId", "invalid_cursor");
  }
  const before = normalizeIso(rawBefore);
  if (before === null) {
    throw new CredentialRouteError(400, "翻页游标的 before 必须是 ISO 时间", "invalid_cursor");
  }
  const rawFrom = normalizeIso(readSingle(query.from));
  const rawTo = normalizeIso(readSingle(query.to));
  for (const [value, name] of [[rawFrom, "from"], [rawTo, "to"]] as const) {
    if (value === null) {
      throw new CredentialRouteError(400, `${name} 必须是 ISO 时间`, "invalid_range");
    }
  }
  // Fastify yields a string for one occurrence and an array for several; the
  // store filter is an array either way, and letting a bare string through
  // would degrade to substring matching in memory and throw in Prisma.
  const rawActions = query.action;
  const actionValues = (Array.isArray(rawActions) ? rawActions : rawActions === undefined ? [] : [rawActions])
    .map((value) => String(value));
  for (const action of actionValues) {
    if (!(AUDIT_ACTIONS as readonly string[]).includes(action)) {
      throw new CredentialRouteError(400, `未知的审计动作：${action}`, "invalid_action");
    }
  }
  const parsedLimit = Number(readSingle(query.limit));
  const limit = Number.isFinite(parsedLimit) && parsedLimit >= 1
    ? Math.min(Math.floor(parsedLimit), AUDIT_PAGE_MAX)
    : AUDIT_PAGE_DEFAULT;
  const from = rawFrom ?? (before === undefined ? new Date(Date.now() - AUDIT_DEFAULT_WINDOW_MS).toISOString() : undefined);
  return {
    limit,
    ...(from ? { from } : {}),
    ...(rawTo ? { to: rawTo } : {}),
    actions: actionValues as AuditAction[],
    ...(before !== undefined && beforeId !== undefined ? { before: { createdAt: before, id: beforeId } } : {}),
  };
}

/** First occurrence only: a repeated `?limit=` must not be read as an array. */
function readSingle(value: unknown): string | undefined {
  const single = Array.isArray(value) ? value[0] : value;
  return typeof single === "string" && single.length > 0 ? single : undefined;
}

/**
 * `null` for an unparseable value, so callers can tell it apart from absent.
 *
 * The canonical form is what goes into the store: the in-memory implementation
 * compares timestamps as strings while Prisma compares them as instants, so an
 * offset-bearing or millisecond-less input such as `2026-01-01T08:00:00+08:00`
 * would select different rows depending on the deployment's STORE.
 */
function normalizeIso(value: string | undefined): string | undefined | null {
  if (value === undefined) return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

/**
 * The whole delete: row first (cascading the bindings), directory second. A
 * leftover directory is inert, a row pointing at deleted material is not.
 *
 * Owner and admin deletes share this body so the two cleanup sequences cannot
 * drift; only the audit `result` and the gate differ. `storageDir` is the only
 * path input, and `removeCredentialDir` confines it to `CREDENTIALS_ROOT` — the
 * legacy global directories the startup migration read from are unreachable
 * from here, and must stay so until P4-3 retires them.
 */
async function deleteCredentialAndDir(
  deps: CredentialRoutesDeps,
  request: FastifyRequest,
  credential: AgentCredentialRecord,
  result: string,
  user: AuthenticatedGitLabUser,
): Promise<void> {
  // Before anything else: a login container left running would keep a RW mount
  // of the directory this function is about to `rm -rf`, and go on writing auth
  // files into the resulting ghost inode until its timeout.
  await deps.interactiveLogin?.abort(credential.id).catch(() => undefined);
  // Before the delete: any container still holding one of this credential's
  // per-task tokens must stop being able to spend it. Failing the delete over a
  // revoke error would leave the caller with no way forward, so this only logs.
  if (deps.proxyTokens) {
    await revokeConsoleTaskTokens(deps.proxyTokens, deps.store, { credentialId: credential.id }, {
      actor: actorIdentityFromOAuth(user, deps.config.gitlabUrl), projectId: CREDENTIAL_AUDIT_PROJECT_ID,
    }).catch(() => request.log.warn({ credentialId: credential.id }, "Proxy task token revocation failed"));
  }
  // Before the delete: listOpenMergeRequestLifecyclesByCredential reads the
  // lifecycle rows' credentialId, which is meaningless once the row is gone.
  const lifecycles = await deps.credentialContainers?.collect(credential.id).catch((error: unknown) => {
    request.log.warn({ error, credentialId: credential.id }, "Credential container snapshot failed");
    return [] as MergeRequestLifecycle[];
  });
  if (!await deps.store.deleteCredential(credential.id)) return;
  // Before the audit: an in-flight copilot poll must lose its race against this
  // delete, and the epoch bump is what makes it refuse to write.
  deps.copilot?.forgetCredential(credential.id);
  await audit(deps, user, "credential_delete", credential.id, result);
  if (deps.credentialContainers) {
    await deps.credentialContainers
      .invalidate({ credentialId: credential.id, trigger: "delete", ...(lifecycles ? { lifecycles } : {}) })
      .catch((error: unknown) => {
        // The row is already gone; a docker hiccup must not make a credential
        // undeletable for the caller, who has no way to retry the DB half.
        request.log.warn({ error, credentialId: credential.id }, "Credential container invalidation failed");
      });
  }
  try {
    await removeCredentialDir(deps.config, credential.storageDir ?? credential.id);
  } catch (error) {
    // The credential is already unusable; an orphan directory is swept by the
    // operator, not by failing a delete the caller cannot retry.
    request.log.warn({ error, credentialId: credential.id }, "Credential directory removal failed");
  }
  if (credential.agent === "codex" && credential.method === "apikey") {
    await deps.removeCodexGatewayHistory?.(credential.id).catch((error: unknown) => {
      request.log.warn({ error, credentialId: credential.id }, "Codex gateway history removal deferred");
    });
  }
}

async function guard<T>(reply: FastifyReply, run: () => Promise<T>): Promise<T | FastifyReply> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof CredentialRouteError) {
      return reply.code(error.statusCode).send({ error: error.message, code: error.code });
    }
    if (error instanceof InteractiveLoginError) {
      return reply.code(error.statusCode).send({ error: error.message, code: error.code });
    }
    if (error instanceof CredentialInputError) {
      return reply.code(400).send({ error: error.message, code: "invalid_request" });
    }
    if (error instanceof CustomProviderError) {
      return reply.code(error.statusCode).send({ error: error.message, code: "provider_unavailable" });
    }
    throw error;
  }
}

interface CreateNativeCredentialBody {
  kind: "native";
  agent: AuthConfigurableAgent;
  method: "apikey" | "oauth";
  storageMethod: CredentialStorageMethod;
  label: string;
  value: string;
  /**
   * `interactive`: the row is created empty and the material arrives through
   * the interactive-login container (P2-9). Only `oauth` rows can be filled
   * that way, so it is a source on top of the method rather than a method.
   */
  source: "pasted" | "interactive";
}

interface CreateCustomProviderBody {
  kind: "custom";
  method: CustomProviderMethod;
  label: string;
  baseUrl: string;
  apiKey: string;
  /** OpenCode-only multi-model profile (feature 1); ignored by other agents. */
  models?: Array<{ id: string; name?: string }>;
}

type CreateCredentialBody = CreateNativeCredentialBody | CreateCustomProviderBody;

/**
 * Validation order is the semantics: cheapest first, and the method check
 * ahead of everything else so a Copilot attempt never reaches the agent or
 * label rules that do not apply to it.
 */
function parseCreateBody(body: Record<string, unknown>, config: CredentialRoutesDeps["config"]): CreateCredentialBody {
  const method = body.method;
  if (method === "copilot") {
    // Second line of defence behind P1-7: copilot rows exist only as migration
    // output, and this route cannot produce the encrypted material they need.
    throw new CredentialRouteError(400, "Copilot 凭证请在「连接我的 Copilot」中添加", "unsupported_method");
  }
  const label = typeof body.label === "string" ? body.label.trim() : "";
  if (!LABEL_PATTERN.test(label)) {
    throw new CredentialRouteError(400, "名称只能是 1-32 位字母、数字、下划线或短横线", "invalid_label");
  }
  if (isReservedMigrationLabel(label)) {
    throw new CredentialRouteError(400, "该名称为系统迁移保留，请换一个", "invalid_label");
  }
  if (isCustomProviderMethod(method)) {
    const baseUrl = typeof body.baseUrl === "string" ? normalizeProviderBaseUrl(body.baseUrl) : "";
    const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
    if (!apiKey) throw new CredentialRouteError(400, "API Key 不能为空", "invalid_value");
    const models = Array.isArray(body.models)
      ? body.models.flatMap((entry) => {
        if (!entry || typeof entry !== "object") return [];
        const id = typeof (entry as { id?: unknown }).id === "string" ? (entry as { id: string }).id.trim() : "";
        if (!id) return [];
        const name = typeof (entry as { name?: unknown }).name === "string" ? (entry as { name: string }).name.trim() : undefined;
        return [{ id, ...(name ? { name } : {}) }];
      })
      : undefined;
    return { kind: "custom", method, label, baseUrl, apiKey, ...(models && models.length > 0 ? { models } : {}) };
  }
  if (method !== "apikey" && method !== "oauth") {
    throw new CredentialRouteError(400, "凭证方式不受支持", "unsupported_method");
  }
  const agent = body.agent;
  if (typeof agent !== "string" || !configuredAgents(config).includes(agent as AuthConfigurableAgent)) {
    throw new CredentialRouteError(400, "请选择已安装的 Agent", "invalid_agent");
  }
  const source = body.source === "interactive" ? "interactive" : "pasted";
  if (source === "interactive" && method !== "oauth") {
    throw new CredentialRouteError(400, "交互登录只能创建 oauth 凭证", "unsupported_method");
  }
  // `claude setup-token` prints the token and writes no .credentials.json, so
  // an empty row for it would never be filled. Same rule as the console.
  if (source === "interactive" && agent === "claude") {
    throw new CredentialRouteError(400, "Claude Code 的登录命令不写入凭证文件，请粘贴 .credentials.json 创建", "unsupported_method");
  }
  const login = source === "interactive" ? source : method === "apikey" ? method : "json";
  if (isCodingAgentAddon(agent) && !codingAgentAddon(config, agent)?.login.includes(login)) {
    throw new CredentialRouteError(400, "该 Agent 不支持此登录方式", "unsupported_method");
  }
  const value = typeof body.value === "string" ? body.value : "";
  if (source === "pasted" && !value.trim()) {
    throw new CredentialRouteError(400, "凭证内容不能为空", "invalid_value");
  }
  return {
    kind: "native",
    agent: agent as AuthConfigurableAgent,
    method,
    // The storage layer's vocabulary differs from the API's on purpose; the
    // mapping lives here and nowhere else.
    storageMethod: method === "apikey" ? "apiKey" : "json",
    label,
    value,
    source,
  };
}

async function audit(
  deps: CredentialRoutesDeps,
  user: AuthenticatedGitLabUser,
  action: "credential_create" | "credential_update" | "credential_delete",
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

/** A pending device flow is abandoned after this long; the console says so. */
const COPILOT_PENDING_TIMEOUT_MS = 15 * 60_000;

/** The single outbound projection for a credential row; nothing else serialises one. */
export function toCredentialView(credential: AgentCredentialRecord, bindingCount?: number): CredentialView {
  // Structural, not `disabledReason === "copilot_pending"`: an admin clearing
  // that column through PATCH /api/admin/credentials/:id (P2-11) must not turn
  // a half-finished device flow into a credential anything will try to use.
  const copilotWithoutMaterial = credential.method === "copilot" && credential.encryptedMaterial === undefined;
  const readOnlyMigrated = copilotWithoutMaterial && credential.label === MIGRATED_COPILOT_LABEL;
  const copilotPending = copilotWithoutMaterial && !readOnlyMigrated;
  return {
    id: credential.id,
    ...(credential.agent !== undefined ? { agent: credential.agent } : {}),
    method: credential.method,
    label: credential.label,
    ownerGitlabUserId: credential.ownerGitlabUserId,
    ownerUsername: credential.ownerUsername,
    ...(credential.verifiedOk !== undefined ? { verifiedOk: credential.verifiedOk } : {}),
    ...(credential.verifiedAt !== undefined ? { verifiedAt: credential.verifiedAt } : {}),
    ...(credential.verificationCode !== undefined
      ? { verificationText: verificationTextFor(credential.verificationCode) }
      : {}),
    ...(credential.disabledReason !== undefined
      ? { disabledReason: credential.disabledReason, disabledReasonText: disabledReasonTextFor(credential.disabledReason) }
      : {}),
    ...(credential.reserveQuotaPercent !== undefined ? { reserveQuotaPercent: credential.reserveQuotaPercent } : {}),
    ...(credential.reserveQuotaWeeklyPercent !== undefined
      ? { reserveQuotaWeeklyPercent: credential.reserveQuotaWeeklyPercent }
      : {}),
    ...(readOnlyMigrated ? { readOnlyMigrated: true } : {}),
    ...(copilotPending
      ? {
        copilotPending: true,
        ...(Date.now() - Date.parse(credential.fingerprint ? credential.updatedAt : credential.createdAt) > COPILOT_PENDING_TIMEOUT_MS
          ? { copilotPendingExpired: true }
          : {}),
      }
      : {}),
    createdAt: credential.createdAt,
    updatedAt: credential.updatedAt,
    ...(bindingCount !== undefined ? { bindingCount } : {}),
  };
}
