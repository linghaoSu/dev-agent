/**
 * §18.8.19 hovering in the definition peek's whole file: any identifier the
 * highlighter coloured as code opens a card like the diff's — asked of the
 * server's lookup session on demand (`POST …/lookup`), with its drill-down,
 * 「查看定义」 (the peek moves to that file) and 「查看引用」.
 *
 * Words are found by delegation (no element per word): the pointer's caret
 * position in a `tr[data-line]`'s text, widened to the identifier around it;
 * the word is marked with a CSS custom highlight while its card is open.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import type { ReviewViewComponentDocCard, ReviewViewHoverDef, ReviewViewHoverSummary, ReviewViewHoverSymbol, ReviewViewHoverToken, ReviewViewLookupAnchor, ReviewViewLookupRequest, ReviewViewLookupResponse } from "@ci-agent/shared";

import { clippingBoxes, followPlacement, onAnchorMove } from "./follow.ts";
import { componentLevel, docEmptyReason, docRefOf, docTitle, memberFacts, type CardTab } from "./component-docs.ts";
import { CardTabs, ComponentDocEmpty, ComponentDocPane, DocText, MemberFactsView } from "./ComponentDocViews.tsx";
import { cardContent, docParts, type CardContent } from "./hover.ts";
import { Icon } from "./icons.tsx";
import type { PeekTab } from "./peek.ts";

const OPEN_DELAY_MS = 150;
const CLOSE_DELAY_MS = 180;
/** While a session starts: ask again after 2 s, 3 s, then every 5 s (the card stays open). */
export const LOOKUP_RETRY_MS = [2_000, 3_000, 5_000] as const;
const CACHE_LIMIT = 200;
const CARD_WIDTH = 540;
/** The「文档」tab's width, as the diff's card (§18.8.21). */
const DOC_CARD_WIDTH = 820;
const KEYWORDS = new Set([
  "abstract", "as", "async", "await", "break", "case", "catch", "class", "const", "continue", "debugger", "declare", "default", "delete", "do", "else", "enum",
  "export", "extends", "false", "finally", "for", "from", "function", "get", "if", "implements", "import", "in", "infer", "instanceof", "interface", "is", "keyof",
  "let", "module", "namespace", "new", "null", "of", "package", "private", "protected", "public", "readonly", "return", "set", "static", "super", "switch", "this",
  "throw", "true", "try", "type", "typeof", "undefined", "unique", "var", "void", "while", "with", "yield", "func", "go", "chan", "map", "struct", "range", "defer",
  "select", "fallthrough", "goto", "nil",
]);

/**
 * The identifier of `text` around offset `at` (0-based), as `[start, end)`;
 * undefined off one or on a keyword. `tag`: a template tag name, whose
 * hyphens are part of it (`demo-switch`).
 */
export function wordAt(text: string, at: number, tag = false): { start: number; end: number } | undefined {
  const isWord = (ch: string | undefined) => ch !== undefined && (tag ? /[\w$-]/ : /[\w$]/).test(ch);
  if (!isWord(text[at])) return undefined;
  let start = at;
  while (start > 0 && isWord(text[start - 1])) start -= 1;
  let end = at;
  while (end < text.length && isWord(text[end])) end += 1;
  const word = text.slice(start, end);
  if (!/^[A-Za-z_$]/.test(word) || KEYWORDS.has(word)) return undefined;
  return { start, end };
}

/** Only a hover candidate. The language service resolves the actual syntax and target. */
export function importPathAt(text: string, at: number) {
  for (const match of text.matchAll(/\b(?:from|import|(?:import|require)\s*\()\s*(["'`])([^"'`]+)\1/g)) {
    const end = match.index + match[0].length - 1;
    const start = end - match[2]!.length;
    if (start <= at && at < end) return { start, end };
  }
}

/** One level the peek moved to through a lookup card's 「查看定义」. */
export interface LookupChainEntry {
  /** Anchor of the file the level is in (issued by the server). */
  at: string;
  def: ReviewViewHoverDef;
  name: string;
  content: CardContent;
  symbols: Readonly<Record<string, ReviewViewHoverSymbol>>;
  symbolAt: Readonly<Record<string, string>>;
  /** §18.8.21 the component documentation the level shows (the peek's「文档」tab). */
  docKey?: string;
}

export type LookupCaller = (request: ReviewViewLookupRequest) => Promise<{ httpStatus: number; body: ReviewViewLookupResponse }>;

type CardState =
  | { kind: "loading"; starting: boolean }
  | {
      kind: "ready";
      token: ReviewViewHoverToken;
      symbols: Readonly<Record<string, ReviewViewHoverSymbol>>;
      defAt?: string;
      symbolAt: Readonly<Record<string, string>>;
      /** §18.8.21 the card part of the documentation the token names (by doc key). */
      componentDocs?: Readonly<Record<string, ReviewViewComponentDocCard>>;
      /** §18.14.9 answered from the view's stored slice, not the session (the source tag says so). */
      stored?: boolean;
    }
  | { kind: "busy"; reason: string }
  | { kind: "unavailable"; reason: string };

interface Hovered {
  line: number;
  col: number;
  name: string;
  /** The word; the card is placed from its box on every render, scroll and resize. */
  range: Range;
}

const answers = new Map<string, CardState>();
/** Words the session answered「nothing here」for: no card, and no help cursor, the next time. */
const misses = new Set<string>();

function remember(key: string): void {
  misses.add(key);
  while (misses.size > CACHE_LIMIT) misses.delete(misses.keys().next().value!);
}

function cacheKey(viewId: string, at: ReviewViewLookupAnchor, line: number, col: number): string {
  return `${viewId}|${JSON.stringify(at)}|${line}|${col}`;
}

export interface PeekLookupParams {
  /** The view: answers are cached per view (file ids and token numbers repeat across views — copilot !257). */
  viewId: string;
  at: ReviewViewLookupAnchor;
  call: LookupCaller;
  /** The file's path, for the signature's grammar. */
  path: string;
  /** 「查看定义」/「查看引用」 on the card: move the peek to that definition (on that tab). */
  onOpen: (entry: LookupChainEntry, tab: PeekTab) => void;
  /**
   * §18.8.21 the hover index's summary, for why a component has no documentation
   * (as the diff's card says it); absent: the on-demand wording.
   */
  docSummary?: ReviewViewHoverSummary | undefined;
  components: {
    CardCode: ComponentType<{ content: Pick<CardContent, "text" | "refs" | "lang">; symbols: Readonly<Record<string, ReviewViewHoverSymbol>>; onDrill: (id: string) => void }>;
    DrillHeader: ComponentType<{ name: string; trail: readonly string[]; symbols: Readonly<Record<string, ReviewViewHoverSymbol>>; onLevel: (level: number) => void; onClose: () => void }>;
  };
}

/**
 * The code area's hover handlers and the card. `params` null: nothing
 * hoverable (a deleted line's peek, lookups off).
 */
export function usePeekLookup(params: PeekLookupParams | null): {
  handlers: { onPointerMove: (event: PointerEvent<HTMLElement>) => void; onPointerLeave: (event: PointerEvent<HTMLElement>) => void; onClick: (event: PointerEvent<HTMLElement> | MouseEvent<HTMLElement>) => void } | undefined;
  card: ReactNode;
  /** Esc: closes the card first (true when it did). */
  escape: () => boolean;
} {
  const [hovered, setHovered] = useState<Hovered | null>(null);
  const [pinned, setPinned] = useState(false);
  const [trail, setTrail] = useState<string[]>([]);
  const [cardTab, setCardTab] = useState<CardTab>("type");
  const [state, setState] = useState<CardState | null>(null);
  const [attempt, setAttempt] = useState(0);
  const openTimer = useRef<number>();
  const closeTimer = useRef<number>();
  const paramsRef = useRef(params);
  paramsRef.current = params;
  const cardRef = useRef<HTMLElement>(null);
  const hoveredRef = useRef(hovered);
  hoveredRef.current = hovered;
  const pinnedRef = useRef(pinned);
  pinnedRef.current = pinned;
  /** Where the card is; `hidden` while its word is scrolled out of sight (a pinned card waits there for it). */
  const [placement, setPlacement] = useState<{ left: number; top: number; width: number } | "hidden" | null>(null);
  const widthRef = useRef(CARD_WIDTH);
  widthRef.current = cardTab === "doc" ? DOC_CARD_WIDTH : CARD_WIDTH;
  const atKey = params ? `${params.viewId}|${JSON.stringify(params.at)}` : "";

  const close = useCallback(() => {
    window.clearTimeout(openTimer.current);
    window.clearTimeout(closeTimer.current);
    setHovered(null);
    setPinned(false);
    setTrail([]);
    setCardTab("type");
    setState(null);
  }, []);

  // A new file: whatever was open belongs to the old one.
  useEffect(() => close(), [atKey, close]);

  // The card follows its word: placed from the word's box now and on any scroll (the peek's code, the
  // main area, the page) or resize. Out of sight, a hovered card closes and a pinned one hides until it is back.
  const place = useCallback(() => {
    const current = hoveredRef.current;
    if (!current) return;
    const start = current.range.startContainer;
    if (!start.isConnected) {
      close();
      return;
    }
    const height = cardRef.current?.getBoundingClientRect().height ?? 0;
    const next = followPlacement(current.range.getBoundingClientRect(), clippingBoxes(start.parentElement), { width: window.innerWidth, height: window.innerHeight }, { width: widthRef.current, height });
    if (!next && !pinnedRef.current) {
      close();
      return;
    }
    setPlacement((previous) =>
      next === null
        ? "hidden"
        : previous && previous !== "hidden" && previous.left === next.left && previous.top === next.top && previous.width === next.width
          ? previous
          : next,
    );
  }, [close]);
  useLayoutEffect(() => {
    if (hovered) place();
    else if (placement !== null) setPlacement(null);
  });
  useEffect(() => (hovered ? onAnchorMove(place, () => cardRef.current) : undefined), [hovered, place]);

  // Ask (or read the cache); while the session starts, ask again with the back-off while the card is open.
  useEffect(() => {
    const current = paramsRef.current;
    if (!hovered || !current) return;
    const key = cacheKey(current.viewId, current.at, hovered.line, hovered.col);
    const known = answers.get(key);
    if (known) {
      setState(known);
      return;
    }
    let live = true;
    let timer: number | undefined;
    let tries = 0;
    setState({ kind: "loading", starting: false });
    const ask = () => {
      current.call({ at: current.at, kind: "quickinfo", line: hovered.line, col: hovered.col }).then(
        ({ body }) => {
          if (!live) return;
          if (body.status === "pending") {
            setState({ kind: "loading", starting: true });
            timer = window.setTimeout(ask, LOOKUP_RETRY_MS[Math.min(tries, LOOKUP_RETRY_MS.length - 1)]);
            tries += 1;
            return;
          }
          if (body.status === "none" || (body.status === "ready" && !body.token)) {
            remember(key);
            close();
            return;
          }
          const next: CardState = body.status === "ready"
            ? {
                kind: "ready",
                token: body.token!,
                symbols: body.symbols ?? {},
                ...(body.defAt ? { defAt: body.defAt } : {}),
                symbolAt: body.symbolAt ?? {},
                ...(body.componentDocs ? { componentDocs: body.componentDocs } : {}),
                ...((body as { stored?: boolean }).stored ? { stored: true } : {}),
              }
            : { kind: body.status, reason: body.reason };
          if (next.kind === "ready") {
            answers.set(key, next);
            while (answers.size > CACHE_LIMIT) answers.delete(answers.keys().next().value!);
          }
          setState(next);
        },
        () => {
          if (live) setState({ kind: "unavailable", reason: "读取失败：网络错误" });
        },
      );
    };
    ask();
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [hovered, attempt, close]);

  // The hovered word's mark (CSS custom highlight where the browser has it).
  useLayoutEffect(() => {
    const registry = (globalThis.CSS as unknown as { highlights?: Map<string, unknown> } | undefined)?.highlights;
    const Highlight = (globalThis as unknown as { Highlight?: new (range: Range) => unknown }).Highlight;
    if (!registry || !Highlight) return;
    if (hovered && state) registry.set("rv-lookup", new Highlight(hovered.range));
    else registry.delete("rv-lookup");
    return () => {
      registry.delete("rv-lookup");
    };
  }, [hovered, state]);

  const wordFrom = (event: { clientX: number; clientY: number; target: EventTarget | null }): Hovered | null => {
    const row = event.target instanceof Element ? event.target.closest<HTMLElement>("tr[data-line]") : null;
    const cell = row?.querySelector<HTMLElement>(".rv-def-peek-text");
    if (!row || !cell) return null;
    const doc = document as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null; caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null };
    let node: Node | null = null;
    let offset = 0;
    const position = doc.caretPositionFromPoint?.(event.clientX, event.clientY);
    if (position) {
      node = position.offsetNode;
      offset = position.offset;
    } else {
      const range = doc.caretRangeFromPoint?.(event.clientX, event.clientY);
      if (range) {
        node = range.startContainer;
        offset = range.startOffset;
      }
    }
    if (!node || !cell.contains(node) || node.nodeType !== Node.TEXT_NODE) return null;
    if (node.parentElement?.closest(".rv-syn-comment,.rv-syntax-comment")) return null;
    const tag = Boolean(node.parentElement?.closest(".rv-syn-tag"));
    // The offset within the whole line: the text before this node in the cell, plus the offset in it.
    const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
    let before = 0;
    for (let current = walker.nextNode(); current && current !== node; current = walker.nextNode()) before += current.textContent?.length ?? 0;
    const text = cell.textContent ?? "";
    const at = before + Math.min(offset, (node.textContent?.length ?? 1) - 1);
    const word = importPathAt(text, at) ?? (node.parentElement?.closest(".rv-syn-string") ? undefined : wordAt(text, at, tag));
    if (!word) return null;
    // A Range over the word (it may span highlighter spans).
    const range = document.createRange();
    let seen = 0;
    const walk = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
    for (let current = walk.nextNode(); current; current = walk.nextNode()) {
      const length = current.textContent?.length ?? 0;
      if (word.start >= seen && word.start <= seen + length) range.setStart(current, word.start - seen);
      if (word.end >= seen && word.end <= seen + length) {
        range.setEnd(current, word.end - seen);
        break;
      }
      seen += length;
    }
    return { line: Number(row.dataset.line), col: word.start + 1, name: text.slice(word.start, word.end), range };
  };

  /** The word under the pointer that may have a card: an identifier the session has not already answered「nothing」for. */
  const hitFrom = (event: { clientX: number; clientY: number; target: EventTarget | null }): Hovered | null => {
    const word = wordFrom(event);
    const current = paramsRef.current;
    if (!word || !current) return null;
    return misses.has(cacheKey(current.viewId, current.at, word.line, word.col)) ? null : word;
  };

  const handlers = params
    ? {
        onPointerMove: (event: PointerEvent<HTMLElement>) => {
          const next = hitFrom(event);
          // The help cursor is only over a word that may have a card (CSS: `.rv-def-peek-lookup[data-hit]`).
          event.currentTarget.toggleAttribute("data-hit", next !== null);
          if (pinned) return;
          if (next && hovered && next.line === hovered.line && next.col === hovered.col) {
            window.clearTimeout(closeTimer.current);
            return;
          }
          window.clearTimeout(openTimer.current);
          if (!next) {
            closeTimer.current = window.setTimeout(close, CLOSE_DELAY_MS);
            return;
          }
          openTimer.current = window.setTimeout(() => {
            setTrail([]);
            setCardTab("type");
            setHovered(next);
          }, OPEN_DELAY_MS);
        },
        onPointerLeave: (event: PointerEvent<HTMLElement>) => {
          event.currentTarget.removeAttribute("data-hit");
          window.clearTimeout(openTimer.current);
          if (pinned) return;
          const into = event.relatedTarget instanceof Element ? event.relatedTarget : null;
          if (!into?.closest(".rv-lookup-card")) closeTimer.current = window.setTimeout(close, CLOSE_DELAY_MS);
        },
        onClick: (event: PointerEvent<HTMLElement> | MouseEvent<HTMLElement>) => {
          const next = hitFrom(event);
          if (!next) return;
          window.clearTimeout(openTimer.current);
          if (!hovered || next.line !== hovered.line || next.col !== hovered.col) {
            setTrail([]);
            setCardTab("type");
            setHovered(next);
            setPinned(true);
          } else setPinned(!pinned);
        },
      }
    : undefined;

  const escape = useCallback(() => {
    if (!hovered) return false;
    if (trail.length > 0) setTrail(trail.slice(0, -1));
    else close();
    return true;
  }, [hovered, trail, close]);

  let card: ReactNode = null;
  if (params && hovered && state) {
    const { CardCode, DrillHeader } = params.components;
    const style = placement && placement !== "hidden" ? { left: placement.left, top: placement.top, width: placement.width } : { left: 0, top: 0, width: widthRef.current, visibility: "hidden" as const };
    const keep = {
      onPointerEnter: () => window.clearTimeout(closeTimer.current),
      onPointerLeave: () => {
        if (!pinned) closeTimer.current = window.setTimeout(close, CLOSE_DELAY_MS);
      },
    };
    let body: ReactNode;
    if (state.kind === "loading") {
      body = (
        <>
          <div className="rv-hover-signature rv-hover-loading">
            <p className="rv-hover-loading-head" role="status">
              <span aria-hidden="true" className="rv-loading-ring" />
              {state.starting ? "类型信息生成中…（首次需启动语言服务，约 10–40 秒）" : "正在查询类型信息…"}
            </p>
            <div aria-hidden="true" className="rv-hover-skeleton">
              <span style={{ width: "64%" }} />
            </div>
          </div>
          <div className="rv-hover-footer">
            <span>按需查询 · 生成后这里会自动更新</span>
          </div>
        </>
      );
    } else if (state.kind === "busy" || state.kind === "unavailable") {
      body = (
        <div className="rv-hover-signature rv-hover-load-error" role="alert">
          <Icon name="warning" />
          <span>{state.reason}</span>
          {state.kind === "busy" ? (
            <button className="rv-def-peek-button" onClick={() => setAttempt((count) => count + 1)} type="button">
              重试
            </button>
          ) : null}
        </div>
      );
    } else {
      const content = cardContent(state.token, params.path, trail, state.symbols);
      const anchor = content.id !== undefined ? state.symbolAt[content.id] : state.defAt;
      const levelName = content.id !== undefined ? (state.symbols[content.id]?.name ?? hovered.name) : hovered.name;
      // §18.8.21 a component or its attribute: 「类型 | 文档」tabs, at the token and at a drilled level that is the component.
      const docRef = docRefOf(state.token);
      const drilledSymbol = content.id !== undefined ? state.symbols[content.id] : undefined;
      const tabbed = componentLevel(state.token, drilledSymbol ? { name: drilledSymbol.name, ...(drilledSymbol.def?.external ? { external: drilledSymbol.def.external } : {}) } : undefined);
      const shownTab: CardTab = tabbed ? cardTab : "type";
      const docKey = tabbed ? docRef?.doc : undefined;
      const docCard = docKey ? state.componentDocs?.[docKey] : undefined;
      const open = (tab: PeekTab) => {
        if (!anchor || !content.def) return;
        params.onOpen({ at: anchor, def: content.def, name: levelName, content, symbols: state.symbols, symbolAt: state.symbolAt, ...(docKey ? { docKey } : {}) }, tab);
        close();
      };
      const titled = docRef ? docTitle(docRef) : undefined;
      const emptyReason = (ref: NonNullable<typeof docRef>) =>
        params.docSummary
          ? docEmptyReason(ref, params.docSummary)
          : { title: `没有找到 ${ref.name} 的文档`, text: "按需查询的卡片只用本视图生成类型信息时取到的组件文档；这个组件库的文档没有取到，或本视图没有用到这个组件。" };
      const tabsRow = tabbed && titled && docRef ? (
        <CardTabs
          noDoc={!docCard}
          onTab={(tab) => {
            setPinned(true);
            setCardTab(tab);
          }}
          tab={shownTab}
          title={
            <>
              {titled.kind} <strong>{titled.name}</strong>
              {titled.owner ? <span className="rv-card-tabs-owner">{"member" in docRef ? ` · ${titled.owner}` : `（${titled.owner}）`}</span> : null}
            </>
          }
        />
      ) : null;
      body = shownTab === "doc" && docRef ? (
        <>
          {trail.length > 0 ? (
            <DrillHeader name={hovered.name} onClose={close} onLevel={(level) => setTrail(trail.slice(0, Math.max(0, level)))} symbols={state.symbols} trail={trail} />
          ) : null}
          {tabsRow}
          {docCard ? (
            <ComponentDocPane card={docCard} highlight={state.token.member} onOpenFull={anchor && content.def && docKey ? () => open("docs") : undefined} />
          ) : (
            <ComponentDocEmpty reason={emptyReason(docRef)} />
          )}
        </>
      ) : (
        <>
          {trail.length > 0 ? (
            <DrillHeader name={hovered.name} onClose={close} onLevel={(level) => setTrail(trail.slice(0, Math.max(0, level)))} symbols={state.symbols} trail={trail} />
          ) : null}
          {tabsRow}
          {state.token.member && trail.length === 0 ? (
            <MemberFactsView
              facts={memberFacts(state.token, docCard)}
              member={state.token.member}
              note={docCard ? undefined : <DocText text={emptyReason(state.token.member).text.replace("REVIEW_VIEW_COMPONENT_DOCS_SOURCES", "`REVIEW_VIEW_COMPONENT_DOCS_SOURCES`")} />}
              sourceUrl={docCard?.source.url}
            />
          ) : null}
          <div className="rv-hover-signature">
            <pre translate="no">
              <CardCode
                content={content}
                onDrill={(id) => {
                  setPinned(true);
                  setTrail(trail[trail.length - 1] === id ? trail : [...trail, id]);
                }}
                symbols={state.symbols}
              />
            </pre>
          </div>
          {content.doc ? (
            <div className="rv-hover-doc">
              {docParts(content.doc).map((part, position) => (part.code ? <code key={position}>{part.text}</code> : <span key={position}>{part.text}</span>))}
            </div>
          ) : null}
          <div className="rv-hover-footer">
            <div className="rv-definition">
              {anchor && content.def ? (
                <>
                  <button className="rv-peek-open" onClick={() => open("definition")} title="查看定义（⌥↵）" type="button">
                    查看定义 <kbd>⌥↵</kbd>
                  </button>
                  <button className="rv-peek-open rv-refs-open" onClick={() => open("references")} title="查看引用（⇧⌥↵）" type="button">
                    查看引用 <kbd>⇧⌥↵</kbd>
                  </button>
                </>
              ) : content.def?.external ? (
                <span>定义在依赖 {content.def.external} 中</span>
              ) : null}
            </div>
            <span className="rv-source-tag">{state.stored ? "预先计算" : "按需查询"}</span>
          </div>
        </>
      );
    }
    card = (
      <section
        aria-label={`${hovered.name} 的类型`}
        className="rv-hover-card rv-lookup-card"
        onKeyDown={(event) => {
          if (state.kind !== "ready") return;
          if (event.altKey && event.key === "Enter") {
            event.preventDefault();
            const content = cardContent(state.token, params.path, trail, state.symbols);
            const anchor = content.id !== undefined ? state.symbolAt[content.id] : state.defAt;
            if (anchor && content.def) {
              params.onOpen({ at: anchor, def: content.def, name: hovered.name, content, symbols: state.symbols, symbolAt: state.symbolAt }, event.shiftKey ? "references" : "definition");
              close();
            }
          }
        }}
        ref={cardRef}
        role="dialog"
        style={{ position: "fixed", ...style }}
        {...keep}
      >
        {pinned && trail.length === 0 ? (
          <div className="rv-pin-indicator">
            <Icon name="pin" />
            已钉住 · Esc 关闭
            <button aria-label="关闭类型卡片" className="rv-card-close" onClick={close} type="button">
              <Icon name="close" />
            </button>
          </div>
        ) : null}
        {body}
      </section>
    );
  }
  return { handlers, card, escape };
}
