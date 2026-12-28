import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

// @ts-expect-error the extractor is a plain Node .mjs script run in the runner image.
import * as extractor from "../docker/ci-agent-hover-ts.mjs";
import { referenceKeyOf as serverKeyOf } from "../apps/server/src/modules/review-view/hover-index.ts";

/**
 * §18.8.18 the TS extractor's references pass: who uses each definition the
 * head's tokens reach, on the token's project and on other projects of the
 * checkout that already hold the definition's file; locals by highlights.
 */

interface Def {
  path: string;
  line: number;
  module?: true;
  col?: number;
  external?: string;
}
interface Reference {
  path: string;
  line: number;
  col: number;
  len: number;
  text?: string;
  textCol?: number;
  write?: true;
  in?: string;
}
interface Result {
  head: {
    files: Record<string, { tokens: Array<{ line: number; col: number; hover: string; def?: Def }> }>;
    references?: Record<string, { total: number; refs: Reference[]; partial?: string }>;
    referencesSkipped?: Record<string, string>;
    referencesScope?: string[];
  };
}
const { extract, referenceKeyOf } = extractor as {
  extract: (request: unknown) => Result;
  referenceKeyOf: (def: Def) => string;
};

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const options = { strict: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", noEmit: true, skipLibCheck: true };

const files: Record<string, string> = {
  "packages/core/tsconfig.json": JSON.stringify({ compilerOptions: { ...options, paths: { "@/*": ["./src/*"] } }, include: ["src"] }),
  "packages/core/src/price.ts": "export const total = 1;",
  "packages/core/src/other/price.ts": "export const total = 2;",
  "packages/core/src/cart.ts": [
    'import { total } from "@/price";',
    'export * from "./price";',
    'import "./price";',
    'export const lazy = () => import("./price");',
    'import "./other/price";',
    'const label = "./price";',
    'console.log(total);',
    'import "./missing";',
  ].join("\n"),
  "packages/core/src/store.ts": [
    "export let hits = 0;", // 1
    "/** Counts. */", // 2
    "export function count(by: number): number {", // 3
    "  const step = by * 2;", // 4
    "  hits += step;", // 5
    "  return step + step;", // 6
    "}", // 7
    "export function twice(): number {", // 8
    "  return count(1) + count(2);", // 9
    "}", // 10
    "export function scoped(flag: boolean): number {", // 11
    "  if (flag) { var late = 1; }", // 12
    "  return late ?? 0;", // 13
    "}", // 14
    "",
  ].join("\n"),
  "packages/core/src/use.ts": [
    'import { count, hits } from "./store";', // 1
    "export class Reporter {", // 2
    "  report(): number {", // 3
    "    return count(3) + hits;", // 4
    "  }", // 5
    "}", // 6
    "export const total = Date.now() + new Array(2).length;", // 7
    "",
  ].join("\n"),
  // Another project of the checkout including the same file as a root: its uses count too.
  "apps/web/tsconfig.json": JSON.stringify({ compilerOptions: options, include: ["src", "../../packages/core/src/store.ts"] }),
  "apps/web/src/page.ts": [
    'import { count } from "../../../packages/core/src/store";', // 1
    "export const shown = count(9);", // 2
    "",
  ].join("\n"),
};

describe("§18.8.18 extractor: the references pass", () => {
  let dir: string;
  let result: Result;
  const refs = (key: string) => result.head.references?.[key];

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "hover-refs-"));
    for (const [file, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
      await writeFile(path.join(dir, file), content);
    }
    result = extract({
      head: {
        dir,
        files: [
          { path: "packages/core/src/store.ts", lines: [1, 3, 4, 5, 6, 12], added: [3, 4] },
          { path: "packages/core/src/use.ts", lines: [4, 7], added: [] },
          // A file of the web project: the hovers build its program, so the references pass may search it.
          { path: "apps/web/src/page.ts", lines: [2], added: [] },
        ],
      },
      fallbackTypescript: repoRoot,
      diagnostics: false,
      references: { budgetMs: 30_000 },
    });
  }, 120_000);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("keys sets like the server does: path, line and column (two names on one line stay apart)", () => {
    const def = result.head.files["packages/core/src/use.ts"]!.tokens.find((token) => token.hover.startsWith("(alias) count("))!.def!;
    expect(def).toMatchObject({ path: "packages/core/src/store.ts", line: 3, col: 17 });
    expect(referenceKeyOf(def)).toBe("packages/core/src/store.ts:3:17");
    expect(serverKeyOf(def)).toBe(referenceKeyOf(def));
    expect(referenceKeyOf({ path: "index.d.ts", line: 4, col: 2, external: "kit@1.0.0" })).toBe("kit@1.0.0|index.d.ts:4:2");
  });

  it("lists a function's uses across files and projects, the declaration left out, changed lines first", () => {
    const set = refs("packages/core/src/store.ts:3:17")!;
    expect(set).toBeDefined();
    const places = set.refs.map((ref) => `${ref.path}:${ref.line}`);
    expect(places.sort()).toEqual([
      "apps/web/src/page.ts:1",
      "apps/web/src/page.ts:2",
      "packages/core/src/store.ts:9",
      "packages/core/src/store.ts:9",
      "packages/core/src/use.ts:1",
      "packages/core/src/use.ts:4",
    ].sort());
    expect(set.total).toBe(6);
    const inUse = set.refs.find((ref) => ref.path === "packages/core/src/use.ts" && ref.line === 4)!;
    expect(inUse).toMatchObject({ col: 12, len: 5, text: "return count(3) + hits;", textCol: 7, in: "Reporter.report" });
    expect(inUse.write).toBeUndefined();
    // An import binding is not a write.
    expect(set.refs.find((ref) => ref.line === 1 && ref.path.endsWith("use.ts"))!.write).toBeUndefined();
    expect(set.refs.filter((ref) => ref.path.endsWith("store.ts")).map((ref) => ref.in)).toEqual(["twice", "twice"]);
    expect(result.head.referencesScope?.sort()).toEqual(["apps/web", "packages/core"]);
    expect(refs("packages/core/src/store.ts:file")?.refs.map(ref => [ref.path, ref.line])).toEqual([
      ["apps/web/src/page.ts", 1], ["packages/core/src/use.ts", 1],
    ]);
  });

  it.each([false, true])("resolves direct imports separately from symbol uses (Substrate bundled=%s)", bundledOnly => {
    const file = "packages/core/src/price.ts";
    const caller = "packages/core/src/cart.ts";
    const { head } = extract({
      head: { dir, files: [{ path: file, lines: [1] }, { path: caller, lines: [1, 2, 3, 4, 5, 6, 7, 8], added: [3] }] },
      fallbackTypescript: repoRoot, bundledOnly, diagnostics: false, references: { budgetMs: 30_000 },
    });
    const def = { path: file, line: 1, module: true } as const;
    const tokens = head.files[caller]!.tokens.filter(token => token.def?.module);
    expect(tokens.map(token => token.line)).toEqual([1, 2, 3, 4, 5]);
    expect(tokens[0]).toMatchObject({ col: 24, len: 7, def });
    expect(tokens[4]!.def?.path).toBe("packages/core/src/other/price.ts");
    expect(referenceKeyOf(def)).toBe(serverKeyOf(def));
    const set = head.references![serverKeyOf(def)]!;
    expect(set.refs.map(ref => ref.line)).toEqual([3, 1, 2, 4]);
    expect(set.refs.every(ref => ref.path === caller)).toBe(true);
    expect(head.references![file + ":1:14"]?.refs.some(ref => ref.line === 7)).toBe(true);
    expect(head.references![caller + ":file"]).toMatchObject({ total: 0, refs: [] });
  }, 60_000);

  it("marks writes: `+=` on a module variable", () => {
    const set = refs("packages/core/src/store.ts:1:12")!;
    expect(set.refs.map((ref) => [ref.path, ref.line, ref.write ?? false])).toEqual(
      expect.arrayContaining([
        ["packages/core/src/store.ts", 5, true],
        ["packages/core/src/use.ts", 4, false],
      ]),
    );
  });

  it("finds a local's uses inside its own function only", () => {
    const set = refs("packages/core/src/store.ts:4:9")!;
    expect(set.refs.map((ref) => ref.line)).toEqual([5, 6, 6]);
    expect(set.partial).toBeUndefined();
  });

  it("finds a block's `var` in the rest of its function", () => {
    const set = refs("packages/core/src/store.ts:12:19")!;
    expect(set.refs.map((ref) => ref.line)).toEqual([13]);
  });

  it("skips TS lib globals, and a dependency-free run leaves nothing unexplained", () => {
    const skipped = result.head.referencesSkipped ?? {};
    expect(Object.entries(skipped).filter(([, reason]) => reason === "lib_global").length).toBeGreaterThan(0);
    expect(Object.values(skipped).filter((reason) => reason !== "lib_global")).toEqual([]);
  });

  it("does nothing without `references` in the request; a budget of 0 skips every definition", () => {
    const none = extract({
      head: { dir, files: [{ path: "packages/core/src/store.ts", lines: [3], added: [3] }] },
      fallbackTypescript: repoRoot,
      diagnostics: false,
    });
    expect(none.head.references).toBeUndefined();
    expect(none.head.referencesSkipped).toBeUndefined();
    const out = extract({
      head: { dir, files: [{ path: "packages/core/src/store.ts", lines: [3], added: [3] }] },
      fallbackTypescript: repoRoot,
      diagnostics: false,
      references: { budgetMs: 0 },
    });
    expect(out.head.references).toBeUndefined();
    expect(out.head.referencesSkipped).toEqual({ "packages/core/src/store.ts:file": "budget", "packages/core/src/store.ts:3:17": "budget", "packages/core/src/store.ts:3:23": "budget" });
  }, 60_000);

  it("skips what an earlier run answered (`skip`), and caps the places stored", () => {
    const out = extract({
      head: { dir, files: [{ path: "packages/core/src/store.ts", lines: [3, 4], added: [3, 4] }] },
      fallbackTypescript: repoRoot,
      diagnostics: false,
      references: { skip: ["packages/core/src/store.ts:4:9"], maxPerSymbol: 2 },
    });
    expect(out.head.references?.["packages/core/src/store.ts:4:9"]).toBeUndefined();
    const set = out.head.references?.["packages/core/src/store.ts:3:17"];
    expect(set?.refs).toHaveLength(2);
    expect(set?.total).toBeGreaterThan(2);
  }, 60_000);
});
