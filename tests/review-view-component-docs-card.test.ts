import { createRequire } from "node:module";

import { describe, expect, it } from "vitest";

import type { ReviewViewComponentDocCard, ReviewViewHoverToken } from "../packages/shared/src/index.ts";
import { cardOf, componentLevel, docColumn, docEmptyReason, docKeyAt, docRefOf, docTitle, memberFacts, memberRow, memberType, parentText, sourceText } from "../apps/web/src/views/review/component-docs.ts";
import { ComponentDocPane } from "../apps/web/src/views/review/ComponentDocViews.tsx";
import { cardPosition, lockedCardPosition, lockedCardTop, settleTabSwitch } from "../apps/web/src/views/review/hover.ts";

// React lives in the web workspace only (see ui-review-view-hover.test.ts).
const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

/** §18.8.21 the hover card's component documentation: which tokens get tabs, and what a prop's card shows. */

const CARD: ReviewViewComponentDocCard = {
  component: "DemoModal",
  package: "@demo/ui",
  title: "Modal",
  props: [
    { label: "modelValue/v-model", names: ["modelValue"], type: "Boolean", default: "false", description: "是否打开" },
    { label: "size", names: ["size"], type: "String", default: "md", options: "sm, md", description: "宽度" },
    { label: "top", names: ["top"], type: "String", options: "-", description: "距顶部" },
  ],
  events: [{ label: "confirm", names: ["confirm"], params: "()", description: "确认" }, { label: "after-close", names: ["afterClose"], description: "关闭后" }],
  slots: [{ label: "footer", names: ["footer"], params: "{ ok }", description: "底部" }],
  source: { kind: "configured", url: "http://docs.internal/components/modal.md" },
};

const member = (kind: "prop" | "event" | "slot", name: string, extra: object = {}): Pick<ReviewViewHoverToken, "hover" | "member"> => ({
  hover: `(property) ${name}?: string | undefined`,
  member: { name: "DemoModal", package: "@demo/ui", kind, member: name, doc: "k", ...extra },
});

describe("§18.8.21 component docs on the card", () => {
  it("gives tabs to component tags and their attributes only", () => {
    expect(docRefOf({ component: { name: "DemoModal" } })).toEqual({ name: "DemoModal" });
    expect(docRefOf(member("prop", "size"))).toMatchObject({ member: "size" });
    expect(docRefOf({})).toBeUndefined();
    expect(cardOf({ doc: "k" }, { componentDocs: { k: CARD } })).toBe(CARD);
    expect(cardOf({}, { componentDocs: { k: CARD } })).toBeUndefined();
    expect(docTitle({ name: "DemoModal", package: "@demo/ui" })).toEqual({ kind: "组件", name: "DemoModal", owner: "@demo/ui" });
    expect(docTitle(member("event", "confirm").member!)).toEqual({ kind: "事件", name: "confirm", owner: "DemoModal" });
  });

  it("reads a prop's type off its hover", () => {
    expect(memberType('(property) size?: "sm" | "md" | undefined')).toBe('"sm" | "md"');
    expect(memberType("(property) title: string | undefined")).toBe("string | undefined");
    expect(memberType('(property) "onUpdate:modelValue"?: ((value: boolean) => any) | undefined')).toBe("((value: boolean) => any)");
  });

  it("takes type from TS, default and description from the docs, then JSDoc", () => {
    expect(memberFacts(member("prop", "size"), CARD)).toEqual({
      type: { value: "string" },
      default: { value: "md", source: "doc" },
      options: { value: "sm, md", source: "doc" },
      description: { value: "宽度", source: "doc" },
    });
    // A union of literals already lists the options.
    expect(memberFacts({ ...member("prop", "size"), hover: '(property) size?: "sm" | "md" | undefined' }, CARD).options).toBeUndefined();
    const jsdoc = member("prop", "width", { jsdoc: { default: "100", description: "宽度（像素）" } });
    expect(memberFacts(jsdoc, CARD)).toEqual({ type: { value: "string" }, default: { value: "100", source: "jsdoc" }, description: { value: "宽度（像素）", source: "jsdoc" } });
    expect(memberFacts(member("prop", "nothing"), undefined)).toEqual({ type: { value: "string" } });
    expect(memberRow(CARD, { kind: "prop", member: "modelvalue" })?.label).toBe("modelValue/v-model");
    expect(memberRow(CARD, { kind: "slot", member: "footer" })?.params).toBe("{ ok }");
    // The extractor keeps an event's hyphens; the docs camelize it.
    expect(memberRow(CARD, { kind: "event", member: "after-close" })?.description).toBe("关闭后");
    expect(memberRow({ ...CARD, events: [{ label: "update:modelValue", names: ["update:modelValue"], description: "更新" }] }, { kind: "event", member: "update:modelValue" })?.description).toBe("更新");
    expect(memberFacts(member("event", "confirm"), CARD)).toMatchObject({ params: { value: "()", source: "doc" }, description: { value: "确认", source: "doc" } });
  });

  it("says why a component has no documentation", () => {
    const ref = { name: "DemoModal", package: "@demo/ui" };
    expect(docEmptyReason(ref, {}).text).toContain("重新生成");
    expect(docEmptyReason(ref, { componentDocs: { packages: [{ package: "@demo/ui", status: "none" }] } }).text).toContain("REVIEW_VIEW_COMPONENT_DOCS_SOURCES");
    expect(docEmptyReason(ref, { componentDocs: { packages: [{ package: "@demo/ui", status: "error", reason: "HTTP 404", url: "http://x/llms.txt" }] } })).toMatchObject({
      title: "获取文档失败",
      error: "HTTP 404",
      url: "http://x/llms.txt",
    });
    expect(docEmptyReason(ref, { componentDocs: { packages: [{ package: "@demo/ui", status: "ready" }] } }).title).toBe("@demo/ui 的 llms.txt 里没有 DemoModal");
    expect(docEmptyReason({ name: "Local" }, { componentDocs: { packages: [] } }).text).toContain("不来自组件库");
  });

  it("shows where the documentation came from", () => {
    expect(sourceText(CARD)).toBe("docs.internal/components/modal.md");
    expect(sourceText({ source: { kind: "package", url: "@demo/ui/llms.txt" } })).toBe("包内 @demo/ui/llms.txt");
  });
});

describe("§18.8.21 the documentation at each entry: the tag, a drilled level, the definition peek", () => {
  const tag: Pick<ReviewViewHoverToken, "component" | "member"> = { component: { name: "DemoLabelExtend", package: "@example-ui/extend", doc: "@example-ui/extend@1.27.1#DemoLabelExtend" } };
  const key = tag.component!.doc;

  it("hovering the tag: tabs and its doc", () => {
    expect(componentLevel(tag)).toBe(true);
    expect(docKeyAt(tag)).toBe(key);
    expect(componentLevel({})).toBe(false);
  });

  it("drilled into the component itself (demo-label-extend › DemoLabelExtend): still the component; a type below it is not", () => {
    expect(componentLevel(tag, { name: "DemoLabelExtend", external: "@example-ui/extend@1.27.1" })).toBe(true);
    expect(docKeyAt(tag, { name: "DemoLabelExtend" })).toBe(key);
    expect(componentLevel(tag, { name: "LabelExtendColor", external: "@example-ui/extend@1.27.1" })).toBe(false);
    // The same name from another library is not this component.
    expect(componentLevel(tag, { name: "DemoLabelExtend", external: "@other/ui@2.0.0" })).toBe(false);
    // An attribute's card has tabs only at the attribute itself.
    expect(componentLevel(member("prop", "size"), { name: "DemoModal" })).toBe(false);
    expect(componentLevel(member("prop", "size"))).toBe(true);
  });

  it("the definition peek reached through a lookup: the doc only at a level that is the component", () => {
    expect(docKeyAt(tag, { name: "DemoLabelExtend", external: "@example-ui/extend@1.27.1" })).toBe(key);
    expect(docKeyAt(tag, { name: "LabelExtendColor" })).toBeUndefined();
  });
});

describe("§18.8.21 a sub-component's documentation and the members table's layout", () => {
  it("says which parent page a sub-component's documentation is from", () => {
    expect(parentText({ ...CARD, component: "DemoDropdownItem", parent: { title: "Dropdown", via: "heading" } })).toBe("来自 Dropdown 文档（DemoDropdownItem 一节）");
    expect(parentText({ ...CARD, component: "DemoStepPanel", props: [], events: [], slots: [], parent: { title: "Steps", via: "prefix" } })).toBe(
      "来自 Steps 文档 · 没有 DemoStepPanel 专属的段落，以下是 Steps 的摘要",
    );
    expect(parentText(CARD)).toBe("");
  });

  it("tells a page table's columns apart by header", () => {
    expect(["Name", "Types", "默认值", "描述", "options"].map(docColumn)).toEqual(["name", "type", "default", "desc", "options"]);
    expect(docColumn("参数", 1)).toBe("type");
  });

  it("draws the table in a sideways scroller; names break only between aliases, types only after「|」", () => {
    const html = renderToStaticMarkup(
      createElement(ComponentDocPane, {
        card: { ...CARD, props: [{ label: "v-model:active-index/active-index", names: ["activeIndex"], type: "'normal' | 'fullscreen'", default: "'normal'", description: "当前处于第几步" }] },
      }),
    );
    expect(html).toContain('class="rv-doc-table-scroll"');
    expect(html).toContain('<td class="rv-col-name"><code><span class="rv-doc-unit">v-model:active-index/</span><wbr/><span class="rv-doc-unit">active-index</span></code></td>');
    expect(html).toContain('<span class="rv-doc-unit">&#x27;normal&#x27; |</span><wbr/><span class="rv-doc-unit"> &#x27;fullscreen&#x27;</span>');
    expect(html).toContain('<td class="rv-col-default">');
  });

  it("the「文档」tab keeps its width by moving left, shrinking only past the viewport", () => {
    const viewport = { width: 1200, top: 0, bottom: 900 };
    const anchor = { left: 900, top: 100, bottom: 120 };
    expect(cardPosition(anchor, 820, 300, viewport, { keepWidth: true })).toMatchObject({ left: 368, width: 820 });
    expect(cardPosition(anchor, 560, 300, viewport)).toMatchObject({ left: 900, width: 288 });
    expect(cardPosition(anchor, 820, 300, { ...viewport, width: 600 }, { keepWidth: true })).toMatchObject({ left: 12, width: 576 });
  });

  /**
   * The card as the page lays it out: tabs at the right end of its top row (`.rv-card-tabs [role=tab]`, flex:none),
   * 「类型」and「文档」48 px wide with a 2 px gap, 8 px padding on the right.
   */
  const tabAt = (index: number) => (card: { left: number; top: number; width: number }) => ({ left: card.left + card.width - 8 - (2 - index) * 48 - (1 - index) * 2, top: card.top + 6 });
  const viewport = { width: 1440, top: 56, bottom: 812 };

  const cases: [string, { left: number; top: number; bottom: number }, number][] = [
    ["the token near the right edge (the card moves left)", { left: 1100, top: 300, bottom: 320 }, 820],
    ["the card above the token (flipped)", { left: 900, top: 760, bottom: 780 }, 820],
    ["the token near the left edge (the card narrows, its right end where it was)", { left: 200, top: 300, bottom: 320 }, 748],
  ];
  for (const [where, anchor, docWidth] of cases) {
    it(`a tab switch keeps the pressed tab under the pointer: ${where}`, () => {
      const typeCard = cardPosition(anchor, 560, 260, viewport);
      const docTab = tabAt(1);
      const before = docTab(typeCard);
      // The「文档」tab is 820 wide and taller: where it would go on its own, then settled.
      const docCard = settleTabSwitch(cardPosition(anchor, 820, 520, viewport, { keepWidth: true }), before, viewport, docTab);
      expect(docTab(docCard)).toEqual(before);
      expect(docCard.width).toBe(docWidth);
      // The card stays there (following the token) while the tab is open, whatever its height does now.
      const lock = { ...docCard, anchor };
      expect(lockedCardPosition(lock, anchor, docCard.width, viewport)).toEqual(docCard);
      expect(lockedCardPosition(lock, { left: anchor.left, top: anchor.top - 40 }, docCard.width, viewport)).toMatchObject({ left: docCard.left, top: docCard.top - 40 });
      // And back:「类型」stays put too.
      const typeTab = tabAt(0);
      const back = typeTab(docCard);
      const again = settleTabSwitch(lockedCardPosition(lock, anchor, 560, viewport), back, viewport, typeTab);
      expect(typeTab(again)).toEqual(back);
    });
  }

  it("a locked card near the bottom moves up only as far as its content needs (it is pinned, so it stays open)", () => {
    const band = { top: 56, bottom: 812 };
    expect(lockedCardTop(300, 520, band)).toBe(300);
    // 67 px left below: up to 320 px of room.
    expect(lockedCardTop(737, 520, band)).toBe(484);
    // Short content needs only its own height.
    expect(lockedCardTop(737, 60, band)).toBe(737);
  });

  it("a viewport too narrow for both keeps the card inside it", () => {
    const narrow = { width: 400, top: 0, bottom: 800 };
    const anchor = { left: 300, top: 100, bottom: 120 };
    const before = tabAt(1)(cardPosition(anchor, 560, 260, narrow));
    const settled = settleTabSwitch(cardPosition(anchor, 820, 520, narrow, { keepWidth: true }), before, narrow, tabAt(1));
    expect(settled.left).toBeGreaterThanOrEqual(12);
    expect(settled.left + settled.width).toBeLessThanOrEqual(388);
  });
});
