// Plan-chain helpers shared by the issue plan and merge request plan paths
// (plan revision context, the plan chain's agent, status-note takeover), moved
// verbatim out of the former http/helpers.ts (consolidation-plan-2026-11 §5 1.1).
import type { PlanRevisionContext } from "../context-reuse.ts";
import type { AppConfig } from "../config.ts";
import type { IssuePlanAction, TaskStore } from "../store.ts";
import type { ActorIdentity, AgentName, Task } from "@ci-agent/shared";
import type { PlanArtifact } from "./plan-archive.ts";

export function issueImplementationRetryDedupeSuffix(artifactId: string, previousTaskId: string): string {
  return `issue-implementation-retry:${JSON.stringify([artifactId, previousTaskId])}`;
}

// A transaction conflict may park a comment after task reservation but before
// approval. Resume only that unbound reservation, never a different plan or a
// later retry of the same plan. Bound approvals are handled by replayedPlanApproval.
export function canResumeApproval(task: Task, plan: PlanArtifact, noteId: string, actor: ActorIdentity | undefined): boolean {
  if (task.status !== "PENDING" || task.project.id !== plan.projectId || noteId === "unknown" || !actor ||
      task.approvalActor?.username !== actor.username || task.approvalActor.gitlabUserId !== actor.gitlabUserId) return false;
  const pin = (task.payload as { approvedPlan?: {
    artifactId?: string; planHash?: string; approvalNoteId?: string; retryOfTaskId?: string;
  } } | undefined)?.approvedPlan;
  if (pin?.artifactId !== plan.id || pin.planHash !== plan.planHash || pin.approvalNoteId !== noteId ||
      pin.retryOfTaskId !== plan.implementationTaskId) return false;
  if ("mergeRequestIid" in plan) {
    return task.mergeRequest?.iid === plan.mergeRequestIid && task.headSha === plan.headSha && task.generation === plan.generation;
  }
  return task.issue?.iid === plan.issueIid;
}

/** A GitLab approval belongs to the plan seen on first delivery, including a missing plan. */
export function replayedPlanApproval(
  latest: PlanArtifact,
  noteId: string,
  actions: Pick<IssuePlanAction, "source" | "action" | "artifactId" | "resultStatus" | "resultTaskId">[],
): Record<string, unknown> | undefined {
  const approvals = actions.filter(action => action.source === "gitlab" && action.action === "approve");
  if (approvals.some(action => action.artifactId !== latest.id)) return { status: "ignored", reason: "stale_plan" };
  const prior = approvals.find(action => action.resultTaskId && (action.resultStatus === "queued" || action.resultStatus === "duplicate"));
  const taskId = prior?.resultTaskId ?? (latest.approvalNoteId === noteId ? latest.implementationTaskId : undefined);
  if (taskId) return { status: "duplicate", taskId };
}

export async function taskPlanContext(
  store: TaskStore,
  task: Task,
  staleLifecycleReference: boolean,
): Promise<PlanRevisionContext> {
  const snapshot = await store.getLatestGitLabContextSnapshotForTask(task.id);
  return {
    source: "task",
    staleLifecycleReference,
    taskId: task.id,
    taskTrigger: task.trigger,
    taskStatus: task.status,
    contextCreatedAt: task.completedAt ?? task.startedAt ?? task.createdAt,
    taskCompletedAt: task.completedAt,
    taskErrorMessage: task.errorMessage,
    headSha: task.headSha,
    generation: task.generation,
    projectId: task.project.id,
    mergeRequestIid: task.mergeRequest?.iid,
    issueIid: task.issue?.iid,
    contextSnapshotId: snapshot?.contextSnapshotId,
    contextFetchedAt: snapshot?.contextFetchedAt,
  };
}

/**
 * The agent a plan follow-up (revision, approved implementation, retry) runs
 * on: the one that wrote the plan, so a default-agent switch in the console
 * does not change CLI, image and billing account mid-chain. Only when the plan
 * task is gone (retention) does the current default apply.
 */
export async function planChainAgent(
  store: Pick<TaskStore, "getTask">,
  artifact: { taskId: string } | undefined,
  config: Pick<AppConfig, "defaultAgent">,
): Promise<AgentName> {
  const planTask = artifact ? await store.getTask(artifact.taskId) : undefined;
  return planTask?.agent ?? config.defaultAgent;
}

interface PlanStatusNoteTakeover {
  statusNoteId: string | undefined;
  // Revert the suppression when the takeover ends up unused (reservation
  // conflict, duplicate approval, stale plan), so the old task's pending
  // terminal report can still reach its note.
  restore: () => Promise<void>;
}

const noopPlanStatusNoteTakeover: PlanStatusNoteTakeover = {
  statusNoteId: undefined,
  restore: async () => undefined,
};

export async function takePlanStatusNote(
  store: TaskStore,
  artifact: Pick<PlanArtifact, "taskId"> | undefined,
  options: {
    previousImplementationTask?: Task;
    enqueueReportRetry?: (taskId: string, delayMs: number) => Promise<void>;
  } = {},
): Promise<PlanStatusNoteTakeover> {
  const sourceTask = artifact && await store.getTask(artifact.taskId);
  const previousImplementationTask = options.previousImplementationTask;
  const statusNoteId = previousImplementationTask?.statusNoteId ?? sourceTask?.statusNoteId;
  if (!statusNoteId) {
    return noopPlanStatusNoteTakeover;
  }
  const suppressedTasks: Task[] = [];
  const restore = async (): Promise<void> => {
    for (const task of suppressedTasks) {
      const restored = await store.updateTaskIfReportState({
        id: task.id,
        reportStatus: "SUPPRESSED",
        reportAttempts: task.reportAttempts ?? 0,
        nextReportAt: undefined,
        patch: {
          reportStatus: task.reportStatus,
          nextReportAt: task.nextReportAt,
          lastReportError: task.lastReportError,
        },
      });
      if (restored && options.enqueueReportRetry) {
        // The queue entry may have fired (and no-oped) while suppressed;
        // re-enqueue so the restored report is picked up again.
        const dueAt = task.nextReportAt ? new Date(task.nextReportAt).getTime() : Number.NaN;
        const delayMs = Number.isFinite(dueAt) ? Math.max(0, dueAt - Date.now()) : 0;
        await options.enqueueReportRetry(task.id, delayMs).catch(() => undefined);
      }
    }
  };
  // Suppress leftover delayed reports that would overwrite the new task's
  // updates on the reused note — but only for tasks that actually share it;
  // a task reporting to a different note must keep its own writeback.
  const seenTaskIds = new Set<string>();
  for (const task of [previousImplementationTask, sourceTask]) {
    if (!task || task.statusNoteId !== statusNoteId || seenTaskIds.has(task.id)) {
      continue;
    }
    seenTaskIds.add(task.id);
    const outcome = await suppressPendingReportRetry(store, task);
    if (outcome === "suppressed") {
      suppressedTasks.push(task);
    } else if (outcome === "refused") {
      await restore();
      return noopPlanStatusNoteTakeover;
    }
  }
  return { statusNoteId, restore };
}

export async function attachReservedPlanStatusNote(
  store: TaskStore,
  artifact: Pick<PlanArtifact, "taskId"> | undefined,
  taskId: string,
  enqueueReportRetry: (taskId: string, delayMs: number) => Promise<void>,
): Promise<void> {
  const task = await store.getTask(taskId);
  if (task?.status !== "PENDING" || task.statusNoteId) return;
  const takeover = await takePlanStatusNote(store, artifact, { enqueueReportRetry });
  if (!takeover.statusNoteId) return;
  let attached = false;
  try {
    attached = Boolean(await store.updateTaskIfStatus(taskId, "PENDING", { statusNoteId: takeover.statusNoteId }));
  } finally {
    if (!attached) await takeover.restore();
  }
}

async function suppressPendingReportRetry(
  store: TaskStore,
  task: Task,
): Promise<"suppressed" | "not_needed" | "refused"> {
  // SENDING means a worker holds the claim with a write possibly already
  // in flight to GitLab; it cannot be suppressed, so refuse the takeover.
  if (task.reportStatus === "SENDING") {
    return "refused";
  }
  if (task.reportStatus !== "PENDING" && task.reportStatus !== "RETRY_SCHEDULED") {
    return "not_needed";
  }
  const suppressed = await store.updateTaskIfReportState({
    id: task.id,
    reportStatus: task.reportStatus,
    reportAttempts: task.reportAttempts ?? 0,
    nextReportAt: task.nextReportAt,
    patch: {
      reportStatus: "SUPPRESSED",
      nextReportAt: undefined,
      lastReportError: undefined,
    },
  });
  return suppressed ? "suppressed" : "refused";
}
