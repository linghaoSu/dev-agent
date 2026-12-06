import type { AxClient, AxTask } from "@ci-agent/runner/src/ax/client.ts";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import type { AxExecutionIdentity, SecretRedactor, Task } from "@ci-agent/shared";
import type { PrismaClient } from "@prisma/client";
import type { CredentialInjection } from "../../credential-injection.ts";
import type { ControlledTaskExecution } from "../../ports/controlled-task-execution.ts";
import type { PreparedProjectPlatformInputs } from "../../ports/project-platform-input.ts";
import type { TaskExecutionCancellation } from "../../ports/task-execution-cancellation.ts";
import type { TaskExecutionCleanup } from "../../ports/task-execution-cleanup.ts";
import type { TaskExecutionFilePreparation } from "../../ports/task-execution-files.ts";
import type { SavedTaskExecutionRecovery } from "../../ports/task-execution-recovery.ts";
import type { TaskExecutionStart, TaskExecutionStartInput } from "../../ports/task-execution-start.ts";
import type { AxControlledBackendStopAdapter } from "./task/ax-controlled-backend-stop.ts";
import type { AxTaskWorkspaceContext } from "./workspace/ax-task-workspace.ts";
import type { AxWorkspaceInput, AxWorkspaceOperation } from "./workspace/ax-workspace-types.ts";

export interface AxTaskExecutionStartInput extends TaskExecutionStartInput {
  stage: string;
  injection?: CredentialInjection;
  privateFiles?: Array<{ path: string; content: Buffer | string; executable?: boolean }>;
  resumeExecution?: AxExecutionIdentity;
  evidenceOnly?: true;
  tokenPhase?: string;
  withheldSecrets: readonly string[];
  redactor: SecretRedactor;
  onFinalizing?: () => void;
  onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
  onBrowserCleanupError: (message: string) => void;
}

/** AX implementation of the Worker lifecycle ports, including its Guest and sandbox bindings. */
export type WorkerAxRuntime = TaskExecutionCancellation & SavedTaskExecutionRecovery & TaskExecutionCleanup & TaskExecutionStart<AxTaskExecutionStartInput> & {
  guest: AxGuestClient;
  db: PrismaClient;
  client: Pick<AxClient, "ensureTask" | "resumeTask" | "waitForReady" | "getTask" | "suspendTask" | "deleteTask">;
  atespace: string;
  image: string;
  workerOptIn?: string;
  resources?: AxTask["spec"]["resources"];
  prepareTaskFiles: TaskExecutionFilePreparation["prepareTaskFiles"];
  prepareProjectInputs?(input: {
    task: Task;
    runOwner: string;
    signal: AbortSignal;
    redactor: SecretRedactor;
    beforeExecution: () => void;
  }): Promise<PreparedProjectPlatformInputs>;
  workspaceConfig: AxWorkspaceInput["config"];
  timeoutMs: number;
  backendStop?: AxControlledBackendStopAdapter;
  controlled?: ControlledTaskExecution;
};

/** Run a stage against the saved task workspace without the global GitLab token. */
export async function operateAxWorkerWorkspace(
  runtime: Pick<WorkerAxRuntime, "db" | "guest" | "workspaceConfig" | "timeoutMs">,
  input: {
    store: AxTaskWorkspaceContext["store"];
    task: Task;
    runOwner: string;
    stage: string;
    redactor: SecretRedactor;
    signal?: AbortSignal;
  },
  operation: AxWorkspaceOperation,
) {
  const { taskAxSandboxRef } = await import("./task/sandbox.ts");
  const { operateTaskAxWorkspace } = await import("./workspace/ax-task-workspace.ts");
  const { store, task, runOwner, stage, redactor, signal } = input;
  return operateTaskAxWorkspace({
    store, taskId: task.id, taskRef: taskAxSandboxRef(task), runOwner, stage, redactor, signal,
    db: runtime.db, guest: runtime.guest, timeoutMs: runtime.timeoutMs,
    config: { ...runtime.workspaceConfig, gitlabToken: "" },
  }, operation);
}
