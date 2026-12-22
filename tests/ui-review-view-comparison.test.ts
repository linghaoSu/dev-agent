import { describe, expect, it } from "vitest";

import type { ReviewViewCommit, ReviewViewDiffLineMap } from "../packages/shared/src/index.ts";
import {
  applyComparisonViewed,
  commitComparison,
  commitsBetween,
  comparisonFileSearch,
  comparisonHoverSummary,
  comparisonOf,
  comparisonSearch,
  comparisonViewed,
  partlySeen,
  unmappedHunks,
  selectableFrom,
  selectableTo,
  withoutHunks,
} from "../apps/web/src/views/review/comparison.ts";
import { devComparison, devCommits } from "../apps/web/src/views/review/dev-commits-fixture.ts";
import { devReviewView } from "../apps/web/src/views/review/dev-fixture.ts";

/**
 * docs/design/review-view-design.md §19.3 on the console side: the version
 * switch's URL and options, and one 已看 across a comparison and the full
 * diff (§19.3.4).
 */

const BASE = "b".repeat(40);
const HEAD = "a".repeat(40);
const sha = (n: number) => String(n).repeat(40).slice(0, 40);
const commit = (n: number, parent: string): ReviewViewCommit => ({ sha: sha(n), parentSha: parent, title: `c${n}`, authorName: "x", authoredAt: "2026-11-12T00:00:00Z", additions: 1, deletions: 0, files: 1, merge: false });
const COMMITS = [commit(1, BASE), commit(2, sha(1)), { ...commit(3, sha(2)), sha: HEAD }];
const FULL = { baseSha: BASE, headSha: HEAD };

describe("§19.3.1 the version switch", () => {
  it("reads a comparison from the URL; the full diff (or junk) is none", () => {
    expect(comparisonOf(new URLSearchParams(`from=${sha(1)}&to=${sha(2)}&commit=${sha(2)}`), FULL)).toEqual({ fromSha: sha(1), toSha: sha(2), commit: sha(2) });
    expect(comparisonOf(new URLSearchParams(`from=${BASE}&to=${sha(2)}&commit=${sha(1)}`), FULL)).toEqual({ fromSha: BASE, toSha: sha(2), commit: null });
    for (const search of ["", `from=${BASE}&to=${HEAD}`, `from=${sha(1)}`, `from=${sha(1)}&to=${sha(1)}`, `from=main&to=${HEAD}`]) {
      expect([search, comparisonOf(new URLSearchParams(search), FULL)]).toEqual([search, null]);
    }
  });

  it("writes the file view's search, dropping file / hunk and keeping the rest", () => {
    const params = new URLSearchParams("view=files&file=f3&hunk=f3.h1&depth=deep");
    expect(comparisonSearch(params, { fromSha: sha(1), toSha: sha(2), commit: sha(2) })).toBe(`?view=files&depth=deep&from=${sha(1)}&to=${sha(2)}&commit=${sha(2)}`);
    expect(comparisonSearch(new URLSearchParams(`view=files&from=${sha(1)}&to=${sha(2)}`), null)).toBe("?view=files");
  });

  it("links a comparison's files without leaving it", () => {
    expect(comparisonFileSearch({ fromSha: sha(1), toSha: sha(2), commit: sha(2) }, "f3")).toBe(`?view=files&from=${sha(1)}&to=${sha(2)}&commit=${sha(2)}&file=f3`);
    expect(comparisonFileSearch({ fromSha: BASE, toSha: sha(2), commit: null }, "f1")).toBe(`?view=files&from=${BASE}&to=${sha(2)}&file=f1`);
  });

  it("offers commits in order: 到 newer than 从, 从 older than 到, a single commit from its parent", () => {
    expect(COMMITS.map((entry) => selectableTo(COMMITS, sha(1), entry.sha))).toEqual([false, true, true]);
    expect(COMMITS.map((entry) => selectableFrom(COMMITS, sha(2), entry.sha))).toEqual([true, false, false]);
    expect(commitComparison(COMMITS[1]!)).toEqual({ fromSha: sha(1), toSha: sha(2), commit: sha(2) });
    expect(commitComparison({ ...COMMITS[0]!, parentSha: null })).toBeNull();
    expect(commitsBetween(COMMITS, sha(1), HEAD).map((entry) => entry.title)).toEqual(["c2", "c3"]);
    expect(commitsBetween(COMMITS, BASE, sha(2)).map((entry) => entry.title)).toEqual(["c1", "c2"]);
  });
});

describe("§19.3.4 one 已看 across a comparison and the full diff", () => {
  // Comparison hunk c1.h1 → full f1.h1 lines 0, 1; c1.h2 → f1.h1 line 2 and f2.h1 line 0; c1.h3 rewritten later.
  const map: ReviewViewDiffLineMap = {
    "c1.h1": [{ hunkId: "f1.h1", index: 0 }, { hunkId: "f1.h1", index: 1 }],
    "c1.h2": [{ hunkId: "f1.h1", index: 2 }, null, { hunkId: "f2.h1", index: 0 }],
    "c1.h3": [null, null],
    "c1.h4": ["undone", "undone"],
    "c1.h5": ["undone", null],
  };
  const totals: Record<string, number> = { "f1.h1": 3, "f2.h1": 2 };
  const changed = (hunkId: string) => totals[hunkId] ?? 0;
  const empty = { viewedHunkIds: [] as string[], seenLines: {} as Record<string, number[]> };

  it("tells the hunks a later commit rewrote from those that only undo an earlier commit", () => {
    const { rewritten, undone } = unmappedHunks(map, false);
    expect([...rewritten]).toEqual(["c1.h3", "c1.h5"]);
    expect([...undone]).toEqual(["c1.h4"]);
  });

  it("a comparison ending at the head has no later commit: every unmapped hunk is undone", () => {
    const { rewritten, undone } = unmappedHunks(map, true);
    expect([...rewritten]).toEqual([]);
    expect([...undone]).toEqual(["c1.h3", "c1.h4", "c1.h5"]);
  });

  it("undone lines are never ticked", () => {
    const next = applyComparisonViewed(empty, map, ["c1.h4"], true, changed);
    expect(next.seenLines).toEqual({});
  });

  it("ticking marks the mapped lines; a full hunk with every line marked counts as viewed", () => {
    const one = applyComparisonViewed(empty, map, ["c1.h1"], true, changed);
    expect(one).toEqual({ viewedHunkIds: [], seenLines: { "f1.h1": [0, 1] } });
    expect([...comparisonViewed(map, one)]).toEqual(["c1.h1"]);
    expect(partlySeen(one, changed)).toEqual(new Map([["f1.h1", { seen: 2, total: 3 }]]));
    const two = applyComparisonViewed(one, map, ["c1.h2"], true, changed);
    expect(two).toEqual({ viewedHunkIds: ["f1.h1"], seenLines: { "f2.h1": [0] } });
    expect([...comparisonViewed(map, two)].sort()).toEqual(["c1.h1", "c1.h2"]);
    // Rewritten hunks are never seen and tick nothing.
    expect(applyComparisonViewed(two, map, ["c1.h3"], true, changed)).toEqual(two);
  });

  it("a hunk viewed on the full diff shows its comparison lines as seen", () => {
    expect([...comparisonViewed(map, { viewedHunkIds: ["f1.h1"], seenLines: {} })]).toEqual(["c1.h1"]);
    expect([...comparisonViewed(map, { viewedHunkIds: ["f1.h1", "f2.h1"], seenLines: {} })].sort()).toEqual(["c1.h1", "c1.h2"]);
  });

  it("(un)ticking a whole hunk on the full diff drops its lines seen in a comparison (!251 review)", () => {
    const seen = { "f1.h1": [0, 1], "f2.h1": [0] };
    expect(withoutHunks(seen, ["f1.h1"])).toEqual({ "f2.h1": [0] });
    expect(withoutHunks(seen, ["f9.h1"])).toBe(seen);
    // After the round trip, the comparison no longer shows those lines as seen.
    expect([...comparisonViewed(map, { viewedHunkIds: [], seenLines: withoutHunks({ "f1.h1": [0, 1] }, ["f1.h1"]) })]).toEqual([]);
  });

  it("unticking takes back only those lines, a viewed full hunk keeping the rest", () => {
    const state = { viewedHunkIds: ["f1.h1", "f9.h1"], seenLines: {} };
    expect(applyComparisonViewed(state, map, ["c1.h1"], false, changed)).toEqual({ viewedHunkIds: ["f9.h1"], seenLines: { "f1.h1": [2] } });
    expect(applyComparisonViewed({ viewedHunkIds: [], seenLines: { "f1.h1": [0, 1] } }, map, ["c1.h1"], false, changed)).toEqual({ viewedHunkIds: [], seenLines: {} });
  });
});

describe("§19.3 dev samples", () => {
  it("give every sample a commit list ending at its head, and comparisons over its own hunks", () => {
    const view = devReviewView("sample-order");
    const commits = view.diff!.commits!;
    expect(commits.at(-1)!.sha).toBe(view.diff!.headSha);
    expect(commits[0]!.parentSha).toBe(view.diff!.baseSha);
    expect(devCommits(view.diff!).map((entry) => entry.sha)).toEqual(commits.map((entry) => entry.sha));
    const first = devComparison(view.diff!, view.diff!.baseSha, commits[0]!.sha);
    expect(first.status).toBe("READY");
    if (first.status !== "READY") return;
    // The first file's first hunk was rewritten by the last commit.
    expect(unmappedHunks(first.map, false).rewritten.has("f1.h1")).toBe(true);
    expect(first.commentRuns?.["f1.h1"]).toEqual([]);
    const whole = devComparison(view.diff!, commits[0]!.sha, view.diff!.headSha);
    expect(whole.status === "READY" && unmappedHunks(whole.map, true).rewritten.size).toBe(0);
  });
});

describe("§19.3.5 the view's hover index in a comparison", () => {
  it("names the comparison's files that share a side with the view, and none of the full diff's lists", () => {
    const view = devReviewView("sample-order");
    const full = view.diff!;
    const [a, b] = full.files;
    const comparison = {
      ...full,
      files: [
        { ...b!, fileId: "f1", newSameAsHead: true, oldSameAsBase: false },
        { ...a!, fileId: "f2", newSameAsHead: false, oldSameAsBase: false },
      ],
    };
    const summary = { status: "ready", source: {}, headSha: full.headSha, newDiagnostics: 1, newDiagnosticsOutsideDiff: 0, diagnostics: [{ fileId: a!.fileId }], outsideDiffDiagnostics: [], unindexedFiles: [{ fileId: a!.fileId, reason: "x" }], indexedFileIds: [a!.fileId, b!.fileId], updatedAt: "" } as never;
    const mapped = comparisonHoverSummary(summary, comparison, full)!;
    expect(mapped.indexedFileIds).toEqual(["f1"]);
    expect(mapped.unindexedFiles).toEqual([]);
    expect(mapped.diagnostics).toEqual([]);
    expect(comparisonHoverSummary(undefined, comparison, full)).toBeUndefined();
  });
});

describe("§19.6.1 the previous review's findings on the diff", () => {
  it("indexes them by the line they show at, and lists those on no shown line above the file", async () => {
    const { indexFindingTrack, unplacedTrackItems } = await import("../apps/web/src/views/review/FindingTrackViews.tsx");
    const view = devReviewView("sample-carried");
    const index = indexFindingTrack(view.diff!.findingTrack)!;
    const file = view.diff!.files[0]!;
    const path = file.newPath!;
    expect(index.byLine.get(`${path}\0${9}`)?.map((item) => item.fate)).toEqual(["maybe_resolved"]);
    expect(index.byPath.get(path)).toHaveLength(4);
    expect(unplacedTrackItems(index, file)).toEqual([]);
    const elsewhere = { ...file, hunks: file.hunks.map((hunk) => ({ ...hunk, lines: hunk.lines!.filter((line) => line.newLine !== 11) })) };
    expect(unplacedTrackItems(index, elsewhere).map((item) => item.fate)).toEqual(["persists"]);
    // A file no longer in the diff (reverted to the target branch): its items go to the page's own list (!253 review).
    const { trackItemsOutsideDiff } = await import("../apps/web/src/views/review/FindingTrackViews.tsx");
    expect(trackItemsOutsideDiff(index, view.diff!.files)).toEqual([]);
    expect(trackItemsOutsideDiff(index, view.diff!.files.slice(1)).map((item) => item.fate)).toEqual(["maybe_resolved", "persists", "not_reported", "moved"]);
    expect(indexFindingTrack(undefined)).toBeUndefined();
    expect(indexFindingTrack({ fromViewId: "v", fromHeadSha: "s", items: [] })).toBeUndefined();
  });
});

describe("§19.3.1 the version switch's caption follows the file list", () => {
  it("says the files are being computed while the comparison is pending, then counts them", async () => {
    const { createRequire } = await import("node:module");
    const require = createRequire(import.meta.url);
    const { createElement } = require("../apps/web/node_modules/react/index.js") as { createElement: (...args: unknown[]) => unknown };
    const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as { renderToStaticMarkup: (element: unknown) => string };
    const { MemoryRouter } = require("../apps/web/node_modules/react-router-dom/dist/main.js") as { MemoryRouter: unknown };
    const { VersionSwitch } = await import("../apps/web/src/views/review/ComparisonViews.tsx");
    const view = devReviewView("sample-order");
    const full = view.diff!;
    const comparison = commitComparison(full.commits![1]!)!;
    const render = (loading: boolean, fileCount: number) =>
      renderToStaticMarkup(createElement(MemoryRouter, null, createElement(VersionSwitch, { full, comparison, fileCount, loading })));
    expect(render(true, 0)).toContain("正在计算涉及的文件…");
    expect(render(false, 3)).toContain("3 个文件");
    expect(render(false, 3)).not.toContain("正在计算");
  });

  it("§19.3.1a one row: the presets, then「⋯」; a single commit adds the range line with ×", async () => {
    const { createRequire } = await import("node:module");
    const require = createRequire(import.meta.url);
    const { createElement } = require("../apps/web/node_modules/react/index.js") as { createElement: (...args: unknown[]) => unknown };
    const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as { renderToStaticMarkup: (element: unknown) => string };
    const { MemoryRouter } = require("../apps/web/node_modules/react-router-dom/dist/main.js") as { MemoryRouter: unknown };
    const { VersionSwitch } = await import("../apps/web/src/views/review/ComparisonViews.tsx");
    const full = devReviewView("sample-order").diff!;
    const render = (props: Record<string, unknown>) => renderToStaticMarkup(createElement(MemoryRouter, null, createElement(VersionSwitch, { full, fileCount: 3, ...props })));
    const all = render({ comparison: null });
    expect(all).toContain('aria-pressed="true"');
    expect(all).toContain('全部<span class="rv-vswitch-long">改动</span>');
    expect(all).toContain('class="rv-vswitch-more"');
    expect(all).not.toContain("rv-vswitch-range");
    // The pickers live in the popover, closed by default.
    expect(all).not.toContain("选择起始版本");
    const since = { fromSha: full.commits![1]!.sha, toSha: full.headSha, commit: null };
    const sinceOn = render({ comparison: since, since });
    expect(sinceOn).toContain("上次<span class=\"rv-vswitch-long\">以来</span>");
    expect(sinceOn).not.toContain("rv-vswitch-range");
    const single = render({ comparison: commitComparison(full.commits![1]!)! });
    expect(single).toContain("rv-vswitch-range");
    expect(single).toContain('aria-label="回到全部改动"');
  });

  it("§19.3.1a a 从 / 到 pick reopens the popover on the remount it causes, once and only soon after", async () => {
    const { markPopoverReopen, popoverReopenPending, clearPopoverReopen } = await import("../apps/web/src/views/review/ComparisonViews.tsx");
    expect(popoverReopenPending(1_000)).toBe(false);
    markPopoverReopen(1_000);
    // Read twice (StrictMode renders twice): still pending until the mounted switch clears it.
    expect(popoverReopenPending(1_500)).toBe(true);
    expect(popoverReopenPending(1_600)).toBe(true);
    clearPopoverReopen();
    expect(popoverReopenPending(1_700)).toBe(false);
    markPopoverReopen(1_000);
    expect(popoverReopenPending(9_000)).toBe(false);
    clearPopoverReopen();
  });
});
