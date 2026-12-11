/**
 * 依赖扫描的运行装配（project-profile-design §2.5.2–§2.5.3；consolidation-plan-2026-11「P2 的 MR 拆分」P2-4）：
 * 从 index.ts 的 `dependencyScan` 原样搬来，GitLab 与入队改经端口。车道处理器（dependency-scan-lane.ts）在 run 里
 * 拿到端口后调它，不再由 index.ts 注入。
 * - GitLab：ports.gitlab.asBot({ requestsPerSecond })，与接口变化检测共用同一个限速客户端（原来 index.ts 的 dependencyScanGitLab）。
 * - 符号扫描：profileSymbolScanDeps（P2-3），进程内只装配一次。
 * - 建并入队下游符号扫描：ports.tasks（阶段二 2.0 E2b-1 起建任务也经端口）。
 */
import type { Task } from "@ci-agent/shared";

import { DEFAULT_PROFILE_DEPENDENCY_CONFIG, type AppConfig } from "../../config.ts";
import type { ModulePorts } from "../../ports/capability-module.ts";
import type { TaskExecutionContext } from "../../ports/task-handler.ts";
import type { TaskQueueStore } from "../../store.ts";
import { gitlabModulePrefix } from "./dependency-manifest.ts";
import type { ProjectGoScanPort, SymbolConsumer } from "../../ports/project-symbol-scan.ts";
import type { SymbolScanDeps } from "./dependency-symbols.ts";
import { enqueueDependencyScan, runDependencyScanTask, type DependencyScanRunDeps } from "./dependency-task.ts";
import { profileSymbolScanDeps, type ProfileSymbolScanDeps } from "./symbol-scan.ts";

export type { ProjectGoScanPort } from "../../ports/project-symbol-scan.ts";

export interface ProfileDependencyScanDeps {
  store: DependencyScanRunDeps["store"]
    & Parameters<typeof enqueueDependencyScan>[0]["store"]
    & ProfileSymbolScanDeps["store"]
    & Pick<TaskQueueStore, "getTask">;
  config: Pick<AppConfig, "profileDependency" | "defaultAgent" | "gitlabUrl" | "reviewViewHover">;
  /** 符号扫描的默认分支快照，index.ts 交入（P2 待定 4）。 */
  prepareCheckout: ProfileSymbolScanDeps["prepareCheckout"];
  /** `git archive`，组合根交入。 */
  exportTree: ProfileSymbolScanDeps["exportTree"];
  log: (message: string) => void;
  goScan?: ProjectGoScanPort;
}

/** 依赖扫描用的机器人客户端：按 PROFILE_SCAN_RPS 限速，进程内一个（project-profile-design §2.5.2）。 */
export function dependencyScanGitLab(config: Pick<AppConfig, "profileDependency">, ports: Pick<ModulePorts, "gitlab">) {
  const scanConfig = config.profileDependency ?? DEFAULT_PROFILE_DEPENDENCY_CONFIG;
  return ports.gitlab.asBot({ requestsPerSecond: scanConfig.requestsPerSecond });
}

/** 跑一次依赖扫描、返回结束摘要的函数（交给 dependencyScanLaneHandler）。 */
export function profileDependencyScanRunner(deps: ProfileDependencyScanDeps) {
  const { store, config } = deps;
  const scanConfig = config.profileDependency ?? DEFAULT_PROFILE_DEPENDENCY_CONFIG;
  let symbols: { value: SymbolScanDeps | undefined } | undefined;
  return async (task: Task, ports: ModulePorts, context?: TaskExecutionContext): Promise<string> => {
    const gitlab = dependencyScanGitLab(config, ports);
    symbols ??= { value: profileSymbolScanDeps(deps, ports, gitlab) };
    const goScan = context && deps.goScan?.supports(task) ? deps.goScan : undefined;
    const symbolScanDeps = symbols.value && goScan && context ? {
      ...symbols.value,
      projectGoOnlyScan: (project: SymbolConsumer) => ({
        ...goScan.forProject(context, project),
        claim: { taskId: context.task.id, runOwner: context.runOwner },
      }),
      projectNativeIndexScan: (project: SymbolConsumer) => {
        const scan = goScan.forIndex?.(context, project);
        return scan && { ...scan, claim: { taskId: context.task.id, runOwner: context.runOwner } };
      },
    } : symbols.value;
    return runDependencyScanTask(
      {
        store,
        gitlab,
        config: scanConfig,
        ...(symbolScanDeps ? { symbols: symbolScanDeps } : {}),
        enqueueSymbolScan: async (projectId: number, batchTaskId: string) => {
          const scan = await store.getDependencyScanProject(projectId);
          if (!scan) return false;
          const { created } = await enqueueDependencyScan(
            { store, tasks: ports.tasks, defaultAgent: config.defaultAgent },
            {
              project: { id: projectId, pathWithNamespace: scan.pathWithNamespace },
              payload: { kind: "symbols", batchTaskId },
              symbolManifestSha: scan.manifestSha ?? undefined,
              now: new Date(),
            },
          );
          return created;
        },
        shouldStop: async () => {
          const current = await store.getTask(task.id);
          return current?.status !== "RUNNING" || Boolean(goScan && context &&
            (context.signal.aborted || current.runOwner !== context.runOwner || !(Date.parse(current.runClaimUntil ?? "") > Date.now())));
        },
        // Host plus any relative-URL prefix (`gitlab.example.com/gitlab`): Go module paths carry both.
        gitlabHost: gitlabModulePrefix(config.gitlabUrl),
        log: deps.log,
      },
      task,
    );
  };
}
