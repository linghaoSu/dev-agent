import assert from "node:assert/strict";
import type { Task } from "@ci-agent/shared";

export function assertRecoveredReviewOutcome({ task, taskId, headSha, originalExitCode, reportCount }: {
  task: Pick<Task, "id" | "status" | "headSha" | "reportStatus"> | undefined;
  taskId: string;
  headSha: string;
  originalExitCode: number | null | undefined;
  reportCount: number;
}) {
  assert(task, "The recovered review task must still exist");
  assert.equal(task.id, taskId, "Recovery must finish the original review task");
  assert.equal(task.headSha, headSha, "Recovery must report the pinned commit");
  assert.equal(originalExitCode, 0, "The original process must exit successfully");
  assert.equal(task.status, "COMPLETED");
  assert.equal(task.reportStatus, "REPORTED");
  assert.equal(reportCount, 1, "Recovery must publish one completed review");
}
