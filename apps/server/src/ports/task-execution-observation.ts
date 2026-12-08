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

export interface TaskExecutionFailureInput {
  task: Pick<Task, "id" | "status" | "payload" | "runnerExecution">;
  error: unknown;
}

export type TaskExecutionFailureObservation =
  | { status: "unclassified" | "unconfirmed" | "recovery-pending" | "occupancy-wait" }
  | { status: "refused"; reason: string };

export interface TaskExecutionObservation {
  /** Observe the evidence available to this backend without starting, stopping or finalizing execution. */
  observeExecutionFailure(input: TaskExecutionFailureInput): Promise<TaskExecutionFailureObservation>;
  /** An unavailable local workspace hook has no observation. Backend failures are thrown. */
  observeIssuePlanWorkspace(input: IssuePlanWorkspaceObservationInput): Promise<WorkspaceChangeSummary | undefined>;
}
