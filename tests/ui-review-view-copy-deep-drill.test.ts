import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ReviewViewDefinitionSource, ReviewViewHoverSymbol } from "../packages/shared/src/index.ts";

import { COPY_FEEDBACK_MS, CopyPathButton, copyController, copyText, type CopyState } from "../apps/web/src/views/review/CopyButton.tsx";
import { DefinitionPeek, LinkedLine, PeekBody } from "../apps/web/src/views/review/DefinitionPeek.tsx";
import { codeLineRefs, codeRefNames, peekHeaderPath } from "../apps/web/src/views/review/peek.ts";

// React lives in the web workspace only (see ui-review-view-hover.test.ts).
const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

/** §18.8.16 copying paths, the peek's whole path, and type names in the peek's code. */

describe("§18.8.16 copying a path", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("writes the text to the clipboard; false when every way failed (the fallbacks: ui-clipboard.test.ts)", async () => {
    const written: string[] = [];
    expect(await copyText("apps/web/a.ts", { isSecureContext: true, clipboard: { writeText: async (text: string) => void written.push(text) } })).toBe(true);
    expect(written).toEqual(["apps/web/a.ts"]);
    expect(await copyText("x", { isSecureContext: false })).toBe(false);
    expect(await copyText("x", { isSecureContext: true, clipboard: { writeText: () => Promise.reject(new Error("denied")) } })).toBe(false);
  });

  it("shows 已复制 (or 复制失败) for 1.5 s; a second copy restarts the wait", async () => {
    vi.useFakeTimers();
    const states: CopyState[] = [];
    let ok = true;
    const controller = copyController((state) => states.push(state), async () => ok);
    await controller.copy("a.ts");
    expect(states).toEqual(["copied"]);
    vi.advanceTimersByTime(COPY_FEEDBACK_MS - 100);
    await controller.copy("a.ts");
    vi.advanceTimersByTime(COPY_FEEDBACK_MS - 100);
    expect(states).toEqual(["copied", "copied"]);
    vi.advanceTimersByTime(100);
    expect(states).toEqual(["copied", "copied", "idle"]);
    ok = false;
    await controller.copy("a.ts");
    expect(states.at(-1)).toBe("failed");
    controller.dispose();
    vi.advanceTimersByTime(COPY_FEEDBACK_MS);
    expect(states.at(-1)).toBe("failed");
  });

  it("is an icon button named after the path, with a quiet live region", () => {
    const html = renderToStaticMarkup(createElement(CopyPathButton, { text: "apps/web/src/views/review/DefinitionPeek.tsx" }));
    expect(html).toContain('aria-label="复制路径：apps/web/src/views/review/DefinitionPeek.tsx"');
    expect(html).toContain('data-tip="复制路径"');
    expect(html).toContain('class="rv-copy-btn"');
    expect(html).toMatch(/<span aria-live="polite" class="rv-sr-only" role="status"><\/span>/);
  });
});

describe("§18.8.16 the peek's header", () => {
  it("splits the whole path into folders (elided first) and file:line; a dependency's package is its own tag", () => {
    expect(peekHeaderPath({ path: "apps/server/src/review-view-hover-index.ts", line: 595 })).toEqual({ dir: "apps/server/src/", file: "review-view-hover-index.ts:595" });
    expect(peekHeaderPath({ path: "dist/index.d.mts", line: 212, external: "@shikijs/types@4.4.3" })).toEqual({ external: "@shikijs/types@4.4.3", dir: "dist/", file: "index.d.mts:212" });
    expect(peekHeaderPath({ path: "a.ts", line: 3 })).toEqual({ dir: "", file: "a.ts:3" });
  });

  const render = (def: Record<string, unknown>) =>
    renderToStaticMarkup(
      createElement(DefinitionPeek, {
        name: "symbolsReached",
        trail: [],
        symbols: {},
        def,
        signature: "function symbolsReached(…)",
        request: { fileId: "f1", side: "new", token: 3 },
        load: () => new Promise(() => undefined),
        target: null,
        onLevel: () => undefined,
        onClose: () => undefined,
        onAction: () => undefined,
      }),
    );

  it("shows the whole path and line with a copy button; the action row has no copy button any more", () => {
    const html = render({ path: "apps/server/src/review-view-hover-index.ts", line: 595, fileId: "f1" });
    expect(html).toContain('<span class="rv-def-peek-dir"><bdi>apps/server/src/</bdi></span><span class="rv-def-peek-file">review-view-hover-index.ts:595</span>');
    expect(html).toContain('aria-label="复制路径：apps/server/src/review-view-hover-index.ts:595"');
    expect(html).not.toContain(">复制路径</button>");
  });

  it("a dependency: the package tag, the path inside it, and the copy of name@version/path:line", () => {
    const html = render({ path: "dist/index.d.mts", line: 212, external: "@shikijs/types@4.4.3" });
    expect(html).toContain('<span class="rv-def-peek-pkg" title="来自依赖 @shikijs/types@4.4.3">@shikijs/types@4.4.3</span>');
    expect(html).toContain('aria-label="复制路径：@shikijs/types@4.4.3/dist/index.d.mts:212"');
  });
});

describe("§18.8.16 type names in the peek's code", () => {
  const symbols: Record<string, ReviewViewHoverSymbol> = {
    "1": { name: "ReviewViewHoverToken", kind: "interface", text: "interface ReviewViewHoverToken {}" },
    "2": { name: "ReviewViewHoverSymbol", kind: "interface", text: "interface ReviewViewHoverSymbol {}" },
    "3": { name: "Item", kind: "interface", text: "interface Item { a: string }" },
    "4": { name: "Item", kind: "interface", text: "interface Item { b: number }" },
  };
  const signature = "function symbolsReached(tokens: ReviewViewHoverToken[], table: Record<string, ReviewViewHoverSymbol>, a: A.Item, b: B.Item, m: Missing, g: Gone): void";
  const at = (name: string, from = 0) => signature.indexOf(name, from);
  const refs = [
    { at: at("ReviewViewHoverToken"), len: 20, id: "1" },
    { at: at("ReviewViewHoverSymbol"), len: 21, id: "2" },
    { at: at("Item"), len: 4, id: "3" },
    { at: at("Item", at("Item") + 1), len: 4, id: "4" },
    { at: at("Missing"), len: 7 },
    { at: at("Gone"), len: 4, id: "9" },
  ];

  it("links each resolved name once; a name meaning two symbols, an unresolved one and one the slice lacks stay out", () => {
    expect([...codeRefNames(signature, refs, symbols)]).toEqual([
      ["ReviewViewHoverToken", "1"],
      ["ReviewViewHoverSymbol", "2"],
    ]);
    expect(codeRefNames(signature, undefined, symbols).size).toBe(0);
  });

  const names = codeRefNames(signature, refs, symbols);

  const comment = (line: string) => [{ start: 0, end: line.length, kind: "comment" as const }];

  it("finds the names in a coloured code line, whole words only, never in comments or strings", () => {
    const line = "export function symbolsReached(tokens: ReviewViewHoverToken[], table: Record<string, ReviewViewHoverSymbol>) {";
    expect(codeLineRefs(line, names, []).map((ref) => [line.slice(ref.start, ref.end), ref.id])).toEqual([
      ["ReviewViewHoverToken", "1"],
      ["ReviewViewHoverSymbol", "2"],
    ]);
    expect(codeLineRefs("  tokens: ReviewViewHoverTokens[];", names, [])).toEqual([]);
    const docLine = " * through their `refs`, then each ReviewViewHoverSymbol's own";
    expect(codeLineRefs(docLine, names, comment(docLine))).toEqual([]);
    const withString = 'const label = "ReviewViewHoverToken"; let t: ReviewViewHoverToken;';
    const stringAt = withString.indexOf('"');
    const spans = [{ start: stringAt, end: withString.indexOf('"', stringAt + 1) + 1, kind: "string" as const }];
    expect(codeLineRefs(withString, names, spans).map((ref) => ref.start)).toEqual([withString.lastIndexOf("ReviewViewHoverToken")]);
  });

  it("links nothing on a line the highlighter did not colour (no grammar, past the long-line guard; copilot !241)", () => {
    expect(codeLineRefs('const label = "ReviewViewHoverToken"; // ReviewViewHoverToken', names, undefined)).toEqual([]);
  });

  const source: ReviewViewDefinitionSource = {
    origin: "repo",
    path: "apps/server/src/review-view-hover-index.ts",
    side: "new",
    sha: "08f33aa",
    declStart: 2,
    declEnd: 4,
    nameLine: 3,
    start: 1,
    end: 5,
    totalLines: 5,
    lines: [
      "/** The closure: every ReviewViewHoverSymbol a token reaches. */",
      "/** ReviewViewHoverToken refs, then symbols. */",
      "export function symbolsReached(tokens: ReviewViewHoverToken[]): Record<string, ReviewViewHoverSymbol> {",
      "}",
      "type After = ReviewViewHoverToken;",
    ],
  };

  const body = (over: Record<string, unknown> = {}) =>
    renderToStaticMarkup(
      createElement(PeekBody, {
        loaded: { state: "ready", source },
        skeleton: false,
        spans: { from: 0, spans: source.lines.map((line) => (line.startsWith("/**") ? comment(line) : [])) },
        height: 320,
        codeRef: { current: null },
        more: null,
        loadMore: () => undefined,
        onRetry: () => undefined,
        symbols,
        codeNames: names,
        onDrill: () => undefined,
        ...over,
      }),
    );

  it("draws the names inside the declaration as drillable buttons; comments and lines outside the declaration stay plain", () => {
    const html = body();
    expect(html.match(/class="rv-sym" data-sym="1"/g)).toHaveLength(1);
    expect(html.match(/class="rv-sym" data-sym="2"/g)).toHaveLength(1);
    expect(html).toContain('aria-label="查看 ReviewViewHoverToken 的声明"');
    // line 1 is outside the declaration, line 2 a comment inside it, line 5 after it
    expect(html).toContain("ReviewViewHoverToken refs, then symbols.");
    expect(html).toContain("type After = ReviewViewHoverToken;");
  });

  it("without names (Go, an old index) or before the colours arrive, the code is as before", () => {
    expect(body({ codeNames: new Map() })).not.toContain("rv-sym");
    expect(body({ onDrill: undefined })).not.toContain("rv-sym");
    expect(body({ spans: null })).not.toContain("rv-sym");
  });

  it("a click on a name drills into its symbol", () => {
    const text = source.lines[2]!;
    const drilled: string[] = [];
    const element = LinkedLine({ text, spans: [], links: codeLineRefs(text, names, []), symbols, onDrill: (id) => drilled.push(id) }) as { props: { children: Array<{ type: string; props: { onClick?: () => void; "data-sym"?: string } }> } };
    const buttons = element.props.children.filter((child) => child.type === "button");
    expect(buttons.map((button) => button.props["data-sym"])).toEqual(["1", "2"]);
    buttons[1]!.props.onClick!();
    expect(drilled).toEqual(["2"]);
  });

  it("the open mini-card's name is aria-expanded", () => {
    const text = source.lines[2]!;
    const html = renderToStaticMarkup(createElement(LinkedLine, { text, spans: [], links: codeLineRefs(text, names, []), symbols, onDrill: () => undefined, peekId: "1" }));
    expect(html).toContain('aria-controls="rv-hover-peek" aria-expanded="true"');
    expect(html).toContain('aria-expanded="false"');
  });
});
