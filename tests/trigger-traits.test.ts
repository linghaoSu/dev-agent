import { describe, expect, it } from "vitest";

import { buildPromptWithComposition } from "../apps/server/src/prompts.ts";
import { TRIGGER_TRAITS, triggerTraits, type TriggerTraits } from "../apps/server/src/trigger-traits.ts";
import type { SkillSnapshot, Task, TriggerType } from "../packages/shared/src/index.ts";
import { SKILL_ROLES, skillRoleForTrigger } from "../apps/server/src/skill-roles.ts";
import { taskWritesToRepo } from "../apps/server/src/worker-support/issue-plan.ts";
import {
  allowsReviewedHeadRerun,
  isMergeRequestReviewContextTask,
  mergeRequestContextSelector,
} from "../apps/server/src/worker-support/misc.ts";
import { isNoPlanTask } from "../apps/server/src/store.ts";
import { MODULE_PROMPT_OPTIONS } from "./helpers/module-prompts.ts";
import { MODULE_TRIGGERS } from "../apps/server/src/task-handlers.ts";

const TRIGGERS = Object.keys(TRIGGER_TRAITS) as TriggerType[];

/**
 * Frozen expectations transcribed from the predicates that existed before the
 * table was introduced. These are the contract: changing a value here is a
 * deliberate behavior change, not a refactor.
 */
const EXPECTED: Record<TriggerType, TriggerTraits> = {
  MR_ASSIGNED_REVIEW: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: "review" },
  MR_UPDATED_REVIEW: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: "review" },
  SLASH_REVIEW: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: "review" },
  ISSUE_ASSIGNED_PLAN: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: null },
  ISSUE_PLAN_REVISED: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: null },
  MR_FIX_PLAN: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: "fix" },
  MR_FIX_PLAN_REVISED: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: "fix" },
  MR_FIX_PLAN_APPROVED_IMPLEMENTATION: { writesToRepo: true, pushesFromContainer: false, noPlanCapable: false, mrContext: "fix" },
  MR_REVIEW_FOLLOWUP: { writesToRepo: true, pushesFromContainer: true, noPlanCapable: false, mrContext: null },
  MR_AUTO_FIX: { writesToRepo: true, pushesFromContainer: true, noPlanCapable: false, mrContext: "fix" },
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
  MR_REVIEW_VIEW: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: null, module: true },
  MR_REVIEW_VIEW_COMPARE: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: null, module: true },
  MR_REVIEW_VIEW_HOVER: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: null, module: true },
  PROFILE_HARVEST: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: null, module: true },
  PROFILE_DEPENDENCY_SCAN: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: null, module: true },
  PROFILE_CHANGE_NOTICE: { writesToRepo: false, pushesFromContainer: false, noPlanCapable: false, mrContext: null, module: true },
};

const COMMAND_SHAPES = [
  undefined,
  { kind: "fix", instruction: "x" },
  { kind: "fix", instruction: "x", noPlan: true },
  { kind: "fix", instruction: "x", noPlan: false },
  { kind: "batch", items: ["a"] },
  { kind: "batch", items: ["a"], noPlan: true },
  { kind: "batch", items: ["a"], noPlan: false },
  { kind: "plan", feedback: "f" },
  { kind: "review" },
  { kind: "ask", message: "m" },
] as Array<Task["command"] | undefined>;

describe("TRIGGER_TRAITS", () => {
  it("covers every trigger with the frozen classification", () => {
    expect(TRIGGER_TRAITS).toEqual(EXPECTED);
    // Derive the count instead of hardcoding it, so adding a TriggerType shows
    // up as a missing EXPECTED row rather than a stale magic number.
    expect(TRIGGERS).toHaveLength(Object.keys(EXPECTED).length);
  });

  it("keeps in-container push a subset of repository writes", () => {
    for (const trigger of TRIGGERS) {
      const traits = triggerTraits(trigger);
      if (traits.pushesFromContainer) {
        expect(traits.writesToRepo).toBe(true);
      }
    }
    // Issue implementation and commit reorganization use the server publisher.
    expect(TRIGGERS.filter((trigger) => triggerTraits(trigger).writesToRepo && !triggerTraits(trigger).pushesFromContainer))
      .toEqual(["MR_FIX_PLAN_APPROVED_IMPLEMENTATION", "ISSUE_PLAN_APPROVED_IMPLEMENTATION", "ISSUE_PLANNED_IMPLEMENTATION", "CI_COMMITS"]);
  });

  it("backs taskWritesToRepo and the MR review predicate", () => {
    for (const trigger of TRIGGERS) {
      expect(taskWritesToRepo({ trigger })).toBe(EXPECTED[trigger].writesToRepo);
      expect(isMergeRequestReviewContextTask({ trigger })).toBe(EXPECTED[trigger].mrContext === "review");
    }
  });

  it("backs isNoPlanTask and mergeRequestContextSelector across command shapes", () => {
    for (const trigger of TRIGGERS) {
      for (const command of COMMAND_SHAPES) {
        const task = { trigger, command } as Pick<Task, "trigger" | "command">;

        // Bidirectional: a task is no-plan exactly when the trigger is capable
        // AND the command opts in. Neither direction may drift alone.
        const optsIn = (command?.kind === "fix" || command?.kind === "batch") &&
          (command as { noPlan?: boolean }).noPlan === true;
        expect(isNoPlanTask(task)).toBe(EXPECTED[trigger].noPlanCapable && optsIn);

        const expectedSelector = EXPECTED[trigger].mrContext === "review"
          ? "mr-review"
          : EXPECTED[trigger].mrContext === null
            ? undefined
            // SLASH_FIX only carries MR fix context once its /fix command parsed.
            : trigger === "SLASH_FIX" && command?.kind !== "fix"
              ? undefined
              : "mr-auto-fix";
        expect(mergeRequestContextSelector(task)).toBe(expectedSelector);
      }
    }
  });

  /**
   * Guards the #47 S3 trap: `mrContext` describes which MR context snapshot a
   * trigger consumes, NOT whether the agent pushes. MR_REVIEW_FOLLOWUP and
   * SLASH_BATCH push the MR branch but fetch no snapshot, so their mrContext is
   * null. If someone "fixes" the table by marking them "fix" (e.g. to derive
   * push-ness from it), those triggers would silently start pulling MR
   * discussions once the selector is table-driven. This locks both directions.
   */
  it("keeps mrContext consistent with the real context selector", () => {
    for (const trigger of TRIGGERS) {
      const traits = triggerTraits(trigger);
      // Command-independent probe: a parsed /fix command where applicable.
      const command = trigger === "SLASH_FIX"
        ? ({ kind: "fix", instruction: "x" } as Task["command"])
        : undefined;
      const selector = mergeRequestContextSelector({ trigger, command } as Pick<Task, "trigger" | "command">);

      if (traits.mrContext === null) {
        expect(selector, `${trigger}: mrContext is null so no MR snapshot may be fetched`).toBeUndefined();
      } else {
        expect(selector, `${trigger}: mrContext is ${traits.mrContext} so a snapshot must be fetched`).toBeDefined();
      }
    }
    // Pin the two triggers that push without fetching MR context.
    for (const trigger of ["MR_REVIEW_FOLLOWUP", "SLASH_BATCH"] as TriggerType[]) {
      expect(triggerTraits(trigger).pushesFromContainer).toBe(true);
      expect(triggerTraits(trigger).mrContext).toBeNull();
    }
  });

  it("marks exactly the capability modules' triggers as module triggers, and MODULE_TRIGGERS is derived from the mark (phase-1 exit X1)", () => {
    const marked = TRIGGERS.filter((trigger) => triggerTraits(trigger).module === true);
    expect(marked).toEqual([
      "MR_REVIEW_VIEW",
      "MR_REVIEW_VIEW_COMPARE",
      "MR_REVIEW_VIEW_HOVER",
      "PROFILE_HARVEST",
      "PROFILE_DEPENDENCY_SCAN",
      "PROFILE_CHANGE_NOTICE",
    ]);
    expect([...MODULE_TRIGGERS]).toEqual(marked);
  });

  it("marks exactly the slash write commands as no-plan capable", () => {
    expect(TRIGGERS.filter((trigger) => triggerTraits(trigger).noPlanCapable)).toEqual(["SLASH_FIX", "SLASH_BATCH"]);
  });

  /**
   * The role-slot registry decides which triggers can route to a skill
   * (prompt-skill-separation stage 4). Checked against the RENDERED prompt:
   * a slot-tagged snapshot must produce a `routed-skill` block exactly for the
   * triggers the registry lists, and nowhere else.
   */
  describe("role slot routing matches the rendered prompt", () => {
    const routesToSkill = (trigger: TriggerType): boolean => {
      const role = skillRoleForTrigger(trigger)?.id ?? "review";
      const task = {
        id: "t1", trigger, status: "PENDING",
        project: { id: 7, pathWithNamespace: "grp/proj" },
        mergeRequest: { iid: 12, title: "T", sourceBranch: "feat/x", targetBranch: "main", webUrl: "https://g/mr/12" },
        agent: "claude", dedupeKey: "d", createdAt: "2024-01-01T00:00:00.000Z",
        ...(trigger === "SLASH_FIX" ? { command: { kind: "fix", instruction: "x" } } : {}),
        ...(trigger === "SLASH_BATCH" ? { command: { kind: "batch", items: ["x"] } } : {}),
      } as unknown as Task;
      const skill: SkillSnapshot = {
        id: "s1", taskId: "t1", name: "pkg:slot-skill", source: "package", role,
        contentHash: "h", content: "---\nname: slot-skill\n---\n", createdAt: "2024-01-01T00:00:00.000Z",
      };
      const { composition } = buildPromptWithComposition(task, [skill], undefined, undefined, undefined, [], MODULE_PROMPT_OPTIONS);
      return composition.blocks.some((block) => block.id === "routed-skill");
    };

    it("routes exactly the registered slot triggers", () => {
      const registered = SKILL_ROLES.flatMap((role) => role.triggers).sort();
      expect(TRIGGERS.filter(routesToSkill).sort()).toEqual(registered);
      expect(registered).toEqual([
        "ISSUE_ASSIGNED_PLAN",
        "ISSUE_PLANNED_IMPLEMENTATION",
        "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
        "ISSUE_PLAN_REVISED",
        "MR_ASSIGNED_REVIEW",
        "MR_AUTO_FIX",
        "MR_FIX_PLAN",
        "MR_FIX_PLAN_APPROVED_IMPLEMENTATION",
        "MR_FIX_PLAN_REVISED",
        "MR_REVIEW_FOLLOWUP",
        "MR_UPDATED_REVIEW",
        "SLASH_BATCH",
        "SLASH_FIX",
        "SLASH_REVIEW",
      ]);
    });
  });
});

describe("allowsReviewedHeadRerun", () => {
  const task = (patch: Partial<Task>) => ({ trigger: "MR_ASSIGNED_REVIEW", ...patch }) as Task;

  it("lets a console rerun of a slash review run on an already reviewed head", () => {
    const slashReview = task({ trigger: "SLASH_REVIEW", command: { kind: "review", scope: "diff" } });
    expect(allowsReviewedHeadRerun({ ...slashReview, rerunReason: "manual_task_rerun" })).toBe(true);
    expect(allowsReviewedHeadRerun(slashReview)).toBe(false);
  });

  it("lets an automatic review re-requested from GitLab's Reviewer panel run on an already reviewed head", () => {
    expect(allowsReviewedHeadRerun(task({ rerunReason: "review_re_requested" }))).toBe(true);
    expect(allowsReviewedHeadRerun(task({ trigger: "MR_UPDATED_REVIEW", rerunReason: "review_re_requested" }))).toBe(true);
  });

  it("still stops other automatic reviews on an already reviewed head", () => {
    expect(allowsReviewedHeadRerun(task({ rerunReason: "assigned_to_bot" }))).toBe(false);
    expect(allowsReviewedHeadRerun(task({ trigger: "MR_UPDATED_REVIEW", rerunReason: "head_sha_changed" }))).toBe(false);
  });
});
