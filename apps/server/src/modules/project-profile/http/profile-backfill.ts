/**
 * Project profile history backfill API (docs/design/project-profile-design.md
 * §2.2.12). Reading is open to Reporters; every write is Maintainer-only and
 * audited as `profile_setting_update` with a `backfill_*` result.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import type { ProfileBackfillRecord, ProfileBackfillSummary, ProfileBackfillView, ProfileRole, Task } from "@ci-agent/shared";
import { PROFILE_BACKFILL_MIN_BUDGET } from "@ci-agent/shared";

import { actorIdentityFromOAuth } from "../../../actor-identity.ts";
import type { AppConfig } from "../../../config.ts";
import { profileBackfillLimits } from "../../../config.ts";
import type { AuthenticatedGitLabUser } from "../../../http/gitlab-user-auth.ts";
import {
  addProfileBackfillBudget,
  continueProfileBackfill,
  extendProfileBackfill,
  pauseProfileBackfill,
  planProfileBackfill,
  ProfileBackfillError,
  resumeProfileBackfill,
  settleLostProfileBackfillBatch,
  skipProfileBackfillMergeRequest,
  type ProfileBackfillQueueDeps,
} from "../backfill.ts";
import type { ProfileHarvestGitLab } from "../harvest-collect.ts";
import type { TaskEnqueuePort } from "../../../ports/task-enqueue.ts";
import type { AuditAction, PreferenceSettingsStore, ProjectProfileStore, TaskQueueStore } from "../../../store.ts";
import { ScopeGateError } from "../../../http/scope-gate.ts";

export type BackfillRouteStore = Pick<
  TaskQueueStore,
  | "getProjectTaskSummary"
  | "listProjectTasksByTrigger"
  | "getTask"
  | "updateTask"
> & Pick<
  ProjectProfileStore,
  | "getProfileBackfill"
  | "createProfileBackfill"
  | "updateProfileBackfill"
  | "getProfileHarvestState"
> & Pick<
  PreferenceSettingsStore,
  | "listRunPreferences"
>;

type Caller = { user?: AuthenticatedGitLabUser; role: ProfileRole; asSystemManager: boolean };

export interface BackfillRouteContext {
  store: BackfillRouteStore;
  config: Pick<AppConfig, "defaultAgent" | "profileHarvest"> & Partial<Pick<AppConfig, "gitlabUrl">>;
  gitlab?: Partial<Pick<ProfileHarvestGitLab, "listEndedMergeRequests" | "getProject">>;
  /** The module task port; absent: no task queue in this process (consolidation-plan-2026-11 phase 2 2.0 E2b-1). */
  tasks?: Pick<TaskEnqueuePort, "create" | "enqueue">;
  now: () => Date;
  authorize: (request: FastifyRequest, projectId: string, needed: ProfileRole) => Promise<Caller>;
  audit: (caller: Caller, action: AuditAction, projectId: number, result: string, detail?: string) => Promise<void>;
  guard: <T>(reply: FastifyReply, run: () => Promise<T>) => Promise<T | FastifyReply>;
  parseProjectId: (raw: string | undefined) => string;
}

export function backfillSummary(backfill: ProfileBackfillRecord): ProfileBackfillSummary {
  const { mergeRequests: _mergeRequests, ...summary } = backfill;
  return summary;
}

function bodyObject(body: unknown): Record<string, unknown> {
  if (body === undefined || body === null) return {};
  if (typeof body !== "object" || Array.isArray(body)) {
    throw new ProfileBackfillError(400, "invalid_request", "请求体必须是对象");
  }
  return body as Record<string, unknown>;
}

function positiveInteger(body: unknown, key: string, required: boolean): number | undefined {
  const value = bodyObject(body)[key];
  if (value === undefined && !required) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new ProfileBackfillError(400, "invalid_request", `${key} 必须是正整数`);
  }
  return value;
}

function optionalIsoString(body: unknown, key: string): string | undefined {
  const value = bodyObject(body)[key];
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") {
    throw new ProfileBackfillError(400, "invalid_request", `${key} 必须是时间字符串`);
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new ProfileBackfillError(400, "invalid_range", `${key} 时间格式无效`);
  }
  return parsed.toISOString();
}

function optionalBoolean(body: unknown, key: string): boolean {
  const value = bodyObject(body)[key];
  if (value === undefined) return false;
  if (typeof value !== "boolean") {
    throw new ProfileBackfillError(400, "invalid_request", `${key} 必须是布尔值`);
  }
  return value;
}

export function registerProfileBackfillRoutes(fastify: FastifyInstance, context: BackfillRouteContext): void {
  const { store, config, authorize, audit, guard, now } = context;
  const limits = () => profileBackfillLimits(config);
  const id = (request: FastifyRequest) => context.parseProjectId((request.params as { projectId?: string }).projectId);

  const run = <T>(reply: FastifyReply, body: () => Promise<T>) =>
    guard(reply, async () => {
      try {
        return await body();
      } catch (error) {
        if (error instanceof ProfileBackfillError) throw new ScopeGateError(error.status, error.message, error.code);
        throw error;
      }
    });

  const view = async (projectId: number, caller: Caller): Promise<ProfileBackfillView> => {
    // A batch cancelled from the task list (or otherwise lost) shows as 「已中断」 on the next read.
    const [summary, backfill] = await Promise.all([store.getProjectTaskSummary(projectId), settleLostProfileBackfillBatch(store, projectId, now())]);
    const { defaultBudget, maxBudget } = limits();
    return {
      projectId,
      role: caller.role,
      ...(summary.firstTaskAt ? { firstTaskAt: summary.firstTaskAt } : {}),
      ...(backfill ? { backfill: backfillSummary(backfill) } : {}),
      defaultBudget,
      maxBudget,
    };
  };

  const planDeps = () => {
    const gitlab = context.gitlab;
    if (!gitlab?.listEndedMergeRequests) throw new ScopeGateError(503, "部署没有配置 GitLab 客户端", "backfill_unavailable");
    return { store, gitlab: { listEndedMergeRequests: gitlab.listEndedMergeRequests.bind(gitlab) }, config };
  };

  const queueDeps = (): ProfileBackfillQueueDeps => {
    const gitlab = context.gitlab;
    if (!context.tasks || !gitlab?.getProject) throw new ScopeGateError(503, "部署没有配置任务队列或 GitLab 客户端", "backfill_unavailable");
    return { store, gitlab: { getProject: gitlab.getProject.bind(gitlab) }, tasks: context.tasks, config };
  };

  const actorOfCaller = (caller: Caller): Task["triggerActor"] => {
    if (!caller.user) return undefined;
    if (config.gitlabUrl) return actorIdentityFromOAuth(caller.user, config.gitlabUrl);
    return {
      gitlabUserId: caller.user.id,
      username: caller.user.username,
      ...(caller.user.name ? { name: caller.user.name } : {}),
    };
  };

  /**
   * Queue the next batch of a running backfill if it is due now. A failure to create or publish
   * it leaves the backfill 「已中断」 with the reason (continueProfileBackfill); nothing to rethrow.
   */
  const kick = async (projectId: number, actor?: Task["triggerActor"]) => {
    if (!context.tasks || !context.gitlab?.getProject) return;
    await continueProfileBackfill(queueDeps(), projectId, now(), actor ? { actor } : undefined).catch(() => undefined);
  };

  fastify.get("/api/projects/:projectId/profile/backfill", async (request, reply) =>
    run(reply, async () => {
      const projectId = id(request);
      const caller = await authorize(request, projectId, "reporter");
      // A run a Maintainer started that is due but has no batch (it waited on a daily harvest that was
      // then cancelled, say) queues its next batch here. Never a stopped backfill: those stay stopped.
      const current = await store.getProfileBackfill(Number(projectId));
      if (current?.status === "running" && !current.currentTaskId && (!current.nextBatchAt || new Date(current.nextBatchAt).getTime() <= now().getTime())) {
        await kick(Number(projectId));
      }
      return view(Number(projectId), caller);
    }));

  fastify.post("/api/projects/:projectId/profile/backfill/estimate", async (request, reply) =>
    run(reply, async () => {
      const projectId = id(request);
      await authorize(request, projectId, "maintainer");
      const numericId = Number(projectId);
      const extend = optionalBoolean(request.body, "extend");
      const rangeFrom = optionalIsoString(request.body, "rangeFrom");
      if (!extend && await store.getProfileBackfill(numericId)) {
        throw new ProfileBackfillError(409, "backfill_exists", "这个项目已经回填过，完成后可在回填卡片上扩展更早历史");
      }
      const { estimate } = await planProfileBackfill(
        planDeps(),
        numericId,
        now(),
        { fresh: true, ...(rangeFrom ? { rangeFrom } : {}), ...(extend ? { extend: true } : {}) },
      ).catch((error: unknown) => {
        if (error instanceof ProfileBackfillError) throw error;
        throw new ScopeGateError(502, `暂时无法从 GitLab 列出 MR：${error instanceof Error ? error.message : String(error)}`, "gitlab_unavailable");
      });
      return estimate;
    }));

  fastify.post("/api/projects/:projectId/profile/backfill", async (request, reply) =>
    run(reply, async () => {
      const projectId = id(request);
      const caller = await authorize(request, projectId, "maintainer");
      const numericId = Number(projectId);
      const { defaultBudget, maxBudget } = limits();
      const tokenBudget = positiveInteger(request.body ?? {}, "tokenBudget", false) ?? defaultBudget;
      const rangeFrom = optionalIsoString(request.body, "rangeFrom");
      if (tokenBudget < PROFILE_BACKFILL_MIN_BUDGET || tokenBudget > maxBudget) {
        throw new ProfileBackfillError(400, "invalid_budget", `回填预算需在 ${PROFILE_BACKFILL_MIN_BUDGET} 到 ${maxBudget} token 之间`);
      }
      if (await store.getProfileBackfill(numericId)) {
        throw new ProfileBackfillError(409, "backfill_exists", "这个项目已经回填过，完成后可在回填卡片上扩展更早历史");
      }
      const at = now();
      const { snapshot } = await planProfileBackfill(
        planDeps(),
        numericId,
        at,
        ...(rangeFrom ? [{ rangeFrom }] : []),
      ).catch((error: unknown) => {
        if (error instanceof ProfileBackfillError) throw error;
        throw new ScopeGateError(502, `暂时无法从 GitLab 列出 MR：${error instanceof Error ? error.message : String(error)}`, "gitlab_unavailable");
      });
      const { created } = await store.createProfileBackfill({
        projectId: numericId,
        rangeFrom: snapshot.rangeFrom,
        rangeTo: snapshot.rangeTo,
        mergeRequests: snapshot.mergeRequests,
        tokenBudget,
        ...(caller.user ? { startedByUserId: caller.user.id, startedByUsername: caller.user.username } : {}),
      });
      if (!created) throw new ProfileBackfillError(409, "backfill_exists", "这个项目已经回填过，完成后可在回填卡片上扩展更早历史");
      await audit(
        caller,
        "profile_setting_update",
        numericId,
        "backfill_start",
        `回填 ${snapshot.rangeFrom.slice(0, 10)} ~ ${snapshot.rangeTo.slice(0, 10)}：${snapshot.mergeRequests.length} 个 MR，预算 ${tokenBudget} token`,
      );
      await kick(numericId, actorOfCaller(caller));
      return reply.code(201).send(await view(numericId, caller));
    }));

  fastify.post("/api/projects/:projectId/profile/backfill/extend", async (request, reply) =>
    run(reply, async () => {
      const projectId = id(request);
      const caller = await authorize(request, projectId, "maintainer");
      const numericId = Number(projectId);
      const { maxBudget } = limits();
      const rangeFrom = optionalIsoString(request.body, "rangeFrom");
      const existing = await store.getProfileBackfill(numericId);
      if (!existing) throw new ProfileBackfillError(404, "backfill_missing", "这个项目还没有开始回填");
      if (existing.status !== "completed") throw new ProfileBackfillError(409, "backfill_not_completed", "请先完成当前回填，再扩展更早历史");
      const at = now();
      const { snapshot, estimate } = await planProfileBackfill(
        planDeps(),
        numericId,
        at,
        { extend: true, ...(rangeFrom ? { rangeFrom } : {}) },
      ).catch((error: unknown) => {
        if (error instanceof ProfileBackfillError) throw error;
        throw new ScopeGateError(502, `暂时无法从 GitLab 列出 MR：${error instanceof Error ? error.message : String(error)}`, "gitlab_unavailable");
      });
      const defaultTotal = Math.min(maxBudget, Math.max(existing.tokenBudget, existing.tokensUsed + estimate.suggestedBudget));
      const tokenBudget = positiveInteger(request.body ?? {}, "tokenBudget", false) ?? defaultTotal;
      const actor = actorOfCaller(caller);
      const updated = await extendProfileBackfill(store, {
        projectId: numericId,
        actor,
        snapshot,
        tokenBudget,
        maxBudget,
        now: at,
      });
      await audit(
        caller,
        "profile_setting_update",
        numericId,
        "backfill_extend",
        `扩展回填 ${snapshot.rangeFrom.slice(0, 10)} ~ ${snapshot.rangeTo.slice(0, 10)}：新增 ${snapshot.mergeRequests.length} 个 MR，累计预算 ${updated.tokenBudget} token`,
      );
      await kick(numericId, actor);
      return view(numericId, caller);
    }));

  fastify.post("/api/projects/:projectId/profile/backfill/pause", async (request, reply) =>
    run(reply, async () => {
      const projectId = id(request);
      const caller = await authorize(request, projectId, "maintainer");
      await pauseProfileBackfill(store, Number(projectId), caller.user?.username, now());
      await audit(caller, "profile_setting_update", Number(projectId), "backfill_pause");
      return view(Number(projectId), caller);
    }));

  fastify.post("/api/projects/:projectId/profile/backfill/resume", async (request, reply) =>
    run(reply, async () => {
      const projectId = id(request);
      const caller = await authorize(request, projectId, "maintainer");
      const before = await store.getProfileBackfill(Number(projectId));
      await resumeProfileBackfill(store, Number(projectId), now());
      await audit(caller, "profile_setting_update", Number(projectId), "backfill_resume", before?.pausedReason ? `原暂停原因 ${before.pausedReason}` : undefined);
      await kick(Number(projectId), actorOfCaller(caller));
      return view(Number(projectId), caller);
    }));

  fastify.post("/api/projects/:projectId/profile/backfill/budget", async (request, reply) =>
    run(reply, async () => {
      const projectId = id(request);
      const caller = await authorize(request, projectId, "maintainer");
      const add = positiveInteger(request.body ?? {}, "add", true)!;
      const after = await addProfileBackfillBudget(store, Number(projectId), add, limits().maxBudget, now());
      await audit(caller, "profile_setting_update", Number(projectId), "backfill_budget", `追加 ${add} token，预算 ${after.tokenBudget}`);
      await kick(Number(projectId), actorOfCaller(caller));
      return view(Number(projectId), caller);
    }));

  fastify.post("/api/projects/:projectId/profile/backfill/skip", async (request, reply) =>
    run(reply, async () => {
      const projectId = id(request);
      const caller = await authorize(request, projectId, "maintainer");
      const iid = positiveInteger(request.body ?? {}, "iid", true)!;
      await skipProfileBackfillMergeRequest(store, Number(projectId), iid, now());
      await audit(caller, "profile_setting_update", Number(projectId), "backfill_skip", `跳过 !${iid}`);
      await kick(Number(projectId), actorOfCaller(caller));
      return view(Number(projectId), caller);
    }));
}
