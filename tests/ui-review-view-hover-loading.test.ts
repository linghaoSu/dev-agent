import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DiffFile, ReviewViewHoverFile, ReviewViewHoverSummary, ReviewViewResponse } from "../packages/shared/src/index.ts";

import {
  currentHover,
  lineRuns,
  parseProbe,
  probeAddress,
  probeApplies,
  probeCardState,
  probeRanges,
  probeSides,
  probePollDelay,
  probeToken,
} from "../apps/web/src/views/review/hover.ts";
import { devHoverFile, devHoverView } from "../apps/web/src/views/review/dev-hover-fixture.ts";
import { fileFetcher } from "../apps/web/src/views/review/hooks.ts";
import { PROBE_GENERATING_HINT, PROBE_GENERATING_TEXT, PROBE_LOADING_TEXT, ProbeCardBody, anchorAddress } from "../apps/web/src/views/review/HoverViews.tsx";

// React lives in the web workspace only (see ui-review-view-hover.test.ts).
const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

function summary(overrides: Partial<ReviewViewHoverSummary> = {}): ReviewViewHoverSummary {
  return {
    status: "ready",
    source: { ts: { tool: "typescript", version: "5.9.3" } },
    headSha: "0000000000000000000000000000000000000003",
    newDiagnostics: 0,
    newDiagnosticsOutsideDiff: 0,
    diagnostics: [],
    outsideDiffDiagnostics: [],
    unindexedFiles: [],
    indexedFileIds: ["f1"],
    updatedAt: "2026-11-11T08:00:00.000Z",
    oldSide: { status: "ready" },
    ...overrides,
  };
}

const tsFile = { fileId: "f1", newPath: "src/a.ts", oldPath: "src/a.ts" };
const slice: ReviewViewHoverFile = {
  tokens: [{ line: 12, col: 7, len: 5, hover: "const scope: Ref<Scope>" }],
  oldTokens: [{ line: 9, col: 3, len: 4, hover: "(property) wsId: string" }],
  diagnostics: [],
};
const pending = summary({ status: "pending", indexedFileIds: [], oldSide: undefined });
const ready = summary();

function shape(runs: ReturnType<typeof lineRuns>) {
  return runs.map((run) => ({ token: run.token, probe: run.probe ? run.probe.start : undefined, text: run.pieces.map((piece) => piece.text).join("") }));
}

describe("§18.8.4 which words open a loading card", () => {
  it("(a) a pending index: every TS / Vue / Go file, deleted lines too", () => {
    expect(probeSides(pending, tsFile, undefined)).toEqual({ new: true, old: true });
    expect(probeSides(pending, { fileId: "f2", newPath: "web/App.vue", oldPath: null }, undefined)).toEqual({ new: true, old: true });
    expect(probeSides(pending, { fileId: "f3", newPath: "cmd/main.go", oldPath: null }, undefined)).toEqual({ new: true, old: true });
    // Files types never cover: nothing to wait for.
    expect(probeSides(pending, { fileId: "f4", newPath: "README.md", oldPath: null }, undefined)).toEqual({ new: false, old: false });
  });

  it("(b) a final index: only an indexed file, only until its slice is here; deleted lines unless their side is absent or unavailable", () => {
    expect(probeSides(ready, tsFile, undefined)).toEqual({ new: true, old: true });
    expect(probeSides(ready, tsFile, slice)).toEqual({ new: false, old: false });
    expect(probeSides(summary({ indexedFileIds: [] }), tsFile, undefined)).toEqual({ new: false, old: false });
    expect(probeSides(summary({ oldSide: { status: "unavailable", reason: "x" } }), tsFile, undefined)).toEqual({ new: true, old: false });
    expect(probeSides(summary({ oldSide: undefined }), tsFile, undefined)).toEqual({ new: true, old: false });
    expect(probeSides(summary({ status: "partial", oldSide: { status: "partial" } }), tsFile, undefined)).toEqual({ new: true, old: true });
  });

  it("nothing for an unavailable index, without an index, or in a historical view (!210)", () => {
    expect(probeSides(summary({ status: "unavailable", reason: "依赖安装失败" }), tsFile, undefined)).toEqual({ new: false, old: false });
    expect(probeSides(undefined, tsFile, undefined)).toEqual({ new: false, old: false });
    for (const view of [
      { status: "SUPERSEDED", hasNewer: false },
      { status: "CLOSED", hasNewer: false },
      { status: "READY", hasNewer: true },
    ] as const) {
      for (const held of [pending, ready]) {
        const shown = currentHover(view, held);
        expect(probeSides(shown, tsFile, undefined)).toEqual({ new: false, old: false });
        expect(probeCardState(shown, "f1", undefined, undefined)).toEqual({ kind: "none" });
      }
    }
  });

  it("picks identifier-shaped words, never keywords, strings, comments or a number's tail", () => {
    const text = 'const scope = useScope("admin", 0x1f); // note';
    // No colours yet (or a file too big to colour): the keyword list alone.
    expect(probeRanges(text, null).map(([start, end]) => text.slice(start, end))).toEqual(["scope", "useScope", "admin", "note"]);
    // With colours: the string and the comment drop out too.
    const spans = [
      { start: 0, end: 5, kind: "keyword" as const },
      { start: 14, end: 22, kind: "function" as const },
      { start: 23, end: 30, kind: "string" as const },
      { start: 39, end: 46, kind: "comment" as const },
    ];
    expect(probeRanges(text, spans).map(([start, end]) => text.slice(start, end))).toEqual(["scope", "useScope"]);
  });

  it("draws loading words as their own runs, and real tokens win over them", () => {
    const text = "return scope.value";
    const probes = probeRanges(text, null);
    expect(shape(lineRuns(text, { probes }))).toEqual([
      { token: undefined, probe: undefined, text: "return " },
      { token: undefined, probe: 7, text: "scope" },
      { token: undefined, probe: undefined, text: "." },
      { token: undefined, probe: 13, text: "value" },
    ]);
    const runs = lineRuns(text, { probes, tokens: [{ token: { line: 1, col: 8, len: 5, hover: "x" }, index: 0 }] });
    expect(shape(runs)).toEqual([
      { token: undefined, probe: undefined, text: "return " },
      { token: 0, probe: undefined, text: "scope" },
      { token: undefined, probe: undefined, text: "." },
      { token: undefined, probe: 13, text: "value" },
    ]);
    expect(runs.map((run) => run.pieces.map((piece) => piece.text).join("")).join("")).toBe(text);
  });

  it("addresses a loading word by file, side, line and column", () => {
    expect(probeAddress("f1", "new", 12, 9)).toBe("f1#n12:9");
    expect(parseProbe("f1#n12:9")).toEqual({ fileId: "f1", side: "new", line: 12, col: 9 });
    expect(parseProbe("f1#o9:3")).toEqual({ fileId: "f1", side: "old", line: 9, col: 3 });
    expect(parseProbe("f1#4")).toBeNull();
    expect(parseProbe(undefined)).toBeNull();
    const element = (dataset: Record<string, string>) => ({ dataset }) as unknown as HTMLElement;
    expect(anchorAddress(element({ tok: "f1#o2" }))).toEqual({ fileId: "f1", index: 2, side: "old" });
    expect(anchorAddress(element({ probe: "f1#o9:3" }))).toEqual({ fileId: "f1", index: -1, side: "old", probe: { fileId: "f1", side: "old", line: 9, col: 3 } });
    expect(anchorAddress(element({}))).toBeNull();
  });
});

describe("§18.8.4 the loading card", () => {
  it("pending index → 「类型信息生成中…」 with a skeleton, and it says it will update itself", () => {
    const state = probeCardState(pending, "f1", undefined, undefined);
    expect(state).toEqual({ kind: "generating" });
    const html = renderToStaticMarkup(createElement(ProbeCardBody, { state, onRetry: () => undefined }));
    expect(html).toContain(PROBE_GENERATING_TEXT);
    expect(html).toContain(PROBE_GENERATING_HINT);
    expect(html).toContain("rv-loading-ring");
    expect(html).toContain('role="status"');
    expect(html.match(/rv-hover-skeleton/g)?.length).toBeGreaterThanOrEqual(2);
    // The real card's three blocks, so the content takes their place without a jump.
    for (const block of ["rv-hover-signature", "rv-hover-doc", "rv-hover-footer"]) expect(html).toContain(block);
  });

  it("lazy fetch → skeleton → content: loading until the slice is here, then the card moves to the token covering the word", () => {
    const loading = probeCardState(ready, "f1", undefined, undefined);
    expect(loading).toEqual({ kind: "loading" });
    const html = renderToStaticMarkup(createElement(ProbeCardBody, { state: loading, onRetry: () => undefined }));
    expect(html).toContain(PROBE_LOADING_TEXT);
    expect(html).not.toContain(PROBE_GENERATING_HINT);
    expect(probeCardState(ready, "f1", slice, undefined)).toEqual({ kind: "settled" });
    // Hovered anywhere inside `scope` (col 7–11) on line 12: token 0. Outside it, or on another line: none (the card closes).
    expect(probeToken(slice, { side: "new", line: 12, col: 7 })).toBe(0);
    expect(probeToken(slice, { side: "new", line: 12, col: 11 })).toBe(0);
    expect(probeToken(slice, { side: "new", line: 12, col: 12 })).toBeUndefined();
    expect(probeToken(slice, { side: "new", line: 13, col: 7 })).toBeUndefined();
    // §18.8.15 a deleted line's word resolves among `oldTokens`.
    expect(probeToken(slice, { side: "old", line: 9, col: 3 })).toBe(0);
    expect(probeToken(slice, { side: "new", line: 9, col: 3 })).toBeUndefined();
  });

  it("a failed read says why, with「重试」", () => {
    const state = probeCardState(ready, "f1", undefined, "GitLab 暂时不可用");
    expect(state).toEqual({ kind: "error", message: "GitLab 暂时不可用" });
    let retried = 0;
    const html = renderToStaticMarkup(createElement(ProbeCardBody, { state, onRetry: () => (retried += 1) }));
    expect(html).toContain("类型信息加载失败：GitLab 暂时不可用");
    expect(html).toContain('role="alert"');
    expect(html).toContain("重试");
    expect(html).not.toContain("rv-hover-skeleton");
    expect(retried).toBe(0);
  });

  it("closes when nothing will come: an unavailable index, or a file the index has nothing for", () => {
    expect(probeCardState(summary({ status: "unavailable" }), "f1", undefined, undefined)).toEqual({ kind: "none" });
    expect(probeCardState(ready, "f9", undefined, undefined)).toEqual({ kind: "none" });
  });

  it("an open loading card applies a final index the page held back, as「刷新」would", () => {
    expect(probeApplies(pending, ready)).toBe(ready);
    expect(probeApplies(pending, pending)).toBeNull();
    expect(probeApplies(ready, summary({ updatedAt: "later" }))).toBeNull();
    expect(probeApplies(undefined, ready)).toBeNull();
  });

  it("re-reads the file and the view with backoff only while a loading card is open on a pending index (§18.8.5 stays: no background polling)", () => {
    expect([0, 1, 2, 3, 9].map(probePollDelay)).toEqual([5_000, 7_500, 10_000, 10_000, 10_000]);
    const page = readFileSync(new URL("../apps/web/src/views/review/ReviewViewPage.tsx", import.meta.url), "utf8");
    expect(page).toMatch(/if \(!probeFile \|\| !appliedPending\) return;[\s\S]*?probePollDelay\(attempt\)/);
    const needsPolling = /function needsPolling[^{]*\{([^}]*)\}/.exec(page)?.[1] ?? "";
    expect(needsPolling).not.toContain("hover");
  });

});

describe("§18.8.4 a server writing per file (graceful with today's all-at-once one)", () => {
  it("pending: a final slice for the file settles the card; a partial one or none keeps「生成中」", () => {
    expect(probeCardState(pending, "f1", slice, undefined)).toEqual({ kind: "settled" });
    expect(probeCardState(pending, "f1", slice, undefined, true)).toEqual({ kind: "generating" });
    // Today's server never sends a slice while pending: the card waits for the final index as before.
    expect(probeCardState(pending, "f1", undefined, undefined)).toEqual({ kind: "generating" });
  });

  it("a written file hangs no loading words: its tokens are real, the rest of the file has no type", () => {
    expect(probeSides(pending, tsFile, slice)).toEqual({ new: false, old: false });
  });

  it("refresh reads past the cache and replaces the cached answer", async () => {
    let calls = 0;
    const fetcher = fileFetcher({ file: async (fileId) => ({ fileId, hunks: [], ...(++calls > 1 ? { hover: slice } : {}) }) });
    expect((await fetcher.file("f1")).hover).toBeUndefined();
    expect((await fetcher.file("f1")).hover).toBeUndefined();
    expect(calls).toBe(1);
    expect((await fetcher.refresh("f1")).hover).toBe(slice);
    expect((await fetcher.file("f1")).hover).toBe(slice);
    expect(calls).toBe(2);
  });
});

describe("§18.8.4 dev samples", () => {
  const order = JSON.parse(readFileSync(new URL("../apps/web/src/views/review/fixtures/readability-order.json", import.meta.url), "utf8")) as ReviewViewResponse;
  afterEach(() => vi.useRealTimers());

  it("sample-hover-pending is pending, then ready with the slice the card moves to", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-11T08:00:00Z"));
    const id = "sample-hover-pending";
    const before = devHoverView(id, structuredClone(order));
    const file = before.diff!.files.find((candidate) => candidate.fileId === "f54") as DiffFile;
    expect(probeCardState(before.hover, "f54", devHoverFile(id, file).hover, undefined)).toEqual({ kind: "generating" });
    vi.setSystemTime(new Date("2026-11-11T08:00:11Z"));
    const after = devHoverView(id, structuredClone(order));
    expect(probeApplies(before.hover, after.hover)).toBe(after.hover);
    expect(probeCardState(after.hover, "f54", undefined, undefined)).toEqual({ kind: "loading" });
    const loaded = devHoverFile(id, file).hover!;
    expect(probeCardState(after.hover, "f54", loaded, undefined)).toEqual({ kind: "settled" });
    const first = loaded.tokens[0]!;
    expect(probeToken(loaded, { side: "new", line: first.line, col: first.col })).toBe(0);
  });

  it("sample-hover-incremental writes f54 half, then whole, while the index stays pending", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-11T09:00:00Z"));
    const id = "sample-hover-incremental";
    const view = devHoverView(id, structuredClone(order));
    const file = view.diff!.files.find((candidate) => candidate.fileId === "f54") as DiffFile;
    expect(devHoverFile(id, file)).toMatchObject({ hoverPending: true });
    expect(devHoverFile(id, file).hover).toBeUndefined();
    vi.setSystemTime(new Date("2026-11-11T09:00:07Z"));
    const half = devHoverFile(id, file);
    expect(half.hoverPending).toBe(true);
    expect(probeCardState(devHoverView(id, structuredClone(order)).hover, "f54", half.hover, undefined, true)).toEqual({ kind: "generating" });
    vi.setSystemTime(new Date("2026-11-11T09:00:10Z"));
    const whole = devHoverFile(id, file);
    expect(whole.hoverPending).toBeUndefined();
    expect(whole.hover!.tokens.length).toBeGreaterThan(half.hover!.tokens.length);
    expect(devHoverView(id, structuredClone(order)).hover!.status).toBe("pending");
    expect(probeCardState(devHoverView(id, structuredClone(order)).hover, "f54", whole.hover, undefined)).toEqual({ kind: "settled" });
    vi.setSystemTime(new Date("2026-11-11T09:00:26Z"));
    expect(devHoverView(id, structuredClone(order)).hover!.status).toBe("ready");
  });
});
