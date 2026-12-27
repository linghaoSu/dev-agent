import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

import type { ReviewViewReferences } from "../packages/shared/src/index.ts";

import { DefinitionPeek } from "../apps/web/src/views/review/DefinitionPeek.tsx";
import { OndemandNote, ReferencesPane, type ReferencesState } from "../apps/web/src/views/review/ReferencesPeek.tsx";
import { getReviewViewDefinition, getReviewViewReferences, getReviewViewReferenceSource } from "../apps/web/src/api.ts";
import {
  PeekCache,
  initialReference,
  initiallyCollapsed,
  referencePollDelay,
  referenceSourceCacheKey,
  referenceTextParts,
  referencesCacheKey,
  referencesNoneText,
  referencesSummary,
  referencesTabLabel,
  splitPath,
  visibleReferences,
} from "../apps/web/src/views/review/peek.ts";

// React lives in the web workspace only (see ui-review-view-hover.test.ts).
const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

/** §18.8.18 the peek's「引用」tab: what it asks for, which place it opens on, and what it draws. */

const answer = (over: Partial<ReviewViewReferences> = {}): ReviewViewReferences => ({
  status: "ready",
  source: "precise",
  tool: "TypeScript 5.9.3",
  total: 5,
  listed: 5,
  changed: 2,
  files: [
    {
      path: "apps/server/src/http/review-view-comments.ts",
      fileId: "f2",
      refs: [
        { id: 0, line: 34, col: 10, len: 16, text: 'import { currentViewCheck } from "../review-view-hover.ts";', textCol: 9, where: "outside" },
        { id: 1, line: 614, col: 15, len: 16, text: "if (await currentViewCheck(store, ctx.view)) return;", textCol: 10, where: "changed", hunkId: "f2.h1" },
      ],
    },
    {
      path: "apps/server/src/review-view-hover.ts",
      fileId: "f1",
      refs: [
        { id: 2, line: 307, col: 15, len: 16, text: "if (await currentViewCheck(deps.store, input.viewId)) {", textCol: 10, where: "changed", hunkId: "f1.h1" },
        { id: 3, line: 517, col: 23, len: 16, text: "const stale = await currentViewCheck(deps.store, input.viewId);", textCol: 20, where: "diff", hunkId: "f1.h2" },
      ],
    },
    { path: "apps/server/src/http/review-views.ts", refs: [{ id: 4, line: 214, col: 27, len: 16, text: "current = !(await currentViewCheck(store, found));", textCol: 18, write: true, in: "registerReviewViewRoutes", where: "outside" }] },
  ],
  ...over,
});

describe("§18.8.18 the「引用」tab's pure parts", () => {
  it("labels the tab with the count once known, and sums up the list", () => {
    expect(referencesTabLabel(null)).toBe("引用");
    expect(referencesTabLabel(answer())).toBe("引用 5");
    expect(referencesTabLabel(answer({ status: "pending", source: undefined, total: 0, files: [] }))).toBe("引用");
    expect(referencesTabLabel(answer({ status: "pending", source: "index", total: 3 }))).toBe("引用 3");
    expect(referencesSummary(answer())).toBe("5 处 · 本次改动 2 处 · 3 个文件");
    expect(referencesSummary(answer({ changed: 0 }))).toBe("5 处 · 3 个文件");
  });

  it("opens on the first changed place that is not where the reader came from", () => {
    expect(initialReference(answer())).toBe(1);
    expect(initialReference(answer(), { path: "apps/server/src/http/review-view-comments.ts", line: 614 })).toBe(2);
    const onlyHere = answer({ files: [{ path: "a.ts", refs: [{ id: 0, line: 3, where: "changed" }] }] });
    expect(initialReference(onlyHere, { path: "a.ts", line: 3 })).toBe(0);
    expect(initialReference(answer({ files: [] }))).toBeUndefined();
  });

  it("lists visible places in order, skipping collapsed groups and, when asked, unchanged places", () => {
    expect(visibleReferences(answer(), new Set(), false).map((entry) => entry.place.id)).toEqual([0, 1, 2, 3, 4]);
    expect(visibleReferences(answer(), new Set(["apps/server/src/review-view-hover.ts"]), false).map((entry) => entry.place.id)).toEqual([0, 1, 4]);
    expect(visibleReferences(answer(), new Set(), true).map((entry) => entry.place.id)).toEqual([1, 2]);
  });

  it("opens every group, or only the first three past eight", () => {
    expect(initiallyCollapsed(answer()).size).toBe(0);
    const many = answer({ files: Array.from({ length: 9 }, (_, index) => ({ path: `f${index}.ts`, refs: [{ id: index, line: 1, where: "outside" as const }] })) });
    expect([...initiallyCollapsed(many)]).toEqual(["f3.ts", "f4.ts", "f5.ts", "f6.ts", "f7.ts", "f8.ts"]);
  });

  it("splits a row's text around the name, and a path into directory and file", () => {
    expect(referenceTextParts({ text: "if (await currentViewCheck(x))", textCol: 10, len: 16 })).toEqual({ before: "if (await ", name: "currentViewCheck", after: "(x))" });
    expect(referenceTextParts({ text: "abc" })).toEqual({ before: "abc", name: "", after: "" });
    expect(referenceTextParts({})).toBeUndefined();
    expect(splitPath("apps/server/src/a.ts")).toEqual({ dir: "apps/server/src/", base: "a.ts" });
    expect(splitPath("a.ts")).toEqual({ dir: "", base: "a.ts" });
  });

  it("asks a pending list again after 5 s, 7.5 s, then every 10 s; caches by level, previews by place and range", () => {
    expect([0, 1, 2, 3, 9].map(referencePollDelay)).toEqual([5_000, 7_500, 10_000, 10_000, 10_000]);
    const request = { fileId: "f1", side: "new" as const, token: 3 };
    expect(referencesCacheKey("v", request)).not.toBe(referencesCacheKey("v", { ...request, symbol: "s1" }));
    expect(referencesCacheKey("v", { ...request, start: 1, end: 9 })).toBe(referencesCacheKey("v", request));
    const place = { path: "src/a.ts", line: 4 };
    expect(referenceSourceCacheKey("v", { ...request, ...place })).not.toBe(referenceSourceCacheKey("v", { ...request, ...place, line: 5 }));
    expect(referenceSourceCacheKey("v", { ...request, ...place })).not.toBe(referenceSourceCacheKey("v", { ...request, ...place, path: "src/b.ts" }));
    expect(referenceSourceCacheKey("v", { ...request, ...place, start: 1, end: 9 })).not.toBe(referenceSourceCacheKey("v", { ...request, ...place }));
  });

  it("forgets one cached answer on demand (a pending list is read again)", async () => {
    const cache = new PeekCache<number>();
    let loads = 0;
    await cache.get("k", () => Promise.resolve(++loads));
    cache.forget("k");
    expect(await cache.get("k", () => Promise.resolve(++loads))).toBe(2);
  });

  it("words the empty block by reason", () => {
    expect(referencesNoneText(undefined, "已搜索 TypeScript 工程 apps/server")).toEqual({ title: "本仓库里没有找到其他使用处", detail: "已搜索 TypeScript 工程 apps/server" });
    expect(referencesNoneText("budget").title).toBe("这个符号的引用没有预先计算：超出预算");
    expect(referencesNoneText("too_many").title).toBe("这个符号在本仓库用得太多，未算完");
    expect(referencesNoneText("lib_global").title).toBe("标准库的全局符号不列引用");
    expect(referencesNoneText("not_indexed").title).toBe("这个符号的引用没有预先计算");
  });
});

describe("§18.8.18 the「引用」tab", () => {
  const ready = (value: ReviewViewReferences): ReferencesState => ({ state: "ready", answer: value, retry: () => undefined });
  const render = (state: ReferencesState, over: Record<string, unknown> = {}) =>
    renderToStaticMarkup(
      createElement(ReferencesPane, {
        state,
        height: 320,
        onRetry: () => undefined,
        load: () => new Promise(() => undefined),
        loadSource: () => new Promise(() => undefined),
        here: { path: "apps/server/src/review-view-hover.ts", line: 361 },
        placeTarget: (path: string, place: { line: number; where: string; hunkId?: string }) =>
          place.where === "outside"
            ? { kind: "gitlab", url: `https://gitlab/x/-/blob/h/${path}#L${place.line}`, path, line: place.line }
            : { kind: "diff", fileId: "f1", hunkId: place.hunkId ?? "h", line: place.line, path },
        onAction: () => undefined,
        ...over,
      }),
    );

  it("draws the summary, the tool, the groups (changed files first) with their chips, and the rows", () => {
    const html = render(ready(answer()));
    expect(html).toContain("5 处 · 本次改动 2 处 · 3 个文件");
    expect(html).toContain("只看本次改动");
    expect(html).toContain("TypeScript 5.9.3");
    const groups = [...html.matchAll(/<strong>([^<]+)<\/strong><span class="rv-refs-dir">([^<]*)<\/span>/g)].map((match) => match[2] + match[1]);
    expect(groups.slice(1)).toEqual(["apps/server/src/http/review-view-comments.ts", "apps/server/src/review-view-hover.ts", "apps/server/src/http/review-views.ts"]);
    expect(html).toContain('<span class="rv-refs-chip">本次改动 1</span>');
    expect(html).toContain("<mark>currentViewCheck</mark>");
    expect(html).toContain('<span class="rv-refs-where rv-changed">本次改动</span>');
    expect(html).toContain('<span class="rv-refs-where">diff 中</span>');
    // The write slot holds「写」only for a write; every row has the slot, so code starts line up.
    expect(html.match(/class="rv-refs-write"/g)).toHaveLength(5);
    expect(html).toContain('<span class="rv-refs-write" title="写入">写</span>');
    // The first changed place is selected and previewed, with「在 diff 中打开」.
    expect(html).toMatch(/aria-selected="true" class="rv-refs-row rv-selected" data-ref="apps\/server\/src\/http\/review-view-comments.ts:614:15"/);
    expect(html).toContain("review-view-comments.ts:614");
    expect(html).toContain("在 diff 中打开");
    expect(html).toContain("复制路径");
  });

  it("§18.8.18 an on-demand fallback that could not run: the reason and「稍后重试」, busy or unavailable alike", () => {
    for (const status of ["busy", "unavailable"] as const) {
      const html = render(ready({ status: "none", reason: "budget", total: 0, listed: 0, changed: 0, files: [], ondemand: { status, reason: "语言服务已退出" } }));
      expect(html, status).toContain("按需计算未能进行：语言服务已退出");
      expect(html, status).toContain("稍后重试");
    }
    // The button is the reader's retry.
    let retried = 0;
    const note = OndemandNote({ note: { status: "unavailable", reason: "x" }, onRetry: () => (retried += 1) }) as { props: { children: unknown[] } };
    const button = (note.props.children as Array<{ type?: unknown; props?: { onClick?: () => void } }>).find((child) => child?.type === "button");
    button!.props!.onClick!();
    expect(retried).toBe(1);
  });

  it("§18.8.18 a reader's retry asks the references route with retry=1; a plain read does not", async () => {
    const urls: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ status: "none", total: 0, listed: 0, changed: 0, files: [] }), { status: 200 });
    }) as typeof fetch;
    try {
      await getReviewViewReferences("v1", { fileId: "f1", side: "new", token: 3 });
      await getReviewViewReferences("v1", { fileId: "f1", side: "new", token: 3 }, true);
      const request = { fileId: "f2", side: "old" as const, token: 0, comparison: { fromSha: "a".repeat(40), toSha: "b".repeat(40) } };
      await getReviewViewDefinition("v1", request);
      await getReviewViewReferences("v1", request);
      await getReviewViewReferenceSource("v1", { ...request, path: "src/z.ts", line: 2 });
    } finally {
      globalThis.fetch = original;
    }
    expect(urls[0]).not.toContain("retry=1");
    expect(urls[1]).toContain("retry=1");
    for (const url of urls.slice(2)) {
      expect(url).toContain("fileId=f2&side=old&token=0");
      expect(url).toContain(`from=${"a".repeat(40)}&to=${"b".repeat(40)}`);
    }
  });

  it("a place outside the diff previews with「在 GitLab 打开 ↗」", () => {
    const html = render(ready(answer({ files: [answer().files[2]!], changed: 0, total: 1, listed: 1 })));
    expect(html).toContain("在 GitLab 打开 ↗");
    expect(html).toContain("https://gitlab/x/-/blob/h/apps/server/src/http/review-views.ts#L214");
  });

  it("says how many are not listed", () => {
    const html = render(ready(answer({ total: 237, listed: 5 })));
    expect(html).toContain("还有 232 处未列出（每个符号最多保存 5 处）");
  });

  it("a code-index answer: rows name the function they are in, with the source's caveat; pending says so on top", () => {
    const indexed = answer({
      source: "index",
      tool: undefined,
      files: [{ path: "src/a.ts", fileId: "f1", refs: [{ id: 0, line: 307, in: "computeAndStore", where: "changed", hunkId: "h" }, { id: 1, line: 3, where: "outside" }] }],
    });
    const html = render(ready(indexed));
    expect(html).toContain("在 computeAndStore 中");
    expect(html).toContain("（模块顶层）");
    expect(html).toContain("来自代码索引：按行列出，不含列号");
    const pending = render(ready({ ...indexed, status: "pending" }));
    expect(pending).toContain("引用生成中…");
    expect(pending).toContain("先显示代码索引的结果（按行，可能不全）");
  });

  it("nothing listed: one message block, no panes; pending, none by reason, unavailable, loading, error", () => {
    const none = render(ready(answer({ status: "none", reason: "budget", source: undefined, total: 0, listed: 0, changed: 0, files: [] })));
    expect(none).toContain("rv-refs-only-message");
    expect(none).toContain("这个符号的引用没有预先计算：超出预算");
    expect(none).not.toContain("rv-refs-preview");
    const empty = render(ready(answer({ total: 0, listed: 0, changed: 0, files: [], scope: "已搜索 TypeScript 工程 apps/server" })));
    expect(empty).toContain("本仓库里没有找到其他使用处");
    expect(empty).toContain("已搜索 TypeScript 工程 apps/server");
    const pending = render(ready(answer({ status: "pending", source: undefined, total: 0, listed: 0, changed: 0, files: [] })));
    expect(pending).toContain("引用生成中…");
    expect(pending).toContain("类型信息算完后自动换成精确结果");
    expect(render({ state: "unavailable", reason: "old_side", retry: () => undefined })).toContain("旧版本引用不可用");
    expect(render({ state: "unavailable", reason: "missing_index", retry: () => undefined })).toContain("此提交的引用不可用");
    expect(render(ready(answer({ side: "old", sha: "b".repeat(40) })))).toContain("原提交 bbbbbbbb");
    expect(render({ state: "loading", skeleton: true, retry: () => undefined })).toContain("正在读取引用");
    const error = render({ state: "error", message: "读取失败：网络错误", retry: () => undefined });
    expect(error).toContain("读取失败：网络错误");
    expect(error).toContain("重试");
  });
});

describe("§18.8.18 the peek's tabs", () => {
  const render = (over: Record<string, unknown> = {}) =>
    renderToStaticMarkup(
      createElement(DefinitionPeek, {
        name: "currentViewCheck",
        trail: [],
        symbols: {},
        def: { path: "apps/server/src/review-view-hover.ts", line: 125, fileId: "f1" },
        signature: "function currentViewCheck(…)",
        request: { fileId: "f1", side: "new", token: 3 },
        load: () => new Promise(() => undefined),
        target: { kind: "diff", fileId: "f1", hunkId: "h1", line: 125, path: "apps/server/src/review-view-hover.ts" },
        onLevel: () => undefined,
        onClose: () => undefined,
        onAction: () => undefined,
        ...over,
      }),
    );
  const references = {
    load: () => new Promise(() => undefined),
    loadSource: () => new Promise(() => undefined),
    placeTarget: () => null,
    onAction: () => undefined,
  };

  it("with references: 「定义」「引用」 tabs; the「引用」tab replaces the code and the action row", () => {
    const definition = render({ references });
    expect(definition).toContain('role="tablist"');
    expect(definition).toMatch(/aria-selected="true" class="rv-def-peek-tab"[^>]*>定义</);
    expect(definition).toContain(">引用</button>");
    expect(definition).toContain('aria-label="currentViewCheck 的定义"');
    expect(definition).toContain("rv-def-peek-actions");
    const tab = render({ references, tab: "references" });
    expect(tab).toContain('aria-label="currentViewCheck 的引用"');
    expect(tab).toMatch(/aria-selected="true" class="rv-def-peek-tab"[^>]*>引用</);
    expect(tab).toContain("正在读取引用");
    expect(tab).not.toContain("rv-def-peek-actions");
  });

  it("without references (a deleted line's token): no tabs, the definition only", () => {
    const html = render({ tab: "references" });
    expect(html).not.toContain('role="tablist"');
    expect(html).toContain('aria-label="currentViewCheck 的定义"');
  });
});
