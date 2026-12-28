import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { combinedDigest, inspectVueWorkspace } from "../docker/substrate-vue-hover/prepare.ts";
import { extractVueSnapshots, vueHoverSnapshots } from "../docker/substrate-vue-hover/snapshots.ts";
import {
  parseSubstrateViewHoverInput, parseSubstrateViewHoverResult, supportsNativeVueWorkspace,
} from "../apps/server/src/modules/review-view/hover-workload-contract.ts";
import type { DiffFile, DiffSnapshot } from "../packages/shared/src/index.ts";
import {
  buildHoverIndex,
  hoverSummaryOf,
  mergeExtractorResults,
  planHoverTargets,
  type ExtractorResult,
} from "../apps/server/src/modules/review-view/hover-index.ts";
// @ts-expect-error the extractor is a plain Node .mjs script run in the runner image.
import * as extractor from "../docker/ci-agent-hover-ts.mjs";

/** §18.8.15 hover types on deleted lines: planning, the old-side slice, its status, and the extractor's third pass. */

const { extract } = extractor as { extract: (request: unknown) => ExtractorResult & { timing: Record<string, number> } };
const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function file(fileId: string, newPath: string | null, oldPath: string | null, extra: Partial<DiffFile> = {}): DiffFile {
  return {
    fileId,
    oldPath,
    newPath,
    change: "modified",
    binary: false,
    generated: false,
    additions: 1,
    deletions: 2,
    hunks: [
      {
        hunkId: `${fileId}.h1`,
        oldStart: 10,
        oldLines: 3,
        newStart: 10,
        newLines: 2,
        header: "",
        lines: [
          { kind: "context", oldLine: 10, newLine: 10, text: "a" },
          { kind: "del", oldLine: 11, text: "b" },
          { kind: "del", oldLine: 12, text: "c" },
          { kind: "add", newLine: 11, text: "d" },
        ],
      },
    ],
    truncated: false,
    oldLineCount: 12,
    newLineCount: 11,
    ...extra,
  };
}

function snapshot(files: DiffFile[]): DiffSnapshot {
  return { baseSha: "b".repeat(40), startSha: "b".repeat(40), headSha: "a".repeat(40), files, truncated: false };
}

const caps = { maxTokensPerFile: 5000, maxIndexBytes: 5 * 1024 * 1024 };

describe("planHoverTargets: deleted lines (§18.8.15)", () => {
  it("lists the old-side lines of deleted lines for modified and renamed files, and leaves deleted files out", () => {
    const plan = planHoverTargets(snapshot([
      file("f1", "src/a.ts", "src/a.ts"),
      file("f2", "src/b.ts", "src/old-b.ts", { change: "renamed" }),
      file("f3", null, "src/gone.ts", { change: "deleted" }),
      file("f4", "src/new.ts", null, { change: "added" }),
    ]));
    expect(plan.targets.map((target) => [target.fileId, target.lines, target.addedLines, target.deletedLines])).toEqual([
      ["f1", [10, 11], [11], [11, 12]],
      ["f2", [10, 11], [11], [11, 12]],
      ["f4", [10, 11], [11], []],
    ]);
  });
});

describe("buildHoverIndex: the old side (§18.8.15)", () => {
  const diff = snapshot([file("f1", "src/a.ts", "src/a.ts"), file("f2", "src/b.ts", "src/old-b.ts", { change: "renamed" })]);
  const plan = planHoverTargets(diff);
  const headToken = { line: 11, col: 1, len: 1, hover: "const d: number", def: { path: "src/a.ts", line: 11 } };
  const storedHeadToken = { ...headToken, def: { ...headToken.def, fileId: "f1" } };
  const result = (base: ExtractorResult["base"]): ExtractorResult => ({
    head: {
      files: { "src/a.ts": { tokens: [headToken] }, "src/b.ts": { tokens: [] } },
      diagnostics: [],
      unindexed: [],
      symbols: { "0": { name: "Head", kind: "type", text: "type Head = 1" } },
    },
    base,
  });

  it("stores deleted-line tokens at old lines, defs on base matched by old path, base symbols beside the head's", () => {
    const index = buildHoverIndex({
      diff,
      plan,
      result: result({
        diagnostics: [],
        failed: [],
        files: {
          "src/a.ts": {
            tokens: [
              { line: 12, col: 3, len: 4, hover: "function gone(): Old", def: { path: "src/old-b.ts", line: 4 }, refs: [{ at: 18, len: 3, id: "b0" }] },
              { line: 11, col: 1, len: 5, hover: "function price(): string", def: { path: "index.d.ts", line: 1, external: "@acme/kit@2.1.0" } },
              { line: 11, col: 9, len: 3, hover: "const x: 1", def: { path: "src/elsewhere.ts", line: 7 } },
            ],
          },
          "src/b.ts": { tokens: [] },
        },
        symbols: { b0: { name: "Old", kind: "interface", text: "interface Old {}", def: { path: "src/a.ts", line: 2 } } },
      }),
      ...caps,
    });
    expect(index.status).toBe("ready");
    expect(index.oldSide).toEqual({ status: "ready" });
    const slice = index.files.f1!;
    expect(slice.tokens).toEqual([storedHeadToken]);
    expect(slice.oldTokens!.map((token) => [token.line, token.def])).toEqual([
      [12, { path: "src/old-b.ts", line: 4, fileId: "f2", side: "base" }],
      // A dependency's def has no side: it is the same on both commits.
      [11, { path: "index.d.ts", line: 1, external: "@acme/kit@2.1.0" }],
      // Outside the diff: still on base, so the page links GitLab at baseSha.
      [11, { path: "src/elsewhere.ts", line: 7, side: "base" }],
    ]);
    expect(slice.symbols?.b0).toEqual({ name: "Old", kind: "interface", text: "interface Old {}", def: { path: "src/a.ts", line: 2, fileId: "f1", side: "base" } });
    expect(slice.symbols?.["0"]).toBeUndefined();
    const summary = hoverSummaryOf(index, diff);
    expect(summary.oldSide).toEqual({ status: "ready" });
  });

  it("keeps `status` for the new side: budget-skipped deleted lines make only the old side partial", () => {
    const index = buildHoverIndex({
      diff,
      plan,
      result: result({ diagnostics: [], failed: [], files: { "src/a.ts": { tokens: [] } }, skipped: { deleted: 4, files: ["src/a.ts"] } }),
      ...caps,
    });
    expect(index.status).toBe("ready");
    expect(index.unavailableReason).toBeUndefined();
    expect(index.oldSide).toEqual({
      status: "partial",
      reason: "达到时间上限：只补全了部分删除行（1 个文件）；1 个文件的删除行没有类型信息（没有删除行的类型信息）",
    });
  });

  it("is unavailable on the old side alone when no file has deleted-line types (an older extractor, a base without tsconfig)", () => {
    const old = buildHoverIndex({ diff, plan, result: result({ diagnostics: [], failed: [] }), ...caps });
    expect([old.status, old.oldSide]).toEqual(["ready", { status: "unavailable", reason: "没有删除行的类型信息" }]);
    const noConfig = buildHoverIndex({
      diff,
      plan,
      result: result({ diagnostics: [], failed: [], files: {}, unindexed: [{ path: "src/a.ts", reason: "没有 tsconfig.json" }] }),
      ...caps,
    });
    expect(noConfig.oldSide).toEqual({ status: "unavailable", reason: "没有 tsconfig.json" });
  });

  it("has no oldSide without deleted lines, nor beside an unavailable new side", () => {
    const added = snapshot([file("f4", "src/new.ts", null, { change: "added" })]);
    const index = buildHoverIndex({ diff: added, plan: planHoverTargets(added), result: { head: { files: { "src/new.ts": { tokens: [] } }, diagnostics: [], unindexed: [] } }, ...caps });
    expect(index.oldSide).toBeUndefined();
    expect(hoverSummaryOf(index, added)).not.toHaveProperty("oldSide");
    const failed = buildHoverIndex({
      diff,
      plan,
      result: { head: { files: {}, diagnostics: [], unindexed: [{ path: "src/a.ts", reason: "x" }, { path: "src/b.ts", reason: "x" }] }, base: { diagnostics: [], failed: [], files: { "src/a.ts": { tokens: [headToken] } } } },
      ...caps,
    });
    expect([failed.status, failed.oldSide]).toEqual(["unavailable", undefined]);
  });

  it("lists a file that has only deleted-line tokens among the indexed files", () => {
    const index = buildHoverIndex({
      diff,
      plan,
      result: result({ diagnostics: [], failed: [], files: { "src/b.ts": { tokens: [{ line: 11, col: 1, len: 1, hover: "x" }] }, "src/a.ts": { tokens: [] } } }),
      ...caps,
    });
    expect(hoverSummaryOf(index, diff).indexedFileIds).toEqual(["f1", "f2"]);
  });

  it("drops the deleted lines first when the index is over its byte cap, with their base symbols", () => {
    const big = "x".repeat(4000);
    const index = buildHoverIndex({
      diff,
      plan,
      result: result({
        diagnostics: [],
        failed: [],
        files: { "src/a.ts": { tokens: [{ line: 11, col: 1, len: 1, hover: big, refs: [{ at: 0, len: 1, id: "b0" }] }] }, "src/b.ts": { tokens: [] } },
        symbols: { b0: { name: "Old", kind: "type", text: big } },
      }),
      maxTokensPerFile: 5000,
      maxIndexBytes: 3000,
    });
    expect(index.status).toBe("ready");
    expect(index.files.f1!.tokens).toEqual([storedHeadToken]);
    expect(index.files.f1!.oldTokens).toBeUndefined();
    expect(index.files.f1!.symbols).toBeUndefined();
    expect(index.oldSide).toEqual({ status: "unavailable", reason: "索引超过 0 MB 上限，1 个文件省略了删除行的类型信息" });
  });

  it("drops the deleted lines before the §18.8.14 dependency snippets the new side's peek needs", () => {
    const external = { line: 11, col: 1, len: 1, hover: "function price(): string", def: { path: "index.d.ts", line: 1, external: "@acme/kit@2.1.0", snippet: "kit#price" } };
    const snippet = { start: 1, lines: ["/** " + "y".repeat(1200) + " */", "export declare function price(): string;"] };
    const build = (withOld: boolean) =>
      buildHoverIndex({
        diff,
        plan,
        result: {
          head: { files: { "src/a.ts": { tokens: [external] }, "src/b.ts": { tokens: [] } }, diagnostics: [], unindexed: [], snippets: { "kit#price": snippet } },
          base: {
            diagnostics: [],
            failed: [],
            files: { "src/a.ts": { tokens: withOld ? [{ line: 11, col: 1, len: 1, hover: "z".repeat(1800) }] : [] }, "src/b.ts": { tokens: [] } },
          },
        },
        maxTokensPerFile: 5000,
        maxIndexBytes: 3000,
      });
    // Without the deleted lines the snippet fits; adding them must not cost it.
    expect(build(false).snippets).toHaveProperty("kit#price");
    const index = build(true);
    expect(index.snippets).toEqual({ "kit#price": snippet });
    expect(index.files.f1!.tokens[0]!.def?.snippet).toBe("kit#price");
    expect(index.files.f1!.oldTokens).toBeUndefined();
    expect(index.oldSide?.status).toBe("unavailable");
  });

  it("merges the TS and Go answers' base files, symbols, skipped counts and reasons", () => {
    const merged = mergeExtractorResults([
      { head: { files: {}, diagnostics: [], unindexed: [] }, base: { diagnostics: [], failed: [], files: { "a.ts": { tokens: [] } }, symbols: { b0: { name: "A", kind: "type", text: "type A = 1" } }, skipped: { deleted: 2, files: ["a.ts"] } } },
      { head: { files: {}, diagnostics: [], unindexed: [] }, base: { diagnostics: [], failed: [], files: { "b.go": { tokens: [] } }, unindexed: [{ path: "c.go", reason: "Go 工具链 go1.99 下载失败" }] } },
    ]);
    expect(Object.keys(merged.base!.files!)).toEqual(["a.ts", "b.go"]);
    expect(merged.base!.symbols).toHaveProperty("b0");
    expect(merged.base!.skipped).toEqual({ deleted: 2, files: ["a.ts"] });
    expect(merged.base!.unindexed).toEqual([{ path: "c.go", reason: "Go 工具链 go1.99 下载失败" }]);
  });
});

describe("ci-agent-hover-ts: the deleted-lines pass (§18.8.15)", () => {
  let dir: string;
  const tsconfig = JSON.stringify({
    compilerOptions: { strict: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", noEmit: true, skipLibCheck: true },
    include: ["src"],
  });

  async function writeTree(root: string, files: Record<string, string>): Promise<void> {
    for (const [name, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(root, name)), { recursive: true });
      await writeFile(path.join(root, name), content);
    }
  }

  it.each(["Docker", "Substrate cold", "Substrate restored"])("preserves both sides of renamed Vue files (%s)", async mode => {
    const workspace = await realpath(await mkdtemp(path.join(os.tmpdir(), "native-vue-deleted-")));
    const oldPath = "src/Before.vue";
    const newPath = "src/After.vue";
    try {
      const diff = snapshot([file("f1", newPath, oldPath, { change: "renamed" })]);
      const plan = planHoverTargets(diff);
      const vue = { "node_modules/vue/package.json": '{"name":"vue","version":"3.5.0"}' };
      for (const side of ["head", "base"]) {
        const old = side === "base";
        await writeTree(path.join(workspace, side), {
          "tsconfig.json": tsconfig,
          "package.json": "{}",
          "pnpm-lock.yaml": "lockfileVersion: '9.0'",
          "src/format.ts": (old ? "" : "\n") + "export function format(s: string) { return s.trim(); }",
          [old ? oldPath : newPath]: [
            '<script setup lang="ts">', 'import { format } from "./format";',
            ...Array(7).fill(""), 'const value = "abc";',
            ...(old ? ["const previous = format(value);", "const label = previous;"] : ["const label = value.toUpperCase();"]),
            "</script>", "<template>{{ label }}</template>",
          ].join("\n"),
        });
      }
      const dependencies = ["head", "base"].map(side => ({
        root: path.join(workspace, side), files: [side === "head" ? newPath : oldPath],
        registry: "https://packages.example.test/", cache: path.join(workspace, "store"), deadline: performance.now() + 60_000,
        cacheMode: mode === "Substrate restored" ? "offline" as const : undefined,
      }));
      const restored = mode === "Substrate restored" ? await Promise.all(dependencies.map(inspectVueWorkspace)) : undefined;
      const input = parseSubstrateViewHoverInput({
        runId: "vue-rename", repositoryUrl: "https://git.example.test/project/repo.git",
        headSha: diff.headSha, baseSha: diff.baseSha, targets: plan.targets,
        ...(restored && { preparedCache: { language: "vue", startSha: diff.baseSha,
          dependencyDigest: combinedDigest(restored.map(item => item.dependencyDigest!)) } }),
        maxTokensPerFile: 50_000, fullFileMaxLines: 5000, budgetMs: 60_000,
      }, "https://git.example.test", supportsNativeVueWorkspace)!;
      const snapshots = vueHoverSnapshots(input, workspace);
      const limits = { fallbackTypescript: repoRoot, budgetMs: input.budgetMs,
        maxTokensPerFile: input.maxTokensPerFile, fullMaxLines: input.fullFileMaxLines };
      if (mode === "Substrate cold") {
        await writeTree(snapshots.head.dir, vue);
        const request = { ...snapshots, ...limits };
        const partial = buildHoverIndex({ diff, plan, result: extract(request), ...caps });
        expect(partial.files.f1!.tokens.some(token => token.line === 11)).toBe(true);
        expect(partial.files.f1!.oldTokens).toBeUndefined();
        expect(partial.oldSide).toMatchObject({ status: "unavailable", reason: "旧版本未安装可用的 Vue 依赖" });
        expect(() => extract({ ...request, optionalVueBase: false })).toThrow("原生 Vue 类型信息需要已准备的 Vue 工作区");
      }
      let result: ExtractorResult;
      if (mode === "Docker") {
        for (const { root } of dependencies) {
          await mkdir(path.join(root, "node_modules"));
          for (const name of ["vue", "vue-tsc"]) {
            await symlink(await realpath(path.join(repoRoot, "node_modules", name)), path.join(root, "node_modules", name));
          }
        }
        result = extract({ head: snapshots.head, base: snapshots.base, ...limits });
      } else {
        const outcome = await extractVueSnapshots(snapshots, {
          dependencies, restoredDigest: input.preparedCache?.dependencyDigest, signal: new AbortController().signal,
          extract: async request => extract({ ...request, ...limits }),
        }, async (directory, args) => {
          expect(args).toContain(restored ? "--offline" : "--prefer-offline");
          if (directory === snapshots.base!.dir) {
            await expect(realpath(snapshots.head.dir)).rejects.toMatchObject({ code: "ENOENT" });
          }
          await writeTree(directory, vue);
        });
        if (outcome.status !== "ready") throw new Error(outcome.vueFailure);
        result = outcome.result;
        expect(parseSubstrateViewHoverResult({ status: "ready", result, headSha: diff.headSha, baseSha: diff.baseSha }, input))
          .toMatchObject({ status: "ready" });
      }
      const index = buildHoverIndex({ diff, plan, result, ...caps });
      expect(index.oldSide).toEqual({ status: "ready" });
      const slice = index.files.f1!;
      expect(slice.tokens.some(token => token.line === 11)).toBe(true);
      expect([...new Set(slice.oldTokens!.map(token => token.line))]).toEqual([11, 12]);
      expect(slice.oldTokens!.find(token => token.line === 11 && token.def?.path === "src/format.ts")?.def)
        .toMatchObject({ side: "base", line: 1 });
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  }, 120_000);

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "hover-deleted-"));
    await writeTree(path.join(dir, "base"), {
      "tsconfig.json": tsconfig,
      "src/types.ts": "/** A legacy shape. */\nexport interface Legacy {\n  id: number;\n}\n",
      "src/old-name.ts": [
        "import type { Legacy } from \"./types\";",
        "export function load(id: number): Legacy {",
        "  return { id };",
        "}",
        "export const first = load(1);",
        "",
      ].join("\n"),
    });
    await writeTree(path.join(dir, "head"), {
      "tsconfig.json": tsconfig,
      "src/types.ts": "export interface Legacy {\n  id: number;\n}\n",
      "src/new-name.ts": "export const first = 1;\n",
    });
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const request = (budgetMs?: number) => ({
    head: { dir: path.join(dir, "head"), files: [{ path: "src/new-name.ts", lines: [1], added: [1] }] },
    base: { dir: path.join(dir, "base"), files: [{ path: "src/old-name.ts", as: "src/new-name.ts", lines: [2, 5] }, { path: "src/types.ts", as: "src/types.ts" }] },
    fallbackTypescript: repoRoot,
    ...(budgetMs !== undefined ? { budgetMs } : {}),
  });

  it("answers deleted lines on base under the head path, defs on base paths, symbols numbered b…", () => {
    const result = extract(request());
    const tokens = result.base!.files!["src/new-name.ts"]!.tokens;
    expect(new Set(tokens.map((token) => token.line))).toEqual(new Set([2, 5]));
    const call = tokens.find((token) => token.line === 5 && token.hover.startsWith("function load("));
    // §18.8.14 declaration ranges come with base defs too, on base lines.
    expect(call?.def).toEqual({ path: "src/old-name.ts", line: 2, col: 17, startLine: 2, endLine: 4 });
    const legacy = tokens.find((token) => token.line === 2 && token.hover.includes("Legacy"));
    expect(legacy?.refs?.every((ref) => ref.id === undefined || ref.id.startsWith("b"))).toBe(true);
    expect(Object.keys(result.base!.symbols ?? {}).every((id) => id.startsWith("b"))).toBe(true);
    expect(result.base!.symbols?.[legacy!.refs!.find((ref) => ref.id)!.id!]).toMatchObject({ name: "Legacy", def: { path: "src/types.ts", line: 2 } });
    // A base file without lines gives diagnostics only.
    expect(result.base!.files!["src/types.ts"]).toBeUndefined();
    expect(result.base!.skipped).toBeUndefined();
    expect(result.timing.hoverDeletedMs).toBeGreaterThanOrEqual(0);
  });

  it("asks the deleted lines last: a spent budget skips them after the new side's lines", () => {
    const result = extract(request(1));
    expect(result.head.skipped?.added).toBeGreaterThan(0);
    // §18.8.5 `lines`: the base lines still to ask, under the head path, for a follow-up pass.
    expect(result.base!.skipped).toEqual({ deleted: expect.any(Number), files: ["src/new-name.ts"], lines: { "src/new-name.ts": expect.any(Array) } });
    expect(result.base!.skipped!.lines!["src/new-name.ts"]!.length).toBeGreaterThan(0);
    expect(result.base!.skipped!.deleted).toBeGreaterThan(0);
    expect(result.base!.files!["src/new-name.ts"]!.tokens).toEqual([]);
  });
});
