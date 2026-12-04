import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

import type { ReviewViewHoverSymbol, ReviewViewHoverToken } from "../packages/shared/src/index.ts";

import { cardContent, cleanRefs, crumbs, definitionLabel, drillInto, refSegments, refTarget } from "../apps/web/src/views/review/hover.ts";
import { CardCode, DrillHeader } from "../apps/web/src/views/review/HoverViews.tsx";

// React lives in the web workspace only (see ui-review-view-hover.test.ts).
const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

/** §18.8.12 hover card drill-down: the card's pure state and what it draws. */

const SIGNATURE = '(method) TaskStore.updateTaskIfStatus(id: string, status: Task["status"], patch: UpdateTaskPatch): Promise<Task | undefined>';
const at = (name: string, from = 0) => SIGNATURE.indexOf(name, from);

const symbols: Record<string, ReviewViewHoverSymbol> = {
  "0": {
    name: "Task",
    kind: "interface",
    text: "interface Task {\n  status: TaskStatus;\n  project: ProjectRef;\n}",
    refs: [
      { at: 27, len: 10, id: "2" },
      { at: 50, len: 10 },
    ],
    def: { path: "packages/shared/src/types.ts", line: 95 },
    truncated: true,
  },
  "1": { name: "UpdateTaskPatch", kind: "type", text: 'type UpdateTaskPatch = Partial<Pick<Task, "status">>', refs: [{ at: 36, len: 4, id: "0" }] },
  "2": { name: "TaskStatus", kind: "type", text: 'type TaskStatus = "PENDING" | "RUNNING"', doc: "Lifecycle of a task row.", def: { path: "packages/shared/src/types.ts", line: 33, fileId: "f-types" } },
};

const token: ReviewViewHoverToken = {
  line: 812,
  col: 40,
  len: 18,
  hover: SIGNATURE,
  def: { path: "apps/server/src/store.ts", line: 1640 },
  refs: [
    { at: at("Task["), len: 4, id: "0" },
    { at: at("UpdateTaskPatch"), len: 15, id: "1" },
    { at: at("Task |"), len: 4, id: "0" },
    { at: at("TaskStore"), len: 9, id: "9" },
  ],
};

describe("§18.8.12 refs in a card's text", () => {
  it("keeps refs inside the text, sorted, dropping overlaps", () => {
    expect(cleanRefs("abcdef", [{ at: 3, len: 2, id: "b" }, { at: 0, len: 2, id: "a" }, { at: 1, len: 2, id: "x" }, { at: 5, len: 4, id: "y" }])).toEqual([
      { at: 0, len: 2, id: "a" },
      { at: 3, len: 2, id: "b" },
    ]);
  });

  it("cuts a line at its refs, a ref crossing the line end cut with it", () => {
    expect(refSegments([{ at: 2, len: 3, id: "a" }, { at: 8, len: 4, id: "b" }], 0, 10)).toEqual([
      { start: 0, end: 2 },
      { start: 2, end: 5, ref: { at: 2, len: 3, id: "a" } },
      { start: 5, end: 8 },
      { start: 8, end: 10, ref: { at: 8, len: 4, id: "b" } },
    ]);
    expect(refSegments([], 4, 6)).toEqual([{ start: 4, end: 6 }]);
  });

  it("tells a symbol from an unresolved name, and leaves a ref to a missing symbol plain", () => {
    expect(refTarget({ at: 0, len: 1, id: "0" }, symbols)).toMatchObject({ kind: "symbol", id: "0" });
    expect(refTarget({ at: 0, len: 1 }, symbols)).toEqual({ kind: "unresolved" });
    expect(refTarget({ at: 0, len: 1, id: "9" }, symbols)).toBeNull();
  });
});

describe("§18.8.12 navigation inside the card", () => {
  it("drills one level per step; the current symbol again is no step", () => {
    expect(drillInto([], "0")).toEqual(["0"]);
    expect(drillInto(["0"], "2")).toEqual(["0", "2"]);
    expect(drillInto(["0", "2"], "2")).toEqual(["0", "2"]);
  });

  it("shows the token's signature at the top and a symbol's declaration below it", () => {
    expect(cardContent(token, "apps/server/src/worker.ts", [], symbols)).toMatchObject({ text: SIGNATURE, lang: "typescript", truncated: false, def: token.def });
    expect(cardContent(token, "src/a.vue", ["0", "2"], symbols)).toMatchObject({ id: "2", text: symbols["2"]!.text, doc: "Lifecycle of a task row.", lang: "typescript" });
    expect(cardContent(token, "a.ts", ["0"], symbols)).toMatchObject({ id: "0", truncated: true });
    // A trail through a symbol the slice lacks falls back to the deepest one it has.
    expect(cardContent(token, "a.ts", ["0", "7"], symbols)).toMatchObject({ id: "0" });
  });

  it("builds the breadcrumb from the token down, folding the middle past four crumbs", () => {
    expect(crumbs("updateTaskIfStatus", ["0", "2"], symbols)).toEqual([
      { level: 0, label: "updateTaskIfStatus", current: false },
      { level: 1, label: "Task", current: false },
      { level: 2, label: "TaskStatus", current: true },
    ]);
    const deep = crumbs("run", ["1", "0", "2", "0"], symbols);
    expect(deep).toEqual([
      { level: 0, label: "run", current: false },
      { ellipsis: true },
      { level: 3, label: "TaskStatus", current: false },
      { level: 4, label: "Task", current: true },
    ]);
  });

  it("labels the mini-card's definition line", () => {
    expect(definitionLabel({ path: "packages/shared/src/types.ts", line: 33 })).toBe("定义位置 · types.ts:33");
    expect(definitionLabel({ path: "dist/reactivity.d.ts", line: 285, external: "@vue/reactivity@3.4.21" })).toBe("定义在依赖 @vue/reactivity@3.4.21 中");
    expect(definitionLabel(undefined)).toBeNull();
  });
});

describe("§18.8.12 what the card draws", () => {
  const noop = () => undefined;

  it("draws resolved names as buttons, the unresolved one muted, a missing symbol as plain text", () => {
    const html = renderToStaticMarkup(createElement(CardCode, { content: { text: SIGNATURE, refs: token.refs, lang: "typescript" }, symbols, onDrill: noop }));
    expect(html.match(/class="rv-sym"/g)).toHaveLength(3);
    expect(html).toContain('data-sym="0"');
    expect(html).toContain('aria-label="查看 UpdateTaskPatch 的声明"');
    expect(html).not.toContain('data-sym="9"');
    expect(html.replace(/<[^>]+>/g, "").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">")).toBe(SIGNATURE);
    const declaration = renderToStaticMarkup(createElement(CardCode, { content: { text: symbols["0"]!.text, refs: symbols["0"]!.refs, lang: "typescript" }, symbols, onDrill: noop }));
    expect(declaration).toContain('<span class="rv-sym-unresolved" data-tip="未能解析 ProjectRef 的定义">');
  });

  it("marks the name whose mini-card is open", () => {
    const html = renderToStaticMarkup(createElement(CardCode, { content: { text: SIGNATURE, refs: token.refs, lang: "typescript" }, symbols, peekId: "1", onDrill: noop }));
    expect(html).toMatch(/aria-controls="rv-hover-peek" aria-expanded="true" aria-label="查看 UpdateTaskPatch 的声明"/);
  });

  it("draws plain text without refs (an index from before drill-down)", () => {
    const html = renderToStaticMarkup(createElement(CardCode, { content: { text: SIGNATURE, lang: "typescript" }, symbols, onDrill: noop }));
    expect(html).not.toContain("rv-sym");
  });

  it("heads a drilled card with ←, the breadcrumb and the pin line", () => {
    const html = renderToStaticMarkup(createElement(DrillHeader, { name: "updateTaskIfStatus", trail: ["0", "2"], symbols, onLevel: noop, onClose: noop }));
    expect(html).toContain('aria-label="返回上一层"');
    expect(html).toContain('<button class="rv-crumb-root" title="updateTaskIfStatus" type="button">updateTaskIfStatus</button>');
    expect(html).toContain('<button title="Task" type="button">Task</button>');
    expect(html).toContain('<strong aria-current="page">TaskStatus</strong>');
    expect(html).toContain("已钉住 · Esc 关闭");
  });
});
