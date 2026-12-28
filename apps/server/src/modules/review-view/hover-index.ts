import {
  hunkLines,
  type DiffFile,
  type DiffSnapshot,
  type ReviewViewHoverDiagnostic,
  type ReviewViewHoverDef,
  type ReviewViewHoverDiagnosticRef,
  type ReviewViewHoverFile,
  type ReviewViewHoverFullFile,
  type ReviewViewHoverIndex,
  type ReviewViewHoverOldSide,
  type ReviewViewHoverOutsideDiagnostic,
  type ReviewViewHoverReferenceSet,
  type ReviewViewHoverReferenceSkip,
  type ReviewViewHoverReferenceTable,
  type ReviewViewHoverSnippet,
  type ReviewViewHoverSource,
  type ReviewViewHoverStatus,
  type ReviewViewHoverSummary,
  type ReviewViewHoverSymbol,
  type ReviewViewHoverToken,
  type ReviewViewHoverUnindexedFile,
} from "@ci-agent/shared";
import type { ReviewViewHoverConfig } from "../../config.ts";

/**
 * Pure parts of §18.8 (docs/design/review-view-design.md): which diff files
 * the TS / Vue extractor and the Go one (§18.8.11) cover, the new-diagnostics comparison (§18.8.1 keying),
 * and turning the extractor's answer into the stored index (§18.8.3 caps).
 * The I/O around it lives in `modules/review-view/hover.ts`.
 */

const TS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"];
/** Code nothing covers; only these make an MR with no TS file `unavailable` rather than index-less. */
const OTHER_CODE_EXTENSIONS = [".js", ".jsx", ".mjs", ".cjs", ".java", ".py", ".rs", ".kt", ".swift", ".php", ".rb", ".cs", ".c", ".cc", ".cpp", ".h"];
export const MAX_OUTSIDE_DIFF_LISTED = 50;
export const MAX_SUMMARY_DIAGNOSTICS = 100;
/** §18.8.14 `REVIEW_VIEW_HOVER_MAX_SNIPPET_BYTES` default: all of a view's dependency snippets together. */
export const DEFAULT_MAX_SNIPPET_BYTES = 512 * 1024;
/** §18.8.18 `REVIEW_VIEW_HOVER_MAX_REFERENCE_BYTES` default: all of a view's stored references together. */
export const DEFAULT_MAX_REFERENCE_BYTES = 2 * 1024 * 1024;

/**
 * §18.8.18 the key a definition's references are stored under, as both
 * extractors write it (`referenceKeyOf` in docker/ci-agent-hover-ts.mjs,
 * `referenceKey` in ci-agent-goindex): `[external|]path:line[:col]`, or `path:file` for a module.
 */
export function referenceKeyOf(def: Pick<ReviewViewHoverDef, "path" | "line" | "col" | "external" | "module">): string {
  if (def.module) return `${def.path}:file`;
  const at = `${def.path}:${def.line}${def.col ? `:${def.col}` : ""}`;
  return def.external ? `${def.external}|${at}` : at;
}

export function isTypescriptPath(path: string): boolean {
  const lower = path.toLowerCase();
  return TS_EXTENSIONS.some((extension) => lower.endsWith(extension)) && !lower.endsWith(".d.ts");
}

/**
 * protoc's TS / JS stubs (`foo.pb.ts`, `foo_pb.ts`, `foo_grpc_pb.ts`, …):
 * generated, though GitLab's `generated_file` flags only `.pb.go` and the
 * like. Left out of hover like any generated file, without an unindexed
 * entry — an SDK directory of stubs usually has no tsconfig.json, and
 * 「没有 tsconfig.json」 on a generated file only reads as a problem.
 */
export function isProtobufStubPath(path: string): boolean {
  return /(?:\.pb|_pb|_grpc_pb|_grpc_web_pb|\.pb\.gw)\.(?:d\.)?[cm]?[jt]sx?$/i.test(path);
}

export function isVuePath(path: string): boolean {
  return path.toLowerCase().endsWith(".vue");
}

/** §18.8.11: Go files go to `ci-agent-goindex` instead of the TS extractor. */
export function isGoPath(path: string): boolean {
  return path.toLowerCase().endsWith(".go");
}

/**
 * The diagnostic label of §18.8.4 / the prototype when the extractor names
 * none: `vue-tsc` for an SFC, `go` for Go, `tsc` otherwise. Go's vet findings
 * carry their own (`vet` + the analyzer as code).
 */
export function diagnosticSourceOf(path: string): string {
  if (isGoPath(path)) return "go";
  return isVuePath(path) ? "vue-tsc" : "tsc";
}

function hasExtension(path: string, extensions: string[]): boolean {
  const lower = path.toLowerCase();
  return extensions.some((extension) => lower.endsWith(extension));
}

/** A TS, Vue or Go file an extractor indexes: its new-side lines on view, and where it was on the base side. */
export interface HoverTarget {
  fileId: string;
  path: string;
  /** Base-side path, null for an added file. */
  oldPath: string | null;
  /** New-side lines the diff shows (added and context), ascending. */
  lines: number[];
  /** Added lines only: a new diagnostic on one of these sits on the change itself. */
  addedLines: number[];
  /** §18.8.15 old-side lines of the deleted lines, ascending; looked up on `baseSha` at `oldPath`. */
  deletedLines: number[];
}

export interface HoverPlan {
  targets: HoverTarget[];
  /** Diff files the index will not cover although they are code, with the reason. */
  skipped: ReviewViewHoverUnindexedFile[];
  /**
   * No TS / Vue file and something else to say (another language): the index is
   * `unavailable` with this reason. Absent with no targets means the MR has
   * no code at all, and no index is written.
   */
  unavailableReason?: string;
}

/** §18.8.17 a head file's `full` flag in an extractor request: on unless `REVIEW_VIEW_HOVER_FULL_FILE_MAX_LINES` is 0. */
export function fullFileOf(config: { fullFileMaxLines: number }): { full?: true } {
  return config.fullFileMaxLines > 0 ? { full: true } : {};
}

/** §18.8.1: TS, Vue and Go files of the diff (generated, binary and deleted ones left out) and what the rest means. */
export function planHoverTargets(diff: DiffSnapshot): HoverPlan {
  const targets: HoverTarget[] = [];
  const skipped: ReviewViewHoverUnindexedFile[] = [];
  const otherLanguages = new Set<string>();
  for (const file of diff.files) {
    const path = file.newPath;
    if (!path || file.binary || file.generated || file.change === "deleted") continue;
    if (isProtobufStubPath(path)) continue;
    if (isTypescriptPath(path) || isVuePath(path) || isGoPath(path)) {
      const lines = shownLines(file);
      const deletedLines = file.oldPath ? lines.deleted : [];
      if (lines.shown.length === 0 && deletedLines.length === 0) continue;
      targets.push({ fileId: file.fileId, path, oldPath: file.oldPath, lines: lines.shown, addedLines: lines.added, deletedLines });
      continue;
    }
    if (hasExtension(path, OTHER_CODE_EXTENSIONS)) {
      otherLanguages.add(path.slice(path.lastIndexOf(".")));
    }
  }
  if (targets.length > 0 || otherLanguages.size === 0) return { targets, skipped };
  return { targets, skipped, unavailableReason: `不支持的语言（${[...otherLanguages].join("、")}）` };
}

function shownLines(file: DiffFile): { shown: number[]; added: number[]; deleted: number[] } {
  const shown = new Set<number>();
  const added = new Set<number>();
  const deleted = new Set<number>();
  for (const hunk of file.hunks) {
    for (const line of hunkLines(hunk)) {
      if (line.kind === "del" && line.oldLine !== undefined) deleted.add(line.oldLine);
      if (line.newLine === undefined) continue;
      shown.add(line.newLine);
      if (line.kind === "add") added.add(line.newLine);
    }
  }
  const ascending = (a: number, b: number) => a - b;
  return { shown: [...shown].sort(ascending), added: [...added].sort(ascending), deleted: [...deleted].sort(ascending) };
}

/** One diagnostic as the extractor reports it, on its own side; `path` is the head path for both sides. */
export interface ExtractedDiagnostic {
  path: string;
  line: number;
  col?: number;
  len?: number;
  severity: "error" | "warning";
  code?: string;
  message: string;
  /** The label when the extractor names one (Go: `go`, `vet`); else `diagnosticSourceOf(path)`. */
  source?: string;
  /** Whether the bundled extractor identified a bare module as local to the snapshot. */
  repositoryImport?: boolean;
  /** Explicit ambient types that were unavailable in a bundled AX snapshot. */
  missingTypePackage?: "@types/node";
}

/**
 * What Volar prints for a component's instance (or its constructor) inside a
 * template error. It spells out every binding of `<script setup>`, so any
 * script change rewrites it (§18.8.8 risk 7).
 */
export const VUE_INSTANCE_TYPE = /\b(?:CreateComponentPublicInstance\w*|ComponentPublicInstance|ComponentInternalInstance|DefineComponent|__VLS_\w+)\b/;

/**
 * §18.8.1: position-dependent fragments go, so a line shift does not make an
 * old diagnostic look new — `file.ts:12:3`, `line 12`, `(12,3)`. A quoted Vue
 * component instance type becomes `'<component instance>'`: 「Property 'x'
 * does not exist on type 'CreateComponentPublicInstance<…every binding…>'」
 * keeps its property name and loses the bindings (§18.8.8 risk 7).
 */
export const DIAGNOSTIC_QUOTED_TYPE = /'[^'\n]*'/g;
export const DIAGNOSTIC_POSITION_REWRITES = [
  [/(?<!\S)\S+\.(?:[cm]?[jt]sx?|vue|go):\d+(?::\d+)?/g, "<pos>"],
  [/\bline \d+\b/gi, "line <n>"],
  [/\(\d+,\s*\d+\)/g, "(<pos>)"],
  [/\s+/g, " "],
] as const;

export function normalizeDiagnosticMessage(message: string): string {
  let normalized = message.replace(DIAGNOSTIC_QUOTED_TYPE, quoted => VUE_INSTANCE_TYPE.test(quoted) ? "'<component instance>'" : quoted);
  for (const [pattern, replacement] of DIAGNOSTIC_POSITION_REWRITES) normalized = normalized.replace(pattern, replacement);
  return normalized.trim();
}

export function diagnosticKey(diagnostic: Pick<ExtractedDiagnostic, "path" | "code" | "message">): string {
  return `${diagnostic.path}\u0000${diagnostic.code ?? ""}\u0000${normalizeDiagnosticMessage(diagnostic.message)}`;
}

/**
 * §18.8.1: head diagnostics not on the base side, compared as multisets of
 * 「文件 + 错误码 + 规范化后的消息」 — never by line. Two equal errors on
 * base and three on head leave one new.
 */
export function newDiagnostics(base: ExtractedDiagnostic[], head: ExtractedDiagnostic[]): ExtractedDiagnostic[] {
  const remaining = new Map<string, number>();
  for (const diagnostic of base) {
    const key = diagnosticKey(diagnostic);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  const fresh: ExtractedDiagnostic[] = [];
  for (const diagnostic of head) {
    const key = diagnosticKey(diagnostic);
    const left = remaining.get(key) ?? 0;
    if (left > 0) remaining.set(key, left - 1);
    else fresh.push(diagnostic);
  }
  return fresh;
}

/**
 * The packages whose import failed to resolve, named by TypeScript's unresolved-import diagnostics (TS2305, TS2307,
 * TS2614, TS2724). Relative specifiers are the repo's own files, not an incomplete install, and are left out.
 */
export function unresolvedPackages(diagnostics: ExtractedDiagnostic[]): string[] {
  const packages = new Set<string>();
  for (const diagnostic of diagnostics) {
    const specifier = unresolvedPackage(diagnostic);
    if (specifier) packages.add(specifier);
  }
  return [...packages];
}

function unresolvedPackage(diagnostic: ExtractedDiagnostic): string | undefined {
  if (diagnostic.repositoryImport || !diagnostic.code || !UNRESOLVED_IMPORT_CODES.has(diagnostic.code)) return undefined;
  const specifier = UNRESOLVED_IMPORT_SPECIFIER.exec(diagnostic.message)?.[1];
  return specifier && !specifier.startsWith(".") && !specifier.startsWith("/") ? specifier : undefined;
}

export const UNRESOLVED_IMPORT_CODES = new Set(["TS2305", "TS2307", "TS2614", "TS2724"]);
export const UNRESOLVED_IMPORT_SPECIFIER = /^(?:Cannot find module|Module|')\s*'?"?'?([^'"\s]+)/;
/** TypeScript's "implicitly has an 'any' type" family: what an unresolved import cascades into under noImplicitAny. */
const IMPLICIT_ANY_CODES = new Set(["TS7005", "TS7006", "TS7008", "TS7010", "TS7011", "TS7018", "TS7019", "TS7022", "TS7023",
  "TS7024", "TS7031", "TS7034"]);

export function isImplicitAnyDiagnostic(diagnostic: Pick<ExtractedDiagnostic, "code">): boolean {
  return diagnostic.code !== undefined && IMPLICIT_ANY_CODES.has(diagnostic.code);
}

/** An extractor's stdout (`docker/ci-agent-hover-ts.mjs`, `ci-agent-goindex extract`), or both merged. */
export interface ExtractorResult {
  typescript?: { version: string; from: "repo" | "bundled" };
  /** The repo's `@vue/language-core`, when the request had `.vue` files and Volar loaded. */
  vue?: { version: string };
  /** §18.8.11: the Go toolchain the Go files were loaded with. */
  go?: { version: string };
  head: {
    /** §18.8.17 `unchangedTruncated`: the token cap cut only lines outside the diff (a `full` file's). */
    files: Record<string, { tokens: ReviewViewHoverToken[]; truncated?: boolean; unchangedTruncated?: boolean }>;
    diagnostics: ExtractedDiagnostic[];
    /** Package hints preserved separately when AX compacts the diagnostic bytes. */
    unresolvedPackages?: string[];
    bundledWithoutProjectDependencies?: true;
    unindexed: Array<{ path: string; reason: string }>;
    /** §18.8.12 the view's referenced-symbol table, keyed by id; tokens and symbols point into it through `refs`. */
    symbols?: Record<string, ReviewViewHoverSymbol>;
    /** Names left plain because the table reached its size limit. */
    symbolsCapped?: number;
    /**
     * Identifiers the hover budget left unasked (§18.8.8 risk 6): added lines go first, context lines after.
     * `lines`: per file, the lines that still have some (§18.8.5 follow-up pass); absent from older extractors.
     */
    skipped?: {
      added: number;
      context: number;
      files: string[];
      lines?: Record<string, number[]>;
      /** §18.8.17 identifiers on unchanged lines left unasked, and their files; never in `lines` (no follow-up for them). */
      unchanged?: number;
      unchangedFiles?: string[];
    };
    /** §18.8.17 the extractor knew `full`: its absence with `full` asked for means an older runner image. */
    full?: boolean;
    /** §18.8.17 `full` files whose unchanged lines were not asked, with why (too long). */
    unchangedOmitted?: Array<{ path: string; reason: string; lines?: number }>;
    /** Why the result is not complete although it has types (Go: unresolved packages, vet not run, downloads failed). */
    notes?: string[];
    /** §18.8.14 dependency declaration snippets, keyed by the `def.snippet` that points at them. */
    snippets?: Record<string, ReviewViewHoverSnippet>;
    /** §18.8.18 the references pass (when the request asked for it), keyed by `referenceKeyOf`, in priority order. */
    references?: Record<string, ReviewViewHoverReferenceSet>;
    referencesSkipped?: Record<string, ReviewViewHoverReferenceSkip>;
    /** Projects (TS) or package counts (Go) searched. */
    referencesScope?: string[];
  };
  base?: {
    typescript?: { version: string; from: "repo" | "bundled" };
    diagnostics: ExtractedDiagnostic[];
    failed: Array<{ path: string; reason: string }>;
    /**
     * §18.8.15 tokens on the deleted lines, keyed by the **head** path (`as`)
     * like everything else; lines and defs are on `baseSha`. Absent from an
     * extractor that predates it.
     */
    files?: Record<string, { tokens: ReviewViewHoverToken[]; truncated?: boolean }>;
    /** The base side's symbol table; its ids start with `b`, apart from the head's. */
    symbols?: Record<string, ReviewViewHoverSymbol>;
    /** Deleted-line identifiers the budget left unasked (the third pass, after added and context lines). */
    skipped?: { deleted: number; files: string[]; lines?: Record<string, number[]> };
    /** Files whose deleted lines have no types, and why (head path). */
    unindexed?: Array<{ path: string; reason: string }>;
  };
  timing?: Record<string, number>;
  error?: string;
  /** §18.8.5 on a progress line only: the pass just done (`added`, `context`; §18.8.17 `diff`: every diff line). */
  progress?: { pass: string };
}

export interface BuildHoverIndexInput {
  diff: DiffSnapshot;
  plan: HoverPlan;
  result: ExtractorResult;
  maxTokensPerFile: number;
  maxIndexBytes: number;
  /** §18.8.14 cap on the snippets kept, in JSON bytes; defaults to `DEFAULT_MAX_SNIPPET_BYTES`. */
  maxSnippetBytes?: number;
  /** §18.8.14 snippets left out (over `maxSnippetBytes`, or all of them to fit `maxIndexBytes`): auxiliary, so only reported here. */
  onSnippetsDropped?: (dropped: number, reason: "snippet_cap" | "index_cap") => void;
  /** §18.8.18 cap on the stored references, in JSON bytes; defaults to `DEFAULT_MAX_REFERENCE_BYTES`. */
  maxReferenceBytes?: number;
  /** Why the index is not complete although the extractor ran (e.g. no lockfile, so no dependencies). */
  partialReasons?: string[];
  /** §18.8.5 the run's hard cap: identifiers left unasked were left by it, and the reasons say so. */
  capMs?: number;
  /** §18.8.17 the head files were asked with `full` (`REVIEW_VIEW_HOVER_FULL_FILE_MAX_LINES` > 0). */
  fullFile?: boolean;
  durationMs?: number;
}

/**
 * §18.8.18 the extractors' `references` request field from the config; none
 * when the pass is off (`REVIEW_VIEW_HOVER_REFERENCES_BUDGET_MS=0`). `skip`:
 * definitions already answered (a follow-up run's).
 */
export function referencesRequestOf(
  config: Pick<ReviewViewHoverConfig, "referencesBudgetMs" | "maxReferenceSymbols" | "maxReferencesPerSymbol" | "maxReferencePackages">,
  skip: string[] = [],
): { references?: { budgetMs: number; maxSymbols: number; maxPerSymbol: number; maxPackages: number; skip?: string[] } } {
  if (!(config.referencesBudgetMs > 0)) return {};
  return {
    references: {
      budgetMs: config.referencesBudgetMs,
      maxSymbols: config.maxReferenceSymbols,
      maxPerSymbol: config.maxReferencesPerSymbol,
      maxPackages: config.maxReferencePackages,
      ...(skip.length > 0 ? { skip } : {}),
    },
  };
}

/** §18.8.3: the stored index, capped at `maxTokensPerFile` per file and `maxIndexBytes` overall. */
export function buildHoverIndex(input: BuildHoverIndexInput): ReviewViewHoverIndex {
  const { diff, plan, result } = input;
  const byPath = new Map(plan.targets.map((target) => [target.path, target]));
  const diffFileIdByPath = new Map<string, string>();
  for (const file of diff.files) if (file.newPath) diffFileIdByPath.set(file.newPath, file.fileId);
  const partialReasons = [...(input.partialReasons ?? []), ...(result.head.notes ?? [])];
  const unindexed: ReviewViewHoverUnindexedFile[] = [...plan.skipped];
  const files: Record<string, ReviewViewHoverFile> = {};
  let unchangedTruncated = 0;

  for (const [path, extracted] of Object.entries(result.head.files)) {
    const target = byPath.get(path);
    if (!target) continue;
    const capped = capFileTokens(extracted.tokens, new Set(target.lines), input.maxTokensPerFile);
    const tokens = capped.tokens.map((token) => withDefFileId(token, diffFileIdByPath));
    const truncated = Boolean(extracted.truncated) || capped.diffCut;
    if (extracted.unchangedTruncated || capped.unchangedCut) unchangedTruncated += 1;
    const symbols = symbolsReached(tokens, result.head.symbols ?? {}, diffFileIdByPath);
    files[target.fileId] = { tokens, diagnostics: [], ...(truncated ? { truncated: true } : {}), ...(symbols ? { symbols } : {}) };
    if (truncated) partialReasons.push(`单文件超过 ${input.maxTokensPerFile} 个标识符，已截断`);
  }
  for (const missing of result.head.unindexed) {
    const target = byPath.get(missing.path);
    if (target) unindexed.push({ fileId: target.fileId, path: missing.path, reason: missing.reason });
  }
  // Counted before the deleted lines add their slices: the new side alone decides `status` (§18.8.15).
  const indexedTargets = plan.targets.filter((target) => files[target.fileId]).length;
  const oldSide = addOldTokens(files, plan, result, diff, input.maxTokensPerFile, input.capMs);
  // Base failures make the comparison unreliable for that file: its head diagnostics are dropped, not called new.
  const baseFailed = new Set((result.base?.failed ?? []).map((entry) => entry.path));

  const found = newDiagnostics(result.base?.diagnostics ?? [], result.head.diagnostics.filter((d) => !baseFailed.has(d.path)));
  // Dependencies are installed with scripts off (hover-cache.ts), so generated packages (a Prisma client, say) stay
  // ungenerated: their imports fail on both sides, and new code using what they export sees `any`. Its implicit-any
  // errors are then not the MR's: CI, which generates them, does not report them.
  const diagnostics = [...(result.base?.diagnostics ?? []), ...result.head.diagnostics];
  const missing = [...new Set([...(result.head.unresolvedPackages ?? []), ...unresolvedPackages(diagnostics)])];
  const missingInFiles = result.head.bundledWithoutProjectDependencies
    ? new Set(diagnostics.filter(unresolvedPackage).map(diagnostic => diagnostic.path)) : undefined;
  const withResolvedImports = result.head.bundledWithoutProjectDependencies
    ? found.filter(diagnostic => diagnostic.code !== "TS2307" || diagnostic.repositoryImport !== false)
    : found;
  if (withResolvedImports.length < found.length) {
    partialReasons.push(`AX 尚未安装项目依赖，${found.length - withResolvedImports.length} 条无法验证的外部模块导入未计为新增编译问题`);
  }
  const withAmbientTypes = result.head.bundledWithoutProjectDependencies
    ? withResolvedImports.filter(diagnostic => diagnostic.missingTypePackage !== "@types/node") : withResolvedImports;
  if (withAmbientTypes.length < withResolvedImports.length) {
    partialReasons.push(`AX 未解析已声明的 @types/node，${withResolvedImports.length - withAmbientTypes.length} 条环境类型诊断未计为新增编译问题`);
  }
  const fresh = missing.length > 0 ? withAmbientTypes.filter((diagnostic) =>
    !isImplicitAnyDiagnostic(diagnostic) || (missingInFiles !== undefined && !missingInFiles.has(diagnostic.path)),
  ) : withAmbientTypes;
  if (fresh.length < withAmbientTypes.length) {
    partialReasons.push(`依赖 ${missing.slice(0, 3).join("、")}${missing.length > 3 ? " 等" : ""} 的类型没有解析到（生成类代码没有生成），`
      + `${withAmbientTypes.length - fresh.length} 个隐式 any 问题可能由此连带产生，未计入新增编译问题`);
  }
  const outside: ReviewViewHoverOutsideDiagnostic[] = [];
  let outsideCount = 0;
  for (const diagnostic of fresh) {
    const target = byPath.get(diagnostic.path);
    const shown = target ? target.lines.includes(diagnostic.line) : false;
    const entry = toHoverDiagnostic(diagnostic, diagnostic.source ?? diagnosticSourceOf(diagnostic.path));
    if (target && shown) {
      const file = (files[target.fileId] ??= { tokens: [], diagnostics: [] });
      file.diagnostics.push(entry);
      continue;
    }
    outsideCount += 1;
    if (outside.length < MAX_OUTSIDE_DIFF_LISTED) {
      outside.push({ ...entry, path: diagnostic.path, ...(target ? { fileId: target.fileId } : {}) });
    }
  }
  for (const file of Object.values(files)) file.diagnostics.sort((a, b) => a.line - b.line || (a.col ?? 0) - (b.col ?? 0));

  const skipped = result.head.skipped;
  const cap = capReached(input.capMs);
  if (skipped && skipped.added > 0) partialReasons.push(`${cap}：${skipped.added} 个新增行上的标识符没有类型信息`);
  else if (skipped && skipped.context > 0) partialReasons.push(`${cap}：只补全了部分上下文行（${skipped.files.length} 个文件）`);

  if (plan.skipped.length > 0) partialReasons.push(...new Set(plan.skipped.map((file) => `${file.reason}（其余文件已就绪）`)));
  if (unindexed.length > plan.skipped.length && indexedTargets > 0) partialReasons.push(`${unindexed.length - plan.skipped.length} 个文件没有类型信息`);

  const source: Record<string, ReviewViewHoverSource> = {};
  if (result.typescript && plan.targets.some((target) => !isVuePath(target.path) && !isGoPath(target.path))) {
    source.ts = { tool: "typescript", version: result.typescript.version };
  }
  if (result.vue && plan.targets.some((target) => isVuePath(target.path))) {
    source.vue = { tool: "vue-tsc", version: `${result.vue.version}（TypeScript ${result.typescript?.version ?? "?"}）` };
  }
  if (result.go && plan.targets.some((target) => isGoPath(target.path))) {
    source.go = { tool: "go/types", version: result.go.version };
  }
  const index: ReviewViewHoverIndex = {
    headSha: diff.headSha,
    baseSha: diff.baseSha,
    status: "ready",
    source,
    files,
    unindexedFiles: unindexed,
    newDiagnosticsOutsideDiff: outsideCount,
    outsideDiffDiagnostics: outside,
    ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
  };
  if (indexedTargets === 0) {
    // §18.8.15: no `oldSide` beside an unavailable new side.
    return {
      ...index,
      status: "unavailable",
      unavailableReason: unindexed.find((file) => !plan.skipped.includes(file))?.reason ?? "没有可用的类型信息",
    };
  }
  let snippets = keptSnippets(index.files, result.head.snippets ?? {}, input.maxSnippetBytes ?? DEFAULT_MAX_SNIPPET_BYTES);
  if (snippets.overCap > 0) input.onSnippetsDropped?.(snippets.overCap, "snippet_cap");
  const references = keptReferences(result.head, input.maxReferenceBytes ?? DEFAULT_MAX_REFERENCE_BYTES);
  const withSnippetsOf = (kept: typeof snippets): ReviewViewHoverIndex => ({
    ...index,
    files: kept.files,
    ...(Object.keys(kept.kept).length > 0 ? { snippets: kept.kept } : {}),
    ...(references ? { references } : {}),
  });
  // §18.8.17 the unchanged lines go first past the byte cap, before anything §18.8.3 drops.
  const unchangedCut = capUnchangedBytes(withSnippetsOf(snippets), input.maxIndexBytes, plan, result, diff);
  if (unchangedCut.dropped > 0) snippets = keptSnippets(unchangedCut.files, snippets.kept, Number.POSITIVE_INFINITY);
  const withSnippets = withSnippetsOf(snippets);
  const fullFile = input.fullFile
    ? unchangedSideOf(plan, result, files, {
        maxTokensPerFile: input.maxTokensPerFile,
        unchangedTruncated,
        bytesDropped: unchangedCut.dropped,
        maxIndexBytes: input.maxIndexBytes,
        capMs: input.capMs,
      })
    : undefined;
  const capped = capIndexBytes(withSnippets, input.maxIndexBytes);
  if (capped.droppedSnippets > 0) input.onSnippetsDropped?.(capped.droppedSnippets, "index_cap");
  if (capped.truncated) partialReasons.push(`索引超过 ${formatMegabytes(input.maxIndexBytes)} 上限，${capped.truncated} 个文件只保留了前面部分的类型信息`);
  if (capped.dropped > 0) partialReasons.push(`索引超过 ${formatMegabytes(input.maxIndexBytes)} 上限，${capped.dropped} 个文件没有类型信息`);
  const finalOldSide = oldSide && capped.oldDropped > 0
    ? withOldSideReason(oldSide, `索引超过 ${formatMegabytes(input.maxIndexBytes)} 上限，${capped.oldDropped} 个文件省略了删除行的类型信息`, capped.index, plan)
    : oldSide;
  const withOld = {
    ...capped.index,
    ...(finalOldSide ? { oldSide: finalOldSide } : {}),
    ...(fullFile ? { fullFile } : {}),
  };
  const reasons = [...new Set(partialReasons)];
  return reasons.length > 0 ? { ...withOld, status: "partial", unavailableReason: reasons.join("；") } : withOld;
}

/** Targets whose deleted lines are looked up (§18.8.15). */
function oldSideTargets(plan: HoverPlan): HoverTarget[] {
  return plan.targets.filter((target) => target.oldPath && target.deletedLines.length > 0);
}

/**
 * §18.8.15: the extractors' base-side tokens into `oldTokens` (defs on
 * `baseSha`, matched to diff files by their old path), their symbols into the
 * file's `symbols`, and the deleted lines' own status. Undefined when no
 * target has a deleted line.
 */
function addOldTokens(
  files: Record<string, ReviewViewHoverFile>,
  plan: HoverPlan,
  result: ExtractorResult,
  diff: DiffSnapshot,
  maxTokensPerFile: number,
  capMs?: number,
): ReviewViewHoverOldSide | undefined {
  const wanted = oldSideTargets(plan);
  if (wanted.length === 0) return undefined;
  const oldFileIdByPath = new Map<string, string>();
  for (const file of diff.files) if (file.oldPath) oldFileIdByPath.set(file.oldPath, file.fileId);
  const extracted = result.base?.files ?? {};
  const reasons: string[] = [];
  const missing: Array<{ path: string; reason: string }> = [];
  let covered = 0;
  let truncated = 0;
  for (const target of wanted) {
    const side = extracted[target.path];
    if (!side) {
      const reason =
        result.base?.unindexed?.find((entry) => entry.path === target.path)?.reason ??
        result.head.unindexed.find((entry) => entry.path === target.path)?.reason ??
        "没有删除行的类型信息";
      missing.push({ path: target.path, reason });
      continue;
    }
    covered += 1;
    if (side.tokens.length === 0) continue;
    const tokens = side.tokens.slice(0, maxTokensPerFile).map((token) => withDefFileId(token, oldFileIdByPath, "base"));
    if (side.truncated || side.tokens.length > maxTokensPerFile) truncated += 1;
    const symbols = symbolsReached(tokens, result.base?.symbols ?? {}, oldFileIdByPath, "base");
    const file = (files[target.fileId] ??= { tokens: [], diagnostics: [] });
    file.oldTokens = tokens;
    if (symbols) file.symbols = { ...file.symbols, ...symbols };
  }
  if (covered === 0) return { status: "unavailable", reason: missing[0]?.reason ?? "没有删除行的类型信息" };
  const skipped = result.base?.skipped;
  if (skipped && skipped.deleted > 0) reasons.push(`${capReached(capMs)}：只补全了部分删除行（${skipped.files.length} 个文件）`);
  if (missing.length > 0) reasons.push(`${missing.length} 个文件的删除行没有类型信息（${missing[0]!.reason}）`);
  if (truncated > 0) reasons.push(`单文件超过 ${maxTokensPerFile} 个标识符，删除行已截断`);
  return reasons.length > 0 ? { status: "partial", reason: reasons.join("；") } : { status: "ready" };
}

/** A further reason for the old side, after the byte cap dropped some of it. */
function withOldSideReason(oldSide: ReviewViewHoverOldSide, reason: string, index: ReviewViewHoverIndex, plan: HoverPlan): ReviewViewHoverOldSide {
  const left = oldSideTargets(plan).some((target) => index.files[target.fileId]?.oldTokens?.length);
  return { status: left ? "partial" : "unavailable", reason: [oldSide.reason, reason].filter(Boolean).join("；") };
}

/**
 * At most `max` of a file's tokens, position order kept. §18.8.17 tokens on
 * the diff's lines (`diff`) go first, so a cut takes only unchanged lines
 * unless the diff lines alone are over.
 */
function capFileTokens(
  tokens: ReviewViewHoverToken[],
  diff: ReadonlySet<number>,
  max: number,
): { tokens: ReviewViewHoverToken[]; diffCut: boolean; unchangedCut: boolean } {
  if (tokens.length <= max) return { tokens, diffCut: false, unchangedCut: false };
  const onDiff = tokens.filter((token) => diff.has(token.line));
  if (onDiff.length >= max) return { tokens: onDiff.slice(0, max), diffCut: onDiff.length > max, unchangedCut: onDiff.length < tokens.length };
  let room = max - onDiff.length;
  const kept = tokens.filter((token) => diff.has(token.line) || room-- > 0);
  return { tokens: kept, diffCut: false, unchangedCut: true };
}

/**
 * §18.8.17: past `maxBytes`, the unchanged lines' tokens (lines outside the
 * file's `HoverTarget.lines`) go first, a whole file's at a time, largest
 * first; each such file's `symbols` is cut to what its remaining tokens (and
 * `oldTokens`) reach. Returns the files and how many lost their unchanged lines.
 */
function capUnchangedBytes(
  index: ReviewViewHoverIndex,
  maxBytes: number,
  plan: HoverPlan,
  result: ExtractorResult,
  diff: DiffSnapshot,
): { files: Record<string, ReviewViewHoverFile>; dropped: number } {
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  let total = size(index);
  if (total <= maxBytes) return { files: index.files, dropped: 0 };
  const newIds = new Map<string, string>();
  const oldIds = new Map<string, string>();
  for (const file of diff.files) {
    if (file.newPath) newIds.set(file.newPath, file.fileId);
    if (file.oldPath) oldIds.set(file.oldPath, file.fileId);
  }
  const files = { ...index.files };
  const candidates = plan.targets
    .map((target) => {
      const file = files[target.fileId];
      if (!file) return undefined;
      const shown = new Set(target.lines);
      const unchanged = file.tokens.filter((token) => !shown.has(token.line));
      return unchanged.length > 0 ? { target, shown, bytes: size(unchanged) } : undefined;
    })
    .filter((entry) => entry !== undefined)
    .sort((a, b) => b.bytes - a.bytes);
  let dropped = 0;
  for (const { target, shown } of candidates) {
    if (total <= maxBytes) break;
    const before = files[target.fileId]!;
    const tokens = before.tokens.filter((token) => shown.has(token.line));
    const symbols = {
      ...symbolsReached(tokens, result.head.symbols ?? {}, newIds),
      ...(before.oldTokens ? symbolsReached(before.oldTokens, result.base?.symbols ?? {}, oldIds, "base") : {}),
    };
    const { symbols: _old, ...rest } = before;
    const after: ReviewViewHoverFile = { ...rest, tokens, ...(Object.keys(symbols).length > 0 ? { symbols } : {}) };
    total += size(after) - size(before);
    files[target.fileId] = after;
    dropped += 1;
  }
  return { files, dropped };
}

/**
 * §18.8.17 the unchanged lines' own status (`fullFile`), apart from `status`:
 * undefined with no indexed target; `unavailable` when no target has its
 * unchanged lines (an older extractor, all too long, all dropped by size).
 */
function unchangedSideOf(
  plan: HoverPlan,
  result: ExtractorResult,
  files: Record<string, ReviewViewHoverFile>,
  limits: { maxTokensPerFile: number; unchangedTruncated: number; bytesDropped: number; maxIndexBytes: number; capMs?: number | undefined },
): ReviewViewHoverFullFile | undefined {
  const indexed = plan.targets.filter((target) => result.head.files[target.path] && files[target.fileId]);
  if (indexed.length === 0) return undefined;
  if (!result.head.full) return { status: "unavailable", reason: "runner 镜像里的类型提取器是旧版本" };
  const omitted = new Map((result.head.unchangedOmitted ?? []).map((entry) => [entry.path, entry.reason]));
  const covered = indexed.filter((target) => !omitted.has(target.path)).length - limits.bytesDropped;
  const reasons: string[] = [];
  const byReason = new Map<string, number>();
  for (const target of indexed) {
    const reason = omitted.get(target.path);
    if (reason) byReason.set(reason, (byReason.get(reason) ?? 0) + 1);
  }
  for (const [reason, count] of byReason) reasons.push(`${count} 个文件${reason}，未改动行没有类型信息`);
  const skipped = result.head.skipped;
  if (skipped?.unchanged) reasons.push(`${capReached(limits.capMs)}：只补全了部分未改动行（${skipped.unchangedFiles?.length ?? 0} 个文件）`);
  if (limits.unchangedTruncated > 0) reasons.push(`单文件超过 ${limits.maxTokensPerFile} 个标识符，未改动行已截断`);
  if (limits.bytesDropped > 0) reasons.push(`索引超过 ${formatMegabytes(limits.maxIndexBytes)} 上限，${limits.bytesDropped} 个文件省略了未改动行的类型信息`);
  if (covered <= 0) return { status: "unavailable", reason: reasons.join("；") || "没有未改动行的类型信息" };
  return reasons.length > 0 ? { status: "partial", reason: reasons.join("；") } : { status: "ready" };
}

/**
 * §18.8.11: the TS / Vue extractor's answer and the Go one's, as one. Either
 * may be absent (no file of its language, or it failed and its files were
 * listed as unindexed by the caller).
 */
export function mergeExtractorResults(results: ExtractorResult[]): ExtractorResult {
  const merged: ExtractorResult = { head: { files: {}, diagnostics: [], unindexed: [] } };
  for (const result of results) {
    if (result.typescript) merged.typescript = result.typescript;
    if (result.vue) merged.vue = result.vue;
    if (result.go) merged.go = result.go;
    Object.assign(merged.head.files, result.head.files);
    merged.head.diagnostics.push(...result.head.diagnostics);
    if (result.head.unresolvedPackages?.length) (merged.head.unresolvedPackages ??= []).push(...result.head.unresolvedPackages);
    merged.head.unindexed.push(...result.head.unindexed);
    if (result.head.skipped) {
      const skipped = (merged.head.skipped ??= { added: 0, context: 0, files: [] });
      skipped.added += result.head.skipped.added;
      skipped.context += result.head.skipped.context;
      skipped.files.push(...result.head.skipped.files);
      if (result.head.skipped.lines) skipped.lines = { ...skipped.lines, ...result.head.skipped.lines };
      if (result.head.skipped.unchanged) {
        skipped.unchanged = (skipped.unchanged ?? 0) + result.head.skipped.unchanged;
        skipped.unchangedFiles = [...(skipped.unchangedFiles ?? []), ...(result.head.skipped.unchangedFiles ?? [])];
      }
    }
    if (result.head.full) merged.head.full = true;
    if (result.head.unchangedOmitted?.length) (merged.head.unchangedOmitted ??= []).push(...result.head.unchangedOmitted);
    if (result.head.notes?.length) (merged.head.notes ??= []).push(...result.head.notes);
    if (result.head.snippets) merged.head.snippets = { ...merged.head.snippets, ...result.head.snippets };
    mergeReferences(merged.head, result.head);
    // §18.8.12: without the table every head ref is dropped by `symbolsReached` and no type name drills.
    if (result.head.symbols) merged.head.symbols = { ...merged.head.symbols, ...result.head.symbols };
    if (result.head.symbolsCapped) merged.head.symbolsCapped = (merged.head.symbolsCapped ?? 0) + result.head.symbolsCapped;
    if (result.base) {
      const base = (merged.base ??= { diagnostics: [], failed: [] });
      if (result.base.typescript) base.typescript = result.base.typescript;
      base.diagnostics.push(...result.base.diagnostics);
      base.failed.push(...result.base.failed);
      if (result.base.files) base.files = { ...base.files, ...result.base.files };
      if (result.base.symbols) base.symbols = { ...base.symbols, ...result.base.symbols };
      if (result.base.skipped) {
        const skipped = (base.skipped ??= { deleted: 0, files: [] });
        skipped.deleted += result.base.skipped.deleted;
        skipped.files.push(...result.base.skipped.files);
        if (result.base.skipped.lines) skipped.lines = { ...skipped.lines, ...result.base.skipped.lines };
      }
      if (result.base.unindexed?.length) (base.unindexed ??= []).push(...result.base.unindexed);
    }
    if (result.timing) merged.timing = { ...merged.timing, ...result.timing };
  }
  return merged;
}

/**
 * §18.8.18 one result's references into another: a set found by either is
 * kept (the first one's when both have it) and is no longer skipped; scopes
 * are joined.
 */
function mergeReferences(into: ExtractorResult["head"], from: ExtractorResult["head"]): void {
  if (!from.references && !from.referencesSkipped && !from.referencesScope) return;
  const sets = { ...into.references };
  for (const [key, set] of Object.entries(from.references ?? {})) sets[key] ??= set;
  const skipped: Record<string, ReviewViewHoverReferenceSkip> = { ...into.referencesSkipped };
  for (const [key, reason] of Object.entries(from.referencesSkipped ?? {})) skipped[key] ??= reason;
  for (const key of Object.keys(sets)) delete skipped[key];
  into.references = sets;
  into.referencesSkipped = skipped;
  into.referencesScope = [...new Set([...(into.referencesScope ?? []), ...(from.referencesScope ?? [])])];
}

/**
 * §18.8.5 follow-up pass: what a first run's deadline left unasked
 * (`skipped.lines`), as the request of a second, hovers-only run — head
 * lines (added ones marked, so they still go first) and base deleted lines.
 * Undefined when nothing is left or the extractor predates `lines`.
 */
export function followUpTargets(
  result: ExtractorResult,
  targets: HoverTarget[],
): { head: Array<{ path: string; lines: number[]; added: number[] }>; base: Array<{ path: string; as: string; lines: number[] }> } | undefined {
  const headLines = result.head.skipped?.lines ?? {};
  const baseLines = result.base?.skipped?.lines ?? {};
  const head: Array<{ path: string; lines: number[]; added: number[] }> = [];
  const base: Array<{ path: string; as: string; lines: number[] }> = [];
  for (const target of targets) {
    const lines = headLines[target.path];
    if (lines?.length) {
      const added = new Set(target.addedLines);
      head.push({ path: target.path, lines, added: lines.filter((line) => added.has(line)) });
    }
    const deleted = baseLines[target.path];
    if (deleted?.length && target.oldPath) base.push({ path: target.oldPath, as: target.path, lines: deleted });
  }
  return head.length + base.length > 0 ? { head, base } : undefined;
}

/**
 * §18.8.5: a hovers-only follow-up run (`followUpTargets`) folded into the
 * first run's result. Tokens are unioned per file by position (the first
 * run's answer wins); symbol tables are joined (the follow-up's ids carry
 * their own prefix); snippets are keyed by their declaration, so joining is
 * enough. Diagnostics, unindexed files and timing stay the first run's. What
 * is still skipped is the follow-up's own report — unless it lost a file it
 * was asked for (a failure), when the first run's report stands.
 */
export function mergeFollowUpResult(
  first: ExtractorResult,
  followUp: ExtractorResult,
  asked: NonNullable<ReturnType<typeof followUpTargets>>,
  maxTokensPerFile: number,
): ExtractorResult {
  const addedOf = new Map(asked.head.map((file) => [file.path, new Set(file.added)]));
  const head = { ...first.head, files: unionFiles(first.head.files, followUp.head.files, maxTokensPerFile, addedOf) };
  if (followUp.head.symbols) head.symbols = { ...first.head.symbols, ...followUp.head.symbols };
  if (followUp.head.symbolsCapped) head.symbolsCapped = (first.head.symbolsCapped ?? 0) + followUp.head.symbolsCapped;
  if (followUp.head.snippets) head.snippets = { ...first.head.snippets, ...followUp.head.snippets };
  mergeReferences(head, followUp.head);
  if (asked.head.length > 0 && asked.head.every((file) => followUp.head.files[file.path])) {
    // §18.8.17 the follow-up asks diff lines only: the first run's unchanged-line count stands.
    const unchanged = first.head.skipped?.unchanged
      ? { unchanged: first.head.skipped.unchanged, unchangedFiles: first.head.skipped.unchangedFiles ?? [] }
      : undefined;
    if (followUp.head.skipped) head.skipped = { ...followUp.head.skipped, ...unchanged };
    else if (unchanged) head.skipped = { added: 0, context: 0, files: [], ...unchanged };
    else delete head.skipped;
  }
  const merged: ExtractorResult = { ...first, head };
  if (first.base && asked.base.length > 0) {
    const base = { ...first.base, files: unionFiles(first.base.files ?? {}, followUp.base?.files ?? {}, maxTokensPerFile, new Map()) };
    if (followUp.base?.symbols) base.symbols = { ...first.base.symbols, ...followUp.base.symbols };
    if (asked.base.every((file) => followUp.base?.files?.[file.as])) {
      if (followUp.base?.skipped) base.skipped = followUp.base.skipped;
      else delete base.skipped;
    }
    merged.base = base;
  }
  return merged;
}

/**
 * Per file, the first run's tokens plus the follow-up's new ones. Past
 * `maxTokens` (which `buildHoverIndex` cuts at in position order) the kept
 * set is chosen here, by priority: the first run's tokens, then the
 * follow-up's on added lines (`addedOf`), then the rest — so a merge never
 * pushes out what one pass alone would have kept.
 */
function unionFiles(
  first: Record<string, { tokens: ReviewViewHoverToken[]; truncated?: boolean; unchangedTruncated?: boolean }>,
  more: Record<string, { tokens: ReviewViewHoverToken[]; truncated?: boolean }>,
  maxTokens: number,
  addedOf: Map<string, Set<number>>,
): Record<string, { tokens: ReviewViewHoverToken[]; truncated?: boolean; unchangedTruncated?: boolean }> {
  const files = { ...first };
  for (const [path, extra] of Object.entries(more)) {
    const had = first[path] ?? { tokens: [] };
    const seen = new Set(had.tokens.map((token) => `${token.line}:${token.col}`));
    const added = addedOf.get(path) ?? new Set<number>();
    const fresh = extra.tokens.filter((token) => !seen.has(`${token.line}:${token.col}`));
    const ranked = [...had.tokens, ...fresh.filter((token) => added.has(token.line)), ...fresh.filter((token) => !added.has(token.line))];
    const tokens = ranked.slice(0, Math.max(maxTokens, had.tokens.length));
    tokens.sort((x, y) => x.line - y.line || x.col - y.col);
    const truncated = Boolean(had.truncated || extra.truncated) || ranked.length > tokens.length;
    files[path] = { tokens, ...(truncated ? { truncated: true } : {}), ...(had.unchangedTruncated ? { unchangedTruncated: true } : {}) };
  }
  return files;
}

/** 「达到 30 分钟上限」: the only thing that leaves identifiers unasked since §18.8.5's full-coverage run. */
function capReached(capMs: number | undefined): string {
  if (capMs === undefined) return "达到时间上限";
  return `达到 ${capMs >= 60_000 ? `${Math.round(capMs / 60_000)} 分钟` : `${Math.round(capMs / 1000)} 秒`}上限`;
}

function formatMegabytes(bytes: number): string {
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}

/**
 * The def's `fileId` when its path is a diff file's (new path for the head
 * side; old path, plus `side: "base"`, for the deleted lines of §18.8.15).
 */
function withDefFileId<T extends { def?: ReviewViewHoverToken["def"] }>(item: T, fileIds: Map<string, string>, side?: "base"): T {
  if (!item.def || item.def.external) return item;
  const fileId = fileIds.get(item.def.path);
  if (!fileId && !side) return item;
  return { ...item, def: { ...item.def, ...(fileId ? { fileId } : {}), ...(side ? { side } : {}) } };
}

/**
 * §18.8.12 a file's slice carries the symbols its tokens reach — through
 * their `refs`, then the symbols' own — so `GET …/files/:fileId` alone is
 * enough to drill. A ref to an id the table lacks is dropped (the name stays
 * plain); it is not turned into 「未解析」.
 */
export function symbolsReached(
  tokens: ReviewViewHoverToken[],
  table: Record<string, ReviewViewHoverSymbol>,
  fileIds: Map<string, string>,
  side?: "base",
): Record<string, ReviewViewHoverSymbol> | undefined {
  const reached: Record<string, ReviewViewHoverSymbol> = {};
  const known = (ref: { id?: string }) => ref.id === undefined || Boolean(table[ref.id]);
  const queue: Array<{ refs?: ReviewViewHoverToken["refs"] }> = [];
  for (const token of tokens) {
    if (token.refs) token.refs = token.refs.filter(known);
    queue.push(token);
  }
  while (queue.length > 0) {
    for (const ref of queue.shift()!.refs ?? []) {
      if (ref.id === undefined || reached[ref.id]) continue;
      const symbol = withDefFileId({ ...table[ref.id]! }, fileIds, side);
      if (symbol.refs) symbol.refs = symbol.refs.filter(known);
      reached[ref.id] = symbol;
      queue.push(symbol);
    }
  }
  return Object.keys(reached).length > 0 ? reached : undefined;
}

function toHoverDiagnostic(diagnostic: ExtractedDiagnostic, source: string): ReviewViewHoverDiagnostic {
  return {
    line: diagnostic.line,
    ...(diagnostic.col !== undefined ? { col: diagnostic.col } : {}),
    ...(diagnostic.len !== undefined ? { len: diagnostic.len } : {}),
    severity: diagnostic.severity,
    ...(diagnostic.code ? { code: diagnostic.code } : {}),
    message: diagnostic.message,
    source,
  };
}

/**
 * §18.8.3「上限」: drop whole files' tokens, largest first, until the JSON fits.
 * Diagnostics are kept — they are the smaller and the more important part.
 * Order: §18.8.18 the stored references go first, all of them; §18.8.15 the
 * deleted lines (their tokens and the base symbols `b…` only they reach) next; then §18.8.14 the dependency snippets, all of
 * them (the peek falls back to the signature); only then new-side files.
 */
function capIndexBytes(
  index: ReviewViewHoverIndex,
  maxBytes: number,
): { index: ReviewViewHoverIndex; dropped: number; truncated?: number; droppedSnippets: number; oldDropped: number } {
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  let total = size(index);
  if (total <= maxBytes) return { index, dropped: 0, droppedSnippets: 0, oldDropped: 0 };
  if (index.references && Object.keys(index.references.sets).length > 0) {
    // §18.8.18 auxiliary and the easiest to lose: every set goes (each recorded as `size_cap`) before anything else.
    const skipped = { ...index.references.skipped };
    for (const key of Object.keys(index.references.sets)) skipped[key] = "size_cap";
    index = { ...index, references: { ...index.references, sets: {}, skipped } };
    total = size(index);
    if (total <= maxBytes) return { index, dropped: 0, droppedSnippets: 0, oldDropped: 0 };
  }
  let files = { ...index.files };
  const baseSymbols = (file: ReviewViewHoverFile) => Object.fromEntries(Object.entries(file.symbols ?? {}).filter(([id]) => id.startsWith("b")));
  const byOldSize = Object.entries(files)
    .filter(([, file]) => file.oldTokens?.length)
    .map(([fileId, file]) => ({ fileId, bytes: size(file.oldTokens) + size(baseSymbols(file)) }))
    .sort((a, b) => b.bytes - a.bytes);
  let oldDropped = 0;
  for (const { fileId, bytes } of byOldSize) {
    if (total <= maxBytes) break;
    const { oldTokens: _dropped, symbols, ...rest } = files[fileId]!;
    const kept = Object.fromEntries(Object.entries(symbols ?? {}).filter(([id]) => !id.startsWith("b")));
    files[fileId] = { ...rest, ...(Object.keys(kept).length > 0 ? { symbols: kept } : {}) };
    total -= bytes;
    oldDropped += 1;
  }
  if (total <= maxBytes) return { index: { ...index, files }, dropped: 0, droppedSnippets: 0, oldDropped };
  let droppedSnippets = 0;
  if (index.snippets) {
    droppedSnippets = Object.keys(index.snippets).length;
    const { snippets: _dropped, ...rest } = index;
    files = withSnippetRefs(files, new Set());
    index = { ...rest, files };
    total = size(index);
    if (total <= maxBytes) return { index, dropped: 0, droppedSnippets, oldDropped };
  }
  const unindexed = [...index.unindexedFiles];
  const bySize = Object.entries(files)
    .map(([fileId, file]) => ({ fileId, bytes: size(file.tokens) + (file.symbols ? size(file.symbols) : 0) }))
    .sort((a, b) => b.bytes - a.bytes);
  let dropped = 0;
  let truncated = 0;
  for (const { fileId, bytes } of bySize) {
    if (total <= maxBytes) break;
    const file = files[fileId]!;
    const need = total - maxBytes;
    // §18.8.5 full coverage: a file larger than what must go keeps its first tokens (line order), only the tail goes.
    // Budgeted on the tokens alone; the loop below trims on until the whole index really fits.
    const kept = bytes > need ? keepWithin(file.tokens, size(file.tokens) - need) : 0;
    if (kept > 0) {
      let tokens = file.tokens.slice(0, kept);
      files[fileId] = { ...file, tokens, truncated: true };
      total = size({ ...index, files, unindexedFiles: unindexed });
      // The estimate leaves out the `truncated` flag: trim the tail until it really fits.
      while (total > maxBytes && tokens.length > 0) {
        tokens = tokens.slice(0, keepWithin(tokens, size(tokens) - (total - maxBytes)));
        files[fileId] = { ...file, tokens, truncated: true };
        total = size({ ...index, files, unindexedFiles: unindexed });
      }
      if (tokens.length > 0) {
        truncated += 1;
        continue;
      }
    }
    files[fileId] = { tokens: [], diagnostics: file.diagnostics };
    total -= bytes;
    dropped += 1;
    unindexed.push({ fileId, path: "", reason: "索引超过上限" });
  }
  return { index: { ...index, files, unindexedFiles: unindexed }, dropped, truncated, droppedSnippets, oldDropped };
}

/** How many of `tokens`, from the first, fit in `budget` JSON bytes (0 when none does). */
function keepWithin(tokens: ReviewViewHoverToken[], budget: number): number {
  let used = 2;
  for (let i = 0; i < tokens.length; i += 1) {
    used += Buffer.byteLength(JSON.stringify(tokens[i])) + 1;
    if (used > budget) return i;
  }
  return tokens.length;
}

/** Anything in a slice that may carry a `def`: new-side tokens, the parallel §18.8.15 `oldTokens`, reached symbols. */
type DefCarrier = { def?: ReviewViewHoverToken["def"] };

function defCarriersOf(file: ReviewViewHoverFile): DefCarrier[] {
  const oldTokens = (file as { oldTokens?: DefCarrier[] }).oldTokens;
  return [...file.tokens, ...(Array.isArray(oldTokens) ? oldTokens : []), ...Object.values(file.symbols ?? {})];
}

/**
 * §18.8.18 the references pass's sets in the extractor's (priority) order up
 * to `maxBytes`; the rest become `size_cap`. Undefined when the extractors
 * did not run the pass at all (an older runner image, or not asked).
 */
export function keptReferences(head: ExtractorResult["head"], maxBytes: number): ReviewViewHoverReferenceTable | undefined {
  if (!head.references && !head.referencesSkipped && !head.referencesScope) return undefined;
  const sets: Record<string, ReviewViewHoverReferenceSet> = {};
  const skipped: Record<string, ReviewViewHoverReferenceSkip> = { ...head.referencesSkipped };
  let bytes = 0;
  for (const [key, set] of Object.entries(head.references ?? {})) {
    const cost = Buffer.byteLength(key) + Buffer.byteLength(JSON.stringify(set));
    if (bytes + cost > maxBytes) {
      skipped[key] = "size_cap";
      continue;
    }
    bytes += cost;
    sets[key] = set;
    delete skipped[key];
  }
  return { sets, skipped, ...(head.referencesScope?.length ? { scope: [...new Set(head.referencesScope)] } : {}) };
}

/**
 * §18.8.14 the snippets the stored slices point at, in the extractor's order,
 * up to `maxBytes` (a snippet's JSON plus its key). The slices come back with
 * every `def.snippet` that no kept snippet answers removed, so none dangles.
 */
export function keptSnippets(
  files: Record<string, ReviewViewHoverFile>,
  table: Record<string, ReviewViewHoverSnippet>,
  maxBytes: number,
): { files: Record<string, ReviewViewHoverFile>; kept: Record<string, ReviewViewHoverSnippet>; overCap: number } {
  const referenced = new Set<string>();
  for (const file of Object.values(files)) {
    for (const carrier of defCarriersOf(file)) {
      if (carrier.def?.snippet !== undefined) referenced.add(carrier.def.snippet);
    }
  }
  const kept: Record<string, ReviewViewHoverSnippet> = {};
  let bytes = 0;
  let overCap = 0;
  for (const [key, snippet] of Object.entries(table)) {
    if (!referenced.has(key)) continue;
    const cost = Buffer.byteLength(key) + Buffer.byteLength(JSON.stringify(snippet));
    if (bytes + cost > maxBytes) {
      overCap += 1;
      continue;
    }
    bytes += cost;
    kept[key] = snippet;
  }
  return { files: withSnippetRefs(files, new Set(Object.keys(kept))), kept, overCap };
}

/** The slices with each `def.snippet` not in `keep` removed; untouched objects are reused. */
function withSnippetRefs(files: Record<string, ReviewViewHoverFile>, keep: Set<string>): Record<string, ReviewViewHoverFile> {
  const strip = <T extends DefCarrier>(item: T): T => {
    if (item.def?.snippet === undefined || keep.has(item.def.snippet)) return item;
    const { snippet: _gone, ...def } = item.def;
    return { ...item, def };
  };
  const out: Record<string, ReviewViewHoverFile> = {};
  for (const [fileId, file] of Object.entries(files)) {
    const next: ReviewViewHoverFile = { ...file, tokens: file.tokens.map(strip) };
    const oldTokens = (file as { oldTokens?: DefCarrier[] }).oldTokens;
    if (Array.isArray(oldTokens)) (next as { oldTokens?: DefCarrier[] }).oldTokens = oldTokens.map(strip);
    if (file.symbols) {
      next.symbols = Object.fromEntries(Object.entries(file.symbols).map(([id, symbol]) => [id, strip(symbol)]));
    }
    out[fileId] = next;
  }
  return out;
}

/** The unavailable index for a reason decided before or instead of extraction. */
export function unavailableHoverIndex(diff: Pick<DiffSnapshot, "headSha" | "baseSha">, reason: string, extra: Partial<ReviewViewHoverIndex> = {}): ReviewViewHoverIndex {
  return {
    headSha: diff.headSha,
    baseSha: diff.baseSha,
    status: "unavailable",
    unavailableReason: reason,
    source: {},
    files: {},
    unindexedFiles: [],
    newDiagnosticsOutsideDiff: 0,
    outsideDiffDiagnostics: [],
    ...extra,
  };
}

/** §18.8.3「视图主体只带…」: what `GET /api/review-views/:id` carries. */
export function hoverSummaryOf(index: ReviewViewHoverIndex, diff: Pick<DiffSnapshot, "files">): Omit<ReviewViewHoverSummary, "updatedAt"> {
  const pathOf = new Map(diff.files.map((file) => [file.fileId, file.newPath ?? file.oldPath ?? ""]));
  const order = new Map(diff.files.map((file, position) => [file.fileId, position]));
  const diagnostics: ReviewViewHoverDiagnosticRef[] = [];
  let inDiff = 0;
  for (const [fileId, file] of Object.entries(index.files).sort((a, b) => (order.get(a[0]) ?? 0) - (order.get(b[0]) ?? 0))) {
    inDiff += file.diagnostics.length;
    for (const diagnostic of file.diagnostics) {
      if (diagnostics.length < MAX_SUMMARY_DIAGNOSTICS) diagnostics.push({ ...diagnostic, fileId, path: pathOf.get(fileId) ?? "" });
    }
  }
  const unindexedFiles = index.unindexedFiles.map((file) => (file.path ? file : { ...file, path: pathOf.get(file.fileId) ?? "" }));
  return {
    status: index.status,
    ...(index.unavailableReason ? { reason: index.unavailableReason } : {}),
    source: index.source,
    headSha: index.headSha,
    newDiagnostics: inDiff + index.newDiagnosticsOutsideDiff,
    newDiagnosticsOutsideDiff: index.newDiagnosticsOutsideDiff,
    diagnostics,
    outsideDiffDiagnostics: index.outsideDiffDiagnostics,
    unindexedFiles,
    indexedFileIds: Object.entries(index.files)
      .filter(([, file]) => file.tokens.length > 0 || file.diagnostics.length > 0 || (file.oldTokens?.length ?? 0) > 0)
      .map(([fileId]) => fileId),
    ...(index.oldSide ? { oldSide: index.oldSide } : {}),
    ...(index.fullFile ? { fullFile: index.fullFile } : {}),
    ...(index.references ? { references: referenceSummaryOf(index.references) } : {}),
    ...(index.componentDocs ? { componentDocs: index.componentDocs } : {}),
  };
}

/** §18.8.18 the summary's line about the references pass. */
function referenceSummaryOf(table: ReviewViewHoverReferenceTable): NonNullable<ReviewViewHoverSummary["references"]> {
  const computed = Object.keys(table.sets).length;
  const left = Object.entries(table.skipped).filter(([, reason]) => reason !== "lib_global");
  if (left.length === 0) return { status: "ready", computed, skipped: 0 };
  const count = (reason: ReviewViewHoverReferenceSkip) => left.filter(([, why]) => why === reason).length;
  const parts = [
    count("budget") ? `${count("budget")} 个超出预算` : "",
    count("too_many") ? `${count("too_many")} 个用得太多未算完` : "",
    count("size_cap") ? `${count("size_cap")} 个超出大小上限` : "",
    count("error") ? `${count("error")} 个查询失败` : "",
  ].filter(Boolean);
  return { status: "partial", reason: `${left.length} 个定义没有预先计算引用（${parts.join("，")}）`, computed, skipped: left.length };
}

/** The pending summary written when computation starts, so the page knows to poll. */
export function pendingHoverSummary(diff: Pick<DiffSnapshot, "headSha">): Omit<ReviewViewHoverSummary, "updatedAt"> {
  return {
    status: "pending" satisfies ReviewViewHoverStatus,
    source: {},
    headSha: diff.headSha,
    newDiagnostics: 0,
    newDiagnosticsOutsideDiff: 0,
    diagnostics: [],
    outsideDiffDiagnostics: [],
    unindexedFiles: [],
    indexedFileIds: [],
  };
}

/** The reason the prepare stage stored before §18.8.5's backfill existed (「…下次生成可用」). */
const LEGACY_COLD_INSTALL = /^超时：首次安装依赖未在 \d+ 秒内完成，缓存预热中，下次生成可用$/;
/** The budget timeout stored before §18.8.5's backfill existed (the view ran out of its 60 s and wrote nothing more). */
const LEGACY_BUDGET_TIMEOUT = /^超时（\d+ 秒）$/;
/** Slack past a run's cap before a still-pending row counts as lost. */
export const HOVER_PENDING_GRACE_MS = 5 * 60_000;

/**
 * §18.8.5 what the API says of a stored summary, decided at read time:
 *
 *   - a `pending` row older than the run's cap (plus grace) lost its run to a
 *     server restart: it reads as `unavailable`, 「类型信息生成已中断」;
 *   - an index stored before the backfill existed carries the old
 *     「…缓存预热中，下次生成可用」: the cache is warm by now, so it points at
 *     「重新生成」 instead; its plain 「超时（60 秒）」 (out of budget past the
 *     install) does the same, since a run now goes on in the background.
 *
 * Nothing is written; 「重新生成」 replaces the row.
 */
export function presentHoverSummary(
  summary: ReviewViewHoverSummary,
  options: { now: Date; capMs: number; closed: boolean },
): ReviewViewHoverSummary {
  const regenerate = options.closed ? "" : "，点「重新生成」可获得类型信息";
  if (summary.status === "pending") {
    const age = options.now.getTime() - Date.parse(summary.updatedAt);
    if (!(age > options.capMs + HOVER_PENDING_GRACE_MS)) return summary;
    return { ...summary, status: "unavailable", reason: `类型信息生成已中断（服务重启）${regenerate}` };
  }
  if (summary.status === "unavailable" && summary.reason && LEGACY_COLD_INSTALL.test(summary.reason)) {
    return { ...summary, reason: `首次安装依赖超时：依赖缓存已在后台装好${regenerate}` };
  }
  if (summary.status === "unavailable" && summary.reason && LEGACY_BUDGET_TIMEOUT.test(summary.reason)) {
    return { ...summary, reason: `${summary.reason}：生成于后台回填上线之前，现在超出预算会在后台继续算完${regenerate}` };
  }
  return summary;
}
