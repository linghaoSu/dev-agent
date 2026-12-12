import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ReviewViewHoverRef, ReviewViewHoverSymbol, ReviewViewHoverToken } from "../packages/shared/src/index.ts";

// @ts-expect-error the extractor is a plain Node .mjs script run in the runner image.
import * as extractor from "../docker/ci-agent-hover-ts.mjs";

/**
 * §18.8.20 a component library's tags (example-ui ships `volar.d.ts`, a
 * `GlobalComponents` registration of `typeof import('@example-ui/core')['DemoSwitch']`,
 * and vue-tsc's `*.vue.d.ts`): the definition goes past the registration to the
 * component, and the component drills as props / emits / slots.
 */

interface Result {
  head: {
    files: Record<string, { tokens: ReviewViewHoverToken[] }>;
    symbols?: Record<string, ReviewViewHoverSymbol>;
  };
}
const { extract } = extractor as { extract: (request: unknown) => Result };

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const files: Record<string, string> = {
  "tsconfig.json": JSON.stringify({
    compilerOptions: { strict: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", noEmit: true, skipLibCheck: true, jsx: "preserve", types: ["@demo/ui/volar"] },
    include: ["src"],
  }),
  "node_modules/@demo/ui/package.json": JSON.stringify({ name: "@demo/ui", version: "1.2.3", types: "index.d.ts" }),
  "node_modules/@demo/ui/volar.d.ts": [
    "// Auto generated component declarations",
    "declare module 'vue' {",
    "  export interface GlobalComponents {",
    "    DemoSwitch: typeof import('@demo/ui')['DemoSwitch']",
    "    DemoCard: typeof import('@demo/ui')['DemoCard']",
    "    DemoRaw: import('vue').DefineComponent<{ a: string }>",
    "  }",
    "}",
    "export {};",
    "",
  ].join("\n"),
  "node_modules/@demo/ui/index.d.ts": ["export { default as DemoSwitch } from './switch';", "export { default as DemoCard } from './card.vue';", "export * from './props';", ""].join("\n"),
  "node_modules/@demo/ui/switch.d.ts": ["import Switch from './switch.vue';", "export default Switch;", ""].join("\n"),
  // vue-tsc's output for an options-API component with runtime props and array emits.
  "node_modules/@demo/ui/switch.vue.d.ts": [
    "import { SwitchSize, SwitchOption } from './props';",
    'declare const _default: import("vue").DefineComponent<{',
    '    size: { type: import("vue").PropType<SwitchSize>; default: string; };',
    '    option: { type: import("vue").PropType<SwitchOption>; required: true; };',
    "    disabled: { type: BooleanConstructor; default: boolean; };",
    '}, {}, unknown, {}, {}, import("vue").ComponentOptionsMixin, import("vue").ComponentOptionsMixin, ("change" | "update:modelValue")[], "change" | "update:modelValue", import("vue").VNodeProps & import("vue").AllowedComponentProps & import("vue").ComponentCustomProps, Readonly<import("vue").ExtractPropTypes<{',
    '    size: { type: import("vue").PropType<SwitchSize>; default: string; };',
    '    option: { type: import("vue").PropType<SwitchOption>; required: true; };',
    "    disabled: { type: BooleanConstructor; default: boolean; };",
    "}>> & {",
    "    onChange?: ((...args: any[]) => any) | undefined;",
    '    "onUpdate:modelValue"?: ((...args: any[]) => any) | undefined;',
    "}, { size: SwitchSize; disabled: boolean; }, {}>;",
    "export default _default;",
    "",
  ].join("\n"),
  // vue-tsc's output for a `<script setup>` component with slots: the `__VLS_` wrappers.
  "node_modules/@demo/ui/card.vue.d.ts": [
    // An import alias: the card prints `CardOption`, which still drills to SwitchOption.
    "import { SwitchOption as CardOption } from './props';",
    'declare const __VLS_component: import("vue").DefineComponent<{ title: string; option?: CardOption; }, {}, {}, {}, {}, import("vue").ComponentOptionsMixin, import("vue").ComponentOptionsMixin, {',
    "    close: (reason: string) => void;",
    '    "foo-bar": (count: number) => void;',
    '}, string, import("vue").PublicProps, Readonly<{ title: string; option?: CardOption; }> & Readonly<{',
    "    onClose?: ((reason: string) => any) | undefined;",
    '    "onFoo-bar"?: ((count: number) => any) | undefined;',
    '}>, {}, {}, {}, {}, string, import("vue").ComponentProvideOptions, false, {}, any>;',
    "declare function __VLS_template(): {",
    "    slots: { default?(_: {}): any; header?(_: { title: string }): any; };",
    "    refs: {};",
    "    attrs: Partial<{}>;",
    "};",
    "type __VLS_TemplateResult = ReturnType<typeof __VLS_template>;",
    'declare const _default: __VLS_WithTemplateSlots<typeof __VLS_component, __VLS_TemplateResult["slots"]>;',
    "export default _default;",
    "type __VLS_WithTemplateSlots<T, S> = T & { new (): { $slots: S; }; };",
    "",
  ].join("\n"),
  "node_modules/@demo/ui/props.d.ts": [
    "export type SwitchSize = 'sm' | 'md';",
    "export interface SwitchOption { label: string; meta: SwitchMeta }",
    "export interface SwitchMeta { owner: Owner }",
    "export interface Owner { name: string; account: Account }",
    "export interface Account { login: string }",
    "",
  ].join("\n"),
  "src/App.vue": [
    '<script setup lang="ts">', // 1
    'const opt = { label: "a", meta: { owner: { name: "n", account: { login: "l" } } } };', // 2
    "</script>", // 3
    "", // 4
    "<template>", // 5
    '  <DemoSwitch size="sm" :option="opt" />', // 6
    '  <DemoCard title="t" @close="() => {}" />', // 7
    '  <DemoRaw a="x" />', // 8
    '  <DemoSwitch :option="opt" disabled />', // 9: the same tag again reuses the answer
    "</template>", // 10
    "",
  ].join("\n"),
};

function named(text: string, refs: ReviewViewHoverRef[] | undefined): Array<[string, string | undefined]> {
  return (refs ?? []).map((ref) => [text.slice(ref.at, ref.at + ref.len), ref.id]);
}

describe("§18.8.20 component library tags (Volar / vue-tsc declarations)", () => {
  let dir: string;
  let result: Result;
  const tokens = () => result.head.files["src/App.vue"]!.tokens;
  const symbols = () => result.head.symbols ?? {};
  const tag = (line: number) => tokens().find((token) => token.line === line && token.hover.startsWith("组件 "))!;
  const componentOf = (line: number) => symbols()[tag(line).refs![0]!.id!]!;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "hover-volar-"));
    for (const [file, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
      await writeFile(path.join(dir, file), content);
    }
    for (const name of ["vue", "vue-tsc"]) await symlink(await realpath(path.join(repoRoot, "node_modules", name)), path.join(dir, "node_modules", name));
    result = extract({ head: { dir, files: [{ path: "src/App.vue", lines: [6, 7, 8, 9] }] }, fallbackTypescript: repoRoot, diagnostics: false });
  }, 120_000);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("takes the definition past the GlobalComponents registration to the component's declaration", () => {
    expect(tag(6).hover).toBe("组件 DemoSwitch（@demo/ui）");
    expect(tag(6).def).toMatchObject({ path: "switch.vue.d.ts", line: 2, external: "@demo/ui@1.2.3" });
    expect(tag(7).def).toMatchObject({ path: "card.vue.d.ts", external: "@demo/ui@1.2.3" });
  });

  it("links the component's name to a symbol listing its props, emits and slots", () => {
    const [[name]] = named(tag(6).hover, tag(6).refs) as [[string, string]];
    expect(name).toBe("DemoSwitch");
    const component = componentOf(6);
    expect(component.kind).toBe("component");
    expect(component.name).toBe("DemoSwitch");
    expect(component.text).toBe(
      [
        "interface DemoSwitchProps {",
        "  size?: SwitchSize;",
        "  disabled?: boolean;",
        "  option: SwitchOption;",
        "}",
        "interface DemoSwitchEmits {",
        "  change: (...args: any[]) => any;",
        '  "update:modelValue": (...args: any[]) => any;',
        "}",
        "interface DemoSwitchSlots {",
        "}",
      ].join("\n"),
    );
    expect(named(component.text, component.refs).map(([ref]) => ref)).toEqual(["SwitchSize", "SwitchOption"]);
  });

  it("reads a <script setup> component through __VLS_WithTemplateSlots: typed emits, slots with their props", () => {
    const component = componentOf(7);
    expect(component.text).toContain("interface DemoCardProps {\n  title: string;\n  option?: CardOption;\n}");
    expect(component.text).toContain("close: (reason: string) => any;");
    // A hyphenated event is an emit, not a prop.
    expect(component.text).toContain('  "foo-bar": (count: number) => any;');
    expect(component.text).not.toContain("onFoo-bar");
    expect(component.text).toContain("interface DemoCardSlots {\n  default(): any;\n  header(props: { title: string; }): any;\n}");
  });

  it("links a prop type printed under an import alias to its declaration", () => {
    const component = componentOf(7);
    const [[name, id]] = named(component.text, component.refs) as [[string, string]];
    expect(name).toBe("CardOption");
    expect(symbols()[id]!.name).toBe("SwitchOption");
  });

  it("never shows a __VLS_ helper, and leaves out what Vue declares on every component", () => {
    for (const symbol of Object.values(symbols())) {
      expect(symbol.name.startsWith("__VLS")).toBe(false);
      expect(symbol.text).not.toContain("__VLS");
    }
    for (const vueOwn of ["class", "style", "key", "ref", "onVnodeMounted"]) expect(componentOf(6).text).not.toMatch(new RegExp(`^  ${vueOwn}\\??:`, "m"));
  });

  it("drills from the tag four levels into the props' types: DemoSwitch → SwitchOption → SwitchMeta → Owner → Account", () => {
    let current = componentOf(6);
    const trail = [current.name];
    for (const next of ["SwitchOption", "SwitchMeta", "Owner", "Account"]) {
      const ref = named(current.text, current.refs).find(([name]) => name === next);
      expect(ref, `${current.name} links ${next}`).toBeDefined();
      current = symbols()[ref![1]!]!;
      trail.push(current.name);
    }
    expect(trail).toEqual(["DemoSwitch", "SwitchOption", "SwitchMeta", "Owner", "Account"]);
  });

  it("describes a component registered with its type in place (no import to follow)", () => {
    expect(tag(8).def).toMatchObject({ path: "volar.d.ts", line: 6 });
    expect(componentOf(8).text).toContain("interface DemoRawProps {\n  a: string;\n}");
  });

  it("§18.8.21 marks a component's attributes as its props and events", () => {
    const member = (line: number, word: string) => {
      const text = files["src/App.vue"]!.split("\n")[line - 1]!;
      return tokens().find((token) => token.line === line && text.slice(token.col - 1, token.col - 1 + token.len) === word)?.member;
    };
    expect(member(6, "size")).toEqual({ name: "DemoSwitch", kind: "prop", member: "size" });
    expect(member(6, "option")).toEqual({ name: "DemoSwitch", kind: "prop", member: "option" });
    expect(member(7, "title")).toEqual({ name: "DemoCard", kind: "prop", member: "title" });
    // The tag itself is the component, not a member.
    expect(tag(6).member).toBeUndefined();
  });

  it("§18.8.21 reads which attribute of which component a template position is", () => {
    const { templateMember } = extractor as { templateMember: (masked: string, at: number) => unknown };
    const body = '<demo-dialog v-model="v" :close-on-click-outside="f" @confirm="s">\n  <template #footer="{ ok }">x</template>\n  <div class="y" />\n</demo-dialog>';
    const masked = body.replace(/="[^"]*"/g, (value) => `=${" ".repeat(value.length - 1)}`);
    expect(templateMember(masked, masked.indexOf("v-model"))).toEqual({ kind: "prop", member: "modelValue", component: "DemoDialog" });
    expect(templateMember(masked, masked.indexOf("close-on"))).toEqual({ kind: "prop", member: "closeOnClickOutside", component: "DemoDialog" });
    expect(templateMember(masked, masked.indexOf("confirm"))).toEqual({ kind: "event", member: "confirm", component: "DemoDialog" });
    expect(templateMember(masked, masked.indexOf("footer"))).toEqual({ kind: "slot", member: "footer", component: "DemoDialog" });
    expect(templateMember(masked, masked.indexOf("class"))).toBeUndefined();
    // Events with a colon, in both spellings.
    const events = '<demo-dialog @update:modelValue="a" v-on:update:visible="b" @[dyn]="c">';
    const blank = events.replace(/="[^"]*"/g, (value) => `=${" ".repeat(value.length - 1)}`);
    expect(templateMember(blank, blank.indexOf("modelValue"))).toEqual({ kind: "event", member: "update:modelValue", component: "DemoDialog" });
    expect(templateMember(blank, blank.indexOf("visible"))).toEqual({ kind: "event", member: "update:visible", component: "DemoDialog" });
    expect(templateMember(blank, blank.indexOf("dyn"))).toBeUndefined();
    expect(templateMember(masked, masked.indexOf("demo-dialog") + 1)).toBeUndefined();
  });

  it("answers the same tag again with the same component symbol", () => {
    expect(tag(9).refs).toEqual(tag(6).refs);
    expect(tag(9).def).toEqual(tag(6).def);
  });
});

describe("native Vue workspace uses the image's Volar with project dependencies as data", () => {
  it("reads the pinned Vue project and rejects a custom plugin declaration in an extended config", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "native-hover-vue-"));
    try {
      for (const [file, content] of Object.entries({
        "node_modules/vue/package.json": JSON.stringify({ name: "vue", version: "3.5.42", types: "index.d.ts" }),
        "node_modules/vue/index.d.ts": "export declare const ref: <T>(value: T) => { value: T }",
        "tsconfig.json": JSON.stringify({ extends: "./shared.json", include: ["src"], compilerOptions: {
          strict: true, jsx: "preserve", module: "ESNext", moduleResolution: "Bundler",
        } }),
        "shared.json": "{}",
        "src/App.vue": "<script setup lang=\"ts\">\nimport { ref } from 'vue'\nconst count = ref(1)\n</script>\n<template>{{ count }}</template>\n",
      })) {
        await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
        await writeFile(path.join(dir, file), content);
      }
      const { Side, parseNativeVueConfig } = extractor as {
        Side: new (dir: string, tools: string, wantVue: boolean, bundledOnly: boolean, nativeVue: boolean) => {
          ts: unknown; vue: { core: unknown }; sys: unknown; parse: (file: string) => { fileNames: string[] };
        };
        parseNativeVueConfig: (ts: unknown, core: unknown, sys: unknown, file: string, target: number) => unknown;
      };
      const workspace = new Side(dir, repoRoot, true, false, true);
      const config = path.join(await realpath(dir), "tsconfig.json");
      expect(workspace.parse(config).fileNames).toContain(path.join(await realpath(dir), "src/App.vue"));
      await writeFile(path.join(dir, "shared.json"), JSON.stringify({ vueCompilerOptions: { plugins: ["custom-language-plugin"] } }));
      expect(() => parseNativeVueConfig(workspace.ts, workspace.vue.core, workspace.sys, config, 3.5))
        .toThrow("不支持项目加载自定义语言服务插件");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
