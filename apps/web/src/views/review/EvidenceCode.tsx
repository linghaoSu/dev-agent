/**
 * §18.14.9 (docs/design/review-view-design.md) a `source` evidence's code:
 *
 *   - `EvidenceHoverLayer`: hovering (or focusing) an evidence chip or a
 *     narrative claim (`[data-evidence-id]`) for 300 ms shows a read-only
 *     preview beside it — the cited lines with 3 either side, the cited ones
 *     barred, the diff's colours where the file is in it;
 *   - `EvidenceCodeDialog`: a click opens the code in a dialog — scrollable,
 *     20 more lines either way, the path to copy,「在 diff 中打开」/
 *     「打开来源」, ← / → through the group's evidence. Its words hover like
 *     the definition peek's whole file (§18.8.19 lookup cards: drill-down,
 *     「查看定义」/「查看引用」, which open the definition panel inside the
 *     dialog). The cards render inside the <dialog> (the top layer).
 *
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { DiffHunk, ReviewViewDefinitionSource, ReviewViewFindingDiscussion, ReviewViewHoverFile, ReviewViewHoverSummary, ReviewViewReferences, VerifiedEvidence } from "@ci-agent/shared";

import type { ReviewViewDefinitionRequest } from "../../api.ts";
import type { ReviewViewBackend } from "./backend.ts";
import { CopyPathButton } from "./CopyButton.tsx";
import { DefinitionPeek, PEEK_MAX_LINE_CHARS, usePeekSyntax } from "./DefinitionPeek.tsx";
import { useModalDialog } from "./Dialogs.tsx";
import {
  citedAdditions,
  citedPath,
  citedRange,
  evidenceRows,
  expandRange,
  EVIDENCE_ANCHOR_PREFIX,
  isSourceEvidence,
  serverAnchor,
  sliceAnswer,
  previewRows,
  type EvidenceRow,
  type SourceEvidenceEntry,
} from "./evidence-source.ts";
import { HighlightedLine } from "./HighlightedLine.tsx";
import { CardCode, DrillHeader, lookupSource } from "./HoverViews.tsx";
import { Icon } from "./icons.tsx";
import { blobUrl } from "./model.ts";
import { usePeekLookup, type LookupCaller, type LookupChainEntry } from "./PeekLookup.tsx";
import type { PeekTab } from "./peek.ts";
import { plainSyntax } from "./syntax.ts";
import { tip } from "./Tooltip.tsx";

const PREVIEW_OPEN_MS = 300;
const PREVIEW_CLOSE_MS = 150;
const PREVIEW_WIDTH = 480;

export type EvidenceSourceBackend = Pick<ReviewViewBackend, "evidenceSource" | "file" | "lookup" | "componentDoc"> & { question?: Map<string, EvidenceRead | Promise<EvidenceRead>> };

// ---------------------------------------------------------------------------
// Data: the cited source (and the file's hunks), cached per view and evidence
// ---------------------------------------------------------------------------

/** The cited file at the head; for a diff file its hunks and (§18.14.9) its stored hover slice. */
interface EvidenceRead {
  source: ReviewViewDefinitionSource;
  hunks: DiffHunk[] | null;
  slice: ReviewViewHoverFile | null;
}

type Read = { state: "loading" } | ({ state: "ready" } & EvidenceRead) | { state: "error"; message: string };

const reads = new Map<string, Promise<EvidenceRead>>();
const CACHE_LIMIT = 100;

function readEvidence(backend: EvidenceSourceBackend, viewId: string, evidenceId: string) {
  // Private reads only live inside the authorized, open chat. Share both the
  // in-flight request and its result with the dialog, never the public cache.
  const key = backend.question ? evidenceId : `${viewId}|${evidenceId}`;
  const cache = backend.question ?? reads;
  const hit = cache.get(key);
  if (hit) return hit;
  const read: Promise<EvidenceRead> = backend.evidenceSource(evidenceId).then(async (source) => {
    const file = source.side === "new" && source.fileId ? await backend.file(source.fileId).catch(() => null) : null;
    const result = { source, hunks: file?.hunks ?? null, slice: file?.hover && file.hover.tokens.length > 0 ? file.hover : null };
    if (backend.question && backend.question.get(key) === read) backend.question.set(key, result);
    return result;
  });
  read.catch(() => { if (cache.get(key) === read) cache.delete(key); });
  cache.set(key, read);
  while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  return read;
}

function messageOf(error: unknown): string {
  const status = (error as { status?: unknown } | null)?.status;
  if (status === 404) return "读取失败：GitLab 返回 404（文件已不存在或没有权限）";
  if (status === 413) return "文件超过 5 MB，无法预览";
  if (status === 401) return "读取失败：需要用 GitLab 登录";
  return error instanceof Error && error.message ? `读取失败：${error.message}` : "读取失败：网络错误";
}

function useEvidenceRead(backend: EvidenceSourceBackend, viewId: string, evidenceId: string | null): [Read, (next: (source: ReviewViewDefinitionSource) => ReviewViewDefinitionSource) => void, () => void] {
  const [read, setRead] = useState<Read>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  useLayoutEffect(() => {
    if (!evidenceId) { setRead({ state: "loading" }); return; }
    const result = readEvidence(backend, viewId, evidenceId);
    if (!(result instanceof Promise)) {
      setRead({ state: "ready", ...result });
      return;
    }
    let live = true;
    setRead({ state: "loading" });
    result.then(
      (value) => live && setRead({ state: "ready", ...value }),
      (error: unknown) => live && setRead({ state: "error", message: messageOf(error) }),
    );
    return () => {
      live = false;
    };
  }, [backend, viewId, evidenceId, attempt]);
  const update = useCallback((next: (source: ReviewViewDefinitionSource) => ReviewViewDefinitionSource) => {
    setRead((current) => (current.state === "ready" ? { ...current, source: next(current.source) } : current));
  }, []);
  return [read, update, () => setAttempt((count) => count + 1)];
}

/**
 * §18.14.9 lookups in the dialog: in the evidence's file (`evidence|…`), a
 * word a stored token covers answers from the view's slice — the diff's own
 * card, drill-down and component docs — and any other word asks the session
 * at the server's anchor; `tok|…` anchors (a stored token's definition) go to
 * the server as `{ token: … }`, the rest as issued.
 */
function useEvidenceCaller(lookup: EvidenceSourceBackend["lookup"], source: ReviewViewDefinitionSource | null, slice: ReviewViewHoverFile | null): LookupCaller {
  const latest = useRef({ lookup, source, slice });
  latest.current = { lookup, source, slice };
  return useCallback<LookupCaller>(async (request) => {
    const { lookup: ask, source: file, slice: stored } = latest.current;
    const at = "lookup" in request.at ? request.at.lookup : undefined;
    if (at === undefined) return ask(request);
    if (!at.startsWith(EVIDENCE_ANCHOR_PREFIX)) return ask({ ...request, at: serverAnchor(at) });
    if (stored && file?.fileId && request.kind === "quickinfo" && request.col !== undefined) {
      const answer = sliceAnswer(stored, file.fileId, request.line, request.col);
      if (answer) return { httpStatus: 200, body: answer };
    }
    if (!file?.at) return { httpStatus: 200, body: { status: "none" } };
    return ask({ ...request, at: { lookup: file.at } });
  }, []);
}

// ---------------------------------------------------------------------------
// The rows
// ---------------------------------------------------------------------------

function EvidenceTable({ source, rows, twoColumns, live }: { source: ReviewViewDefinitionSource; rows: readonly EvidenceRow[]; twoColumns: boolean; live: boolean }) {
  const spans = usePeekSyntax(source);
  return (
    <table className="rv-def-peek-table rv-ev-table" translate="no">
      <tbody>
        {rows.map((row, position) => {
          const shown = row.text.length > PEEK_MAX_LINE_CHARS ? `${row.text.slice(0, PEEK_MAX_LINE_CHARS)}…` : row.text;
          const colored = row.index !== undefined && spans && row.index >= spans.from ? spans.spans[row.index - spans.from] : undefined;
          return (
            <tr
              className={`rv-ev-row rv-ev-${row.kind}${row.cited ? " rv-ev-cited" : ""}`}
              // §18.8.19 a new-side row's words look up at the head (deleted lines are not in that file).
              data-line={live && row.newLine !== undefined ? row.newLine : undefined}
              key={position}
            >
              {twoColumns ? <td className="rv-def-peek-number rv-ev-old">{row.oldLine ?? ""}</td> : null}
              <td className="rv-def-peek-number">{row.newLine ?? ""}</td>
              {twoColumns ? (
                <td aria-hidden="true" className="rv-ev-sign">
                  {row.kind === "add" ? "+" : row.kind === "del" ? "−" : ""}
                </td>
              ) : null}
              <td className="rv-def-peek-text">
                <code>
                  <HighlightedLine spans={colored ?? plainSyntax(shown)} text={shown} />
                </code>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function Verification({ evidence }: { evidence: VerifiedEvidence }) {
  return evidence.verification === "unverified" ? (
    <span className="rv-ev-verify rv-warn">
      <Icon name="warning" /> 未核实
    </span>
  ) : (
    <span className="rv-ev-verify rv-ok">
      <Icon name="check" /> 服务端已核实
    </span>
  );
}

function PlaceTag({ inDiff, additions, side }: { inDiff: boolean; additions: number; side?: "old" | "new" | undefined }) {
  if (side === "old") return <span className="rv-ev-tag">{inDiff ? "diff 内" : "diff 外"} · base</span>;
  if (!inDiff) return <span className="rv-ev-tag">{side ? "diff 外 · head" : "diff 外"}</span>;
  return <span className="rv-ev-tag rv-ev-in">{additions > 0 ? `diff 内 · 新增 ${additions} 行` : "diff 内"}</span>;
}

// ---------------------------------------------------------------------------
// The hover preview
// ---------------------------------------------------------------------------

interface PreviewTarget {
  evidence: SourceEvidenceEntry;
  anchor: HTMLElement;
}

/**
 * Hovering or focusing an evidence trigger (`[data-evidence-id]` of a source
 * evidence) shows its preview; none on a touch screen (a tap opens the dialog),
 * none while a dialog is open.
 */
export function EvidenceHoverLayer({ backend, viewId, evidenceById, onOpen }: {
  backend: EvidenceSourceBackend; viewId: string; evidenceById: ReadonlyMap<string, VerifiedEvidence>;
  onOpen?: (id: string) => void;
}) {
  const [target, setTarget] = useState<PreviewTarget | null>(null);
  const targetRef = useRef<PreviewTarget | null>(null);
  targetRef.current = target;
  const evidenceRef = useRef(evidenceById);
  evidenceRef.current = evidenceById;
  const boxRef = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);

  useEffect(() => {
    if (!backend.question && typeof window.matchMedia === "function" && !window.matchMedia("(hover: hover)").matches) return;
    let openTimer: number | undefined;
    let closeTimer: number | undefined;
    const triggerOf = (node: EventTarget | null): { anchor: HTMLElement; evidence: SourceEvidenceEntry } | null => {
      const anchor = node instanceof Element ? node.closest<HTMLElement>("[data-evidence-id]") : null;
      const evidence = anchor ? evidenceRef.current.get(anchor.dataset.evidenceId!) : undefined;
      return anchor && isSourceEvidence(evidence) ? { anchor, evidence } : null;
    };
    const hide = () => {
      window.clearTimeout(openTimer);
      window.clearTimeout(closeTimer);
      setTarget(null);
    };
    const show = (next: PreviewTarget, delay: number) => {
      window.clearTimeout(closeTimer);
      closeTimer = undefined;
      window.clearTimeout(openTimer);
      if (targetRef.current?.anchor === next.anchor) return;
      if (backend.question) setTarget(null);
      openTimer = window.setTimeout(() => {
        if (!next.anchor.isConnected || document.querySelector(next.anchor.closest(".rv-question-dialog") ? "dialog[open]:not(.rv-question-dialog)" : "dialog[open]")) return;
        setTarget(next);
      }, delay);
    };
    const hideSoon = () => {
      window.clearTimeout(openTimer);
      window.clearTimeout(closeTimer);
      closeTimer = window.setTimeout(() => setTarget(null), backend.question ? 400 : PREVIEW_CLOSE_MS);
    };
    const pointerover = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const trigger = triggerOf(event.target);
      if (trigger) show(trigger, PREVIEW_OPEN_MS);
      else if (event.target instanceof Element && boxRef.current?.contains(event.target)) {
        window.clearTimeout(openTimer);
        window.clearTimeout(closeTimer);
        closeTimer = undefined;
      }
    };
    // Keep the preview open while crossing the space between the link and the card.
    const moveToCard = (event: PointerEvent) => {
      if (!closeTimer || !boxRef.current || !targetRef.current) return;
      const box = boxRef.current.getBoundingClientRect();
      const link = targetRef.current.anchor.getBoundingClientRect();
      if (event.clientY < Math.min(link.top, box.top) || event.clientY > Math.max(link.bottom, box.bottom)) return;
      if (event.movementX < 0 && box.right <= event.clientX && event.clientX <= link.right ||
          event.movementX > 0 && link.left <= event.clientX && event.clientX <= box.left) hideSoon();
    };
    const pointerout = (event: PointerEvent) => {
      const from = event.target instanceof Element ? event.target.closest("[data-evidence-id],.rv-ev-preview") : null;
      if (!from) return;
      const into = event.relatedTarget instanceof Element ? event.relatedTarget : null;
      if (into && from.contains(into)) return;
      if (into?.closest(".rv-ev-preview") || (into && triggerOf(into)?.anchor === targetRef.current?.anchor && targetRef.current)) return;
      hideSoon();
    };
    const focusin = (event: FocusEvent) => {
      const trigger = triggerOf(event.target);
      if (trigger && event.target instanceof Element && event.target.matches(":focus-visible")) show(trigger, 0);
      else if (!(event.target instanceof Element && event.target.closest(".rv-ev-preview"))) hide();
    };
    const pointerdown = (event: PointerEvent) => {
      if (backend.question && event.target instanceof Node && boxRef.current?.contains(event.target)) return;
      hide();
    };
    const scroll = (event: Event) => {
      // A sticky chat is independent of scrolling code panes and other page controls.
      const pane = event.target;
      if (!backend.question || (pane instanceof Element && pane.closest(".rv-question-dialog") &&
          (!targetRef.current || pane.contains(targetRef.current.anchor)))) hide();
    };
    const keydown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && targetRef.current) {
        event.preventDefault();
        if (backend.question) event.stopPropagation();
        hide();
      }
    };
    document.addEventListener("pointerover", pointerover);
    document.addEventListener("pointerout", pointerout);
    if (backend.question) document.addEventListener("pointermove", moveToCard);
    document.addEventListener("focusin", focusin);
    document.addEventListener("pointerdown", pointerdown);
    document.addEventListener("keydown", keydown, true);
    document.addEventListener("scroll", scroll, true);
    return () => {
      hide();
      document.removeEventListener("pointerover", pointerover);
      document.removeEventListener("pointerout", pointerout);
      document.removeEventListener("pointermove", moveToCard);
      document.removeEventListener("focusin", focusin);
      document.removeEventListener("pointerdown", pointerdown);
      document.removeEventListener("keydown", keydown, true);
      document.removeEventListener("scroll", scroll, true);
    };
  }, [backend.question]);

  const active = target && evidenceById.has(target.evidence.id) ? target : null;
  const [read] = useEvidenceRead(backend, viewId, active?.evidence.id ?? null);
  const source = active && backend.question && read.state === "ready" ? read.source : null;
  useLayoutEffect(() => {
    if (!source?.fileId) return;
    const selector = '#rv-main code[data-question-file="' + CSS.escape(source.fileId) + '"]';
    const marked: HTMLElement[] = [];
    for (const code of document.querySelectorAll<HTMLElement>(selector)) {
      const line = Number(source.side === code.dataset.side ? code.dataset.number :
        source.side === "old" ? code.dataset.questionOld : undefined);
      if (line >= source.declStart && line <= source.declEnd) {
        code.dataset.cited = "";
        marked.push(code);
      }
    }
    return () => { for (const code of marked) delete code.dataset.cited; };
  }, [source]);

  // Beside the trigger: to its left (toward the diff) where it fits, else to its right; kept in the viewport.
  useLayoutEffect(() => {
    if (!target || !boxRef.current) {
      if (place) setPlace(null);
      return;
    }
    const anchor = target.anchor.getBoundingClientRect();
    const height = boxRef.current.offsetHeight;
    const edge = target.anchor.closest(".rv-question-dialog")?.getBoundingClientRect() ?? anchor;
    const width = Math.min(PREVIEW_WIDTH, window.innerWidth - 16);
    const leftSide = edge.left - width - 10;
    const left = leftSide >= 8 ? leftSide : Math.min(edge.right + 10, window.innerWidth - width - 8);
    let top = Math.max(8, Math.min(anchor.top - 8, window.innerHeight - height - 8));
    // Leave the first highlighted line visible when the card still fits beside the link.
    const line = source?.fileId && document.querySelector("#rv-main code[data-cited]")?.getBoundingClientRect();
    if (line && line.right > left && line.left < left + width && line.top >= anchor.bottom + 8 && line.top >= height + 16) {
      top = Math.min(top, line.top - height - 8);
    }
    if (!place || place.left !== left || place.top !== top) setPlace({ left, top });
  });

  if (!active) return null;
  const { evidence } = active;
  const cited = citedRange(evidence);
  let body: ReactNode;
  if (read.state === "loading") {
    body = (
      <div aria-hidden="true" className="rv-def-peek-skeleton rv-ev-skeleton">
        {[72, 54, 40].map((width, position) => (
          <span key={position} style={{ width: `${width}%` }} />
        ))}
      </div>
    );
  } else if (read.state === "error") {
    body = <p className="rv-ev-message">{read.message}</p>;
  } else if (read.source.lines.length === 0 || cited.start > (read.source.totalLines ?? read.source.end)) {
    body = <p className="rv-ev-message">这几行在 {read.source.side === "old" ? "base" : "head"} 上不存在</p>;
  } else {
    // An answer cites one revision. Interleaved deletions can hide all its cited lines.
    const shown = previewRows(evidenceRows(read.source, cited, read.hunks, !backend.question), cited);
    body = (
      <>
        <div className="rv-ev-preview-code">
          <EvidenceTable live={false} rows={shown.rows} source={read.source} twoColumns={false} />
        </div>
        {shown.hidden > 0 ? <p className="rv-ev-elided">…… 另 {shown.hidden} 行，点击查看全部</p> : null}
      </>
    );
  }
  const inDiff = read.state === "ready" ? Boolean(read.source.fileId) : false;
  return (
    <div
      className="rv-ev-preview"
      ref={boxRef}
      role={onOpen ? "group" : "tooltip"}
      data-question={onOpen ? "" : undefined}
      onClick={onOpen && (event => {
        const selected = getSelection();
        if (selected && !selected.isCollapsed && selected.containsNode(event.currentTarget, true)) return;
        onOpen(evidence.id);
      })}
      style={place ? { left: place.left, top: place.top, width: Math.min(PREVIEW_WIDTH, window.innerWidth - 16) } : { left: 0, top: 0, visibility: "hidden", width: PREVIEW_WIDTH }}
    >
      <div className="rv-ev-preview-head">
        <div className="rv-ev-preview-title">
          <Icon name="source" />
          <span>{evidence.label}</span>
        </div>
        <div className="rv-ev-preview-meta">
          <code dir="rtl" title={citedPath(evidence)}>
            <bdi>{citedPath(evidence)}</bdi>
          </code>
          {!backend.question && <Verification evidence={evidence} />}
          {source && <span className="rv-ev-verify">{source.side === "old" ? "base" : "head"} {source.sha?.slice(0, 8)}</span>}
          {read.state === "ready" ? <PlaceTag side={source ? undefined : read.source.side} additions={0} inDiff={inDiff} /> : null}
        </div>
      </div>
      {body}
      {onOpen ? <button type="button" className="rv-ev-preview-foot" aria-haspopup="dialog">查看完整上下文 ↗</button>
        : <div className="rv-ev-preview-foot">点击打开 · 打开后可悬停查看类型、下钻</div>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// The code dialog
// ---------------------------------------------------------------------------

export interface EvidenceCodeDialogProps {
  evidence: SourceEvidenceEntry | null;
  /** The evidence ← / → steps through (source evidence of the group it was opened from). */
  group: readonly string[];
  onNavigate: (id: string) => void;
  onClose: () => void;
  /** 「在 diff 中打开」: the page jumps there (the dialog closes first). */
  onOpenInDiff: (path: string, line: number) => void;
  backend: EvidenceSourceBackend;
  viewId: string;
  projectUrl: string;
  headSha: string;
  discussions: ReviewViewFindingDiscussion[] | undefined;
  validationNote: string | undefined;
  /** §18.8.21 the hover index's summary, for why a component has no documentation. */
  docSummary?: ReviewViewHoverSummary | undefined;
}

export function EvidenceCodeDialog(props: EvidenceCodeDialogProps) {
  const { evidence, onClose } = props;
  const ref = useModalDialog(evidence !== null, onClose);
  return (
    <dialog aria-labelledby="rv-ev-title" className="rv-ev-dialog" data-question={props.backend.question ? "" : undefined} ref={ref}>
      {evidence ? <EvidenceCodeBody {...props} dialogRef={ref} evidence={evidence} key={evidence.id} /> : null}
    </dialog>
  );
}

function EvidenceCodeBody({
  evidence,
  group,
  onNavigate,
  onOpenInDiff,
  backend,
  viewId,
  projectUrl,
  headSha,
  validationNote,
  docSummary,
  dialogRef,
}: EvidenceCodeDialogProps & { evidence: SourceEvidenceEntry; dialogRef: React.RefObject<HTMLDialogElement> }) {
  const [read, update, retry] = useEvidenceRead(backend, viewId, evidence.id);
  const [more, setMore] = useState<"up" | "down" | null>(null);
  const [chain, setChain] = useState<LookupChainEntry[]>([]);
  const [tab, setTab] = useState<PeekTab>("definition");
  const codeRef = useRef<HTMLDivElement>(null);
  const scrolled = useRef(false);
  const cited = citedRange(evidence);
  const source = read.state === "ready" ? read.source : null;
  const hunks = read.state === "ready" ? read.hunks : null;
  const rows = useMemo(() => source ? evidenceRows(source, cited, hunks, !backend.question) : [],
    [source, hunks, cited.start, cited.end, backend.question]);
  const inDiff = Boolean(source?.fileId);
  const lastChain = chain[chain.length - 1];

  // §18.8.19 words: in the evidence's file (its anchor), or in the definition a card opened.
  // The evidence's file: the stored slice of a diff file answers first (as the diff's cards), the session the rest.
  const slice = read.state === "ready" ? read.slice : null;
  const at = lastChain ? lastChain.at : slice || source?.at ? `${EVIDENCE_ANCHOR_PREFIX}${evidence.id}` : undefined;
  const call = useEvidenceCaller(backend.lookup, source, slice);
  const push = useCallback((entry: LookupChainEntry, nextTab: PeekTab) => {
    setChain((current) => [...current, entry]);
    setTab(nextTab);
  }, []);
  const lookup = usePeekLookup(
    at && (!lastChain || tab === "definition")
      ? { viewId, at: { lookup: at }, call, path: lastChain?.def.path ?? evidence.path, onOpen: push, docSummary, components: { CardCode, DrillHeader } }
      : null,
  );

  // Opens with the cited lines in view: the first a third of the way down.
  useLayoutEffect(() => {
    const pane = codeRef.current;
    if (!source || !pane || scrolled.current || lastChain) return;
    const row = pane.querySelector<HTMLElement>(".rv-ev-cited");
    if (!row) return;
    scrolled.current = true;
    pane.scrollTop = Math.max(0, row.offsetTop - pane.clientHeight / 3);
  });
  // Focus on the code, so Esc, the arrows and Tab work from there.
  useEffect(() => {
    if (source && !lastChain) codeRef.current?.focus({ preventScroll: true });
  }, [source, lastChain]);

  const expand = async (direction: "up" | "down") => {
    if (!source || more) return;
    const range = expandRange(source, direction);
    if (!range) return;
    setMore(direction);
    const pane = codeRef.current;
    const before = pane ? pane.scrollHeight - pane.scrollTop : 0;
    try {
      const next = await backend.evidenceSource(evidence.id, range);
      update((current) => {
        if (next.end === current.start - 1) return { ...current, start: next.start, lines: [...next.lines, ...current.lines] };
        if (next.start === current.end + 1) return { ...current, end: next.end, lines: [...current.lines, ...next.lines] };
        return current;
      });
      if (direction === "up") window.requestAnimationFrame(() => pane && (pane.scrollTop = pane.scrollHeight - before));
    } catch {
      // The lines stay as they were; the bar stays for another try.
    } finally {
      setMore(null);
    }
  };

  const index = group.indexOf(evidence.id);
  const step = (by: number) => {
    if (group.length < 2 || index < 0) return;
    const next = group[(index + by + group.length) % group.length]!;
    onNavigate(next);
  };
  const close = () => dialogRef.current?.close();

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      // Esc closes the innermost first: a tooltip (it took the key already), a card, then the dialog.
      if (event.defaultPrevented) return;
      event.preventDefault();
      if (lookup.escape()) return;
      close();
      return;
    }
    if (lastChain || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const targetElement = event.target instanceof Element ? event.target : null;
    if (targetElement?.closest("input,textarea,[contenteditable=true],.rv-hover-card,[role=tablist]")) return;
    event.preventDefault();
    step(event.key === "ArrowLeft" ? -1 : 1);
  };

  const sourceUrl = blobUrl(projectUrl, headSha, evidence.path, cited.start);
  const up = source ? expandRange(source, "up") : null;
  const down = source ? expandRange(source, "down") : null;
  const reason = !source || backend.question ? null : slice ? (source.at ? null : "未改动的行没有类型信息时不能按需查询（部署关闭了按需查询，或这个视图不是当前版本）") : !source.at ? "没有类型信息：按需查询不可用（部署关闭了按需查询，或这个视图不是当前版本）" : null;

  let code: ReactNode;
  if (read.state === "loading") {
    code = (
      <div aria-busy="true" className="rv-def-peek-skeleton rv-ev-skeleton">
        <span className="rv-sr-only" role="status">
          正在读取代码
        </span>
        {[72, 54, 88, 40, 66].map((width, position) => (
          <span key={position} style={{ width: `${width}%` }} />
        ))}
      </div>
    );
  } else if (read.state === "error") {
    code = (
      <div className="rv-def-peek-message rv-def-peek-error" role="alert">
        <Icon name="warning" />
        <span>{read.message}</span>
        <button className="rv-def-peek-button" onClick={retry} type="button">
          重试
        </button>
      </div>
    );
  } else {
    code = (
      <>
        {up ? (
          <button className="rv-ev-expand" disabled={more !== null} onClick={() => void expand("up")} type="button">
            <Icon name="expand-up" /> {more === "up" ? "正在加载…" : `向上展开 ${up.end - up.start + 1} 行`}
            <span className="rv-ev-expand-range">
              {up.start}–{up.end}
            </span>
          </button>
        ) : null}
        <EvidenceTable live={Boolean(lookup.handlers)} rows={rows} source={read.source} twoColumns={inDiff && hunks !== null} />
        {down ? (
          <button className="rv-ev-expand" disabled={more !== null} onClick={() => void expand("down")} type="button">
            <Icon name="expand-down" /> {more === "down" ? "正在加载…" : `向下展开 ${down.end - down.start + 1} 行`}
            <span className="rv-ev-expand-range">
              {down.start}–{down.end}
            </span>
          </button>
        ) : null}
      </>
    );
  }

  return (
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- the dialog's keys (Esc in layers, ← / →)
    <div className="rv-ev-frame" onKeyDown={onKeyDown}>
      <div className="rv-ev-head">
        <h2 id="rv-ev-title">
          <Icon name="source" /> {evidence.label}
        </h2>
        {group.length > 1 && index >= 0 ? (
          <div className="rv-ev-nav">
            <button aria-label="上一条证据" className="rv-icon-btn" onClick={() => step(-1)} type="button" {...tip("上一条证据（←）")}>
              <Icon name="back" />
            </button>
            <span>
              证据 {index + 1} / {group.length}
            </span>
            <button aria-label="下一条证据" className="rv-icon-btn" onClick={() => step(1)} type="button" {...tip("下一条证据（→）")}>
              <Icon name="arrow" />
            </button>
          </div>
        ) : null}
        <button aria-label="关闭证据详情" className="rv-icon-btn" onClick={close} type="button">
          <Icon name="close" />
        </button>
      </div>
      <div className="rv-ev-meta">
        <span className="rv-ev-path">
          <code>{citedPath(evidence)}</code>
          <CopyPathButton text={citedPath(evidence)} />
        </span>
        {!backend.question && <Verification evidence={evidence} />}
        {source ? <PlaceTag additions={citedAdditions(rows)} inDiff={inDiff} /> : null}
        <span className="rv-faint">
          {source?.side === "old" ? "base" : "head"} <code>{headSha.slice(0, 7)}</code>
        </span>
      </div>
      {!backend.question && evidence.verification === "unverified" ? (
        <div className="rv-ev-unverified">
          <strong>未核实原因：</strong>
          {evidence.verificationNote ?? validationNote ?? "服务端未提供核实说明。"}
        </div>
      ) : null}
      {lastChain && call ? (
        <div className="rv-ev-chain">
          <ChainPeek
            call={call}
            componentDoc={backend.componentDoc}
            docSummary={docSummary}
            chain={chain}
            evidenceLabel={evidence.label}
            headSha={headSha}
            lookup={lookup}
            onBack={() => setChain((current) => current.slice(0, -1))}
            onClose={() => setChain([])}
            onPush={push}
            onTab={setTab}
            projectUrl={projectUrl}
            tab={tab}
            viewId={viewId}
          />
        </div>
      ) : (
        <div
          aria-label={`${evidence.label} 的代码`}
          className={`rv-def-peek-code rv-ev-code${lookup.handlers ? " rv-def-peek-lookup" : ""}`}
          ref={codeRef}
          tabIndex={0}
          {...(lookup.handlers ?? {})}
        >
          {code}
        </div>
      )}
      {lastChain ? null : lookup.card}
      <div className="rv-ev-foot">
        <span className="rv-ev-keys">
          <kbd>Esc</kbd> {backend.question ? "返回回答" : "关闭"}{group.length > 1 ? (
            <>
              {" · "}
              <kbd>←</kbd> <kbd>→</kbd> 切换证据
            </>
          ) : null}
          {reason ? <span className="rv-ev-reason"> · {reason}</span> : null}
        </span>
        <span className="rv-ev-spacer" />
        {backend.question && <button className="rv-btn" type="button" onClick={close}>返回回答</button>}
        <button
          aria-disabled={!inDiff}
          className="rv-btn"
          onClick={() => {
            if (!inDiff) return;
            close();
            onOpenInDiff(evidence.path, cited.start);
          }}
          type="button"
          {...tip(inDiff ? "关闭对话框，跳到 diff 里这几行" : "引用行不在本 MR 的 diff 中")}
        >
          在 diff 中打开
        </button>
        <a className="rv-btn" href={sourceUrl} rel="noopener noreferrer" target="_blank">
          打开来源 <Icon name="external" />
        </a>
      </div>
    </div>
  );
}

/**
 * §18.8.19 the definition a card's「查看定义」/「查看引用」 opened, inside the
 * dialog: the definition peek's own panel, its breadcrumb starting at the
 * evidence;「←」 / Backspace leaves the last level, closing it returns to the
 * evidence's code.
 */
function ChainPeek({
  chain,
  evidenceLabel,
  call,
  viewId,
  projectUrl,
  headSha,
  tab,
  lookup,
  onTab,
  onPush,
  componentDoc,
  docSummary,
  onBack,
  onClose,
}: {
  chain: readonly LookupChainEntry[];
  evidenceLabel: string;
  call: EvidenceSourceBackend["lookup"];
  viewId: string;
  projectUrl: string;
  headSha: string;
  tab: PeekTab;
  lookup: ReturnType<typeof usePeekLookup>;
  onTab: (tab: PeekTab) => void;
  onPush: (entry: LookupChainEntry, tab: PeekTab) => void;
  componentDoc: EvidenceSourceBackend["componentDoc"];
  docSummary: ReviewViewHoverSummary | undefined;
  onBack: () => void;
  onClose: () => void;
}) {
  const last = chain[chain.length - 1]!;
  const fileAt = useRef<Record<string, string>>({});
  const request: ReviewViewDefinitionRequest = { fileId: "evidence", side: "new", token: -1, symbol: `@${last.at}` };
  const load = useCallback(
    (next: ReviewViewDefinitionRequest) => lookupSource(call, last.at, last.def.line, next.start !== undefined && next.end !== undefined ? { start: next.start, end: next.end } : undefined),
    [call, last.at, last.def.line],
  );
  const loadReferences = useCallback(async (): Promise<ReviewViewReferences> => {
    const pending: ReviewViewReferences = { status: "pending", computing: "ondemand", total: 0, listed: 0, changed: 0, files: [] };
    if (!last.def.col && !last.def.module) return { status: "none", reason: "unavailable", total: 0, listed: 0, changed: 0, files: [] };
    const { body } = await call({ at: { lookup: last.at }, kind: last.def.module ? "fileReferences" : "references", line: last.def.line, col: last.def.col ?? 1 });
    if (body.status === "ready" && body.references) {
      fileAt.current = body.fileAt ?? {};
      return body.references;
    }
    return pending;
  }, [call, last.at, last.def.line, last.def.col, last.def.module]);
  const loadSource = useCallback(
    (place: { path: string; line: number }, range?: { start: number; end: number }) => {
      const anchor = fileAt.current[place.path];
      return anchor ? lookupSource(call, anchor, place.line, range) : Promise.reject(new Error("没有这个文件的锚"));
    },
    [call],
  );
  const gitlab = (path: string, line: number) => ({ kind: "gitlab" as const, url: blobUrl(projectUrl, headSha, path, line), path, line });
  return (
    <>
      <DefinitionPeek
        chainNames={chain.map((entry) => entry.name)}
        def={last.def}
        doc={last.content.doc}
        key={last.at}
        load={load}
        name={evidenceLabel}
        onAction={() => undefined}
        onChainBack={() => (chain.length > 1 ? onBack() : onClose())}
        onClose={onClose}
        onEscape={lookup.escape}
        onLevel={() => undefined}
        onTab={onTab}
        overlay={lookup.card}
        references={{
          load: loadReferences,
          loadSource,
          placeTarget: (path, place) => gitlab(path, place.line),
          onAction: () => undefined,
          ...(last.def.external ? { external: last.def.external } : {}),
          lookup: { viewId, call, anchorOf: (path) => fileAt.current[path], onOpen: onPush, docSummary, components: { CardCode, DrillHeader } },
        }}
        request={request}
        {...(last.docKey ? { docs: { key: last.docKey, load: componentDoc } } : {})}
        signature={
          <CardCode
            content={last.content}
            onDrill={(id) => {
              const symbol = last.symbols[id];
              const anchor = last.symbolAt[id];
              if (symbol?.def && anchor) {
                onPush(
                  {
                    at: anchor,
                    def: symbol.def,
                    name: symbol.name,
                    content: { id, text: symbol.text, ...(symbol.refs ? { refs: symbol.refs } : {}), ...(symbol.doc ? { doc: symbol.doc } : {}), def: symbol.def, lang: "typescript", truncated: Boolean(symbol.truncated) },
                    symbols: last.symbols,
                    symbolAt: last.symbolAt,
                  },
                  "definition",
                );
              }
            }}
            symbols={last.symbols}
          />
        }
        symbols={last.symbols}
        tab={tab}
        target={last.def.external ? null : gitlab(last.def.path, last.def.line)}
        trail={[]}
        {...(lookup.handlers ? { codeHover: lookup.handlers } : {})}
      />
    </>
  );
}
