import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

// @ts-expect-error the extractor is a plain Node .mjs script run in the runner image.
import * as extractor from "../docker/ci-agent-hover-ts.mjs";

/** §18.8.14 declaration ranges on every `def`, and dependency declaration snippets. */

interface Def {
  path: string;
  line: number;
  external?: string;
  startLine?: number;
  endLine?: number;
  snippet?: string;
  cachePath?: string;
}
interface Token {
  line: number;
  col: number;
  len: number;
  hover: string;
  def?: Def;
}
interface Snippet {
  start: number;
  lines: string[];
  truncated?: boolean;
  elidedAt?: number;
  commentOmitted?: number;
}
interface Result {
  head: {
    files: Record<string, { tokens: Token[] }>;
    symbols?: Record<string, { name: string; def?: Def }>;
    snippets?: Record<string, Snippet>;
    snippetsCapped?: number;
    unindexed: Array<{ path: string; reason: string }>;
  };
}
const { extract, docStart, fitSnippet } = extractor as {
  extract: (request: unknown) => Result;
  docStart: (text: string, start: number) => number;
  fitSnippet: (lines: string[], declIndex: number, maxLines: number, maxBytes: number) => { lines: string[]; truncated: boolean; commentOmitted: number };
};

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const bigMembers = Array.from({ length: 60 }, (_, i) => `  member${i}: string;`);
// A JSDoc longer than the 40-line cap, like Go's context.Context.Value's.
const longDoc = Array.from({ length: 48 }, (_, i) => ` * Doc line ${i}.`);

const files: Record<string, string> = {
  "tsconfig.json": JSON.stringify({
    compilerOptions: { strict: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", noEmit: true, skipLibCheck: true },
    include: ["src"],
  }),
  "src/lib.ts": [
    "/**", // 1
    " * Adds two numbers.", // 2
    " */", // 3
    "export function add(a: number, b: number): number {", // 4
    "  return a + b;", // 5
    "}", // 6
    "export class Store {", // 7
    "  rows: number[] = [];", // 8
    "  /** Gets a row. */", // 9
    "  get(i: number): number {", // 10
    "    return this.rows[i]!;", // 11
    "  }", // 12
    "}", // 13
    "export interface Shape {", // 14
    "  w: number;", // 15
    "  h: number;", // 16
    "}", // 17
    'export type Kind = "a" |', // 18
    '  "b";', // 19
    "export const limit = {", // 20
    "  max: 3,", // 21
    "};", // 22
    "function sealed(_target: unknown, _context: ClassDecoratorContext): void {}", // 23
    "/** Sealed. */", // 24
    "@sealed", // 25
    "export class Sealed {}", // 26
    "",
  ].join("\n"),
  "src/use.ts": [
    'import { add, Store, limit, Sealed, type Shape, type Kind } from "./lib";', // 1
    'import { debounce, withValue, type Big } from "kit";', // 2
    'import { throttle, Timer } from "src-kit";', // 3
    "export const s: Shape = { w: add(1, 2), h: limit.max };", // 4
    'export const k: Kind = "a";', // 5
    "export const n = new Store().get(0) + Date.now();", // 6
    "export const sealed = new Sealed();", // 7
    "export const d = debounce(() => undefined, 1);", // 8
    "export const t = throttle(() => undefined);", // 9
    "export const timer = new Timer();", // 10
    "export let big: Big | undefined;", // 11
    "export const v = withValue(1);", // 12
    "",
  ].join("\n"),
  // A second file naming the same dependency declarations: its own job, its own defs.
  "src/use2.ts": ['import { debounce } from "kit";', "export const e = debounce(() => undefined);", ""].join("\n"),
  "node_modules/kit/package.json": JSON.stringify({ name: "kit", version: "1.0.0", types: "index.d.ts" }),
  "node_modules/kit/index.d.ts": [
    "/** Debounces. */", // 1
    "export declare function debounce(fn: () => void, wait?: number): () => void;", // 2
    "/** A big interface. */", // 3
    "export interface Big {", // 4
    ...bigMembers, // 5–64
    "}", // 65
    "/**", // 66
    ...longDoc, // 67–114
    " */", // 115
    "export declare function withValue(key: unknown): unknown;", // 116
    "",
  ].join("\n"),
  // A package shipping TypeScript sources: bodies to elide.
  "node_modules/src-kit/package.json": JSON.stringify({ name: "src-kit", version: "0.3.0", types: "index.ts" }),
  "node_modules/src-kit/index.ts": [
    "/**", // 1
    " * Throttles.", // 2
    " */", // 3
    "export function throttle(fn: () => void, wait = 0): () => void {", // 4
    "  let last = 0;", // 5
    "  return () => {", // 6
    "    if (Date.now() - last > wait) { last = Date.now(); fn(); }", // 7
    "  };", // 8
    "}", // 9
    "export class Timer {", // 10
    "  start(): void {", // 11
    "    console.log(1);", // 12
    "  }", // 13
    "  stop(): void { console.log(2); }", // 14
    "}", // 15
    "",
  ].join("\n"),
};

describe("§18.8.14 extractor: declaration ranges and dependency snippets", () => {
  let dir: string;
  let result: Result;
  const tokens = (file = "src/use.ts") => result.head.files[file]!.tokens;
  const token = (line: number, prefix: string, file = "src/use.ts") => {
    const found = tokens(file).find((candidate) => candidate.line === line && candidate.hover.startsWith(prefix));
    if (!found) throw new Error(`no token on line ${line} starting ${prefix}`);
    return found;
  };
  const range = (def: Def | undefined) => [def?.line, def?.startLine, def?.endLine];

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "hover-ranges-"));
    for (const [file, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
      await writeFile(path.join(dir, file), content);
    }
    result = extract({
      head: {
        dir,
        files: [
          { path: "src/use.ts", lines: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] },
          { path: "src/use2.ts", lines: [1, 2] },
          { path: "src/lib.ts", lines: [4, 20] },
        ],
      },
      fallbackTypescript: repoRoot,
      // The fixture's node_modules stands in for a cached entry.
      cacheRoot: dir,
    });
  }, 60_000);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("gives a function's range from its doc comment, above the name, to its closing brace", () => {
    expect(range(token(4, "(alias) add(").def)).toEqual([4, 1, 6]);
  });

  it("gives ranges for a class, interface, type alias, variable statement and method", () => {
    expect(range(token(6, "(alias) new Store()").def)).toEqual([7, 7, 13]);
    expect(range(token(4, "(alias) interface Shape").def)).toEqual([14, 14, 17]);
    expect(range(token(5, "(alias) type Kind").def)).toEqual([18, 18, 19]);
    expect(range(token(4, "(alias) const limit").def)).toEqual([20, 20, 22]);
    // A method: its own doc comment counts.
    expect(range(token(6, "(method) Store.get").def)).toEqual([10, 9, 12]);
    // A property inside the variable's initializer.
    expect(range(token(4, "(property) max").def)).toEqual([21, 21, 21]);
  });

  it("counts decorators and the doc comment above them", () => {
    expect(range(token(7, "(alias) new Sealed()").def)).toEqual([26, 24, 26]);
  });

  it("gives a declaration's own name its declaration's range", () => {
    const lib = result.head.files["src/lib.ts"]!.tokens;
    expect(range(lib.find((candidate) => candidate.line === 4 && candidate.hover.startsWith("function add"))!.def)).toEqual([4, 1, 6]);
    expect(range(lib.find((candidate) => candidate.line === 20 && candidate.hover.startsWith("const limit"))!.def)).toEqual([20, 20, 22]);
  });

  it("stores a .d.ts declaration whole, from its doc comment, and points the def at it", () => {
    const def = token(8, "(alias) debounce(").def!;
    expect(def).toEqual({
      path: "index.d.ts", line: 2, col: 25, external: "kit@1.0.0", startLine: 1, endLine: 2, snippet: "kit@1.0.0/index.d.ts:1",
      cachePath: "node_modules/kit/index.d.ts",
    });
    expect(result.head.snippets!["kit@1.0.0/index.d.ts:1"]).toEqual({
      start: 1,
      lines: ["/** Debounces. */", "export declare function debounce(fn: () => void, wait?: number): () => void;"],
    });
  });

  it("stores one snippet per declaration, however many tokens and files name it", () => {
    const keys = [token(8, "(alias) debounce(").def!.snippet, token(2, "(alias) debounce(", "src/use2.ts").def!.snippet];
    expect(new Set(keys)).toEqual(new Set(["kit@1.0.0/index.d.ts:1"]));
    expect(Object.keys(result.head.snippets!).filter((key) => key.startsWith("kit@1.0.0/index.d.ts:1"))).toHaveLength(1);
  });

  it("cuts a long declaration at 40 lines from its first line, the doc comment giving way, and marks it truncated", () => {
    const def = token(11, "(alias) interface Big").def!;
    expect(def).toMatchObject({ line: 4, startLine: 3, endLine: 65, snippet: "kit@1.0.0/index.d.ts:3" });
    const snippet = result.head.snippets![def.snippet!]!;
    expect(snippet.start).toBe(4);
    expect(snippet.lines).toHaveLength(40);
    expect(snippet.lines.slice(0, 2)).toEqual(["export interface Big {", "  member0: string;"]);
    expect(snippet.truncated).toBe(true);
    expect(snippet.commentOmitted).toBe(1);
    expect(snippet.elidedAt).toBeUndefined();
  });

  it("keeps the declaration under a JSDoc longer than the cap, trimming the comment from its top", () => {
    const def = token(12, "(alias) withValue(").def!;
    expect(def).toMatchObject({ line: 116, startLine: 66, endLine: 116, snippet: "kit@1.0.0/index.d.ts:66" });
    const snippet = result.head.snippets![def.snippet!]!;
    expect(snippet.lines).toHaveLength(40);
    expect(snippet.lines.at(-1)).toBe("export declare function withValue(key: unknown): unknown;");
    expect(snippet.lines.at(-2)).toBe(" */");
    expect(snippet.commentOmitted).toBe(11);
    expect(snippet.start).toBe(77);
    expect(snippet.start + snippet.lines.length - 1).toBe(def.line);
    expect(snippet.truncated).toBeUndefined();
  });

  it("elides a function's body as one `…` line, keeping the lines above at their numbers", () => {
    const def = token(9, "(alias) throttle(").def!;
    expect(def).toMatchObject({ external: "src-kit@0.3.0", path: "index.ts", line: 4, startLine: 1, endLine: 9 });
    expect(result.head.snippets![def.snippet!]).toEqual({
      start: 1,
      lines: ["/**", " * Throttles.", " */", "export function throttle(fn: () => void, wait = 0): () => void {", "  …", "}"],
      elidedAt: 4,
    });
  });

  it("keeps a class's header and member signatures, method bodies inline as `{ … }`", () => {
    const def = token(10, "(alias) new Timer()").def!;
    expect(def).toMatchObject({ line: 10, startLine: 10, endLine: 15 });
    expect(result.head.snippets![def.snippet!]).toEqual({
      start: 10,
      lines: ["export class Timer {", "  start(): void { … }", "  stop(): void { … }", "}"],
      elidedAt: 1,
    });
  });

  it("records no cachePath for a file outside the cache root (the bundled TypeScript's lib)", () => {
    expect(token(6, "(method) DateConstructor.now").def!.cachePath).toBeUndefined();
    expect(token(9, "(alias) throttle(").def!.cachePath).toBe("node_modules/src-kit/index.ts");
  });

  it("stores TypeScript's own lib declarations too", () => {
    const def = token(6, "(method) DateConstructor.now").def!;
    expect(def.external).toMatch(/^typescript@/);
    expect(def.startLine).toBeLessThanOrEqual(def.line);
    expect(def.snippet).toBe(`${def.external}/${def.path}:${def.startLine}`);
    expect(result.head.snippets![def.snippet!]!.lines.join("\n")).toContain("now(): number;");
  });

  it("gives a symbol's def its declaration's range, and a dependency symbol its snippet", () => {
    const symbols = Object.values(result.head.symbols ?? {});
    expect(range(symbols.find((symbol) => symbol.name === "Shape")?.def)).toEqual([14, 14, 17]);
    expect(range(symbols.find((symbol) => symbol.name === "Kind")?.def)).toEqual([18, 18, 19]);
    const big = symbols.find((symbol) => symbol.name === "Big");
    expect(big?.def).toMatchObject({ external: "kit@1.0.0", startLine: 3, endLine: 65, snippet: "kit@1.0.0/index.d.ts:3" });
  });

  it("stops storing snippets at the per-run count and byte caps, and cuts each at the per-snippet caps", () => {
    const request = (extra: Record<string, number>) => extract({
      head: { dir, files: [{ path: "src/use.ts", lines: [8, 9, 10, 11] }] },
      fallbackTypescript: repoRoot,
      ...extra,
    });
    const one = request({ maxSnippets: 1 });
    expect(Object.keys(one.head.snippets ?? {})).toHaveLength(1);
    expect(one.head.snippetsCapped).toBeGreaterThan(0);
    const withSnippet = one.head.files["src/use.ts"]!.tokens.filter((candidate) => candidate.def?.snippet);
    expect(new Set(withSnippet.map((candidate) => candidate.def!.snippet))).toEqual(new Set(Object.keys(one.head.snippets!)));
    // Defs left out keep their range, only the snippet goes.
    const without = one.head.files["src/use.ts"]!.tokens.find((candidate) => candidate.def?.external && !candidate.def.snippet)!;
    expect(without.def!.startLine).toBeDefined();

    const small = request({ maxSnippetBytes: 200 });
    const total = Object.values(small.head.snippets ?? {}).reduce((sum, snippet) => sum + snippet.lines.reduce((n, line) => n + Buffer.byteLength(line) + 1, 0), 0);
    expect(total).toBeLessThanOrEqual(200);
    expect(small.head.snippetsCapped).toBeGreaterThan(0);

    const cut = request({ maxLinesPerSnippet: 5, maxBytesPerSnippet: 60 });
    for (const snippet of Object.values(cut.head.snippets ?? {})) {
      expect(snippet.lines.length).toBeLessThanOrEqual(5);
      expect(snippet.lines.reduce((n, line) => n + Buffer.byteLength(line) + 1, 0)).toBeLessThanOrEqual(60);
    }
    const big = cut.head.files["src/use.ts"]!.tokens.find((candidate) => candidate.hover.startsWith("(alias) interface Big"))!;
    expect(cut.head.snippets![big.def!.snippet!]).toMatchObject({ start: 4, truncated: true, commentOmitted: 1 });
  });
});

describe("fitSnippet", () => {
  const lines = ["/** a", " * b", " */", "export function f(): void {", "  …", "}"];
  it("leaves a declaration within the caps as it is", () => {
    expect(fitSnippet(lines, 3, 40, 4096)).toEqual({ lines, truncated: false, commentOmitted: 0 });
  });
  it("keeps the whole declaration first and the comment lines nearest it", () => {
    expect(fitSnippet(lines, 3, 4, 4096)).toEqual({ lines: lines.slice(2), truncated: false, commentOmitted: 2 });
  });
  it("keeps the signature and the start of a body past the cap, no comment", () => {
    const long = ["/** doc */", "export interface S {", "  a: 1;", "  b: 2;", "  c: 3;", "}"];
    expect(fitSnippet(long, 1, 3, 4096)).toEqual({ lines: long.slice(1, 4), truncated: true, commentOmitted: 1 });
  });
  it("trims the comment at the byte cap the same way", () => {
    // The declaration takes 28 + 6 + 2 bytes (a newline each); then " */" (4) and " * b" (5) fit, "/** a" (6) does not.
    expect(fitSnippet(lines, 3, 40, 36 + 4 + 5)).toMatchObject({ lines: lines.slice(1), commentOmitted: 1 });
  });
});

describe("docStart", () => {
  it("moves up to a JSDoc block right above, and nowhere else", () => {
    const text = "x;\n/** Doc. */\n\nexport const a = 1;\n/* plain */ const b = 2;\n";
    expect(docStart(text, text.indexOf("export"))).toBe(text.indexOf("/**"));
    // A plain block comment is not a doc comment.
    expect(docStart(text, text.indexOf("const b"))).toBe(text.indexOf("const b"));
    expect(docStart("const c = 1;", 6)).toBe(6);
  });
});
