// Merge request plan: /plan commands and /fix, /batch planning on an MR, target
// resolution, plan command notes and the approved plan's implementation task,
// moved verbatim out of the former http/helpers.ts (consolidation-plan-2026-11
// §5 1.1).
import { type RunnerContextReuse, commandInheritsContext, mergeRunnerContextReusePayload, runnerContextReuseDisabled, runnerContextReuseEnabled } from "../context-reuse.ts";
import { gitLabWebhookNoteId, mergeRequestFromPayload, projectFromPayload, type GitLabMergeRequestDetails } from "@ci-agent/gitlab";
import type { ServerAppDependencies } from "../app.ts";
import type { AppConfig } from "../config.ts";
import { agyPatchRole } from "../coding-agent-addons.ts";
import { isAgyPatchTask } from "../agy-mr-patch.ts";
import { gitLabCommandNote, isEffectiveNoPlanTask, matchesPendingPlanVersion, type CreateTaskInput, type CreateTaskResult, type MergeRequestLifecycle,
  type MergeRequestPlanArtifact, type TaskStore, type IssuePlanActionSource, type PendingPlanVersion, type PlanRevisionTaskInput } from "../store.ts";
import type { ActorIdentity, GitLabWebhookPayload, ProjectRef, SlashCommand, Task } from "@ci-agent/shared";
import { actorIdentityFromGitLabUser, resolveGitLabActor } from "../actor-identity.ts";
import { buildProviderRequest, preflightLaunch, type PreflightResult, type TaskLaunchGate, deniedCommandNote, deniedLaunchBody } from "../task-launch-request.ts";
import { explicitFromCommand, noteIdFromPayload, enqueueWithQueuedStatusNote, messageFromError, type TaskCreationDeps } from "./task-enqueue.ts";
import { markPlanActionNote, isPlanAnnotationPending, buildPlanArchiveUrl } from "./plan-archive.ts";
import { resolveMergeRequestHeadSha, mergeRequestWithDetails } from "./merge-request-review.ts";
import { attachReservedPlanStatusNote, canResumeApproval, replayedPlanApproval, takePlanStatusNote, taskPlanContext } from "./plan-chain.ts";
import { agentFromCommand } from "./slash-commands.ts";
import { buildMergeRequestRunnerContextReuse, contextAfterClearMarker } from "./task-rerun.ts";
import { planReviewUrl } from "../plan-artifacts.ts";

export async function writeMergeRequestPlanCommandNote(
  gitlabClient: ServerAppDependencies["gitlabClient"],
  projectId: number | string,
  mergeRequestIid: number,
  body: string,
): Promise<void> {
  if (!gitlabClient?.createMergeRequestNote) {
    return;
  }
  await gitlabClient.createMergeRequestNote({ projectId, mergeRequestIid, body: markPlanActionNote(body) });
}

export type MergeRequestPlanTargetResult =
  | {
      ok: true;
      project: ProjectRef;
      mergeRequest: NonNullable<CreateTaskInput["mergeRequest"]>;
      details?: GitLabMergeRequestDetails;
      headSha: string;
      generation: number;
      lifecycle?: MergeRequestLifecycle;
    }
  | { ok: false; reason: string };

export async function resolveMergeRequestPlanTarget(
  payload: GitLabWebhookPayload,
  store: TaskStore,
  gitlabClient: ServerAppDependencies["gitlabClient"],
): Promise<MergeRequestPlanTargetResult> {
  const project = projectFromPayload(payload);
  const payloadMergeRequest = mergeRequestFromPayload(payload);
  const payloadState = payload.merge_request?.state ?? payload.object_attributes?.["state"];
  if (typeof payloadState === "string" && payloadState !== "open" && payloadState !== "opened") {
    return { ok: false, reason: "merge_request_not_open" };
  }
  const details = gitlabClient
    ? await gitlabClient.getMergeRequest(project.id, payloadMergeRequest.iid).catch(() => undefined)
    : undefined;
  if (details?.state && details.state !== "open" && details.state !== "opened") {
    return { ok: false, reason: "merge_request_not_open" };
  }
  const headSha = await resolveMergeRequestHeadSha(
    payload,
    project.id,
    payloadMergeRequest.iid,
    gitlabClient,
    details,
  ).catch(() => undefined);
  if (!headSha) {
    return { ok: false, reason: "missing_head_sha" };
  }
  const lifecycle = await store.getMergeRequestLifecycle(project.id, payloadMergeRequest.iid);
  if (lifecycle?.status === "CLOSED") {
    return { ok: false, reason: "merge_request_lifecycle_closed" };
  }
  return {
    ok: true,
    project,
    mergeRequest: details ? mergeRequestWithDetails(payloadMergeRequest, details) : payloadMergeRequest,
    details,
    headSha,
    generation: lifecycle?.status === "OPEN" ? lifecycle.generation : 1,
    lifecycle,
  };
}

export async function createMergeRequestPlanImplementationTask(input: {
  artifact: MergeRequestPlanArtifact;
  command: Extract<SlashCommand, { kind: "plan" }>;
  payload: GitLabWebhookPayload;
  config: AppConfig;
  store: TaskStore;
  project: ProjectRef;
  mergeRequest: NonNullable<CreateTaskInput["mergeRequest"]>;
  details?: GitLabMergeRequestDetails;
  lifecycle?: MergeRequestLifecycle;
  approvalNoteId: string;
  rerunReason: string;
  contextReuse?: RunnerContextReuse;
  approvalActor?: ActorIdentity;
  previousImplementationTask?: Task;
  deferStatusNoteTakeover?: boolean;
  enqueueReportRetry?: (taskId: string, delayMs: number) => Promise<void>;
  launchGate: TaskLaunchGate | undefined;
}): Promise<
  | { denied: Extract<PreflightResult, { admit: false }> }
  | (CreateTaskResult & { denied?: undefined; restoreStatusNoteTakeover: () => Promise<void> })
> {
  // The approved plan was written by a specific agent (`/fix --agent ...`);
  // implementing it with a different one would silently switch runners
  // mid-flow, so inherit from the plan task and fall back to the default only
  // when that task is gone.
  const plan = await input.store.getTask(input.artifact.taskId);
  const agent = plan?.agent ?? input.config.defaultAgent;
  const agyPatch = agyPatchRole(input.config, agent, "MR_FIX_PLAN_APPROVED_IMPLEMENTATION", input.project);
  if (Boolean(agyPatch) !== Boolean(plan && isAgyPatchTask(plan, "plan"))) {
    return { denied: { admit: false, runnerUnsupported: true, noteText: "AGY 候选授权与原计划不一致，请核对项目设置后重新生成计划。" } };
  }
  const explicit = explicitFromCommand(input.command);
  const triggerActor = actorIdentityFromGitLabUser(input.payload.user, input.config.gitlabUrl);
  const approvalActor = input.approvalActor ?? triggerActor;
  // Before takePlanStatusNote: a denial after the takeover would strand the
  // plan's status note on a task that never runs.
  const preflight = await preflightLaunch(input.launchGate, {
    project: input.project,
    mergeRequest: input.mergeRequest,
    agent,
    trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION",
    explicit,
    // Chain continuity (D9): the chain agent inherited above is a resolution,
    // not an intent — implementing the plan on the approver's preferred agent
    // would silently switch runners mid-flow. Preferences act at the chain's
    // START (the /fix plan-creation sites obey); the implementation locks to
    // the agent that wrote the plan.
    lockAgent: true,
    mrApproval: { actor: approvalActor, current: input.details },
    ...(input.approvalActor ? { triggerActor: input.approvalActor } : {}),
    headSha: input.artifact.headSha,
  });
  if (!preflight.admit) {
    return { denied: preflight };
  }
  // Locked above, so the snapshot always echoes the chain agent; the read
  // keeps this site uniform with the other creation sites.
  const launchAgent = preflight.payload.providerPreResolved?.agent ?? agent;
  const statusNoteTakeover = await takePlanStatusNote(input.store, input.deferStatusNoteTakeover ? undefined : input.artifact, {
    previousImplementationTask: input.previousImplementationTask,
    enqueueReportRetry: input.enqueueReportRetry,
  });
  const reservation = await input.store.tryCreateTask({
    trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION",
    project: input.project,
    mergeRequest: input.mergeRequest,
    agent: launchAgent,
    command: input.command,
    payload: {
      webhook: input.payload,
      approvedPlan: {
        ...(input.previousImplementationTask && { retryOfTaskId: input.previousImplementationTask.id }),
        artifactId: input.artifact.id,
        planHash: input.artifact.planHash,
        plannotatorUrl: input.artifact.plannotatorUrl,
        publicSourceUrl: input.artifact.publicSourceUrl,
        approvalNoteId: input.approvalNoteId,
        headSha: input.artifact.headSha,
        generation: input.artifact.generation,
        previousTaskId: input.contextReuse?.previous?.taskId,
        previousContextSource: input.contextReuse?.previous?.source,
        inheritContext: input.contextReuse?.inheritContext,
      },
      ...(agyPatch ? { agyMrPatch: agyPatch } : input.contextReuse ? { runnerContextReuse: input.contextReuse } : {}),
      ...buildProviderRequest(explicit),
      ...preflight.payload,
    },
    triggerActor,
    approvalActor,
    headSha: input.artifact.headSha,
    generation: input.artifact.generation,
    containerId: !agyPatch && input.lifecycle?.status === "OPEN" ? input.lifecycle.containerId : undefined,
    workspacePath: !agyPatch && input.lifecycle?.status === "OPEN" ? input.lifecycle.workspacePath : undefined,
    dedupeSuffix: `mr-plan-approved:${input.artifact.id}`,
    rerunReason: input.rerunReason,
    statusNoteId: statusNoteTakeover.statusNoteId,
  });
  return { ...reservation, restoreStatusNoteTakeover: statusNoteTakeover.restore };
}

export async function failNoPlanTask(taskId: string, errorMessage: string, store: TaskStore): Promise<void> {
  await store.updateTaskIfStatus(taskId, "PENDING", {
    status: "FAILED",
    completedAt: new Date().toISOString(),
    errorMessage,
  });
  await store.addLog(taskId, "system", errorMessage).catch(() => undefined);
}

export function isRetryableMergeRequestPlanImplementationTask(task: Task | undefined): task is Task {
  return task?.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" &&
    !Object.hasOwn(task.payload ?? {}, "mrPublication") && !Object.hasOwn(task.payload ?? {}, "substrateApprovedMrPublication") &&
    (task.status === "FAILED" ||
      task.status === "FAILED_POLICY" ||
      task.status === "BLOCKED_AUTH" ||
      task.status === "BLOCKED_CREDENTIAL_SCOPE" ||
      task.status === "CANCELLED");
}

export async function handleMergeRequestPlanCommand(input: TaskCreationDeps & {
  command: Extract<SlashCommand, { kind: "plan" }>;
  payload: GitLabWebhookPayload;
  gitlabClient: ServerAppDependencies["gitlabClient"];
  source?: IssuePlanActionSource;
  expectedArtifactId?: string;
  expectedPendingPlan?: PendingPlanVersion & { actorUid: string };
}): Promise<Record<string, unknown>> {
  const target = await resolveMergeRequestPlanTarget(input.payload, input.store, input.gitlabClient);
  if (!target.ok) {
    return { status: "ignored", reason: target.reason };
  }
  const { project, mergeRequest, headSha, generation, lifecycle } = target;
  const noteId = noteIdFromPayload(input.payload);
  const source = input.source ?? "gitlab";
  const actorUsername = input.payload.user?.username;
  const actor = await resolveGitLabActor(input.payload.user, input.config.gitlabUrl, input.gitlabClient);
  const recordAction = async (
    result: Record<string, unknown>,
    artifact: MergeRequestPlanArtifact | undefined,
  ): Promise<Record<string, unknown>> => {
    await input.store.createMergeRequestPlanAction({
      artifactId: artifact?.id,
      projectId: project.id,
      mergeRequestIid: mergeRequest.iid,
      action: input.command.action,
      source,
      actorUsername,
      actorGitLabUserId: input.payload.user?.id,
      actorAvatarUrl: input.payload.user?.avatar_url,
      actorProfileUrl: input.payload.user?.web_url,
      feedback: input.command.feedback,
      gitlabNoteId: noteId === "unknown" ? undefined : noteId,
      resultStatus: typeof result["status"] === "string" ? result["status"] : "unknown",
      resultTaskId: typeof result["taskId"] === "string" ? result["taskId"] : undefined,
    });
    if (input.command.action === "approve" || input.command.action === "revise") {
      await input.store.createAuditEvent({
        actor,
        action: input.command.action === "approve" ? "fix_approve" : "plan_revise",
        source: source === "archive" ? "plannotator" : "gitlab",
        result: typeof result["status"] === "string" ? result["status"] : "unknown",
        taskId: typeof result["taskId"] === "string" ? result["taskId"] : artifact?.taskId,
        projectId: project.id,
        mergeRequestIid: mergeRequest.iid,
        artifactId: artifact?.id,
      }).catch(() => undefined);
    }
    return result;
  };
  const writeCommandNote = async (body: string): Promise<void> => {
    if (source === "gitlab") {
      await writeMergeRequestPlanCommandNote(input.gitlabClient, project.id, mergeRequest.iid, body);
    }
  };

  if (input.command.action === "status") {
    const latest = await input.store.getLatestMergeRequestPlanArtifact(project.id, mergeRequest.iid, headSha, generation);
    const directTask = await input.store.getLatestMergeRequestNoPlanTask(project.id, mergeRequest.iid, headSha, generation);
    const newerDirectTask = directTask && (!latest || directTask.createdAt > latest.createdAt) ? directTask : undefined;
    const currentDirectTask = newerDirectTask && isEffectiveNoPlanTask(newerDirectTask) ? newerDirectTask : undefined;
    const failedDirectTask = newerDirectTask && !currentDirectTask ? newerDirectTask : undefined;
    const fallback = latest ?? await input.store.getLatestMergeRequestPlanArtifact(project.id, mergeRequest.iid);
    await writeCommandNote(currentDirectTask
      ? [
          "### CI Agent MR 修复计划状态",
          "",
          "当前 head 已通过 no-plan 直接实施，无待审批计划。",
          `- 实现任务: \`${currentDirectTask.id}\``,
          `- 任务状态: \`${currentDirectTask.status}\``,
          `- Head SHA: \`${currentDirectTask.headSha}\``,
          `- Generation: \`${currentDirectTask.generation ?? 1}\``,
        ].join("\n")
      : latest
      ? [
          "### CI Agent MR 修复计划状态",
          "",
          `- 计划哈希: \`${latest.planHash}\``,
          `- 审批状态: \`${latest.approvalStatus}\``,
          `- Head SHA: \`${latest.headSha}\``,
          `- Generation: \`${latest.generation}\``,
          isPlanAnnotationPending(latest) ? "- 批注链接: 生成中" : `- 批注链接: ${planReviewUrl(latest, input.config.publicBaseUrl)}`,
          `- 归档链接: ${buildPlanArchiveUrl(input.config.publicBaseUrl, latest.id)}`,
          latest.implementationTaskId ? `- 实现任务: \`${latest.implementationTaskId}\`` : undefined,
          failedDirectTask ? `- 最近 no-plan 实施失败: \`${failedDirectTask.id}\`（\`${failedDirectTask.status}\`）` : undefined,
        ].filter(Boolean).join("\n")
      : failedDirectTask
        ? [
          "### CI Agent MR 修复计划状态",
          "",
          "最近一次 no-plan 直接实施未成功，当前 head 没有可审批的修复计划。",
          `- 实现任务: \`${failedDirectTask.id}\``,
          `- 任务状态: \`${failedDirectTask.status}\``,
        ].join("\n")
      : fallback
        ? [
          "### CI Agent MR 修复计划状态",
          "",
          "当前 MR head 没有可审批的修复计划。",
          `最近计划绑定 Head SHA: \`${fallback.headSha}\`，当前 Head SHA: \`${headSha}\`。`,
          "请重新触发 `/fix`、`/batch` 或 `/plan revise ...` 生成当前 head 的修复计划。",
        ].join("\n")
        : "### CI Agent MR 修复计划状态\n\n还没有可审批的 MR 修复计划。");
    return recordAction({ status: "reported", taskId: currentDirectTask?.id }, latest ?? fallback);
  }

  const latest = await input.store.getLatestMergeRequestPlanArtifact(project.id, mergeRequest.iid, headSha, generation);
  const directTask = await input.store.getLatestMergeRequestNoPlanTask(project.id, mergeRequest.iid, headSha, generation);
  if (directTask && isEffectiveNoPlanTask(directTask) && (!latest || directTask.createdAt > latest.createdAt)) {
    await writeCommandNote(
      `### CI Agent MR 修复计划审批被拒绝\n\n当前 head 已通过 no-plan 直接实施，无待审批计划。实现任务：\`${directTask.id}\`。`,
    );
    return recordAction({ status: "ignored", taskId: directTask.id, reason: "no_plan_implementation" }, undefined);
  }
  const expected = input.expectedPendingPlan;
  if (expected && !matchesPendingPlanVersion(latest, expected)) return { status: "ignored", reason: "stale_plan" };
  if (input.expectedArtifactId && latest?.id !== input.expectedArtifactId) {
    const selected = await input.store.getMergeRequestPlanArtifact(input.expectedArtifactId);
    await writeCommandNote(
      "### CI Agent MR 修复计划操作被拒绝\n\n选中的计划已不是当前 MR head 的最新待审批计划。运行 `/plan status` 查看最新计划。",
    );
    return recordAction({ status: "ignored", reason: "stale_plan" }, selected ?? latest);
  }

  if (input.command.action === "revise") {
    if (input.command.agent) {
      await writeCommandNote("只有 Issue 计划支持指定 Agent。请使用 `/plan revise <修改意见>` 修订 MR 计划。");
      return recordAction({ status: "ignored", reason: "mr_plan_agent_unsupported" }, latest);
    }
    const activePlanTask = (await input.store.listActiveMergeRequestPlanTasks(project.id, mergeRequest.iid, headSha, generation))
      .find((task) => task.id !== latest?.taskId);
    if (activePlanTask) {
      if (expected) return { status: "deferred", reason: "active_plan_task" };
      await writeCommandNote(
        [
          "### CI Agent MR 修复计划修订已延后",
          "",
          `已有计划任务 \`${activePlanTask.id}\` 正在处理中。请等待该任务返回完整结果后，再继续发送 \`/plan revise ...\` 修订计划。`,
        ].join("\n"),
      );
      return recordAction({ status: "deferred", taskId: activePlanTask.id, reason: "active_plan_task" }, latest);
    }
    const contextReuse = await buildMergeRequestRunnerContextReuse({
      store: input.store,
      command: input.command,
      projectId: project.id,
      mergeRequestIid: mergeRequest.iid,
      headSha,
      generation,
      latestArtifact: latest,
    });
    const sourcePlanTask = latest ? await input.store.getTask(latest.taskId) : undefined;
    const mrReviseAgent = sourcePlanTask?.agent ?? input.config.defaultAgent;
    const mrReviseExplicit = explicitFromCommand(input.command);
    const mrRevisePreflight = await preflightLaunch(input.launchGate, {
      project,
      mergeRequest,
      agent: mrReviseAgent,
      trigger: "MR_FIX_PLAN_REVISED",
      explicit: mrReviseExplicit,
      payload: mergeRunnerContextReusePayload({}, contextReuse),
      // Preserve an inherited agent; without its source task, preferences
      // select the agent for this new chain.
      lockAgent: sourcePlanTask !== undefined,
      ...(actor ? { triggerActor: actor } : {}),
      headSha,
    });
    if (!mrRevisePreflight.admit) {
      await writeCommandNote(deniedCommandNote(mrRevisePreflight));
      return recordAction(deniedLaunchBody(mrRevisePreflight), latest);
    }
    const mrReviseLaunchAgent = mrRevisePreflight.payload.providerPreResolved?.agent ?? mrReviseAgent;
    const statusNoteTakeover = await takePlanStatusNote(input.store, expected ? undefined : latest, {
      enqueueReportRetry: (taskId, delayMs) => input.queue.enqueueReportRetry(taskId, delayMs),
    });
    const revisionTask = {
      trigger: "MR_FIX_PLAN_REVISED",
      project,
      mergeRequest,
      agent: mrReviseLaunchAgent,
      command: input.command,
      payload: {
        webhook: input.payload,
        mrFixPlan: {
          source: { kind: "plan_revision", feedback: input.command.feedback },
          previousArtifactId: latest?.id,
          previousPlanHash: latest?.planHash,
          previousTaskId: contextReuse.previous?.taskId,
          previousContextSource: contextReuse.previous?.source,
          inheritContext: contextReuse.inheritContext,
        },
        runnerContextReuse: contextReuse,
        ...buildProviderRequest(mrReviseExplicit),
        ...mrRevisePreflight.payload,
      },
      headSha,
      generation,
      containerId: lifecycle?.status === "OPEN" ? lifecycle.containerId : undefined,
      workspacePath: lifecycle?.status === "OPEN" ? lifecycle.workspacePath : undefined,
      dedupeSuffix: expected ? `annotation:${expected.artifactId}:${expected.actorUid}` : `mr-plan-revise:${noteId}`,
      ...(actor ? { triggerActor: actor } : {}),
      rerunReason: "mr_plan_revision",
      statusNoteId: statusNoteTakeover.statusNoteId,
    } satisfies PlanRevisionTaskInput;
    const reservation = expected
      ? await input.store.tryCreatePlanRevisionTask(revisionTask, expected)
      : await input.store.tryCreateTask(revisionTask);
    if (!reservation) {
      await statusNoteTakeover.restore();
      return { status: "ignored", reason: "stale_plan" };
    }
    if (!reservation.created) {
      await statusNoteTakeover.restore();
      if (reservation.noteReplay) return { status: "duplicate", taskId: reservation.task.id };
      if (expected) return { status: "deferred", reason: "active_plan_task" };
      await writeCommandNote(
        [
          "### CI Agent MR 修复计划修订已延后",
          "",
          `已有计划任务 \`${reservation.task.id}\` 正在处理中。请等待该任务返回完整结果后，再继续发送 \`/plan revise ...\` 修订计划。`,
        ].join("\n"),
      );
      return recordAction({ status: "deferred", taskId: reservation.task.id, reason: "active_plan_task" }, latest);
    }
    if (latest?.approvalStatus === "PENDING") {
      const recheck = await input.store.getMergeRequestPlanArtifact(latest.id);
      if (recheck && recheck.approvalStatus !== "PENDING") {
        await input.store.updateTaskIfStatus(reservation.task.id, "PENDING", {
          status: "SUPERSEDED",
          completedAt: new Date().toISOString(),
          errorMessage: "Plan artifact was archived or approved before revision started",
        });
        await writeCommandNote(
          "### CI Agent MR 修复计划操作被拒绝\n\n选中的计划已不是当前 MR head 的最新待审批计划。运行 `/plan status` 查看最新计划。",
        );
        return recordAction({ status: "ignored", reason: "stale_plan" }, recheck);
      }
    }
    if (expected) await attachReservedPlanStatusNote(input.store, latest, reservation.task.id,
      (taskId, delayMs) => input.queue.enqueueReportRetry(taskId, delayMs)).catch(() => undefined);
    await enqueueWithQueuedStatusNote(reservation.task.id, input.queue, input.store, input.statusReporter);
    return recordAction({ status: "queued", taskId: reservation.task.id }, latest);
  }

  if (!latest) {
    await writeCommandNote(
      "### CI Agent MR 修复计划审批被拒绝\n\n当前 MR head 还没有可审批的修复计划。请先运行 `/fix ...`、`/batch ...` 或 `/plan revise ...` 生成计划。",
    );
    return recordAction({ status: "ignored", reason: "missing_plan" }, undefined);
  }
  if (source === "gitlab" && gitLabWebhookNoteId(input.payload) !== undefined) {
    const replay = replayedPlanApproval(latest, noteId, await input.store.listMergeRequestPlanActions(project.id, mergeRequest.iid, noteId));
    if (replay) return replay;
  }
  if (isPlanAnnotationPending(latest)) {
    await writeCommandNote(
      "### CI Agent MR 修复计划审批被拒绝\n\n计划批注链接仍在生成。请稍后运行 `/plan status` 查看最新计划。",
    );
    return recordAction({ status: "ignored", reason: "annotation_pending" }, latest);
  }

  const previousTaskId = latest.implementationTaskId;
  if (latest.approvalStatus === "APPROVED" && previousTaskId) {
    const previousImplementationTask = await input.store.getTask(previousTaskId);
    if (isRetryableMergeRequestPlanImplementationTask(previousImplementationTask)) {
      const contextReuse = commandInheritsContext(input.command)
        ? runnerContextReuseEnabled(
            "mr_fix_plan",
            contextAfterClearMarker(
              await taskPlanContext(input.store, previousImplementationTask, false),
              await input.store.getLatestContextClearMarker({
                projectId: project.id,
                mergeRequestIid: mergeRequest.iid,
                scope: "fix",
              }),
            ),
          )
        : runnerContextReuseDisabled("mr_fix_plan");
      const reservation = await createMergeRequestPlanImplementationTask({
        artifact: latest,
        command: input.command,
        payload: input.payload,
        config: input.config,
        store: input.store,
        project,
        mergeRequest,
        lifecycle,
        details: target.details,
        approvalNoteId: noteId,
        rerunReason: "mr_plan_approved_retry",
        contextReuse,
        approvalActor: actor,
        launchGate: input.launchGate,
        previousImplementationTask,
        enqueueReportRetry: (taskId, delayMs) => input.queue.enqueueReportRetry(taskId, delayMs),
      });
      if (reservation.denied) {
        await writeCommandNote(deniedCommandNote(reservation.denied));
        return recordAction(deniedLaunchBody(reservation.denied), latest);
      }
      if (reservation.conflict) {
        await reservation.restoreStatusNoteTakeover();
        await writeCommandNote(
          `### CI Agent MR 修复计划审批已延后\n\n已有计划或写任务 \`${reservation.task.id}\` 正在处理中，请等待完成后再审批。`,
        );
        return recordAction({ status: "deferred", taskId: reservation.task.id, reason: "active_plan_or_write_task" }, latest);
      }
      if (reservation.noteReplay && !canResumeApproval(reservation.task, latest, noteId, actor)) {
        await reservation.restoreStatusNoteTakeover();
        return { status: "duplicate", taskId: reservation.task.id };
      }
      const retry = await input.store.retryMergeRequestPlanArtifactImplementation({
        expectedPrevious: { taskId: previousTaskId, updatedAt: latest.updatedAt },
        artifactId: latest.id,
        approvalNoteId: noteId,
        approvedByUsername: input.payload.user?.username,
        approvalActor: actor,
        implementationTaskId: reservation.task.id,
        expectedHeadSha: headSha,
        expectedGeneration: generation,
      });
      if (!retry || retry.implementationTaskId !== reservation.task.id) {
        const current = await input.store.getMergeRequestPlanArtifact(latest.id);
        if (current?.implementationTaskId === reservation.task.id) return { status: "duplicate", taskId: reservation.task.id };
        if (reservation.created) {
          await input.store.updateTask(reservation.task.id, {
            status: "SUPERSEDED",
            completedAt: new Date().toISOString(),
            errorMessage: "MR plan implementation retry rejected",
          });
        }
        await reservation.restoreStatusNoteTakeover();
        await writeCommandNote(
          `### CI Agent MR 修复计划审批已存在\n\n实现任务 \`${previousTaskId}\` 已绑定到计划 \`${latest.planHash}\`。`,
        );
        return recordAction({ status: "duplicate", taskId: previousTaskId }, latest);
      }
      await enqueueWithQueuedStatusNote(reservation.task.id, input.queue, input.store, input.statusReporter);
      return recordAction({ status: "queued", taskId: reservation.task.id, previousTaskId, retried: true }, latest);
    }
    await writeCommandNote(
      `### CI Agent MR 修复计划审批已存在\n\n实现任务 \`${previousTaskId}\` 已绑定到计划 \`${latest.planHash}\`。`,
    );
    return recordAction({ status: "duplicate", taskId: previousTaskId }, latest);
  }
  if (latest.approvalStatus !== "PENDING") {
    await writeCommandNote(
      `### CI Agent MR 修复计划审批被拒绝\n\n选中的计划 \`${latest.planHash}\` 已不是当前待审批计划。运行 \`/plan status\` 查看最新计划。`,
    );
    return recordAction({ status: "ignored", reason: "stale_plan" }, latest);
  }
  const activeImplementation = (await input.store.listActiveMergeRequestTasks(project.id, mergeRequest.iid))
    .find((task) => task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION");
  if (activeImplementation && !canResumeApproval(activeImplementation, latest, noteId, actor)) {
    if (gitLabCommandNote(activeImplementation)?.id.toString() === noteId) return { status: "duplicate", taskId: activeImplementation.id };
    await writeCommandNote(
      `### CI Agent MR 修复计划审批已延后\n\n已有实现任务 \`${activeImplementation.id}\` 正在处理中，请等待完成后再审批新计划。`,
    );
    return recordAction({ status: "deferred", taskId: activeImplementation.id, reason: "active_implementation_task" }, latest);
  }

  const reservation = await createMergeRequestPlanImplementationTask({
    artifact: latest,
    command: input.command,
    payload: input.payload,
    config: input.config,
    store: input.store,
    project,
    mergeRequest,
    lifecycle,
    details: target.details,
    approvalNoteId: noteId,
    rerunReason: "mr_plan_approved",
    approvalActor: actor,
    launchGate: input.launchGate,
    deferStatusNoteTakeover: Boolean(expected),
    enqueueReportRetry: (taskId, delayMs) => input.queue.enqueueReportRetry(taskId, delayMs),
  });
  if (reservation.denied) {
    await writeCommandNote(deniedCommandNote(reservation.denied));
    return recordAction(deniedLaunchBody(reservation.denied), latest);
  }
  if (reservation.conflict) {
    await reservation.restoreStatusNoteTakeover();
    await writeCommandNote(
      `### CI Agent MR 修复计划审批已延后\n\n已有计划或写任务 \`${reservation.task.id}\` 正在处理中，请等待完成后再审批。`,
    );
    return recordAction({ status: "deferred", taskId: reservation.task.id, reason: "active_plan_or_write_task" }, latest);
  }
  if (reservation.noteReplay && !canResumeApproval(reservation.task, latest, noteId, actor)) {
    await reservation.restoreStatusNoteTakeover();
    return { status: "duplicate", taskId: reservation.task.id };
  }
  const approval = await input.store.approveMergeRequestPlanArtifact({
    artifactId: latest.id,
    approvalNoteId: noteId,
    approvedByUsername: input.payload.user?.username,
    approvalActor: actor,
    implementationTaskId: reservation.task.id,
    expectedHeadSha: headSha,
    expectedGeneration: generation,
    expectedPendingPlan: expected,
  });
  if (approval.status !== "approved") {
    if (approval.status === "duplicate" && approval.artifact.implementationTaskId === reservation.task.id &&
        approval.artifact.approvalNoteId === noteId) return { status: "duplicate", taskId: reservation.task.id };
    if (reservation.created && approval.artifact.implementationTaskId !== reservation.task.id) {
      await input.store.updateTask(reservation.task.id, {
        status: "SUPERSEDED",
        completedAt: new Date().toISOString(),
        errorMessage: `MR plan approval ${approval.status}`,
      });
    }
    await reservation.restoreStatusNoteTakeover();
    if (expected) return { status: approval.status };
    await writeCommandNote(
      approval.status === "duplicate"
        ? `### CI Agent MR 修复计划审批已存在\n\n实现任务 \`${approval.artifact.implementationTaskId}\` 已绑定到计划 \`${approval.artifact.planHash}\`。`
        : `### CI Agent MR 修复计划审批被拒绝\n\n计划 \`${approval.artifact.planHash}\` 已过期或 MR head 已更新。运行 \`/plan status\` 查看最新计划。`,
    );
    return recordAction({ status: approval.status, taskId: approval.artifact.implementationTaskId }, approval.artifact);
  }

  if (expected) await attachReservedPlanStatusNote(input.store, approval.artifact, reservation.task.id,
    (taskId, delayMs) => input.queue.enqueueReportRetry(taskId, delayMs)).catch(() => undefined);
  await enqueueWithQueuedStatusNote(reservation.task.id, input.queue, input.store, input.statusReporter);
  return recordAction({ status: "queued", taskId: reservation.task.id }, approval.artifact);
}

export async function queueMergeRequestPlanFromSlashCommand(input: TaskCreationDeps & {
  command: Extract<SlashCommand, { kind: "fix" | "batch" }>;
  payload: GitLabWebhookPayload;
  gitlabClient: ServerAppDependencies["gitlabClient"];
}): Promise<Record<string, unknown>> {
  const target = await resolveMergeRequestPlanTarget(input.payload, input.store, input.gitlabClient);
  if (!target.ok) {
    return { status: "ignored", reason: target.reason };
  }
  const { project, mergeRequest, headSha, generation, lifecycle } = target;
  if (input.command.noPlan) {
    const noteId = noteIdFromPayload(input.payload);
    const contextReuse = await buildMergeRequestRunnerContextReuse({
      store: input.store,
      command: input.command,
      projectId: project.id,
      mergeRequestIid: mergeRequest.iid,
      headSha,
      generation,
    });
    const actor = await resolveGitLabActor(input.payload.user, input.config.gitlabUrl, input.gitlabClient);
    const noPlanTrigger = input.command.kind === "fix" ? "SLASH_FIX" as const : "SLASH_BATCH" as const;
    const noPlanAgent = agentFromCommand(input.command) ?? input.config.defaultAgent;
    const noPlanExplicit = explicitFromCommand(input.command);
    const noPlanPreflight = await preflightLaunch(input.launchGate, {
      project,
      mergeRequest,
      agent: noPlanAgent,
      trigger: noPlanTrigger,
      explicit: noPlanExplicit,
      ...(actor ? { triggerActor: actor } : {}),
      headSha,
    });
    if (!noPlanPreflight.admit) {
      await writeMergeRequestPlanCommandNote(
        input.gitlabClient,
        project.id,
        mergeRequest.iid,
        deniedCommandNote(noPlanPreflight),
      );
      return deniedLaunchBody(noPlanPreflight);
    }
    // The agent the gate resolved a credential for (preference obey under
    // enforce); the direct-implementation task must run that same agent.
    const noPlanLaunchAgent = noPlanPreflight.payload.providerPreResolved?.agent ?? noPlanAgent;
    const reservation = await input.store.tryCreateTask({
      trigger: noPlanTrigger,
      project,
      mergeRequest,
      agent: noPlanLaunchAgent,
      command: input.command,
      payload: {
        webhook: input.payload,
        noPlan: {
          source: slashCommandPlanSource(input.command),
          noteId,
          headSha,
          generation,
          previousTaskId: contextReuse.previous?.taskId,
          previousContextSource: contextReuse.previous?.source,
          inheritContext: contextReuse.inheritContext,
        },
        runnerContextReuse: contextReuse,
        ...buildProviderRequest(noPlanExplicit),
        ...noPlanPreflight.payload,
      },
      triggerActor: actor,
      approvalActor: actor,
      headSha,
      generation,
      containerId: lifecycle?.status === "OPEN" ? lifecycle.containerId : undefined,
      workspacePath: lifecycle?.status === "OPEN" ? lifecycle.workspacePath : undefined,
      dedupeSuffix: `slash:${input.command.kind}:${noteId}`,
      rerunReason: "mr_fix_no_plan",
    });
    if (reservation.conflict) {
      await writeMergeRequestPlanCommandNote(
        input.gitlabClient,
        project.id,
        mergeRequest.iid,
        `### CI Agent no-plan 直接实施被拒绝\n\n已有计划或写任务 \`${reservation.task.id}\` 正在处理中。请等待完成或取消后，重新发送命令。`,
      );
      return { status: "deferred", taskId: reservation.task.id, reason: "active_plan_or_write_task" };
    }
    if (!reservation.created) {
      return {
        status: reservation.task.status === "RUNNING" ? "running" : reservation.task.status.toLowerCase(),
        taskId: reservation.task.id,
        deduped: true,
      };
    }
    try {
      await input.store.createAuditEvent({
        actor,
        action: "fix_approve",
        source: "gitlab",
        result: "skipped_plan",
        taskId: reservation.task.id,
        projectId: project.id,
        mergeRequestIid: mergeRequest.iid,
      });
    } catch (error) {
      await failNoPlanTask(reservation.task.id, `No-plan audit failed: ${messageFromError(error)}`, input.store);
      await writeMergeRequestPlanCommandNote(
        input.gitlabClient,
        project.id,
        mergeRequest.iid,
        "### CI Agent no-plan 直接实施失败\n\n审计记录写入失败，任务未入队。请稍后使用新的评论重试。",
      ).catch(() => undefined);
      return { status: "failed", taskId: reservation.task.id, reason: "audit_failed" };
    }
    await input.store.addLog(
      reservation.task.id,
      "system",
      `Queued no-plan implementation for /${input.command.kind}`,
    ).catch(() => undefined);
    try {
      await enqueueWithQueuedStatusNote(reservation.task.id, input.queue, input.store, input.statusReporter);
    } catch (error) {
      await failNoPlanTask(reservation.task.id, `No-plan enqueue failed: ${messageFromError(error)}`, input.store);
      await writeMergeRequestPlanCommandNote(
        input.gitlabClient,
        project.id,
        mergeRequest.iid,
        "### CI Agent no-plan 直接实施失败\n\n任务入队失败，未开始实施。请稍后使用新的评论重试。",
      ).catch(() => undefined);
      return { status: "failed", taskId: reservation.task.id, reason: "enqueue_failed" };
    }
    return { status: "queued", taskId: reservation.task.id, deduped: false };
  }
  const noteId = noteIdFromPayload(input.payload);
  const activePlanTask = (await input.store.listActiveMergeRequestPlanTasks(project.id, mergeRequest.iid, headSha, generation))[0];
  if (activePlanTask) {
    if (gitLabCommandNote(activePlanTask)?.id.toString() === noteId) return { status: "duplicate", taskId: activePlanTask.id };
    await writeMergeRequestPlanCommandNote(
      input.gitlabClient,
      project.id,
      mergeRequest.iid,
      [
        "### CI Agent MR 修复计划生成已延后",
        "",
        `已有计划任务 \`${activePlanTask.id}\` 正在处理中。请等待当前任务完成后再发送新的修复请求。`,
      ].join("\n"),
    );
    return { status: "deferred", taskId: activePlanTask.id, reason: "active_plan_task" };
  }
  const contextReuse = await buildMergeRequestRunnerContextReuse({
    store: input.store,
    command: input.command,
    projectId: project.id,
    mergeRequestIid: mergeRequest.iid,
    headSha,
    generation,
  });
  const planAgent = agentFromCommand(input.command) ?? input.config.defaultAgent;
  const planExplicit = explicitFromCommand(input.command);
  const planActor = await resolveGitLabActor(input.payload.user, input.config.gitlabUrl, input.gitlabClient);
  const planPreflight = await preflightLaunch(input.launchGate, {
    project,
    mergeRequest,
    agent: planAgent,
    trigger: "MR_FIX_PLAN",
    explicit: planExplicit,
    ...(planActor ? { triggerActor: planActor } : {}),
    headSha,
  });
  if (!planPreflight.admit) {
    await writeMergeRequestPlanCommandNote(
      input.gitlabClient,
      project.id,
      mergeRequest.iid,
      deniedCommandNote(planPreflight),
    );
    return deniedLaunchBody(planPreflight);
  }
  // The agent the gate resolved a credential for (preference obey under
  // enforce); the plan task must run that same agent.
  const planLaunchAgent = planPreflight.payload.providerPreResolved?.agent ?? planAgent;
  const agyPatch = agyPatchRole(input.config, planLaunchAgent, "MR_FIX_PLAN", project);
  if (agyPatch && (input.command.kind !== "fix" || input.command.agent !== "addon-agy")) {
    const denied = { admit: false, runnerUnsupported: true, noteText: "AGY 单行候选需要明确使用 `/fix --agent addon-agy`。" } as const;
    await writeMergeRequestPlanCommandNote(input.gitlabClient, project.id, mergeRequest.iid, deniedCommandNote(denied));
    return deniedLaunchBody(denied);
  }
  const reservation = await input.store.tryCreateTask({
    trigger: "MR_FIX_PLAN",
    project,
    mergeRequest,
    agent: planLaunchAgent,
    command: input.command,
    payload: {
      webhook: input.payload,
      mrFixPlan: {
        source: slashCommandPlanSource(input.command),
        actorUsername: input.payload.user?.username,
        previousTaskId: agyPatch ? undefined : contextReuse.previous?.taskId,
        previousContextSource: agyPatch ? undefined : contextReuse.previous?.source,
        inheritContext: !agyPatch && contextReuse.inheritContext,
      },
      ...(agyPatch ? { agyMrPatch: agyPatch } : { runnerContextReuse: contextReuse }),
      ...buildProviderRequest(planExplicit),
      ...planPreflight.payload,
    },
    headSha,
    generation,
    containerId: !agyPatch && lifecycle?.status === "OPEN" ? lifecycle.containerId : undefined,
    workspacePath: !agyPatch && lifecycle?.status === "OPEN" ? lifecycle.workspacePath : undefined,
    dedupeSuffix: `slash:${input.command.kind}:${noteId}`,
    ...(planActor ? { triggerActor: planActor } : {}),
    rerunReason: "mr_fix_plan",
  });
  if (!reservation.created) {
    return {
      status: reservation.task.status === "PENDING" ? "queued" : reservation.task.status.toLowerCase(),
      taskId: reservation.task.id,
      deduped: true,
    };
  }
  await input.store.addLog(reservation.task.id, "system", `Queued MR fix plan for /${input.command.kind}`);
  await enqueueWithQueuedStatusNote(reservation.task.id, input.queue, input.store, input.statusReporter);
  return { status: "queued", taskId: reservation.task.id, deduped: false };
}

export function slashCommandPlanSource(command: Extract<SlashCommand, { kind: "fix" | "batch" }>): Record<string, unknown> {
  return command.kind === "fix"
    ? { kind: "slash_fix", instruction: command.instruction }
    : { kind: "slash_batch", items: command.items, raw: command.raw };
}

export function isMergeRequestPlanCommandPayload(payload: GitLabWebhookPayload): boolean {
  return Boolean(payload.merge_request) ||
    payload.object_attributes?.["noteable_type"] === "MergeRequest" ||
    (
      typeof payload.object_attributes?.["iid"] === "number" &&
      typeof payload.object_attributes?.["source_branch"] === "string" &&
      typeof payload.object_attributes?.["target_branch"] === "string"
    );
}
