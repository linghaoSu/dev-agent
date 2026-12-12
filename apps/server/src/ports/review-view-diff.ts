import type { DiffSnapshot, Task } from "@ci-agent/shared";
import type { ReviewViewComparisonOptions } from "../review-view-comparison.ts";
import type { TaskExecutionContext } from "./task-handler.ts";

export interface NativeViewDiffPort {
  supports(task: Task): boolean;
  run(context: TaskExecutionContext, input: {
    fromSha: string;
    toSha: string;
    full: DiffSnapshot;
    options?: ReviewViewComparisonOptions;
  }): Promise<{ status: "ready"; fileCount: number } | { status: "failed" }>;
}
