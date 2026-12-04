import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

import type { DiffFile, DiffSnapshot, NormalizedReviewView } from "../packages/shared/src/index.ts";
import { summarizeDiffTrivia } from "../packages/shared/src/index.ts";
import { diffForResponse, parseUnifiedDiff } from "../apps/server/src/modules/review-view/diff.ts";
import { MoveBadgeLinks } from "../apps/web/src/views/review/DiffSection.tsx";
import { indexReview } from "../apps/web/src/views/review/model.ts";
import { moveCardRows, moveGroups, moveSeenHunks } from "../apps/web/src/views/review/move-preview.ts";
import { triviaCounts, triviaSummary } from "../apps/web/src/views/review/navigation.ts";
import { lineMoveMarker, moveBadges, partialMoveLines } from "../apps/web/src/views/review/trivia.ts";

/**
 * §13.3 partial moves on the hunk head and in the file list. On the test
 * server, 80 recent views had 24 partially moved hunks (1062 lines) and not
 * one whole-hunk move: real moves come with an edited line or a new import
 * beside them. The 移动自 / 移动到 badges and the「N 处移动」count only knew
 * whole-hunk moves, so the per-line ⇄ was the only sign and users never saw
 * the hint. The two diffs below copy the shape of two such views (code
 * replaced): a block moved within one file with a line added at the
 * destination, and two blocks moved into a new module beside new lines.
 */

const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};
const { MemoryRouter } = require("../apps/web/node_modules/react-router-dom/dist/main.js") as { MemoryRouter: unknown };
const render = (element: unknown) => renderToStaticMarkup(createElement(MemoryRouter, null, element));

const refs = { baseSha: "base000", startSha: "start000", headSha: "head000" };

function fileDiff(path: string, hunks: Array<{ oldStart: number; newStart: number; body: string[] }>, created = false): string {
  const out = [`diff --git a/${path} b/${path}`, created ? "new file mode 100644" : "index 1111111..2222222 100644", created ? "--- /dev/null" : `--- a/${path}`, `+++ b/${path}`];
  for (const hunk of hunks) {
    const oldLines = hunk.body.filter((line) => !line.startsWith("+")).length;
    const newLines = hunk.body.filter((line) => !line.startsWith("-")).length;
    out.push(`@@ -${hunk.oldStart},${oldLines} +${hunk.newStart},${newLines} @@`, ...hunk.body);
  }
  return `${out.join("\n")}\n`;
}

/** Shape of the first view: lines 154–156 of a page move to 243–245 of the same file; the destination adds a call. */
const sameFile = fileDiff("src/pages/Panel.ts", [
  {
    oldStart: 151,
    newStart: 151,
    body: [" a();", " b();", " ", "-const refreshAll = () => {", "-  refreshTable();", "-  summary.value?.reload();", "-};", "-", " const pick = () => {", " c();", " d();"],
  },
  {
    oldStart: 240,
    newStart: 235,
    body: [" e();", " f();", " ", "+const refreshAll = () => {", "+  refreshTable();", "+  summary.value?.reload();", "+  loadPods();", "+};", "+", " const show = () => {", " g();", " h();"],
  },
]);

/** Shape of the second: two blocks of a page move into a new module, beside new lines there. */
const intoModule = [
  fileDiff("src/pages/Create.ts", [
    { oldStart: 100, newStart: 100, body: [" k();", "-export interface Probe {", "-  path?: string;", "-  port?: number;", "-  host?: string;", "-}", "+import type { Probe } from './form';", " l();"] },
    { oldStart: 300, newStart: 300, body: [" m();", "-export function toProbe(value: string) {", "-  const probe = parse(value);", "-  return probe;", "-}", " n();"] },
  ]),
  fileDiff(
    "src/pages/form.ts",
    [
      {
        oldStart: 0,
        newStart: 1,
        body: [
          "+// form helpers",
          "+export interface Probe {",
          "+  path?: string;",
          "+  port?: number;",
          "+  host?: string;",
          "+}",
          "+",
          "+export const FORM_VERSION = 2;",
          "+",
          "+export function toProbe(value: string) {",
          "+  const probe = parse(value);",
          "+  return probe;",
          "+}",
        ],
      },
    ],
    true,
  ),
].join("");

const content = { units: [], evidence: [] } as unknown as NormalizedReviewView;

function setup(diffText: string) {
  const snapshot: DiffSnapshot = parseUnifiedDiff(diffText, refs);
  const index = indexReview(snapshot, content);
  const hunk = (id: string) => index.hunkById.get(id)!.hunk;
  return { snapshot, index, hunk };
}

describe("partial moves on the hunk head (§13.3)", () => {
  it("are found by the server as line marks, not as a whole-hunk move", () => {
    const { hunk } = setup(sameFile);
    expect(hunk("f1.h1").trivia).toBeUndefined();
    expect(hunk("f1.h2").trivia).toBeUndefined();
    expect(hunk("f1.h1").lines!.filter((line) => line.moved).map((line) => [line.oldLine, line.moved])).toEqual([
      [154, { hunkId: "f1.h2", line: 238, side: "new" }],
      [155, { hunkId: "f1.h2", line: 239, side: "new" }],
      [156, { hunkId: "f1.h2", line: 240, side: "new" }],
    ]);
  });

  it("badge both ends with the line count and the first line on the other side", () => {
    const { index, hunk } = setup(sameFile);
    expect(moveBadges(hunk("f1.h1"), index.hunkById)).toMatchObject([
      { direction: "to", lines: 3, target: { fileId: "f1", hunkId: "f1.h2", side: "new", line: 238, label: "src/pages/Panel.ts:238" }, text: "3 行移动到 src/pages/Panel.ts:238" },
    ]);
    expect(moveBadges(hunk("f1.h2"), index.hunkById)).toMatchObject([
      { direction: "from", lines: 3, target: { fileId: "f1", hunkId: "f1.h1", side: "old", line: 154, label: "src/pages/Panel.ts:154" }, text: "3 行移动自 src/pages/Panel.ts:154" },
    ]);
    // The per-line ⇄ markers stay.
    expect(hunk("f1.h1").lines!.filter((line) => lineMoveMarker(hunk("f1.h1"), line)).length).toBe(3);
  });

  it("give one badge per other hunk when blocks of one file land in another", () => {
    const { index, hunk } = setup(intoModule);
    // The first source hunk also adds an import: partial. The second moved as a whole: no count.
    expect(moveBadges(hunk("f1.h1"), index.hunkById).map((badge) => badge.text)).toEqual(["5 行移动到 src/pages/form.ts:2"]);
    expect(hunk("f1.h2").trivia).toBe("moved");
    expect(moveBadges(hunk("f1.h2"), index.hunkById).map((badge) => badge.text)).toEqual(["移动到 src/pages/form.ts:10"]);
    // The destination took code from two hunks of the source: two badges, each with its own lines.
    expect(moveBadges(hunk("f2.h1"), index.hunkById).map((badge) => badge.text)).toEqual(["5 行移动自 src/pages/Create.ts:101", "4 行移动自 src/pages/Create.ts:301"]);
  });

  it("render as links that jump to the other side and open the preview on hover", () => {
    const { index, hunk } = setup(sameFile);
    const html = render(createElement(MoveBadgeLinks, { badges: moveBadges(hunk("f1.h1"), index.hunkById), selfHunkId: "f1.h1" }));
    expect(html).toContain('class="rv-move-badge"');
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain('aria-label="3 行移动到 src/pages/Panel.ts:238"');
    expect(html).toContain('href="/?view=files&amp;file=f1&amp;hunk=f1.h2&amp;side=new&amp;line=238"');
    expect(html).toContain("3 行移动到 ");
    // The card the hover opens: the destination's moved run, and 已看 only on this side (the destination added a line).
    const { rows } = moveCardRows(hunk("f1.h2"), "f1.h1", moveGroups(hunk("f1.h1"))[0]!);
    expect(rows.filter((row) => row.role === "moved").map((row) => row.line.text)).toEqual(["const refreshAll = () => {", "  refreshTable();", "  summary.value?.reload();"]);
    expect(moveSeenHunks("f1.h1", hunk("f1.h2"))).toEqual(["f1.h1"]);
  });

  it("leave a hunk without moved lines unbadged", () => {
    const { index, hunk } = setup(intoModule);
    const plain = { ...hunk("f1.h1"), lines: hunk("f1.h1").lines!.map(({ moved: _moved, ...line }) => line) };
    expect(moveBadges(plain, index.hunkById)).toEqual([]);
  });
});

describe("partial moves in the file list (§13.3, §13.4)", () => {
  it("count as「处移动」, as the MR-wide summary does", () => {
    const { snapshot } = setup(intoModule);
    const [source, module] = snapshot.files as [DiffFile, DiffFile];
    expect(triviaSummary(triviaCounts(source))).toBe("2 处移动");
    expect(triviaSummary(triviaCounts(module))).toBe("1 处移动");
    expect(summarizeDiffTrivia(snapshot.files, 20).moved).toBe(3);
  });

  it("still count when the response leaves the lines out", () => {
    const { snapshot } = setup(intoModule);
    const { diff, linesOmitted } = diffForResponse(snapshot, 0);
    expect(linesOmitted).toBe(true);
    const [source, module] = diff.files as [DiffFile, DiffFile];
    // Only the partial hunk needs the count; the whole move keeps its trivia.
    expect(source.hunks.map((hunk) => [hunk.lines, hunk.movedLines, hunk.trivia])).toEqual([
      [undefined, 5, undefined],
      [undefined, undefined, "moved"],
    ]);
    expect(module.hunks[0]!.movedLines).toBe(9);
    expect(triviaSummary(triviaCounts(source))).toBe("2 处移动");
    expect(partialMoveLines(module.hunks[0]!)).toBe(9);
    // Not sent when nothing moved, and the stored snapshot keeps no count.
    expect(diffForResponse(setup(fileDiff("a.ts", [{ oldStart: 1, newStart: 1, body: ["-x();", "+y();"] }])).snapshot, 0).diff.files[0]!.hunks[0]).not.toHaveProperty("movedLines");
    expect(snapshot.files[0]!.hunks[0]).not.toHaveProperty("movedLines");
  });
});
