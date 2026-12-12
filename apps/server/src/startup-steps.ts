// Startup wiring moved out of index.ts verbatim so it can be exercised without
// importing index.ts (which builds the queue and starts the listener). The
// array below is the same literal index.ts declared, built at the same point;
// docs/design/debt-list.md D-11 (T2). The profile backfill step is injected
// rather than imported: this file is kernel, and only index.ts may reach into
// modules/ (tests/helpers/module-boundary.ts).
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
  containersPendingDockerRecovery?: () => Promise<ReadonlySet<string>>;
  reapDockerCredentialReservations?: () => Promise<void>;
  reapSubstrateActorRuns?: () => Promise<void>;
  /** modules/project-profile/backfill.ts `interruptProfileBackfills`, passed in by index.ts. */
  interruptProfileBackfills: (store: S, now: Date) => Promise<unknown>;
}

export function buildReconcileSteps<S extends ReconcileStepStore>(deps: ReconcileStepDeps<S>): Array<[string, () => Promise<unknown>]> {
  const { store, runner, config, workspaceProvider, queue, app, interruptProfileBackfills } = deps;
  const reconcileSteps: Array<[string, () => Promise<unknown>]> = [
    ["closeOpenSessions", () => store.closeOpenSessions(undefined, taskId => {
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
    ["reconcileReportRetries", () => reconcileReportRetries({ store, queue })],
  ];
  return reconcileSteps;
}

/** The worker's two credential-scope hooks; the mode short-circuit stays inside the factories. */
export function workerCredentialHooks(credentialGateDeps: CredentialGateDependencies) {
  return {
    credentialScopeGate: createCredentialScopeGateRunner(credentialGateDeps),
    resolveCredentialAttribution: createCredentialAttributionResolver(credentialGateDeps),
  };
}
