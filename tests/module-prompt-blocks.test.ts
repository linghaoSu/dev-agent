import { describe, expect, it } from "vitest";

import { withReviewViewLayout, withReviewViewRound, type ReviewViewRoundMarker } from "../apps/server/src/modules/review-view/task.ts";
import { buildPromptWithComposition, type PromptOptions } from "../apps/server/src/prompts.ts";
import type { Task, TriggerType } from "../packages/shared/src/index.ts";
import { MODULE_PROMPT_OPTIONS } from "./helpers/module-prompts.ts";
import { CHANGE_NOTICE_STATEMENT, changeNoticeInstructions } from "../apps/server/src/modules/project-profile/change-notice.ts";
import { PROFILE_HARVEST_STATEMENT, profileHarvestInstructions } from "../apps/server/src/modules/project-profile/harvest-prompt.ts";

// consolidation-plan-2026-11「1.3 的 MR 拆分」H7a / H7b 的验收条件：模块触发类型的提示词段搬进模块之前先钉住
// 各块的 [ordinal, blockId] 序列（prompt-preview 按 ordinal 重建、提示词文本表按它存），搬迁前后必须逐一相同。
// 输入取最小形态（无技能、无上下文快照、无 runner 环境、无告警），只有平台固定会追踪的块。

const PRE_BRANCH = [
  "skill-prompt",
  "final-output-instructions",
  "runtime-validation-contract",
  "evidence-budget",
  "task-metadata",
  "header",
  "contract-precedence",
];

function moduleTask(trigger: TriggerType, round?: ReviewViewRoundMarker): Task {
  const task: Task = {
    id: `task-${trigger}`,
    trigger,
    status: "PENDING",
    project: { id: 123, pathWithNamespace: "group/project", defaultBranch: "main" },
    ...(trigger === "PROFILE_HARVEST" ? {} : { mergeRequest: { iid: 45, title: "Add feature", sourceBranch: "feature", targetBranch: "main" } }),
    agent: "codex",
    dedupeKey: `dedupe-${trigger}`,
    payload: {},
    createdAt: new Date(0).toISOString(),
  } as Task;
  return round ? withReviewViewRound(task, round) : task;
}

const CASES: ReadonlyArray<[label: string, task: Task, blocks: string[]]> = [
  ["PROFILE_CHANGE_NOTICE", moduleTask("PROFILE_CHANGE_NOTICE"), [...PRE_BRANCH, "task-statement", "change-notice"]],
  ["PROFILE_HARVEST", moduleTask("PROFILE_HARVEST"), [...PRE_BRANCH, "task-statement", "profile-harvest"]],
  ["MR_REVIEW_VIEW_COMPARE", moduleTask("MR_REVIEW_VIEW_COMPARE"), [...PRE_BRANCH, "task-statement", "workspace-ready", "result-contract"]],
  ["MR_REVIEW_VIEW single round", moduleTask("MR_REVIEW_VIEW"), [...PRE_BRANCH, "task-statement", "workspace-ready", "result-contract"]],
  ["MR_REVIEW_VIEW plan round", moduleTask("MR_REVIEW_VIEW", { kind: "plan" }), [...PRE_BRANCH, "task-statement", "workspace-ready", "result-contract"]],
  ["MR_REVIEW_VIEW group round", moduleTask("MR_REVIEW_VIEW", { kind: "group", index: 1, total: 2, inputDir: "groups/1", session: "fork" }), [...PRE_BRANCH, "task-statement", "workspace-ready", "result-contract"]],
  ["MR_REVIEW_VIEW compare round", moduleTask("MR_REVIEW_VIEW", { kind: "compare" }), [...PRE_BRANCH, "task-statement", "workspace-ready", "result-contract"]],
];

describe("module trigger prompt blocks (1.3 H7 acceptance)", () => {
  it("keeps the profile prompts' own text: statement and instructions from the module, project scope", () => {
    for (const [trigger, statement, blockId, instructions] of [
      ["PROFILE_CHANGE_NOTICE", CHANGE_NOTICE_STATEMENT, "change-notice", changeNoticeInstructions()],
      ["PROFILE_HARVEST", PROFILE_HARVEST_STATEMENT, "profile-harvest", profileHarvestInstructions()],
    ] as const) {
      const { prompt, blockTexts } = buildPromptWithComposition(moduleTask(trigger), [], undefined, undefined, undefined, [], MODULE_PROMPT_OPTIONS);
      const content = (id: string) => blockTexts.find((block) => block.blockId === id)?.content;
      expect(content("task-statement"), trigger).toBe(statement);
      expect(content(blockId), trigger).toBe(instructions);
      // The Scope line stands in for the merge request line only when the task has none (the harvest is project-wide).
      if (trigger === "PROFILE_HARVEST") expect(prompt, trigger).toContain("Scope: the whole project (no merge request or issue)");
    }
  });

  it("throws when a module trigger's prompt is not injected, missing, or its agent handler has none", () => {
    expect(() => buildPromptWithComposition(moduleTask("PROFILE_HARVEST"), [])).toThrow(/Module prompt for PROFILE_HARVEST is not injected/);
    const build = (modulePrompts: PromptOptions["modulePrompts"]) =>
      buildPromptWithComposition(moduleTask("PROFILE_HARVEST"), [], undefined, undefined, undefined, [], { modulePrompts });
    expect(() => build(() => undefined)).toThrow(/Module prompt for PROFILE_HARVEST is missing/);
    expect(() => build(() => ({ kind: "agent" }))).toThrow(/Module prompt for PROFILE_HARVEST is missing/);
    // The view's prompt moved into its handler too (H7b view part): no prompt module trigger is built inline any more.
    expect(() => buildPromptWithComposition(moduleTask("MR_REVIEW_VIEW"), [], undefined, undefined, undefined, [], { modulePrompts: () => ({ kind: "agent" }) })).toThrow(/Module prompt for MR_REVIEW_VIEW is missing/);
    // The comparison's prompt moved into its handler (H7b): a handler without one is an assembly error.
    expect(() => buildPromptWithComposition(moduleTask("MR_REVIEW_VIEW_COMPARE"), [], undefined, undefined, undefined, [], { modulePrompts: () => ({ kind: "agent" }) })).toThrow(/Module prompt for MR_REVIEW_VIEW_COMPARE is missing/);
    // A lane task never gets a prompt from the worker; asked for one, it gets the generic prompt as before.
    expect(() => buildPromptWithComposition(moduleTask("PROFILE_DEPENDENCY_SCAN"), [], undefined, undefined, undefined, [], { modulePrompts: () => ({ kind: "lane" }) })).not.toThrow();
  });

  it.each(CASES)("%s keeps its [ordinal, blockId] sequence", (_label, task, blocks) => {
    const { blockTexts } = buildPromptWithComposition(task, [], undefined, undefined, undefined, [], MODULE_PROMPT_OPTIONS);
    expect(blockTexts.map((block) => [block.ordinal, block.blockId])).toEqual(blocks.map((blockId, ordinal) => [ordinal, blockId]));
  });
});

describe("review view narrative output contract", () => {
  const requiredLayers = "Every unit's `narrative` must include the four arrays `facts`, `briefed`, `explained`, and `guided`.";

  it.each([
    ["small diff", withReviewViewLayout(moduleTask("MR_REVIEW_VIEW"), "diff"), true],
    ["ordinary single round", moduleTask("MR_REVIEW_VIEW"), false],
    ["group round starting cold", moduleTask("MR_REVIEW_VIEW", { kind: "group", index: 1, total: 2, session: "cold" }), false],
    ["group round continuing the plan", moduleTask("MR_REVIEW_VIEW", { kind: "group", index: 2, total: 2, session: "fork" }), false],
  ] as const)("requires all four arrays in the %s prompt", (_label, task, smallDiff) => {
    const { prompt } = buildPromptWithComposition(task, [], undefined, undefined, undefined, [], MODULE_PROMPT_OPTIONS);
    expect(prompt).toContain(requiredLayers);
    expect(prompt).toContain("Use `[]` for a layer with no applicable content and keep its key.");
    expect(prompt.includes("Small merge request layout:")).toBe(smallDiff);
    if (smallDiff) expect(prompt).toContain("`guided` points to what to check or decide before approval");
  });

  it.each([
    ["planning", moduleTask("MR_REVIEW_VIEW", { kind: "plan" })],
    ["comparison", moduleTask("MR_REVIEW_VIEW", { kind: "compare" })],
  ] as const)("keeps the narrative requirement out of the %s prompt", (_label, task) => {
    const { prompt } = buildPromptWithComposition(task, [], undefined, undefined, undefined, [], MODULE_PROMPT_OPTIONS);
    expect(prompt).not.toContain(requiredLayers);
  });
});
