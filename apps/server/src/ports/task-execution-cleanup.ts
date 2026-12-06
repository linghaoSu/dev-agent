import type { SecretRedactor } from "@ci-agent/shared";

export interface TaskExecutionCleanup {
  listTerminalCleanupTasks(): Promise<string[]>;
  /** Settle the saved terminal execution under the backend's cleanup claim. */
  cleanupTerminalExecution(input: { taskId: string; redactor: SecretRedactor }): Promise<"not-claimed" | "no-reservation" | "released">;
}
