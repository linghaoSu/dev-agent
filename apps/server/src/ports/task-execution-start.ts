import type { BatchExecutionOptions, RunnerCommandOptions } from "@ci-agent/runner";
import type { Task } from "@ci-agent/shared";

export interface TaskExecutionStartInput {
  task: Task;
  runOwner: string;
  options: BatchExecutionOptions & Pick<RunnerCommandOptions, "codexResumeSessionId" | "codexForkSessionId">;
}

export interface TaskExecutionStart<Input extends TaskExecutionStartInput> {
  startTask(input: Input): Promise<number>;
}
