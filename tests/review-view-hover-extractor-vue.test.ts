import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

// @ts-expect-error the extractor is a plain Node .mjs script run in the runner image.
import * as extractor from "../docker/ci-agent-hover-ts.mjs";

const { extract, componentSummary } = extractor as {
  extract: (request: unknown) => ExtractResult;
  componentSummary: (hover: string, name: string, def?: { path: string; external?: string }) => string | undefined;
};

interface Token {
  line: number;
  col: number;
  len: number;
  hover: string;
  doc?: string;
  def?: { path: string; line: number; external?: string; startLine?: number; endLine?: number; snippet?: string };
}
interface Diagnostic {
  path: string;
  line: number;
  col?: number;
  code: string;
  message: string;
}
interface ExtractResult {
  typescript: { version: string; from: string };
  vue?: { version: string };
  head: {
    files: Record<string, { tokens: Token[] }>;
    references?: Record<string, { total: number; refs: Array<{ path: string; line: number; write?: true; text?: string }> }>;
    diagnostics: Diagnostic[];
    unindexed: Array<{ path: string; reason: string }>;
    skipped?: { added: number; context: number; files: string[] };
    snippets?: Record<string, { start: number; lines: string[]; truncated?: boolean }>;
  };
  base?: { diagnostics: Diagnostic[]; failed: Array<{ path: string; reason: string }> };
}

/**
 * §18.8 Vue phase. The repo's own `vue` and `vue-tsc` (whose
 * `@vue/language-core` 2.1.10 is the the ordered sample sample's version) are
 * linked into each fixture checkout, the way the node_modules cache is.
 */
const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const tsconfig = JSON.stringify({
  compilerOptions: { strict: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", noEmit: true, skipLibCheck: true, jsx: "preserve" },
  include: ["src"],
});

const child = [
  "<script setup lang=\"ts\">",
  "defineProps<{ label: string }>();",
  "</script>",
  "",
  "<template>",
  "  <span>{{ label }}</span>",
  "</template>",
  "",
].join("\n");

/** Head side of src/Hello.vue; `planted` adds one script and one template error. */
function hello(planted: boolean): string {
  return [
    "<script setup lang=\"ts\">", // 1
    "import { ref } from \"vue\";", // 2
    "import Child from \"./Child.vue\";", // 3
    "const label = \"x\";", // 4
    "/** How many clicks. */", // 5
    "const count = ref(0);", // 6
    "function bump(by: number): void {", // 7
    "  count.value += by;", // 8
    "}", // 9
    planted ? "const wrong: number = \"x\"; const user = { label: 2 };" : "const fine = 1; const user = { label: 2 };", // 10
    "</script>", // 11
    "", // 12
    "<template>", // 13
    "  <button @click=\"bump(1)\">{{ count }}</button>", // 14
    "  <Child :label=\"label\" />", // 15
    "  <!-- bump count in a comment -->", // 16
    "  <p>{{ missing }}</p>", // 17: a template error the base has too (on line 15 there)
    planted ? "  <p>{{ count.nope }}</p>" : "  <p>plain text bump</p>", // 18
    "  <p>{{ user.label }}</p>", // 19: a member named like a binding is not that binding
    "  <p>{{ count-bump.length }}</p>", // 20: a subtraction, not one kebab name
    "</template>", // 21
    "", // 22
    "<style>", // 23
    ".bump { color: red; }", // 24
    "</style>", // 25
    "",
  ].join("\n");
}

/** Base side: no `const fine`, and the template error two lines up. */
const helloBase = [
  "<script setup lang=\"ts\">",
  "import { ref } from \"vue\";",
  "import Child from \"./Child.vue\";",
  "const count = ref(0);",
  "function bump(by: number): void {",
  "  count.value += by;",
  "}",
  "</script>",
  "",
  "<template>",
  "  <button @click=\"bump(1)\">{{ count }}</button>",
  "  <Child :label=\"'x'\" />",
  "  <p>{{ missing }}</p>",
  "</template>",
  "",
].join("\n");

async function writeTree(root: string, files: Record<string, string>, links: string[]): Promise<void> {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
  await mkdir(path.join(root, "node_modules"), { recursive: true });
  for (const name of links) await symlink(await realpath(path.join(repoRoot, "node_modules", name)), path.join(root, "node_modules", name));
}

const ALL_LINES = Array.from({ length: 25 }, (_, i) => i + 1);

describe("ci-agent-hover-ts extractor, Vue SFCs (§18.8 Vue phase)", () => {
  let dir: string;
  let result: ExtractResult;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "hover-vue-"));
    await writeTree(path.join(dir, "base"), { "tsconfig.json": tsconfig, "src/Child.vue": child, "src/Hello.vue": helloBase }, ["vue", "vue-tsc"]);
    await writeTree(path.join(dir, "head"), { "tsconfig.json": tsconfig, "src/Child.vue": child, "src/Hello.vue": hello(true) }, ["vue", "vue-tsc"]);
    result = extract({
      head: { dir: path.join(dir, "head"), files: [{ path: "src/Hello.vue", lines: ALL_LINES, added: [10, 18] }] },
      base: { dir: path.join(dir, "base"), files: [{ path: "src/Hello.vue", as: "src/Hello.vue" }] },
      fallbackTypescript: repoRoot,
      references: { budgetMs: 30_000 },
    });
  }, 120_000);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it.each(["docker", "substrate"])("locates Vue and TS file imports in the same nested project on %s", async route => {
    const project = path.join(dir, route);
    const nativeVueWorkspace = route === "substrate";
    const prefix = "packages/ui/src/";
    await writeTree(project, {
      "packages/ui/tsconfig.json": tsconfig,
      "packages/ui/node_modules/vue/package.json": JSON.stringify({ name: "vue", version: "3.5.42" }),
      [prefix + "Panel.vue"]: '<script setup lang="ts">\nimport Child from "./Child.vue";\nimport { label } from "./label";\n</script>\n<template><Child />{{ label }}</template>',
      [prefix + "Child.vue"]: '<template><span /></template>',
      [prefix + "label.ts"]: 'export const label = "synthetic";',
    }, nativeVueWorkspace ? [] : ["vue-tsc"]);
    const files = ["Panel.vue", "Child.vue", "label.ts"].map(name => ({ path: prefix + name, lines: [1, 2, 3], added: [1] }));
    const { head } = extract({ head: { dir: project, files }, fallbackTypescript: repoRoot, nativeVueWorkspace, references: { budgetMs: 30_000 } });
    const tokens = head.files[prefix + "Panel.vue"]!.tokens;
    for (const [name, line] of [["Child.vue", 2], ["label.ts", 3]] as const) {
      expect(tokens.filter(token => token.line === line)).toContainEqual(expect.objectContaining({
        def: expect.objectContaining({ path: prefix + name, module: true }),
      }));
      expect(head.references?.[prefix + name + ":file"]?.refs).toMatchObject([{ path: prefix + "Panel.vue", line }]);
    }
  }, 60_000);

  it("loads @vue/language-core through the repo's vue-tsc", () => {
    expect(result.vue?.version).toBe("2.1.10");
    expect(result.head.unindexed).toEqual([]);
  });

  it("answers script identifiers through Volar, at SFC positions, with the declaration as its own definition", () => {
    const tokens = result.head.files["src/Hello.vue"]!.tokens;
    expect(tokens.find(token => token.line === 3 && token.col === 20)).toMatchObject({
      len: 11, def: { path: "src/Child.vue", line: 1, module: true },
    });
    expect(result.head.references?.["src/Child.vue:file"]?.refs).toMatchObject([{ path: "src/Hello.vue", line: 3 }]);
    const declared = tokens.find((token) => token.line === 6 && token.col === 7)!;
    // §18.8.14 the range takes in the doc comment above (line 5).
    expect(declared).toMatchObject({ len: 5, hover: "const count: Ref<number, number>", doc: "How many clicks.", def: { path: "src/Hello.vue", line: 6, startLine: 5, endLine: 6 } });
    const used = tokens.find((token) => token.line === 8 && token.col === 3)!;
    expect(used).toMatchObject({ hover: "const count: Ref<number, number>", def: { path: "src/Hello.vue", line: 6, startLine: 5, endLine: 6 } });
    const ref = tokens.find((token) => token.line === 2 && token.hover.includes("ref<"));
    expect(ref?.def?.external).toMatch(/^@vue\/reactivity@/);
    // A dependency's declaration is stored as a snippet holding its name line.
    const snippet = result.head.snippets?.[ref!.def!.snippet!];
    expect(snippet?.lines.length).toBeGreaterThan(0);
    expect(snippet!.start).toBeLessThanOrEqual(ref!.def!.line);
  });

  it("answers template expressions and component tags", () => {
    const tokens = result.head.files["src/Hello.vue"]!.tokens;
    const line14 = tokens.filter((token) => token.line === 14);
    // A template binding's def carries its `<script setup>` declaration's range (§18.8.14).
    expect(line14.find((token) => token.col === 19)).toMatchObject({ len: 4, hover: "(property) bump: (by: number) => void", def: { path: "src/Hello.vue", line: 7, startLine: 7, endLine: 9 } });
    expect(line14.find((token) => token.col === 31)).toMatchObject({ len: 5, def: { path: "src/Hello.vue", line: 6 } });
    const tag = tokens.find((token) => token.line === 15 && token.col === 4)!;
    // A small local component: Volar prints the import itself, nothing to summarise (componentSummary below covers the big ones).
    expect(tag).toMatchObject({ hover: "import Child", def: { path: "src/Child.vue" } });
    // `user.label` is the object's property (line 10), not the `label` binding (line 4).
    expect(tokens.find((token) => token.line === 19 && token.col === 14)).toMatchObject({ len: 5, def: { path: "src/Hello.vue", line: 10 } });
    // `count-bump.length`: both operands, each its own token with its own definition.
    expect(tokens.filter((token) => token.line === 20).map((token) => [token.col, token.len, token.def?.line])).toEqual(
      expect.arrayContaining([[9, 5, 6], [15, 4, 7]]),
    );
    // `:label="label"`: the attribute is Child's prop, the value is this file's binding.
    expect(tokens.find((token) => token.line === 15 && token.col === 11)).toMatchObject({ def: { path: "src/Child.vue", line: 2 } });
    expect(tokens.find((token) => token.line === 15 && token.col === 18)).toMatchObject({ hover: "(property) label: \"x\"", def: { path: "src/Hello.vue", line: 4 } });
  });

  it("§18.8.17 a `full` SFC gets the same tokens on lines outside the diff, script and template alike", () => {
    const full = extract({
      head: { dir: path.join(dir, "head"), files: [{ path: "src/Hello.vue", lines: [10, 18], added: [10, 18], full: true }] },
      fallbackTypescript: repoRoot,
    });
    const lines = new Set(full.head.files["src/Hello.vue"]!.tokens.map((token) => token.line));
    // Script (6, 8) and template (14, 15) lines outside the diff, nothing on the comment or <style>.
    for (const line of [6, 8, 14, 15, 10, 18]) expect(lines.has(line)).toBe(true);
    expect(lines.has(16)).toBe(false);
    expect(lines.has(24)).toBe(false);
    const all = result.head.files["src/Hello.vue"]!.tokens.map((token) => `${token.line}:${token.col}:${token.hover}`);
    expect(full.head.files["src/Hello.vue"]!.tokens.map((token) => `${token.line}:${token.col}:${token.hover}`)).toEqual(all);
  });

  it("leaves comments, plain text and <style> alone", () => {
    const lines = new Set(result.head.files["src/Hello.vue"]!.tokens.map((token) => token.line));
    expect(lines.has(16)).toBe(false);
    expect(lines.has(24)).toBe(false);
    // `  <p>{{ count.nope }}</p>`: the tags and both names, nothing between them.
    expect(result.head.files["src/Hello.vue"]!.tokens.filter((token) => token.line === 18).map((token) => token.col)).toEqual([4, 9, 15, 24]);
  });

  it("maps script and template diagnostics back to the SFC, base and head each on their own side", () => {
    expect(result.head.diagnostics.map((diagnostic) => [diagnostic.line, diagnostic.code]).sort()).toEqual([
      [10, "TS2322"],
      [17, "TS2339"],
      [18, "TS2339"],
    ].sort());
    expect(result.base?.diagnostics.map((diagnostic) => [diagnostic.line, diagnostic.code])).toEqual([[13, "TS2339"]]);
    expect(JSON.stringify(result)).not.toContain(dir);
  });

  it("asks added lines before context lines, and reports what the budget left (§18.8.8 risk 6)", () => {
    const rushed = extract({
      head: { dir: path.join(dir, "head"), files: [{ path: "src/Hello.vue", lines: ALL_LINES, added: [10, 18] }] },
      fallbackTypescript: repoRoot,
      budgetMs: 1,
    });
    expect(rushed.head.skipped).toMatchObject({ files: ["src/Hello.vue"] });
    expect(rushed.head.skipped!.added + rushed.head.skipped!.context).toBeGreaterThan(0);
  });

  it("§18.8.18 references in an SFC: template uses are mapped back to their lines", () => {
    const out = extract({
      head: { dir: path.join(dir, "head"), files: [{ path: "src/Hello.vue", lines: [6, 7], added: [6, 7] }] },
      fallbackTypescript: repoRoot,
      diagnostics: false,
      references: { budgetMs: 30_000 },
    });
    const sets = out.head.references ?? {};
    const bump = Object.entries(sets).find(([key]) => key.startsWith("src/Hello.vue:7:"))?.[1];
    expect(bump?.refs.map((ref) => [ref.path, ref.line])).toEqual([["src/Hello.vue", 14], ["src/Hello.vue", 20]]);
    expect(bump?.refs[0]?.text).toBe('<button @click="bump(1)">{{ count }}</button>');
    const count = Object.entries(sets).find(([key]) => key.startsWith("src/Hello.vue:6:"))?.[1];
    expect(count?.refs.map((ref) => ref.line)).toEqual(expect.arrayContaining([8, 14, 18, 20]));
  }, 60_000);

  it("marks .vue files unindexed when the repo has no vue-tsc, keeping .ts files", async () => {
    const bare = await mkdtemp(path.join(os.tmpdir(), "hover-novue-"));
    try {
      await writeTree(bare, { "tsconfig.json": tsconfig, "src/App.vue": child, "src/a.ts": "export const a = 1;\n" }, ["vue"]);
      const request = { head: { dir: bare, files: [{ path: "src/App.vue", lines: [2] }, { path: "src/a.ts", lines: [1] }] }, fallbackTypescript: repoRoot };
      // A child process without pnpm's NODE_PATH, which would expose this repo's hoisted vue-tsc, as in the runner.
      const script = `const { extract } = await import(${JSON.stringify(path.join(repoRoot, "docker/ci-agent-hover-ts.mjs"))});` +
        `process.stdout.write(JSON.stringify(extract(${JSON.stringify(request)})));`;
      const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, NODE_PATH: "" } });
      const answer = JSON.parse(run.stdout) as ExtractResult;
      expect(answer.head.unindexed).toEqual([{ path: "src/App.vue", reason: "仓库没有 vue-tsc 或 @vue/language-core" }]);
      expect(answer.head.files["src/a.ts"]!.tokens.length).toBeGreaterThan(0);
      expect(answer.vue).toBeUndefined();
    } finally {
      await rm(bare, { recursive: true, force: true });
    }
  });
});

describe("componentSummary", () => {
  const big = (head: string) => `${head}${" ".repeat(300)}…`;
  it("summarises component constructors by name and package", () => {
    expect(componentSummary(big("(property) DemoButton: DefineComponent<{"), "demo-button", { path: "volar.d.ts", external: "@example-ui/core@1.37.0" }))
      .toBe("组件 DemoButton（@example-ui/core）");
    expect(componentSummary(big("(alias) const DemoStateIcon: {\n    new (...args: any[]): {\n        $: import(\"vue\").ComponentInternalInstance;"), "DemoStateIcon", { path: "x.d.ts", external: "@example-ui/extend@1.27.0" }))
      .toBe("组件 DemoStateIcon（@example-ui/extend）");
  });

  it("leaves refs to instances, functions and short types alone", () => {
    expect(componentSummary(big("const detailRef: Ref<CreateComponentPublicInstance<"), "detailRef")).toBeUndefined();
    expect(componentSummary(big("(alias) ref<InstanceType<DefineComponent<"), "ref")).toBeUndefined();
    expect(componentSummary("const x: DefineComponent<{}>", "x")).toBeUndefined();
  });
});
