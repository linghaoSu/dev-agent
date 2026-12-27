import { visualDecision, visualPatch, resolvedRules } from "../../../review-visual-verification.ts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import {
  REVIEW_VIEW_SCOPE_MODES,
  REVIEW_VIEW_SYSTEM_MODES,
  REVIEW_VIEW_TIMING_SCOPE_MODES,
  REVIEW_VIEW_TIMINGS,
  type GroupReviewAutoResolveSettings,
  type GroupReviewViewSettings,
  type ProjectReviewAutoResolveSettings,
  type ReviewAutoResolveLock,
  type SystemReviewAutoResolveSettings,
  type ProjectReviewViewSettings,
  type ReviewViewLock,
  type ReviewViewScopeMode,
  type ReviewViewSystemMode,
  type ReviewViewUsageSummary,
  type SystemReviewViewSettings,
  type ReviewViewIgnoreRule,
  type ReviewViewIgnoreRulePreview,
  type ReviewViewIgnoreRulePreviewFile,
  type ReviewViewIgnoreRulePreviewTarget,
  type ReviewViewIgnoreRuleScope,
  type ReviewViewIgnoreRuleSettings,
} from "@ci-agent/shared";
import { actorIdentityFromOAuth } from "../../../actor-identity.ts";
import { isReviewViewEnabledForProject, reviewViewConfig, type AppConfig } from "../../../config.ts";
import { decideProjectReviewView, groupChain, projectGroupChain, resolveReviewView, resolveReviewViewTiming, reviewViewLock } from "../scope.ts";
import { matchIgnoreRule } from "../diff.ts";
import { reviewAutoResolveLock } from "../../../review-auto-resolve.ts";
import {
  IgnoreRuleValidationError,
  mergeIgnoreRules,
  parseIgnoreRules,
  readIgnoreRuleLayers,
  type IgnoreRuleLayers,
} from "../ignore-rules.ts";
import { getReviewViewUsage } from "../usage.ts";
import type { AuditAction, AuditStore, PreferenceSettingsStore, ReviewViewStore, TaskLogStore, TaskQueueStore } from "../../../store.ts";
import { SYSTEM_MANAGER_AUDIT_DETAIL } from "../../../http/audit-details.ts";
import { hasWriteScope, oauthUserFromRequest, type AuthenticatedGitLabUser, type GitLabUserAuth } from "../../../http/gitlab-user-auth.ts";
import { fromReviewView, type EffectiveSettingSource, type ModuleSettingsResolver } from "../../../http/settings-effective.ts";
import {
  isAgentAuthManager,
  parseGroupPath,
  parseProjectId,
  SCOPE_SETTINGS_ACCESS,
  SCOPE_SETTINGS_ACCESS_LABEL,
  ScopeGateError,
} from "../../../http/scope-gate.ts";

/**
 * review-view-design §14.8: the review view switch at each of its three
 * layers, and what views cost a project (§14.5).
 *
 * Access follows the settings each layer already sits next to: the system
 * layer is the run preferences' system gate (`AGENT_AUTH_MANAGER_USERS` plus
 * a write-scoped token; any signed-in user may read), a group or project is
 * Developer on that scope (`SCOPE_SETTINGS_ACCESS`, as for run preferences and
 * credential routes) — or a system manager, who may change any scope without
 * GitLab being asked; that bypass is flagged in the response and the audit. A deployment without GitLab OAuth runs its console open,
 * as it does for tasks and review views, so there anyone may read and change
 * every layer; the e2e stack is such a deployment.
 */

// Same sentinel as the run preference and credential routes: AuditEvent
// predates service-wide resources and requires a project id.
const NON_PROJECT_AUDIT_PROJECT_ID = 0;

export interface ReviewViewSettingsRoutesDeps {
  store: Pick<
    TaskQueueStore,
    | "listTasksByIds"
    | "getKnownProjectPath"
  > & Pick<
    ReviewViewStore,
    | "listReviewViewOpenStates"
    | "listDeferredReviewViews"
    | "getReviewView"
    | "listReviewViewPreviewTargets"
  > & Pick<
    PreferenceSettingsStore,
    | "getProjectSettings"
    | "updateProjectSettings"
    | "listGroupSettings"
    | "updateGroupSettings"
    | "getSystemSettings"
    | "updateSystemSettings"
  > & Pick<
    TaskLogStore,
    | "listTokenUsageEvents"
  > & Pick<
    AuditStore,
    | "createAuditEvent"
  >;
  config: Pick<AppConfig, "gitlabUrl" | "reviewView" | "agentAuthManagerUsers">;
  userAuth: Pick<GitLabUserAuth, "enabled" | "projectAccessLevel" | "projectAccessWithPath" | "groupAccessLevel">;
  now?: () => Date;
}

/** Moved to http/audit-details.ts (1.2 M5a); re-exported for the callers and tests that read it here. */
export { SYSTEM_MANAGER_AUDIT_DETAIL };

/**
 * The review view's settings for GET /api/projects/:projectId/settings/effective,
 * worked out by the same decisions the next review makes. Ignore rules come
 * back as their ids and notes, each with the layer it comes from.
 */
export function reviewViewEffectiveSettings(deps: Pick<ReviewViewSettingsRoutesDeps, "store" | "config">): ModuleSettingsResolver {
  return async (project) => {
    const [view, layers] = await Promise.all([
      decideProjectReviewView({ store: deps.store, config: deps.config }, project),
      readIgnoreRuleLayers(deps.store, { projectId: project.id, groupPaths: projectGroupChain(project.pathWithNamespace) }),
    ]);
    const rules = mergeIgnoreRules(layers);
    // The nearest layer that wrote any entry, `off` entries included: a layer
    // that only cancels inherited rules still decides the result.
    const group = layers.groups.find((entry) => entry.rules.length > 0);
    const rulesSource: EffectiveSettingSource = (layers.project?.rules.length ?? 0) > 0
      ? { layer: "project" }
      : group ? { layer: "group", groupPath: group.groupPath } : { layer: layers.system.length > 0 ? "system" : "default" };
    return {
      "reviewView.mode": { value: view.enabled, source: fromReviewView(view.source) },
      "reviewView.timing": {
        value: view.timing.timing,
        source: view.timing.source.layer === "group" ? { layer: "group", groupPath: view.timing.source.groupPath } : { layer: view.timing.source.layer },
      },
      "reviewView.ignoreRules": {
        value: rules.map((rule) => ({
          id: rule.id,
          ...(rule.note ? { note: rule.note } : {}),
          layer: rule.source.layer,
          ...(rule.source.layer === "group" ? { groupPath: rule.source.groupPath } : {}),
        })),
        source: rulesSource,
      },
    };
  };
}

interface ScopeCaller {
  /** Undefined only on a deployment without OAuth. */
  user?: AuthenticatedGitLabUser;
  /** Let in as a system manager, without a GitLab access check. */
  asSystemManager: boolean;
}

function withCaller<View extends object>(view: View, caller: ScopeCaller): View & { actingAsSystemManager?: true; readOnly?: boolean } {
  // The shared request guard rejects writes from a read-only OAuth session, even for a Developer.
  if (caller.user && !hasWriteScope(caller.user)) return { ...view, readOnly: true };
  return caller.asSystemManager ? { ...view, actingAsSystemManager: true as const } : view;
}

const LOCK_MESSAGE: Record<ReviewViewLock, string> = {
  deployment: "部署已用 REVIEW_VIEW_ENABLED=false 关闭审查视图，暂不能修改",
  system: "系统设置已关闭审查视图，group 和项目不能再开启",
  operator: "运维已在 REVIEW_VIEW_DISABLED_PROJECTS 中关闭本项目的审查视图，暂不能修改",
};

export function registerReviewViewSettingsRoutes(fastify: FastifyInstance, deps: ReviewViewSettingsRoutesDeps): void {
  const { store, config, userAuth } = deps;
  const deploymentEnabled = () => reviewViewConfig(config).enabled;

  /** Undefined only on a deployment without OAuth. */
  const signedIn = (request: FastifyRequest): AuthenticatedGitLabUser | undefined => {
    if (!userAuth.enabled) return undefined;
    const user = oauthUserFromRequest(request);
    if (!user) throw new ScopeGateError(401, "需要 GitLab 登录", "unauthorized");
    return user;
  };

  const requireLevel = (level: number | "unavailable", what: string): void => {
    if (level === "unavailable") {
      throw new ScopeGateError(503, "暂时无法向 GitLab 确认你的权限，请稍后重试", "access_check_unavailable");
    }
    if (level < SCOPE_SETTINGS_ACCESS) {
      throw new ScopeGateError(403, `需要该${what}的 ${SCOPE_SETTINGS_ACCESS_LABEL} 及以上权限`, "forbidden");
    }
  };

  /** Mirrors `app.ts`'s `isAgentAuthManager`, like the system run preference. */
  const isSystemManager = (user: AuthenticatedGitLabUser | undefined): boolean =>
    !userAuth.enabled || Boolean(user && hasWriteScope(user) && isAgentAuthManager(user.username, config.agentAuthManagerUsers));

  /**
   * A system manager may read and change any group's or project's switch,
   * member or not: the check runs before GitLab is asked, and the caller is
   * flagged so the console can say so and the audit event records the bypass.
   * A deployment without OAuth has no manager to flag — everyone is let in.
   */
  const authorizeScope = async (
    request: FastifyRequest,
    accessLevel: (user: AuthenticatedGitLabUser) => Promise<number | "unavailable">,
    what: string,
  ): Promise<ScopeCaller> => {
    const user = signedIn(request);
    if (!user) return { asSystemManager: false };
    if (isSystemManager(user)) return { user, asSystemManager: true };
    requireLevel(await accessLevel(user), what);
    return { user, asSystemManager: false };
  };

  const authorizeProject = (request: FastifyRequest, projectId: string) =>
    authorizeScope(request, (user) => userAuth.projectAccessLevel(user, projectId), "项目");

  const authorizeGroup = (request: FastifyRequest, groupPath: string) =>
    authorizeScope(request, (user) => userAuth.groupAccessLevel(user, groupPath), " group");

  const audit = async (
    request: FastifyRequest,
    user: AuthenticatedGitLabUser | undefined,
    action: AuditAction,
    projectId: number,
    result: string,
    asSystemManager = false,
  ) => {
    await store.createAuditEvent({
      // A deployment without OAuth has no actor but is exactly the one where
      // anybody can change this, so the event is still written.
      ...(user ? { actor: actorIdentityFromOAuth(user, config.gitlabUrl) } : {}),
      action,
      source: "console",
      result,
      projectId,
      ...(asSystemManager ? { detail: SYSTEM_MANAGER_AUDIT_DETAIL } : {}),
    }).catch(() => undefined);
    request.log.info({ action, projectId, result, asSystemManager }, "Review view setting updated");
  };

  const systemView = async (user: AuthenticatedGitLabUser | undefined): Promise<SystemReviewViewSettings> => {
    const record = await store.getSystemSettings();
    const deployment = deploymentEnabled();
    return {
      scope: "system",
      mode: record.reviewViewMode,
      deploymentEnabled: deployment,
      systemMode: record.reviewViewMode,
      effective: resolveReviewView({ deploymentEnabled: deployment, systemMode: record.reviewViewMode, groups: [] }),
      timing: record.reviewViewTiming,
      systemTiming: record.reviewViewTiming,
      effectiveTiming: resolveReviewViewTiming({ systemTiming: record.reviewViewTiming, groups: [] }),
      lock: deployment ? null : "deployment",
      readOnly: !isSystemManager(user),
      updatedAt: record.updatedAt ?? null,
      updatedByUserId: record.updatedByUserId ?? null,
    };
  };

  const groupView = async (groupPath: string): Promise<GroupReviewViewSettings> => {
    const [system, groups] = await Promise.all([store.getSystemSettings(), store.listGroupSettings(groupChain(groupPath))]);
    const own = groups[0]!;
    const layers = {
      deploymentEnabled: deploymentEnabled(),
      systemMode: system.reviewViewMode,
      groups: groups.map((group) => ({ groupPath: group.groupPath, mode: group.reviewViewMode })),
    };
    const timingLayers = {
      systemTiming: system.reviewViewTiming,
      groups: groups.map((group) => ({ groupPath: group.groupPath, timing: group.reviewViewTiming })),
    };
    return {
      scope: "group",
      groupPath,
      mode: own.reviewViewMode,
      deploymentEnabled: layers.deploymentEnabled,
      systemMode: layers.systemMode,
      effective: resolveReviewView(layers),
      inherited: resolveReviewView({ ...layers, groups: layers.groups.slice(1) }),
      timing: own.reviewViewTiming,
      systemTiming: system.reviewViewTiming,
      effectiveTiming: resolveReviewViewTiming(timingLayers),
      inheritedTiming: resolveReviewViewTiming({ ...timingLayers, groups: timingLayers.groups.slice(1) }),
      lock: reviewViewLock(layers),
      updatedAt: own.updatedAt ?? null,
      updatedByUserId: own.updatedByUserId ?? null,
    };
  };

  // Member access and ancestry come from one GitLab response for the same ID.
  // System managers and OAuth-less deployments keep their existing bypass.
  const authorizeProjectInheritance = async (request: FastifyRequest, projectId: string) => {
    let verifiedPath: string | undefined;
    const caller = await authorizeScope(request, async user => {
      const access = await userAuth.projectAccessWithPath(user, projectId);
      verifiedPath = access.path;
      return access.level;
    }, "项目");
    return { caller, verifiedPath };
  };

  const projectView = async (
    projectId: number, request: FastifyRequest, verifiedPath: string | undefined,
  ): Promise<ProjectReviewViewSettings> => {
    const recordedPath = await store.getKnownProjectPath(projectId);
    const projectPath = verifiedPath ?? recordedPath ?? projectPathQuery(request);
    const chain = projectPath ? projectGroupChain(projectPath) : [];
    const [system, project, groups] = await Promise.all([
      store.getSystemSettings(),
      store.getProjectSettings(projectId),
      store.listGroupSettings(chain),
    ]);
    const deployment = deploymentEnabled();
    // A transfer changes inheritance immediately, but cannot remove the lock
    // on the last review target until a task records its new path.
    const disabledAt = (pathWithNamespace: string) => !isReviewViewEnabledForProject(
      { reviewView: { ...reviewViewConfig(config), enabled: true } },
      { id: projectId, pathWithNamespace },
    );
    const operatorDisabled = disabledAt(projectPath ?? "") ||
      (recordedPath !== undefined && recordedPath !== projectPath && disabledAt(recordedPath));
    const layers = {
      deploymentEnabled: deployment,
      operatorDisabled,
      systemMode: system.reviewViewMode,
      groups: groups.map((group) => ({ groupPath: group.groupPath, mode: group.reviewViewMode })),
    };
    const timingLayers = {
      systemTiming: system.reviewViewTiming,
      groups: groups.map((group) => ({ groupPath: group.groupPath, timing: group.reviewViewTiming })),
    };
    return {
      scope: "project",
      projectId,
      mode: project.reviewViewMode,
      deploymentEnabled: deployment,
      systemMode: system.reviewViewMode,
      operatorDisabled,
      effective: resolveReviewView({ ...layers, project: { projectId, mode: project.reviewViewMode } }),
      inherited: resolveReviewView(layers),
      timing: project.reviewViewTiming,
      systemTiming: system.reviewViewTiming,
      effectiveTiming: resolveReviewViewTiming({ ...timingLayers, project: { projectId, timing: project.reviewViewTiming } }),
      inheritedTiming: resolveReviewViewTiming(timingLayers),
      lock: reviewViewLock(layers),
      updatedAt: project.updatedAt ?? null,
      updatedByUserId: project.updatedByUserId ?? null,
      ...(projectPath ? {} : { groupPathMissing: true as const }),
    };
  };

  const refuseWhenLocked = (lock: ReviewViewLock | null): void => {
    if (lock) throw new ScopeGateError(409, LOCK_MESSAGE[lock], `locked_by_${lock}`);
  };

  fastify.get("/api/system/review-view", async (request, reply) =>
    guard(reply, async () => systemView(signedIn(request))));

  fastify.put("/api/system/review-view", async (request, reply) =>
    guard(reply, async () => {
      const user = signedIn(request);
      if (!isSystemManager(user)) throw new ScopeGateError(403, "需要凭证管理员权限", "forbidden");
      const mode = parseMode(request.body, REVIEW_VIEW_SYSTEM_MODES);
      // The deployment switch is not a console setting: saving under it still
      // lands, so the choice is in place when the operator turns it back on.
      await store.updateSystemSettings({ reviewViewMode: mode }, user?.id);
      await audit(request, user, "system_setting_update", NON_PROJECT_AUDIT_PROJECT_ID, `reviewViewMode=${mode}`);
      return systemView(user);
    }));

  fastify.get("/api/groups/:groupPath/review-view", async (request, reply) =>
    guard(reply, async () => {
      const groupPath = parseGroupPath((request.params as { groupPath?: string }).groupPath);
      const caller = await authorizeGroup(request, groupPath);
      return withCaller(await groupView(groupPath), caller);
    }));

  fastify.put("/api/groups/:groupPath/review-view", async (request, reply) =>
    guard(reply, async () => {
      const groupPath = parseGroupPath((request.params as { groupPath?: string }).groupPath);
      const caller = await authorizeGroup(request, groupPath);
      const mode = parseMode(request.body, REVIEW_VIEW_SCOPE_MODES);
      refuseWhenLocked((await groupView(groupPath)).lock);
      await store.updateGroupSettings(groupPath, { reviewViewMode: mode }, caller.user?.id);
      await audit(
        request,
        caller.user,
        "group_setting_update",
        NON_PROJECT_AUDIT_PROJECT_ID,
        `group=${groupPath} reviewViewMode=${mode}`,
        caller.asSystemManager,
      );
      return withCaller(await groupView(groupPath), caller);
    }));

  fastify.get("/api/projects/:projectId/review-view", async (request, reply) =>
    guard(reply, async () => {
      const projectId = parseProjectId((request.params as { projectId?: string }).projectId);
      const { caller, verifiedPath } = await authorizeProjectInheritance(request, projectId);
      return withCaller(await projectView(Number(projectId), request, verifiedPath), caller);
    }));

  fastify.put("/api/projects/:projectId/review-view", async (request, reply) =>
    guard(reply, async () => {
      const projectId = parseProjectId((request.params as { projectId?: string }).projectId);
      const { caller, verifiedPath } = await authorizeProjectInheritance(request, projectId);
      const mode = parseMode(request.body, REVIEW_VIEW_SCOPE_MODES);
      refuseWhenLocked((await projectView(Number(projectId), request, verifiedPath)).lock);
      await store.updateProjectSettings(Number(projectId), { reviewViewMode: mode }, caller.user?.id);
      await audit(
        request,
        caller.user,
        "project_setting_update",
        Number(projectId),
        `reviewViewMode=${mode}`,
        caller.asSystemManager,
      );
      return withCaller(await projectView(Number(projectId), request, verifiedPath), caller);
    }));

  // -------------------------------------------------------------------------
  // §20.2 generation timing: same gates and lock as the switch; the response is
  // the layer's whole review view settings, so the card refreshes in one go.
  // -------------------------------------------------------------------------

  fastify.put("/api/system/review-view/timing", async (request, reply) =>
    guard(reply, async () => {
      const user = signedIn(request);
      if (!isSystemManager(user)) throw new ScopeGateError(403, "需要凭证管理员权限", "forbidden");
      const timing = parseTiming(request.body, REVIEW_VIEW_TIMINGS);
      // §20.2: unlike the system switch, the timing has nothing to keep in
      // place under REVIEW_VIEW_ENABLED=false; its control is disabled there.
      refuseWhenLocked((await systemView(user)).lock);
      await store.updateSystemSettings({ reviewViewTiming: timing }, user?.id);
      await audit(request, user, "system_setting_update", NON_PROJECT_AUDIT_PROJECT_ID, `reviewViewTiming=${timing}`);
      return systemView(user);
    }));

  fastify.put("/api/groups/:groupPath/review-view/timing", async (request, reply) =>
    guard(reply, async () => {
      const groupPath = parseGroupPath((request.params as { groupPath?: string }).groupPath);
      const caller = await authorizeGroup(request, groupPath);
      const timing = parseTiming(request.body, REVIEW_VIEW_TIMING_SCOPE_MODES);
      refuseWhenLocked((await groupView(groupPath)).lock);
      await store.updateGroupSettings(groupPath, { reviewViewTiming: timing }, caller.user?.id);
      await audit(
        request,
        caller.user,
        "group_setting_update",
        NON_PROJECT_AUDIT_PROJECT_ID,
        `group=${groupPath} reviewViewTiming=${timing}`,
        caller.asSystemManager,
      );
      return withCaller(await groupView(groupPath), caller);
    }));

  fastify.put("/api/projects/:projectId/review-view/timing", async (request, reply) =>
    guard(reply, async () => {
      const projectId = parseProjectId((request.params as { projectId?: string }).projectId);
      const { caller, verifiedPath } = await authorizeProjectInheritance(request, projectId);
      const timing = parseTiming(request.body, REVIEW_VIEW_TIMING_SCOPE_MODES);
      refuseWhenLocked((await projectView(Number(projectId), request, verifiedPath)).lock);
      await store.updateProjectSettings(Number(projectId), { reviewViewTiming: timing }, caller.user?.id);
      await audit(
        request,
        caller.user,
        "project_setting_update",
        Number(projectId),
        `reviewViewTiming=${timing}`,
        caller.asSystemManager,
      );
      return withCaller(await projectView(Number(projectId), request, verifiedPath), caller);
    }));

  // -------------------------------------------------------------------------
  // Auto-resolve of the bot's review threads, layered like the review view
  // -------------------------------------------------------------------------

  function visualMode(raw: unknown) {
    const parsed = visualPatch.safeParse(raw);
    if (!parsed.success) throw new ScopeGateError(400, "无效的视觉验证设置", "invalid_request");
    return parsed.data;
  }

  fastify.route({ method: ["GET", "PUT"], url: "/api/system/review-visual-verification",
    handler: (request, reply) => guard(reply, async () => {
      const user = signedIn(request);
      const readOnly = !isSystemManager(user);
      if (request.method === "PUT") {
        if (readOnly) throw new ScopeGateError(403, "需要凭证管理员权限", "forbidden");
        const { mode, rules } = visualMode(request.body);
        if (mode === null) throw new ScopeGateError(400, "系统设置不能继承", "invalid_request");
        await store.updateSystemSettings({ reviewVisualVerification: mode, reviewVisualRules: rules }, user?.id);
        await audit(request, user, "system_setting_update", NON_PROJECT_AUDIT_PROJECT_ID, `reviewVisualVerification=${mode}`);
      }
      const record = await store.getSystemSettings();
      const mode = record.reviewVisualVerification;
      return { scope: "system", mode, rules: resolvedRules(record, []), effectiveRules: resolvedRules(record, []), systemMode: mode, readOnly, lock: null, effective: visualDecision(mode, []),
        updatedAt: record.updatedAt ?? null, updatedByUserId: record.updatedByUserId ?? null };
    }),
  });

  fastify.route({ method: ["GET", "PUT"], url: "/api/groups/:groupPath/review-visual-verification",
    handler: (request, reply) => guard(reply, async () => {
      const groupPath = parseGroupPath((request.params as { groupPath?: string }).groupPath);
      const caller = await authorizeGroup(request, groupPath);
      if (request.method === "PUT") {
        const { mode, rules } = visualMode(request.body);
        const reviewVisualRules = mode === null ? null : rules ?? resolvedRules(
          await store.getSystemSettings(), await store.listGroupSettings(groupChain(groupPath)));
        await store.updateGroupSettings(groupPath, { reviewVisualVerification: mode, reviewVisualRules }, caller.user?.id);
        await audit(request, caller.user, "group_setting_update", NON_PROJECT_AUDIT_PROJECT_ID,
          `group=${groupPath} reviewVisualVerification=${mode}`, caller.asSystemManager);
      }
      const [system, groups] = await Promise.all([store.getSystemSettings(), store.listGroupSettings(groupChain(groupPath))]);
      const own = groups[0]!;
      const systemMode = system.reviewVisualVerification;
      return withCaller({ scope: "group", groupPath, mode: own.reviewVisualVerification, systemMode, lock: null,
        rules: own.reviewVisualRules ?? null, effectiveRules: resolvedRules(system, groups), inheritedRules: resolvedRules(system, groups.slice(1)),
        effective: visualDecision(systemMode, groups), inherited: visualDecision(systemMode, groups.slice(1)),
        updatedAt: own.updatedAt ?? null, updatedByUserId: own.updatedByUserId ?? null }, caller);
    }),
  });

  fastify.route({ method: ["GET", "PUT"], url: "/api/projects/:projectId/review-visual-verification",
    handler: (request, reply) => guard(reply, async () => {
      const id = parseProjectId((request.params as { projectId?: string }).projectId);
      const { caller, verifiedPath } = await authorizeProjectInheritance(request, id);
      const path = verifiedPath ?? projectPathQuery(request);
      const projectId = Number(id);
      if (request.method === "PUT") {
        const { mode, rules } = visualMode(request.body);
        const reviewVisualRules = mode === null ? null : rules ?? resolvedRules(await store.getSystemSettings(),
          await store.listGroupSettings(path ? projectGroupChain(path) : []), await store.getProjectSettings(projectId));
        await store.updateProjectSettings(projectId, { reviewVisualVerification: mode, reviewVisualRules }, caller.user?.id);
        await audit(request, caller.user, "project_setting_update", projectId,
          `reviewVisualVerification=${mode}`, caller.asSystemManager);
      }
      const [system, groups, own] = await Promise.all([store.getSystemSettings(),
        store.listGroupSettings(path ? projectGroupChain(path) : []), store.getProjectSettings(projectId)]);
      const systemMode = system.reviewVisualVerification;
      return withCaller({ scope: "project", projectId, mode: own.reviewVisualVerification, systemMode, lock: null,
        rules: own.reviewVisualRules ?? null, effectiveRules: resolvedRules(system, groups, own), inheritedRules: resolvedRules(system, groups),
        effective: visualDecision(systemMode, groups, own), inherited: visualDecision(systemMode, groups),
        updatedAt: own.updatedAt ?? null, updatedByUserId: own.updatedByUserId ?? null,
        ...(!path && { groupPathMissing: true }) }, caller);
    }),
  });

  const autoResolveSystemView = async (user: AuthenticatedGitLabUser | undefined): Promise<SystemReviewAutoResolveSettings> => {
    const record = await store.getSystemSettings();
    return {
      scope: "system",
      mode: record.reviewAutoResolveMode,
      systemMode: record.reviewAutoResolveMode,
      effective: resolveReviewView({ deploymentEnabled: true, systemMode: record.reviewAutoResolveMode, groups: [] }),
      lock: null,
      readOnly: !isSystemManager(user),
      updatedAt: record.updatedAt ?? null,
      updatedByUserId: record.updatedByUserId ?? null,
    };
  };

  const autoResolveGroupView = async (groupPath: string): Promise<GroupReviewAutoResolveSettings> => {
    const [system, groups] = await Promise.all([store.getSystemSettings(), store.listGroupSettings(groupChain(groupPath))]);
    const own = groups[0]!;
    const layers = {
      deploymentEnabled: true,
      systemMode: system.reviewAutoResolveMode,
      groups: groups.map((group) => ({ groupPath: group.groupPath, mode: group.reviewAutoResolveMode })),
    };
    return {
      scope: "group",
      groupPath,
      mode: own.reviewAutoResolveMode,
      systemMode: layers.systemMode,
      effective: resolveReviewView(layers),
      inherited: resolveReviewView({ ...layers, groups: layers.groups.slice(1) }),
      lock: reviewAutoResolveLock(layers.systemMode),
      updatedAt: own.updatedAt ?? null,
      updatedByUserId: own.updatedByUserId ?? null,
    };
  };

  const autoResolveProjectView = async (projectId: number, projectPath: string | undefined): Promise<ProjectReviewAutoResolveSettings> => {
    const chain = projectPath ? projectGroupChain(projectPath) : [];
    const [system, project, groups] = await Promise.all([
      store.getSystemSettings(),
      store.getProjectSettings(projectId),
      store.listGroupSettings(chain),
    ]);
    const layers = {
      deploymentEnabled: true,
      systemMode: system.reviewAutoResolveMode,
      groups: groups.map((group) => ({ groupPath: group.groupPath, mode: group.reviewAutoResolveMode })),
    };
    return {
      scope: "project",
      projectId,
      mode: project.reviewAutoResolveMode,
      systemMode: system.reviewAutoResolveMode,
      effective: resolveReviewView({ ...layers, project: { projectId, mode: project.reviewAutoResolveMode } }),
      inherited: resolveReviewView(layers),
      lock: reviewAutoResolveLock(system.reviewAutoResolveMode),
      updatedAt: project.updatedAt ?? null,
      updatedByUserId: project.updatedByUserId ?? null,
      ...(projectPath ? {} : { groupPathMissing: true as const }),
    };
  };

  const refuseAutoResolveWhenLocked = (lock: ReviewAutoResolveLock | null): void => {
    if (lock) throw new ScopeGateError(409, "系统设置已关闭评审讨论自动 resolve，group 和项目不能再开启", "locked_by_system");
  };

  fastify.get("/api/system/review-auto-resolve", async (request, reply) =>
    guard(reply, async () => autoResolveSystemView(signedIn(request))));

  fastify.put("/api/system/review-auto-resolve", async (request, reply) =>
    guard(reply, async () => {
      const user = signedIn(request);
      if (!isSystemManager(user)) throw new ScopeGateError(403, "需要凭证管理员权限", "forbidden");
      const mode = parseMode(request.body, REVIEW_VIEW_SYSTEM_MODES);
      await store.updateSystemSettings({ reviewAutoResolveMode: mode }, user?.id);
      await audit(request, user, "system_setting_update", NON_PROJECT_AUDIT_PROJECT_ID, `reviewAutoResolveMode=${mode}`);
      return autoResolveSystemView(user);
    }));

  fastify.get("/api/groups/:groupPath/review-auto-resolve", async (request, reply) =>
    guard(reply, async () => {
      const groupPath = parseGroupPath((request.params as { groupPath?: string }).groupPath);
      const caller = await authorizeGroup(request, groupPath);
      return withCaller(await autoResolveGroupView(groupPath), caller);
    }));

  fastify.put("/api/groups/:groupPath/review-auto-resolve", async (request, reply) =>
    guard(reply, async () => {
      const groupPath = parseGroupPath((request.params as { groupPath?: string }).groupPath);
      const caller = await authorizeGroup(request, groupPath);
      const mode = parseMode(request.body, REVIEW_VIEW_SCOPE_MODES);
      refuseAutoResolveWhenLocked((await autoResolveGroupView(groupPath)).lock);
      await store.updateGroupSettings(groupPath, { reviewAutoResolveMode: mode }, caller.user?.id);
      await audit(
        request,
        caller.user,
        "group_setting_update",
        NON_PROJECT_AUDIT_PROJECT_ID,
        `group=${groupPath} reviewAutoResolveMode=${mode}`,
        caller.asSystemManager,
      );
      return withCaller(await autoResolveGroupView(groupPath), caller);
    }));

  fastify.get("/api/projects/:projectId/review-auto-resolve", async (request, reply) =>
    guard(reply, async () => {
      const projectId = parseProjectId((request.params as { projectId?: string }).projectId);
      const { caller, verifiedPath } = await authorizeProjectInheritance(request, projectId);
      return withCaller(await autoResolveProjectView(Number(projectId), verifiedPath ?? projectPathQuery(request)), caller);
    }));

  fastify.put("/api/projects/:projectId/review-auto-resolve", async (request, reply) =>
    guard(reply, async () => {
      const projectId = parseProjectId((request.params as { projectId?: string }).projectId);
      const { caller, verifiedPath } = await authorizeProjectInheritance(request, projectId);
      const mode = parseMode(request.body, REVIEW_VIEW_SCOPE_MODES);
      refuseAutoResolveWhenLocked((await autoResolveProjectView(Number(projectId), verifiedPath ?? projectPathQuery(request))).lock);
      await store.updateProjectSettings(Number(projectId), { reviewAutoResolveMode: mode }, caller.user?.id);
      await audit(
        request,
        caller.user,
        "project_setting_update",
        Number(projectId),
        `reviewAutoResolveMode=${mode}`,
        caller.asSystemManager,
      );
      return withCaller(await autoResolveProjectView(Number(projectId), verifiedPath ?? projectPathQuery(request)), caller);
    }));

  // -------------------------------------------------------------------------
  // §18.2.5 Ignore rules
  // -------------------------------------------------------------------------

  const ignoreRuleSettings = async (
    scope: ReviewViewIgnoreRuleScope,
    readOnly: boolean,
  ): Promise<ReviewViewIgnoreRuleSettings> => {
    const groupPaths = scope.layer === "group"
      ? groupChain(scope.groupPath)
      : scope.layer === "project" && scope.path ? projectGroupChain(scope.path) : [];
    const layers = await readIgnoreRuleLayers(store, { ...(scope.layer === "project" ? { projectId: scope.projectId } : {}), groupPaths });
    const own = scope.layer === "system"
      ? { rules: layers.system, record: await store.getSystemSettings() }
      : scope.layer === "group"
        ? { rules: layers.groups[0]?.rules ?? [], record: (await store.listGroupSettings([scope.groupPath]))[0]! }
        : { rules: layers.project?.rules ?? [], record: await store.getProjectSettings(scope.projectId) };
    const above: IgnoreRuleLayers = scope.layer === "system"
      ? { system: [], groups: [] }
      : scope.layer === "group" ? { system: layers.system, groups: layers.groups.slice(1) } : { system: layers.system, groups: layers.groups };
    return {
      scope,
      rules: [...own.rules],
      inherited: mergeIgnoreRules(above),
      effective: mergeIgnoreRules(layers),
      readOnly,
      updatedAt: own.record.updatedAt ?? null,
      updatedByUserId: own.record.updatedByUserId ?? null,
      ...(scope.layer === "project" && !scope.path ? { groupPathMissing: true as const } : {}),
    };
  };

  const auditIgnoreRules = (rules: ReviewViewIgnoreRule[]) => `reviewViewIgnoreRules=${rules.length}`;

  // Only a caller who can already read every group may use a recorded or
  // claimed path. Even an authentic task can predate a project transfer.
  const authorizeProjectRules = async (request: FastifyRequest, projectId: string) => {
    const { caller, verifiedPath } = await authorizeProjectInheritance(request, projectId);
    const path = caller.asSystemManager || !userAuth.enabled
      ? await store.getKnownProjectPath(Number(projectId)) ?? projectPathQuery(request)
      : verifiedPath;
    return { caller, path };
  };

  fastify.get("/api/system/review-view/ignore-rules", async (request, reply) =>
    guard(reply, async () => {
      const user = signedIn(request);
      return ignoreRuleSettings({ layer: "system" }, !isSystemManager(user));
    }));

  fastify.put("/api/system/review-view/ignore-rules", async (request, reply) =>
    guard(reply, async () => {
      const user = signedIn(request);
      if (!isSystemManager(user)) throw new ScopeGateError(403, "需要凭证管理员权限", "forbidden");
      const rules = parseIgnoreRulesBody(request.body, false);
      await store.updateSystemSettings({ reviewViewIgnoreRules: rules }, user?.id);
      await audit(request, user, "system_setting_update", NON_PROJECT_AUDIT_PROJECT_ID, auditIgnoreRules(rules));
      return ignoreRuleSettings({ layer: "system" }, false);
    }));

  fastify.get("/api/groups/:groupPath/review-view/ignore-rules", async (request, reply) =>
    guard(reply, async () => {
      const groupPath = parseGroupPath((request.params as { groupPath?: string }).groupPath);
      const caller = await authorizeGroup(request, groupPath);
      return withCaller(await ignoreRuleSettings({ layer: "group", groupPath }, false), caller);
    }));

  fastify.put("/api/groups/:groupPath/review-view/ignore-rules", async (request, reply) =>
    guard(reply, async () => {
      const groupPath = parseGroupPath((request.params as { groupPath?: string }).groupPath);
      const caller = await authorizeGroup(request, groupPath);
      const rules = parseIgnoreRulesBody(request.body, true);
      // §18.2.2: rules are not held by the switch's lock; they only act when a view is built.
      await store.updateGroupSettings(groupPath, { reviewViewIgnoreRules: rules }, caller.user?.id);
      await audit(
        request,
        caller.user,
        "group_setting_update",
        NON_PROJECT_AUDIT_PROJECT_ID,
        `group=${groupPath} ${auditIgnoreRules(rules)}`,
        caller.asSystemManager,
      );
      return withCaller(await ignoreRuleSettings({ layer: "group", groupPath }, false), caller);
    }));

  fastify.get("/api/projects/:projectId/review-view/ignore-rules", async (request, reply) =>
    guard(reply, async () => {
      const projectId = parseProjectId((request.params as { projectId?: string }).projectId);
      const { caller, path } = await authorizeProjectRules(request, projectId);
      return withCaller(await ignoreRuleSettings({ layer: "project", projectId: Number(projectId), ...(path ? { path } : {}) }, false), caller);
    }));

  fastify.put("/api/projects/:projectId/review-view/ignore-rules", async (request, reply) =>
    guard(reply, async () => {
      const projectId = parseProjectId((request.params as { projectId?: string }).projectId);
      const { caller, path } = await authorizeProjectRules(request, projectId);
      const rules = parseIgnoreRulesBody(request.body, true);
      await store.updateProjectSettings(Number(projectId), { reviewViewIgnoreRules: rules }, caller.user?.id);
      await audit(request, caller.user, "project_setting_update", Number(projectId), auditIgnoreRules(rules), caller.asSystemManager);
      return withCaller(await ignoreRuleSettings({ layer: "project", projectId: Number(projectId), ...(path ? { path } : {}) }, false), caller);
    }));

  /**
   * The preview reads diffs, so the system scope — every project's MRs — is
   * for system managers only, though anyone signed in may read the system
   * table itself.
   */
  const authorizePreview = async (request: FastifyRequest, scope: ReviewViewIgnoreRuleScope) => {
    if (scope.layer === "system") {
      const user = signedIn(request);
      if (!isSystemManager(user)) throw new ScopeGateError(403, "需要凭证管理员权限", "forbidden");
    } else if (scope.layer === "project") {
      const { verifiedPath } = await authorizeProjectInheritance(request, String(scope.projectId));
      return async (id: number, recorded: string | null) => id === scope.projectId ? verifiedPath ?? recorded : undefined;
    } else {
      const { user, asSystemManager } = await authorizeGroup(request, scope.groupPath);
      const prefix = `${scope.groupPath}/`;
      // Both endpoints start from recorded targets. Check each distinct
      // project once per request before returning even its MR title.
      const checks = new Map<number, ReturnType<GitLabUserAuth["projectAccessWithPath"]>>();
      return async (id: number, recorded: string | null) => {
        if (!recorded?.startsWith(prefix)) return undefined;
        if (!user || asSystemManager) return recorded;
        const check = checks.get(id) ?? userAuth.projectAccessWithPath(user, String(id));
        checks.set(id, check);
        const { level, path } = await check;
        if (level === "unavailable") requireLevel(level, "项目");
        return typeof level === "number" && level >= SCOPE_SETTINGS_ACCESS && path?.startsWith(prefix) ? path : undefined;
      };
    }
    return async (_id: number, recorded: string | null) => recorded;
  };

  fastify.get("/api/review-view/ignore-rules/preview-targets", async (request, reply) =>
    guard(reply, async (): Promise<ReviewViewIgnoreRulePreviewTarget[]> => {
      const scope = parseScopeValue(request.query ?? {});
      const previewPath = await authorizePreview(request, scope);
      const targets = await store.listReviewViewPreviewTargets({
        ...(scope.layer === "project" ? { projectId: scope.projectId } : {}),
        ...(scope.layer === "group" ? { groupPath: scope.groupPath } : {}),
        limit: PREVIEW_TARGET_LIMIT,
      });
      const visible = await Promise.all(targets.map(async target => {
        const projectPath = await previewPath(target.projectId, target.projectPath);
        return projectPath === undefined ? [] : [{ ...target, projectPath }];
      }));
      return visible.flat();
    }));

  fastify.post("/api/review-view/ignore-rules/preview", async (request, reply) =>
    guard(reply, async (): Promise<ReviewViewIgnoreRulePreview> => {
      const body = parsePreviewBody(request.body);
      const previewPath = await authorizePreview(request, body.scope);
      const view = await store.getReviewView(body.viewId);
      const task = view ? (await store.listTasksByIds([view.reviewTaskId]))[0] : undefined;
      const projectPath = view && await previewPath(view.projectId, task?.project.pathWithNamespace ?? null);
      if (!view?.diff || projectPath === undefined) {
        throw new ScopeGateError(404, "没有找到这个范围内可预览的审查视图", "review_view_not_found");
      }
      // The view's own project and groups, with the layer being edited swapped for the unsaved rules.
      const path = projectPath ?? await store.getKnownProjectPath(view.projectId)
        ?? (body.scope.layer === "project" ? body.scope.path : undefined);
      const layers = await readIgnoreRuleLayers(store, { projectId: view.projectId, groupPaths: path ? projectGroupChain(path) : [] });
      const rules = mergeIgnoreRules(withDraftRules(layers, body.scope, body.rules));
      const files = view.diff.files.map((file): ReviewViewIgnoreRulePreviewFile => {
        // What V3 alone said: an earlier ignore rule's verdict does not count.
        const generatedByV3 = file.generated && !file.ignoredBy;
        const rule = generatedByV3 ? undefined : matchIgnoreRule(file, rules);
        return {
          fileId: file.fileId,
          path: file.newPath ?? file.oldPath ?? file.fileId,
          change: file.change,
          binary: file.binary,
          additions: file.additions,
          deletions: file.deletions,
          generatedByV3,
          ignoredBy: rule ? { rule: rule.id, source: rule.source, ...(rule.note ? { note: rule.note } : {}) } : null,
        };
      });
      return {
        target: {
          viewId: view.id,
          projectId: view.projectId,
          projectPath,
          mergeRequestIid: view.mergeRequestIid,
          title: task?.mergeRequest?.title ?? null,
          headSha: view.headSha,
          createdAt: view.createdAt,
        },
        files,
        counts: {
          ignored: files.filter((file) => file.ignoredBy).length,
          generatedByV3: files.filter((file) => file.generatedByV3).length,
          reviewed: files.filter((file) => !file.ignoredBy && !file.generatedByV3).length,
        },
      };
    }));

  fastify.get("/api/projects/:projectId/review-view/usage", async (request, reply) =>
    guard(reply, async (): Promise<ReviewViewUsageSummary> => {
      const projectId = parseProjectId((request.params as { projectId?: string }).projectId);
      await authorizeProject(request, projectId);
      return getReviewViewUsage(store, Number(projectId), deps.now?.() ?? new Date());
    }));
}

const PREVIEW_TARGET_LIMIT = 20;

/** `{ rules }` of an ignore rule PUT; `null` clears the table like `[]`. */
function parseIgnoreRulesBody(raw: unknown, allowOff: boolean): ReviewViewIgnoreRule[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ScopeGateError(400, "请求体必须是对象", "invalid_request");
  }
  const body = raw as Record<string, unknown>;
  for (const key of Object.keys(body)) {
    if (key !== "rules") throw new ScopeGateError(400, `不支持的字段：${key}`, "invalid_request");
  }
  if (!("rules" in body)) throw new ScopeGateError(400, "缺少 rules", "invalid_request");
  if (body.rules === null) return [];
  try {
    return parseIgnoreRules(body.rules, { allowOff });
  } catch (error) {
    if (error instanceof IgnoreRuleValidationError) throw new ScopeGateError(400, error.message, "invalid_ignore_rules");
    throw error;
  }
}

/** A scope from a JSON body or a query string (`layer`, `groupPath`, `projectId`, `path`). */
function parseScopeValue(raw: unknown): ReviewViewIgnoreRuleScope {
  if (typeof raw !== "object" || raw === null) throw new ScopeGateError(400, "缺少 scope", "invalid_request");
  const scope = raw as Record<string, unknown>;
  if (scope.layer === "system") return { layer: "system" };
  if (scope.layer === "group") return { layer: "group", groupPath: parseGroupPath(typeof scope.groupPath === "string" ? scope.groupPath : undefined) };
  if (scope.layer === "project") {
    const projectId = Number(parseProjectId(scope.projectId === undefined ? undefined : String(scope.projectId)));
    const path = typeof scope.path === "string" && scope.path.trim() !== "" ? scope.path.trim().replace(/^\/+|\/+$/g, "") : undefined;
    return { layer: "project", projectId, ...(path ? { path } : {}) };
  }
  throw new ScopeGateError(400, "scope.layer 必须是 system / group / project 之一", "invalid_request");
}

function parsePreviewBody(raw: unknown): { viewId: string; scope: ReviewViewIgnoreRuleScope; rules: ReviewViewIgnoreRule[] } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ScopeGateError(400, "请求体必须是对象", "invalid_request");
  }
  const body = raw as Record<string, unknown>;
  if (typeof body.viewId !== "string" || body.viewId === "") throw new ScopeGateError(400, "缺少 viewId", "invalid_request");
  const scope = parseScopeValue(body.scope);
  const rules = parseIgnoreRulesBody({ rules: body.rules ?? null }, scope.layer !== "system");
  return { viewId: body.viewId, scope, rules };
}

/** The view's layers with the edited one's rules replaced. */
function withDraftRules(layers: IgnoreRuleLayers, scope: ReviewViewIgnoreRuleScope, rules: ReviewViewIgnoreRule[]): IgnoreRuleLayers {
  switch (scope.layer) {
    case "system":
      return { ...layers, system: rules };
    case "group":
      return { ...layers, groups: layers.groups.map((group) => group.groupPath === scope.groupPath ? { ...group, rules } : group) };
    case "project":
      return { ...layers, project: { projectId: scope.projectId, rules } };
  }
}

function projectPathQuery(request: FastifyRequest): string | undefined {
  const raw = (request.query as { path?: unknown } | undefined)?.path;
  return typeof raw === "string" && raw.trim() !== "" ? raw.trim().replace(/^\/+|\/+$/g, "") : undefined;
}

function parseMode<Mode extends ReviewViewScopeMode | ReviewViewSystemMode>(raw: unknown, modes: readonly Mode[]): Mode {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ScopeGateError(400, "请求体必须是对象", "invalid_request");
  }
  const body = raw as Record<string, unknown>;
  for (const key of Object.keys(body)) {
    if (key !== "mode") throw new ScopeGateError(400, `不支持的字段：${key}`, "invalid_request");
  }
  if (typeof body.mode !== "string" || !(modes as readonly string[]).includes(body.mode)) {
    throw new ScopeGateError(400, `mode 必须是 ${modes.join(" / ")} 之一`, "invalid_request");
  }
  return body.mode as Mode;
}

/** §20.2: `{ "timing": "…" }` and nothing else. */
function parseTiming<Timing extends string>(raw: unknown, timings: readonly Timing[]): Timing {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ScopeGateError(400, "请求体必须是对象", "invalid_request");
  }
  const body = raw as Record<string, unknown>;
  for (const key of Object.keys(body)) {
    if (key !== "timing") throw new ScopeGateError(400, `不支持的字段：${key}`, "invalid_request");
  }
  if (typeof body.timing !== "string" || !(timings as readonly string[]).includes(body.timing)) {
    throw new ScopeGateError(400, `timing 必须是 ${timings.join(" / ")} 之一`, "invalid_request");
  }
  return body.timing as Timing;
}

async function guard<T>(reply: FastifyReply, run: () => Promise<T>): Promise<T | FastifyReply> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ScopeGateError) {
      return reply.code(error.statusCode).send({ error: error.message, code: error.code });
    }
    throw error;
  }
}
