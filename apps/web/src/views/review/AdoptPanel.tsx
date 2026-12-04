import { useEffect, useRef, type Dispatch, type SetStateAction } from "react";
import type { ReviewViewFindingDiscussion } from "@ci-agent/shared";

import { useModalDialog } from "./Dialogs.tsx";
import { Icon } from "./icons.tsx";
import { ADOPT_ITEM_MAX, findingLinks, isDraftSelected, type AdoptDraft, type AdoptGroup, type ControlState } from "./model.ts";

/**
 * §6.3 batch adoption: every non-approve unit's suggestion items, grouped by
 * unit, all selected by default and editable one by one, plus an optional
 * summary. Submitting is gated by `capabilities.adopt` alone.
 */
export function AdoptPanel({
  open,
  focusUnitId,
  groups,
  drafts,
  setDrafts,
  summary,
  setSummary,
  submit,
  submitting,
  discussions,
  onSubmit,
  onClose,
}: {
  open: boolean;
  focusUnitId: string | null;
  groups: AdoptGroup[];
  drafts: AdoptDraft[];
  setDrafts: Dispatch<SetStateAction<AdoptDraft[]>>;
  summary: string;
  setSummary: (summary: string) => void;
  submit: ControlState;
  submitting: boolean;
  discussions: ReviewViewFindingDiscussion[] | undefined;
  onSubmit: () => void;
  onClose: () => void;
}) {
  const ref = useModalDialog(open, onClose);
  const bodyRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const selected = drafts.filter(isDraftSelected).length;

  useEffect(() => {
    if (!open) return;
    titleRef.current?.focus({ preventScroll: true });
    const frame = window.requestAnimationFrame(() => {
      const body = bodyRef.current;
      if (!body) return;
      // The first group sits right under the summary; keep the summary in view for it.
      const group = focusUnitId ? body.querySelector<HTMLElement>(`[data-adopt-unit="${CSS.escape(focusUnitId)}"]`) : null;
      const isFirst = group === body.querySelector("[data-adopt-unit]");
      body.scrollTop = group && !isFirst ? group.offsetTop - body.offsetTop - 18 : 0;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, focusUnitId]);

  const update = (itemId: string, patch: Partial<AdoptDraft>) =>
    setDrafts((current) => current.map((draft) => (draft.itemId === itemId ? { ...draft, ...patch } : draft)));

  return (
    <dialog aria-labelledby="rv-adopt-title" className="rv-adopt-dialog" ref={ref}>
      <div className="rv-dialog-head">
        <div className="rv-adopt-heading">
          <h2 id="rv-adopt-title" ref={titleRef} tabIndex={-1}>
            批量采纳建议
          </h2>
          <p>
            {drafts.length} 条建议 · {groups.length} 个单元
          </p>
        </div>
        <button aria-label="关闭批量采纳面板" className="rv-icon-btn" onClick={() => ref.current?.close()} type="button">
          <Icon name="close" />
        </button>
      </div>
      <div className="rv-adopt-body" ref={bodyRef}>
        <label className="rv-field-label" htmlFor="rv-adopt-summary">
          总述<span>选填</span>
        </label>
        <textarea
          autoComplete="off"
          id="rv-adopt-summary"
          maxLength={ADOPT_ITEM_MAX}
          name="summary"
          onChange={(event) => setSummary(event.currentTarget.value)}
          placeholder="补充你希望作者优先处理的问题…"
          value={summary}
        />
        <div className="rv-selection-tools">
          <button onClick={() => setDrafts((current) => current.map((draft) => ({ ...draft, selected: true })))} type="button">
            全选
          </button>
          <button onClick={() => setDrafts((current) => current.map((draft) => ({ ...draft, selected: false })))} type="button">
            取消全选
          </button>
          <span>默认全选，可逐条编辑</span>
        </div>
        {groups.map(({ unit, items }) => (
          <section className={unit.unitId === focusUnitId ? "rv-adopt-unit rv-focus-unit" : "rv-adopt-unit"} data-adopt-unit={unit.unitId} key={unit.unitId}>
            <div className="rv-adopt-unit-head">
              <h3>{unit.title}</h3>
              <span>{items.length} 条建议</span>
            </div>
            {items.map((item) => {
              const draft = drafts.find((entry) => entry.itemId === item.itemId);
              if (!draft) return null;
              const modified = draft.text !== draft.original;
              const links = findingLinks(item, discussions);
              return (
                <div className="rv-adopt-item" key={item.itemId}>
                  <label aria-label={`选择建议 ${item.itemId}`}>
                    <input
                      aria-label={`选择建议 ${item.itemId}`}
                      checked={isDraftSelected(draft)}
                      onChange={(event) => update(item.itemId, { selected: event.currentTarget.checked })}
                      type="checkbox"
                    />
                  </label>
                  <div className="rv-item-content">
                    <textarea
                      aria-label={`编辑 ${unit.title} 的建议 ${item.itemId}`}
                      autoComplete="off"
                      maxLength={ADOPT_ITEM_MAX}
                      name={item.itemId}
                      onChange={(event) => update(item.itemId, { text: event.currentTarget.value })}
                      value={draft.text}
                    />
                    <div className="rv-item-footer">
                      {links.map((link) => (
                        <a href={link.noteUrl} key={link.discussionId} rel="noopener noreferrer" target="_blank">
                          关联讨论 #{link.findingIndex + 1}
                          <Icon name="external" />
                        </a>
                      ))}
                      {modified ? (
                        <>
                          <span className="rv-edited">已修改</span>
                          <button className="rv-restore" onClick={() => update(item.itemId, { text: draft.original })} type="button">
                            还原
                          </button>
                        </>
                      ) : null}
                      <span className="rv-item-length">
                        {draft.text.length}/{ADOPT_ITEM_MAX}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
          </section>
        ))}
      </div>
      <div className="rv-adopt-footer">
        <p>
          <Icon name="finding" />
          将以你的 GitLab 身份在 MR 上发一条评论
          {!submit.enabled && submit.reason ? <span className="rv-demo-tag">{submit.reason}</span> : null}
        </p>
        <div className="rv-adopt-footer-actions">
          <button className="rv-btn rv-ghost" onClick={() => ref.current?.close()} type="button">
            取消
          </button>
          <span aria-live="polite" className="rv-selected-number">
            已选 {selected} / {drafts.length} 条
          </span>
          <button
            className="rv-btn rv-primary"
            disabled={!submit.enabled || submitting}
            onClick={onSubmit}
            title={submit.enabled ? undefined : submit.reason}
            type="button"
          >
            {submitting ? "提交中…" : "采纳并发表评论"} <Icon name="arrow" />
          </button>
        </div>
      </div>
    </dialog>
  );
}
