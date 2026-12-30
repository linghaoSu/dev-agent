import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { hunkLines, type DiffFile, type DiffHunk } from "@ci-agent/shared";

import { ApiError } from "../../api.ts";
import { applyRead, expandRange, gapSpec, initialGapState, remainingCount, remainingRange, UNAVAILABLE_TEXT, unavailableOf, type ContextGapSpec, type ExpandDirection, type ExpandedLine, type GapState, EXPAND_ALL_MAX } from "./context-expand.ts";
import { ExpandedLineCode, FileLayersContext, FileLayersScope, PreviewLineCode, useDiffEnv, useOptionalDiffEnv } from "./DiffSection.tsx";
import { HighlightedLine } from "./HighlightedLine.tsx";
import { cardPosition } from "./hover.ts";
import { Icon } from "./icons.tsx";
import { MAX_REMEMBERED_LINES, backOf, isBackShortcut, isForwardShortcut, pendingReopen, rememberJump, rememberReviewAnchor, requestReopen, subscribeReopen, takeReopen, type ExpandedGap, type JumpReturn } from "./jump-back.ts";
import { trackJumpPosition } from "./layout.ts";
import { cardGaps, moveCardRows, moveSeenHunks, movedFromElsewhere, otherChanges, type MoveGroup } from "./move-preview.ts";
import { filePath } from "./model.ts";
import { filesSearch } from "./navigation.ts";
import { highlightSnippet, plainSyntax, syntaxLanguage, type SyntaxSpan } from "./syntax.ts";
import { tip } from "./Tooltip.tsx";
import type { MoveTarget } from "./trivia.ts";

const OPEN_DELAY = 300;
const CLOSE_DELAY = 150;
/** §13.11 the card's width, and how many context rows show above the move when it opens. */
const CARD_WIDTH = 720;
const LEAD_ROWS = 4;

const baseName = (path: string) => path.split("/").pop() ?? path;

/**
 * A "⇄" marker or a 移动到 / 移动自 badge: a link to the other side that, on
 * hover (or Enter / Space, which pins it), previews the other hunk with the
 * move marked and offers 已看 (prototypes review-view-move-hover,
 * review-view-move-context). A click still jumps there; §13.11 the jump
 * records where the reader was so the「← 返回」bar, Back and Alt+← return
 * here and reopen the card. No `title` or §18.10 tooltip: the card's own
 * heading names the other side, and a hint box would sit on top of it.
 */
export function MoveTrigger({
  id,
  selfHunkId,
  selfLine,
  target,
  group,
  direction,
  className,
  label,
  children,
}: {
  /** Stable across renders and pages: which card to reopen on the way back. */
  id: string;
  selfHunkId: string;
  /** This side's line the「← 返回」bar names. */
  selfLine: number;
  target: MoveTarget;
  /** §13.11 the partial move the trigger stands for; absent for a whole moved hunk. */
  group?: MoveGroup;
  direction: "to" | "from";
  className: string;
  label: string;
  children: ReactNode;
}) {
  const env = useOptionalDiffEnv();
  const [open, setOpen] = useState<{ pinned: boolean; codeScroll: number | null; expanded?: Record<string, ExpandedGap> } | null>(null);
  const anchor = useRef<HTMLAnchorElement>(null);
  const codeScroll = useRef<number | null>(null);
  // §13.11 what the open card has read around the hunk, so a jump and back reopens it the same.
  const expanded = useRef<Record<string, ExpandedGap>>({});
  const timer = useRef(0);
  const clear = () => window.clearTimeout(timer.current);
  const later = (action: () => void, delay: number) => {
    clear();
    timer.current = window.setTimeout(action, delay);
  };
  useEffect(() => clear, []);
  const enter = () => {
    if (!open) later(() => setOpen({ pinned: false, codeScroll: null }), OPEN_DELAY);
    else clear();
  };
  const leave = () => {
    if (!open?.pinned) later(() => setOpen(null), CLOSE_DELAY);
    else clear();
  };
  const close = useCallback((refocus: boolean) => {
    window.clearTimeout(timer.current);
    setOpen(null);
    if (refocus) anchor.current?.focus({ preventScroll: true });
  }, []);
  const pin = useCallback(() => setOpen((current) => (current && !current.pinned ? { ...current, pinned: true } : current)), []);

  // §13.11 back from a jump: the page asks the trigger that owned the open card to reopen it.
  const reopen = useSyncExternalStore(subscribeReopen, pendingReopen, pendingReopen);
  useEffect(() => {
    if (reopen?.id !== id) return;
    const card = takeReopen(id);
    if (card) setOpen({ pinned: true, codeScroll: card.codeScroll, ...(card.expanded ? { expanded: card.expanded } : {}) });
  }, [id, reopen]);

  const selfPath = env?.index.hunkById.get(selfHunkId)?.file;
  const back = { rvBack: { label: `${baseName(selfPath ? filePath(selfPath) : "")}:${selfLine}` } };
  const to = `${filesSearch(target.fileId, target.hunkId)}&side=${target.side}&line=${target.line}`;
  const rememberedCard = () => {
    const gaps = expanded.current;
    const lines = Object.values(gaps).reduce((sum, gap) => sum + gap.top.length + gap.bottom.length, 0);
    // Too much to keep in the history entry: reopen folded, at the move (a stale scroll would land elsewhere).
    if (lines > MAX_REMEMBERED_LINES) return { id, codeScroll: -1 };
    return { id, codeScroll: codeScroll.current ?? 0, ...(lines > 0 ? { expanded: gaps } : {}) };
  };
  const jump = () => {
    rememberJump({
      scrollTop: env?.scrollRoot.current?.scrollTop ?? 0,
      card: open ? rememberedCard() : null,
    });
    close(false);
  };
  return (
    <>
      <Link
        aria-expanded={open !== null}
        aria-haspopup="dialog"
        aria-label={label}
        className={className}
        onClick={jump}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            clear();
            setOpen({ pinned: true, codeScroll: null });
          } else if (event.key === "Escape" && open) {
            event.preventDefault();
            close(true);
          }
        }}
        onPointerEnter={enter}
        onPointerLeave={leave}
        ref={anchor}
        state={back}
        to={to}
      >
        {children}
      </Link>
      {open ? (
        <MovePreviewCard
          anchor={anchor}
          codeScroll={codeScroll}
          direction={direction}
          expanded={expanded}
          initialExpanded={open.expanded ?? null}
          group={group ?? null}
          initialScroll={open.codeScroll}
          jump={{ to, state: back, onClick: jump }}
          onClose={close}
          onPin={pin}
          onPointerEnter={clear}
          onPointerLeave={leave}
          pinned={open.pinned}
          selfHunkId={selfHunkId}
          target={target}
        />
      ) : null}
    </>
  );
}

/** Elements a press may land on without closing a pinned move card: the type card, the peeks, tooltips it opens. */
const CARD_FAMILY = ".rv-hover-card,.rv-def-peek,.rv-tooltip";

function MovePreviewCard({
  anchor,
  selfHunkId,
  target,
  group,
  direction,
  pinned,
  initialScroll,
  codeScroll,
  expanded,
  initialExpanded,
  jump,
  onClose,
  onPin,
  onPointerEnter,
  onPointerLeave,
}: {
  anchor: React.RefObject<HTMLAnchorElement>;
  selfHunkId: string;
  target: MoveTarget;
  group: MoveGroup | null;
  direction: "to" | "from";
  pinned: boolean;
  initialScroll: number | null;
  codeScroll: React.MutableRefObject<number | null>;
  expanded: React.MutableRefObject<Record<string, ExpandedGap>>;
  initialExpanded: Record<string, ExpandedGap> | null;
  jump: { to: string; state: unknown; onClick: () => void };
  onClose: (refocus: boolean) => void;
  onPin: () => void;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
}) {
  const env = useDiffEnv();
  const card = useRef<HTMLElement>(null);
  const checkbox = useRef<HTMLInputElement>(null);
  const located = env.index.hunkById.get(target.hunkId);
  const [loaded, setLoaded] = useState<DiffHunk | null>(null);
  const inline = located && hunkLines(located.hunk).length > 0 ? located.hunk : null;
  const hunk = inline ?? loaded;
  useEffect(() => {
    if (inline || !located) return;
    let live = true;
    // §13.4: the other file's lines may not be on the page yet.
    void env.lazy.ensure(located.file.fileId).then(
      (hunks) => {
        if (live) setLoaded(hunks.find((candidate) => candidate.hunkId === target.hunkId) ?? null);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [env.lazy, inline, located, target.hunkId]);

  const [placement, setPlacement] = useState<{ left: number; top: number; width: number } | null>(null);
  const place = useCallback(() => {
    const element = card.current;
    const box = anchor.current?.getBoundingClientRect();
    if (!element || !box) return;
    const area = env.scrollRoot.current?.getBoundingClientRect();
    const viewport = { width: window.innerWidth, top: area?.top ?? 0, bottom: Math.min(window.innerHeight - 88, area?.bottom ?? window.innerHeight) };
    const position = cardPosition(box, CARD_WIDTH, element.getBoundingClientRect().height, viewport);
    setPlacement((previous) => (previous && previous.left === position.left && previous.top === position.top && previous.width === position.width ? previous : position));
  }, [anchor, env.scrollRoot]);
  useLayoutEffect(place);
  useEffect(() => {
    const main = env.scrollRoot.current;
    const onScroll = () => window.requestAnimationFrame(place);
    main?.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      main?.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
    };
  }, [env.scrollRoot, place]);
  // Once placed (it is hidden until then, and a hidden box cannot take focus).
  const placed = placement !== null;
  useEffect(() => {
    if (pinned && hunk && placed && !card.current?.contains(document.activeElement)) checkbox.current?.focus({ preventScroll: true });
    // Only when it first shows pinned with its lines: not on every later pin (a scroll in the code).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hunk, placed]);
  // Esc closes a pinned card from anywhere (focus may have left with a re-rendered button), once no type card is open.
  useEffect(() => {
    if (!pinned) return;
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (card.current?.contains(document.activeElement)) return; // the card's own handler
      if (document.querySelector(".rv-hover-card:not(.rv-move-card),.rv-def-peek")) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("input,textarea,[contenteditable=true],[role=dialog]")) return;
      onClose(false);
    };
    document.addEventListener("keydown", keydown);
    return () => document.removeEventListener("keydown", keydown);
  }, [onClose, pinned]);
  // A pinned card closes on a press anywhere else, as the type card does — but not in the type card or a peek it opened.
  useEffect(() => {
    if (!pinned) return;
    const away = (event: PointerEvent) => {
      const node = event.target as Node;
      if (card.current?.contains(node) || anchor.current?.contains(node)) return;
      if (node instanceof Element && node.closest(CARD_FAMILY)) return;
      onClose(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [anchor, onClose, pinned]);

  const self = env.index.hunkById.get(selfHunkId)?.hunk;
  const selfLined = self && hunkLines(self).length > 0 ? self : selfHunkId;
  const owner = env.index.unitByHunkId.get(target.hunkId);
  const number = owner ? env.numbers.get(owner.unitId) : undefined;
  const ids = hunk ? moveSeenHunks(selfLined, hunk) : [selfHunkId];
  const linked = ids.length === 2;
  const others = hunk ? otherChanges(hunk, selfLined) : 0;
  const selfSeen = env.viewed.has(selfHunkId);
  const otherSeen = env.viewed.has(target.hunkId);
  const checked = linked ? selfSeen && otherSeen : selfSeen;
  const title = direction === "to" ? "移动到" : "移动自";

  // Outside the diff table, so none of its row and cell rules reach the card; still inside `.review-view` for its tokens.
  const host = anchor.current?.closest(".review-view") ?? document.body;
  return createPortal(
    <section
      aria-label={`${title} ${target.label}`}
      className="rv-hover-card rv-move-card"
      onFocus={onPin}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        // Esc closes the type card first (it listens on the document, after this).
        if (document.querySelector(".rv-hover-card:not(.rv-move-card)")) return;
        event.preventDefault();
        onClose(true);
      }}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      ref={card}
      role="dialog"
      style={placement ? { left: placement.left, top: placement.top, width: placement.width } : { visibility: "hidden" }}
    >
      <header className="rv-move-card-head">
        <div>
          <strong>{title}</strong>
          <span className="rv-mono">{target.label}</span>
        </div>
        {owner ? (
          <span className="rv-move-card-unit">
            单元 {number ?? ""} · {owner.title}
          </span>
        ) : null}
        <button aria-label="关闭移动预览" className="rv-move-card-close" onClick={() => onClose(true)} type="button">
          <Icon name="close" />
        </button>
      </header>
      {hunk && located ? (
        <FileLayersScope file={located.file}>
          <MoveCardCode
            codeScroll={codeScroll}
            file={located.file}
            group={group}
            hunk={hunk}
            expanded={expanded}
            initialExpanded={initialExpanded}
            initialScroll={initialScroll}
            onPin={onPin}
            placed={placed}
            selfHunkId={selfHunkId}
            target={target}
          />
        </FileLayersScope>
      ) : (
        <p className="rv-move-card-loading">正在读取…</p>
      )}
      <div className="rv-move-card-seen">
        <label>
          <input
            checked={checked}
            disabled={!env.viewedEditable || !hunk}
            onChange={(event) => {
              env.toggleViewed(ids, event.currentTarget.checked);
              // Ticking folds this hunk (§15.1.7), which takes the marker and this card with it:
              // keep the keyboard on the hunk's own 已看 box.
              const own = selfHunkId;
              window.requestAnimationFrame(() => document.getElementById(`rv-hunk-${own}`)?.querySelector<HTMLInputElement>(".rv-hunk-seen input")?.focus({ preventScroll: true }));
            }}
            ref={checkbox}
            type="checkbox"
          />
          {linked ? "两边一起标为已看" : "标为已看"}
        </label>
        <span className="rv-move-card-state">
          本侧 {selfSeen ? "已看" : "未看"} · 对方 {otherSeen ? "已看" : "未看"}
        </span>
      </div>
      {hunk && movedFromElsewhere(hunk, selfHunkId) ? (
        <p className="rv-move-card-hint">对方 hunk 还有从其他位置移来的代码，需要单独看</p>
      ) : !linked && others > 0 ? (
        <p className="rv-move-card-hint">对方 hunk 另有 {others} 行不是从这里移来的改动，需要单独看</p>
      ) : null}
      <footer className="rv-hover-footer">
        {pinned ? (
          <span className="rv-move-card-pinned">
            <Icon name="pin" />
            已钉住
          </span>
        ) : (
          <span className="rv-move-card-pin-hint">在卡片里滚动或展开会自动钉住</span>
        )}
        <Link onClick={jump.onClick} state={jump.state} to={jump.to}>
          跳到那里 <Icon name="arrow" />
        </Link>
      </footer>
    </section>,
    host,
  );
}

/** §13.11 an unchanged run beside the other hunk, as the card expands it: toward the hunk only. */
interface CardGap {
  spec: ContextGapSpec;
  where: "above" | "below";
  /** Another hunk sits at the far end of the gap. */
  hunkBeyond: boolean;
}

/**
 * §13.11 the card's code: the whole other hunk (both line numbers, the
 * diff's red / green), the move marked — moved lines with a bar and a deeper
 * fill, the lines edited on the way with the bar only — and the unchanged
 * code around it expandable as in §18.9. It scrolls on its own; opening
 * scrolls the move to near its top. Every line hovers like the diff's.
 */
function MoveCardCode({
  file,
  hunk,
  selfHunkId,
  target,
  group,
  initialScroll,
  codeScroll,
  expanded,
  initialExpanded,
  onPin,
  placed,
}: {
  file: DiffFile;
  hunk: DiffHunk;
  selfHunkId: string;
  target: MoveTarget;
  group: MoveGroup | null;
  initialScroll: number | null;
  codeScroll: React.MutableRefObject<number | null>;
  expanded: React.MutableRefObject<Record<string, ExpandedGap>>;
  /** Lines read before a jump, restored with the card (§13.11). */
  initialExpanded: Record<string, ExpandedGap> | null;
  onPin: () => void;
  /** The card has its final width: lines wrap as they will, so offsets hold. */
  placed: boolean;
}) {
  const env = useDiffEnv();
  const layers = useContext(FileLayersContext);
  const code = useRef<HTMLDivElement>(null);
  const { rows, focus } = moveCardRows(hunk, selfHunkId, group);
  const path = filePath(file);
  const spans = useBlockSyntax(path, rows.map((row) => row.line.text));
  const gaps = cardGaps(file, hunk.hunkId);
  const gapList: CardGap[] = [];
  if (gaps?.above) gapList.push({ spec: gapSpec(file, gaps.above.start, gaps.above.end), where: "above", hunkBeyond: gaps.hunkAbove });
  if (gaps?.below) gapList.push({ spec: gapSpec(file, gaps.below.start, gaps.below.end), where: "below", hunkBeyond: gaps.hunkBelow });
  const [states, setStates] = useState<Record<string, GapState>>(() =>
    Object.fromEntries(
      gapList.map((gap) => {
        const read = initialExpanded?.[gap.where];
        return [gap.where, read ? { ...initialGapState(gap.spec), top: read.top, bottom: read.bottom, end: read.end } : initialGapState(gap.spec)];
      }),
    ),
  );
  useEffect(() => {
    expanded.current = Object.fromEntries(Object.entries(states).map(([where, state]) => [where, { top: state.top, bottom: state.bottom, end: state.end }]));
  }, [expanded, states]);
  // Rows read above the hunk push it down: keep what the reader was looking at in place.
  const keepFromBottom = useRef<number | null>(null);
  const unavailableUp = env.comments || env.signedIn ? null : ("login" as const);

  const focusRow = () => code.current?.querySelector<HTMLElement>(`[data-move-row="${focus}"]`);
  const toMove = (behavior: ScrollBehavior) => {
    const element = code.current;
    const row = focusRow();
    if (!element || !row) return;
    element.scrollTo({ top: Math.max(0, row.offsetTop - LEAD_ROWS * row.offsetHeight), behavior });
  };
  const scrolled = useRef(false);
  useLayoutEffect(() => {
    const element = code.current;
    if (!element || !placed || scrolled.current) return;
    scrolled.current = true;
    if (initialScroll !== null && initialScroll >= 0) element.scrollTop = initialScroll;
    else toMove("auto");
    codeScroll.current = element.scrollTop;
    // Once, when the placed card first shows its code.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [placed]);
  useLayoutEffect(() => {
    const element = code.current;
    if (!element || keepFromBottom.current === null) return;
    element.scrollTop = element.scrollHeight - keepFromBottom.current;
    keepFromBottom.current = null;
    codeScroll.current = element.scrollTop;
  }, [states, codeScroll]);

  const expand = async (gap: CardGap, direction: ExpandDirection) => {
    onPin();
    const state = states[gap.where] ?? initialGapState(gap.spec);
    const read = expandRange(gap.spec, state, direction);
    if (!read || state.loading) return;
    setStates((current) => ({ ...current, [gap.where]: { ...state, loading: direction } }));
    try {
      const lines = await env.readLines(file.fileId, gap.spec.side, read.start, read.end);
      if (gap.where === "above" && code.current) keepFromBottom.current = code.current.scrollHeight - code.current.scrollTop;
      setStates((current) => ({ ...current, [gap.where]: applyRead(gap.spec, current[gap.where] ?? state, direction, lines) }));
    } catch (error) {
      setStates((current) => ({ ...current, [gap.where]: { ...(current[gap.where] ?? state), loading: null, unavailable: unavailableOf(error instanceof ApiError ? error.status : 0) } }));
    }
  };

  const gapRows = (gap: CardGap) => {
    const state = states[gap.where] ?? initialGapState(gap.spec);
    const count = remainingCount(gap.spec, state);
    const range = remainingRange(gap.spec, state);
    const unavailable = gap.spec.expandable ? (state.unavailable ?? unavailableUp) : null;
    // Toward the hunk only: above grows upward from the hunk, below downward; at most 60 left reads them all.
    const direction: ExpandDirection | null = !range || !gap.spec.expandable ? null : count !== null && count <= EXPAND_ALL_MAX ? "all" : gap.where === "above" ? "up" : "down";
    const label = direction === "all" ? `展开全部 ${count} 行` : direction === "up" ? "向上展开 20 行" : "向下展开 20 行";
    const bar = range ? (
      <tr className="rv-move-card-gap" key={`${gap.where}-bar`}>
        <td className="rv-move-card-gap-buttons" colSpan={2}>
          {direction ? (
            <button
              aria-label={label}
              className="rv-context-gap-button"
              disabled={unavailable !== null || state.loading !== null}
              onClick={() => void expand(gap, direction)}
              type="button"
              {...tip(label)}
            >
              {state.loading ? <span aria-hidden className="rv-context-gap-spinner" /> : <Icon name={`expand-${direction}`} />}
            </button>
          ) : null}
        </td>
        <td />
        <td className="rv-move-card-gap-text">
          {count === null ? `L${range.first} 之后未改动` : `${count} 行未改动 L${range.first}–${range.last}`}
          {unavailable ? <span className="rv-move-card-gap-reason"> · {UNAVAILABLE_TEXT[unavailable]}</span> : null}
        </td>
      </tr>
    ) : gap.hunkBeyond ? (
      <tr className="rv-move-card-gap" key={`${gap.where}-bar`}>
        <td colSpan={3} />
        <td className="rv-move-card-gap-text">{gap.where === "above" ? "上方紧接另一处改动" : "下方紧接另一处改动"}</td>
      </tr>
    ) : null;
    return { state, bar };
  };
  const above = gapList.find((gap) => gap.where === "above");
  const below = gapList.find((gap) => gap.where === "below");
  const aboveRows = above ? gapRows(above) : null;
  const belowRows = below ? gapRows(below) : null;
  const expandedRows = (gap: CardGap | undefined, lines: ExpandedLine[]) => (gap ? <ExpandedRows gap={gap} lines={lines} path={path} /> : null);

  // Counted on the other side: the badge counts this side's lines, the strip what the card marks there.
  const movedCount = rows.filter((row) => row.role === "moved").length;
  const edited = rows.filter((row) => row.role === "edited" && row.line.kind !== "context" && row.line.text.trim() !== "").length;
  const side = group?.side ?? target.side;
  const hunkFirst = side === "old" ? hunk.oldStart : hunk.newStart;
  const hunkLast = hunkFirst + (side === "old" ? hunk.oldLines : hunk.newLines) - 1;
  const span = group ? (group.otherFirst === group.otherLast ? `L${group.otherFirst}` : `L${group.otherFirst}–L${group.otherLast}`) : null;
  const hasTokens = layers.tokens.size > 0 || layers.oldTokens.size > 0;
  return (
    <>
      <div className="rv-move-card-strip">
        <span className="rv-move-card-key" aria-hidden />
        <span>
          对方 hunk L{hunkFirst}–L{hunkLast} · {span ? `移动的 ${span} 已标出：` : "移动的行已标出："}
          {movedCount} 行原样{edited > 0 ? `、${edited} 行有改动` : ""}
        </span>
        <button className="rv-move-card-recenter" onClick={() => toMove("smooth")} type="button">
          回到移动的行
        </button>
      </div>
      <div
        className="rv-move-card-code"
        onPointerDown={onPin}
        onScroll={(event) => {
          codeScroll.current = event.currentTarget.scrollTop;
        }}
        onWheel={onPin}
        ref={code}
        {...env.hover.paneProps}
        onKeyDown={(event) => {
          onPin();
          env.hover.paneProps.onKeyDown?.(event);
        }}
        onPointerOver={(event) => {
          // Hovering a type in the card pins it, so moving onto the type card does not close this one.
          if (event.target instanceof Element && event.target.closest(".rv-tok,.rv-ptok")) onPin();
          env.hover.paneProps.onPointerOver?.(event);
        }}
        {...(hasTokens ? { tabIndex: 0, "aria-label": `${path} 的代码；按 Enter 后用方向键查看标识符类型` } : {})}
      >
        <table className="rv-move-card-lines">
          <colgroup>
            <col style={{ width: 44 }} />
            <col style={{ width: 44 }} />
            <col style={{ width: 16 }} />
            <col />
          </colgroup>
          <tbody>
            {expandedRows(above, aboveRows?.state.top ?? [])}
            {aboveRows?.bar}
            {expandedRows(above, aboveRows?.state.bottom ?? [])}
            {rows.map((row, index) => {
              const { line } = row;
              const tone = line.kind === "add" ? "rv-add" : line.kind === "del" ? "rv-del" : "";
              const classes = [tone, row.role === "moved" ? "rv-move-card-moved" : row.role === "edited" ? "rv-move-card-edited" : "", index === focus ? "rv-move-card-focus" : ""].filter(Boolean).join(" ");
              return (
                <tr className={classes || undefined} data-move-row={index} key={`${line.kind}:${line.oldLine ?? ""}:${line.newLine ?? ""}`}>
                  <td className="rv-number">{line.oldLine}</td>
                  <td className="rv-number">{line.newLine}</td>
                  <td className="rv-sign">{line.kind === "add" ? "+" : line.kind === "del" ? "−" : ""}</td>
                  <td className="rv-code-cell">
                    <code>
                      <PreviewLineCode line={line} spans={spans?.[index] ?? plainSyntax(line.text)} />
                    </code>
                  </td>
                </tr>
              );
            })}
            {expandedRows(below, belowRows?.state.top ?? [])}
            {belowRows?.bar}
            {expandedRows(below, belowRows?.state.bottom ?? [])}
          </tbody>
        </table>
      </div>
    </>
  );
}

/** Unchanged lines read into the card: both numbers, hovering on the new side (§18.8.17). */
function ExpandedRows({ gap, lines, path }: { gap: CardGap; lines: ExpandedLine[]; path: string }) {
  const spans = useBlockSyntax(path, lines.map((line) => line.text));
  return (
    <>
      {lines.map((line, index) => {
        const lineSpans = spans?.[index] ?? plainSyntax(line.text);
        return (
          <tr className="rv-move-card-expanded" key={`${gap.where}:${line.oldLine ?? ""}:${line.newLine ?? ""}`}>
            <td className="rv-number">{line.oldLine}</td>
            <td className="rv-number">{line.newLine}</td>
            <td className="rv-sign" />
            <td className="rv-code-cell">
              <code>
                {gap.spec.side === "new" && line.newLine !== undefined ? (
                  <ExpandedLineCode line={line.newLine} spans={lineSpans} text={line.text} />
                ) : (
                  <HighlightedLine spans={lineSpans} text={line.text} />
                )}
              </code>
            </td>
          </tr>
        );
      })}
    </>
  );
}

/** Lines as one text in the diff's Shiki colours; plain until ready. */
function useBlockSyntax(path: string, texts: readonly string[]): ReadonlyArray<SyntaxSpan[]> | null {
  const text = texts.join("\n");
  const lang = syntaxLanguage(path);
  const [result, setResult] = useState<{ text: string; spans: SyntaxSpan[][] | null } | null>(null);
  useEffect(() => {
    if (!lang || text === "") return;
    let live = true;
    void highlightSnippet(text, lang).then((spans) => {
      if (live) setResult({ text, spans });
    });
    return () => {
      live = false;
    };
  }, [lang, text]);
  return result?.text === text ? result.spans : null;
}

// ---------------------------------------------------------------------------
// §13.11「← 返回」: the bar on the page a jump landed on
// ---------------------------------------------------------------------------

/**
 * Centred at the top of the main area while the current history entry was
 * reached by a jump from a move card or badge. The bar, Back and Alt+← all
 * go back one entry; the page there restores its scroll and reopens the card
 * (`useJumpRestore`). × hides the bar for this entry.
 */
export function JumpReturnBar({ canForward, scope }: { canForward: boolean; scope: string }) {
  const location = useLocation();
  const navigate = useNavigate();
  const back = backOf(location.state, scope);
  const [hidden, setHidden] = useState<string | null>(null);
  const shown = back !== null && hidden !== location.key;
  useEffect(() => {
    if (!back && !canForward) return;
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const step = back && isBackShortcut(event) ? -1 : canForward && isForwardShortcut(event) ? 1 : 0;
      if (!step) return;
      const target = event.target instanceof Element ? event.target : null;
      // Text fields keep Alt+← (word jump); the type card and the peeks use it to go up a level.
      if (target?.closest("input,textarea,select,[contenteditable=true],.rv-hover-card,.rv-def-peek")) return;
      event.preventDefault();
      navigate(step);
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [back, canForward, navigate]);
  if (!shown) return null;
  return (
    <div className="rv-jump-back" role="navigation" aria-label="跳转返回">
      <div className="rv-jump-back-pill">
        <button className="rv-jump-back-button" onClick={() => navigate(-1)} type="button">
          <Icon name="back" />
          返回 <span className="rv-mono">{back.label}</span>
        </button>
        <kbd>Alt+←</kbd>
        <button aria-label="收起返回提示" className="rv-jump-back-close" onClick={() => setHidden(location.key)} type="button">
          <Icon name="close" />
        </button>
      </div>
    </div>
  );
}

/**
 * §13.11 on the entry a jump left: once per arrival, put the main area back
 * where the reader was (the route target holds its own scroll meanwhile) and
 * ask the trigger that owned the open card to reopen it.
 */
export function useJumpRestore(mainRef: React.RefObject<HTMLElement>, jumpReturn: JumpReturn | null, key: string, scope: string) {
  const latest = useRef(jumpReturn);
  latest.current = jumpReturn;
  const pending = jumpReturn !== null;
  // A file or version link leaves the current history entry before React can
  // unmount the thread. Remember the visible discussion, never its contents.
  const saveDiscussion = useCallback(() => {
    const main = mainRef.current;
    if (!main) return;
    const bounds = main.getBoundingClientRect();
    const discussion = [...main.querySelectorAll<HTMLElement>("[data-discussion]")].find(item => {
      // Reading a hidden thread's bounds forces layout inside the closed details.
      if (item.closest("details:not([open])")) return false;
      const rect = item.getBoundingClientRect();
      return rect.height > 0 && rect.bottom > bounds.top && rect.top < bounds.bottom;
    });
    if (discussion) rememberReviewAnchor(main, discussion, scope);
  }, [mainRef, scope]);
  useEffect(() => {
    const save = (event: MouseEvent) => {
      if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
      if (!link || link.target === "_blank" || link.origin !== window.location.origin ||
          !link.pathname.startsWith("/reviews/") || !link.closest(".review-view")) return;
      saveDiscussion();
    };
    document.addEventListener("click", save, true);
    return () => document.removeEventListener("click", save, true);
  }, [saveDiscussion]);
  useEffect(() => {
    if (!pending) return;
    let second = 0;
    let observer: MutationObserver | undefined;
    let stopTracking: (() => void) | undefined;
    let timeout = 0;
    const stop = () => {
      observer?.disconnect();
      window.clearTimeout(timeout);
      window.removeEventListener("wheel", stop);
      window.removeEventListener("pointerdown", stop);
      window.removeEventListener("keydown", stop);
    };
    // Two frames: the page draws the restored route first (unit, folds), then the scroll fits it.
    const first = window.requestAnimationFrame(() => {
      second = window.requestAnimationFrame(() => {
        const entry = latest.current;
        if (!entry) return;
        const main = mainRef.current;
        if (main) main.scrollTop = entry.scrollTop;
        requestReopen(entry.card);
        const anchor = entry.anchor;
        if (!main || !anchor) return;
        const locate = () => {
          const attribute = anchor.kind === "token" ? "data-tok" : "data-discussion";
          const target = main.querySelector<HTMLElement>(`[${attribute}="${CSS.escape(anchor.id)}"]`);
          if (!target) return;
          if (anchor.line && target.closest<HTMLElement>("code[data-number]")?.dataset.number !== anchor.line) return;
          const outdated = target.closest<HTMLDetailsElement>(".rv-outdated-section");
          if (outdated) outdated.open = true;
          if (!target.getClientRects().length) return;
          stop();
          const align = () => {
            main.scrollTop += target.getBoundingClientRect().top - main.getBoundingClientRect().top - anchor.offset;
          };
          align();
          stopTracking = trackJumpPosition(main, target, align);
          if (anchor.kind === "token") target.focus({ preventScroll: true });
        };
        // The matching file or its comments can arrive after the route.
        observer = new MutationObserver(locate);
        observer.observe(main, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-tok"] });
        timeout = window.setTimeout(stop, 10_000);
        window.addEventListener("wheel", stop, { passive: true });
        window.addEventListener("pointerdown", stop);
        window.addEventListener("keydown", stop);
        locate();
      });
    });
    return () => {
      window.cancelAnimationFrame(first);
      window.cancelAnimationFrame(second);
      stop();
      stopTracking?.();
    };
  }, [key, pending, mainRef, scope]);
  return saveDiscussion;
}
