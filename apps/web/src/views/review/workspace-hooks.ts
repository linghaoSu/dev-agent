import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { hunkLines, type DiffHunk } from "@ci-agent/shared";

import type { ComposerTarget } from "./Comments.tsx";
import {
  createCommentBuffer,
  anchorLabel,
  anchorLineCount,
  dragTo,
  extendGapSelection,
  extendLineSelection,
  gapSelectionAnchor,
  gapSuggestionBlock,
  orderedGapSelection,
  orderedSelection,
  rowDomId,
  selectionAnchor,
  suggestionBlock,
  type GapLineSelection,
  type LineSelection,
} from "./comments.ts";
import type { ExpandedLine } from "./context-expand.ts";
import type { ComposerState, GapComposerState } from "./DiffSection.tsx";
import type { LazyLines } from "./hooks.ts";
import { flashRow } from "./keylines.ts";
import { jumpOffset } from "./layout.ts";
import { fileWithLines, lazyStatus } from "./lazy.ts";
import { filePath, type ReviewIndex } from "./model.ts";
import type { ReviewRoute } from "./navigation.ts";
import { isFolded, refRowIndex } from "./trivia.ts";

/**
 * Line selection and the new-comment composer (§13.5, §13.8): pointer-down
 * on a line number or「＋」starts a drag inside one hunk (or expanded context
 * gap), pointer-up opens the composer right under the selection; Shift extends
 * the open selection. The composer keeps its text when the selection moves.
 */
export function useLineComposer(index: ReviewIndex, omitted: boolean, lazy: LazyLines, canComment: boolean) {
  const [composer, setComposer] = useState<ComposerState | null>(null);
  const [dragging, setDragging] = useState<LineSelection | null>(null);
  const [gapComposer, setGapComposer] = useState<GapComposerState | null>(null);
  const [gapDragging, setGapDragging] = useState<GapLineSelection | null>(null);
  const gapLinesRef = useRef<Map<string, readonly ExpandedLine[]>>(new Map());

  const registerGapLines = useCallback((gapKey: string, lines: readonly ExpandedLine[]) => {
    if (lines.length === 0) gapLinesRef.current.delete(gapKey);
    else gapLinesRef.current.set(gapKey, lines);
  }, []);

  const openComposer = useCallback(
    (selection: LineSelection) => {
      setGapComposer(null);
      setComposer((previous) => ({
        selection: orderedSelection(selection),
        fileId: index.hunkById.get(selection.hunkId)?.file.fileId ?? "",
        buffer: previous?.buffer ?? createCommentBuffer(),
        commentOpen: previous?.commentOpen || canComment,
      }));
    },
    [canComment, index],
  );
  const openGapComposer = useCallback(
    (selection: GapLineSelection) => {
      setComposer(null);
      setGapComposer((previous) => ({
        selection: orderedGapSelection(selection),
        fileId: selection.fileId,
        buffer: previous?.buffer ?? createCommentBuffer(),
        commentOpen: previous?.commentOpen || canComment,
      }));
    },
    [canComment],
  );
  const extended = useCallback(
    (hunkId: string, row: number, extend: boolean, side?: "old" | "new", questionSide?: "old" | "new") =>
      extendLineSelection(composer?.selection, hunkId, row, extend, side, questionSide),
    [composer],
  );
  const selectStart = useCallback(
    (hunkId: string, row: number, extend: boolean, side?: "old" | "new", questionSide?: "old" | "new") => {
      if (extend && composer?.selection.hunkId === hunkId) openComposer(extended(hunkId, row, true, side, questionSide));
      else setDragging(extended(hunkId, row, false, side, questionSide));
    },
    [composer, extended, openComposer],
  );
  const selectLine = useCallback((hunkId: string, row: number, extend: boolean, side?: "old" | "new", questionSide?: "old" | "new") =>
    openComposer(extended(hunkId, row, extend, side, questionSide)), [extended, openComposer]);

  const selectGapStart = useCallback(
    (fileId: string, gapKey: string, side: "old" | "new", line: number, extend: boolean) => {
      if (extend && gapComposer?.selection.fileId === fileId && gapComposer.selection.gapKey === gapKey && gapComposer.selection.side === side) {
        openGapComposer(extendGapSelection(gapComposer.selection, fileId, gapKey, side, line, true));
      } else {
        setGapDragging(extendGapSelection(undefined, fileId, gapKey, side, line, false));
      }
    },
    [gapComposer, openGapComposer],
  );
  const selectGapLine = useCallback(
    (fileId: string, gapKey: string, side: "old" | "new", line: number, extend: boolean) =>
      openGapComposer(extendGapSelection(gapComposer?.selection, fileId, gapKey, side, line, extend)),
    [gapComposer, openGapComposer],
  );
  const selectGapEnter = useCallback(
    (fileId: string, gapKey: string, side: "old" | "new", line: number) =>
      setGapDragging((current) => {
        if (!current || current.fileId !== fileId || current.gapKey !== gapKey || current.side !== side || current.end === line) return current;
        return { ...current, end: line };
      }),
    [],
  );

  useEffect(() => {
    if (!dragging) return;
    const finish = () => {
      openComposer(dragging);
      setDragging(null);
    };
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    return () => {
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
    };
  }, [dragging, openComposer]);

  useEffect(() => {
    if (!gapDragging) return;
    const finish = () => {
      openGapComposer(gapDragging);
      setGapDragging(null);
    };
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    return () => {
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
    };
  }, [gapDragging, openGapComposer]);

  /** A hunk with its lines (the fetched ones in lazy mode); undefined while they are missing. */
  const linedHunk = useCallback(
    (hunkId: string): DiffHunk | undefined => {
      const located = index.hunkById.get(hunkId);
      if (!located) return undefined;
      return fileWithLines(located.file, omitted, lazy.state)?.hunks.find((hunk) => hunk.hunkId === hunkId);
    },
    [index, lazy.state, omitted],
  );
  /** The pointer entered a row (stacked) or one column of it (split, `side`) during a drag. */
  const selectEnter = useCallback(
    (hunkId: string, row: number, side?: "old" | "new") =>
      setDragging((current) => {
        const hunk = current ? linedHunk(hunkId) : undefined;
        return current && hunk ? dragTo(hunk, current, hunkId, row, side) : current;
      }),
    [linedHunk],
  );
  const { composerTarget, questionTarget } = useMemo(() => {
    if (gapComposer) {
      let file: ReviewIndex["hunkById"] extends Map<string, { file: infer F }> ? F | undefined : never;
      for (const ref of index.hunkById.values()) {
        if (ref.file.fileId === gapComposer.fileId) {
          file = ref.file;
          break;
        }
      }
      if (!file) return { composerTarget: null, questionTarget: null };
      const anchor = gapSelectionAnchor(gapComposer.selection);
      const { start, end } = orderedGapSelection(gapComposer.selection);
      const target: ComposerTarget = {
        anchor,
        fileId: file.fileId,
        label: anchorLabel(filePath(file), anchor),
        lineCount: end - start + 1,
      };
      return { composerTarget: target, questionTarget: null };
    }
    const hunk = composer ? linedHunk(composer.selection.hunkId) : undefined;
    const located = composer ? index.hunkById.get(composer.selection.hunkId) : undefined;
    if (!composer || !hunk || !located) return { composerTarget: null, questionTarget: null };
    const target = (preferSide: boolean): ComposerTarget | null => {
      const anchor = selectionAnchor(hunk, composer.selection, preferSide);
      if (!anchor) return null;
      const name = preferSide && anchor.side === "old" ? located.file.oldPath ?? filePath(located.file) : filePath(located.file);
      return { anchor, fileId: located.file.fileId, label: anchorLabel(name, anchor), lineCount: anchorLineCount(hunk, anchor) };
    };
    return { composerTarget: target(false), questionTarget: target(true) };
  }, [composer, gapComposer, index, linedHunk]);
  /** §13.8-7:「插入建议」fetches the file's lines first when they are not here yet. */
  const suggestion = useCallback(async () => {
    if (!composerTarget) return null;
    const { anchor, fileId } = composerTarget;
    if (!anchor.hunkId) {
      const gapLines = gapComposer ? gapLinesRef.current.get(gapComposer.selection.gapKey) : undefined;
      return gapLines ? gapSuggestionBlock(gapLines, anchor) : null;
    }
    const present = linedHunk(anchor.hunkId);
    const hunk = present && hunkLines(present).length > 0 ? present : (await lazy.ensure(fileId)).find((candidate) => candidate.hunkId === anchor.hunkId);
    return hunk ? suggestionBlock(hunk, anchor) : null;
  }, [composerTarget, gapComposer, lazy, linedHunk]);

  return {
    composer,
    gapComposer,
    composerTarget,
    questionTarget,
    dragging,
    gapDragging,
    selectStart,
    selectLine,
    selectEnter,
    selectGapStart,
    selectGapLine,
    selectGapEnter,
    registerGapLines,
    suggestion,
    linedHunk,
    closeComposer: useCallback(() => {
      setComposer(null);
      setGapComposer(null);
    }, []),
  };
}

/** §13.3: whitespace / format hunks start folded; the reader's expansions. */
export function useTriviaFolds() {
  const [expandedTrivia, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const toggleTrivia = useCallback(
    (hunkId: string) =>
      setExpanded((current) => {
        const next = new Set(current);
        if (next.has(hunkId)) next.delete(hunkId);
        else next.add(hunkId);
        return next;
      }),
    [],
  );
  const expandTrivia = useCallback((hunkId: string) => setExpanded((current) => (current.has(hunkId) ? current : new Set([...current, hunkId]))), []);
  return { expandedTrivia, toggleTrivia, expandTrivia };
}

/**
 * Scrolls the main area to what the URL names: `?hunk=` (and `&side=&line=`
 * from a move badge) or `?view=files&file=`; the top otherwise. A folded
 * target hunk is unfolded first — its trivia fold, and (§15.1.7) a fold of the
 * hunk or its file, which opens as an override; in lazy mode the target file is fetched and
 * the scroll repeats once its lines arrive. Returns the target file's id.
 */
export function useRouteTarget({
  mainRef,
  index,
  route,
  searchParams,
  unitId,
  omitted,
  lazy,
  linedHunk,
  expandedTrivia,
  expandTrivia,
  foldClosed,
  openFold,
  holdScroll = false,
}: {
  mainRef: RefObject<HTMLElement>;
  index: ReviewIndex;
  route: ReviewRoute;
  searchParams: URLSearchParams;
  unitId: string | undefined;
  omitted: boolean;
  lazy: LazyLines;
  linedHunk: (hunkId: string) => DiffHunk | undefined;
  expandedTrivia: ReadonlySet<string>;
  expandTrivia: (hunkId: string) => void;
  /** §15.1.7: whether the target hunk or file is folded now, and how to open them. */
  foldClosed: (hunkId: string | null, fileId: string | null) => boolean;
  openFold: (hunkId: string | null, fileId: string | null) => void;
  /** §13.11 back from a jump: the page restores the reader's own scroll, so the target does not scroll. */
  holdScroll?: boolean;
}): string | null {
  const targetHunk = route.view === "files" ? route.hunkId : searchParams.get("hunk");
  const targetFile = route.view === "files" ? route.fileId : null;
  const targetSide = searchParams.get("side") === "old" ? "old" : "new";
  const targetLine = Number(searchParams.get("line")) || null;
  const targetFileId = targetHunk ? (index.hunkById.get(targetHunk)?.file.fileId ?? null) : targetFile;
  const targetStatus = targetFileId ? lazyStatus(lazy.state, targetFileId) : "loaded";
  const folded = Boolean(targetHunk && index.hunkById.get(targetHunk) && isFolded(index.hunkById.get(targetHunk)!.hunk, expandedTrivia));
  const knownHunk = targetHunk && index.hunkById.has(targetHunk) ? targetHunk : null;
  const closed = Boolean((knownHunk || targetFileId) && foldClosed(knownHunk, targetFileId));
  // A target is opened once per navigation: folding it by hand afterwards (the button,「已看」,
  // 「折叠已看」) must stick, and unfolding it again must not jump back to it.
  // §18.13.5: a group page is a navigation of its own — moving to the next group starts at its top (!219 review).
  const groupId = route.view === "group" ? route.groupId : "";
  const targetKey = `${route.view}|${groupId}|${unitId ?? ""}|${targetHunk ?? ""}|${targetFile ?? ""}|${targetSide}|${targetLine ?? ""}`;
  const fold = useRef({ seenKey: null as string | null, awaiting: false, closed });

  useEffect(() => {
    const isNew = fold.current.seenKey !== targetKey;
    fold.current.seenKey = targetKey;
    const closedChanged = fold.current.closed !== closed;
    fold.current.closed = closed;
    if (holdScroll) return;
    if (closed) {
      if (isNew) {
        fold.current.awaiting = true;
        openFold(knownHunk, targetFileId);
      }
      return;
    }
    // Same target, folded or unfolded by hand: leave the scroll where the reader is.
    if (!isNew && closedChanged && !fold.current.awaiting) return;
    fold.current.awaiting = false;
    if (folded && targetHunk) {
      expandTrivia(targetHunk);
      return;
    }
    let stopTracking: (() => void) | undefined;
    const frame = window.requestAnimationFrame(() => {
      const main = mainRef.current;
      if (!main) return;
      let element: HTMLElement | null = null;
      if (targetHunk && targetLine) {
        const hunk = linedHunk(targetHunk);
        const row = hunk ? refRowIndex(hunk, targetSide, targetLine) : -1;
        if (hunk && row >= 0) element = rowElement(rowDomId(targetHunk, hunkLines(hunk)[row]!));
      }
      element ??= targetHunk ? document.getElementById(`rv-hunk-${targetHunk}`) : null;
      element ??= targetFileId ? document.getElementById(`rv-file-${targetFileId}`) : null;
      if (!element) {
        main.scrollTo({ top: 0 });
        return;
      }
      const target = element;
      const align = () => {
        main.scrollTop += target.getBoundingClientRect().top - main.getBoundingClientRect().top - 16 - jumpOffset(main, target);
      };
      align();
      if (targetLine) flashRow(element);
      // Late discussions and line wrapping can push a linked row below the viewport.
      const content = targetLine && target.closest(".rv-main-inner");
      if (!content) return;
      const input = new AbortController();
      const observer = new ResizeObserver(() => {
        if (main.contains(target)) align();
      });
      stopTracking = () => {
        observer.disconnect();
        input.abort();
      };
      observer.observe(content);
      for (const event of ["wheel", "pointerdown", "keydown"]) {
        window.addEventListener(event, stopTracking, { passive: true, capture: true, signal: input.signal });
      }
    });
    return () => {
      window.cancelAnimationFrame(frame);
      stopTracking?.();
    };
    // Only a new target, its lines arriving or its unfolding scroll again — not every lazy-state change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route.view, unitId, targetHunk, targetFile, targetLine, targetSide, targetStatus, folded, closed, targetKey]);

  const { need } = lazy;
  useEffect(() => {
    if (targetFileId && omitted && targetStatus === "idle") need(targetFileId);
  }, [need, omitted, targetFileId, targetStatus]);

  return targetFileId;
}

/**
 * A row by its DOM id; in the split view a deleted line paired with an added
 * one shares the added line's row, which carries the deleted line's id as
 * `data-old-row` (§18.8.15: 「跳到定义」 to an old declaration lands there).
 */
export function rowElement(id: string, doc: Pick<Document, "getElementById" | "querySelector"> = document): HTMLElement | null {
  return doc.getElementById(id) ?? doc.querySelector<HTMLElement>(`[data-old-row="${id.replace(/["\\]/g, "\\$&")}"]`);
}
