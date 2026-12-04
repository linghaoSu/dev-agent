import { useState } from "react";

import { PROMPT_LAYER_LABELS, type PromptLayer } from "@ci-agent/shared";

import type { SkillRoleView, SlotLayoutBlockView } from "../api.ts";

/** A layer's name as a coloured tag; the colours are the four `--layer-*` variables in styles.css. */
export function PromptLayerTag({ layer }: { layer: PromptLayer }) {
  return <span className={`prompt-layer-badge prompt-layer-${layer}`}>{PROMPT_LAYER_LABELS[layer]}</span>;
}

/** The four layers and who may change each, shown above a block list or a preview. */
export function PromptLayerLegend() {
  return (
    <div className="prompt-layer-legend" data-testid="prompt-layer-legend">
      <PromptLayerTag layer="contract" /> CI Agent 固定
      <PromptLayerTag layer="context" /> 运行时由 GitLab 与运行环境注入，不能修改
      <PromptLayerTag layer="methodology" /> 槽位绑定可替换
      <PromptLayerTag layer="skill-index" /> 由槽位技能与按需技能决定
    </div>
  );
}

function RuleRow({ block, index }: { block: SlotLayoutBlockView; index: number }) {
  if (block.slot) {
    return (
      <li className="slot" data-testid="slot-prompt-rule-slot">
        <span>{index}</span>
        <PromptLayerTag layer="methodology" />
        <span>
          <strong>✎ 槽位方法：你绑定的技能或填写的文本放在这里</strong>
          {block.replaces?.length ? <small>{`（替换通用方法 ${block.replaces.join("、")}；未绑定时注入通用方法）`}</small> : null}
          <br />
          <small>{block.summary}</small>
        </span>
      </li>
    );
  }
  return (
    <li className={block.parent ? "nested" : undefined}>
      <span>{block.parent ? "" : index}</span>
      <PromptLayerTag layer={block.layer} />
      <span>
        {block.label}
        <small>{` — ${block.summary}`}</small>
        {block.condition ? <small>{`（${block.condition}）`}</small> : null}
      </span>
    </li>
  );
}

/**
 * A slot's injection rules (slot-prompt-preview-plan §2.1): each trigger's
 * prompt as an ordered block list with its layer, the slot's own position
 * highlighted, then the generic methodology verbatim and the contract a
 * binding cannot change. The lists come from the server, which derives them
 * from the real prompts.
 */
export function SlotPromptRules({
  slot,
  replaced,
  onPreview,
}: {
  slot: SkillRoleView;
  replaced: boolean;
  /** Opens the full-prompt preview for this slot and trigger. */
  onPreview?: (trigger: string) => void;
}) {
  const layouts = slot.layouts ?? [];
  const [trigger, setTrigger] = useState(slot.previewTrigger ?? layouts[0]?.trigger ?? "");
  const layout = layouts.find((entry) => entry.trigger === trigger) ?? layouts[0];
  // Top-level blocks are numbered; a nested block shares its parent's number.
  const numbers: number[] = [];
  (layout?.blocks ?? []).reduce((count, block) => {
    const next = block.parent ? count : count + 1;
    numbers.push(next);
    return next;
  }, 0);
  return (
    <details className="run-pref-state" data-testid={`skill-binding-${slot.id}-generic`}>
      <summary>{replaced ? "查看注入规则（通用方法已被替换）" : "查看注入规则"}</summary>
      {layout ? (
        <div data-testid={`skill-binding-${slot.id}-rules`}>
          <div className="run-pref-control-line">
            <span>以</span>
            <select
              aria-label={`${slot.label}槽位的示例触发`}
              className="agent-select"
              onChange={(event) => setTrigger(event.currentTarget.value)}
              value={layout.trigger}
            >
              {layouts.map((entry) => <option key={entry.trigger} value={entry.trigger}>{entry.triggerLabel}</option>)}
            </select>
            <span>为例，提示词按以下顺序拼装：</span>
            {onPreview ? (
              <button className="btn" data-testid={`skill-binding-${slot.id}-preview`} onClick={() => onPreview(layout.trigger)} type="button">
                预览 prompt
              </button>
            ) : null}
          </div>
          <PromptLayerLegend />
          <ol className="slot-prompt-rules">
            {layout.blocks.map((block, position) => (
              <RuleRow block={block} index={numbers[position]!} key={`${position}-${block.id}`} />
            ))}
          </ol>
          <p className="run-pref-note">
            能改的只有「槽位方法」一处：它之前是权限与环境，之后是输出格式与结果契约，冲突时以契约为准。上下文由 GitLab 与运行环境在运行时注入，任何人都不能在这里修改。
          </p>
        </div>
      ) : null}
      <details>
        <summary>{replaced ? "被替换掉的通用方法原文" : "通用方法原文"}</summary>
        <pre className="skill-slot-text-preview">{slot.genericMethodology}</pre>
      </details>
      {slot.contract.length > 0 ? (
        <div data-testid={`skill-binding-${slot.id}-contract`}>
          <span>以下内容由 CI Agent 固定，技能或文本不能改：</span>
          <ul className="skill-slot-contract">
            {slot.contract.map((item) => <li key={item}>{item}</li>)}
          </ul>
        </div>
      ) : null}
    </details>
  );
}
