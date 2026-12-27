import { Fragment, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { DiffFile } from "@ci-agent/shared";

import { ApiError } from "../../api.ts";
import { Composer, DraftNote, Thread } from "./Comments.tsx";
import {
  gapDraftsByLine,
  gapHiddenDiscussions,
  gapLinesInSelection,
  gapThreadsByLine,
  orderedGapSelection,
} from "./comments.ts";
import {
  EXPAND_STEP,
  MAX_REVEAL_LINES,
  UNAVAILABLE_TEXT,
  applyRead,
  collapseGap,
  expandRange,
  gapActions,
  gapSpec,
  initialGapState,
  remainingCount,
  remainingRange,
  revealChunks,
  revealRead,
  unavailableOf,
  visibleGapLines,
  type CollapseTarget,
  type ExpandDirection,
  type ExpandedLine,
  type GapState,
} from "./context-expand.ts";
import {
  CodeFoldButton,
  CodeFoldPill,
  ExpandedLineCode,
  FileCodeFoldContext,
  FileLayersContext,
  gapFoldRowKey,
  useDiffEnv,
} from "./DiffSection.tsx";
import { PeekSlotRow } from "./HoverViews.tsx";
import { HighlightedLine } from "./HighlightedLine.tsx";
import { Icon } from "./icons.tsx";
import { flashRow } from "./keylines.ts";
import { tip } from "./Tooltip.tsx";
import { blobUrl, filePath } from "./model.ts";
import { highlightSnippet, plainSyntax, syntaxLanguage, type SyntaxSpan } from "./syntax.ts";

/**
 * §18.9: one "N 行未改动" bar of `FileBody`, and the unchanged lines expanded
 * from it: those read downward sit above the bar (after the hunk above), those
 * read upward below it (before the hunk below). Supports bidirectional collapse,
 * following adjacent hunk folds, code-block folding, and commenting on expanded
 * unchanged lines.
 */
// ---------------------------------------------------------------------------
// §18.8.14「展开到此处」: a page-wide request the gap holding the line takes
// ---------------------------------------------------------------------------

/** Lines `first..last` (new side) of a diff file to show, then `line` to scroll to and flash. */
export interface RevealRequest {
  fileId: string;
  first: number;
  last: number;
  line: number;
}

type PendingReveal = RevealRequest & { nonce: number; signal: AbortSignal };
let pendingReveal: PendingReveal | null = null;
let revealNonce = 0;
const revealListeners = new Set<() => void>();
const subscribeReveal = (listener: () => void) => {
  revealListeners.add(listener);
  return () => {
    revealListeners.delete(listener);
  };
};
const currentReveal = () => pendingReveal;

/**
 * Asks the gap of `fileId` holding `line` to expand to `first..last` and
 * scroll there. The request waits until such a gap mounts (the files view
 * loading the file after a navigation), and is replaced by the next one.
 */
export function requestReveal(request: RevealRequest): () => void {
  const nonce = ++revealNonce;
  const controller = new AbortController();
  pendingReveal = { ...request, nonce, signal: controller.signal };
  for (const listener of revealListeners) listener();
  return () => {
    controller.abort();
    takeReveal(nonce);
  };
}

function takeReveal(nonce: number): void {
  if (pendingReveal?.nonce === nonce) pendingReveal = null;
}

/** The row showing `line` of the file's new side (a diff row or an expanded one), for scrolling and flashing. */
function rowShowing(path: string, line: number): HTMLElement | null {
  const cell = [...document.querySelectorAll<HTMLElement>("td[data-line][data-path]")].find(
    (candidate) => candidate.dataset.path === path && candidate.dataset.line === String(line),
  );
  return cell?.closest("tr") ?? null;
}

export function ContextGap({
  file,
  start,
  end,
  gapKey: providedGapKey,
  gapState: controlledState,
  onGapStateChange,
  closedAbove,
  closedBelow,
}: {
  file: DiffFile;
  start: number;
  end: number | null;
  gapKey?: string;
  gapState?: GapState;
  onGapStateChange?: (updater: (current: GapState) => GapState) => void;
  closedAbove?: string;
  closedBelow?: string;
}) {
  const env = useDiffEnv();
  const spec = gapSpec(file, start, end);
  const gapKey = providedGapKey ?? `${file.fileId}:gap-${start}-${end ?? ""}`;
  const [uncontrolledState, setUncontrolledState] = useState<GapState>(() => initialGapState(spec));
  const state = controlledState ?? uncontrolledState;
  const setState = (updater: (current: GapState) => GapState) => {
    if (onGapStateChange) onGapStateChange(updater);
    else setUncontrolledState(updater);
  };

  const reveal = useSyncExternalStore(subscribeReveal, currentReveal);
  const [revealed, setRevealed] = useState<PendingReveal | null>(null);
  const barRef = useRef<HTMLTableRowElement>(null);
  // No GitLab login (or no OAuth on this deployment): the lines route would answer 401.
  // A truncated file's tail is not offered at all (no buttons, so no reason either).
  const unavailable = spec.expandable ? (state.unavailable ?? (env.comments || env.signedIn ? null : "login")) : null;
  const split = env.mode === "split";
  const path = file.newPath ?? file.oldPath ?? "";
  const layers = useContext(FileLayersContext);
  const codeFold = useContext(FileCodeFoldContext);
  const visible = visibleGapLines(spec, state, { aboveClosed: !!closedAbove, belowClosed: !!closedBelow });
  // A folded neighbour hides already loaded rows. Count their comments but don't read them again.
  const displayed = { ...state, ...visible };
  const range = remainingRange(spec, displayed);
  const count = remainingCount(spec, displayed);
  const topSpans = useBlockSyntax(path, visible.top);
  const bottomSpans = useBlockSyntax(path, visible.bottom);

  const registerGapLines = env.registerGapLines;
  useEffect(() => {
    if (!registerGapLines) return;
    registerGapLines(gapKey, [...visible.top, ...visible.bottom]);
    return () => registerGapLines(gapKey, []);
  }, [gapKey, registerGapLines, visible.top, visible.bottom]);

  const openAdjacent = (direction: ExpandDirection) => {
    if (closedAbove && (direction !== "up" || spec.position === "end")) env.toggleFold(closedAbove, true);
    if (closedBelow && (direction !== "down" || spec.position === "start")) env.toggleFold(closedBelow, true);
  };

  const expand = async (direction: ExpandDirection) => {
    openAdjacent(direction);
    if ((direction === "down" && visible.hiddenTop) || (direction === "up" && visible.hiddenBottom)) return;
    const read = expandRange(spec, state, direction);
    if (!read || state.loading) return;
    setState((current) => ({ ...current, loading: direction }));
    try {
      const lines = await env.readLines(file.fileId, spec.side, read.start, read.end);
      setState((current) => applyRead(spec, current, direction, lines));
    } catch (error) {
      setState((current) => ({ ...current, loading: null, unavailable: unavailableOf(error instanceof ApiError ? error.status : 0) }));
    }
  };

  const collapse = (target: CollapseTarget) => {
    if (env.gapComposer?.selection.gapKey === gapKey) {
      env.closeComposer();
    }
    setState((current) => collapseGap(current, target));
  };

  // §18.8.14: a reveal for a line of this gap expands to it (in reads of 200 lines), then (once the rows are drawn) scrolls there.
  const [farLine, setFarLine] = useState<number | null>(null);
  useEffect(() => {
    if (!reveal || reveal.signal.aborted || reveal.fileId !== file.fileId || spec.side !== "new") return;
    const last = state.end ?? spec.end;
    if (reveal.line < spec.start || (last !== null && reveal.line > last)) return;
    takeReveal(reveal.nonce);
    setRevealed(reveal);
    const read = revealRead(spec, state, reveal.first, reveal.last);
    if (reveal.line < spec.start + state.top.length) openAdjacent("down");
    else if (state.end !== null && reveal.line > state.end - state.bottom.length) openAdjacent("up");
    else if (read && read !== "far") openAdjacent(read.direction);
    setFarLine(read === "far" ? reveal.line : null);
    if (!read || read === "far" || state.loading || unavailable) return;
    setState((current) => ({ ...current, loading: read.direction }));
    void (async () => {
      try {
        for (const chunk of revealChunks(read)) {
          const lines = await env.readLines(file.fileId, spec.side, chunk.start, chunk.end);
          setState((current) => ({ ...applyRead(spec, current, read.direction, lines), loading: read.direction }));
        }
        setState((current) => ({ ...current, loading: null }));
      } catch (error) {
        setState((current) => ({ ...current, loading: null, unavailable: unavailableOf(error instanceof ApiError ? error.status : 0) }));
      }
    })();
    // Only a new request starts this; the gap's own state changes do not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reveal?.nonce]);
  useEffect(() => {
    if (!revealed || state.loading) return;
    const frame = window.requestAnimationFrame(() => {
      if (revealed.signal.aborted) return;
      const row = rowShowing(filePath(file), revealed.line) ?? barRef.current;
      row?.scrollIntoView({ block: "center" });
      flashRow(row);
      setRevealed(null);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [revealed, state.loading, file]);

  const discussions = env.comments?.state.discussions ?? [];
  const drafts = env.comments?.state.drafts ?? [];
  const threadsByLine = gapThreadsByLine(file.fileId, spec.side, discussions);
  const draftsByLine = gapDraftsByLine(file.fileId, spec.side, drafts);
  const selectedLines = gapLinesInSelection(env.gapSelection ?? null, file.fileId, gapKey);
  const commentEnabled = env.controls.comment.enabled;
  const colSpan = split ? 9 : 7;

  const renderCommentBtn = (lineNum: number, beside = false) => (
    <button
      aria-label={`在第 ${lineNum} 行添加评论`}
      className={beside ? "rv-line-add rv-line-add-beside" : "rv-line-add"}
      disabled={!commentEnabled}
      onClick={(event) => {
        if (event.detail === 0) env.selectGapLine?.(file.fileId, gapKey, spec.side, lineNum, false);
      }}
      onPointerDown={(event) => {
        if (event.button !== 0 || !commentEnabled) return;
        event.preventDefault();
        env.selectGapStart?.(file.fileId, gapKey, spec.side, lineNum, false);
      }}
      title={commentEnabled ? "添加行评论（可拖选多行）" : env.controls.comment.reason}
      type="button"
    >
      +
    </button>
  );

  const renderLineNumber = (displayNum: number | undefined, anchorLine: number | undefined, sideLabel: "old" | "new") => {
    if (displayNum === undefined) return null;
    if (anchorLine === undefined || !commentEnabled || !env.selectGapStart) {
      return <span className="rv-line-number">{displayNum}</span>;
    }
    return (
      <button
        aria-label={`选择${sideLabel === "old" ? "旧" : "新"}代码第 ${displayNum} 行；拖动或按住 Shift 点击可选多行`}
        className="rv-line-select"
        onClick={(event) => {
          if (event.detail === 0) env.selectGapLine?.(file.fileId, gapKey, spec.side, anchorLine, event.shiftKey);
        }}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          env.selectGapStart?.(file.fileId, gapKey, spec.side, anchorLine, event.shiftKey);
        }}
        type="button"
      >
        {displayNum}
      </button>
    );
  };

  const rows = (lines: ExpandedLine[], spans: ReadonlyArray<SyntaxSpan[]> | null) =>
    lines.map((line, index) => {
      const anchorLine = spec.side === "old" ? line.oldLine : line.newLine;
      const foldKey = anchorLine !== undefined ? gapFoldRowKey(gapKey, spec.side, anchorLine) : undefined;
      if (foldKey && codeFold.visibility.hiddenKeys.has(foldKey)) return null;
      const foldRange = foldKey ? codeFold.visibility.startByKey.get(foldKey) : undefined;
      const isCodeFolded = foldRange !== undefined && foldKey !== undefined && codeFold.foldedBlocks.has(foldKey);

      const lineSpans = spans?.[index] ?? plainSyntax(line.text);
      // §18.8.17 a new-side line hovers like a context line; a deleted file's (old side) has colours only.
      const code = (
        <code>
          {spec.side === "new" && line.newLine !== undefined ? (
            <ExpandedLineCode line={line.newLine} spans={lineSpans} text={line.text} />
          ) : (
            <HighlightedLine spans={lineSpans} text={line.text} />
          )}
        </code>
      );
      // The split view's old column: colours only, like a context line's (§18.8.15 types sit on the new side).
      const plainCode = <code><HighlightedLine spans={lineSpans} text={line.text} /></code>;
      // §18.11.3: an expanded new-side line is a jump target too (「N ↓」 on a key line outside every hunk).
      const target = spec.side === "new" && line.newLine !== undefined ? { "data-path": filePath(file), "data-line": line.newLine } : {};
      // §18.8.17 the definition peek opens under a row with an id, like a hunk row's.
      const rowId = spec.side === "new" && line.newLine !== undefined ? gapRowDomId(file.fileId, line.newLine) : undefined;

      const isSelected = anchorLine !== undefined && selectedLines.has(anchorLine);
      const trClasses = ["rv-expanded-row"];
      if (isSelected) trClasses.push("rv-selected-code");
      if (isCodeFolded) trClasses.push("rv-code-folded-start");

      const rowThreads = anchorLine !== undefined ? (threadsByLine.get(anchorLine) ?? []) : [];
      const rowDrafts = anchorLine !== undefined ? (draftsByLine.get(anchorLine) ?? []) : [];
      const composerHere =
        anchorLine !== undefined &&
        env.gapComposer !== null &&
        env.gapComposer !== undefined &&
        env.gapComposer.selection.fileId === file.fileId &&
        env.gapComposer.selection.gapKey === gapKey &&
        orderedGapSelection(env.gapComposer.selection).end === anchorLine;
      const commentTarget = composerHere && env.gapComposer?.commentOpen ? env.composerTarget : null;
      const hasExtras = Boolean(env.comments && (commentTarget || rowThreads.length > 0 || rowDrafts.length > 0));
      const onEnter = anchorLine !== undefined ? () => env.selectGapEnter?.(file.fileId, gapKey, spec.side, anchorLine) : undefined;

      return (
        <Fragment key={`${line.oldLine ?? ""}:${line.newLine ?? ""}`}>
          <tr className={trClasses.join(" ")} id={rowId} onPointerEnter={onEnter}>
            <td className="rv-comment-gutter">
              {!split && anchorLine !== undefined ? renderCommentBtn(anchorLine) : null}
              {split && line.newLine === undefined && anchorLine !== undefined ? renderCommentBtn(anchorLine) : null}
            </td>
            {split ? (
              <>
                <td className="rv-number">
                  {renderLineNumber(line.oldLine, line.newLine === undefined ? anchorLine : undefined, "old")}
                </td>
                <td className="rv-sign" />
                <td className="rv-code-cell">
                  {line.newLine === undefined ? code : plainCode}
                  {line.newLine === undefined && isCodeFolded && foldRange ? <CodeFoldPill range={foldRange} /> : null}
                </td>
                <td className={line.newLine !== undefined ? "rv-number rv-number-commentable" : "rv-number"}>
                  {line.newLine !== undefined && anchorLine !== undefined ? renderCommentBtn(anchorLine, true) : null}
                  {renderLineNumber(line.newLine, anchorLine, "new")}
                </td>
                <td className="rv-fold-gutter">
                  {foldRange && foldKey ? <CodeFoldButton foldKey={foldKey} folded={isCodeFolded} hiddenCount={foldRange.hiddenCount} /> : null}
                </td>
                <td className="rv-sign" />
                <td className="rv-code-cell rv-split-border" {...target}>
                  {line.newLine === undefined ? null : code}
                  {line.newLine !== undefined && isCodeFolded && foldRange ? <CodeFoldPill range={foldRange} /> : null}
                </td>
              </>
            ) : (
              <>
                <td className="rv-number">{renderLineNumber(line.oldLine, anchorLine, "old")}</td>
                <td className="rv-number">{renderLineNumber(line.newLine, anchorLine, "new")}</td>
                <td className="rv-fold-gutter">
                  {foldRange && foldKey ? <CodeFoldButton foldKey={foldKey} folded={isCodeFolded} hiddenCount={foldRange.hiddenCount} /> : null}
                </td>
                <td className="rv-sign" />
                <td className="rv-code-cell" {...target}>
                  {code}
                  {isCodeFolded && foldRange ? <CodeFoldPill range={foldRange} /> : null}
                </td>
              </>
            )}
            <td className="rv-annotation-cell" />
          </tr>
          {rowId && env.hover.peekRowId === rowId ? <PeekSlotRow colSpan={colSpan} rowId={rowId} /> : null}
          {hasExtras && env.comments ? (
            <tr className="rv-thread-row">
              <td className="rv-thread-cell" colSpan={colSpan}>
                {commentTarget && env.gapComposer ? (
                  <Composer
                    buffer={env.gapComposer.buffer}
                    env={env.comments}
                    key={`${file.fileId}-${commentTarget.label}`}
                    onCancel={env.closeComposer}
                    onDone={env.closeComposer}
                    suggestion={env.suggestion}
                    target={commentTarget}
                  />
                ) : null}
                {rowThreads.map((discussion) => (
                  <Thread discussion={discussion} env={env.comments!} key={discussion.discussionId} />
                ))}
                {rowDrafts.map((draft) => (
                  <section className="rv-discussion rv-draft-discussion" key={draft.draftId}>
                    <DraftNote draft={draft} env={env.comments!} />
                  </section>
                ))}
              </td>
            </tr>
          ) : null}
        </Fragment>
      );
    });
  // §18.8.17 the type card's delegation, as on a hunk; keyboard stepping once an expanded line has a token.
  const hasTokens = spec.side === "new" && [...visible.top, ...visible.bottom].some((line) => line.newLine !== undefined && layers.tokens.has(line.newLine));

  const actions = gapActions(spec, displayed);
  const sha = spec.side === "old" ? env.baseSha : env.headSha;
  const busy = unavailable !== null || state.loading !== null;
  // The bar's text spans every column after the old line number (split: the whole row but comment + old-num).
  const textSpan = split ? 7 : 5;
  const hiddenDisc = range ? gapHiddenDiscussions(file.fileId, spec.side, range.first, range.last, discussions, drafts) : null;
  const totalVisibleExpanded = visible.top.length + visible.bottom.length;

  const revealHiddenLine = (line: number) => {
    requestReveal({ fileId: file.fileId, first: Math.max(spec.start, line - 3), last: line + 3, line });
  };

  const bar = range ? (
    <tr className="rv-context-gap" data-gap={`${file.fileId}:${spec.start}`} data-gap-end={range.last ?? ""} ref={barRef}>
      <td className="rv-comment-gutter" />
      <td className="rv-context-gap-buttons">
        {actions.map((direction) => {
          const label = actionLabel(direction, count);
          return (
            <button
              aria-disabled={busy}
              aria-label={label}
              className="rv-context-gap-button"
              disabled={busy}
              key={direction}
              onClick={() => void expand(direction)}
              {...tip(label)}
              type="button"
            >
              {state.loading === direction ? <span aria-hidden className="rv-context-gap-spinner" /> : <Icon name={`expand-${direction}`} />}
            </button>
          );
        })}
      </td>
      <td className="rv-context-gap-text" colSpan={textSpan}>
        <span className="rv-context-gap-label">
          {count === null ? (
            <>
              <span className="rv-mono">L{range.first}</span> 之后未改动
            </>
          ) : (
            <>
              {count} 行未改动 <span className="rv-mono">L{range.first}–{range.last}</span>
            </>
          )}
        </span>
        {visible.top.length > 0 ? (
          <button
            className="rv-context-gap-collapse"
            onClick={() => collapse("top")}
            type="button"
            {...tip(`向上收起已展开的 ${visible.top.length} 行未改动代码`)}
          >
            <Icon name="expand-up" />
            收起上方 {visible.top.length} 行
          </button>
        ) : null}
        {visible.bottom.length > 0 ? (
          <button
            className="rv-context-gap-collapse"
            onClick={() => collapse("bottom")}
            type="button"
            {...tip(`向下收起已展开的 ${visible.bottom.length} 行未改动代码`)}
          >
            <Icon name="expand-down" />
            收起下方 {visible.bottom.length} 行
          </button>
        ) : null}
        {hiddenDisc && hiddenDisc.firstLine !== null ? (
          <button
            className="rv-context-gap-discussion"
            onClick={() => revealHiddenLine(hiddenDisc.firstLine!)}
            type="button"
          >
            <Icon name="finding" />
            {[
              hiddenDisc.unresolved > 0 && `${hiddenDisc.unresolved} 条未解决讨论`,
              hiddenDisc.drafts > 0 && `${hiddenDisc.drafts} 条草稿`,
              hiddenDisc.resolved > 0 && `${hiddenDisc.resolved} 条讨论`,
            ].filter(Boolean).join(" · ")}
          </button>
        ) : null}
        {state.loading ? <span className="rv-sr-only" role="status">正在读取未改动的行</span> : null}
        {unavailable ? <span className="rv-context-gap-reason">{UNAVAILABLE_TEXT[unavailable]}</span> : null}
        {farLine !== null && !unavailable ? (
          <span className="rv-context-gap-reason">
            定义在 L{farLine}，离已显示的代码超过 {MAX_REVEAL_LINES} 行，未展开
            {env.projectUrl && path ? (
              <>
                {" · "}
                <a className="rv-context-gap-gitlab" href={blobUrl(env.projectUrl, sha, path, farLine)} rel="noopener noreferrer" target="_blank">
                  在 GitLab 查看 <Icon name="external" />
                </a>
              </>
            ) : null}
          </span>
        ) : null}
        {unavailable && env.projectUrl && path ? (
          <a className="rv-context-gap-gitlab" href={blobUrl(env.projectUrl, sha, path, range.first)} rel="noopener noreferrer" target="_blank">
            在 GitLab 查看 <Icon name="external" />
          </a>
        ) : null}
      </td>
    </tr>
  ) : totalVisibleExpanded > 0 ? (
    <tr className="rv-context-gap rv-context-gap-expanded" data-gap={`${file.fileId}:${spec.start}`} ref={barRef}>
      <td className="rv-comment-gutter" />
      <td className="rv-context-gap-buttons">
        <button
          aria-label={`收起已展开的 ${totalVisibleExpanded} 行未改动代码`}
          className="rv-context-gap-button"
          onClick={() => collapse("all")}
          {...tip(`收起已展开的 ${totalVisibleExpanded} 行未改动代码`)}
          type="button"
        >
          <Icon name={spec.position === "start" ? "expand-down" : "expand-up"} />
        </button>
      </td>
      <td className="rv-context-gap-text" colSpan={textSpan}>
        <button
          className="rv-context-gap-collapse"
          onClick={() => collapse("all")}
          type="button"
        >
          收起已展开的 {totalVisibleExpanded} 行未改动代码
        </button>
      </td>
    </tr>
  ) : null;

  return (
    <div
      className="rv-diff-scroll"
      {...env.hover.paneProps}
      {...(hasTokens ? { tabIndex: 0, "aria-label": `${path} 展开的未改动行；按 Enter 后用方向键查看标识符类型` } : {})}
    >
      <table aria-label={`${path}，未改动的行`} className={`rv-diff-table rv-expanded-table${env.wrap ? " rv-wrap" : ""}${split ? " rv-split-table" : ""}`}>
        <colgroup>
          <col style={{ width: 26 }} />
          {split ? (
            <>
              <col style={{ width: 40 }} />
              <col style={{ width: 18 }} />
              <col />
              <col style={{ width: 40 }} />
              <col className="rv-col-fold" style={{ width: 16 }} />
              <col style={{ width: 18 }} />
              <col />
            </>
          ) : (
            <>
              <col style={{ width: 40 }} />
              <col style={{ width: 40 }} />
              <col className="rv-col-fold" style={{ width: 16 }} />
              <col style={{ width: 18 }} />
              <col />
            </>
          )}
          <col className="rv-col-annotation" style={{ width: 168 }} />
        </colgroup>
        <tbody>
          {rows(visible.top, topSpans)}
          {bar}
          {rows(visible.bottom, bottomSpans)}
        </tbody>
      </table>
    </div>
  );
}

/** §18.8.17 the DOM id of an expanded new-side line (the peek's anchor row). */
export function gapRowDomId(fileId: string, newLine: number): string {
  return `rv-gap-row-${fileId}-${newLine}`;
}

/** The icon button's accessible name, also its tooltip. */
export function actionLabel(direction: ExpandDirection, count: number | null): string {
  if (direction === "all") return count === null ? "展开全部" : `展开全部 ${count} 行`;
  if (count === null) return direction === "up" ? "向上展开" : "向下展开";
  return `${direction === "up" ? "向上" : "向下"}展开 ${EXPAND_STEP} 行`;
}

/**
 * §18.9.5: expanded lines take the diff's Shiki colours (§18.8).
 * Each run (above or below the bar) is one contiguous text, highlighted whole;
 * plain colours until it is ready, or when the language has no grammar.
 */
function useBlockSyntax(path: string, lines: readonly ExpandedLine[]): ReadonlyArray<SyntaxSpan[]> | null {
  const text = lines.map((line) => line.text).join("\n");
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
