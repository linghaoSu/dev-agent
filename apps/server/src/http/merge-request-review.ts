// Merge request review enqueue, head-change interruption and rerun matching,
// moved verbatim out of the former http/helpers.ts (consolidation-plan-2026-11
// §5 1.1).
import { scheduleTerminalStatusNoteUpdate, REQUEST_PATH_STATUS_NOTE_WRITEBACK_TIMEOUT_MS, type StatusNoteWritebackOptions } from "../status-note.ts";
import { buildMergeRequestRunnerContextReuse } from "./task-rerun.ts";
import { headShaFromMergeRequestPayload, mergeRequestFromPayload, projectFromPayload, reviewFollowupFromPayload, shouldAutoAssignBotReviewer, shouldConsiderBotSelfReviewTask, shouldCreateAssignedReviewTask, shouldCreateMergeRequestReviewFollowupTask, shouldQueryMergeRequestReviewers, shouldRerunMergeRequestReview, isMergeRequestReviewReRequested, botReviewAssignmentTransition, type GitLabMergeRequestDetails, type GitLabUserDetails } from "@ci-agent/gitlab";
import { MANUAL_REVIEW_RERUN_REASON, REVIEW_RE_REQUESTED_RERUN_REASON, type AgentName, type GitLabWebhookPayload, type Task, type TriggerType } from "@ci-agent/shared";
import type { ServerAppDependencies } from "../app.ts";
import type { AppConfig } from "../config.ts";
import { PREEMPTED_BY_NEWER_HEAD_MESSAGE, type CreateTaskInput } from "../store.ts";
import { headChangeCategory, interruptOldHeadTasks, revokeSupersededTaskProxyTokens, workspaceContainsHead } from "../head-change.ts";
import type { AgentRunner } from "@ci-agent/runner";
import { actorIdentityFromGitLabUser, resolveGitLabActor } from "../actor-identity.ts";
import { deniedLaunchBody, preflightLaunch } from "../task-launch-request.ts";
import { isRecord, enqueueWithQueuedStatusNote, cancelTaskIfActive, cancelMergeRequestReviewTask, messageFromError, lifecycleReopenEligibleFromPayload, lifecycleEventTimeFromPayload, type TaskCreationDeps } from "./task-enqueue.ts";

export function isMatchingManualReviewRerunTask(task: Task, agent: AgentName, generation: number | undefined, headSha?: string): boolean {
  return (
    task.trigger === "SLASH_REVIEW" &&
    task.command?.kind === "review" &&
    task.rerunReason === MANUAL_REVIEW_RERUN_REASON &&
    task.agent === agent &&
    task.headSha === headSha &&
    (generation === undefined || task.generation === generation)
  );
}

/**
 * A new MR head interrupted an automatic review still running on an older head
 * (`reserveMergeRequestReviewTask` returned `preemptedTaskId`, the task is
 * already SUPERSEDED): stop its runner and turn its status note into
 * "superseded". Both are best effort — a runner that fails to stop here is
 * stopped by the worker's cancellation watcher, which sees the task is no
 * longer RUNNING, and the worker writes the note when its run unwinds.
 */
export async function stopPreemptedMergeRequestReview(
  taskId: string,
  deps: Pick<TaskCreationDeps, "store" | "queue" | "statusReporter"> & { runner?: Pick<AgentRunner, "cancelTask"> },
  options: StatusNoteWritebackOptions = {},
): Promise<void> {
  const reason = PREEMPTED_BY_NEWER_HEAD_MESSAGE;
  await revokeSupersededTaskProxyTokens(deps.store, taskId);
  await deps.store.addLog(taskId, "system", "Task interrupted: a newer merge request head arrived").catch(() => undefined);
  await Promise.resolve().then(() => deps.runner?.cancelTask?.(taskId, reason)).catch(() => undefined);
  await scheduleTerminalStatusNoteUpdate(
    taskId,
    "SUPERSEDED",
    reason,
    deps.store,
    deps.statusReporter,
    deps.queue ? (retryTaskId, delayMs) => deps.queue!.enqueueReportRetry(retryTaskId, delayMs) : undefined,
    options,
  ).catch(() => undefined);
}

type HeadMovedHook = (mergeRequest: { projectId: number; mergeRequestIid: number }, stopRunner: (taskId: string, reason: string) => Promise<void>) => Promise<void>;

/**
 * A webhook moved the MR head (head-change.ts): every /review and fix task
 * still bound to an older head is interrupted — except a write task whose own
 * push this is — and every view still generating on an older head is
 * cancelled (§16.7). The automatic review was already handled by the
 * reservation. Runs only when this delivery actually moved the lifecycle head,
 * so a late redelivery of an older head interrupts nothing.
 */
async function interruptWorkOnOldHead(
  deps: Pick<TaskCreationDeps, "store" | "queue" | "statusReporter"> & { runner: Pick<AgentRunner, "cancelTask">; onHeadMoved: HeadMovedHook },
  projectId: number,
  mergeRequestIid: number,
  headSha: string,
  previousHeadSha: string | undefined,
): Promise<void> {
  const lifecycle = await deps.store.getMergeRequestLifecycle(projectId, mergeRequestIid).catch(() => undefined);
  if (lifecycle?.status !== "OPEN") {
    return;
  }
  const stopRunner = async (taskId: string, reason: string): Promise<void> => {
    await deps.runner.cancelTask?.(taskId, reason);
  };
  const headMoved = lifecycle.headSha === headSha && previousHeadSha !== headSha;
  if (headMoved) await interruptOldHeadTasks({
    store: deps.store,
    projectId,
    mergeRequestIid,
    headSha,
    generation: lifecycle.generation,
    isOwnPush: workspaceContainsHead,
    stopRunner,
    writeStatusNote: async (taskId, reason) => {
      await scheduleTerminalStatusNoteUpdate(
        taskId,
        "SUPERSEDED",
        reason,
        deps.store,
        deps.statusReporter,
        (retryTaskId, delayMs) => deps.queue.enqueueReportRetry(retryTaskId, delayMs),
        { writebackTimeoutMs: REQUEST_PATH_STATUS_NOTE_WRITEBACK_TIMEOUT_MS },
      );
    },
  }).catch(() => undefined);
  // review-view-design §16.7: capability modules stop their own work on an older head (the review view cancels the
  // views still generating there) through their lifecycle hook (1.3 H8); the worker's cancellation watcher stops any
  // runner this misses. A failing hook is ignored, as before.
  await deps.onHeadMoved({ projectId, mergeRequestIid }, stopRunner).catch(() => undefined);
}

/** GitLab's current head of the MR, or undefined when it cannot be read. */
async function currentMergeRequestHeadSha(
  gitlabClient: ServerAppDependencies["gitlabClient"],
  projectId: number,
  mergeRequestIid: number,
  details?: GitLabMergeRequestDetails,
): Promise<string | undefined> {
  if (details) {
    return headShaFromMergeRequestDetails(details);
  }
  if (!gitlabClient) {
    return undefined;
  }
  try {
    return headShaFromMergeRequestDetails(await gitlabClient.getMergeRequest(projectId, mergeRequestIid));
  } catch {
    return undefined;
  }
}

/** How long a webhook waits for GitLab's live view of the MR before falling back to the payload. */
export const LIVE_REVIEW_ASSIGNMENT_TIMEOUT_MS = 5_000;

export interface WebhookLogger {
  warn(obj: unknown, msg: string): void;
}

const timeMs = (time: string | undefined): number => (time ? Date.parse(time) : Number.NaN);

/** The latest of the finite candidates (epoch ms) as ISO, or undefined when there is none. */
function latestTime(...candidates: number[]): string | undefined {
  const finite = candidates.filter(Number.isFinite);
  return finite.length ? new Date(Math.max(...finite)).toISOString() : undefined;
}

/*
 * Lifecycle times for a reviewer change that GitLab's live MR has confirmed
 * (D-17). GitLab does not touch `updated_at` for a reviewer change, so the
 * removal and the re-add carry the same payload time and that time can no
 * longer decide the order; the live MR does. The times below only keep the
 * lifecycle ordered on GitLab's own clock, so later deliveries (a push stamps
 * `updated_at` no earlier than the reviewer change before it) are compared as
 * before. This server's clock is never used.
 */

/**
 * Close time for a confirmed removal: one millisecond before the payload's
 * `updated_at`, so a re-add carrying the same `updated_at` orders after the
 * close, but never before the generation started (the store would take the
 * close for a stale one).
 */
export function closeTimeForConfirmedRemoval(payloadTime: string | undefined, generationStartedAt: string | undefined): string | undefined {
  return latestTime(timeMs(payloadTime) - 1, timeMs(generationStartedAt));
}

/**
 * Reopen time for a confirmed re-add: the payload's `updated_at`, or one
 * millisecond after the close when that is not earlier (the store reopens
 * only on a time strictly after `closedAt`).
 */
export function reopenTimeForConfirmedReAdd(payloadTime: string | undefined, closedAt: string | undefined): string | undefined {
  return latestTime(timeMs(payloadTime), timeMs(closedAt) + 1);
}

/**
 * Whether GitLab has the MR open right now (and its `state`), and whether the bot is in its
 * review trigger field (reviewers; assignees in assignee mode). Undefined
 * when there is no client, the lookup fails or it takes longer than
 * LIVE_REVIEW_ASSIGNMENT_TIMEOUT_MS: the caller then keeps its payload-based
 * decision, and the fallback is logged. Used where the payload's `updated_at`
 * cannot order a reviewer change (botReviewAssignmentTransition, D-17).
 */
export async function liveBotReviewAssignment(
  input: {
    gitlabClient: ServerAppDependencies["gitlabClient"];
    config: Pick<AppConfig, "botUsername" | "mergeRequestReviewTrigger">;
    projectId: number;
    mergeRequestIid: number;
    details?: GitLabMergeRequestDetails;
    log?: WebhookLogger;
  },
): Promise<{ open: boolean; botAssigned: boolean; state?: string } | undefined> {
  const { gitlabClient, projectId, mergeRequestIid } = input;
  let details = input.details;
  if (!details) {
    if (!gitlabClient) {
      input.log?.warn({ projectId, mergeRequestIid }, "reviewer change: no GitLab client to read the MR, falling back to the payload");
      return undefined;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), LIVE_REVIEW_ASSIGNMENT_TIMEOUT_MS);
    });
    try {
      const result = await Promise.race([gitlabClient.getMergeRequest(projectId, mergeRequestIid), timeout]);
      if (result === "timeout") {
        input.log?.warn({ projectId, mergeRequestIid }, "reviewer change: GitLab MR lookup timed out, falling back to the payload");
        return undefined;
      }
      details = result;
    } catch (error) {
      input.log?.warn({ err: error, projectId, mergeRequestIid }, "reviewer change: GitLab MR lookup failed, falling back to the payload");
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }
  if (!details) {
    input.log?.warn({ projectId, mergeRequestIid }, "reviewer change: GitLab returned no MR, falling back to the payload");
    return undefined;
  }
  const users = (input.config.mergeRequestReviewTrigger ?? "reviewer") === "reviewer"
    ? mergeRequestDetailsReviewers(details)
    : Array.isArray(details.assignees) ? details.assignees : [];
  return {
    open: details.state === "opened",
    botAssigned: users.some((user) => user.username === input.config.botUsername),
    ...(details.state ? { state: details.state } : {}),
  };
}

/**
 * A push to an MR the bot does not review automatically (head-change.ts):
 * `queueAssignedMergeRequestReview` never runs for it, so its /review and fix
 * tasks still bound to an older head are interrupted here. Only when some such
 * task exists, and only when GitLab confirms the payload's head is the MR's
 * current head — a late delivery, or one GitLab cannot confirm, interrupts
 * nothing. Automatic review reservation is untouched (still by assignment).
 */
export async function interruptWorkOnMergeRequestPush(
  deps: Pick<TaskCreationDeps, "store" | "queue" | "statusReporter"> & {
    runner: Pick<AgentRunner, "cancelTask">;
    gitlabClient: ServerAppDependencies["gitlabClient"];
  },
  payload: GitLabWebhookPayload,
): Promise<string[]> {
  if (payload.object_kind !== "merge_request") {
    return [];
  }
  const headSha = headShaFromMergeRequestPayload(payload);
  if (!headSha) {
    return [];
  }
  const project = projectFromPayload(payload);
  const mergeRequest = mergeRequestFromPayload(payload);
  const lifecycle = await deps.store.getMergeRequestLifecycle(project.id, mergeRequest.iid);
  if (lifecycle?.status === "CLOSED") {
    return [];
  }
  const active = await deps.store.listActiveMergeRequestTasks(project.id, mergeRequest.iid);
  const candidates = active.filter((task) => {
    const category = headChangeCategory(task.trigger);
    return (category === "review" || category === "fix") && Boolean(task.headSha) && task.headSha !== headSha;
  });
  if (candidates.length === 0) {
    return [];
  }
  const currentHeadSha = await currentMergeRequestHeadSha(deps.gitlabClient, project.id, mergeRequest.iid);
  if (currentHeadSha !== headSha) {
    return [];
  }
  return interruptOldHeadTasks({
    store: deps.store,
    projectId: project.id,
    mergeRequestIid: mergeRequest.iid,
    headSha,
    ...(lifecycle ? { generation: lifecycle.generation } : {}),
    isOwnPush: workspaceContainsHead,
    stopRunner: async (taskId, reason) => {
      await deps.runner.cancelTask?.(taskId, reason);
    },
    writeStatusNote: async (taskId, reason) => {
      await scheduleTerminalStatusNoteUpdate(
        taskId,
        "SUPERSEDED",
        reason,
        deps.store,
        deps.statusReporter,
        (retryTaskId, delayMs) => deps.queue.enqueueReportRetry(retryTaskId, delayMs),
        { writebackTimeoutMs: REQUEST_PATH_STATUS_NOTE_WRITEBACK_TIMEOUT_MS },
      );
    },
  }).catch(() => []);
}

export async function queueAssignedMergeRequestReview(input: TaskCreationDeps & {
  payload: GitLabWebhookPayload;
  details?: GitLabMergeRequestDetails;
  runner: Pick<AgentRunner, "cancelTask">;
  gitlabClient: ServerAppDependencies["gitlabClient"];
  /** Capability-module work when this delivery moves the MR head (ports/module-hooks.ts onHeadMoved, 1.3 H8). */
  onHeadMoved: HeadMovedHook;
  log?: WebhookLogger;
}): Promise<Record<string, unknown>> {
  const project = projectFromPayload(input.payload);
  const mergeRequest = mergeRequestFromPayload(input.payload);
  const triggerActor = actorIdentityFromGitLabUser(input.payload.user, input.config.gitlabUrl);
  const payloadHeadSha = await resolveMergeRequestHeadSha(
    input.payload,
    project.id,
    mergeRequest.iid,
    input.gitlabClient,
    input.details,
  );
  if (!payloadHeadSha) {
    return { status: "ignored", reason: "missing_head_sha" };
  }
  // An MR update that neither brings new commits nor adds the bot as reviewer
  // (assignee, title, labels, description) does not rerun an MR that already
  // had an automatic review, even after a failed one (shouldRerunMergeRequestReview,
  // packages/gitlab/src/webhook.ts). An MR whose first review is still owed
  // keeps the previous behaviour.
  if (!shouldRerunMergeRequestReview(input.payload, input.config) &&
      await input.store.hasAutomaticMergeRequestReviewTask(project.id, mergeRequest.iid)) {
    await input.store.createAuditEvent({
      actor: triggerActor,
      action: "assign_review",
      source: "gitlab",
      result: "ignored",
      detail: `收到 webhook：MR 更新未带新提交、也未新指派机器人，不重跑评审 · ${payloadHeadSha.slice(0, 7)}`,
      projectId: project.id,
      mergeRequestIid: mergeRequest.iid,
    }).catch(() => undefined);
    return { status: "ignored", reason: "no_new_commits_or_bot_assignment", headSha: payloadHeadSha };
  }
  const existingLifecycle = await input.store.getMergeRequestLifecycle(project.id, mergeRequest.iid);
  // A head change interrupts work (head-change.ts), so a late or replayed
  // delivery of an older head must not pass for one: when the payload's head
  // differs from the lifecycle's, GitLab's current head decides. A lookup that
  // fails trusts the delivery, as before.
  if (existingLifecycle?.status === "OPEN" && existingLifecycle.headSha && existingLifecycle.headSha !== payloadHeadSha) {
    const currentHeadSha = await currentMergeRequestHeadSha(input.gitlabClient, project.id, mergeRequest.iid, input.details);
    if (currentHeadSha && currentHeadSha !== payloadHeadSha) {
      return { status: "ignored", reason: "stale_merge_request_head", headSha: payloadHeadSha, currentHeadSha };
    }
  }
  const activeTasks = existingLifecycle
    ? []
    : await input.store.listActiveMergeRequestTasks(project.id, mergeRequest.iid);
  const legacyActiveHeadSha = selectLegacyActiveHeadSha(activeTasks);

  const previousHeadSha = existingLifecycle?.lastReviewedSha ?? existingLifecycle?.headSha ?? legacyActiveHeadSha;
  const trigger: TriggerType = previousHeadSha && previousHeadSha !== payloadHeadSha
    ? "MR_UPDATED_REVIEW"
    : "MR_ASSIGNED_REVIEW";
  // The one creation path whose store reservation runs before credential preflight:
  // ask the gate for the effective agent up front so the reserved row is
  // created with the agent that will actually run (enforce obeys preference
  // rows; every other mode returns undefined and the default applies).
  const preferredAgent = await input.launchGate?.resolvePreferredAgent({
    project,
    mergeRequest,
    agent: input.config.defaultAgent,
    trigger,
    explicit: {},
    ...(triggerActor ? { triggerActor } : {}),
    headSha: payloadHeadSha,
  });
  const agent = preferredAgent ?? input.config.defaultAgent;
  // D-17: re-adding the bot after removing it carries the removal's own
  // `updated_at` (a reviewer change does not touch it), so the payload time
  // can never reopen the CLOSED lifecycle. GitLab's live state decides
  // instead: open MR with the bot assigned again reopens it, at a time just
  // after the close on GitLab's clock (reopenTimeForConfirmedReAdd). A stale
  // re-add (the bot is gone again) or a failed lookup keeps the payload time,
  // and with it the CLOSED answer.
  const assignmentTransition = botReviewAssignmentTransition(input.payload, input.config);
  let lifecycleEventTime = lifecycleEventTimeFromPayload(input.payload);
  // GitLab's live answer for a re-add to a CLOSED lifecycle: "reopen" (MR
  // open, bot assigned), "keep" (bot gone again, or MR closed), or undefined
  // when GitLab was not asked or could not answer.
  let liveVerdict: "reopen" | "keep" | undefined;
  if (existingLifecycle?.status === "CLOSED" && assignmentTransition === "added") {
    const live = await liveBotReviewAssignment({
      gitlabClient: input.gitlabClient,
      config: input.config,
      projectId: project.id,
      mergeRequestIid: mergeRequest.iid,
      ...(input.details ? { details: input.details } : {}),
      ...(input.log ? { log: input.log } : {}),
    });
    if (live) liveVerdict = live.open && live.botAssigned ? "reopen" : "keep";
    if (liveVerdict === "reopen") {
      lifecycleEventTime = reopenTimeForConfirmedReAdd(lifecycleEventTime, existingLifecycle.closedAt);
    }
  }
  // A CLOSED lifecycle stays closed when GitLab's live answer says so, however
  // new the payload time. Without a live answer the payload time decides, but
  // a confirmed removal closes one millisecond before its own updated_at
  // (closeTimeForConfirmedRemoval), so a delivery carrying that same
  // updated_at (a redelivered assignment, a re-add GitLab could not be asked
  // about) would pass for newer than the close: only a time past that
  // millisecond reopens.
  const heldClosed = existingLifecycle?.status === "CLOSED" && liveVerdict !== "reopen" && (
    liveVerdict === "keep" || timeMs(lifecycleEventTime) <= timeMs(existingLifecycle.closedAt) + 1
  );
  const refusal = await input.launchGate?.runnerRefusal?.({
    project, mergeRequest, agent, trigger, explicit: {}, lockAgent: true, triggerActor, headSha: payloadHeadSha,
  });
  if (refusal) {
    // A rejected review must not leave a fix running against a superseded head.
    await interruptWorkOnMergeRequestPush(input, input.payload);
    await input.store.createAuditEvent({
      actor: triggerActor, action: "assign_review", source: "gitlab", result: "runner_environment_unsupported",
      detail: refusal.noteText, projectId: project.id, mergeRequestIid: mergeRequest.iid,
    }).catch(() => undefined);
    return deniedLaunchBody(refusal);
  }
  const reservation = await input.store.reserveMergeRequestReviewTask({
    trigger,
    project,
    mergeRequest,
    agent,
    payload: input.payload,
    triggerActor,
    headSha: payloadHeadSha,
    lastReviewedSha: existingLifecycle?.lastReviewedSha,
    // A review re-requested from GitLab's Reviewer panel reruns even an
    // already reviewed head, like `/review` (REVIEW_RE_REQUESTED_RERUN_REASON).
    // Adding the bot to a lifecycle that is still OPEN does not: that is also
    // what a first assignment, the bot's own auto-assignment and a redelivered
    // webhook look like, and none of them should review the head twice.
    rerunReason: isMergeRequestReviewReRequested(input.payload, input.config)
      ? REVIEW_RE_REQUESTED_RERUN_REASON
      : trigger === "MR_UPDATED_REVIEW" ? "head_sha_changed" : "assigned_to_bot",
    lifecycleEventTime,
    lifecycleReopenEligible: lifecycleReopenEligibleFromPayload(input.payload) && !heldClosed,
  });
  await input.store.createAuditEvent({
    actor: triggerActor,
    action: "assign_review",
    source: "gitlab",
    result: reservation.status,
    detail: `收到 webhook：${trigger} · ${payloadHeadSha.slice(0, 7)}`,
    taskId: reservation.task?.id ?? reservation.enqueueTaskId,
    projectId: project.id,
    mergeRequestIid: mergeRequest.iid,
  }).catch(() => undefined);
  if (reservation.status === "ignored") {
    return {
      status: "ignored",
      reason: reservation.reason === "merge_request_closed"
        ? "merge_request_lifecycle_closed"
        : reservation.reason,
      headSha: payloadHeadSha,
    };
  }
  if (reservation.status === "pending_latest_head") {
    await interruptWorkOnOldHead(input, project.id, mergeRequest.iid, payloadHeadSha, existingLifecycle?.headSha);
    return {
      status: "pending_latest_head",
      taskId: reservation.task?.id,
      headSha: reservation.task?.headSha ?? payloadHeadSha,
    };
  }
  if (!reservation.enqueueTaskId) {
    throw new Error("Latest-head reservation did not return an enqueue task id");
  }
  if (reservation.preemptedTaskId) {
    await stopPreemptedMergeRequestReview(reservation.preemptedTaskId, input, {
      writebackTimeoutMs: REQUEST_PATH_STATUS_NOTE_WRITEBACK_TIMEOUT_MS,
    });
  }
  const lifecycleAfterReservation = await input.store.getMergeRequestLifecycle(project.id, mergeRequest.iid);
  const reservedTask = await input.store.getTask(reservation.enqueueTaskId);
  if (
    !lifecycleAfterReservation ||
    lifecycleAfterReservation.status === "CLOSED" ||
    !reservedTask ||
    (reservedTask.status !== "PENDING" && reservedTask.status !== "RUNNING")
  ) {
    await cancelTaskIfActive(
      reservation.enqueueTaskId,
      input.store,
      "Merge request lifecycle stopped before task was enqueued",
      input.queue,
      input.statusReporter,
      input.runner,
      // Also a webhook request path: the assigned-review arm bails out here when
      // the lifecycle closed mid-reservation, under the same ~10s deadline.
      { writebackTimeoutMs: REQUEST_PATH_STATUS_NOTE_WRITEBACK_TIMEOUT_MS },
    );
    return { status: "ignored", reason: "merge_request_lifecycle_closed", headSha: payloadHeadSha };
  }
  await interruptWorkOnOldHead(input, project.id, mergeRequest.iid, payloadHeadSha, existingLifecycle?.headSha);
  if (reservedTask.status === "RUNNING") {
    return {
      status: "ignored",
      reason: "head_sha_already_active",
      headSha: reservedTask.headSha ?? payloadHeadSha,
    };
  }
  // The one site where preflight runs AFTER creation rather than before.
  // `reserveMergeRequestReviewTask` decides `ignored(head_sha_already_reviewed)`
  // / `pending_latest_head` inside the store, so a preflight placed ahead of it
  // would turn "this head was already reviewed" into a user-visible rejection
  // plus a BLOCKED record for a task that was never going to be created. There
  // is no irreversible side effect between the reservation and the enqueue
  // below, so the guarantee that matters — nothing runs on an unresolved
  // credential — is unaffected; the reserved task is cancelled through the same
  // path the lifecycle-stopped branch above uses.
  const reviewPreflight = await preflightLaunch(input.launchGate, {
    project,
    mergeRequest,
    agent: reservedTask.agent ?? agent,
    trigger,
    explicit: {},
    // The agent was already obeyed at reservation time (or adopted from the
    // row the store handed back), so this preflight only resolves a credential
    // for it: without the lock, a preference flip between the reservation and
    // this call would resolve a different agent than the row already carries.
    lockAgent: true,
    ...(triggerActor ? { triggerActor } : {}),
    headSha: payloadHeadSha,
  });
  if (!reviewPreflight.admit) {
    // The lifecycle-aware cancel, not `cancelTaskIfActive`: the reservation
    // just made this task the lifecycle's `activeTaskId`, and a plain status
    // flip would leave that pointer on a CANCELLED row. Every later review on
    // this merge request that does not go through a reservation (a console
    // rerun) would then be marked SUPERSEDED at finalize, with no follow-up.
    await cancelMergeRequestReviewTask(
      reservedTask,
      input.store,
      input.queue,
      input.statusReporter,
      input.runner,
      {
        errorMessage: reviewPreflight.runnerUnsupported ? reviewPreflight.noteText : "Credential scope denied before launch",
        writebackTimeoutMs: REQUEST_PATH_STATUS_NOTE_WRITEBACK_TIMEOUT_MS,
      },
    );
    return deniedLaunchBody(reviewPreflight);
  }
  if (reviewPreflight.payload.providerPreResolved) {
    const enqueueTaskId = reservation.enqueueTaskId;
    // The only site that writes the pre-resolution AFTER creation, because the
    // reservation happens inside the store. Read-modify-write is safe here
    // only because nothing else updates this task's payload between the
    // reservation and the enqueue two lines below — if that ever stops being
    // true, this needs a single-key patch instead.
    await input.store.updateTaskIfStatus(reservation.enqueueTaskId, "PENDING", {
      payload: {
        ...(isRecord(reservedTask.payload) ? reservedTask.payload : {}),
        providerPreResolved: reviewPreflight.payload.providerPreResolved,
      },
    }).catch(async (error: unknown) => {
      // Silently dropping this would make a task look like it
      // was never pre-resolved, which is indistinguishable from a gate bug.
      await input.store.addLog(
        enqueueTaskId,
        "system",
        `Failed to persist credential pre-resolution: ${messageFromError(error)}`,
      ).catch(() => undefined);
      return undefined;
    });
  }
  await enqueueWithQueuedStatusNote(reservation.enqueueTaskId, input.queue, input.store, input.statusReporter);
  return { status: "queued", taskId: reservation.enqueueTaskId };
}

export async function queueMergeRequestReviewFollowup(input: TaskCreationDeps & {
  payload: GitLabWebhookPayload;
  gitlabClient: ServerAppDependencies["gitlabClient"];
}): Promise<Record<string, unknown>> {
  if (!input.gitlabClient) {
    return { status: "ignored", reason: "missing_gitlab_client" };
  }
  const decisionConfig = {
    botUsername: input.config.botUsername,
    ignoredUsers: input.config.ignoredUsers,
    mergeRequestReviewTrigger: input.config.mergeRequestReviewTrigger,
  };
  const project = projectFromPayload(input.payload);
  const mergeRequest = mergeRequestFromPayload(input.payload);
  const details = await input.gitlabClient.getMergeRequest(project.id, mergeRequest.iid).catch(() => undefined);
  if (!details || !shouldCreateMergeRequestReviewFollowupTask(input.payload, decisionConfig, details)) {
    return { status: "ignored" };
  }
  const reviewFollowup = reviewFollowupFromPayload(input.payload);
  if (!reviewFollowup) {
    return { status: "ignored" };
  }
  const lifecycle = await input.store.getMergeRequestLifecycle(project.id, mergeRequest.iid);
  if (lifecycle?.status === "CLOSED") {
    return { status: "ignored", reason: "merge_request_lifecycle_closed", mergeRequestIid: mergeRequest.iid };
  }
  const headSha = headShaFromMergeRequestDetails(details);
  if (!headSha) return { status: "ignored", reason: "missing_head_sha" };
  const generation = lifecycle?.generation ?? 1;
  const contextReuse = await buildMergeRequestRunnerContextReuse({
    store: input.store,
    projectId: project.id,
    mergeRequestIid: mergeRequest.iid,
    headSha,
    generation,
  });
  // The human who replied in the bot's review discussion is the trigger actor,
  // same rule as issue label automation. Without it the resolver runs
  // `actorless` and only sees system bindings, skipping project/group ones.
  const followupActor = await resolveGitLabActor(input.payload.user, input.config.gitlabUrl, input.gitlabClient);
  const followupPreflight = await preflightLaunch(input.launchGate, {
    project,
    mergeRequest,
    agent: input.config.defaultAgent,
    trigger: "MR_FIX_PLAN",
    explicit: {},
    ...(followupActor ? { triggerActor: followupActor } : {}),
    headSha,
  });
  if (!followupPreflight.admit) {
    return deniedLaunchBody(followupPreflight);
  }
  // A review follow-up carries no explicit agent, so under enforce the gate's
  // obeyed agent is the one that runs.
  const followupAgent = followupPreflight.payload.providerPreResolved?.agent ?? input.config.defaultAgent;
  const reservation = await input.store.tryCreateTask({
    trigger: "MR_FIX_PLAN",
    project,
    mergeRequest,
    agent: followupAgent,
    ...(followupActor ? { triggerActor: followupActor } : {}),
    payload: {
      webhook: input.payload,
      reviewFollowup,
      mrFixPlan: {
        source: {
          kind: "review_followup",
          discussionId: reviewFollowup.discussionId,
          noteId: reviewFollowup.noteId,
          noteBody: reviewFollowup.noteBody,
          authorUsername: reviewFollowup.authorUsername,
        },
        previousTaskId: contextReuse.previous?.taskId,
        previousContextSource: contextReuse.previous?.source,
        inheritContext: contextReuse.inheritContext,
      },
      runnerContextReuse: contextReuse,
      ...followupPreflight.payload,
    },
    dedupeSuffix: `review-followup-plan:${reviewFollowup.discussionId}`,
    headSha,
    lastReviewedSha: lifecycle?.lastReviewedSha,
    generation,
    containerId: lifecycle?.status === "OPEN" ? lifecycle.containerId : undefined,
    workspacePath: lifecycle?.status === "OPEN" ? lifecycle.workspacePath : undefined,
  });
  if (!reservation.created) {
    return { status: "queued", taskId: reservation.task.id, deduped: true };
  }
  await input.store.addLog(
    reservation.task.id,
    "system",
    `Queued MR fix plan for GitLab review discussion ${reviewFollowup.discussionId}`,
  );
  await enqueueWithQueuedStatusNote(reservation.task.id, input.queue, input.store, input.statusReporter);
  return { status: "queued", taskId: reservation.task.id, deduped: false };
}

export async function resolveAssignedReviewTask(
  payload: GitLabWebhookPayload,
  decisionConfig: {
    botUsername: string;
    ignoredUsers: string[];
    mergeRequestReviewTrigger: AppConfig["mergeRequestReviewTrigger"];
  },
  gitlabClient: ServerAppDependencies["gitlabClient"],
): Promise<{ shouldCreate: boolean; details?: GitLabMergeRequestDetails }> {
  if (shouldCreateAssignedReviewTask(payload, decisionConfig)) {
    return { shouldCreate: true };
  }
  if (shouldConsiderBotSelfReviewTask(payload, decisionConfig)) {
    if (!gitlabClient) {
      return { shouldCreate: false };
    }

    const project = projectFromPayload(payload);
    const mergeRequest = mergeRequestFromPayload(payload);
    const details = await gitlabClient.getMergeRequest(project.id, mergeRequest.iid);
    return {
      shouldCreate: details.author?.username === decisionConfig.botUsername &&
        mergeRequestDetailsReviewers(details).some((user) => user.username === decisionConfig.botUsername),
      details,
    };
  }
  if (!shouldQueryMergeRequestReviewers(payload, decisionConfig) || !gitlabClient) {
    return { shouldCreate: false };
  }

  const project = projectFromPayload(payload);
  const mergeRequest = mergeRequestFromPayload(payload);
  const details = await gitlabClient.getMergeRequest(project.id, mergeRequest.iid);
  return {
    shouldCreate: mergeRequestDetailsReviewers(details).some((user) => user.username === decisionConfig.botUsername),
    details,
  };
}

export async function resolveAutoAssignedBotReviewerTask(
  payload: GitLabWebhookPayload,
  decisionConfig: {
    botUsername: string;
    ignoredUsers: string[];
    mergeRequestReviewTrigger: AppConfig["mergeRequestReviewTrigger"];
    autoAssignBotReviewer?: boolean;
    autoAssignBotReviewerProjects?: string[];
  },
  gitlabClient: ServerAppDependencies["gitlabClient"],
  details?: GitLabMergeRequestDetails,
): Promise<{ shouldCreate: boolean; details?: GitLabMergeRequestDetails }> {
  if (!shouldAutoAssignBotReviewer(payload, decisionConfig)) {
    return { shouldCreate: false, details };
  }
  if (!gitlabClient?.getCurrentUser || !gitlabClient.updateMergeRequestReviewers) {
    return { shouldCreate: false, details };
  }

  const project = projectFromPayload(payload);
  const mergeRequest = mergeRequestFromPayload(payload);
  const currentDetails = details ?? await gitlabClient.getMergeRequest(project.id, mergeRequest.iid);
  const botUser = await resolveBotReviewerUser(gitlabClient, decisionConfig.botUsername);
  if (typeof botUser.id !== "number") {
    throw new Error(`Unable to resolve GitLab bot user id for ${decisionConfig.botUsername}`);
  }

  const reviewerIds = mergeRequestReviewerIds(currentDetails);
  if (reviewerIds.includes(botUser.id)) {
    return { shouldCreate: true, details: currentDetails };
  }

  const updatedDetails = await gitlabClient.updateMergeRequestReviewers({
    projectId: project.id,
    mergeRequestIid: mergeRequest.iid,
    reviewerIds: [...reviewerIds, botUser.id],
  });
  return {
    shouldCreate: true,
    details: {
      ...currentDetails,
      ...(updatedDetails ?? {}),
    },
  };
}

export async function resolveBotReviewerUser(
  gitlabClient: NonNullable<ServerAppDependencies["gitlabClient"]>,
  botUsername: string,
): Promise<GitLabUserDetails> {
  const currentUser = await gitlabClient.getCurrentUser?.();
  if (typeof currentUser?.id === "number" && (!currentUser.username || currentUser.username === botUsername)) {
    return currentUser;
  }

  const configuredUser = await gitlabClient.getUserByUsername?.(botUsername);
  if (typeof configuredUser?.id === "number") {
    return configuredUser;
  }
  if (currentUser && !currentUser.username) {
    return currentUser;
  }
  return {};
}

export async function resolveMergeRequestHeadSha(
  payload: GitLabWebhookPayload,
  projectId: number,
  mergeRequestIid: number,
  gitlabClient: ServerAppDependencies["gitlabClient"],
  details?: GitLabMergeRequestDetails,
): Promise<string | undefined> {
  const payloadHeadSha = headShaFromMergeRequestPayload(payload);
  if (payloadHeadSha) {
    return payloadHeadSha;
  }
  if (details) {
    return headShaFromMergeRequestDetails(details);
  }
  if (!gitlabClient) {
    return undefined;
  }
  const remoteDetails = await gitlabClient.getMergeRequest(projectId, mergeRequestIid);
  return headShaFromMergeRequestDetails(remoteDetails);
}

export function mergeRequestWithDetails(
  mergeRequest: NonNullable<CreateTaskInput["mergeRequest"]>,
  details: GitLabMergeRequestDetails,
): NonNullable<CreateTaskInput["mergeRequest"]> {
  return {
    ...mergeRequest,
    title: mergeRequest.title ?? details.title,
    webUrl: mergeRequest.webUrl ?? details.web_url ?? details.webUrl,
  };
}

export function headShaFromMergeRequestDetails(details: GitLabMergeRequestDetails): string | undefined {
  return details.sha ?? details.diff_refs?.head_sha ?? details.head_pipeline?.sha;
}

export function mergeRequestDetailsReviewers(details: GitLabMergeRequestDetails): Array<{ username?: string }> {
  return Array.isArray(details.reviewers) ? details.reviewers : [];
}

export function mergeRequestReviewerIds(details: GitLabMergeRequestDetails): number[] {
  const reviewerIds = new Set<number>();
  for (const id of details.reviewer_ids ?? []) {
    if (typeof id === "number") {
      reviewerIds.add(id);
    }
  }
  for (const reviewer of details.reviewers ?? []) {
    if (typeof reviewer.id === "number") {
      reviewerIds.add(reviewer.id);
    }
  }
  return [...reviewerIds];
}

export function isAutomaticMergeRequestReviewTrigger(trigger: TriggerType): boolean {
  return trigger === "MR_ASSIGNED_REVIEW" || trigger === "MR_UPDATED_REVIEW";
}

export function selectLegacyActiveHeadSha(tasks: Task[]): string | undefined {
  return tasks
    .filter((task) => task.headSha && isAutomaticMergeRequestReviewTrigger(task.trigger))
    .sort(compareLegacyActiveTasks)[0]?.headSha;
}

export function compareLegacyActiveTasks(left: Task, right: Task): number {
  return legacyActiveTaskPriority(left) - legacyActiveTaskPriority(right) ||
    left.createdAt.localeCompare(right.createdAt);
}

export function legacyActiveTaskPriority(task: Task): number {
  return task.status === "RUNNING" ? 0 : 1;
}
