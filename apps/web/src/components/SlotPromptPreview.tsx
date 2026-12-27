import { AlertTriangle, Eye, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { copyText } from "../lib/clipboard.ts";
import { promptLanguageDetail, promptLanguageLabels } from "../lib/prompt-language.ts";

import {
  previewSkillBinding,
  type BindingPreviewRequest,
  type BindingPreviewView,
  type SkillBindingInput,
  type SkillBindingScope,
  type SkillRoleView,
} from "../api.ts";
import { useTaskMessages } from "./task-i18n.ts";
import { LoadingPanel } from "./LoadingPanel.tsx";
import { PromptSegmentsView, promptTextOf } from "./PromptSegmentsView.tsx";
import { PromptLayerLegend } from "./SlotPromptRules.tsx";

const SKILL_INDEX_KINDS: Record<string, string> = {
  slot: "槽位技能",
  extra: "按需技能",
  "package-sibling": "同包技能",
};

const OUTCOMES: Record<string, string> = {
  used: "已接管方法",
  unavailable: "不可用，改用通用方法",
};

function routedLabel(preview: BindingPreviewView["previews"][number]): string {
  const routed = preview.routedSkill;
  if (!routed) return "未绑定：使用通用方法";
  if (routed.kind === "text") return "槽位方法：自定义文本";
  return `槽位技能 ${routed.skill}${routed.hasText ? " + 补充说明" : ""} · ${OUTCOMES[routed.outcome] ?? routed.outcome}`;
}

/**
 * The full prompt a slot's tasks would get (slot-prompt-preview-plan §3.6),
 * from `POST …/bindings/{scope}/preview`: built by the server from a
 * placeholder sample task with the same assembly as a real task, so an
 * unsaved draft can be checked before saving. Layers are coloured; the slot
 * text is outlined; placeholders are boxed.
 */
export function SlotPromptPreview({
  scope,
  slot,
  initialTrigger,
  draft,
  scrollTo,
  onClose,
}: {
  scope: SkillBindingScope;
  slot: SkillRoleView;
  initialTrigger?: string;
  /** The form's unsaved binding; previewed in place of the saved one. */
  draft?: SkillBindingInput;
  /** A block id to scroll to once loaded, e.g. `skill-prompt`. */
  scrollTo?: string;
  onClose: () => void;
}) {
  const { locale } = useTaskMessages();
  const en = locale === "en";
  const [trigger, setTrigger] = useState(initialTrigger ?? slot.previewTrigger ?? slot.triggers[0] ?? "");
  const [integration, setIntegration] = useState<NonNullable<BindingPreviewRequest["sample"]>["integration"]>("default");
  const [view, setView] = useState<BindingPreviewView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  const dialogRef = useRef<HTMLDialogElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const draftKey = JSON.stringify(draft ?? null);

  useEffect(() => {
    let cancelled = false;
    setView(null);
    setError(null);
    previewSkillBinding(scope, {
      ...(draft ? { draft } : {}),
      roles: [slot.id],
      triggers: { [slot.id]: trigger },
      sample: { integration },
    })
      .then((loaded) => { if (!cancelled) setView(loaded); })
      .catch((caught: unknown) => { if (!cancelled) setError(caught instanceof Error ? caught.message : String(caught)); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the draft is keyed by its JSON
  }, [scope.kind, scope.kind === "system" ? "" : scope.ref, slot.id, trigger, integration, draftKey]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  useEffect(() => {
    if (!view || !scrollTo) return;
    bodyRef.current?.querySelector(`[data-block="${scrollTo}"]`)?.scrollIntoView({ block: "center" });
  }, [view, scrollTo]);

  const preview = view?.previews[0];
  const lint = view?.lint.filter((item) => item.role === slot.id) ?? [];
  const notices = [
    ...lint.map((item) => `${item.field === "supplement" ? "补充说明" : "自定义文本"}里的「${item.match}」：${item.message}`),
    ...(preview?.warnings ?? []),
  ];

  return (
    <dialog
      aria-label={en ? `${slot.label} prompt preview` : `${slot.label}槽位提示词预览`}
      className="skill-dialog prompt-preview-dialog"
      data-testid="slot-prompt-preview"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) onClose();
      }}
      ref={dialogRef}
    >
      <div className="skill-dialog-inner">
        <header className="skill-dialog-head">
          <span className="skill-dialog-title">
            <Eye aria-hidden="true" size={14} />
            <strong>{en ? `${slot.label} · Prompt preview` : `${slot.label}槽位 · 提示词预览`}</strong>
            {draft ? <span className="skill-source">{en ? "Includes unsaved draft" : "含未保存的草稿"}</span> : null}
          </span>
          <button aria-label={en ? "Close" : "关闭"} className="skill-dialog-close" onClick={onClose} type="button">
            <X aria-hidden="true" size={15} />
          </button>
        </header>
        <div className="prompt-preview-toolbar">
          <label>
            {en ? "Sample trigger" : "以"}
            <select aria-label={en ? "Sample trigger" : "示例触发"} className="agent-select" onChange={(event) => setTrigger(event.currentTarget.value)} value={trigger}>
              {(slot.layouts ?? []).map((layout) => <option key={layout.trigger} value={layout.trigger}>{layout.triggerLabel}</option>)}
            </select>
            {!en && "为例"}
          </label>
          <label>
            {en ? "Integration" : "联调"}
            <select
              aria-label={en ? "Integration mode" : "联调验证分支"}
              className="agent-select"
              onChange={(event) => setIntegration(event.currentTarget.value as typeof integration)}
              value={integration}
            >
              <option value="default">{en ? "Default (no integration arguments)" : "默认（未检测到联调参数）"}</option>
              <option value="mandatory">{en ? "Integration required" : "检测到联调参数（必须联调）"}</option>
              <option value="disabled">--no-integration</option>
            </select>
          </label>
          {preview ? <span>{`${routedLabel(preview)} · ${preview.chars} 字符 · 约 ${preview.approxTokens} token`}</span> : null}
          <button
            className="btn"
            disabled={!preview}
            onClick={() => {
              if (!preview) return;
              void copyText(promptTextOf(preview.segments)).then((ok) => {
                setCopied(ok ? "copied" : "failed");
                if (!ok) window.setTimeout(() => setCopied("idle"), 1500);
              });
            }}
            type="button"
          >
            {copied === "copied" ? (en ? "Copied" : "已复制") : copied === "failed" ? (en ? "Copy failed" : "复制失败") : (en ? "Copy all" : "复制全文")}
          </button>
        </div>
        <div className="skill-dialog-body prompt-preview-body" ref={bodyRef}>
          <PromptLayerLegend />
          {view?.promptLanguage && <p className="run-pref-note">
            {en ? "Output language" : "输出语言"} · {promptLanguageLabels[locale][view.promptLanguage.value]} · {promptLanguageDetail(view.promptLanguage, locale)}
          </p>}
          <p className="run-pref-note">
            {en ? "GitLab and the runtime fill in <…> placeholders. The green outline marks text from the slot binding."
              : "上下文里的 <…> 是占位符：真实任务运行时由 GitLab 与运行环境注入，不能在这里修改。只有绿色描边的槽位文本来自绑定。"}
          </p>
          {notices.length > 0 ? (
            <ul className="prompt-warning-list" data-testid="slot-prompt-preview-warnings">
              {notices.map((notice) => (
                <li key={notice}>
                  <AlertTriangle aria-hidden="true" size={12} /> {notice}
                </li>
              ))}
            </ul>
          ) : null}
          {error ? <p className="skill-dialog-error">{error}</p> : null}
          {preview ? (
            <>
              {preview.skippedBlocks.length > 0 ? (
                <p className="run-pref-note">{`已跳过：${preview.skippedBlocks.map((block) => block.id).join("、")}（被槽位绑定替换）`}</p>
              ) : null}
              {preview.skillIndex.length > 0 ? (
                <p className="run-pref-note">
                  {`技能索引：${preview.skillIndex.map((entry) => `${entry.skill}（${SKILL_INDEX_KINDS[entry.kind] ?? entry.kind}）`).join("、")}`}
                </p>
              ) : null}
              <PromptSegmentsView segments={preview.segments} testId="slot-prompt-preview-text" />
            </>
          ) : error ? null : <LoadingPanel label={en ? "Generating preview…" : "正在生成预览…"} />}
        </div>
      </div>
    </dialog>
  );
}
