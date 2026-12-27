import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import type { GitLabProject } from "@ci-agent/gitlab";
import type { ActorIdentity, AgentName, CredentialDistributionMap, CredentialDistributionMode, CredentialQuota } from "@ci-agent/shared";
import { actorIdentityFromOAuth } from "../actor-identity.ts";
import type { AppConfig } from "../config.ts";
import { enrichCodexQuotaPlanType, quotaUnavailableReason } from "../credential-quota.ts";
import { groupPathsOf, type CredentialResolution } from "../credential-resolver.ts";
import { credentialCandidatesForAgent, isSharedFallbackTarget } from "../credential-system-fallback.ts";
import { credentialSupportsRunner, isCustomProviderMethod, type ProviderCatalog } from "../custom-provider.ts";
import { addonCredentialIssue, addonCredentialMessages, configuredAgents } from "../coding-agent-addons.ts";
import { copilotModelSlotsForAgent } from "../provider-config.ts";
import { isProviderConfigurableAgent, type CopilotModelCatalog } from "../provider-auth.ts";
import {
  CredentialBindingConflictError,
  CredentialInputError,
  toCredentialSummary,
  type CredentialBindingRecord,
  type CredentialBindingWithCredential,
  type CredentialSummary,
  type CredentialTargetKind,
  type TaskStore,
} from "../store.ts";
import { isUsernameInList } from "./credentials.ts";
import { MAINTAINER_ACCESS } from "./gitlab-project-connect.ts";
import { parseGroupPath, parseProjectId, SCOPE_SETTINGS_ACCESS, ScopeGateError } from "./scope-gate.ts";
import { hasWriteScope, oauthUserFromRequest, type AuthenticatedGitLabUser, type GitLabUserAuth } from "./gitlab-user-auth.ts";

// AuditEvent predates service-wide resources and requires a project id; zero
// denotes "not a GitLab project" for the group and system scopes.
const GLOBAL_BINDING_AUDIT_PROJECT_ID = 0;

/** Best-effort display snapshot only; a narrower shape than `ProjectConnectGitLab`. */
export interface CredentialBindingGitLab {
  getProject(projectId: number | string): Promise<GitLabProject>;
}

/**
 * Called after the binding row is gone and the audit event has been written.
 * The caller does not await the returned promise, so it must not be relied on
 * for ordering against the HTTP response.
 */
export type CredentialBindingRemovedHook = (binding: {
  actor: ActorIdentity;
  projectId: number;
  credentialId: string;
  bindingId: string;
  targetKind: CredentialTargetKind;
  targetRef?: string;
}) => Promise<void>;

export interface CredentialBindingRoutesDeps {
  store: Pick<
    TaskStore,
    | "getCredential"
    | "createCredentialBinding"
    | "getCredentialBinding"
    | "prioritizeCredentialBinding"
    | "updateCredentialFallbacks"
    | "updateCredentialBindingModelMapping"
    | "deleteCredentialBinding"
    | "listCredentialBindingsByCredential"
    | "listCredentialBindingsByTarget"
    | "createAuditEvent"
  > & Partial<Pick<
    TaskStore,
    | "updateCredential"
    | "listCredentialBindingsForTargets"
    | "getKnownProjectPath"
    | "getProjectSettings"
    | "updateProjectSettings"
    | "listGroupSettings"
    | "updateGroupSettings"
  >>;
  config: Pick<AppConfig, "codingAgentAddons" | "gitlabUrl" | "agentAuthManagerUsers"> & Partial<Pick<AppConfig, "credentialsRoot">>;
  userAuth: Pick<GitLabUserAuth, "enabled" | "projectAccessLevel" | "groupAccessLevel">;
  /** Caller-scoped client, used only for the project display snapshot. */
  gitlabUserClientFactory: (accessToken: string) => CredentialBindingGitLab;
  copilotCatalog?: (
    credentialId: string,
    options?: { forceRefresh?: boolean },
  ) => Promise<CopilotModelCatalog>;
  customProviderCatalog?: (credentialId: string) => Promise<ProviderCatalog>;
  resolveTargetCredential?: (
    agent: AgentName,
    target: { targetKind: CredentialTargetKind; targetRef?: string },
    bindingId?: string,
  ) => Promise<CredentialResolution>;
  /** Filled in by P2-7; the default only logs. */
  onCredentialBindingRemoved?: CredentialBindingRemovedHook;
}

function bindingRevision(binding: CredentialBindingRecord): string {
  return createHash("sha256").update(JSON.stringify([
    binding.id, binding.credentialId, binding.runnerAgent, binding.boundAt, binding.suspendedFor, binding.fallbackIds,
    Object.entries(binding.modelMapping ?? {}).sort(),
  ])).digest("hex");
}

export interface CredentialBindingView {
  revision?: string;
  fallbackIds?: string[];
  primary?: boolean;
  id: string;
  credentialId: string;
  label: string;
  ownerUsername: string;
  ownerGitlabUserId: number;
  agent?: CredentialSummary["agent"];
  runnerAgent?: AgentName;
  method: CredentialSummary["method"];
  modelMapping?: Record<string, string>;
  modelSlots?: Array<{ key: string; label: string; defaultModel: string; model?: string; required?: boolean }>;
  verifiedOk?: boolean;
  disabledReason?: string;
  quota?: CredentialQuota;
  reserveQuotaPercent?: number;
  reserveQuotaWeeklyPercent?: number;
  quotaState?: "ok" | "exhausted" | "reserved";
  /** Present when the server resolved this exact scope through the task eligibility rules. */
  effective?: boolean;
  /** Exact runner winners; a legacy wildcard can win for one runner but lose for another. */
  effectiveForAgents?: AgentName[];
  targetKind: CredentialTargetKind;
  targetRef?: string;
  targetLabel?: string;
  boundByUserId: number;
  boundAt: string;
}

export interface InheritedFallbackItem {
  id: string;
  label: string;
  ownerUsername?: string;
  method: CredentialSummary["method"];
  quota?: CredentialQuota;
  reserveQuotaPercent?: number;
  reserveQuotaWeeklyPercent?: number;
  quotaState: "ok" | "exhausted" | "reserved";
}

export interface InheritedFallbackLayer {
  source: "group" | "system";
  layerRef?: string;
  distributionMode?: CredentialDistributionMode;
  activeFallback: boolean;
  availableCount: number;
  totalCount: number;
  items: InheritedFallbackItem[];
}

/** A resolved route target plus the audit metadata that scope implies. */
interface BindingTarget {
  targetKind: CredentialTargetKind;
  targetRef?: string;
  targetLabel?: string;
  projectPath?: string;
  auditProjectId: number;
  canPrioritize?: boolean;
}

class BindingRouteError extends Error {
  constructor(readonly statusCode: number, message: string, readonly code: string) {
    super(message);
  }
}

export function registerCredentialBindingRoutes(
  fastify: FastifyInstance,
  deps: CredentialBindingRoutesDeps,
): void {
  const { store, config, userAuth } = deps;

  /**
   * Unlike the console-wide `requireAgentAuthManager`, a deployment without
   * OAuth is refused rather than waved through: without a signed-in user there
   * is no `boundByUserId` and no way to tell whose credential is being bound.
   */
  const requireUser = (request: FastifyRequest): AuthenticatedGitLabUser => {
    if (!userAuth.enabled) {
      throw new BindingRouteError(503, "凭证绑定需要配置 GitLab OAuth", "oauth_required");
    }
    const user = oauthUserFromRequest(request);
    if (!user) throw new BindingRouteError(401, "需要 GitLab 登录", "unauthorized");
    return user;
  };

  const requireLevel = (level: number | "unavailable"): number => {
    if (level === "unavailable") {
      throw new BindingRouteError(503, "暂时无法向 GitLab 校验你的权限，请稍后重试", "access_check_unavailable");
    }
    if (level < SCOPE_SETTINGS_ACCESS) {
      throw new BindingRouteError(403, "需要该范围的 Developer 及以上权限", "forbidden");
    }
    return level;
  };

  /** Resolves the route target and the caller's authority over existing bindings. */
  const resolveTarget = async (
    request: FastifyRequest,
    scope: CredentialTargetKind,
  ): Promise<{ user: AuthenticatedGitLabUser; target: BindingTarget; canUnbindOthers: boolean }> => {
    const user = requireUser(request);
    const admin = hasWriteScope(user) && isUsernameInList(user.username, config.agentAuthManagerUsers);
    if (scope === "system") {
      if (!admin) {
        throw new BindingRouteError(403, "需要凭证管理员权限", "forbidden");
      }
      return {
        user,
        target: { targetKind: "system", auditProjectId: GLOBAL_BINDING_AUDIT_PROJECT_ID },
        canUnbindOthers: true,
      };
    }
    if (scope === "project") {
      const projectId = parseProjectId((request.params as { projectId?: string }).projectId);
      const level = admin && request.method === "DELETE" ? undefined : requireLevel(await userAuth.projectAccessLevel(user, projectId));
      const canManageOthers = admin || (level !== undefined && level >= MAINTAINER_ACCESS);
      return {
        user,
        target: { targetKind: "project", targetRef: projectId, auditProjectId: Number(projectId),
          canPrioritize: canManageOthers },
        canUnbindOthers: canManageOthers,
      };
    }
    const groupPath = parseGroupPath((request.params as { groupPath?: string }).groupPath);
    const level = admin && request.method === "DELETE" ? undefined : requireLevel(await userAuth.groupAccessLevel(user, groupPath));
    const canManageOthers = admin || (level !== undefined && level >= MAINTAINER_ACCESS);
    return {
      user,
      target: {
        targetKind: "group",
        targetRef: groupPath,
        targetLabel: groupPath,
        auditProjectId: GLOBAL_BINDING_AUDIT_PROJECT_ID,
        canPrioritize: canManageOthers,
      },
      canUnbindOthers: canManageOthers,
    };
  };

  const enrichBindingQuotas = async (rows: CredentialBindingWithCredential[]): Promise<void> => {
    if (!config.credentialsRoot) return;
    const missing = [...new Set(
      rows
        .filter((row) => row.credential.agent === "codex" && row.credential.method === "oauth" && !row.quota?.planType)
        .map((row) => row.credentialId),
    )];
    if (missing.length === 0) return;
    const enrichedById = new Map<string, CredentialQuota>();
    await Promise.all(missing.map(async (credentialId) => {
      const full = await store.getCredential(credentialId).catch(() => undefined);
      if (!full) return;
      const quota = await enrichCodexQuotaPlanType(full, config, store.updateCredential ? { updateCredential: store.updateCredential.bind(store) } : undefined);
      if (quota) enrichedById.set(credentialId, quota);
    }));
    for (const row of rows) {
      const enriched = enrichedById.get(row.credentialId);
      if (enriched) row.quota = enriched;
    }
  };

  const listBindings = async (target: BindingTarget, canUnbindOthers: boolean, user: AuthenticatedGitLabUser) => {
    const userId = user.id;
    const bindings = await store.listCredentialBindingsByTarget(target.targetKind, target.targetRef);
    for (const row of bindings) {
      const reason = row.credential.disabledReason === undefined && addonCredentialIssue(config, row.credential);
      if (reason) row.credential = { ...row.credential, disabledReason: reason, verifiedOk: undefined };
    }
    await enrichBindingQuotas(bindings);
    const resolveTargetCredential = deps.resolveTargetCredential;
    const exhaustedAgents: AgentName[] = [];
    const projectFallbackAgents: AgentName[] = [];
    const effectiveAgents = new Map<string, AgentName[]>();
    const hasLocalEffective = new Set<AgentName>();
    for (const agent of configuredAgents(config)) {
      if (!resolveTargetCredential) {
        const first = credentialCandidatesForAgent(bindings, agent)[0];
        if (first) {
          effectiveAgents.set(first.id, [...(effectiveAgents.get(first.id) ?? []), agent]);
          hasLocalEffective.add(agent);
        }
        continue;
      }
      const resolved = await resolveTargetCredential(agent, target);
      if (!resolved.ok && resolved.reason === "access_check_unavailable") {
        throw new BindingRouteError(503, "暂时无法确认凭证所有者权限，请稍后重试", "access_check_unavailable");
      }
      if (!resolved.ok && resolved.reason === "quota_exhausted") exhaustedAgents.push(agent);
      if (resolved.ok) {
        const agents = effectiveAgents.get(resolved.bindingId) ?? [];
        agents.push(agent);
        effectiveAgents.set(resolved.bindingId, agents);
        hasLocalEffective.add(agent);
      }
    }
    for (const binding of bindings) {
      if (binding.projectFallback) projectFallbackAgents.push(...(effectiveAgents.get(binding.id) ?? []));
    }

    let distributionModes: CredentialDistributionMap | undefined;
    if (target.targetKind === "project" && store.getProjectSettings && target.targetRef && /^\d+$/.test(target.targetRef)) {
      const settings = await store.getProjectSettings(Number(target.targetRef));
      if (settings.credentialDistribution && Object.keys(settings.credentialDistribution).length > 0) {
        distributionModes = settings.credentialDistribution;
      }
    } else if (target.targetKind === "group" && store.listGroupSettings && target.targetRef) {
      const settings = (await store.listGroupSettings([target.targetRef]))[0];
      if (settings?.credentialDistribution && Object.keys(settings.credentialDistribution).length > 0) {
        distributionModes = settings.credentialDistribution;
      }
    }

    const inheritedFallbacks: Partial<Record<AgentName, InheritedFallbackLayer[]>> = {};
    if (isSharedFallbackTarget(target.targetKind) && store.listCredentialBindingsForTargets) {
      let resolvedProjectPath = target.projectPath;
      if (target.targetKind === "project" && !resolvedProjectPath && target.targetRef) {
        resolvedProjectPath = (store.getKnownProjectPath && /^\d+$/.test(target.targetRef)
          ? await store.getKnownProjectPath(Number(target.targetRef)).catch(() => undefined)
          : undefined) ?? await projectLabel(deps, user, target.targetRef);
      }
      const ancestorGroupPaths = target.targetKind === "project"
        ? (resolvedProjectPath ? groupPathsOf(resolvedProjectPath) : [])
        : (target.targetRef ? groupPathsOf(target.targetRef) : []);
      const ancestorTargets: Array<{ targetKind: "group" | "system"; targetRef?: string }> = [
        ...ancestorGroupPaths.map((path) => ({ targetKind: "group" as const, targetRef: path })),
        { targetKind: "system" as const },
      ];
      const [ancestorBindings, ancestorGroupSettings] = await Promise.all([
        store.listCredentialBindingsForTargets(ancestorTargets),
        ancestorGroupPaths.length > 0 && store.listGroupSettings
          ? store.listGroupSettings(ancestorGroupPaths)
          : Promise.resolve([]),
      ]);
      await enrichBindingQuotas(ancestorBindings);
      const groupDistByPath = new Map(ancestorGroupSettings.map((row) => [row.groupPath, row.credentialDistribution]));
      const now = Date.now();
      for (const agent of configuredAgents(config)) {
        const layers: InheritedFallbackLayer[] = [];
        let activated = hasLocalEffective.has(agent);
        for (const ancestor of ancestorTargets) {
          const scoped = ancestorBindings.filter(
            (row) => row.targetKind === ancestor.targetKind && row.targetRef === ancestor.targetRef,
          );
          const skipped: CredentialBindingWithCredential[] = [];
          const available = credentialCandidatesForAgent(scoped, agent, undefined, skipped, now);
          const all = [...available, ...skipped];
          if (all.length === 0) continue;
          const activeFallback = !activated && available.length > 0;
          if (activeFallback) activated = true;
          const mode = ancestor.targetKind === "group" && ancestor.targetRef
            ? groupDistByPath.get(ancestor.targetRef)?.[agent]
            : undefined;
          layers.push({
            source: ancestor.targetKind,
            ...(ancestor.targetRef ? { layerRef: ancestor.targetRef } : {}),
            ...(mode && mode !== "priority" ? { distributionMode: mode } : {}),
            activeFallback,
            availableCount: available.length,
            totalCount: all.length,
            items: all.map((row) => {
              const reason = quotaUnavailableReason(row.quota, {
                shortPercent: row.credential.reserveQuotaPercent,
                weeklyPercent: row.credential.reserveQuotaWeeklyPercent,
              }, now);
              return {
                id: row.id,
                label: row.credential.label,
                ...(ancestor.targetKind === "group" ? { ownerUsername: row.credential.ownerUsername } : {}),
                method: row.credential.method,
                ...(row.quota ? { quota: row.quota } : {}),
                ...(row.credential.reserveQuotaPercent !== undefined
                  ? { reserveQuotaPercent: row.credential.reserveQuotaPercent }
                  : {}),
                ...(row.credential.reserveQuotaWeeklyPercent !== undefined
                  ? { reserveQuotaWeeklyPercent: row.credential.reserveQuotaWeeklyPercent }
                  : {}),
                quotaState: reason ?? (row.exhausted ? "exhausted" : "ok"),
              };
            }),
          });
        }
        if (layers.length > 0) inheritedFallbacks[agent] = layers;
      }
    }

    return {
      ...(target.canPrioritize ? { canPrioritize: true } : {}),
      ...(projectFallbackAgents.length ? { projectFallbackAgents } : {}),
      ...(exhaustedAgents.length ? { exhaustedAgents } : {}),
      ...(distributionModes ? { distributionModes } : {}),
      ...(Object.keys(inheritedFallbacks).length > 0 ? { inheritedFallbacks } : {}),
      bindings: bindings
        .filter(b => b.projectFallback || b.credential.ownerGitlabUserId === userId ||
          effectiveAgents.get(b.id)?.some(agent => !b.suspendedFor?.includes(agent)))
        .map(b => {
          const view = toBindingView(b, effectiveAgents.get(b.id) ?? []);
          if (!b.runnerAgent) return view;
          if (b.credential.ownerGitlabUserId !== userId) {
            if (!b.projectFallback) return view;
            const { modelMapping: _mapping, modelSlots: _slots, ...publicRow } = view;
            return { ...publicRow, projectFallback: true, primary: false };
          }
          return { ...view, ...(b.projectFallback ? { projectFallback: true } : {}), primary: !b.suspendedFor?.includes(b.runnerAgent), revision: bindingRevision(b),
            fallbackIds: b.fallbackIds?.filter(id => bindings.some(row => row.id === id && row.credential.ownerGitlabUserId === userId)) ?? [] };
        }),
      canUnbindOthers,
    };
  };

  const updateDistribution = async (
    request: FastifyRequest,
    user: AuthenticatedGitLabUser,
    target: BindingTarget,
  ) => {
    if (!isSharedFallbackTarget(target.targetKind)) {
      throw new BindingRouteError(400, "负载分布仅适用于项目和群组", "invalid_request");
    }
    if (!target.canPrioritize) {
      throw new BindingRouteError(
        403,
        `需要${target.targetKind === "project" ? "项目" : "群组"} Maintainer 及以上权限或系统管理员才能修改负载分布`,
        "forbidden",
      );
    }
    const body = (request.body ?? {}) as Record<string, unknown>;
    const runnerAgent = parseRunnerAgent(config, body);
    if (!runnerAgent) {
      throw new BindingRouteError(400, "runnerAgent 不能为空", "invalid_request");
    }
    const mode = body.mode;
    if (mode !== "priority" && mode !== "weighted_quota" && mode !== "highest_quota") {
      throw new BindingRouteError(400, "负载分布模式无效", "invalid_request");
    }
    let nextMap: CredentialDistributionMap;
    if (target.targetKind === "project") {
      if (!store.getProjectSettings || !store.updateProjectSettings) {
        throw new BindingRouteError(503, "当前存储不支持负载分布设置", "unsupported");
      }
      const current = (await store.getProjectSettings(Number(target.targetRef!))).credentialDistribution ?? {};
      nextMap = { ...current };
      if (mode === "priority") delete nextMap[runnerAgent];
      else nextMap[runnerAgent] = mode;
      await store.updateProjectSettings(
        Number(target.targetRef!),
        { credentialDistribution: Object.keys(nextMap).length > 0 ? nextMap : null },
        user.id,
      );
    } else {
      if (!store.listGroupSettings || !store.updateGroupSettings) {
        throw new BindingRouteError(503, "当前存储不支持负载分布设置", "unsupported");
      }
      const current = (await store.listGroupSettings([target.targetRef!]))[0]?.credentialDistribution ?? {};
      nextMap = { ...current };
      if (mode === "priority") delete nextMap[runnerAgent];
      else nextMap[runnerAgent] = mode;
      await store.updateGroupSettings(
        target.targetRef!,
        { credentialDistribution: Object.keys(nextMap).length > 0 ? nextMap : null },
        user.id,
      );
    }
    const scope = `${target.targetKind}:${target.targetRef}`;
    await deps.store.createAuditEvent({
      actor: actorIdentityFromOAuth(user, deps.config.gitlabUrl),
      action: "credential_update",
      source: "console",
      result: `${scope}:distribution:${runnerAgent}=${mode}`,
      projectId: target.auditProjectId,
    }).catch(() => undefined);
    return { distributionModes: nextMap };
  };

  const createBinding = async (
    request: FastifyRequest,
    reply: FastifyReply,
    user: AuthenticatedGitLabUser,
    target: BindingTarget,
  ) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const credentialId = parseCredentialId(body);
    const credential = await store.getCredential(credentialId);
    if (!credential) throw new BindingRouteError(404, "凭证不存在", "credential_not_found");
    if (credential.ownerGitlabUserId !== user.id) {
      throw new BindingRouteError(403, "只能绑定自己的凭证", "not_credential_owner");
    }
    if (credential.disabledReason !== undefined) {
      throw new BindingRouteError(409, "该凭证已被禁用，无法绑定", "credential_disabled");
    }
    const issue = addonCredentialIssue(config, credential);
    if (issue) throw new BindingRouteError(409, addonCredentialMessages[issue], issue);
    const runnerAgent = parseRunnerAgent(config, body) ?? credential.agent;
    if (!runnerAgent || !configuredAgents(config).includes(runnerAgent)) {
      throw new BindingRouteError(400, "Provider 凭证必须指定 Runner", "invalid_request");
    }
    if (!credentialSupportsRunner(credential, runnerAgent)) {
      throw new BindingRouteError(400, "凭证与所选 Runner 不匹配", "invalid_request");
    }
    const savedMapping = (await store.listCredentialBindingsByCredential(credentialId))
      .find((binding) => binding.runnerAgent === runnerAgent && binding.modelMapping)?.modelMapping;
    const targetLabel = target.targetKind === "project"
      ? await projectLabel(deps, user, target.targetRef!)
      : target.targetLabel;
    const shared = isSharedFallbackTarget(target.targetKind);
    const append = shared && (body.asFallback !== true || body.projectFallback === true);
    if (body.projectFallback === true && !shared) {
      throw new BindingRouteError(400, "成员兜底仅适用于项目和群组", "invalid_request");
    }
    const resumeId = body.resumeId;
    if (resumeId !== undefined && (!append || typeof resumeId !== "string" || !resumeId.trim())) {
      throw new BindingRouteError(400, "只能重新加入当前范围的暂停凭证", "invalid_request");
    }
    const pending = !append && (body.asFallback === true || (isCustomProviderMethod(credential.method) && !savedMapping?.model));
    const binding = await store.createCredentialBinding({
      ...(typeof resumeId === "string" ? { resumeId } : {}),
      ...(pending ? { suspendedFor: [runnerAgent] } : {}),
      credentialId,
      runnerAgent,
      ...(savedMapping ? { modelMapping: savedMapping } : {}),
      targetKind: target.targetKind,
      ...(target.targetRef !== undefined ? { targetRef: target.targetRef } : {}),
      ...(targetLabel !== undefined ? { targetLabel } : {}),
      boundByUserId: user.id,
    }, append ? "append" : !pending);
    await audit(deps, request, user, "credential_bind", target, binding);
    return reply.code(201).send(toBindingView({ ...binding, credential: toCredentialSummary(credential) }));
  };

  const prioritizeBinding = async (
    request: FastifyRequest,
    reply: FastifyReply,
    user: AuthenticatedGitLabUser,
    target: BindingTarget,
  ) => {
    const bindingId = (request.params as { bindingId: string }).bindingId;
    const bindings = await store.listCredentialBindingsByTarget(target.targetKind, target.targetRef);
    const selected = bindings.find((binding) => binding.id === bindingId);
    if (!selected) throw new BindingRouteError(404, "绑定不存在", "binding_not_found");
    const shared = isSharedFallbackTarget(target.targetKind);
    if (selected.credential.ownerGitlabUserId !== user.id) {
      if (shared && !target.canPrioritize) {
        throw new BindingRouteError(403, `需要${target.targetKind === "project" ? "项目" : "群组"} Maintainer 及以上权限或系统管理员才能将他人凭证设为主凭证`, "forbidden");
      }
      if (!(shared && selected.projectFallback)) {
        throw new BindingRouteError(403, "只能切换到自己的凭证", "not_credential_owner");
      }
    }
    if (selected.credential.disabledReason !== undefined) {
      throw new BindingRouteError(409, "该凭证已被禁用，无法选择", "credential_disabled");
    }
    const issue = addonCredentialIssue(config, selected.credential);
    if (issue) throw new BindingRouteError(409, addonCredentialMessages[issue], issue);
    const agent = selected.runnerAgent ?? selected.credential.agent ??
      parseRunnerAgent(config, (request.body ?? {}) as Record<string, unknown>) ?? "codex";
    if (!credentialSupportsRunner(selected.credential, agent)) {
      throw new BindingRouteError(400, "凭证与所选 Runner 不匹配", "invalid_request");
    }
    if (deps.resolveTargetCredential) {
      const resolved = await deps.resolveTargetCredential(agent, target, bindingId);
      if (!resolved.ok || resolved.bindingId !== bindingId) {
        if (!resolved.ok && resolved.reason === "access_check_unavailable") {
          throw new BindingRouteError(503, "暂时无法确认凭证所有者权限，请稍后重试", "access_check_unavailable");
        }
        throw new BindingRouteError(409, "该凭证当前不可用于此 Runner", "credential_ineligible");
      }
    }
    const latest = Date.parse(bindings[0]?.boundAt ?? "");
    const updated = await store.prioritizeCredentialBinding(
      bindingId,
      new Date(Math.max(Date.now(), Number.isNaN(latest) ? 0 : latest + 1)).toISOString(),
      agent,
    );
    if (!updated) throw new BindingRouteError(404, "绑定不存在", "binding_not_found");
    await audit(deps, request, user, "credential_select", target, updated);
    if (selected.credential.ownerGitlabUserId !== user.id) return reply.send({ id: updated.id });
    return reply.send(toBindingView({ ...updated, credential: selected.credential }));
  };

  const orderFallbacks = async (request: FastifyRequest, user: AuthenticatedGitLabUser, target: BindingTarget) => {
    const { bindingId } = request.params as { bindingId: string };
    const { ids, revision } = (request.body ?? {}) as Record<string, unknown>;
    if (!Array.isArray(ids) || !ids.every(id => typeof id === "string") || new Set(ids).size !== ids.length) {
      throw new BindingRouteError(400, "兜底顺序无效", "invalid_request");
    }
    const rows = await store.listCredentialBindingsByTarget(target.targetKind, target.targetRef);
    const primary = rows.find(row => row.id === bindingId);
    if (!primary || primary.credential.ownerGitlabUserId !== user.id) {
      throw new BindingRouteError(403, "只能管理自己的兜底凭证", "not_credential_owner");
    }
    const { credential: _credential, exhausted: _exhausted, quota: _quota, ...expected } = primary;
    const runner = primary.runnerAgent;
    if (!runner || primary.suspendedFor?.includes(runner) || bindingRevision(primary) !== revision) {
      throw new BindingRouteError(409, "主凭证或顺序已变化，请刷新后重试", "binding_changed");
    }
    for (const id of ids) {
      const row = rows.find(item => item.id === id);
      if (!row || row.projectFallback || row.credential.ownerGitlabUserId !== user.id || row.runnerAgent !== runner ||
          !row.suspendedFor?.includes(runner) || row.credentialId === primary.credentialId ||
          (!primary.fallbackIds?.includes(id) && !credentialCandidatesForAgent([row], runner, id).length)) {
        throw new BindingRouteError(400, "只能添加本人在当前范围和 Runner 下的可用凭证", "invalid_request");
      }
    }
    if (!await store.updateCredentialFallbacks(expected, ids)) {
      throw new BindingRouteError(409, "凭证已变化，请刷新后重试", "binding_changed");
    }
    await audit(deps, request, user, "credential_update", target, primary);
    return { ids };
  };

  const deleteBinding = async (
    request: FastifyRequest,
    reply: FastifyReply,
    user: AuthenticatedGitLabUser,
    target: BindingTarget,
    canUnbindOthers: boolean,
  ) => {
    const bindingId = (request.params as { bindingId: string }).bindingId;
    const binding = await store.getCredentialBinding(bindingId);
    // The scope gate only proves access to *this* target, so a binding that
    // belongs elsewhere must look absent rather than deletable.
    if (!binding || binding.targetKind !== target.targetKind || binding.targetRef !== target.targetRef) {
      throw new BindingRouteError(404, "绑定不存在", "binding_not_found");
    }
    if (binding.boundByUserId !== user.id && !canUnbindOthers) {
      throw new BindingRouteError(403, "只能解绑自己的绑定", "not_binding_owner");
    }
    if (binding.boundByUserId !== user.id) {
      const visible = await listBindings(target, canUnbindOthers, user);
      if (!visible.bindings.some((item) => item.id === bindingId)) {
        throw new BindingRouteError(404, "绑定不存在", "binding_not_found");
      }
    }
    const match = target.targetKind === "system" ? request.headers["if-match"] : undefined;
    if (match !== undefined) {
      if (match !== `"${bindingRevision(binding)}"` || !await store.deleteCredentialBinding(bindingId, binding)) {
        throw new BindingRouteError(412, "绑定已变化，请核对后重试", "binding_changed");
      }
    } else if (!await store.deleteCredentialBinding(bindingId, binding.boundByUserId !== user.id ? binding : undefined)) {
      throw new BindingRouteError(404, "绑定不存在", "binding_not_found");
    }
    await audit(deps, request, user, "credential_unbind", target, binding);
    const hook = deps.onCredentialBindingRemoved;
    if (hook) {
      // Not awaited: the unbind is already durable, and P2-7 stops containers
      // here — the caller must not wait out a chain of `docker stop` timeouts.
      void hook({
        actor: actorIdentityFromOAuth(user, config.gitlabUrl),
        projectId: target.auditProjectId,
        credentialId: binding.credentialId,
        bindingId: binding.id,
        targetKind: binding.targetKind,
        ...(binding.targetRef !== undefined ? { targetRef: binding.targetRef } : {}),
      }).catch((error: unknown) => {
        request.log.warn({ error, bindingId }, "Credential binding removal hook failed");
      });
    } else {
      // Leaves a countable trace of unbinds that P2-7 will have to clean up.
      request.log.debug(
        { bindingId, credentialId: binding.credentialId },
        "No credential binding removal hook configured",
      );
    }
    return reply.code(204).send();
  };

  const requireBinding = async (target: BindingTarget, bindingId: string, userId: number) => {
    const binding = await store.getCredentialBinding(bindingId);
    if (!binding || binding.targetKind !== target.targetKind || binding.targetRef !== target.targetRef) {
      throw new BindingRouteError(404, "绑定不存在", "binding_not_found");
    }
    const credential = await store.getCredential(binding.credentialId);
    if (!credential) throw new BindingRouteError(404, "凭证不存在", "credential_not_found");
    if (credential.ownerGitlabUserId !== userId) {
      throw new BindingRouteError(403, "只能管理自己的凭证模型", "not_credential_owner");
    }
    const agent = binding.runnerAgent;
    const supportsMapping = credential.method === "copilot"
      ? agent !== undefined && isProviderConfigurableAgent(agent)
      : isCustomProviderMethod(credential.method) && agent !== undefined && credentialSupportsRunner(credential, agent);
    if (!supportsMapping || !agent) {
      throw new BindingRouteError(400, "该凭证不支持模型映射", "mapping_unsupported");
    }
    return { binding, credential, agent };
  };

  const updateModelMapping = async (
    request: FastifyRequest,
    user: AuthenticatedGitLabUser,
    target: BindingTarget,
  ) => {
    const bindingId = (request.params as { bindingId: string }).bindingId;
    const { credential, agent } = await requireBinding(target, bindingId, user.id);
    const mapping = parseModelMapping(request.body, credential.method, agent);
    const updated = await store.updateCredentialBindingModelMapping(bindingId, mapping);
    if (!updated) throw new BindingRouteError(404, "绑定不存在", "binding_not_found");
    await audit(deps, request, user, "credential_update", target, updated);
    return toBindingView({ ...updated, credential: toCredentialSummary(credential) });
  };

  const listModels = async (request: FastifyRequest, target: BindingTarget, user: AuthenticatedGitLabUser) => {
    const bindingId = (request.params as { bindingId: string }).bindingId;
    const { credential } = await requireBinding(target, bindingId, user.id);
    if (credential.method === "copilot") {
      if (!deps.copilotCatalog) throw new BindingRouteError(503, "模型目录服务不可用", "catalog_unavailable");
      const forceRefresh = (request.query as { refresh?: string }).refresh === "1";
      return deps.copilotCatalog(credential.id, { forceRefresh });
    }
    if (!deps.customProviderCatalog) throw new BindingRouteError(503, "模型目录服务不可用", "catalog_unavailable");
    return deps.customProviderCatalog(credential.id);
  };

  const routes: Array<{ prefix: string; scope: CredentialTargetKind }> = [
    { prefix: "/api/projects/:projectId", scope: "project" },
    { prefix: "/api/groups/:groupPath", scope: "group" },
    { prefix: "/api/system", scope: "system" },
  ];
  for (const { prefix, scope } of routes) {
    fastify.get(`${prefix}/credential-bindings`, async (request, reply) =>
      guard(reply, async () => {
        const { user, target, canUnbindOthers } = await resolveTarget(request, scope);
        return listBindings(target, canUnbindOthers, user);
      }));
    fastify.post(`${prefix}/credential-bindings`, async (request, reply) =>
      guard(reply, async () => {
        const { user, target } = await resolveTarget(request, scope);
        return createBinding(request, reply, user, target);
      }));
    fastify.put(`${prefix}/credential-bindings/:bindingId/fallbacks`, async (request, reply) =>
      guard(reply, async () => {
        const { user, target } = await resolveTarget(request, scope);
        return orderFallbacks(request, user, target);
      }));
    fastify.put(`${prefix}/credential-bindings/:bindingId/priority`, async (request, reply) =>
      guard(reply, async () => {
        const { user, target } = await resolveTarget(request, scope);
        return prioritizeBinding(request, reply, user, target);
      }));
    fastify.put(`${prefix}/credential-bindings/:bindingId/model-mapping`, async (request, reply) =>
      guard(reply, async () => {
        const { user, target } = await resolveTarget(request, scope);
        return updateModelMapping(request, user, target);
      }));
    fastify.get(`${prefix}/credential-bindings/:bindingId/models`, async (request, reply) =>
      guard(reply, async () => {
        const { user, target } = await resolveTarget(request, scope);
        return listModels(request, target, user);
      }));
    fastify.delete(`${prefix}/credential-bindings/:bindingId`, async (request, reply) =>
      guard(reply, async () => {
        const { user, target, canUnbindOthers } = await resolveTarget(request, scope);
        return deleteBinding(request, reply, user, target, canUnbindOthers);
      }));
    if (isSharedFallbackTarget(scope)) {
      fastify.put(`${prefix}/credential-distribution`, async (request, reply) =>
        guard(reply, async () => {
          const { user, target } = await resolveTarget(request, scope);
          return updateDistribution(request, user, target);
        }));
    }
  }
}

async function guard<T>(reply: FastifyReply, run: () => Promise<T>): Promise<T | FastifyReply> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof BindingRouteError || error instanceof ScopeGateError) {
      return reply.code(error.statusCode).send({ error: error.message, code: error.code });
    }
    if (error instanceof CredentialBindingConflictError) {
      return reply.code(409).send({ error: "该凭证已绑定到此范围", code: "binding_exists" });
    }
    if (error instanceof CredentialInputError) {
      return reply.code(400).send({ error: error.message, code: "invalid_request" });
    }
    const statusCode = (error as { statusCode?: unknown }).statusCode;
    if (typeof statusCode === "number" && statusCode >= 400 && statusCode < 600) {
      return reply.code(statusCode).send({
        error: error instanceof Error ? error.message : String(error),
        code: "catalog_unavailable",
      });
    }
    throw error;
  }
}

function parseCredentialId(body: Record<string, unknown>): string {
  const credentialId = typeof body.credentialId === "string" ? body.credentialId.trim() : "";
  if (!credentialId) throw new BindingRouteError(400, "credentialId 不能为空", "invalid_request");
  return credentialId;
}

function parseRunnerAgent(config: Pick<AppConfig, "codingAgentAddons">, body: Record<string, unknown>): AgentName | undefined {
  if (body.runnerAgent === undefined) return undefined;
  if (configuredAgents(config).includes(body.runnerAgent as AgentName)) {
    return body.runnerAgent as AgentName;
  }
  throw new BindingRouteError(400, "runnerAgent 无效", "invalid_request");
}

function parseModelMapping(body: unknown, method: CredentialSummary["method"], agent: AgentName): Record<string, string> {
  const raw = body && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>).models
    : undefined;
  if (raw === null && method === "copilot") return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new BindingRouteError(400, "models 必须是对象或 null", "invalid_request");
  }
  const known = new Set(method === "copilot" && isProviderConfigurableAgent(agent)
    ? copilotModelSlotsForAgent(agent, {}).map((slot) => slot.key)
    : ["model"]);
  const mapping: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!known.has(key)) throw new BindingRouteError(400, `未知模型槽位：${key}`, "invalid_request");
    if (value === null || value === "") continue;
    if (typeof value !== "string") throw new BindingRouteError(400, `模型 ${key} 必须是字符串`, "invalid_request");
    const model = value.trim();
    if (!model || model.length > 128 || /[\s"'\\]/.test(model) || [...model].some((char) => char.charCodeAt(0) < 0x20)) {
      throw new BindingRouteError(400, `模型 ${key} 必须是不含空格或引号的单个标识符`, "invalid_request");
    }
    mapping[key] = model;
  }
  if (isCustomProviderMethod(method) && !mapping.model) {
    throw new BindingRouteError(400, "自定义 Provider 必须选择模型", "invalid_request");
  }
  return mapping;
}

async function projectLabel(
  deps: CredentialBindingRoutesDeps,
  user: AuthenticatedGitLabUser,
  projectId: string,
): Promise<string | undefined> {
  // Display-only snapshot: a GitLab hiccup must not fail the binding.
  return deps.gitlabUserClientFactory(user.accessToken)
    .getProject(projectId)
    .then((project) => project.path_with_namespace)
    .catch(() => undefined);
}

async function audit(
  deps: CredentialBindingRoutesDeps,
  request: FastifyRequest,
  user: AuthenticatedGitLabUser,
  action: "credential_bind" | "credential_select" | "credential_unbind" | "credential_update",
  target: BindingTarget,
  binding: CredentialBindingRecord,
): Promise<void> {
  // AuditEvent has no detail column, so scope and the binding's own author are
  // packed into `result`. `by=` is the binding's boundByUserId, not the actor
  // (already in `actor`), so unbinding someone else's row stays traceable.
  const scope = target.targetKind === "system" ? "system" : `${target.targetKind}:${target.targetRef}`;
  await deps.store.createAuditEvent({
    actor: actorIdentityFromOAuth(user, deps.config.gitlabUrl),
    action,
    source: "console",
    result: `${scope}:by=${binding.boundByUserId}`,
    projectId: target.auditProjectId,
    credentialId: binding.credentialId,
  }).catch(() => undefined);
  request.log.info({ action, bindingId: binding.id, credentialId: binding.credentialId }, "Credential binding changed");
}


/** The one place a binding crosses the wire; flattens the credential summary. */
function toBindingView(binding: CredentialBindingWithCredential, effectiveForAgents?: AgentName[]): CredentialBindingView {
  const { credential } = binding;
  const modelSlots = credential.method === "copilot" && binding.runnerAgent && isProviderConfigurableAgent(binding.runnerAgent)
    ? copilotModelSlotsForAgent(binding.runnerAgent, binding.modelMapping ? { [binding.runnerAgent]: binding.modelMapping } : {})
    : isCustomProviderMethod(credential.method) && binding.runnerAgent
      ? [{ key: "model", label: "模型", defaultModel: "", required: true, ...(binding.modelMapping?.model ? { model: binding.modelMapping.model } : {}) }]
      : undefined;
  return {
    id: binding.id,
    ...(binding.targetKind === "system" ? { revision: bindingRevision(binding) } : {}),
    credentialId: binding.credentialId,
    label: credential.label,
    ownerUsername: credential.ownerUsername,
    ownerGitlabUserId: credential.ownerGitlabUserId,
    ...(credential.agent !== undefined ? { agent: credential.agent } : {}),
    ...(binding.runnerAgent !== undefined ? { runnerAgent: binding.runnerAgent } : {}),
    method: credential.method,
    ...(binding.modelMapping ? { modelMapping: { ...binding.modelMapping } } : {}),
    ...(modelSlots ? { modelSlots } : {}),
    ...(credential.verifiedOk !== undefined ? { verifiedOk: credential.verifiedOk } : {}),
    ...(credential.disabledReason !== undefined ? { disabledReason: credential.disabledReason } : {}),
    ...(binding.quota ? { quota: binding.quota } : {}),
    ...(credential.reserveQuotaPercent !== undefined ? { reserveQuotaPercent: credential.reserveQuotaPercent } : {}),
    ...(credential.reserveQuotaWeeklyPercent !== undefined
      ? { reserveQuotaWeeklyPercent: credential.reserveQuotaWeeklyPercent }
      : {}),
    quotaState: quotaUnavailableReason(binding.quota, {
      shortPercent: credential.reserveQuotaPercent,
      weeklyPercent: credential.reserveQuotaWeeklyPercent,
    }) ?? (binding.exhausted ? "exhausted" : "ok"),
    ...(effectiveForAgents === undefined ? {} : { effective: effectiveForAgents.length > 0, effectiveForAgents }),
    targetKind: binding.targetKind,
    ...(binding.targetRef !== undefined ? { targetRef: binding.targetRef } : {}),
    ...(binding.targetLabel !== undefined ? { targetLabel: binding.targetLabel } : {}),
    boundByUserId: binding.boundByUserId,
    boundAt: binding.boundAt,
  };
}
