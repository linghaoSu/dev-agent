import { createHash } from "node:crypto";
import {
  executionFailureCategories, executionFailureStages, reviewModelFailure, reviewModelFailureMessages,
  type Task, type TaskExecutionEvidence, type TaskExecutionFailure,
} from "@ci-agent/shared";
import type { AuditEvent } from "./store.ts";
import { isPinnedSubstrateReview } from "./runner-route.ts";
import { readPublishedRebase } from "./runtime/substrate/rebase-publication.ts";
import { readPublishedSubstrateApprovedMr } from "./runtime/substrate/approved-mr-publication.ts";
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

export function executionFailure(stage: Stage | "model-access" | "model-unavailable",
  exitCode?: number, category: Category = stage): TaskExecutionFailure {
  return {
    stage: stage === "model-access" || stage === "model-unavailable" ? "model" : stage,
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
export function dockerExitFailure(exitCode: number, tail: readonly string[], hint?: string): TaskExecutionFailure {
  if (isRunnerInfrastructureExitCode(exitCode)) return executionFailure("runner-start", exitCode);
  for (let i = tail.length - 1; i >= 0; i--) {
    const line = tail[i];
    if (!line.includes("turn.")) continue;
    try {
      const event = JSON.parse(line);
      if (event?.type === "turn.completed") return executionFailure("process", exitCode);
      if (event?.type === "turn.failed") return executionFailure(reviewModelFailure(event.error?.message) ?? "model", exitCode);
    } catch { /* CLI output can include plain text. */ }
  }
  const known = executionFailureCategories.find(value =>
    (value === "model-access" || value === "model-unavailable") && reviewModelFailureMessages[value] === hint);
  return executionFailure(hint ? "model" : "process", exitCode, known ?? reviewModelFailure(hint));
}

/** The store returns events oldest first. A route, a staged input and a container name are not receipts. */
export function taskExecutionEvidence(task: Task | Pick<Task, "id" | "project">, events: readonly AuditEvent[]): TaskExecutionEvidence {
  const execution: TaskExecutionEvidence = { backend: "unknown" };
  if ("trigger" in task && task.reportableHeadSha && task.generation === task.reportableGeneration) {
    const head = task.trigger === "CI_COMMITS" || (task.trigger === "CI_REBASE" && isPinnedSubstrateReview(task))
      ? readPublishedRebase(task)?.candidateSha
      : task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" && isPinnedSubstrateReview(task)
        ? readPublishedSubstrateApprovedMr(task)?.headSha : undefined;
    if (head === task.reportableHeadSha) execution.publishedHeadSha = head;
  }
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
  return execution;
}
