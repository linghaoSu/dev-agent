/** The current claim may resume, or a different execution must release its reservation first. */
export class TaskExecutionPendingError extends Error {
  constructor(message: string, cause: unknown, readonly reason: "recovery" | "occupancy") {
    super(message, { cause });
  }
}

export function isTaskExecutionOccupancyWait(error: unknown): boolean {
  return error instanceof TaskExecutionPendingError && error.reason === "occupancy";
}
