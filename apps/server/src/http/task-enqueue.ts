// Task enqueue/cancel helpers shared by every webhook-triggered domain, moved
// verbatim out of the former http/helpers.ts (consolidation-plan-2026-11 §5
// 1.1).
import { claimQueuedStatusNoteCreation, resetQueuedStatusNoteClaim, scheduleClaimedQueuedStatusNote, scheduleTerminalStatusNoteUpdate, type StatusNoteWritebackOptions, type StatusReporter } from "../status-note.ts";
import { agentFromCommand } from "./slash-commands.ts";
import { buildContainerName, type AgentRunner } from "@ci-agent/runner";
import type { SkillResolver } from "../skills/resolver.ts";
import type { GitLabWebhookPayload, SlashCommand, Task } from "@ci-agent/shared";
import type { ServerAppDependencies } from "../app.ts";
import type { AppConfig } from "../config.ts";
import type { TaskStore, UpdateTaskPatch } from "../store.ts";
import type { TaskQueueAdapter } from "../task-queue.ts";
import { cleanupTerminalBrowserResources } from "../browser-cleanup.ts";
import type { ExplicitLaunchRequest, TaskLaunchGate } from "../task-launch-request.ts";

/**
 * Dependencies every task-creation site needs.
 *
 * `launchGate` is a REQUIRED key whose value may be undefined: a new creation
 * path that forgets it fails to compile, while a legacy deployment that never
 * builds a gate still has a value to pass. Bundling it here instead of adding
 * a key to each `queue*` input keeps the field names at every call site
 * unchanged.
 */
export interface TaskCreationDeps {
  config: AppConfig;
  store: TaskStore;
  queue: TaskQueueAdapter;
  statusReporter?: StatusReporter;
  launchGate: TaskLaunchGate | undefined;
}

/**
 * Explicit agent for a command-triggered site.
 *
 * Only `command.agent` counts. A value the site merely defaulted to
 * (`config.defaultAgent`, `planChainAgent`, an ask session's inherited agent)
 * is a resolution, not an intent: writing it into `providerRequest` would make
 * a rerun months later pin an agent the user never typed and permanently
 * shadow their preference rows.
 */
export function explicitFromCommand(command: SlashCommand | undefined): ExplicitLaunchRequest {
  const agent = command ? agentFromCommand(command) : undefined;
  return agent ? { agent } : {};
}

export function noteIdFromPayload(payload: GitLabWebhookPayload): string {
  const value = payload.object_attributes?.["id"] ?? payload.object_attributes?.["note_id"];
  if (typeof value === "number" || typeof value === "string") {
    return String(value);
  }
  return "unknown";
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Records the skill packages bound to the task's project for an interactive
 * session. Without a registry the session simply has no skills.
 */
export async function loadSkillsForTask(
  task: Pick<Task, "id" | "trigger" | "project">,
  store: TaskStore,
  skillResolver: Pick<SkillResolver, "resolve"> | undefined,
): Promise<void> {
  const resolved = skillResolver
    ? await skillResolver.resolve({
        taskId: task.id,
        trigger: task.trigger,
        projectId: task.project.id,
        projectPath: task.project.pathWithNamespace,
      })
    : undefined;
  await store.setSkills(task.id, resolved?.snapshots ?? []);
}

export async function failTaskSetup(taskId: string, error: unknown, store: TaskStore): Promise<void> {
  const message = messageFromError(error);
  await store.updateTask(taskId, {
    status: "FAILED",
    completedAt: new Date().toISOString(),
    errorMessage: message,
  });
  await store.addLog(taskId, "system", `Task setup failed: ${message}`);
}

/**
 * Deliberately not an extension of StatusNoteWritebackOptions' own meaning:
 * that type describes a GitLab writeback deadline and is shared with
 * scheduleTerminalStatusNoteUpdate, which has nothing to do with credentials.
 * Only the writeback half is forwarded there.
 */
export type CancelTaskOptions = StatusNoteWritebackOptions & {
  revokeProxyTaskTokens?: (taskId: string) => Promise<void>;
};

export async function cancelActiveMergeRequestTasks(
  projectId: number,
  mergeRequestIid: number,
  generation: number,
  store: TaskStore,
  queue: TaskQueueAdapter,
  statusReporter: ServerAppDependencies["statusReporter"],
  runner: Pick<AgentRunner, "cancelTask">,
  config: AppConfig,
  options: CancelTaskOptions = {},
): Promise<void> {
  const tasks = await store.listActiveMergeRequestTasks(projectId, mergeRequestIid, { includePrivate: true });
  await Promise.all(tasks
    .filter((task) => (task.generation ?? 1) === generation)
    .map(async (task) => {
      await cancelTaskIfActive(
        task.id,
        store,
        "Merge request lifecycle stopped before task completed",
        queue,
        statusReporter,
        runner,
        config,
        options,
      );
    }));
}

export async function enqueueWithQueuedStatusNote(
  taskId: string,
  queue: TaskQueueAdapter,
  store: TaskStore,
  statusReporter: ServerAppDependencies["statusReporter"],
  options: { delayMs?: number; updateExistingQueuedNote?: boolean } = {},
): Promise<void> {
  const claimedStatusNoteTask = await claimQueuedStatusNoteCreation(taskId, store, statusReporter);
  try {
    if (options.delayMs !== undefined) {
      await queue.enqueue(taskId, options);
    } else {
      await queue.enqueue(taskId);
    }
  } catch (error) {
    if (claimedStatusNoteTask) {
      await resetQueuedStatusNoteClaim(taskId, store).catch(() => undefined);
    }
    throw error;
  }
  if (!claimedStatusNoteTask && options.updateExistingQueuedNote !== false) {
    const task = await store.getTask(taskId);
    if (task?.statusNoteId) {
      try {
        await statusReporter?.reportQueued(task);
        await store.addLog(task.id, "gitlab", `Updated GitLab status note ${task.statusNoteId} as queued`);
      } catch (error) {
        await store.addLog(task.id, "gitlab", `Failed to update GitLab status note as queued: ${messageFromError(error)}`);
      }
    }
  }
  scheduleClaimedQueuedStatusNote(claimedStatusNoteTask, store, statusReporter);
}

export async function cancelTaskIfActive(
  taskId: string,
  store: TaskStore,
  errorMessage?: string,
  queue?: TaskQueueAdapter,
  statusReporter?: ServerAppDependencies["statusReporter"],
  runner?: Pick<AgentRunner, "cancelTask">,
  config?: AppConfig,
  options: CancelTaskOptions = {},
  expectedRunOwner?: string,
): Promise<boolean> {
  const task = config ? await store.getTask(taskId) : undefined;
  const { revokeProxyTaskTokens, ...writebackOptions } = options;
  const patch: UpdateTaskPatch = {
    status: "CANCELLED",
    completedAt: new Date().toISOString(),
  };
  if (errorMessage) {
    patch.errorMessage = errorMessage;
  }
  const cancelledPending = expectedRunOwner === undefined && await store.updateTaskIfStatus(taskId, "PENDING", patch);
  if (cancelledPending) {
    await revokeProxyTaskTokens?.(taskId).catch(() => undefined);
    scheduleCancelledTaskBrowserCleanup(task, store, config);
    await scheduleTerminalStatusNoteUpdate(
      taskId,
      "CANCELLED",
      errorMessage ?? "Task cancelled",
      store,
      statusReporter,
      queue ? (retryTaskId, delayMs) => queue.enqueueReportRetry(retryTaskId, delayMs) : undefined,
      writebackOptions,
    );
    return true;
  }
  const runningPatch: UpdateTaskPatch = {
    ...patch,
    runOwner: undefined,
    runClaimUntil: undefined,
    workerPhase: undefined,
  };
  const cancelledRunning = expectedRunOwner === undefined
    ? await store.updateTaskIfStatus(taskId, "RUNNING", runningPatch)
    : await store.updateTaskIfStatusAndRunOwner(taskId, "RUNNING", expectedRunOwner, runningPatch);
  if (!cancelledRunning) {
    return false;
  }
  // Before the container stops, not after: a reused persistent container still
  // holds the token through the teardown window.
  await revokeProxyTaskTokens?.(taskId).catch(() => undefined);
  await runner?.cancelTask?.(taskId, errorMessage ?? "Task cancelled");
  scheduleCancelledTaskBrowserCleanup(task, store, config);
  await scheduleTerminalStatusNoteUpdate(
    taskId,
    "CANCELLED",
    errorMessage ?? "Task cancelled",
    store,
    statusReporter,
    queue ? (retryTaskId, delayMs) => queue.enqueueReportRetry(retryTaskId, delayMs) : undefined,
    writebackOptions,
  );
  return true;
}

export async function cancelMergeRequestReviewTask(
  task: Task,
  store: TaskStore,
  queue: TaskQueueAdapter,
  statusReporter: ServerAppDependencies["statusReporter"],
  runner: Pick<AgentRunner, "cancelTask">,
  config: AppConfig,
  options: CancelTaskOptions & { errorMessage?: string } = {},
): Promise<boolean> {
  const { revokeProxyTaskTokens, errorMessage, ...writebackOptions } = options;
  const result = await store.cancelMergeRequestReviewTask({
    taskId: task.id,
    completedAt: new Date().toISOString(),
    ...(errorMessage ? { errorMessage } : {}),
  });
  if (!result.cancelled) {
    return false;
  }
  await revokeProxyTaskTokens?.(task.id).catch(() => undefined);
  let stopFailure: Error | undefined;
  try {
    await runner.cancelTask?.(task.id, errorMessage ?? "Task cancelled");
  } catch (cause) {
    stopFailure = new Error("Task runner stop is unconfirmed", { cause });
  }
  if (!stopFailure) scheduleCancelledTaskBrowserCleanup(task, store, config);
  // The terminal note records the committed task cancellation independently of the runner's stop acknowledgement.
  await scheduleTerminalStatusNoteUpdate(
    task.id,
    "CANCELLED",
    errorMessage ?? "Task cancelled",
    store,
    statusReporter,
    (retryTaskId, delayMs) => queue.enqueueReportRetry(retryTaskId, delayMs),
    writebackOptions,
  );
  if (stopFailure) throw stopFailure;
  if (result.followUpTaskId) {
    await enqueueWithQueuedStatusNote(result.followUpTaskId, queue, store, statusReporter);
  }
  return true;
}

function scheduleCancelledTaskBrowserCleanup(
  task: Task | undefined,
  store: TaskStore,
  config: AppConfig | undefined,
): void {
  void cleanupCancelledTaskBrowserResources(task, store, config);
}

async function cleanupCancelledTaskBrowserResources(
  task: Task | undefined,
  store: TaskStore,
  config: AppConfig | undefined,
): Promise<void> {
  if (!task || !config) {
    return;
  }
  try {
    await cleanupTerminalBrowserResources(task, config);
  } catch (error) {
    await store.addLog(
      task.id,
      "system",
      `Browser resource cleanup failed: ${messageFromError(error)}`,
    ).catch(() => undefined);
  }
}

export async function stopMergeRequestContainer(
  projectId: number,
  mergeRequestIid: number,
  recordedContainerId: string | undefined,
  generation: number,
  runner: Pick<AgentRunner, "stopPersistentContainer">,
  backend: AppConfig["runnerBackend"],
): Promise<void> {
  // Only a Docker-backed deployment owns persistent MR containers. Docker
  // deployments with AX rollout still retire any retained Docker container.
  if (backend === "ax") return;
  const baseName = buildContainerName("mr", projectId, mergeRequestIid);
  const fallbackContainerId = generation > 1 ? `${baseName}-g${generation}` : baseName;
  await runner.stopPersistentContainer(recordedContainerId || fallbackContainerId);
}

export function messageFromError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Whether a merge_request delivery is allowed to REOPEN a CLOSED lifecycle.
 *
 * MR 3082 / a prior CI run recorded this sequence:
 *
 *   06:50:57.453  state=closed  action=close   updated_at=06:50:50
 *   06:50:58.383  state=opened  action=open    updated_at=06:50:53  <- reopened
 *
 * That third delivery is NOT out-of-order transit. GitLab creates an MR with
 * `merge_status: "preparing"` and DEFERS the `open` hook until the async
 * prepare job finishes; the delivery's `changes` block is
 * `{merge_status, updated_at, prepared_at}` with `preparing -> checking`, which
 * is that job completing. So the payload is not late in flight — it is
 * RENDERED late, and it is internally inconsistent:
 *
 *   created_at  06:50:43  the MR's creation, 7s BEFORE the close
 *   state/action opened/open  describe that same creation
 *   updated_at  06:50:53  the prepare write, 3s AFTER the close
 *
 * `state` and `action` describe 06:50:43. `updated_at` describes 06:50:53.
 * lifecycleForReservation consults only the timestamp, so it read a superseded
 * state as news and reopened a lifecycle that had been correctly closed 0.85s
 * earlier. Four prior investigations framed this as Sidekiq ordering and so
 * never found it: `updated_at` is the row's LAST-WRITE time, not the time of
 * the transition being announced. For every other action those coincide,
 * because the write IS the transition. For `open` they diverge.
 *
 * The rule below therefore does not compare timestamps at all. `action: "open"`
 * announces the MR's CREATION, and a close of that same MR necessarily
 * postdates its creation — so an `open` delivery can never be news against a
 * CLOSED lifecycle of that MR, whatever its `updated_at` says. It is blocked
 * unconditionally, and nothing else is.
 *
 * Deliberately NOT blocked: `action: "update"`. That shape is load-bearing for
 * two live user actions, both measured against this branch —
 *   - un-assigning the bot closes the lifecycle (shouldStopMergeRequestLifecycle,
 *     packages/gitlab/src/webhook.ts), and RE-assigning it arrives as
 *     `action: "update"` with an unchanged head. Blocking it would mean you can
 *     no longer re-request a review by re-adding the bot.
 *   - `/cancel` closes the lifecycle while the MR stays open in GitLab, so a
 *     later edit resurrects the agent.
 * The second is arguably wrong, but it shares a payload shape with the first,
 * and deciding it is a product call about what `/cancel` means. See the report
 * in tests/closed-lifecycle-task-creation.test.ts. This fix is orthogonal to
 * that decision: the CI failure no longer depends on it.
 */
export function lifecycleReopenEligibleFromPayload(payload: GitLabWebhookPayload): boolean {
  const objectAttributes = payload.object_attributes;
  if (!objectAttributes || typeof objectAttributes !== "object") {
    return true;
  }
  return (objectAttributes as Record<string, unknown>).action !== "open";
}

export function lifecycleEventTimeFromPayload(payload: GitLabWebhookPayload): string | undefined {
  const objectAttributes = payload.object_attributes;
  if (!objectAttributes || typeof objectAttributes !== "object") {
    return undefined;
  }
  const record = objectAttributes as Record<string, unknown>;
  const candidate = record.updated_at ?? record.created_at;
  if (typeof candidate !== "string") {
    return undefined;
  }
  const timestamp = new Date(candidate);
  return Number.isFinite(timestamp.getTime()) ? timestamp.toISOString() : undefined;
}
