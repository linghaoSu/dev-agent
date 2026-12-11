import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import {
  PROFILE_HARVEST_LIMITS,
  PROFILE_RULE_LIMITS,
  PROFILE_RULE_TRIGGERS,
  PROFILE_SETTINGS_LIMITS,
  renderProfileBlock,
  selectProfileRules,
  type ProfilePromptPreview,
  type ProfileRuleTrigger,
  type ProfileMergeRequestPaths,
  type ProfileMergeRequestSummary,
  type ProfileRole,
  type ProfileRule,
  type ProjectProfileView,
  type ProfileHarvestSettingsPatch,
  type ProfileHarvestEffectiveAgent,
  type ProfileHarvestView,
  type ProfileTaskAgentSource,
  type ProfileRepositoryConventions,
  type ProfileOutcomeStatsView,
} from "@ci-agent/shared";
import { GitLabInvalidTextEncodingError, GitLabResponseTooLargeError, isGitLabNotFoundError, readBodyUpTo } from "@ci-agent/gitlab";
import type { GitLabClient, GitLabMergeRequestDetails, GitLabMergeRequestDiff, GitLabProject } from "@ci-agent/gitlab";
import { actorIdentityFromOAuth } from "../../../actor-identity.ts";
import type { AppConfig } from "../../../config.ts";
import {
  parseProfileRuleContent,
  parseProfileSettingsPatch,
  projectProfileScope,
  ProfileValidationError,
  type ProfileActor,
} from "../../../project-profile.ts";
import { previewTask, renderPreview } from "../../../prompt-preview.ts";
import { isAgentName } from "../../../default-agent.ts";
import { resolveProjectTaskAgent, type ProjectTaskAgentDeps } from "../../../project-task-agent.ts";
import { DEFAULT_PROFILE_HARVEST_SCHEDULER_CONFIG } from "../../../config.ts";
import { harvestResultOf } from "../harvest-apply.ts";
import { activeProfileHarvestTask, enqueueProfileHarvest, profileHarvestTaskPayload } from "../harvest-scheduler.ts";
import { nextProfileHarvestRunAt, profileHarvestMonthKey } from "../harvest-time.ts";
import { falsePositiveStats, PROFILE_OUTCOME_WINDOW_DAYS } from "../outcome.ts";
import type { TaskEnqueuePort } from "../../../ports/task-enqueue.ts";
import type { AuditAction, AuditStore, PreferenceSettingsStore, ProjectProfileStore, TaskQueueStore } from "../../../store.ts";
import { hasWriteScope, oauthUserFromRequest, type AuthenticatedGitLabUser, type GitLabUserAuth } from "../../../http/gitlab-user-auth.ts";
import { DEVELOPER_ACCESS, MAINTAINER_ACCESS } from "../../../http/gitlab-project-connect.ts";
import { SYSTEM_MANAGER_AUDIT_DETAIL } from "../../../http/audit-details.ts";
import { isAgentAuthManager, parseProjectId, ScopeGateError } from "../../../http/scope-gate.ts";
import { registerProfileBackfillRoutes, type BackfillRouteStore } from "./profile-backfill.ts";
import type { ProfileHarvestGitLab } from "../harvest-collect.ts";
import type { ProfileOutputFilterService } from "../output-filter.ts";
import {
  assertEmbeddingCredentialVisible,
  outputFilterEnableBlocker,
  registerOutputFilterRoutes,
  type OutputFilterRouteContext,
  type OutputFilterStore,
} from "./profile-output-filter.ts";

/**
 * Project profile routes (docs/design/project-profile-design.md §2.1, §6.1).
 *
 * Access: Reporter reads; Developer proposes (a new rule is a candidate);
 * Maintainer creates active rules, edits, confirms, rejects, merges, disables
 * and changes the settings (§10 decision 1). A system manager may do anything
 * on any project, flagged in the response and the audit, as for the review
 * view settings. A deployment without GitLab OAuth runs its console open.
 */

export const REPORTER_ACCESS = 20;
const RECENT_MERGE_REQUESTS = 10;
/** Diff pages read for a preview: 100 files a page. */
const PATHS_MAX_PAGES = 10;

export interface ProjectProfileRoutesDeps {
  store: Pick<
    TaskQueueStore,
    | "getKnownProjectPath"
    | "hasRetainedReportedReview"
    | "listConnectedProjects"
    | "listProjectTasksByTrigger"
  > & Pick<
    ProjectProfileStore,
    | "listProfileRules"
    | "createProfileRule"
    | "updateProfileRule"
    | "mergeProfileRule"
    | "getProfileSettings"
    | "updateProfileSettings"
    | "getProfileHarvestState"
    | "updateProfileHarvestState"
    | "listFindingOutcomes"
  > & Pick<
    PreferenceSettingsStore,
    | "listRunPreferences"
  > & Pick<
    AuditStore,
    | "createAuditEvent"
  > & OutputFilterStore & BackfillRouteStore;
  config: Pick<AppConfig, "gitlabUrl" | "agentAuthManagerUsers" | "integrationParamPrefixes" | "defaultAgent" | "profileHarvest"> & Partial<Pick<AppConfig, "publicBaseUrl">>;
  /** §2.2.8 the output filter; absent = the filter cannot be turned on. */
  outputFilter?: ProfileOutputFilterService;
  /** Publishes a restored filtered finding (「这条不该被过滤」). */
  reporter?: OutputFilterRouteContext["reporter"];
  /** Creates and queues a manual harvest task through the module task port; absent = 「立即收集」 answers 503. */
  tasks?: Pick<TaskEnqueuePort, "create" | "enqueue">;
  userAuth: Pick<GitLabUserAuth, "enabled" | "projectAccessLevel">;
  viewerGitLab?: (user: AuthenticatedGitLabUser) => Pick<GitLabClient, "getProject" | "getBranchHeadSha" | "downloadProjectFileRaw">;
  /** The bot's client: the caller's own access was checked first. */
  gitlab?: {
    listRecentMergeRequests?(projectId: number | string, limit?: number): Promise<GitLabMergeRequestDetails[]>;
    listMergeRequestDiffs?(
      projectId: number | string,
      mergeRequestIid: number,
      options?: { maxPages?: number },
    ): Promise<{ items: GitLabMergeRequestDiff[]; truncated: boolean }>;
    getProject?(projectId: number | string): Promise<GitLabProject>;
    /** §2.2.12 the backfill's MR listing. */
    listEndedMergeRequests?: ProfileHarvestGitLab["listEndedMergeRequests"];
  };
  now?: () => Date;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const RECENT_HARVEST_RUNS = 10;

interface ProfileCaller {
  user?: AuthenticatedGitLabUser;
  role: ProfileRole;
  asSystemManager: boolean;
}

const ROLE_RANK: Record<ProfileRole, number> = { reporter: 0, developer: 1, maintainer: 2 };
const ROLE_LABEL: Record<ProfileRole, string> = { reporter: "Reporter", developer: "Developer", maintainer: "Maintainer" };

export function registerProjectProfileRoutes(fastify: FastifyInstance, deps: ProjectProfileRoutesDeps): void {
  const { store, config, userAuth } = deps;

  const authorize = async (request: FastifyRequest, projectId: string, needed: ProfileRole): Promise<ProfileCaller> => {
    if (!userAuth.enabled) return { role: "maintainer", asSystemManager: false };
    const user = oauthUserFromRequest(request);
    if (!user) throw new ScopeGateError(401, "需要 GitLab 登录", "unauthorized");
    if (hasWriteScope(user) && isAgentAuthManager(user.username, config.agentAuthManagerUsers)) {
      return { user, role: "maintainer", asSystemManager: true };
    }
    const level = await userAuth.projectAccessLevel(user, projectId);
    if (level === "unavailable") {
      throw new ScopeGateError(503, "暂时无法向 GitLab 确认你的权限，请稍后重试", "access_check_unavailable");
    }
    const role: ProfileRole | undefined = level >= MAINTAINER_ACCESS ? "maintainer"
      : level >= DEVELOPER_ACCESS ? "developer"
        : level >= REPORTER_ACCESS ? "reporter"
          : undefined;
    if (!role || ROLE_RANK[role] < ROLE_RANK[needed]) {
      throw new ScopeGateError(403, `需要该项目的 ${ROLE_LABEL[needed]} 及以上权限`, "forbidden");
    }
    return { user, role, asSystemManager: false };
  };

  const actor = (caller: ProfileCaller): ProfileActor => ({
    ...(caller.user ? { userId: caller.user.id, username: caller.user.username } : {}),
  });

  const audit = async (caller: ProfileCaller, action: AuditAction, projectId: number, result: string, detail?: string) => {
    await store.createAuditEvent({
      ...(caller.user ? { actor: actorIdentityFromOAuth(caller.user, config.gitlabUrl) } : {}),
      action,
      source: "console",
      result,
      projectId,
      ...(caller.asSystemManager ? { detail: SYSTEM_MANAGER_AUDIT_DETAIL } : detail ? { detail } : {}),
    }).catch(() => undefined);
  };

  const view = async (projectId: number, caller: ProfileCaller): Promise<ProjectProfileView> => {
    const scope = projectProfileScope(projectId);
    const [rules, settings, taskPath, hasRetainedReportedReview, connected] = await Promise.all([
      store.listProfileRules(scope),
      store.getProfileSettings(scope),
      store.getKnownProjectPath(projectId),
      store.hasRetainedReportedReview(projectId).catch(() => undefined),
      store.listConnectedProjects([projectId]).catch(() => undefined),
    ]);
    const projectPath = connected?.[0]?.path ?? taskPath;
    return {
      ...scope,
      projectId,
      ...(projectPath ? { projectPath } : {}),
      ...(hasRetainedReportedReview === undefined ? {} : { hasRetainedReportedReview }),
      ...(connected === undefined ? {} : { hasConnectionRecord: connected.length > 0 }),
      settings,
      rules,
      role: caller.role,
      ...(caller.asSystemManager ? { actingAsSystemManager: true as const } : {}),
    };
  };

  const params = (request: FastifyRequest) => {
    const raw = request.params as { projectId?: string; seq?: string; iid?: string };
    const projectId = parseProjectId(raw.projectId);
    return { projectId, scope: projectProfileScope(Number(projectId)), raw };
  };

  fastify.get("/api/projects/:projectId/profile", async (request, reply) =>
    guard(reply, async () => {
      const { projectId } = params(request);
      const caller = await authorize(request, projectId, "reporter");
      return view(Number(projectId), caller);
    }));

  fastify.get("/api/projects/:projectId/profile/repository-conventions", async (request, reply) =>
    guard(reply, async (): Promise<ProfileRepositoryConventions> => {
      const { projectId } = params(request);
      const caller = await authorize(request, projectId, "reporter");
      reply.header("Cache-Control", "private, no-store");
      if (!caller.user || !deps.viewerGitLab) {
        throw new ScopeGateError(403, "需要 GitLab 登录才能读取仓库约定", "repository_access_required");
      }
      const client = deps.viewerGitLab(caller.user);
      try {
        const project = await client.getProject(projectId);
        const branch = project.default_branch;
        if (!branch) return { files: [] };
        const commit = await client.getBranchHeadSha(projectId, branch);
        const files: ProfileRepositoryConventions["files"] = await Promise.all(
          (["AGENTS.md", "CLAUDE.md"] as const).map(async (path): Promise<ProfileRepositoryConventions["files"][number]> => {
            try {
              const file = await client.downloadProjectFileRaw(projectId, path, commit);
              const headers = file.contentLength ? { "content-length": file.contentLength } : undefined;
              const text = await readBodyUpTo(new Response(file.body, { headers }), 64 * 1024, true);
              return text.includes("\0") ? { path, state: "invalid" } : { path, state: "available", text };
            } catch (error) {
              if (isGitLabNotFoundError(error)) return { path, state: "missing" };
              const invalid = error instanceof GitLabResponseTooLargeError || error instanceof GitLabInvalidTextEncodingError;
              return { path, state: invalid ? "invalid" : "unavailable" };
            }
          }),
        );
        return { branch, commit, files };
      } catch (error) {
        if (isGitLabNotFoundError(error)) throw new ScopeGateError(404, "读不到目标项目或默认分支", "repository_unavailable");
        throw new ScopeGateError(502, "暂时无法从 GitLab 读取仓库约定", "gitlab_unavailable");
      }
    }));

  fastify.post("/api/projects/:projectId/profile/rules", async (request, reply) =>
    guard(reply, async () => {
      const { projectId, scope } = params(request);
      const caller = await authorize(request, projectId, "developer");
      const content = parseProfileRuleContent(request.body);
      // A Developer proposes; only a Maintainer's rule is active from the start (§10 decision 1).
      const active = caller.role === "maintainer";
      const rule = await store.createProfileRule(scope, {
        ...content,
        status: active ? "active" : "candidate",
        origin: "manual",
        createdBy: actor(caller),
        ...(active ? { confirmedBy: actor(caller) } : {}),
      });
      await audit(caller, "profile_rule_create", Number(projectId), `P-${rule.seq} ${rule.status}`, rule.title);
      return reply.code(201).send(rule);
    }));

  fastify.put("/api/projects/:projectId/profile/rules/:seq", async (request, reply) =>
    guard(reply, async () => {
      const { projectId, scope, raw } = params(request);
      const seq = parseSeq(raw.seq);
      const caller = await authorize(request, projectId, "maintainer");
      const body = (request.body ?? {}) as Record<string, unknown>;
      const version = parseVersion(body.version);
      if (body.confirm !== undefined && typeof body.confirm !== "boolean") throw new ProfileValidationError("confirm 必须是布尔值");
      const confirm = body.confirm === true;
      const content = parseProfileRuleContent(body, ["version", "confirm"]);
      const result = await store.updateProfileRule(
        scope,
        seq,
        { content, ...(confirm ? { status: "active" as const, confirmedBy: actor(caller), statusNote: null } : {}) },
        { version, statuses: confirm ? ["candidate"] : ["active", "disabled", "candidate"] },
      );
      const rule = settle(result, seq);
      await audit(caller, confirm ? "profile_rule_confirm" : "profile_rule_update", Number(projectId), `P-${seq} v${rule.version}`, rule.title);
      return rule;
    }));

  fastify.post("/api/projects/:projectId/profile/rules/:seq/actions", async (request, reply) =>
    guard(reply, async () => {
      const { projectId, scope, raw } = params(request);
      const seq = parseSeq(raw.seq);
      const caller = await authorize(request, projectId, "maintainer");
      const body = request.body;
      if (typeof body !== "object" || body === null || Array.isArray(body)) throw new ProfileValidationError("请求体必须是对象");
      const input = body as Record<string, unknown>;
      const note = (): string | null => {
        if (input.note === undefined || input.note === null || input.note === "") return null;
        if (typeof input.note !== "string") throw new ProfileValidationError("note 必须是字符串");
        const trimmed = input.note.trim();
        if ([...trimmed].length > PROFILE_RULE_LIMITS.statusNote) throw new ProfileValidationError(`原因不能超过 ${PROFILE_RULE_LIMITS.statusNote} 字`);
        return trimmed || null;
      };
      const id = Number(projectId);
      switch (input.action) {
        case "confirm": {
          const rule = settle(await store.updateProfileRule(
            scope, seq, { status: "active", confirmedBy: actor(caller), statusNote: null },
            { version: parseVersion(input.version), statuses: ["candidate"] },
          ), seq);
          await audit(caller, "profile_rule_confirm", id, `P-${seq} v${rule.version}`, rule.title);
          return rule;
        }
        case "reject": {
          const rule = settle(await store.updateProfileRule(scope, seq, { status: "rejected", statusNote: note() }, { statuses: ["candidate"] }), seq);
          await audit(caller, "profile_rule_reject", id, `P-${seq}`, rule.statusNote);
          return rule;
        }
        case "disable": {
          const rule = settle(await store.updateProfileRule(scope, seq, { status: "disabled", statusNote: note() }, { statuses: ["active"] }), seq);
          await audit(caller, "profile_rule_disable", id, `P-${seq}`, rule.statusNote);
          return rule;
        }
        case "enable": {
          const rule = settle(await store.updateProfileRule(scope, seq, { status: "active", statusNote: null }, { statuses: ["disabled"] }), seq);
          await audit(caller, "profile_rule_enable", id, `P-${seq}`);
          return rule;
        }
        case "restore": {
          const rule = settle(await store.updateProfileRule(
            scope, seq, { status: "candidate", statusNote: null, mergedIntoSeq: null }, { statuses: ["expired", "rejected"] },
          ), seq);
          await audit(caller, "profile_rule_restore", id, `P-${seq}`);
          return rule;
        }
        case "merge": {
          const intoSeq = parseSeq(input.intoSeq === undefined ? undefined : String(input.intoSeq));
          if (intoSeq === seq) throw new ProfileValidationError("不能合并到自己");
          const result = await store.mergeProfileRule(scope, seq, intoSeq);
          if (!result.ok && result.reason === "not_found") throw new ScopeGateError(404, "规则不存在", "profile_rule_not_found");
          if (!result.ok) {
            throw new ProfileConflictError("只有候选能合并，且目标规则不能是已驳回或已过期", result.rule.from);
          }
          await audit(caller, "profile_rule_merge", id, `P-${seq} → P-${intoSeq}`);
          return result.rule;
        }
        default:
          throw new ProfileValidationError("action 必须是 confirm / reject / disable / enable / restore / merge 之一");
      }
    }));

  fastify.put("/api/projects/:projectId/profile/settings", async (request, reply) =>
    guard(reply, async () => {
      const { projectId, scope } = params(request);
      const caller = await authorize(request, projectId, "maintainer");
      const patch = parseProfileSettingsPatch(request.body);
      const id = Number(projectId);
      if (typeof patch.embeddingCredentialId === "string") {
        await assertEmbeddingCredentialVisible(store, id, caller.user, patch.embeddingCredentialId, userAuth.enabled);
      }
      // §2.2.8 5: the filter turns on only with pgvector ready and an embedding credential that resolves.
      const current = await store.getProfileSettings(scope);
      const turningOn = patch.outputFilterEnabled === true && !current.outputFilterEnabled;
      const credentialChanged = patch.embeddingCredentialId !== undefined && (current.outputFilterEnabled || patch.outputFilterEnabled === true);
      if (turningOn || credentialChanged) {
        const next = patch.embeddingCredentialId === undefined ? current.embeddingCredentialId : patch.embeddingCredentialId ?? undefined;
        const blocker = await outputFilterEnableBlocker({ ...(deps.outputFilter ? { service: deps.outputFilter } : {}) }, id, next ? { embeddingCredentialId: next } : {});
        if (blocker) return reply.code(409).send(blocker);
      }
      const settings = await store.updateProfileSettings(scope, patch, caller.user?.id);
      await audit(caller, "profile_setting_update", Number(projectId), JSON.stringify(patch));
      return settings;
    }));

  /**
   * §4.5: the whole prompt a task of this kind would get with these changed
   * paths, cut into layered segments, built by the same function the worker
   * calls. The sample task is the slot preview's placeholder MR; the slot's
   * methodology shows as the generic one (the slot bindings are previewed on
   * the skills page).
   */
  fastify.post("/api/projects/:projectId/profile/preview", async (request, reply) =>
    guard(reply, async (): Promise<ProfilePromptPreview> => {
      const { projectId, scope } = params(request);
      await authorize(request, projectId, "reporter");
      const body = parsePreviewBody(request.body);
      const [rules, settings, taskPath, hasRetainedReportedReview, connected] = await Promise.all([
        store.listProfileRules(scope),
        store.getProfileSettings(scope),
        store.getKnownProjectPath(Number(projectId)),
      ]);
      const budget = body.budget ?? settings.injectTokenBudget;
      const selection = selectProfileRules({ rules, paths: body.paths, trigger: body.trigger, budget, maxRules: settings.injectMaxRules });
      const block = renderProfileBlock(selection);
      const { task, snapshot, runnerEnv } = previewTask(PREVIEW_TRIGGER[body.trigger], { id: projectId, pathWithNamespace: projectPath ?? `project-${projectId}` });
      const rendered = renderPreview({
        task,
        snapshot,
        runnerEnv,
        resolved: { snapshots: [] },
        integrationParamPrefixes: config.integrationParamPrefixes ?? [],
        ...(block ? { promptOptions: { projectProfile: block } } : {}),
      });
      return {
        trigger: body.trigger,
        sampleTrigger: PREVIEW_TRIGGER[body.trigger],
        injectedSeqs: selection.selected.map((item) => item.rule.seq),
        usedTokens: selection.usedTokens,
        budget,
        chars: rendered.chars,
        segments: rendered.segments.map(({ blockId, layer, text, parent }) => ({ blockId, layer, text, ...(parent ? { parent } : {}) })),
      };
    }));

  // ---- Harvesting (§2.2.2, §2.2.4, §2.2.9) ----

  const harvestView = async (projectId: number, caller: ProfileCaller): Promise<ProfileHarvestView> => {
    const now = deps.now?.() ?? new Date();
    const since = new Date(now.getTime() - PROFILE_OUTCOME_WINDOW_DAYS * DAY_MS).toISOString();
    const [state, tasks, outcomes, projectPath] = await Promise.all([
      store.getProfileHarvestState(projectId),
      // §2.2.12: backfill batches have their own card; the recent runs are the daily harvest's.
      store.listProjectTasksByTrigger(projectId, "PROFILE_HARVEST", RECENT_HARVEST_RUNS * 5)
        .then((list) => list.filter((task) => !profileHarvestTaskPayload(task.payload)?.backfill).slice(0, RECENT_HARVEST_RUNS)),
      store.listFindingOutcomes(projectId, { since }),
      store.getKnownProjectPath(projectId).catch(() => undefined),
    ]);
    const effectiveAgent = await harvestEffectiveAgent(
      { store, config },
      { id: projectId, pathWithNamespace: projectPath ?? "" },
      state.modelOverride?.agent,
    );
    const outcomeCounts = { accepted: 0, rejected: 0, ignored: 0, since };
    for (const outcome of outcomes) outcomeCounts[outcome.outcome] += 1;
    const manualAt = state.lastManualAt ? new Date(state.lastManualAt).getTime() + HOUR_MS : undefined;
    return {
      projectId,
      state,
      role: caller.role,
      schedulerEnabled: (config.profileHarvest ?? DEFAULT_PROFILE_HARVEST_SCHEDULER_CONFIG).schedulerEnabled,
      ...(manualAt !== undefined && manualAt > now.getTime() ? { manualAvailableAt: new Date(manualAt).toISOString() } : {}),
      runs: tasks.map((task) => {
        const result = harvestResultOf(task.payload);
        return {
          taskId: task.id,
          status: task.status,
          createdAt: task.createdAt,
          ...(task.completedAt ? { completedAt: task.completedAt } : {}),
          manual: profileHarvestTaskPayload(task.payload)?.manual ?? false,
          ...(task.errorMessage ? { errorMessage: task.errorMessage } : {}),
          ...(result ? { result } : {}),
        };
      }),
      outcomeCounts,
      ...(effectiveAgent ? { effectiveAgent } : {}),
    };
  };

  fastify.get("/api/projects/:projectId/profile/harvest", async (request, reply) =>
    guard(reply, async () => {
      const { projectId } = params(request);
      const caller = await authorize(request, projectId, "reporter");
      return harvestView(Number(projectId), caller);
    }));

  fastify.put("/api/projects/:projectId/profile/harvest", async (request, reply) =>
    guard(reply, async () => {
      const { projectId } = params(request);
      const caller = await authorize(request, projectId, "maintainer");
      const patch = parseHarvestSettingsPatch(request.body);
      const id = Number(projectId);
      const now = deps.now?.() ?? new Date();
      const state = await store.getProfileHarvestState(id);
      await store.updateProfileHarvestState(id, {
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(patch.monthlyTokenCap !== undefined ? { monthlyTokenCap: patch.monthlyTokenCap } : {}),
        ...(patch.runInputTokenCap !== undefined ? { runInputTokenCap: patch.runInputTokenCap } : {}),
        ...(patch.modelOverride !== undefined ? { modelOverride: patch.modelOverride } : {}),
        // Turned on with no slot yet: the next window, not "due at once".
        ...(patch.enabled === true && !state.nextRunAt ? { nextRunAt: nextProfileHarvestRunAt(id, now) } : {}),
        ...(caller.user ? { updatedByUserId: caller.user.id } : {}),
      });
      await audit(caller, "profile_setting_update", id, JSON.stringify({ harvest: patch }));
      return harvestView(id, caller);
    }));

  fastify.post("/api/projects/:projectId/profile/harvest/run", async (request, reply) =>
    guard(reply, async () => {
      const { projectId } = params(request);
      const caller = await authorize(request, projectId, "maintainer");
      const body = request.body ?? {};
      if (typeof body !== "object" || Array.isArray(body)) throw new ProfileValidationError("请求体必须是对象");
      const confirm = (body as Record<string, unknown>).confirmOverCap;
      if (confirm !== undefined && typeof confirm !== "boolean") throw new ProfileValidationError("confirmOverCap 必须是布尔值");
      const id = Number(projectId);
      const now = deps.now?.() ?? new Date();
      const state = await store.getProfileHarvestState(id);
      if (!state.enabled) {
        return reply.code(409).send({ error: "项目还没有开启定时收集", code: "harvest_disabled" });
      }
      if (state.lastManualAt && now.getTime() - new Date(state.lastManualAt).getTime() < HOUR_MS) {
        const retryAt = new Date(new Date(state.lastManualAt).getTime() + HOUR_MS).toISOString();
        return reply.code(429).send({ error: "每个项目每小时只能手动收集一次", code: "harvest_rate_limited", retryAt });
      }
      const used = state.monthKey === profileHarvestMonthKey(now) ? state.monthTokens : 0;
      const overCap = state.pausedReason === "monthly_cap" || used >= state.monthlyTokenCap;
      if (overCap && confirm !== true) {
        return reply.code(409).send({ error: "本月额度已用完", code: "monthly_cap", used, cap: state.monthlyTokenCap });
      }
      const active = await activeProfileHarvestTask(store, id);
      if (active) {
        const backfill = profileHarvestTaskPayload(active.payload)?.backfill !== undefined;
        return reply.code(409).send({
          error: backfill ? "历史回填的批次正在运行" : "已有收集任务在运行",
          code: "harvest_running",
          taskId: active.id,
          ...(backfill ? { backfill: true } : {}),
        });
      }
      if (!deps.tasks || !deps.gitlab?.getProject) {
        throw new ScopeGateError(503, "部署没有配置任务队列或 GitLab 客户端", "harvest_unavailable");
      }
      const gitlab = { getProject: deps.gitlab.getProject.bind(deps.gitlab) };
      const queued = await enqueueProfileHarvest(
        { store, gitlab, tasks: deps.tasks, config },
        {
          state,
          now,
          manual: {
            ...(caller.user ? { actor: actorIdentityFromOAuth(caller.user, config.gitlabUrl) } : {}),
            ...(overCap ? { overCap: true } : {}),
          },
        },
      ).catch((error: unknown) => {
        throw new ScopeGateError(502, `暂时无法创建收集任务：${error instanceof Error ? error.message : String(error)}`, "gitlab_unavailable");
      });
      // Phase 2 2.0 E2b-2: the routed runner environment does not support it; no task, the reason goes back.
      if ("refused" in queued) throw new ScopeGateError(409, queued.refused, "runner_environment_unsupported");
      const { task, created } = queued;
      await store.updateProfileHarvestState(id, { lastManualAt: now.toISOString() });
      await audit(caller, "profile_setting_update", id, overCap ? "harvest_run over_cap" : "harvest_run", `立即收集：任务 ${task.id}`);
      return reply.code(202).send({ taskId: task.id, created });
    }));

  fastify.post("/api/projects/:projectId/profile/harvest/resume", async (request, reply) =>
    guard(reply, async () => {
      const { projectId } = params(request);
      const caller = await authorize(request, projectId, "maintainer");
      const id = Number(projectId);
      const now = deps.now?.() ?? new Date();
      const state = await store.getProfileHarvestState(id);
      await store.updateProfileHarvestState(id, {
        pausedReason: null,
        consecutiveFailures: 0,
        lastError: null,
        ...(!state.nextRunAt || new Date(state.nextRunAt).getTime() < now.getTime() ? { nextRunAt: nextProfileHarvestRunAt(id, now) } : {}),
      });
      await audit(caller, "profile_setting_update", id, "harvest_resume", state.pausedReason ? `恢复收集（原暂停原因 ${state.pausedReason}）` : undefined);
      return harvestView(id, caller);
    }));

  fastify.get("/api/projects/:projectId/profile/outcomes/stats", async (request, reply) =>
    guard(reply, async (): Promise<ProfileOutcomeStatsView> => {
      const { projectId, scope } = params(request);
      await authorize(request, projectId, "reporter");
      const id = Number(projectId);
      const now = deps.now?.() ?? new Date();
      const since = new Date(now.getTime() - PROFILE_OUTCOME_WINDOW_DAYS * DAY_MS).toISOString();
      const [outcomes, rules] = await Promise.all([store.listFindingOutcomes(id, { since }), store.listProfileRules(scope)]);
      return {
        projectId: id,
        since,
        groups: falsePositiveStats(outcomes, now.toISOString()),
        rules: rules
          .filter((rule) => rule.acceptCount + rule.rejectCount > 0 || rule.status === "active")
          .map((rule) => ({
            seq: rule.seq,
            title: rule.title,
            status: rule.status,
            acceptCount: rule.acceptCount,
            rejectCount: rule.rejectCount,
            acceptRate: rule.acceptCount + rule.rejectCount > 0 ? rule.acceptCount / (rule.acceptCount + rule.rejectCount) : null,
            ...(rule.staleSince ? { staleSince: rule.staleSince } : {}),
          })),
      };
    }));

  registerOutputFilterRoutes(fastify, {
    store,
    ...(deps.outputFilter ? { service: deps.outputFilter } : {}),
    ...(deps.reporter ? { reporter: deps.reporter } : {}),
    gitlabUrl: config.gitlabUrl,
    ...(config.publicBaseUrl !== undefined ? { publicBaseUrl: config.publicBaseUrl } : {}),
    now: () => deps.now?.() ?? new Date(),
    authorize,
    audit,
    guard,
    parseProjectId,
    userAuthEnabled: userAuth.enabled,
  });

  // §2.2.12 history backfill.
  registerProfileBackfillRoutes(fastify, {
    store,
    config,
    ...(deps.gitlab ? { gitlab: deps.gitlab } : {}),
    ...(deps.tasks ? { tasks: deps.tasks } : {}),
    now: () => deps.now?.() ?? new Date(),
    authorize,
    audit,
    guard,
    parseProjectId,
  });

  fastify.get("/api/projects/:projectId/profile/merge-requests", async (request, reply) =>
    guard(reply, async (): Promise<ProfileMergeRequestSummary[]> => {
      const { projectId } = params(request);
      await authorize(request, projectId, "reporter");
      if (!deps.gitlab?.listRecentMergeRequests) return [];
      const items = await deps.gitlab.listRecentMergeRequests(projectId, RECENT_MERGE_REQUESTS).catch(() => {
        throw new ScopeGateError(502, "暂时无法从 GitLab 读取合并请求列表", "gitlab_unavailable");
      });
      return items
        .filter((item): item is GitLabMergeRequestDetails & { iid: number } => typeof item.iid === "number")
        .map((item) => ({
          iid: item.iid,
          title: item.title ?? "",
          state: item.state ?? "",
          ...(item.updated_at ? { updatedAt: item.updated_at } : {}),
          ...(item.web_url ? { webUrl: item.web_url } : {}),
        }));
    }));

  fastify.get("/api/projects/:projectId/profile/merge-requests/:iid/paths", async (request, reply) =>
    guard(reply, async (): Promise<ProfileMergeRequestPaths> => {
      const { projectId, raw } = params(request);
      const iid = parseSeq(raw.iid, "合并请求编号");
      await authorize(request, projectId, "reporter");
      if (!deps.gitlab?.listMergeRequestDiffs) throw new ScopeGateError(503, "部署没有配置 GitLab 客户端", "gitlab_unavailable");
      const diffs = await deps.gitlab.listMergeRequestDiffs(projectId, iid, { maxPages: PATHS_MAX_PAGES }).catch(() => {
        throw new ScopeGateError(404, `读不到 !${iid} 的改动文件`, "merge_request_not_found");
      });
      // A deleted file is still a change the review sees, so its old path counts.
      const paths = [...new Set(diffs.items.map((item) => item.deleted_file ? item.old_path : item.new_path).filter(Boolean))];
      return { iid, paths, truncated: diffs.truncated };
    }));
}

/** The sample task each kind of rule is previewed in. */
const PREVIEW_TRIGGER = { review: "MR_ASSIGNED_REVIEW", fix: "SLASH_FIX", plan: "MR_FIX_PLAN" } as const;
const PREVIEW_MAX_PATHS = 2000;

function parsePreviewBody(raw: unknown): { paths: string[]; trigger: ProfileRuleTrigger; budget?: number } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new ProfileValidationError("请求体必须是对象");
  const body = raw as Record<string, unknown>;
  if (!Array.isArray(body.paths) || body.paths.some((path) => typeof path !== "string")) throw new ProfileValidationError("paths 必须是字符串数组");
  const paths = [...new Set((body.paths as string[]).map((path) => path.trim()).filter(Boolean))];
  if (paths.length > PREVIEW_MAX_PATHS) throw new ProfileValidationError(`paths 最多 ${PREVIEW_MAX_PATHS} 个`);
  if (typeof body.trigger !== "string" || !(PROFILE_RULE_TRIGGERS as readonly string[]).includes(body.trigger)) {
    throw new ProfileValidationError(`trigger 必须是 ${PROFILE_RULE_TRIGGERS.join(" / ")} 之一`);
  }
  let budget: number | undefined;
  if (body.budget !== undefined) {
    const { min, max } = PROFILE_SETTINGS_LIMITS.injectTokenBudget;
    if (typeof body.budget !== "number" || !Number.isInteger(body.budget) || body.budget < min || body.budget > max) {
      throw new ProfileValidationError(`budget 必须是 ${min}–${max} 之间的整数`);
    }
    budget = body.budget;
  }
  return { paths, trigger: body.trigger as ProfileRuleTrigger, ...(budget !== undefined ? { budget } : {}) };
}

const HARVEST_KEYS = ["enabled", "monthlyTokenCap", "runInputTokenCap", "modelOverride"];
const MODEL_MAX_LENGTH = 200;

export function parseHarvestSettingsPatch(raw: unknown): ProfileHarvestSettingsPatch {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new ProfileValidationError("请求体必须是对象");
  const body = raw as Record<string, unknown>;
  const patch: ProfileHarvestSettingsPatch = {};
  for (const [key, value] of Object.entries(body)) {
    if (!HARVEST_KEYS.includes(key)) throw new ProfileValidationError(`不支持的字段：${key}`);
    if (key === "enabled") {
      if (typeof value !== "boolean") throw new ProfileValidationError("enabled 必须是布尔值");
      patch.enabled = value;
    } else if (key === "monthlyTokenCap" || key === "runInputTokenCap") {
      const { min, max } = PROFILE_HARVEST_LIMITS[key];
      if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
        throw new ProfileValidationError(`${key === "monthlyTokenCap" ? "每月 token 上限" : "单次输入上限"}必须是 ${min}–${max} 之间的整数`);
      }
      patch[key] = value;
    } else if (key === "modelOverride") {
      if (value === null) {
        patch.modelOverride = null;
        continue;
      }
      if (typeof value !== "object" || Array.isArray(value)) throw new ProfileValidationError("modelOverride 必须是对象或 null");
      const override = value as Record<string, unknown>;
      for (const field of Object.keys(override)) {
        if (field !== "agent" && field !== "model") throw new ProfileValidationError(`modelOverride 不支持的字段：${field}`);
      }
      const agent = override.agent === undefined || override.agent === "" ? undefined : override.agent;
      if (agent !== undefined && !isAgentName(agent)) throw new ProfileValidationError("modelOverride.agent 不是支持的 agent");
      const model = typeof override.model === "string" ? override.model.trim() : override.model;
      if (model !== undefined && model !== "" && (typeof model !== "string" || model.length > MODEL_MAX_LENGTH)) {
        throw new ProfileValidationError(`modelOverride.model 必须是不超过 ${MODEL_MAX_LENGTH} 个字符的字符串`);
      }
      const next = { ...(agent ? { agent } : {}), ...(typeof model === "string" && model ? { model } : {}) };
      patch.modelOverride = Object.keys(next).length > 0 ? next : null;
    }
  }
  return patch;
}

class ProfileConflictError extends Error {
  constructor(message: string, readonly rule: unknown) {
    super(message);
  }
}

function settle(
  result: { ok: true; rule: ProfileRule } | { ok: false; reason: "not_found" } | { ok: false; reason: "conflict"; rule: ProfileRule },
  seq: number,
): ProfileRule {
  if (result.ok) return result.rule;
  if (result.reason === "not_found") throw new ScopeGateError(404, `规则 P-${seq} 不存在`, "profile_rule_not_found");
  throw new ProfileConflictError(`规则 P-${seq} 已被修改或状态已变化，请刷新后重试`, result.rule);
}

function parseSeq(raw: string | undefined, label = "规则编号"): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new ProfileValidationError(`${label}必须是正整数`);
  return value;
}

function parseVersion(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) throw new ProfileValidationError("version 必须是正整数");
  return raw;
}

async function guard<T>(reply: FastifyReply, run: () => Promise<T>): Promise<T | FastifyReply> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ScopeGateError) {
      return reply.code(error.statusCode).send({ error: error.message, code: error.code });
    }
    if (error instanceof ProfileValidationError) {
      return reply.code(400).send({ error: error.message, code: "invalid_request" });
    }
    if (error instanceof ProfileConflictError) {
      return reply.code(409).send({ error: error.message, code: "conflict", rule: error.rule });
    }
    throw error;
  }
}

/**
 * The agent the next harvest would be created with and the layer that decided
 * it, for 「收集设置」 (the same `resolveProjectTaskAgent` the enqueue runs).
 */
async function harvestEffectiveAgent(
  deps: ProjectTaskAgentDeps,
  project: { id: number; pathWithNamespace: string },
  override: unknown,
): Promise<ProfileHarvestEffectiveAgent | undefined> {
  try {
    const resolved = await resolveProjectTaskAgent(deps, { project, override });
    const layer = (source: { source: string; ref?: string }) => ({
      source: source.source as ProfileTaskAgentSource,
      ...(source.source === "group" && source.ref ? { ref: source.ref } : {}),
    });
    return {
      agent: resolved.agent,
      ...layer(resolved.source),
    };
  } catch {
    return undefined;
  }
}
