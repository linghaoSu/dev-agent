import type { TriggerType } from "@ci-agent/shared";

/**
 * Role slots (prompt-skill-separation-plan §2.3c, D1).
 *
 * A slot is a kind of task a skill may take over. The prompt has two layers per
 * slot:
 *
 * - **contract** — output format, push permission, result prefixes. Owned by
 *   the shell and never replaced by a skill, a binding, or configuration.
 * - **methodology** — how to reach the result. The shell injects a generic,
 *   stack-neutral version; a skill bound to the slot replaces it (D5).
 *
 * Skills know nothing about ci-agent: binding is the maintainer's decision,
 * and the prompt wraps the skill with the slot's environment and contract
 * before and after it.
 *
 * Slots are data: adding one is a new entry here plus its generic methodology
 * block, not a change to prompt assembly. What a slot's contract is comes
 * from its prompts, not from this table: `slotLayouts()` in prompt-preview.ts
 * derives it by building them.
 */
export interface SkillRoleDefinition {
  readonly id: string;
  /** Console name of the slot. */
  readonly label: string;
  /** Console description: which tasks use the slot and what stays the CI Agent's. */
  readonly description: string;
  readonly triggers: readonly TriggerType[];
  /**
   * The trigger the console previews the slot with by default: the one whose
   * prompt shows the most of the slot (slot-prompt-preview-plan Q8).
   */
  readonly previewTrigger: TriggerType;
  /** Block ids injected only when no skill is bound to the slot. */
  readonly genericMethodologyBlockIds: readonly string[];
}

export const SKILL_ROLES: readonly SkillRoleDefinition[] = [
  {
    id: "review",
    label: "评审",
    description: "MR 评审（自动评审与 /review）。绑定的技能替换内置评审方法，输出仍按 CI Agent 的评审 JSON。",
    triggers: ["MR_ASSIGNED_REVIEW", "MR_UPDATED_REVIEW", "SLASH_REVIEW"],
    previewTrigger: "MR_ASSIGNED_REVIEW",
    genericMethodologyBlockIds: ["review-methodology"],
  },
  {
    id: "fix",
    label: "修复",
    description: "评审跟进、自动修复、已批准的 MR 修复计划、/fix --no-plan 与 /batch。绑定的技能替换内置修复方法，结果仍按 CI Agent 的结果前缀上报。",
    triggers: ["MR_REVIEW_FOLLOWUP", "MR_AUTO_FIX", "MR_FIX_PLAN_APPROVED_IMPLEMENTATION", "SLASH_FIX", "SLASH_BATCH"],
    previewTrigger: "MR_AUTO_FIX",
    genericMethodologyBlockIds: ["fix-methodology"],
  },
  {
    // Issue planning and MR fix planning are different jobs (a new feature's
    // steps vs. triaging review feedback into fix tasks), so a project may bind
    // a different skill to each.
    id: "issue-plan",
    label: "Issue 计划",
    description: "指派 issue 后生成实现计划，以及按反馈修订计划。批准后的实施走「Issue 实施」槽位。",
    triggers: ["ISSUE_ASSIGNED_PLAN", "ISSUE_PLAN_REVISED"],
    previewTrigger: "ISSUE_ASSIGNED_PLAN",
    genericMethodologyBlockIds: ["plan-methodology"],
  },
  {
    id: "mr-plan",
    label: "MR 修复计划",
    description: "/fix 等触发的 MR 修复计划，以及按反馈修订。批准后的实施走「修复」槽位。",
    triggers: ["MR_FIX_PLAN", "MR_FIX_PLAN_REVISED"],
    previewTrigger: "MR_FIX_PLAN",
    genericMethodologyBlockIds: ["plan-methodology"],
  },
  {
    // Implementing an issue on a fresh branch: the CI Agent creates the branch,
    // commits, pushes and opens the Draft MR, so unlike `fix` the agent never
    // commits. It shares the generic fix methodology.
    id: "issue-implement",
    label: "Issue 实施",
    description: "Issue 计划批准后的实施，以及打 copilot/planned 标签直接实施。CI Agent 负责建分支、提交、推送并开 Draft MR。",
    triggers: ["ISSUE_PLAN_APPROVED_IMPLEMENTATION", "ISSUE_PLANNED_IMPLEMENTATION"],
    previewTrigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
    genericMethodologyBlockIds: ["fix-methodology"],
  },
];

/** Console names of the slot triggers, as the block list and the preview name them. */
export const SLOT_TRIGGER_LABELS: Readonly<Partial<Record<TriggerType, string>>> = {
  MR_ASSIGNED_REVIEW: "指派评审",
  MR_UPDATED_REVIEW: "源分支更新后重评",
  SLASH_REVIEW: "/review",
  MR_REVIEW_FOLLOWUP: "评审建议跟进",
  MR_AUTO_FIX: "自动修复",
  MR_FIX_PLAN_APPROVED_IMPLEMENTATION: "实施已批准的 MR 修复计划",
  SLASH_FIX: "/fix --no-plan",
  SLASH_BATCH: "/batch",
  ISSUE_ASSIGNED_PLAN: "指派 issue 生成计划",
  ISSUE_PLAN_REVISED: "按反馈修订 issue 计划",
  MR_FIX_PLAN: "/fix 生成 MR 修复计划",
  MR_FIX_PLAN_REVISED: "按反馈修订 MR 修复计划",
  ISSUE_PLAN_APPROVED_IMPLEMENTATION: "实施已批准的 issue 计划",
  ISSUE_PLANNED_IMPLEMENTATION: "copilot/planned 直接实施",
};

export function skillRoleById(id: string): SkillRoleDefinition | undefined {
  return SKILL_ROLES.find((role) => role.id === id);
}

export function skillRoleForTrigger(trigger: TriggerType): SkillRoleDefinition | undefined {
  return SKILL_ROLES.find((role) => role.triggers.includes(trigger));
}
