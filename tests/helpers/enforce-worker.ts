/**
 * `new Worker(...)` as an enforce deployment builds it (consolidation phase 1,
 * batch 2, M4 worker fixtures). Kept apart from enforce-fixture.ts so session
 * fixtures do not load the worker module.
 */
import type { AppConfig } from "../../apps/server/src/config.ts";
import type { GitLabReporter } from "../../apps/server/src/reporter.ts";
import type { TaskStore } from "../../apps/server/src/store.ts";
import { Worker, type WorkerPreparationDependencies } from "../../apps/server/src/worker.ts";
import { createModulePorts } from "../../apps/server/src/module-ports.ts";
import type { PostgresReviewViewHoverDiffStore } from "../../apps/server/src/modules/review-view/hover-diff-postgres.ts";
import { moduleLifecycleHooks, moduleReviewLifecycleHooks, moduleTaskHandlers } from "../../apps/server/src/modules/index.ts";
import { profilePromptContextProvider } from "../../apps/server/src/modules/project-profile/prompt-context.ts";
import type { prewarmReviewViewHover, ReviewViewHoverDeps, ReviewViewHoverInput } from "../../apps/server/src/modules/review-view/hover.ts";
import { createTaskHandlerRegistry } from "../../apps/server/src/task-handlers.ts";
import type { TaskHandler } from "../../apps/server/src/ports/task-handler.ts";
import type { ModuleGitLabClient } from "../../apps/server/src/ports/gitlab-access.ts";
import type { ProfileHarvestGitLab } from "../../apps/server/src/modules/project-profile/harvest-collect.ts";
import type { ProfileOutputFilterService } from "../../apps/server/src/modules/project-profile/output-filter.ts";
import type { AgentRunner } from "../../packages/runner/src/index.ts";
import {
  ENFORCE_ALL_AGENTS,
  ENFORCE_CREDENTIALS_ROOT,
  ENFORCE_CREDENTIALS_ROOT_HOST,
  enforceWorkerDeps,
  hasOwnCredentialSetup,
  ownCredentialSetup,
  seedSystemCredentials,
} from "./enforce-fixture.ts";

/** Configs this helper set up; building another worker from one gets the same setup. */
const switchedToEnforce = new WeakSet<AppConfig>();

/**
 * A drop-in replacement for `new Worker(store, config, runner, reporter, preparation)`:
 * a system credential seeded for every runner-native agent, the real
 * credential scope gate and attribution resolver filled into the test's own
 * `preparation` object where it has no such field (its own fields win), and
 * unset credential roots filled.
 *
 * The config is changed IN PLACE, not copied: worker fixtures keep the same
 * object and change it after building the worker (`f.config.taskControl = …`),
 * which a copy would hide from the worker. A second worker built from a config
 * this helper already set up (a replacement worker) gets the same setup, so no
 * worker the helper set up is ever built without a gate — production never
 * wires one that way. A fixture marked
 * with `ownCredentialSetup` (its own choice of credential dependencies,
 * including none) gets exactly the `Worker` it asked for.
 */
export async function createEnforceWorker(
  store: TaskStore,
  config: AppConfig,
  runner: AgentRunner,
  reporter?: GitLabReporter,
  preparation: WorkerPreparationDependencies & HoverPrewarmTestHook & HarvestGitLabTestHook & ProfileOutputFilterTestHook = {},
): Promise<Worker> {
  for (const ax of [preparation.ax, preparation.axRollout]) {
    if (ax && !ax.startTask) {
      const { startAxWorkerTask } = await import("../../apps/server/src/runtime/ax/execution/worker-task-start.ts");
      ax.startTask = (input) => startAxWorkerTask(store, config, ax, input);
    }
    if (ax && (!ax.ensureTaskSandbox || !ax.prepareIssueWorkspace || !ax.prepareMergeRequestWorkspace ||
        !ax.observeExecutionFailure || !ax.observeIssuePlanWorkspace || !ax.discardIssueWorkspace)) {
      const { discardAxIssueWorkspace, ensureAxWorkerSandbox, observeAxIssuePlanWorkspace, observeAxWorkerExecutionFailure, prepareAxWorkerWorkspace } =
        await import("../../apps/server/src/runtime/ax/worker-runtime.ts");
      ax.ensureTaskSandbox ??= (input) => ensureAxWorkerSandbox(ax, store, input);
      ax.prepareIssueWorkspace ??= (input) => prepareAxWorkerWorkspace(ax, store, input);
      ax.prepareMergeRequestWorkspace ??= (input) => prepareAxWorkerWorkspace(ax, store, input);
      ax.observeExecutionFailure ??= (input) => observeAxWorkerExecutionFailure(ax, input);
      ax.observeIssuePlanWorkspace ??= (input) => observeAxIssuePlanWorkspace(ax, store, input);
      ax.discardIssueWorkspace ??= (input) => discardAxIssueWorkspace(ax, store, input);
    }
    if (ax && !ax.readRoundSessionHistory) {
      const { createAxRoundHistoryReader } = await import("../../apps/server/src/runtime/ax/session/round-history.ts");
      ax.readRoundSessionHistory = createAxRoundHistoryReader(store, ax.guest);
    }
    if (ax && !ax.readReviewSourceSessionHistory) {
      const { createAxReviewSourceHistoryReader } = await import("../../apps/server/src/runtime/ax/session/source-review-history.ts");
      ax.readReviewSourceSessionHistory = input => createAxReviewSourceHistoryReader({ db: ax.db, client: ax.client, guest: ax.guest,
        store, timeoutMs: ax.timeoutMs }, ax.workspaceConfig.gitlabToken)(input);
    }
  }
  if (!("reviewLifecycle" in preparation)) preparation.reviewLifecycle = defaultReviewLifecycle(store, config, preparation);
  if (!("reviewContext" in preparation)) preparation.reviewContext = defaultReviewPromptContext(store, config, preparation);
  for (const ax of [preparation.ax, preparation.axRollout]) {
    if (ax && !ax.prepareTaskFiles) {
      const { prepareAxFilesForStage } = await import("../../apps/server/src/runtime/ax/execution/task-files.ts");
      ax.prepareTaskFiles = prepareAxFilesForStage(config);
    }
  }

  // M8c-1: the composition root's MR lifecycle hooks, as index.ts passes them (a review or fix start, a bot push).
  if (!("moduleLifecycleHooks" in preparation)) preparation.moduleLifecycleHooks = moduleLifecycleHooks({
    store,
    config,
    tasks: () => testModulePorts(store, config, preparation).tasks,
  });
  if (!("taskHandlers" in preparation)) preparation.taskHandlers = defaultTaskHandlers(store, config, preparation);
  if (hasOwnCredentialSetup(config) && !switchedToEnforce.has(config)) {
    // The test chose which credential dependencies to pass itself —
    // including "no gate" cases: build exactly that.
    return new Worker(store, config, runner, reporter, preparation);
  }
  await seedSystemCredentials(store, { agents: ENFORCE_ALL_AGENTS });
  // Marked like a fixture's own setup (as the explicit mode field used to be),
  // so a `{ ...config }` copy keeps getting exactly what it asks for.
  ownCredentialSetup(config);
  config.credentialsRoot ??= ENFORCE_CREDENTIALS_ROOT;
  config.credentialsRootHost ??= ENFORCE_CREDENTIALS_ROOT_HOST;
  switchedToEnforce.add(config);
  // Filled into the test's own object, not a copy: fixtures reassign fields on
  // it after building the worker (`f.preparation.enqueueTask = …`), which a
  // copy would hide from the worker. A field the test set, even to undefined, wins.
  const deps = enforceWorkerDeps(store, config);
  if (!("credentialScopeGate" in preparation)) preparation.credentialScopeGate = deps.credentialScopeGate;
  if (!("resolveCredentialAttribution" in preparation)) preparation.resolveCredentialAttribution = deps.resolveCredentialAttribution;
  return new Worker(store, config, runner, reporter, preparation);
}

/**
 * The review result input hooks production wires in index.ts (1.2 M8a), for a test that does not pass its own:
 * the composition root's hooks with a set of platform ports. Only this test copy skips enqueueing silently when the
 * test has no queue, and reads `preparation.enqueueTask` / `gitlabClient` at call time, because fixtures set them
 * after building the worker — the same as the worker's own `preparation.enqueueTask?.()` calls. The production
 * ports (index.ts) still refuse to enqueue without a queue.
 */
function defaultReviewLifecycle(
  store: TaskStore,
  config: AppConfig,
  preparation: WorkerPreparationDependencies & ProfileOutputFilterTestHook,
): NonNullable<WorkerPreparationDependencies["reviewLifecycle"]> {
  return {
    hooks: moduleReviewLifecycleHooks({
      store,
      config,
      mergeRequestClient: () => preparation.gitlabClient,
      profileOutputFilter: () => preparation.profileOutputFilter,
    }),
    ports: testModulePorts(store, config, preparation),
  };
}

/**
 * consolidation-plan-2026-11 1.2 P3-3: the profile's prompt context (rules, upstream notices) the worker used to compute
 * itself, now through the review context port. For a test that passes no `reviewContext`: the profile's provider with
 * the test's `preparation.gitlabClient` read at call time, as the worker read it, and no API change detection (the
 * worker had none unless a test handed in `exportImpact`). Code impact and interface change impact stay off, as before.
 */
function defaultReviewPromptContext(
  store: TaskStore,
  config: AppConfig,
  preparation: WorkerPreparationDependencies,
): NonNullable<WorkerPreparationDependencies["reviewContext"]> {
  const provider = profilePromptContextProvider({ store, config, gitlab: () => preparation.gitlabClient });
  return {
    promptContext: (request: Parameters<typeof provider.promptContext>[0]) => provider.promptContext(request, testModulePorts(store, config, preparation)),
  } as never;
}

/**
 * Test hooks for the review view's hover computation and the hover lane's pre-warm (were `preparation.reviewViewHover` on
 * the worker until 1.2 M8d-3, `preparation.reviewViewHoverPrewarm` until 1.2 M8b). review-view-design §18.8: absent means
 * `computeReviewViewHover` with the docker runner.
 */
export type HoverPrewarmTestHook = {
  nativeViewHover?: import("../../apps/server/src/ports/review-view-hover.ts").NativeViewHoverPort;
  hoverDiffPostgres?: PostgresReviewViewHoverDiffStore;
  reviewViewHover?: (input: ReviewViewHoverInput, deps: ReviewViewHoverDeps) => Promise<unknown>;
  reviewViewHoverPrewarm?: typeof prewarmReviewViewHover;
};
/**
 * consolidation-plan-2026-11 1.3 H5b: the harvest's GitLab reads, a test stand-in no longer on the worker's preparation
 * (the harvest handler takes it from the composition root); defaultTaskHandlers hands it to the handler.
 */
export type HarvestGitLabTestHook = { harvestGitLab?: ProfileHarvestGitLab };
/**
 * consolidation-plan-2026-11 1.2 P3-1: the profile's output filter, a test stand-in no longer on the worker's preparation
 * (the profile's writeback hook and the harvest handler take it from the composition root); both defaults read it at call time.
 */
export type ProfileOutputFilterTestHook = { profileOutputFilter?: ProfileOutputFilterService };

/**
 * The task handler registry production wires in index.ts (1.3 H1), for a test that does not pass its own: the
 * composition root's handlers with the same test ports. The hover lane (1.2 M8b) reads the test's
 * `preparation.reviewViewHover` / `reviewViewHoverPrewarm` stand-ins at call time, as the worker did; the dependency
 * scan has no scanner here and fails if a test runs one.
 */
export function defaultTaskHandlers(
  store: TaskStore,
  config: AppConfig,
  preparation: WorkerPreparationDependencies & HoverPrewarmTestHook & HarvestGitLabTestHook & ProfileOutputFilterTestHook,
  /**
   * consolidation-plan-2026-11 1.3 H4: extra module handlers (a test's agent handler, replacing the module's handler of the same
   * trigger since H5b). There is no transition table since 1.2 M8d-3.
   */
  extra: { handlers?: readonly TaskHandler[] } = {},
): NonNullable<WorkerPreparationDependencies["taskHandlers"]> {
  // A test's own handler takes the place of the module's handler for the same trigger.
  const extraTriggers = new Set((extra.handlers ?? []).flatMap((handler) => handler.triggers));
  const ports = testModulePorts(store, config, preparation);
  return {
    registry: createTaskHandlerRegistry([
      ...moduleTaskHandlers({
        store,
        config,
        // The dependency scan assembles itself over the ports (P2-4); these ports have no rate-limited bot client,
        // so a scan run here fails at its GitLab client, as the unconfigured scan used to.
        prepareDefaultBranchCheckout: async () => {
          throw new Error("依赖扫描未配置");
        },
        log: () => undefined,
        // Phase-1 exit X2: one set of platform dependencies, as index.ts passes it. Each is the test's preparation
        // stand-in, read at call time as the worker read it.
        gitlabClient: () => preparation.gitlabClient,
        enqueueTask: () => preparation.enqueueTask,
        // Phase 2 2.0 E2b-1: the harvest's backfill relay creates and queues through the port; no test queue, no relay (as before).
        tasks: () => (preparation.enqueueTask ? ports.tasks : undefined),
        interfaceChangeImpact: () => preparation.reviewContext?.interfaceChangeImpact,
        harvestGitLab: () => preparation.harvestGitLab,
        ...(preparation.nativeViewHover ? { nativeViewHover: preparation.nativeViewHover } : {}),
        hoverDiffPostgres: preparation.hoverDiffPostgres,
        profileOutputFilter: () => preparation.profileOutputFilter,
        testHooks: {
          computeHover: () => preparation.reviewViewHover,
          prewarmHover: () => preparation.reviewViewHoverPrewarm,
        },
      }).filter((handler) => !handler.triggers.some((trigger) => extraTriggers.has(trigger))),
      ...(extra.handlers ?? []),
    ]),
    ports,
  };
}

function testModulePorts(store: TaskStore, config: AppConfig, preparation: WorkerPreparationDependencies) {
  return createModulePorts({
    store,
    config,
    userAuth: { projectAccessLevel: async () => "unavailable" },
    enqueue: async (taskId) => {
      await preparation.enqueueTask?.(taskId);
    },
    log: () => undefined,
    // H5a: the change notice reads its MR through the bot client, as production hands the worker's own GitLab client to both.
    ...(preparation.gitlabClient ? { gitlabBot: preparation.gitlabClient as unknown as ModuleGitLabClient } : {}),
  });
}
