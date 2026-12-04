import { describe, expect, it } from "vitest";
import type { VerifiedEvidence } from "../packages/shared/src/index.ts";

import { conflictMaxHeight, placeConflictDialog, type ConflictRect } from "../apps/web/src/views/review/conflict-position.ts";
import { conflictSideTag, conflictSideTarget } from "../apps/web/src/views/review/Dialogs.tsx";

const VIEWPORT = { width: 1440, top: 0, bottom: 1000, headerBottom: 64 };
const BOX = { width: 420, height: 400 };

function rect(left: number, top: number, width: number, height: number): ConflictRect {
  return { left, top, right: left + width, bottom: top + height, height };
}

describe("conflict popover placement", () => {
  it("opens to the left of a chip in the right annotation column, level with its row", () => {
    // The the grouped sample case: the chip sits at the right edge, its row at y ≈ 697.
    const chip = rect(1294, 705, 55, 24);
    const row = rect(316, 697, 1088, 26);
    const place = placeConflictDialog(BOX, VIEWPORT, { chip, row });
    expect(place.side).toBe("left");
    expect(place.left + BOX.width).toBe(chip.left - 12);
    // Clamped up so the bottom stays 12px inside the viewport.
    expect(place.top).toBe(1000 - 400 - 12);
    expect(place.pointerTop).toBe(705 + 12 - 588 - 5);
  });

  it("opens to the right of a chip when there is room, top at the row", () => {
    const chip = rect(300, 200, 55, 24);
    const place = placeConflictDialog(BOX, VIEWPORT, { chip, row: rect(0, 180, 1000, 50) });
    expect(place).toEqual({ left: 367, top: 180, pointerTop: 200 + 12 - 180 - 5, side: "right" });
  });

  it("never rises above the sticky header", () => {
    const chip = rect(300, 10, 55, 24);
    const place = placeConflictDialog(BOX, VIEWPORT, { chip, row: rect(0, 4, 1000, 30) });
    expect(place.top).toBe(64 + 12);
    expect(place.pointerTop).toBe(12);
  });

  it("takes the roomier side and clamps inside a window too narrow for either", () => {
    const narrow = { ...VIEWPORT, width: 600 };
    const place = placeConflictDialog(BOX, narrow, { chip: rect(400, 300, 55, 24), row: rect(0, 300, 600, 30) });
    expect(place.side).toBe("left");
    expect(place.left).toBe(16);
  });

  it("opens centered without a pointer when the trigger is missing — never at 0,0", () => {
    const place = placeConflictDialog(BOX, VIEWPORT, null);
    expect(place).toEqual({ left: (1440 - 420) / 2, top: (1000 - 400) / 2, pointerTop: null, side: null });
    // A tall popover still starts below the header.
    const tall = placeConflictDialog({ width: 420, height: 980 }, VIEWPORT, null);
    expect(tall.top).toBe(76);
    expect(tall.left).toBeGreaterThan(0);
  });

  it("follows a pinch-zoomed visual viewport", () => {
    const zoomed = { width: 1440, top: 300, bottom: 800, headerBottom: 0 };
    expect(conflictMaxHeight(zoomed)).toBe(800 - 312 - 12);
    expect(placeConflictDialog({ width: 420, height: 200 }, zoomed, null).top).toBe(450);
  });
});

describe("conflict side headings", () => {
  const doc = (line: number): VerifiedEvidence => ({
    id: `d${line}`,
    kind: "doc",
    label: "doc",
    path: "docs/design/catalog-form.md",
    quote: "",
    at: { path: "docs/design/catalog-form.md", line },
    verification: "verified",
  });
  const ticket: VerifiedEvidence = { id: "t", kind: "ticket", label: "DEMO-212", issueIid: 212, quote: "", verification: "verified" };
  const commit: VerifiedEvidence = { id: "h", kind: "history", label: "May", commitSha: "abc123400000000000000000000000000000000a", quote: "", verification: "verified" };

  it("names two sides of one doc by their own lines", () => {
    expect(conflictSideTarget(doc(95))).toEqual({
      label: "打开 catalog-form.md:95",
      head: "catalog-form.md",
      tail: ":95",
      title: "docs/design/catalog-form.md:95",
    });
    expect(conflictSideTarget(doc(93)).label).toBe("打开 catalog-form.md:93");
  });

  it("names tickets and commits by their id", () => {
    expect(conflictSideTarget(ticket).label).toBe("打开 工单 #212");
    expect(conflictSideTarget(commit).label).toBe("打开 提交 abc1234");
  });

  it("keeps the agent's label as a tag only when it says more than the location", () => {
    expect(conflictSideTag("正文规则", doc(95))).toBe("正文规则");
    expect(conflictSideTag("#212", ticket)).toBeNull();
    expect(conflictSideTag("abc1234", commit)).toBeNull();
    expect(conflictSideTag("catalog-form.md : 95", doc(95))).toBeNull();
    expect(conflictSideTag("  ", doc(95))).toBeNull();
    expect(conflictSideTag("abc1234 · 5 月", commit)).toBe("abc1234 · 5 月");
  });
});
