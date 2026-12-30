/**
 * §18.10 reading layout: the pinned / floating sidebar, the full-screen diff,
 * the sticky file headers, and the shortcuts that drive them.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { readReviewPref, SIDEBAR_WIDTH_RANGE, writeReviewPref } from "./prefs.ts";

export type SidebarMode = "pinned" | "floating";

/** ≤ 600 px the sidebar is a strip of unit links on top: no floating there (§18.10.1). */
export const NARROW_QUERY = "(max-width: 600px)";
/** §18.14.5: from this width the unit page has room for its right sidebar; below it, the summary bar. */
export const ASIDE_QUERY = "(min-width: 1200px)";
/** How long the floating sidebar waits after the pointer leaves before it slides back. */
export const FLOAT_CLOSE_DELAY_MS = 300;

/** Kept with the other display preferences (§18.10.9). */
export function readSidebarMode(storage: Pick<Storage, "getItem">): SidebarMode {
  return readReviewPref(storage, "sidebar");
}

export function writeSidebarMode(storage: Pick<Storage, "getItem" | "setItem">, mode: SidebarMode): void {
  writeReviewPref(storage, "sidebar", mode);
}

export type LayoutShortcut = "toggle-sidebar" | "toggle-aside" | "toggle-fullscreen" | "escape" | "next-unit" | "previous-unit";

interface KeyLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  defaultPrevented: boolean;
}

/** Whether a key press belongs to a text field, where `[` and `f` are typing. */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest("input, textarea, select")) return true;
  return target instanceof HTMLElement && target.isContentEditable;
}

/**
 * §18.10.5: `[` floats / pins the sidebar, `f` enters / leaves the full-screen
 * diff, Esc leaves it (or closes an opened floating sidebar). Modifiers and
 * text fields are left alone; Esc only when nothing else took it.
 */
export function layoutShortcut(event: KeyLike, typing: boolean): LayoutShortcut | null {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return null;
  if (event.key === "Escape") return typing ? null : "escape";
  if (typing) return null;
  if (event.key === "[") return "toggle-sidebar";
  // §18.14.4: the unit page's right sidebar, mirroring `[`.
  if (event.key === "]") return "toggle-aside";
  if (event.key === "f" || event.key === "F") return "toggle-fullscreen";
  // §18.13.5: next / previous unit in reading order.
  if (event.key === "j") return "next-unit";
  if (event.key === "k") return "previous-unit";
  return null;
}

/** Layers that own Esc while they are open: dialogs, the hover card, the menus. */
const ESCAPE_OWNERS = "dialog[open], .rv-hover-card, .rv-version-menu, .rv-vswitch-pop, .rv-emoji-menu, .rv-note-options";

/**
 * Whether one of those layers is actually open. Some stay in the DOM while
 * closed (a comment's menu inside its closed <details>), so presence alone is
 * not enough (!205 review).
 */
export function escapeOwnedElsewhere(root: ParentNode = document): boolean {
  return [...root.querySelectorAll<HTMLElement>(ESCAPE_OWNERS)].some(
    (element) => element.closest("details:not([open])") === null && element.getClientRects().length > 0,
  );
}

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => typeof window !== "undefined" && window.matchMedia(query).matches);
  useEffect(() => {
    const list = window.matchMedia(query);
    const change = () => setMatches(list.matches);
    change();
    list.addEventListener("change", change);
    return () => list.removeEventListener("change", change);
  }, [query]);
  return matches;
}

/** The sidebar mode, persisted per browser (§18.10.1). */
export function useSidebarMode(): [SidebarMode, () => void] {
  const [mode, setMode] = useState<SidebarMode>(() => readSidebarMode(window.localStorage));
  const toggle = useCallback(() => {
    setMode((current) => {
      const next = current === "pinned" ? "floating" : "pinned";
      writeSidebarMode(window.localStorage, next);
      return next;
    });
  }, []);
  return [mode, toggle];
}

/**
 * The floating sidebar's open state: the left-edge zone or the handle opens
 * it, leaving it closes it after a short delay unless keyboard focus is
 * inside, Esc or a press outside closes it.
 */
export function useFloatingSidebar(enabled: boolean, shellRef: RefObject<HTMLElement>) {
  const [open, setOpen] = useState(false);
  const timer = useRef<number | null>(null);
  const cancelClose = useCallback(() => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
  }, []);
  const show = useCallback(() => {
    cancelClose();
    setOpen(true);
  }, [cancelClose]);
  const hide = useCallback(() => {
    cancelClose();
    setOpen(false);
  }, [cancelClose]);
  const scheduleClose = useCallback(() => {
    cancelClose();
    timer.current = window.setTimeout(() => {
      timer.current = null;
      // Keyboard focus inside keeps it open; a link clicked with the mouse does not.
      if (shellRef.current?.querySelector(":focus-visible, details[open] > .rv-version-menu")) return;
      setOpen(false);
    }, FLOAT_CLOSE_DELAY_MS);
  }, [cancelClose, shellRef]);

  useEffect(() => {
    if (!enabled) hide();
  }, [enabled, hide]);
  useEffect(() => cancelClose, [cancelClose]);
  useEffect(() => {
    if (!open) return;
    const pointerdown = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (target && !shellRef.current?.contains(target) && !(target instanceof Element && target.closest(".rv-sidebar-edge"))) hide();
    };
    document.addEventListener("pointerdown", pointerdown);
    return () => document.removeEventListener("pointerdown", pointerdown);
  }, [open, hide, shellRef]);
  return { open: enabled && open, show, hide, scheduleClose, cancelClose };
}

/**
 * §18.10.3: the sticky offset — the banner stack and, full-screen, the
 * toolbar — written to `--rv-sticky-top` on the scroll root, and each file
 * header flagged `data-stuck` while it sits at that offset. The stuck file
 * header's height goes to `--rv-file-header-h`, where hunk headings stick.
 */
export function useStickyHeaders(mainRef: RefObject<HTMLElement>, deps: unknown) {
  useLayoutEffect(() => {
    const main = mainRef.current;
    if (!main) return;
    const measure = () => {
      const banner = main.querySelector<HTMLElement>(".rv-banner-stack")?.offsetHeight ?? 0;
      const toolbar = main.querySelector<HTMLElement>(".rv-diff-toolbar.rv-toolbar-sticky")?.offsetHeight ?? 0;
      // §18.14.5: the unit summary bar sticks under the toolbar; file headers stick under both.
      const brief = main.querySelector<HTMLElement>(".rv-unit-brief")?.offsetHeight ?? 0;
      main.style.setProperty("--rv-banner-h", `${banner}px`);
      main.style.setProperty("--rv-brief-top", `${banner + toolbar}px`);
      main.style.setProperty("--rv-sticky-top", `${banner + toolbar + brief}px`);
      main.style.setProperty("--rv-main-h", `${main.clientHeight}px`);
      markStuck();
    };
    let frame = 0;
    const markStuck = () => {
      frame = 0;
      const top = main.getBoundingClientRect().top + stickyTop(main);
      const headers = [...main.querySelectorAll<HTMLElement>(".rv-diff-file > .rv-file-header")];
      const stuck = headers.find(header => {
        const section = header.parentElement!.getBoundingClientRect();
        return section.top < top - 0.5 && section.bottom > top && section.bottom > top + header.offsetHeight;
      });
      // §18.14.4: the collapsed unit sidebar shows once — on the stuck header, else the first one.
      const fileHeader = stuck ?? headers[0];
      for (const header of headers) {
        header.toggleAttribute("data-stuck", header === stuck);
        header.toggleAttribute("data-strip", header === fileHeader);
      }
      // Hunk headings stick right under their file's header: the stuck one's height (it may wrap less once stuck).
      if (fileHeader) main.style.setProperty("--rv-file-header-h", `${fileHeader.offsetHeight}px`);
    };
    const scroll = () => {
      if (!frame) frame = window.requestAnimationFrame(markStuck);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(main);
    for (const element of main.querySelectorAll(".rv-banner-stack, .rv-diff-toolbar, .rv-unit-brief")) observer.observe(element);
    main.addEventListener("scroll", scroll, { passive: true });
    measure();
    return () => {
      observer.disconnect();
      main.removeEventListener("scroll", scroll);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [mainRef, deps]);
}

/** The scroll root's current sticky offset in px. */
export function stickyTop(main: HTMLElement): number {
  return parseFloat(main.style.getPropertyValue("--rv-sticky-top")) || 0;
}

/**
 * How far below the scroll root's top a jump target must land so neither the
 * sticky banners / toolbar, its file's sticky header nor its hunk's sticky
 * heading cover it.
 */
export function jumpOffset(main: HTMLElement, element: Element): number {
  const header = element.closest(".rv-diff-file")?.querySelector<HTMLElement>(":scope > .rv-file-header");
  const coversTarget = header && !element.matches(".rv-diff-file") && !header.contains(element);
  // A line inside a hunk also sits under that hunk's sticky @@ heading.
  const heading = coversTarget ? element.closest(".rv-hunk")?.querySelector<HTMLElement>(".rv-hunk-heading") : null;
  const headingCovers = heading && !heading.contains(element) && !element.matches(".rv-hunk") && heading.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING;
  return stickyTop(main) + (coversTarget ? header.offsetHeight : 0) + (headingCovers ? heading.offsetHeight : 0);
}

/** Keep a jump or return aligned as discussions load and lines wrap, until the reader takes over. */
export function trackJumpPosition(main: HTMLElement, target: HTMLElement, align: () => void) {
  const content = target.closest(".rv-main-inner");
  if (!content) return;
  const input = new AbortController();
  const observer = new ResizeObserver(() => {
    if (main.contains(target)) align();
  });
  const stop = () => {
    observer.disconnect();
    input.abort();
  };
  observer.observe(content);
  for (const event of ["wheel", "pointerdown", "keydown"]) {
    window.addEventListener(event, stop, { passive: true, capture: true, signal: input.signal });
  }
  return stop;
}

/** §18.10.10 the sidebar's dragged width: whole pixels inside the range. */
export function clampSidebarWidth(px: number): number {
  return Math.round(Math.min(SIDEBAR_WIDTH_RANGE.max, Math.max(SIDEBAR_WIDTH_RANGE.min, px)));
}

/** The width a drag or an arrow key asks for, from where it started; arrows step by 16 px. */
export function resizedSidebarWidth(start: number, delta: number): number {
  return clampSidebarWidth(start + delta);
}

/**
 * §18.10.10 the sidebar's width, dragged by its right edge: null is the
 * layout's default (278 px, narrower on small windows). While dragging only
 * the page changes (`persist` false); the width is stored when the drag ends.
 * A double click on the edge goes back to the default.
 */
export function useSidebarWidth(): [number | null, (width: number | null, persist: boolean) => void] {
  const [width, setWidth] = useState<number | null>(() => readReviewPref(window.localStorage, "sidebarWidth"));
  const update = useCallback((next: number | null, persist: boolean) => {
    const value = next === null ? null : clampSidebarWidth(next);
    setWidth(value);
    if (persist) writeReviewPref(window.localStorage, "sidebarWidth", value);
  }, []);
  return [width, update];
}
