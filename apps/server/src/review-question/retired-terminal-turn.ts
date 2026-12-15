import type { Task } from "@ci-agent/shared";
import { isPinnedSubstrateReview } from "../runner-route.ts";
import type { TaskStore } from "../store.ts";
import { processTaskRunOwner, releaseProcessClaimPatch } from "../worker-support/misc.ts";

/** Retire only an available claim. A live worker keeps ownership until its lease expires. */
export async function retireTerminalTurnQuestion(task: Task,
  store: Pick<TaskStore, "claimProcessTask" | "updateTaskIfStatusAndRunOwner">): Promise<void> {
  const now = new Date();
  const runOwner = processTaskRunOwner();
  const claimed = await store.claimProcessTask({
    taskId: task.id, runOwner, now: now.toISOString(), claimUntil: new Date(now.getTime() + 240_000).toISOString(),
    workerPhase: "EXECUTING", substrateReview: isPinnedSubstrateReview(task),
  });
  if (claimed?.runOwner !== runOwner) return;
  await store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, {
    ...releaseProcessClaimPatch(), status: "FAILED", reportStatus: "SUPPRESSED",
    completedAt: new Date().toISOString(), errorMessage: "Approved terminal reply unavailable",
  });
}
