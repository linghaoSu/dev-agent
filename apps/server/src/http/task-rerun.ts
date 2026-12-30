import { autoFixFromTaskPayload } from "../auto-fix-payload.ts";
import { personalTaskChanged } from "../personal-task-status.ts";
import { isAgyPatchTask, readApprovedAgyPatch } from "../agy-mr-patch.ts";
import { isAgyIssuePlan } from "../coding-agent-addons.ts";
import { planHash } from "../plan-artifacts.ts";
import { DEVELOPER_ACCESS } from "./route-access.ts";
import { reviewFollowupFromTaskPayload } from "../prompt-contract.ts";
import { commandInheritsContext, mergeRunnerContextReusePayload, runnerContextReuseDisabled, runnerContextReuseEnabled, runnerContextReuseFromPayload } from "../context-reuse.ts";
import { enqueueWithQueuedStatusNote, isRecord } from "./task-enqueue.ts";
import { issueImplementationRetryDedupeSuffix, taskPlanContext } from "./plan-chain.ts";
import { isAutomaticMergeRequestReviewTrigger, isMatchingManualReviewRerunTask } from "./merge-request-review.ts";
import { isAgentName } from "../default-agent.ts";
import { reviewScopes } from "./slash-commands.ts";
import { payloadWithoutProviderPreResolved, payloadWithoutProviderResolved, providerResolvedFromTask } from "../provider-config.ts";
import { taskPromptLanguage } from "../prompt-language.ts";
import { reviewBrowserWasOff } from "../review-visual-verification.ts";
import {
  buildRerunProviderRequest,
  providerPreResolvedFromTask,
  deniedLaunchBody,
  explicitLaunchFromSourceTask,
  preflightLaunch,
  type TaskLaunchGate,
} from "../task-launch-request.ts";
import { MANUAL_REVIEW_RERUN_REASON, MANUAL_TASK_RERUN_REASON } from "@ci-agent/shared";
import type { GitLabMergeRequestDetails } from "@ci-agent/gitlab";
import type { ServerAppDependencies } from "../app.ts";
import type { AppConfig } from "../config.ts";
import { isRetiredTerminalTurnQuestion, publicMrQuestionFromTask } from "../review-question/public-task.ts";
import type { PlanRevisionContext, RunnerContextReuse } from "../context-reuse.ts";
import type { StatusReporter } from "../status-note.ts";
import { StaleReopenError, isNoPlanTask, type ContextClearMarker, type CreateTaskInput, type IssuePlanArtifact, type MergeRequestPlanArtifact, type TaskStore } from "../store.ts";
import type { TaskQueueAdapter } from "../task-queue.ts";
import type { ActorIdentity, AgentName, ReviewScope, SlashCommand, Task, TriggerType } from "@ci-agent/shared";

import { isRetryableIssuePlanImplementationTask } from "../worker-support/issue-plan.ts";

import { isPinnedSubstrateReview, payloadWithRunnerRoute, payloadWithSubstrateReview, savedRunnerRoute } from "../runner-route.ts";
import { beforeDockerMrDispatch, implementationAttempt, readDockerMrPublication } from "../runtime/docker/approved-mr.ts";
import { readPublishedSubstrateApprovedMr } from "../runtime/substrate/approved-mr-publication.ts";
import { readPlanArchive } from "../runtime/substrate/approved-implementation.ts";
import { canReadFixPreview, fixPreviewCheck, previewFailureMessage, previewSummary, verifyFixPreview, type FixPreviewAttempt } from "../worker-support/fix-preview.ts";
import { isRecoverableReportStatus } from "../worker-support/misc.ts";
import { hasCommitsPublication } from "../runtime/substrate/rebase-publication.ts";

export interface ReviewRerunOptions {
  agent?: AgentName;
  scope?: ReviewScope;
  integration?: boolean;
}

export interface TaskRerunResult {
  statusCode: number;
  body: Record<string, unknown>;
}

export function parseReviewRerunRequestBody(body: unknown): ReviewRerunOptions {
  if (body === undefined || body === null) {
    return {};
  }
  if (typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Review rerun body must be an object");
  }
  const record = body as Record<string, unknown>;
  const options: ReviewRerunOptions = {};
  if (record.agent !== undefined) {
    if (!isAgentName(record.agent)) {
      throw new Error("agent must be a supported coding agent");
    }
    options.agent = record.agent as AgentName;
  }
  if (record.scope !== undefined) {
    if (typeof record.scope !== "string" || !reviewScopes.has(record.scope as ReviewScope)) {
      throw new Error("scope must be diff or full");
    }
    options.scope = record.scope as ReviewScope;
  }
  if (record.integration !== undefined) {
    if (typeof record.integration !== "boolean") {
      throw new Error("integration must be a boolean");
    }
    options.integration = record.integration;
  }
  return options;
}

export interface TaskRerunOptions {
  workspaceMode?: "inherit" | "fresh";
  /** Run the copy on a different agent than the source task. */
  agent?: AgentName;
}

export function parseTaskRerunRequestBody(body: unknown, source?: Task): TaskRerunOptions {
  if (body === undefined || body === null) {
    return {};
  }
  if (typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Task rerun body must be an object");
  }
  const record = body as Record<string, unknown>;
  if (source && isAgyPatchTask(source, "publish") && Object.keys(record).length) {
    throw new Error("AGY 已发布提交仅支持原配置复验，不接受重跑参数");
  }
  const options: TaskRerunOptions = {};
  if (record.agent !== undefined) {
    if (!isAgentName(record.agent)) throw new Error("agent must be a supported coding agent");
    options.agent = record.agent;
  }
  if (record.workspaceMode !== undefined) {
    if (source?.trigger !== "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" ||
        (record.workspaceMode !== "inherit" && record.workspaceMode !== "fresh")) {
      throw new Error("仅已批准的 MR 实施任务支持 inherit 或 fresh 工作区模式");
    }
    options.workspaceMode = record.workspaceMode;
  }
  return options;
}

/** The `/review` focus a task carries; undefined for a bare or automatic review. */
export function reviewInstructionOf(task: Pick<Task, "command">): string | undefined {
  return task.command?.kind === "review" ? task.command.instruction : undefined;
}

export function sourceReviewScope(task: Task): ReviewScope {
  return task.command?.kind === "review" ? task.command.scope : "diff";
}

function retryPreferences(task: Task, generation?: number, headSha?: string):
  Pick<CreateTaskInput, "retryPromptLanguage" | "retryReviewBrowserOff"> {
  if ((generation !== undefined && task.generation !== undefined && generation !== task.generation) ||
      (headSha && headSha !== task.headSha)) return {};
  return { retryPromptLanguage: taskPromptLanguage(task), retryReviewBrowserOff: reviewBrowserWasOff(task) };
}

function matchesRetryPreferences(task: Task, preferences: Pick<CreateTaskInput, "retryPromptLanguage" | "retryReviewBrowserOff">) {
  return (preferences.retryPromptLanguage === undefined || taskPromptLanguage(task) === preferences.retryPromptLanguage) &&
    (!preferences.retryReviewBrowserOff || reviewBrowserWasOff(task));
}

interface NativeReviewRerunDeps {
  nativeReviewScope?: ServerAppDependencies["nativeReviewScope"];
  gitlabClient?: ServerAppDependencies["gitlabClient"];
  sourceTask: Task;
}

const unverifiedHead = { statusCode: 409, body: { error: "无法确认当前合并请求版本，请刷新后重试" } };

// A console click has no authenticated delivery. Resolve a fresh pin for both
// rerun routes. The dispatcher checks this same pin again before staging.
async function nativeReviewHead(input: NativeReviewRerunDeps, agent: AgentName, lifecycleHead?: string) {
  const { project, mergeRequest } = input.sourceTask;
  if (!input.nativeReviewScope?.({ trigger: "SLASH_REVIEW", project, mergeRequest, agent, payload: {} })) return undefined;
  return liveMrHead(input, lifecycleHead);
}

async function liveMrHead(input: NativeReviewRerunDeps, lifecycleHead?: string) {
  return (await liveMrDetails(input, lifecycleHead))?.diff_refs?.head_sha ?? null;
}

async function liveMrDetails(input: NativeReviewRerunDeps, lifecycleHead?: string, sourceId = input.sourceTask.project.id) {
  const { project, mergeRequest } = input.sourceTask;
  if (!mergeRequest || !input.gitlabClient) return null;
  const mr = await input.gitlabClient.getMergeRequest(project.id, mergeRequest.iid).catch(() => undefined);
  const sha = mr?.diff_refs?.head_sha;
  if (!mr || mr.state !== "opened" || mr.iid !== mergeRequest.iid || mr.project_id !== project.id ||
      mr.source_project_id !== sourceId || mr.target_branch !== mergeRequest.targetBranch ||
      mr.source_branch !== mergeRequest.sourceBranch || !sha || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) ||
      (mr.sha !== undefined && mr.sha !== sha) || (lifecycleHead && lifecycleHead !== sha)) return null;
  return mr;
}

interface RerunDeps extends NativeReviewRerunDeps {
  config: AppConfig;
  store: TaskStore;
  queue: TaskQueueAdapter;
  statusReporter?: StatusReporter;
  actor?: ActorIdentity;
  launchGate?: TaskLaunchGate;
}

async function acceptedRerun(input: RerunDeps, task: Task, created: boolean): Promise<TaskRerunResult> {
  const status = task.status === "RUNNING" ? "running" : "queued";
  // A new no-plan rerun already recorded its operator in the mandatory audit below.
  if (!created || !isNoPlanTask(task)) {
    await input.store.createAuditEvent({
      actor: input.actor, action: "rerun", source: "console", result: status,
      taskId: task.id, projectId: task.project.id, mergeRequestIid: task.mergeRequest?.iid, issueIid: task.issue?.iid,
      detail: `Re-triggered from task ${input.sourceTask.id}`,
    }).catch(() => console.warn("Could not record rerun requester", { taskId: task.id }));
  }
  personalTaskChanged(input.store, task.id);
  if (created) await enqueueWithQueuedStatusNote(task.id, input.queue, input.store, input.statusReporter);
  return { statusCode: 200, body: { status, taskId: task.id, deduped: !created } };
}

export async function rerunReviewTask(input: RerunDeps & { options: ReviewRerunOptions }): Promise<TaskRerunResult> {
  const { sourceTask, options, config, store } = input;
  if (!sourceTask.mergeRequest) {
    return { statusCode: 400, body: { error: "Task is not a merge request task" } };
  }
  if (!isTerminalTaskStatus(sourceTask.status)) {
    return { statusCode: 409, body: { error: "Task is still active" } };
  }

  const agent = options.agent ?? sourceTask.agent ?? config.defaultAgent;
  const scope = options.scope ?? sourceReviewScope(sourceTask);
  const lifecycle = await store.getMergeRequestLifecycle(sourceTask.project.id, sourceTask.mergeRequest.iid);
  if (lifecycle?.status === "CLOSED") {
    return { statusCode: 409, body: { error: "Merge request lifecycle is closed" } };
  }
  const headSha = await nativeReviewHead(input, agent, lifecycle?.headSha);
  if (headSha === null) return unverifiedHead;
  const generation = lifecycle?.status === "OPEN" ? lifecycle.generation : headSha ? 1 : undefined;
  const activeTasks = await store.listActiveMergeRequestTasks(sourceTask.project.id, sourceTask.mergeRequest.iid);
  // A rerun repeats the same review: the reviewer's focus carries over, and an
  // active rerun only stands in for this one when its focus is the same.
  const instruction = reviewInstructionOf(sourceTask);
  const integration = options.integration ?? (sourceTask.command?.kind === "review" ? sourceTask.command.integration : undefined);
  const preferences = retryPreferences(sourceTask, generation, headSha ?? lifecycle?.headSha);
  const sameReview = (task: Task) => reviewInstructionOf(task) === instruction && sourceReviewScope(task) === scope &&
    (task.command?.kind === "review" ? task.command.integration : undefined) === integration &&
    matchesRetryPreferences(task, preferences);
  const matchingRerun = activeTasks.find((task) =>
    isMatchingManualReviewRerunTask(task, agent, generation, headSha) && sameReview(task)
  );
  if (matchingRerun) return acceptedRerun(input, matchingRerun, false);
  const activeTask = activeTasks.find((task) => task.status === "PENDING" || task.status === "RUNNING");
  if (activeTask) {
    return {
      statusCode: 409,
      body: {
        error: "Merge request review already active",
        taskId: activeTask.id,
      },
    };
  }

  const command: SlashCommand = {
    kind: "review",
    scope,
    ...(options.agent ? { agent } : {}),
    ...(integration !== undefined ? { integration } : {}),
    ...(instruction ? { instruction } : {}),
  };
  const explicit = explicitLaunchFromSourceTask(sourceTask, options.agent ? { agent: options.agent } : {});
  const basePayload = payloadWithoutProviderPreResolved(payloadWithoutProviderResolved(sourceTask.payload));
  const launchPayload = isRecord(basePayload) ? { ...basePayload, ...buildRerunProviderRequest(sourceTask, explicit) } : basePayload;
  const preflight = await preflightLaunch(input.launchGate, {
    project: sourceTask.project,
    mergeRequest: sourceTask.mergeRequest,
    agent,
    trigger: "SLASH_REVIEW",
    explicit,
    payload: launchPayload,
    // A rerun re-runs the same failure with the same CLI: its agent comes from
    // the source task or the operator's override, never from the preference
    // layer. `explicit` already pins the normal case; the lock also covers
    // legacy rows with an empty agent column, where nothing pins it.
    lockAgent: true,
    ...(input.actor ? { triggerActor: input.actor } : {}),
    ...(headSha ? { headSha } : sourceTask.headSha !== undefined ? { headSha: sourceTask.headSha } : {}),
  });
  if (!preflight.admit) {
    return { statusCode: 409, body: deniedLaunchBody(preflight) };
  }

  const reservation = await store.tryCreateTask({
    trigger: "SLASH_REVIEW",
    project: sourceTask.project,
    mergeRequest: sourceTask.mergeRequest,
    agent,
    command,
    payload: isRecord(launchPayload) ? { ...launchPayload, ...preflight.payload } : launchPayload,
    triggerActor: input.actor,
    approvalActor: sourceTask.approvalActor,
    generation,
    ...(headSha ? { headSha } : {}),
    ...preferences,
    rerunReason: MANUAL_REVIEW_RERUN_REASON,
  });
  if (!reservation.created) {
    if (!sameReview(reservation.task)) {
      // The active review this deduped onto looks at something else; landing
      // on it would report a rerun that never happens.
      return {
        statusCode: 409,
        body: {
          error: "Merge request review with a different focus already active",
          taskId: reservation.task.id,
        },
      };
    }
    return acceptedRerun(input, reservation.task, false);
  }

  await store.addLog(reservation.task.id, "system", `Review re-triggered from task ${sourceTask.id}`);
  return acceptedRerun(input, reservation.task, true);
}

function onlyCodex(value: unknown): boolean {
  return isRecord(value) && value["agent"] === "codex" && Object.keys(value).length === 1;
}

function nativePlanOrWrite(task: Task): boolean {
  return isPinnedSubstrateReview(task) && task.agent === "codex" && (
    task.trigger === "MR_FIX_PLAN" || task.trigger === "MR_FIX_PLAN_REVISED" ||
    task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" || task.trigger === "ISSUE_ASSIGNED_PLAN" ||
    task.trigger === "ISSUE_PLAN_REVISED" || task.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION" ||
    task.trigger === "ISSUE_PLANNED_IMPLEMENTATION" || isNoPlanTask(task) || task.trigger === "CI_REBASE" || task.trigger === "CI_COMMITS"
  );
}

type PlanRerunDeps = NativeReviewRerunDeps & { config: AppConfig; store: TaskStore; launchGate?: TaskLaunchGate };

// Only the original proposal used a model. Verify its grant and the server's
// exact publication against the approved archive without dispatching an agent.
async function canVerifyAgyPublication(input: PlanRerunDeps, artifact: MergeRequestPlanArtifact) {
  const { sourceTask: task, store, config, gitlabClient: gitlab, launchGate } = input;
  const approver = task.approvalActor?.gitlabUserId;
  const receipt = isRecord(task.payload) && task.payload["substrateApprovedMrPublication"];
  if (!isRecord(receipt) || !approver || !gitlab?.getProject || !gitlab.getProjectMemberAccessLevel ||
      Object.keys(config.integrationParams ?? {}).length || Boolean(input.nativeReviewScope?.(task)) !== isPinnedSubstrateReview(task)) return false;
  const source = await store.getTask(artifact.taskId);
  const grant = source && providerResolvedFromTask(source);
  if (!grant?.addonBindingId || !grant.credentialId || !source || savedRunnerRoute(source) !== savedRunnerRoute(task)) return false;
  const markdown = await readPlanArchive(artifact.sourcePath);
  if (!markdown || planHash(markdown) !== artifact.planHash) return false;
  const patch = readApprovedAgyPatch(config, task, source, markdown);
  if (receipt.candidateTree !== patch.candidateTree || receipt.agyPath !== patch.replacement.path ||
      receipt.agyLine !== patch.replacement.line) return false;
  const { id, pathWithNamespace } = task.project;
  const [project, access, binding] = await Promise.all([
    gitlab.getProject(id), gitlab.getProjectMemberAccessLevel(id, approver),
    launchGate?.resolveScopeCredential?.(source.agent, { targetKind: "project", targetRef: String(id) },
      pathWithNamespace, grant.addonBindingId),
  ]);
  return project.id === id && project.path_with_namespace === pathWithNamespace && access >= DEVELOPER_ACCESS &&
    binding?.ok && binding.bindingId === grant.addonBindingId && binding.credentialId === grant.credentialId;
}

// Check before rerunGeneration: a stale plan must not reopen a closed lifecycle.
async function checkNativeMrPlan(input: PlanRerunDeps, legacyPlan: boolean, previewHead?: string):
  Promise<TaskRerunResult | { approved?: MergeRequestPlanArtifact; revision?: MergeRequestPlanArtifact; current?: GitLabMergeRequestDetails }> {
  const { sourceTask: task, store } = input;
  if (task.trigger !== "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" && !previewHead && !legacyPlan && (!nativePlanOrWrite(task) || !task.trigger.startsWith("MR_FIX_PLAN"))) return {};
  const mr = task.mergeRequest;
  const head = task.headSha;
  const expected = previewHead ?? head;
  const lifecycle = mr && await store.getMergeRequestLifecycle(task.project.id, mr.iid);
  if (!mr || !head || !lifecycle || (lifecycle.status !== "OPEN" && !(legacyPlan && lifecycle.status === "CLOSED")) ||
      lifecycle.generation !== task.generation ||
      lifecycle.headSha !== expected) return unverifiedHead;
  const sourceId = task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" && !isPinnedSubstrateReview(task)
    ? mr.sourceProject?.id : undefined;
  const current = await liveMrDetails(input, expected, sourceId);
  if (!current || current.diff_refs?.head_sha !== expected) return unverifiedHead;
  const latest = await store.getLatestMergeRequestPlanArtifact(task.project.id, mr.iid, head, task.generation);
  const changed = { statusCode: 409, body: { error: "修复计划已变更或已批准，请查看当前计划后再操作" } };
  if (legacyPlan || task.trigger === "MR_FIX_PLAN") return latest ? changed : {};
  if (!latest || latest.sourceBranch !== mr.sourceBranch || latest.targetBranch !== mr.targetBranch) return changed;
  if (task.trigger === "MR_FIX_PLAN_REVISED") {
    const revision = isRecord(task.payload) && task.payload["mrFixPlan"];
    return latest.approvalStatus === "PENDING" && isRecord(revision) &&
      revision["previousArtifactId"] === latest.id && revision["previousPlanHash"] === latest.planHash ? { revision: latest } : changed;
  }
  const pin = approvedPlanRerunPayload(task);
  if (latest.approvalStatus !== "APPROVED" || !latest.approvedAt || !pin?.approvalNoteId ||
      pin.artifactId !== latest.id || pin.planHash !== latest.planHash || pin.approvalNoteId !== latest.approvalNoteId ||
      !task.approvalActor?.gitlabUserId || task.approvalActor.gitlabUserId !== latest.approvalActor?.gitlabUserId) return changed;
  if (latest.implementationTaskId !== task.id) {
    return { statusCode: 409, body: {
      error: `请从当前批准计划绑定的实施任务 ${latest.implementationTaskId ?? ""} 重跑`, taskId: latest.implementationTaskId,
    } };
  }
  if (!previewHead && isRecord(task.payload) && (task.payload["substrateApprovedMrPublication"] !== undefined || task.payload["mrPublication"] !== undefined)) {
    return { statusCode: 409, body: { error: "原实施任务已经进入发布阶段，请先核对提交状态" } };
  }
  if (task.status !== "FAILED" && task.status !== "CANCELLED") {
    return { statusCode: 409, body: { error: "只能重跑失败或已取消的实施任务" } };
  }
  if (previewHead && isAgyPatchTask(task, "publish") && !await canVerifyAgyPublication(input, latest).catch(() => false)) {
    return { statusCode: 409, body: { error: "无法核对 AGY 原项目授权、提案或发布回执，未重新推送。" } };
  }
  return { approved: latest, current };
}

// A confirmed publication cannot enter the implementation queue again. The
// approval stays pinned to its original head while the preview uses the new one.
async function retryPublishedPreview(input: PlanRerunDeps & { queue: TaskQueueAdapter },
  marker: unknown): Promise<TaskRerunResult> {
  const { sourceTask: task, config, gitlabClient: gitlab, store, queue } = input;
  const mr = task.mergeRequest;
  const sha = isRecord(marker) && marker["taskId"] === task.id && marker["sha"];
  if (!mr || !task.headSha || typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha)) return unverifiedHead;
  const agy = isAgyPatchTask(task, "publish");
  const native = isPinnedSubstrateReview(task);
  if (isRecord(task.payload) && Object.hasOwn(task.payload, "mrPublication")) {
    const publication = readDockerMrPublication(task);
    if (!publication?.published || publication.headSha !== sha) return unverifiedHead;
  }
  if (agy || native) {
    const route = savedRunnerRoute(task);
    if ((!agy && task.agent !== "codex") || route === "ax" || (native && route) ||
        readPublishedSubstrateApprovedMr(task)?.headSha !== sha) return unverifiedHead;
  }
  if (task.status !== "FAILED" || isRecoverableReportStatus(task.reportStatus)) {
    return { statusCode: 409, body: { error: "仅可在失败报告处理结束后复验已推送的提交" } };
  }
  const plan = await checkNativeMrPlan(input, false, sha);
  if ("statusCode" in plan) return plan;
  const check = fixPreviewCheck(config.mrFixPreviewChecks, task.project.id, mr.iid);
  if (!plan.approved || !check || !canReadFixPreview(gitlab)) {
    return { statusCode: 409, body: { error: "无法读取当前预览配置或审批记录，未重新执行修复" } };
  }
  let attempt: FixPreviewAttempt | undefined;
  let failure: string | undefined;
  const proof = await verifyFixPreview(gitlab, {
    projectId: task.project.id, iid: mr.iid, sourceBranch: mr.sourceBranch, targetBranch: mr.targetBranch,
    taskId: task.id, before: task.headSha, sha, check, singleAttempt: true,
    previous: marker, onAttempt: result => { attempt = result; },
  }, AbortSignal.timeout(90_000)).catch(error => { failure = previewFailureMessage(error); });
  if (!proof) {
    if (attempt) await store.setTaskPayloadKeyIfStatus({ id: task.id, status: "FAILED", key: "fixPreviewRetry",
      value: { taskId: task.id, sha, ...attempt } });
    return { statusCode: 409, body: { error: `${failure}未重新推送。` } };
  }
  const current = await checkNativeMrPlan(input, false, sha);
  if ("statusCode" in current) return current;
  const saved = await store.setTaskPayloadKeyIfStatus({ id: task.id, status: "FAILED", key: "fixPreview", value: { ...proof, ...attempt } });
  const now = new Date().toISOString();
  if (!saved || !await store.updateTaskIfStatus(task.id, "FAILED", {
    status: "COMPLETED", completedAt: now, errorMessage: "", reportableHeadSha: sha, reportableGeneration: task.generation,
    reportStatus: "PENDING", reportAttempts: 0, nextReportAt: undefined, lastReportError: undefined, reportDecisionAt: now,
  })) return { statusCode: 409, body: { error: "任务已更新，请刷新查看复验结果" } };
  await store.addLog(task.id, "system", previewSummary(task.id, saved.payload)!);
  // PENDING is also picked up by the normal report recovery sweep.
  await queue.enqueueReportRetry(task.id, 0).catch(() => undefined);
  return { statusCode: 200, body: { status: "verified", taskId: task.id } };
}

export async function rerunTask(input: RerunDeps & {
  /** 模块触发类型能否重跑（控制台钩子的 rerunnable，1.3 H6b-2）；返回 undefined 时由下面的内核排除表判断。 */
  moduleRerunnable: (trigger: TriggerType) => boolean | undefined;
  options?: TaskRerunOptions;
}): Promise<TaskRerunResult> {
  const { sourceTask, config, store, queue, gitlabClient, statusReporter } = input;
  if (!isTerminalTaskStatus(sourceTask.status)) {
    return { statusCode: 409, body: { error: "Task is still active" } };
  }
  if (isRetiredTerminalTurnQuestion(sourceTask)) {
    return { statusCode: 400, body: { error: "终端选轮问答已停用" } };
  }
  if (publicMrQuestionFromTask(sourceTask)) {
    return { statusCode: 400, body: { error: "请在当前 MR 重新发送 /ask" } };
  }
  if (sourceTask.issue && isAgyIssuePlan(sourceTask)) {
    if (input.options?.agent && input.options.agent !== sourceTask.agent) {
      return { statusCode: 409, body: { error: "AGY 只读规划重试需沿用原 Agent。" } };
    }
    if (await store.getLatestIssuePlanArtifact(sourceTask.project.id, sourceTask.issue.iid) ||
      await store.getIssuePlanArtifactForTask(sourceTask.id)) {
      return { statusCode: 409, body: { error: "此 Issue 已有计划，请先查看原计划。" } };
    }
    const active = (await store.listActiveIssuePlanTasks(sourceTask.project.id, sourceTask.issue.iid)).find(task => !isAgyIssuePlan(task));
    if (active) return { statusCode: 409, body: { error: "其他计划任务正在处理此 Issue。", taskId: active.id } };
  }
  const preview = sourceTask.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" && isRecord(sourceTask.payload)
    ? sourceTask.payload["fixPreviewRetry"] ?? sourceTask.payload["fixPreview"] : undefined;
  if (isAgyPatchTask(sourceTask, "plan") || (isAgyPatchTask(sourceTask, "publish") &&
      (Object.keys(input.options ?? {}).length || !isRecord(preview) || typeof preview.policy !== "string"))) {
    // A generic rerun may select a different agent or inherit a retained Docker workspace.
    return { statusCode: 409, body: { error: "AGY 单行候选不能复制重跑，请先核对原提交和审批状态，再在原 MR 明确发起修复。" } };
  }
  if (!(input.moduleRerunnable(sourceTask.trigger) ?? isRerunnableTaskTrigger(sourceTask.trigger))) {
    return { statusCode: 400, body: { error: "Task trigger cannot be rerun" } };
  }
  if (preview !== undefined) return retryPublishedPreview(input, preview);
  if (hasCommitsPublication(sourceTask)) {
    return { statusCode: 409, body: {
      error: "原任务已进入提交发布阶段，不会重复推送。如需整理当前版本，请在 MR 重新发送 /ci-commits。",
      taskId: sourceTask.id,
    } };
  }
  if (isAutomaticMergeRequestReviewTrigger(sourceTask.trigger)) {
    return rerunReviewTask({
      nativeReviewScope: input.nativeReviewScope, gitlabClient,
      sourceTask,
      options: input.options ?? {},
      config,
      store,
      queue,
      statusReporter,
      actor: input.actor,
      launchGate: input.launchGate,
    });
  }

  // Current auto-fix decisions create a plan or an audit record. Never replay a
  // negative decision (including a decider failure) as a legacy direct write.
  const legacy = sourceTask.trigger === "MR_AUTO_FIX" || sourceTask.trigger === "MR_REVIEW_FOLLOWUP";
  const raw = legacy && isRecord(sourceTask.payload) && sourceTask.payload["autoFix"];
  if (legacy && (sourceTask.status === "IGNORED" || (isRecord(raw) && raw["ignoredReason"] !== undefined))) {
    return { statusCode: 409, body: { error: "已忽略的自动修复不能重跑，请在当前 MR 使用 /fix 发起修复计划" } };
  }
  const legacyPlan = legacy && Boolean(input.nativeReviewScope?.({
    trigger: "MR_FIX_PLAN", agent: "codex", project: sourceTask.project, mergeRequest: sourceTask.mergeRequest, payload: {},
  }));
  const mrPlan = await checkNativeMrPlan(input, legacyPlan);
  if ("statusCode" in mrPlan) return mrPlan;
  const generation = legacyPlan || mrPlan.approved || (nativePlanOrWrite(sourceTask) && sourceTask.trigger.startsWith("MR_FIX_PLAN"))
    ? sourceTask.generation
    : await rerunGeneration(sourceTask, store, gitlabClient);
  if (generation === "closed") {
    return { statusCode: 409, body: { error: "Merge request lifecycle is closed" } };
  }
  const approvedPlan = sourceTask.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION"
    ? approvedPlanRerunPayload(sourceTask)
    : undefined;
  const approvedPlanArtifact = approvedPlan
    ? await store.getIssuePlanArtifact(approvedPlan.artifactId)
    : undefined;
  if (sourceTask.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION") {
    if (!approvedPlan) {
      return { statusCode: 400, body: { error: "Approved plan implementation payload is invalid" } };
    }
    if (!approvedPlanArtifact || approvedPlanArtifact.planHash !== approvedPlan.planHash ||
        approvedPlanArtifact.projectId !== sourceTask.project.id || approvedPlanArtifact.issueIid !== sourceTask.issue?.iid) {
      return {
        statusCode: 409,
        body: { error: "Approved plan implementation cannot be rerun because the plan artifact changed" },
      };
    }
    if (approvedPlanArtifact.implementationTaskId !== sourceTask.id) {
      return {
        statusCode: 409,
        body: { error: "Approved plan implementation cannot be rerun because a newer task is bound", taskId: approvedPlanArtifact.implementationTaskId },
      };
    }
    if (!isRetryableIssuePlanImplementationTask(sourceTask) || sourceTask.mergeRequest || approvedPlanArtifact.approvalStatus !== "APPROVED" ||
        approvedPlanArtifact.draftMergeRequestIid) {
      return { statusCode: 409, body: { error: "Only a failed or cancelled implementation without a Draft MR can be retried" } };
    }
  }

  const noPlan = isNoPlanTask(sourceTask);
  const createInput = rerunTaskInput(sourceTask, config, generation, input.options);
  if (legacyPlan) {
    const autoFix = sourceTask.trigger === "MR_AUTO_FIX" ? autoFixFromTaskPayload(sourceTask.payload) : undefined;
    const reviewFollowup = sourceTask.trigger === "MR_REVIEW_FOLLOWUP" ? reviewFollowupFromTaskPayload(sourceTask.payload) : undefined;
    if ((!autoFix && !reviewFollowup) || sourceTask.agent !== "codex") {
      return { statusCode: 409, body: { error: "无法复用旧自动修复，请在当前 MR 使用 /fix 发起修复计划" } };
    }
    createInput.trigger = "MR_FIX_PLAN";
    createInput.command = undefined;
    createInput.payload = {
      ...(autoFix ? { autoFix } : { reviewFollowup }),
      mrFixPlan: { source: autoFix
        ? { kind: autoFix.pipeline ? "pipeline_auto_fix" : "comment_auto_fix", triggerKind: autoFix.source.kind }
        : { kind: "review_followup", ...reviewFollowup }, inheritContext: false },
      runnerContextReuse: runnerContextReuseDisabled("mr_fix_plan"),
    };
  }
  let reviewHead: string | undefined;
  if (sourceTask.trigger === "SLASH_REVIEW" && sourceTask.mergeRequest) {
    const lifecycle = await store.getMergeRequestLifecycle(sourceTask.project.id, sourceTask.mergeRequest.iid);
    const headSha = await nativeReviewHead(input, createInput.agent, lifecycle?.headSha);
    if (headSha === null) return unverifiedHead;
    reviewHead = headSha ?? lifecycle?.headSha;
    if (headSha) {
      createInput.headSha = headSha;
      createInput.generation ??= 1;
    }
  }
  if (mrPlan.approved) {
    if (!isPinnedSubstrateReview(sourceTask) && !implementationAttempt(sourceTask) && !beforeDockerMrDispatch(sourceTask)) {
      return { statusCode: 409, body: { error: "原 Docker 任务缺少停写或推送凭证，已保留原工作区，请先核对远端。" } };
    }
    const plan = mrPlan.approved;
    const pin = { artifactId: plan.id, planHash: plan.planHash, approvalNoteId: plan.approvalNoteId,
      publicSourceUrl: plan.publicSourceUrl, plannotatorUrl: plan.plannotatorUrl, headSha: plan.headSha,
      generation: plan.generation, retryOfTaskId: sourceTask.id };
    const prior = isRecord(createInput.payload) ? createInput.payload : {};
    const payload = { ...prior, approvedPlan: pin, runnerContextReuse: runnerContextReuseDisabled("mr_fix_plan"),
      mrWorkspaceMode: input.options?.workspaceMode ?? "inherit" };
    for (const key of ["taskBranchReadback", "mrImplementation", "mrRecovery", "mrRestartRequest", "mrStopped", "mrPublication", "nativeResume", "substratePublicationReconciliationAttempts"]) {
      delete (payload as Record<string, unknown>)[key];
    }
    createInput.payload = isPinnedSubstrateReview(sourceTask) ? payloadWithSubstrateReview(payload) : payloadWithRunnerRoute(payload, "docker");
  }
  const priorContext = approvedPlan ? runnerContextReuseFromPayload(createInput.payload)?.previous : undefined;
  const nativeSource = isPinnedSubstrateReview(sourceTask);
  if (approvedPlan && approvedPlanArtifact && sourceTask.issue && (nativeSource || priorContext)) {
    const reuse = await buildIssueImplementationRetryContext(store, sourceTask, sourceTask.issue.iid);
    const payload = mergeRunnerContextReusePayload({
      ...(isRecord(createInput.payload) ? createInput.payload : {}),
      approvedPlan: {
        ...approvedPlan,
        plannotatorUrl: approvedPlanArtifact.plannotatorUrl,
        publicSourceUrl: approvedPlanArtifact.publicSourceUrl,
        previousTaskId: reuse.previous?.taskId,
        previousContextSource: reuse.previous?.source,
        inheritContext: reuse.inheritContext,
      },
    }, reuse);
    if (nativeSource) {
      // Carry the last failed attempt, not its execution pin. Admission selects the new route.
      createInput.payload = payload;
    } else if (!reuse.previous) {
      createInput.payload = payloadWithRunnerRoute(payload, "docker");
    }
  }
  const explicit = explicitLaunchFromSourceTask(
    sourceTask,
    input.options?.agent ? { agent: input.options.agent } : {},
  );
  const launchPayload = isRecord(createInput.payload)
    ? { ...createInput.payload, ...buildRerunProviderRequest(sourceTask, explicit) } : createInput.payload;
  // Before tryCreateTask and before retryIssuePlanArtifactImplementation: a
  // denial here must not leave an artifact bound to a task that was refused.
  const preflight = await preflightLaunch(input.launchGate, {
    project: sourceTask.project,
    ...(sourceTask.mergeRequest ? { mergeRequest: sourceTask.mergeRequest } : {}),
    ...(sourceTask.issue ? { issue: sourceTask.issue } : {}),
    agent: createInput.agent,
    trigger: createInput.trigger,
    ...(createInput.command?.kind === "issue-plan" ? { command: createInput.command } : {}),
    ...(createInput.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" && {
      mrApproval: { actor: sourceTask.approvalActor, current: mrPlan.current },
    }),
    explicit,
    payload: launchPayload,
    // Same rule as the review rerun: the rerun's agent is inherited from the
    // source task, never re-resolved from the preference layer. The lock
    // covers the legacy empty-agent rows `explicit` cannot pin.
    lockAgent: true,
    ...(input.actor ? { triggerActor: input.actor } : {}),
    ...(createInput.headSha !== undefined ? { headSha: createInput.headSha } : {}),
  });
  if (!preflight.admit) {
    return { statusCode: 409, body: deniedLaunchBody(preflight) };
  }
  const payload = isRecord(launchPayload) ? { ...launchPayload, ...preflight.payload } : launchPayload;
  if (legacyPlan || nativePlanOrWrite(sourceTask)) {
    // Keep the locked CLI at the launch gate. An agent-only echo isn't a provider override.
    const fresh = providerPreResolvedFromTask({ payload: preflight.payload });
    const prior = isRecord(sourceTask.payload) ? sourceTask.payload["providerRequest"] : undefined;
    if (createInput.agent !== "codex" || fresh?.agent !== "codex" || fresh.method !== "oauth" || fresh.denied ||
        (prior !== undefined && !onlyCodex(prior)) || !isRecord(payload) || !onlyCodex(payload["providerRequest"])) {
      return { statusCode: 409, body: { error: "原生计划与实施重跑需要原 Codex 和有效的 OAuth 授权，不支持更换提供方" } };
    }
    delete payload["providerRequest"];
    if (mrPlan.approved && !input.nativeReviewScope?.({ ...sourceTask, payload })) {
      return { statusCode: 409, body: { error: "当前项目的原生实施环境不可用，未创建重跑任务。" } };
    }
  }
  if (legacyPlan) {
    // Defer reopening a cancelled lifecycle until both the live pin and OAuth pass.
    const current = await rerunGeneration(sourceTask, store, gitlabClient, true).catch(error => {
      if (error instanceof StaleReopenError) return "closed" as const;
      throw error;
    });
    if (current === "closed" || current === undefined) return unverifiedHead;
    createInput.generation = current;
  }
  const requested: CreateTaskInput = {
    ...createInput,
    ...retryPreferences(sourceTask, createInput.generation, reviewHead ?? createInput.headSha),
    ...(approvedPlan ? { dedupeSuffix: issueImplementationRetryDedupeSuffix(approvedPlan.artifactId, sourceTask.id) } : {}),
    payload,
    triggerActor: input.actor,
    approvalActor: legacyPlan ? undefined : noPlan ? input.actor : sourceTask.approvalActor,
  };
  // Reserve the exact pending version inside the same transaction as the check.
  const reservation = mrPlan.revision
    ? await store.tryCreatePlanRevisionTask({
        ...requested, trigger: "MR_FIX_PLAN_REVISED", mergeRequest: sourceTask.mergeRequest!,
        generation: mrPlan.revision.generation, headSha: mrPlan.revision.headSha, dedupeSuffix: `rerun:${sourceTask.id}`,
      }, { artifactId: mrPlan.revision.id, planHash: mrPlan.revision.planHash })
    : mrPlan.approved ? await store.tryCreateApprovedMrRetry(requested, mrPlan.approved)
    : await store.tryCreateTask(requested);
  if (!reservation) return { statusCode: 409, body: {
    error: mrPlan.approved ? "实施任务绑定已变更，或原执行仍待核对。请查看原任务和当前计划。" : "修订的计划版本已失效，请刷新当前计划",
  } };
  if (!reservation.created && requested.trigger === "SLASH_REVIEW" && !matchesRetryPreferences(reservation.task, requested)) {
    return { statusCode: 409, body: { error: "Merge request review with different preferences already active", taskId: reservation.task.id } };
  }
  if (mrPlan.revision && !reservation.created && isTerminalTaskStatus(reservation.task.status)) {
    return { statusCode: 409, body: { error: "此修订已有重跑记录，请打开最新任务", taskId: reservation.task.id } };
  }
  if (reservation.conflict) {
    return {
      statusCode: 409,
      body: { error: "Merge request plan or write task already active", taskId: reservation.task.id },
    };
  }
  if (approvedPlan && approvedPlanArtifact) {
    const retry = await store.retryIssuePlanArtifactImplementation({
      artifactId: approvedPlan.artifactId,
      expectedPreviousImplementationTaskId: sourceTask.id,
      approvalNoteId: approvedPlan.approvalNoteId ?? approvedPlanArtifact.approvalNoteId ?? "operator-rerun",
      approvedByUsername: approvedPlanArtifact.approvedByUsername,
      implementationTaskId: reservation.task.id,
    });
    if (!retry || retry.planHash !== approvedPlan.planHash || retry.implementationTaskId !== reservation.task.id) {
      if (reservation.created) {
        await supersedeRejectedRerun(reservation.task.id, store, "Approved plan implementation rerun rejected");
      }
      return {
        statusCode: 409,
        body: { error: "Approved plan implementation cannot be rerun after the plan changed or Draft MR was created" },
      };
    }
  }

  if (!reservation.created) return acceptedRerun(input, reservation.task, false);

  if (noPlan) {
    try {
      await store.createAuditEvent({
        actor: input.actor,
        action: "fix_approve",
        source: "console",
        result: "skipped_plan",
        taskId: reservation.task.id,
        projectId: sourceTask.project.id,
        mergeRequestIid: sourceTask.mergeRequest?.iid,
      });
    } catch (error) {
      const errorMessage = `No-plan rerun audit failed: ${error instanceof Error ? error.message : String(error)}`;
      await store.updateTask(reservation.task.id, {
        status: "FAILED",
        completedAt: new Date().toISOString(),
        errorMessage,
      });
      await store.addLog(reservation.task.id, "system", errorMessage).catch(() => undefined);
      return { statusCode: 500, body: { error: "No-plan rerun audit failed", taskId: reservation.task.id } };
    }
  }

  await store.addLog(reservation.task.id, "system", `Task re-triggered from task ${sourceTask.id}`);
  return acceptedRerun(input, reservation.task, true);
}

export async function rerunGeneration(
  sourceTask: Task,
  store: TaskStore,
  gitlabClient: ServerAppDependencies["gitlabClient"],
  verifyLegacyPlan = false,
): Promise<number | undefined | "closed"> {
  if (!sourceTask.mergeRequest) {
    return undefined;
  }
  const lifecycle = await store.getMergeRequestLifecycle(sourceTask.project.id, sourceTask.mergeRequest.iid);
  if (verifyLegacyPlan && (!lifecycle || lifecycle.generation !== sourceTask.generation ||
      lifecycle.headSha !== sourceTask.headSha)) return "closed";
  if (lifecycle?.status === "CLOSED") {
    if (isFixOnlyMergeRequestTask(sourceTask) && (verifyLegacyPlan
      ? await liveMrHead({ sourceTask, gitlabClient }, sourceTask.headSha) === sourceTask.headSha
      : await isMergeRequestStillOpen(sourceTask, gitlabClient))) {
      const generation = lifecycle.generation + 1;
      await store.upsertMergeRequestLifecycle({
        projectId: sourceTask.project.id,
        mergeRequestIid: sourceTask.mergeRequest.iid,
        generation,
        ...(verifyLegacyPlan ? { reopenFromGeneration: lifecycle.generation } : {}),
        generationStartedAt: new Date().toISOString(),
        containerId: "",
        workspacePath: "",
        headSha: sourceTask.headSha ?? lifecycle.headSha,
        lastReviewedSha: lifecycle.lastReviewedSha,
        activeTaskId: undefined,
        activeHeadSha: undefined,
        pendingTaskId: undefined,
        pendingHeadSha: undefined,
        status: "OPEN",
      });
      return generation;
    }
    return "closed";
  }
  return lifecycle?.status === "OPEN" ? lifecycle.generation : sourceTask.generation;
}

export function rerunTaskInput(
  sourceTask: Task,
  config: AppConfig,
  generation: number | undefined,
  options: TaskRerunOptions = {},
): CreateTaskInput {
  return {
    trigger: sourceTask.trigger,
    project: sourceTask.project,
    ...(sourceTask.mergeRequest ? { mergeRequest: sourceTask.mergeRequest } : {}),
    ...(sourceTask.issue ? { issue: sourceTask.issue } : {}),
    agent: options.agent ?? sourceTask.agent ?? config.defaultAgent,
    command: sourceTask.command,
    payload: payloadWithoutProviderPreResolved(payloadWithoutProviderResolved(sourceTask.payload)),
    ...(isHeadBoundMergeRequestFixTask(sourceTask) && sourceTask.headSha ? { headSha: sourceTask.headSha } : {}),
    ...(isHeadBoundMergeRequestFixTask(sourceTask) && sourceTask.lastReviewedSha ? { lastReviewedSha: sourceTask.lastReviewedSha } : {}),
    ...(generation !== undefined ? { generation } : {}),
    ...(isNoPlanTask(sourceTask) ? { dedupeSuffix: `rerun:${sourceTask.id}` } : {}),
    rerunReason: MANUAL_TASK_RERUN_REASON,
  };
}

export async function supersedeRejectedRerun(taskId: string, store: TaskStore, errorMessage: string): Promise<void> {
  await store.updateTask(taskId, {
    status: "SUPERSEDED",
    completedAt: new Date().toISOString(),
    errorMessage,
  });
}

export function isTerminalTaskStatus(status: Task["status"]): boolean {
  return status !== "PENDING" && status !== "RUNNING";
}

/**
 * 内核的重跑排除表。审查视图的三种触发类型改由它的控制台钩子（rerunnable: false，modules/review-view/console.ts）决定，
 * 不在这里（1.3 H6b-2）；画像的依赖扫描与变更须知由画像的控制台钩子决定（modules/project-profile/console.ts，P2-6）。
 */
export function isRerunnableTaskTrigger(trigger: TriggerType): boolean {
  return trigger !== "SESSION_OPEN" && trigger !== "SESSION_CLOSE";
}

export async function isMergeRequestStillOpen(
  task: Task,
  gitlabClient: ServerAppDependencies["gitlabClient"],
): Promise<boolean> {
  if (!task.mergeRequest || !gitlabClient) {
    return false;
  }
  const details = await gitlabClient.getMergeRequest(task.project.id, task.mergeRequest.iid).catch(() => undefined);
  return details?.state === "opened" || details?.state === "open";
}

export function isFixOnlyMergeRequestTask(task: Pick<Task, "trigger" | "command">): boolean {
  // MR_REVIEW_VIEW holds no review reservation either, so cancelling it must
  // not touch the lifecycle's active/pending pointers.
  return task.trigger === "MR_REVIEW_VIEW" ||
    task.trigger === "MR_REVIEW_VIEW_COMPARE" ||
    task.trigger === "MR_REVIEW_VIEW_HOVER" ||
    task.trigger === "MR_AUTO_FIX" ||
    task.trigger === "MR_REVIEW_FOLLOWUP" ||
    task.trigger === "MR_FIX_PLAN" ||
    task.trigger === "MR_FIX_PLAN_REVISED" ||
    task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" ||
    task.trigger === "CI_REBASE" ||
    task.trigger === "CI_COMMITS" ||
    task.trigger === "SLASH_BATCH" ||
    (task.trigger === "SLASH_FIX" && task.command?.kind === "fix");
}

export function isHeadBoundMergeRequestFixTask(task: Pick<Task, "trigger" | "command">): boolean {
  return task.trigger === "MR_AUTO_FIX" ||
    task.trigger === "MR_REVIEW_FOLLOWUP" ||
    task.trigger === "MR_FIX_PLAN" ||
    task.trigger === "MR_FIX_PLAN_REVISED" ||
    task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" ||
    task.trigger === "CI_REBASE" ||
    task.trigger === "CI_COMMITS" ||
    ((task.trigger === "SLASH_FIX" || task.trigger === "SLASH_BATCH") &&
      (task.command?.kind === "fix" || task.command?.kind === "batch") &&
      task.command.noPlan === true);
}

export function approvedPlanRerunPayload(task: Task): {
  artifactId: string;
  planHash: string;
  approvalNoteId?: string;
} | undefined {
  const payload = task.payload;
  if (!isRecord(payload) || !isRecord(payload["approvedPlan"])) {
    return undefined;
  }
  const plan = payload["approvedPlan"];
  const artifactId = plan["artifactId"];
  const planHash = plan["planHash"];
  const approvalNoteId = plan["approvalNoteId"];
  if (typeof artifactId !== "string" || typeof planHash !== "string") {
    return undefined;
  }
  return {
    artifactId,
    planHash,
    ...(typeof approvalNoteId === "string" ? { approvalNoteId } : {}),
  };
}

async function buildIssueImplementationRetryContext(store: TaskStore, sourceTask: Task, issueIid: number): Promise<RunnerContextReuse> {
  const payload = isRecord(sourceTask.payload) ? sourceTask.payload : {};
  const priorReuse = payload["runnerContextReuse"];
  const priorApproval = payload["approvedPlan"];
  if (!commandInheritsContext(sourceTask.command) ||
      (isRecord(priorReuse) && priorReuse["inheritContext"] === false) ||
      (isRecord(priorApproval) && priorApproval["inheritContext"] === false)) {
    return runnerContextReuseDisabled("issue_plan");
  }
  const clearMarker = await store.getLatestContextClearMarker({ projectId: sourceTask.project.id, issueIid, scope: "fix" });
  const previous = await taskPlanContext(store, sourceTask, false);
  return runnerContextReuseEnabled("issue_plan", contextAfterClearMarker(previous, clearMarker));
}

export async function buildIssueRunnerContextReuse(input: {
  store: TaskStore;
  command?: SlashCommand;
  projectId: number;
  issueIid: number;
  latestArtifact?: IssuePlanArtifact;
  finishedOnly?: boolean;
}): Promise<RunnerContextReuse> {
  if (!commandInheritsContext(input.command)) {
    return runnerContextReuseDisabled("issue_plan");
  }
  const clearMarker = await input.store.getLatestContextClearMarker({
    projectId: input.projectId,
    issueIid: input.issueIid,
    scope: "fix",
  });
  const previous = input.latestArtifact
    ? await issuePlanArtifactContext(input.store, input.latestArtifact)
    : await issueTaskContext(input.store, input.projectId, input.issueIid, { finishedOnly: input.finishedOnly });
  return runnerContextReuseEnabled("issue_plan", contextAfterClearMarker(previous, clearMarker));
}

export async function buildMergeRequestRunnerContextReuse(input: {
  store: TaskStore;
  command?: SlashCommand;
  projectId: number;
  mergeRequestIid: number;
  headSha?: string;
  generation?: number;
  latestArtifact?: MergeRequestPlanArtifact;
}): Promise<RunnerContextReuse> {
  if (!commandInheritsContext(input.command)) {
    return runnerContextReuseDisabled("mr_fix_plan");
  }
  const clearMarker = await input.store.getLatestContextClearMarker({
    projectId: input.projectId,
    mergeRequestIid: input.mergeRequestIid,
    scope: "fix",
  });
  if (input.latestArtifact) {
    const previous = await mergeRequestPlanArtifactContext(input.store, input.latestArtifact, false);
    return runnerContextReuseEnabled(
      "mr_fix_plan",
      contextAfterClearMarker(previous, clearMarker),
    );
  }
  const currentArtifact = input.headSha
    ? await input.store.getLatestMergeRequestPlanArtifact(
        input.projectId,
        input.mergeRequestIid,
        input.headSha,
        input.generation,
      )
    : undefined;
  if (currentArtifact) {
    const previous = await mergeRequestPlanArtifactContext(input.store, currentArtifact, false);
    return runnerContextReuseEnabled(
      "mr_fix_plan",
      contextAfterClearMarker(previous, clearMarker),
    );
  }
  const fallbackArtifact = await input.store.getLatestMergeRequestPlanArtifact(input.projectId, input.mergeRequestIid);
  if (fallbackArtifact) {
    const staleLifecycleReference = input.generation !== undefined && fallbackArtifact.generation !== input.generation;
    const previous = await mergeRequestPlanArtifactContext(input.store, fallbackArtifact, staleLifecycleReference);
    return runnerContextReuseEnabled(
      "mr_fix_plan",
      contextAfterClearMarker(previous, clearMarker),
    );
  }
  const latestTask = await input.store.getLatestMergeRequestContextTask(
    input.projectId,
    input.mergeRequestIid,
    input.headSha,
    input.generation,
  );
  const previous = latestTask
    ? await taskPlanContext(input.store, latestTask.task, latestTask.staleLifecycleReference)
    : undefined;
  return runnerContextReuseEnabled(
    "mr_fix_plan",
    contextAfterClearMarker(previous, clearMarker),
  );
}

export async function issuePlanArtifactContext(
  store: TaskStore,
  artifact: IssuePlanArtifact,
): Promise<PlanRevisionContext> {
  return {
    ...(await taskPlanContextById(store, artifact.taskId, false)),
    source: "plan_artifact",
    taskId: artifact.taskId,
    contextCreatedAt: artifact.createdAt,
    projectId: artifact.projectId,
    issueIid: artifact.issueIid,
    artifactId: artifact.id,
    planHash: artifact.planHash,
    planSourceUrl: artifact.publicSourceUrl,
    planAnnotationUrl: artifact.plannotatorUrl,
  };
}

export async function mergeRequestPlanArtifactContext(
  store: TaskStore,
  artifact: MergeRequestPlanArtifact,
  staleLifecycleReference: boolean,
): Promise<PlanRevisionContext> {
  return {
    ...(await taskPlanContextById(store, artifact.taskId, staleLifecycleReference)),
    source: "plan_artifact",
    staleLifecycleReference,
    taskId: artifact.taskId,
    contextCreatedAt: artifact.createdAt,
    headSha: artifact.headSha,
    generation: artifact.generation,
    projectId: artifact.projectId,
    mergeRequestIid: artifact.mergeRequestIid,
    artifactId: artifact.id,
    planHash: artifact.planHash,
    planSourceUrl: artifact.publicSourceUrl,
    planAnnotationUrl: artifact.plannotatorUrl,
  };
}

export async function issueTaskContext(
  store: TaskStore,
  projectId: number,
  issueIid: number,
  options?: { finishedOnly?: boolean },
): Promise<PlanRevisionContext | undefined> {
  const task = await store.getLatestIssueContextTask(projectId, issueIid, options);
  return task && !isAgyIssuePlan(task) ? taskPlanContext(store, task, false) : undefined;
}

export function contextAfterClearMarker(
  previous: PlanRevisionContext | undefined,
  marker: ContextClearMarker | undefined,
): PlanRevisionContext | undefined {
  if (!previous || !marker) {
    return previous;
  }
  if (!previous.contextCreatedAt) {
    return undefined;
  }
  return previous.contextCreatedAt > marker.createdAt ? previous : undefined;
}

export async function taskPlanContextById(
  store: TaskStore,
  taskId: string,
  staleLifecycleReference: boolean,
): Promise<PlanRevisionContext> {
  const task = await store.getTask(taskId);
  return task
    ? taskPlanContext(store, task, staleLifecycleReference)
    : {
        source: "task",
        taskId,
        staleLifecycleReference,
      };
}
