import type { BatchExecutionOptions } from "@ci-agent/runner";
import type { AxExecutionIdentity, SecretRedactor, Task } from "@ci-agent/shared";
import type { CredentialInjection } from "../credential-injection.ts";
import type { PrismaTaskControlStore, TaskControlAxMrWriteScope, TaskControlState } from "../task-control.ts";
import type { ControlledMrLocalProof } from "../task-controlled-writer.ts";
import type { ControlledRuntimeIsolationPolicy, ControlledRuntimePins, ControlledRuntimePlan } from "../task-control-types.ts";
import type { ControlledTaskWorkerInput } from "../task-control-worker.ts";

export type ControlledTaskStore = ControlledTaskWorkerInput["controlStore"] & Pick<PrismaTaskControlStore, "registerLaunch">;

export interface ControlledTaskStart {
  runOwner: string;
  options: BatchExecutionOptions & { codexResumeSessionId?: string };
  injection?: CredentialInjection;
  privateFiles?: Array<{ path: string; content: Buffer | string; executable?: boolean }>;
  redactor: SecretRedactor;
  /** Immutable backend creation and image evidence for the prepared attempt. */
  runtime: {
    pins: ControlledRuntimePins;
    isolationPolicy: ControlledRuntimeIsolationPolicy;
    executable: string;
    executableHash: string;
    model: string;
    modelProvider: string;
    assertPrepared(plan: ControlledRuntimePlan): Promise<void>;
  };
  assertRunnable?: () => Promise<void>;
  /** The Worker stops shutdown aborts once durable completion is being finalized. */
  onFinalizing?: () => void;
  writeScope?: TaskControlAxMrWriteScope;
  verifyWriterHeadChange?: (state: TaskControlState, local: ControlledMrLocalProof) => Promise<void>;
}

/** Controlled execution for the backend's single frozen task attempt. */
export interface ControlledTaskExecution {
  store: ControlledTaskStore & Pick<PrismaTaskControlStore, "request" | "getControlledReportLogs">;
  ensure(input: { taskId: string; runOwner: string; signal?: AbortSignal }): Promise<AxExecutionIdentity["task"]>;
  prepare(task: Task, runOwner: string): Promise<Omit<ControlledTaskStart["runtime"], "model" | "modelProvider">>;
  run(task: Task, input: ControlledTaskStart): Promise<number>;
}
