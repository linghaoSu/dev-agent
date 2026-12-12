import { randomUUID } from "node:crypto";

import {
  parseAgentTokenUsage,
  parseAgentTranscript,
  type ActorIdentity,
  type AgentLog,
  type ReviewViewCompareExplanation,
  type ReviewViewComparisonMeta,
  type ReviewViewPreviousComparison,
  type ReviewViewAutoComparisonContent,
  type Task,
} from "@ci-agent/shared";

import type { AppConfig } from "../../config.ts";
import type { AgentInputWriter } from "../../ports/task-handler.ts";
import { comparableView, rangeDiff, reviewViewVersions, structuralDiff } from "./compare.ts";
import {
  compareUnitBriefs,
  normalizeCompareExplanation,
  previousItemCounts,
  type CompareExplanationInput,
} from "./compare-round.ts";
import type { ReviewViewVerifier } from "./normalize.ts";
import { collectTicketContext, finalAssistantMessage, writeReviewViewCompareInput, type ReviewViewGitLabClient } from "./run.ts";
import { decideProjectReviewView, type ScopeSettingsStore } from "./scope.ts";
import { createGitReviewViewVerifier } from "./verifier.ts";
import type { MergeRequestLifecycleStore, ReviewViewComparisonRecord, ReviewViewRecord, ReviewViewStore, TaskQueueStore } from "../../store.ts";
import { createReviewViewTaskOrRefusal, type ReviewViewTaskInput, type ReviewViewTasks } from "./task-port.ts";

/** What this file reads and writes through the store: its own calls, plus what `decideProjectReviewView` needs (consolidation plan 1.4, B1b). */
export type CompareTaskStore = Pick<TaskQueueStore, "getTask" | "updateTaskIfStatus">
  & Pick<ReviewViewStore, "createReviewViewComparison" | "getReviewView" | "getReviewViewComparison" | "listReviewViewComparisons" | "listReviewViews" | "updateReviewViewComparison">
  & Pick<MergeRequestLifecycleStore, "getMergeRequestLifecycle">
  & ScopeSettingsStore;

/**
 * The manual half of version comparison (docs/design/review-view-design.md
 * §15.3.4): 「生成说明」 asked for on the comparison page becomes a
 * `MR_REVIEW_VIEW_COMPARE` task bound to a `kind = manual` comparison row;
 * the task explains the structural difference and the range-diff of the two
 * versions. Also the read side every comparison shares: the auto comparison a
 * view answers with, a row whose task died, the cost estimate.
 */

/** Task payload key of an `MR_REVIEW_VIEW_COMPARE` task. */
export const REVIEW_VIEW_COMPARE_PAYLOAD_KEY = "reviewViewCompare";

/** §15.9-7: the estimate is the median of this many of the project's latest explanations. */
export const COMPARE_ESTIMATE_SAMPLES = 10;

/**
 * How long a GENERATING comparison may sit without a task before a read
 * treats it as failed (the row is written before its task, as for views).
 */
export const COMPARE_ENQUEUE_GRACE_MS = 10 * 60_000;

export interface ReviewViewCompareTaskPayload {
  comparisonId: string;
  fromViewId: string;
  toViewId: string;
}

export function isReviewViewCompareTask(task: Pick<Task, "trigger">): boolean {
  return task.trigger === "MR_REVIEW_VIEW_COMPARE";
}

export function reviewViewCompareTaskPayloadOf(payload: unknown): ReviewViewCompareTaskPayload | undefined {
  if (!isRecord(payload) || !isRecord(payload[REVIEW_VIEW_COMPARE_PAYLOAD_KEY])) {
    return undefined;
  }
  const raw = payload[REVIEW_VIEW_COMPARE_PAYLOAD_KEY];
  const { comparisonId, fromViewId, toViewId } = raw;
  return typeof comparisonId === "string" && comparisonId &&
      typeof fromViewId === "string" && fromViewId &&
      typeof toViewId === "string" && toViewId
    ? { comparisonId, fromViewId, toViewId }
    : undefined;
}

// ---------------------------------------------------------------------------
// Request: POST /api/review-views/:id/compare/explanations
// ---------------------------------------------------------------------------

export type CompareExplanationRequestResult =
  | { kind: "existing"; comparison: ReviewViewComparisonRecord }
  | { kind: "queued"; comparison: ReviewViewComparisonRecord; task: Task }
  | { kind: "refused"; status: 400 | 403 | 409; error: string; message: string };

/**
 * Why the explanation cannot be asked for, or undefined when it can: `to`
 * must be of the lifecycle generation that is still OPEN (`from` may be of an
 * earlier one, §18.3.2), both must be organized, and the project must still get review views (§14.8).
 */
export async function compareExplanationRefusal(
  deps: { store: CompareTaskStore; config: AppConfig },
  from: ReviewViewRecord,
  to: ReviewViewRecord,
  project: { id: number; pathWithNamespace: string } | undefined,
): Promise<Extract<CompareExplanationRequestResult, { kind: "refused" }> | undefined> {
  if (!comparableView(from) || !comparableView(to)) {
    return { kind: "refused", status: 409, error: "review_view_not_comparable", message: "两个版本都需要已整理完成的视图" };
  }
  const lifecycle = await deps.store.getMergeRequestLifecycle(to.projectId, to.mergeRequestIid);
  // `from` may be of an earlier, closed generation (§18.3.2); only the newer side must be of the open one.
  if (to.status === "CLOSED" || lifecycle?.status !== "OPEN" || lifecycle.generation !== to.generation) {
    return { kind: "refused", status: 409, error: "review_view_closed", message: "MR 已关闭，对比只读" };
  }
  if (!project) {
    return { kind: "refused", status: 409, error: "review_task_unavailable", message: "原任务已被清理，无法生成说明" };
  }
  const decision = await decideProjectReviewView(deps, project);
  if (!decision.enabled) {
    return { kind: "refused", status: 409, error: "review_view_disabled", message: "本项目未开启审查视图" };
  }
  return undefined;
}

/**
 * Asks for the explanation of `from` → `to`: a READY (or still running)
 * comparison is returned as it is; a FAILED one, or none, gets a new task.
 * The caller has checked access (Developer+) and `compareExplanationRefusal`.
 */
export async function requestCompareExplanation(input: {
  store: CompareTaskStore;
  /** 建任务与建任务日志经任务入队端口（M7b）。 */
  tasks: ReviewViewTasks;
  from: ReviewViewRecord;
  to: ReviewViewRecord;
  /** The task the new one copies its project, MR and agent from. */
  sourceTask: Task;
  actor?: ActorIdentity;
  triggeredByUserId?: number;
}): Promise<CompareExplanationRequestResult> {
  const { store, from, to } = input;
  const created = await store.createReviewViewComparison({
    projectId: to.projectId,
    mergeRequestIid: to.mergeRequestIid,
    fromViewId: from.id,
    toViewId: to.id,
    kind: "manual",
    status: "GENERATING",
    ...(input.triggeredByUserId !== undefined ? { triggeredByUserId: input.triggeredByUserId } : {}),
  });
  let comparison = await settleStaleComparison(store, created.comparison);
  if (!created.created) {
    if (comparison.status === "READY" || comparison.status === "GENERATING" || comparison.status === "CLOSED") {
      return { kind: "existing", comparison };
    }
    // FAILED: asked again, by whoever asks now.
    const reset = await store.updateReviewViewComparison(comparison.id, {
      status: "GENERATING",
      statusReason: null,
      taskId: null,
      tokens: null,
      content: null,
      validation: null,
      readyAt: null,
      triggeredByUserId: input.triggeredByUserId ?? null,
    }, { statuses: ["FAILED"] });
    if (!reset) {
      const current = await store.getReviewViewComparison(comparison.id);
      return { kind: "existing", comparison: current ?? comparison };
    }
    comparison = reset;
  }
  const task = await createReviewViewTaskOrRefusal(input.tasks, compareTaskInput({ ...input, comparison }));
  if ("refused" in task) {
    // Phase 2 2.0 E2b-2: the routed runner environment does not support it; the row says why instead of waiting for a task.
    await store.updateReviewViewComparison(comparison.id, { status: "FAILED", statusReason: task.refused }, { statuses: ["GENERATING"], taskId: null });
    return { kind: "refused", status: 409, error: "runner_environment_unsupported", message: task.refused };
  }
  if (!task.created) {
    await store.updateReviewViewComparison(comparison.id, {
      status: "FAILED",
      statusReason: `说明任务未能创建：已有任务 ${task.task.id}`,
    }, { statuses: ["GENERATING"], taskId: null });
    return { kind: "refused", status: 409, error: "review_view_compare_busy", message: `已有说明任务 ${task.task.id}` };
  }
  const bound = await store.updateReviewViewComparison(comparison.id, { taskId: task.task.id }, { statuses: ["GENERATING"], taskId: null });
  if (!bound) {
    await store.updateTaskIfStatus(task.task.id, "PENDING", {
      status: "CANCELLED",
      completedAt: new Date().toISOString(),
      errorMessage: "Review view comparison is no longer waiting for a task",
    });
    const current = await store.getReviewViewComparison(comparison.id);
    return { kind: "existing", comparison: current ?? comparison };
  }
  await input.tasks.addLog(task.task.id, `Review view comparison ${comparison.id} (${from.id} → ${to.id}) task created`);
  return { kind: "queued", comparison: bound, task: task.task };
}

function compareTaskInput(input: {
  comparison: ReviewViewComparisonRecord;
  from: ReviewViewRecord;
  to: ReviewViewRecord;
  sourceTask: Task;
  actor?: ActorIdentity;
}): ReviewViewTaskInput {
  const { comparison, to, sourceTask } = input;
  return {
    trigger: "MR_REVIEW_VIEW_COMPARE",
    project: sourceTask.project,
    ...(sourceTask.mergeRequest ? { mergeRequest: sourceTask.mergeRequest } : {}),
    agent: sourceTask.agent,
    payload: {
      [REVIEW_VIEW_COMPARE_PAYLOAD_KEY]: {
        comparisonId: comparison.id,
        fromViewId: input.from.id,
        toViewId: to.id,
      } satisfies ReviewViewCompareTaskPayload,
    },
    // The newer version's head: evidence is verified there (§15.3.4).
    headSha: to.headSha,
    lastReviewedSha: to.headSha,
    generation: to.generation,
    dedupeSuffix: `compare:${comparison.id}:${randomUUID()}`,
    ...(input.actor ? { triggerActor: input.actor } : {}),
  };
}

// ---------------------------------------------------------------------------
// The MR_REVIEW_VIEW_COMPARE task
// ---------------------------------------------------------------------------

export interface PreparedCompareExplanationRun {
  comparison: ReviewViewComparisonRecord;
  from: ReviewViewRecord;
  to: ReviewViewRecord;
  input: CompareExplanationInput;
  workspacePath: string;
  verifier: ReviewViewVerifier;
  trustedBare?: boolean;
}

/**
 * Loads the comparison this task is bound to and both views, computes the
 * structural difference and the range-diff from the stored snapshots, and
 * writes `compare.json` into the MR workspace.
 */
export async function prepareCompareExplanationRun(input: {
  store: CompareTaskStore;
  task: Task;
  client?: ReviewViewGitLabClient;
  log?: (message: string) => Promise<unknown>;
  /** Injectable for tests. */
  verifier?: ReviewViewVerifier;
  /** Phase 2 2.3-4: the platform's agent input writer (AgentTaskContext.agentInputs); required, so a missing one fails the type check. */
  inputs: AgentInputWriter;
  /**
   * Phase 2 2.3-5a: the workspace this server reads with git (the platform's prepare `workspacePath`), never
   * `task.workspacePath`. Absent means no prepared workspace, refused as before; no fallback to the task's own path.
   */
  workspacePath: string | undefined;
  trustedBare?: boolean;
}): Promise<PreparedCompareExplanationRun> {
  const { store, task, workspacePath } = input;
  const payload = reviewViewCompareTaskPayloadOf(task.payload);
  if (!payload) {
    throw new Error("Review view comparison task payload is missing");
  }
  if (!workspacePath || !task.mergeRequest) {
    throw new Error("Review view comparison task has no prepared merge request workspace");
  }
  const comparison = await store.getReviewViewComparison(payload.comparisonId);
  if (!comparison || comparison.status !== "GENERATING" || comparison.taskId !== task.id) {
    throw new Error(`Review view comparison ${payload.comparisonId} is no longer waiting for this task`);
  }
  const [from, to] = await Promise.all([store.getReviewView(comparison.fromViewId), store.getReviewView(comparison.toViewId)]);
  const fromView = from ? comparableView(from) : undefined;
  const toView = to ? comparableView(to) : undefined;
  if (!from || !to || !fromView || !toView) {
    throw new Error("One of the compared review views is gone or has no content");
  }
  if (input.trustedBare && (task.headSha !== to.headSha || task.generation !== to.generation ||
    [from, to].some(view => view.projectId !== task.project.id || view.mergeRequestIid !== task.mergeRequest!.iid))) {
    throw new Error("Native review view comparison no longer matches its project and newer view");
  }
  // §18.3.2: the two sides may be of different generations; each counts within its own.
  const versions = new Map(reviewViewVersions(await store.listReviewViews({
    projectId: to.projectId,
    mergeRequestIid: to.mergeRequestIid,
    generation: "all",
  })).map((version) => [version.id, version.version]));
  const compareInput: CompareExplanationInput = {
    from: {
      viewId: from.id,
      generation: from.generation,
      version: versions.get(from.id) ?? 0,
      headSha: from.headSha,
      batch: fromView.view.batch,
      units: compareUnitBriefs(fromView.view),
    },
    to: {
      viewId: to.id,
      generation: to.generation,
      version: versions.get(to.id) ?? 0,
      headSha: to.headSha,
      batch: toView.view.batch,
      units: compareUnitBriefs(toView.view),
    },
    structural: structuralDiff(fromView, toView),
    rangeDiff: rangeDiff(fromView.diff, toView.diff),
  };
  await writeReviewViewCompareInput(input.inputs, compareInput);
  const verifier = input.verifier ?? createGitReviewViewVerifier({
    cwd: workspacePath,
    trustedBare: input.trustedBare,
    headSha: to.headSha,
    findingCount: 0,
    ticket: (await collectTicketContext(task, input.client, input.log)).ticket,
  });
  return { comparison, from, to, input: compareInput, workspacePath, verifier, trustedBare: input.trustedBare };
}

/**
 * Settles the comparison from the task's output: READY with the checked
 * explanation and the task's tokens, or FAILED with the reason. Returns the
 * status written, or undefined when the row was no longer this task's.
 */
export async function finalizeCompareExplanationRun(input: {
  store: CompareTaskStore;
  task: Pick<Task, "id">;
  prepared: PreparedCompareExplanationRun;
  logs: Array<Pick<AgentLog, "message" | "stream" | "timestamp">>;
  now?: () => Date;
  runOwner?: string;
}): Promise<{ status: "READY" | "FAILED"; reason?: string } | undefined> {
  const { prepared } = input;
  if (prepared.trustedBare && !input.runOwner) return undefined;
  const finalMessage = finalAssistantMessage(parseAgentTranscript(input.logs)) ?? "";
  const tokens = parseAgentTokenUsage(input.logs).total.totalTokens;
  const unitIds = new Set([...prepared.input.from.units, ...prepared.input.to.units].map((unit) => unit.unitId));
  const result = await normalizeCompareExplanation({
    finalMessage,
    unitIds,
    diff: prepared.to.diff!,
    verifier: prepared.verifier,
  });
  const guard = { statuses: ["GENERATING" as const], taskId: input.task.id,
    ...(prepared.trustedBare ? { liveRunOwner: input.runOwner } : {}) };
  if (!result.ok) {
    const updated = await input.store.updateReviewViewComparison(prepared.comparison.id, {
      status: "FAILED",
      statusReason: result.reason,
      tokens,
    }, guard);
    return updated ? { status: "FAILED", reason: result.reason } : undefined;
  }
  const updated = await input.store.updateReviewViewComparison(prepared.comparison.id, {
    status: "READY",
    statusReason: null,
    tokens,
    content: result.explanation,
    validation: result.validation,
    readyAt: (input.now ?? (() => new Date()))().toISOString(),
  }, guard);
  return updated ? { status: "READY" } : undefined;
}

/** The task ended without finishing its row: FAILED with the reason, if the row is still its own. */
export async function failCompareExplanationRun(
  store: CompareTaskStore,
  task: Pick<Task, "id" | "payload">,
  reason: string,
): Promise<boolean> {
  const comparisonId = reviewViewCompareTaskPayloadOf(task.payload)?.comparisonId;
  if (!comparisonId) return false;
  const updated = await store.updateReviewViewComparison(
    comparisonId,
    { status: "FAILED", statusReason: reason },
    { statuses: ["GENERATING"], taskId: task.id },
  );
  return Boolean(updated);
}

// ---------------------------------------------------------------------------
// Read side
// ---------------------------------------------------------------------------

/**
 * A GENERATING comparison whose task ended without finishing it (cancelled,
 * crashed, never enqueued) reads as FAILED, and is written so: otherwise it
 * would say "生成中" forever and could not be asked for again.
 */
export async function settleStaleComparison(
  store: CompareTaskStore,
  comparison: ReviewViewComparisonRecord,
  now: Date = new Date(),
): Promise<ReviewViewComparisonRecord> {
  if (comparison.status !== "GENERATING") {
    return comparison;
  }
  let reason: string | undefined;
  if (comparison.taskId) {
    const task = await store.getTask(comparison.taskId);
    if (!task) {
      reason = "对比任务已不存在。";
    } else if (task.status !== "PENDING" && task.status !== "RUNNING") {
      reason = `对比任务已结束（${task.status}）${task.errorMessage ? `：${task.errorMessage}` : ""}`;
    }
  } else if (now.getTime() - new Date(comparison.updatedAt).getTime() > COMPARE_ENQUEUE_GRACE_MS) {
    reason = "对比任务未能入队。";
  }
  if (!reason) {
    return comparison;
  }
  const settled = await store.updateReviewViewComparison(
    comparison.id,
    { status: "FAILED", statusReason: reason },
    { statuses: ["GENERATING"], taskId: comparison.taskId ?? null },
  );
  return settled ?? (await store.getReviewViewComparison(comparison.id)) ?? comparison;
}

/** §15.3.2 `ReviewViewResponse.previousComparison`: the newest auto comparison into this view. */
export async function previousComparisonOf(
  store: CompareTaskStore,
  view: Pick<ReviewViewRecord, "id">,
): Promise<ReviewViewPreviousComparison | undefined> {
  const [latest] = await store.listReviewViewComparisons({ toViewId: view.id, kind: "auto", limit: 1 });
  if (!latest) return undefined;
  const comparison = await settleStaleComparison(store, latest);
  const from = await store.getReviewView(comparison.fromViewId);
  const content = isAutoContent(comparison.content) ? comparison.content : { items: [], evidence: [] };
  return {
    comparisonId: comparison.id,
    fromViewId: comparison.fromViewId,
    fromHeadSha: from?.headSha ?? "",
    status: comparison.status,
    ...(comparison.statusReason ? { statusReason: comparison.statusReason } : {}),
    tokens: comparison.tokens ?? null,
    items: content.items,
    evidence: content.evidence,
    counts: previousItemCounts(content.items),
  };
}

/** `ReviewViewCompareResponse.comparison`; the trigger's name comes from its task when that is still there. */
export async function comparisonMetaOf(
  store: CompareTaskStore,
  comparison: ReviewViewComparisonRecord,
): Promise<ReviewViewComparisonMeta> {
  const task = comparison.taskId ? await store.getTask(comparison.taskId) : undefined;
  const actor = task?.triggerActor;
  return {
    id: comparison.id,
    kind: comparison.kind,
    status: comparison.status,
    ...(comparison.statusReason ? { statusReason: comparison.statusReason } : {}),
    taskId: comparison.taskId ?? null,
    triggeredBy: comparison.triggeredByUserId !== undefined
      ? {
        userId: comparison.triggeredByUserId,
        ...(actor?.username ? { username: actor.username } : {}),
        ...(actor?.name ? { name: actor.name } : {}),
      }
      : null,
    tokens: comparison.tokens ?? null,
    createdAt: comparison.createdAt,
    readyAt: comparison.readyAt ?? null,
  };
}

export function explanationOf(comparison: ReviewViewComparisonRecord | undefined): ReviewViewCompareExplanation | undefined {
  if (comparison?.status !== "READY" && comparison?.status !== "CLOSED") return undefined;
  const content = comparison.content;
  return isRecord(content) && typeof content["summary"] === "string" && Array.isArray(content["items"])
    ? content as unknown as ReviewViewCompareExplanation
    : undefined;
}

/**
 * §15.9-7: the median tokens of the project's last `COMPARE_ESTIMATE_SAMPLES`
 * finished explanations; null when the project has none — no estimate is
 * made from other projects or from nothing.
 */
export async function compareExplanationEstimate(
  store: CompareTaskStore,
  projectId: number,
): Promise<{ tokens: number | null; samples: number }> {
  const recent = await store.listReviewViewComparisons({
    projectId,
    kind: "manual",
    statuses: ["READY", "CLOSED"],
    withTokens: true,
    limit: COMPARE_ESTIMATE_SAMPLES,
  });
  const tokens = recent.map((comparison) => comparison.tokens!).filter((value) => value > 0).sort((left, right) => left - right);
  if (tokens.length === 0) {
    return { tokens: null, samples: 0 };
  }
  const middle = Math.floor(tokens.length / 2);
  const median = tokens.length % 2 === 1 ? tokens[middle]! : Math.round((tokens[middle - 1]! + tokens[middle]!) / 2);
  return { tokens: median, samples: tokens.length };
}

function isAutoContent(value: unknown): value is ReviewViewAutoComparisonContent {
  return isRecord(value) && Array.isArray(value["items"]) && Array.isArray(value["evidence"]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
