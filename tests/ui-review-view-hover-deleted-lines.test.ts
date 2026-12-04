import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

import type { DiffFile, DiffHunk, NormalizedUnit, ReviewViewHoverSummary, ReviewViewResponse } from "../packages/shared/src/index.ts";

import { definitionTarget, hunkCoveringOldLine, oldSideNotice, sourceLabel, tokensByLine, type DefinitionContext } from "../apps/web/src/views/review/hover.ts";
import { devHoverFile, devHoverView } from "../apps/web/src/views/review/dev-hover-fixture.ts";
import { HoverNoticeLine, parseAddress, tokenAddress } from "../apps/web/src/views/review/HoverViews.tsx";
import { rowElement } from "../apps/web/src/views/review/workspace-hooks.ts";

/** §18.8.15 the page's side of deleted-line hover types. */

const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

const hunk = (hunkId: string, oldStart: number, oldLines: number, newStart: number, newLines: number) =>
  ({ hunkId, oldStart, oldLines, newStart, newLines, header: "" }) as DiffHunk;

describe("deleted-line tokens on the page (§18.8.15)", () => {
  it("indexes old tokens by old-side line apart from the new side's", () => {
    const slice = { tokens: [{ line: 3, col: 1, len: 1, hover: "new" }], oldTokens: [{ line: 3, col: 5, len: 1, hover: "old" }, { line: 9, col: 1, len: 1, hover: "old2" }], diagnostics: [] };
    expect([...tokensByLine(slice).keys()]).toEqual([3]);
    expect(tokensByLine(slice).get(3)![0]!.token.hover).toBe("new");
    const old = tokensByLine(slice, "old");
    expect([...old.keys()]).toEqual([3, 9]);
    expect(old.get(9)![0]).toEqual({ token: slice.oldTokens[1], index: 1 });
    expect(tokensByLine({ tokens: [], diagnostics: [] }, "old").size).toBe(0);
  });

  it("addresses old tokens apart from new ones, both ways", () => {
    expect(tokenAddress("f1", 4)).toBe("f1#4");
    expect(tokenAddress("f1", 4, "old")).toBe("f1#o4");
    expect(parseAddress("f1#o4")).toEqual({ fileId: "f1", index: 4, side: "old" });
    expect(parseAddress("f1#4")).toEqual({ fileId: "f1", index: 4, side: "new" });
    expect(parseAddress("a#b#o12")).toEqual({ fileId: "a#b", index: 12, side: "old" });
    expect(parseAddress("f1#o")).toBeNull();
    expect(parseAddress("f1#-1")).toBeNull();
  });

  it("names the base commit as the card's source", () => {
    const summary = { source: { ts: { tool: "typescript", version: "5.9.3" } }, headSha: "16a8857aaaa" };
    expect(sourceLabel(summary, "src/a.ts", "3da467bbbbb")?.label).toBe("typescript @ 3da467b");
    expect(sourceLabel(summary, "src/a.ts")?.label).toBe("typescript @ 16a8857");
  });
});

describe("「跳到定义」from a deleted line (§18.8.15)", () => {
  const files = [
    { fileId: "f1", hunks: [hunk("f1.h1", 10, 5, 10, 3)] },
    { fileId: "f2", hunks: [hunk("f2.h1", 1, 0, 1, 20), hunk("f2.h2", 40, 4, 38, 2)] },
  ];
  const unitByHunkId = new Map<string, Pick<NormalizedUnit, "unitId" | "placeholder">>([
    ["f1.h1", { unitId: "g1.u1" }],
    ["f2.h2", { unitId: "g1.u2" }],
  ]);
  const context: DefinitionContext = {
    fileId: "f1",
    line: 12,
    side: "old",
    ownerUnitId: "g1.u1",
    files,
    unitByHunkId,
    projectUrl: "https://gitlab.example.com/demo/app",
    headSha: "16a8857a",
    baseSha: "3da467bb",
  };

  it("finds the hunk by its old side", () => {
    expect(hunkCoveringOldLine(files[1]!, 42)?.hunkId).toBe("f2.h2");
    expect(hunkCoveringOldLine(files[1]!, 5)).toBeUndefined();
  });

  it("jumps to the old side of the hunk showing a base def, opening another unit's", () => {
    expect(definitionTarget({ path: "src/b.ts", line: 41, fileId: "f2", side: "base" }, context)).toEqual({
      kind: "diff",
      fileId: "f2",
      hunkId: "f2.h2",
      line: 41,
      path: "src/b.ts",
      unitId: "g1.u2",
      side: "old",
    });
  });

  it("reads「定义在此处」only on the same side", () => {
    expect(definitionTarget({ path: "src/a.ts", line: 12, fileId: "f1", side: "base" }, context)).toEqual({ kind: "here" });
    // A new-side def at the same number is another line.
    expect(definitionTarget({ path: "src/a.ts", line: 12, fileId: "f1" }, context)).toMatchObject({ kind: "diff" });
    expect(definitionTarget({ path: "src/a.ts", line: 12, fileId: "f1" }, context)).not.toHaveProperty("side");
  });

  it("never offers 「展开到此处」 for a base def in a diff file outside its hunks: GitLab at baseSha (gaps open on the new side)", () => {
    expect(definitionTarget({ path: "src/b.ts", line: 30, fileId: "f2", side: "base" }, context)).toEqual({
      kind: "gitlab",
      url: "https://gitlab.example.com/demo/app/-/blob/3da467bb/src/b.ts#L30",
      path: "src/b.ts",
      line: 30,
    });
    // A head def there still expands the gap (§18.8.14).
    expect(definitionTarget({ path: "src/b.ts", line: 30, fileId: "f2" }, context)).toMatchObject({ kind: "gap", fileId: "f2" });
  });

  it("links GitLab at baseSha when no hunk shows the base line, at headSha for a head def", () => {
    expect(definitionTarget({ path: "src/c.ts", line: 7, side: "base" }, context)).toEqual({
      kind: "gitlab",
      url: "https://gitlab.example.com/demo/app/-/blob/3da467bb/src/c.ts#L7",
      path: "src/c.ts",
      line: 7,
    });
    expect(definitionTarget({ path: "src/c.ts", line: 7 }, context)).toMatchObject({ url: expect.stringContaining("/blob/16a8857a/") });
    expect(definitionTarget({ path: "src/c.ts", line: 7, side: "base" }, { ...context, baseSha: undefined })).toBeNull();
  });

  it("lands a split-view jump to a paired old line on the row its new line names (`data-old-row`)", () => {
    const row = { id: "rv-row-f2.h2-n39" } as unknown as HTMLElement;
    const asked: string[] = [];
    const doc = {
      getElementById: (id: string) => (id === row.id ? row : null),
      querySelector: (selector: string) => {
        asked.push(selector);
        return selector === '[data-old-row="rv-row-f2.h2-o42"]' ? row : null;
      },
    } as unknown as Pick<Document, "getElementById" | "querySelector">;
    expect(rowElement("rv-row-f2.h2-n39", doc)).toBe(row);
    expect(asked).toEqual([]);
    expect(rowElement("rv-row-f2.h2-o42", doc)).toBe(row);
    expect(rowElement("rv-row-f2.h2-o7", doc)).toBeNull();
  });

  it("never links a dependency", () => {
    expect(definitionTarget({ path: "src/demo/part-9.ts", line: 1, external: "@acme/kit@2.1.0" }, context)).toEqual({ kind: "external", name: "@acme/kit@2.1.0" });
  });
});

describe("the old side's own notice (§18.8.15)", () => {
  const ready: ReviewViewHoverSummary = {
    status: "ready",
    source: {},
    headSha: "a",
    newDiagnostics: 0,
    newDiagnosticsOutsideDiff: 0,
    diagnostics: [],
    outsideDiffDiagnostics: [],
    unindexedFiles: [],
    indexedFileIds: [],
    updatedAt: "2026-11-11T00:00:00.000Z",
  };

  it("speaks only when the new side has types and the old side is not complete", () => {
    expect(oldSideNotice(ready)).toBeNull();
    expect(oldSideNotice({ ...ready, oldSide: { status: "ready" } })).toBeNull();
    expect(oldSideNotice({ ...ready, oldSide: { status: "partial", reason: "预算内只补全了部分删除行（2 个文件）" } })).toEqual({
      kind: "partial",
      text: "删除行的类型信息部分可用：预算内只补全了部分删除行（2 个文件）",
    });
    expect(oldSideNotice({ ...ready, oldSide: { status: "unavailable", reason: "没有 tsconfig.json" } })?.text).toBe("删除行没有类型信息：没有 tsconfig.json");
    expect(oldSideNotice({ ...ready, status: "pending", oldSide: { status: "partial" } })).toBeNull();
    expect(oldSideNotice({ ...ready, status: "unavailable", oldSide: { status: "partial" } })).toBeNull();
  });

  it("draws it as a second quiet line under a partial new side, and alone under a ready one", () => {
    const alone = renderToStaticMarkup(createElement(HoverNoticeLine, { summary: { ...ready, oldSide: { status: "partial", reason: "x" } } }));
    expect(alone).toContain("rv-type-notice rv-type-notice-old");
    expect(alone).toContain("删除行的类型信息部分可用：x");
    expect(alone).not.toContain("类型信息部分可用：<");
    const both = renderToStaticMarkup(createElement(HoverNoticeLine, { summary: { ...ready, status: "partial", reason: "超时：3 个新增行上的标识符没有类型信息", oldSide: { status: "unavailable", reason: "y" } } }));
    expect(both.indexOf("类型信息部分可用：超时")).toBeLessThan(both.indexOf("删除行没有类型信息：y"));
    expect(renderToStaticMarkup(createElement(HoverNoticeLine, { summary: { ...ready, oldSide: { status: "ready" } } }))).toBe("");
  });
});

describe("§18.8.15 dev fixture", () => {
  const order = JSON.parse(readFileSync(new URL("../apps/web/src/views/review/fixtures/readability-order.json", import.meta.url), "utf8")) as ReviewViewResponse;

  it("puts every old token on an identifier of its deleted line, defs on base", () => {
    const view = devHoverView("sample-hover", structuredClone(order));
    let count = 0;
    for (const fileId of view.hover!.indexedFileIds) {
      const file = view.diff!.files.find((candidate) => candidate.fileId === fileId) as DiffFile;
      const slice = devHoverFile("sample-hover", file).hover!;
      const deleted = new Map(file.hunks.flatMap((entry) => entry.lines ?? []).filter((line) => line.kind === "del").map((line) => [line.oldLine!, line.text]));
      for (const entry of slice.oldTokens ?? []) {
        count += 1;
        expect(deleted.get(entry.line)!.slice(entry.col - 1, entry.col - 1 + entry.len), `${fileId} old L${entry.line}`).toMatch(/^[A-Za-z_$][\w$]*$/);
        if (entry.def && !entry.def.external) expect(entry.def).toMatchObject({ side: "base" });
      }
    }
    expect(count).toBeGreaterThan(0);
    expect(devHoverView("sample-hover-old-partial", structuredClone(order)).hover!.oldSide).toMatchObject({ status: "partial" });
  });
});
