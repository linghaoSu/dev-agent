import type { SecretRedactor } from "@ci-agent/shared";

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
}
