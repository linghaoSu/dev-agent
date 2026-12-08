import type { SecretRedactor, Task } from "@ci-agent/shared";
import type { AxTerminalCleanupStatus } from "../store.ts";
import type { ControlledMrWriterReleaseGuard } from "../task-controlled-writer.ts";

export interface IssueWorkspaceCleanupInput {
  task: Task;
  runOwner: string;
  workspacePath: string;
  redactorFor: (secrets: string[]) => SecretRedactor;
  signal?: AbortSignal;
}

export interface TaskExecutionCleanup {
  /** Discard the workspace from the claimed Issue execution before terminal writeback. */
  discardIssueWorkspace(input: IssueWorkspaceCleanupInput): Promise<void>;
  /** Release the writer for this task attempt using its recorded postflight proof when required. */
  finishWorkspaceWriter(input: { taskId: string; runOwner: string; controlledMr?: ControlledMrWriterReleaseGuard }): Promise<void>;
  listTerminalCleanupTasks(): Promise<string[]>;
  /** Expire this exact terminal run claim before a separate cleanup owner can claim it. */
  expireOwnedTerminalClaim(input: { taskId: string; status: AxTerminalCleanupStatus; runOwner: string }): Promise<void>;
  /** Settle the saved terminal execution under the backend's cleanup claim. */
  cleanupTerminalExecution(input: { taskId: string; redactor: SecretRedactor }): Promise<"not-claimed" | "no-reservation" | "released">;
  /** Retire the task's separate browser publisher after execution has stopped. */
  retireTaskBrowserPublisher(taskId: string): Promise<void>;
}
