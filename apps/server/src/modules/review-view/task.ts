import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";

import type { GitLabMergeRequestDetails } from "@ci-agent/gitlab";
import type {
  ActorIdentity,
  ReviewLayout,
  ReviewViewGenerationTrigger,
  ReviewViewStartBlock,
  ReviewViewStats,
  Task,
  TriggerType,
} from "@ci-agent/shared";

import type { AppConfig } from "../../config.ts";
import { mergeRunnerContextReusePayload, runnerContextReuseEnabled } from "../../context-reuse.ts";
import type { ReviewReportOutcome } from "../../reporter.ts";
import { settlePendingGroups } from "./batch.ts";
import { staleReviewViewResult } from "./normalize.ts";
import type { MergeRequestLifecycleStore, PreferenceSettingsStore, ReviewViewRecord, ReviewViewStore, TaskLogStore, TaskQueueStore } from "../../store.ts";
import { preemptStaleReviewViewHoverTasks } from "./hover-task.ts";
import { createReviewViewTaskOrRefusal, reviewViewTaskRefusal, type ReviewViewTaskInput, type ReviewViewTasks } from "./task-port.ts";
import type { TaskEnqueuePort } from "../../ports/task-enqueue.ts";
import { decideProjectReviewView, reviewViewOffReason, type ScopeSettingsStore } from "./scope.ts";
import { REVIEW_TASK_VIEW_ID_KEY, REVIEW_TRIGGERS } from "../../trigger-traits.ts";

/**
 * What this file reads and writes through the store: its own calls, plus what
 * `decideProjectReviewView` / `reviewViewGate` need (`ScopeSettingsStore`) and
 * what `preemptStaleReviewViewHoverTasks` needs, taken from its signature so the
 * hover files need not change (consolidation plan 1.4, B1c). Exported for
 * http/views.ts, which hands its store to the functions here.
 */
export type ReviewViewTaskStore = Pick<TaskQueueStore, "getTask" | "updateTask" | "updateTaskIfStatus">
  & Pick<ReviewViewStore, "anyReviewViewOpened" | "closeReviewViews" | "createReviewView" | "getReviewView" | "listReviewViews" | "markReviewViewOpened" | "updateReviewView">
  & Pick<MergeRequestLifecycleStore, "getMergeRequestLifecycle">
  & Pick<TaskLogStore, "addLog">
  & Parameters<typeof preemptStaleReviewViewHoverTasks>[0]
  & ScopeSettingsStore;

/**
 * The review half of the MR review view pipeline
 * (docs/design/review-view-design.md §2.1, §2.4, §4.2): deciding whether a
 * finished review gets a view, creating its row before the GitLab writeback so
 * the status note can link it, and creating the `MR_REVIEW_VIEW` task that
 * fills it. What the view task itself runs lives in `modules/review-view/run.ts`.
 */

const execFileAsync = promisify(execFileCallback);

/** Task payload key of an `MR_REVIEW_VIEW` task. */
export const REVIEW_VIEW_PAYLOAD_KEY = "reviewView";
/** Payload key on the REVIEW task naming the view its status note links to: a kernel constant since 1.2 M8d-4, re-exported here. */
export { REVIEW_TASK_VIEW_ID_KEY };

/** Review triggers whose completion produces a view (§2): the kernel's REVIEW_TRIGGERS (1.2 M5a). */
export const REVIEW_VIEW_SOURCE_TRIGGERS: ReadonlySet<TriggerType> = REVIEW_TRIGGERS;

/**
 * How long a GENERATING row may sit without a view task before a read treats
 * it as failed. The row is created before the writeback and its task only
 * after, so a short gap is normal; a process dying in between leaves it stuck.
 */
export const REVIEW_VIEW_ENQUEUE_GRACE_MS = 10 * 60_000;

export interface ReviewViewTaskPayload {
  viewId: string;
  reviewTaskId: string;
  /** Regenerate (§4.2) never resumes the review session. */
  coldStart: boolean;
  /** §20.3: what started this run; absent on tasks from before tracking (read as `immediate`). */
  generationTrigger?: ReviewViewGenerationTrigger;
}

export function isReviewViewTask(task: Pick<Task, "trigger">): boolean {
  return task.trigger === "MR_REVIEW_VIEW";
}

export function reviewViewTaskPayloadOf(payload: unknown): ReviewViewTaskPayload | undefined {
  if (!isRecord(payload) || !isRecord(payload[REVIEW_VIEW_PAYLOAD_KEY])) {
    return undefined;
  }
  const raw = payload[REVIEW_VIEW_PAYLOAD_KEY];
  const viewId = raw["viewId"];
  const reviewTaskId = raw["reviewTaskId"];
  if (typeof viewId !== "string" || !viewId || typeof reviewTaskId !== "string" || !reviewTaskId) {
    return undefined;
  }
  const trigger = raw["generationTrigger"];
  return {
    viewId,
    reviewTaskId,
    coldStart: raw["coldStart"] === true,
    ...(trigger === "immediate" || trigger === "open" || trigger === "regenerate" ? { generationTrigger: trigger } : {}),
  };
}

/**
 * §13.2: which round of a batched run a prompt is built for. Set only on the
 * in-memory copy of the task handed to the prompt builder, never stored.
 */
export type ReviewViewRoundMarker =
  | { kind: "plan" }
  /**
   * §17.2: `inputDir` is the round's own input directory, relative to the
   * workspace; `session` says whether the round continues a fork of the
   * planning conversation or starts fresh.
   */
  | { kind: "group"; index: number; total: number; inputDir?: string; session?: "fork" | "cold" }
  /** §15.3.2: the automatic comparison round, after the view answer was accepted. */
  | { kind: "compare" };

export function withReviewViewRound<T extends Pick<Task, "payload">>(task: T, round: ReviewViewRoundMarker): T {
  const payload = isRecord(task.payload) ? task.payload : {};
  const view = isRecord(payload[REVIEW_VIEW_PAYLOAD_KEY]) ? payload[REVIEW_VIEW_PAYLOAD_KEY] : {};
  return { ...task, payload: { ...payload, [REVIEW_VIEW_PAYLOAD_KEY]: { ...view, round } } };
}

/**
 * §15.1.2: the layout a single-round prompt is built for, set the same way
 * as the round marker (in memory only). Absent means "units".
 */
export function withReviewViewLayout<T extends Pick<Task, "payload">>(task: T, layout: ReviewLayout): T {
  const payload = isRecord(task.payload) ? task.payload : {};
  const view = isRecord(payload[REVIEW_VIEW_PAYLOAD_KEY]) ? payload[REVIEW_VIEW_PAYLOAD_KEY] : {};
  return { ...task, payload: { ...payload, [REVIEW_VIEW_PAYLOAD_KEY]: { ...view, layout } } };
}

export function reviewViewLayoutOf(payload: unknown): ReviewLayout {
  const layout = isRecord(payload) && isRecord(payload[REVIEW_VIEW_PAYLOAD_KEY])
    ? payload[REVIEW_VIEW_PAYLOAD_KEY]["layout"]
    : undefined;
  return layout === "diff" ? "diff" : "units";
}

export function reviewViewRoundOf(payload: unknown): ReviewViewRoundMarker | undefined {
  const round = isRecord(payload) && isRecord(payload[REVIEW_VIEW_PAYLOAD_KEY])
    ? payload[REVIEW_VIEW_PAYLOAD_KEY]["round"]
    : undefined;
  if (!isRecord(round)) {
    return undefined;
  }
  if (round["kind"] === "plan") {
    return { kind: "plan" };
  }
  if (round["kind"] === "compare") {
    return { kind: "compare" };
  }
  const { index, total, inputDir, session } = round;
  return round["kind"] === "group" && typeof index === "number" && typeof total === "number"
    ? {
      kind: "group",
      index,
      total,
      ...(typeof inputDir === "string" && inputDir ? { inputDir } : {}),
      ...(session === "fork" || session === "cold" ? { session } : {}),
    }
    : undefined;
}

export function reviewViewIdOfReviewTask(task: Pick<Task, "payload">): string | undefined {
  const value = isRecord(task.payload) ? task.payload[REVIEW_TASK_VIEW_ID_KEY] : undefined;
  return typeof value === "string" && value ? value : undefined;
}

/** The console route GitLab notes link to (§6.1). */
export function reviewViewPageUrl(publicBaseUrl: string, viewId: string): string {
  return `${publicBaseUrl.replace(/\/$/, "")}/reviews/${encodeURIComponent(viewId)}`;
}

// ---------------------------------------------------------------------------
// §2.1 Entry: decided before the review is written back
// ---------------------------------------------------------------------------

export type ReviewViewGate = { enabled: true } | { enabled: false; reason: string };

/**
 * §2.1 (1) / §14.8: a view is built only when the deployment switch
 * (`REVIEW_VIEW_ENABLED`) is on, the operator has not forced the project off
 * (`REVIEW_VIEW_DISABLED_PROJECTS`), the system layer is not `disabled`, and
 * the nearest explicit choice — the project's, else its nearest group's up the
 * `path_with_namespace` — is on, or there is none and the system default is
 * on. The deployment overrides are checked before any row is read.
 */
export async function reviewViewGate(
  deps: {
    store: Pick<PreferenceSettingsStore, "getSystemSettings" | "listGroupSettings" | "getProjectSettings">;
    config: Pick<AppConfig, "reviewView">;
  },
  project: { id: number; pathWithNamespace: string },
): Promise<ReviewViewGate> {
  const decision = await decideProjectReviewView(deps, project);
  return decision.enabled ? { enabled: true } : { enabled: false, reason: reviewViewOffReason(decision.source) };
}

export interface DiffScale {
  files: number;
  changedLines: number;
}

export interface ReviewViewEntryDependencies {
  store: ReviewViewTaskStore;
  config: AppConfig;
  getMergeRequest?: (projectId: number, mergeRequestIid: number) => Promise<GitLabMergeRequestDetails>;
  /** Injectable for tests; defaults to `git diff --numstat` in the task workspace. */
  measureDiff?: (cwd: string, baseSha: string, headSha: string) => Promise<DiffScale>;
}

export type ReviewViewEntry =
  /** `deferred` (§20.5): the row waits for its first open; the note says so. */
  | { kind: "view"; view: ReviewViewRecord; created: boolean; url?: string; deferred: boolean }
  | { kind: "none"; reason: string };

/**
 * Finds or creates the view row for a review that is about to be written back.
 *
 * Idempotent across report retries: the first call stamps the row id on the
 * review task's payload, and every later call returns that same row, so a
 * re-rendered note carries the same link even if the lifecycle moved on in
 * between. Only SKIPPED rows produce no URL (§2.4); since §13.1 none are
 * created, but rows from before keep that behaviour.
 */
export async function ensureReviewViewEntry(
  task: Task,
  /** Only the parsed block count and whether parsing failed are read (the review lifecycle hooks hand in just these, M8a). */
  outcome: { funnel: Pick<ReviewReportOutcome["funnel"], "parsedBlocks"> & Partial<ReviewReportOutcome["funnel"]>; parseFailure?: unknown } | undefined,
  deps: ReviewViewEntryDependencies,
): Promise<ReviewViewEntry> {
  const withUrl = (view: ReviewViewRecord, created: boolean): ReviewViewEntry => ({
    kind: "view",
    view,
    created,
    deferred: view.status === "DEFERRED",
    ...(view.status === "SKIPPED" ? {} : { url: reviewViewPageUrl(deps.config.publicBaseUrl, view.id) }),
  });
  const recordedId = reviewViewIdOfReviewTask(task);
  if (recordedId) {
    const recorded = await deps.store.getReviewView(recordedId);
    return recorded ? withUrl(recorded, false) : { kind: "none", reason: "recorded review view no longer exists" };
  }

  if (!REVIEW_VIEW_SOURCE_TRIGGERS.has(task.trigger) || !task.mergeRequest) {
    return { kind: "none", reason: "not a merge request review" };
  }
  const decision = await decideProjectReviewView(deps, task.project);
  if (!decision.enabled) {
    return { kind: "none", reason: reviewViewOffReason(decision.source) };
  }
  if (task.status !== "COMPLETED" && task.status !== "COMPLETED_WITH_POLICY_VIOLATION") {
    return { kind: "none", reason: `review task is ${task.status}` };
  }
  if (!outcome || outcome.funnel.parsedBlocks <= 0 || outcome.parseFailure) {
    return { kind: "none", reason: "review JSON was not parsed" };
  }
  if (!task.headSha || typeof task.generation !== "number") {
    return { kind: "none", reason: "review task has no head or generation" };
  }
  const lifecycle = await deps.store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
  if (
    lifecycle?.status !== "OPEN" ||
    lifecycle.generation !== task.generation ||
    lifecycle.lastReviewedSha !== task.headSha
  ) {
    return { kind: "none", reason: "review is no longer the lifecycle's current review" };
  }
  if (!deps.getMergeRequest) {
    return { kind: "none", reason: "GitLab merge request API unavailable" };
  }
  const details = await deps.getMergeRequest(task.project.id, task.mergeRequest.iid);
  const baseSha = details.diff_refs?.base_sha;
  const startSha = details.diff_refs?.start_sha;
  const gitlabHead = details.diff_refs?.head_sha ?? details.sha;
  if (!baseSha || !startSha) {
    return { kind: "none", reason: "merge request has no diff refs" };
  }
  if (gitlabHead && gitlabHead !== task.headSha) {
    // The refs GitLab reports belong to the newer head; pairing them with the
    // reviewed head would describe a diff nobody reviewed.
    return { kind: "none", reason: "merge request head moved before the review was written back" };
  }

  const base = {
    projectId: task.project.id,
    mergeRequestIid: task.mergeRequest.iid,
    generation: task.generation,
    headSha: task.headSha,
    baseSha,
    startSha,
    reviewTaskId: task.id,
  };
  // §13.1: no size cap any more — a large MR is organized in batches, never
  // SKIPPED. The scale is only measured for the row's initial stats (the view
  // task replaces them with exact figures), so a failure here costs nothing.
  let stats: ReviewViewStats | undefined;
  if (task.workspacePath) {
    try {
      const scale = await (deps.measureDiff ?? measureDiffScale)(task.workspacePath, baseSha, task.headSha);
      stats = emptyStats(scale.changedLines);
    } catch {
      // Unknown scale: the row simply starts without stats.
    }
  }

  // §20.5 / §20.11: on_open waits for the first open, unless someone already
  // opened a view of this round — then readers are following the MR, and the
  // new head is generated (incrementally) right away.
  const deferred = decision.timing.timing === "on_open" && !(await deps.store.anyReviewViewOpened({
    projectId: task.project.id,
    mergeRequestIid: task.mergeRequest.iid,
    generation: task.generation,
  }));
  const status = deferred ? "DEFERRED" as const : "GENERATING" as const;
  const found = await deps.store.createReviewView({ ...base, status, ...(stats ? { stats } : {}) });
  let { view } = found;
  const { created } = found;
  if (!created && view.status === "SUPERSEDED" && view.reviewTaskId !== task.id) {
    // §16.7.1: this head's view was interrupted (by this very review, or by an
    // earlier fix or review) before it was ready. The row is unique per head,
    // so it is taken over and generated again for this review — otherwise a
    // re-review without a new push would leave the interrupted view for good.
    const reset = await deps.store.updateReviewView(view.id, {
      reviewTaskId: task.id,
      baseSha,
      startSha,
      status,
      ...(deferred && !view.deferredAt ? { deferredAt: new Date().toISOString() } : {}),
      statusReason: null,
      viewTaskId: null,
      view: null,
      validation: null,
      findingDiscussions: null,
      progress: null,
      readyAt: null,
      supersededAt: null,
      ...(stats ? { stats } : {}),
    }, { statuses: ["SUPERSEDED"] });
    view = reset ?? (await deps.store.getReviewView(view.id)) ?? view;
  } else if (!created && view.status === "DEFERRED" && view.reviewTaskId !== task.id && await isNewerReview(deps.store, task, view.reviewTaskId)) {
    // §20.5: a row still waiting for its first open has no content yet, so a
    // newer review of the same head takes it over — the open then uses the
    // latest findings and session, and a review task retention removed no
    // longer blocks the link. The timing is decided again for this review.
    // An older review retrying its write-back never takes the row back, and
    // the previous review's discussion links do not carry over: the new
    // write-back records its own (only while the row is still its, worker.ts).
    const taken = await deps.store.updateReviewView(view.id, {
      reviewTaskId: task.id,
      baseSha,
      startSha,
      status,
      statusReason: null,
      findingDiscussions: null,
      ...(stats ? { stats } : {}),
    }, { statuses: ["DEFERRED"], reviewTaskId: view.reviewTaskId });
    view = taken ?? (await deps.store.getReviewView(view.id)) ?? view;
  }
  if (view.status === "DEFERRED") {
    view = await closeIfLifecycleEnded(deps.store, view);
  }
  await deps.store.updateTask(task.id, {
    payload: { ...(isRecord(task.payload) ? task.payload : { webhook: task.payload }), [REVIEW_TASK_VIEW_ID_KEY]: view.id },
  });
  return withUrl(view, created);
}

/**
 * §20.4: the MR may have closed while this write-back ran, and the close
 * scan may have finished before the DEFERRED row existed. Nothing else would
 * ever end that row (no task runs for it), so the lifecycle is read once more
 * after the row is in place and the close is applied here; closing twice is
 * harmless.
 */
async function closeIfLifecycleEnded(store: ReviewViewTaskStore, view: ReviewViewRecord): Promise<ReviewViewRecord> {
  const lifecycle = await store.getMergeRequestLifecycle(view.projectId, view.mergeRequestIid);
  // Ended: closed in this round, or already reopened as a later one.
  const ended = lifecycle !== undefined &&
    (lifecycle.generation > view.generation || (lifecycle.generation === view.generation && lifecycle.status === "CLOSED"));
  if (!ended) {
    return view;
  }
  await store.closeReviewViews({
    projectId: view.projectId,
    mergeRequestIid: view.mergeRequestIid,
    generation: view.generation,
    closedAt: (lifecycle.generation === view.generation ? lifecycle.closedAt : undefined) ?? new Date().toISOString(),
  });
  return (await store.getReviewView(view.id)) ?? view;
}

/**
 * §20.5: whether `task` is a later review than the row's current one. Reviews
 * of one head are ordered by when they were created; a current review that
 * retention already removed is older than any review still around.
 */
async function isNewerReview(store: Pick<TaskQueueStore, "getTask">, task: Pick<Task, "id" | "createdAt">, currentId: string): Promise<boolean> {
  const current = await store.getTask(currentId);
  if (!current) return true;
  return task.createdAt >= current.createdAt;
}

function emptyStats(changedLines: number): ReviewViewStats {
  return { units: 0, humanUnits: 0, hunks: 0, changedLines, evidence: 0, unverified: 0 };
}

/** `git diff --numstat` between the review's base and head: files changed, lines added + deleted. */
export async function measureDiffScale(cwd: string, baseSha: string, headSha: string): Promise<DiffScale> {
  const { stdout } = await execFileAsync(
    "git",
    ["-c", "core.quotePath=false", "diff", "--numstat", "--no-ext-diff", "--find-renames", baseSha, headSha, "--"],
    { cwd, maxBuffer: 64 * 1024 * 1024, timeout: 30_000 },
  );
  let files = 0;
  let changedLines = 0;
  for (const line of stdout.split("\n")) {
    const [added, deleted] = line.split("\t");
    if (added === undefined || deleted === undefined || line.trim() === "") {
      continue;
    }
    files += 1;
    // Binary files report "-": they count as a file, not as lines.
    changedLines += (Number.parseInt(added, 10) || 0) + (Number.parseInt(deleted, 10) || 0);
  }
  return { files, changedLines };
}

// ---------------------------------------------------------------------------
// The MR_REVIEW_VIEW task
// ---------------------------------------------------------------------------

export interface CreateReviewViewTaskInput {
  store: ReviewViewTaskStore;
  /** 建任务与建任务日志经任务入队端口（M7b）。 */
  tasks: ReviewViewTasks;
  view: ReviewViewRecord;
  /** The task the new one copies its project, MR and agent from: the review, or an earlier view task. */
  sourceTask: Task;
  reviewTaskId: string;
  coldStart: boolean;
  /** Distinguishes a regenerate from the automatic run in the dedupe key. */
  dedupeNonce: string;
  triggerActor?: ActorIdentity;
  /** §16.2 debounce: the task does not run before this time. */
  processAfter?: string;
  /** §20.3: recorded on the task's payload and, with the bind, on the view row. */
  generationTrigger: ReviewViewGenerationTrigger;
}

export type CreateReviewViewTaskResult =
  | { ok: true; task: Task }
  /** refused：运行环境不支持（阶段二 2.0 E2b-2），视图已落 FAILED、statusReason 是 reason。 */
  | { ok: false; reason: string; refused?: true };

export function reviewViewTaskInput(
  input: Omit<CreateReviewViewTaskInput, "store" | "tasks" | "view"> & { view: Pick<ReviewViewRecord, "id" | "headSha" | "generation" | "projectId" | "mergeRequestIid"> },
): ReviewViewTaskInput {
  const { view, sourceTask } = input;
  const payload: Record<string, unknown> = {
    [REVIEW_VIEW_PAYLOAD_KEY]: {
      viewId: view.id,
      reviewTaskId: input.reviewTaskId,
      coldStart: input.coldStart,
      generationTrigger: input.generationTrigger,
    } satisfies ReviewViewTaskPayload,
  };
  const resumable = !input.coldStart && sourceTask.id === input.reviewTaskId;
  return {
    trigger: "MR_REVIEW_VIEW",
    project: sourceTask.project,
    ...(sourceTask.mergeRequest ? { mergeRequest: sourceTask.mergeRequest } : {}),
    agent: sourceTask.agent,
    payload: resumable
      ? mergeRunnerContextReusePayload(payload, runnerContextReuseEnabled("mr_review", {
        source: "task",
        taskId: sourceTask.id,
        taskTrigger: sourceTask.trigger,
        taskStatus: sourceTask.status,
        ...(sourceTask.completedAt ? { taskCompletedAt: sourceTask.completedAt } : {}),
        headSha: view.headSha,
        generation: view.generation,
        projectId: view.projectId,
        mergeRequestIid: view.mergeRequestIid,
      }))
      : payload,
    headSha: view.headSha,
    lastReviewedSha: view.headSha,
    generation: view.generation,
    dedupeSuffix: `view:${view.id}:${input.dedupeNonce}`,
    ...(input.processAfter ? { processAfter: input.processAfter } : {}),
    ...(input.triggerActor ?? sourceTask.triggerActor
      ? { triggerActor: input.triggerActor ?? sourceTask.triggerActor }
      : {}),
  };
}

/**
 * Creates the view task and binds it to the row. The bind is a CAS on
 * "GENERATING without a task", so two writers (a report retry racing the
 * first send, two regenerate clicks) end with one task; the loser's task is
 * cancelled before it is ever enqueued. The caller enqueues the returned task.
 */
export async function createReviewViewTask(input: CreateReviewViewTaskInput): Promise<CreateReviewViewTaskResult> {
  const { store, view, tasks } = input;
  const created = await createReviewViewTaskOrRefusal(tasks, reviewViewTaskInput(input));
  if ("refused" in created) {
    // Phase 2 2.0 E2b-2: no task will come, so the row says why now instead of waiting out the enqueue grace period.
    await store.updateReviewView(view.id, { status: "FAILED", statusReason: created.refused }, { statuses: ["GENERATING"], viewTaskId: null });
    return { ok: false, reason: created.refused, refused: true };
  }
  if (!created.created) {
    return { ok: false, reason: `a review view task already exists: ${created.task.id}` };
  }
  const bound = await store.updateReviewView(
    view.id,
    { viewTaskId: created.task.id, generationTrigger: input.generationTrigger },
    { statuses: ["GENERATING"], viewTaskId: null },
  );
  if (!bound) {
    await store.updateTaskIfStatus(created.task.id, "PENDING", {
      status: "CANCELLED",
      completedAt: new Date().toISOString(),
      errorMessage: "Review view is no longer waiting for a task",
    });
    return { ok: false, reason: "review view is no longer waiting for a task" };
  }
  await tasks.addLog(created.task.id, `Review view ${view.id} task created from ${input.sourceTask.id}`);
  return { ok: true, task: created.task };
}

/**
 * Phase 2 2.0 E3: before the review's view row exists, whether the view task the review would start (the automatic,
 * resumable one afterWriteback creates) is refused where it would run — the same check as the task port's create.
 * Undefined when supported, or when the review lacks the head or generation a view needs (ensureReviewViewEntry decides those).
 */
export async function reviewViewRunnerRefusal(tasks: Pick<TaskEnqueuePort, "runnerRefusal">, review: Task): Promise<string | undefined> {
  if (!review.mergeRequest || !review.headSha || review.generation === undefined) return undefined;
  const view = { id: "", headSha: review.headSha, generation: review.generation, projectId: review.project.id, mergeRequestIid: review.mergeRequest.iid };
  return reviewViewTaskRefusal(tasks, reviewViewTaskInput({
    view,
    sourceTask: review,
    reviewTaskId: review.id,
    coldStart: false,
    dedupeNonce: `auto:${review.id}`,
    generationTrigger: "immediate",
  }));
}

/** §16.2: the view task's head is no longer the lifecycle's — what V9 would say, or undefined while it is current. */
export async function staleReviewViewReason(
  store: Pick<MergeRequestLifecycleStore, "getMergeRequestLifecycle">,
  view: Pick<ReviewViewRecord, "projectId" | "mergeRequestIid" | "generation" | "headSha">,
): Promise<string | undefined> {
  const lifecycle = await store.getMergeRequestLifecycle(view.projectId, view.mergeRequestIid);
  const stale = staleReviewViewResult(view, {
    generation: view.generation,
    // A lifecycle that vanished counts as closed, as in finalize.
    lifecycle: {
      status: lifecycle?.status ?? "CLOSED",
      generation: lifecycle?.generation ?? view.generation,
      headSha: lifecycle?.headSha ?? null,
    },
  });
  return stale?.validation.fatal[0]?.message;
}

/**
 * §16.2: a view task that has not started yet and whose head went stale
 * stands down without an agent run. The row is settled first, as SUPERSEDED
 * with the V9 reason (the same record a run that went stale leaves), then the
 * task: a reader never sees the task ended while the row still waits for it.
 * Returns false, touching nothing, when the row is not this task's to settle
 * or the task already left PENDING.
 */
export async function standDownReviewViewTask(
  store: ReviewViewTaskStore,
  task: Pick<Task, "id">,
  view: ReviewViewRecord,
  reason: string,
  now: Date = new Date(),
  errorMessage = "Superseded by newer merge request head before the review view ran",
): Promise<boolean> {
  const current = await store.getTask(task.id);
  if (current?.status !== "PENDING") {
    return false;
  }
  const at = now.toISOString();
  // §17.1: groups already published stay readable; the rest become 「未整理」.
  const latest = await store.getReviewView(view.id);
  const partial = latest?.view && latest.diff
    ? settlePendingGroups(latest.view, latest.diff, `生成在完成前停止：${reason}`)
    : latest?.view;
  const settled = await store.updateReviewView(view.id, {
    status: "SUPERSEDED",
    statusReason: reason,
    validation: { fatal: [{ rule: "V9.stale", path: "", message: reason }], repairs: [], warnings: [] },
    progress: null,
    supersededAt: at,
    ...(partial === latest?.view ? {} : { view: partial ?? null }),
  }, { statuses: ["GENERATING"], viewTaskId: task.id });
  if (!settled) {
    return false;
  }
  await store.updateTaskIfStatus(task.id, "PENDING", {
    status: "SUPERSEDED",
    completedAt: at,
    errorMessage,
  });
  await store.addLog(task.id, "system", `Review view ${view.id} not generated: ${reason}`);
  return true;
}

/**
 * §16.2: when a newer head's view task is queued, older heads' view tasks of
 * the same lifecycle that are still waiting stand down at once instead of at
 * their own due time. Returns how many did.
 */
export async function supersedeQueuedReviewViews(store: ReviewViewTaskStore, view: ReviewViewRecord): Promise<number> {
  // Only the MR's current head stands older ones down (§20.4): a write-back
  // whose commit was pushed over meanwhile — whichever row was inserted
  // first — leaves the newer head's view alone. A lifecycle that lags behind
  // the push only delays the stand-down to the next write-back or the close.
  const lifecycle = await store.getMergeRequestLifecycle(view.projectId, view.mergeRequestIid);
  const currentHead = lifecycle?.status === "OPEN" && lifecycle.generation === view.generation ? lifecycle.headSha : undefined;
  if (currentHead && currentHead !== view.headSha) {
    return 0;
  }
  const waiting = await store.listReviewViews({
    projectId: view.projectId,
    mergeRequestIid: view.mergeRequestIid,
    generation: view.generation,
    statuses: ["GENERATING", "DEFERRED"],
    excludeHeadSha: view.headSha,
  });
  let count = 0;
  for (const older of waiting) {
    // A write-back delayed past a newer push must not stand down the newer
    // head's view (§20.4): only rows created before this one are older heads.
    if (older.createdAt > view.createdAt) {
      continue;
    }
    if (older.status === "DEFERRED") {
      // §20.4: nothing to cancel; an older head is never generated.
      if (await supersedeDeferredReviewView(store, older, `MR 已有新提交（head ${view.headSha}），此版本在打开前已被取代，未生成。`)) {
        count += 1;
      }
      continue;
    }
    if (!older.viewTaskId) {
      continue;
    }
    const reason = `MR 已有新提交（head ${view.headSha}），视图基于 ${older.headSha}，尚未开始生成即作废。`;
    if (await standDownReviewViewTask(store, { id: older.viewTaskId }, older, reason)) {
      count += 1;
    }
  }
  return count;
}

/**
 * §16.7: why a view still being generated must give way, or undefined while
 * its head is current. A moved head reads "有新提交，已取消"; a closed
 * lifecycle or a new generation keeps the V9 wording.
 */
export async function reviewViewPreemptReason(
  store: Pick<MergeRequestLifecycleStore, "getMergeRequestLifecycle">,
  view: Pick<ReviewViewRecord, "projectId" | "mergeRequestIid" | "generation" | "headSha">,
): Promise<string | undefined> {
  const lifecycle = await store.getMergeRequestLifecycle(view.projectId, view.mergeRequestIid);
  if (lifecycle?.status === "OPEN" && lifecycle.generation === view.generation) {
    // An unknown lifecycle head proves nothing about this view: never cancel a run on it.
    return lifecycle.headSha && lifecycle.headSha !== view.headSha
      ? `有新提交，已取消：视图基于 ${view.headSha.slice(0, 8)}，MR 已更新到 ${lifecycle.headSha.slice(0, 8)}。`
      : undefined;
  }
  const stale = await staleReviewViewReason(store, view);
  return stale === undefined ? undefined : `已取消：${stale}`;
}

/**
 * §16.7: a view task already RUNNING on a stale head gives way at once — its
 * result would be superseded anyway, so the tokens it would still spend are
 * saved. Also the RUNNING half of an interrupt (§16.7.1), with its own
 * `reason` / `errorMessage`. Same record as a stand-down (row SUPERSEDED
 * with V9.stale first, then the task SUPERSEDED), but for a running task;
 * the caller stops its runner. Tokens already spent stay on the task: they
 * were counted as the runner's log lines were written. Returns false,
 * touching nothing, when the row is not this task's to settle or the task
 * already left RUNNING.
 */
export async function preemptRunningReviewViewTask(
  store: ReviewViewTaskStore,
  task: Pick<Task, "id">,
  view: ReviewViewRecord,
  reason: string,
  now: Date = new Date(),
  errorMessage = "Review view cancelled: merge request has a newer head",
): Promise<boolean> {
  const current = await store.getTask(task.id);
  if (current?.status !== "RUNNING" || current.trigger !== "MR_REVIEW_VIEW") {
    return false;
  }
  const at = now.toISOString();
  // §17.1: groups already published stay readable; the rest become 「未整理」.
  const latest = await store.getReviewView(view.id);
  const partial = latest?.view && latest.diff
    ? settlePendingGroups(latest.view, latest.diff, `生成在完成前停止：${reason}`)
    : latest?.view;
  const settled = await store.updateReviewView(view.id, {
    status: "SUPERSEDED",
    statusReason: reason,
    validation: { fatal: [{ rule: "V9.stale", path: "", message: reason }], repairs: [], warnings: [] },
    progress: null,
    supersededAt: at,
    ...(partial === latest?.view ? {} : { view: partial ?? null }),
  }, { statuses: ["GENERATING"], viewTaskId: task.id });
  if (!settled) {
    return false;
  }
  await store.updateTaskIfStatus(task.id, "RUNNING", {
    status: "SUPERSEDED",
    completedAt: at,
    errorMessage,
    runOwner: undefined,
    runClaimUntil: undefined,
    workerPhase: undefined,
  });
  await store.addLog(task.id, "system", `Review view ${view.id} cancelled while generating: ${reason}`);
  return true;
}

/**
 * §16.7: every view of this MR still GENERATING on a head that is no longer
 * the lifecycle's gives way — a waiting one stands down, a running one is
 * preempted and `cancelRunner` stops its process. Views of the current head
 * and of other MRs are never touched. Returns the preempted RUNNING task ids.
 */
export async function preemptStaleReviewViews(
  store: ReviewViewTaskStore,
  mergeRequest: { projectId: number; mergeRequestIid: number },
  cancelRunner: (taskId: string, reason: string) => Promise<void>,
): Promise<string[]> {
  const lifecycle = await store.getMergeRequestLifecycle(mergeRequest.projectId, mergeRequest.mergeRequestIid);
  if (!lifecycle) {
    return [];
  }
  // §18.8.5: hover tasks of views no longer current, or of an old head, go with them.
  const hoverPreempted = await preemptStaleReviewViewHoverTasks(store, mergeRequest, cancelRunner).catch(() => [] as string[]);
  const generating = await store.listReviewViews({
    projectId: mergeRequest.projectId,
    mergeRequestIid: mergeRequest.mergeRequestIid,
    generation: lifecycle.generation,
    statuses: ["GENERATING", "DEFERRED"],
  });
  const preempted: string[] = [];
  for (const view of generating) {
    if (view.status === "DEFERRED") {
      // §20.4: a deferred row of an old head is superseded at once; it has no task to stop.
      if (lifecycle.status === "OPEN" && lifecycle.headSha && lifecycle.headSha !== view.headSha) {
        await supersedeDeferredReviewView(store, view, `有新提交：此版本基于 ${view.headSha.slice(0, 8)}，在打开前 MR 已更新到 ${lifecycle.headSha.slice(0, 8)}，未生成。`);
      }
      continue;
    }
    if (!view.viewTaskId) {
      continue;
    }
    const reason = await reviewViewPreemptReason(store, view);
    if (reason === undefined) {
      continue;
    }
    const task = await store.getTask(view.viewTaskId);
    if (task?.status === "PENDING") {
      await standDownReviewViewTask(store, task, view, reason);
    } else if (task?.status === "RUNNING" && await preemptRunningReviewViewTask(store, task, view, reason)) {
      // The task is already SUPERSEDED: a runner that fails to stop here is
      // still stopped by the worker's cancellation watcher.
      await Promise.resolve().then(() => cancelRunner(task.id, reason)).catch(() => undefined);
      preempted.push(task.id);
    }
  }
  return [...hoverPreempted, ...preempted];
}

/** §20.4: a DEFERRED row (no task, no content) stands down for a newer head. */
export async function supersedeDeferredReviewView(
  store: Pick<ReviewViewStore, "updateReviewView">,
  view: Pick<ReviewViewRecord, "id">,
  reason: string,
): Promise<boolean> {
  const now = new Date().toISOString();
  return Boolean(await store.updateReviewView(
    view.id,
    { status: "SUPERSEDED", statusReason: reason, supersededAt: now },
    { statuses: ["DEFERRED"] },
  ));
}

// ---------------------------------------------------------------------------
// §20.5 Starting a DEFERRED view on its first open
// ---------------------------------------------------------------------------

export interface DeferredStartDependencies {
  store: ReviewViewTaskStore;
  config: Pick<AppConfig, "reviewView" | "botUsername">;
}

export type DeferredStartCheck =
  | { ok: true; reviewTask: Task }
  | { ok: false; block: ReviewViewStartBlock; reason: string };

/**
 * §20.5: whether this open may start the view — the switch is still on (any
 * layer, the deployment switch and the operator list included), the review
 * task that supplies project, MR and agent still exists, the head is still
 * the lifecycle's, and the reader is a person. The page and `POST /start`
 * ask the same question.
 */
export async function checkDeferredStart(
  deps: DeferredStartDependencies,
  view: ReviewViewRecord,
  reader: { username?: string } | undefined,
): Promise<DeferredStartCheck> {
  if (reader?.username && reader.username === deps.config.botUsername) {
    return { ok: false, block: "bot", reason: "机器人账号的访问不触发生成。" };
  }
  const reviewTask = await deps.store.getTask(view.reviewTaskId);
  if (!reviewTask?.mergeRequest) {
    return { ok: false, block: "review_task_unavailable", reason: "原 review 任务已被清理，无法生成；在 MR 上评论 /review 后会生成新视图。" };
  }
  const decision = await decideProjectReviewView(deps, reviewTask.project);
  if (!decision.enabled) {
    return { ok: false, block: "disabled", reason: `审查视图已关闭，未生成：${reviewViewOffText(decision.source)}。` };
  }
  const stale = await staleReviewViewReason(deps.store, view);
  if (stale !== undefined) {
    return { ok: false, block: "stale", reason: stale };
  }
  return { ok: true, reviewTask };
}

/** The 「关闭来源」 a reader sees (§20.6), in the settings cards' words. */
function reviewViewOffText(source: Parameters<typeof reviewViewOffReason>[0]): string {
  switch (source.layer) {
    case "deployment":
      return "部署已用 REVIEW_VIEW_ENABLED=false 关闭";
    case "operator":
      return "运维已在 REVIEW_VIEW_DISABLED_PROJECTS 中关闭本项目";
    case "system":
      return source.mode === "disabled" ? "系统设置为「关闭」" : "系统默认关闭，本项目和所属 group 都没有开启";
    case "group":
      return `group ${source.groupPath} 已关闭`;
    case "project":
      return "本项目已关闭";
  }
}

/**
 * §20.5's second step: DEFERRED → GENERATING, bound to the open-triggered task,
 * in one CAS. The row must still point at the review the task was made from: a
 * same-head re-review that took the waiting row over in between wins, and this
 * task (which would read the older review's findings) is left unbound.
 */
export async function bindOpenStartedReviewViewTask(
  store: Pick<ReviewViewStore, "updateReviewView">,
  view: Pick<ReviewViewRecord, "id">,
  task: { id: string; reviewTaskId: string },
): Promise<ReviewViewRecord | undefined> {
  return store.updateReviewView(
    view.id,
    { status: "GENERATING", viewTaskId: task.id, generationTrigger: "open" },
    { statuses: ["DEFERRED"], reviewTaskId: task.reviewTaskId },
  );
}

export type DeferredStartResult =
  | { kind: "started"; view: ReviewViewRecord; task: Task }
  /** 运行环境不支持（阶段二 2.0 E2b-2）：视图已从 DEFERRED 落 FAILED、statusReason 是 reason。 */
  | { kind: "refused"; view: ReviewViewRecord; reason: string }
  | { kind: "not_deferred"; view: ReviewViewRecord }
  | { kind: "blocked"; block: ReviewViewStartBlock; reason: string };

/**
 * §20.5: the first open starts the view. The task comes first and the row
 * second, both re-entrant: the task's dedupe key is per row and review, so a
 * second open (concurrent, or after a crash between the two steps) finds the
 * same PENDING task; the row then moves DEFERRED → GENERATING in one CAS that
 * binds it. The caller enqueues the returned task.
 */
/** §20.5: how many failed starts of one review an open looks past before giving up. */
const MAX_OPEN_START_RETRIES = 20;

export async function startDeferredReviewView(
  deps: DeferredStartDependencies & { tasks: ReviewViewTasks },
  viewId: string,
  reader: { userId?: number; username?: string; actor?: ActorIdentity },
  attempt = 0,
): Promise<DeferredStartResult> {
  const { store } = deps;
  const current = await store.getReviewView(viewId);
  if (!current) {
    return { kind: "blocked", block: "stale", reason: "视图已不存在。" };
  }
  if (current.status !== "DEFERRED") {
    return { kind: "not_deferred", view: current };
  }
  const check = await checkDeferredStart(deps, current, reader);
  if (!check.ok) {
    return { kind: "blocked", block: check.block, reason: check.reason };
  }
  // The page reports the open separately; a start is an open too, whichever lands first (§20.8).
  if (!current.firstOpenedAt) {
    await store.markReviewViewOpened(current.id, { at: new Date().toISOString(), ...(reader.userId !== undefined ? { userId: reader.userId } : {}) });
  }
  const input = (nonce: string) => reviewViewTaskInput({
    view: current,
    sourceTask: check.reviewTask,
    reviewTaskId: check.reviewTask.id,
    coldStart: false,
    dedupeNonce: nonce,
    generationTrigger: "open",
    ...(reader.actor ? { triggerActor: reader.actor } : {}),
  });
  let created = await createReviewViewTaskOrRefusal(deps.tasks, input(`open:${check.reviewTask.id}`));
  // An earlier start's task ended without binding the row (it failed or was
  // cancelled while the row still waited): a fresh one, keyed after it. The
  // chain is followed to its end, so concurrent opens still meet on one task
  // however many starts failed before.
  for (let hops = 0; hops < MAX_OPEN_START_RETRIES && !("refused" in created) && !created.created && created.task.status !== "PENDING" && created.task.status !== "RUNNING"; hops += 1) {
    created = await createReviewViewTaskOrRefusal(deps.tasks, input(`open:${check.reviewTask.id}:${created.task.id}`));
  }
  if ("refused" in created) {
    // Phase 2 2.0 E2b-2: an explicit unavailable state with the reason, not a view left waiting for an open that cannot start it.
    // It does not come back by itself: once supported (or the project leaves the list) the reader regenerates it.
    const failed = await store.updateReviewView(current.id, { status: "FAILED", statusReason: created.refused }, { statuses: ["DEFERRED"] });
    return { kind: "refused", view: failed ?? (await store.getReviewView(current.id)) ?? current, reason: created.refused };
  }
  const task = created.task;
  if (!created.created && task.status !== "PENDING") {
    // The worker is already finishing this start (it binds the row itself).
    return { kind: "not_deferred", view: (await store.getReviewView(current.id)) ?? current };
  }
  const bound = await bindOpenStartedReviewViewTask(store, current, { id: task.id, reviewTaskId: check.reviewTask.id });
  if (!bound) {
    const latest = (await store.getReviewView(current.id)) ?? current;
    const retarget = latest.status === "DEFERRED" && latest.reviewTaskId !== check.reviewTask.id;
    if ((created.created || retarget) && latest.viewTaskId !== task.id) {
      await store.updateTaskIfStatus(task.id, "PENDING", {
        status: "CANCELLED",
        completedAt: new Date().toISOString(),
        errorMessage: "Review view is no longer waiting for its first open",
      });
    }
    // A same-head re-review took the waiting row over: start it from that review instead.
    if (retarget && attempt < 2) {
      return startDeferredReviewView(deps, viewId, reader, attempt + 1);
    }
    return { kind: "not_deferred", view: latest };
  }
  if (created.created) {
    await deps.tasks.addLog(task.id, `Review view ${current.id} started on its first open (task from review ${check.reviewTask.id})`);
  }
  return { kind: "started", view: bound, task };
}

/**
 * §4.2 regenerate: the same row goes back to GENERATING with its old content
 * cleared, then a cold-start task is bound to it. Returns undefined when the
 * row was not in a regenerable state at the moment of the write.
 */
export async function resetReviewViewForRegenerate(store: ReviewViewTaskStore, viewId: string, expectedViewTaskId?: string | null): Promise<ReviewViewRecord | undefined> {
  return store.updateReviewView(viewId, {
    status: "GENERATING",
    clearHoverIndex: true,
    statusReason: null,
    viewTaskId: null,
    view: null,
    validation: null,
    progress: null,
    readyAt: null,
    supersededAt: null,
  }, { statuses: ["FAILED", "READY", "SUPERSEDED"], ...(expectedViewTaskId !== undefined ? { viewTaskId: expectedViewTaskId } : {}) });
}

/**
 * A GENERATING row whose task ended without finishing it (cancelled from the
 * console, crashed, never enqueued) would otherwise say "生成中" forever and
 * could not be regenerated. Reads settle it as FAILED.
 */
export async function settleStaleGeneratingView(
  store: ReviewViewTaskStore,
  view: ReviewViewRecord,
  now: Date = new Date(),
): Promise<ReviewViewRecord> {
  if (view.status !== "GENERATING") {
    return view;
  }
  let reason: string | undefined;
  if (view.viewTaskId) {
    const task = await store.getTask(view.viewTaskId);
    if (!task) {
      reason = "审查视图任务已不存在。";
    } else if (task.status !== "PENDING" && task.status !== "RUNNING") {
      reason = `审查视图任务已结束（${task.status}）${task.errorMessage ? `：${task.errorMessage}` : ""}`;
    }
  } else if (now.getTime() - new Date(view.updatedAt).getTime() > REVIEW_VIEW_ENQUEUE_GRACE_MS) {
    reason = "审查视图任务未能入队。";
  }
  if (!reason) {
    return view;
  }
  const settled = await store.updateReviewView(
    view.id,
    { status: "FAILED", statusReason: reason },
    { statuses: ["GENERATING"], viewTaskId: view.viewTaskId ?? null },
  );
  return settled ?? (await store.getReviewView(view.id)) ?? view;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
