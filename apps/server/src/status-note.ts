import type { FastifyInstance } from "fastify";
import { personalTaskChanged } from "./personal-task-status.ts";
import { GitLabRequestError } from "@ci-agent/gitlab";
import type { Task } from "@ci-agent/shared";
import { isRetiredTerminalTurnQuestion, publicMrQuestionFromTask } from "./review-question/public-task.ts";
import { readDockerLiveQuestionPin } from "./runtime/docker/live-question-task.ts";
import { classifyGitLabReportError, nextReportDelayMs, type GitLabReporter } from "./reporter.ts";
import { isPinnedSubstrateReview, isPublicMergeRequestAsk, isWaitingForSubstrateWorker } from "./runner-route.ts";
import type { TaskStore, UpdateTaskPatch } from "./store.ts";
import { StatusNoteCreationInProgressError } from "./worker-support/misc.ts";
import { isReportableStatus, isReportSuccessStatus } from "./worker-support/report-status.ts";

const STATUS_NOTE_WRITEBACK_TIMEOUT_MS = 45_000;
const WORKER_READINESS_NOTE_TIMEOUT_MS = 2_500;
/**
 * Bound applied only where a GitLab webhook delivery is blocked on our reply.
 *
 * GitLab gives a webhook ~10s before it records the delivery as failed (empty
 * body, uniform 10.0-10.2s duration in the delivery log). The default 45s
 * writeback budget is 4.5x that, so a single slow status-note PUT loses the
 * delivery. Measured against the live log for hook 2062: successful deliveries
 * run p50=0.10s, p90=0.26s, max=2.27s, so 5s clears the observed worst case by
 * >2x while leaving half the deadline for the teardown steps behind it.
 *
 * A timeout here is NOT a dropped write: the message matches
 * `classifyGitLabReportError`'s retryable branch, so it lands in the existing
 * durable RETRY_SCHEDULED / enqueueReportRetry path that `reconcileReportRetries`
 * drains at boot.
 */
export const REQUEST_PATH_STATUS_NOTE_WRITEBACK_TIMEOUT_MS = 5_000;
const TERMINAL_STATUS_NOTE_PENDING_PREFIX = "terminal status note update pending: ";
type ReportStateGuard = {
  reportStatus: NonNullable<Task["reportStatus"]>;
  reportAttempts: number;
  nextReportAt?: string;
};

export type TerminalStatusReporter = Partial<Pick<GitLabReporter, "reportSuppressedStatus">>;

/**
 * `writebackTimeoutMs` caps the GitLab PUT for callers that hold an open
 * webhook delivery. Omit it (background retries, worker) to keep the 45s budget.
 */
export type StatusNoteWritebackOptions = { writebackTimeoutMs?: number };
export type StatusReporter = Pick<GitLabReporter, "reportQueued"> & Partial<Pick<GitLabReporter, "recoverCommitsStatusNote">> & TerminalStatusReporter;

type StatusNoteDrain = {
  pending: Set<Promise<void>>;
  tasks: Map<string, Set<Promise<void>>>;
  retries: Set<ReturnType<typeof setTimeout>>;
  retriesStopped: boolean;
  backgroundFailures: Set<string | undefined>;
};
const statusNoteDrains = new WeakMap<TaskStore, StatusNoteDrain>();
const runningStatusNotes = new WeakMap<TaskStore, Map<string, Promise<void>>>();

// Some GitLab requests outlive their HTTP response deadline. Track from startup
// so both the recovering Worker and, after HTTP shutdown, the process can wait.
export function registerStatusNoteDrain(app: FastifyInstance, store: TaskStore): void {
  enableStatusNoteDrain(store);
  app.addHook("onClose", async () => {
    stopStatusNoteRetries(store);
    await drainStatusNoteWork(store);
  });
}

export function enableStatusNoteDrain(store: TaskStore): void {
  if (!statusNoteDrains.has(store)) {
    statusNoteDrains.set(store, { pending: new Set(), tasks: new Map(), retries: new Set(), retriesStopped: false, backgroundFailures: new Set() });
  }
}

export function stopStatusNoteRetries(store: TaskStore): void {
  const drain = statusNoteDrains.get(store);
  if (!drain) return;
  drain.retriesStopped = true;
  for (const retry of drain.retries) clearTimeout(retry);
  drain.retries.clear();
}

export async function drainStatusNoteWork(store: TaskStore, taskId?: string): Promise<void> {
  const drain = statusNoteDrains.get(store);
  if (!drain) return;
  // A Worker can drain its task before completion/recovery, keeping its heartbeat.
  // The final whole-store drain runs after HTTP/Worker drain. Neither empty result is cached.
  const pending = () => taskId === undefined ? drain.pending : drain.tasks.get(taskId);
  while (pending()?.size) await Promise.all([...pending()!]);
  const failed = taskId === undefined ? drain.backgroundFailures.size > 0 : drain.backgroundFailures.has(taskId);
  if (failed) throw new Error("GitLab status note drain failed; pending writeback state retained");
}

function trackStatusNoteWork<T>(store: TaskStore, taskId: string | undefined, work: Promise<T>): Promise<T> {
  const drain = statusNoteDrains.get(store);
  if (!drain) return work;
  const settled = work.then(() => undefined, () => undefined);
  drain.pending.add(settled);
  const taskPending = taskId === undefined ? undefined : drain.tasks.get(taskId) ?? new Set<Promise<void>>();
  if (taskId !== undefined && taskPending) {
    drain.tasks.set(taskId, taskPending);
    taskPending.add(settled);
  }
  void settled.then(() => {
    drain.pending.delete(settled);
    taskPending?.delete(settled);
    if (taskId !== undefined && taskPending?.size === 0 && drain.tasks.get(taskId) === taskPending) drain.tasks.delete(taskId);
  });
  return work;
}

function trackStatusNoteBackgroundWork(store: TaskStore, taskId: string | undefined, work: Promise<void>): void {
  trackStatusNoteWork(store, taskId, work);
  const drain = statusNoteDrains.get(store);
  if (drain) void work.catch(() => { drain.backgroundFailures.add(taskId); });
}

export type TerminalStatusNoteStatus =
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED"
  | "BLOCKED_AUTH"
  | "SUPERSEDED"
  | "FAILED_POLICY"
  | "COMPLETED_WITH_POLICY_VIOLATION"
  | "BLOCKED_CREDENTIAL_SCOPE";

export async function claimQueuedStatusNoteCreation(
  taskId: string | undefined,
  store: TaskStore,
  statusReporter: StatusReporter | undefined,
): Promise<Task | undefined> {
  if (!taskId || !statusReporter) {
    return undefined;
  }
  const task = await store.getTask(taskId);
  if (!task || task.statusNoteId || task.statusNoteState || !shouldCreateQueuedStatusNote(task)) {
    return undefined;
  }
  const claimedTask = await store.claimStatusNoteCreation(task.id);
  if (!claimedTask || !shouldCreateQueuedStatusNote(claimedTask)) {
    return undefined;
  }
  return claimedTask;
}

export function scheduleClaimedQueuedStatusNote(
  claimedTask: Task | undefined,
  store: TaskStore,
  statusReporter: StatusReporter | undefined,
): void {
  trackStatusNoteBackgroundWork(store, claimedTask?.id, createClaimedQueuedStatusNote(claimedTask, store, statusReporter).then(() => undefined));
}

function isBoundPublicQuestion(task: Task): boolean {
  return Boolean(readDockerLiveQuestionPin(task) || (isPublicMergeRequestAsk(task) && publicMrQuestionFromTask(task)));
}

export async function ensurePublicQuestionStatusNote(
  task: Task,
  store: TaskStore,
  statusReporter: StatusReporter,
  signal?: AbortSignal,
): Promise<Task> {
  if (!isBoundPublicQuestion(task) || task.statusNoteId) return task;
  return ensureSingleStatusNote(task, store, statusReporter, signal);
}

export async function ensureSingleStatusNote(
  task: Task, store: TaskStore, statusReporter: StatusReporter, signal?: AbortSignal,
): Promise<Task> {
  if (task.statusNoteId || (!isBoundPublicQuestion(task) && task.trigger !== "CI_COMMITS")) return task;
  const unconfirmed = () => new Error(task.trigger === "CI_COMMITS" ? "Commits status note was not confirmed"
    : `${readDockerLiveQuestionPin(task) ? "Docker" : "Substrate"} question status note was not confirmed`);
  // FAILED includes legacy and ambiguous writes. Retrying those could create
  // a second note even if no response or note ID reached the server.
  if (task.statusNoteState !== undefined && task.statusNoteState !== "RETRYABLE") {
    if (task.trigger === "CI_COMMITS" && task.statusNoteState !== "CREATING") {
      const id = await statusReporter.recoverCommitsStatusNote?.(task);
      signal?.throwIfAborted();
      if (id) return store.updateTask(task.id, { statusNoteState: "CREATED", statusNoteId: id });
    }
    throw unconfirmed();
  }
  signal?.throwIfAborted();
  if (task.reportStatus !== "SENDING" || !task.nextReportAt) throw new StatusNoteCreationInProgressError();
  const claimed = await store.claimStatusNoteCreation(task.id, {
    reportAttempts: task.reportAttempts ?? 0, nextReportAt: task.nextReportAt,
  });
  if (!claimed) throw new StatusNoteCreationInProgressError();
  const created = await trackStatusNoteWork(store, task.id, createClaimedQueuedStatusNote(claimed, store, statusReporter, true, signal));
  if (!created?.statusNoteId) throw unconfirmed();
  return created;
}

export async function resetQueuedStatusNoteClaim(taskId: string, store: TaskStore): Promise<void> {
  const task = await store.getTask(taskId);
  if (task?.statusNoteState !== "CREATING" || task.statusNoteId) {
    return;
  }
  await store.updateTask(taskId, { statusNoteState: undefined });
}

export function scheduleRunningStatusNoteUpdate(
  taskId: string,
  store: TaskStore,
  statusReporter: TerminalStatusReporter | undefined,
  transition?: { runOwner: string; waiting: boolean },
): Promise<void> {
  const updates = runningStatusNotes.get(store) ?? new Map<string, Promise<void>>();
  runningStatusNotes.set(store, updates);
  const work = Promise.resolve(updates.get(taskId))
    .then(() => updateRunningStatusNote(taskId, store, statusReporter, transition))
    .then(() => undefined)
    .catch((error: unknown) => store.addLog(taskId, "gitlab", `Failed to update GitLab status note: ${messageFromError(error)}`)
      .then(() => undefined, () => undefined));
  updates.set(taskId, work);
  void work.then(() => { if (updates.get(taskId) === work) updates.delete(taskId); });
  return trackStatusNoteWork(store, taskId, work);
}

export function waitForRunningStatusNote(taskId: string, store: TaskStore): Promise<void> | undefined {
  return runningStatusNotes.get(store)?.get(taskId);
}

/**
 * The task found its MR / workspace lease busy and went back to the queue.
 * Written once per holder (the caller dedupes): the note says what the task
 * waits on instead of flipping to RUNNING on every retry. Returns whether a
 * note was written.
 */
export async function updateWaitingStatusNote(
  taskId: string,
  holder: { trigger: string; taskUrl?: string } | undefined,
  store: TaskStore,
  statusReporter: TerminalStatusReporter | undefined,
): Promise<boolean> {
  const task = await store.getTask(taskId);
  if (!task?.statusNoteId || task.status !== "PENDING" || isRetiredTerminalTurnQuestion(task) || !statusReporter?.reportSuppressedStatus) {
    return false;
  }
  try {
    await withStatusNoteWritebackTimeout(store, task.id, () =>
      statusReporter.reportSuppressedStatus?.(task, {
        status: "PENDING",
        title: "CI Agent 任务等待工作区",
        lines: [waitingStatusLine(holder)],
      })
    );
    await store.addLog(task.id, "gitlab", `Updated GitLab status note ${task.statusNoteId} as waiting for workspace`);
    return true;
  } catch (error) {
    await store.addLog(task.id, "gitlab", `Failed to update GitLab status note: ${messageFromError(error)}`)
      .catch(() => undefined);
    return false;
  }
}

function waitingStatusLine(holder: { trigger: string; taskUrl?: string } | undefined): string {
  if (!holder) {
    return "等待工作区（被其他任务占用）。";
  }
  const link = holder.taskUrl ? `，[占用任务](${holder.taskUrl})` : "";
  return `等待工作区（被 \`${holder.trigger}\` 任务占用${link}）。`;
}

async function updateRunningStatusNote(
  taskId: string,
  store: TaskStore,
  statusReporter: TerminalStatusReporter | undefined,
  transition?: { runOwner: string; waiting: boolean },
): Promise<boolean> {
  const task = await store.getTask(taskId);
  if (!task?.statusNoteId || task.status !== "RUNNING" || isRetiredTerminalTurnQuestion(task) || task.statusNoteState === "CREATING"
      || !statusReporter?.reportSuppressedStatus) {
    return false;
  }
  const waiting = isWaitingForSubstrateWorker(task);
  if (transition && (waiting !== transition.waiting || task.runOwner !== transition.runOwner
      || !(Date.parse(task.runClaimUntil ?? "") > Date.now()))) return false;
  const status = waiting ? "WAITING_FOR_WORKER" : "RUNNING";
  const note = {
    status,
    title: waiting ? "CI Agent 任务等待 Worker 就绪" : "CI Agent 任务运行中",
    lines: [waiting ? "CI Agent 正在重试启动同一任务，Worker 就绪后将继续执行。" : runningStatusLine(task)],
  };
  if (transition || waiting) {
    // Keep capacity updates brief so a terminal write can supersede them promptly.
    const signal = AbortSignal.timeout(WORKER_READINESS_NOTE_TIMEOUT_MS);
    await withStatusNoteWritebackTimeout(
      store, task.id, () => statusReporter.reportSuppressedStatus?.(task, note, { signal }),
      WORKER_READINESS_NOTE_TIMEOUT_MS,
    );
  } else {
    await withStatusNoteWritebackTimeout(store, task.id, () => statusReporter.reportSuppressedStatus?.(task, note));
  }
  await store.addLog(task.id, "gitlab", `Updated GitLab status note ${task.statusNoteId} as ${status}`);
  return true;
}

async function createClaimedQueuedStatusNote(
  claimedTask: Task | undefined,
  store: TaskStore,
  statusReporter: StatusReporter | undefined,
  reportingPublicQuestion = false,
  signal?: AbortSignal,
): Promise<Task | undefined> {
  if (!claimedTask || !statusReporter) return;
  try {
    const latestTask = await store.getTask(claimedTask.id);
    if (!latestTask || isRetiredTerminalTurnQuestion(latestTask) || latestTask.statusNoteState !== "CREATING" || latestTask.statusNoteId) return;
    const publicQuestion = isBoundPublicQuestion(latestTask);
    const singleNote = publicQuestion || latestTask.trigger === "CI_COMMITS";
    const eligible = reportingPublicQuestion
      ? singleNote && isReportableStatus(latestTask.status)
      : publicQuestion && isReportSuccessStatus(latestTask.status) || latestTask.status === "PENDING" || latestTask.status === "RUNNING";
    if (!eligible) return;
    if (reportingPublicQuestion && (latestTask.reportStatus !== "SENDING" ||
        latestTask.nextReportAt !== claimedTask.nextReportAt ||
        latestTask.reportAttempts !== claimedTask.reportAttempts)) return;
    signal?.throwIfAborted();
    let statusNoteId: string | undefined;
    try {
      statusNoteId = await statusReporter.reportQueued(latestTask);
    } catch (error) {
      // GitLab's explicit rate-limit rejection precedes the write. Timeouts,
      // connection failures and 5xx responses cannot prove that no note exists.
      const retryable = singleNote && error instanceof GitLabRequestError && error.statusCode === 429;
      await store.updateTask(claimedTask.id, { statusNoteState: retryable ? "RETRYABLE" : "FAILED" });
      await store.addLog(claimedTask.id, "gitlab", `Failed to create GitLab status note: ${messageFromError(error)}`);
      if (reportingPublicQuestion && retryable) throw error;
      return;
    }
    const updatedTask = await store.updateTask(claimedTask.id, {
      statusNoteId,
      statusNoteState: singleNote && !statusNoteId ? "FAILED" : "CREATED",
    });
    await store.addLog(
      claimedTask.id,
      "gitlab",
      statusNoteId === undefined
        ? "Created GitLab status note without a returned note id"
        : `Created GitLab status note ${statusNoteId}`,
    );
    const terminalStatus = terminalStatusNotePendingStatus(updatedTask) ?? terminalStatusNoteOnlyStatus(updatedTask.status);
    if (updatedTask.status === "RUNNING") {
      trackStatusNoteBackgroundWork(store, updatedTask.id, scheduleRunningStatusNoteUpdate(updatedTask.id, store, statusReporter));
    }
    if (terminalStatus) {
      trackStatusNoteBackgroundWork(store, updatedTask.id, scheduleTerminalStatusNoteUpdate(
        updatedTask.id,
        terminalStatus,
        terminalStatusNoteFallbackReason(
          updatedTask,
          updatedTask.errorMessage ?? terminalStatusDefaultLine(terminalStatus),
        ),
        store,
        statusReporter,
      ));
    }
    return updatedTask;
  } catch (error) {
    const current = await store.getTask(claimedTask.id).catch(() => undefined);
    if (current?.statusNoteState === "CREATING") {
      await store.updateTask(claimedTask.id, { statusNoteState: "FAILED" }).catch(() => undefined);
    }
    if (reportingPublicQuestion) throw error;
    await store.addLog(claimedTask.id, "gitlab", `Failed to create GitLab status note: ${messageFromError(error)}`);
  }
}

/**
 * Creates a status note that is terminal from the start and stores its id.
 *
 * The launch gate rejects BEFORE the task ever enters the queue, so there is
 * no "已排队" note to flip: writing one first and immediately overwriting it
 * would put a queued state on the merge request that was never true. `lines`
 * comes straight from the caller and deliberately does NOT go through
 * `terminalStatusNoteFallbackReason`, which would substitute
 * `task.errorMessage`.
 *
 * Returns whether the note was written — a failure here costs one note, and
 * must never turn a rejection into an admission.
 */
export function createTerminalStatusNote(
  task: Task,
  status: TerminalStatusNoteStatus,
  lines: string[],
  store: TaskStore,
  statusReporter: StatusReporter | undefined,
): Promise<boolean> {
  return trackStatusNoteWork(store, task.id, createTerminalStatusNoteWork(task, status, lines, store, statusReporter));
}

async function createTerminalStatusNoteWork(
  task: Task,
  status: TerminalStatusNoteStatus,
  lines: string[],
  store: TaskStore,
  statusReporter: StatusReporter | undefined,
): Promise<boolean> {
  if (!statusReporter?.reportSuppressedStatus) {
    return false;
  }
  try {
    const statusNoteId = await statusReporter.reportSuppressedStatus(
      task,
      { status, title: terminalStatusTitle(status), lines },
      { createIfMissing: true },
    );
    if (statusNoteId === undefined) {
      return false;
    }
    await store.updateTask(task.id, { statusNoteId, statusNoteState: "CREATED" });
    await store.addLog(task.id, "gitlab", `Created terminal GitLab status note ${statusNoteId} as ${status}`);
    return true;
  } catch (error) {
    await store.addLog(task.id, "gitlab", `Failed to create terminal GitLab status note: ${messageFromError(error)}`)
      .catch(() => undefined);
    return false;
  }
}

export function scheduleTerminalStatusNoteUpdate(
  taskId: string,
  status: TerminalStatusNoteStatus,
  fallbackReason: string,
  store: TaskStore,
  statusReporter: TerminalStatusReporter | undefined,
  enqueueReportRetry?: (taskId: string, delayMs: number) => Promise<void>,
  options: StatusNoteWritebackOptions = {},
): Promise<void> {
  personalTaskChanged(store, taskId);
  return trackStatusNoteWork(store, taskId, scheduleTerminalStatusNoteUpdateWork(
    taskId, status, fallbackReason, store, statusReporter, enqueueReportRetry, options,
  ));
}

async function scheduleTerminalStatusNoteUpdateWork(
  taskId: string,
  status: TerminalStatusNoteStatus,
  fallbackReason: string,
  store: TaskStore,
  statusReporter: TerminalStatusReporter | undefined,
  enqueueReportRetry?: (taskId: string, delayMs: number) => Promise<void>,
  options: StatusNoteWritebackOptions = {},
): Promise<void> {
  const task = await store.getTask(taskId);
  if (!task || task.privateReviewQuestion || isRetiredTerminalTurnQuestion(task) || (!task.statusNoteId && task.statusNoteState !== "CREATING")) {
    return;
  }
  const pendingTask = await store.updateTask(taskId, {
    reportStatus: "PENDING",
    reportAttempts: 0,
    nextReportAt: undefined,
    lastReportError: terminalStatusNotePendingMessage(fallbackReason),
  });
  const pendingReportState = reportStateGuard(pendingTask);
  if (!statusReporter?.reportSuppressedStatus) {
    await enqueueTerminalStatusNoteRetry(taskId, 0, store, enqueueReportRetry);
    return;
  }
  try {
    const updated = await updateTerminalStatusNote(taskId, status, fallbackReason, store, statusReporter, options);
    if (!updated) {
      await enqueueTerminalStatusNoteRetry(taskId, 0, store, enqueueReportRetry);
      return;
    }
    await updateTerminalReportState(taskId, pendingReportState, {
      reportStatus: "SUPPRESSED",
      reportAttempts: 0,
      nextReportAt: undefined,
      lastReportError: undefined,
    }, store);
  } catch (error) {
    await scheduleTerminalStatusNoteRetryAfterError(
      taskId,
      status,
      fallbackReason,
      error,
      store,
      statusReporter,
      enqueueReportRetry,
      pendingReportState,
    );
  }
}

export function updateTerminalStatusNote(
  taskId: string,
  status: TerminalStatusNoteStatus,
  fallbackReason: string,
  store: TaskStore,
  statusReporter: TerminalStatusReporter | undefined,
  options: StatusNoteWritebackOptions = {},
): Promise<boolean> {
  return trackStatusNoteWork(store, taskId, updateTerminalStatusNoteWork(taskId, status, fallbackReason, store, statusReporter, options));
}

async function updateTerminalStatusNoteWork(
  taskId: string,
  status: TerminalStatusNoteStatus,
  fallbackReason: string,
  store: TaskStore,
  statusReporter: TerminalStatusReporter | undefined,
  options: StatusNoteWritebackOptions = {},
): Promise<boolean> {
  let task = await store.getTask(taskId);
  if (task && isPinnedSubstrateReview(task)) {
    const pending = waitForRunningStatusNote(taskId, store);
    if (pending) {
      await pending;
      task = await store.getTask(taskId);
    }
  }
  if (!task?.statusNoteId || task.privateReviewQuestion || isRetiredTerminalTurnQuestion(task) || !statusReporter?.reportSuppressedStatus) {
    return false;
  }
  const noteStatus = terminalStatusNoteStatus(task.status) ?? status;
  await withStatusNoteWritebackTimeout(store, task.id, () =>
    statusReporter.reportSuppressedStatus?.(task, {
      status: noteStatus,
      title: terminalStatusTitle(noteStatus),
      lines: [terminalStatusNoteFallbackReason(task, fallbackReason)],
    })
  , options.writebackTimeoutMs);
  await store.addLog(task.id, "gitlab", `Updated GitLab status note ${task.statusNoteId} as ${noteStatus}`);
  return true;
}

export function terminalStatusNoteStatus(status: Task["status"]): TerminalStatusNoteStatus | undefined {
  if (
    status === "COMPLETED" ||
    status === "FAILED" ||
    status === "CANCELLED" ||
    status === "BLOCKED_AUTH" ||
    status === "SUPERSEDED" ||
    status === "FAILED_POLICY" ||
    status === "COMPLETED_WITH_POLICY_VIOLATION" ||
    status === "BLOCKED_CREDENTIAL_SCOPE"
  ) {
    return status;
  }
  return undefined;
}

function terminalStatusNoteOnlyStatus(status: Task["status"]): TerminalStatusNoteStatus | undefined {
  if (status === "CANCELLED" || status === "SUPERSEDED") {
    return status;
  }
  return undefined;
}

function terminalStatusNotePendingStatus(task: Task): TerminalStatusNoteStatus | undefined {
  if (!isTerminalStatusNoteUpdatePending(task)) {
    return undefined;
  }
  return terminalStatusNoteStatus(task.status);
}

function isTerminalStatusNoteUpdatePending(task: Task): boolean {
  return typeof task.lastReportError === "string" &&
    task.lastReportError.startsWith(TERMINAL_STATUS_NOTE_PENDING_PREFIX);
}

export function isTerminalStatusNoteRetry(task: Task, isReportableStatus: (status: Task["status"]) => boolean): boolean {
  if (!terminalStatusNoteStatus(task.status)) {
    return false;
  }
  if (!task.statusNoteId && task.statusNoteState !== "CREATING") {
    return false;
  }
  return !isReportableStatus(task.status) || isTerminalStatusNoteUpdatePending(task);
}

export function needsTerminalStatusNoteRecovery(task: Task): boolean {
  if (!terminalStatusNoteStatus(task.status)) {
    return false;
  }
  if (!task.statusNoteId && task.statusNoteState !== "CREATING") {
    return false;
  }
  if (task.reportStatus || isTerminalStatusNoteUpdatePending(task)) {
    return false;
  }
  return true;
}

export function terminalStatusNoteFallbackReason(task: Task, fallbackReason?: string): string {
  if (task.errorMessage) {
    return task.errorMessage;
  }
  if (isTerminalStatusNoteUpdatePending(task)) {
    return task.lastReportError?.slice(TERMINAL_STATUS_NOTE_PENDING_PREFIX.length).trim() ||
      "终态状态 note 更新仍在等待中。";
  }
  if (fallbackReason) {
    return fallbackReason;
  }
  const status = terminalStatusNoteStatus(task.status);
  return status ? terminalStatusDefaultLine(status) : "任务已到达终态。";
}

async function updateTerminalStatusNoteWithRetry(
  taskId: string,
  status: TerminalStatusNoteStatus,
  fallbackReason: string,
  store: TaskStore,
  statusReporter: TerminalStatusReporter | undefined,
  attempt: number,
  reportState: ReportStateGuard | undefined,
): Promise<void> {
  try {
    const updated = await updateTerminalStatusNote(taskId, status, fallbackReason, store, statusReporter);
    if (!updated) {
      throw new Error("GitLab status note creation in progress");
    }
    await updateTerminalReportState(taskId, reportState, {
      reportStatus: "SUPPRESSED",
      reportAttempts: attempt,
      nextReportAt: undefined,
      lastReportError: undefined,
    }, store).catch(() => undefined);
  } catch (error) {
    await store.addLog(taskId, "gitlab", `Failed to update GitLab status note: ${messageFromError(error)}`).catch(() => undefined);
    const classification = classifyGitLabReportError(error);
    const delayMs = classification.retryable ? nextReportDelayMs(attempt) : undefined;
    if (delayMs === undefined) {
      await updateTerminalReportState(taskId, reportState, {
        reportStatus: "FAILED_FINAL",
        reportAttempts: attempt,
        nextReportAt: undefined,
        lastReportError: messageFromError(error),
      }, store).catch(() => undefined);
      return;
    }
    const scheduled = await updateTerminalReportState(taskId, reportState, {
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: attempt,
      nextReportAt: new Date(Date.now() + delayMs).toISOString(),
      lastReportError: terminalStatusNotePendingMessage(fallbackReason),
    }, store).catch(() => undefined);
    if (!scheduled) {
      return;
    }
    const drain = statusNoteDrains.get(store);
    if (drain?.retriesStopped) return;
    const retry = setTimeout(() => {
      drain?.retries.delete(retry);
      if (drain?.retriesStopped) return;
      trackStatusNoteBackgroundWork(store, taskId, updateTerminalStatusNoteWithRetry(
        taskId,
        status,
        fallbackReason,
        store,
        statusReporter,
        attempt + 1,
        reportStateGuard(scheduled),
      ));
    }, delayMs);
    drain?.retries.add(retry);
    retry.unref?.();
  }
}

async function scheduleTerminalStatusNoteRetryAfterError(
  taskId: string,
  status: TerminalStatusNoteStatus,
  fallbackReason: string,
  error: unknown,
  store: TaskStore,
  statusReporter: TerminalStatusReporter | undefined,
  enqueueReportRetry: ((taskId: string, delayMs: number) => Promise<void>) | undefined,
  reportState: ReportStateGuard | undefined,
): Promise<void> {
  await store.addLog(taskId, "gitlab", `Failed to update GitLab status note: ${messageFromError(error)}`).catch(() => undefined);
  const classification = classifyGitLabReportError(error);
  const delayMs = classification.retryable ? nextReportDelayMs(0) : undefined;
  if (delayMs === undefined) {
    await updateTerminalReportState(taskId, reportState, {
      reportStatus: "FAILED_FINAL",
      reportAttempts: 0,
      nextReportAt: undefined,
      lastReportError: messageFromError(error),
    }, store).catch(() => undefined);
    return;
  }
  const nextReportAt = new Date(Date.now() + delayMs).toISOString();
  const scheduled = await updateTerminalReportState(taskId, reportState, {
    reportStatus: "RETRY_SCHEDULED",
    reportAttempts: 0,
    nextReportAt,
    lastReportError: terminalStatusNotePendingMessage(fallbackReason),
  }, store).catch(() => undefined);
  if (!scheduled) {
    return;
  }
  if (enqueueReportRetry) {
    await enqueueTerminalStatusNoteRetry(taskId, delayMs, store, enqueueReportRetry);
    return;
  }
  if (statusNoteDrains.get(store)?.retriesStopped) return;
  trackStatusNoteBackgroundWork(store, taskId, updateTerminalStatusNoteWithRetry(
    taskId,
    status,
    fallbackReason,
    store,
    statusReporter,
    1,
    reportStateGuard(scheduled),
  ));
}

function reportStateGuard(task: Task): ReportStateGuard | undefined {
  if (!task.reportStatus) {
    return undefined;
  }
  return {
    reportStatus: task.reportStatus,
    reportAttempts: task.reportAttempts ?? 0,
    nextReportAt: task.nextReportAt,
  };
}

async function updateTerminalReportState(
  taskId: string,
  reportState: ReportStateGuard | undefined,
  patch: UpdateTaskPatch,
  store: TaskStore,
): Promise<Task | undefined> {
  if (!reportState) {
    return undefined;
  }
  return store.updateTaskIfReportState({
    id: taskId,
    ...reportState,
    patch,
  });
}

async function enqueueTerminalStatusNoteRetry(
  taskId: string,
  delayMs: number,
  store: TaskStore,
  enqueueReportRetry: ((taskId: string, delayMs: number) => Promise<void>) | undefined,
): Promise<void> {
  if (!enqueueReportRetry) {
    return;
  }
  await enqueueReportRetry(taskId, delayMs).catch(async (enqueueError) => {
    await store.addLog(
      taskId,
      "gitlab",
      `Failed to enqueue GitLab terminal status note retry: ${messageFromError(enqueueError)}`,
    ).catch(() => undefined);
  });
}

function shouldCreateQueuedStatusNote(task: Task): boolean {
  if (task.privateReviewQuestion || isRetiredTerminalTurnQuestion(task)) return false;
  if (task.trigger === "SESSION_ASK") {
    return isPublicMergeRequestAsk(task) && Boolean(publicMrQuestionFromTask(task));
  }
  return task.trigger === "MR_ASSIGNED_REVIEW" ||
    task.trigger === "MR_UPDATED_REVIEW" ||
    task.trigger === "MR_AUTO_FIX" ||
    task.trigger === "MR_FIX_PLAN" ||
    task.trigger === "MR_FIX_PLAN_REVISED" ||
    task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" ||
    task.trigger === "CI_REBASE" ||
    task.trigger === "CI_COMMITS" ||
    task.trigger === "ISSUE_ASSIGNED_PLAN" ||
    task.trigger === "ISSUE_PLAN_REVISED" ||
    task.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION" ||
    task.trigger === "ISSUE_PLANNED_IMPLEMENTATION" ||
    task.trigger === "SLASH_REVIEW" ||
    task.trigger === "SLASH_FIX" ||
    task.trigger === "SLASH_BATCH";
}

function terminalStatusTitle(status: TerminalStatusNoteStatus): string {
  if (status === "COMPLETED") {
    return "CI Agent 任务已完成";
  }
  if (status === "COMPLETED_WITH_POLICY_VIOLATION") {
    return "CI Agent 任务已完成，但有策略警告";
  }
  if (status === "CANCELLED") {
    return "CI Agent 任务已取消";
  }
  if (status === "SUPERSEDED") {
    return "CI Agent 任务已被取代";
  }
  return "CI Agent 任务失败";
}

function runningStatusLine(task: Task): string {
  if (task.workerPhase === "EXECUTING") {
    return "Runner 正在执行 agent 任务。";
  }
  if (task.workerPhase === "REPORTING") {
    return "Runner 已完成执行，正在上报结果。";
  }
  return "Runner 正在准备工作区和运行环境。";
}

export function terminalStatusNotePendingMessage(fallbackReason: string): string {
  return `${TERMINAL_STATUS_NOTE_PENDING_PREFIX}${fallbackReason}`;
}

function terminalStatusDefaultLine(status: TerminalStatusNoteStatus): string {
  if (status === "COMPLETED" || status === "COMPLETED_WITH_POLICY_VIOLATION") {
    return "任务在排队状态 note 记录前已完成。";
  }
  if (status === "CANCELLED") {
    return "任务在排队状态 note 记录前已取消。";
  }
  if (status === "SUPERSEDED") {
    return "任务在排队状态 note 记录前已被取代。";
  }
  return "任务在排队状态 note 记录前已失败。";
}

async function withStatusNoteWritebackTimeout<T>(
  store: TaskStore,
  taskId: string,
  write: () => Promise<T> | T,
  timeoutMs: number = STATUS_NOTE_WRITEBACK_TIMEOUT_MS,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    // The response timeout does not cancel the actual GitLab request.
    const writing = trackStatusNoteWork(store, taskId, Promise.resolve(write()));
    return await Promise.race([
      writing,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          reject(new StatusNoteWritebackTimeoutError(timeoutMs));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}

class StatusNoteWritebackTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`GitLab status note writeback timed out after ${timeoutMs}ms`);
  }
}

function messageFromError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
