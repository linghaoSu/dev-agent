import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type {
  DiffFile,
  DiffHunk,
  DiffSnapshot,
  ReviewViewDiscussion,
  ReviewViewDraft,
  ReviewViewResponse,
} from "../packages/shared/src/index.ts";

import {
  anchorLabel,
  anchorLineCount,
  anchorRows,
  commentControls,
  dragTo,
  commentErrorMessage,
  draftCounts,
  draftRepliesByDiscussion,
  draftSummary,
  draftsByRow,
  excerptOf,
  insertBlock,
  isReviewing,
  originalPositionText,
  outdatedPlacement,
  resolvedSummary,
  rewriteGitLabUrl,
  rowKey,
  createCommentBuffer,
  comparisonAnchors,
  selectionAnchor,
  selectionOfAnchor,
  suggestionBlock,
  threadsByRow,
  wrapSelection,
  type LineSelection,
} from "../apps/web/src/views/review/comments.ts";
import { EMPTY_LAZY, filesToFetch, fileWithLines, lazyReducer, lazyStatus, type LazyFiles } from "../apps/web/src/views/review/lazy.ts";
import { indexReview } from "../apps/web/src/views/review/model.ts";
import {
  applyViewed,
  diffViewedProgress,
  fileEntry,
  fileToggleIds,
  filesSearch,
  compareGitLabPaths,
  fileTree,
  generationDisplay,
  gitLabFileOrder,
  groupEntries,
  hasGroupLevel,
  hunkOwnerLabel,
  resolveRoute,
  triviaSummary,
  unitSearch,
  type FileTreeNode,
} from "../apps/web/src/views/review/navigation.ts";
import { escapeHtml, sanitizeTree, type HtmlNodeLike } from "../apps/web/src/views/review/sanitize.ts";
import {
  foldsByDefault,
  isFolded,
  isMovedLine,
  lineMoveMarker,
  mostlyTriviaDetail,
  moveBadges,
  formatKeepsOriginal,
  formatRows,
  indentChange,
  indentColumns,
  indentHint,
  inlineDiff,
  inlineHighlights,
  inlineTokens,
  INLINE_MAX_LENGTH,
  INLINE_MIN_SIMILARITY,
  leadingWhitespace,
  readRawDiff,
  refRowIndex,
  splitRows,
  stackedRows,
  triviaFoldLabel,
  triviaTag,
  wrapBadge,
  writeRawDiff,
  type DiffRow,
} from "../apps/web/src/views/review/trivia.ts";

/** §13: the multi-group design sample (two groups plus「生成文件」, trivia on several hunks). */
const multi = JSON.parse(
  readFileSync(new URL("../apps/web/src/views/review/fixtures/sample-review-view-multi-group.json", import.meta.url), "utf8"),
) as ReviewViewResponse & { capabilities: ReviewViewResponse["capabilities"] };
const single = JSON.parse(
  readFileSync(new URL("../apps/web/src/views/review/fixtures/sample-review-view.json", import.meta.url), "utf8"),
) as ReviewViewResponse;

const diff = multi.diff!;
const content = multi.content!;
const index = indexReview(diff, content);
const file = (fileId: string): DiffFile => diff.files.find((candidate) => candidate.fileId === fileId)!;
const hunk = (hunkId: string): DiffHunk => index.hunkById.get(hunkId)!.hunk;

describe("route ?view=files&file=", () => {
  it("reads the file view and its deep link, and defaults to units", () => {
    expect(resolveRoute(new URLSearchParams("view=files&file=f3&hunk=f3.h2"))).toEqual({ view: "files", fileId: "f3", hunkId: "f3.h2" });
    expect(resolveRoute(new URLSearchParams("view=files"))).toEqual({ view: "files", fileId: null, hunkId: null });
    expect(resolveRoute(new URLSearchParams("unit=g1.u1&depth=guided"))).toEqual({ view: "units", unitId: "g1.u1" });
    expect(filesSearch("f3", "f3.h2")).toBe("?view=files&file=f3&hunk=f3.h2");
    expect(filesSearch()).toBe("?view=files");
    expect(unitSearch("g1.u1", "explained", "f3.h1")).toBe("?unit=g1.u1&depth=explained&hunk=f3.h1");
  });
});

describe("sidebar groups (§13.2, §13.6-1)", () => {
  it("hides the group level for a single group and shows it for several", () => {
    expect(hasGroupLevel(single.content!)).toBe(false);
    expect(hasGroupLevel(content)).toBe(true);
  });

  it("counts pending decisions and viewed hunks per group; generated files never count", () => {
    const entries = groupEntries(content, index, new Set(["f3.h1", "f2.h1"]), new Set());
    expect(entries.map((entry) => [entry.group.groupId, entry.units.map((unit) => unit.unitId), entry.pending, entry.viewed, entry.handled])).toEqual([
      // §18.12.5「未决定 N」counts every unit a person reads, clean ones too.
      ["g1", ["g1.u1", "g1.u2"], 2, { seen: 2, total: 4 }, false],
      ["g2", ["g2.u1", "g2.u2"], 2, { seen: 0, total: 4 }, false],
      ["g3", ["g3.u1"], 0, { seen: 0, total: 0 }, true],
    ]);
    const decided = groupEntries(content, index, new Set(), new Set(["g1.u1"]));
    expect(decided[0]!.pending).toBe(1);
  });

  it("keeps a failed group's status and never drops a unit no group names", () => {
    const broken = structuredClone(content);
    broken.groups[1] = { ...broken.groups[1]!, status: "failed", unitIds: ["g2.u1"] };
    const entries = groupEntries(broken, indexReview(diff, broken), new Set(), new Set());
    expect(entries[1]!.group.status).toBe("failed");
    expect(entries.at(-1)).toMatchObject({ group: { groupId: "_rest", title: "其他单元" }, units: [expect.objectContaining({ unitId: "g2.u2" })] });
  });
});

describe("file view: shared 已看 and the file list (§13.4)", () => {
  it("aggregates 已看 x/y per file and over the whole MR", () => {
    const viewed = new Set(["f3.h1", "f5.h1", "f5.h2"]);
    expect(fileEntry(file("f3"), viewed)).toMatchObject({ path: "src/service/catalog/catalog-edit.ts", name: "catalog-edit.ts", viewed: { seen: 1, total: 2 }, done: false });
    expect(fileEntry(file("f5"), viewed)).toMatchObject({ viewed: { seen: 2, total: 2 }, done: true });
    expect(fileEntry(file("f1"), viewed)).toMatchObject({ viewed: { seen: 0, total: 0 }, done: false });
    expect(diffViewedProgress(diff, viewed)).toEqual({ seen: 3, total: 8 });
  });

  it("ticks the whole file in the file view but only the unit's hunks on a unit page, in one set", () => {
    const owner = index.unitByHunkId.get("f3.h1")!;
    const unitHunks = file("f3").hunks.filter((candidate) => owner.hunkIds.includes(candidate.hunkId));
    expect(fileToggleIds(file("f3"), "all")).toEqual(["f3.h1", "f3.h2"]);
    expect(fileToggleIds(file("f3"), unitHunks)).toEqual(["f3.h1"]);
    expect(fileToggleIds(file("f1"), "all")).toEqual([]);

    // Ticked on the unit page: the file view shows 1/2. Ticked in the file view: the unit page sees its hunk too.
    const fromUnit = new Set(applyViewed([], fileToggleIds(file("f3"), unitHunks), true));
    expect(fileEntry(file("f3"), fromUnit).viewed).toEqual({ seen: 1, total: 2 });
    const fromFiles = new Set(applyViewed(["f5.h1"], fileToggleIds(file("f3"), "all"), true));
    expect(fileEntry(file("f3"), fromFiles).done).toBe(true);
    expect([...fromFiles].sort()).toEqual(["f3.h1", "f3.h2", "f5.h1"]);
    expect(applyViewed(fromFiles, ["f3.h2"], false).sort()).toEqual(["f3.h1", "f5.h1"]);
  });

  it("builds a GitLab-style folder tree with trivia counts", () => {
    const tree = fileTree(diff, new Set());
    // §13.4.1: folders before the files next to them; `src/server` has only `links`, so they share a row.
    expect(tree.map(shape)).toEqual([
      ["src", ["service/catalog", "catalog-base.ts", "catalog-edit.ts", "catalog-read.ts"], ["ui/catalog", "CatalogPage.tsx", "catalog-api.ts", "catalog-state.ts"]],
      "catalog.generated.yaml",
    ]);
    const src = tree[0]!;
    if (src.kind !== "dir") throw new Error("src is a folder");
    expect(src.fileCount).toBe(6);
    const links = src.children[0]!;
    if (links.kind !== "dir") throw new Error("links is a folder");
    expect(links.path).toBe("src/service/catalog");
    const files = links.children.flatMap((node) => (node.kind === "file" ? [node.entry] : []));
    const share = src.children[1]!;
    const shareFiles = share.kind === "dir" ? share.children.flatMap((node) => (node.kind === "file" ? [node.entry] : [])) : [];
    // §13.3「判定原则」: SharePage.tsx is JSX, so its rewrapped hunk gets no format mark.
    expect(triviaSummary(files[0]!.trivia)).toBe("1 处仅缩进");
    expect(triviaSummary(shareFiles[0]!.trivia)).toBe("");
    expect(triviaSummary({ whitespace: 3, format: 1, moved: 2, wrap: 1 })).toBe("3 处仅缩进 · 1 处格式调整 · 2 处移动 · 1 处外层包裹");
    expect(triviaSummary({ whitespace: 0, format: 0, moved: 0, wrap: 0 })).toBe("");
  });

  it("lists the full diff in the same order as the tree", () => {
    const leaves = (nodes: FileTreeNode[]): string[] => nodes.flatMap((node) => (node.kind === "file" ? [node.entry.file.fileId] : leaves(node.children)));
    expect(gitLabFileOrder(diff.files).map((file) => file.fileId)).toEqual(leaves(fileTree(diff, new Set())));
  });

  it("labels a hunk with the unit that owns it", () => {
    expect(hunkOwnerLabel(index.unitByHunkId.get("f3.h1")!)).toBe(`单元 g1.u1 · ${index.unitByHunkId.get("f3.h1")!.title}`);
  });
});

describe("trivia (§13.3)", () => {
  /** The sample's rewrapped hunk, as it would be marked outside a JSX file. */
  const formatted: DiffHunk = { ...hunk("f5.h2"), trivia: "format" };

  it("folds whitespace and format hunks by default, until expanded", () => {
    expect(foldsByDefault(hunk("f2.h1"))).toBe(true);
    expect(foldsByDefault(formatted)).toBe(true);
    expect(foldsByDefault(hunk("f5.h2"))).toBe(false);
    expect(foldsByDefault(hunk("f3.h2"))).toBe(false);
    expect(foldsByDefault(hunk("f3.h1"))).toBe(false);
    expect(isFolded(hunk("f2.h1"), new Set())).toBe(true);
    expect(isFolded(hunk("f2.h1"), new Set(["f2.h1"]))).toBe(false);
    const added = hunk("f2.h1").lines!.filter((line) => line.kind === "add").length;
    expect(triviaFoldLabel(hunk("f2.h1"))).toBe(`仅缩进 · ${added} 行`);
    expect(triviaFoldLabel({ ...hunk("f2.h1"), lines: undefined })).toBe(`仅缩进 · ${hunk("f2.h1").newLines} 行`);
    expect(triviaFoldLabel(formatted)).toBe("仅格式调整 · 换行重排");
    expect(triviaFoldLabel(hunk("f3.h1"))).toBeNull();
    expect([triviaTag(hunk("f2.h1")), triviaTag(formatted), triviaTag(hunk("f3.h2")), triviaTag(hunk("f3.h1"))]).toEqual(["仅缩进", "仅格式调整", "移动", null]);
  });

  it("badges a whole move with its target and marks only partial moves per line", () => {
    expect(moveBadges(hunk("f3.h2"), index.hunkById)).toEqual([
      { direction: "to", target: { fileId: "f4", hunkId: "f4.h1", side: "new", line: 3, label: "src/service/catalog/catalog-read.ts:3" }, text: "移动到 src/service/catalog/catalog-read.ts:3" },
    ]);
    const whole = hunk("f3.h2");
    expect(whole.lines!.filter((line) => line.kind !== "context").every((line) => isMovedLine(whole, line))).toBe(true);
    expect(whole.lines!.every((line) => lineMoveMarker(whole, line) === null)).toBe(true);
    const partial = hunk("f4.h1");
    const moved = partial.lines!.filter((line) => line.moved);
    expect(moved.length).toBeGreaterThan(0);
    expect(moved.every((line) => isMovedLine(partial, line) && lineMoveMarker(partial, line) === line.moved)).toBe(true);
    expect(partial.lines!.filter((line) => !line.moved && line.kind !== "context").some((line) => isMovedLine(partial, line))).toBe(false);
    expect(refRowIndex(partial, "new", 3)).toBe(partial.lines!.findIndex((line) => line.newLine === 3));
    expect(refRowIndex(partial, "new", 9999)).toBe(-1);
  });
});

describe("smart diff (§13.9 point 7)", () => {
  /**
   * A `<div>` wrapped around two lines, as the server marks it: dels 21–22
   * pair with adds 22–23; 21 and 24 are the wrapper.
   */
  const wrapped: DiffHunk = {
    hunkId: "f8.h1",
    oldStart: 20,
    oldLines: 4,
    newStart: 20,
    newLines: 6,
    header: "",
    trivia: "wrap",
    wrap: { reindentedLines: 2, changedLines: 2 },
    lines: [
      { kind: "context", oldLine: 20, newLine: 20, text: "  return (" },
      { kind: "del", oldLine: 21, text: "    <h1>{title}</h1>", reindent: true, reindentPair: 22 },
      { kind: "del", oldLine: 22, text: "    <p>{body}</p>", reindent: true, reindentPair: 23 },
      { kind: "add", newLine: 21, text: '    <div className="card">' },
      { kind: "add", newLine: 22, text: "      <h1>{title}</h1>", reindent: true, reindentPair: 21 },
      { kind: "add", newLine: 23, text: "      <p>{body}</p>", reindent: true, reindentPair: 22 },
      { kind: "add", newLine: 24, text: "    </div>" },
      { kind: "context", oldLine: 23, newLine: 25, text: "  );" },
    ],
  };
  const lines = wrapped.lines!;
  const shape = (row: DiffRow | undefined) => (row ? `${row.kind}:${row.oldLine ?? ""}/${row.newLine ?? ""}` : "-");

  it("badges a wrap hunk and tags it", () => {
    expect(wrapBadge(wrapped)).toBe("外层包裹 · 内部 2 行仅缩进");
    expect(wrapBadge(hunk("f3.h1"))).toBeNull();
    expect(triviaTag(wrapped)).toBe("外层包裹");
    expect(foldsByDefault(wrapped)).toBe(false);
  });

  it("merges each reindented pair into one row with both numbers, the wrapper stays a change", () => {
    const rows = stackedRows(lines, false);
    expect(rows.map(shape)).toEqual(["context:20/20", "add:/21", "reindent:21/22", "reindent:22/23", "add:/24", "context:23/25"]);
    // The row is the added line (comments land on the new side); the deleted line rides along for its threads.
    expect(rows[2]!.line).toBe(lines[4]);
    expect(rows[2]!.partner).toBe(lines[1]);
  });

  it("shows every line as it is in the raw diff", () => {
    const rows = stackedRows(lines, true);
    expect(rows.map(shape)).toEqual(["context:20/20", "del:21/", "del:22/", "add:/21", "add:/22", "add:/23", "add:/24", "context:23/25"]);
    expect(rows.every((row, position) => row.line === lines[position])).toBe(true);
  });

  it("puts a merged pair on one split row: old text left, new text right", () => {
    expect(splitRows(lines, false).map(([left, right]) => `${shape(left)} | ${shape(right)}`)).toEqual([
      "context:20/20 | context:20/20",
      "- | add:/21",
      "reindent:21/ | reindent:21/22",
      "reindent:22/ | reindent:22/23",
      "- | add:/24",
      "context:23/25 | context:23/25",
    ]);
    const [left, right] = splitRows(lines, false)[2]!;
    expect(left!.line).toBe(lines[1]);
    expect(right!.line).toBe(lines[4]);
  });

  it("aligns pairs on one split row in the raw diff too", () => {
    expect(splitRows(lines, true).map(([left, right]) => `${shape(left)} | ${shape(right)}`)).toEqual([
      "context:20/20 | context:20/20",
      "- | add:/21",
      "del:21/ | add:/22",
      "del:22/ | add:/23",
      "- | add:/24",
      "context:23/25 | context:23/25",
    ]);
  });

  it("keeps the v3 side-by-side pairing for lines without a partner", () => {
    const plain = hunk("f3.h1").lines!;
    expect(splitRows(plain, false).map(([left, right]) => [left?.line, right?.line])).toEqual(
      splitRows(plain, true).map(([left, right]) => [left?.line, right?.line]),
    );
  });

  it("shows a format hunk's new code once", () => {
    const rewrap = hunk("f5.h2").lines!;
    const rows = formatRows(rewrap);
    expect(rows.every((row) => row.line.kind !== "del")).toBe(true);
    expect(rows.filter((row) => row.kind === "format").map((row) => row.line)).toEqual(rewrap.filter((line) => line.kind === "add"));
    expect(rows.filter((row) => row.kind === "format").every((row) => row.oldLine === undefined && row.newLine !== undefined)).toBe(true);
  });

  it("keeps a format hunk's original lines shown while a thread or draft sits on a deleted line (review of !169)", () => {
    const rewrap: DiffHunk = { ...hunk("f5.h2"), trivia: "format" };
    const deleted = rewrap.lines!.find((line) => line.kind === "del")!;
    const added = rewrap.lines!.find((line) => line.kind === "add")!;
    const thread = (side: "old" | "new", line: number) =>
      ({ discussionId: `d-${side}${line}`, resolvable: true, resolved: false, outdated: false, anchor: { hunkId: rewrap.hunkId, side, line }, notes: [] }) as unknown as ReviewViewDiscussion;
    const keys = (discussions: ReviewViewDiscussion[]) => new Set(threadsByRow(rewrap, discussions).keys());
    expect(formatKeepsOriginal(rewrap, keys([thread("old", deleted.oldLine!)]))).toBe(true);
    expect(formatKeepsOriginal(rewrap, keys([thread("new", added.newLine!)]))).toBe(false);
    expect(formatKeepsOriginal(rewrap, keys([]))).toBe(false);
  });

  it("counts indentation in columns, a Tab as 4", () => {
    expect(leadingWhitespace("\t  x")).toBe("\t  ");
    expect(indentColumns("\t  ")).toBe(6);
    expect(indentHint("  a", "    a")).toBe("缩进 2→4");
    expect(indentHint("      a", "  a")).toBe("缩进 6→2");
    expect(indentHint("\ta", "    a")).toBe("缩进 Tab→4 空格");
    expect(indentHint("  a", "\t\ta")).toBe("缩进 2 空格→2 Tab");
    expect(indentHint("  a=1", "  a = 1")).toBe("仅空白调整");
  });

  it("marks the columns that came or went", () => {
    expect(indentChange("    a", "  a", "new")).toEqual({ start: 2, width: 2, removed: false });
    expect(indentChange("  a", "    a", "old")).toBeNull();
    expect(indentChange("  a", "      a", "new")).toEqual({ start: 2, width: 4, removed: true });
    expect(indentChange("      a", "  a", "old")).toEqual({ start: 2, width: 4, removed: true });
    expect(indentChange("  a", "  a ", "new")).toBeNull();
  });

  it("splits words, numbers and single punctuation for the inline diff", () => {
    expect(inlineTokens("if (!link) return 42;")).toEqual(["if", " ", "(", "!", "link", ")", " ", "return", " ", "42", ";"]);
  });

  it("highlights only the words that changed when the lines are alike", () => {
    const diff = inlineDiff("  if (!item) return <Spinner />;", '  if (item.status === "loading") return <Spinner />;')!;
    expect(diff.old.filter((part) => part.changed).map((part) => part.text)).toEqual(["!"]);
    expect(diff.new.filter((part) => part.changed).map((part) => part.text.trim())).toEqual(['.status === "loading"']);
    expect(diff.old.map((part) => part.text).join("")).toBe("  if (!item) return <Spinner />;");
    expect(diff.similarity).toBeGreaterThanOrEqual(INLINE_MIN_SIMILARITY);
  });

  it("gives whole lines when similarity is under the threshold or a line is too long", () => {
    expect(inlineDiff("await repo.update(id, { revokedAt: now() });", "await policy.assertCanManage(actor, link);")).toBeNull();
    expect(inlineDiff("a".repeat(INLINE_MAX_LENGTH + 1), "a")).toBeNull();
    // Exactly at the threshold still highlights: 2 × 1 ÷ (1 + 3) = 0.5.
    expect(inlineDiff("a", "a+b")?.similarity).toBe(0.5);
  });

  it("pairs real changes in order for inline highlighting, never reindented, moved or trivia hunks", () => {
    const share = hunk("f5.h1");
    const marks = inlineHighlights(share, false);
    expect([...marks.keys()].map((line) => line.kind)).toEqual(["del", "add"]);
    expect(inlineHighlights(share, true).size).toBe(0);
    expect(inlineHighlights(wrapped, false).size).toBe(0);
    expect(inlineHighlights(hunk("f2.h1"), false).size).toBe(0);
    expect(inlineHighlights(hunk("f3.h2"), false).size).toBe(0);
  });

  it("does not colour reindented lines as moved", () => {
    const moved: DiffHunk = { ...wrapped, trivia: "moved" };
    expect(isMovedLine(moved, lines[1]!)).toBe(false);
    expect(isMovedLine(moved, lines[3]!)).toBe(true);
  });

  it("remembers「显示原始 diff」, off by default, and ignores the old key", () => {
    const store = new Map<string, string>([["ci-agent.review-view.hide-reindent", "1"]]);
    const storage = { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => void store.set(key, value) };
    expect(readRawDiff(storage)).toBe(false);
    writeRawDiff(storage, true);
    expect(readRawDiff(storage)).toBe(true);
    writeRawDiff(storage, false);
    expect(readRawDiff(storage)).toBe(false);
    expect(readRawDiff({ getItem: () => { throw new Error("blocked"); } })).toBe(false);
  });

  it("words the MR-wide banner from the summary", () => {
    const summary = { mostlyTrivia: true, whitespace: 3, format: 1, moved: 2, wrap: 1, explainedLines: 90, changedLines: 6, unknownFiles: 0, maxChangedLines: 20 };
    expect(mostlyTriviaDetail(summary)).toBe("仅缩进 3 处 · 仅格式调整 1 处 · 移动 2 处 · 外层包裹 1 处 · 其余真实改动 6 行");
    expect(mostlyTriviaDetail({ ...summary, format: 0, moved: 0, wrap: 0, changedLines: 0 })).toBe("仅缩进 3 处 · 没有其他改动");
  });
});

/** f9.h1: context 10, del 11, add 11, add 12, context 13 (old 12). */
const sampleHunk: DiffHunk = {
  hunkId: "f9.h1", oldStart: 10, oldLines: 3, newStart: 10, newLines: 4, header: "",
  lines: [
    { kind: "context", oldLine: 10, newLine: 10, text: "a" },
    { kind: "del", oldLine: 11, text: "b" },
    { kind: "add", newLine: 11, text: "B" },
    { kind: "add", newLine: 12, text: "C" },
    { kind: "context", oldLine: 12, newLine: 13, text: "d" },
  ],
};

describe("anchor ⇄ selection (§13.5)", () => {
  it("names context and added lines from the new side and deleted lines from the old", () => {
    expect(selectionAnchor(sampleHunk, { hunkId: "f9.h1", start: 0, end: 0 })).toEqual({ hunkId: "f9.h1", side: "new", line: 10 });
    expect(selectionAnchor(sampleHunk, { hunkId: "f9.h1", start: 1, end: 1 })).toEqual({ hunkId: "f9.h1", side: "old", line: 11 });
    expect(selectionAnchor(sampleHunk, { hunkId: "f9.h1", start: 3, end: 0 })).toEqual({ hunkId: "f9.h1", side: "new", line: 10, endLine: 12 });
    expect(selectionAnchor(sampleHunk, { hunkId: "f9.h1", start: 1, end: 2 })).toEqual({ hunkId: "f9.h1", side: "old", line: 11, endLine: 11, endSide: "new" });
    expect(selectionAnchor({ ...sampleHunk, lines: undefined }, { hunkId: "f9.h1", start: 0, end: 0 })).toBeNull();
  });

  it("maps anchors back to rows, both the server's and the selection's", () => {
    for (const [start, end] of [[0, 0], [1, 1], [0, 3], [1, 2], [2, 4]] as const) {
      const anchor = selectionAnchor(sampleHunk, { hunkId: "f9.h1", start, end })!;
      expect(selectionOfAnchor(sampleHunk, anchor)).toEqual({ hunkId: "f9.h1", start, end });
    }
    expect(anchorRows(sampleHunk, { hunkId: "f9.h1", side: "new", line: 99 })).toBeNull();
    expect(anchorRows(sampleHunk, { hunkId: "f9.h1", side: "new", line: 12, endLine: 10 })).toBeNull();
    expect(anchorLabel("src/a.ts", { hunkId: "f9.h1", side: "new", line: 21, endLine: 23 })).toBe("src/a.ts:21–23");
    expect(anchorLabel("src/a.ts", { hunkId: "f9.h1", side: "old", line: 11, endLine: 11, endSide: "new" })).toBe("src/a.ts:−11–11");
  });

  it("prefills a suggestion with the new-side text of the selection", () => {
    expect(suggestionBlock(sampleHunk, { hunkId: "f9.h1", side: "new", line: 10, endLine: 12 })).toBe("```suggestion:-2+0\na\nB\nC\n```");
    expect(suggestionBlock(sampleHunk, { hunkId: "f9.h1", side: "new", line: 13 })).toBe("```suggestion:-0+0\nd\n```");
    // Deleted lines are skipped; a range ending on one cannot be suggested.
    expect(suggestionBlock(sampleHunk, { hunkId: "f9.h1", side: "new", line: 10, endLine: 11 })).toBe("```suggestion:-1+0\na\nB\n```");
    expect(suggestionBlock(sampleHunk, { hunkId: "f9.h1", side: "old", line: 11 })).toBeNull();
    expect(suggestionBlock({ ...sampleHunk, lines: undefined }, { hunkId: "f9.h1", side: "new", line: 10 })).toBeNull();
  });

  it("inserts blocks on their own lines and wraps selections", () => {
    const inserted = "看这里\n```suggestion:-0+0\nx\n```\n";
    expect(insertBlock("看这里", "```suggestion:-0+0\nx\n```", 3)).toEqual({ text: inserted, cursor: inserted.length });
    expect(insertBlock("", "![a](/uploads/x/a.png)", 0).text).toBe("![a](/uploads/x/a.png)\n");
    expect(insertBlock("a\nb", "X", 2).text).toBe("a\nX\n\nb");
    expect(wrapSelection("abc", 1, 2, "**", "**", "粗体")).toEqual({ text: "a**b**c", cursor: 6 });
    expect(wrapSelection("abc", 3, 3, "`", "`", "code")).toEqual({ text: "abc`code`", cursor: 4, selectEnd: 8 });
  });
});

/** f9.h2: old 10, 11 deleted; new 10, 11 added — side by side, two rows of (del | add). */
const replacedHunk: DiffHunk = {
  hunkId: "f9.h2", oldStart: 10, oldLines: 2, newStart: 10, newLines: 2, header: "",
  lines: [
    { kind: "del", oldLine: 10, text: "a" },
    { kind: "del", oldLine: 11, text: "b" },
    { kind: "add", newLine: 10, text: "A" },
    { kind: "add", newLine: 11, text: "B" },
  ],
};

describe("drag selection follows the column under the pointer (§13.5)", () => {
  it("split view: dragging down the left column selects old lines 10–11 only", () => {
    let selection: LineSelection = { hunkId: "f9.h2", start: 0, end: 0, side: "old" };
    // Second row: the pointer crosses the right (new) cell, then lands on the left (old) one.
    selection = dragTo(replacedHunk, selection, "f9.h2", 3, "new");
    expect(selection.end).toBe(0);
    selection = dragTo(replacedHunk, selection, "f9.h2", 1, "old");
    expect(selectionAnchor(replacedHunk, selection)).toEqual({ hunkId: "f9.h2", side: "old", line: 10, endLine: 11 });
    expect(anchorLineCount(replacedHunk, selectionAnchor(replacedHunk, selection)!)).toBe(2);
  });

  it("split view: dragging down the right column selects new lines 10–11 only", () => {
    let selection: LineSelection = { hunkId: "f9.h2", start: 2, end: 2, side: "new" };
    selection = dragTo(replacedHunk, selection, "f9.h2", 1, "old");
    expect(selection.end).toBe(2);
    selection = dragTo(replacedHunk, selection, "f9.h2", 3, "new");
    expect(selectionAnchor(replacedHunk, selection)).toEqual({ hunkId: "f9.h2", side: "new", line: 10, endLine: 11 });
  });

  it("split view: an end only lands on lines its side shows", () => {
    const fromOld = { hunkId: "f9.h1", start: 1, end: 1, side: "old" as const };
    // An added line has no old side; a context line has both.
    expect(dragTo(sampleHunk, fromOld, "f9.h1", 2, "old")).toBe(fromOld);
    expect(dragTo(sampleHunk, fromOld, "f9.h1", 4, "old").end).toBe(4);
    const fromNew = { hunkId: "f9.h1", start: 2, end: 2, side: "new" as const };
    expect(dragTo(sampleHunk, fromNew, "f9.h1", 1, "new")).toBe(fromNew);
    expect(dragTo(sampleHunk, fromNew, "f9.h1", 0, "new").end).toBe(0);
    // Another hunk never extends the drag.
    expect(dragTo(sampleHunk, fromNew, "f9.h2", 3, "new")).toBe(fromNew);
  });

  it("stacked view: the row under the pointer is the end, whatever its kind", () => {
    const selection = dragTo(replacedHunk, { hunkId: "f9.h2", start: 0, end: 0 }, "f9.h2", 3);
    expect(selection).toEqual({ hunkId: "f9.h2", start: 0, end: 3 });
    expect(selectionAnchor(replacedHunk, selection)).toEqual({ hunkId: "f9.h2", side: "old", line: 10, endLine: 11, endSide: "new" });
  });
});

const note = (author: string, extra: Partial<ReviewViewDiscussion["notes"][number]> = {}): ReviewViewDiscussion["notes"][number] => ({
  noteId: "1", author: { username: author, name: author, bot: false }, bodyHtml: "", body: "", createdAt: "", updatedAt: "", webUrl: "",
  canEdit: false, resolvable: true, resolved: false, awards: [], ...extra,
});
const discussion = (id: string, extra: Partial<ReviewViewDiscussion>): ReviewViewDiscussion => ({
  discussionId: id, resolvable: true, resolved: false, outdated: false, path: { oldPath: "a", newPath: "a" }, notes: [note("alice")], ...extra,
});

describe("threads and drafts in the diff", () => {
  it("puts a thread after the last line of its anchor and keeps outdated ones per file", () => {
    const discussions = [
      discussion("d1", { anchor: { hunkId: "f9.h1", side: "new", line: 10, endLine: 12 }, file: { fileId: "f9" } }),
      discussion("d2", { anchor: { hunkId: "f9.h1", side: "old", line: 11 }, file: { fileId: "f9" } }),
      discussion("d3", { anchor: { hunkId: "f8.h1", side: "new", line: 1 } }),
      discussion("d4", { outdated: true, file: { fileId: "f9" }, originalPosition: { newLine: 3, headSha: "abcdef1234" } }),
      discussion("d5", { outdated: true }),
    ];
    const rows = threadsByRow(sampleHunk, discussions);
    expect([...rows].map(([key, list]) => [key, list.map((entry) => entry.discussionId)])).toEqual([["n12", ["d1"]], ["o11", ["d2"]]]);
    const outdated = outdatedPlacement(discussions);
    expect([...outdated.byFile].map(([fileId, list]) => [fileId, list.map((entry) => entry.discussionId)])).toEqual([["f9", ["d4"]]]);
    expect(outdated.elsewhere.map((entry) => entry.discussionId)).toEqual(["d5"]);
    expect(rowKey(sampleHunk.lines![4]!)).toBe("n13");
  });

  it("words the original position of an outdated discussion (§13.8-6)", () => {
    expect(originalPositionText({ newLine: 21, headSha: "3f9c2e1aa" })).toBe("原位于 3f9c2e1 第 21 行");
    expect(originalPositionText({ oldLine: 8, headSha: "3f9c2e1aa" })).toBe("原位于 3f9c2e1 旧代码第 8 行");
    expect(originalPositionText({ oldLine: 8, baseSha: "e0f8d34aa", headSha: "3f9c2e1aa" })).toBe("原位于 e0f8d34 旧代码第 8 行");
    expect(originalPositionText({ headSha: "3f9c2e1aa" })).toBe("原位于 3f9c2e1");
    expect(originalPositionText(undefined)).toBe("位置已过期");
    expect(resolvedSummary(discussion("d", { resolved: true, notes: [note("wangbo"), note("dev")] }))).toBe("已解决 · @wangbo 等 2 条");
  });

  const drafts: ReviewViewDraft[] = [
    { draftId: "1", body: "请补充回归用例。\n\n```suggestion:-0+0\nx\n```", anchor: { hunkId: "f9.h1", side: "new", line: 12 }, file: { fileId: "f9" }, outdated: false, resolveDiscussion: false },
    { draftId: "2", body: "**同意**", discussionId: "d1", outdated: false, resolveDiscussion: false },
    { draftId: "3", body: "旧位置", path: { oldPath: "src/old.ts", newPath: "src/old.ts" }, outdated: true, resolveDiscussion: false },
    { draftId: "4", body: "\n", outdated: false, resolveDiscussion: false },
  ];

  it("counts drafts and places them inline or in their thread", () => {
    expect(draftCounts(drafts)).toEqual({ total: 4, comments: 3, replies: 1, outdated: 1 });
    expect([...draftsByRow(sampleHunk, drafts)].map(([key, list]) => [key, list.map((draft) => draft.draftId)])).toEqual([["n12", ["1"]]]);
    expect([...draftRepliesByDiscussion(drafts)].map(([key, list]) => [key, list.map((draft) => draft.draftId)])).toEqual([["d1", ["2"]]]);
    expect(isReviewing(false, [])).toBe(false);
    expect(isReviewing(true, [])).toBe(true);
    expect(isReviewing(false, drafts)).toBe(true);
  });

  it("lists drafts for the publish dialog with a location and an excerpt", () => {
    const hunkById = new Map([["f9.h1", { file: { ...file("f3"), fileId: "f9", newPath: "src/a.ts" }, hunk: sampleHunk }]]);
    expect(draftSummary(drafts, hunkById, [discussion("d1", { notes: [note("ci-agent")] })])).toEqual([
      { draftId: "1", location: "src/a.ts:12", excerpt: "请补充回归用例。" },
      { draftId: "2", location: "回复 @ci-agent", excerpt: "同意" },
      { draftId: "3", location: "src/old.ts · 已过期", excerpt: "旧位置" },
      { draftId: "4", location: "MR 评论", excerpt: "" },
    ]);
    expect(excerptOf("x".repeat(100), 10)).toBe("xxxxxxxxx…");
  });
});

describe("capability-driven comment controls (§13.5, §13.8-5)", () => {
  const response = (overrides: Partial<ReviewViewResponse>, capabilities: Partial<ReviewViewResponse["capabilities"]> = {}) => ({
    ...multi,
    currentUser: { username: "dev", name: "Dev" },
    ...overrides,
    capabilities: { ...multi.capabilities, comment: true, reply: true, ...capabilities },
  }) as ReviewViewResponse;

  it("enables everything on a READY view the user may write to; publishing needs drafts", () => {
    const controls = commentControls(response({}), 0);
    expect(controls.comment).toEqual({ enabled: true });
    expect(controls.reply).toEqual({ enabled: true });
    expect(controls.startReview).toEqual({ enabled: true });
    expect(controls.publish).toEqual({ enabled: false, reason: "没有待提交的草稿" });
    expect(commentControls(response({}), 2).publish).toEqual({ enabled: true });
  });

  it("keeps replies and publishing but blocks new comments on a SUPERSEDED view", () => {
    const superseded = response({ view: { ...multi.view, status: "SUPERSEDED" } }, { comment: false, reply: true });
    const controls = commentControls(superseded, 1);
    expect(controls.comment.enabled).toBe(false);
    expect(controls.comment.reason).toContain("新建评论请到新视图");
    expect(controls.startReview.enabled).toBe(false);
    expect(controls.reply).toEqual({ enabled: true });
    expect(controls.publish).toEqual({ enabled: true });
  });

  it("disables everything read-only, and explains login and scope", () => {
    const closed = commentControls(response({ readOnly: true, view: { ...multi.view, status: "CLOSED" } }, { comment: false, reply: false }), 3);
    expect(Object.values(closed).every((control) => !control.enabled && control.reason === "MR 已结束，此视图只读")).toBe(true);
    const anonymous = commentControls(response({ currentUser: null }, { comment: false, reply: false }), 0);
    expect(anonymous.comment.reason).toBe("使用 GitLab 登录后才能评论");
    const readScope = commentControls(response({}, { comment: false, reply: false }), 0);
    expect(readScope.reply.reason).toBe("需要 GitLab 写权限（api scope）");
    // The capabilities decide, not the status: a READY view whose capabilities say no stays disabled.
    expect(commentControls(response({}, { comment: false }), 0).comment.enabled).toBe(false);
  });

  it("shows GitLab's own refusal as GitLab worded it", () => {
    expect(commentErrorMessage(413, { error: "gitlab_request_failed", gitlabStatus: 413, message: "File is too big (12MiB). Max filesize: 10MiB" }))
      .toBe("GitLab：File is too big (12MiB). Max filesize: 10MiB");
    expect(commentErrorMessage(409, { error: "review_view_stale", headSha: "x" })).toBe("视图对应的提交已过期，请到最新的视图上评论");
    expect(commentErrorMessage(413, undefined)).toBe("文件超过了服务器允许的上传大小");
    expect(commentErrorMessage(400, { error: "range_crosses_hunk", message: "多行评论的范围不能跨 hunk" })).toBe("多行评论的范围不能跨 hunk");
  });
});

describe("GitLab URLs and the HTML sanitizer (§13.5 rendering safety)", () => {
  const ctx = { viewId: "v1", gitlabOrigin: "https://gitlab.example.com" };

  it("routes project uploads through the view and keeps other GitLab links absolute", () => {
    expect(rewriteGitLabUrl("/uploads/0123456789abcdef0123456789abcdef/shot.png", "src", ctx)).toBe("/api/review-views/v1/attachments/0123456789abcdef0123456789abcdef/shot.png");
    expect(rewriteGitLabUrl("https://gitlab.example.com/-/project/7/uploads/0123456789abcdef/%E6%88%AA%E5%9B%BE.png", "src", ctx))
      .toBe("/api/review-views/v1/attachments/0123456789abcdef/%E6%88%AA%E5%9B%BE.png");
    expect(rewriteGitLabUrl("/group/app/uploads/0123456789abcdef/a.pdf", "href", ctx)).toBe("/api/review-views/v1/attachments/0123456789abcdef/a.pdf");
    expect(rewriteGitLabUrl("/group/app/-/issues/3", "href", ctx)).toBe("https://gitlab.example.com/group/app/-/issues/3");
    expect(rewriteGitLabUrl("https://docs.example.org/x?y=1", "href", ctx)).toBe("https://docs.example.org/x?y=1");
    expect(rewriteGitLabUrl("#note_12", "href", ctx)).toBe("#note_12");
    expect(rewriteGitLabUrl("mailto:a@b.c", "href", ctx)).toBe("mailto:a@b.c");
  });

  it("drops script, data and odd schemes, however they are disguised", () => {
    for (const bad of ["javascript:alert(1)", " JaVaScRiPt:alert(1)", "java\nscript:alert(1)", "\u0001javascript:x", "vbscript:x", "data:text/html,<b>"]) {
      expect(rewriteGitLabUrl(bad, "href", ctx)).toBeNull();
    }
    expect(rewriteGitLabUrl("data:image/gif;base64,R0lGOD", "src", ctx)).toBeNull();
    expect(rewriteGitLabUrl("mailto:a@b.c", "src", ctx)).toBeNull();
    expect(rewriteGitLabUrl("/relative", "href", { viewId: "v1", gitlabOrigin: null })).toBeNull();
  });

  const text = (value: string): HtmlNodeLike => ({ nodeType: 3, nodeName: "#text", nodeValue: value, childNodes: [] });
  const el = (tag: string, attributes: Record<string, string> = {}, ...children: HtmlNodeLike[]): HtmlNodeLike => ({
    nodeType: 1,
    nodeName: tag.toUpperCase(),
    attributes: Object.entries(attributes).map(([name, value]) => ({ name, value })),
    childNodes: children,
  });
  const body = (...children: HtmlNodeLike[]) => el("body", {}, ...children);

  it("keeps allowed formatting and rebuilds links and images", () => {
    const html = sanitizeTree(
      body(
        el("p", { "data-sourcepos": "1:1", style: "color:red", onclick: "x()" }, text("看 "), el("strong", {}, text("这里")), text(" & <标签>")),
        el("a", { href: "/group/app/-/issues/3", class: "gfm gfm-issue" }, text("#3")),
        el("a", { class: "no-attachment-icon", href: "/-/project/7/uploads/0123456789abcdef/a.png" },
          el("img", { src: "data:image/gif;base64,R0lG", "data-src": "/-/project/7/uploads/0123456789abcdef/a.png", alt: "截图", class: "lazy" })),
        el("pre", { class: "code highlight js-syntax-highlight language-ts rv-dock" }, el("code", {}, el("span", { class: "line" }, text("const a = 1;")))),
        el("ul", { class: "task-list" }, el("li", {}, el("input", { type: "checkbox", checked: "", class: "task-list-item-checkbox" }), text(" 完成"))),
        el("gl-emoji", { "data-name": "thumbsup" }, text("👍")),
      ),
      ctx,
    );
    expect(html).toBe(
      '<p>看 <strong>这里</strong> &amp; &lt;标签&gt;</p>' +
        '<a href="https://gitlab.example.com/group/app/-/issues/3" target="_blank" rel="noopener noreferrer nofollow">#3</a>' +
        '<a href="/api/review-views/v1/attachments/0123456789abcdef/a.png" target="_blank" rel="noopener noreferrer nofollow">' +
        '<img src="/api/review-views/v1/attachments/0123456789abcdef/a.png" alt="截图" loading="lazy" referrerpolicy="no-referrer"></a>' +
        '<pre class="code highlight language-ts"><code><span class="line">const a = 1;</span></code></pre>' +
        '<ul><li><input type="checkbox" checked disabled> 完成</li></ul>' +
        "👍",
    );
  });

  it("removes script-bearing content entirely and neutralises dangerous attributes", () => {
    const html = sanitizeTree(
      body(
        el("script", {}, text("alert(1)")),
        el("style", {}, text("body{display:none}")),
        el("iframe", { src: "https://evil.example" }),
        el("svg", { onload: "alert(1)" }, el("script", {}, text("x"))),
        el("a", { href: "javascript:alert(1)" }, text("点我")),
        el("img", { src: "javascript:alert(1)", alt: "坏图", onerror: "alert(1)" }),
        el("input", { type: "text", value: "x" }),
        el("form", { action: "/x" }, el("button", {}, text("提交"))),
        el("details", { open: "", ontoggle: "x()" }, el("summary", {}, text("展开")), el("p", {}, text("内容"))),
        el("div", { title: 'a"b' }, text("t")),
      ),
      ctx,
    );
    expect(html).toBe('<a>点我</a>坏图<details open><summary>展开</summary><p>内容</p></details><div title="a&quot;b">t</div>');
    expect(html).not.toMatch(/script|onerror|onload|javascript|iframe/i);
    expect(escapeHtml(`<a href="x">'&`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;");
  });

  it("stops at a nesting depth instead of recursing without bound", () => {
    let node = text("深");
    for (let i = 0; i < 200; i += 1) node = el("span", {}, node);
    const html = sanitizeTree(body(node), ctx);
    expect(html).not.toContain("深");
    expect(html.startsWith("<span>")).toBe(true);
  });
});

describe("lazy loading (§13.4)", () => {
  const hunks = [{ ...sampleHunk }];
  const step = (state: LazyFiles, ...events: Parameters<typeof lazyReducer>[1][]) => events.reduce(lazyReducer, state);

  it("goes idle → loading → loaded, and only fetches what is not in flight", () => {
    let state = step(EMPTY_LAZY, { type: "need", fileId: "f9" });
    expect(lazyStatus(state, "f9")).toBe("loading");
    expect(filesToFetch(state, new Set())).toEqual(["f9"]);
    expect(filesToFetch(state, new Set(["f9"]))).toEqual([]);
    // Seen again while loading: nothing changes.
    expect(step(state, { type: "need", fileId: "f9" })).toBe(state);
    state = step(state, { type: "loaded", fileId: "f9", hunks });
    expect(lazyStatus(state, "f9")).toBe("loaded");
    expect(filesToFetch(state, new Set())).toEqual([]);
    expect(lazyStatus(state, "f8")).toBe("idle");
  });

  it("parks a failure until an explicit retry, then clears the error on success", () => {
    let state = step(EMPTY_LAZY, { type: "need", fileId: "f9" }, { type: "failed", fileId: "f9", message: "HTTP 502" });
    expect(lazyStatus(state, "f9")).toBe("error");
    expect(state.errors["f9"]).toBe("HTTP 502");
    expect(step(state, { type: "need", fileId: "f9" })).toBe(state);
    state = step(state, { type: "retry", fileId: "f9" });
    expect(lazyStatus(state, "f9")).toBe("loading");
    state = step(state, { type: "loaded", fileId: "f9", hunks });
    expect(state.errors).toEqual({});
    // Late answers for a file that is not loading are ignored.
    expect(step(state, { type: "failed", fileId: "f9", message: "late" })).toBe(state);
    expect(step(EMPTY_LAZY, { type: "retry", fileId: "f9" })).toBe(EMPTY_LAZY);
  });

  it("draws a file inline, merged with its fetched lines, or not yet", () => {
    const omittedFile: DiffFile = { ...file("f3"), hunks: file("f3").hunks.map(({ lines: _lines, ...rest }) => rest) };
    expect(fileWithLines(file("f3"), false, EMPTY_LAZY)).toBe(file("f3"));
    expect(fileWithLines(omittedFile, true, EMPTY_LAZY)).toBeNull();
    const loaded = step(EMPTY_LAZY, { type: "need", fileId: "f3" }, { type: "loaded", fileId: "f3", hunks: file("f3").hunks });
    const merged = fileWithLines(omittedFile, true, loaded)!;
    expect(merged.hunks.map((candidate) => candidate.lines)).toEqual(file("f3").hunks.map((candidate) => candidate.lines));
    expect(merged.hunks[1]!.trivia).toBe("moved");
    expect(fileWithLines({ ...omittedFile, binary: true, hunks: [] }, true, EMPTY_LAZY)).not.toBeNull();
  });
});

describe("generation progress (§13.2, §13.8-2)", () => {
  it("words the single-round, planning and group phases", () => {
    expect(generationDisplay(null)).toMatchObject({ phase: "single", title: "正在生成审查视图", rows: [] });
    expect(generationDisplay({ phase: "plan", groupsDone: 0, groupsTotal: 0 })).toMatchObject({ phase: "plan", title: "正在规划变更分组", rows: [] });
    const units = generationDisplay({
      phase: "units", groupsDone: 2, groupsTotal: 8, groups: [
        { groupId: "g1", title: "服务端", status: "done" },
        { groupId: "g2", title: "迁移", status: "failed" },
        { groupId: "g3", title: "前端", status: "running" },
        { groupId: "g4", title: "文档", status: "pending" },
      ],
    });
    expect(units.title).toBe("整理中 · 已完成 2/8 组");
    expect(units.percent).toBe(25);
    expect(units.rows.map((row) => row.label)).toEqual(["已完成", "失败 · 由服务端兜底", "整理中…", "等待"]);
    expect(generationDisplay({ phase: "units", groupsDone: 8, groupsTotal: 8 }).title).toBe("整理中 · 已完成 8/8 组");
  });
});

/** A tree node as `"name"` for a file, `[name, ...children]` for a folder. */
function shape(node: FileTreeNode): unknown {
  return node.kind === "file" ? node.entry.name : [node.name, ...node.children.map(shape)];
}

describe("GitLab file order (§13.4.1)", () => {
  const order = (paths: string[]) => [...paths].sort(compareGitLabPaths);
  const file = (fileId: string, oldPath: string | null, newPath: string | null): DiffFile =>
    ({ fileId, oldPath, newPath, status: "modified", binary: false, generated: false, additions: 0, deletions: 0, hunks: [] }) as unknown as DiffFile;

  it("puts a folder before the files next to it, at every level", () => {
    expect(order(["README.md", "src/index.ts", "src/a/b.ts", "package.json", "docs/x.md"])).toEqual([
      "docs/x.md",
      "src/a/b.ts",
      "src/index.ts",
      "README.md",
      "package.json",
    ]);
  });

  it("compares segment by segment, not the whole path", () => {
    // Plain string order puts `src/a.ts` first ('.' < '/'); GitLab lists the `src/a` folder first.
    expect(order(["src/a.ts", "src/a/b.ts"])).toEqual(["src/a/b.ts", "src/a.ts"]);
    expect(order(["a-b/x.ts", "a/x.ts"])).toEqual(["a/x.ts", "a-b/x.ts"]);
  });

  it("compares names by code point: case-sensitive, digits not numeric", () => {
    expect(order(["b.ts", "B.ts", "a.ts", "A.ts"])).toEqual(["A.ts", "B.ts", "a.ts", "b.ts"]);
    expect(order(["f9.ts", "f10.ts"])).toEqual(["f10.ts", "f9.ts"]);
    // UTF-8 byte order: U+FF5E sorts before an astral character, unlike UTF-16 code units.
    expect(order(["\u{1F600}.md", "\uFF5E.md"])).toEqual(["\uFF5E.md", "\u{1F600}.md"]);
  });

  it("keeps nested folders together and orders them by name", () => {
    expect(order(["a/z/1.ts", "a/b/c/2.ts", "a/b/3.ts", "a/4.ts", "b/5.ts"])).toEqual(["a/b/c/2.ts", "a/b/3.ts", "a/z/1.ts", "a/4.ts", "b/5.ts"]);
  });

  it("sorts a rename by its new path and a deletion by its old path", () => {
    const files = [
      file("f1", "a/old-name.ts", "z/renamed.ts"),
      file("f2", "m/deleted.ts", null),
      file("f3", null, "b/added.ts"),
      file("f4", "root.ts", "root.ts"),
    ];
    expect(gitLabFileOrder(files).map((entry) => entry.fileId)).toEqual(["f3", "f2", "f1", "f4"]);
    // The snapshot itself is not reordered: fileIds and hunkIds come from its order.
    expect(files.map((entry) => entry.fileId)).toEqual(["f1", "f2", "f3", "f4"]);
  });

  it("builds the same order into the tree as the full diff, joining single-folder chains", () => {
    const snapshot = { files: [file("f1", "README.md", "README.md"), file("f2", null, "src/a.ts"), file("f3", "src/a/b/c.ts", "src/a/b/c.ts"), file("f4", "src/a/b/d.ts", null)] } as unknown as DiffSnapshot;
    const tree = fileTree(snapshot, new Set());
    expect(tree.map(shape)).toEqual([["src", ["a/b", "c.ts", "d.ts"], "a.ts"], "README.md"]);
    const leaves = (nodes: FileTreeNode[]): string[] => nodes.flatMap((node) => (node.kind === "file" ? [node.entry.file.fileId] : leaves(node.children)));
    expect(leaves(tree)).toEqual(gitLabFileOrder(snapshot.files).map((entry) => entry.fileId));
  });
});

describe("comparison comment positions", () => {
  const mapping = comparisonAnchors({ "f1.h1": [
    ["f8.h2", [-10, 10, 11], [-19, 21, 22]],
    ["f8.h2", [13], [24]],
  ] });
  it("round trips replacement ranges through full MR coordinates", () => {
    const range = { hunkId: "f1.h1", side: "old", line: 10, endSide: "new", endLine: 11 } as const;
    const anchor = mapping.toFull(range)!;
    expect(anchor).toEqual({ ...range, hunkId: "f8.h2", line: 19, endLine: 22 });
    const draft = { anchor, draftId: "1", body: "a", outdated: false, resolveDiscussion: false };
    expect(mapping.visible([draft, { ...draft, outdated: true }])).toEqual([{ ...draft, anchor: range }]);
  });
  it("blocks missing lines and ranges spanning disconnected runs", () => {
    expect(mapping.toFull({ hunkId: "f1.h1", side: "new", line: 12 })).toBeNull();
    expect(mapping.toFull({ hunkId: "f1.h1", side: "new", line: 11, endLine: 13 })).toBeNull();
    expect(mapping.toFull({ hunkId: "f1.h1", side: "new", line: 10 })).toEqual({ hunkId: "f8.h2", side: "new", line: 21 });
  });
});

it("keeps uploads and text through a selection change without notifying the old editor", () => {
  const buffer = createCommentBuffer();
  buffer.uploading(true);
  const unsubscribe = buffer.subscribe(() => { throw new Error("unmounted"); });
  unsubscribe();
  const updates: string[] = [];
  buffer.subscribe(() => updates.push(buffer.snapshot().text));
  buffer.setText("new selection");
  const { text, uploads } = buffer.snapshot();
  expect(uploads).toBe(1);
  buffer.setText(insertBlock(text, "[file](url)", text.length, text.length).text);
  buffer.uploading(false);
  expect(updates.at(-1)).toContain("new selection");
  expect(updates.at(-1)).toContain("[file](url)");
  expect(buffer.snapshot().uploads).toBe(0);
  expect(createCommentBuffer().snapshot().text).toBe("");
});
