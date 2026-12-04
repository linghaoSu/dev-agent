import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ReviewViewHoverIndex, ReviewViewHoverToken } from "../packages/shared/src/index.ts";
import {
  attachComponentDocs,
  linkLookupComponentDocs,
  nearestDocKey,
  capDoc,
  clearSiteIndexes,
  componentKeys,
  headingKind,
  matchComponent,
  membersFor,
  memberNames,
  prefixPages,
  packageRootOf,
  parseComponentDocsSources,
  parseDocPage,
  parseLlmsTxt,
  sourceFor,
  type ComponentDocsDeps,
  componentDocsFetch,
  isLocalAddress,
  isLocalHost,
  localOnlyLookup,
  type DocsFetch,
} from "../apps/server/src/modules/review-view/component-docs.ts";

/**
 * §18.8.21 component documentation from llms.txt. Fixtures are written for
 * these tests in the shape a VitePress llms plugin emits; no library's own text.
 */

const LLMS = [
  "# Demo UI",
  "> Components for tests",
  "## Files",
  "- [Full documentation](llms-full.txt)",
  "## Components",
  "",
  "- [Modal](./components/modal.md): 模态框，承载需要专注完成的操作",
  "  - [Basic](./src/components/modal/demo/basic.vue) Source: `src/components/modal/demo/basic.vue`",
  "- [Action Icon](./components/action-icon.md): 图标按钮",
  "## Guide",
  "- [Modal guide](./guide/modal.md): 不是组件页",
  "",
].join("\n");

const MODAL_PAGE = [
  "# Modal",
  "> Source doc: [docs/components/modal.md](../docs/components/modal.md)",
  "一个测试用的模态框组件",
  "## Demo Index",
  "",
  "- [Basic](../src/components/modal/demo/basic.vue)",
  "  - Source: `src/components/modal/demo/basic.vue`",
  "",
  "## Usage",
  "",
  "```vue",
  '<demo-modal v-model="open" size="sm" />',
  "```",
  "",
  "### Basic",
  "",
  "> Demo code: [src/components/modal/demo/basic.vue](../src/components/modal/demo/basic.vue)",
  "",
  "```html",
  "<div>two</div>",
  "```",
  "",
  "```html",
  "<div>three</div>",
  "```",
  "",
  "## Spec",
  "",
  "```ts",
  "type Size = 'sm' | 'md';",
  "```",
  "",
  "| name | type | default | options | description |",
  "| ---- | ---- | ------- | ------- | ----------- |",
  "| modelValue/v-model | Boolean | false | | 是否打开 |",
  "| size | String | md | sm, md | 宽度档位，见 [尺寸](#size) |",
  "| close-on-click-outside | Boolean | false | | 点击遮罩关闭 |",
  "| appendTo | String \\| HTMLElement | 'body' | - | 挂载位置 `Teleport` |",
  "",
  "### Event",
  "",
  "| name | description |",
  "| ---- | ----------- |",
  "| confirm | 点击确认 |",
  "",
  "### Slots",
  "",
  "| name | variable | description |",
  "| ---- | -------- | ----------- |",
  "| footer | `{ onConfirm }` | 底部 |",
  "",
  "#### Selected slots Attribute",
  "",
  "| props | type | descriptions |",
  "| ----- | ---- | ------------ |",
  "| x | string | not a slot |",
  "",
  "## Option 组件设计",
  "",
  "### Props",
  "",
  "| name | type | default | description |",
  "| ---- | ---- | ------- | ----------- |",
  "| value | String | | 另一个组件的属性 |",
  "",
  "<div class=\"raw\">html</div>",
  "",
].join("\n");

/** Shapes of real component pages that hold several components' tables (written for the test). */
const SCOPED_PAGE = [
  "# Form Item",
  "一个表单项。",
  "## Spec",
  "",
  "```typescript",
  "type Validator = (value: string) => boolean;",
  "```",
  "",
  "| Name | Types | 默认值 | 描述 |",
  "| ---- | ----- | ------ | ---- |",
  "| title | String | '' | - |",
  "| content/v-model:content | String | '' | 传入的内容，可被双向绑定 |",
  "",
  "### Emits",
  "",
  "| Name | Types | 描述 |",
  "| ---- | ----- | ---- |",
  "| change | String | - |",
  "",
  "## Detail Design",
  "### DemoFormItem Props",
  "| name | type | default | options | description |",
  "| ---- | ---- | ------- | ------- | ----------- |",
  "| rules | Object | - | | 校验规则 |",
  "### DemoFormItem Slots",
  "| name | parameter | description |",
  "| ---- | --------- | ----------- |",
  "| error | `{ message }` | 错误信息 |",
  "### DemoFormItem Event",
  "| name | arguments | description |",
  "| ---- | --------- | ----------- |",
  "| validate | valid: boolean | 校验之后 |",
  "## Props",
  "### Card",
  "| name | type | default | description |",
  "| ---- | ---- | ------- | ----------- |",
  "| bordered | Boolean | false | 边框 |",
  "### Card Header",
  "| name | type | default | description |",
  "| ---- | ---- | ------- | ----------- |",
  "| title | String | '' | 标题 |",
  "## Slots",
  "### Card",
  "| name | description |",
  "| ---- | ----------- |",
  "| default | 内容 |",
  "### Tab Props",
  "#### demo-tabs",
  "| name | type | default | options | description |",
  "| ---- | ---- | ------- | ------- | ----------- |",
  "| modelValue | String | | | 当前页签 |",
  "#### demo-tab-item",
  "| name | type | default | options | description |",
  "| ---- | ---- | ------- | ------- | ----------- |",
  "| disabled | Boolean | false | | 禁用 |",
  "### Nav Event",
  "| name | paramter | description |",
  "| ---- | -------- | ----------- |",
  "| select | key | 选中 |",
  "### Nav-Item Prop",
  "| 属性 | 说明 | 类型 | 默认值 |",
  "| ---- | ---- | ---- | ------ |",
  "| to | 跳转地址 | String | '' |",
  "",
].join("\n");

describe("§18.8.21 parsing", () => {
  it("reads llms.txt link items with their section, skipping nested demo links", () => {
    const entries = parseLlmsTxt(LLMS);
    expect(entries.map((entry) => [entry.title, entry.section])).toEqual([
      ["Full documentation", "Files"],
      ["Modal", "Components"],
      ["Action Icon", "Components"],
      ["Modal guide", "Guide"],
    ]);
    expect(entries[1]).toMatchObject({ href: "./components/modal.md", summary: "模态框，承载需要专注完成的操作" });
  });

  it("matches a component by its name without the library prefix, preferring the Components section", () => {
    const entries = parseLlmsTxt(LLMS);
    expect(componentKeys("DemoModal")).toEqual(["demomodal", "modal"]);
    expect(matchComponent(entries, "DemoModal")?.href).toBe("./components/modal.md");
    expect(matchComponent(entries, "DemoActionIcon")?.title).toBe("Action Icon");
    expect(matchComponent(entries, "ActionIcon")?.title).toBe("Action Icon");
    expect(matchComponent(entries, "DemoTable")).toBeUndefined();
  });

  it("cuts a page into blocks and reads the first props / events / slots tables", () => {
    const page = parseDocPage(MODAL_PAGE);
    expect(page.title).toBe("Modal");
    expect(page.summary).toBe("一个测试用的模态框组件");
    expect(page.props.map((member) => member.names)).toEqual([["modelValue"], ["size"], ["closeOnClickOutside"], ["appendTo"]]);
    expect(page.props[1]).toMatchObject({ label: "size", type: "String", default: "md", options: "sm, md", description: "宽度档位，见 尺寸" });
    expect(page.props[3]).toMatchObject({ type: "String | HTMLElement", default: "'body'", description: "挂载位置 `Teleport`" });
    expect(page.props[3]!.options).toBeUndefined();
    expect(page.events).toEqual([{ label: "confirm", names: ["confirm"], description: "点击确认" }]);
    expect(page.slots).toEqual([{ label: "footer", names: ["footer"], params: "`{ onConfirm }`", description: "底部" }]);
    // Demo Index, Source / Demo code lines and HTML are gone; the third free code block is counted, the Spec one kept.
    const text = JSON.stringify(page.blocks);
    expect(text).not.toContain("Demo Index");
    expect(text).not.toContain("Demo code");
    expect(text).not.toContain("raw");
    const code = page.blocks.filter((block) => block.kind === "code");
    expect(code.map((block) => (block.kind === "code" ? block.text : ""))).toEqual(['<demo-modal v-model="open" size="sm" />', "<div>two</div>", "type Size = 'sm' | 'md';"]);
    expect(page.blocks.at(-1)).toEqual({ kind: "note", text: "另有 1 段代码未列出，见文档站" });
  });

  it("reads a member kind from a heading on its own or after a component name", () => {
    expect(headingKind("Spec")).toEqual({ kind: "props" });
    expect(headingKind("Emits")).toEqual({ kind: "events" });
    expect(headingKind("Button Props")).toEqual({ kind: "props", name: "Button" });
    expect(headingKind("Breadcrumb-Item Prop")).toEqual({ kind: "props", name: "Breadcrumb-Item" });
    expect(headingKind("DemoFormItemValidate Event")).toEqual({ kind: "events", name: "DemoFormItemValidate" });
    expect(headingKind("Card Header Slots")).toEqual({ kind: "slots", name: "Card Header" });
    expect(headingKind("按钮属性")).toEqual({ kind: "props", name: "按钮" });
    // A demo heading glued to the word is not a members heading; neither is a plain section.
    expect(headingKind("IconProps")).toBeUndefined();
    expect(headingKind("Detail Design")).toBeUndefined();
    expect(headingKind("Methods")).toBeUndefined();
  });

  it("reads the members of every component a page documents, by the headings above each table", () => {
    // The shapes of the example-ui pages that read nothing before: a kind after the name, a kind with the
    // component below it, Chinese / misspelt columns, and a Spec with a type block before its table.
    const page = parseDocPage(SCOPED_PAGE);
    expect(page.tables.map((table) => [table.kind, table.scope ?? null, table.members.length])).toEqual([
      ["props", null, 2],
      ["events", null, 1],
      ["props", "DemoFormItem", 1],
      ["slots", "DemoFormItem", 1],
      ["events", "DemoFormItem", 1],
      ["props", "Card", 1],
      ["props", "Card Header", 1],
      ["slots", "Card", 1],
      ["props", "demo-tabs", 1],
      ["props", "demo-tab-item", 1],
      ["events", "Nav", 1],
      ["props", "Nav-Item", 1],
    ]);
    // The page's own (unnamed) Spec: Types / 默认值 / 描述, after a code block.
    expect(page.props[1]).toEqual({ label: "content/v-model:content", names: ["content"], type: "String", default: "''", description: "传入的内容，可被双向绑定" });
    expect(page.events).toEqual([{ label: "change", names: ["change"], type: "String" }]);

    const item = membersFor(page, "DemoFormItem");
    expect(item.props.map((member) => member.names[0])).toEqual(["rules"]);
    expect(item.slots[0]).toMatchObject({ names: ["error"], params: "`{ message }`" });
    expect(item.events[0]).toMatchObject({ names: ["validate"], params: "valid: boolean" });
    expect(membersFor(page, "DemoCardHeader").props.map((member) => member.names[0])).toEqual(["title"]);
    expect(membersFor(page, "DemoCard").props.map((member) => member.names[0])).toEqual(["bordered"]);
    expect(membersFor(page, "DemoTabItem").props.map((member) => member.names[0])).toEqual(["disabled"]);
    // 属性 / 说明 / 类型 / 默认值 columns; a misspelt「paramter」is still the parameters.
    expect(membersFor(page, "DemoNavItem").props[0]).toEqual({ label: "to", names: ["to"], type: "String", default: "''", description: "跳转地址" });
    expect(membersFor(page, "DemoNav").events[0]).toMatchObject({ names: ["select"], params: "key" });
    // Found by a prefix only: what is not named for it is not its.
    expect(membersFor(page, "DemoCardHeader", false).slots).toEqual([]);
    expect(membersFor(page, "DemoCardItem", false)).toEqual({ props: [], events: [], slots: [] });
  });

  it("takes a short sub-heading after the page title, and guesses no table when the page names the component elsewhere", () => {
    const page = parseDocPage(
      [
        "# KeyValueLayout",
        "## Spec",
        "| name | type |", "| --- | --- |", "| column | Number |",
        "### Item",
        "| name | type |", "| --- | --- |", "| label | String |",
        "### Radio Slot",
        "| name | description |", "| --- | --- |", "| default | 内容 |",
        "",
      ].join("\n"),
    );
    expect(membersFor(page, "DemoKeyValueLayoutItem", false).props.map((member) => member.names[0])).toEqual(["label"]);
    // Its props are named for it; the page's only slots table is Radio's, not its.
    expect(membersFor(page, "DemoKeyValueLayoutItem").slots).toEqual([]);
    // A component the page never names still gets the only table of a kind.
    expect(membersFor(page, "DemoKeyValueLayout").slots.map((member) => member.names[0])).toEqual(["default"]);
  });

  it("finds a page for a component documented on its parent's, longest name first", () => {
    const entries = parseLlmsTxt(
      ["## Components", "- [Card](./components/card.md): 卡片", "- [Checkbox / CheckboxGroup](./components/checkbox.md): 多选", "- [Tabs](./components/tabs.md): 页签", "- [Tab Bar](./components/tab-bar.md): 页签栏"].join("\n"),
    );
    expect(matchComponent(entries, "DemoCheckboxGroup")?.href).toBe("./components/checkbox.md");
    expect(matchComponent(entries, "DemoCardHeader")).toBeUndefined();
    expect(prefixPages(entries, "DemoCardHeader").map((entry) => entry.title)).toEqual(["Card"]);
    expect(prefixPages(entries, "DemoTabBarItem").map((entry) => entry.title)).toEqual(["Tab Bar", "Tabs"]);
    expect(prefixPages(entries, "DemoUpload")).toEqual([]);
  });

  it("splits a member label into camelCase names", () => {
    expect(memberNames("modelValue/v-model")).toEqual(["modelValue"]);
    expect(memberNames("`before-title`")).toEqual(["beforeTitle"]);
    expect(memberNames("v-model:title")).toEqual(["title"]);
  });

  it("caps a doc from its last blocks, keeping the member tables", () => {
    const page = parseDocPage(MODAL_PAGE);
    const doc = { component: "DemoModal", package: "@demo/ui", title: "Modal", props: page.props, events: [], slots: [], source: { kind: "configured" as const, url: "x" }, blocks: page.blocks };
    const capped = capDoc(doc, 1200);
    expect(capped.truncated).toBe(true);
    expect(capped.blocks.length).toBeLessThan(page.blocks.length);
    expect(capped.props).toHaveLength(4);
    expect(Buffer.byteLength(JSON.stringify(capped))).toBeLessThanOrEqual(1200);
  });

  it("reads the deployment's sources and the package root from a cache path", () => {
    const sources = parseComponentDocsSources("@demo/ui=http://docs.internal:3000/ , @demo/*=https://all.internal,bad=ftp://x nope");
    expect(sources).toEqual([
      { pattern: "@demo/ui", base: "http://docs.internal:3000" },
      { pattern: "@demo/*", base: "https://all.internal" },
    ]);
    expect(sourceFor(sources, "@demo/ui")?.base).toBe("http://docs.internal:3000");
    expect(sourceFor(sources, "@demo/biz")?.base).toBe("https://all.internal");
    expect(sourceFor(sources, "other")).toBeUndefined();
    expect(packageRootOf("node/e1/node_modules/.pnpm/@demo+ui@1.0.0/node_modules/@demo/ui/dist/modal.vue.d.ts", "@demo/ui")).toBe(
      "node/e1/node_modules/.pnpm/@demo+ui@1.0.0/node_modules/@demo/ui",
    );
    expect(packageRootOf("node/e1/node_modules/vue/x.d.ts", "@demo/ui")).toBeUndefined();
  });
});

const ROOT = "node/e1/node_modules/@demo/ui";

function componentToken(line: number, name: string, extra: Partial<ReviewViewHoverToken> = {}): ReviewViewHoverToken {
  return { line, col: 4, len: 10, hover: `组件 ${name}（@demo/ui）`, def: { path: "modal.vue.d.ts", line: 1, external: "@demo/ui@1.0.0", cachePath: `${ROOT}/modal.vue.d.ts` }, ...extra };
}

function indexWith(tokens: ReviewViewHoverToken[]): ReviewViewHoverIndex {
  return {
    headSha: "h",
    baseSha: "b",
    status: "ready",
    source: {},
    files: { f1: { tokens, diagnostics: [] } },
    unindexedFiles: [],
    newDiagnosticsOutsideDiff: 0,
    outsideDiffDiagnostics: [],
  };
}

describe("§18.8.21 attaching documentation to an index", () => {
  let dir: string;
  let calls: Array<{ url: string; headers: Record<string, string> }>;
  let responses: Record<string, () => Response>;
  let now: number;
  const fetcher: DocsFetch = async (url, init) => {
    calls.push({ url, headers: (init.headers ?? {}) as Record<string, string> });
    const respond = responses[url];
    if (!respond) return new Response("nope", { status: 404 });
    return respond();
  };
  const deps = (overrides: Partial<ComponentDocsDeps["options"]> = {}): ComponentDocsDeps => ({
    options: { enabled: true, sources: [{ pattern: "@demo/*", base: "http://docs.internal" }], homepage: true, timeoutMs: 5000, ttlMs: 60_000, ...overrides },
    cacheRoot: path.join(dir, "cache"),
    docsDir: path.join(dir, "cache", "docs"),
    fetch: fetcher,
    now: () => now,
  });
  const text = (body: string, headers: Record<string, string> = {}) => () => new Response(body, { status: 200, headers: { "content-type": "text/plain; charset=utf-8", ...headers } });

  beforeEach(async () => {
    clearSiteIndexes();
    dir = await mkdtemp(path.join(os.tmpdir(), "component-docs-"));
    await mkdir(path.join(dir, "cache", ROOT), { recursive: true });
    await writeFile(path.join(dir, "cache", ROOT, "package.json"), JSON.stringify({ name: "@demo/ui", version: "1.0.0" }));
    calls = [];
    now = 1_000_000;
    responses = {
      "http://docs.internal/llms.txt": text(LLMS, { etag: '"v1"' }),
      "http://docs.internal/components/modal.md": text(MODAL_PAGE),
    };
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("marks component tags and attributes and stores card and page from the configured site", async () => {
    const index = indexWith([
      componentToken(1, "DemoModal"),
      { line: 2, col: 5, len: 4, hover: "(property) size?: string", member: { name: "DemoModal", kind: "prop", member: "size" }, def: { path: "props.d.ts", line: 3, external: "@demo/ui@1.0.0" } },
      // An event whose def is in vue's typings still takes the component's package.
      { line: 3, col: 5, len: 7, hover: "(property) onConfirm", member: { name: "DemoModal", kind: "event", member: "confirm" }, def: { path: "runtime-core.d.ts", line: 1, external: "@vue/runtime-core@3.4.0" } },
    ]);
    await attachComponentDocs(index, deps());
    const [tag, size, confirm] = index.files.f1!.tokens;
    const key = "@demo/ui@1.0.0#DemoModal";
    expect(tag!.component).toEqual({ name: "DemoModal", package: "@demo/ui", doc: key });
    expect(size!.member).toMatchObject({ package: "@demo/ui", doc: key });
    expect(confirm!.member).toMatchObject({ package: "@demo/ui", doc: key });
    const card = index.files.f1!.componentDocs![key]!;
    expect(card).toMatchObject({ title: "Modal", summary: "模态框，承载需要专注完成的操作", source: { kind: "configured", url: "http://docs.internal/components/modal.md" } });
    expect(card).not.toHaveProperty("blocks");
    expect(index.docs![key]!.blocks.length).toBeGreaterThan(3);
    expect(index.componentDocs).toEqual({ packages: [{ package: "@demo/ui", status: "ready", source: "configured", url: "http://docs.internal/llms.txt" }] });
  });

  it("keeps same-named components of two libraries apart per file", async () => {
    responses["http://other.internal/llms.txt"] = text("## Components\n- [Modal](./components/modal.md): 另一个库");
    responses["http://other.internal/components/modal.md"] = text("# Modal\n## Props\n| name | default |\n| --- | --- |\n| size | lg |\n");
    const otherRoot = "node/e1/node_modules/@other/ui";
    const index = indexWith([componentToken(1, "DemoModal"), { line: 2, col: 5, len: 4, hover: "(property) size?: string", member: { name: "DemoModal", kind: "prop", member: "size" } }]);
    index.files.f2 = {
      diagnostics: [],
      tokens: [
        { line: 1, col: 4, len: 10, hover: "组件 DemoModal（@other/ui）", def: { path: "m.d.ts", line: 1, external: "@other/ui@2.0.0", cachePath: `${otherRoot}/m.d.ts` } },
        { line: 2, col: 5, len: 4, hover: "(property) size?: string", member: { name: "DemoModal", kind: "prop", member: "size" } },
      ],
    };
    await attachComponentDocs(index, deps({ sources: [{ pattern: "@demo/*", base: "http://docs.internal" }, { pattern: "@other/*", base: "http://other.internal" }] }));
    expect(index.files.f1!.tokens[1]!.member).toMatchObject({ package: "@demo/ui", doc: "@demo/ui@1.0.0#DemoModal" });
    expect(index.files.f2!.tokens[1]!.member).toMatchObject({ package: "@other/ui", doc: "@other/ui@2.0.0#DemoModal" });
    expect(index.files.f2!.componentDocs!["@other/ui@2.0.0#DemoModal"]!.props[0]).toMatchObject({ names: ["size"], default: "lg" });
  });

  it("prefers an llms.txt inside the package (no network)", async () => {
    await writeFile(path.join(dir, "cache", ROOT, "llms.txt"), LLMS);
    await mkdir(path.join(dir, "cache", ROOT, "components"), { recursive: true });
    await writeFile(path.join(dir, "cache", ROOT, "components", "modal.md"), MODAL_PAGE);
    const index = indexWith([componentToken(1, "DemoModal")]);
    await attachComponentDocs(index, deps());
    expect(calls).toEqual([]);
    expect(index.componentDocs!.packages[0]).toMatchObject({ status: "ready", source: "package", url: "@demo/ui/llms.txt" });
    expect(index.docs!["@demo/ui@1.0.0#DemoModal"]!.source).toEqual({ kind: "package", url: "@demo/ui/components/modal.md" });
  });

  it("falls back to the homepage, and says why when nothing is found", async () => {
    await writeFile(path.join(dir, "cache", ROOT, "package.json"), JSON.stringify({ name: "@demo/ui", homepage: "https://demo.example.com/ui#readme" }));
    const index = indexWith([componentToken(1, "DemoModal")]);
    await attachComponentDocs(index, deps({ sources: [] }));
    expect(calls).toEqual([expect.objectContaining({ url: "https://demo.example.com/ui/llms.txt" })]);
    expect(index.componentDocs!.packages[0]).toMatchObject({ status: "error", source: "homepage", reason: "HTTP 404" });
    expect(index.files.f1!.tokens[0]!.component!.doc).toBeUndefined();

    const none = indexWith([componentToken(1, "DemoModal")]);
    await attachComponentDocs(none, deps({ sources: [], homepage: false }));
    expect(none.componentDocs!.packages[0]).toEqual({ package: "@demo/ui", status: "none", reason: "@demo/ui 没有提供 llms.txt" });
  });

  it("§18.8.21 子组件归属索引: own page, a table heading naming it, a mention, the longest prefix, or nothing", async () => {
    responses["http://docs.internal/llms.txt"] = text(
      [
        "## Components",
        "- [Form Item](./components/form-item.md): 表单项",
        "- [Card](./components/card.md): 卡片",
        "- [Select](./components/select.md): 选择器",
        "- [Steps](./components/steps.md): 步骤条",
      ].join("\n"),
    );
    responses["http://docs.internal/components/card.md"] = text(SCOPED_PAGE);
    responses["http://docs.internal/components/form-item.md"] = text(SCOPED_PAGE);
    responses["http://docs.internal/components/select.md"] = text(
      ["# Select", "选择器。", "## DemoOption 组件设计", "选项，放在 select 里。", "### Props", "| name | type | default | description |", "| --- | --- | --- | --- |", "| value | String | | 值 |", ""].join("\n"),
    );
    responses["http://docs.internal/components/steps.md"] = text(["# Steps", "步骤条。", "## Usage", "```html", "<demo-steps><demo-step-panel /></demo-steps>", "```", ""].join("\n"));
    const index = indexWith(["DemoFormItem", "DemoCardHeader", "DemoOption", "DemoStepPanel", "DemoCardFooter", "DemoUpload"].map((name, at) => componentToken(at + 1, name)));
    await attachComponentDocs(index, deps());
    const doc = (name: string) => index.docs![`@demo/ui@1.0.0#${name}`];
    // Exact: its own page, the table named for it rather than the page's unnamed Spec.
    expect(doc("DemoFormItem")!.parent).toBeUndefined();
    expect(doc("DemoFormItem")!.props.map((member) => member.names[0])).toEqual(["rules"]);
    // A table heading names it on another page (`Props › Card Header`).
    expect(doc("DemoCardHeader")).toMatchObject({ title: "Form Item", parent: { title: "Form Item", via: "heading" } });
    expect(doc("DemoCardHeader")!.props.map((member) => member.names[0])).toEqual(["title"]);
    // `DemoOption 组件设计 › Props`: the section's own paragraph is its summary.
    expect(doc("DemoOption")).toMatchObject({ summary: "选项，放在 select 里。", parent: { title: "Select", via: "heading", section: true }, source: { url: "http://docs.internal/components/select.md" } });
    expect(doc("DemoOption")!.props.map((member) => member.names[0])).toEqual(["value"]);
    // Only mentioned (`<demo-step-panel>`): the page's summary, no members.
    expect(doc("DemoStepPanel")).toMatchObject({ summary: "步骤条", parent: { title: "Steps", via: "mention" }, props: [] });
    // Nothing names it; the longest prefix page (`Card`) gives its summary.
    expect(doc("DemoCardFooter")).toMatchObject({ summary: "卡片", parent: { via: "prefix" }, props: [], slots: [] });
    // No match at all.
    expect(doc("DemoUpload")).toBeUndefined();
    expect(index.files.f1!.tokens[5]!.component!.doc).toBeUndefined();
  });

  it("two lookups over the same tokens at once (a pending write and the final one) both store their cards", async () => {
    // The tag alone: an attribute's ref is shared and would link anyway. Each call replaces `token.component`.
    const tokens: ReviewViewHoverToken[] = [
      { line: 1, col: 4, len: 10, hover: "组件 DemoModal（@demo/ui）", def: { path: "modal.vue.d.ts", line: 1, external: "@demo/ui@1.0.0" } },
    ];
    const pending = indexWith(tokens);
    const final = indexWith(tokens);
    await Promise.all([attachComponentDocs(pending, deps()), attachComponentDocs(final, deps())]);
    const key = "@demo/ui@1.0.0#DemoModal";
    for (const index of [pending, final]) {
      expect(Object.keys(index.files.f1!.componentDocs ?? {})).toEqual([key]);
      expect(index.files.f1!.tokens[0]!.component!.doc).toBe(key);
    }
  });

  it("keeps the index of two versions of a package apart", async () => {
    const page = (prop: string) => ["# Card", "## Props", "### Card Header", "| name | type |", "| --- | --- |", `| ${prop} | String |`, ""].join("\n");
    const versions = [
      { root: ROOT, version: "1.0.0", prop: "title" },
      { root: "node/e2/node_modules/@demo/ui", version: "2.0.0", prop: "heading" },
    ];
    for (const { root, prop } of versions) {
      await mkdir(path.join(dir, "cache", root, "components"), { recursive: true });
      await writeFile(path.join(dir, "cache", root, "llms.txt"), "## Components\n- [Card](./components/card.md): 卡片");
      await writeFile(path.join(dir, "cache", root, "components", "card.md"), page(prop));
    }
    for (const { root, version, prop } of versions) {
      const index = indexWith([
        { line: 1, col: 4, len: 10, hover: "组件 DemoCardHeader（@demo/ui）", def: { path: "h.d.ts", line: 1, external: `@demo/ui@${version}`, cachePath: `${root}/h.d.ts` } },
      ]);
      await attachComponentDocs(index, deps());
      expect(index.docs![`@demo/ui@${version}#DemoCardHeader`]!.props.map((member) => member.names[0])).toEqual([prop]);
    }
  });

  it("does not keep an index a failed page left incomplete: the page is tried again after its negative cache", async () => {
    responses["http://docs.internal/llms.txt"] = text(["## Components", "- [Card](./components/card.md): 卡片", "- [Tag](./components/tag.md): 标签"].join("\n"));
    responses["http://docs.internal/components/card.md"] = () => new Response("down", { status: 503 });
    responses["http://docs.internal/components/tag.md"] = text("# Tag\n标签。\n");
    const first = indexWith([componentToken(1, "DemoCardHeader")]);
    await attachComponentDocs(first, deps());
    expect(first.docs).toBeUndefined();
    // The site is back; the failure's hour of negative cache is over.
    responses["http://docs.internal/components/card.md"] = text(SCOPED_PAGE);
    now += 2 * 60 * 60_000;
    const second = indexWith([componentToken(1, "DemoCardHeader")]);
    await attachComponentDocs(second, deps({ ttlMs: 24 * 60 * 60_000 }));
    expect(second.docs!["@demo/ui@1.0.0#DemoCardHeader"]!.props.map((member) => member.names[0])).toEqual(["title"]);
  });

  it("builds a site's index once per TTL", async () => {
    responses["http://docs.internal/llms.txt"] = text(["## Components", "- [Card](./components/card.md): 卡片"].join("\n"));
    responses["http://docs.internal/components/card.md"] = text(SCOPED_PAGE);
    await attachComponentDocs(indexWith([componentToken(1, "DemoCardHeader")]), deps());
    const reads = calls.length;
    await attachComponentDocs(indexWith([componentToken(1, "DemoCardItem")]), deps());
    expect(calls.length).toBe(reads);
  });

  it("leaves a component the llms.txt does not list without a doc", async () => {
    const index = indexWith([componentToken(1, "DemoTable")]);
    await attachComponentDocs(index, deps());
    expect(index.files.f1!.tokens[0]!.component).toEqual({ name: "DemoTable", package: "@demo/ui" });
    expect(index.componentDocs!.packages[0]!.status).toBe("ready");
    expect(index.docs).toBeUndefined();
  });

  it("caches documents: fresh within the TTL, conditional after it, failures remembered for an hour", async () => {
    await attachComponentDocs(indexWith([componentToken(1, "DemoModal")]), deps());
    expect(calls).toHaveLength(2);
    await attachComponentDocs(indexWith([componentToken(1, "DemoModal")]), deps());
    expect(calls).toHaveLength(2);
    now += 120_000;
    responses["http://docs.internal/llms.txt"] = () => new Response(null, { status: 304 });
    const index = indexWith([componentToken(1, "DemoModal")]);
    await attachComponentDocs(index, deps());
    expect(calls[2]).toMatchObject({ url: "http://docs.internal/llms.txt", headers: expect.objectContaining({ "if-none-match": '"v1"' }) });
    expect(index.docs).toBeDefined();

    responses = {};
    const failing = { ...deps(), docsDir: path.join(dir, "other") };
    await attachComponentDocs(indexWith([componentToken(1, "DemoModal")]), failing);
    const before = calls.length;
    const again = indexWith([componentToken(1, "DemoModal")]);
    await attachComponentDocs(again, failing);
    expect(calls.length).toBe(before);
    expect(again.componentDocs!.packages[0]).toMatchObject({ status: "error", reason: "HTTP 404" });
  });

  it("does nothing when turned off or no component is named", async () => {
    const off = indexWith([componentToken(1, "DemoModal")]);
    await attachComponentDocs(off, deps({ enabled: false }));
    expect(off.files.f1!.tokens[0]!.component).toBeUndefined();
    const plain = indexWith([{ line: 1, col: 1, len: 1, hover: "const a: number" }]);
    await attachComponentDocs(plain, deps());
    expect(plain.componentDocs).toBeUndefined();
    expect(calls).toEqual([]);
  });
});

describe("§18.8.21 only this machine is off limits", () => {
  it("tells local addresses from internal ones", () => {
    for (const local of ["127.0.0.1", "127.8.9.10", "0.0.0.0", "::1", "[::1]", "::", "0:0:0:0:0:0:0:1", "::ffff:127.0.0.1"]) expect(isLocalAddress(local), local).toBe(true);
    for (const internal of ["10.0.0.5", "172.20.40.10", "192.168.1.2", "169.254.1.1", "fe80::1", "fd00::1", "8.8.8.8", "::ffff:10.0.0.1"]) expect(isLocalAddress(internal), internal).toBe(false);
    for (const host of ["localhost", "LOCALHOST.", "docs.localhost", "127.0.0.1", "[::1]"]) expect(isLocalHost(host), host).toBe(true);
    for (const host of ["docs.internal", "172.20.40.10", "example.com"]) expect(isLocalHost(host), host).toBe(false);
  });

  it("refuses a local URL before connecting", async () => {
    for (const url of ["http://localhost:3000/llms.txt", "http://127.0.0.1/llms.txt", "http://[::1]/llms.txt", "http://0.0.0.0/llms.txt", "file:///etc/passwd"]) {
      await expect(componentDocsFetch(url, {}), url).rejects.toThrow(/blocked/);
    }
  });

  it("refuses a name that resolves to a local address, and lets internal ones through", async () => {
    const answers: Record<string, string[]> = { "evil.example": ["10.0.0.9", "127.0.0.1"], "docs.internal": ["172.20.40.10"], "v6.internal": ["::1"] };
    const lookup = localOnlyLookup((host, _options, callback) => callback(null, (answers[host] ?? []).map((address) => ({ address, family: address.includes(":") ? 6 : 4 }))));
    const resolve = (host: string) => new Promise<string[]>((done, fail) => lookup(host, {}, (error, addresses) => (error ? fail(error) : done(addresses.map((entry) => entry.address)))));
    await expect(resolve("evil.example")).rejects.toThrow("blocked: evil.example resolves to local address 127.0.0.1");
    await expect(resolve("v6.internal")).rejects.toThrow(/blocked/);
    await expect(resolve("docs.internal")).resolves.toEqual(["172.20.40.10"]);
  });
});

describe("§18.8.21 docs for an on-demand card", () => {
  const keys = ["@sample-ui/core@1.37.0#DemoSwitch", "@sample-ui/core@1.40.1#DemoSwitch", "@sample-ui/core@2.0.0#DemoSwitch", "@sample-ui/core@1.38.0#DemoSelect", "@other@1.38.2#DemoSwitch"];

  it("nearestDocKey: the exact version, else the same major's closest, else the newest; never another package or component", () => {
    expect(nearestDocKey(keys, "@sample-ui/core", "1.40.1", "DemoSwitch")).toBe("@sample-ui/core@1.40.1#DemoSwitch");
    expect(nearestDocKey(keys, "@sample-ui/core", "1.38.2", "DemoSwitch")).toBe("@sample-ui/core@1.37.0#DemoSwitch");
    expect(nearestDocKey(keys, "@sample-ui/core", "1.39.9", "DemoSwitch")).toBe("@sample-ui/core@1.40.1#DemoSwitch");
    expect(nearestDocKey(keys, "@sample-ui/core", "3.1.0", "DemoSwitch")).toBe("@sample-ui/core@2.0.0#DemoSwitch");
    expect(nearestDocKey(keys, "@sample-ui/core", undefined, "DemoSwitch")).toBe("@sample-ui/core@2.0.0#DemoSwitch");
    expect(nearestDocKey(keys, "@sample-ui/core", "1.38.0", "DemoDialog")).toBeUndefined();
    expect(nearestDocKey(keys, "@sample-ui/extend", "1.38.0", "DemoSwitch")).toBeUndefined();
  });

  it("linkLookupComponentDocs: marks a tag's component and an attribute's member with the key, returns the cards; vue's own attributes and plain tokens get none", async () => {
    const doc = { component: "DemoSwitch", package: "@sample-ui/core", title: "Switch", props: [], events: [], slots: [], source: { kind: "llms", url: "u" }, blocks: [{ kind: "paragraph", text: "x" }] };
    const docs = { keys: async () => keys, get: async (key: string) => (key === "@sample-ui/core@1.37.0#DemoSwitch" ? (doc as never) : undefined) };
    const tag: ReviewViewHoverToken = { line: 1, col: 1, len: 9, hover: "组件 DemoSwitch（@sample-ui/core）", def: { path: "switch.vue.d.ts", line: 1, external: "@sample-ui/core@1.38.2" } };
    const cards = await linkLookupComponentDocs(tag, docs);
    expect(tag.component).toEqual({ name: "DemoSwitch", package: "@sample-ui/core", doc: "@sample-ui/core@1.37.0#DemoSwitch" });
    expect(cards).toEqual({ "@sample-ui/core@1.37.0#DemoSwitch": { component: "DemoSwitch", package: "@sample-ui/core", title: "Switch", props: [], events: [], slots: [], source: { kind: "llms", url: "u" } } });
    const prop: ReviewViewHoverToken = { line: 1, col: 1, len: 4, hover: "(property) size?: string", def: { path: "props.d.ts", line: 3, external: "@sample-ui/core@1.38.2" }, member: { name: "DemoSwitch", kind: "prop", member: "size" } };
    await linkLookupComponentDocs(prop, docs);
    expect(prop.member).toEqual({ name: "DemoSwitch", kind: "prop", member: "size", package: "@sample-ui/core", doc: "@sample-ui/core@1.37.0#DemoSwitch" });
    // Declared in vue's typings (an event): the one stored package documenting DemoSwitch owns it.
    const event: ReviewViewHoverToken = { line: 1, col: 1, len: 6, hover: "(property) onChange?: (…) => any", def: { path: "runtime-core.d.ts", line: 3, external: "@vue/runtime-core@3.5.0" }, member: { name: "DemoSwitch", kind: "event", member: "change" } };
    const only = { keys: async () => ["@sample-ui/core@1.37.0#DemoSwitch", "@sample-ui/core@1.38.0#DemoSelect"], get: docs.get };
    expect(Object.keys((await linkLookupComponentDocs(event, only))!)).toEqual(["@sample-ui/core@1.37.0#DemoSwitch"]);
    expect(event.member).toMatchObject({ package: "@sample-ui/core", doc: "@sample-ui/core@1.37.0#DemoSwitch" });
    // Two packages document a DemoSwitch: which one is not known, so none.
    const ambiguous: ReviewViewHoverToken = { ...event, member: { name: "DemoSwitch", kind: "event", member: "change" } };
    expect(await linkLookupComponentDocs(ambiguous, docs)).toBeUndefined();
    expect(ambiguous.member?.doc).toBeUndefined();
    expect(await linkLookupComponentDocs({ line: 1, col: 1, len: 1, hover: "const x: number" }, docs)).toBeUndefined();
  });
});
