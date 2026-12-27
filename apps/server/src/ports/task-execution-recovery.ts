import type { SecretRedactor, Task } from "@ci-agent/shared";
import type { FinalizeMergeRequestReviewTaskResult } from "../store.ts";
import type { PreparedTaskFiles } from "./task-execution-files.ts";

export type RoundSessionHistoryFile = PreparedTaskFiles["privateFiles"][number];

export type RoundSessionHistory =
  | { status: "resumed"; sessionId: string; file: RoundSessionHistoryFile }
  | { status: "fresh"; reason: string };

export type ReviewSourceSessionHistory =
  | { status: "resumed"; sessionId: string; files: RoundSessionHistoryFile[] }
  | { status: "fresh"; reason: string };

export interface SavedTaskExecutionRecovery {
  /**
   * Settle the persisted execution under the current Worker claim. A prepared
   * request may be sent. Once starting, the runtime reconciles the same request
   * and follows its saved process or returns its recorded exit.
   */
  recoverSavedExecution(input: {
    taskId: string;
    runOwner: string;
    redactor: SecretRedactor;
    signal: AbortSignal;
  }): Promise<number>;
  readRoundSessionHistory(taskId: string, stage: string, currentSecrets: string[]): Promise<RoundSessionHistory>;
  readReviewSourceSessionHistory(input: { task: Task; sourceTaskId: string; credentialId: string | undefined;
    workspace: string; signal: AbortSignal; log: (message: string) => Promise<unknown> | unknown }): Promise<ReviewSourceSessionHistory>;
}

export type AppliedReviewExecutionReceipt = { status: "applied"; finalized: FinalizeMergeRequestReviewTaskResult; receiptDigest?: string };
export type ReviewExecutionReceiptResult = "pending" | "fenced" | AppliedReviewExecutionReceipt;

export interface RetainedReviewExecutionRecovery {
  /** Settle the retained review under the current claim. An applied result already committed the task state. */
  recover(taskId: string, runOwner: string, signal: AbortSignal): Promise<ReviewExecutionReceiptResult>;
  /** Reclaim the retained receipt once the task is terminal. The adapter checks the stored identity. */
  releaseTerminal(taskId: string, originalOwner?: string): Promise<void>;
}
