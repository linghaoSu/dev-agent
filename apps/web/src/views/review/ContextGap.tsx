import { Fragment, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { DiffFile } from "@ci-agent/shared";

import { ApiError } from "../../api.ts";
import {
  EXPAND_STEP,
  MAX_REVEAL_LINES,
  UNAVAILABLE_TEXT,
  applyRead,
  expandRange,
  gapActions,
  gapSpec,
  initialGapState,
  remainingCount,
  remainingRange,
  revealChunks,
  revealRead,
  unavailableOf,
  type ExpandDirection,
  type ExpandedLine,
  type GapState,
} from "./context-expand.ts";
import { ExpandedLineCode, FileLayersContext, useDiffEnv } from "./DiffSection.tsx";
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
 * read upward below it (before the hunk below). State lives here only, so it is
 * gone on another unit or a reload (§18.9.2).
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

let pendingReveal: (RevealRequest & { nonce: number }) | null = null;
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
export function requestReveal(request: RevealRequest): void {
  revealNonce += 1;
  pendingReveal = { ...request, nonce: revealNonce };
  for (const listener of revealListeners) listener();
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

export function ContextGap({ file, start, end }: { file: DiffFile; start: number; end: number | null }) {
  const env = useDiffEnv();
  const spec = gapSpec(file, start, end);
  const [state, setState] = useState<GapState>(() => initialGapState(spec));
  const reveal = useSyncExternalStore(subscribeReveal, currentReveal);
  const revealed = useRef<{ line: number; nonce: number } | null>(null);
  const barRef = useRef<HTMLTableRowElement>(null);
  // No GitLab login (or no OAuth on this deployment): the lines route would answer 401.
  // A truncated file's tail is not offered at all (no buttons, so no reason either).
  const unavailable = spec.expandable ? (state.unavailable ?? (env.comments || env.signedIn ? null : "login")) : null;
  const split = env.mode === "split";
  const path = file.newPath ?? file.oldPath ?? "";
  const range = remainingRange(spec, state);
  const count = remainingCount(spec, state);
  const layers = useContext(FileLayersContext);
  const topSpans = useBlockSyntax(path, state.top);
  const bottomSpans = useBlockSyntax(path, state.bottom);

  const expand = async (direction: ExpandDirection) => {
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

  // §18.8.14: a reveal for a line of this gap expands to it (in reads of 200 lines), then (once the rows are drawn) scrolls there.
  const [farLine, setFarLine] = useState<number | null>(null);
  useEffect(() => {
    if (!reveal || reveal.fileId !== file.fileId || spec.side !== "new") return;
    const last = state.end ?? spec.end;
    if (reveal.line < spec.start || (last !== null && reveal.line > last)) return;
    takeReveal(reveal.nonce);
    revealed.current = { line: reveal.line, nonce: reveal.nonce };
    const read = revealRead(spec, state, reveal.first, reveal.last);
    setFarLine(read === "far" ? reveal.line : null);
    if (!read || read === "far" || state.loading || unavailable) {
      // Already shown, too far to read, or not readable: scroll to what is there (the bar says why).
      setState((current) => ({ ...current }));
      return;
    }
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
    const target = revealed.current;
    if (!target || state.loading) return;
    revealed.current = null;
    const frame = window.requestAnimationFrame(() => {
      const row = rowShowing(filePath(file), target.line) ?? barRef.current;
      row?.scrollIntoView({ block: "center" });
      flashRow(row);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [state, file]);

  const rows = (lines: ExpandedLine[], spans: ReadonlyArray<SyntaxSpan[]> | null) =>
    lines.map((line, index) => {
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
      return (
      <Fragment key={`${line.oldLine ?? ""}:${line.newLine ?? ""}`}>
      <tr className="rv-expanded-row" id={rowId}>
        <td className="rv-comment-gutter" />
        {split ? (
          <>
            <td className="rv-number">{line.oldLine}</td>
            <td className="rv-sign" />
            <td className="rv-code-cell">{line.newLine === undefined ? code : plainCode}</td>
            <td className="rv-number">{line.newLine}</td>
            <td className="rv-sign" />
            <td className="rv-code-cell rv-split-border" {...target}>{line.newLine === undefined ? null : code}</td>
          </>
        ) : (
          <>
            <td className="rv-number">{line.oldLine}</td>
            <td className="rv-number">{line.newLine}</td>
            <td className="rv-sign" />
            <td className="rv-code-cell" {...target}>{code}</td>
          </>
        )}
        <td className="rv-annotation-cell" />
      </tr>
      {rowId && env.hover.peekRowId === rowId ? <PeekSlotRow colSpan={split ? 8 : 6} rowId={rowId} /> : null}
      </Fragment>
      );
    });
  // §18.8.17 the type card's delegation, as on a hunk; keyboard stepping once an expanded line has a token.
  const hasTokens = spec.side === "new" && [...state.top, ...state.bottom].some((line) => line.newLine !== undefined && layers.tokens.has(line.newLine));

  const actions = gapActions(spec, state);
  const sha = spec.side === "old" ? env.baseSha : env.headSha;
  const busy = unavailable !== null || state.loading !== null;
  // The bar's text spans every column after the old line number (split: the whole row but that column).
  const textSpan = split ? 6 : 4;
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
              <col style={{ width: 18 }} />
              <col />
            </>
          ) : (
            <>
              <col style={{ width: 40 }} />
              <col style={{ width: 40 }} />
              <col style={{ width: 18 }} />
              <col />
            </>
          )}
          <col className="rv-col-annotation" style={{ width: 168 }} />
        </colgroup>
        <tbody>
          {rows(state.top, topSpans)}
          {bar}
          {rows(state.bottom, bottomSpans)}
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
 * §18.9.5: expanded lines take the diff's Shiki colours (§18.8), never hover.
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
