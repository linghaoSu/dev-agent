import { describe, expect, it } from "vitest";

import { PROMPT_BLOCKS } from "../packages/shared/src/index.ts";
import { rebuildPromptFromBlocks, segmentPrompt } from "../apps/server/src/prompt-preview.ts";
import { buildPromptWithComposition, type PromptOptions } from "../apps/server/src/prompts.ts";
import type { ResolvedRunnerContextReuse } from "../apps/server/src/context-reuse.ts";
import { skillRoleForTrigger } from "../apps/server/src/skill-roles.ts";
import { ALL_TRIGGERS, goldenCases, goldenMrSnapshot, goldenTask, packageSkill, type GoldenCase } from "./helpers/prompt-cases.ts";
import { MODULE_PROMPT_OPTIONS } from "./helpers/module-prompts.ts";

/**
 * slot-prompt-preview-plan stage A: every piece of prompt text is tracked as a
 * block, and every block id is classified into a layer. A new inline string
 * that skips `track()`, or a new `track()` id missing from PROMPT_BLOCKS,
 * fails here.
 */

const fullEnv = {
  BROWSER_TASK_ARTIFACT_DIR: "/artifacts/t",
  VUE_APP_API_URL: "http://a",
};
const contextReuse = { inheritContext: false, target: { kind: "merge_request", projectId: 7, mergeRequestIid: 12 }, disabledReason: "no_inherit_context_flag" } as unknown as ResolvedRunnerContextReuse;

interface Build {
  label: string;
  input: GoldenCase;
  skills?: ReturnType<typeof packageSkill>[];
  options?: PromptOptions;
  reuse?: ResolvedRunnerContextReuse;
  warnings?: string[];
}

/** The golden matrix, plus one build per slot routing and optional block it never turns on. */
function buildsFor(trigger: Parameters<typeof goldenCases>[0]): Build[] {
  const builds: Build[] = goldenCases(trigger).map((input, index) => ({ label: `golden#${index}`, input }));
  const role = skillRoleForTrigger(trigger)?.id;
  const rich: GoldenCase = { task: goldenTask(trigger, { command: goldenCases(trigger)[2]!.task.command }), snapshot: goldenMrSnapshot, runnerEnv: fullEnv };
  builds.push({
    label: "optional blocks",
    input: rich,
    skills: [packageSkill("pkg:extra")],
    // The worker hands a profile block only to MR triggers; the builder places it wherever it is given.
    options: {
      playwrightBrowser: true,
      integrationParamPrefixes: ["VUE_APP_"],
      promptLanguage: "en",
      projectPrompt: "See the project migration guide for changes to APIs.",
      projectProfile: "Project review preferences:\n\n[P-1][MUST][src/**] 金额用 Decimal\n  接口层金额用 string",
      upstreamImpact: "API changes in this merge request that other projects use:\n- Users.ListUsers · constraint · live — 2 frontend + 0 Go projects, 9 references",
      upstreamNotice: "Upstream change notices for APIs this change uses:\n[@acme-proto/account 0.52.0] User.email 删除\n- User.email (removed, live): 改读 contacts",
      incrementalReview: "Incremental re-review: only lines 1-3 of a.ts.",
      reviewAutoResolve: "Open review threads:\n- discussionId d1 (a.ts:2)",
    },
    reuse: contextReuse,
    warnings: ["design source unavailable"],
  });
  if (role) {
    builds.push(
      { label: "slot skill + supplement", input: rich, skills: [packageSkill("pkg:slot", role), packageSkill("pkg:sibling")], options: { roleSkillText: { role, text: "Look at migrations first.", scopeKind: "project", scopeRef: "7" } } },
      { label: "slot text", input: rich, options: { roleText: { role, text: "Routed\nProject: grp/proj", scopeKind: "group", scopeRef: "grp" } } },
      { label: "slot skill unavailable", input: rich, options: { unavailableRoleSkill: { role, skill: "pkg:gone", detail: "deleted" } } },
    );
  }
  return builds;
}

function build(entry: Build) {
  return buildPromptWithComposition(
    entry.input.task,
    entry.skills ?? [],
    entry.input.snapshot,
    entry.reuse,
    entry.input.runnerEnv,
    entry.warnings ?? [],
    { ...MODULE_PROMPT_OPTIONS, ...entry.options },
  );
}

describe("prompt segments (slot-prompt-preview-plan stage A)", () => {
  const seen = new Set<string>();

  it.each(ALL_TRIGGERS)("%s: the tracked blocks cover the whole prompt", (trigger) => {
    for (const entry of buildsFor(trigger)) {
      const { prompt, blockTexts } = build(entry);
      const segments = segmentPrompt(prompt, blockTexts);
      expect(segments.map((segment) => segment.text).join(""), entry.label).toBe(prompt);
      for (const segment of segments) {
        if (segment.blockId === null) {
          // Only the joins between blocks: any other text was never tracked.
          expect(segment.text, `${entry.label}: untracked text ${JSON.stringify(segment.text.slice(0, 120))}`).toMatch(/^\s*$/);
        } else {
          expect(PROMPT_BLOCKS[segment.blockId], `${entry.label}: ${segment.blockId} has no layer`).toBeDefined();
          expect(segment.layer).toBe(PROMPT_BLOCKS[segment.blockId]!.layer);
        }
      }
      // Every non-empty block shows up as a segment, nested ones under their parent.
      for (const block of blockTexts) {
        seen.add(block.blockId);
        if (block.content === "") continue;
        const meta = PROMPT_BLOCKS[block.blockId];
        expect(segments.some((segment) => segment.blockId === block.blockId && segment.parent === meta?.parent), `${entry.label}: ${block.blockId}`).toBe(true);
      }
    }
  });

  it("classifies exactly the block ids a new prompt produces", () => {
    // Saved task provenance still recognizes the retired design-source block.
    const activeBlocks = Object.keys(PROMPT_BLOCKS).filter((id) => id !== "artifact-workspace");
    expect([...seen].sort()).toEqual(activeBlocks.sort());
  });

  it("puts a slot's own text in the methodology layer, nested in routed-skill", () => {
    const { prompt, blockTexts } = build(buildsFor("MR_ASSIGNED_REVIEW").find((entry) => entry.label === "slot text")!);
    const segments = segmentPrompt(prompt, blockTexts);
    const text = segments.find((segment) => segment.blockId === "slot-text")!;
    expect(text).toEqual({ blockId: "slot-text", layer: "methodology", parent: "routed-skill", text: "Routed\nProject: grp/proj" });
    // The text repeats strings found earlier in the prompt; it is still found in its own place.
    expect(prompt.indexOf(text.text)).toBeGreaterThan(prompt.indexOf("Routed methodology:"));
    expect(segments.find((segment) => segment.blockId === "task-metadata")).toMatchObject({ layer: "context", parent: "header" });
  });

  it("rebuilds a task's prompt from its stored blocks in prompt order", () => {
    for (const trigger of ALL_TRIGGERS) {
      for (const entry of buildsFor(trigger).filter((_, index) => index % 97 === 0 || index >= 1440)) {
        const { prompt, blockTexts } = build(entry);
        const labelled = (segments: ReturnType<typeof segmentPrompt>) =>
          segments.filter((segment) => segment.blockId !== null).map((segment) => [segment.blockId, segment.text]);
        const rebuilt = rebuildPromptFromBlocks(blockTexts);
        expect(labelled(rebuilt.segments), `${trigger} ${entry.label}`).toEqual(labelled(segmentPrompt(prompt, blockTexts)));
        // Only blank lines may differ (an absent optional part joined in).
        expect(rebuilt.prompt.replace(/\n{3,}/g, "\n\n")).toBe(prompt.replace(/\n{3,}/g, "\n\n"));
      }
    }
  });
});
