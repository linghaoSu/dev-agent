import { describe, expect, it } from "vitest";

import { inspectIntegrationDescription } from "../apps/server/src/gitlab-context.ts";
import {
  hasIntegrationParams,
  integrationDescriptionLinePattern,
  isSecretIntegrationKey,
  matchesIntegrationPrefix,
  renderIntegrationEnvironment,
  renderPrefixList,
} from "../apps/server/src/integration-params.ts";
import { buildPrompt, buildPromptWithComposition } from "../apps/server/src/prompts.ts";
import { integrationValidationInstructions } from "../apps/server/src/prompt-methodology.ts";
import { GENERIC_METHODOLOGY_BLOCKS } from "../apps/server/src/prompt-methodology.ts";
import { SKILL_ROLES } from "../apps/server/src/skill-roles.ts";
import type { SkillSnapshot, Task, TriggerType } from "../packages/shared/src/index.ts";

/**
 * prompt-skill-separation-plan stage 2: the shell prompt is stack-neutral, a
 * role slot's generic methodology is replaceable by a capable skill, and the
 * contract layer is not.
 */

const ALL_TRIGGERS: TriggerType[] = [
  "MR_ASSIGNED_REVIEW", "MR_UPDATED_REVIEW", "SLASH_REVIEW",
  "ISSUE_ASSIGNED_PLAN", "ISSUE_PLAN_REVISED", "MR_FIX_PLAN", "MR_FIX_PLAN_REVISED",
  "MR_FIX_PLAN_APPROVED_IMPLEMENTATION", "MR_REVIEW_FOLLOWUP", "MR_AUTO_FIX",
  "ISSUE_PLAN_APPROVED_IMPLEMENTATION", "ISSUE_PLANNED_IMPLEMENTATION", "CI_REBASE",
  "SLASH_FIX", "SLASH_BATCH", "SESSION_OPEN", "SESSION_CLOSE", "SESSION_ASK", "SKILL_COMMAND",
];

function task(trigger: TriggerType, command?: Task["command"]): Task {
  const fallbackCommand = (trigger === "SLASH_FIX"
    ? { kind: "fix", instruction: "do it" }
    : trigger === "SLASH_BATCH"
      ? { kind: "batch", items: ["a"] }
      : trigger === "SESSION_ASK"
        ? { kind: "ask", message: "hi" }
        : undefined) as Task["command"] | undefined;
  return {
    id: `task-${trigger}`,
    trigger,
    status: "PENDING",
    project: { id: 1, pathWithNamespace: "group/project", defaultBranch: "main" },
    mergeRequest: { iid: 2, title: "t", sourceBranch: "f", targetBranch: "main" },
    agent: "codex",
    command: command ?? fallbackCommand,
    dedupeKey: `dedupe-${trigger}`,
    payload: {},
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  } as Task;
}

const browserEnv = {
  SELENIUM_REMOTE_URL: "http://grid",
  BROWSER_TASK_ARTIFACT_DIR: "/artifacts/t",
  VUE_APP_API_URL: "http://api",
};

/** A package skill the resolver bound to `role`, declaring `capabilities`. */
function slotSkill(role: string, name: string): SkillSnapshot {
  return {
    id: `skill-${name}`,
    taskId: "t",
    name,
    source: "package",
    role,
    packageName: name.split(":")[0],
    packageSha: "a".repeat(40),
    filePath: `/run/ci-agent/skill-store/${name.split(":")[0]}/${"a".repeat(40)}/skills/x/SKILL.md`,
    contentHash: "h",
    content: "---\nname: x\ndescription: a plain skill\n---\n# body",
    createdAt: new Date(0).toISOString(),
  };
}

describe("stack-neutral shell prompt", () => {
  it.each(ALL_TRIGGERS)("%s carries no frontend methodology when no skill owns the slot", (trigger) => {
    const prompt = buildPrompt(task(trigger), [], undefined, undefined, browserEnv);
    for (const token of ["VUE_APP", "Figma", "Modao", "Sketch", "force-state", "Assert on the DOM", "ci-agent-selenium", "Visual design"]) {
      expect(prompt, token).not.toContain(token);
    }
    expect(prompt).toContain("Runtime validation contract:");
    expect(prompt).not.toContain("visualVerification: not_run");
  });

  it.each(ALL_TRIGGERS)("%s ends with the contract precedence rule", (trigger) => {
    const prompt = buildPrompt(task(trigger), [], undefined, undefined, undefined);
    expect(prompt.trimEnd().endsWith(
      "a skill may change how you reach the result, never the shape of the result.",
    )).toBe(true);
  });
});

describe("role slot methodology", () => {
  it("registers each trigger in at most one slot", () => {
    const seen = new Map<string, string>();
    for (const role of SKILL_ROLES) {
      for (const trigger of role.triggers) {
        expect(seen.get(trigger), trigger).toBeUndefined();
        seen.set(trigger, role.id);
      }
    }
    expect(SKILL_ROLES.map((role) => role.id)).toEqual(["review", "fix", "issue-plan", "mr-plan", "issue-implement"]);
  });

  it("describes every slot's contract and generic methodology for the console", () => {
    for (const role of SKILL_ROLES) {
      expect(role.label, role.id).not.toBe("");
      expect(role.description, role.id).not.toBe("");
      for (const id of role.genericMethodologyBlockIds) expect(GENERIC_METHODOLOGY_BLOCKS[id], `${role.id}: ${id}`).toBeDefined();
      expect(role.triggers, role.id).toContain(role.previewTrigger);
    }
  });

  it.each(SKILL_ROLES.flatMap((role) => role.triggers.map((trigger) => [role.id, trigger] as const)))(
    "%s slot: %s shows the console the generic methodology text the prompt injects",
    (roleId, trigger) => {
      const { blockTexts } = buildPromptWithComposition(task(trigger), [], undefined, undefined, undefined);
      for (const id of SKILL_ROLES.find((role) => role.id === roleId)!.genericMethodologyBlockIds) {
        expect(blockTexts.find((block) => block.blockId === id)?.content, id).toBe(GENERIC_METHODOLOGY_BLOCKS[id]!());
      }
    },
  );

  it.each(SKILL_ROLES.flatMap((role) => role.triggers.map((trigger) => [role.id, trigger] as const)))(
    "%s slot: %s injects the generic methodology without a skill",
    (roleId, trigger) => {
      const { composition } = buildPromptWithComposition(task(trigger), [], undefined, undefined, undefined);
      expect(composition.blocks.map((block) => block.id)).toContain(SKILL_ROLES.find((role) => role.id === roleId)!.genericMethodologyBlockIds[0]);
      expect(composition.skippedBlocks).toBeUndefined();
    },
  );

  it("a bound review skill replaces the review methodology but not the review JSON contract", () => {
    const { prompt, composition } = buildPromptWithComposition(
      task("MR_ASSIGNED_REVIEW"), [slotSkill("review", "go-skills:go-review")], undefined, undefined, browserEnv,
    );
    const ids = composition.blocks.map((block) => block.id);
    expect(ids).not.toContain("review-methodology");
    expect(ids).toContain("review-comment-instructions");
    expect(ids).toContain("contract-precedence");
    expect(composition.skippedBlocks).toEqual([
      expect.objectContaining({ id: "review-methodology", ownedBy: "go-skills:go-review", verdict: "available" }),
    ]);
    expect(composition.routedSkill).toMatchObject({ role: "review", skill: "go-skills:go-review", outcome: "used" });
    expect(prompt).toContain("Routed skill: use `/go-review` (`go-skills:go-review` @ aaaaaaaaaaaa)");
    expect(prompt).not.toContain("legacy-skill-pack");
    expect(prompt).not.toContain("Review methodology:");
    // Browser tool facts come with a skill in play, and stay shell-owned.
    expect(prompt).toContain("Browser tool contract:");
    expect(prompt).toContain("SELENIUM_REMOTE_URL=http://grid");
  });

  it("wraps a plain skill with the slot's adaptation before it and the contract after it", () => {
    const { prompt, composition } = buildPromptWithComposition(task("MR_AUTO_FIX"), [slotSkill("fix", "tools:fixer")]);
    expect(composition.routedSkill).toMatchObject({ role: "fix", outcome: "used" });
    expect(prompt).not.toContain("Fix methodology:");
    expect(prompt).toContain("does not know it runs inside the CI Agent");
    expect(prompt).toContain("Skip any step that replies to or resolves GitLab discussions");
    const routed = prompt.indexOf("Routed skill:");
    expect(routed).toBeGreaterThan(-1);
    expect(prompt.indexOf("Final response result contract:")).toBeGreaterThan(routed);
    expect(prompt.lastIndexOf("Contract precedence:")).toBeGreaterThan(prompt.indexOf("Final response result contract:"));
  });

  it("a review skill is told to skip worktrees, GitLab writes and its own output format", () => {
    const prompt = buildPrompt(task("MR_ASSIGNED_REVIEW"), [slotSkill("review", "go-skills:go-review")]);
    expect(prompt).toContain("skip any step of the skill that creates a worktree");
    expect(prompt).toContain("Ignore output formats, flags, and report templates the skill defines");
    expect(prompt).toContain("trigger");
  });

  it("a bound slot skill that could not load is reported as unavailable, not as unbound", () => {
    const { prompt, composition } = buildPromptWithComposition(task("MR_AUTO_FIX"), [], undefined, undefined, undefined, [], {
      unavailableRoleSkill: { role: "fix", skill: "tools:fixer", detail: "技能包 tools 已下架" },
    });
    expect(composition.routedSkill).toEqual({ role: "fix", kind: "skill", skill: "tools:fixer", outcome: "unavailable", detail: "技能包 tools 已下架" });
    expect(prompt).toContain("Routed skill: `tools:fixer` is bound to this task's fix slot but could not be loaded (技能包 tools 已下架).");
    expect(prompt).toContain("Fix methodology:");
  });

  it("keeps commit rules in every writing prompt even when a fix skill owns the slot", () => {
    for (const trigger of ["MR_REVIEW_FOLLOWUP", "MR_AUTO_FIX", "MR_FIX_PLAN_APPROVED_IMPLEMENTATION"] as const) {
      const { composition } = buildPromptWithComposition(task(trigger), [slotSkill("fix", "tools:fixer")]);
      const ids = composition.blocks.map((block) => block.id);
      expect(ids, trigger).toContain("commitlint-commit-instructions");
      expect(ids, trigger).not.toContain("fix-methodology");
    }
  });

  it("binds issue planning and MR fix planning separately", () => {
    expect(buildPrompt(task("ISSUE_ASSIGNED_PLAN"), [slotSkill("mr-plan", "tools:planner")])).toContain("Planning methodology:");
  });

  it("any skill bound to the mr-plan slot replaces its methodology", () => {
    const withSkill = buildPrompt(task("MR_FIX_PLAN"), [slotSkill("mr-plan", "tools:planner")]);
    expect(withSkill).not.toContain("Planning methodology:");
    expect(withSkill).toContain("Routed skill: use `/planner`");
    expect(buildPrompt(task("MR_FIX_PLAN"), [])).toContain("Planning methodology:");
  });

  it("a plan skill is told to use its planning-only mode, or stop before its first edit", () => {
    for (const [trigger, role] of [["MR_FIX_PLAN", "mr-plan"], ["ISSUE_ASSIGNED_PLAN", "issue-plan"]] as const) {
      const prompt = buildPrompt(task(trigger), [slotSkill(role, "tools:planner")]);
      expect(prompt, trigger).toContain("If the skill has a planning-only mode");
      expect(prompt, trigger).toContain("stop before the first edit, and turn what it would change into plan tasks");
    }
  });

  it("a fix skill keeps to the task's scope and an approved plan's tasks", () => {
    const prompt = buildPrompt(task("MR_FIX_PLAN_APPROVED_IMPLEMENTATION"), [slotSkill("fix", "tools:fixer")]);
    expect(prompt).toContain("Skip any step that re-triages or widens it; with an approved plan, implement only that plan's tasks.");
    expect(prompt.indexOf("implement only that plan's tasks")).toBeLessThan(prompt.indexOf("Final response result contract:"));
  });

  it("routes /fix --no-plan and /batch through the fix slot", () => {
    for (const trigger of ["SLASH_FIX", "SLASH_BATCH"] as const) {
      const unbound = buildPromptWithComposition(task(trigger), []);
      expect(unbound.composition.blocks.map((block) => block.id), trigger).toContain("fix-methodology");
      const bound = buildPromptWithComposition(task(trigger), [slotSkill("fix", "tools:fixer")]);
      expect(bound.composition.routedSkill, trigger).toMatchObject({ role: "fix", outcome: "used" });
      expect(bound.prompt, trigger).not.toContain("Fix methodology:");
      expect(bound.composition.blocks.map((block) => block.id), trigger).toContain("commitlint-commit-instructions");
    }
  });

  it("routes issue implementation through its own slot and never lets the skill commit", () => {
    for (const trigger of ["ISSUE_PLAN_APPROVED_IMPLEMENTATION", "ISSUE_PLANNED_IMPLEMENTATION"] as const) {
      expect(buildPrompt(task(trigger), []), trigger).toContain("Fix methodology:");
      expect(buildPrompt(task(trigger), [slotSkill("fix", "tools:fixer")]), trigger).toContain("Fix methodology:");
      const { prompt, composition } = buildPromptWithComposition(task(trigger), [slotSkill("issue-implement", "tools:builder")]);
      expect(composition.routedSkill, trigger).toMatchObject({ role: "issue-implement", outcome: "used" });
      expect(prompt, trigger).not.toContain("Fix methodology:");
      expect(prompt, trigger).toContain("Do not commit or push, whatever the skill would do after implementing");
      expect(prompt.indexOf("Routed skill:"), trigger).toBeLessThan(prompt.indexOf("Do not commit or push; the CI Agent server will create the branch"));
    }
  });

  it("a skill tagged for another slot is ignored", () => {
    const { composition } = buildPromptWithComposition(task("MR_ASSIGNED_REVIEW"), [slotSkill("fix", "tools:fixer")]);
    expect(composition.routedSkill).toBeUndefined();
    expect(composition.blocks.map((block) => block.id)).toContain("review-methodology");
  });
});

describe("role slot text methodology (D17)", () => {
  const methodology = "Check every SQL migration for a down step.\n\n- Flag N+1 queries.\n  - Nested `code` stays as written.";

  it("replaces the generic methodology in the routed-skill position, with the contract still after it", () => {
    const { prompt, composition } = buildPromptWithComposition(task("MR_ASSIGNED_REVIEW"), [], undefined, undefined, undefined, [], {
      roleText: { role: "review", text: methodology, scopeKind: "group", scopeRef: "fe/infra" },
    });
    const ids = composition.blocks.map((block) => block.id);
    expect(ids).toContain("routed-skill");
    expect(ids).not.toContain("review-methodology");
    expect(ids).toContain("review-comment-instructions");
    expect(ids.indexOf("routed-skill")).toBeLessThan(ids.indexOf("review-comment-instructions"));
    // Composition order is build order (contract-precedence is built before the
    // trigger body), so "after" is checked where it matters: in the prompt.
    expect(prompt.indexOf("Routed methodology:")).toBeLessThan(prompt.lastIndexOf("Contract precedence:"));
    expect(composition.skippedBlocks).toEqual([
      expect.objectContaining({ id: "review-methodology", ownedBy: "text:group", verdict: "available" }),
    ]);
    expect(composition.routedSkill).toEqual({ role: "review", kind: "text", skill: "text:group:fe/infra", outcome: "used" });
    expect(prompt).not.toContain("Review methodology:");
    expect(prompt).toContain(
      "Routed methodology: this task's review slot is configured with the following methodology by the maintainers of group `fe/infra`. Follow it in place of the generic methodology; the environment, permissions and output contract stated elsewhere in this prompt still apply and win on conflict.\n"
        + methodology,
    );
  });

  it("injects the text verbatim and none of the adaptation notes written for general-purpose skills", () => {
    for (const [trigger, role] of [
      ["MR_ASSIGNED_REVIEW", "review"], ["MR_AUTO_FIX", "fix"], ["ISSUE_ASSIGNED_PLAN", "issue-plan"],
      ["MR_FIX_PLAN", "mr-plan"], ["ISSUE_PLAN_APPROVED_IMPLEMENTATION", "issue-implement"],
    ] as const) {
      const prompt = buildPrompt(task(trigger), [], undefined, undefined, undefined, [], {
        roleText: { role, text: methodology, scopeKind: "project", scopeRef: "1" },
      });
      expect(prompt, trigger).toContain(methodology);
      expect(prompt, trigger).toContain("by this project's maintainers");
      expect(prompt, trigger).not.toContain("does not know it runs inside the CI Agent");
      expect(prompt, trigger).not.toContain("Routed skill:");
      expect(prompt, trigger).not.toContain("If the skill has a planning-only mode");
      expect(prompt, trigger).not.toContain("skip any step of the skill that creates a worktree");
      expect(prompt.indexOf(methodology), trigger).toBeLessThan(prompt.lastIndexOf("Contract precedence:"));
    }
  });

  it("keeps the fix contract after a fix text", () => {
    const { prompt, composition } = buildPromptWithComposition(task("MR_AUTO_FIX"), [], undefined, undefined, undefined, [], {
      roleText: { role: "fix", text: methodology, scopeKind: "system" },
    });
    expect(composition.routedSkill).toMatchObject({ kind: "text", skill: "text:system" });
    expect(composition.blocks.map((block) => block.id)).toContain("commitlint-commit-instructions");
    expect(prompt).not.toContain("Fix methodology:");
    expect(prompt.indexOf("Final response result contract:")).toBeGreaterThan(prompt.indexOf(methodology));
    // A text is not a skill: no browser tool facts come with it.
    expect(prompt).not.toContain("Browser tool contract:");
  });

  it("ignores a text set for another slot", () => {
    const { composition } = buildPromptWithComposition(task("MR_ASSIGNED_REVIEW"), [], undefined, undefined, undefined, [], {
      roleText: { role: "fix", text: methodology, scopeKind: "project", scopeRef: "1" },
    });
    expect(composition.routedSkill).toBeUndefined();
    expect(composition.blocks.map((block) => block.id)).toContain("review-methodology");
  });
});

describe("role slot skill with supplementary text (D19)", () => {
  const supplement = "This project runs on Postgres 15.\n\n- Treat every `ALTER TABLE` as high risk.";

  it("appends the guidance verbatim to the routed-skill block, before the contract", () => {
    const { prompt, composition, blockTexts } = buildPromptWithComposition(
      task("MR_ASSIGNED_REVIEW"), [slotSkill("review", "go-skills:go-review")], undefined, undefined, undefined, [], {
        roleSkillText: { role: "review", text: supplement, scopeKind: "group", scopeRef: "fe/infra" },
      },
    );
    const routed = blockTexts.find((block) => block.blockId === "routed-skill")!.content;
    expect(routed).toContain("Routed skill: use `/go-review` (`go-skills:go-review` @ aaaaaaaaaaaa)");
    expect(routed).toContain("Where the skill and this prompt disagree, this prompt wins.\n"
      + "Additional guidance from the maintainers of group `fe/infra` for this review task (it supplements the skill above; "
      + "where it conflicts with the skill, follow this guidance; where it conflicts with the contract below, the contract wins):\n"
      + supplement);
    expect(routed.endsWith(supplement)).toBe(true);
    const ids = composition.blocks.map((block) => block.id);
    expect(ids).not.toContain("review-methodology");
    expect(ids.indexOf("routed-skill")).toBeLessThan(ids.indexOf("review-comment-instructions"));
    expect(prompt.indexOf(supplement)).toBeLessThan(prompt.lastIndexOf("Contract precedence:"));
    expect(composition.routedSkill).toEqual({
      role: "review", kind: "skill", skill: "go-skills:go-review", packageSha: "a".repeat(40), hasText: true, outcome: "used",
    });
    expect(composition.skippedBlocks).toEqual([
      expect.objectContaining({ id: "review-methodology", ownedBy: "go-skills:go-review" }),
    ]);
  });

  it("keeps the fix result contract after a fix skill's guidance", () => {
    const prompt = buildPrompt(task("MR_AUTO_FIX"), [slotSkill("fix", "tools:fixer")], undefined, undefined, undefined, [], {
      roleSkillText: { role: "fix", text: supplement, scopeKind: "project", scopeRef: "1" },
    });
    expect(prompt).toContain("Additional guidance from this project's maintainers for this fix task");
    expect(prompt.indexOf("Final response result contract:")).toBeGreaterThan(prompt.indexOf(supplement));
  });

  it("drops the guidance when the skill could not load, and when it was set for another slot", () => {
    const unavailable = buildPromptWithComposition(task("MR_ASSIGNED_REVIEW"), [], undefined, undefined, undefined, [], {
      unavailableRoleSkill: { role: "review", skill: "go-skills:go-review", detail: "delisted" },
      roleSkillText: { role: "review", text: supplement, scopeKind: "project", scopeRef: "1" },
    });
    expect(unavailable.prompt).not.toContain(supplement);
    expect(unavailable.composition.routedSkill?.hasText).toBeUndefined();
    expect(unavailable.composition.blocks.map((block) => block.id)).toContain("review-methodology");

    const other = buildPromptWithComposition(task("MR_ASSIGNED_REVIEW"), [slotSkill("review", "go-skills:go-review")], undefined, undefined, undefined, [], {
      roleSkillText: { role: "fix", text: supplement, scopeKind: "project", scopeRef: "1" },
    });
    expect(other.prompt).not.toContain(supplement);
    expect(other.composition.routedSkill?.hasText).toBeUndefined();
  });

  it("leaves a plain skill's routed block unchanged", () => {
    const prompt = buildPrompt(task("MR_ASSIGNED_REVIEW"), [slotSkill("review", "go-skills:go-review")]);
    expect(prompt).not.toContain("Additional guidance from");
  });
});

describe("integration parameters", () => {
  it("recognizes nothing when no prefix is configured", () => {
    expect(hasIntegrationParams({ VUE_APP_API_URL: "http://x" }, [])).toBe(false);
    expect(integrationDescriptionLinePattern([])).toBeUndefined();
    expect(inspectIntegrationDescription("VUE_APP_AUTH=abc", [])).toEqual({ detected: false, redacted: "VUE_APP_AUTH=abc" });
    expect(renderIntegrationEnvironment({ VUE_APP_API_URL: "http://x" }, [])).toBeUndefined();
  });

  it("matches configured prefixes and escapes regex metacharacters", () => {
    expect(matchesIntegrationPrefix("REACT_APP_URL", ["REACT_APP_"])).toBe(true);
    expect(matchesIntegrationPrefix("REACT_APP_URL", ["VITE_"])).toBe(false);
    expect(renderPrefixList(["VITE_", "API_TEST_"])).toBe("VITE_* or API_TEST_*");
    const pattern = integrationDescriptionLinePattern(["A.B_"])!;
    expect(pattern.test("A.B_KEY=1")).toBe(true);
    expect(pattern.test("AxB_KEY=1")).toBe(false);
  });

  it("redacts description values for configured prefixes", () => {
    expect(inspectIntegrationDescription("VITE_TOKEN=secret\nOTHER=1", ["VITE_"])).toEqual({
      detected: true,
      redacted: "VITE_TOKEN=[REDACTED]\nOTHER=1",
    });
  });

  it("renders non-secret values and only names secret ones", () => {
    expect(isSecretIntegrationKey("API_TEST_TOKEN")).toBe(true);
    expect(isSecretIntegrationKey("VITE_AUTH")).toBe(true);
    expect(isSecretIntegrationKey("VITE_API_URL")).toBe(false);
    expect(renderIntegrationEnvironment(
      { VITE_API_URL: "http://api", VITE_AUTH: "s3cret", UNRELATED: "x" },
      ["VITE_"],
    )).toBe([
      "Available integration parameters:",
      "VITE_API_URL=http://api",
      "Also set in env (secret, value not shown — never print it): VITE_AUTH",
    ].join("\n"));
  });

  it("makes integration validation mandatory when a configured parameter is present", () => {
    const review = task("MR_ASSIGNED_REVIEW");
    expect(integrationValidationInstructions(review, { VITE_API_URL: "http://x" }, undefined, ["VITE_"]))
      .toContain("Non-empty integration parameters (VITE_*) were detected");
    expect(integrationValidationInstructions(review, { VITE_API_URL: "http://x" }, undefined, []))
      .toContain("Default review is not required to run integration validation");
  });

  it("honours --integration and --no-integration regardless of parameters", () => {
    const forced = task("MR_ASSIGNED_REVIEW", { kind: "review", scope: "full", integration: true });
    const disabled = task("MR_ASSIGNED_REVIEW", { kind: "review", scope: "full", integration: false });
    expect(integrationValidationInstructions(forced, undefined, undefined, []))
      .toContain("explicitly requested integration validation with `--integration`");
    expect(integrationValidationInstructions(disabled, { VITE_API_URL: "http://x" }, undefined, ["VITE_"]))
      .toContain("explicitly disabled integration validation with `--no-integration`");
  });

  it("threads prefixes from prompt options into the prompt", () => {
    const prompt = buildPrompt(
      task("MR_ASSIGNED_REVIEW"), [], undefined, undefined, { VITE_API_URL: "http://api" },
      [], { integrationParamPrefixes: ["VITE_"] },
    );
    expect(prompt).toContain("Available integration parameters:\nVITE_API_URL=http://api");
    expect(prompt).toContain("Integration validation requirement:");
  });
});
