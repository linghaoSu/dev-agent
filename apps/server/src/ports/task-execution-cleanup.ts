import type { SecretRedactor, Task } from "@ci-agent/shared";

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
}
