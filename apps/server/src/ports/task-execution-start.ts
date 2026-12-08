import type { BatchExecutionOptions } from "@ci-agent/runner";
import type { Task } from "@ci-agent/shared";

export interface TaskExecutionStartInput {
  task: Task;
  runOwner: string;
  options: BatchExecutionOptions;
}

export interface TaskExecutionStart<Input extends TaskExecutionStartInput> {
  startTask(input: Input): Promise<number>;
}
