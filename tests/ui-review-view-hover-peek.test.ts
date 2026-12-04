import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

import type { DiffFile, ReviewViewDefinitionSource, ReviewViewHoverSymbol } from "../packages/shared/src/index.ts";

import { gapSpec, initialGapState, MAX_READ_LINES, MAX_REVEAL_LINES, revealChunks, revealRead } from "../apps/web/src/views/review/context-expand.ts";
import { DefinitionPeek, PEEK_MAX_LINE_CHARS } from "../apps/web/src/views/review/DefinitionPeek.tsx";
import { PeekSlotRow } from "../apps/web/src/views/review/HoverViews.tsx";
import {
  PEEK_CACHE_LIMIT,
  PEEK_DEFAULT_LINES,
  PEEK_LINE_PX,
  PEEK_MAX_LINES,
  PEEK_MIN_LINES,
  PeekCache,
  clampPeekHeight,
  copiedPath,
  dependencyFallbackNote,
  dependencyFileNote,
  dependencySnippetNote,
  mergeSource,
  moreRange,
  nameLineScroll,
  peekActions,
  peekCacheKey,
  peekLocation,
  peekRequest,
  peekSlotId,
  readPeekHeight,
  revealLines,
  syntaxWindow,
  writePeekHeight,
} from "../apps/web/src/views/review/peek.ts";
import { REVIEW_PREFS_KEY } from "../apps/web/src/views/review/prefs.ts";

// React lives in the web workspace only (see ui-review-view-hover.test.ts).
const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

/** §18.8.14 the definition peek: what it asks for, caches, offers and draws. */

const source = (over: Partial<ReviewViewDefinitionSource> = {}): ReviewViewDefinitionSource => ({
  origin: "repo",
  path: "apps/web/src/components/ai-elements/code-block.tsx",
  side: "new",
  sha: "08f33aa",
  declStart: 97,
  declEnd: 107,
  nameLine: 101,
  start: 87,
  end: 121,
  totalLines: 300,
  lines: Array.from({ length: 35 }, (_, index) => `line ${87 + index}`),
  ...over,
});

describe("§18.8.14 which definition the peek asks for", () => {
  it("asks for the token, or the last symbol of the trail, with an optional range", () => {
    expect(peekRequest({ fileId: "f1", side: "new", index: 4, trail: [] })).toEqual({ fileId: "f1", side: "new", token: 4 });
    expect(peekRequest({ fileId: "f1", side: "new", index: 4, trail: ["0", "2"] })).toEqual({ fileId: "f1", side: "new", token: 4, symbol: "2" });
    expect(peekRequest({ fileId: "f1", side: "old", index: 0, trail: [] }, { start: 1, end: 50 })).toEqual({ fileId: "f1", side: "old", token: 0, start: 1, end: 50 });
  });

  it("keys the cache by view, token, symbol and range", () => {
    const base = { fileId: "f1", side: "new" as const, token: 4 };
    const keys = new Set([
      peekCacheKey("v1", base),
      peekCacheKey("v2", base),
      peekCacheKey("v1", { ...base, symbol: "0" }),
      peekCacheKey("v1", { ...base, start: 1, end: 50 }),
      peekCacheKey("v1", { ...base, side: "old" }),
    ]);
    expect(keys.size).toBe(5);
    expect(peekSlotId("rv-row-h1-n12")).toBe("rv-row-h1-n12-peek");
  });
});

describe("§18.8.14 the peek's cache", () => {
  it("fetches a key once, keeps at most 50, least recently used out", async () => {
    const cache = new PeekCache();
    let loads = 0;
    const load = () => {
      loads += 1;
      return Promise.resolve(source());
    };
    await cache.get("a", load);
    await cache.get("a", load);
    expect(loads).toBe(1);
    for (let index = 0; index < PEEK_CACHE_LIMIT; index += 1) await cache.get(`k${index}`, load);
    expect(cache.size).toBe(PEEK_CACHE_LIMIT);
    // "a" was the least recently used: it is gone and loads again.
    await cache.get("a", load);
    expect(loads).toBe(PEEK_CACHE_LIMIT + 2);
  });

  it("forgets a failed answer so 重试 asks again", async () => {
    const cache = new PeekCache();
    let loads = 0;
    await expect(cache.get("a", () => (loads += 1, Promise.reject(new Error("down"))))).rejects.toThrow("down");
    await new Promise((resolve) => setTimeout(resolve, 0));
    await cache.get("a", () => (loads += 1, Promise.resolve(source())));
    expect(loads).toBe(2);
  });
});

describe("§18.8.14 loading more lines of a repo file", () => {
  it("offers 50 lines up and down until the file's edges; a snippet never grows", () => {
    expect(moreRange(source(), "up")).toEqual({ start: 37, end: 86 });
    expect(moreRange(source(), "down")).toEqual({ start: 122, end: 171 });
    expect(moreRange(source({ start: 1 }), "up")).toBeNull();
    expect(moreRange(source({ end: 300 }), "down")).toBeNull();
    expect(moreRange(source({ start: 30, totalLines: 300 }), "up")).toEqual({ start: 1, end: 29 });
    expect(moreRange(source({ origin: "dependency", totalLines: undefined }), "down")).toBeNull();
  });

  it("merges a read next to what is shown, and ignores one that is not", () => {
    const shown = source({ start: 10, end: 11, lines: ["a", "b"] });
    expect(mergeSource(shown, source({ start: 8, end: 9, lines: ["x", "y"] }))).toMatchObject({ start: 8, end: 11, lines: ["x", "y", "a", "b"] });
    expect(mergeSource(shown, source({ start: 12, end: 12, lines: ["z"] }))).toMatchObject({ start: 10, end: 12, lines: ["a", "b", "z"] });
    expect(mergeSource(shown, source({ start: 40, end: 41, lines: ["far", "away"] }))).toBe(shown);
  });

  it("scrolls the name line a third of the way down", () => {
    expect(nameLineScroll({ start: 87, nameLine: 101 }, 320)).toBe(14 * PEEK_LINE_PX - 106);
    expect(nameLineScroll({ start: 100, nameLine: 101 }, 320)).toBe(0);
  });
});

describe("§18.8.14 the footer under a dependency snippet", () => {
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `l${i}`);
  it("a short declaration: the lines shown and the declaration's line, nothing omitted", () => {
    expect(dependencySnippetNote({ start: 1, lines: lines(2), nameLine: 2 })).toBe("依赖的声明片段 · 显示 2 行 · 声明在第 2 行");
  });
  it("a long doc comment trimmed from its top (Go context.Context.Value)", () => {
    expect(dependencySnippetNote({ start: 124, lines: lines(40), nameLine: 163, commentOmitted: 19 })).toBe("依赖的声明片段 · 显示 40 行 · 声明在第 163 行 · 注释已省略 19 行");
  });
  it("a body past the cap: the end of the declaration was cut", () => {
    expect(dependencySnippetNote({ start: 4, lines: lines(40), nameLine: 4, truncated: true, commentOmitted: 1 })).toBe("依赖的声明片段 · 显示 40 行 · 声明在第 4 行 · 注释已省略 1 行 · 声明后半部分已截断");
  });
  it("an old snippet cut inside the doc comment says the declaration is missing", () => {
    expect(dependencySnippetNote({ start: 118, lines: lines(40), nameLine: 163, truncated: true })).toBe("依赖的声明片段 · 显示 40 行 · 声明在第 163 行 · 已截断，未包含声明本身（重新生成类型信息后可见）");
  });
});

describe("§18.8.14 a dependency's whole file", () => {
  it("says it is the whole file, from the cache", () => {
    expect(dependencyFileNote({ totalLines: 812 })).toBe("依赖的完整源码 · 共 812 行 · 读自类型信息的依赖缓存");
  });
  it("says why the snippet is shown instead; nothing without a reason", () => {
    expect(dependencyFallbackNote("evicted")).toContain("缓存已清理");
    expect(dependencyFallbackNote("too_large")).toContain("2 MB");
    expect(dependencyFallbackNote("not_recorded")).toContain("没有记录");
    expect(dependencyFallbackNote("rejected")).toContain("无法读取");
    expect(dependencyFallbackNote(undefined)).toBeUndefined();
  });
  it("loads more of a long file by range, like a repo file", () => {
    expect(moreRange(source({ origin: "dependency", start: 10_001, end: 20_000, totalLines: 30_000 }), "down")).toEqual({ start: 20_001, end: 20_050 });
  });
  it("colours a short file from its top, a long one from the declaration down, stopping at a long line", () => {
    const short = ["a", "b", "c"];
    expect(syntaxWindow(short, 2, 100, 50)).toEqual({ from: 0, text: "a\nb\nc" });
    const long = Array.from({ length: 100 }, (_, index) => `line ${index}`);
    const near = syntaxWindow(long, 60, 40, 50);
    expect(near.from).toBe(60);
    expect(near.text.startsWith("line 60\nline 61")).toBe(true);
    expect(near.text.length).toBeLessThanOrEqual(40);
    const minified = ["x".repeat(80), "a", "b"];
    expect(syntaxWindow(minified, 0, 100, 50)).toEqual({ from: 0, text: "" });
    expect(syntaxWindow(minified, 1, 100, 50)).toEqual({ from: 1, text: "a\nb" });
  });
});

describe("§18.8.14 the header and the action row", () => {
  it("says where the definition is, a dependency with its package", () => {
    expect(peekLocation({ path: "apps/web/src/views/review/syntax.ts", line: 212 })).toBe("syntax.ts:212");
    expect(peekLocation({ path: "dist/index.d.mts", line: 238, external: "@shikijs/types@4.4.3" })).toBe("@shikijs/types@4.4.3 · index.d.mts:238");
    expect(copiedPath({ path: "apps/web/src/views/review/syntax.ts", line: 212 })).toBe("apps/web/src/views/review/syntax.ts:212");
    expect(copiedPath({ path: "dist/index.d.mts", line: 238, external: "@shikijs/types@4.4.3" })).toBe("@shikijs/types@4.4.3/dist/index.d.mts:238");
  });

  it("offers 在 diff 中打开 / 展开到此处 + GitLab / GitLab; nothing for a dependency or no target", () => {
    const diff = { kind: "diff" as const, fileId: "f1", hunkId: "h1", line: 212, path: "a.ts" };
    const gap = { kind: "gap" as const, fileId: "f1", line: 26, path: "a.ts", url: "https://g/a.ts#L26" };
    expect(peekActions(diff)).toEqual([{ kind: "open-diff", target: diff }]);
    expect(peekActions(gap)).toEqual([{ kind: "reveal", target: gap }, { kind: "gitlab", url: gap.url }]);
    expect(peekActions({ kind: "gitlab", url: "https://g/b.ts#L1", path: "b.ts", line: 1 })).toEqual([{ kind: "gitlab", url: "https://g/b.ts#L1" }]);
    expect(peekActions({ kind: "external", name: "x@1" })).toEqual([]);
    expect(peekActions({ kind: "here" })).toEqual([]);
    expect(peekActions(null)).toEqual([]);
  });

  it("展开到此处 reads the declaration and 5 lines around it, within the route's 200", () => {
    expect(revealLines({ line: 26, startLine: 25, endLine: 30 })).toEqual({ first: 20, last: 35 });
    expect(revealLines({ line: 3 })).toEqual({ first: 1, last: 8 });
    expect(revealLines({ line: 500, startLine: 400, endLine: 900 })).toEqual({ first: 395, last: 594 });
  });
});

describe("§18.8.14 the panel's height", () => {
  it("defaults to 16 lines, stays within 8–40 lines and 60% of the window, and is remembered", () => {
    const store = new Map<string, string>();
    const storage = { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => void store.set(key, value) };
    expect(readPeekHeight(storage, 2000)).toBe(PEEK_DEFAULT_LINES * PEEK_LINE_PX);
    writePeekHeight(storage, 999);
    expect(JSON.parse(store.get(REVIEW_PREFS_KEY) ?? "{}")).toEqual({ peekHeight: 999 });
    expect(readPeekHeight(storage, 2000)).toBe(PEEK_MAX_LINES * PEEK_LINE_PX);
    expect(clampPeekHeight(10, 2000)).toBe(PEEK_MIN_LINES * PEEK_LINE_PX);
    expect(clampPeekHeight(700, 1000)).toBe(600);
    expect(readPeekHeight({ getItem: () => { throw new Error("private mode"); } }, 2000)).toBe(PEEK_DEFAULT_LINES * PEEK_LINE_PX);
  });
});

describe("§18.8.14 展开到此处 on a §18.9 gap", () => {
  const file = {
    fileId: "f1",
    newPath: "a.ts",
    oldPath: "a.ts",
    change: "modified",
    hunks: [
      { hunkId: "h1", oldStart: 1, oldLines: 3, newStart: 1, newLines: 3 },
      { hunkId: "h2", oldStart: 500, oldLines: 3, newStart: 500, newLines: 3 },
    ],
  } as unknown as DiffFile;
  const spec = gapSpec(file, 4, 499);

  it("reads from the nearer edge so the gap keeps a top and a bottom run", () => {
    expect(revealRead(spec, initialGapState(spec), 20, 35)).toEqual({ direction: "down", start: 4, end: 35 });
    expect(revealRead(spec, initialGapState(spec), 470, 480)).toEqual({ direction: "up", start: 470, end: 499 });
  });

  it("is null when the lines are already shown or outside the gap", () => {
    const shown = { ...initialGapState(spec), top: Array.from({ length: 40 }, (_, index) => ({ newLine: 4 + index, oldLine: 4 + index, text: "" })) };
    expect(revealRead(spec, shown, 20, 35)).toBeNull();
    expect(revealRead(spec, initialGapState(spec), 600, 610)).toBeNull();
  });

  it("reaches the middle of a long gap in reads of 200 lines (copilot !222: it used to give up past one read)", () => {
    const read = revealRead(spec, initialGapState(spec), 250, 260);
    expect(read).toEqual({ direction: "up", start: 250, end: 499 });
    expect(revealChunks(read as Exclude<typeof read, "far" | null>)).toEqual([
      { start: 300, end: 499 },
      { start: 250, end: 299 },
    ]);
    expect(revealChunks({ direction: "down", start: 4, end: 450 })).toEqual([
      { start: 4, end: 203 },
      { start: 204, end: 403 },
      { start: 404, end: 450 },
    ]);
    expect(MAX_READ_LINES).toBe(200);
  });

  it("past 1000 lines from both edges it is far: the bar says so and links GitLab instead", () => {
    const long = { ...file, hunks: [file.hunks[0], { hunkId: "h2", oldStart: 5000, oldLines: 3, newStart: 5000, newLines: 3 }] } as unknown as DiffFile;
    const longSpec = gapSpec(long, 4, 4999);
    expect(revealRead(longSpec, initialGapState(longSpec), 2500, 2510)).toBe("far");
    expect(revealRead(longSpec, initialGapState(longSpec), 900, 910)).toEqual({ direction: "down", start: 4, end: 910 });
    expect(MAX_REVEAL_LINES).toBe(1000);
  });
});

describe("§18.8.14 what the panel draws first", () => {
  const symbols: Record<string, ReviewViewHoverSymbol> = {
    "0": { name: "SyntaxSpan", kind: "interface", text: "interface SyntaxSpan { start: number }", def: { path: "a.ts", line: 26, fileId: "f1" } },
  };
  const render = (over: Record<string, unknown> = {}) =>
    renderToStaticMarkup(
      createElement(DefinitionPeek, {
        name: "tokenizeLines",
        trail: [],
        symbols,
        def: { path: "apps/web/src/views/review/syntax.ts", line: 212, fileId: "f1", startLine: 205, endLine: 226 },
        signature: "function tokenizeLines(…)",
        request: { fileId: "f1", side: "new", token: 3 },
        load: () => new Promise(() => undefined),
        target: { kind: "diff", fileId: "f1", hunkId: "h1", line: 212, path: "apps/web/src/views/review/syntax.ts" },
        onLevel: () => undefined,
        onClose: () => undefined,
        onAction: () => undefined,
        ...over,
      }),
    );

  it("draws the header, the signature, the actions and the resize handle while the source loads", () => {
    const html = render();
    expect(html).toContain('aria-label="tokenizeLines 的定义"');
    expect(html).toMatch(/<button aria-label="返回上一层" class="rv-drill-back" disabled=""/);
    expect(html).toContain("<strong aria-current=\"page\">tokenizeLines</strong>");
    expect(html).toContain('<span class="rv-def-peek-dir"><bdi>apps/web/src/views/review/</bdi></span><span class="rv-def-peek-file">syntax.ts:212</span>');
    expect(html).toContain("function tokenizeLines(…)");
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("在 diff 中打开");
    expect(html).toContain('aria-label="复制路径：apps/web/src/views/review/syntax.ts:212"');
    expect(html).toContain('role="separator"');
  });

  it("after a drill: the breadcrumb, a live 「←」 and the level's name", () => {
    const html = render({ trail: ["0"], def: symbols["0"]!.def });
    expect(html).toContain('aria-label="SyntaxSpan 的定义"');
    expect(html).toMatch(/<button aria-label="返回上一层" class="rv-drill-back" type="button">/);
    expect(html).toContain("tokenizeLines</button>");
    expect(html).toContain("<strong aria-current=\"page\">SyntaxSpan</strong>");
  });

  it("a gap shows 展开到此处 with the range it will read and the 未改动 tag; a dependency says where it comes from", () => {
    const gap = render({ target: { kind: "gap", fileId: "f1", line: 26, path: "a.ts", url: "https://g" }, def: { path: "a.ts", line: 26, fileId: "f1", startLine: 25, endLine: 30 } });
    expect(gap).toContain("展开到此处");
    expect(gap).toContain("将展开 L20–L35");
    expect(gap).toContain("未改动");
    expect(gap).toContain("在 GitLab 打开 ↗");
    const dep = render({ target: { kind: "external", name: "@shikijs/types@4.4.3" }, def: { path: "dist/index.d.mts", line: 238, external: "@shikijs/types@4.4.3" } });
    expect(dep).toContain('<span class="rv-def-peek-pkg" title="来自依赖 @shikijs/types@4.4.3">@shikijs/types@4.4.3</span>');
    expect(dep).toContain('<span class="rv-def-peek-file">index.d.mts:238</span>');
    expect(dep).not.toContain("在 diff 中打开");
  });

  it("the slot row spans the table under the token's row", () => {
    expect(renderToStaticMarkup(createElement("table", null, createElement("tbody", null, createElement(PeekSlotRow, { rowId: "rv-row-h1-n12", colSpan: 6 }))))).toContain(
      '<td class="rv-def-peek-slot" colSpan="6" id="rv-row-h1-n12-peek"></td>',
    );
    expect(PEEK_MAX_LINE_CHARS).toBe(2000);
  });
});
