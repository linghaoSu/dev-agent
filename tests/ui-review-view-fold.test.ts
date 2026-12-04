import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { ReviewViewDiscussion, ReviewViewResponse } from "../packages/shared/src/index.ts";

import {
  collapseViewed,
  discussionCounts,
  expandAll,
  fileFoldDefault,
  fileFoldKey,
  foldAfterViewed,
  hunkFoldDefault,
  isFileClosed,
  isHunkClosed,
  keyLineHunksOf,
  openItems,
  toggleFold,
  truncatedNote,
  type FoldContext,
  type FoldPage,
} from "../apps/web/src/views/review/fold.ts";
import { indexReview } from "../apps/web/src/views/review/model.ts";

/**
 * docs/design/review-view-design.md §15.1.7 (R3): default folds, overrides,
 * what ticking「已看」does, the bulk actions and the discussion tag. The
 * sample is the real the compact sample view (apps/web/src/views/review/fixtures): u1 and
 * u5 are wiring, u2 is mechanical (f5, f13), u3 and u4 are core.
 */

const small = JSON.parse(
  readFileSync(new URL("../apps/web/src/views/review/fixtures/readability-small.json", import.meta.url), "utf8"),
) as ReviewViewResponse;
const content = small.content!;
const index = indexReview(small.diff!, content);
const unit = (unitId: string) => content.units.find((candidate) => candidate.unitId === unitId)!;

function context(page: FoldPage, extra: Partial<FoldContext> = {}): FoldContext {
  return { page, viewed: new Set(), overrides: {}, index, ...extra };
}

describe("default folds (§15.1.7)", () => {
  const u1Keys = keyLineHunksOf(unit("u1"), index);

  it("finds the wiring unit's hunks that hold its key lines", () => {
    expect(u1Keys.size).toBe(1);
    expect(unit("u1").hunkIds).toContain([...u1Keys][0]);
  });

  it("folds viewed hunks and a mechanical unit's on every page, a wiring unit's other hunks on its unit page only", () => {
    const otherU1 = unit("u1").hunkIds.find((hunkId) => !u1Keys.has(hunkId))!;
    const keyU1 = [...u1Keys][0]!;
    for (const page of ["unit", "files", "guide"] as const) {
      expect(hunkFoldDefault("f6.h1", context(page))).toBe("open");
      expect(hunkFoldDefault("f6.h1", context(page, { viewed: new Set(["f6.h1"]) }))).toBe("closed");
      expect(hunkFoldDefault("f13.h1", context(page))).toBe("closed");
    }
    expect(hunkFoldDefault(otherU1, context("unit", { keyLineHunks: u1Keys }))).toBe("closed");
    expect(hunkFoldDefault(keyU1, context("unit", { keyLineHunks: u1Keys }))).toBe("open");
    expect(hunkFoldDefault(otherU1, context("files"))).toBe("open");
    // A wiring unit whose key lines fall in no hunk folds nothing.
    expect(hunkFoldDefault(otherU1, context("unit", { keyLineHunks: new Set() }))).toBe("open");
  });

  it("folds a file once its hunks are all viewed, and a mechanical unit's files on its unit page", () => {
    expect(fileFoldDefault(["f13.h1", "f13.h2"], ["f13.h1", "f13.h2"], context("unit"))).toBe("closed");
    // Elsewhere the mechanical hunks fold one by one, so the guide keeps the unit's side note.
    expect(fileFoldDefault(["f13.h1", "f13.h2"], ["f13.h1", "f13.h2"], context("guide"))).toBe("open");
    expect(fileFoldDefault(["f6.h1"], ["f6.h1"], context("files", { viewed: new Set(["f6.h1"]) }))).toBe("closed");
    expect(fileFoldDefault(["f12.h1", "f12.h2"], ["f12.h1", "f12.h2"], context("files", { viewed: new Set(["f12.h1"]) }))).toBe("open");
    // A file without viewable hunks (binary, generated) is never "all viewed".
    expect(fileFoldDefault([], [], context("files"))).toBe("open");
  });

  it("lets an override win over the default", () => {
    const viewed = new Set(["f6.h1"]);
    expect(isHunkClosed("f6.h1", context("files", { viewed, overrides: { "f6.h1": "open" } }))).toBe(false);
    expect(isHunkClosed("f9.h1", context("files", { overrides: { "f9.h1": "closed" } }))).toBe(true);
    expect(isFileClosed("f13", ["f13.h1", "f13.h2"], ["f13.h1", "f13.h2"], context("unit", { overrides: { [fileFoldKey("f13")]: "open" } }))).toBe(false);
  });
});

describe("已看 and folding (§15.1.7)", () => {
  it("ticking clears the overrides so the items fold; unticking writes「open」", () => {
    const before = { "f13.h1": "open", "f6.h1": "closed" } as const;
    const ticked = foldAfterViewed(before, ["f13.h1"], [], true);
    expect(ticked).toEqual({ "f6.h1": "closed" });
    expect(isHunkClosed("f13.h1", context("files", { viewed: new Set(["f13.h1"]), overrides: ticked }))).toBe(true);
    // !176 review: only clearing would drop a mechanical hunk back to its folded default.
    const unticked = foldAfterViewed(ticked, ["f13.h1"], [], false);
    expect(unticked["f13.h1"]).toBe("open");
    expect(isHunkClosed("f13.h1", context("files", { overrides: unticked }))).toBe(false);
  });

  it("a file's box covers the file and all its hunks", () => {
    const ticked = foldAfterViewed({ "file:f13": "open", "f13.h2": "open" }, ["f13.h1", "f13.h2"], ["f13"], true);
    expect(ticked).toEqual({});
    expect(foldAfterViewed({}, ["f13.h1", "f13.h2"], ["f13"], false)).toEqual({ "f13.h1": "open", "f13.h2": "open", "file:f13": "open" });
  });

  it("the fold button flips what the item shows into an override", () => {
    expect(toggleFold({}, "f6.h1", false)).toEqual({ "f6.h1": "closed" });
    expect(toggleFold({ "f6.h1": "closed" }, "f6.h1", true)).toEqual({ "f6.h1": "open" });
  });

  it("opening items that are open already keeps the same object", () => {
    const overrides = { "f6.h1": "open" } as const;
    expect(openItems(overrides, ["f6.h1"])).toBe(overrides);
    expect(openItems(overrides, ["f6.h1", "file:f6"])).toEqual({ "f6.h1": "open", "file:f6": "open" });
  });
});

describe("bulk actions (§15.1.7)", () => {
  const scope = [
    { fileId: "f12", shown: ["f12.h1", "f12.h2"], viewable: ["f12.h1", "f12.h2"] },
    { fileId: "f13", shown: ["f13.h1", "f13.h2"], viewable: ["f13.h1", "f13.h2"] },
  ];

  it("「展开全部」opens every file and hunk of the page", () => {
    expect(expandAll({ "f12.h1": "closed", other: "closed" }, scope)).toEqual({
      "f12.h1": "open",
      "f12.h2": "open",
      "f13.h1": "open",
      "f13.h2": "open",
      "file:f12": "open",
      "file:f13": "open",
      other: "closed",
    });
  });

  it("「折叠已看」closes the viewed hunks, and the files whose hunks are all viewed", () => {
    const viewed = new Set(["f12.h1", "f13.h1", "f13.h2"]);
    expect(collapseViewed({ "f12.h2": "open" }, scope, viewed)).toEqual({
      "f12.h1": "closed",
      "f12.h2": "open",
      "f13.h1": "closed",
      "f13.h2": "closed",
      "file:f13": "closed",
    });
  });
});

describe("discussions on folded items (§15.1.7)", () => {
  const discussion = (id: string, hunkId: string, extra: Partial<ReviewViewDiscussion> = {}): ReviewViewDiscussion => ({
    discussionId: id,
    resolvable: true,
    resolved: false,
    outdated: false,
    anchor: { hunkId } as unknown as ReviewViewDiscussion["anchor"],
    path: { oldPath: null, newPath: "a.ts" },
    notes: [{ noteId: `${id}-n1` } as ReviewViewDiscussion["notes"][number]],
    ...extra,
  });

  it("counts unresolved and resolved discussions of the hunks, outdated ones left out", () => {
    const discussions = [
      discussion("d1", "f6.h1", { resolved: true }),
      discussion("d2", "f6.h1"),
      discussion("d3", "f9.h1"),
      discussion("d4", "f6.h1", { outdated: true }),
      discussion("d5", "f6.h1", { resolvable: false }),
      discussion("d6", "f7.h1"),
    ];
    expect(discussionCounts(["f6.h1", "f9.h1"], discussions)).toEqual({ unresolved: 2, resolved: 2, firstUnresolvedNoteId: "d2-n1" });
    expect(discussionCounts(["f8.h1"], discussions)).toEqual({ unresolved: 0, resolved: 0, firstUnresolvedNoteId: null });
  });
});

describe("progress with truncated files (§15.1.7)", () => {
  it("says how many files of the scope were truncated", () => {
    expect(truncatedNote([{ truncated: false }, { truncated: true }])).toBe(" · 1 个文件被截断");
    expect(truncatedNote([{ truncated: false }])).toBe("");
  });
});
