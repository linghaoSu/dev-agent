import type { ExecutePromptOptions } from "@ci-agent/runner";
import type { AxExecutionIdentity, SecretRedactor, Task } from "@ci-agent/shared";
import type { CredentialInjection } from "../credential-injection.ts";

export interface TaskExecutionStartInput {
  task: Task;
  runOwner: string;
  options: ExecutePromptOptions;
}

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

export interface TaskExecutionStart<Input extends TaskExecutionStartInput> {
  startTask(input: Input): Promise<number>;
}
