/**
 * §18.8.14 the definition peek: a panel under the hovered diff row (VS Code's
 * Peek Definition) showing where the token — or the symbol the card drilled
 * into — is defined, with its source.
 *
 *   - header:「←」, the §18.8.12 breadcrumb, the whole path and line with a
 *     copy button (§18.8.16), close;
 *   - the level's signature (type names drill, as in the card);
 *   - the code: line numbers, colours, the declaration's range banded, its
 *     name line darker and scrolled a third of the way down; a repo file can
 *     load 50 more lines either way, a dependency snippet cannot. Inside the
 *     declaration the level's type names drill as well (§18.8.16);
 *   - actions:「在 diff 中打开」/「展开到此处」/「在 GitLab 打开 ↗」;
 *   - the bottom edge drags the height (8–40 lines, remembered).
 *
 * This component only draws and fetches; the hover layer owns where it is
 * open, the navigation stack and what the actions do.
 */

import { Fragment, type HTMLAttributes, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode, type RefObject } from "react";
import type { ReviewViewComponentDoc, ReviewViewDefinitionSource, ReviewViewHoverDef, ReviewViewHoverSymbol, ReviewViewReferences } from "@ci-agent/shared";

import { ApiError, DefinitionUnavailableError, type ReviewViewDefinitionRequest } from "../../api.ts";
import { ComponentDocPage } from "./ComponentDocViews.tsx";
import { ChangeBadge } from "./ChangeBadge.tsx";
import { CopyPathButton } from "./CopyButton.tsx";
import type { DefChange } from "./def-change.ts";
import { crumbs, type DefinitionTarget } from "./hover.ts";
import { HighlightedLine } from "./HighlightedLine.tsx";
import { ReferencesPane, useReferences, type ReferencesProps } from "./ReferencesPeek.tsx";
import { Icon } from "./icons.tsx";
import {
  PEEK_LINE_PX,
  clampPeekHeight,
  codeLineRefs,
  copiedPath,
  dependencyFallbackNote,
  dependencyFileNote,
  dependencySnippetNote,
  mergeSource,
  moreRange,
  nameLineScroll,
  peekActions,
  peekHeaderPath,
  readPeekHeight,
  referencesTabLabel,
  syntaxWindow,
  writePeekHeight,
  type PeekAction,
  type PeekTab,
} from "./peek.ts";
import { highlightSnippet, plainSyntax, SYNTAX_MAX_SNIPPET_CHARS, syntaxLanguage, type SyntaxSpan } from "./syntax.ts";
import { shortcutHint } from "./shortcuts.ts";

/** Lines past this many characters are drawn cut, and they and the lines after them stay uncoloured (the highlighter's own guard). */
export const PEEK_MAX_LINE_CHARS = 2_000;
const SKELETON_DELAY_MS = 300;

export type Loaded =
  | { state: "loading" }
  | { state: "ready"; source: ReviewViewDefinitionSource }
  | { state: "unavailable"; reason: "no_source" | "no_def" | "not_current" }
  | { state: "error"; message: string };

export interface DefinitionPeekProps {
  /** The token's name, the breadcrumb's first crumb. */
  name: string;
  trail: readonly string[];
  symbols: Readonly<Record<string, ReviewViewHoverSymbol>>;
  /** The definition of the level shown, from the slice (the header shows it before the source arrives). */
  def: ReviewViewHoverDef | undefined;
  /** §18.8.22 the def's「本次新增 / 修改 / 删除」badge, beside where it is; null: none. */
  change?: DefChange | null;
  doc?: string | undefined;
  /** The level's signature, drawn by the card's `CardCode` (type names drill). */
  signature: ReactNode;
  request: ReviewViewDefinitionRequest;
  load: (request: ReviewViewDefinitionRequest) => Promise<ReviewViewDefinitionSource>;
  target: DefinitionTarget | null;
  onLevel: (level: number) => void;
  onClose: () => void;
  onAction: (action: PeekAction) => void;
  /** Esc inside the panel: a mini-card closes first (true when it did). */
  onEscape?: () => boolean;
  /** §18.8.16 type names the code may link (`codeRefNames` of the level), and what a click on one does. */
  codeNames?: ReadonlyMap<string, string>;
  onDrill?: (id: string) => void;
  /** The symbol whose mini-card is open, for `aria-expanded`. */
  peekId?: string | undefined;
  /** §18.8.18 the tab shown; with `references`, the head has「定义」「引用 N」tabs. */
  tab?: PeekTab;
  onTab?: (tab: PeekTab) => void;
  /** §18.8.18 the「引用」tab's data and actions; absent (a deleted line's token) → no tabs. */
  references?: ReferencesProps;
  /** §18.8.21 the「文档」tab: a component's documentation page, by its key. */
  docs?: { key: string; load: (key: string) => Promise<ReviewViewComponentDoc> };
  /** §18.8.19 the code's hover handlers (any identifier opens a lookup card) and the card itself. */
  codeHover?: Pick<HTMLAttributes<HTMLElement>, "onPointerMove" | "onPointerLeave" | "onClick">;
  overlay?: ReactNode;
  /** §18.8.19 levels the peek moved to through lookup cards, after the trail's;「←」 leaves the last. */
  chainNames?: readonly string[];
  onChainBack?: () => void;
}

function requestKey(request: ReviewViewDefinitionRequest): string {
  return `${request.fileId}|${request.side}|${request.token}|${request.symbol ?? ""}`;
}

export function DefinitionPeek(props: DefinitionPeekProps) {
  const { name, trail, symbols, def, doc, signature, request, load, target, onLevel, onClose, onAction, onEscape, codeNames, onDrill, peekId, references, docs, onTab, codeHover, overlay, chainNames = [], onChainBack } = props;
  const tabs: PeekTab[] = ["definition", ...(references ? (["references"] as const) : []), ...(docs ? (["docs"] as const) : [])];
  const tab: PeekTab = props.tab && tabs.includes(props.tab) ? props.tab : "definition";
  // §18.8.18 asked when the panel opens (the tab shows the count), asked again while `pending` and the tab is open.
  const referencesState = useReferences(references ? request : null, references?.load, tab === "references");
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const [skeleton, setSkeleton] = useState(false);
  const [more, setMore] = useState<"up" | "down" | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [height, setHeight] = useState(() => readPeekHeight(typeof window === "undefined" ? undefined : window.localStorage, typeof window === "undefined" ? 960 : window.innerHeight));
  const panelRef = useRef<HTMLElement>(null);
  const codeRef = useRef<HTMLDivElement>(null);
  const scrolledFor = useRef<string | null>(null);
  const key = requestKey(request);

  useEffect(() => {
    let live = true;
    setLoaded({ state: "loading" });
    setSkeleton(false);
    const timer = window.setTimeout(() => {
      if (live) setSkeleton(true);
    }, SKELETON_DELAY_MS);
    load(request).then(
      (source) => {
        if (live) setLoaded({ state: "ready", source });
      },
      (error: unknown) => {
        if (!live) return;
        if (error instanceof DefinitionUnavailableError) setLoaded({ state: "unavailable", reason: error.reason });
        else setLoaded({ state: "error", message: errorText(error) });
      },
    );
    return () => {
      // The answer of a level left (or a closed panel) is dropped; the cache keeps it for coming back.
      live = false;
      window.clearTimeout(timer);
    };
    // `request` is rebuilt every render; `key` names it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, attempt, load]);

  const source = loaded.state === "ready" ? loaded.source : null;
  const spans = usePeekSyntax(source);

  useEffect(() => {
    if (tab === "references") scrolledFor.current = null;
  }, [tab]);

  // Each level, once loaded, opens with its name line a third of the way down.
  useLayoutEffect(() => {
    const pane = codeRef.current;
    // Coming back from the「引用」tab mounts the code again: scroll it again.
    if (!source || !pane || tab !== "definition" || scrolledFor.current === `${key}|${tab}`) return;
    scrolledFor.current = `${key}|${tab}`;
    pane.scrollTop = nameLineScroll(source, pane.clientHeight);
  }, [source, key, tab]);

  // Focus moves into the panel when it opens, so Esc and Tab work from there.
  useEffect(() => {
    panelRef.current?.focus({ preventScroll: true });
  }, []);
  // §18.8.16 a click on a name in the code (or the signature) replaces the level, and the button with it:
  // focus would fall to the page, and Backspace / Alt+← would no longer reach the panel.
  useEffect(() => {
    const active = document.activeElement;
    if (!active || active === document.body) panelRef.current?.focus({ preventScroll: true });
  }, [key]);

  const loadMore = useCallback(
    async (direction: "up" | "down") => {
      if (!source || more) return;
      const range = moreRange(source, direction);
      if (!range) return;
      setMore(direction);
      const pane = codeRef.current;
      const before = pane ? pane.scrollHeight - pane.scrollTop : 0;
      try {
        const read = await load({ ...request, ...range });
        setLoaded((current) => (current.state === "ready" ? { state: "ready", source: mergeSource(current.source, read) } : current));
        // Lines added above must not move what the reader is looking at.
        if (direction === "up") {
          window.requestAnimationFrame(() => {
            if (pane) pane.scrollTop = pane.scrollHeight - before;
          });
        }
      } catch {
        // The lines stay as they were; the buttons stay for another try.
      } finally {
        setMore(null);
      }
    },
    [source, more, load, request],
  );

  const resize = (event: PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = height;
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    let latest = startHeight;
    const move = (moved: globalThis.PointerEvent) => {
      latest = clampPeekHeight(startHeight + moved.clientY - startY, window.innerHeight);
      setHeight(latest);
    };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
      writePeekHeight(window.localStorage, latest);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  };
  const resizeByKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    const next = clampPeekHeight(height + (event.key === "ArrowDown" ? 2 : -2) * PEEK_LINE_PX, window.innerHeight);
    setHeight(next);
    writePeekHeight(window.localStorage, next);
  };

  const actions = peekActions(target);
  const referencesAnswer: ReviewViewReferences | null = referencesState.state === "ready" ? referencesState.answer : null;
  const levelName = trail.length > 0 ? (symbols[trail[trail.length - 1]!]?.name ?? name) : name;

  return (
    <section
      aria-label={tab === "references" ? `${levelName} 的引用` : tab === "docs" ? `${levelName} 的文档` : `${levelName} 的定义`}
      className="rv-def-peek"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          // A tooltip that already took the key (§18.10.7) is all this press closes.
          if (event.defaultPrevented) return;
          event.preventDefault();
          event.stopPropagation();
          if (onEscape?.()) return;
          onClose();
          return;
        }
        const editable = event.target instanceof HTMLElement && event.target.closest("input,textarea");
        if (!editable && (trail.length > 0 || chainNames.length > 0) && (event.key === "Backspace" || (event.altKey && event.key === "ArrowLeft"))) {
          event.preventDefault();
          if (chainNames.length > 0) onChainBack?.();
          else onLevel(trail.length - 1);
        }
      }}
      ref={panelRef}
      tabIndex={-1}
    >
      <div className="rv-def-peek-head">
        <button
          aria-label="返回上一层"
          className="rv-drill-back"
          disabled={trail.length === 0 && chainNames.length === 0}
          onClick={() => (chainNames.length > 0 ? onChainBack?.() : onLevel(trail.length - 1))}
          type="button"
        >
          ←
        </button>
        {chainNames.length > 0 ? (
          <nav aria-label="定义导航路径" className="rv-crumbs">
            {chainCrumbs([...crumbs(name, trail, symbols).flatMap((crumb) => ("ellipsis" in crumb ? [] : [crumb.label])), ...chainNames]).map((label, position, all) => (
              <Fragment key={position}>
                {position > 0 ? (
                  <span aria-hidden="true" className="rv-crumb-sep">
                    ›
                  </span>
                ) : null}
                {position === all.length - 1 ? <strong aria-current="page">{label}</strong> : <span className={label === "…" ? "rv-crumb-more" : undefined}>{label}</span>}
              </Fragment>
            ))}
          </nav>
        ) : (
        <nav aria-label="定义导航路径" className="rv-crumbs">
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
        )}
        {tabs.length > 1 ? (
          <div
            aria-label={docs ? "定义、引用与文档" : "定义与引用"}
            className="rv-def-peek-tabs"
            onKeyDown={(event) => {
              // A tablist moves with the arrow keys.
              if (event.altKey || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
              event.preventDefault();
              event.stopPropagation();
              const at = tabs.indexOf(tab);
              const next = tabs[(at + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length]!;
              onTab?.(next);
              const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=tab]");
              buttons[tabs.indexOf(next)]?.focus();
            }}
            role="tablist"
          >
            {tabs.map((each) => (
              <button
                aria-selected={tab === each}
                className="rv-def-peek-tab"
                key={each}
                onClick={() => onTab?.(each)}
                role="tab"
                tabIndex={tab === each ? 0 : -1}
                title={each === "references" ? "查看引用（⇧⌥↵ / Shift+Alt+点击）" : each === "docs" ? `组件文档（卡片里按 ${shortcutHint("card-docs")}）` : "查看定义（⌥↵ / Alt+点击）"}
                type="button"
              >
                {each === "definition" ? "定义" : each === "docs" ? "文档" : referencesTabLabel(referencesAnswer)}
              </button>
            ))}
          </div>
        ) : null}
        {def ? <PeekWhere change={props.change ?? null} def={def} gap={target?.kind === "gap"} /> : null}
        <button aria-label="关闭定义预览" className="rv-card-close" onClick={onClose} type="button">
          <Icon name="close" />
        </button>
      </div>
      {!def?.module && <div className="rv-hover-signature rv-def-peek-signature">
        <pre translate="no">{signature}</pre>
      </div>}
      {tab === "docs" && docs ? (
        <ComponentDocPage docKey={docs.key} height={height} load={docs.load} />
      ) : tab === "references" && references ? (
        <ReferencesPane {...references} fileReferences={!!def?.module} height={height} onRetry={referencesState.retry} state={referencesState} />
      ) : (
        <>
          <PeekBody
            codeRef={codeRef}
            doc={doc}
            height={height}
            loaded={loaded}
            loadMore={(direction) => void loadMore(direction)}
            more={more}
            onRetry={() => setAttempt((count) => count + 1)}
            skeleton={skeleton}
            spans={spans}
            external={def?.external}
            codeNames={codeNames}
            onDrill={onDrill}
            peekId={peekId}
            symbols={symbols}
            {...(codeHover ? { codeHover } : {})}
          />
          {overlay}
          <div className="rv-def-peek-actions">
            {actions.map((action, position) => (
              <PeekActionButton action={action} key={action.kind} onAction={onAction} primary={position === 0} />
            ))}
            {target?.kind === "gap" && def ? <span className="rv-def-peek-hint">将展开 L{Math.max(1, (def.startLine ?? def.line) - 5)}–L{(def.endLine ?? def.line) + 5}</span> : null}
            <span className="rv-def-peek-spacer" />
          </div>
        </>
      )}
      <div
        aria-label="调整定义预览高度"
        aria-orientation="horizontal"
        aria-valuemax={40}
        aria-valuemin={8}
        aria-valuenow={Math.round(height / PEEK_LINE_PX)}
        className="rv-def-peek-resize"
        onKeyDown={resizeByKey}
        onPointerDown={resize}
        role="separator"
        tabIndex={0}
      />
    </section>
  );
}

/** §18.8.16 where the level is defined: the whole path (its folders elide from the left), the line, a copy button. */
function PeekWhere({ def, gap, change }: { def: ReviewViewHoverDef; gap: boolean; change: DefChange | null }) {
  const { external, dir, file } = peekHeaderPath(def);
  const full = copiedPath(def);
  return (
    <span className="rv-def-peek-where">
      {external ? (
        <span className="rv-def-peek-pkg" title={`来自依赖 ${external}`}>
          {external}
        </span>
      ) : null}
      <code className="rv-def-peek-path" title={full}>
        {dir ? (
          <span className="rv-def-peek-dir">
            <bdi>{dir}</bdi>
          </span>
        ) : null}
        <span className="rv-def-peek-file">{file}</span>
      </code>
      <CopyPathButton text={full} />
      {/* §18.8.22 a body this MR changed outranks「未改动」, which speaks of the declaration line's gap. */}
      {change ? <ChangeBadge change={change} /> : gap ? <span className="rv-def-peek-tag">未改动</span> : null}
    </span>
  );
}

/** §18.8.16 a code line with some names live: each a `.rv-sym` button (mini-card on hover, drill on click), the rest coloured as usual. */
export function LinkedLine({
  text,
  spans,
  links,
  symbols,
  peekId,
  onDrill,
}: {
  text: string;
  spans: readonly SyntaxSpan[];
  links: ReadonlyArray<{ start: number; end: number; id: string }>;
  symbols: Readonly<Record<string, ReviewViewHoverSymbol>>;
  peekId?: string | undefined;
  onDrill: (id: string) => void;
}) {
  const parts: ReactNode[] = [];
  let cursor = 0;
  links.forEach((link, position) => {
    if (link.start > cursor) parts.push(<HighlightedLine end={link.start} key={`t${position}`} spans={spans} start={cursor} text={text} />);
    const open = peekId === link.id;
    parts.push(
      <button
        aria-controls={open ? "rv-hover-peek" : undefined}
        aria-expanded={open}
        aria-label={`查看 ${symbols[link.id]?.name ?? text.slice(link.start, link.end)} 的声明`}
        className="rv-sym"
        data-sym={link.id}
        key={`s${position}`}
        onClick={() => onDrill(link.id)}
        type="button"
      >
        <HighlightedLine end={link.end} spans={spans} start={link.start} text={text} />
      </button>,
    );
    cursor = link.end;
  });
  if (cursor < text.length) parts.push(<HighlightedLine key="tail" spans={spans} start={cursor} text={text} />);
  return <>{parts}</>;
}

function PeekActionButton({ action, primary, onAction }: { action: PeekAction; primary: boolean; onAction: (action: PeekAction) => void }) {
  const className = `rv-def-peek-button${primary ? " rv-primary" : ""}`;
  if (action.kind === "gitlab") {
    return (
      <a className={className} href={action.url} onClick={() => onAction(action)} rel="noopener noreferrer" target="_blank">
        在 GitLab 打开 ↗
      </a>
    );
  }
  return (
    <button className={className} onClick={() => onAction(action)} type="button">
      {action.kind === "open-diff" ? "在 diff 中打开" : "展开到此处"}
    </button>
  );
}

export function PeekBody({
  loaded,
  skeleton,
  spans,
  height,
  codeRef,
  more,
  loadMore,
  onRetry,
  doc,
  external,
  codeNames,
  onDrill,
  codeHover,
  peekId,
  symbols,
}: {
  loaded: Loaded;
  skeleton: boolean;
  spans: PeekSpans | null;
  height: number;
  codeRef: RefObject<HTMLDivElement>;
  more: "up" | "down" | null;
  loadMore: (direction: "up" | "down") => void;
  onRetry: () => void;
  doc?: string | undefined;
  external?: string | undefined;
  codeNames?: ReadonlyMap<string, string> | undefined;
  onDrill?: ((id: string) => void) | undefined;
  /** §18.8.19 any identifier of the code opens a lookup card (by delegation on the code area). */
  codeHover?: Pick<HTMLAttributes<HTMLElement>, "onPointerMove" | "onPointerLeave" | "onClick"> | undefined;
  peekId?: string | undefined;
  symbols: Readonly<Record<string, ReviewViewHoverSymbol>>;
}) {
  if (loaded.state === "loading") {
    return (
      <div aria-busy="true" className="rv-def-peek-code" style={{ height }}>
        <span className="rv-sr-only" role="status">
          正在读取定义
        </span>
        {skeleton ? (
          <div aria-hidden="true" className="rv-def-peek-skeleton">
            {[72, 54, 88, 40, 66, 58].map((width, position) => (
              <span key={position} style={{ width: `${width}%` }} />
            ))}
          </div>
        ) : null}
      </div>
    );
  }
  if (loaded.state === "error") {
    return (
      <div className="rv-def-peek-message rv-def-peek-error" role="alert">
        <Icon name="warning" />
        <span>{loaded.message}</span>
        <button className="rv-def-peek-button" onClick={onRetry} type="button">
          重试
        </button>
      </div>
    );
  }
  if (loaded.state === "unavailable") {
    return (
      <div className="rv-def-peek-message">
        {doc ? <p className="rv-hover-doc">{doc}</p> : null}
        <p className="rv-muted">{unavailableText(loaded.reason, external)}</p>
      </div>
    );
  }
  const { source } = loaded;
  const up = moreRange(source, "up");
  const down = moreRange(source, "down");
  const elidedAt = source.origin === "dependency" ? elisionOf(source) : undefined;
  return (
    <div className={`rv-def-peek-code${codeHover ? " rv-def-peek-lookup" : ""}`} ref={codeRef} style={{ height }} tabIndex={0} {...codeHover}>
      {up ? (
        <button className="rv-def-peek-more" disabled={more !== null} onClick={() => loadMore("up")} type="button">
          {more === "up" ? "正在加载…" : `向上加载 ${up.end - up.start + 1} 行`}
        </button>
      ) : null}
      <table className="rv-def-peek-table" translate="no">
        <tbody>
          {source.lines.map((text, index) => {
            const number = source.start + index;
            const numbered = elidedAt === undefined || index < elidedAt;
            const inDecl = numbered && number >= source.declStart && number <= source.declEnd;
            const isName = numbered && number === source.nameLine;
            const shown = text.length > PEEK_MAX_LINE_CHARS ? `${text.slice(0, PEEK_MAX_LINE_CHARS)}…` : text;
            const colored = spans && index >= spans.from ? spans.spans[index - spans.from] : undefined;
            const lineSpans = colored ?? plainSyntax(shown);
            const links = inDecl && codeNames && onDrill ? codeLineRefs(shown, codeNames, colored) : [];
            return (
              <tr className={`${inDecl ? "rv-def-peek-decl" : ""}${isName ? " rv-def-peek-name" : ""}`} data-line={numbered ? number : undefined} key={index}>
                <td className="rv-def-peek-number">{numbered ? number : ""}</td>
                <td className="rv-def-peek-text">
                  <code>
                    {links.length > 0 && onDrill ? (
                      <LinkedLine links={links} onDrill={onDrill} peekId={peekId} spans={lineSpans} symbols={symbols} text={shown} />
                    ) : (
                      <HighlightedLine spans={lineSpans} text={shown} />
                    )}
                  </code>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {down ? (
        <button className="rv-def-peek-more" disabled={more !== null} onClick={() => loadMore("down")} type="button">
          {more === "down" ? "正在加载…" : `向下加载 ${down.end - down.start + 1} 行`}
        </button>
      ) : null}
      {source.origin === "dependency" ? (
        source.totalLines !== undefined ? (
          <p className="rv-def-peek-note">{dependencyFileNote(source)}</p>
        ) : (
          <>
            {dependencyFallbackNote(source.fallback) ? <p className="rv-def-peek-note">{dependencyFallbackNote(source.fallback)}</p> : null}
            <p className="rv-def-peek-note">{dependencySnippetNote(source)}</p>
          </>
        )
      ) : source.truncated && !down ? (
        <p className="rv-def-peek-note">声明较长，只显示了前 {source.lines.length} 行</p>
      ) : null}
    </div>
  );
}

/** §18.8.19 the breadcrumb past the lookup chain: all of it up to four, else the root, …, and the last two. */
function chainCrumbs(labels: string[]): string[] {
  return labels.length <= 4 ? labels : [labels[0]!, "…", ...labels.slice(-2)];
}

/** The snippet's `elidedAt`: from there the lines have no line numbers. */
function elisionOf(source: ReviewViewDefinitionSource): number | undefined {
  return source.elidedAt !== undefined && source.elidedAt > 0 ? source.elidedAt : undefined;
}

function unavailableText(reason: "no_source" | "no_def" | "not_current", external: string | undefined): string {
  if (reason === "no_source") return `来自依赖 ${external ?? ""} · 源码未随类型信息保存（本视图的类型信息生成于此功能上线前，或超过了保存上限）`;
  if (reason === "not_current") return "历史版本不提供类型信息";
  return "没有定义位置";
}

function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 413) return "文件超过 5 MB，无法预览";
    if (error.status === 401) return "读取失败：需要用 GitLab 登录";
    if (error.status === 404 || error.status === 403) return `读取失败：GitLab 返回 ${error.status}（文件已不存在或没有权限）`;
    return `读取失败：${error.message}`;
  }
  return "读取失败：网络错误";
}

/** Colours for `lines[from…]`; the lines before `from` (and past the run) are drawn plain. */
export interface PeekSpans {
  from: number;
  spans: ReadonlyArray<SyntaxSpan[]>;
}

/**
 * Colours for the shown lines, in the next macrotask after the plain text is
 * drawn. A line over `PEEK_MAX_LINE_CHARS` stops colouring there: it and
 * every line after stay plain (the grammar state past it is unknown). A file
 * too long to colour whole (a dependency's, §18.8.14) is coloured from its
 * declaration down (`syntaxWindow`).
 */
export function usePeekSyntax(source: ReviewViewDefinitionSource | null): PeekSpans | null {
  const lang = source ? syntaxLanguage(source.path) : undefined;
  const picked = useMemo(() => {
    if (!source) return { from: 0, text: "" };
    const numbered = source.elidedAt === undefined || source.elidedAt <= 0;
    const anchor = numbered ? Math.max(0, source.declStart - source.start) : 0;
    return syntaxWindow(source.lines, anchor, SYNTAX_MAX_SNIPPET_CHARS, PEEK_MAX_LINE_CHARS);
  }, [source]);
  const { from, text } = picked;
  const [result, setResult] = useState<{ text: string; from: number; spans: SyntaxSpan[][] | null } | null>(null);
  useEffect(() => {
    if (!lang || text === "") return;
    let live = true;
    const timer = window.setTimeout(() => {
      void highlightSnippet(text, lang).then((spans) => {
        if (live) setResult({ text, from, spans });
      });
    }, 0);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [lang, text, from]);
  return result?.text === text && result.from === from && result.spans ? { from, spans: result.spans } : null;
}
