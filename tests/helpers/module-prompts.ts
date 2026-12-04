import { changeNoticeTaskHandler } from "../../apps/server/src/modules/project-profile/change-notice-task.ts";
import { profileHarvestTaskHandler } from "../../apps/server/src/modules/project-profile/harvest-agent-task.ts";
import { reviewViewCompareTaskHandler } from "../../apps/server/src/modules/review-view/compare-agent-task.ts";
import { reviewViewTaskHandler } from "../../apps/server/src/modules/review-view/view-agent-task.ts";
import type { PromptOptions } from "../../apps/server/src/prompts.ts";

/**
 * The capability modules' prompts as the worker hands them to buildPrompt (consolidation-plan-2026-11「1.3 的 MR 拆分」H7a).
 * Building a prompt only reads the handlers' prompt fields, so their run-time dependencies are left out.
 */
const handlers = [
  changeNoticeTaskHandler({} as never),
  profileHarvestTaskHandler({} as never),
  reviewViewCompareTaskHandler({} as never),
  reviewViewTaskHandler({} as never),
  // The lane tasks (no agent) the worker never builds a prompt for; prompt tests that cover every trigger get the generic one.
  { kind: "lane" as const, triggers: ["MR_REVIEW_VIEW_HOVER", "PROFILE_DEPENDENCY_SCAN"] as const },
];

export const testModulePrompts: NonNullable<PromptOptions["modulePrompts"]> = (trigger) =>
  handlers.find((handler) => (handler.triggers as readonly string[]).includes(trigger));

/** Prompt options for tests that build prompts for every trigger. */
export const MODULE_PROMPT_OPTIONS: PromptOptions = { modulePrompts: testModulePrompts };
