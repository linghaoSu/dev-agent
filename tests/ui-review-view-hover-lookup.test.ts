import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

import { DefinitionPeek } from "../apps/web/src/views/review/DefinitionPeek.tsx";
import { followPlacement, inSight } from "../apps/web/src/views/review/follow.ts";
import { importPathAt, LOOKUP_RETRY_MS, wordAt } from "../apps/web/src/views/review/PeekLookup.tsx";
import { previewLookupAnchor } from "../apps/web/src/views/review/ReferencesPeek.tsx";

// React lives in the web workspace only (see ui-review-view-hover.test.ts).
const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

/** §18.8.19 the peek's whole file: which words are hoverable, and how the panel shows a chained level. */

describe("§18.8.19 hoverable words", () => {
  it("selects the whole module path inside the quotes, including punctuation", () => {
    for (const line of ['import x from "@/ui/card.vue"', 'export * from "@/ui/card.vue"', 'import("@/ui/card.vue")']) {
      const range = importPathAt(line, line.indexOf("/"))!;
      expect(line.slice(range.start, range.end)).toBe("@/ui/card.vue");
    }
    expect(importPathAt('const text = "./card"', 16)).toBeUndefined();
  });

  it("widens an offset to the identifier around it; none on punctuation, numbers or keywords", () => {
    const line = "export interface ThemeSettings { scope?: string | string[]; }";
    expect(wordAt(line, line.indexOf("Theme") + 2)).toEqual({ start: 17, end: 30 });
    expect(wordAt(line, line.indexOf("scope"))).toEqual({ start: 33, end: 38 });
    expect(wordAt(line, line.indexOf("{"))).toBeUndefined();
    expect(wordAt(line, 1)).toBeUndefined();
    expect(wordAt(line, line.indexOf("interface") + 3)).toBeUndefined();
    expect(wordAt("const x = 42;", 10)).toBeUndefined();
    expect(wordAt("a.$store", 4)).toEqual({ start: 2, end: 8 });
  });

  it("a template tag name is one word with its hyphens; elsewhere a hyphen ends the word", () => {
    const tag = "demo-label-extend";
    const line = `  <${tag} v-model="on" />`;
    const label = line.indexOf("label");
    expect(wordAt(line, label, true)).toEqual({ start: 3, end: 3 + tag.length });
    expect(wordAt(line, label)).toEqual({ start: label, end: label + "label".length });
    expect(wordAt(line, line.indexOf("<"), true)).toBeUndefined();
  });

  it("asks a starting session again after 2 s, 3 s, then every 5 s", () => {
    expect(LOOKUP_RETRY_MS).toEqual([2_000, 3_000, 5_000]);
  });
});

describe("§18.8.19 the peek's code and its chain", () => {
  const render = (over: Record<string, unknown> = {}) =>
    renderToStaticMarkup(
      createElement(DefinitionPeek, {
        name: "codeToHtml",
        trail: [],
        symbols: {},
        def: { path: "dist/theme.d.ts", line: 2, external: "@shikijs/types@4.4.3" },
        signature: "interface ThemeSettings {…}",
        request: { fileId: "f1", side: "new", token: 3 },
        load: () => new Promise(() => undefined),
        target: { kind: "external", name: "@shikijs/types@4.4.3" },
        onLevel: () => undefined,
        onClose: () => undefined,
        onAction: () => undefined,
        ...over,
      }),
    );

  it("a chained level: the breadcrumb continues with the chain's names and「←」 is live", () => {
    const html = render({ chainNames: ["ThemeRegistration", "ThemeSettings"], onChainBack: () => undefined });
    expect(html).toMatch(/<button aria-label="返回上一层" class="rv-drill-back" type="button">/);
    expect(html).toContain("<span>codeToHtml</span>");
    expect(html).toContain("<span>ThemeRegistration</span>");
    expect(html).toContain('<strong aria-current="page">ThemeSettings</strong>');
  });

  it("collapses a long chain to the root, …, and the last two", () => {
    const html = render({ chainNames: ["A", "B", "C", "D"], onChainBack: () => undefined });
    expect(html).toContain('<span class="rv-crumb-more">…</span>');
    expect(html).not.toContain("<span>A</span>");
    expect(html).toContain("<span>C</span>");
    expect(html).toContain('<strong aria-current="page">D</strong>');
  });

  it("without a chain the「←」 waits for a drill, as before; the card overlay is drawn with the code", () => {
    expect(render()).toMatch(/<button aria-label="返回上一层" class="rv-drill-back" disabled=""/);
    expect(render({ overlay: createElement("div", { className: "rv-lookup-card" }, "card") })).toContain('<div class="rv-lookup-card">card</div>');
  });
});

describe("§18.8.19 a card follows its word", () => {
  const viewport = { width: 1200, height: 800 };
  const word = (top: number, left = 300) => ({ left, right: left + 60, top, bottom: top + 18 });
  const pane = { left: 200, right: 1000, top: 200, bottom: 600 };

  it("is placed under the word, and moves with it when the peek's code (or the page) scrolls", () => {
    const before = followPlacement(word(400), [pane], viewport, { width: 540, height: 120 });
    expect(before).toEqual({ left: 300, top: 423, width: 540 });
    // The code pane scrolled 100 px: the word is 100 px higher, so is the card.
    const after = followPlacement(word(300), [pane], viewport, { width: 540, height: 120 });
    expect(after).toEqual({ left: 300, top: 323, width: 540 });
  });

  it("flips above the word near the window's bottom", () => {
    expect(followPlacement(word(560), [], viewport, { width: 540, height: 300 })).toEqual({ left: 300, top: 255, width: 540 });
  });

  it("is out of sight while its word is scrolled out of any clipping ancestor or the window", () => {
    expect(followPlacement(word(150), [pane], viewport, { width: 540, height: 120 })).toBeNull();
    expect(followPlacement(word(700), [pane], viewport, { width: 540, height: 120 })).toBeNull();
    // A code pane scrolled sideways.
    expect(inSight(word(400, 1100), [pane], viewport)).toBe(false);
    expect(inSight(word(400), [pane], viewport)).toBe(true);
    expect(inSight(word(-40), [], viewport)).toBe(false);
  });
});

describe("§18.8.19 the help cursor", () => {
  const css = readFileSync(new URL("../apps/web/src/styles.css", import.meta.url), "utf8");

  it("shows in the peek's code only while the pointer is on a word that may have a card", () => {
    expect(css).toContain(".review-view .rv-def-peek-lookup[data-hit] .rv-def-peek-text{cursor:help}");
    expect(css).not.toMatch(/\.rv-def-peek-lookup \.rv-def-peek-text\{cursor:help\}/);
    // Every help-cursor rule in the peek waits for the hit.
    const peekHelp = [...css.matchAll(/([^{}]*\.rv-def-peek[^{}]*)\{[^}]*cursor:help/g)].map((match) => match[1]!.trim());
    expect(peekHelp.length).toBeGreaterThan(0);
    for (const selector of peekHelp) expect(selector).toContain("[data-hit]");
  });

  it("in the diff, only on typed tokens and words still loading — never the whole code cell", () => {
    expect(css).toContain(".review-view .rv-tok{cursor:help;");
    expect(css).not.toMatch(/\.rv-code-cell[^{,]*\{[^}]*cursor:help/);
  });
});

describe("§18.8.19 the「引用」tab's preview hovers", () => {
  it("looks words up in the place's own file: the anchor the source brought, else the on-demand list's", () => {
    expect(previewLookupAnchor({ side: "new", at: "a1" }, "src/x.ts", () => "other")).toEqual({ lookup: "a1" });
    expect(previewLookupAnchor({ side: "new" }, "src/x.ts", (path) => (path === "src/x.ts" ? "od-x" : undefined))).toEqual({ lookup: "od-x" });
  });

  it("without an anchor (lookups off, an older server) or off the head, the preview is plain text", () => {
    expect(previewLookupAnchor({ side: "new" }, "src/x.ts")).toBeNull();
    expect(previewLookupAnchor({ side: "new" }, "src/x.ts", () => undefined)).toBeNull();
    expect(previewLookupAnchor({ side: "old", at: "a1" }, "src/x.ts")).toBeNull();
    expect(previewLookupAnchor(null, "src/x.ts")).toBeNull();
  });
});
