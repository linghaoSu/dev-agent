/**
 * Hover types and new diagnostics in the review view.
 *
 *   - identifiers with a type get a thin dashed underline; hovering opens a
 *     card (signature, doc sentence,「跳到定义」, source), a click pins it;
 *   - keyboard: tokens take no Tab stop of their own. Focus a hunk's code and
 *     press Enter to step in, arrows move, Tab goes into the card, Esc closes;
 *   - a new diagnostic is a full-width bar under its line (no line number,
 *     never part of a comment selection), its range squiggled;
 *   - the toolbar says「类型信息生成中，稍后刷新页面即可查看 · 刷新」/「类型信息已就绪 · 刷新」, a line under
 *     it why the index is unavailable or partial;
 *   - the overview's「本次新增 N 个编译问题」.
 */

import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type FocusEvent, type KeyboardEvent, type MouseEvent, type MutableRefObject, type PointerEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { reviewFileDefinition } from "@ci-agent/shared";
import type { DiffFile, NormalizedUnit, ReviewViewComponentDoc, ReviewViewLookupAnchor, ReviewViewDefinitionSource, ReviewViewHoverDef, ReviewViewHoverDiagnostic, ReviewViewHoverRef, ReviewViewHoverSummary, ReviewViewHoverSymbol, ReviewViewHoverToken, ReviewViewReferencePlace, ReviewViewReferences } from "@ci-agent/shared";

import type { ReviewViewDefinitionRequest } from "../../api.ts";
import { requestReveal, type RevealRequest } from "./ContextGap.tsx";
import { backOf, rememberReviewAnchor, returnOf } from "./jump-back.ts";
import { cardOf, componentLevel, docEmptyReason, docKeyAt, docRefOf, docTitle, memberFacts, type CardTab } from "./component-docs.ts";
import { CardTabs, ComponentDocEmpty, ComponentDocPane, DocText, MemberFactsView } from "./ComponentDocViews.tsx";
import { DefinitionPeek } from "./DefinitionPeek.tsx";
import { clippingBoxes, inSight, onAnchorMove } from "./follow.ts";
import { usePeekLookup, type LookupCaller, type LookupChainEntry } from "./PeekLookup.tsx";

import type { HoverFiles } from "./hooks.ts";
import {
  HISTORICAL_HOVER_TEXT,
  HOVER_PENDING_TEXT,
  basename,
  cardContent,
  cardPosition,
  cleanRefs,
  crumbs,
  definitionLabel,
  definitionTarget,
  drillInto,
  diagnosticLabel,
  lockedCardPosition,
  lockedCardTop,
  settleTabSwitch,
  docParts,
  hoverNotice,
  fullFileNotice,
  oldSideNotice,
  overviewDiagnostics,
  parseProbe,
  probeFilePending,
  probeCardState,
  probeToken,
  refSegments,
  refTarget,
  severityLabel,
  sourceLabel,
  type CardContent,
  type DefinitionTarget,
  type HoverToolbarState,
  type ProbeAddress,
  type ProbeCardState,
} from "./hover.ts";
import { HighlightedLine } from "./HighlightedLine.tsx";
import { Icon } from "./icons.tsx";
import type { ReviewIndex } from "./model.ts";
import { ChangeBadge } from "./ChangeBadge.tsx";
import { defChange } from "./def-change.ts";
import { filesSearch, unitSearch } from "./navigation.ts";
import {
  codeRefNames,
  PeekCache,
  peekCacheKey,
  peekRequest,
  peekSlotId,
  referenceSourceCacheKey,
  referencesCacheKey,
  revealLines,
  type PeekAction,
  type PeekTab,
  type PeekTarget,
} from "./peek.ts";
import { circledNumber } from "./readability.ts";
import { highlightSnippet, type SyntaxSpan } from "./syntax.ts";
import { tip } from "./Tooltip.tsx";
import { isTypingTarget } from "./layout.ts";
import { matchesShortcut } from "./shortcuts.ts";

// ---------------------------------------------------------------------------
// Tokens and diagnostics
// ---------------------------------------------------------------------------

/**
 * `fileId#index`, the token's address in the file's hover slice (`data-tok`
 * on its element); `fileId#o<index>` for a deleted line's token (§18.8.15,
 * `oldTokens`).
 */
export function tokenAddress(fileId: string, index: number, side: "new" | "old" = "new"): string {
  return `${fileId}#${side === "old" ? "o" : ""}${index}`;
}

export function parseAddress(address: string | undefined): { fileId: string; index: number; side: "new" | "old" } | null {
  if (!address) return null;
  const at = address.lastIndexOf("#");
  const rest = address.slice(at + 1);
  const side = rest.startsWith("o") ? "old" : "new";
  const digits = side === "old" ? rest.slice(1) : rest;
  const index = Number(digits);
  return at > 0 && digits !== "" && Number.isInteger(index) && index >= 0 ? { fileId: address.slice(0, at), index, side } : null;
}

function peekAddress(anchor: HTMLElement) {
  const address = anchor.dataset.tok;
  if (address?.endsWith("#file")) return { fileId: address.slice(0, -5), index: "file", side: "new" } as const;
  return parseAddress(address);
}

/** The bar under a line with a new diagnostic; `colSpan` leaves the annotation column to the table. */
/** §18.8.14 the full-width row under a diff row that the definition peek is portaled into. */
export function PeekSlotRow({ rowId, colSpan }: { rowId: string; colSpan: number }) {
  return (
    <tr className="rv-def-peek-row">
      <td className="rv-def-peek-slot" colSpan={colSpan} id={peekSlotId(rowId)} />
    </tr>
  );
}

export function DiagnosticRow({ diagnostic, colSpan }: { diagnostic: ReviewViewHoverDiagnostic; colSpan: number }) {
  const label = severityLabel(diagnostic.severity);
  return (
    <tr className="rv-diagnostic-row">
      <td className="rv-diagnostic-cell" colSpan={colSpan}>
        <div aria-label={`本次新增${label}`} className={`rv-diagnostic rv-${diagnostic.severity}`} role="note">
          <span className="rv-diag-severity">
            <Icon name={diagnostic.severity === "error" ? "error" : "warning"} />
            {label}
          </span>
          <div className="rv-diag-body">
            <pre className="rv-diag-message" translate="no">
              {diagnostic.message}
            </pre>
            <div className="rv-diag-labels">
              <code>{diagnosticLabel(diagnostic)}</code>
              <span className="rv-diag-new">本次新增</span>
            </div>
          </div>
        </div>
      </td>
      <td className="rv-annotation-cell" />
    </tr>
  );
}

// ---------------------------------------------------------------------------
// States
// ---------------------------------------------------------------------------

/**
 * In the diff toolbar: pending (§18.8.5: possibly a backfill of minutes, so
 * nothing polls; 「刷新」 fetches the view again), or ready to apply. Nothing
 * once applied.
 */
export function HoverToolbarStatus({ state, onRefresh }: { state: HoverToolbarState; onRefresh: () => void }) {
  if (!state) return null;
  return (
    <span aria-live="polite" className="rv-type-state">
      {state.kind === "pending" ? (
        <>
          <span aria-hidden="true" className="rv-loading-ring" />
          {HOVER_PENDING_TEXT} ·
          <button className="rv-type-refresh" onClick={onRefresh} type="button">
            刷新
          </button>
        </>
      ) : (
        <>
          <Icon name={state.unavailable ? "info" : "check"} />
          {state.unavailable ? "类型信息不可用" : "类型信息已就绪"} ·
          <button className="rv-type-refresh" onClick={onRefresh} type="button">
            刷新
          </button>
        </>
      )}
    </span>
  );
}

/** Under the diff toolbar: why there are no (or only some) types. */
/** §18.8.3: the one quiet line of a historical view, in the type notice's own style. */
export function HistoricalHoverLine() {
  return (
    <p className="rv-type-notice rv-type-notice-historical">
      <Icon name="info" />
      {HISTORICAL_HOVER_TEXT}
    </p>
  );
}

export function HoverNoticeLine({ summary }: { summary: ReviewViewHoverSummary | undefined }) {
  const old = oldSideNotice(summary);
  // §18.8.17 the unchanged lines' line, after the deleted lines' and in their style.
  const unchanged = fullFileNotice(summary);
  const line = <NewSideNoticeLine summary={summary} />;
  if (!old && !unchanged) return line;
  return (
    <>
      {line}
      {old ? (
        <p className="rv-type-notice rv-type-notice-old">
          <Icon name="info" />
          {old.text}
        </p>
      ) : null}
      {unchanged ? (
        <p className="rv-type-notice rv-type-notice-old rv-type-notice-unchanged">
          <Icon name="info" />
          {unchanged.text}
        </p>
      ) : null}
    </>
  );
}

function NewSideNoticeLine({ summary }: { summary: ReviewViewHoverSummary | undefined }) {
  const notice = hoverNotice(summary);
  if (!notice) return null;
  const more =
    notice.kind === "partial" && notice.files.length > 0 ? `查看 ${notice.files.length} 个文件` : notice.detail ? "查看完整原因" : null;
  if (!more) {
    return (
      <p className="rv-type-notice">
        <Icon name="info" />
        {notice.text}
      </p>
    );
  }
  return (
    <details className="rv-type-notice">
      <summary>
        <Icon name="info" />
        <span>{notice.text}</span>
        <small>{more}</small>
        <Icon className="rv-reason-chevron" name="chevron" />
      </summary>
      {notice.kind === "partial" && notice.files.length > 0 ? (
        <ul className="rv-reason-list">
          {notice.detail ? <li className="rv-reason-full">{notice.detail}</li> : null}
          {notice.files.map((file) => (
            <li key={file.path}>
              <code>{file.path}</code>
              <span className="rv-muted"> · {file.reason}</span>
            </li>
          ))}
        </ul>
      ) : (
        <pre className="rv-reason-body">{notice.detail}</pre>
      )}
    </details>
  );
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

function lineSearch(base: string, line: number, side: "new" | "old" = "new"): string {
  return `${base}&side=${side}&line=${line}`;
}

/** §18.8.4 the overview's「本次新增 N 个编译问题」; nothing without new diagnostics. */
export function NewDiagnosticsSection({
  summary,
  files,
  index,
  depth,
}: {
  summary: ReviewViewHoverSummary | undefined;
  files: readonly DiffFile[];
  index: ReviewIndex;
  depth: string;
}) {
  if (!summary || (summary.status !== "ready" && summary.status !== "partial") || summary.newDiagnostics <= 0) return null;
  const groups = overviewDiagnostics(summary, files, index.unitByHunkId);
  const listed = summary.diagnostics.length + summary.outsideDiffDiagnostics.length;
  return (
    <section className="rv-overview-section rv-new-diagnostics">
      <details>
        <summary className="rv-diagnostic-summary">
          <Icon name="error" />
          <span>本次新增 {summary.newDiagnostics} 个编译问题</span>
          <span className="rv-count">{summary.newDiagnostics}</span>
          <Icon className="rv-reason-chevron" name="chevron" />
        </summary>
        <div className="rv-overview-diags">
          {groups.map((group) => (
            <Fragment key={group.fileId}>
              <div className="rv-overview-diag-file">{group.path}</div>
              {group.items.map(({ diagnostic, hunkId, unitId, firstLine }, position) => {
                const body = (
                  <>
                    <span className="rv-mono">L{diagnostic.line}</span>
                    <span className={`rv-diag-kind rv-${diagnostic.severity}`}>
                      <Icon name={diagnostic.severity === "error" ? "error" : "warning"} />
                      {severityLabel(diagnostic.severity)}
                    </span>
                    <code>{diagnosticLabel(diagnostic)}</code>
                    <span className="rv-diag-summary-message">{firstLine}</span>
                    {hunkId ? <Icon name="arrow" /> : <span />}
                  </>
                );
                const to = unitId ? lineSearch(unitSearch(unitId, depth, hunkId), diagnostic.line) : hunkId ? lineSearch(filesSearch(group.fileId, hunkId), diagnostic.line) : null;
                return to ? (
                  <Link className="rv-overview-diag" key={position} title="跳到这个 hunk" to={to}>
                    {body}
                  </Link>
                ) : (
                  <div className="rv-overview-diag" key={position}>
                    {body}
                  </div>
                );
              })}
            </Fragment>
          ))}
          {summary.newDiagnosticsOutsideDiff > 0 ? (
            <div className="rv-outside-diag">
              <p>另有 {summary.newDiagnosticsOutsideDiff} 个落在 diff 之外的行上</p>
              {summary.outsideDiffDiagnostics.length > 0 ? (
                <ul>
                  {summary.outsideDiffDiagnostics.map((diagnostic, position) => (
                    <li key={position}>
                      <code>
                        {diagnostic.path}:{diagnostic.line}
                      </code>
                      <span className={`rv-diag-kind rv-${diagnostic.severity}`}>{severityLabel(diagnostic.severity)}</span>
                      <code>{diagnosticLabel(diagnostic)}</code>
                      <span className="rv-diag-summary-message">{diagnostic.message.split("\n")[0]}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
          {listed < summary.newDiagnostics ? <p className="rv-outside-diag">只列出前 {listed} 个</p> : null}
        </div>
      </details>
    </section>
  );
}

// ---------------------------------------------------------------------------
// The card
// ---------------------------------------------------------------------------

export interface ActiveToken {
  anchor: HTMLElement;
  fileId: string;
  index: number;
  /** §18.8.15 `old`: a deleted line's token (`oldTokens`). */
  side: "new" | "old";
  hunkId: string | null;
  pinned: boolean;
  /**
   * §18.8.4 a loading card: opened on an identifier-looking word before the
   * file's types are here (`index` is -1). It moves to the real token covering
   * this position once the slice arrives.
   */
  probe?: ProbeAddress;
}

/** What an anchor in the code addresses: a real token (`data-tok`), or a word whose types are loading (`data-probe`). */
export function anchorAddress(anchor: HTMLElement): { fileId: string; index: number; side: "new" | "old"; probe?: ProbeAddress } | null {
  const token = parseAddress(anchor.dataset.tok);
  if (token) return token;
  const probe = parseProbe(anchor.dataset.probe);
  return probe ? { fileId: probe.fileId, index: -1, side: probe.side, probe } : null;
}

export interface PaneProps {
  onPointerOver: (event: PointerEvent<HTMLElement>) => void;
  onPointerOut: (event: PointerEvent<HTMLElement>) => void;
  onClick: (event: MouseEvent<HTMLElement>) => void;
  onFocus: (event: FocusEvent<HTMLElement>) => void;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
}

export interface HoverCardController {
  token: ReturnType<typeof createActiveToken>;
  probeFile: string | null;
  /** Spread on every hunk's code pane (event delegation for its tokens). */
  paneProps: PaneProps;
  close: (restoreFocus?: boolean) => void;
  /** §18.8.4 a loading card moves to the real token that replaced its word, keeping whether it is pinned. */
  moveTo: (anchor: HTMLElement) => void;
  /** §18.8.12: drilling into a type pins the card. */
  pin: () => void;
  /** §18.8.12: the card's own Esc step (closing a mini-card); true when it took the key. */
  escapeRef: MutableRefObject<(() => boolean) | null>;
  cardRef: RefObject<HTMLElement>;
  cardPointerEnter: () => void;
  cardPointerLeave: (event: PointerEvent<HTMLElement>) => void;
  /** §18.8.14 the definition peek open under a diff row, if any; one per page. */
  peek: PeekTarget | null;
  /** Opens the peek for `anchor`'s token at the card's drill level `trail` (§18.8.18 on `tab`); the card closes. */
  openPeek: (anchor: HTMLElement, trail?: string[], tab?: PeekTab) => void;
  /** §18.8.18 switches the open peek's tab. */
  setPeekTab: (tab: PeekTab) => void;
  /** §18.8.19 moves the open peek to a definition a lookup card named (on `tab`), and back. */
  pushChain: (entry: LookupChainEntry, tab: PeekTab) => void;
  popChain: () => void;
  closePeek: (restoreFocus?: boolean) => void;
  /** §18.8.14 Ctrl / ⌘ + click or Enter on a token: the layer jumps to its definition (it knows the units and files). */
  jumpRef: MutableRefObject<((anchor: HTMLElement) => void) | null>;
}

const OPEN_DELAY_MS = 150;
const CLOSE_DELAY_MS = 180;

/** A real token, or (§18.8.4) a word whose types are still loading. */
const ANCHOR = ".rv-tok,.rv-ptok";
/** The type card (and the cards it opens); §13.11 the move card is a `.rv-hover-card` too, but not this card's. */
const TYPE_CARD = ".rv-hover-card:not(.rv-move-card)";

function tokenOf(target: EventTarget | null): HTMLElement | null {
  return target instanceof Element ? target.closest<HTMLElement>(ANCHOR) : null;
}

function focusables(root: HTMLElement | null): HTMLElement[] {
  return root ? [...root.querySelectorAll<HTMLElement>("button:not([hidden]),a[href],[tabindex='0']")] : [];
}

// Only the card needs every token change. The workspace subscribes to pending file probes alone.
function createActiveToken() {
  let active: ActiveToken | null = null;
  const listeners = new Set<() => void>();
  return {
    getActive: () => active,
    getProbeFile: () => active?.probe?.fileId ?? null,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setActive(next: ActiveToken | null) {
      active = next;
      for (const listener of listeners) listener();
    },
  };
}

/** Hover / click / keyboard handling for the type card, by delegation from each code pane. */
export function useHoverCard(): HoverCardController {
  const [token] = useState(createActiveToken);
  const { getActive, setActive, subscribe, getProbeFile } = token;
  const probeFile = useSyncExternalStore(subscribe, getProbeFile, getProbeFile);
  const openTimer = useRef<number>();
  const closeTimer = useRef<number>();
  const cardRef = useRef<HTMLElement>(null);
  const escapeRef = useRef<(() => boolean) | null>(null);
  const jumpRef = useRef<((anchor: HTMLElement) => void) | null>(null);
  const [peek, setPeek] = useState<PeekTarget | null>(null);
  const peekStateRef = useRef<PeekTarget | null>(null);
  peekStateRef.current = peek;
  /** Focus going back to the token on close must not open its card again. */
  const restoring = useRef(false);
  const clearTimers = () => {
    window.clearTimeout(openTimer.current);
    window.clearTimeout(closeTimer.current);
  };

  const open = useCallback((anchor: HTMLElement, pinned: boolean) => {
    const address = anchorAddress(anchor);
    if (!address) return;
    window.clearTimeout(openTimer.current);
    window.clearTimeout(closeTimer.current);
    const previous = getActive();
    if (previous && previous.anchor !== anchor) previous.anchor.setAttribute("aria-expanded", "false");
    anchor.setAttribute("aria-expanded", "true");
    const next = { anchor, ...address, hunkId: anchor.closest<HTMLElement>("[data-hunk]")?.dataset.hunk ?? null, pinned };
    setActive(next);
  }, [getActive, setActive]);

  const close = useCallback((restoreFocus = false) => {
    window.clearTimeout(openTimer.current);
    window.clearTimeout(closeTimer.current);
    const previous = getActive();
    if (!previous) return;
    previous.anchor.setAttribute("aria-expanded", "false");
    setActive(null);
    if (restoreFocus && previous.anchor.isConnected) {
      restoring.current = true;
      try {
        previous.anchor.focus({ preventScroll: true });
      } finally {
        restoring.current = false;
      }
    }
  }, [getActive, setActive]);

  const moveTo = useCallback((anchor: HTMLElement) => open(anchor, Boolean(getActive()?.pinned)), [getActive, open]);

  const pin = useCallback(() => {
    const current = getActive();
    if (!current || current.pinned) return;
    window.clearTimeout(closeTimer.current);
    const next = { ...current, pinned: true };
    setActive(next);
  }, [getActive, setActive]);

  const openPeek = useCallback(
    (anchor: HTMLElement, trail: string[] = [], tab: PeekTab = "definition") => {
      const address = peekAddress(anchor);
      const rowId = anchor.closest<HTMLElement>(address?.index === "file" ? ".rv-diff-file" : "tr[id]")?.id;
      if (!address || !rowId) return;
      close();
      const previous = peekStateRef.current;
      if (previous && previous.anchor !== anchor) previous.anchor.removeAttribute("aria-describedby");
      // Deleted tokens use their own commit's index. Component docs are still head-only.
      setPeek({ anchor, rowId, fileId: address.fileId, side: address.side, index: address.index, trail, tab: address.side === "old" && tab === "docs" ? "definition" : tab });
    },
    [close],
  );

  const setPeekTab = useCallback((tab: PeekTab) => {
    setPeek((current) => (current && current.side !== "old" ? { ...current, tab } : current));
  }, []);
  const pushChain = useCallback((entry: LookupChainEntry, tab: PeekTab) => {
    setPeek((current) => (current ? { ...current, tab, chain: [...(current.chain ?? []), entry] } : current));
  }, []);
  const popChain = useCallback(() => {
    setPeek((current) => (current?.chain?.length ? { ...current, chain: current.chain.slice(0, -1) } : current));
  }, []);

  const closePeek = useCallback((restoreFocus = false) => {
    const previous = peekStateRef.current;
    if (!previous) return;
    setPeek(null);
    if (restoreFocus && previous.anchor.isConnected) {
      restoring.current = true;
      try {
        previous.anchor.focus({ preventScroll: true });
      } finally {
        restoring.current = false;
      }
    }
  }, []);

  const scheduleClose = useCallback(() => {
    if (getActive()?.pinned) return;
    window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => close(), CLOSE_DELAY_MS);
  }, [close, getActive]);

  const paneProps = useMemo<PaneProps>(
    () => ({
      onPointerOver: (event) => {
        const token = tokenOf(event.target);
        if (!token || token.contains(event.relatedTarget as Node | null)) return;
        window.clearTimeout(closeTimer.current);
        if (getActive()?.pinned) return;
        window.clearTimeout(openTimer.current);
        openTimer.current = window.setTimeout(() => open(token, false), OPEN_DELAY_MS);
      },
      onPointerOut: (event) => {
        const token = tokenOf(event.target);
        if (!token || token.contains(event.relatedTarget as Node | null)) return;
        window.clearTimeout(openTimer.current);
        const into = event.relatedTarget instanceof Element ? event.relatedTarget : null;
        if (!into?.closest(TYPE_CARD)) scheduleClose();
      },
      onClick: (event) => {
        const token = tokenOf(event.target);
        if (!token) return;
        // §18.8.14 VS Code's gestures: Alt + click peeks, Ctrl / ⌘ + click goes to the definition;
        // §18.8.18 Shift + Alt + click opens the references.
        if (event.altKey) {
          event.preventDefault();
          openPeek(token, [], event.shiftKey ? "references" : "definition");
          return;
        }
        if (event.ctrlKey || event.metaKey) {
          event.preventDefault();
          jumpRef.current?.(token);
          return;
        }
        const current = getActive();
        open(token, current?.anchor === token ? !current.pinned : true);
      },
      onFocus: (event) => {
        const token = event.target instanceof HTMLElement && event.target.matches(".rv-tok") ? event.target : null;
        if (!token || restoring.current) return;
        const current = getActive();
        if (current?.anchor === token) return;
        open(token, false);
      },
      onKeyDown: (event) => {
        const pane = event.currentTarget;
        const target = event.target as HTMLElement;
        const tokens = [...pane.querySelectorAll<HTMLElement>(".rv-tok")];
        if (tokens.length === 0) return;
        if (target === pane && (event.key === "Enter" || event.key === "F2")) {
          event.preventDefault();
          tokens[0]!.focus({ preventScroll: false });
          return;
        }
        if (!target.matches(".rv-tok")) return;
        if (!event.altKey && ["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp"].includes(event.key)) {
          event.preventDefault();
          const step = event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1;
          tokens[(tokens.indexOf(target) + step + tokens.length) % tokens.length]!.focus();
          return;
        }
        // §18.8.18 Shift + Alt + Enter (Shift + F12 where the browser lets it through) lists the references.
        if ((event.shiftKey && event.altKey && event.key === "Enter") || (event.shiftKey && !event.altKey && event.key === "F12")) {
          event.preventDefault();
          openPeek(target, [], "references");
          return;
        }
        if ((event.altKey && event.key === "Enter") || (event.altKey && event.key === "F12")) {
          event.preventDefault();
          openPeek(target);
          return;
        }
        if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
          event.preventDefault();
          jumpRef.current?.(target);
          return;
        }
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          const current = getActive();
          open(target, current?.anchor === target ? !current.pinned : true);
          return;
        }
        if (event.key === "Tab" && !event.shiftKey && getActive()?.anchor === target) {
          const first = focusables(cardRef.current)[0];
          if (first) {
            event.preventDefault();
            first.focus({ preventScroll: true });
          }
        }
      },
    }),
    [getActive, open, openPeek, scheduleClose],
  );

  // §18.8.14 the peek closes with its row (folded, another unit, another page); Esc closes it when no card is open.
  useEffect(() => {
    if (!peek) return;
    const timer = window.setInterval(() => {
      if (!peekStateRef.current?.anchor.isConnected) setPeek(null);
    }, 500);
    const keydown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || getActive() || event.defaultPrevented) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("input,textarea,[contenteditable=true],[role=dialog]")) return;
      closePeek(Boolean(target?.closest(".rv-def-peek")));
    };
    document.addEventListener("keydown", keydown);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("keydown", keydown);
    };
  }, [peek, closePeek, getActive]);

  useEffect(() => () => clearTimers(), []);

  return {
    token,
    probeFile,
    paneProps,
    close,
    moveTo,
    pin,
    escapeRef,
    cardRef,
    peek,
    openPeek,
    setPeekTab,
    pushChain,
    popChain,
    closePeek,
    jumpRef,
    cardPointerEnter: () => {
      window.clearTimeout(closeTimer.current);
      window.clearTimeout(openTimer.current);
    },
    cardPointerLeave: (event) => {
      if (!tokenOf(event.relatedTarget)) scheduleClose();
    },
  };
}

function useActiveToken(controller: HoverCardController, scrollRoot: RefObject<HTMLElement>) {
  const { token: { subscribe, getActive }, cardRef, close, escapeRef } = controller;
  const active = useSyncExternalStore(subscribe, getActive, getActive);

  // Esc closes from anywhere; a press outside the token and the card closes; focus leaving both closes an unpinned card.
  useEffect(() => {
    if (!active) return;
    const keydown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (escapeRef.current?.()) return;
      close(true);
    };
    const pointerdown = (event: globalThis.PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target?.closest(`${ANCHOR},${TYPE_CARD}`)) close();
    };
    const focusin = (event: globalThis.FocusEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (getActive()?.pinned || target?.closest(`${ANCHOR},${TYPE_CARD}`)) return;
      close();
    };
    document.addEventListener("keydown", keydown);
    document.addEventListener("pointerdown", pointerdown);
    document.addEventListener("focusin", focusin);
    return () => {
      document.removeEventListener("keydown", keydown);
      document.removeEventListener("pointerdown", pointerdown);
      document.removeEventListener("focusin", focusin);
    };
  }, [active, close, escapeRef, getActive]);

  // A card whose token scrolled out of sight (the main area, a code pane scrolled sideways, any scrolling
  // ancestor), or left the page (folded, navigated), closes.
  useEffect(() => {
    if (!active) return;
    const main = scrollRoot.current;
    const check = () => {
      const anchor = getActive()?.anchor;
      if (!anchor) return;
      if (!anchor.isConnected) {
        close();
        return;
      }
      const box = anchor.getBoundingClientRect();
      const area = main?.getBoundingClientRect();
      if ((area && (box.bottom < area.top || box.top > area.bottom)) || !inSight(box, clippingBoxes(anchor.parentElement), { width: window.innerWidth, height: window.innerHeight })) close();
    };
    const timer = window.setInterval(check, 500);
    const stop = onAnchorMove(check, () => cardRef.current);
    return () => {
      window.clearInterval(timer);
      stop();
    };
  }, [active, close, scrollRoot, cardRef, getActive]);

  return active;
}

/**
 * Code in the card (a signature, a declaration), coloured once Shiki has the
 * grammar, plain until then. §18.8.12: `renderRef` wraps each type name the
 * text refers to; without it the names are plain.
 */
function CodeText({
  text,
  lang,
  refs,
  renderRef,
}: {
  text: string;
  lang: string;
  refs?: readonly ReviewViewHoverRef[] | undefined;
  renderRef?: ((ref: ReviewViewHoverRef, children: ReactNode, key: number) => ReactNode) | undefined;
}) {
  const [spans, setSpans] = useState<{ text: string; lines: SyntaxSpan[][] } | null>(null);
  useEffect(() => {
    let live = true;
    void highlightSnippet(text, lang).then((lines) => {
      if (live && lines) setSpans({ text, lines });
    });
    return () => {
      live = false;
    };
  }, [lang, text]);
  const lines = text.split("\n");
  const colored = spans?.text === text ? spans.lines : null;
  const clean = renderRef ? cleanRefs(text, refs) : [];
  let offset = 0;
  return (
    <>
      {lines.map((line, position) => {
        const from = offset;
        offset += line.length + 1;
        const lineSpans = colored?.[position] ?? [];
        const parts = clean.length > 0 ? refSegments(clean, from, from + line.length) : [{ start: from, end: from + line.length }];
        return (
          <Fragment key={position}>
            {parts.map((part, index) => {
              const drawn = <HighlightedLine end={part.end - from} key={index} spans={lineSpans} start={part.start - from} text={line} />;
              return part.ref && renderRef ? renderRef(part.ref, drawn, index) : drawn;
            })}
            {position < lines.length - 1 ? "\n" : null}
          </Fragment>
        );
      })}
    </>
  );
}

export interface HoverCardContext {
  /** §18.8.14 the view, keying the peek's cache. */
  viewId: string;
  positionScope: string;
  /** §18.8.21 a component's documentation page, for the peek's「文档」tab; absent: no such tab. */
  componentDoc?: (key: string) => Promise<ReviewViewComponentDoc>;
  /** §18.8.14 the definition route (or the dev sample's). */
  definition: (request: ReviewViewDefinitionRequest) => Promise<ReviewViewDefinitionSource>;
  /** §18.8.19 the lookup route (or the dev sample's); absent: the peek's code is not hoverable. */
  lookup?: LookupCaller;
  rebuildTypes?: () => Promise<void>;
  /** §18.8.18 the references routes (or the dev sample's); absent: the peek has no「引用」tab. */
  references?: (request: ReviewViewDefinitionRequest, retry?: boolean) => Promise<ReviewViewReferences>;
  referenceSource?: (request: ReviewViewDefinitionRequest & { path: string; line: number }) => Promise<ReviewViewDefinitionSource>;
  files: readonly DiffFile[];
  index: ReviewIndex;
  page: "unit" | "files" | "guide";
  depth: string;
  numbers: ReadonlyMap<string, number>;
  units: readonly NormalizedUnit[];
  projectUrl: string;
  headSha: string;
  /** §18.8.15: deleted lines' cards and their definitions are on this commit. */
  baseSha: string;
  /**
   * §18.8.22 the whole MR's files (with their lines as far as they are loaded), against which a level's
   * definition gets its「本次新增 / 修改 / 删除」badge — the MR's, also in a comparison. Absent: no badges.
   */
  changeFiles?: readonly DiffFile[];
}

function inPageSearch(current: URLSearchParams, hunkId: string, line: number, side: "new" | "old"): string {
  const next = new URLSearchParams(current);
  next.set("hunk", hunkId);
  next.set("side", side);
  next.set("line", String(line));
  return `?${next.toString()}`;
}

/** Where「跳到定义」/「在 diff 中打开」goes for a def in a hunk: that unit (another unit's hunk), the files view, or this page. */
function diffHref(target: Extract<DefinitionTarget, { kind: "diff" }>, context: HoverCardContext, searchParams: URLSearchParams): string {
  const unit = target.unitId ? context.units.find((candidate) => candidate.unitId === target.unitId) : undefined;
  const side = target.side ?? "new";
  // The unit page shows only its own hunks: a definition another unit owns opens that unit.
  return context.page === "unit" && unit
    ? lineSearch(unitSearch(unit.unitId, context.depth, target.hunkId), target.line, side)
    : context.page === "unit" && !context.index.unitByHunkId.get(target.hunkId)
      ? lineSearch(filesSearch(target.fileId, target.hunkId), target.line, side)
      : inPageSearch(searchParams, target.hunkId, target.line, side);
}

/**
 * §18.8.14「展开到此处」: the gap holding the line expands to the declaration
 * (and 5 lines around) and scrolls there. A page not showing that gap (the
 * unit page, without the file's other hunks) opens the file in the files view first.
 */
function revealDefinition(target: Extract<DefinitionTarget, { kind: "gap" }>, def: ReviewViewHoverDef | undefined, current: URLSearchParams, navigate: (to: string, reveal: RevealRequest) => void): void {
  const { first, last } = revealLines({ line: target.line, ...(def?.startLine !== undefined ? { startLine: def.startLine } : {}), ...(def?.endLine !== undefined ? { endLine: def.endLine } : {}) });
  const shown = [...document.querySelectorAll<HTMLElement>("[data-gap]")].some((bar) => {
    const [fileId, start] = (bar.dataset.gap ?? "").split(":");
    const end = bar.dataset.gapEnd ? Number(bar.dataset.gapEnd) : Number.POSITIVE_INFINITY;
    return fileId === target.fileId && Number(start) <= target.line && target.line <= end;
  });
  const next = new URLSearchParams(shown ? current : filesSearch(target.fileId));
  for (const key of ["from", "to", "commit"]) {
    const value = current.get(key);
    if (value) next.set(key, value);
  }
  navigate(`?${next.toString()}`, { fileId: target.fileId, first, last, line: target.line });
}

function Definition({ target, context, onNavigate }: { target: DefinitionTarget | null; context: HoverCardContext; onNavigate: (target: Extract<DefinitionTarget, { kind: "diff" | "gap" }>) => void }) {
  const [searchParams] = useSearchParams();
  if (!target) return null;
  switch (target.kind) {
    case "here":
      return <span>定义在此处</span>;
    case "external":
      return <span>定义在依赖 {target.name} 中</span>;
    case "gitlab":
      return (
        <a href={target.url} rel="noopener noreferrer" target="_blank" title={`${target.path}:${target.line}`}>
          在 GitLab 查看 {basename(target.path)}:{target.line} ↗
        </a>
      );
    case "gap":
      return (
        <button
          className="rv-definition-link"
          onClick={() => onNavigate(target)}
          title={`${target.path}:${target.line}（未改动的部分）`}
          type="button"
        >
          展开到此处 → {basename(target.path)}:{target.line}
        </button>
      );
    case "diff": {
      const unit = target.unitId ? context.units.find((candidate) => candidate.unitId === target.unitId) : undefined;
      const label = unit ? `${circledNumber(context.numbers.get(unit.unitId) ?? 0)} ${unit.title}` : `${basename(target.path)}:${target.line}`;
      const to = diffHref(target, context, searchParams);
      return (
        <Link onClick={event => {
          if (event.button || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
          event.preventDefault();
          onNavigate(target);
        }} title={`${target.path}:${target.line}`} to={to}>
          跳到定义 → {label}
        </Link>
      );
    }
  }
}

const LONG_SIGNATURE_LINES = 12;
const PEEK_OPEN_MS = 150;
const PEEK_CLOSE_MS = 180;
const PEEK_WIDTH = 440;

function refButtonOf(target: EventTarget | null): HTMLElement | null {
  return target instanceof Element ? target.closest<HTMLElement>(".rv-sym[data-sym]") : null;
}

interface Peek {
  id: string;
  anchor: HTMLElement;
}

/**
 * §18.8.12 the card's code with its type names live: a resolved name is a
 * button (hover / focus: mini-card, click: drill), an unresolved one a muted
 * dotted run with「未能解析 X 的定义」, a ref to a symbol the slice lacks plain.
 */
export function CardCode({
  content,
  symbols,
  peekId,
  onDrill,
}: {
  content: Pick<CardContent, "text" | "refs" | "lang">;
  symbols: Readonly<Record<string, ReviewViewHoverSymbol>>;
  peekId?: string | undefined;
  onDrill: (id: string) => void;
}) {
  const renderRef = (ref: ReviewViewHoverRef, children: ReactNode, key: number): ReactNode => {
    const resolved = refTarget(ref, symbols);
    const label = content.text.slice(ref.at, ref.at + ref.len);
    if (!resolved) return <Fragment key={key}>{children}</Fragment>;
    if (resolved.kind === "unresolved") {
      return (
        <span className="rv-sym-unresolved" key={key} {...tip(`未能解析 ${label} 的定义`)}>
          {children}
        </span>
      );
    }
    const open = peekId === resolved.id;
    return (
      <button
        aria-controls={open ? "rv-hover-peek" : undefined}
        aria-expanded={open}
        aria-label={`查看 ${label} 的声明`}
        className="rv-sym"
        data-sym={resolved.id}
        key={key}
        onClick={() => onDrill(resolved.id)}
        type="button"
      >
        {children}
      </button>
    );
  };
  return <CodeText lang={content.lang} refs={content.refs} renderRef={renderRef} text={content.text} />;
}

/** §18.8.12 over a drilled card:「←」, the breadcrumb (token › … › here) and close; then「已钉住 · Esc 关闭」. */
export function DrillHeader({
  name,
  trail,
  symbols,
  onLevel,
  onClose,
}: {
  name: string;
  trail: readonly string[];
  symbols: Readonly<Record<string, ReviewViewHoverSymbol>>;
  onLevel: (level: number) => void;
  onClose: () => void;
}) {
  return (
    <>
      <div className="rv-drill-nav">
        <button aria-label="返回上一层" className="rv-drill-back" onClick={() => onLevel(trail.length - 1)} type="button">
          ←
        </button>
        <nav aria-label="类型下钻路径" className="rv-crumbs">
          {crumbs(name, trail, symbols).map((crumb, position) => (
            <Fragment key={position}>
              {position > 0 ? (
                <span aria-hidden="true" className="rv-crumb-sep">
                  ›
                </span>
              ) : null}
              {"ellipsis" in crumb ? (
                <span className="rv-crumb-more">…</span>
              ) : crumb.current ? (
                <strong aria-current="page">{crumb.label}</strong>
              ) : (
                <button className={crumb.level === 0 ? "rv-crumb-root" : undefined} onClick={() => onLevel(crumb.level)} title={crumb.label} type="button">
                  {crumb.label}
                </button>
              )}
            </Fragment>
          ))}
        </nav>
        <button aria-label="关闭类型卡片" className="rv-card-close" onClick={onClose} type="button">
          <Icon name="close" />
        </button>
      </div>
      <div className="rv-pin-indicator rv-pin-under-nav">
        <Icon name="pin" />
        已钉住 · Esc 关闭
      </div>
    </>
  );
}

/** §18.8.12 the read-only mini-card under a type name: its declaration (eight lines at most), doc and where it is defined. */
function PeekCard({ peek, symbol, peekRef, onPointerEnter, onPointerLeave, changeFiles }: { peek: Peek; symbol: ReviewViewHoverSymbol; peekRef: RefObject<HTMLDivElement>; onPointerEnter: () => void; onPointerLeave: (event: PointerEvent<HTMLElement>) => void; changeFiles?: readonly DiffFile[] | undefined }) {
  const [placement, setPlacement] = useState<{ left: number; top: number; width: number } | null>(null);
  useLayoutEffect(() => {
    const box = peekRef.current;
    if (!box || !peek.anchor.isConnected) return;
    const anchor = peek.anchor.getBoundingClientRect();
    const position = cardPosition(anchor, PEEK_WIDTH, box.getBoundingClientRect().height, { width: window.innerWidth, top: 0, bottom: window.innerHeight });
    setPlacement((previous) => (previous && previous.left === position.left && previous.top === position.top && previous.width === position.width ? previous : { left: position.left, top: position.top, width: position.width }));
  });
  const where = definitionLabel(symbol.def);
  return (
    <div
      aria-label={`${symbol.name} 的声明预览`}
      className="rv-hover-peek"
      id="rv-hover-peek"
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      ref={peekRef}
      role="tooltip"
      style={placement ? { left: placement.left, top: placement.top, width: placement.width } : { visibility: "hidden" }}
    >
      <div className="rv-peek-title">
        <span>{symbol.name}</span>
        <span>只读预览</span>
      </div>
      <div className="rv-hover-signature">
        <pre translate="no">
          <CodeText lang="typescript" text={symbol.text} />
        </pre>
        {symbol.truncated ? <p className="rv-truncation">声明过长，已截断</p> : null}
      </div>
      {symbol.doc ? <div className="rv-hover-doc">{docParts(symbol.doc).map((part, position) => (part.code ? <code key={position}>{part.text}</code> : <Fragment key={position}>{part.text}</Fragment>))}</div> : null}
      {where ? (
        <div className="rv-hover-footer">
          <span className="rv-definition">
            {where}
            <ChangeBadge change={changeFiles ? defChange(symbol.def, changeFiles, symbol.name) : null} />
          </span>
        </div>
      ) : null}
    </div>
  );
}

/**
 * The floating card for the active token; one per page. §18.8.12: type names
 * in its code are buttons — hovering (or focusing) one opens a read-only
 * mini-card, clicking it drills the card into that symbol (pinning it), with
 * 「←」 and a breadcrumb back up.
 */
export function HoverCardLayer({ controller, hover, context, scrollRoot }: { controller: HoverCardController; hover: HoverFiles; context: HoverCardContext; scrollRoot: RefObject<HTMLElement> }) {
  const { cardRef, close, moveTo, pin, escapeRef, peek: defPeek, openPeek, setPeekTab, pushChain, popChain, closePeek, jumpRef } = controller;
  const active = useActiveToken(controller, scrollRoot);
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const location = useLocation();
  // A gap has no hunk URL. Replay its line range on Forward, and discard
  // an unclaimed request on navigation before another commit can mount it.
  useEffect(() => {
    const reveal = backOf(location.state, context.positionScope)?.reveal;
    if (reveal && !returnOf(location.state, context.positionScope)) return requestReveal(reveal);
  }, [location.key, location.state, context.positionScope]);
  const slice = active ? hover.slices[active.fileId] : undefined;
  const token: ReviewViewHoverToken | undefined = active ? (active.side === "old" ? slice?.oldTokens : slice?.tokens)?.[active.index] : undefined;
  const symbols: Readonly<Record<string, ReviewViewHoverSymbol>> = (active ? hover.slices[active.fileId]?.symbols : undefined) ?? EMPTY_SYMBOLS;
  const [expanded, setExpanded] = useState(false);
  const [trail, setTrail] = useState<string[]>([]);
  /** §18.8.21 a component's (or its attribute's) card:「类型」or「文档」. */
  const [cardTab, setCardTab] = useState<CardTab>("type");
  const [peek, setPeek] = useState<Peek | null>(null);
  const peekRef = useRef<HTMLDivElement>(null);
  const peekTimer = useRef<number>();
  const refocus = useRef(false);
  const [placement, setPlacement] = useState<{ left: number; top: number; width: number; maxHeight: number } | null>(null);
  /** §18.8.21 the card shows its「文档」tab (set while rendering, read by `place`). */
  const docTabRef = useRef(false);
  /** §18.8.21 a tab was just switched: the pressed tab and where it was on screen, for `place` to put it back. */
  const tabSwitchRef = useRef<{ index: number; left: number; top: number } | null>(null);
  /** §18.8.21 after a tab switch the card stays where the switch left it (following its anchor), for this anchor only. */
  const lockRef = useRef<{ anchorElement: HTMLElement; left: number; top: number; width: number; anchor: { left: number; top: number } } | null>(null);
  useEffect(() => {
    setExpanded(false);
    setTrail([]);
    setCardTab("type");
    setPeek(null);
    window.clearTimeout(peekTimer.current);
  }, [active?.anchor]);
  useEffect(() => () => window.clearTimeout(peekTimer.current), []);

  const peekRefState = useRef<Peek | null>(null);
  peekRefState.current = peek;
  const hidePeek = useCallback(() => {
    window.clearTimeout(peekTimer.current);
    setPeek(null);
  }, []);
  const showPeekSoon = useCallback((anchor: HTMLElement) => {
    const id = anchor.dataset.sym;
    if (!id) return;
    window.clearTimeout(peekTimer.current);
    peekTimer.current = window.setTimeout(() => {
      if (anchor.isConnected) setPeek({ id, anchor });
    }, PEEK_OPEN_MS);
  }, []);
  const hidePeekSoon = useCallback(() => {
    window.clearTimeout(peekTimer.current);
    peekTimer.current = window.setTimeout(hidePeek, PEEK_CLOSE_MS);
  }, [hidePeek]);

  // Esc closes the mini-card first, then (useHoverCard) the card.
  useEffect(() => {
    escapeRef.current = () => {
      if (!peekRefState.current) return false;
      hidePeek();
      return true;
    };
    return () => {
      escapeRef.current = null;
    };
  }, [escapeRef, hidePeek]);

  const drill = useCallback(
    (id: string) => {
      hidePeek();
      pin();
      // The pressed name goes away with the old content: keep focus in the card (on「←」), or Esc and Tab lose their place.
      refocus.current = true;
      setExpanded(false);
      setTrail((current) => drillInto(current, id));
    },
    [hidePeek, pin],
  );
  const goTo = useCallback(
    (level: number) => {
      hidePeek();
      refocus.current = true;
      setExpanded(false);
      setTrail((current) => current.slice(0, level));
    },
    [hidePeek],
  );

  // After a step the button that was pressed is gone: put focus on「←」, or the close button at the top.
  useEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    const card = cardRef.current;
    (card?.querySelector<HTMLElement>(".rv-drill-back") ?? card?.querySelector<HTMLElement>(".rv-card-close"))?.focus({ preventScroll: true });
  }, [trail, cardRef]);

  const place = useCallback(() => {
    const card = cardRef.current;
    const anchor = active?.anchor;
    if (!card || !anchor?.isConnected) return;
    const box = anchor.getBoundingClientRect();
    const area = scrollRoot.current?.getBoundingClientRect();
    const viewport = { width: window.innerWidth, top: area?.top ?? 0, bottom: Math.min(window.innerHeight - 88, area?.bottom ?? window.innerHeight) };
    const height = card.getBoundingClientRect().height;
    const docs = docTabRef.current;
    const wanted = docs ? DOC_CARD_WIDTH : CARD_WIDTH;
    if (lockRef.current && lockRef.current.anchorElement !== anchor) lockRef.current = null;
    const lock = lockRef.current;
    const pressed = tabSwitchRef.current;
    // Locked: where the last switch left it, at the width it settled on (a new switch starts from the new tab's width).
    let position = lock ? lockedCardPosition(lock, box, pressed ? wanted : lock.width, viewport) : cardPosition(box, wanted, height, viewport, { keepWidth: docs });
    // §18.8.21 a tab switch changes the card's width and height: move the card so the pressed tab stays under the
    // pointer (and the pointer inside the card), then keep it there. Measured on the card itself, a few rounds as the
    // width depends on where the card lands.
    if (pressed) {
      tabSwitchRef.current = null;
      position = settleTabSwitch(position, pressed, viewport, (at) => {
        card.style.left = `${at.left}px`;
        card.style.top = `${at.top}px`;
        card.style.width = `${at.width}px`;
        return card.querySelectorAll<HTMLElement>("[role=tab]")[pressed.index]?.getBoundingClientRect() ?? null;
      });
      lockRef.current = { anchorElement: anchor, left: position.left, top: position.top, width: position.width, anchor: { left: box.left, top: box.top } };
    }
    const locked = lockRef.current;
    if (locked) {
      const top = lockedCardTop(position.top, card.scrollHeight, viewport);
      if (top !== position.top) {
        locked.top += top - position.top;
        position = { ...position, top };
      }
    }
    const maxHeight = Math.max(80, locked ? viewport.bottom - 8 - position.top : viewport.bottom - viewport.top - 16);
    setPlacement((previous) =>
      previous && previous.left === position.left && previous.top === position.top && previous.width === position.width && previous.maxHeight === maxHeight
        ? previous
        : { left: position.left, top: position.top, width: position.width, maxHeight },
    );
  }, [active?.anchor, cardRef, scrollRoot]);

  // §18.8.21 switching「类型 | 文档」pins the card (a resize must not read as the pointer leaving) and keeps the pressed tab in place.
  const switchTab = useCallback(
    (next: CardTab) => {
      const tab = cardRef.current?.querySelectorAll<HTMLElement>("[role=tab]")[next === "type" ? 0 : 1];
      if (tab) {
        const box = tab.getBoundingClientRect();
        tabSwitchRef.current = { index: next === "type" ? 0 : 1, left: box.left, top: box.top };
      }
      pin();
      setCardTab(next);
    },
    [cardRef, pin],
  );

  // §18.8.21 D opens the component's whole documentation while its card is open, hovered or focused (not Alt + D:
  // browsers keep that for the address bar). Text fields keep the letter.
  const openDocsRef = useRef<(() => void) | undefined>(undefined);
  const cardOpen = Boolean(active);
  useEffect(() => {
    if (!cardOpen) return;
    const keydown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || isTypingTarget(event.target) || !matchesShortcut(event, "card-docs")) return;
      const open = openDocsRef.current;
      if (!open) return;
      event.preventDefault();
      open();
    };
    document.addEventListener("keydown", keydown);
    return () => document.removeEventListener("keydown", keydown);
  }, [cardOpen]);

  useLayoutEffect(place);
  // The card follows its token on any scroll (the main area, a code pane, the definition peek's code) and resize; a
  // mini-card closes, as its type name moved.
  useEffect(() => {
    if (!active) return;
    return onAnchorMove(
      () => {
        place();
        hidePeek();
      },
      () => cardRef.current,
    );
  }, [active, hidePeek, place, cardRef]);

  // §18.8.14 the definition peek: answers cached per page (50, least recently used out), one fetch per definition.
  const cache = useMemo(() => new PeekCache(), [context.viewId]);
  const definition = context.definition;
  const loadDefinition = useCallback(
    (request: ReviewViewDefinitionRequest) => cache.get(peekCacheKey(context.viewId, request), () => definition(request)),
    [cache, context.viewId, definition],
  );
  // §18.8.21 documentation pages, once per page and key.
  const docCache = useMemo(() => new Map<string, Promise<ReviewViewComponentDoc>>(), [context.viewId]);
  const componentDocCall = context.componentDoc;
  const loadComponentDoc = useCallback(
    (key: string) => {
      const cached = docCache.get(key);
      if (cached) return cached;
      const loading = componentDocCall ? componentDocCall(key) : Promise.reject(new Error("没有文档接口"));
      docCache.set(key, loading);
      loading.catch(() => docCache.delete(key));
      return loading;
    },
    [docCache, componentDocCall],
  );
  const definitionContext = useCallback(
    (fileId: string, line: number, anchor: HTMLElement, side: "new" | "old" = "new") => {
      const hunkId = anchor.closest<HTMLElement>("[data-hunk]")?.dataset.hunk;
      const owner = hunkId ? context.index.unitByHunkId.get(hunkId) : undefined;
      return {
        fileId,
        line,
        side,
        baseSha: context.baseSha,
        ...(owner ? { ownerUnitId: owner.unitId } : {}),
        files: context.files,
        unitByHunkId: context.index.unitByHunkId,
        projectUrl: context.projectUrl,
        headSha: context.headSha,
      };
    },
    [context],
  );
  // §18.8.18 the「引用」tab: lists cached like definitions (a `pending` one is asked again fresh), previews too.
  const referencesCache = useMemo(() => new PeekCache<ReviewViewReferences>(), [context.viewId]);
  const referenceSourceCache = useMemo(() => new PeekCache(), [context.viewId]);
  const references = context.references;
  const referenceSource = context.referenceSource;
  const loadReferences = useCallback(
    (request: ReviewViewDefinitionRequest, fresh?: boolean, retry?: boolean) => {
      if (!references) return Promise.reject(new Error("no references route"));
      const key = referencesCacheKey(context.viewId, request);
      if (fresh || retry) referencesCache.forget(key);
      return referencesCache.get(key, () => references(request, retry)).then((answer) => {
        // Another reader can rebuild the index while this view stays open.
        if (answer.status !== "ready" || answer.partial) referencesCache.forget(key);
        return answer;
      });
    },
    [references, referencesCache, context.viewId],
  );
  // Stable per level: the preview refetches only when the level or the place changes, not on every layer render.
  const loadReferenceSource = useCallback(
    (place: { path: string; line: number }, range?: { start: number; end: number }) => {
      if (!defPeek || !referenceSource) return Promise.reject(new Error("no references route"));
      const request = { ...peekRequest(defPeek), path: place.path, line: place.line, ...(range ?? {}) };
      return referenceSourceCache.get(referenceSourceCacheKey(context.viewId, request), () => referenceSource(request));
    },
    [defPeek, referenceSource, referenceSourceCache, context.viewId],
  );
  // All three entrances (token, type card and inline preview) share the same
  // history entry and return to the exact side and token after lazy loading.
  const jumpToDefinition = useCallback((anchor: HTMLElement, target: Extract<DefinitionTarget, { kind: "diff" | "gap" }>,
    def: ReviewViewHoverDef | undefined) => {
    const address = peekAddress(anchor);
    const file = address && context.files.find(candidate => candidate.fileId === address.fileId);
    const path = address?.side === "old" ? file?.oldPath : file?.newPath;
    const line = anchor.closest("code[data-number]")?.getAttribute("data-number");
    const label = basename(path ?? "") + (line ? ":" + line : "");
    if (scrollRoot.current) rememberReviewAnchor(scrollRoot.current, anchor, context.positionScope);
    const go = (to: string, reveal?: RevealRequest) => navigate(to, { state: { rvBack: {
      label: label || "原位置", scope: context.positionScope, ...(reveal && { reveal }),
    } } });
    if (target.kind === "diff") go(diffHref(target, context, searchParams));
    else revealDefinition(target, def, searchParams, go);
  }, [context, navigate, scrollRoot, searchParams]);
  const peekAction = useCallback(
    (action: PeekAction, def: ReviewViewHoverDef | undefined) => {
      if (action.kind === "gitlab" || !defPeek) return;
      jumpToDefinition(defPeek.anchor, action.target, def);
      closePeek();
    },
    [closePeek, defPeek, jumpToDefinition],
  );
  // Ctrl / ⌘ + click (or Enter) on a token: straight to its definition; a dependency's (nowhere to go) peeks instead.
  useLayoutEffect(() => {
    jumpRef.current = (anchor) => {
      const address = parseAddress(anchor.dataset.tok);
      const jumpedSlice = address ? hover.slices[address.fileId] : undefined;
      const jumped = address ? (address.side === "old" ? jumpedSlice?.oldTokens : jumpedSlice?.tokens)?.[address.index] : undefined;
      if (!address || !jumped) return;
      const target = definitionTarget(jumped.def, definitionContext(address.fileId, jumped.line, anchor, address.side));
      close();
      if (target?.kind === "diff" || target?.kind === "gap") jumpToDefinition(anchor, target, jumped.def);
      else if (target?.kind === "gitlab") window.open(target.url, "_blank", "noopener,noreferrer");
      else openPeek(anchor);
    };
    return () => {
      jumpRef.current = null;
    };
  }, [jumpRef, hover.slices, definitionContext, close, jumpToDefinition, openPeek]);

  // §18.8.4 a loading card follows its word: once the slice is here it moves (in place, same pin) to the
  // real token covering the word, or closes when the word has none; nothing coming (unavailable) closes it.
  const held = useRef<{ anchor: HTMLElement; top: number; moving?: boolean } | null>(null);
  const probe = active?.probe;
  const probeState: ProbeCardState | null = probe
    ? probeCardState(
        hover.summary,
        probe.fileId,
        hover.slices[probe.fileId],
        hover.errors[probe.fileId],
        probeFilePending(hover, probe),
      )
    : null;
  useLayoutEffect(() => {
    if (!active?.probe || !probeState) return;
    if (probeState.kind === "none") {
      close();
      return;
    }
    // Settled, or (§18.8.4 per-file writes) still generating with part of the file already written.
    if (probeState.kind !== "settled" && probeState.kind !== "generating") return;
    const slice = hover.slices[active.probe.fileId];
    const index = slice ? probeToken(slice, active.probe) : undefined;
    const element = index === undefined ? null : findToken(tokenAddress(active.probe.fileId, index, active.probe.side), active.hunkId, active.anchor);
    if (element) {
      if (held.current) held.current = { ...held.current, anchor: element, moving: true };
      moveTo(element);
    } else if (probeState.kind === "settled") close();
  }, [active, probeState?.kind, hover.slices, close, moveTo]);

  // §18.8.4 the reader is waiting on the word under the pointer: when the index is applied or the slice
  // arrives, the toolbar's「生成中」line goes and diagnostic bars may come in above it. Keep the word (and
  // so the card) where it was on screen by scrolling the main area by the shift. Scrolling, resizing or
  // opening another token re-measures or lets go.
  useLayoutEffect(() => {
    const anchor = active?.anchor;
    if (!anchor) {
      held.current = null;
      return;
    }
    // Moving to the real token: its render is next.
    if (held.current?.moving && held.current.anchor !== anchor) return;
    if (!anchor.isConnected) {
      held.current = null;
      return;
    }
    if (held.current) held.current.moving = false;
    if (held.current?.anchor !== anchor) {
      held.current = active.probe ? { anchor, top: anchor.getBoundingClientRect().top } : null;
      return;
    }
    const top = anchor.getBoundingClientRect().top;
    const shift = top - held.current.top;
    const main = scrollRoot.current;
    if (main && Math.abs(shift) >= 1) main.scrollTop += shift;
    held.current.top = anchor.getBoundingClientRect().top;
  });
  useEffect(() => {
    const main = scrollRoot.current;
    if (!active || !main) return;
    const measure = () => {
      const current = held.current;
      if (current?.anchor.isConnected) current.top = current.anchor.getBoundingClientRect().top;
    };
    main.addEventListener("scroll", measure, { passive: true });
    window.addEventListener("resize", measure);
    return () => {
      main.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
    };
  }, [active, scrollRoot]);

  // The panel is portaled into the slot row DiffSection draws under the token's row, as wide as the visible diff.
  const [slot, setSlot] = useState<{ element: HTMLElement; width: number } | null>(null);
  useLayoutEffect(() => {
    const find = () => {
      const element = defPeek ? document.getElementById(peekSlotId(defPeek.rowId)) : null;
      const width = element?.closest<HTMLElement>(".rv-diff-scroll")?.clientWidth ?? 0;
      setSlot((previous) => (previous?.element === element && previous?.width === width ? previous : element ? { element, width } : null));
    };
    find();
    if (!defPeek) return;
    const timer = window.setInterval(find, 300);
    window.addEventListener("resize", find);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("resize", find);
    };
  }, [defPeek]);

  // A sticky file header may be many screens below its inline panel.
  useLayoutEffect(() => {
    if (defPeek?.index === "file" && slot?.element.id === peekSlotId(defPeek.rowId)) slot.element.scrollIntoView({ block: "nearest" });
  }, [defPeek?.index, defPeek?.rowId, slot?.element]);

  // §18.8.19 the peek's code: any identifier opens a lookup card (new side only, with the lookup route).
  const lookupCall = context.lookup;
  const chain = defPeek?.chain ?? [];
  const lastChain = chain[chain.length - 1];
  const peekFile = defPeek && context.files.find(file => file.fileId === defPeek.fileId);
  const peekPath = (defPeek?.side === "old" ? (peekFile?.oldPath ?? peekFile?.newPath) : (peekFile?.newPath ?? peekFile?.oldPath)) ?? "";
  const peekSlice = defPeek && hover.slices[defPeek.fileId];
  const peekSymbols = peekSlice?.symbols ?? EMPTY_SYMBOLS;
  const peekToken = defPeek && defPeek.index !== "file" ? (defPeek.side === "old" ? peekSlice?.oldTokens : peekSlice?.tokens)?.[defPeek.index] : undefined;
  const fileDef = defPeek?.index === "file" ? reviewFileDefinition(peekFile ?? undefined) : undefined;
  const baseLevel: CardContent | undefined = fileDef
    ? { def: fileDef, text: `module "${fileDef.path}"`, lang: "typescript", truncated: false }
    : peekToken && defPeek ? cardContent(peekToken, peekPath, defPeek.trail, peekSymbols) : undefined;
  const tokenAnchor: ReviewViewLookupAnchor | null = defPeek && defPeek.side === "new"
    ? { token: { fileId: defPeek.fileId, side: "new", token: defPeek.index, ...(defPeek.trail.length ? { symbol: defPeek.trail[defPeek.trail.length - 1]! } : {}) } }
    : null;
  const lookupAt: ReviewViewLookupAnchor | null = lastChain ? { lookup: lastChain.at } : tokenAnchor;
  const lookupPath = lastChain?.def.path ?? baseLevel?.def?.path ?? "";
  const peekLookup = usePeekLookup(
    lookupCall && lookupAt && defPeek && (defPeek.tab ?? "definition") === "definition"
      ? { viewId: context.viewId, at: lookupAt, call: lookupCall, path: lookupPath, onOpen: pushChain, docSummary: hover.summary, components: { CardCode, DrillHeader } }
      : null,
  );
  /** §18.8.19 the files an on-demand references answer listed, for their previews. */
  const ondemandFiles = useRef<Record<string, string>>({});
  const ondemandOf = useCallback(
    async (at: ReviewViewLookupAnchor, def: ReviewViewHoverDef | undefined, fallback: ReviewViewReferences): Promise<ReviewViewReferences> => {
      if (!lookupCall || (!def?.col && !def?.module)) return fallback;
      const { body } = await lookupCall({ at, kind: def.module ? "fileReferences" : "references", line: def.line, col: def.col ?? 1 });
      if (body.status === "ready" && body.references) {
        ondemandFiles.current = body.fileAt ?? {};
        return body.references;
      }
      if (body.status === "pending") return { ...fallback, status: "pending", computing: "ondemand" };
      return fallback;
    },
    [lookupCall],
  );

  // Loaders keep their identity while their level does: the peek and the「引用」tab
  // refetch when a loader changes, and the layer re-renders on every hover.
  const baseKey = `${context.viewId}|${JSON.stringify(tokenAnchor)}`;
  const chainKey = `${context.viewId}|${lastChain?.at ?? ""}`;
  const baseReferencesLoad = useKeyed(baseKey, async (request: ReviewViewDefinitionRequest, fresh?: boolean, retry?: boolean) => {
    const answer = await loadReferences(request, fresh, retry);
    // §18.8.18 the server ran (or tried) the on-demand fallback itself: its answer stands.
    if (answer.source === "precise" || answer.source === "ondemand" || answer.computing === "ondemand" || answer.ondemand || answer.reason === "lib_global" || !tokenAnchor) return answer;
    return ondemandOf(tokenAnchor, baseLevel?.def, answer);
  });
  const baseReferenceSource = useKeyed(baseKey, (place: { path: string; line: number }, range?: { start: number; end: number }) => {
    const at = ondemandFiles.current[place.path];
    return at && lookupCall ? lookupSource(lookupCall, at, place.line, range) : loadReferenceSource(place, range);
  });
  const chainLoad = useKeyed(chainKey, (request: ReviewViewDefinitionRequest) =>
    lastChain && lookupCall
      ? lookupSource(lookupCall, lastChain.at, lastChain.def.line, request.start !== undefined && request.end !== undefined ? { start: request.start, end: request.end } : undefined)
      : Promise.reject(new Error("no lookup level")),
  );
  const chainReferencesLoad = useKeyed(chainKey, () =>
    lastChain ? ondemandOf({ lookup: lastChain.at }, lastChain.def, { status: "pending", computing: "ondemand" as const, total: 0, listed: 0, changed: 0, files: [] }) : Promise.reject(new Error("no lookup level")),
  );
  const chainReferenceSource = useKeyed(chainKey, (place: { path: string; line: number }, range?: { start: number; end: number }) => {
    const at = ondemandFiles.current[place.path];
    return at && lookupCall ? lookupSource(lookupCall, at, place.line, range) : Promise.reject(new Error("no anchor"));
  });

  const peekNode = (() => {
    if (!defPeek || !slot || !baseLevel) return null;
    const level = baseLevel;
    // §18.8.21 every trail level of the token's peek; a lookup level only when it is the component again.
    const peekDocKey =
      defPeek.side !== "new" || !peekToken ? lastChain?.docKey : lastChain ? lastChain.docKey ?? docKeyAt(peekToken, { name: lastChain.name, ...(lastChain.def.external ? { external: lastChain.def.external } : {}) }) : docRefOf(peekToken)?.doc;
    const levelTarget = definitionTarget(level.def, definitionContext(defPeek.fileId, peekToken?.line ?? -1, defPeek.anchor, defPeek.side));
    const toLevel = (next: string[]) => {
      hidePeek();
      openPeek(defPeek.anchor, next, defPeek.tab);
    };
    const miniSymbol = peek && peek.anchor.closest(".rv-def-peek") ? peekSymbols[peek.id] : undefined;
    const levelRequest = peekRequest(defPeek);
    const referenceProps = references && referenceSource && (defPeek.side === "new" || level.def?.side === "base")
      ? {
          load: loadReferences,
          loadSource: loadReferenceSource,
          ...(chain.length === 0 && level.def?.module && defPeek.side === "new" && context.rebuildTypes ? { rebuildTypes: context.rebuildTypes } : {}),
          ...(peekToken && { here: { path: peekPath, line: peekToken.line } }),
          placeTarget: (path: string, place: ReviewViewReferencePlace) => {
            const fileId = defPeek.side === "old"
              ? context.files.find(file => file.change !== "added" && file.oldPath === path)?.fileId
              : fileIdOfPath(context.files, path);
            // Line -1: a place is never「here」, not even the reader's own line.
            return definitionTarget({ path, line: place.line, ...(fileId ? { fileId } : {}),
              ...(defPeek.side === "old" && { side: "base" as const }) }, definitionContext(defPeek.fileId, -1, defPeek.anchor, defPeek.side));
          },
          onAction: (action: PeekAction, path: string, place: ReviewViewReferencePlace) => peekAction(action, { path, line: place.line }),
          ...(level.def?.external ? { external: level.def.external } : {}),
          // §18.8.19 the preview's words hover (and drill) like the definition tab's, in the place's own file.
          ...(lookupCall && defPeek.side === "new" ? { lookup: { viewId: context.viewId, call: lookupCall, anchorOf: (path: string) => ondemandFiles.current[path], onOpen: pushChain, docSummary: hover.summary, components: { CardCode, DrillHeader } } } : {}),
        }
      : undefined;
    // §18.8.19 references: precise and code index first; without a precise list, the lookup session's.
    const baseReferences = referenceProps && tokenAnchor && !level.def?.module
      ? {
          ...referenceProps,
          load: baseReferencesLoad,
          loadSource: baseReferenceSource,
        }
      : referenceProps;
    // §18.8.19 a level reached through a lookup card: its file, its signature, its references.
    const chained = lastChain && lookupCall
      ? {
          def: lastChain.def,
          doc: lastChain.content.doc,
          request: { ...levelRequest, symbol: `@${lastChain.at}` },
          load: chainLoad,
          signature: (
            <CardCode
              content={lastChain.content}
              onDrill={(id) => {
                const symbol = lastChain.symbols[id];
                const at = lastChain.symbolAt[id];
                if (symbol?.def && at) pushChain({ at, def: symbol.def, name: symbol.name, content: { id, text: symbol.text, ...(symbol.refs ? { refs: symbol.refs } : {}), ...(symbol.doc ? { doc: symbol.doc } : {}), def: symbol.def, lang: "typescript", truncated: Boolean(symbol.truncated) }, symbols: lastChain.symbols, symbolAt: lastChain.symbolAt }, defPeek.tab ?? "definition");
              }}
              symbols={lastChain.symbols}
            />
          ),
          references: referenceProps
            ? {
                ...referenceProps,
                here: undefined,
                load: chainReferencesLoad,
                loadSource: chainReferenceSource,
                ...(lastChain.def.external ? { external: lastChain.def.external } : {}),
              }
            : undefined,
        }
      : undefined;
    return createPortal(
      <div
        className="rv-def-peek-frame"
        onBlur={(event) => {
          if (refButtonOf(event.target) && !refButtonOf(event.relatedTarget)) hidePeekSoon();
        }}
        onFocus={(event) => {
          const button = refButtonOf(event.target);
          if (button && (event.target as HTMLElement).matches(":focus-visible")) showPeekSoon(button);
        }}
        onPointerOut={(event) => {
          const button = refButtonOf(event.target);
          if (!button || button.contains(event.relatedTarget as Node | null)) return;
          if (peekRef.current?.contains(event.relatedTarget as Node | null)) return;
          hidePeekSoon();
        }}
        onPointerOver={(event) => {
          const button = refButtonOf(event.target);
          if (!button || button.contains(event.relatedTarget as Node | null)) return;
          showPeekSoon(button);
        }}
        style={slot.width > 0 ? { width: slot.width } : undefined}
      >
        <DefinitionPeek
          def={chained?.def ?? level.def}
          change={context.changeFiles ? defChange(chained?.def ?? level.def, context.changeFiles, chained ? chain[chain.length - 1]?.name : (defPeek.trail.length > 0 ? peekSymbols[defPeek.trail[defPeek.trail.length - 1]!]?.name : defPeek.anchor.textContent) ?? undefined) : null}
          doc={chained ? chained.doc : level.doc}
          key={`${defPeek.fileId}#${defPeek.index}`}
          load={chained?.load ?? loadDefinition}
          name={fileDef ? basename(fileDef.path) : defPeek.anchor.textContent ?? ""}
          onAction={(action) => peekAction(action, chained?.def ?? level.def)}
          onClose={() => {
            hidePeek();
            closePeek(true);
          }}
          onEscape={() => {
            if (peekLookup.escape()) return true;
            if (!peekRefState.current) return false;
            hidePeek();
            return true;
          }}
          onLevel={(depth) => toLevel(defPeek.trail.slice(0, Math.max(0, depth)))}
          request={chained?.request ?? levelRequest}
          {...(chained ? {} : { codeNames: codeRefNames(level.text, level.refs, peekSymbols), onDrill: (id: string) => toLevel(drillInto(defPeek.trail, id)) })}
          peekId={peek?.id}
          onTab={setPeekTab}
          {...((chained ? chained.references : baseReferences) ? { references: (chained ? chained.references : baseReferences)! } : {})}
          {...(peekDocKey && context.componentDoc ? { docs: { key: peekDocKey, load: loadComponentDoc } } : {})}
          tab={defPeek.tab ?? "definition"}
          signature={chained?.signature ?? <CardCode content={level} onDrill={(id) => toLevel(drillInto(defPeek.trail, id))} peekId={peek?.id} symbols={peekSymbols} />}
          symbols={peekSymbols}
          target={chained ? definitionTarget(chained.def, definitionContext(defPeek.fileId, -1, defPeek.anchor, "new")) : levelTarget}
          trail={defPeek.trail}
          chainNames={chain.map((entry) => entry.name)}
          onChainBack={popChain}
          {...(peekLookup.handlers ? { codeHover: peekLookup.handlers } : {})}
          overlay={peekLookup.card}
        />
        {peek && miniSymbol ? (
          <PeekCard
            onPointerEnter={() => window.clearTimeout(peekTimer.current)}
            onPointerLeave={(event) => {
              if (!peek.anchor.contains(event.relatedTarget as Node | null)) hidePeekSoon();
            }}
            peek={peek}
            peekRef={peekRef}
            symbol={miniSymbol}
            changeFiles={context.changeFiles}
          />
        ) : null}
      </div>,
      slot.element,
    );
  })();

  docTabRef.current = false;
  openDocsRef.current = undefined;
  // A closed card forgets where a tab switch locked it: hovering the same token again places it afresh.
  if (!active) lockRef.current = null;
  if (active?.probe && probeState && (probeState.kind === "generating" || probeState.kind === "loading" || probeState.kind === "error")) {
    const fileId = active.probe.fileId;
    return (
      <>
        {peekNode}
        <section
          aria-busy={probeState.kind !== "error"}
          aria-label={`${active.anchor.textContent ?? ""} 的类型`}
          aria-modal="false"
          className="rv-hover-card rv-hover-card-loading"
          onPointerEnter={controller.cardPointerEnter}
          onPointerLeave={controller.cardPointerLeave}
          ref={cardRef}
          role="dialog"
          style={placement ? { left: placement.left, top: placement.top, width: placement.width, maxHeight: placement.maxHeight } : { visibility: "hidden" }}
        >
          {active.pinned ? <PinnedHeader onClose={() => close(true)} /> : null}
          <ProbeCardBody onRetry={() => hover.retry(fileId)} state={probeState} />
        </section>
      </>
    );
  }
  if (!active || !token || !hover.summary) return peekNode;
  const file = context.files.find((candidate) => candidate.fileId === active.fileId);
  const path = (active.side === "old" ? (file?.oldPath ?? file?.newPath) : (file?.newPath ?? file?.oldPath)) ?? token.def?.path ?? "";
  const owner = active.hunkId ? context.index.unitByHunkId.get(active.hunkId) : undefined;
  const shown = cardContent(token, path, trail, symbols);
  const symbol = shown.id !== undefined ? symbols[shown.id] : undefined;
  const drilled = Boolean(symbol);
  const target = definitionTarget(shown.def, {
    fileId: active.fileId,
    line: token.line,
    side: active.side,
    baseSha: context.baseSha,
    ...(owner ? { ownerUnitId: owner.unitId } : {}),
    files: context.files,
    unitByHunkId: context.index.unitByHunkId,
    projectUrl: context.projectUrl,
    headSha: context.headSha,
  });
  const source = sourceLabel(hover.summary, path, active.side === "old" ? context.baseSha : hover.summary.headSha);
  // §18.8.22 each level by its own definition.
  const change = context.changeFiles ? defChange(shown.def, context.changeFiles, symbol?.name ?? active.anchor.textContent ?? undefined) : null;
  const name = active.anchor.textContent ?? "";
  const long = shown.text.split("\n").length > LONG_SIGNATURE_LINES;
  const peekSymbol = peek && !peek.anchor.closest(".rv-def-peek") ? symbols[peek.id] : undefined;

  // §18.8.21 a component or its attribute: 「类型 | 文档」tabs, at the token and at a drilled level that is the component.
  const docRef = docRefOf(token);
  const docCard = cardOf(docRef, slice);
  const tabbed = componentLevel(token, symbol ? { name: symbol.name, ...(symbol.def?.external ? { external: symbol.def.external } : {}) } : undefined);
  const shownTab: CardTab = tabbed ? cardTab : "type";
  docTabRef.current = shownTab === "doc";
  const openDocs = docRef?.doc && context.componentDoc && active.side === "new" ? () => openPeek(active.anchor, trail, "docs") : undefined;
  openDocsRef.current = openDocs;
  const titled = docRef ? docTitle(docRef) : undefined;
  const tabsRow = tabbed && titled ? (
    <CardTabs
      noDoc={!docCard}
      onTab={switchTab}
      tab={shownTab}
      title={
        <>
          {titled.kind} <strong>{titled.name}</strong>
          {titled.owner ? <span className="rv-card-tabs-owner">{"member" in docRef! ? ` · ${titled.owner}` : `（${titled.owner}）`}</span> : null}
        </>
      }
    />
  ) : null;

  const header = drilled ? (
    <DrillHeader name={name} onClose={() => close(true)} onLevel={goTo} symbols={symbols} trail={trail} />
  ) : active.pinned ? (
    <PinnedHeader onClose={() => close(true)} />
  ) : null;

  return (
    <>
    {peekNode}
    <section
      aria-label={symbol ? `${symbol.name} 的声明` : `${name} 的类型`}
      aria-modal="false"
      className="rv-hover-card"
      onBlur={(event) => {
        if (refButtonOf(event.target) && !refButtonOf(event.relatedTarget)) hidePeekSoon();
      }}
      onFocus={(event) => {
        const button = refButtonOf(event.target);
        if (button && (event.target as HTMLElement).matches(":focus-visible")) showPeekSoon(button);
      }}
      onKeyDown={(event) => {
        if (event.key === "Tab" && event.shiftKey && event.target === focusables(cardRef.current)[0]) {
          event.preventDefault();
          active.anchor.focus({ preventScroll: true });
          return;
        }
        if (drilled && (event.key === "Backspace" || (event.altKey && event.key === "ArrowLeft"))) {
          event.preventDefault();
          goTo(trail.length - 1);
          return;
        }
        // §18.8.18 Shift + Alt + Enter lists this level's references on its own commit.
        if (shown.def && (active.side === "new" || shown.def.side === "base") && context.references && ((event.shiftKey && event.altKey && event.key === "Enter") || (event.shiftKey && !event.altKey && event.key === "F12"))) {
          event.preventDefault();
          openPeek(active.anchor, trail, "references");
          return;
        }
        // §18.8.14 Alt + Enter peeks the level the card is at.
        if (shown.def && event.altKey && (event.key === "Enter" || event.key === "F12")) {
          event.preventDefault();
          openPeek(active.anchor, trail);
        }
      }}
      onPointerEnter={controller.cardPointerEnter}
      onPointerLeave={controller.cardPointerLeave}
      onPointerOut={(event) => {
        const button = refButtonOf(event.target);
        if (!button || button.contains(event.relatedTarget as Node | null)) return;
        if (peekRef.current?.contains(event.relatedTarget as Node | null)) return;
        hidePeekSoon();
      }}
      onPointerOver={(event) => {
        const button = refButtonOf(event.target);
        if (!button || button.contains(event.relatedTarget as Node | null)) return;
        showPeekSoon(button);
      }}
      ref={cardRef}
      role="dialog"
      style={placement ? { left: placement.left, top: placement.top, width: placement.width, maxHeight: placement.maxHeight } : { visibility: "hidden" }}
    >
      {header}
      {tabsRow}
      {shownTab === "doc" && docRef ? (
        docCard ? (
          <ComponentDocPane card={docCard} highlight={token.member} onOpenFull={openDocs} />
        ) : (
          <ComponentDocEmpty reason={docEmptyReason(docRef, hover.summary)} />
        )
      ) : (
      <>
      {token.member && !drilled ? (
        <MemberFactsView
          facts={memberFacts(token, docCard)}
          member={token.member}
          note={docCard ? undefined : <DocText text={docEmptyReason(token.member, hover.summary).text.replace("REVIEW_VIEW_COMPONENT_DOCS_SOURCES", "`REVIEW_VIEW_COMPONENT_DOCS_SOURCES`")} />}
          sourceUrl={docCard?.source.url}
        />
      ) : null}
      <div className="rv-hover-signature">
        <pre className={long && !expanded ? "rv-collapsed" : undefined} translate="no">
          <CardCode content={shown} onDrill={drill} peekId={peek?.id} symbols={symbols} />
        </pre>
        {long ? (
          <button aria-expanded={expanded} className="rv-expand-signature" onClick={() => setExpanded(!expanded)} type="button">
            {expanded ? "收起签名" : "展开全部"}
          </button>
        ) : null}
        {shown.truncated ? <p className="rv-truncation">声明过长，已截断，完整内容见定义</p> : null}
      </div>
      {shown.doc ? (
        <div className="rv-hover-doc">
          {docParts(shown.doc).map((part, position) => (part.code ? <code key={position}>{part.text}</code> : <Fragment key={position}>{part.text}</Fragment>))}
        </div>
      ) : null}
      {target || source ? (
        <div className="rv-hover-footer">
          <div className="rv-definition">
            {shown.def ? (
              <button className="rv-peek-open" onClick={() => openPeek(active.anchor, trail)} title="查看定义（⌥↵ / Alt+点击）" type="button">
                查看定义 <kbd>⌥↵</kbd>
              </button>
            ) : null}
            {shown.def && (active.side === "new" || shown.def.side === "base") && context.references ? (
              <button className="rv-peek-open rv-refs-open" onClick={() => openPeek(active.anchor, trail, "references")} title="查看引用（⇧⌥↵ / Shift+Alt+点击）" type="button">
                查看引用 <kbd>⇧⌥↵</kbd>
              </button>
            ) : null}
            <Definition context={context} onNavigate={destination => {
              jumpToDefinition(active.anchor, destination, shown.def);
              close();
            }} target={target} />
            <ChangeBadge change={change} />
          </div>
          {source ? (
            <span className="rv-source-tag" tabIndex={0}>
              {source.label}
              <span className="rv-source-version" role="tooltip">
                {source.full}
              </span>
            </span>
          ) : null}
        </div>
      ) : null}
      </>
      )}
      {peek && peekSymbol ? (
        <PeekCard
          onPointerEnter={() => window.clearTimeout(peekTimer.current)}
          onPointerLeave={(event) => {
            if (!peek.anchor.contains(event.relatedTarget as Node | null)) hidePeekSoon();
          }}
          peek={peek}
          peekRef={peekRef}
          symbol={peekSymbol}
          changeFiles={context.changeFiles}
        />
      ) : null}
    </section>
    </>
  );
}

const EMPTY_SYMBOLS: Readonly<Record<string, ReviewViewHoverSymbol>> = {};

/** The hover card's width; the「文档」tab's is wider for the members table (§18.8.21), within the viewport. */
const CARD_WIDTH = 560;
const DOC_CARD_WIDTH = 820;

/** A callback whose identity changes only with `key`; it always runs the latest `fn`. */
function useKeyed<A extends unknown[], R>(key: string, fn: (...args: A) => R): (...args: A) => R {
  const latest = useRef(fn);
  latest.current = fn;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => (...args: A) => latest.current(...args), [key]);
}

/** §18.8.19 a lookup anchor's source (`open`) as the peek's code view reads it; an unusable answer throws its reason. */
export async function lookupSource(call: LookupCaller, at: string, line: number, range?: { start: number; end: number }): Promise<ReviewViewDefinitionSource> {
  const { body } = await call({ at: { lookup: at }, kind: "open", line, ...(range ?? {}) });
  if (body.status === "ready" && body.source) return body.source;
  throw new Error(body.status === "busy" || body.status === "unavailable" ? body.reason : "读取失败");
}

/** §18.8.18 the diff file at `path` (its new path). */
function fileIdOfPath(files: readonly DiffFile[], path: string): string | undefined {
  return files.find((file) => file.change !== "deleted" && file.newPath === path)?.fileId;
}

function PinnedHeader({ onClose }: { onClose: () => void }) {
  return (
    <div className="rv-pin-indicator">
      <Icon name="pin" />
      已钉住 · Esc 关闭
      <button aria-label="关闭类型卡片" className="rv-card-close" onClick={onClose} type="button">
        <Icon name="close" />
      </button>
    </div>
  );
}

/** The real token element at `address`, inside the card's hunk when it has one. */
function findToken(address: string, hunkId: string | null, anchor?: HTMLElement): HTMLElement | null {
  const selector = `[data-tok="${CSS.escape(address)}"]`;
  // §18.8.17 a word on an expanded line: its own gap's table (the same file may be on the page twice).
  const scope = hunkId ? document.querySelector(`[data-hunk="${CSS.escape(hunkId)}"]`) : anchor?.closest(".rv-expanded-table") ?? null;
  return (scope ?? document).querySelector<HTMLElement>(selector);
}

/** §18.8.4 the generating / loading line over the skeleton. */
export const PROBE_GENERATING_TEXT = "类型信息生成中…";
export const PROBE_LOADING_TEXT = "正在加载类型信息…";
export const PROBE_GENERATING_HINT = "生成完成后这里会自动更新";

/**
 * §18.8.4 a loading card's body: the same three blocks as a real card
 * (signature, doc, footer) with skeleton bars, so the content takes their
 * place without the card jumping; a failed read says why, with「重试」.
 */
export function ProbeCardBody({ state, onRetry }: { state: Extract<ProbeCardState, { kind: "generating" | "loading" | "error" }>; onRetry: () => void }) {
  if (state.kind === "error") {
    return (
      <div className="rv-hover-signature rv-hover-load-error" role="alert">
        <Icon name="warning" />
        <span>类型信息加载失败：{state.message}</span>
        <button className="rv-def-peek-button" onClick={onRetry} type="button">
          重试
        </button>
      </div>
    );
  }
  const generating = state.kind === "generating";
  return (
    <>
      <div className="rv-hover-signature rv-hover-loading">
        <p className="rv-hover-loading-head" role="status">
          <span aria-hidden="true" className="rv-loading-ring" />
          {generating ? PROBE_GENERATING_TEXT : PROBE_LOADING_TEXT}
        </p>
        <div aria-hidden="true" className="rv-hover-skeleton">
          <span style={{ width: "64%" }} />
        </div>
      </div>
      <div aria-hidden="true" className="rv-hover-doc rv-hover-skeleton">
        <span style={{ width: "86%" }} />
        <span style={{ width: "48%" }} />
      </div>
      <div className="rv-hover-footer">
        {generating ? <span>{PROBE_GENERATING_HINT}</span> : <span aria-hidden="true" className="rv-hover-skeleton rv-hover-skeleton-inline"><span style={{ width: 120 }} /></span>}
      </div>
    </>
  );
}
