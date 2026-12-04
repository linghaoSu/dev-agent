import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { NormalizedUnit } from "../packages/shared/src/index.ts";
import { NextUnitLink, ReviewDock } from "../apps/web/src/views/review/ReviewViewPage.tsx";

/**
 * docs/design/review-view-design.md §18.13.5: once a batch review has drafts,
 * the review dock replaces the unit page's dock. It must carry the unit dock's
 * 「下一个」along — in fullscreen there is no sidebar, so dropping it left only
 * `j` / `k` to move on — and leave the dock as it was everywhere else.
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
const css = readFileSync(new URL("../apps/web/src/styles.css", import.meta.url), "utf8");

const unit = { unitId: "g1.u4", title: "Synthetic text 9" } as NormalizedUnit;
const next = createElement(NextUnitLink, { next: { unit }, homeHref: "/reviews/x", depth: "explained" });
const publish = { enabled: true };

describe("review dock on a unit page (§18.13.5)", () => {
  it("keeps「下一个」after「提交评审」, so it stays clickable and is the last stop in tab order", () => {
    const html = render(createElement(ReviewDock, { count: 1, publish, onOpen: () => {}, next }));
    expect(html).toContain("待提交 1 条");
    expect(html).toMatch(/提交评审[\s\S]*class="rv-btn rv-ghost rv-next-unit"[^>]*href="\/\?unit=g1\.u4&amp;depth=explained"/);
    expect(html).toContain(`<span class="rv-next-name">：${unit.title}</span>`);
  });

  it("keeps the last unit's「回到总览」too", () => {
    const html = render(createElement(ReviewDock, { count: 2, publish, onOpen: () => {}, next: createElement(NextUnitLink, { next: null, homeHref: "/reviews/x", depth: "" }) }));
    expect(html).toMatch(/提交评审[\s\S]*href="\/reviews\/x"[^>]*>回到总览/);
  });

  it("is unchanged where there is no unit to move on from (file view, landing page)", () => {
    const html = render(createElement(ReviewDock, { count: 1, publish, onOpen: () => {} }));
    expect(html).not.toContain("rv-next-unit");
    expect(html).toContain('class="rv-action-dock rv-review-dock"');
  });

  it("puts the disabled reason on its own row without displacing「下一个」", () => {
    const html = render(createElement(ReviewDock, { count: 1, publish: { enabled: false, reason: "没有权限" }, onOpen: () => {}, next }));
    expect(html).toContain("rv-has-reason");
    expect(html).toMatch(/rv-next-unit[\s\S]*rv-dock-disabled-reason/);
    // Three grid columns: coverage, 提交评审, 下一个; the reason spans them all.
    expect(css).toContain(".review-view .rv-action-dock.rv-has-reason{display:grid;grid-template-columns:auto auto auto;");
  });
});

describe("dock width with「下一个」(§18.13.5)", () => {
  it("lets only the next link shrink, truncating the unit title instead of overflowing the dock", () => {
    expect(css).toContain(".review-view .rv-action-dock:has(> .rv-next-unit) > :not(.rv-next-unit){flex:none}");
    expect(css).toContain(".review-view .rv-action-dock .rv-next-unit{min-width:0;flex-shrink:1}");
    expect(css).toContain(".review-view .rv-next-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}");
  });

  it("drops the title on phones in the review dock, leaving「下一个 →」", () => {
    expect(css).toContain("@media (max-width:600px){.review-view .rv-review-dock .rv-next-name{display:none}}");
  });
});
