import type { Task } from "@ci-agent/shared";

export interface PlaywrightPreviewLease {
  taskId: string;
  generation: number;
  runOwner: string;
}

export interface PlaywrightPreviewFrame extends PlaywrightPreviewLease {
  jpeg: Buffer;
}

export interface PlaywrightPreviewFrameSource {
  /** Read an existing frame from the trusted publisher for this exact execution. */
  latestFrame(lease: Readonly<PlaywrightPreviewLease>, signal: AbortSignal): Promise<PlaywrightPreviewFrame | undefined>;
  stillCurrent?(frame: PlaywrightPreviewFrame): boolean;
}

export function activePlaywrightPreviewLease(task: Task | undefined): PlaywrightPreviewLease | undefined {
  if (!task || task.status !== "RUNNING" || task.privateReviewQuestion || !task.runOwner) return;
  const until = Date.parse(task.runClaimUntil ?? "");
  if (!Number.isFinite(until) || until <= Date.now()) return;
  return Object.freeze({ taskId: task.id, generation: task.generation ?? 1, runOwner: task.runOwner });
}
