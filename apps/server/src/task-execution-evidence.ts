import { createHash } from "node:crypto";
import {
  executionFailureCategories, executionFailureStages, isAgyPlanFailure, reviewModelFailure, reviewModelFailureMessages,
  type AgyPlanFailure,
  type Task, type TaskEffectEvidence, type TaskExecutionEvidence, type TaskExecutionFailure,
} from "@ci-agent/shared";
import { isAgyPatchTask } from "./agy-mr-patch.ts";
import { planHash } from "./plan-artifacts.ts";
import type { AuditEvent, TaskStore } from "./store.ts";
import { isPinnedSubstrateReview, savedRunnerRoute } from "./runner-route.ts";
import { readPlanArchive } from "./runtime/substrate/approved-implementation.ts";
import { readCommitsPublication, readPublishedRebase } from "./runtime/substrate/rebase-publication.ts";
import { readDockerMrPublication } from "./runtime/docker/approved-mr.ts";
import { readSubstrateMrPublication } from "./runtime/substrate/approved-mr-publication.ts";
import { isNativeDirectMr } from "./runtime/substrate/direct-implementation.ts";
import { readTaskBranchHead } from "./worker-support/branch-readback.ts";
import { readFixPreviewReceipt } from "./worker-support/fix-preview.ts";
import { isRunnerInfrastructureExitCode } from "./worker-support/misc.ts";

type Stage = TaskExecutionFailure["stage"];
type Category = TaskExecutionFailure["category"];
export interface ObservedRun {
  backend: "docker" | "substrate";
  runId: string;
}

// Called only for an observed process exit or a verified Actor receipt. Neither
// the Worker lease nor the Actor UID belongs in an operator-visible record.
export function observedRun(backend: ObservedRun["backend"], taskId: string, ...identity: string[]): ObservedRun {
  const runId = createHash("sha256").update(JSON.stringify([backend, taskId, ...identity])).digest("hex");
  return { backend, runId };
}

export function executionFailure(stage: Stage | "model-access" | "model-unavailable" | AgyPlanFailure,
  exitCode?: number, category: Category = stage): TaskExecutionFailure {
  return {
    stage: isAgyPlanFailure(stage) ? "process" : stage === "model-access" || stage === "model-unavailable" ? "model" : stage,
    category,
    ...(exitCode !== undefined && Number.isInteger(exitCode) && exitCode > 0 && exitCode <= 255 && { exitCode }),
  };
}

/** Keep the original error for the Worker's existing retry, cancellation and redaction paths. */
export class ExecutionPreparationError extends Error {
  readonly failure: TaskExecutionFailure;
  constructor(stage: "checkout" | "runner-start", cause: unknown, exitCode?: number, category?: "auth") {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    const code = (cause as { code?: unknown } | undefined)?.code;
    const systemCode = executionFailureCategories.find(value => value.startsWith("E") && value === code);
    this.failure = executionFailure(stage, exitCode, category ?? systemCode);
  }
}

/** Match the Manager's last terminal Codex event. Never persist its message. */
export function dockerExitFailure(exitCode: number, tail: readonly string[], hint?: string, agyIssuePlan = false): TaskExecutionFailure {
  if (isRunnerInfrastructureExitCode(exitCode)) return executionFailure("runner-start", exitCode);
  for (let i = tail.length - 1; i >= 0; i--) {
    const line = tail[i];
    if (!line.includes("turn.")) continue;
    try {
      const event = JSON.parse(line);
      if (event?.type === "turn.completed") return executionFailure("process", exitCode);
      if (event?.type === "turn.failed") {
        if (agyIssuePlan && isAgyPlanFailure(event.error?.code)) return executionFailure(event.error.code, exitCode);
        return executionFailure(reviewModelFailure(event.error?.message) ?? "model", exitCode);
      }
    } catch { /* CLI output can include plain text. */ }
  }
  const known = executionFailureCategories.find(value =>
    (value === "model-access" || value === "model-unavailable") && reviewModelFailureMessages[value] === hint);
  return executionFailure(hint ? "model" : "process", exitCode, known ?? reviewModelFailure(hint));
}

const gitSha = /^[a-f0-9]{40}$/;

/** Read only an authorized task's own archive, never a path from its payload. */
export async function readTaskPlanEffect(task: Task, store: Pick<TaskStore,
  "getIssuePlanArtifactForTask" | "getMergeRequestPlanArtifactForTask">): Promise<TaskEffectEvidence | undefined> {
  const artifact = task.trigger === "MR_FIX_PLAN" || task.trigger === "MR_FIX_PLAN_REVISED"
    ? await store.getMergeRequestPlanArtifactForTask(task.id)
    : task.trigger === "ISSUE_ASSIGNED_PLAN" || task.trigger === "ISSUE_PLAN_REVISED"
      ? await store.getIssuePlanArtifactForTask(task.id) : undefined;
  if (!artifact || artifact.taskId !== task.id || artifact.projectId !== task.project.id) return;
  if ("mergeRequestIid" in artifact) {
    const mr = task.mergeRequest;
    if (!mr || artifact.mergeRequestIid !== mr.iid || artifact.headSha !== task.headSha || !gitSha.test(artifact.headSha)
      || artifact.generation !== (task.generation ?? 1) || artifact.sourceBranch !== mr.sourceBranch
      || artifact.targetBranch !== mr.targetBranch) return;
  } else if (task.mergeRequest || artifact.issueIid !== task.issue?.iid) return;
  const markdown = await readPlanArchive(artifact.sourcePath).catch(() => undefined);
  if (!markdown?.trim() || planHash(markdown) !== artifact.planHash) return;
  return { stage: "generated", source: "plan", ...("headSha" in artifact && { headSha: artifact.headSha }) };
}

function gitEffect(headSha: string, published: boolean): TaskEffectEvidence {
  return published ? { stage: "pushed", source: "source-branch", headSha } : { stage: "committed", source: "git", headSha };
}

/** Only the publisher, or the preview verifier after GitLab confirms an exact
 * MR head, source branch and nonempty diff, writes the receipts below. */
function readTaskWriteEffect(task: Task): TaskEffectEvidence | undefined {
  const native = isPinnedSubstrateReview(task);
  const route = savedRunnerRoute(task);
  if (route === "ax" || (native && route) || !task.headSha ||
    (task.reportableGeneration !== undefined && task.reportableGeneration !== task.generation)) return;
  const readback = readTaskBranchHead(task);
  if (readback) return gitEffect(readback, true);
  if (!task.mergeRequest || !task.generation) return;
  if (task.trigger === "CI_COMMITS" || (task.trigger === "CI_REBASE" && native)) {
    const publication = task.trigger === "CI_COMMITS" ? readCommitsPublication(task) : readPublishedRebase(task);
    if (publication && publication.candidateSha !== task.headSha) return gitEffect(publication.candidateSha, publication.published);
    return;
  }
  const approved = task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION";
  if ((!approved && !(native && isNativeDirectMr(task))) || !gitSha.test(task.headSha)) return;
  const publisher = native || isAgyPatchTask(task, "publish");
  const publication = publisher ? readSubstrateMrPublication(task) : readDockerMrPublication(task);
  if (publisher && (!publication || publication.headSha === task.headSha)) return;
  if (publication && !publication.published) return gitEffect(publication.headSha, false);
  const preview = approved ? readFixPreviewReceipt(task.id, task.payload) : undefined;
  const retry = (task.payload as { fixPreviewRetry?: { taskId?: unknown; sha?: unknown } } | undefined)?.fixPreviewRetry;
  const confirmed = retry?.taskId === task.id && typeof retry.sha === "string" && gitSha.test(retry.sha) ? retry.sha : undefined;
  const headSha = publication?.headSha ?? confirmed ?? preview?.data.sha;
  if (!headSha || headSha === task.headSha ||
      (task.reportableHeadSha && task.reportableHeadSha !== task.headSha && task.reportableHeadSha !== headSha)) return;
  if (preview?.verified && preview.data.sha === headSha && (!retry || confirmed === headSha)) {
    return { stage: "verified", source: "pipelineId" in preview.data ? "pipeline" : "playwright", headSha };
  }
  return gitEffect(headSha, true);
}

export function verifiedExecutionBackend(task: Task, execution: TaskExecutionEvidence) {
  const route = savedRunnerRoute(task);
  const { backend } = execution;
  if (!execution.runId || (backend !== "docker" && backend !== "substrate") ||
      (isPinnedSubstrateReview(task) && backend !== "substrate") || (route && route !== backend)) return;
  return backend;
}

/** The store returns events oldest first. A route, a staged input and a container name are not receipts. */
export function taskExecutionEvidence(task: Task | Pick<Task, "id" | "project">, events: readonly AuditEvent[]): TaskExecutionEvidence {
  const execution: TaskExecutionEvidence = { backend: "unknown" };
  for (const event of events) {
    if (event.source !== "system" || event.taskId !== task.id || event.projectId !== task.project.id) continue;
    if (event.action === "execution_receipt" && (event.result === "docker" || event.result === "substrate")
      && event.detail && /^[a-f0-9]{64}$/.test(event.detail)) {
      if (execution.backend !== "unknown" && execution.backend !== event.result) {
        execution.backend = "mixed";
        delete execution.runId;
      } else {
        execution.backend = event.result;
        execution.runId = event.detail;
      }
    }
    if (event.action === "execution_failure") {
      const stage = executionFailureStages.find(value => value === event.result);
      const parts = /^([a-zA-Z-]+)(?: \(exit (\d{1,3})\))?$/.exec(event.detail ?? "");
      const category = executionFailureCategories.find(value => value === parts?.[1]);
      if (stage && category) execution.failure = executionFailure(stage, Number(parts?.[2]), category);
    }
  }
  if ("trigger" in task && execution.backend !== "mixed") {
    const effect = readTaskWriteEffect(task);
    if (effect) {
      execution.effect = effect;
      if ((effect.stage === "pushed" || effect.stage === "verified") && task.reportableHeadSha === effect.headSha
        && task.generation === task.reportableGeneration) execution.publishedHeadSha = effect.headSha;
    }
  }
  return execution;
}
