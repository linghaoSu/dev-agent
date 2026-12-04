import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

// @ts-expect-error the extractor is a plain Node .mjs script run in the runner image.
import * as extractor from "../docker/ci-agent-hover-ts.mjs";

const { extract, firstSentence, makePathRewriter, packageOfPath } = extractor as {
  extract: (request: unknown) => ExtractResult;
  firstSentence: (text: string) => string;
  makePathRewriter: (prefixes: string[]) => (text: string) => string;
  packageOfPath: (file: string) => { name: string; inner: string } | undefined;
};

interface Token {
  line: number;
  col: number;
  len: number;
  hover: string;
  doc?: string;
  def?: { path: string; line: number; external?: string; startLine?: number; endLine?: number; snippet?: string };
}
interface ExtractResult {
  typescript: { version: string; from: string };
  head: {
    files: Record<string, { tokens: Token[] }>;
    diagnostics: Array<{ path: string; line: number; col?: number; code: string; message: string }>;
    unindexed: Array<{ path: string; reason: string }>;
    snippets?: Record<string, { start: number; lines: string[]; truncated?: boolean }>;
  };
  base?: { diagnostics: Array<{ path: string; line: number; code: string; message: string }> };
}

/** The repo's own devDependency stands in for the runner image's bundled TypeScript. */
const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const tsconfig = JSON.stringify({
  compilerOptions: { strict: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", noEmit: true, skipLibCheck: true },
  include: ["src"],
});

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
}

describe("ci-agent-hover-ts extractor (§18.8)", () => {
  let dir: string;
  let result: ExtractResult;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "hover-ts-"));
    const dependency = {
      "node_modules/@acme/kit/package.json": JSON.stringify({ name: "@acme/kit", version: "2.1.0", types: "index.d.ts" }),
      "node_modules/@acme/kit/index.d.ts": "/** Formats a price. In cents. */\nexport declare function price(cents: number): string;\n",
    };
    await writeTree(path.join(dir, "base"), {
      "tsconfig.json": tsconfig,
      ...dependency,
      "src/old-name.ts": "export const broken: string = 1;\nexport const fine = 1;\n",
    });
    await writeTree(path.join(dir, "head"), {
      "tsconfig.json": tsconfig,
      ...dependency,
      // Renamed from src/old-name.ts; the pre-existing error moved down two lines.
      "src/math.ts": [
        "import { price } from \"@acme/kit\";",
        "",
        "export const broken: string = 1;",
        "export const fine = 1;",
        "/** Adds two numbers. The rest is ignored. */",
        "export function add(a: number, b: number): number {",
        "  return a + b;",
        "}",
        "export const total: string = add(1, 2) + price(3);",
        "export const wrong: number = add(1, \"2\");",
        "",
      ].join("\n"),
    });
    result = extract({
      head: { dir: path.join(dir, "head"), files: [{ path: "src/math.ts", lines: [1, 3, 6, 7, 9, 10] }] },
      base: { dir: path.join(dir, "base"), files: [{ path: "src/old-name.ts", as: "src/math.ts" }] },
      fallbackTypescript: repoRoot,
    });
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("answers quick info, the doc's first sentence and the definition for identifiers on the wanted lines only", () => {
    const tokens = result.head.files["src/math.ts"]!.tokens;
    expect(new Set(tokens.map((token) => token.line))).toEqual(new Set([1, 3, 6, 7, 9, 10]));
    const add = tokens.find((token) => token.line === 6 && token.col === 17)!;
    expect(add).toMatchObject({
      len: 3,
      hover: "function add(a: number, b: number): number",
      doc: "Adds two numbers.",
      def: { path: "src/math.ts", line: 6 },
    });
    const call = tokens.find((token) => token.line === 9 && token.hover.startsWith("function add"));
    // §18.8.14 the range runs from the doc comment (line 5) to the closing brace.
    // §18.8.18 `col`: the name's column, keying the definition's references.
    expect(call?.def).toEqual({ path: "src/math.ts", line: 6, col: 17, startLine: 5, endLine: 8 });
  });

  it("names a dependency's definition by package and version, with no absolute path anywhere", () => {
    const priceToken = result.head.files["src/math.ts"]!.tokens.find((token) => token.line === 9 && token.hover.includes("price("))!;
    expect(priceToken.def).toEqual({
      path: "index.d.ts",
      line: 2,
      col: 25,
      external: "@acme/kit@2.1.0",
      startLine: 1,
      endLine: 2,
      snippet: "@acme/kit@2.1.0/index.d.ts:1",
    });
    expect(result.head.snippets?.["@acme/kit@2.1.0/index.d.ts:1"]).toEqual({
      start: 1,
      lines: ["/** Formats a price. In cents. */", "export declare function price(cents: number): string;"],
    });
    expect(priceToken.doc).toBe("Formats a price.");
    expect(JSON.stringify(result)).not.toContain(dir);
  });

  it("reports base diagnostics under the head path of a renamed file, taken on their own side", () => {
    expect(result.base?.diagnostics).toEqual([
      expect.objectContaining({ path: "src/math.ts", line: 1, code: "TS2322" }),
    ]);
    expect(result.head.diagnostics.map((diagnostic) => [diagnostic.line, diagnostic.code])).toEqual([
      [3, "TS2322"],
      [10, "TS2345"],
    ]);
  });

  it("uses the bundled TypeScript when the repo has none", () => {
    expect(result.typescript.from).toBe("bundled");
    expect(result.typescript.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("marks a file with no tsconfig.json above it as unindexed", async () => {
    const bare = await mkdtemp(path.join(os.tmpdir(), "hover-bare-"));
    try {
      await writeTree(bare, { "lib/a.ts": "export const a = 1;\n" });
      const answer = extract({ head: { dir: bare, files: [{ path: "lib/a.ts", lines: [1] }] }, fallbackTypescript: repoRoot });
      expect(answer.head.unindexed).toEqual([{ path: "lib/a.ts", reason: "没有 tsconfig.json" }]);
      expect(answer.head.files).toEqual({});
    } finally {
      await rm(bare, { recursive: true, force: true });
    }
  });

  it("does not report a phantom JSX error after hovering (diagnostics first, §18.8.8 risk 4)", async () => {
    const jsx = await mkdtemp(path.join(os.tmpdir(), "hover-jsx-"));
    try {
      await writeTree(jsx, {
        "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, jsx: "preserve", noEmit: true, skipLibCheck: true }, include: ["src"] }),
        "src/global.d.ts": "declare namespace JSX { interface IntrinsicElements { button: { onClick?: () => void } } }\n",
        "src/view.tsx": "export const el = <button onClick={() => undefined}>x</button>;\n",
      });
      const answer = extract({ head: { dir: jsx, files: [{ path: "src/view.tsx", lines: [1] }] }, fallbackTypescript: repoRoot });
      expect(answer.head.diagnostics).toEqual([]);
      expect(answer.head.files["src/view.tsx"]!.tokens.length).toBeGreaterThan(0);
    } finally {
      await rm(jsx, { recursive: true, force: true });
    }
  });
});

describe("ci-agent-hover-ts extractor follow-up pass (§18.8.5)", () => {
  let dir: string;
  const files = {
    "tsconfig.json": tsconfig,
    "src/math.ts": "export function add(a: number, b: number): number {\n  return a + b;\n}\nexport const x: string = add(1, 2);\n",
  };
  type Skipped = { head: { skipped?: { added: number; context: number; files: string[]; lines?: Record<string, number[]> }; symbols?: Record<string, unknown> }; base?: { skipped?: { deleted: number; files: string[]; lines?: Record<string, number[]> }; files?: Record<string, { tokens: Token[] }>; symbols?: Record<string, unknown> } };

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "hover-ts-follow-"));
    await writeTree(path.join(dir, "head"), files);
    await writeTree(path.join(dir, "base"), files);
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("names the lines its deadline left, per file and side", () => {
    const result = extract({
      head: { dir: path.join(dir, "head"), files: [{ path: "src/math.ts", lines: [1, 2, 4], added: [4] }] },
      base: { dir: path.join(dir, "base"), files: [{ path: "src/math.ts", as: "src/math.ts", lines: [4] }] },
      fallbackTypescript: repoRoot,
      budgetMs: 1,
    }) as ExtractResult & Skipped;
    expect(result.head.skipped).toMatchObject({ files: ["src/math.ts"], lines: { "src/math.ts": [1, 2, 4] } });
    expect(result.head.skipped!.added).toBeGreaterThan(0);
    expect(result.base?.skipped).toMatchObject({ files: ["src/math.ts"], lines: { "src/math.ts": [4] } });
    // A first run still takes its diagnostics.
    expect(result.head.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["TS2322"]);
  });

  it("§18.8.5 incremental: reports what it has after the added pass and after the context pass", () => {
    const passes: Array<{ pass: string; lines: number[] }> = [];
    extract({
      head: { dir: path.join(dir, "head"), files: [{ path: "src/math.ts", lines: [1, 2, 4], added: [4] }] },
      fallbackTypescript: repoRoot,
      onProgress: (partial: { progress: { pass: string }; head: { files: Record<string, { tokens: Token[] }> } }) =>
        passes.push({ pass: partial.progress.pass, lines: [...new Set(partial.head.files["src/math.ts"]!.tokens.map((token) => token.line))] }),
    });
    expect(passes.map((entry) => entry.pass)).toEqual(["added", "context"]);
    expect(passes[0]!.lines).toEqual([4]);
    expect(passes[1]!.lines).toEqual([1, 2, 4]);
  });

  it("hovers only, under its own symbol ids, when asked with diagnostics: false", () => {
    const result = extract({
      head: { dir: path.join(dir, "head"), files: [{ path: "src/math.ts", lines: [4], added: [4] }] },
      base: { dir: path.join(dir, "base"), files: [{ path: "src/math.ts", as: "src/math.ts", lines: [4] }] },
      fallbackTypescript: repoRoot,
      diagnostics: false,
      symbolIdPrefix: "f",
    }) as ExtractResult & Skipped;
    expect(result.head.diagnostics).toEqual([]);
    expect(result.base?.diagnostics).toEqual([]);
    expect(result.head.skipped).toBeUndefined();
    expect(result.head.files["src/math.ts"]!.tokens.some((token) => token.hover.startsWith("function add("))).toBe(true);
    expect(result.base?.files?.["src/math.ts"]?.tokens.length).toBeGreaterThan(0);
    for (const id of Object.keys(result.head.symbols ?? {})) expect(id.startsWith("f")).toBe(true);
    for (const id of Object.keys(result.base?.symbols ?? {})) expect(id.startsWith("bf")).toBe(true);
  });
});

describe("extractor helpers", () => {
  it("keeps the first sentence of a doc comment, Chinese or English", () => {
    expect(firstSentence("Shallow version of `ref()`.\n\n@example x")).toBe("Shallow version of `ref()`.");
    expect(firstSentence("当前用户能不能进这条工作空间路由。其余略")).toBe("当前用户能不能进这条工作空间路由。");
    expect(firstSentence("no end mark")).toBe("no end mark");
  });

  it("rewrites checkout and cache prefixes, and folds pnpm's virtual store", () => {
    const rewrite = makePathRewriter(["/w/work/v1/head", "/w/cache/node/1-pnpm-x"]);
    expect(rewrite('module "/w/work/v1/head/src/a"')).toBe('module "src/a"');
    expect(rewrite("/w/cache/node/1-pnpm-x/node_modules/.pnpm/vue@3.3.13/node_modules/vue/dist/vue.d.ts"))
      .toBe("node_modules/vue/dist/vue.d.ts");
  });

  it("splits a node_modules path into package and inner path", () => {
    expect(packageOfPath("/x/node_modules/.pnpm/a@1/node_modules/@vue/reactivity/dist/r.d.ts"))
      .toMatchObject({ name: "@vue/reactivity", inner: "dist/r.d.ts" });
    expect(packageOfPath("/x/node_modules/lodash/index.d.ts")).toMatchObject({ name: "lodash", inner: "index.d.ts" });
    expect(packageOfPath("/x/src/a.ts")).toBeUndefined();
  });
});

describe("ci-agent-hover-ts extractor whole file (§18.8.17)", () => {
  let dir: string;
  type FullResult = ExtractResult & {
    head: {
      full?: boolean;
      unchangedOmitted?: Array<{ path: string; reason: string }>;
      skipped?: { added: number; context: number; files: string[]; lines?: Record<string, number[]>; unchanged?: number; unchangedFiles?: string[] };
      files: Record<string, { tokens: Token[]; truncated?: boolean; unchangedTruncated?: boolean }>;
      symbols?: Record<string, { name: string }>;
    };
  };
  const source = [
    "export interface Task {",
    "  id: string;",
    "}",
    "export function load(id: string): Task {",
    "  return { id };",
    "}",
    "export const one = load(\"1\");",
    "export const two = load(\"2\");",
    "",
  ].join("\n");

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "hover-ts-full-"));
    await writeTree(path.join(dir, "head"), { "tsconfig.json": tsconfig, "src/tasks.ts": source });
    await writeTree(path.join(dir, "base"), { "tsconfig.json": tsconfig, "src/tasks.ts": source.replace("two", "zwei") });
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const lines = (result: FullResult) => [...new Set(result.head.files["src/tasks.ts"]!.tokens.map((token) => token.line))].sort((a, b) => a - b);

  it("hovers every line of a `full` file, with drill-down refs on the unchanged lines too", () => {
    const result = extract({
      head: { dir: path.join(dir, "head"), files: [{ path: "src/tasks.ts", lines: [8], added: [8], full: true }] },
      fallbackTypescript: repoRoot,
    }) as FullResult;
    expect(result.head.full).toBe(true);
    expect(lines(result)).toEqual([1, 2, 4, 5, 7, 8]);
    // Line 4's `load` names `Task` in its signature: the ref points into the symbol table.
    const load = result.head.files["src/tasks.ts"]!.tokens.find((token) => token.line === 4 && token.len === 4) as Token & { refs?: Array<{ id?: string }> };
    const id = load.refs?.find((ref) => ref.id)?.id;
    expect(id && result.head.symbols?.[id]?.name).toBe("Task");
    expect(result.head.skipped).toBeUndefined();
  });

  it("keeps to the diff lines without `full`, as before", () => {
    const result = extract({ head: { dir: path.join(dir, "head"), files: [{ path: "src/tasks.ts", lines: [8], added: [8] }] }, fallbackTypescript: repoRoot }) as FullResult;
    expect(result.head.full).toBeUndefined();
    expect(lines(result)).toEqual([8]);
  });

  it("reports a `diff` progress (diff and deleted lines done) before the unchanged lines", () => {
    const passes: Array<{ pass: string; lines: number[]; deleted: number }> = [];
    extract({
      head: { dir: path.join(dir, "head"), files: [{ path: "src/tasks.ts", lines: [7, 8], added: [8], full: true }] },
      base: { dir: path.join(dir, "base"), files: [{ path: "src/tasks.ts", as: "src/tasks.ts", lines: [8] }] },
      fallbackTypescript: repoRoot,
      onProgress: (partial: { progress: { pass: string }; head: { files: Record<string, { tokens: Token[] }> }; base?: { files?: Record<string, { tokens: Token[] }> } }) =>
        passes.push({
          pass: partial.progress.pass,
          lines: [...new Set(partial.head.files["src/tasks.ts"]!.tokens.map((token) => token.line))].sort((a, b) => a - b),
          deleted: partial.base?.files?.["src/tasks.ts"]?.tokens.length ?? 0,
        }),
    });
    expect(passes.map((entry) => entry.pass)).toEqual(["added", "context", "diff"]);
    expect(passes[2]!.lines).toEqual([7, 8]);
    expect(passes[2]!.deleted).toBeGreaterThan(0);
  });

  it("counts the unchanged lines its deadline left apart from the diff lines, never as follow-up lines", () => {
    const result = extract({
      head: { dir: path.join(dir, "head"), files: [{ path: "src/tasks.ts", lines: [8], added: [8], full: true }] },
      fallbackTypescript: repoRoot,
      budgetMs: 1,
    }) as FullResult;
    expect(result.head.skipped!.unchanged).toBeGreaterThan(0);
    expect(result.head.skipped!.unchangedFiles).toEqual(["src/tasks.ts"]);
    expect(Object.values(result.head.skipped!.lines ?? {}).flat()).toEqual([8]);
  });

  it("leaves a file longer than `fullMaxLines` at its diff lines, and says so", () => {
    const result = extract({
      head: { dir: path.join(dir, "head"), files: [{ path: "src/tasks.ts", lines: [8], added: [8], full: true }] },
      fallbackTypescript: repoRoot,
      fullMaxLines: 5,
    }) as FullResult;
    expect(lines(result)).toEqual([8]);
    expect(result.head.unchangedOmitted).toEqual([{ path: "src/tasks.ts", reason: "超过 5 行", lines: 8 }]);
  });

  it("cuts the unchanged lines, not the diff lines, at `maxTokensPerFile`", () => {
    const result = extract({
      head: { dir: path.join(dir, "head"), files: [{ path: "src/tasks.ts", lines: [8], added: [8], full: true }] },
      fallbackTypescript: repoRoot,
      maxTokensPerFile: 3,
    }) as FullResult;
    const file = result.head.files["src/tasks.ts"]!;
    expect(file.tokens).toHaveLength(3);
    expect(file.tokens.filter((token) => token.line === 8)).toHaveLength(2);
    expect(file.unchangedTruncated).toBe(true);
    expect(file.truncated).toBeUndefined();
  });
});
