import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ReviewViewHoverSummary, ReviewViewResponse } from "../packages/shared/src/index.ts";

import { ExpandedLineCode, FileLayersContext, type FileLayers } from "../apps/web/src/views/review/DiffSection.tsx";
import { devGapText, devHoverFile, devHoverView } from "../apps/web/src/views/review/dev-hover-fixture.ts";
import { HoverNoticeLine, anchorAddress } from "../apps/web/src/views/review/HoverViews.tsx";
import { fullFileNotice, parseProbe, probeAddress, probeCardState, probeFilePending, probeToken, tokensByLine } from "../apps/web/src/views/review/hover.ts";
import { plainSyntax } from "../apps/web/src/views/review/syntax.ts";

// React lives in the web workspace only (see ui-review-view-hover.test.ts).
const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

/**
 * docs/design/review-view-design.md §18.8.17: the changed files' unchanged
 * lines have types too, so an expanded line (§18.9) hovers like a context line.
 */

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
    updatedAt: "2026-11-12T08:00:00.000Z",
    ...overrides,
  };
}

const NO_PROBE = { new: false, old: false, gap: false };
function layers(overrides: Partial<FileLayers> = {}): FileLayers {
  return { fileId: "f1", syntax: null, tokens: new Map(), oldTokens: new Map(), diagnostics: new Map(), probe: NO_PROBE, ...overrides };
}
function renderLine(value: FileLayers, line: number, text: string): string {
  return renderToStaticMarkup(createElement(FileLayersContext.Provider, { value }, createElement(ExpandedLineCode, { line, spans: plainSyntax(text), text })));
}

describe("§18.8.17 an expanded unchanged line", () => {
  const text = devGapText(40);
  const slice = {
    tokens: [
      { line: 40, col: text.indexOf("useScopedPermissions") + 1, len: 20, hover: "const useScopedPermissions: …" },
      { line: 41, col: 3, len: 4, hover: "x" },
    ],
    diagnostics: [],
  };

  it("draws the file's tokens on it, addressed like any new-side token, so the card, drill-down and peek work there", () => {
    const html = renderLine(layers({ tokens: tokensByLine(slice) }), 40, text);
    expect(html).toContain('data-tok="f1#0"');
    expect(html).toContain('aria-label="查看 useScopedPermissions 的类型"');
    expect(html).not.toContain("data-probe");
  });

  it("hangs loading words (gap-addressed) while its types are still coming, never over a real token", () => {
    const html = renderLine(layers({ tokens: tokensByLine(slice), probe: { new: false, old: false, gap: true } }), 40, text);
    expect(html).toContain('data-tok="f1#0"');
    expect(html).toContain(`data-probe="f1#g40:9"`);
    expect(html).not.toContain("useScopedPermissions\" data-probe");
    // Without `gap`, a word with no token is plain text.
    expect(renderLine(layers(), 40, text)).not.toContain("data-probe");
  });

  it("round-trips a gap probe address, and the card finds the token on that line", () => {
    const address = probeAddress("f1", "new", 40, 25, true);
    expect(address).toBe("f1#g40:25");
    const probe = parseProbe(address)!;
    expect(probe).toEqual({ fileId: "f1", side: "new", line: 40, col: 25, gap: true });
    expect(probeToken(slice, probe)).toBe(0);
    expect(parseProbe("f1#n40:25")).toEqual({ fileId: "f1", side: "new", line: 40, col: 25 });
  });
});

describe("§18.8.17 loading cards while the unchanged lines are computed", () => {
  const pending = summary({ status: "pending", indexedFileIds: [] });
  const written = { tokens: [{ line: 2, col: 1, len: 1, hover: "x" }], diagnostics: [] };
  const hover = { partial: new Set(["f1"]), unchangedPending: new Set(["f1"]) };

  it("a file whose diff lines are final keeps「生成中」on an expanded line, and settles a diff-line word", () => {
    const onGap = probeFilePending(hover, { fileId: "f1", gap: true });
    const onDiff = probeFilePending(hover, { fileId: "f1" });
    expect(onGap).toBe(true);
    expect(onDiff).toBe(false);
    expect(probeCardState(pending, "f1", written, undefined, onGap)).toEqual({ kind: "generating" });
    expect(probeCardState(pending, "f1", written, undefined, onDiff)).toEqual({ kind: "settled" });
  });

  it("a file still on its diff lines keeps「生成中」everywhere; a final one settles everywhere", () => {
    const diffPending = { partial: new Set(["f1"]), unchangedPending: new Set<string>() };
    expect(probeFilePending(diffPending, { fileId: "f1" })).toBe(true);
    expect(probeFilePending(diffPending, { fileId: "f1", gap: true })).toBe(true);
    const final = { partial: new Set<string>(), unchangedPending: new Set<string>() };
    expect(probeFilePending(final, { fileId: "f1", gap: true })).toBe(false);
  });

  it("an anchor on an expanded line carries the gap flag to the card", () => {
    const anchor = { dataset: { probe: "f1#g40:9" } } as unknown as HTMLElement;
    expect(anchorAddress(anchor)).toEqual({ fileId: "f1", index: -1, side: "new", probe: { fileId: "f1", side: "new", line: 40, col: 9, gap: true } });
  });
});

describe("§18.8.17 the unchanged lines' notice", () => {
  it("says nothing when ready or absent, or while the diff lines have no types", () => {
    expect(fullFileNotice(summary({ fullFile: { status: "ready" } }))).toBeNull();
    expect(fullFileNotice(summary())).toBeNull();
    expect(fullFileNotice(summary({ status: "unavailable", fullFile: { status: "unavailable", reason: "x" } }))).toBeNull();
  });

  it("names partial and unavailable with the reason, after the deleted lines' line and in its style", () => {
    const partial = summary({ fullFile: { status: "partial", reason: "1 个文件超过 5000 行，未改动行没有类型信息" }, oldSide: { status: "partial", reason: "y" } });
    expect(fullFileNotice(partial)).toEqual({ kind: "partial", text: "未改动行的类型信息部分可用：1 个文件超过 5000 行，未改动行没有类型信息" });
    expect(fullFileNotice(summary({ fullFile: { status: "unavailable", reason: "runner 镜像里的类型提取器是旧版本" } }))!.text).toBe(
      "未改动行没有类型信息：runner 镜像里的类型提取器是旧版本",
    );
    const html = renderToStaticMarkup(createElement(HoverNoticeLine, { summary: partial }));
    expect(html.indexOf("删除行的类型信息部分可用")).toBeLessThan(html.indexOf("未改动行的类型信息部分可用"));
    expect(html).toContain('class="rv-type-notice rv-type-notice-old rv-type-notice-unchanged"');
  });
});

describe("§18.8.17 dev samples", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const order = JSON.parse(readFileSync(new URL("../apps/web/src/views/review/fixtures/readability-order.json", import.meta.url), "utf8")) as ReviewViewResponse;
  const view = (id: string) => devHoverView(id, structuredClone(order));
  const modified = (response: ReviewViewResponse) => response.diff!.files.find((file) => file.change === "modified" && file.hunks.length > 0 && file.hunks[0]!.newStart > 1)!;

  it("sample-hover-full has tokens on every unchanged line of a changed file, and the partial one says why", () => {
    const response = view("sample-hover-full");
    expect(response.hover?.fullFile).toEqual({ status: "ready" });
    const file = modified(response);
    const tokens = devHoverFile("sample-hover-full", file).hover!.tokens;
    expect(tokens.some((token) => token.line === 1)).toBe(true);
    expect(view("sample-hover-full-partial").hover?.fullFile?.status).toBe("partial");
  });

  it("sample-hover-full-pending writes the diff lines first, then the unchanged lines, then turns final", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-12T08:00:00Z"));
    const response = view("sample-hover-full-pending");
    const file = modified(response);
    expect(devHoverFile("sample-hover-full-pending", file)).toMatchObject({ hoverPending: true });
    vi.setSystemTime(new Date("2026-11-12T08:00:04Z"));
    const diffOnly = devHoverFile("sample-hover-full-pending", file);
    expect(diffOnly).toMatchObject({ hoverPending: true, hoverPendingUnchanged: true });
    expect(diffOnly.hover!.tokens.some((token) => token.line === 1)).toBe(false);
    expect(view("sample-hover-full-pending").hover?.diffFinalFileIds?.length).toBeGreaterThan(0);
    vi.setSystemTime(new Date("2026-11-12T08:00:13Z"));
    expect(devHoverFile("sample-hover-full-pending", file).hover!.tokens.some((token) => token.line === 1)).toBe(true);
    vi.setSystemTime(new Date("2026-11-12T08:00:21Z"));
    expect(view("sample-hover-full-pending").hover).toMatchObject({ status: "ready", fullFile: { status: "ready" } });
    expect(devHoverFile("sample-hover-full-pending", file).hoverPending).toBeUndefined();
  });
});
