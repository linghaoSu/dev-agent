import { describe, expect, it } from "vitest";

import { PROMPT_BLOCKS } from "../packages/shared/src/index.ts";
import { previewTask, segmentPrompt, slotContractSummary, slotLayouts } from "../apps/server/src/prompt-preview.ts";
import { buildPromptWithComposition } from "../apps/server/src/prompts.ts";
import { SKILL_ROLES, SLOT_TRIGGER_LABELS } from "../apps/server/src/skill-roles.ts";

/** slot-prompt-preview-plan stage B: each slot trigger's block list, derived from its real prompt. */
describe("slot block lists", () => {
  const layouts = slotLayouts();

  it.each(SKILL_ROLES.flatMap((role) => role.triggers.map((trigger) => [role.id, trigger] as const)))(
    "%s slot: %s has one block list with exactly one slot position",
    (roleId, trigger) => {
      const role = SKILL_ROLES.find((entry) => entry.id === roleId)!;
      const layout = layouts.get(roleId)!.find((entry) => entry.trigger === trigger)!;
      expect(layout.triggerLabel).toBe(SLOT_TRIGGER_LABELS[trigger]);
      const slots = layout.blocks.filter((block) => block.slot);
      expect(slots).toHaveLength(1);
      expect(slots[0]!.replaces).toEqual(role.genericMethodologyBlockIds);
      // The generic methodology is the slot, never a separate entry.
      expect(layout.blocks.map((block) => block.id)).not.toContain(role.genericMethodologyBlockIds[0]);
    },
  );

  it("labels every block from the shared layer table", () => {
    for (const roleLayouts of layouts.values()) {
      for (const layout of roleLayouts) {
        for (const block of layout.blocks.filter((entry) => !entry.slot)) {
          const meta = PROMPT_BLOCKS[block.id];
          expect(meta, block.id).toBeDefined();
          expect(block).toMatchObject({ layer: meta!.layer, label: meta!.label, summary: meta!.summary });
          expect(block.parent).toBe(meta!.parent);
        }
      }
    }
  });

  it("puts the slot exactly where a bound text lands in the real prompt", () => {
    for (const role of SKILL_ROLES) {
      for (const trigger of role.triggers) {
        const { task, snapshot, runnerEnv } = previewTask(trigger, { id: "7", pathWithNamespace: "grp/proj" });
        const { prompt, blockTexts } = buildPromptWithComposition(task, [], snapshot, undefined, runnerEnv, [], {
          roleText: { role: role.id, text: "SLOT", scopeKind: "project", scopeRef: "7" },
        });
        const order = segmentPrompt(prompt, blockTexts)
          .filter((segment) => segment.blockId !== null && !segment.parent && segment.text.trim() !== "")
          .map((segment) => segment.blockId)
          .filter((id, index, all) => id !== all[index - 1]);
        const at = order.indexOf("routed-skill");
        const layout = layouts.get(role.id)!.find((entry) => entry.trigger === trigger)!;
        const topLevel = layout.blocks.filter((block) => !block.parent).map((block) => (block.slot ? "routed-skill" : block.id));
        // The layout turns every optional block on; the bare sample has fewer, in the same order.
        expect(topLevel.filter((id) => order.includes(id)), `${role.id} ${trigger}`).toEqual(order);
        expect(topLevel[topLevel.indexOf("routed-skill") - 1]).toBe(order[at - 1]);
        expect(topLevel[topLevel.indexOf("routed-skill") + 1]).toBe(order[at + 1]);
      }
    }
  });

  it("builds every sample with all of its trigger metadata present", () => {
    for (const role of SKILL_ROLES) {
      for (const trigger of role.triggers) {
        const { task, snapshot, runnerEnv } = previewTask(trigger, { id: "7", pathWithNamespace: "grp/proj" });
        const { prompt } = buildPromptWithComposition(task, [], snapshot, undefined, runnerEnv);
        expect(prompt, trigger).not.toMatch(/metadata: unavailable|snapshot: unavailable/);
      }
    }
  });

  it("derives each slot's contract, naming the triggers a contract block is limited to", () => {
    const fix = slotContractSummary(layouts.get("fix")!);
    const result = fix.find((line) => line.includes("已修复:"))!;
    expect(result).toContain("（仅：评审建议跟进、自动修复、实施已批准的 MR 修复计划）");
    expect(result).not.toContain("/fix --no-plan");
    expect(fix.at(-1)).toBe(PROMPT_BLOCKS["contract-precedence"]!.summary);
    expect(slotContractSummary(layouts.get("review")!).join("\n")).toContain("评审 JSON");
    expect(slotContractSummary(layouts.get("review")!).join("\n")).toContain("浏览器工具 ci-agent-selenium 的用法与制品格式（加载了任一技能包时）");
  });
});
