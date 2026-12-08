import type { AxClient, AxTask, AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import { redactDeep, type AxExecutionIdentity, type SecretRedactor, type Task } from "@ci-agent/shared";
import type { PrismaClient } from "@prisma/client";
import type { CredentialInjection } from "../../credential-injection.ts";
import type { ControlledTaskExecution } from "../../ports/controlled-task-execution.ts";
import type { PreparedProjectPlatformInputs } from "../../ports/project-platform-input.ts";
import type { TaskExecutionCancellation } from "../../ports/task-execution-cancellation.ts";
import type { IssueWorkspaceCleanupInput, TaskExecutionCleanup } from "../../ports/task-execution-cleanup.ts";
import type { TaskExecutionFilePreparation } from "../../ports/task-execution-files.ts";
import type { IssuePlanWorkspaceObservationInput, TaskExecutionFailureInput, TaskExecutionFailureObservation,
  TaskExecutionObservation } from "../../ports/task-execution-observation.ts";
import type { SavedTaskExecutionRecovery } from "../../ports/task-execution-recovery.ts";
import type { TaskExecutionStart, TaskExecutionStartInput } from "../../ports/task-execution-start.ts";
import type { IssueWorkspacePreparation, IssueWorkspacePreparationInput, MergeRequestWorkspacePreparation,
  MergeRequestWorkspacePreparationInput } from "../../ports/task-workspace-preparation.ts";
import { isAxTerminalCleanupStatus, type TaskQueueStore, type TaskStore } from "../../store.ts";
import { workspaceBusyRetryDelayMs } from "../../workspace-busy.ts";
import type { PreparedWorkspace } from "../../workspace.ts";
import { isTaskExecutionOccupancyWait, TaskExecutionPendingError } from "../task-execution-pending.ts";
import { AX_WORKER_CAPACITY_WAIT_KEY, AxDeterministicRefusalError, readAxWorkerCapacityWait } from "./task/refusal.ts";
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

interface AxWorkspacePreparationContext {
  taskRef: AxTaskRef;
  redactorFor: (secrets: string[]) => SecretRedactor;
  signal?: AbortSignal;
}

interface AxTaskSandboxInput {
  taskId: string;
  runOwner: string;
  signal?: AbortSignal;
}

/** AX implementation of the Worker lifecycle ports, including its Guest and sandbox bindings. */
export type WorkerAxRuntime = TaskExecutionCancellation & SavedTaskExecutionRecovery & TaskExecutionCleanup &
  TaskExecutionObservation & TaskExecutionStart<AxTaskExecutionStartInput> &
  IssueWorkspacePreparation<IssueWorkspacePreparationInput & AxWorkspacePreparationContext> &
  MergeRequestWorkspacePreparation<MergeRequestWorkspacePreparationInput & AxWorkspacePreparationContext> & {
  guest: AxGuestClient;
  db: PrismaClient;
  client: Pick<AxClient, "ensureTask" | "resumeTask" | "waitForReady" | "getTask" | "suspendTask" | "deleteTask">;
  atespace: string;
  image: string;
  workerOptIn?: string;
  resources?: AxTask["spec"]["resources"];
  /** Provision or resume the saved task-owned sandbox before using its Guest. */
  ensureTaskSandbox(input: AxTaskSandboxInput): Promise<AxTaskRef>;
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

type AxWorkerCapacityWait =
  | { kind: "retry"; message: string; retryDelayMs: number }
  | { kind: "expired" }
  | { kind: "claim-lost" };

const CAPACITY_RETRY_INITIAL_MS = 15_000;

export async function ensureAxWorkerSandbox(
  runtime: Pick<WorkerAxRuntime, "client" | "atespace" | "image" | "workerOptIn" | "resources" | "timeoutMs">,
  store: Pick<TaskQueueStore, "getTask" | "updateTaskIfStatusAndRunOwner" | "setTaskPayloadKeyIfStatus">,
  input: AxTaskSandboxInput,
): Promise<AxTaskRef> {
  const { ensureTaskAxSandbox } = await import("./task/sandbox.ts");
  const { client, atespace, image, workerOptIn, resources, timeoutMs } = runtime;
  return ensureTaskAxSandbox({ ...input, store, client, atespace, image, workerOptIn, resources, timeoutMs,
    saveIncarnation: async binding => Boolean(await store.setTaskPayloadKeyIfStatus({ id: input.taskId, status: "RUNNING",
      liveRunOwner: input.runOwner, key: "runnerSandbox", value: binding })) });
}

/** Persist a confirmed admission wait under the current process claim. */
export async function deferAxWorkerCapacityWait(
  runtime: Pick<WorkerAxRuntime, "timeoutMs">,
  store: Pick<TaskQueueStore, "setTaskPayloadKeyIfStatus">,
  task: Pick<Task, "id" | "payload">,
  runOwner: string,
  message: string,
): Promise<AxWorkerCapacityWait> {
  const now = Date.now();
  const previous = readAxWorkerCapacityWait(task.payload);
  const wait = { deadlineMs: previous?.deadlineMs ?? now + runtime.timeoutMs, attempts: (previous?.attempts ?? 0) + 1 };
  const remaining = wait.deadlineMs - now;
  if (!(remaining > 0)) return { kind: "expired" };

  const saved = await store.setTaskPayloadKeyIfStatus({
    id: task.id, status: "RUNNING", runOwner, key: AX_WORKER_CAPACITY_WAIT_KEY, value: wait,
  }).catch(() => null);
  if (saved === null) {
    return {
      kind: "retry", message: "AX worker 容量等待记录暂未保存，任务尚未启动，将释放认领后重试。",
      retryDelayMs: Math.min(remaining, CAPACITY_RETRY_INITIAL_MS),
    };
  }
  if (!saved) return { kind: "claim-lost" };
  return {
    kind: "retry", message,
    retryDelayMs: Math.min(remaining, workspaceBusyRetryDelayMs(wait.attempts, {
      retryInitialMs: CAPACITY_RETRY_INITIAL_MS, retryMaxMs: 60_000,
    })),
  };
}

/** Renew on the database clock under the original, unexpired Worker claim. */
export async function renewAxWorkerClaim(
  runtime: Pick<WorkerAxRuntime, "db">,
  taskId: string,
  runOwner: string,
  durationMs: number,
): Promise<void> {
  const { databaseClock } = await import("../../prisma-store.ts");
  const now = await databaseClock(runtime.db);
  const renewed = await runtime.db.task.updateMany({
    where: { id: taskId, status: "RUNNING", runOwner, runClaimUntil: { gt: now } },
    data: { runClaimUntil: new Date(now.getTime() + durationMs) },
  });
  if (!renewed.count) throw new Error("AX process claim expired or ownership changed");
}

/** Judge a Task snapshot whose status and ownership the caller has checked. */
export async function isAxWorkerClaimLive(
  runtime: Pick<WorkerAxRuntime, "db">,
  task: Pick<Task, "runClaimUntil">,
): Promise<boolean> {
  const { databaseClock } = await import("../../prisma-store.ts");
  const now = await databaseClock(runtime.db);
  return Date.parse(task.runClaimUntil ?? "") > now.getTime();
}

/** Recovery keeps the provider assigned to the original sealed execution. */
export async function hasSealedAxWorkerExecution(
  runtime: Pick<WorkerAxRuntime, "db">,
  task: Pick<Task, "id" | "runnerExecution" | "payload">,
): Promise<boolean> {
  if (task.runnerExecution?.execution.executionId.startsWith("agent-") ||
      (task.payload as { axNativeResult?: unknown } | undefined)?.axNativeResult) return true;
  const reservations = runtime.db.axCredentialReservation;
  return typeof reservations?.findFirst === "function" &&
    Boolean(await reservations.findFirst({
      where: { taskId: task.id, executionJson: { path: ["executionId"], string_starts_with: "agent-" } },
      select: { key: true },
    }));
}

export async function observeAxWorkerExecutionFailure(
  runtime: Pick<WorkerAxRuntime, "db">,
  { task, error }: TaskExecutionFailureInput,
): Promise<TaskExecutionFailureObservation> {
  const checkpoint = task.runnerExecution;
  if (error instanceof AxDeterministicRefusalError && (!checkpoint || checkpoint.phase === "exited")) {
    return { status: "refused", reason: error.message };
  }
  if (isTaskExecutionOccupancyWait(error)) return { status: "occupancy-wait" };
  if (error instanceof TaskExecutionPendingError ||
      (error instanceof Error && "code" in error && error.code === "ax_agent_execution_pending") ||
      (checkpoint && checkpoint.phase !== "exited") ||
      (!checkpoint && (task.payload as { runnerSandbox?: unknown } | undefined)?.runnerSandbox)) {
    return { status: "recovery-pending" };
  }
  if (checkpoint?.phase !== "exited") return { status: "unclassified" };
  const reservations = runtime.db.axCredentialReservation;
  // After exit, an unavailable credential read still leaves the reservation unconfirmed.
  if (typeof reservations?.findFirst === "function" &&
      await reservations.findFirst({ where: { taskId: task.id }, select: { key: true } }).then(Boolean).catch(() => true)) {
    return { status: "recovery-pending" };
  }
  return { status: "unclassified" };
}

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

export async function observeAxIssuePlanWorkspace(
  runtime: Pick<WorkerAxRuntime, "db" | "guest" | "workspaceConfig" | "timeoutMs">,
  store: AxTaskWorkspaceContext["store"],
  input: IssuePlanWorkspaceObservationInput,
) {
  const { task, runOwner, signal, workspacePath, preparedHeadSha, redactorFor } = input;
  const redactor = await axIssueWorkspaceRedactor(runtime.guest, store, task, redactorFor);
  const result = await operateAxWorkerWorkspace(runtime, { store, task, runOwner, stage: "issue-changes", redactor, signal },
    { kind: "changes", workspacePath, preparedHeadSha });
  if (result.kind !== "changes") throw new Error("Invalid AX workspace operation receipt");
  return redactDeep(result.value, redactor);
}

export async function prepareAxWorkerWorkspace(
  runtime: Pick<WorkerAxRuntime, "guest" | "workspaceConfig" | "timeoutMs">,
  store: AxTaskWorkspaceContext["store"],
  { task, runOwner, taskRef, identity, redactorFor, signal }:
    (IssueWorkspacePreparationInput | MergeRequestWorkspacePreparationInput) & AxWorkspacePreparationContext,
): Promise<PreparedWorkspace> {
  const { prepareTaskAxWorkspace } = await import("./workspace/ax-task-workspace.ts");
  return prepareTaskAxWorkspace({
    store, guest: runtime.guest, taskRef, config: runtime.workspaceConfig,
    taskId: task.id, runOwner, stage: "prepare", timeoutMs: runtime.timeoutMs,
    redactor: redactorFor([runtime.workspaceConfig.gitlabToken]), signal, expectedHeadSha: task.headSha, identity,
  });
}

export async function discardAxIssueWorkspace(
  runtime: Pick<WorkerAxRuntime, "db" | "guest" | "workspaceConfig" | "timeoutMs">,
  store: AxTaskWorkspaceContext["store"],
  { task, runOwner, signal, workspacePath, redactorFor }: IssueWorkspaceCleanupInput,
): Promise<void> {
  const redactor = await axIssueWorkspaceRedactor(runtime.guest, store, task, redactorFor);
  await operateAxWorkerWorkspace(runtime, { store, task, runOwner, stage: "issue-discardIssue", redactor, signal },
    { kind: "discardIssue", workspacePath });
}

async function axIssueWorkspaceRedactor(
  guest: AxGuestClient,
  store: Pick<AxTaskWorkspaceContext["store"], "getTask">,
  task: Task,
  redactorFor: IssueWorkspaceCleanupInput["redactorFor"],
) {
  const { readAxMrAgentResult } = await import("./credentials/ax-credential-reservation.ts");
  const { readAxExecutionCredentialTokens } = await import("./credentials/ax-credential-refresh.ts");
  const current = await store.getTask(task.id) ?? task;
  const payload = current.payload as { axNativeResult?: Parameters<typeof readAxMrAgentResult>[0] } | undefined;
  const native = readAxMrAgentResult(payload?.axNativeResult ?? null);
  return redactorFor(native ? await readAxExecutionCredentialTokens(guest, native.execution, task.agent) : []);
}

/** Settle a recovered terminal AX task that no longer reaches the ordinary run finalizer. */
export async function cleanupRecoveredAxTask(
  runtime: Pick<WorkerAxRuntime, "expireOwnedTerminalClaim" | "cleanupTerminalExecution">,
  store: Pick<TaskStore, "getTask" | "addLog">,
  input: {
    taskId: string;
    runOwner?: string;
    revokeCredentials: () => Promise<unknown> | undefined;
    redactor: () => SecretRedactor;
  },
): Promise<boolean> {
  const { taskId, runOwner } = input;
  const task = await store.getTask(taskId);
  if (!task || !isAxTerminalCleanupStatus(task.status)) return true;
  const hasExecution = task.runnerExecution?.backend === "ax";
  const sandbox = (task.payload as { runnerSandbox?: { backend?: string } } | undefined)?.runnerSandbox;
  if (!hasExecution && sandbox?.backend !== "ax") return true;
  await input.revokeCredentials()?.catch(() => undefined);
  // A sandbox route alone has no execution reservations to release.
  if (!hasExecution) return true;

  try {
    if (runOwner && task.runOwner === runOwner) {
      await runtime.expireOwnedTerminalClaim({ taskId, status: task.status, runOwner });
    }
    if (await runtime.cleanupTerminalExecution({ taskId, redactor: input.redactor() }) !== "not-claimed") return true;
  } catch { /* The AX reconciliation sweep can retry unconfirmed cleanup. */ }

  await store.addLog(taskId, "system", "AX terminal credential cleanup remains unconfirmed; reservation retained").catch(() => undefined);
  return false;
}
