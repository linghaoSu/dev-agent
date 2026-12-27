// Console task actions: re-run a review, re-run a task, cancel a task.
// Moved out of createServerApp (app.ts) (consolidation-plan-2026-11 §5 1.1).
import type { FastifyInstance } from "fastify";
import type { Task, TriggerType } from "@ci-agent/shared";
import type { ServerAppDependencies } from "../app.ts";
import { actorIdentityFromOAuth } from "../actor-identity.ts";
import { revokeConsoleTaskTokens, type CredentialDelivery } from "../credential-delivery.ts";
import { cancelMergeRequestReviewTask, cancelTaskIfActive, messageFromError, type CancelTaskOptions } from "./task-enqueue.ts";
import { hasWriteScope, oauthUserFromRequest, type GitLabUserAuth } from "./gitlab-user-auth.ts";
import { ReviewRerunOptions, TaskRerunOptions, isFixOnlyMergeRequestTask, parseReviewRerunRequestBody, parseTaskRerunRequestBody, rerunReviewTask, rerunTask } from "./task-rerun.ts";
import { isUsernameInList } from "./credentials.ts";
import { DEVELOPER_ACCESS, type RouteAccess } from "./route-access.ts";

export interface TaskActionRouteDeps {
  nativeReviewScope?: ServerAppDependencies["nativeReviewScope"];
  config: ServerAppDependencies["config"];
  store: ServerAppDependencies["store"];
  queue: ServerAppDependencies["queue"];
  runner: ServerAppDependencies["runner"];
  gitlabClient: ServerAppDependencies["gitlabClient"];
  statusReporter: ServerAppDependencies["statusReporter"];
  sessions: NonNullable<ServerAppDependencies["sessions"]>;
  launchGate: NonNullable<ServerAppDependencies["launchGate"]>;
  userAuth: Pick<GitLabUserAuth, "enabled">;
  taskForUser: RouteAccess["taskForUser"];
  credentialDelivery: Pick<CredentialDelivery, "revoke">;
  /**
   * Capability-module task reads and cancels, passed in so this kernel file
   * does not import the modules (review view: cancel just a view task and
   * settle its row; project profile: a dependency sweep only a system manager cancels).
   */
  /** 模块任务（如审查视图）只取消它自己；没有模块取消钩子时返回 undefined（1.3 H6，app.ts 的 cancelModuleTaskOnly）。 */
  cancelModuleTaskOnly(task: Task, cancel: (errorMessage: string) => Promise<boolean>): Promise<boolean> | undefined;
  /** 模块触发类型能否在控制台重跑（控制台钩子的 rerunnable）；没有钩子时 undefined，由内核排除表判断（1.3 H6b-2）。 */
  moduleRerunnable(trigger: TriggerType): boolean | undefined;
  /** 模块声明只有系统管理员能取消、且不要求项目成员的任务（控制台钩子的 cancelRequiresSystemManager，P2-6）。 */
  moduleCancelRequiresSystemManager(task: Task): boolean;
}

export function registerTaskActionRoutes(fastify: FastifyInstance, {
  nativeReviewScope, config, store, queue, runner, gitlabClient, statusReporter, sessions, launchGate, userAuth, taskForUser,
  credentialDelivery, cancelModuleTaskOnly, moduleRerunnable, moduleCancelRequiresSystemManager,
}: TaskActionRouteDeps): void {
  fastify.post("/api/tasks/:taskId/review", async (request, reply) => {
    const sourceTaskId = (request.params as { taskId: string }).taskId;
    const sourceTask = await taskForUser(request, reply, sourceTaskId, DEVELOPER_ACCESS);
    if (!sourceTask) return reply;

    let options: ReviewRerunOptions;
    try {
      options = parseReviewRerunRequestBody(request.body);
    } catch (error) {
      return reply.code(400).send({ error: messageFromError(error) });
    }
    const result = await rerunReviewTask({
      nativeReviewScope, gitlabClient,
      sourceTask,
      options,
      config,
      store,
      queue,
      statusReporter,
      launchGate,
      actor: oauthUserFromRequest(request)
        ? actorIdentityFromOAuth(oauthUserFromRequest(request)!, config.gitlabUrl)
        : undefined,
    });
    const user = oauthUserFromRequest(request);
    await store.createAuditEvent({
      actor: user ? actorIdentityFromOAuth(user, config.gitlabUrl) : undefined,
      action: "rerun",
      source: "console",
      result: String(result.statusCode),
      taskId: sourceTaskId,
      projectId: sourceTask.project.id,
      mergeRequestIid: sourceTask.mergeRequest?.iid,
      issueIid: sourceTask.issue?.iid,
    }).catch(() => undefined);
    return reply.code(result.statusCode).send(result.body);
  });

  fastify.post("/api/tasks/:taskId/rerun", async (request, reply) => {
    const sourceTaskId = (request.params as { taskId: string }).taskId;
    const sourceTask = await taskForUser(request, reply, sourceTaskId, DEVELOPER_ACCESS);
    if (!sourceTask) return reply;
    let options: TaskRerunOptions;
    try {
      options = parseTaskRerunRequestBody(request.body);
    } catch (error) {
      return reply.code(400).send({ error: messageFromError(error) });
    }
    const result = await rerunTask({
      nativeReviewScope,
      sourceTask,
      moduleRerunnable,
      options,
      config,
      store,
      queue,
      gitlabClient,
      statusReporter,
      launchGate,
      actor: oauthUserFromRequest(request)
        ? actorIdentityFromOAuth(oauthUserFromRequest(request)!, config.gitlabUrl)
        : undefined,
    });
    const user = oauthUserFromRequest(request);
    await store.createAuditEvent({
      actor: user ? actorIdentityFromOAuth(user, config.gitlabUrl) : undefined,
      action: "rerun",
      source: "console",
      result: String(result.statusCode),
      taskId: sourceTaskId,
      projectId: sourceTask.project.id,
      mergeRequestIid: sourceTask.mergeRequest?.iid,
      issueIid: sourceTask.issue?.iid,
    }).catch(() => undefined);
    return reply.code(result.statusCode).send(result.body);
  });

  fastify.post("/api/tasks/:taskId/cancel", async (request, reply) => {
    const taskId = (request.params as { taskId: string }).taskId;
    // project-profile §2.5.2: the daily sweep spans every scanned group and is only filed under some
    // project: a system manager cancels it without being a member there, nobody else can.
    const stored = await store.getTask(taskId);
    let task: Task | undefined;
    if (stored && moduleCancelRequiresSystemManager(stored) && userAuth.enabled) {
      const user = oauthUserFromRequest(request);
      if (!user || !hasWriteScope(user) || !isUsernameInList(user.username, config.agentAuthManagerUsers)) {
        return reply.code(403).send({ error: "依赖巡扫只能由系统管理员取消" });
      }
      task = stored;
    } else {
      task = await taskForUser(request, reply, taskId, DEVELOPER_ACCESS);
    }
    if (!task) return reply;
    const user = oauthUserFromRequest(request);
    const context = { actor: user ? actorIdentityFromOAuth(user, config.gitlabUrl) : undefined,
      projectId: task.project.id, mergeRequestIid: task.mergeRequest?.iid, issueIid: task.issue?.iid };
    const options: CancelTaskOptions = {
      revokeProxyTaskTokens: id => revokeConsoleTaskTokens(credentialDelivery, store, { taskId: id }, context),
    };
    const cancelOne = (message?: string) => cancelTaskIfActive(taskId, store, message, queue, statusReporter, runner, options);
    const lifecycleClosed = false;
    // The module hook uses the same request-scoped revocation as other user cancellations.
    const cancelled = await (cancelModuleTaskOnly(task, cancelOne) ??
      (task.mergeRequest && !isFixOnlyMergeRequestTask(task)
        ? cancelMergeRequestReviewTask(task, store, queue, statusReporter, runner, options)
        : cancelOne()));
    if (!task.mergeRequest && task.containerId && cancelled) {
      await runner.stopPersistentContainer(task.containerId);
    }
    if (cancelled) {
      await sessions.close(taskId);
    }
    if (!cancelled) {
      await store.createAuditEvent({
        ...context,
        action: "cancel",
        source: "console",
        result: "ignored",
        taskId,
      }).catch(() => undefined);
      await store.addLog(taskId, "system", `Cancel ignored because task is already ${task.status}`);
      return { ok: true, cancelled: false, lifecycleClosed };
    }
    await store.addLog(taskId, "system", "Task cancelled by user");
    await store.createAuditEvent({
      ...context,
      action: "cancel",
      source: "console",
      result: "cancelled",
      taskId,
    }).catch(() => undefined);
    return { ok: true, cancelled: true, lifecycleClosed };
  });
}
