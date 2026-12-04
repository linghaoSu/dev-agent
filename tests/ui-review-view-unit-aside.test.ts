import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { ReviewViewResponse, VerifiedEvidence } from "../packages/shared/src/index.ts";
import { currentKeyLine, keyLineLocation } from "../apps/web/src/views/review/keylines.ts";
import { layoutShortcut } from "../apps/web/src/views/review/layout.ts";
import { REVIEW_PREFS_KEY, readReviewPref, writeReviewPref } from "../apps/web/src/views/review/prefs.ts";
import { UnitAside, UnitAsideStrip, UnitBrief, failedRuns } from "../apps/web/src/views/review/UnitAside.tsx";

/**
 * docs/design/review-view-design.md §18.14: the unit page's right sidebar —
 * the key line being read, the stored open / collapsed / closed state, `]`,
 * and what the sidebar, its collapsed strip and the narrow summary bar show.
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

/** The design sample's u3 (defect, three key lines), its self-assessment citing a passed and a failed run. */
function setup() {
  const response = JSON.parse(
    readFileSync(new URL("../apps/web/src/views/review/fixtures/sample-review-view.json", import.meta.url), "utf8"),
  ) as ReviewViewResponse;
  const content = response.content!;
  content.evidence.push(
    { id: "r1", kind: "run", label: "JUnit · 繁忙时重试三次", verification: "verified", run: { test: { status: "passed" } } } as unknown as VerifiedEvidence,
    { id: "r2", kind: "run", label: "JUnit · 超时返回 ErrIndexBusy", verification: "verified", run: { test: { status: "failed" } } } as unknown as VerifiedEvidence,
  );
  const unit = content.units.find((candidate) => candidate.unitId === "u3")!;
  unit.selfAssessment = { ...unit.selfAssessment!, evidenceIds: ["e1", "r1", "r2"] };
  const evidenceById = new Map<string, VerifiedEvidence>(content.evidence.map((item) => [item.id, item as VerifiedEvidence]));
  const props = {
    unit,
    position: 3,
    total: content.units.length,
    depth: "briefed",
    current: 2,
    hovered: null,
    evidenceById,
    onOpenEvidence: () => {},
    onJump: () => {},
  };
  return { unit, evidenceById, props };
}

function memoryStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return { store, getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => void store.set(key, value) };
}

describe("the key line being read (§18.14.1)", () => {
  it("is the rendered one nearest above the reading line, in card order on a tie", () => {
    expect(currentKeyLine([100, 300, 500], 350)).toBe(2);
    expect(currentKeyLine([100, 300, 500], 600)).toBe(3);
    expect(currentKeyLine([300, 300, 500], 350)).toBe(1);
    expect(currentKeyLine([null, 300, null], 350)).toBe(2);
  });

  it("is none while every key line is below the reading line or not rendered", () => {
    expect(currentKeyLine([400, 500], 350)).toBeNull();
    expect(currentKeyLine([null, null], 350)).toBeNull();
    expect(currentKeyLine([], 350)).toBeNull();
  });

  it("labels a key line with its file name and line", () => {
    expect(keyLineLocation("src/demo/CatalogGuard.vue", 30)).toBe("CatalogGuard.vue:30");
    expect(keyLineLocation("main.go", 4)).toBe("main.go:4");
  });
});

describe("open / collapsed / closed (§18.14.4)", () => {
  it("is stored with the other display preferences, open by default, invalid values ignored", () => {
    expect(readReviewPref(memoryStorage(), "unitAside")).toBe("open");
    const storage = memoryStorage({ [REVIEW_PREFS_KEY]: JSON.stringify({ wrap: false }) });
    writeReviewPref(storage, "unitAside", "collapsed");
    expect(JSON.parse(storage.store.get(REVIEW_PREFS_KEY)!)).toEqual({ wrap: false, unitAside: "collapsed" });
    expect(readReviewPref(storage, "unitAside")).toBe("collapsed");
    writeReviewPref(storage, "unitAside", "rail" as never);
    expect(readReviewPref(storage, "unitAside")).toBe("collapsed");
    expect(readReviewPref(memoryStorage({ [REVIEW_PREFS_KEY]: JSON.stringify({ unitAside: "hidden" }) }), "unitAside")).toBe("open");
  });

  it("toggles with ], mirroring [, not while typing or with a modifier", () => {
    const key = (value: string, extra: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean }> = {}) => ({
      key: value,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      defaultPrevented: false,
      ...extra,
    });
    expect(layoutShortcut(key("]"), false)).toBe("toggle-aside");
    expect(layoutShortcut(key("]"), true)).toBeNull();
    expect(layoutShortcut(key("]", { metaKey: true }), false)).toBeNull();
    expect(layoutShortcut(key("["), false)).toBe("toggle-sidebar");
  });
});

describe("the sidebar (§18.14.1)", () => {
  it("counts the self-assessment's failed runs", () => {
    const { unit, evidenceById } = setup();
    expect(failedRuns(unit, evidenceById)).toBe(1);
  });

  it("shows the assessment with every evidence chip, the narrative at the page's depth and the numbered key lines", () => {
    const { unit, props } = setup();
    const html = render(createElement(UnitAside, { ...props, onCollapse: () => {}, onClose: () => {} }));
    expect(html).toContain("单元 3 / 6");
    expect(html).toContain("确定有问题");
    expect(html).toContain("3 条证据");
    expect(html).toMatch(/rv-danger[^>]*> · 1 失败/);
    // The run chips as in the card: 通过 / 失败 after the label.
    expect(html).toContain("JUnit · 超时返回 ErrIndexBusy");
    expect(html).toMatch(/rv-run-status rv-failed[^>]*>失败/);
    expect(html.match(/class="rv-evidence-chip[ "]/g)).toHaveLength(3);
    // The depth switch links to the same `depth` as the page's own; 简述 is current.
    expect(html).toMatch(/aria-current="page"[^>]*>简述/);
    expect(html).toContain("depth=explained");
    // Key lines in card order, ② current.
    expect(html.match(/<button[^>]*class="rv-aside-keyline( [^"]*)?"/g)).toHaveLength(unit.keyLines.length);
    expect(html).toMatch(/aria-current="location"[^>]*aria-label="本单元要看的行 ②/);
    expect(html).toContain("收起单元侧栏");
    expect(html).toContain("关闭单元侧栏");
  });

  it("says so when the unit has no key lines", () => {
    const { props } = setup();
    const unit = { ...props.unit, keyLines: [] };
    const html = render(createElement(UnitAside, { ...props, unit, current: null, onCollapse: () => {}, onClose: () => {} }));
    expect(html).toContain("本单元没有标出要看的行");
  });
});

describe("collapsed strip and summary bar (§18.14.4, §18.14.5)", () => {
  it("collapsed: «, the assessment, failed runs, key lines and the current one", () => {
    const { unit, evidenceById } = setup();
    const html = render(createElement(UnitAsideStrip, { unit, evidenceById, current: 2, onExpand: () => {} }));
    expect(html).toContain("展开单元侧栏");
    expect(html).toContain("agent 自评：确定有问题");
    expect(html).toContain("1 条 run 证据失败");
    expect(html).toContain(`${unit.keyLines.length} 处要看的行`);
    expect(html).toContain("②");
  });

  it("collapsed: no failure badge without failed runs, no current number before reading starts", () => {
    const { unit, evidenceById } = setup();
    const clean = { ...unit, selfAssessment: { ...unit.selfAssessment!, evidenceIds: ["e1"] } };
    const html = render(createElement(UnitAsideStrip, { unit: clean, evidenceById, current: null, onExpand: () => {} }));
    expect(html).not.toContain("run 证据失败");
    expect(html).not.toContain("正在读");
  });

  it("below 1200 px: one line of figures, shorter at ≤ 600 px, closed until clicked", () => {
    const { props } = setup();
    const wide = render(createElement(UnitBrief, { ...props, compact: false }));
    expect(wide).toContain("确定有问题");
    expect(wide).toContain("3 条证据");
    expect(wide).toContain("1 失败");
    expect(wide).toContain("3 处要看的行");
    expect(wide).toContain('aria-expanded="false"');
    expect(wide).not.toContain("rv-brief-panel");
    const narrow = render(createElement(UnitBrief, { ...props, compact: true }));
    expect(narrow).not.toContain("条证据");
    expect(narrow).toContain("3 处");
    expect(narrow).not.toContain("处要看的行");
  });
});

describe("full-screen layout with the unit sidebar (§18.10.3)", () => {
  const css = readFileSync(new URL("../apps/web/src/styles.css", import.meta.url), "utf8");
  const rule = (selector: string) => {
    const start = css.indexOf(`${selector}{`);
    expect(start, selector).toBeGreaterThanOrEqual(0);
    return css.slice(start + selector.length + 1, css.indexOf("}", start));
  };

  it("drops the centred max-width and puts the sidebar in a fixed column at the right edge", () => {
    expect(rule(".review-view .rv-fullscreen .rv-main-inner:has(.rv-unit-layout.rv-aside-open)")).toContain("max-width:none");
    expect(rule(".review-view .rv-fullscreen .rv-main-inner:has(.rv-unit-layout.rv-aside-open)")).toContain("padding-right:0");
    expect(rule(".review-view .rv-fullscreen .rv-unit-layout.rv-aside-open")).toContain("grid-template-columns:minmax(0,1fr) 272px");
    // The rule comes after the windowed 1600 px cap, so it wins on order as well as specificity.
    expect(css.indexOf(".review-view .rv-fullscreen .rv-main-inner:has(")).toBeGreaterThan(css.indexOf(".review-view .rv-main-inner:has(.rv-unit-layout.rv-aside-open){max-width:1600px"));
  });

  it("makes the sidebar a full-height column from the top, not a floating card", () => {
    const aside = rule(".review-view .rv-fullscreen .rv-unit-aside");
    expect(aside).toContain("top:var(--rv-banner-h,0px)");
    expect(aside).toContain("height:calc(var(--rv-main-h,100vh) - var(--rv-banner-h,0px))");
    expect(aside).toContain("border-radius:0");
  });

  it("centres the dock over the diff column, clear of the sidebar", () => {
    expect(rule(".review-view:has(.rv-fullscreen .rv-unit-layout.rv-aside-open) .rv-action-dock,.review-view:has(.rv-fullscreen .rv-unit-layout.rv-aside-open) .rv-toast")).toBe("left:calc((100vw - 272px)/2)");
    expect(rule(".review-view:has(.rv-fullscreen .rv-unit-layout.rv-aside-open) .rv-action-dock")).toBe("max-width:calc(100vw - 272px - 40px)");
  });

  it("runs an added / removed line's tint under the annotation column", () => {
    expect(rule(".review-view .rv-fullscreen .rv-diff-table td.rv-code-cell.rv-add+td.rv-annotation-cell")).toBe("background:var(--diff-add-bg)");
    expect(rule(".review-view .rv-fullscreen .rv-diff-table td.rv-code-cell.rv-del+td.rv-annotation-cell")).toBe("background:var(--diff-del-bg)");
  });
});
