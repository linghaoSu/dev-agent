import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

import type { DiffFile, DiffHunk, NormalizedUnit, ReviewViewHoverSummary, ReviewViewResponse } from "../packages/shared/src/index.ts";

import { fileFetcher } from "../apps/web/src/views/review/hooks.ts";
import {
  cardPosition,
  changedRanges,
  currentHover,
  isHistoricalView,
  showsHistoricalHoverLine,
  definitionTarget,
  diagnosticsByLine,
  docParts,
  hoverActive,
  hoverNotice,
  hoverToolbarState,
  lineRuns,
  overviewDiagnostics,
  hoverTurnedFinal,
  reconcileHover,
  sourceLabel,
  tokensByLine,
  type DefinitionContext,
} from "../apps/web/src/views/review/hover.ts";
import { devHoverFile, devHoverView } from "../apps/web/src/views/review/dev-hover-fixture.ts";
import { HistoricalHoverLine, HoverNoticeLine, HoverToolbarStatus, NewDiagnosticsSection } from "../apps/web/src/views/review/HoverViews.tsx";
import { fileLineCount, mapSyntax, plainSyntax, rowSyntax, sideTexts, spansOfTokens, syntaxLanguage, syntaxSegments, SYNTAX_MAX_LINES } from "../apps/web/src/views/review/syntax.ts";

// React lives in the web workspace only; a root-level import would rely on
// accidental hoisting and break on a clean install.
const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

const token = (line: number, col: number, len: number, extra: Record<string, unknown> = {}) => ({ line, col, len, hover: "x", ...extra });

/** Flattens runs back to `[token?, text]` for readable expectations. */
function shape(runs: ReturnType<typeof lineRuns>) {
  return runs.map((run) => ({ token: run.token, diagnostic: run.diagnostic, text: run.pieces.map((piece) => piece.text).join("") }));
}

describe("§18.8 line runs: tokens, inline diff, squiggles (over the syntax colours)", () => {
  const text = "const scope = shallowRef<Scope>();";

  it("cuts a line at every layer boundary and keeps a token's pieces in one run", () => {
    const runs = lineRuns(text, {
      tokens: [{ token: token(1, 7, 5), index: 3 }, { token: token(1, 15, 10), index: 4 }],
      changed: [[0, 3]],
    });
    expect(shape(runs)).toEqual([
      { token: undefined, diagnostic: undefined, text: "const " },
      { token: 3, diagnostic: undefined, text: "scope" },
      { token: undefined, diagnostic: undefined, text: " = " },
      { token: 4, diagnostic: undefined, text: "shallowRef" },
      { token: undefined, diagnostic: undefined, text: "<Scope>();" },
    ]);
    expect(runs[0]!.pieces).toEqual([
      { start: 0, end: 3, text: "con", changed: true },
      { start: 3, end: 6, text: "st ", changed: false },
    ]);
    expect(runs[3]!.pieces).toEqual([{ start: 14, end: 24, text: "shallowRef", changed: false }]);
    expect(runs.map((run) => run.pieces.map((piece) => piece.text).join("")).join("")).toBe(text);
  });

  it("splits a token that an inline-diff mark only partly covers, marks only the covered part", () => {
    const runs = lineRuns("return permissions.has(x);", {
      tokens: [{ token: token(1, 8, 11), index: 0 }],
      changed: [[14, 23]],
    });
    const tokenRun = runs.find((run) => run.token === 0)!;
    expect(tokenRun.pieces).toEqual([
      { start: 7, end: 14, text: "permiss", changed: false },
      { start: 14, end: 18, text: "ions", changed: true },
    ]);
    expect(runs.at(-1)!.pieces).toEqual([
      { start: 18, end: 23, text: ".has(", changed: true },
      { start: 23, end: 26, text: "x);", changed: false },
    ]);
  });

  it("squiggles plain text itself, and a token as a whole", () => {
    const line = "  && canUseFeatureRoute(route, lookupStore.demoOptions)";
    const name = "demoOptions";
    const runs = lineRuns(line, {
      tokens: [{ token: token(22, line.indexOf(name) + 1, name.length), index: 7 }],
      diagnostics: [{ line: 22, col: line.indexOf("lookupStore") + 1, len: "lookupStore.demoOptions".length, severity: "error", message: "m", source: "vue-tsc", code: "TS2345" }],
    });
    expect(shape(runs)).toEqual([
      { token: undefined, diagnostic: undefined, text: "  && canUseFeatureRoute(route, lookupStore." },
      { token: 7, diagnostic: "error", text: "demoOptions" },
      { token: undefined, diagnostic: undefined, text: ")" },
    ]);
    const plain = runs[0]!.pieces;
    expect(plain.map((piece) => [piece.text, piece.diagnostic])).toEqual([
      ["  && canUseFeatureRoute(route, ", undefined],
      ["lookupStore.", "error"],
    ]);
  });

  it("draws no squiggle without a column or length, and drops a token overlapping an earlier one", () => {
    const runs = lineRuns("abc def", {
      tokens: [{ token: token(1, 1, 3), index: 0 }, { token: token(1, 2, 4), index: 1 }],
      diagnostics: [{ line: 1, severity: "warning", message: "m", source: "tsc" }, { line: 1, col: 5, severity: "warning", message: "m", source: "tsc" }],
    });
    expect(shape(runs)).toEqual([
      { token: 0, diagnostic: undefined, text: "abc" },
      { token: undefined, diagnostic: undefined, text: " def" },
    ]);
    expect(runs[1]!.pieces.every((piece) => piece.diagnostic === undefined)).toBe(true);
  });

  it("renders only from `from` on (a reindented row's code after its indentation), clipping ranges", () => {
    const runs = lineRuns("    foo(bar)", { tokens: [{ token: token(1, 5, 3), index: 0 }, { token: token(1, 9, 3), index: 1 }], changed: [[0, 6]] }, 4);
    expect(shape(runs).map((run) => run.text)).toEqual(["foo", "(", "bar", ")"]);
    expect(runs[0]!.pieces.map((piece) => [piece.start, piece.end, piece.changed])).toEqual([
      [4, 6, true],
      [6, 7, false],
    ]);
    expect(lineRuns("abc", {}, 3)).toEqual([]);
    expect(lineRuns("tok", { tokens: [{ token: token(1, 2, 50), index: 0 }] }).map((run) => run.pieces[0]!.text)).toEqual(["t", "ok"]);
  });

  it("turns inline-diff segments into changed ranges", () => {
    expect(changedRanges([{ text: "a ", changed: false }, { text: "bc", changed: true }, { text: "", changed: true }, { text: "d", changed: true }])).toEqual([
      [2, 4],
      [4, 5],
    ]);
  });

  it("indexes tokens and diagnostics by line, tokens by column, errors first", () => {
    const tokens = tokensByLine({ tokens: [token(3, 9, 1), token(3, 2, 1), token(5, 1, 1)], diagnostics: [] });
    expect(tokens.get(3)!.map((entry) => [entry.index, entry.token.col])).toEqual([
      [1, 2],
      [0, 9],
    ]);
    const diagnostics = diagnosticsByLine({
      tokens: [],
      diagnostics: [
        { line: 4, severity: "warning", message: "w", source: "tsc" },
        { line: 4, severity: "error", message: "e", source: "tsc" },
      ],
    });
    expect(diagnostics.get(4)!.map((entry) => entry.severity)).toEqual(["error", "warning"]);
    expect(tokensByLine(undefined).size).toBe(0);
  });
});

describe("§18.8「跳到定义」targets", () => {
  const hunk = (hunkId: string, newStart: number, newLines: number) => ({ hunkId, newStart, newLines, oldStart: 1, oldLines: 0, header: "" }) as DiffHunk;
  const files = [
    { fileId: "f54", hunks: [hunk("f54.h1", 1, 90)] },
    { fileId: "f26", hunks: [hunk("f26.h1", 1, 25), hunk("f26.h2", 40, 5)] },
  ];
  const unitByHunkId = new Map<string, Pick<NormalizedUnit, "unitId" | "placeholder">>([
    ["f54.h1", { unitId: "g1.u1" }],
    ["f26.h1", { unitId: "g1.u2" }],
    ["f26.h2", { unitId: "g1.p1", placeholder: true }],
  ]);
  const context: DefinitionContext = { fileId: "f54", line: 8, ownerUnitId: "g1.u1", files, unitByHunkId, projectUrl: "https://gitlab.example.com/demo/sample-console", headSha: "16a8857a" };

  it("reads「定义在此处」on the defining line itself", () => {
    expect(definitionTarget({ fileId: "f54", path: "src/a.ts", line: 8 }, context)).toEqual({ kind: "here" });
  });

  it("names the dependency and never links it", () => {
    expect(definitionTarget({ path: "dist/src/demo/part-9.ts", line: 1, external: "@vue/reactivity@3.3.13", fileId: "f54" }, context)).toEqual({ kind: "external", name: "@vue/reactivity@3.3.13" });
  });

  it("jumps to the hunk showing the line, naming its unit only when another real unit owns it", () => {
    expect(definitionTarget({ fileId: "f26", path: "src/router/permission.ts", line: 22 }, context)).toEqual({
      kind: "diff",
      fileId: "f26",
      hunkId: "f26.h1",
      line: 22,
      path: "src/router/permission.ts",
      unitId: "g1.u2",
    });
    expect(definitionTarget({ fileId: "f54", path: "src/a.ts", line: 19 }, context)).toEqual({ kind: "diff", fileId: "f54", hunkId: "f54.h1", line: 19, path: "src/a.ts" });
    // A placeholder (§17.1 整理中) is not a unit to name.
    expect(definitionTarget({ fileId: "f26", path: "src/router/permission.ts", line: 41 }, context)).toMatchObject({ kind: "diff", hunkId: "f26.h2" });
    expect(definitionTarget({ fileId: "f26", path: "src/router/permission.ts", line: 41 }, context)).not.toHaveProperty("unitId");
  });

  it("§18.8.14: a diff file's line no hunk shows is a gap to expand (GitLab as fallback); a file outside the diff goes to GitLab at headSha", () => {
    expect(definitionTarget({ fileId: "f26", path: "src/router/permission.ts", line: 30 }, context)).toEqual({
      kind: "gap",
      fileId: "f26",
      url: "https://gitlab.example.com/demo/sample-console/-/blob/16a8857a/src/router/permission.ts#L30",
      path: "src/router/permission.ts",
      line: 30,
    });
    expect(definitionTarget({ path: "src/apps/ws/use Workspace.ts", line: 24 }, context)).toMatchObject({ kind: "gitlab", url: expect.stringContaining("/src/apps/ws/use%20Workspace.ts#L24") });
    expect(definitionTarget(undefined, context)).toBeNull();
    expect(definitionTarget({ path: "a.ts", line: 1 }, { ...context, projectUrl: "" })).toBeNull();
  });
});

function summary(overrides: Partial<ReviewViewHoverSummary> = {}): ReviewViewHoverSummary {
  return {
    status: "ready",
    source: { ts: { tool: "typescript", version: "5.9.3" }, vue: { tool: "vue-tsc", version: "2.0.21" } },
    headSha: "ab123cd000000000000000000000000000000003",
    newDiagnostics: 0,
    newDiagnosticsOutsideDiff: 0,
    diagnostics: [],
    outsideDiffDiagnostics: [],
    unindexedFiles: [],
    indexedFileIds: [],
    updatedAt: "2026-11-10T08:00:00.000Z",
    ...overrides,
  };
}

describe("§18.8 states", () => {
  const pending = summary({ status: "pending", updatedAt: "t0" });
  const ready = summary({ updatedAt: "t1" });

  it("holds a pending index that turned final until「刷新」, takes anything else as it comes", () => {
    expect(reconcileHover(undefined, pending)).toBe(pending);
    const pending2 = { ...pending, updatedAt: "t0b" };
    expect(reconcileHover(pending, pending2)).toBe(pending2);
    expect(reconcileHover(pending, ready)).toBe(pending);
    expect(reconcileHover(undefined, ready)).toBe(ready);
    expect(reconcileHover(ready, undefined)).toBe(ready);
    expect(reconcileHover(ready, summary({ updatedAt: "t2" }))).toBe(ready);
  });

  it("drops cached file responses when the applied index turns final, whichever page applied it", () => {
    // A file fetched while pending was answered without its slice; the overview applies the final index on its own.
    expect(hoverTurnedFinal(pending, ready)).toBe(true);
    expect(hoverTurnedFinal(undefined, ready)).toBe(true);
    expect(hoverTurnedFinal(pending, { ...pending, updatedAt: "t0b" })).toBe(false);
    expect(hoverTurnedFinal(ready, summary({ updatedAt: "t2" }))).toBe(false);
    expect(hoverTurnedFinal(ready, undefined)).toBe(false);
  });

  it("§18.8.5 says「生成中，稍后刷新页面即可查看 · 刷新」while pending, never「不可用」or「下次生成可用」", () => {
    const pendingHtml = renderToStaticMarkup(createElement(HoverToolbarStatus, { state: hoverToolbarState(pending, pending), onRefresh: () => undefined }));
    expect(pendingHtml).toContain("类型信息生成中，稍后刷新页面即可查看");
    expect(pendingHtml).toContain(">刷新</button>");
    expect(pendingHtml).not.toMatch(/不可用|下次生成/);
    const readyHtml = renderToStaticMarkup(createElement(HoverToolbarStatus, { state: hoverToolbarState(pending, ready), onRefresh: () => undefined }));
    expect(readyHtml).toContain("类型信息已就绪");
    // A pending index draws no notice line; only real failures say「类型信息不可用：<原因>」.
    expect(hoverNotice(pending)).toBeNull();
    expect(hoverNotice(summary({ status: "unavailable", reason: "依赖安装失败：ERR_PNPM_FETCH_404" }))?.text).toBe("类型信息不可用：依赖安装失败：ERR_PNPM_FETCH_404");
  });

  it("does not poll for a pending hover index (§18.8.5), only for a generating view", () => {
    const page = readFileSync(new URL("../apps/web/src/views/review/ReviewViewPage.tsx", import.meta.url), "utf8");
    const body = /function needsPolling[^{]*\{([^}]*)\}/.exec(page)?.[1] ?? "";
    expect(body).toContain("GENERATING");
    expect(body).not.toContain("hover");
  });

  it("says pending while pending,「已就绪 · 刷新」once the latest fetch is final, nothing after", () => {
    expect(hoverToolbarState(pending, pending)).toEqual({ kind: "pending" });
    expect(hoverToolbarState(pending, ready)).toEqual({ kind: "refresh" });
    expect(hoverToolbarState(ready, ready)).toBeNull();
    expect(hoverToolbarState(undefined, undefined)).toBeNull();
    expect(hoverActive(pending)).toBe(false);
    expect(hoverActive(ready)).toBe(true);
    expect(hoverActive(summary({ status: "partial" }))).toBe(true);
    expect(hoverActive(summary({ status: "unavailable" }))).toBe(false);
  });

  it("words unavailable and partial with their reason, keeping a long reason for「查看完整原因」", () => {
    expect(hoverNotice(summary({ status: "unavailable", reason: "没有 tsconfig.json" }))).toEqual({ kind: "unavailable", text: "类型信息不可用：没有 tsconfig.json", files: [] });
    const long = "依赖安装失败：pnpm install 退出码 1（ERR_PNPM_FETCH_401 GET https://registry.example.com/@example-ui%2Fextend: Unauthorized）";
    const notice = hoverNotice(summary({ status: "unavailable", reason: long }))!;
    expect(notice.text).toBe("类型信息不可用：依赖安装失败");
    expect(notice.detail).toBe(long);
    const uncategorized = "x".repeat(70);
    expect(hoverNotice(summary({ status: "unavailable", reason: uncategorized }))!.text).toBe(`类型信息不可用：${"x".repeat(59)}…`);
    expect(hoverNotice(summary({ status: "unavailable" }))!.text).toBe("类型信息不可用：原因未知");
    const partial = hoverNotice(summary({ status: "partial", reason: "索引超过 5 MB 上限", unindexedFiles: [{ fileId: "f8", path: "src/a.vue", reason: "超出上限" }] }))!;
    expect(partial).toEqual({ kind: "partial", text: "类型信息部分可用：索引超过 5 MB 上限", files: [{ path: "src/a.vue", reason: "超出上限" }] });
    expect(hoverNotice(ready)).toBeNull();
    expect(hoverNotice(pending)).toBeNull();
    expect(hoverNotice(undefined)).toBeNull();
  });

  it("labels the source per language as `tool @ short sha`, full version for the tooltip", () => {
    expect(sourceLabel(ready, "src/a.ts")).toEqual({ label: "typescript @ ab123cd", full: "typescript 5.9.3" });
    expect(sourceLabel(ready, "src/A.vue")).toEqual({ label: "vue-tsc @ ab123cd", full: "vue-tsc 2.0.21" });
    expect(sourceLabel(summary({ source: { ts: { tool: "typescript", version: "5.9.3" } } }), "src/A.vue")!.label).toBe("typescript @ ab123cd");
    expect(sourceLabel(summary({ source: {} }), "a.ts")).toBeNull();
  });

  it("splits a doc sentence into text and `code`", () => {
    expect(docParts("Use `demoRef()` for the sample.")).toEqual([
      { text: "Use ", code: false },
      { text: "demoRef()", code: true },
      { text: " for the sample.", code: false },
    ]);
  });

  it("places the card below the token, above it when there is no room, inside the viewport", () => {
    const viewport = { width: 1440, top: 100, bottom: 872 };
    expect(cardPosition({ left: 500, top: 300, bottom: 320 }, 560, 200, viewport)).toEqual({ left: 500, top: 325, width: 560, flipped: false });
    expect(cardPosition({ left: 500, top: 760, bottom: 780 }, 560, 200, viewport)).toMatchObject({ top: 555, flipped: true });
    expect(cardPosition({ left: 1400, top: 300, bottom: 320 }, 560, 200, viewport).left).toBe(1440 - 280 - 12);
  });
});

describe("§18.8.3 historical views keep no type assistance", () => {
  const withDiagnostics = summary({
    newDiagnostics: 1,
    indexedFileIds: ["f1"],
    diagnostics: [{ fileId: "f1", path: "a.ts", line: 1, severity: "error", code: "TS2322", source: "tsc", message: "boom" }],
  });
  const files = [{ fileId: "f1", newPath: "a.ts", hunks: [{ hunkId: "f1.h1", newStart: 1, newLines: 1, oldStart: 0, oldLines: 0, header: "" } as DiffHunk] }] as unknown as DiffFile[];
  const index = { unitByHunkId: new Map() } as never;

  it.each([
    ["SUPERSEDED", false],
    ["CLOSED", false],
    // A READY view whose newer version is READY too (its SUPERSEDED not yet written).
    ["READY", true],
  ] as const)("a %s view (newer: %s) draws no underline, card, new diagnostics or「生成中」", (status, hasNewer) => {
    const view = { status, hasNewer };
    expect(isHistoricalView(view)).toBe(true);
    for (const held of [withDiagnostics, summary({ status: "pending" }), summary({ status: "unavailable", reason: "超时" })]) {
      const shown = currentHover(view, held);
      expect(shown).toBeUndefined();
      // No underline / card: nothing is active, so no file slice is ever fetched.
      expect(hoverActive(shown)).toBe(false);
      // No 「类型信息生成中」 or 「已就绪 · 刷新」, and no 「不可用」 line either.
      expect(hoverToolbarState(shown, currentHover(view, held))).toBeNull();
      expect(renderToStaticMarkup(createElement(HoverNoticeLine, { summary: shown }))).toBe("");
      expect(renderToStaticMarkup(createElement(NewDiagnosticsSection, { summary: shown, files, index, depth: "" }))).toBe("");
    }
  });

  it("the current view keeps everything as before", () => {
    for (const status of ["GENERATING", "READY"] as const) {
      const view = { status, hasNewer: false };
      expect(isHistoricalView(view)).toBe(false);
      expect(currentHover(view, withDiagnostics)).toBe(withDiagnostics);
      expect(showsHistoricalHoverLine(view, files)).toBe(false);
    }
    expect(hoverActive(currentHover({ status: "READY", hasNewer: false }, withDiagnostics))).toBe(true);
  });

  it("says only「历史版本不提供类型信息」, in the type notice's quiet style, and only when the diff has code types would cover", () => {
    const html = renderToStaticMarkup(createElement(HistoricalHoverLine));
    expect(html).toContain('class="rv-type-notice rv-type-notice-historical"');
    expect(html).toContain("历史版本不提供类型信息");
    expect(html).not.toMatch(/生成中|不可用|刷新/);
    expect(showsHistoricalHoverLine({ status: "SUPERSEDED", hasNewer: true }, files)).toBe(true);
    expect(showsHistoricalHoverLine({ status: "CLOSED", hasNewer: false }, [{ newPath: "README.md" }, { newPath: null }])).toBe(false);
  });

  it("the page gates the response and what it holds alike, so a view turning historical while open drops its types too", () => {
    const page = readFileSync(new URL("../apps/web/src/views/review/ReviewViewPage.tsx", import.meta.url), "utf8");
    // Only a newer READY view makes this one historical; a generating / failed / skipped one does not.
    expect(page).toContain('const hoverView = { status: view.status, hasNewer: data.newer?.status === "READY" };');
    expect(page).toContain("const latestHover = currentHover(hoverView, data.hover);");
    expect(page).toContain("const appliedHover = currentHover(hoverView, heldHover);");
    // Past the gate nothing reads the raw response.
    expect(page.split("const latestHover = currentHover(hoverView, data.hover);")[1]).not.toContain("data.hover");
  });

  it("the C2 compare page (§15.3.4) draws no type information of either version", () => {
    const compare = readFileSync(new URL("../apps/web/src/views/review/CompareViews.tsx", import.meta.url), "utf8");
    expect(compare).not.toMatch(/HoverViews|from "\.\/hover\.ts"|\.hover\b|类型信息/);
  });
});

describe("§18.8 overview: 本次新增 N 个编译问题", () => {
  it("groups by file and finds the hunk and unit each diagnostic jumps to", () => {
    const files = [{ fileId: "f18", hunks: [{ hunkId: "f18.h1", newStart: 1, newLines: 39, oldStart: 0, oldLines: 0, header: "" } as DiffHunk] }];
    const groups = overviewDiagnostics(
      summary({
        diagnostics: [
          { fileId: "f18", path: "Guard.vue", line: 22, severity: "error", code: "TS2345", source: "vue-tsc", message: "Argument…\n  Type…" },
          { fileId: "f18", path: "Guard.vue", line: 80, severity: "warning", source: "vue-tsc", message: "outside any hunk" },
        ],
      }),
      files,
      new Map([["f18.h1", { unitId: "g1.u4" }]]),
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]!.items.map((item) => [item.hunkId, item.unitId, item.firstLine])).toEqual([
      ["f18.h1", "g1.u4", "Argument…"],
      [null, null, "outside any hunk"],
    ]);
  });
});

describe("§18.8 diff syntax colours", () => {
  it("chooses the grammar by extension, Vue with `vue`, plain for unknown ones", () => {
    expect(syntaxLanguage("src/a/Guard.vue")).toBe("vue");
    expect(syntaxLanguage("src/use.ts")).toBe("typescript");
    expect(syntaxLanguage("src/App.tsx")).toBe("tsx");
    expect(syntaxLanguage("cmd/main.go")).toBe("go");
    expect(syntaxLanguage("docker/Dockerfile")).toBe("dockerfile");
    expect(syntaxLanguage("src/lib.rs")).toBeUndefined();
    expect(syntaxLanguage("Makefile")).toBeUndefined();
  });

  it("highlights each side as one text across hunks and maps colours back to every row", () => {
    const hunks = [
      { hunkId: "h1", lines: [{ kind: "context", text: "a", oldLine: 1, newLine: 1 }, { kind: "del", text: "b", oldLine: 2 }, { kind: "add", text: "B", newLine: 2 }] },
      { hunkId: "h2", lines: [{ kind: "add", text: "C", newLine: 9 }, { kind: "context", text: "d", oldLine: 9, newLine: 10 }] },
    ] as unknown as DiffHunk[];
    const texts = sideTexts(hunks);
    expect(texts.newLines).toEqual(["a", "B", "C", "d"]);
    expect(texts.oldLines).toEqual(["a", "b", "d"]);
    const span = (kind: "keyword" | "string") => [{ start: 0, end: 1, kind }];
    const syntax = mapSyntax(texts, [span("keyword"), [], span("string"), span("keyword")], [span("string"), span("string"), span("string")]);
    expect(syntax.get("h1")).toEqual([span("keyword"), span("string"), null]);
    expect(syntax.get("h2")).toEqual([span("string"), span("keyword")]);
    expect(rowSyntax(syntax, "h1", 0, hunks[0]!.lines![0]!)).toEqual(span("keyword"));
    expect(rowSyntax(null, "h1", 0, { kind: "add", text: "// note", newLine: 1 })).toEqual([{ start: 0, end: 7, kind: "plain-comment" }]);
    expect(fileLineCount(hunks)).toBe(5);
    expect(SYNTAX_MAX_LINES).toBe(3000);
  });

  it("reads Shiki's tokens back as kinds through the theme's sentinel colours", () => {
    expect(
      spansOfTokens([
        { content: "const", color: "#000001" },
        { content: " ", color: "#010101" },
        { content: "x", color: "#010101" },
        { content: " = ", color: "#000007" },
        { content: "'a'", color: "#000004" },
        { content: ";", color: "#000007" },
        { content: "", color: "#000001" },
      ]),
    ).toEqual([
      { start: 0, end: 5, kind: "keyword" },
      { start: 7, end: 10, kind: "punctuation" },
      { start: 10, end: 13, kind: "string" },
      { start: 13, end: 14, kind: "punctuation" },
    ]);
    expect(spansOfTokens([{ content: "T", color: "#00000A" }, { content: "y", color: "#000002" }])).toEqual([{ start: 1, end: 2, kind: "type" }]);
    expect(plainSyntax("return x")).toEqual([{ start: 0, end: 6, kind: "plain-keyword" }]);
  });

  it("cuts a slice of a line at its spans (what HighlightedLine draws under each diff layer)", () => {
    const spans = [{ start: 0, end: 5, kind: "keyword" as const }, { start: 14, end: 24, kind: "function" as const }];
    const text = "const scope = shallowRef<Scope>();";
    expect(syntaxSegments(text, spans)).toEqual([
      { text: "const", kind: "keyword" },
      { text: " scope = " },
      { text: "shallowRef", kind: "function" },
      { text: "<Scope>();" },
    ]);
    expect(syntaxSegments(text, spans, 3, 17)).toEqual([{ text: "st", kind: "keyword" }, { text: " scope = " }, { text: "sha", kind: "function" }]);
    expect(syntaxSegments(text, [], 6, 11)).toEqual([{ text: "scope" }]);
  });
});

describe("§18.8 one request per file for lines and hover", () => {
  it("shares a file's request, forgets a failed one, starts over on invalidate", async () => {
    let calls = 0;
    let fail = true;
    const fetcher = fileFetcher({
      file: async (fileId) => {
        calls += 1;
        if (fail) {
          fail = false;
          throw new Error("502");
        }
        return { fileId, hunks: [] };
      },
    });
    await expect(fetcher.file("f1")).rejects.toThrow("502");
    await Promise.resolve();
    const [first, second] = await Promise.all([fetcher.file("f1"), fetcher.file("f1")]);
    expect(first).toBe(second);
    expect(calls).toBe(2);
    fetcher.invalidate();
    await fetcher.file("f1");
    expect(calls).toBe(3);
  });
});

describe("§18.8 dev fixture (the ordered sample)", () => {
  const order = JSON.parse(readFileSync(new URL("../apps/web/src/views/review/fixtures/readability-order.json", import.meta.url), "utf8")) as ReviewViewResponse;

  it("puts every token and squiggle on an identifier of its line", () => {
    const view = devHoverView("sample-hover", structuredClone(order));
    for (const fileId of view.hover!.indexedFileIds) {
      const file = view.diff!.files.find((candidate) => candidate.fileId === fileId) as DiffFile;
      const slice = devHoverFile("sample-hover", file).hover!;
      const lines = new Map(file.hunks.flatMap((hunk) => hunk.lines ?? []).filter((line) => line.kind !== "del").map((line) => [line.newLine!, line.text]));
      for (const entry of slice.tokens) {
        expect(lines.get(entry.line)!.slice(entry.col - 1, entry.col - 1 + entry.len), `${fileId} L${entry.line}`).toMatch(/^[A-Za-z_$][\w$]*$/);
      }
      for (const diagnostic of slice.diagnostics) {
        expect(lines.get(diagnostic.line)!.length).toBeGreaterThanOrEqual(diagnostic.col! - 1 + diagnostic.len!);
      }
    }
    expect(view.hover!.newDiagnostics).toBe(view.hover!.diagnostics.length + view.hover!.newDiagnosticsOutsideDiff);
  });

  it("omits lines in the lazy sample and leaves the slice out while pending", () => {
    const lazy = devHoverView("sample-hover-lazy", structuredClone(order));
    expect(lazy.diffLinesOmitted).toBe(true);
    expect(lazy.diff!.files.every((file) => file.hunks.every((hunk) => hunk.lines === undefined))).toBe(true);
    const pending = devHoverView("sample-hover-pending", structuredClone(order));
    expect(pending.hover!.status).toBe("pending");
    expect(devHoverFile("sample-hover-pending", pending.diff!.files.find((file) => file.fileId === "f54")!).hover).toBeUndefined();
  });
});
