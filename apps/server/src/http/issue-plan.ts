// Issue plan commands and issue automation (label-driven plan / implementation,
// assignment handoff), moved verbatim out of the former http/helpers.ts
// (consolidation-plan-2026-11 §5 1.1).
import { commandInheritsContext, mergeRunnerContextReusePayload, runnerContextReuseDisabled, runnerContextReuseEnabled } from "../context-reuse.ts";
import { approvedPlanRerunPayload, buildIssueRunnerContextReuse, contextAfterClearMarker } from "./task-rerun.ts";
import { savedRunnerRoute } from "../runner-route.ts";
import { isAgyIssuePlan } from "../coding-agent-addons.ts";
import { gitLabWebhookNoteId, issueFromPayload, projectFromPayload } from "@ci-agent/gitlab";
import { planReviewUrl } from "../plan-artifacts.ts";
import type { ServerAppDependencies } from "../app.ts";
import { gitLabCommandNote, matchesPendingPlanVersion, type IssuePlanActionSource, type IssuePlanArtifact, type PendingPlanVersion, type PlanRevisionTaskInput } from "../store.ts";
import type { GitLabWebhookPayload, SlashCommand } from "@ci-agent/shared";
import { resolveGitLabActor } from "../actor-identity.ts";
import { buildProviderRequest, deniedCommandNote, deniedLaunchBody, preflightLaunch } from "../task-launch-request.ts";
import { explicitFromCommand, noteIdFromPayload, enqueueWithQueuedStatusNote, type TaskCreationDeps } from "./task-enqueue.ts";
import { isPlanAnnotationPending, buildPlanArchiveUrl } from "./plan-archive.ts";
import { attachReservedPlanStatusNote, canResumeApproval, issueImplementationRetryDedupeSuffix, replayedPlanApproval, taskPlanContext, takePlanStatusNote } from "./plan-chain.ts";

import { isRetryableIssuePlanImplementationTask } from "../worker-support/issue-plan.ts";

export async function handleIssuePlanCommand(input: TaskCreationDeps & {
  command: Extract<SlashCommand, { kind: "plan" }>;
  payload: GitLabWebhookPayload;
  gitlabClient: ServerAppDependencies["gitlabClient"];
  source?: IssuePlanActionSource;
  expectedArtifactId?: string;
  expectedPendingPlan?: PendingPlanVersion & { actorUid: string };
}): Promise<Record<string, unknown>> {
  const project = projectFromPayload(input.payload);
  const issue = issueFromPayload(input.payload);
  const noteId = noteIdFromPayload(input.payload);
  const source = input.source ?? "gitlab";
  const actorUsername = input.payload.user?.username;
  const actor = await resolveGitLabActor(input.payload.user, input.config.gitlabUrl, input.gitlabClient);
  const recordAction = async (
    result: Record<string, unknown>,
    artifact: IssuePlanArtifact | undefined,
  ): Promise<Record<string, unknown>> => {
    await input.store.createIssuePlanAction({
      artifactId: artifact?.id,
      projectId: project.id,
      issueIid: issue.iid,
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
        action: input.command.action === "approve" ? "plan_approve" : "plan_revise",
        source: source === "archive" ? "plannotator" : "gitlab",
        result: typeof result["status"] === "string" ? result["status"] : "unknown",
        taskId: typeof result["taskId"] === "string" ? result["taskId"] : artifact?.taskId,
        projectId: project.id,
        issueIid: issue.iid,
        artifactId: artifact?.id,
      }).catch(() => undefined);
    }
    return result;
  };
  const writeCommandNote = async (body: string): Promise<void> => {
    if (source === "gitlab") {
      await writeIssuePlanCommandNote(input.gitlabClient, project.id, issue.iid, body);
    }
  };

  const latest = await input.store.getLatestIssuePlanArtifact(project.id, issue.iid);
  const sourcePlanTask = latest ? await input.store.getTask(latest.taskId) : undefined;
  const readOnly = sourcePlanTask && isAgyIssuePlan(sourcePlanTask);
  if (input.command.action === "status") {
    await writeCommandNote(latest
      ? [
          "### CI Agent 计划状态",
          "",
          `- 计划哈希: \`${latest.planHash}\``,
          readOnly ? "- AGY 只读计划，不支持修订或批准实施。" : `- 审批状态: \`${latest.approvalStatus}\``,
          !readOnly && (isPlanAnnotationPending(latest) ? "- 批注链接: 生成中" : `- 批注链接: ${planReviewUrl(latest, input.config.publicBaseUrl)}`),
          `- 归档链接: ${buildPlanArchiveUrl(input.config.publicBaseUrl, latest.id)}`,
          latest.implementationTaskId ? `- 实现任务: \`${latest.implementationTaskId}\`` : undefined,
          latest.draftMergeRequestWebUrl ? `- Draft MR: ${latest.draftMergeRequestWebUrl}` : undefined,
        ].filter(Boolean).join("\n")
      : "### CI Agent 计划状态\n\n还没有可审批的 issue plan 制品。");
    return recordAction({ status: "reported" }, latest);
  }

  const expected = input.expectedPendingPlan;
  if (expected && !matchesPendingPlanVersion(latest, expected)) return { status: "ignored", reason: "stale_plan" };
  if (input.expectedArtifactId && latest?.id !== input.expectedArtifactId) {
    const selected = await input.store.getIssuePlanArtifact(input.expectedArtifactId);
    await writeCommandNote(
      "### CI Agent 计划操作被拒绝\n\n选中的计划已不是当前最新待审批计划。运行 `/plan status` 查看最新计划。",
    );
    return recordAction({ status: "ignored", reason: "stale_plan" }, selected ?? latest);
  }

  if (readOnly) {
    const message = "AGY 首份 Issue 计划仅供查看，不能修订或批准实施。";
    await writeCommandNote(message);
    return recordAction({ status: "blocked", reason: "read_only_issue_plan", message }, latest);
  }

  if (input.command.action === "revise") {
    const activePlanTasks = await input.store.listActiveIssuePlanTasks(project.id, issue.iid);
    const activePlanTask = activePlanTasks.find((task) => task.id !== latest?.taskId);
    if (activePlanTask) {
      if (gitLabCommandNote(activePlanTask)?.id.toString() === noteId) return { status: "duplicate", taskId: activePlanTask.id };
      if (expected) return { status: "deferred", reason: "active_plan_task" };
      await writeCommandNote(
        [
          "### CI Agent 计划修订已延后",
          "",
          `已有计划任务 \`${activePlanTask.id}\` 正在处理中。请等待该任务返回完整结果后，再继续发送 \`/plan revise ...\` 修订计划。`,
        ].join("\n"),
      );
      return recordAction({ status: "deferred", taskId: activePlanTask.id, reason: "active_plan_task" }, latest);
    }
    const contextInput = { store: input.store, command: input.command, projectId: project.id, issueIid: issue.iid, latestArtifact: latest };
    let contextReuse = await buildIssueRunnerContextReuse(contextInput);
    const candidate = contextReuse.previous;
    if (candidate?.source === "task" && candidate.taskId &&
        (candidate.taskStatus === "PENDING" || candidate.taskStatus === "RUNNING")) {
      const prior = await input.store.getTask(candidate.taskId);
      if (prior && savedRunnerRoute(prior) === "ax") {
        contextReuse = await buildIssueRunnerContextReuse({ ...contextInput, finishedOnly: true });
        if (!contextReuse.previous) {
          await writeCommandNote(
            `### CI Agent 计划修订已延后\n\n实施任务 \`${candidate.taskId}\` 仍在处理。请等它结束，或使用 \`/plan revise --no-inherit-context <反馈>\` 重新出计划。`,
          );
          return recordAction({ status: "deferred", taskId: candidate.taskId, reason: "active_issue_context_task" }, latest);
        }
      }
    }
    if (sourcePlanTask && input.command.agent && input.command.agent !== sourcePlanTask.agent) {
      await writeCommandNote("本次修订需沿用原计划的 Agent。请使用 `/plan revise <修改意见>`。");
      return recordAction({ status: "ignored", reason: "plan_agent_mismatch" }, latest);
    }
    const reviseAgent = sourcePlanTask?.agent ?? input.command.agent ?? input.config.defaultAgent;
    const reviseExplicit = explicitFromCommand(input.command);
    // Ahead of takePlanStatusNote: a denial after the takeover would leave the
    // plan's note owned by a task that is never going to run.
    const revisePreflight = await preflightLaunch(input.launchGate, {
      project,
      issue,
      agent: reviseAgent,
      trigger: "ISSUE_PLAN_REVISED",
      explicit: reviseExplicit,
      payload: mergeRunnerContextReusePayload({}, contextReuse),
      // Preserve an inherited agent; without its source task, preferences
      // select the agent for this new chain.
      lockAgent: sourcePlanTask !== undefined,
      ...(actor ? { triggerActor: actor } : {}),
    });
    if (!revisePreflight.admit) {
      await writeCommandNote(deniedCommandNote(revisePreflight));
      return recordAction(deniedLaunchBody(revisePreflight), latest);
    }
    const reviseLaunchAgent = revisePreflight.payload.providerPreResolved?.agent ?? reviseAgent;
    const statusNoteTakeover = await takePlanStatusNote(input.store, expected ? undefined : latest, {
      enqueueReportRetry: (taskId, delayMs) => input.queue.enqueueReportRetry(taskId, delayMs),
    });
    const revisionTask = {
      trigger: "ISSUE_PLAN_REVISED",
      project,
      issue,
      agent: reviseLaunchAgent,
      command: input.command,
      payload: {
        ...(mergeRunnerContextReusePayload(input.payload, contextReuse) as Record<string, unknown>),
        ...buildProviderRequest(reviseExplicit),
        ...revisePreflight.payload,
      },
      ...(actor ? { triggerActor: actor } : {}),
      ...(expected ? { dedupeSuffix: `annotation:${expected.artifactId}:${expected.actorUid}` } : {}),
      rerunReason: "plan_revision",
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
          "### CI Agent 计划修订已延后",
          "",
          `已有计划任务 \`${reservation.task.id}\` 正在处理中。请等待该任务返回完整结果后，再继续发送 \`/plan revise ...\` 修订计划。`,
        ].join("\n"),
      );
      return recordAction({ status: "deferred", taskId: reservation.task.id, reason: "active_plan_task" }, latest);
    }
    if (latest?.approvalStatus === "PENDING") {
      const recheck = await input.store.getIssuePlanArtifact(latest.id);
      if (recheck && recheck.approvalStatus !== "PENDING") {
        await input.store.updateTaskIfStatus(reservation.task.id, "PENDING", {
          status: "SUPERSEDED",
          completedAt: new Date().toISOString(),
          errorMessage: "Plan artifact was archived or approved before revision started",
        });
        await writeCommandNote(
          "### CI Agent 计划操作被拒绝\n\n选中的计划已不是当前最新待审批计划。运行 `/plan status` 查看最新计划。",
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
      "### CI Agent 计划审批被拒绝\n\n还没有可审批的 issue plan 制品。请运行 `/plan revise --no-inherit-context <你的要求>` 生成首份计划。",
    );
    return recordAction({ status: "ignored", reason: "missing_plan" }, undefined);
  }
  if (source === "gitlab" && gitLabWebhookNoteId(input.payload) !== undefined) {
    const replay = replayedPlanApproval(latest, noteId, await input.store.listIssuePlanActions(project.id, issue.iid, noteId));
    if (replay) return replay;
  }
  if (isPlanAnnotationPending(latest)) {
    await writeCommandNote(
      "### CI Agent 计划审批被拒绝\n\n计划批注链接仍在生成。请稍后运行 `/plan status` 查看最新计划。",
    );
    return recordAction({ status: "ignored", reason: "annotation_pending" }, latest);
  }
  if (latest.approvalStatus === "APPROVED" && latest.implementationTaskId) {
    const previousImplementationTask = await input.store.getTask(latest.implementationTaskId);
    if (isRetryableIssuePlanImplementationTask(previousImplementationTask) && !latest.draftMergeRequestIid) {
      const previousPlan = approvedPlanRerunPayload(previousImplementationTask);
      if (!previousPlan || previousPlan.artifactId !== latest.id || previousPlan.planHash !== latest.planHash ||
          previousImplementationTask.project.id !== project.id || previousImplementationTask.issue?.iid !== issue.iid ||
          previousImplementationTask.mergeRequest) {
        await writeCommandNote("### CI Agent 计划审批重试被拒绝\n\n上一次实施任务与当前批准的 Issue 计划不匹配。请先核对计划状态。");
        return recordAction({ status: "ignored", reason: "invalid_implementation_source" }, latest);
      }
      const previousTaskId = latest.implementationTaskId;
      const contextReuse = commandInheritsContext(input.command)
        ? runnerContextReuseEnabled(
            "issue_plan",
            contextAfterClearMarker(
              await taskPlanContext(input.store, previousImplementationTask, false),
              await input.store.getLatestContextClearMarker({
                projectId: project.id,
                issueIid: issue.iid,
                scope: "fix",
              }),
            ),
          )
        : runnerContextReuseDisabled("issue_plan");
      const retryApprovedPlan = {
        retryOfTaskId: previousTaskId,
        artifactId: latest.id,
        planHash: latest.planHash,
        plannotatorUrl: latest.plannotatorUrl,
        publicSourceUrl: latest.publicSourceUrl,
        approvalNoteId: noteId,
        previousTaskId: contextReuse.previous?.taskId,
        previousContextSource: contextReuse.previous?.source,
        inheritContext: contextReuse.inheritContext,
      };
      const retryAgent = sourcePlanTask?.agent ?? input.config.defaultAgent;
      const retryExplicit = explicitFromCommand(input.command);
      // Ahead of both takePlanStatusNote and
      // retryIssuePlanArtifactImplementation: rejecting later would bind the
      // artifact to a task that never launches and wedge the approval.
      const retryPreflight = await preflightLaunch(input.launchGate, {
        project,
        issue,
        agent: retryAgent,
        trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
        explicit: retryExplicit,
        payload: mergeRunnerContextReusePayload({ approvedPlan: retryApprovedPlan }, contextReuse),
        // Chain continuity (D9): the chain agent is a resolution, not an
        // intent. Preferences act at the chain's START; a retry re-runs the
        // chain on the agent that wrote the plan.
        lockAgent: true,
        ...(actor ? { triggerActor: actor } : {}),
      });
      if (!retryPreflight.admit) {
        await writeCommandNote(deniedCommandNote(retryPreflight));
        return recordAction(deniedLaunchBody(retryPreflight), latest);
      }
      // Locked above, so the snapshot always echoes the chain agent; the read
      // keeps this site uniform with the other creation sites.
      const retryLaunchAgent = retryPreflight.payload.providerPreResolved?.agent ?? retryAgent;
      const statusNoteTakeover = await takePlanStatusNote(input.store, latest, {
        previousImplementationTask,
        enqueueReportRetry: (taskId, delayMs) => input.queue.enqueueReportRetry(taskId, delayMs),
      });
      const reservation = await input.store.tryCreateTask({
        trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
        project,
        issue,
        agent: retryLaunchAgent,
        command: input.command,
        payload: {
          webhook: input.payload,
          approvedPlan: retryApprovedPlan,
          runnerContextReuse: contextReuse,
          ...buildProviderRequest(retryExplicit),
          ...retryPreflight.payload,
        },
        triggerActor: actor,
        approvalActor: actor,
        dedupeSuffix: issueImplementationRetryDedupeSuffix(latest.id, previousTaskId),
        rerunReason: "plan_approved_retry",
        statusNoteId: statusNoteTakeover.statusNoteId,
      });
      if (reservation.noteReplay && !canResumeApproval(reservation.task, latest, noteId, actor)) {
        await statusNoteTakeover.restore();
        return { status: "duplicate", taskId: reservation.task.id };
      }
      const retry = await input.store.retryIssuePlanArtifactImplementation({
        requireTransition: true,
        artifactId: latest.id,
        expectedPreviousImplementationTaskId: previousTaskId,
        approvalNoteId: noteId,
        approvedByUsername: input.payload.user?.username,
        approvalActor: actor,
        implementationTaskId: reservation.task.id,
      });
      if (!retry || retry.implementationTaskId !== reservation.task.id) {
        const current = await input.store.getIssuePlanArtifact(latest.id);
        if (current?.implementationTaskId === reservation.task.id) return { status: "duplicate", taskId: reservation.task.id };
        if (reservation.created) {
          await input.store.updateTask(reservation.task.id, {
            status: "SUPERSEDED",
            completedAt: new Date().toISOString(),
            errorMessage: "Plan implementation retry rejected",
          });
        }
        await statusNoteTakeover.restore();
        const boundTaskId = current?.implementationTaskId ?? previousTaskId;
        await writeCommandNote(
          `### CI Agent 计划审批已存在\n\n实现任务 \`${boundTaskId}\` 已绑定到计划 \`${latest.planHash}\`。`,
        );
        return recordAction({ status: "duplicate", taskId: boundTaskId }, current ?? latest);
      }
      await enqueueWithQueuedStatusNote(reservation.task.id, input.queue, input.store, input.statusReporter);
      return recordAction({
        status: "queued",
        taskId: reservation.task.id,
        previousTaskId,
        retried: true,
      }, latest);
    }
    await writeCommandNote(
      `### CI Agent 计划审批已存在\n\n实现任务 \`${latest.implementationTaskId}\` 已绑定到计划 \`${latest.planHash}\`。`,
    );
    return recordAction({ status: "duplicate", taskId: latest.implementationTaskId }, latest);
  }
  if (latest.approvalStatus !== "PENDING") {
    await writeCommandNote(
      `### CI Agent 计划审批被拒绝\n\n选中的计划 \`${latest.planHash}\` 已不是当前计划。运行 \`/plan status\` 查看最新计划。`,
    );
    return recordAction({ status: "ignored", reason: "stale_plan" }, latest);
  }

  const approveAgent = sourcePlanTask?.agent ?? input.config.defaultAgent;
  const approveExplicit = explicitFromCommand(input.command);
  // Ahead of takePlanStatusNote and approveIssuePlanArtifact, so a denied
  // approval leaves the artifact PENDING and re-sendable.
  const approvePreflight = await preflightLaunch(input.launchGate, {
    project,
    issue,
    agent: approveAgent,
    trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
    explicit: approveExplicit,
    // Chain continuity (D9): the chain agent is a resolution, not an intent.
    // Preferences act at the chain's START; the implementation must run the
    // agent that wrote the plan, not whichever agent the approver prefers.
    lockAgent: true,
    ...(actor ? { triggerActor: actor } : {}),
  });
  if (!approvePreflight.admit) {
    await writeCommandNote(deniedCommandNote(approvePreflight));
    return recordAction(deniedLaunchBody(approvePreflight), latest);
  }
  // Locked above, so the snapshot always echoes the chain agent; the read
  // keeps this site uniform with the other creation sites.
  const approveLaunchAgent = approvePreflight.payload.providerPreResolved?.agent ?? approveAgent;
  const statusNoteTakeover = await takePlanStatusNote(input.store, expected ? undefined : latest, {
    enqueueReportRetry: (taskId, delayMs) => input.queue.enqueueReportRetry(taskId, delayMs),
  });
  const reservation = await input.store.tryCreateTask({
    trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
    project,
    issue,
    agent: approveLaunchAgent,
    command: input.command,
    payload: {
      webhook: input.payload,
      approvedPlan: {
        artifactId: latest.id,
        planHash: latest.planHash,
        plannotatorUrl: latest.plannotatorUrl,
        publicSourceUrl: latest.publicSourceUrl,
        approvalNoteId: noteId,
      },
      ...buildProviderRequest(approveExplicit),
      ...approvePreflight.payload,
    },
    triggerActor: actor,
    approvalActor: actor,
    rerunReason: "plan_approved",
    statusNoteId: statusNoteTakeover.statusNoteId,
  });
  if (reservation.noteReplay && !canResumeApproval(reservation.task, latest, noteId, actor)) {
    await statusNoteTakeover.restore();
    return { status: "duplicate", taskId: reservation.task.id };
  }
  if (!reservation.created && approvedPlanRerunPayload(reservation.task)?.artifactId !== latest.id) {
    await statusNoteTakeover.restore();
    return recordAction({ status: "deferred", reason: "active_implementation_task", taskId: reservation.task.id }, latest);
  }
  const approval = await input.store.approveIssuePlanArtifact({
    artifactId: latest.id,
    approvalNoteId: noteId,
    approvedByUsername: input.payload.user?.username,
    approvalActor: actor,
    implementationTaskId: reservation.task.id,
    expectedPendingPlan: expected,
  });
  if (approval.status !== "approved") {
    if (approval.status === "duplicate" && approval.artifact.implementationTaskId === reservation.task.id &&
        approval.artifact.approvalNoteId === noteId) return { status: "duplicate", taskId: reservation.task.id };
    if (reservation.created && approval.artifact.implementationTaskId !== reservation.task.id) {
      await input.store.updateTask(reservation.task.id, {
        status: "SUPERSEDED",
        completedAt: new Date().toISOString(),
        errorMessage: `Plan approval ${approval.status}`,
      });
    }
    await statusNoteTakeover.restore();
    if (expected) return { status: approval.status };
    await writeCommandNote(
      approval.status === "duplicate"
        ? `### CI Agent 计划审批已存在\n\n实现任务 \`${approval.artifact.implementationTaskId}\` 已绑定到计划 \`${approval.artifact.planHash}\`。`
        : `### CI Agent 计划审批被拒绝\n\n计划 \`${approval.artifact.planHash}\` 已过期。运行 \`/plan status\` 查看最新计划。`,
    );
    return recordAction({ status: approval.status, taskId: approval.artifact.implementationTaskId }, approval.artifact);
  }

  if (expected) await attachReservedPlanStatusNote(input.store, approval.artifact, reservation.task.id,
    (taskId, delayMs) => input.queue.enqueueReportRetry(taskId, delayMs)).catch(() => undefined);
  await enqueueWithQueuedStatusNote(reservation.task.id, input.queue, input.store, input.statusReporter);
  return recordAction({ status: "queued", taskId: reservation.task.id }, approval.artifact);
}

export async function queueIssueAutomationFromLabel(input: TaskCreationDeps & {
  payload: GitLabWebhookPayload;
  intent: "plan" | "implementation";
  gitlabClient: ServerAppDependencies["gitlabClient"];
}): Promise<Record<string, unknown>> {
  if (input.intent === "implementation") {
    return queuePlannedIssueImplementationFromLabel(input);
  }
  return queueInitialIssuePlan(input);
}

export async function queueInitialIssuePlan(input: TaskCreationDeps & {
  payload: GitLabWebhookPayload;
  command?: Extract<SlashCommand, { kind: "issue-plan" }>;
  onAccepted?(taskId: string, created: boolean): Promise<void>;
  gitlabClient: ServerAppDependencies["gitlabClient"];
}): Promise<Record<string, unknown>> {
  const project = projectFromPayload(input.payload);
  const issue = issueFromPayload(input.payload);
  const { command } = input;
  if (command && issue.state === "closed") return { status: "ignored", reason: "issue_closed" };
  const activePlanTask = (await input.store.listActiveIssuePlanTasks(project.id, issue.iid))[0];
  if (activePlanTask) {
    if (command && isAgyIssuePlan(activePlanTask)) {
      await input.onAccepted?.(activePlanTask.id, false);
      return { status: "duplicate", taskId: activePlanTask.id };
    }
    await writeIssuePlanCommandNote(
      input.gitlabClient,
      project.id,
      issue.iid,
      [
        "### CI Agent 计划生成已延后",
        "",
        `${command ? "" : "命中自动计划 label，但"}已有计划任务 \`${activePlanTask.id}\` 正在处理中。请等待当前任务完成。`,
      ].join("\n"),
    );
    return { status: "deferred", taskId: activePlanTask.id, reason: "active_plan_task" };
  }

  const latest = await input.store.getLatestIssuePlanArtifact(project.id, issue.iid);
  if (latest) {
    const source = await input.store.getTask(latest.taskId);
    const readOnly = source && isAgyIssuePlan(source);
    await writeIssuePlanCommandNote(
      input.gitlabClient,
      project.id,
      issue.iid,
      [
        "### CI Agent 计划生成已跳过",
        "",
        readOnly ? `当前 Issue 已有 AGY 只读计划 \`${latest.planHash}\`。`
          : `${command ? "" : "命中自动计划 label，但"}当前 issue 已有计划 \`${latest.planHash}\`，审批状态为 \`${latest.approvalStatus}\`。`,
        readOnly ? "请使用 `/plan status` 查看详情。" : "请使用 `/plan status` 查看详情，或使用 `/plan revise ...` 主动修订。",
      ].join("\n"),
    );
    return {
      status: "ignored",
      reason: "plan_artifact_exists",
      artifactId: latest.id,
      approvalStatus: latest.approvalStatus,
    };
  }

  // A label carries no explicit agent. Only the Issue comment pins this run.
  const actor = await resolveGitLabActor(input.payload.user, input.config.gitlabUrl, input.gitlabClient);
  const agent = command?.agent ?? input.config.defaultAgent;
  const explicit = explicitFromCommand(command);
  const request = buildProviderRequest(explicit);
  const preflight = await preflightLaunch(input.launchGate, {
    project,
    issue,
    agent,
    trigger: "ISSUE_ASSIGNED_PLAN",
    explicit,
    ...(command ? { command, payload: request } : {}),
    ...(actor ? { triggerActor: actor } : {}),
  });
  if (!preflight.admit) {
    if (command && preflight.runnerUnsupported) {
      await writeIssuePlanCommandNote(input.gitlabClient, project.id, issue.iid, deniedCommandNote(preflight));
    }
    return deniedLaunchBody(preflight);
  }
  const reservation = await input.store.tryCreateTask({
    trigger: "ISSUE_ASSIGNED_PLAN",
    project,
    issue,
    agent: preflight.payload.providerPreResolved?.agent ?? agent,
    ...(command ? { command, dedupeAcrossStatuses: true } : {}),
    ...(actor ? { triggerActor: actor } : {}),
    payload: {
      webhook: input.payload,
      ...(command ? request : { issueAutomation: {
        intent: "plan",
        labels: issue.labels ?? [],
        actorUsername: input.payload.user?.username,
      } }),
      ...preflight.payload,
    },
    rerunReason: command ? "issue_plan_requested" : "label_plan",
  });
  await input.onAccepted?.(reservation.task.id, reservation.created);
  if (!reservation.created) {
    if (command) return { status: "duplicate", taskId: reservation.task.id };
    return { status: "deferred", taskId: reservation.task.id, reason: "active_plan_task" };
  }

  await enqueueWithQueuedStatusNote(reservation.task.id, input.queue, input.store, input.statusReporter);
  return { status: "queued", taskId: reservation.task.id };
}

export async function queuePlannedIssueImplementationFromLabel(input: TaskCreationDeps & {
  payload: GitLabWebhookPayload;
  gitlabClient: ServerAppDependencies["gitlabClient"];
}): Promise<Record<string, unknown>> {
  const project = projectFromPayload(input.payload);
  const issue = issueFromPayload(input.payload);
  // Same trigger-actor rule as the plan label above.
  const labelImplActor = await resolveGitLabActor(input.payload.user, input.config.gitlabUrl, input.gitlabClient);
  const labelImplPreflight = await preflightLaunch(input.launchGate, {
    project,
    issue,
    agent: input.config.defaultAgent,
    trigger: "ISSUE_PLANNED_IMPLEMENTATION",
    explicit: {},
    ...(labelImplActor ? { triggerActor: labelImplActor } : {}),
  });
  if (!labelImplPreflight.admit) {
    return deniedLaunchBody(labelImplPreflight);
  }
  // Same as the plan label above: no explicit agent, so the gate's obeyed
  // agent is the one that runs.
  const labelImplAgent = labelImplPreflight.payload.providerPreResolved?.agent ?? input.config.defaultAgent;
  const reservation = await input.store.tryCreateTask({
    trigger: "ISSUE_PLANNED_IMPLEMENTATION",
    project,
    issue,
    agent: labelImplAgent,
    ...(labelImplActor ? { triggerActor: labelImplActor } : {}),
    payload: {
      webhook: input.payload,
      issueAutomation: {
        intent: "implementation",
        labels: issue.labels ?? [],
        actorUsername: input.payload.user?.username,
      },
      ...labelImplPreflight.payload,
    },
    rerunReason: "label_planned_implementation",
  });
  if (!reservation.created) {
    return {
      status: reservation.task.status === "RUNNING" ? "running" : "queued",
      taskId: reservation.task.id,
      deduped: true,
    };
  }

  await enqueueWithQueuedStatusNote(reservation.task.id, input.queue, input.store, input.statusReporter);
  return { status: "queued", taskId: reservation.task.id };
}

export async function postIssueAssignmentHandoff(input: {
  payload: GitLabWebhookPayload;
  gitlabClient: ServerAppDependencies["gitlabClient"];
  handoffKeys: Set<string>;
}): Promise<Record<string, unknown>> {
  if (!input.gitlabClient?.createIssueNote) {
    return { status: "handoff_skipped", reason: "issue_note_writeback_unavailable" };
  }

  const project = projectFromPayload(input.payload);
  const issue = issueFromPayload(input.payload);
  const key = issueAssignmentHandoffKey(project.id, issue.iid);
  if (input.handoffKeys.has(key)) {
    return { status: "handoff_skipped", deduped: true };
  }

  input.handoffKeys.add(key);
  try {
    await input.gitlabClient.createIssueNote({
      projectId: project.id,
      issueIid: issue.iid,
      body: formatIssueAssignmentHandoffNote(),
    });
  } catch (error) {
    input.handoffKeys.delete(key);
    throw error;
  }
  return { status: "handoff_posted", deduped: false };
}

export function issueAssignmentHandoffKey(projectId: number | string, issueIid: number): string {
  return `${projectId}:${issueIid}`;
}

export function formatIssueAssignmentHandoffNote(): string {
  return [
    "### CI Agent 已接手 issue",
    "",
    "我不会因为被指派就自动生成计划或开始实现。请在本 issue 下发送明确命令选择下一步：",
    "",
    "- `/plan status`：查看当前计划状态。",
    "- `/plan revise --no-inherit-context <你的要求>`：首次生成计划，不继承历史上下文。",
    "- `/plan revise <修改意见>`：基于已有计划修订。",
    "- `/plan approve`：在计划可审批后批准，并创建实现任务。",
    "",
    "指派本身只发送这条下一步提示，不会启动 runner 任务。",
  ].join("\n");
}

export async function writeIssuePlanCommandNote(
  gitlabClient: ServerAppDependencies["gitlabClient"],
  projectId: number | string,
  issueIid: number,
  body: string,
): Promise<void> {
  if (!gitlabClient?.createIssueNote) {
    return;
  }
  await gitlabClient.createIssueNote({ projectId, issueIid, body });
}
