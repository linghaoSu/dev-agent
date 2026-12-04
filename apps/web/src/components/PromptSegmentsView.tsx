import { PROMPT_LAYER_LABELS, type PromptSegment } from "@ci-agent/shared";

import type { PreviewSegmentView } from "../api.ts";

function sourceLabel(source: NonNullable<PreviewSegmentView["source"]>): string {
  const layer = source.scopeKind === "system" ? "系统层" : source.scopeKind === "group" ? `group ${source.scopeRef ?? ""}` : "本项目";
  return source.draft ? `${layer}（草稿，未保存）` : layer;
}

/** A segment's text with its placeholders boxed, so a reader can tell runtime facts from fixed text. */
function SegmentText({ segment }: { segment: PreviewSegmentView }) {
  const placeholders = segment.placeholders ?? [];
  if (placeholders.length === 0) return <>{segment.text}</>;
  const parts: Array<string | { text: string; key: number }> = [];
  let cursor = 0;
  for (const placeholder of placeholders) {
    if (placeholder.offset < cursor) continue;
    parts.push(segment.text.slice(cursor, placeholder.offset));
    parts.push({ text: segment.text.slice(placeholder.offset, placeholder.offset + placeholder.length), key: placeholder.offset });
    cursor = placeholder.offset + placeholder.length;
  }
  parts.push(segment.text.slice(cursor));
  return (
    <>
      {parts.map((part, index) => typeof part === "string"
        ? part
        : <span className="prompt-placeholder" key={`p-${part.key}-${index}`} title="运行时由 GitLab 注入，不能在此修改">{part.text}</span>)}
    </>
  );
}

/**
 * A whole prompt, one span per segment, coloured by layer (contract grey,
 * context blue, methodology green, skill index amber). The text is the
 * literal prompt: copying the `<pre>` copies exactly what the agent gets, so
 * the per-block tags are rendered with `user-select: none` and only for the
 * editable slot text. Shared by the binding preview and the task provenance
 * panel (slot-prompt-preview-plan Q9).
 */
export function PromptSegmentsView({ segments, testId }: { segments: readonly (PromptSegment | PreviewSegmentView)[]; testId?: string }) {
  return (
    <pre className="prompt-segments" data-testid={testId}>
      {segments.map((segment, index) => {
        if (segment.layer === "separator") return segment.text;
        const view = segment as PreviewSegmentView;
        const title = `${PROMPT_LAYER_LABELS[segment.layer]} · ${view.label ?? segment.blockId ?? ""}${segment.blockId ? ` (${segment.blockId})` : ""}`;
        return (
          <span
            className={`prompt-segment prompt-layer-${segment.layer}${view.editable ? " editable" : ""}`}
            data-block={segment.blockId ?? undefined}
            key={`${index}-${segment.blockId}`}
            title={title}
          >
            <SegmentText segment={view} />
            {view.editable ? (
              <span className="prompt-segment-tag">{`✎ 槽位文本${view.source ? `：来自${sourceLabel(view.source)}` : ""}`}</span>
            ) : null}
          </span>
        );
      })}
    </pre>
  );
}

/** Copies the prompt as sent: the segments' text only, no tags. */
export function promptTextOf(segments: readonly PromptSegment[]): string {
  return segments.map((segment) => segment.text).join("");
}
