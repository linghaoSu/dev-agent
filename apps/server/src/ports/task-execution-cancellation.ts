export interface TaskExecutionCancellation {
  /** Stop the process of this exact terminal checkpoint. Return false if it no longer authorizes a stop. */
  cancelSavedProcess(taskId: string, expectedRevision: number): Promise<boolean>;
}
