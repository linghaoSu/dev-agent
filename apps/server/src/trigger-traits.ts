import type { TriggerType } from "@ci-agent/shared";

/**
 * Which merge-request context a trigger operates on.
 *
 * `"rebase"` is currently fetched with the same snapshot selector as `"fix"`
 * (`mr-auto-fix`); it is a distinct table value so the rebase path can diverge
 * later without another scattered `trigger === "CI_REBASE"` check.
 */
export type TriggerMergeRequestContext = "review" | "fix" | "rebase" | null;

/**
 * Review triggers (assigned, updated, slash): their completion produces a review view, and the
 * incremental re-review and the profile read their findings. Moved here from review-view-task.ts (now modules/review-view/task.ts)
 * (REVIEW_VIEW_SOURCE_TRIGGERS, consolidation-plan-2026-11 §2.3, 1.2 M5a); same members.
 */
export const REVIEW_TRIGGERS: ReadonlySet<TriggerType> = new Set<TriggerType>([
  "MR_ASSIGNED_REVIEW",
  "MR_UPDATED_REVIEW",
  "SLASH_REVIEW",
]);

/**
 * Payload key on a REVIEW task naming the review view its status note links to. The review view module writes it
 * (modules/review-view/task.ts); the worker drops it when a bot push re-queues the review for a new head, so the old
 * view's link does not ride along. Moved here from modules/review-view/task.ts (consolidation-plan-2026-11 1.2 M8d-4),
 * as REVIEW_TRIGGERS was in M5a; same value.
 */
export const REVIEW_TASK_VIEW_ID_KEY = "reviewViewId";

export interface TriggerTraits {
  /**
   * The task may end up changing the repository, either because the agent
   * pushes from inside the container or because the server commits and pushes
   * on the agent's behalf after the run. Drives actor/credential selection.
   */
  writesToRepo: boolean;
  /**
   * The agent itself commits and pushes the MR source branch from inside the
   * runner container. Strictly narrower than `writesToRepo`: the issue
   * implementation triggers write to the repo, but the *server* performs the
   * commit/push, so their prompts must not claim in-container push permission.
   */
  pushesFromContainer: boolean;
  /**
   * The trigger can carry a `--no-plan` slash command, i.e. it can skip the
   * plan/approval round trip. This is trigger capability only; whether a given
   * task actually is a no-plan task still depends on its command payload.
   */
  noPlanCapable: boolean;
  /** Which MR context snapshot the trigger consumes, if any. */
  mrContext: TriggerMergeRequestContext;
  /**
   * The trigger belongs to a capability module: a module's task handler must claim it, and its prompt comes from that
   * handler (task-handlers.ts MODULE_TRIGGERS is derived from this mark). Absent on the kernel's triggers
   * (consolidation-plan-2026-11 phase-1 exit, X1: a new module task type no longer edits a second list).
   */
  module?: true;
}

/**
 * Single source of truth for per-trigger behavior classification.
 *
 * Before this table, trigger classification was maintained independently in at
 * least four places (`isFixWritingTask` in prompts.ts, `taskWritesToRepo` and
 * the legacy-skill-pack routing check in worker-support, and the trigger half of `isNoPlanTask` in
 * the store), so every new trigger had four places to miss.
 *
 * `satisfies Record<TriggerType, TriggerTraits>` makes the table exhaustive:
 * adding a `TriggerType` without adding a row here is a compile error.
 *
 * Values were transcribed from those predicates with no behavior change and are
 * pinned by tests/trigger-traits.test.ts. Widening any column is a deliberate
 * behavior change, not a refactor.
 */
export const TRIGGER_TRAITS = {
  MR_ASSIGNED_REVIEW: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: "review" },
  MR_UPDATED_REVIEW: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: "review" },
  SLASH_REVIEW: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: "review" },

  ISSUE_ASSIGNED_PLAN: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: null },
  ISSUE_PLAN_REVISED: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: null },

  MR_FIX_PLAN: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: "fix" },
  MR_FIX_PLAN_REVISED: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: "fix" },
  MR_FIX_PLAN_APPROVED_IMPLEMENTATION: { writesToRepo: true, pushesFromContainer: false, noPlanCapable: false, mrContext: "fix" },

  // MR_REVIEW_FOLLOWUP and SLASH_BATCH push the MR branch but historically
  // fetch no MR context snapshot; mrContext stays null to preserve that.
  MR_REVIEW_FOLLOWUP: { writesToRepo: true, pushesFromContainer: true, noPlanCapable: false, mrContext: null },
  MR_AUTO_FIX: { writesToRepo: true, pushesFromContainer: true, noPlanCapable: false, mrContext: "fix" },

  // The server, not the agent, creates the branch/commit/push for these.
  ISSUE_PLAN_APPROVED_IMPLEMENTATION: { writesToRepo: true, pushesFromContainer: false, noPlanCapable: false, mrContext: null },
  ISSUE_PLANNED_IMPLEMENTATION: { writesToRepo: true, pushesFromContainer: false, noPlanCapable: false, mrContext: null },

  CI_REBASE: { writesToRepo: true, pushesFromContainer: true, noPlanCapable: false, mrContext: "rebase" },
  CI_COMMITS: { writesToRepo: true, pushesFromContainer: false, noPlanCapable: false, mrContext: "rebase" },

  SLASH_FIX: { writesToRepo: true, pushesFromContainer: true, noPlanCapable: true, mrContext: "fix" },
  SLASH_BATCH: { writesToRepo: true, pushesFromContainer: true, noPlanCapable: true, mrContext: null },

  SESSION_OPEN: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: null },
  SESSION_CLOSE: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: null },
  SESSION_ASK: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: null },
  SKILL_COMMAND: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: null },

  // Read-only follow-up of a review. It gathers its own context (diff
  // manifest, linked issues) instead of an MR context snapshot.
  MR_REVIEW_VIEW: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: null, module: true },
  // §15.3.4: explains the difference between two stored views; reads only.
  MR_REVIEW_VIEW_COMPARE: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: null, module: true },
  // §18.8.5: runner containers for installs and type extraction only, no agent.
  MR_REVIEW_VIEW_HOVER: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: null, module: true },
  // project-profile-design §2.2.9: reads harvest-input.json from a scratch directory, writes nothing.
  PROFILE_HARVEST: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: null, module: true },
  // project-profile-design §2.5.2–§2.5.4: server-side manifest scans and code-index containers, no agent.
  PROFILE_DEPENDENCY_SCAN: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: null, module: true },
  // §2.5.8: drafts a change notice from a merged MR's export changes; writes nothing to the repository.
  PROFILE_CHANGE_NOTICE: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: null, module: true },
} satisfies Record<TriggerType, TriggerTraits>;

export function triggerTraits(trigger: TriggerType): TriggerTraits {
  return TRIGGER_TRAITS[trigger];
}
