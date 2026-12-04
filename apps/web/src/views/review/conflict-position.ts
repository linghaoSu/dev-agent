/**
 * The conflict popover position, calculated as pure
 * math over measured rects so it can be tested without a DOM.
 *
 * With an anchor, the popover sits to the right of the 「冲突 N」 chip, or to
 * its left when the right has no room (the chip lives in the diff's right
 * annotation column, so that is the usual case), its top level with the
 * chip's diff row and clamped into the visible viewport below the sticky
 * header; the pointer, on the edge facing the chip, aims at its middle.
 * Without one (the chip was re-rendered away, or never reported) it opens
 * centered and drops the pointer — never at the viewport's 0,0 corner.
 */

export interface ConflictRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
  height: number;
}

export interface ConflictViewport {
  /** Layout viewport width (window.innerWidth). */
  width: number;
  /** Visible top / bottom (visualViewport, so a pinch-zoomed page still fits). */
  top: number;
  bottom: number;
  /** Bottom edge of the sticky page header, or 0 when there is none. */
  headerBottom: number;
}

export interface ConflictPlacement {
  left: number;
  top: number;
  /** Offset of the pointer inside the popover, or null to hide it. */
  pointerTop: number | null;
  /** Which side of the chip the popover opened on; the pointer sits on the other edge. */
  side: "right" | "left" | null;
}

const EDGE = 16;
const GAP = 12;

/** The popover's max-height: the space below the header, less a margin. */
export function conflictMaxHeight(viewport: ConflictViewport): number {
  return Math.max(0, viewport.bottom - minTopOf(viewport) - GAP);
}

function minTopOf(viewport: ConflictViewport): number {
  return Math.max(viewport.top, viewport.headerBottom) + GAP;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}

export function placeConflictDialog(
  box: { width: number; height: number },
  viewport: ConflictViewport,
  anchor: { chip: ConflictRect; row: ConflictRect } | null,
): ConflictPlacement {
  const minTop = minTopOf(viewport);
  const maxLeft = viewport.width - box.width - EDGE;
  const maxTop = viewport.bottom - box.height - GAP;
  if (!anchor) {
    return {
      left: Math.max(EDGE, (viewport.width - box.width) / 2),
      top: Math.max(minTop, viewport.top + (viewport.bottom - viewport.top - box.height) / 2),
      pointerTop: null,
      side: null,
    };
  }
  const rightOf = anchor.chip.right + GAP;
  const leftOf = anchor.chip.left - GAP - box.width;
  // Prefer the right; flip left when only the left fits; when neither does
  // (a narrow window), take the roomier side and let the clamp overlap.
  const side = rightOf <= maxLeft || (leftOf < EDGE && viewport.width - anchor.chip.right >= anchor.chip.left) ? "right" : "left";
  const left = clamp(side === "right" ? rightOf : leftOf, EDGE, Math.max(EDGE, maxLeft));
  const top = Math.max(minTop, Math.min(anchor.row.top, maxTop));
  const aim = anchor.chip.top + anchor.chip.height / 2 - top - 5;
  return { left, top, pointerTop: clamp(aim, 12, Math.max(12, box.height - 24)), side };
}
