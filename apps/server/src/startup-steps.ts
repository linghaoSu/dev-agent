// Startup wiring moved out of index.ts verbatim so it can be exercised without
// importing index.ts (which builds the queue and starts the listener). The
// array below is the same literal index.ts declared, built at the same point;
// docs/design/debt-list.md D-11 (T2). The profile backfill step is injected
// rather than imported: this file is kernel, and only index.ts may reach into
// modules/ (tests/helpers/module-boundary.ts).
import type { AppConfig } from "./config.ts";
import type { CredentialDelivery } from "./credential-delivery.ts";
import {
  createCredentialAttributionResolver,
  createCredentialScopeGateRunner,
  type CredentialGateDependencies,
} from "./credential-gate.ts";
import {
  reconcileInteractiveLoginContainers,
  reconcileOpenMergeRequestLifecycles,
  reconcileProcessTasks,
  reconcileReportRetries,
  reconcileTokenUsage,
} from "./reconciliation.ts";
import { hasAxRecord } from "./runner-route.ts";
import type { TaskStore } from "./store.ts";

type LifecycleInput = Parameters<typeof reconcileOpenMergeRequestLifecycles>[0];

type ReconcileStepStore = LifecycleInput["store"]
  & Parameters<typeof reconcileProcessTasks>[0]["store"]
  & Parameters<typeof reconcileReportRetries>[0]["store"]
  & Parameters<typeof reconcileTokenUsage>[0]
  & Pick<TaskStore, "listUnfinishedTasks" | "closeOpenSessions">;

export interface ReconcileStepDeps<S extends ReconcileStepStore = ReconcileStepStore> {
  store: S;
  runner: LifecycleInput["runner"] & Parameters<typeof reconcileInteractiveLoginContainers>[0]["runner"];
  config: LifecycleInput["config"];
  workspaceProvider: LifecycleInput["workspaceProvider"];
  queue: Parameters<typeof reconcileProcessTasks>[0]["queue"] & Parameters<typeof reconcileReportRetries>[0]["queue"];
  app: { log: NonNullable<LifecycleInput["logger"]> & { warn(error: unknown, message: string): void } };
  /** The main backend is AX: its Sessions are durable and may belong to another live replica (the 30s AX reconciliation closes them). */
  axPrimary: boolean;
  containersPendingDockerRecovery?: () => Promise<ReadonlySet<string>>;
  reapDockerCredentialReservations?: () => Promise<void>;
  reapSubstrateActorRuns?: () => Promise<void>;
  /** AX is loaded (main backend, or the 2.9 rollout projects under docker): settle terminal Tasks' AX credential reservations. */
  hasAxBackend: boolean;
  worker: { reconcileAxTerminalCredentials(): Promise<unknown> };
  /** modules/project-profile/backfill.ts `interruptProfileBackfills`, passed in by index.ts. */
  interruptProfileBackfills: (store: S, now: Date) => Promise<unknown>;
}

export function buildReconcileSteps<S extends ReconcileStepStore>(deps: ReconcileStepDeps<S>): Array<[string, () => Promise<unknown>]> {
  const { store, runner, config, workspaceProvider, queue, app, axPrimary, hasAxBackend, worker, interruptProfileBackfills } = deps;
  const reconcileSteps: Array<[string, () => Promise<unknown>]> = [
    // AX Sessions are durable and may belong to another live replica; the
    // 30s AX reconciliation closes and cleans them instead. Under the 2.9 rollout
    // (docker main backend) this still runs: it only closes Sessions without an AX runtime.
    ["closeOpenSessions", () => axPrimary ? Promise.resolve([]) : store.closeOpenSessions(undefined, taskId => {
      app.log.warn({ taskId, stage: "startup-session-close" }, "Unable to close this Session during startup reconciliation");
    })],
    // Right after the session close and ahead of the heavy steps: one `docker ps`
    // + one `rm -f`, capped by its own timeout, so a leftover container holding a
    // credential directory open is not waiting behind a slow disk.
    ["reconcileInteractiveLoginContainers", () => reconcileInteractiveLoginContainers({
      runner,
      onError: (error) => app.log.warn(error, "Interactive login container cleanup failed"),
    })],
    ["reconcileTokenUsage", () => reconcileTokenUsage(store)],
    ["reconcileOpenMergeRequestLifecycles", async () => reconcileOpenMergeRequestLifecycles({
      store, runner, config, workspaceProvider, logger: app.log,
      containersPendingRecovery: await deps.containersPendingDockerRecovery?.(),
    })],
    // project-profile-design §2.2.12: before tasks are requeued, a backfill still running lost its run
    // with the old process: it becomes 「已中断」 and its batch is cancelled, until a Maintainer resumes it.
    ["interruptProfileBackfills", () => interruptProfileBackfills(store, new Date())],
    // 2.9: no AX loaded at all (docker main backend, empty RUNNER_AX_PROJECTS: the list was emptied, or the main backend went back from ax). Tasks that already started on AX wait forever and
    // their sandboxes are never reclaimed; say so loudly, before they are requeued. Only a warning: no task changes.
    ...(!axPrimary && !hasAxBackend ? [["warnOrphanedAxTasks", () => warnOrphanedAxTasks(store, app.log)] as [string, () => Promise<unknown>]] : []),
    ...(deps.reapDockerCredentialReservations ? [["reconcileDockerCredentialReservations", async () => {
      await deps.reapDockerCredentialReservations?.().catch(error => app.log.warn(error, "Docker credential reservation cleanup failed"));
    }] as [string, () => Promise<unknown>]] : []),
    ...(deps.reapSubstrateActorRuns ? [["reconcileSubstrateActorRuns", async () => {
      try {
        await deps.reapSubstrateActorRuns?.();
      } catch (error) {
        app.log.warn(error, "Substrate Actor cleanup failed during startup");
      }
    }] as [string, () => Promise<unknown>]] : []),
    ["reconcileProcessTasks", () => reconcileProcessTasks({ store, queue })],
    // AX only: settle terminal Tasks' credential reservations left by the previous process.
    ...(hasAxBackend ? [["reconcileAxTerminalCredentials", () => worker.reconcileAxTerminalCredentials()] as [string, () => Promise<unknown>]] : []),
    ["reconcileReportRetries", () => reconcileReportRetries({ store, queue })],
  ];
  return reconcileSteps;
}

/** How many task ids the orphaned-AX warning lists. */
const ORPHANED_AX_TASK_IDS_SHOWN = 10;

/**
 * Startup warning (consolidation-plan-2026-11 2.9): unfinished tasks with an AX record (runner-route.ts hasAxRecord, the
 * same reading as the routing) while this process loaded no AX backend: the rollout list was emptied, or RUNNER_BACKEND went
 * back from ax to docker without one. Returns how many it found.
 */
export async function warnOrphanedAxTasks(
  store: Pick<TaskStore, "listUnfinishedTasks">,
  log: { warn(details: unknown, message: string): void },
): Promise<number> {
  const orphaned = (await store.listUnfinishedTasks()).filter(hasAxRecord);
  if (orphaned.length === 0) return 0;
  const taskIds = orphaned.slice(0, ORPHANED_AX_TASK_IDS_SHOWN).map((task) => task.id);
  log.warn(
    { count: orphaned.length, taskIds },
    `有 ${orphaned.length} 个已在 AX 上开始的任务尚未结束，但本进程没有加载 AX 后端（主运行环境是 Docker，且 RUNNER_AX_PROJECTS 为空）：` +
      `它们会一直停在等待或运行中，沙箱与凭证占用也不会被回收。前 ${taskIds.length} 个：${taskIds.join("、")}。` +
      "处置：把 RUNNER_AX_PROJECTS 设为占位值 0，并配齐 AX 变量（与 RUNNER_BACKEND=ax 要求的相同）重启。继承上一次上下文的续接任务仍会跟着留在 AX，所以要等相关 MR / issue 合并或关闭、沙箱过保留期后再删这些变量；删后重启若仍出现本告警，就再设回占位值。",
  );
  return orphaned.length;
}

/** The worker's two credential-scope hooks; the mode short-circuit stays inside the factories. */
export function workerCredentialHooks(credentialGateDeps: CredentialGateDependencies) {
  return {
    credentialScopeGate: createCredentialScopeGateRunner(credentialGateDeps),
    resolveCredentialAttribution: createCredentialAttributionResolver(credentialGateDeps),
  };
}

type AxBackend = Awaited<ReturnType<typeof import("./runtime/ax/ax-backend.ts")["createAxBackend"]>>;

/**
 * Only when AX is configured: as the main backend (RUNNER_BACKEND=ax), or for the
 * 2.9 rollout projects (RUNNER_AX_PROJECTS under docker; loadConfig sets `config.ax`
 * for exactly these two). The AX module graph is imported here and nowhere else,
 * so a Docker deployment without a rollout list never loads it, opens its clients
 * or queries its tables. Which of the two it is stays the caller's to read
 * (config.runnerBackend): index.ts gives a rollout backend only the process-wide AX
 * duties (2.9 R3); the worker takes it as `axRollout` and runs on it the tasks routed to AX (2.9 R2b, R4a).
 */
export async function loadAxBackend(
  config: AppConfig,
  store: TaskStore,
  deps: { credentialDelivery: CredentialDelivery; userAuth?: import("./http/gitlab-user-auth.ts").GitLabUserAuth },
): Promise<AxBackend | undefined> {
  if (!config.ax) return undefined;
  const [{ createAxBackend }, { loadAxProjectReferenceRuntime }] = await Promise.all([
    import("./runtime/ax/ax-backend.ts"),
    import("./runtime/ax/workspace/ax-project-reference-runtime.ts"),
  ]);
  const projectReference = await loadAxProjectReferenceRuntime(config.ax);
  return createAxBackend(config, store, { ...deps, ...projectReference });
}
