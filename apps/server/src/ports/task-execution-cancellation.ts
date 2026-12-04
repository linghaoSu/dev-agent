import type { AxExecutionIdentity } from "@ci-agent/shared";

/** Stop the exact runtime process selected by the caller's terminal-state check. */
export interface TaskExecutionCancellation {
  cancelSavedProcess(ref: AxExecutionIdentity["task"], processId: string): Promise<void>;
}
