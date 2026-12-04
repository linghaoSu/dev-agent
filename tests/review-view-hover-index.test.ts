import type { DiffFile, DiffSnapshot, ReviewViewHoverSummary } from "../packages/shared/src/index.ts";
import { describe, expect, it } from "vitest";

import {
  buildHoverIndex,
  diagnosticKey,
  hoverSummaryOf,
  isImplicitAnyDiagnostic,
  followUpTargets,
  mergeExtractorResults,
  mergeFollowUpResult,
  newDiagnostics,
  normalizeDiagnosticMessage,
  planHoverTargets,
  presentHoverSummary,
  unresolvedPackages,
  type ExtractedDiagnostic,
  type ExtractorResult,
} from "../apps/server/src/modules/review-view/hover-index.ts";

function file(fileId: string, newPath: string | null, extra: Partial<DiffFile> = {}): DiffFile {
  return {
    fileId,
    oldPath: newPath,
    newPath,
    change: "modified",
    binary: false,
    generated: false,
    additions: 1,
    deletions: 0,
    hunks: [
      {
        hunkId: `${fileId}.h1`,
        oldStart: 1,
        oldLines: 2,
        newStart: 1,
        newLines: 3,
        header: "",
        lines: [
          { kind: "context", oldLine: 1, newLine: 1, text: "a" },
          { kind: "add", newLine: 2, text: "b" },
          { kind: "del", oldLine: 2, text: "c" },
          { kind: "context", oldLine: 3, newLine: 3, text: "d" },
        ],
      },
    ],
    truncated: false,
    oldLineCount: 3,
    newLineCount: 3,
    ...extra,
  };
}

function snapshot(files: DiffFile[]): DiffSnapshot {
  return { baseSha: "b".repeat(40), startSha: "b".repeat(40), headSha: "a".repeat(40), files, truncated: false };
}

const diag = (path: string, line: number, code: string, message: string): ExtractedDiagnostic => ({
  path,
  line,
  col: 1,
  severity: "error",
  code,
  message,
});

describe("planHoverTargets (§18.8.1)", () => {
  it("takes TS files' shown new-side lines, leaving generated, binary, deleted and .d.ts files out", () => {
    const plan = planHoverTargets(snapshot([
      file("f1", "src/a.ts"),
      file("f2", "src/gen.ts", { generated: true }),
      file("f3", "src/b.tsx", { oldPath: "src/old-b.tsx", change: "renamed" }),
      file("f4", null, { oldPath: "src/gone.ts", change: "deleted" }),
      file("f5", "types/x.d.ts"),
      file("f6", "logo.ts", { binary: true }),
      file("f7", "README.md"),
      file("f8", "apis/sdks/ts/v1/user.pb.ts"),
      file("f9", "web/gen/user_grpc_web_pb.d.ts"),
      file("f10", "web/gen/user_pb.js"),
    ]));
    expect(plan.targets).toEqual([
      { fileId: "f1", path: "src/a.ts", oldPath: "src/a.ts", lines: [1, 2, 3], addedLines: [2], deletedLines: [2] },
      { fileId: "f3", path: "src/b.tsx", oldPath: "src/old-b.tsx", lines: [1, 2, 3], addedLines: [2], deletedLines: [2] },
    ]);
    expect(plan.skipped).toEqual([]);
    expect(plan.unavailableReason).toBeUndefined();
  });

  it("indexes Vue and Go files beside TS (§18.8.11), and is unavailable when only other languages are left", () => {
    const mixed = planHoverTargets(snapshot([file("f1", "src/a.ts"), file("f2", "src/App.vue"), file("f3", "main.go")]));
    expect(mixed.targets.map((target) => [target.path, target.addedLines])).toEqual([
      ["src/a.ts", [2]],
      ["src/App.vue", [2]],
      ["main.go", [2]],
    ]);
    expect(mixed.skipped).toEqual([]);
    const goOnly = planHoverTargets(snapshot([file("f1", "main.go")]));
    expect(goOnly.targets.map((target) => target.path)).toEqual(["main.go"]);
    expect(goOnly.unavailableReason).toBeUndefined();
    const python = planHoverTargets(snapshot([file("f1", "tool.py")]));
    expect(python).toEqual({ targets: [], skipped: [], unavailableReason: "不支持的语言（.py）" });
  });

  it("writes no index at all for an MR without code", () => {
    const plan = planHoverTargets(snapshot([file("f1", "docs/a.md"), file("f2", "package.json")]));
    expect(plan).toEqual({ targets: [], skipped: [] });
  });
});

describe("new diagnostics keying (§18.8.1)", () => {
  it("ignores line positions inside messages", () => {
    expect(normalizeDiagnosticMessage("Duplicate at src/a.ts:12:3 (line 12) '(4,5)'"))
      .toBe("Duplicate at <pos> (line <n>) '(<pos>)'");
    expect(diagnosticKey(diag("a.ts", 1, "TS1", "x  y"))).toBe(diagnosticKey(diag("a.ts", 99, "TS1", "x y")));
  });

  it("collapses a Vue component instance type, so a script change does not renew a template error (§18.8.8 risk 7)", () => {
    // Real vue-tsc 2.1.10 messages from the ordered sample before and after adding `const extraLocal = 1;` to <script setup>.
    const before = "Property 'notDefinedThing' does not exist on type 'CreateComponentPublicInstance<Readonly<ExtractPropTypes<{}>>, { RouterNav: __VLS_WithTemplateSlots<DefineComponent<...>>; t: ...; }, {}, ...>'.";
    const after = "Property 'notDefinedThing' does not exist on type 'CreateComponentPublicInstance<Readonly<ExtractPropTypes<{}>>, { RouterNav: __VLS_WithTemplateSlots<DefineComponent<...>>; t: ...; extraLocal: number; }, {}, ...>'.";
    expect(normalizeDiagnosticMessage(before)).toBe("Property 'notDefinedThing' does not exist on type '<component instance>'.");
    expect(newDiagnostics([diag("App.vue", 88, "TS2339", before)], [diag("App.vue", 98, "TS2339", after)])).toEqual([]);
    // Another property, or an ordinary type, still tells errors apart.
    expect(newDiagnostics([diag("App.vue", 88, "TS2339", before)], [diag("App.vue", 98, "TS2339", after.replace("notDefinedThing", "other"))])).toHaveLength(1);
    expect(normalizeDiagnosticMessage("Type 'string' is not assignable to type 'number'.")).toBe("Type 'string' is not assignable to type 'number'.");
  });

  it("compares as multisets of file + code + message, never by line", () => {
    const base = [diag("a.ts", 5, "TS2322", "m"), diag("a.ts", 9, "TS2322", "m"), diag("b.ts", 1, "TS7006", "n")];
    const head = [
      diag("a.ts", 7, "TS2322", "m"), // shifted, not new
      diag("a.ts", 11, "TS2322", "m"), // shifted, not new
      diag("a.ts", 20, "TS2322", "m"), // a third copy: new
      diag("a.ts", 3, "TS2345", "m"), // different code: new
    ];
    expect(newDiagnostics(base, head).map((d) => [d.line, d.code])).toEqual([
      [20, "TS2322"],
      [3, "TS2345"],
    ]);
  });
});

function extracted(overrides: Partial<ExtractorResult> = {}): ExtractorResult {
  return {
    typescript: { version: "5.9.3", from: "repo" },
    head: {
      files: {
        "src/a.ts": {
          tokens: [
            { line: 2, col: 1, len: 3, hover: "const foo: number", def: { path: "src/b.ts", line: 3 } },
            { line: 2, col: 7, len: 3, hover: "function ref<T>(v: T): Ref<T>", def: { path: "dist/index.d.ts", line: 1, external: "vue@3.3.13" } },
          ],
        },
      },
      diagnostics: [diag("src/a.ts", 2, "TS2345", "new one"), diag("src/a.ts", 40, "TS2322", "below the hunk"), diag("src/a.ts", 1, "TS2322", "old")],
      unindexed: [],
    },
    base: { diagnostics: [diag("src/a.ts", 1, "TS2322", "old")], failed: [] },
    ...overrides,
  };
}

describe("buildHoverIndex (§18.8.3)", () => {
  const diff = snapshot([file("f1", "src/a.ts"), file("f2", "src/b.ts")]);
  const plan = planHoverTargets(diff);

  it("files tokens by fileId, links definitions in the diff, keeps only new diagnostics on shown lines", () => {
    const index = buildHoverIndex({ diff, plan, result: extracted(), maxTokensPerFile: 5000, maxIndexBytes: 5 * 1024 * 1024 });
    expect(index.status).toBe("ready");
    expect(index.source).toEqual({ ts: { tool: "typescript", version: "5.9.3" } });
    expect(index.files.f1!.tokens[0]!.def).toEqual({ path: "src/b.ts", line: 3, fileId: "f2" });
    expect(index.files.f1!.tokens[1]!.def).toEqual({ path: "dist/index.d.ts", line: 1, external: "vue@3.3.13" });
    expect(index.files.f1!.diagnostics).toEqual([
      { line: 2, col: 1, severity: "error", code: "TS2345", message: "new one", source: "tsc" },
    ]);
    expect(index.newDiagnosticsOutsideDiff).toBe(1);
    expect(index.outsideDiffDiagnostics).toEqual([expect.objectContaining({ path: "src/a.ts", fileId: "f1", line: 40 })]);
    const summary = hoverSummaryOf(index, diff);
    expect(summary).toMatchObject({ status: "ready", newDiagnostics: 2, newDiagnosticsOutsideDiff: 1, indexedFileIds: ["f1"] });
    expect(summary.diagnostics).toEqual([expect.objectContaining({ fileId: "f1", path: "src/a.ts", line: 2, code: "TS2345" })]);
  });

  it("drops head diagnostics of a file whose base side failed instead of calling them new", () => {
    const result = extracted({ base: { diagnostics: [], failed: [{ path: "src/a.ts", reason: "boom" }] } });
    const index = buildHoverIndex({ diff, plan, result, maxTokensPerFile: 5000, maxIndexBytes: 5 * 1024 * 1024 });
    expect(index.files.f1!.diagnostics).toEqual([]);
    expect(index.newDiagnosticsOutsideDiff).toBe(0);
  });

  // fe-agent !640: dependencies are installed with scripts off, so @prisma/client is never generated; its import fails on
  // both sides, and a callback over a query result in the MR's new code is reported as implicitly any. CI passes.
  const prismaImport = diag("src/a.ts", 1, "TS2305", "Module '\"@prisma/client\"' has no exported member 'PrismaClient'.");
  const cascade = diag("src/a.ts", 40, "TS7006", "Parameter 'row' implicitly has an 'any' type.");

  it("does not count implicit-any errors as new while a package's types did not resolve, and says so (generated clients)", () => {
    const result = extracted({
      head: { ...extracted().head, diagnostics: [prismaImport, cascade, diag("src/a.ts", 2, "TS2345", "new one")] },
      base: { diagnostics: [prismaImport], failed: [] },
    });
    const index = buildHoverIndex({ diff, plan, result, maxTokensPerFile: 5000, maxIndexBytes: 5 * 1024 * 1024 });
    expect(index.newDiagnosticsOutsideDiff).toBe(0);
    expect(index.outsideDiffDiagnostics).toEqual([]);
    // A new error of any other kind is still reported in the same environment.
    expect(index.files.f1!.diagnostics).toEqual([expect.objectContaining({ code: "TS2345", message: "new one" })]);
    expect(index.status).toBe("partial");
    expect(index.unavailableReason).toContain("依赖 @prisma/client 的类型没有解析到");
    expect(index.unavailableReason).toContain("1 个隐式 any 问题");
  });

  it("still reports a new implicit-any error when every package resolved, or only a relative import failed", () => {
    for (const unresolved of [[], [diag("src/a.ts", 1, "TS2307", "Cannot find module './gone.ts' or its corresponding type declarations.")]]) {
      const result = extracted({
        head: { ...extracted().head, diagnostics: [...unresolved, cascade] },
        base: { diagnostics: unresolved, failed: [] },
      });
      const index = buildHoverIndex({ diff, plan, result, maxTokensPerFile: 5000, maxIndexBytes: 5 * 1024 * 1024 });
      expect(index.newDiagnosticsOutsideDiff).toBe(1);
      expect(index.outsideDiffDiagnostics).toEqual([expect.objectContaining({ code: "TS7006", line: 40 })]);
      expect(index.status).toBe("ready");
    }
  });

  it("marks unloaded external TS2307 imports as incomplete only in bundled AX snapshots", () => {
    const external = { ...diag("src/a.ts", 2, "TS2307", "Cannot find module 'date-fns' or its corresponding type declarations."), repositoryImport: false };
    const local = diag("src/a.ts", 2, "TS2307", "Cannot find module './missing.ts' or its corresponding type declarations.");
    const other = diag("src/a.ts", 2, "TS2345", "Wrong argument type");
    for (const bundledWithoutProjectDependencies of [true, undefined] as const) {
      const result = extracted({ head: { ...extracted().head, bundledWithoutProjectDependencies, diagnostics: [external, local, other] } });
      const index = buildHoverIndex({ diff, plan, result, maxTokensPerFile: 5000, maxIndexBytes: 5 * 1024 * 1024 });
      expect(index.files.f1!.diagnostics.map(item => item.message)).toEqual(bundledWithoutProjectDependencies
        ? [local.message, other.message] : [external.message, local.message, other.message]);
      if (bundledWithoutProjectDependencies) expect(index.unavailableReason).toContain("AX 尚未安装项目依赖");
    }
  });
  it("keeps an AX implicit-any error in a different file from the unresolved dependency", () => {
    const diff = snapshot([file("format", "src/format.ts"), file("other", "src/other.ts")]);
    const plan = planHoverTargets(diff);
    const missing = { ...diag("src/format.ts", 1, "TS2307", "Cannot find module 'date-fns'."), repositoryImport: false };
    const cascade = diag("src/format.ts", 2, "TS7006", "Parameter 'item' implicitly has an 'any' type.");
    const other = diag("src/other.ts", 2, "TS7006", "Parameter 'value' implicitly has an 'any' type.");
    const result = extracted({
      head: { ...extracted().head, files: { "src/format.ts": { tokens: [] }, "src/other.ts": { tokens: [] } },
        bundledWithoutProjectDependencies: true, diagnostics: [missing, cascade, other] },
      base: { diagnostics: [missing], failed: [] },
    });
    const index = buildHoverIndex({ diff, plan, result, maxTokensPerFile: 5000, maxIndexBytes: 5 * 1024 * 1024 });
    expect(index.files.format!.diagnostics).toEqual([]);
    expect(index.files.other!.diagnostics).toEqual([expect.objectContaining({ code: "TS7006", message: other.message })]);
    expect(index.unavailableReason).toContain("1 个隐式 any 问题");
  });

  it("keeps an undeclared name when marking unavailable Node types as incomplete", () => {
    const ambient = { ...diag("src/a.ts", 2, "TS2591", "Cannot find name 'process'."), missingTypePackage: "@types/node" as const };
    const typo = diag("src/a.ts", 2, "TS2304", "Cannot find name 'prosecc'.");
    const result = extracted({ head: { ...extracted().head, bundledWithoutProjectDependencies: true, diagnostics: [ambient, typo] } });
    const index = buildHoverIndex({ diff, plan, result, maxTokensPerFile: 5000, maxIndexBytes: 5 * 1024 * 1024 });
    expect(index.files.f1!.diagnostics.map(item => item.message)).toEqual([typo.message]);
    expect(index.unavailableReason).toContain("AX 未解析已声明的 @types/node");
  });
  it("reads the package out of each unresolved-import message", () => {
    expect(unresolvedPackages([
      diag("a.ts", 1, "TS2307", "Cannot find module '@prisma/client' or its corresponding type declarations."),
      diag("a.ts", 1, "TS2305", "Module '\"lodash-es\"' has no exported member 'x'."),
      diag("a.ts", 1, "TS2614", "Module '\"vue\"' has no exported member 'Foo'. Did you mean to use 'import Foo from \"vue\"' instead?"),
      diag("a.ts", 1, "TS2724", "'\"@scope/pkg\"' has no exported member named 'Bar'. Did you mean 'Baz'?"),
      diag("a.ts", 1, "TS2305", "Module '\"./local.ts\"' has no exported member 'x'."),
      diag("a.ts", 1, "TS2345", "Cannot find module 'not-an-import-code'"),
    ])).toEqual(["@prisma/client", "lodash-es", "vue", "@scope/pkg"]);
    expect(isImplicitAnyDiagnostic({ code: "TS7006" })).toBe(true);
    expect(isImplicitAnyDiagnostic({ code: "TS2345" })).toBe(false);
  });

  it("caps tokens per file and marks the index partial", () => {
    const index = buildHoverIndex({ diff, plan, result: extracted(), maxTokensPerFile: 1, maxIndexBytes: 5 * 1024 * 1024 });
    expect(index.files.f1!.tokens).toHaveLength(1);
    expect(index.files.f1!.truncated).toBe(true);
    expect(index).toMatchObject({ status: "partial", unavailableReason: "单文件超过 1 个标识符，已截断" });
  });

  it("drops the largest files' tokens until the index fits, keeping diagnostics", () => {
    const index = buildHoverIndex({ diff, plan, result: extracted(), maxTokensPerFile: 5000, maxIndexBytes: 600 });
    expect(index.status).toBe("partial");
    expect(index.unavailableReason).toContain("索引超过");
    expect(index.files.f1!.tokens).toEqual([]);
    expect(index.files.f1!.diagnostics).toHaveLength(1);
    expect(hoverSummaryOf(index, diff).unindexedFiles).toEqual([{ fileId: "f1", path: "src/a.ts", reason: "索引超过上限" }]);
  });

  it("§18.8.5 keeps the first tokens of a file over the byte cap, rather than dropping the whole file", () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ line: 2, col: i + 1, len: 1, hover: `const v${i}: number` }));
    const result = extracted({ head: { ...extracted().head, files: { "src/a.ts": { tokens: many } } } });
    const full = buildHoverIndex({ diff, plan, result, maxTokensPerFile: 50_000, maxIndexBytes: 5e6 });
    const fullBytes = Buffer.byteLength(JSON.stringify(full));
    const index = buildHoverIndex({ diff, plan, result, maxTokensPerFile: 50_000, maxIndexBytes: Math.round(fullBytes * 0.6) });
    // The cap applies to the index before `oldSide` and the partial reason are attached (as for whole-file drops).
    const { status: _s, unavailableReason: _r, oldSide: _o, ...stored } = index;
    expect(Buffer.byteLength(JSON.stringify({ ...stored, status: "ready" }))).toBeLessThanOrEqual(Math.round(fullBytes * 0.6));
    const kept = index.files.f1!.tokens;
    expect(kept.length).toBeGreaterThan(50);
    expect(kept.length).toBeLessThan(200);
    expect(kept).toEqual(many.slice(0, kept.length));
    expect(index.files.f1!.truncated).toBe(true);
    expect(index.unavailableReason).toContain("1 个文件只保留了前面部分的类型信息");
    expect(hoverSummaryOf(index, diff).unindexedFiles).toEqual([]);
  });

  it("§18.8.5 a file with a large symbol table, only slightly over the byte cap, keeps most of its tokens", () => {
    const many = Array.from({ length: 100 }, (_, i) => ({ line: 2, col: i + 1, len: 1, hover: `const v${i}: number`, refs: [{ id: "0", at: 0, len: 1 }] }));
    const symbols = { "0": { name: "Big", kind: "type", text: `type Big = { ${"x: number; ".repeat(1500)}}` } };
    const result = extracted({ head: { ...extracted().head, files: { "src/a.ts": { tokens: many as never } }, symbols: symbols as never } });
    const full = buildHoverIndex({ diff, plan, result, maxTokensPerFile: 50_000, maxIndexBytes: 5e6 });
    const { oldSide: _o, ...stored } = full;
    const cap = Buffer.byteLength(JSON.stringify(stored)) - 1000;
    const index = buildHoverIndex({ diff, plan, result, maxTokensPerFile: 50_000, maxIndexBytes: cap });
    expect(Object.keys(index.files.f1!.symbols ?? {})).toEqual(["0"]);
    expect(index.files.f1!.tokens.length).toBeGreaterThan(80);
    expect(index.files.f1!.truncated).toBe(true);
    expect(hoverSummaryOf(index, diff).unindexedFiles).toEqual([]);
  });

  it("is partial when a Go file got no answer, unavailable when no file did", () => {
    const withGo = snapshot([file("f1", "src/a.ts"), file("f3", "main.go")]);
    const partial = buildHoverIndex({
      diff: withGo,
      plan: planHoverTargets(withGo),
      result: extracted({ head: { ...extracted().head, unindexed: [{ path: "main.go", reason: "Go 依赖准备失败：boom" }] } }),
      maxTokensPerFile: 5000,
      maxIndexBytes: 5e6,
    });
    expect(partial).toMatchObject({ status: "partial", unavailableReason: "1 个文件没有类型信息" });
    expect(partial.unindexedFiles).toEqual([{ fileId: "f3", path: "main.go", reason: "Go 依赖准备失败：boom" }]);

    const none = buildHoverIndex({
      diff,
      plan,
      result: extracted({ head: { files: {}, diagnostics: [], unindexed: [{ path: "src/a.ts", reason: "没有 tsconfig.json" }] } }),
      maxTokensPerFile: 5000,
      maxIndexBytes: 5e6,
    });
    expect(none).toMatchObject({ status: "unavailable", unavailableReason: "没有 tsconfig.json" });
  });

  it("labels Vue sources and diagnostics vue-tsc, and says what the hover budget left out (§18.8.8 risk 6)", () => {
    const vueDiff = snapshot([file("f1", "src/a.ts"), file("f2", "src/App.vue")]);
    const result = extracted({
      vue: { version: "2.1.10" },
      head: {
        files: {
          "src/a.ts": { tokens: [{ line: 2, col: 1, len: 3, hover: "const foo: number" }] },
          "src/App.vue": { tokens: [{ line: 2, col: 4, len: 9, hover: "组件 DemoButton（@example-ui/core）", def: { path: "volar.d.ts", line: 9, external: "@example-ui/core@1.37.0" } }] },
        },
        diagnostics: [diag("src/App.vue", 2, "TS2339", "Property 'x' does not exist on type 'Foo'.")],
        unindexed: [],
        skipped: { added: 0, context: 12, files: ["src/App.vue"] },
      },
      base: { diagnostics: [], failed: [] },
    });
    const index = buildHoverIndex({ diff: vueDiff, plan: planHoverTargets(vueDiff), result, maxTokensPerFile: 5000, maxIndexBytes: 5e6 });
    expect(index.source).toEqual({
      ts: { tool: "typescript", version: "5.9.3" },
      vue: { tool: "vue-tsc", version: "2.1.10（TypeScript 5.9.3）" },
    });
    expect(index.files.f2!.diagnostics).toEqual([expect.objectContaining({ code: "TS2339", source: "vue-tsc" })]);
    expect(index).toMatchObject({ status: "partial", unavailableReason: "达到时间上限：只补全了部分上下文行（1 个文件）" });

    const late = buildHoverIndex({
      diff: vueDiff,
      plan: planHoverTargets(vueDiff),
      result: { ...result, head: { ...result.head, skipped: { added: 3, context: 12, files: ["src/App.vue"] } } },
      maxTokensPerFile: 5000,
      maxIndexBytes: 5e6,
    });
    expect(late.unavailableReason).toBe("达到时间上限：3 个新增行上的标识符没有类型信息");
  });
});

describe("presentHoverSummary (§18.8.5, read time)", () => {
  const base: ReviewViewHoverSummary = {
    status: "pending",
    source: {},
    headSha: "h",
    newDiagnostics: 0,
    newDiagnosticsOutsideDiff: 0,
    diagnostics: [],
    outsideDiffDiagnostics: [],
    unindexedFiles: [],
    indexedFileIds: [],
    updatedAt: "2026-11-10T09:00:00.000Z",
  };
  const capMs = 15 * 60_000;
  const at = (minutes: number) => new Date(Date.parse(base.updatedAt) + minutes * 60_000);

  it("keeps a pending row while its run may still be going, and calls a lost one interrupted", () => {
    expect(presentHoverSummary(base, { now: at(19), capMs, closed: false })).toBe(base);
    expect(presentHoverSummary(base, { now: at(21), capMs, closed: false })).toMatchObject({
      status: "unavailable",
      reason: "类型信息生成已中断（服务重启），点「重新生成」可获得类型信息",
    });
    // A CLOSED view cannot be regenerated: no pointer to it.
    expect(presentHoverSummary(base, { now: at(21), capMs, closed: true }).reason).toBe("类型信息生成已中断（服务重启）");
  });

  it("rewords the pre-backfill 「下次生成可用」 and leaves real failures alone", () => {
    const legacy = { ...base, status: "unavailable" as const, reason: "超时：首次安装依赖未在 60 秒内完成，缓存预热中，下次生成可用" };
    expect(presentHoverSummary(legacy, { now: at(600), capMs, closed: false }).reason).toBe("首次安装依赖超时：依赖缓存已在后台装好，点「重新生成」可获得类型信息");
    const budget = { ...base, status: "unavailable" as const, reason: "超时（60 秒）" };
    expect(presentHoverSummary(budget, { now: at(600), capMs, closed: false }).reason).toBe(
      "超时（60 秒）：生成于后台回填上线之前，现在超出预算会在后台继续算完，点「重新生成」可获得类型信息",
    );
    expect(presentHoverSummary(budget, { now: at(600), capMs, closed: true }).reason).toBe("超时（60 秒）：生成于后台回填上线之前，现在超出预算会在后台继续算完");
    const failed = { ...base, status: "unavailable" as const, reason: "依赖安装失败：ERR_PNPM_FETCH_404" };
    expect(presentHoverSummary(failed, { now: at(600), capMs, closed: false })).toBe(failed);
    const ready = { ...base, status: "ready" as const };
    expect(presentHoverSummary(ready, { now: at(600), capMs, closed: false })).toBe(ready);
  });
});

describe("Go results (§18.8.11)", () => {
  const goDiff = snapshot([file("f1", "src/a.ts"), file("f2", "svc/a.go")]);
  const goResult = (notes?: string[]): ExtractorResult => ({
    go: { version: "go1.27.1" },
    head: {
      files: { "svc/a.go": { tokens: [{ line: 2, col: 6, len: 5, hover: "func Hello() string", def: { path: "svc/a.go", line: 2 } }] } },
      diagnostics: [
        { path: "svc/a.go", line: 2, col: 9, severity: "error", message: "cannot use \"x\" (untyped string constant) as int value in variable declaration", source: "go" },
        { path: "svc/a.go", line: 2, col: 22, len: 2, severity: "warning", code: "printf", message: "fmt.Sprintf format %d has arg \"x\" of wrong type string", source: "vet" },
        { path: "svc/a.go", line: 1, severity: "error", message: "old", source: "go" },
      ],
      unindexed: [],
      ...(notes ? { notes } : {}),
    },
    base: { diagnostics: [{ path: "svc/a.go", line: 3, severity: "error", message: "old", source: "go" }], failed: [] },
  });

  it("merges the TS and Go answers and labels Go diagnostics go / vet <analyzer>", () => {
    const merged = mergeExtractorResults([extracted(), goResult()]);
    const index = buildHoverIndex({ diff: goDiff, plan: planHoverTargets(goDiff), result: merged, maxTokensPerFile: 5000, maxIndexBytes: 5e6 });
    expect(index.status).toBe("ready");
    expect(index.source).toEqual({ ts: { tool: "typescript", version: "5.9.3" }, go: { tool: "go/types", version: "go1.27.1" } });
    expect(index.files.f2!.tokens).toEqual([{ line: 2, col: 6, len: 5, hover: "func Hello() string", def: { path: "svc/a.go", line: 2, fileId: "f2" } }]);
    // "old" is on both sides (moved a line): not new.
    expect(index.files.f2!.diagnostics.map((d) => [d.source, d.code, d.line])).toEqual([
      ["go", undefined, 2],
      ["vet", "printf", 2],
    ]);
    expect(index.files.f2!.diagnostics[1]).toMatchObject({ col: 22, len: 2, severity: "warning" });
    // The TS side keeps its own label.
    expect(index.files.f1!.diagnostics.every((d) => d.source === "tsc")).toBe(true);
  });

  it("is partial with the extractor's notes (codegen, vet, downloads), keeping the types", () => {
    const goOnly = snapshot([file("f2", "svc/a.go")]);
    const index = buildHoverIndex({
      diff: goOnly,
      plan: planHoverTargets(goOnly),
      result: goResult(["Go 依赖下载失败：410 Gone", "3 个包未解析（缺少代码生成或子模块）", "go vet 未能运行：x"]),
      maxTokensPerFile: 5000,
      maxIndexBytes: 5e6,
    });
    expect(index.status).toBe("partial");
    expect(index.unavailableReason).toBe("Go 依赖下载失败：410 Gone；3 个包未解析（缺少代码生成或子模块）；go vet 未能运行：x");
    expect(index.files.f2!.tokens).toHaveLength(1);
  });

  it("is unavailable with the Go reason when no Go file got types", () => {
    const goOnly = snapshot([file("f2", "svc/a.go")]);
    const index = buildHoverIndex({
      diff: goOnly,
      plan: planHoverTargets(goOnly),
      result: { head: { files: {}, diagnostics: [], unindexed: [{ path: "svc/a.go", reason: "Go 工具链下载失败：go1.30.0: no such toolchain" }] } },
      maxTokensPerFile: 5000,
      maxIndexBytes: 5e6,
    });
    expect(index).toMatchObject({ status: "unavailable", unavailableReason: "Go 工具链下载失败：go1.30.0: no such toolchain" });
  });

  it("merges skipped counts, notes and base sides of both answers", () => {
    const ts = extracted({
      head: { ...extracted().head, skipped: { added: 1, context: 2, files: ["src/a.ts"] } },
      base: { typescript: { version: "5.9.3", from: "repo" }, diagnostics: [diag("src/a.ts", 1, "TS2322", "old")], failed: [{ path: "src/x.ts", reason: "r" }] },
    });
    const merged = mergeExtractorResults([ts, goResult(["n"])]);
    expect(merged.head.skipped).toEqual({ added: 1, context: 2, files: ["src/a.ts"] });
    expect(merged.head.notes).toEqual(["n"]);
    expect(merged.base?.diagnostics).toHaveLength(2);
    expect(merged.base?.failed).toEqual([{ path: "src/x.ts", reason: "r" }]);
    expect(merged.typescript?.version).toBe("5.9.3");
    expect(merged.go?.version).toBe("go1.27.1");
  });
});

describe("dependency snippets (§18.8.14)", () => {
  const diff = snapshot([file("f1", "src/a.ts"), file("f2", "src/b.ts")]);
  const plan = planHoverTargets(diff);
  const dep = (snippet?: string) => ({ path: "dist/index.d.ts", line: 4, external: "vue@3.3.13", ...(snippet ? { snippet } : {}) });
  const snippetOf = (label: string, chars = 10) => ({ start: 1, lines: [`/** ${label} */`, "x".repeat(chars)] });
  /** f1: tokens pointing at k1 and k4 (not in the table), a symbol at k2, and k5 behind the per-file token cap. */
  const withSnippets = (snippets: Record<string, ReturnType<typeof snippetOf>> | undefined, refs = true): ExtractorResult => ({
    typescript: { version: "5.9.3", from: "repo" },
    head: {
      files: {
        "src/a.ts": {
          tokens: [
            { line: 2, col: 1, len: 3, hover: "const r: Ref<number>", def: dep(refs ? "k1" : undefined), refs: [{ at: 9, len: 3, id: "s1" }] },
            { line: 2, col: 7, len: 3, hover: "x", def: dep(refs ? "k4" : undefined) },
            { line: 3, col: 1, len: 3, hover: "y", def: dep(refs ? "k5" : undefined) },
          ],
        },
      },
      diagnostics: [],
      unindexed: [],
      symbols: { s1: { name: "Ref", kind: "interface", text: "interface Ref<T> {}", def: dep(refs ? "k2" : undefined) } },
      ...(snippets ? { snippets } : {}),
    },
  });
  const table = { k3: snippetOf("unreferenced"), k1: snippetOf("one"), k5: snippetOf("capped token"), k2: snippetOf("two") };
  const build = (result: ExtractorResult, extra: { maxIndexBytes?: number; maxSnippetBytes?: number } = {}) => {
    const dropped: Array<[number, string]> = [];
    const index = buildHoverIndex({
      diff, plan, result, maxTokensPerFile: 2, maxIndexBytes: extra.maxIndexBytes ?? 5e6,
      ...(extra.maxSnippetBytes !== undefined ? { maxSnippetBytes: extra.maxSnippetBytes } : {}),
      onSnippetsDropped: (count, reason) => dropped.push([count, reason]),
    });
    return { index, dropped };
  };

  it("keeps only the snippets a kept token or a reached symbol points at, in the extractor's order, and strips refs nothing answers", () => {
    const { index, dropped } = build(withSnippets(table));
    expect(index.snippets).toEqual({ k1: table.k1, k2: table.k2 });
    expect(Object.keys(index.snippets!)).toEqual(["k1", "k2"]);
    expect(index.files.f1!.tokens[0]!.def).toEqual(dep("k1"));
    // k4 is not in the table: the def stays, without the dangling key.
    expect(index.files.f1!.tokens[1]!.def).toEqual(dep());
    expect(index.files.f1!.symbols!.s1!.def).toEqual(dep("k2"));
    expect(dropped).toEqual([]);
  });

  it("has no snippets field without any", () => {
    expect(build(withSnippets(undefined)).index.snippets).toBeUndefined();
    expect(build(withSnippets({ k3: table.k3 })).index.snippets).toBeUndefined();
  });

  it("stops at maxSnippetBytes in insertion order, stripping the refs of those left out, without a partial reason", () => {
    const big = { k1: snippetOf("one", 500), k2: snippetOf("two", 10) };
    const oneBytes = Buffer.byteLength("k1") + Buffer.byteLength(JSON.stringify(big.k1));
    const { index, dropped } = build(withSnippets(big), { maxSnippetBytes: oneBytes });
    expect(index.snippets).toEqual({ k1: big.k1 });
    expect(index.files.f1!.symbols!.s1!.def).toEqual(dep());
    // Partial only for the token cap of this fixture: dropped snippets add no reason.
    expect(index.unavailableReason).toBe("单文件超过 2 个标识符，已截断");
    expect(dropped).toEqual([[1, "snippet_cap"]]);
    // The later, smaller one still fits once the first does not.
    const skipFirst = build(withSnippets(big), { maxSnippetBytes: oneBytes - 1 });
    expect(skipFirst.index.snippets).toEqual({ k2: big.k2 });
    expect(skipFirst.index.files.f1!.tokens[0]!.def).toEqual(dep());
  });

  it("over maxIndexBytes drops every snippet first, and keeps the files when that is enough", () => {
    const plain = build(withSnippets(undefined, false)).index;
    const plainBytes = Buffer.byteLength(JSON.stringify(plain));
    const { index, dropped } = build(withSnippets({ k1: snippetOf("one", 2000), k2: snippetOf("two") }), { maxIndexBytes: plainBytes });
    expect(index.snippets).toBeUndefined();
    expect(index).toEqual(plain);
    expect(index.unavailableReason).toBe("单文件超过 2 个标识符，已截断");
    expect(dropped).toEqual([[2, "index_cap"]]);
  });

  it("drops files after the snippets when the index is still over", () => {
    const { index, dropped } = build(withSnippets(table), { maxIndexBytes: 300 });
    expect(index.snippets).toBeUndefined();
    expect(index.files.f1!.tokens).toEqual([]);
    expect(index.status).toBe("partial");
    expect(dropped).toEqual([[2, "index_cap"]]);
  });

  it("mergeExtractorResults merges both answers' snippets", () => {
    const ts = withSnippets({ k1: table.k1 });
    const go: ExtractorResult = { go: { version: "go1.27.1" }, head: { files: {}, diagnostics: [], unindexed: [], snippets: { "fmt@go1.27.1/print.go:10": table.k2 } } };
    expect(mergeExtractorResults([ts, go]).head.snippets).toEqual({ k1: table.k1, "fmt@go1.27.1/print.go:10": table.k2 });
    expect(mergeExtractorResults([withSnippets(undefined)]).head.snippets).toBeUndefined();
  });

  it("§18.8.12 mergeExtractorResults keeps the head symbol table and its cap count", () => {
    const symbol = { name: "Task", kind: "interface" as const, text: "interface Task { id: string }" };
    const ts: ExtractorResult = { head: { files: {}, diagnostics: [], unindexed: [], symbols: { "0": symbol }, symbolsCapped: 2 } };
    const go: ExtractorResult = { go: { version: "go1.27.1" }, head: { files: {}, diagnostics: [], unindexed: [] } };
    const merged = mergeExtractorResults([ts, go]);
    expect(merged.head.symbols).toEqual({ "0": symbol });
    expect(merged.head.symbolsCapped).toBe(2);
    expect(mergeExtractorResults([go]).head).not.toHaveProperty("symbols");
  });
});

describe("§18.8.5 follow-up pass", () => {
  const target = { fileId: "f1", path: "src/a.ts", oldPath: "src/old.ts", lines: [1, 2, 3], addedLines: [2], deletedLines: [5] };
  const token = (line: number, hover: string) => ({ line, col: 1, len: 1, hover });
  const first = (): ExtractorResult => ({
    typescript: { version: "5.3.3", from: "repo" },
    head: {
      files: { "src/a.ts": { tokens: [token(1, "one")] } },
      diagnostics: [{ path: "src/a.ts", line: 2, severity: "error", code: "TS1", message: "m" }],
      unindexed: [],
      symbols: { "0": { name: "s0" } as never },
      snippets: { k1: { start: 1, lines: ["a"] } as never },
      skipped: { added: 1, context: 1, files: ["src/a.ts"], lines: { "src/a.ts": [2, 3] } },
    },
    base: {
      diagnostics: [],
      failed: [],
      files: { "src/a.ts": { tokens: [] } },
      skipped: { deleted: 2, files: ["src/a.ts"], lines: { "src/a.ts": [5] } },
    },
    timing: { loadMs: 1000 },
  });

  it("asks for exactly the lines left, added ones marked, deleted ones at the old path", () => {
    expect(followUpTargets(first(), [target])).toEqual({
      head: [{ path: "src/a.ts", lines: [2, 3], added: [2] }],
      base: [{ path: "src/old.ts", as: "src/a.ts", lines: [5] }],
    });
    const done = first();
    delete done.head.skipped;
    delete done.base!.skipped;
    expect(followUpTargets(done, [target])).toBeUndefined();
    // An extractor that predates `lines` gets no follow-up.
    const old = first();
    delete old.head.skipped!.lines;
    delete old.base!.skipped!.lines;
    expect(followUpTargets(old, [target])).toBeUndefined();
  });

  it("unions tokens, joins symbols and snippets, keeps the first run's diagnostics, and takes the follow-up's skipped report", () => {
    const asked = followUpTargets(first(), [target])!;
    const second: ExtractorResult = {
      head: {
        files: { "src/a.ts": { tokens: [token(3, "three"), token(1, "again"), token(2, "two")] } },
        diagnostics: [],
        unindexed: [],
        symbols: { f0: { name: "f0" } as never },
        snippets: { k2: { start: 2, lines: ["b"] } as never },
      },
      base: { diagnostics: [], failed: [], files: { "src/a.ts": { tokens: [token(5, "five")] } }, symbols: { bf0: { name: "bf0" } as never } },
      timing: { loadMs: 900 },
    };
    const merged = mergeFollowUpResult(first(), second, asked, 5000);
    expect(merged.head.files["src/a.ts"]!.tokens.map((t) => t.hover)).toEqual(["one", "two", "three"]);
    expect(Object.keys(merged.head.symbols!)).toEqual(["0", "f0"]);
    expect(Object.keys(merged.head.snippets!)).toEqual(["k1", "k2"]);
    expect(merged.head.diagnostics).toHaveLength(1);
    expect(merged.head.skipped).toBeUndefined();
    expect(merged.base!.files!["src/a.ts"]!.tokens.map((t) => t.hover)).toEqual(["five"]);
    expect(Object.keys(merged.base!.symbols!)).toEqual(["bf0"]);
    expect(merged.base!.skipped).toBeUndefined();
    expect(merged.timing).toEqual({ loadMs: 1000 });
  });

  it("past the per-file cap keeps the first run's tokens, then the follow-up's on added lines, then the rest", () => {
    // First run: an added line near the end; the follow-up brings context lines 1 and 3 and added line 2.
    const one = first();
    one.head.files["src/a.ts"] = { tokens: [token(100, "first-added")] };
    const asked = { head: [{ path: "src/a.ts", lines: [1, 2, 3], added: [2] }], base: [] };
    const second: ExtractorResult = {
      head: { files: { "src/a.ts": { tokens: [token(1, "context-1"), token(2, "added-2"), token(3, "context-3")] } }, diagnostics: [], unindexed: [] },
    };
    const merged = mergeFollowUpResult(one, second, asked, 2);
    expect(merged.head.files["src/a.ts"]).toEqual({ tokens: [token(2, "added-2"), token(100, "first-added")], truncated: true });
    // And buildHoverIndex's own cut (position order) keeps them both.
    const diff = snapshot([file("f1", "src/a.ts")]);
    const index = buildHoverIndex({ diff, plan: planHoverTargets(diff), result: merged, maxTokensPerFile: 2, maxIndexBytes: 5e6 });
    expect(index.files.f1!.tokens.map((t) => t.hover)).toEqual(["added-2", "first-added"]);
  });

  it("keeps the first run's skipped report for a side the follow-up lost a file of", () => {
    const asked = followUpTargets(first(), [target])!;
    const second: ExtractorResult = {
      head: { files: {}, diagnostics: [], unindexed: [{ path: "src/a.ts", reason: "悬停失败：x" }] },
      base: { diagnostics: [], failed: [], files: { "src/a.ts": { tokens: [] } }, skipped: { deleted: 1, files: ["src/a.ts"], lines: { "src/a.ts": [5] } } },
    };
    const merged = mergeFollowUpResult(first(), second, asked, 5000);
    expect(merged.head.skipped).toEqual(first().head.skipped);
    expect(merged.head.unindexed).toEqual([]);
    expect(merged.base!.skipped).toEqual({ deleted: 1, files: ["src/a.ts"], lines: { "src/a.ts": [5] } });
  });
});

describe("§18.8.17 whole-file types", () => {
  // f1's diff shows new lines 1–3; lines 10 and 20 are unchanged lines outside the hunk.
  const diff = snapshot([file("f1", "src/a.ts"), file("f2", "src/b.ts")]);
  const plan = planHoverTargets(diff);
  const token = (line: number, col = 1, extra: Record<string, unknown> = {}) => ({ line, col, len: 1, hover: `const v${line}_${col}: number`, ...extra });
  const result = (head: Partial<ExtractorResult["head"]> = {}): ExtractorResult => ({
    typescript: { version: "5.9.3", from: "repo" },
    head: {
      files: {
        "src/a.ts": { tokens: [token(2), token(10), token(20, 1, { refs: [{ id: "0", at: 6, len: 1 }] })] },
        "src/b.ts": { tokens: [token(1)] },
      },
      diagnostics: [],
      unindexed: [],
      symbols: { "0": { name: "Wide", kind: "type", text: `type Wide = { ${"x: number; ".repeat(300)}}` } } as never,
      full: true,
      ...head,
    },
  });
  const build = (extracted: ExtractorResult, extra: Partial<Parameters<typeof buildHoverIndex>[0]> = {}) =>
    buildHoverIndex({ diff, plan, result: extracted, maxTokensPerFile: 5000, maxIndexBytes: 5e6, fullFile: true, capMs: 30 * 60_000, ...extra });

  it("keeps the unchanged lines' tokens in the same slice and reports fullFile ready, apart from status", () => {
    const index = build(result());
    expect(index.status).toBe("ready");
    expect(index.files.f1!.tokens.map((entry) => entry.line)).toEqual([2, 10, 20]);
    expect(Object.keys(index.files.f1!.symbols ?? {})).toEqual(["0"]);
    expect(index.fullFile).toEqual({ status: "ready" });
    expect(hoverSummaryOf(index, diff).fullFile).toEqual({ status: "ready" });
  });

  it("has no fullFile when whole-file coverage was not asked for", () => {
    expect(build(result(), { fullFile: false }).fullFile).toBeUndefined();
  });

  it("calls an extractor that did not know `full` an older runner image, without touching status", () => {
    const index = build(result({ full: undefined }));
    expect(index.status).toBe("ready");
    expect(index.fullFile).toEqual({ status: "unavailable", reason: "runner 镜像里的类型提取器是旧版本" });
  });

  it("is partial for too-long files and the cap's unasked lines, unavailable when every file is too long", () => {
    const partial = build(result({
      unchangedOmitted: [{ path: "src/b.ts", reason: "超过 5000 行", lines: 6000 }],
      skipped: { added: 0, context: 0, files: [], unchanged: 12, unchangedFiles: ["src/a.ts"] },
    }));
    expect(partial.status).toBe("ready");
    expect(partial.fullFile).toEqual({
      status: "partial",
      reason: "1 个文件超过 5000 行，未改动行没有类型信息；达到 30 分钟上限：只补全了部分未改动行（1 个文件）",
    });
    const none = build(result({
      unchangedOmitted: [
        { path: "src/a.ts", reason: "超过 5000 行" },
        { path: "src/b.ts", reason: "超过 5000 行" },
      ],
    }));
    expect(none.fullFile).toEqual({ status: "unavailable", reason: "2 个文件超过 5000 行，未改动行没有类型信息" });
  });

  it("cuts the unchanged lines first at the per-file cap; only a diff-line cut makes the index partial", () => {
    const index = build(result(), { maxTokensPerFile: 2 });
    expect(index.files.f1!.tokens.map((entry) => entry.line)).toEqual([2, 10]);
    expect(index.files.f1!.truncated).toBeUndefined();
    expect(index.status).toBe("ready");
    expect(index.fullFile).toEqual({ status: "partial", reason: "单文件超过 2 个标识符，未改动行已截断" });
  });

  it("drops the unchanged lines (and the symbols only they reach) before any diff line past the byte cap", () => {
    const whole = build(result());
    const { fullFile: _f, ...stored } = whole;
    const cap = Buffer.byteLength(JSON.stringify(stored)) - 500;
    const index = build(result(), { maxIndexBytes: cap });
    expect(index.files.f1!.tokens.map((entry) => entry.line)).toEqual([2]);
    expect(index.files.f1!.symbols).toBeUndefined();
    expect(index.files.f2!.tokens).toHaveLength(1);
    expect(index.status).toBe("ready");
    expect(index.fullFile).toEqual({ status: "partial", reason: `索引超过 ${Math.round((cap / (1024 * 1024)) * 10) / 10} MB 上限，1 个文件省略了未改动行的类型信息` });
  });

  it("keeps new diagnostics to the diff lines: one on an unchanged line counts as outside the diff", () => {
    const index = build(result({ diagnostics: [{ path: "src/a.ts", line: 10, severity: "error", code: "TS2322", message: "x" }] }));
    expect(index.files.f1!.diagnostics).toEqual([]);
    expect(index.newDiagnosticsOutsideDiff).toBe(1);
  });

  it("merges `full`, the omitted files and the unchanged counts of both answers, and a follow-up keeps the first run's count", () => {
    const merged = mergeExtractorResults([
      result({ skipped: { added: 1, context: 0, files: ["src/a.ts"], lines: { "src/a.ts": [2] }, unchanged: 3, unchangedFiles: ["src/a.ts"] } }),
      { head: { files: {}, diagnostics: [], unindexed: [], full: true, unchangedOmitted: [{ path: "x.go", reason: "超过 5000 行" }], skipped: { added: 0, context: 0, files: [], unchanged: 2, unchangedFiles: ["y.go"] } } },
    ]);
    expect(merged.head.full).toBe(true);
    expect(merged.head.unchangedOmitted).toEqual([{ path: "x.go", reason: "超过 5000 行" }]);
    expect(merged.head.skipped).toMatchObject({ unchanged: 5, unchangedFiles: ["src/a.ts", "y.go"] });
    const asked = followUpTargets(merged, plan.targets)!;
    expect(asked.head).toEqual([{ path: "src/a.ts", lines: [2], added: [2] }]);
    const after = mergeFollowUpResult(merged, { head: { files: { "src/a.ts": { tokens: [token(2, 5)] } }, diagnostics: [], unindexed: [] } }, asked, 5000);
    expect(after.head.skipped).toEqual({ added: 0, context: 0, files: [], unchanged: 5, unchangedFiles: ["src/a.ts", "y.go"] });
  });
});
