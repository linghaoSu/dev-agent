import type { ExecutePromptOptions } from "@ci-agent/runner";
import type { AxExecution, AxPrivateFile } from "@ci-agent/runner/src/ax/execution.ts";
import type { SecretRedactor, Task } from "@ci-agent/shared";
import type { CredentialInjection } from "../credential-injection.ts";

export interface TaskExecutionStartInput {
  task: Task;
  runOwner: string;
  stage: string;
  options: ExecutePromptOptions;
  injection?: CredentialInjection;
  privateFiles?: AxPrivateFile[];
  resumeExecution?: AxExecution;
  evidenceOnly?: true;
  tokenPhase?: string;
  withheldSecrets: readonly string[];
  redactor: SecretRedactor;
  onFinalizing?: () => void;
  onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
  onBrowserCleanupError: (message: string) => void;
}

export interface TaskExecutionStart {
  startTask(input: TaskExecutionStartInput): Promise<number>;
}
