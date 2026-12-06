export type TaskExecutionCancellationResult =
  | { status: "stopped" | "not-applicable" }
  | { status: "unconfirmed"; cause: unknown };

export interface TaskExecutionCancellation {
  /** Stop the process of this exact terminal checkpoint when the current row still authorizes it. */
  cancelSavedProcess(taskId: string, expectedRevision: number): Promise<TaskExecutionCancellationResult>;
}
