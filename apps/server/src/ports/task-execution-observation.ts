import type { SecretRedactor, Task } from "@ci-agent/shared";
import type { WorkspaceChangeSummary } from "../workspace-changes.ts";

export interface IssuePlanWorkspaceObservationInput {
  task: Task;
  runOwner: string;
  workspacePath: string;
  preparedHeadSha: string;
  redactorFor: (secrets: string[]) => SecretRedactor;
  signal?: AbortSignal;
}

export interface TaskExecutionObservation {
  /** An unavailable local workspace hook has no observation. Backend failures are thrown. */
  observeIssuePlanWorkspace(input: IssuePlanWorkspaceObservationInput): Promise<WorkspaceChangeSummary | undefined>;
}
