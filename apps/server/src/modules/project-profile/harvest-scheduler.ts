/**
 * The project profile harvest scheduler (docs/design/project-profile-design.md
 * §2.2.2, §2.2.6, §2.2.9, §5). Written like the retention sweep: an
 * in-process `setInterval`, `unref`, and a `running` flag so a slow round is
 * never overlapped. It only enqueues; the worker does the work.
 *
 * Every round:
 * - rolls the month over (token counters, `monthly_cap` pauses);
 * - expires candidates nobody handled for 30 days and activates the ones
 *   whose `threshold` review window ran out — for every project, whether or
 *   not harvesting is on;
 * - for each enabled, unpaused project whose `nextRunAt` is due, asks GitLab
 *   whether an MR ended after the cursor: no → only `nextRunAt` moves (no
 *   task, no tokens); yes → a `PROFILE_HARVEST` task deduped per project and
 *   day, then `nextRunAt` moves.
 *
 * Several server processes may run this at once: the dedupe key keeps it to
 * one task per project and day.
 */
import type { ProfileHarvestStateRecord, Task } from "@ci-agent/shared";

import type { AppConfig } from "../../config.ts";
import { DEFAULT_PROFILE_HARVEST_SCHEDULER_CONFIG } from "../../config.ts";
import { profileHarvestFloor } from "./backfill.ts";
import { promoteCandidate } from "./harvest-apply.ts";
import { listEndedMergeRequestsAfter, type ProfileHarvestGitLab } from "./harvest-collect.ts";
import { nextProfileHarvestRunAt, profileHarvestDateKey, profileHarvestMonthKey } from "./harvest-time.ts";
import { projectProfileScope } from "../../project-profile.ts";
import type { TaskEnqueuePort } from "../../ports/task-enqueue.ts";
import type { AuditStore, PreferenceSettingsStore, ProjectProfileStore, TaskQueueStore } from "../../store.ts";
import { resolveProjectTaskAgent } from "../../project-task-agent.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
/** §2.2.6: a candidate nobody handled for this long expires. */
export const PROFILE_CANDIDATE_EXPIRE_DAYS = 30;
/** Due projects handled per round; the rest wait for the next one. */
const DUE_PER_ROUND = 50;
/** Candidates expired or promoted per round. */
const MAINTENANCE_PER_ROUND = 200;
/** A project whose GitLab check failed is tried again this much later, not a day later. */
const RETRY_AFTER_ERROR_MS = 60 * 60 * 1000;

export const PROFILE_HARVEST_PAYLOAD_KEY = "profileHarvest";

/** What a harvest task's payload says about how it was started. */
export interface ProfileHarvestTaskPayload {
  manual: boolean;
  /** A manual run past the month's cap, confirmed by the caller (§2.2.9). */
  overCap?: boolean;
  /** §2.2.12: a history backfill batch (1-based), not a daily harvest. */
  backfill?: { batch: number };
}

export function profileHarvestTaskPayload(payload: unknown): ProfileHarvestTaskPayload | undefined {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return undefined;
  const value = (payload as Record<string, unknown>)[PROFILE_HARVEST_PAYLOAD_KEY];
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { manual, overCap, backfill } = value as { manual?: unknown; overCap?: unknown; backfill?: unknown };
  const batch = typeof backfill === "object" && backfill !== null ? (backfill as { batch?: unknown }).batch : undefined;
  return {
    manual: manual === true,
    ...(overCap === true ? { overCap: true } : {}),
    ...(typeof batch === "number" && Number.isInteger(batch) && batch > 0 ? { backfill: { batch } } : {}),
  };
}

/**
 * A project's PENDING or RUNNING harvest, if any. Harvests of one project run
 * one at a time: two runs over the same cursor would read the same window,
 * and the slower one would finish on an older cursor.
 */
export async function activeProfileHarvestTask(
  store: Pick<TaskQueueStore, "listProjectTasksByTrigger">,
  projectId: number,
): Promise<Task | undefined> {
  const tasks = await store.listProjectTasksByTrigger(projectId, "PROFILE_HARVEST", 20);
  return tasks.find((task) => task.status === "PENDING" || task.status === "RUNNING");
}

export interface EnqueueProfileHarvestDeps {
  store: Pick<TaskQueueStore, "listProjectTasksByTrigger"> & Pick<PreferenceSettingsStore, "listRunPreferences">;
  gitlab: Pick<ProfileHarvestGitLab, "getProject">;
  /** Creates and queues through the module task port (consolidation-plan-2026-11 phase 2 2.0 E2b-1). */
  tasks: Pick<TaskEnqueuePort, "create" | "enqueue">;
  config: Pick<AppConfig, "defaultAgent">;
}

/**
 * Creates (or finds, by dedupe key) the project's harvest task and queues it.
 * Automatic runs dedupe per project and day; a manual run per hour, so it is
 * not swallowed by the day's automatic one.
 */
export async function enqueueProfileHarvest(
  deps: EnqueueProfileHarvestDeps,
  input: {
    state: Pick<ProfileHarvestStateRecord, "projectId" | "modelOverride">;
    now: Date;
    manual?: { actor?: Task["triggerActor"]; overCap?: boolean };
    /** §2.2.12: a backfill batch; `attempt` = failures so far, so a retry is a new task. */
    backfill?: { batch: number; attempt: number; actor?: Task["triggerActor"] };
  },
): Promise<{ task: Task; created: boolean } | { refused: string }> {
  const { state, now, manual, backfill } = input;
  const project = await deps.gitlab.getProject(state.projectId);
  const override = state.modelOverride;
  // The settings' own override, else the project → group → system run preference (§2.2.9).
  const { agent } = await resolveProjectTaskAgent(
    { store: deps.store, config: deps.config },
    { project: { id: state.projectId, pathWithNamespace: project.path_with_namespace }, override: override?.agent },
  );
  const date = profileHarvestDateKey(now);
  if (!manual && !backfill) {
    // The task store's dedupe only spans live tasks; the day's automatic run
    // stays one run even once it finished (§2.2.2: once a day).
    const dedupeKey = `${state.projectId}:profile-harvest:${date}`;
    const existing = (await deps.store.listProjectTasksByTrigger(state.projectId, "PROFILE_HARVEST", 20))
      .find((task) => task.dedupeKey === dedupeKey);
    if (existing) return { task: existing, created: false };
  }
  const actor = manual?.actor ?? backfill?.actor;
  const result = await deps.tasks.create({
    trigger: "PROFILE_HARVEST",
    project: {
      id: state.projectId,
      pathWithNamespace: project.path_with_namespace,
      ...(project.web_url ? { webUrl: project.web_url } : {}),
      ...(project.default_branch ? { defaultBranch: project.default_branch } : {}),
    },
    agent,
    payload: {
      [PROFILE_HARVEST_PAYLOAD_KEY]: {
        manual: Boolean(manual),
        ...(manual?.overCap ? { overCap: true } : {}),
        ...(backfill ? { backfill: { batch: backfill.batch } } : {}),
      },
      ...(override?.model ? { providerRequest: { model: override.model } } : {}),
    },
    ...(actor ? { triggerActor: actor } : {}),
    dedupeKey: backfill
      ? `backfill:${backfill.batch}:${backfill.attempt}`
      : manual ? `${date}:manual:${now.toISOString().slice(0, 13)}` : date,
  });
  // Phase 2 2.0 E2b-2: the routed runner environment does not support it; no task, the caller says why.
  if ("refused" in result) return { refused: result.refused };
  if (!result.created) return { task: result.existing, created: false };
  await deps.tasks.enqueue(result.task.id);
  return { task: result.task, created: true };
}

export interface ProfileHarvestSchedulerDeps extends EnqueueProfileHarvestDeps {
  store: Pick<
    TaskQueueStore,
    | "listProjectTasksByTrigger"
  > & Pick<
    ProjectProfileStore,
    | "listDueProfileHarvests"
    | "updateProfileHarvestState"
    | "rollProfileHarvestMonth"
    | "listProfileCandidatesForMaintenance"
    | "getProfileSettings"
    | "updateProfileRule"
    | "getProfileBackfill"
  > & Pick<
    PreferenceSettingsStore,
    | "listRunPreferences"
  > & Pick<
    AuditStore,
    | "createAuditEvent"
  >;
  gitlab: Pick<ProfileHarvestGitLab, "getProject" | "listEndedMergeRequests">;
  now?: () => Date;
  log?: (message: string) => void;
}

export interface ProfileHarvestRoundResult {
  enqueued: number[];
  /** Due, but no MR ended after the cursor: only `nextRunAt` moved. */
  idle: number[];
  /** A harvest of the project is still pending or running: left for a later round. */
  busy: number[];
  /**
   * The routed runner environment does not support a harvest (consolidation-plan-2026-11 phase 2 2.0 E3): no task, and
   * not a failure either — nextRunAt moves on to the next day's slot, which looks again (the table or the list may have changed).
   */
  skipped: number[];
  failed: number[];
  expired: number;
  promoted: number;
}

export async function runProfileHarvestRound(deps: ProfileHarvestSchedulerDeps): Promise<ProfileHarvestRoundResult> {
  const now = deps.now?.() ?? new Date();
  const result: ProfileHarvestRoundResult = { enqueued: [], idle: [], busy: [], skipped: [], failed: [], expired: 0, promoted: 0 };
  await deps.store.rollProfileHarvestMonth(profileHarvestMonthKey(now));
  const maintenance = await maintainProfileCandidates(deps, now);
  result.expired = maintenance.expired;
  result.promoted = maintenance.promoted;
  // §2.2.12: a history backfill is never started or resumed from here — only by a Maintainer.
  for (const state of await deps.store.listDueProfileHarvests(now.toISOString(), DUE_PER_ROUND)) {
    const nextRunAt = nextProfileHarvestRunAt(state.projectId, now);
    try {
      if (await activeProfileHarvestTask(deps.store, state.projectId)) {
        // nextRunAt stays due: the next round looks again once that run is over.
        result.busy.push(state.projectId);
        continue;
      }
      const floor = profileHarvestFloor(state, await deps.store.getProfileBackfill(state.projectId), now);
      const ended = await listEndedMergeRequestsAfter(deps.gitlab, state.projectId, { at: state.cursorAt, iid: state.cursorIid }, now, { maxPages: 1, ...(floor ? { floor } : {}) });
      // A truncated first page proves nothing either way: let the task read the rest.
      if (ended.items.length === 0 && !ended.truncated) {
        // §9 acceptance 1: nothing new, no task and no tokens.
        await deps.store.updateProfileHarvestState(state.projectId, { nextRunAt });
        result.idle.push(state.projectId);
        continue;
      }
      const queued = await enqueueProfileHarvest(deps, { state, now });
      await deps.store.updateProfileHarvestState(state.projectId, { nextRunAt });
      // Phase 2 2.0 E3: not supported where it would run — skipped by the table, not retried an hour later as a failure.
      if ("refused" in queued) {
        result.skipped.push(state.projectId);
        deps.log?.(`Profile harvest for project ${state.projectId} skipped: ${queued.refused}`);
        continue;
      }
      result.enqueued.push(state.projectId);
    } catch (error) {
      result.failed.push(state.projectId);
      deps.log?.(`Profile harvest check for project ${state.projectId} failed: ${error instanceof Error ? error.message : String(error)}`);
      await deps.store.updateProfileHarvestState(state.projectId, {
        nextRunAt: new Date(now.getTime() + RETRY_AFTER_ERROR_MS).toISOString(),
      }).catch(() => undefined);
    }
  }
  return result;
}

/**
 * §2.2.6 / §2.2.9, independent of the harvest switch: candidates untouched
 * for 30 days expire; a `threshold` candidate whose review window ran out is
 * re-checked and, still qualifying, becomes active (audited as the system).
 */
export async function maintainProfileCandidates(
  deps: Pick<ProfileHarvestSchedulerDeps, "store" | "log">,
  now: Date,
): Promise<{ expired: number; promoted: number }> {
  const { store } = deps;
  const candidates = await store.listProfileCandidatesForMaintenance({
    staleBefore: new Date(now.getTime() - PROFILE_CANDIDATE_EXPIRE_DAYS * DAY_MS).toISOString(),
    dueBy: now.toISOString(),
    limit: MAINTENANCE_PER_ROUND,
  });
  let expired = 0;
  let promoted = 0;
  const settingsByScope = new Map<string, Awaited<ReturnType<ProjectProfileStore["getProfileSettings"]>>>();
  for (const rule of candidates) {
    const scope = { scopeKind: rule.scopeKind, scopeRef: rule.scopeRef };
    const projectId = rule.scopeKind === "project" ? Number(rule.scopeRef) : NaN;
    try {
      if (rule.promotionDueAt && new Date(rule.promotionDueAt).getTime() <= now.getTime() && Number.isInteger(projectId)) {
        const key = `${rule.scopeKind}:${rule.scopeRef}`;
        let settings = settingsByScope.get(key);
        if (!settings) {
          settings = await store.getProfileSettings(scope);
          settingsByScope.set(key, settings);
        }
        const outcome = await promoteCandidate(store, projectProfileScope(projectId), projectId, rule, settings, now, undefined);
        if (outcome === "activated") {
          promoted += 1;
          continue;
        }
      }
      if (new Date(rule.updatedAt).getTime() < now.getTime() - PROFILE_CANDIDATE_EXPIRE_DAYS * DAY_MS) {
        const result = await store.updateProfileRule(
          scope,
          rule.seq,
          { status: "expired", statusNote: `${PROFILE_CANDIDATE_EXPIRE_DAYS} 天无人处理，已过期`, promotionDueAt: null },
          { statuses: ["candidate"], version: rule.version },
        );
        if (!result.ok) continue;
        expired += 1;
        if (Number.isInteger(projectId)) {
          await store.createAuditEvent({
            action: "profile_rule_update",
            source: "system",
            result: `P-${rule.seq} expired`,
            projectId,
            detail: `候选 ${PROFILE_CANDIDATE_EXPIRE_DAYS} 天无人处理，已过期`,
          }).catch(() => undefined);
        }
      }
    } catch (error) {
      deps.log?.(`Profile candidate P-${rule.seq} (${rule.scopeKind}:${rule.scopeRef}) maintenance failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { expired, promoted };
}

export interface StartProfileHarvestSchedulerInput extends Omit<ProfileHarvestSchedulerDeps, "config"> {
  config: Pick<AppConfig, "defaultAgent" | "profileHarvest">;
  onError?: (error: unknown) => void;
  runImmediately?: boolean;
}

/** Returns the stop function; a deployment that turned the scheduler off gets a no-op. */
export function startProfileHarvestScheduler(input: StartProfileHarvestSchedulerInput): () => void {
  const settings = input.config.profileHarvest ?? DEFAULT_PROFILE_HARVEST_SCHEDULER_CONFIG;
  if (!settings.schedulerEnabled) return () => undefined;
  let running = false;
  const round = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      await runProfileHarvestRound(input);
    } catch (error: unknown) {
      input.onError?.(error);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => {
    void round();
  }, settings.intervalMs);
  timer.unref?.();
  if (input.runImmediately) void round();
  return () => clearInterval(timer);
}
