import type { Task } from "@ci-agent/shared";
import { axExecutionDirectory, isAxReadFileNotFoundError } from "@ci-agent/runner/src/ax/execution.ts";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import { sameAxExecution } from "./runtime/ax/execution/checkpoint.ts";
import { AX_WORKSPACE_ROOT } from "./ax-workspace.ts";
import { activePlaywrightPreviewLease, type PlaywrightPreviewFrameSource, type PlaywrightPreviewLease } from "./ports/playwright-preview.ts";
import { savedRunnerRoute } from "./runner-route.ts";
import type { TaskStore } from "./store.ts";

function browserExecution(task: Task | undefined, lease: Readonly<PlaywrightPreviewLease>) {
  if (!task || task.id !== lease.taskId || task.status !== "RUNNING" || task.privateReviewQuestion ||
      task.runOwner !== lease.runOwner || (task.generation ?? 1) !== lease.generation ||
      savedRunnerRoute(task) !== "ax") return;
  const checkpoint = task.runnerExecution;
  if (checkpoint?.backend !== "ax" || checkpoint.phase !== "running") return;
  const execution = checkpoint.execution;
  if (execution.playwright !== true || !/^agent-[a-f0-9]{64}$/.test(execution.executionId) ||
      execution.directory !== axExecutionDirectory(AX_WORKSPACE_ROOT, execution.executionId)) return;
  return execution;
}

export function createAxPlaywrightPreviewFrames(
  store: Pick<TaskStore, "getTask">,
  guest: Pick<AxGuestClient, "readFile">,
): PlaywrightPreviewFrameSource & { previewUrl(task: Task): string | undefined } {
  return {
    previewUrl(task) {
      const lease = activePlaywrightPreviewLease(task);
      if (lease && browserExecution(task, lease)) return `/web/tasks/${encodeURIComponent(task.id)}/playwright-preview`;
    },
    async latestFrame(lease, signal) {
      const execution = browserExecution(await store.getTask(lease.taskId), lease);
      if (!execution) return;
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        for await (const bytes of guest.readFile(execution.task, execution.directory + "/browser-artifacts/.live-frame.jpg", signal)) {
          size += bytes.length;
          if (size > 2 * 1024 * 1024) return;
          chunks.push(bytes);
        }
      } catch (error) {
        if (isAxReadFileNotFoundError(error)) return;
        throw error;
      }
      const current = browserExecution(await store.getTask(lease.taskId), lease);
      if (size && current && sameAxExecution(execution, current)) return { ...lease, jpeg: Buffer.concat(chunks, size) };
    },
  };
}
