import type { GoRefs, Task } from "@ci-agent/shared";
import type { TaskExecutionContext } from "./task-handler.ts";

export type SymbolConsumer = { id: number; pathWithNamespace: string; defaultBranch: string };

export interface ProjectGoSymbolScan {
  resolveHead(): Promise<string>;
  goRefs(commit: string, modules: string[]): Promise<{ files: GoRefs } | { error: string }>;
}

export interface ProjectGoScanPort {
  supports(task: Task): boolean;
  forProject(context: TaskExecutionContext, project: SymbolConsumer): ProjectGoSymbolScan;
}
