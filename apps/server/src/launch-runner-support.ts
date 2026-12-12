import type { MergeRequestRef, ProjectRef, TriggerType } from "@ci-agent/shared";

import type { AppConfig } from "./config.ts";
import type { RunnerRouteConfig } from "./runner-route.ts";
import type { BackendSupport } from "./ports/task-handler.ts";

export interface LaunchRunnerSupportInput {
  trigger: TriggerType;
  project: ProjectRef;
  mergeRequest?: MergeRequestRef;
  /** 任务将带的 payload 里入队前已知的部分（上下文续接等）；用来细分支持情况、判断是否跟随上一个任务。 */
  payload?: unknown;
}

export type LaunchRunnerSupport = (input: LaunchRunnerSupportInput) => Promise<BackendSupport>;

export function launchRouteConfig(config: Pick<AppConfig, "runnerBackend" | "axProjects">): RunnerRouteConfig {
  return { primary: config.runnerBackend === "ax" ? "ax" : "docker", axProjects: config.axProjects ?? [] };
}
