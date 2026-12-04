/**
 * A floating card that follows its anchor (a token, a word's Range): it is
 * placed from the anchor's box on every scroll of any of the anchor's
 * scrolling ancestors (listened to in the capture phase on the document, so
 * the definition peek's own code pane counts as much as the main area) and on
 * resize; while the anchor is clipped by one of those ancestors or is off the
 * window, the card is out of sight too.
 */

import { cardPosition } from "./hover.ts";

export interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** Whether `box` shows at all inside every clip (the anchor's clipping ancestors) and the window. */
export function inSight(box: Box, clips: readonly Box[], viewport: { width: number; height: number }): boolean {
  const all = [...clips, { left: 0, top: 0, right: viewport.width, bottom: viewport.height }];
  return all.every((clip) => box.bottom > clip.top && box.top < clip.bottom && box.right > clip.left && box.left < clip.right);
}

/** Where a card of `size` goes under (or over) `anchor`; null while the anchor is out of sight. */
export function followPlacement(
  anchor: Box,
  clips: readonly Box[],
  viewport: { width: number; height: number },
  size: { width: number; height: number },
): { left: number; top: number; width: number } | null {
  if (!inSight(anchor, clips, viewport)) return null;
  const position = cardPosition(anchor, size.width, size.height, { width: viewport.width, top: 0, bottom: viewport.height });
  return { left: position.left, top: position.top, width: position.width };
}

/** The boxes of `element`'s ancestors (itself included) that clip their content: scrolling or overflow-hidden. */
export function clippingBoxes(element: Element | null): Box[] {
  const boxes: Box[] = [];
  for (let current = element; current && current !== document.documentElement; current = current.parentElement) {
    const style = window.getComputedStyle(current);
    if (/(auto|scroll|hidden|clip)/.test(`${style.overflowX} ${style.overflowY}`)) boxes.push(current.getBoundingClientRect());
  }
  return boxes;
}

/**
 * Calls `onMove` (once a frame at most) on any scroll in the page and on
 * resize, until the returned function is called. Scrolls inside `ignore` (the
 * card itself) do not move its anchor and are skipped.
 */
export function onAnchorMove(onMove: () => void, ignore?: () => Element | null): () => void {
  let frame = 0;
  const schedule = (event: Event) => {
    const inside = ignore?.();
    if (inside && event.target instanceof Node && inside.contains(event.target)) return;
    window.cancelAnimationFrame(frame);
    frame = window.requestAnimationFrame(onMove);
  };
  document.addEventListener("scroll", schedule, { capture: true, passive: true });
  window.addEventListener("resize", schedule);
  return () => {
    window.cancelAnimationFrame(frame);
    document.removeEventListener("scroll", schedule, { capture: true });
    window.removeEventListener("resize", schedule);
  };
}
