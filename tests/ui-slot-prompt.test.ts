import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { SlotPromptRules } from "../apps/web/src/components/SlotPromptRules.tsx";
import { PromptSegmentsView, promptTextOf } from "../apps/web/src/components/PromptSegmentsView.tsx";
import { PromptCompositionPanel } from "../apps/web/src/components/PromptProvenancePanel.tsx";
import type { SkillRoleView } from "../apps/web/src/api.ts";
import { slotContractSummary, slotLayouts } from "../apps/server/src/prompt-preview.ts";
import { SKILL_ROLES } from "../apps/server/src/skill-roles.ts";

const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props: Record<string, unknown>) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

const bindingSource = readFileSync(new URL("../apps/web/src/components/SkillBindingSection.tsx", import.meta.url), "utf8");
const previewSource = readFileSync(new URL("../apps/web/src/components/SlotPromptPreview.tsx", import.meta.url), "utf8");
const provenanceSource = readFileSync(new URL("../apps/web/src/components/PromptProvenancePanel.tsx", import.meta.url), "utf8");

/** The review slot exactly as GET /api/skills/v1/roles serves it. */
function reviewSlot(): SkillRoleView {
  const role = SKILL_ROLES.find((entry) => entry.id === "review")!;
  const layouts = slotLayouts().get("review")!;
  return {
    id: role.id,
    label: role.label,
    description: role.description,
    triggers: [...role.triggers],
    previewTrigger: role.previewTrigger,
    genericMethodology: "Review methodology:\n- generic",
    contract: slotContractSummary(layouts),
    layouts: layouts.map((layout) => ({ ...layout, blocks: [...layout.blocks] })),
  };
}

describe("slot injection rules (slot-prompt-preview-plan stage B)", () => {
  it("lists the default trigger's blocks in order with the four layer tags and the slot highlighted", () => {
    const html = renderToStaticMarkup(createElement(SlotPromptRules, { slot: reviewSlot(), replaced: false }));
    expect(html).toContain("查看注入规则");
    expect(html).toContain('<option value="MR_ASSIGNED_REVIEW" selected="">指派评审</option>');
    for (const layer of ["contract", "context", "methodology", "skill-index"]) {
      expect(html).toContain(`prompt-layer-badge prompt-layer-${layer}`);
    }
    expect(html).toContain("✎ 槽位方法：你绑定的技能或填写的文本放在这里");
    expect(html).toContain("替换通用方法 review-methodology");
    // Conditional blocks say when they appear.
    expect(html).toContain("浏览器工具契约");
    expect(html).toContain("（加载了任一技能包时）");
    // The slot sits after the workspace note and before the integration rules, as in the prompt.
    expect(html.indexOf("工作区就绪说明")).toBeLessThan(html.indexOf("✎ 槽位方法"));
    expect(html.indexOf("✎ 槽位方法")).toBeLessThan(html.indexOf("联调验证说明"));
    // !153's verbatim generic methodology and contract stay.
    expect(html).toContain("Review methodology:\n- generic");
    expect(html).toContain("以下内容由 CI Agent 固定，技能或文本不能改：");
    expect(html).toContain("能改的只有「槽位方法」一处");
  });

  it("says when the generic methodology was replaced", () => {
    const html = renderToStaticMarkup(createElement(SlotPromptRules, { slot: reviewSlot(), replaced: true }));
    expect(html).toContain("查看注入规则（通用方法已被替换）");
    expect(html).toContain("被替换掉的通用方法原文");
  });

  it("renames extra skills to on-demand skills and says what adding one does (§5.3)", () => {
    expect(bindingSource).not.toContain("附加技能");
    expect(bindingSource).toContain("<strong>按需技能</strong>");
    expect(bindingSource).toContain("该技能所在技能包里的全部技能会以「名称 + 说明 + 文件路径」的索引出现在每个任务（含 rebase 与会话）提示词的开头");
    expect(bindingSource).toContain("加载任一技能包还会让提示词带上浏览器工具说明");
    expect(bindingSource).toContain("同包技能也会出现在索引中：");
    expect(bindingSource).toContain("这段文本只替换通用方法。它之前是权限与环境，之后是输出格式与结果契约，冲突时以契约为准。");
  });
});

describe("layered prompt view (slot-prompt-preview-plan stage C)", () => {
  const segments = [
    { blockId: "header", layer: "contract", text: "You are a GitLab webhook review robot.", label: "提示头部" },
    { blockId: null, layer: "separator", text: "\n" },
    { blockId: "task-metadata", layer: "context", parent: "header", text: "Merge Request: !<MR 编号> <MR 标题>", placeholders: [{ offset: 16, length: 7, label: "MR 编号" }, { offset: 24, length: 7, label: "MR 标题" }] },
    { blockId: null, layer: "separator", text: "\n\n" },
    { blockId: "slot-text", layer: "methodology", parent: "routed-skill", text: "先看 SQL 迁移", editable: true, source: { scopeKind: "project", scopeRef: "7", draft: true } },
    { blockId: null, layer: "separator", text: "\n\n" },
    { blockId: "skill-prompt", layer: "skill-index", text: "These skills are also installed." },
  ] as const;

  it("colours each segment by layer, boxes placeholders and tags the editable slot text", () => {
    const html = renderToStaticMarkup(createElement(PromptSegmentsView, { segments }));
    expect(html).toContain('class="prompt-segment prompt-layer-contract"');
    expect(html).toContain('class="prompt-segment prompt-layer-context"');
    expect(html).toContain('class="prompt-segment prompt-layer-methodology editable"');
    expect(html).toContain('class="prompt-segment prompt-layer-skill-index"');
    expect(html).toContain('<span class="prompt-placeholder" title="运行时由 GitLab 注入，不能在此修改">&lt;MR 编号&gt;</span>');
    expect(html).toContain("✎ 槽位文本：来自本项目（草稿，未保存）");
    // Copy takes the literal prompt, no tags.
    expect(promptTextOf([...segments])).toBe("You are a GitLab webhook review robot.\nMerge Request: !<MR 编号> <MR 标题>\n\n先看 SQL 迁移\n\nThese skills are also installed.");
  });

  it("offers a prompt preview per slot that includes the unsaved draft, and shows save hints", () => {
    expect(bindingSource).toContain("data-testid={`skill-binding-${slot.id}-preview-prompt`}");
    expect(bindingSource).toContain("draft={previewDraft()}");
    expect(bindingSource).toContain("setLint(next.lint ?? []);");
    expect(bindingSource).toContain("（已保存，仅提示）");
    expect(bindingSource).toContain('onClick={() => setPreviewing({ role: slotRoles[0]!.id, scrollTo: "skill-prompt" })}');
    expect(previewSource).toContain("previewSkillBinding(scope, {");
    expect(previewSource).toContain('<PromptSegmentsView segments={preview.segments} testId="slot-prompt-preview-text" />');
    expect(previewSource).toContain('data-testid="slot-prompt-preview-warnings"');
  });

  it("lets the provenance panel open a task's full prompt in the same layered view (Q9)", () => {
    const html = renderToStaticMarkup(createElement(PromptCompositionPanel, {
      availableOrdinals: [0],
      composition: { blocks: [{ id: "header", hash: "h".repeat(64) }], promptHash: "p".repeat(64) },
      taskId: "t1",
    }));
    expect(html).toContain('data-testid="prompt-full-text" type="button">查看全文</button>');
    expect(html).toContain("prompt-layer-badge prompt-layer-contract");
    expect(provenanceSource).toContain('<PromptSegmentsText segments={view.segments} testId="prompt-full-text-body" />');
    expect(provenanceSource).toContain("fetchPromptSegments(taskId)");
  });
});

describe("slot row layout", () => {
  const styles = readFileSync(new URL("../apps/web/src/styles.css", import.meta.url), "utf8");

  it("gives the slot label a fixed track so wide field content cannot squeeze it to one character", () => {
    expect(bindingSource).toContain('<section className="settings-section skill-binding-section" data-testid="skill-binding"');
    expect(styles).toMatch(/\.skill-binding-section \.pref-row > \.pref-label \{\s*flex: 0 0 clamp\(200px, 26%, 300px\);/);
    expect(styles).toMatch(/\.skill-binding-section \.pref-row > \.run-pref-field \{\s*flex: 1 1 0;\s*min-width: 0;/);
    // The shared preference-row rules keep their definitions for the other settings rows.
    expect(styles).toMatch(/\n\.pref-label \{\s*flex: 1;\s*min-width: 0;\s*\}/);
  });
});
