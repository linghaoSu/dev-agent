/**
 * Project profile history backfill (docs/design/project-profile-design.md
 * §2.2.12): one project's ended MRs from its first task up to where the daily
 * harvest's coverage starts, walked in batches that are ordinary
 * `PROFILE_HARVEST` tasks marked `profileHarvest.backfill` in their payload.
 *
 * - The MR list is snapshotted once when the backfill starts; the cursor is an
 *   index into it and only moves when a batch's phase 3 succeeded.
 * - Its tokens count against its own budget, never the month's.
 * - Batches of one project run one at a time, and never beside its daily
 *   harvest (`activeProfileHarvestTask` covers both).
 * - Only a Maintainer starts or resumes it (it spends a lot of tokens). Once
 *   started, the run's batches follow one another in-process; whatever stops
 *   it — a pause, the budget, a failed batch, a restart — it stays stopped
 *   until a Maintainer resumes it. No scheduler, deployment or migration
 *   ever starts or resumes one.
 */
import {
  PROFILE_BACKFILL_MAX_MERGE_REQUESTS,
  PROFILE_BACKFILL_MIN_BUDGET,
  PROFILE_HARVEST_RESULT_KEY,
  type ProfileBackfillEstimate,
  type ProfileBackfillMergeRequest,
  type ProfileBackfillRecord,
  type ProfileHarvestResult,
  type ProfileHarvestStateRecord,
  type Task,
} from "@ci-agent/shared";

import { actorIdentityFromGitLabUser } from "../../actor-identity.ts";
import type { AppConfig } from "../../config.ts";
import { profileBackfillLimits } from "../../config.ts";
import { compareEnded, type BackfillListItem, type ProfileHarvestGitLab } from "./harvest-collect.ts";
import { activeProfileHarvestTask, enqueueProfileHarvest, type EnqueueProfileHarvestDeps } from "./harvest-scheduler.ts";
import type { ProjectProfileStore, TaskQueueStore } from "../../store.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
/** Without a cursor the daily harvest looks back this far (`PROFILE_HARVEST_INITIAL_WINDOW_DAYS`). */
const DAILY_INITIAL_WINDOW_DAYS = 30;
/** Tokens per MR with content when the project has too few past harvests to average. */
export const PROFILE_BACKFILL_DEFAULT_TOKENS_PER_MR = 1800;
/** MRs with content a batch handles, for the estimate only (the real cut is the input cap). */
const ESTIMATE_MRS_PER_BATCH = 40;
/** The listing behind an estimate is reused by 「开始回填」 this long. */
const ESTIMATE_CACHE_MS = 10 * MINUTE_MS;
/** Pages of 100 per state when listing the range. */
const LIST_MAX_PAGES = 200;
const TITLE_CHARS = 80;
const ERROR_CHARS = 500;

export class ProfileBackfillError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ProfileBackfillError";
    this.status = status;
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Range (§2.2.12 「与日常收集的分界」)
// ---------------------------------------------------------------------------

/**
 * Where the backfill stops: the lower edge of the daily harvest's coverage.
 * Recorded once it ran (`coveredFromAt`); for a project harvesting since
 * before that column, its first harvest's 30-day floor; never harvested, now.
 */
export async function profileBackfillRangeTo(
  store: Pick<TaskQueueStore, "listProjectTasksByTrigger"> & Pick<ProjectProfileStore, "getProfileHarvestState">,
  projectId: number,
  now: Date,
): Promise<string> {
  const state = await store.getProfileHarvestState(projectId);
  if (state.coveredFromAt) return state.coveredFromAt;
  if (state.cursorAt) {
    const runs = await store.listProjectTasksByTrigger(projectId, "PROFILE_HARVEST", 500);
    const first = runs.reduce<string | undefined>((min, task) => (!min || task.createdAt < min ? task.createdAt : min), undefined);
    const from = first ?? state.cursorAt;
    return new Date(new Date(from).getTime() - DAILY_INITIAL_WINDOW_DAYS * DAY_MS).toISOString();
  }
  return now.toISOString();
}

/**
 * The daily harvest's floor while it has no cursor: what it recorded; else,
 * after a backfill, exactly its upper edge (however long ago — the two ranges
 * meet with neither a gap nor an overlap); else 30 days back. `undefined`
 * once it has a cursor.
 */
export function profileHarvestFloor(
  state: Pick<ProfileHarvestStateRecord, "cursorAt" | "coveredFromAt">,
  backfill: Pick<ProfileBackfillRecord, "rangeTo"> | undefined,
  now: Date,
): string | undefined {
  if (state.cursorAt) return undefined;
  if (state.coveredFromAt) return state.coveredFromAt;
  if (backfill) return backfill.rangeTo;
  return new Date(now.getTime() - DAILY_INITIAL_WINDOW_DAYS * DAY_MS).toISOString();
}

// ---------------------------------------------------------------------------
// Snapshot and estimate
// ---------------------------------------------------------------------------

export interface ProfileBackfillSnapshot {
  requestedRangeFrom?: string;
  rangeFrom: string;
  rangeTo: string;
  mergeRequests: ProfileBackfillMergeRequest[];
  /** More ended MRs than the cap: the kept ones start here. */
  cappedFrom?: string;
  /** Descending listing hit LIST_MAX_PAGES per state before reaching `requestedRangeFrom`. */
  listingTruncated?: boolean;
}

/**
 * Ended MRs with `rangeFrom < endedAt <= rangeTo` (or all history up to `rangeTo`
 * when `rangeFrom` is omitted), oldest first, keeping at most the most recent
 * `PROFILE_BACKFILL_MAX_MERGE_REQUESTS` (5 000, B3). Listed newest-updated first
 * (`sort: "desc"`) so large repositories degrade gracefully to the recent cap
 * instead of failing on pagination limits.
 */
export async function snapshotBackfillMergeRequests(
  gitlab: Pick<ProfileHarvestGitLab, "listEndedMergeRequests">,
  projectId: number,
  range: { rangeFrom?: string; rangeTo: string },
  reviewedIids: ReadonlySet<number>,
  options: { excludeIids?: ReadonlySet<number> } = {},
): Promise<ProfileBackfillSnapshot> {
  const from = range.rangeFrom ? new Date(range.rangeFrom).getTime() : undefined;
  const to = new Date(range.rangeTo).getTime();
  // An MR's updated_at is at or after the time it ended: listing from rangeFrom misses none.
  const lists = await Promise.all((["merged", "closed"] as const).map((state) =>
    gitlab.listEndedMergeRequests(projectId, {
      state,
      ...(range.rangeFrom ? { updatedAfter: range.rangeFrom } : {}),
      sort: "desc",
      maxPages: LIST_MAX_PAGES,
    }).then((result) => ({ state, ...result }))));
  const listingTruncated = lists.some((list) => list.truncated);
  const byIid = new Map<number, ProfileBackfillMergeRequest>();
  for (const list of lists) {
    for (const raw of list.items) {
      const ended = list.state === "merged" ? raw.merged_at : raw.closed_at;
      if (typeof raw.iid !== "number" || !ended || byIid.has(raw.iid) || options.excludeIids?.has(raw.iid)) continue;
      const endedAt = new Date(ended);
      if (Number.isNaN(endedAt.getTime()) || endedAt.getTime() > to) continue;
      if (from !== undefined && endedAt.getTime() <= from) continue;
      byIid.set(raw.iid, {
        iid: raw.iid,
        state: list.state,
        endedAt: endedAt.toISOString(),
        ...(raw.sha ? { headSha: raw.sha } : {}),
        title: [...(raw.title ?? "")].slice(0, TITLE_CHARS).join(""),
        // Unknown counts as "has notes": better to read an MR than to skip one.
        notes: typeof raw.user_notes_count === "number" ? raw.user_notes_count : 1,
        reviewed: reviewedIids.has(raw.iid),
      });
    }
  }
  const sorted = [...byIid.values()].sort(compareEnded);
  const kept = sorted.length > PROFILE_BACKFILL_MAX_MERGE_REQUESTS ? sorted.slice(-PROFILE_BACKFILL_MAX_MERGE_REQUESTS) : sorted;
  const cappedFrom = kept.length < sorted.length ? kept[0]!.endedAt : undefined;
  const effectiveRangeFrom = cappedFrom
    ?? (listingTruncated && kept.length > 0 ? kept[0]!.endedAt : undefined)
    ?? range.rangeFrom
    ?? (kept.length > 0 ? kept[0]!.endedAt : range.rangeTo);
  return {
    ...(range.rangeFrom ? { requestedRangeFrom: range.rangeFrom } : {}),
    rangeFrom: effectiveRangeFrom,
    rangeTo: range.rangeTo,
    mergeRequests: kept,
    ...(cappedFrom ? { cappedFrom } : {}),
    ...(listingTruncated ? { listingTruncated: true } : {}),
  };
}

/** No notes and never reviewed by the bot: nothing to read (§2.2.12). */
export function backfillSkipsRead(item: Pick<ProfileBackfillMergeRequest, "notes" | "reviewed">): boolean {
  return item.notes <= 0 && !item.reviewed;
}

/** Tokens per processed MR over this project's last harvests that ran an agent; the default below 3 of them. */
export function tokensPerMergeRequest(tasks: readonly Pick<Task, "payload">[]): { tokens: number; source: "history" | "default" } {
  const results = tasks
    .map((task) => resultOf(task.payload))
    .filter((result): result is ProfileHarvestResult => Boolean(result?.agentRan && result.mergeRequests > 0))
    .slice(0, 10);
  if (results.length < 3) return { tokens: PROFILE_BACKFILL_DEFAULT_TOKENS_PER_MR, source: "default" };
  const tokens = results.reduce((sum, result) => sum + result.tokens, 0);
  const mergeRequests = results.reduce((sum, result) => sum + result.mergeRequests, 0);
  return { tokens: Math.max(1, Math.round(tokens / mergeRequests)), source: "history" };
}

function resultOf(payload: unknown): ProfileHarvestResult | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const value = (payload as Record<string, unknown>)[PROFILE_HARVEST_RESULT_KEY];
  return typeof value === "object" && value !== null ? value as ProfileHarvestResult : undefined;
}

export function buildBackfillEstimate(
  snapshot: ProfileBackfillSnapshot,
  perMergeRequest: { tokens: number; source: "history" | "default" },
  maxBudget: number,
  extra: {
    mode?: "initial" | "extend";
    existingTokensUsed?: number;
    existingTokenBudget?: number;
  } = {},
): ProfileBackfillEstimate {
  const reviewed = snapshot.mergeRequests.filter((item) => item.reviewed).length;
  const withNotes = snapshot.mergeRequests.filter((item) => !item.reviewed && item.notes > 0).length;
  const withContent = reviewed + withNotes;
  const low = Math.round(withContent * perMergeRequest.tokens * 0.6);
  const high = Math.round(withContent * perMergeRequest.tokens * 1.5);
  const suggested = Math.min(maxBudget, Math.max(PROFILE_BACKFILL_MIN_BUDGET, Math.ceil(high / 100_000) * 100_000));
  return {
    ...(extra.mode ? { mode: extra.mode } : {}),
    ...(snapshot.requestedRangeFrom ? { requestedRangeFrom: snapshot.requestedRangeFrom } : {}),
    rangeFrom: snapshot.rangeFrom,
    rangeTo: snapshot.rangeTo,
    total: snapshot.mergeRequests.length,
    reviewed,
    withNotes,
    empty: snapshot.mergeRequests.length - withContent,
    ...(snapshot.cappedFrom ? { cappedFrom: snapshot.cappedFrom } : {}),
    ...(snapshot.listingTruncated ? { listingTruncated: true } : {}),
    perMergeRequestTokens: perMergeRequest.tokens,
    perMergeRequestSource: perMergeRequest.source,
    estimatedTokens: { low, high },
    estimatedBatches: withContent === 0 ? 0 : Math.ceil(withContent / ESTIMATE_MRS_PER_BATCH),
    suggestedBudget: suggested,
    ...(extra.existingTokensUsed !== undefined ? { existingTokensUsed: extra.existingTokensUsed } : {}),
    ...(extra.existingTokenBudget !== undefined ? { existingTokenBudget: extra.existingTokenBudget } : {}),
    maxBudget,
  };
}

export interface ProfileBackfillPlanDeps {
  store: Pick<TaskQueueStore, "getProjectTaskSummary" | "listProjectTasksByTrigger">
    & Pick<ProjectProfileStore, "getProfileHarvestState" | "getProfileBackfill">;
  gitlab: Pick<ProfileHarvestGitLab, "listEndedMergeRequests">;
  config: Pick<AppConfig, "profileHarvest">;
}

const snapshotCache = new Map<number, { at: number; previousTotal?: number; snapshot: ProfileBackfillSnapshot }>();

/** For tests: forget cached listings. */
export function clearProfileBackfillSnapshotCache(): void {
  snapshotCache.clear();
}

function normalizeOptionalRangeFrom(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new ProfileBackfillError(400, "invalid_range", "起始时间格式无效");
  }
  return parsed.toISOString();
}

/**
 * The snapshot a backfill (or an earlier extension of a completed one) would
 * walk, listed from GitLab or reused from an estimate made in the last 10 minutes.
 */
export async function planProfileBackfill(
  deps: ProfileBackfillPlanDeps,
  projectId: number,
  now: Date,
  options: { fresh?: boolean; rangeFrom?: string; extend?: boolean } = {},
): Promise<{ snapshot: ProfileBackfillSnapshot; estimate: ProfileBackfillEstimate }> {
  const summary = await deps.store.getProjectTaskSummary(projectId);
  const requestedRangeFrom = normalizeOptionalRangeFrom(options.rangeFrom);
  let currentRangeTo: string;
  let edgeUnset = false;
  let existing: ProfileBackfillRecord | undefined;
  let excludeIids: ReadonlySet<number> | undefined;

  if (options.extend) {
    existing = await deps.store.getProfileBackfill(projectId);
    if (!existing) throw new ProfileBackfillError(404, "backfill_missing", "这个项目还没有开始回填");
    if (existing.status !== "completed") throw new ProfileBackfillError(409, "backfill_not_completed", "请先完成当前回填，再扩展更早历史");
    currentRangeTo = existing.rangeFrom;
    excludeIids = new Set(existing.mergeRequests.map((item) => item.iid));
    if (requestedRangeFrom && new Date(requestedRangeFrom).getTime() >= new Date(currentRangeTo).getTime()) {
      throw new ProfileBackfillError(400, "invalid_range", "起始时间必须早于已回填的最早时间");
    }
  } else {
    // The upper edge is re-read every time: a first daily harvest since the estimate moves it,
    // and a cached listing up to the old edge would walk MRs the daily harvest already took.
    currentRangeTo = await profileBackfillRangeTo(deps.store, projectId, now);
    // Never harvested: the edge is "now" and moves with every call; the estimate's own edge stays valid
    // until the daily harvest records one.
    const harvest = await deps.store.getProfileHarvestState(projectId);
    edgeUnset = !harvest.coveredFromAt && !harvest.cursorAt;
    if (requestedRangeFrom && new Date(requestedRangeFrom).getTime() >= new Date(currentRangeTo).getTime()) {
      throw new ProfileBackfillError(400, "invalid_range", "起始时间必须早于回填截止时间");
    }
  }

  const cached = snapshotCache.get(projectId);
  let snapshot: ProfileBackfillSnapshot;
  if (
    !options.fresh && cached && now.getTime() - cached.at < ESTIMATE_CACHE_MS
    && cached.snapshot.requestedRangeFrom === requestedRangeFrom
    && cached.previousTotal === existing?.total
    && (cached.snapshot.rangeTo === currentRangeTo || edgeUnset)
  ) {
    snapshot = cached.snapshot;
  } else {
    const rangeTo = currentRangeTo;
    snapshot = requestedRangeFrom && new Date(rangeTo).getTime() <= new Date(requestedRangeFrom).getTime()
      ? { requestedRangeFrom, rangeFrom: requestedRangeFrom, rangeTo, mergeRequests: [] }
      : await snapshotBackfillMergeRequests(
        deps.gitlab,
        projectId,
        { ...(requestedRangeFrom ? { rangeFrom: requestedRangeFrom } : {}), rangeTo },
        new Set(summary.reviewedMergeRequestIids),
        ...(excludeIids ? [{ excludeIids }] : []),
      );
    snapshotCache.set(projectId, { at: now.getTime(), previousTotal: existing?.total, snapshot });
  }
  const runs = await deps.store.listProjectTasksByTrigger(projectId, "PROFILE_HARVEST", 30);
  const estimate = buildBackfillEstimate(
    snapshot,
    tokensPerMergeRequest(runs),
    profileBackfillLimits(deps.config).maxBudget,
    {
      mode: options.extend ? "extend" : "initial",
      ...(existing ? { existingTokensUsed: existing.tokensUsed, existingTokenBudget: existing.tokenBudget } : {}),
    },
  );
  const firstEnded = snapshot.mergeRequests[0]?.endedAt;
  const retained = summary.reviewTasksRetainedFrom;
  return {
    snapshot,
    estimate: {
      ...estimate,
      // Review tasks of MRs that ended before the earliest one on record were purged.
      ...(firstEnded && summary.firstTaskAt && (!retained || retained > firstEnded) ? { reviewTasksRetainedFrom: retained ?? snapshot.rangeTo } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Batches
// ---------------------------------------------------------------------------

/** A batch's list: the snapshot from the cursor on, as the collector reads it. */
export function backfillBatchList(backfill: Pick<ProfileBackfillRecord, "mergeRequests" | "cursorIndex">, projectWebUrl: string | undefined): BackfillListItem[] {
  return backfill.mergeRequests.slice(backfill.cursorIndex).map((item) => ({
    iid: item.iid,
    title: item.title,
    state: item.state,
    endedAt: item.endedAt,
    ...(item.headSha ? { headSha: item.headSha } : {}),
    ...(projectWebUrl ? { webUrl: `${projectWebUrl}/-/merge_requests/${item.iid}` } : {}),
    notes: item.notes,
    ...(backfillSkipsRead(item) ? { skipRead: true } : {}),
  }));
}

export interface ProfileBackfillQueueDeps extends EnqueueProfileHarvestDeps {
  store: EnqueueProfileHarvestDeps["store"] & Pick<TaskQueueStore, "getTask" | "updateTask"> & Pick<ProjectProfileStore, "getProfileBackfill" | "updateProfileBackfill" | "getProfileHarvestState">;
  config: EnqueueProfileHarvestDeps["config"] & Partial<Pick<AppConfig, "gitlabUrl">>;
  log?: (message: string) => void;
}

function backfillActorOf(
  backfill: Pick<ProfileBackfillRecord, "startedByUserId" | "startedByUsername">,
  gitlabUrl?: string,
): Task["triggerActor"] {
  if (!backfill.startedByUsername) return undefined;
  if (gitlabUrl) {
    return actorIdentityFromGitLabUser(
      { id: backfill.startedByUserId, username: backfill.startedByUsername },
      gitlabUrl,
    );
  }
  return {
    ...(typeof backfill.startedByUserId === "number" ? { gitlabUserId: backfill.startedByUserId } : {}),
    username: backfill.startedByUsername,
  };
}

export type ContinueProfileBackfillOutcome = "enqueued" | "waiting" | "busy" | "completed" | "budget" | "inactive";

/** A batch that ended FAILED / COMPLETED is left this long to its own finish or failure hook. */
const HOOK_GRACE_MS = 2 * MINUTE_MS;

/**
 * A running backfill whose batch task ended without its finish or failure
 * hook (cancelled from the task list, lost) becomes 「已中断」. Called by
 * `continueProfileBackfill` and whenever the profile page reads the backfill.
 * A batch that FAILED or COMPLETED is the worker's to settle (tokens, error,
 * stuck MR): it is only taken over once its hook had ample time to run.
 * Returns the backfill as it stands afterwards.
 */
export async function settleLostProfileBackfillBatch(
  store: Pick<TaskQueueStore, "getTask"> & Pick<ProjectProfileStore, "getProfileBackfill" | "updateProfileBackfill">,
  projectId: number,
  now: Date,
): Promise<ProfileBackfillRecord | undefined> {
  const backfill = await store.getProfileBackfill(projectId);
  if (!backfill || backfill.status !== "running" || !backfill.currentTaskId) return backfill;
  const current = await store.getTask(backfill.currentTaskId);
  if (current && (current.status === "PENDING" || current.status === "RUNNING")) return backfill;
  const hookOwned = current
    && current.status !== "CANCELLED"
    && current.status !== "SUPERSEDED"
    && current.status !== "IGNORED"
    && current.status !== "BLOCKED_CREDENTIAL_SCOPE";
  const endedAt = current?.completedAt ? new Date(current.completedAt).getTime() : undefined;
  if (hookOwned && (endedAt === undefined || now.getTime() - endedAt < HOOK_GRACE_MS)) return backfill;
  const lastError = current?.status === "BLOCKED_CREDENTIAL_SCOPE" && current.errorMessage
    ? current.errorMessage.slice(0, ERROR_CHARS)
    : `批次任务 ${backfill.currentTaskId} 未正常结束（${current?.status ?? "已不存在"}）`;
  const updated = await store.updateProfileBackfill(
    projectId,
    {
      status: "paused",
      pausedReason: "interrupted",
      pausedAt: now.toISOString(),
      currentTaskId: null,
      nextBatchAt: null,
      lastError,
    },
    { statuses: ["running"], currentTaskId: backfill.currentTaskId },
  );
  return updated ?? store.getProfileBackfill(projectId);
}

/**
 * Queues the project's next batch when its backfill is running (a Maintainer
 * started or resumed it), has no batch in flight, is due, has budget left and
 * MRs to go, and no other harvest of the project is pending or running.
 * Called only by the Maintainer's actions and by the end of a harvest task of
 * the project; never by a scheduler.
 */
export async function continueProfileBackfill(
  deps: ProfileBackfillQueueDeps,
  projectId: number,
  now: Date,
  options?: { actor?: Task["triggerActor"] },
): Promise<ContinueProfileBackfillOutcome> {
  const backfill = await settleLostProfileBackfillBatch(deps.store, projectId, now);
  if (!backfill || backfill.status !== "running") return "inactive";
  // Still running with a batch: it is pending or running (a lost one was settled above).
  if (backfill.currentTaskId) return "busy";
  if (backfill.cursorIndex >= backfill.total) {
    await deps.store.updateProfileBackfill(
      projectId,
      { status: "completed", completedAt: now.toISOString(), nextBatchAt: null, pausedReason: null },
      { statuses: ["running"], currentTaskId: null },
    );
    return "completed";
  }
  if (backfill.tokensUsed >= backfill.tokenBudget) {
    await deps.store.updateProfileBackfill(projectId, { status: "paused", pausedReason: "budget", nextBatchAt: null }, { statuses: ["running"], currentTaskId: null });
    return "budget";
  }
  if (backfill.nextBatchAt && new Date(backfill.nextBatchAt).getTime() > now.getTime()) return "waiting";
  if (await activeProfileHarvestTask(deps.store, projectId)) return "busy";
  const state = await deps.store.getProfileHarvestState(projectId);
  const batch = backfill.batches + 1;
  const actor = options?.actor ?? backfillActorOf(backfill, deps.config.gitlabUrl);
  // Record the batch on the backfill before publishing it: a worker that picks it up at once must find it expected.
  let createdTask: Exclude<Awaited<ReturnType<typeof enqueueProfileHarvest>>, { refused: string }>;
  try {
    const result = await enqueueProfileHarvest(
      // Create only: the batch is queued below once it is recorded on the backfill.
      { ...deps, tasks: { create: (request) => deps.tasks.create(request), enqueue: async () => undefined } },
      { state, now, backfill: { batch, attempt: backfill.consecutiveFailures, ...(actor ? { actor } : {}) } },
    );
    // Phase 2 2.0 E2b-2: not supported where it would run — the same stop as a batch that could not be created, with the reason.
    if ("refused" in result) throw new Error(result.refused);
    createdTask = result;
  } catch (error) {
    // No batch exists (GitLab could not describe the project, the store refused): stop the run with the
    // reason rather than show 「进行中」 with nothing queued.
    const message = error instanceof Error ? error.message : String(error);
    await deps.store.updateProfileBackfill(
      projectId,
      { status: "paused", pausedReason: "interrupted", pausedAt: now.toISOString(), nextBatchAt: null, lastError: `第 ${batch} 批创建失败：${message}`.slice(0, ERROR_CHARS) },
      { statuses: ["running"], currentTaskId: null },
    );
    throw error;
  }
  const { task, created } = createdTask;
  const cancel = async (reason: string) => {
    if (created || task.status === "PENDING") {
      await deps.store.updateTask(task.id, { status: "CANCELLED", completedAt: now.toISOString(), errorMessage: reason }).catch(() => undefined);
    }
  };
  const claimed = await deps.store.updateProfileBackfill(projectId, { currentTaskId: task.id }, { statuses: ["running"], currentTaskId: null });
  if (!claimed) {
    // A parallel caller got the same task (the store's dedupe) and recorded it: it is that caller's to publish.
    const now_ = await deps.store.getProfileBackfill(projectId);
    if (now_?.currentTaskId === task.id) return "busy";
    // Paused, or a different batch was recorded in between: this task must not run. Only a task still
    // PENDING is cancelled — one a worker already took (or finished) belongs to whoever recorded it.
    const latest = created ? await deps.store.getTask(task.id) : undefined;
    if (latest?.status === "PENDING" && now_?.currentTaskId !== task.id) await cancel("历史回填已暂停或已有批次，本批次取消");
    return "inactive";
  }
  try {
    await deps.tasks.enqueue(task.id);
  } catch (error) {
    // Not published: the batch would sit PENDING and block the project's harvests. Stop the run instead.
    const message = error instanceof Error ? error.message : String(error);
    await cancel(`排队失败：${message}`);
    await deps.store.updateProfileBackfill(
      projectId,
      { status: "paused", pausedReason: "interrupted", currentTaskId: null, nextBatchAt: null, lastError: `第 ${batch} 批排队失败：${message}`.slice(0, ERROR_CHARS) },
      { currentTaskId: task.id },
    );
    throw error;
  }
  deps.log?.(`Profile backfill of project ${projectId}: batch ${batch} queued as ${task.id}`);
  return "enqueued";
}

/**
 * A batch's phase 3 went through: move the cursor past what it consumed, add
 * its counts and tokens, and decide what comes next. Guarded by the batch's
 * task id, so a stale or repeated finish never moves the cursor twice.
 */
export async function finishProfileBackfillBatch(
  store: Pick<ProjectProfileStore, "getProfileBackfill" | "updateProfileBackfill">,
  input: { projectId: number; taskId: string; consumed: number; tokens: number; result: Pick<ProfileHarvestResult, "outcomes" | "candidatesCreated" | "evidenceAdded">; now: Date; gapMs: number },
): Promise<ProfileBackfillRecord | undefined> {
  const backfill = await store.getProfileBackfill(input.projectId);
  if (!backfill || backfill.currentTaskId !== input.taskId) return undefined;
  const cursorIndex = Math.min(backfill.total, backfill.cursorIndex + input.consumed);
  const used = backfill.tokensUsed + input.tokens;
  const next: Parameters<typeof store.updateProfileBackfill>[1] =
    cursorIndex >= backfill.total
      ? { status: "completed", pausedReason: null, completedAt: input.now.toISOString(), nextBatchAt: null }
      : backfill.status === "paused"
        ? {}
        : used >= backfill.tokenBudget
          ? { status: "paused", pausedReason: "budget", nextBatchAt: null }
          : { nextBatchAt: new Date(input.now.getTime() + input.gapMs).toISOString() };
  return store.updateProfileBackfill(
    input.projectId,
    {
      ...next,
      cursorIndex,
      currentTaskId: null,
      consecutiveFailures: 0,
      lastError: null,
      stuckIid: null,
      add: {
        tokensUsed: input.tokens,
        outcomesWritten: input.result.outcomes,
        candidatesCreated: input.result.candidatesCreated,
        evidenceAdded: input.result.evidenceAdded,
        batches: 1,
      },
    },
    { currentTaskId: input.taskId },
  );
}

const STUCK_MESSAGE = /读取 !(\d+) 失败/;

/**
 * A batch failed (§2.2.12): the cursor stays, its tokens still count, and the
 * backfill pauses at once with `failures` — no automatic retry; a Maintainer
 * retries or skips the MR it could not get past. (Single GitLab requests are
 * still retried inside the batch, `withGitLabRetry`.) A backfill already
 * paused by its Maintainer keeps that pause.
 */
export async function failProfileBackfillBatch(
  store: Pick<ProjectProfileStore, "getProfileBackfill" | "updateProfileBackfill">,
  input: { projectId: number; taskId: string; message: string; tokens: number; now: Date },
): Promise<{ failures: number; paused: boolean } | undefined> {
  const backfill = await store.getProfileBackfill(input.projectId);
  if (!backfill || backfill.currentTaskId !== input.taskId) return undefined;
  const failures = backfill.consecutiveFailures + 1;
  const stuck = STUCK_MESSAGE.exec(input.message);
  const updated = await store.updateProfileBackfill(
    input.projectId,
    {
      currentTaskId: null,
      nextBatchAt: null,
      consecutiveFailures: failures,
      lastError: input.message.slice(0, ERROR_CHARS),
      stuckIid: stuck ? Number(stuck[1]) : backfill.mergeRequests[backfill.cursorIndex]?.iid ?? null,
      add: { tokensUsed: input.tokens },
      ...(backfill.status === "running" ? { status: "paused" as const, pausedReason: "failures" as const } : {}),
    },
    { currentTaskId: input.taskId },
  );
  return updated ? { failures, paused: true } : undefined;
}

/**
 * Server start (§2.2.12): a backfill still `running` lost its run with the old
 * process. It becomes `interrupted` — shown as 「已中断」 — and its pending
 * batch is cancelled; only a Maintainer's 「继续」 resumes it.
 */
export async function interruptProfileBackfills(
  store: Pick<TaskQueueStore, "getTask" | "updateTask"> & Pick<ProjectProfileStore, "listDueProfileBackfills" | "listPausedProfileBackfillsWithBatch" | "getProfileBackfill" | "updateProfileBackfill">,
  now: Date,
): Promise<number[]> {
  const running = await store.listDueProfileBackfills("9999-12-31T00:00:00.000Z", 1000);
  const interrupted: number[] = [];
  // A Maintainer's pause can still hold the batch that was running: the restart ends it too, so the
  // task recovery cannot run it again; the pause stays, and only 「继续」 resumes.
  for (const projectId of await store.listPausedProfileBackfillsWithBatch()) {
    const backfill = await store.getProfileBackfill(projectId);
    if (!backfill?.currentTaskId || backfill.status !== "paused") continue;
    const task = await store.getTask(backfill.currentTaskId);
    if (task && (task.status === "PENDING" || task.status === "RUNNING")) {
      await store.updateTask(task.id, { status: "CANCELLED", completedAt: now.toISOString(), errorMessage: "服务重启，已暂停的历史回填不再运行这个批次" });
    }
    await store.updateProfileBackfill(projectId, { currentTaskId: null }, { statuses: ["paused"], currentTaskId: backfill.currentTaskId });
  }
  for (const backfill of running) {
    if (backfill.currentTaskId) {
      const task = await store.getTask(backfill.currentTaskId);
      if (task && (task.status === "PENDING" || task.status === "RUNNING")) {
        await store.updateTask(task.id, { status: "CANCELLED", completedAt: now.toISOString(), errorMessage: "服务重启，历史回填已中断，等待 Maintainer 手动继续" });
      }
    }
    const updated = await store.updateProfileBackfill(
      backfill.projectId,
      { status: "paused", pausedReason: "interrupted", pausedAt: now.toISOString(), currentTaskId: null, nextBatchAt: null },
      { statuses: ["running"] },
    );
    if (updated) interrupted.push(backfill.projectId);
  }
  return interrupted;
}

// ---------------------------------------------------------------------------
// Maintainer actions
// ---------------------------------------------------------------------------

type ActionStore = Pick<ProjectProfileStore, "getProfileBackfill" | "updateProfileBackfill">;

function requireBackfill(backfill: ProfileBackfillRecord | undefined): ProfileBackfillRecord {
  if (!backfill) throw new ProfileBackfillError(404, "backfill_missing", "这个项目还没有开始回填");
  return backfill;
}

/** Pause: a batch already running finishes; one still waiting in the queue is cancelled. */
export async function pauseProfileBackfill(
  store: ActionStore & Pick<TaskQueueStore, "getTask" | "updateTask">,
  projectId: number,
  actor: string | undefined,
  now: Date,
): Promise<ProfileBackfillRecord> {
  const backfill = requireBackfill(await store.getProfileBackfill(projectId));
  if (backfill.status !== "running") throw new ProfileBackfillError(409, "backfill_not_running", "回填不在进行中");
  const current = backfill.currentTaskId ? await store.getTask(backfill.currentTaskId) : undefined;
  const cancelPending = current?.status === "PENDING";
  const updated = await store.updateProfileBackfill(
    projectId,
    {
      status: "paused",
      pausedReason: "user",
      pausedAt: now.toISOString(),
      pausedByUsername: actor ?? null,
      nextBatchAt: null,
      ...(cancelPending ? { currentTaskId: null } : {}),
    },
    { statuses: ["running"], ...(backfill.currentTaskId ? { currentTaskId: backfill.currentTaskId } : { currentTaskId: null }) },
  );
  if (!updated) throw new ProfileBackfillError(409, "backfill_changed", "回填状态刚刚变化，请刷新后重试");
  if (cancelPending) {
    await store.updateTask(current!.id, { status: "CANCELLED", completedAt: now.toISOString(), errorMessage: "历史回填已暂停，本批次取消" }).catch(() => undefined);
  }
  return updated;
}

/** 「继续」 / 「重试」: resumes any pause (user, failures, interrupted). A budget pause needs `addBudget` first. */
export async function resumeProfileBackfill(store: ActionStore, projectId: number, now: Date): Promise<ProfileBackfillRecord> {
  const backfill = requireBackfill(await store.getProfileBackfill(projectId));
  if (backfill.status !== "paused") throw new ProfileBackfillError(409, "backfill_not_paused", "回填没有暂停");
  if (backfill.tokensUsed >= backfill.tokenBudget) throw new ProfileBackfillError(409, "backfill_budget", "回填预算已用完，请先追加预算");
  const updated = await store.updateProfileBackfill(
    projectId,
    { status: "running", pausedReason: null, pausedAt: null, pausedByUsername: null, consecutiveFailures: 0, lastError: null, nextBatchAt: now.toISOString() },
    { statuses: ["paused"] },
  );
  if (!updated) throw new ProfileBackfillError(409, "backfill_changed", "回填状态刚刚变化，请刷新后重试");
  return updated;
}

/** Top the budget up (total ≤ the deployment's cap); a budget pause resumes. */
export async function addProfileBackfillBudget(
  store: ActionStore,
  projectId: number,
  add: number,
  maxBudget: number,
  now: Date,
): Promise<ProfileBackfillRecord> {
  const backfill = requireBackfill(await store.getProfileBackfill(projectId));
  if (backfill.status === "completed") throw new ProfileBackfillError(409, "backfill_completed", "回填已完成");
  if (!Number.isInteger(add) || add < 1) throw new ProfileBackfillError(400, "invalid_budget", "追加额度必须是正整数");
  if (backfill.tokenBudget + add > maxBudget) {
    throw new ProfileBackfillError(400, "budget_over_max", `追加后预算 ${backfill.tokenBudget + add} 超过单项目上限 ${maxBudget}`);
  }
  const resumes = backfill.status === "paused" && backfill.pausedReason === "budget" && backfill.tokensUsed < backfill.tokenBudget + add;
  const updated = await store.updateProfileBackfill(
    projectId,
    {
      add: { tokenBudget: add },
      ...(resumes ? { status: "running" as const, pausedReason: null, nextBatchAt: now.toISOString() } : {}),
    },
    // Compare-and-set: a parallel top-up changed the budget, and this one is checked again against the cap.
    { statuses: [backfill.status], tokenBudget: backfill.tokenBudget },
  );
  if (!updated) throw new ProfileBackfillError(409, "backfill_changed", "回填状态刚刚变化，请刷新后重试");
  return updated;
}

/** Pass over the MR the failing batches could not get past; only that one, only while paused on failures. */
export async function skipProfileBackfillMergeRequest(store: ActionStore, projectId: number, iid: number, now: Date): Promise<ProfileBackfillRecord> {
  const backfill = requireBackfill(await store.getProfileBackfill(projectId));
  const at = backfill.mergeRequests[backfill.cursorIndex];
  if (backfill.status !== "paused" || (backfill.pausedReason !== "failures" && backfill.pausedReason !== "interrupted") || backfill.currentTaskId || !at || at.iid !== iid || backfill.stuckIid !== iid) {
    throw new ProfileBackfillError(409, "backfill_skip_refused", `只能跳过回填卡住的那个 MR（当前${at ? ` !${at.iid}` : "没有"}）`);
  }
  const updated = await store.updateProfileBackfill(
    projectId,
    {
      cursorIndex: backfill.cursorIndex + 1,
      skippedIids: [...backfill.skippedIids, iid],
      status: "running",
      pausedReason: null,
      consecutiveFailures: 0,
      lastError: null,
      stuckIid: null,
      nextBatchAt: now.toISOString(),
    },
    { statuses: ["paused"], currentTaskId: null },
  );
  if (!updated) throw new ProfileBackfillError(409, "backfill_changed", "回填状态刚刚变化，请刷新后重试");
  return updated;
}

/** Extend a completed backfill earlier: append the new MRs, move rangeFrom earlier, keep rangeTo untouched. */
export async function extendProfileBackfill(
  store: ActionStore,
  input: {
    projectId: number;
    snapshot: ProfileBackfillSnapshot;
    actor?: Task["triggerActor"];
    tokenBudget: number;
    maxBudget: number;
    now: Date;
  },
): Promise<ProfileBackfillRecord> {
  const existing = requireBackfill(await store.getProfileBackfill(input.projectId));
  if (existing.status !== "completed") {
    throw new ProfileBackfillError(409, "backfill_not_completed", "请先完成当前回填，再扩展更早历史");
  }
  if (input.snapshot.rangeTo !== existing.rangeFrom) {
    throw new ProfileBackfillError(409, "backfill_changed", "回填范围已变化，请重新估算");
  }
  const seen = new Set(existing.mergeRequests.map((item) => item.iid));
  const appended = input.snapshot.mergeRequests.filter((item) => !seen.has(item.iid));
  if (appended.length === 0) {
    throw new ProfileBackfillError(409, "backfill_empty", "所选更早范围内没有新的已结束 MR");
  }
  const minBudget = Math.max(PROFILE_BACKFILL_MIN_BUDGET, existing.tokenBudget, existing.tokensUsed + 1);
  if (!Number.isInteger(input.tokenBudget) || input.tokenBudget < minBudget || input.tokenBudget > input.maxBudget) {
    throw new ProfileBackfillError(400, "invalid_budget", `扩展后的累计回填预算需在 ${minBudget} 到 ${input.maxBudget} token 之间`);
  }
  const mergeRequests = [...existing.mergeRequests, ...appended];
  const updated = await store.updateProfileBackfill(
    input.projectId,
    {
      rangeFrom: input.snapshot.rangeFrom,
      // A daily harvest can defer the first batch beyond the initiating HTTP request.
      startedByUserId: input.actor?.gitlabUserId ?? null,
      startedByUsername: input.actor?.username ?? null,
      mergeRequests,
      total: mergeRequests.length,
      tokenBudget: input.tokenBudget,
      status: "running",
      pausedReason: null,
      pausedAt: null,
      pausedByUsername: null,
      completedAt: null,
      consecutiveFailures: 0,
      lastError: null,
      stuckIid: null,
      nextBatchAt: input.now.toISOString(),
    },
    { statuses: ["completed"], tokenBudget: existing.tokenBudget, total: existing.total },
  );
  if (!updated) throw new ProfileBackfillError(409, "backfill_changed", "回填状态刚刚变化，请刷新后重试");
  return updated;
}

// ---------------------------------------------------------------------------
// GitLab retries (§2.2.12 「GitLab 限流与出错」)
// ---------------------------------------------------------------------------

export { gitLabRetryDelay, withGitLabRetry } from "../../gitlab-retry.ts";
