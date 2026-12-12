import { MAX_RESULT_BYTES, parseBundledHoverSnapshotResult, supportsBundledTypescriptHover } from "./hover-bundled.ts";
import { isTypescriptPath, isVuePath, type HoverTarget } from "./hover-index.ts";
import type { SubstrateViewHoverInput } from "../../ports/review-view-hover.ts";

const sha = /^[a-f0-9]{40}$/;
const runId = /^[A-Za-z0-9_-]{1,128}$/;

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function integer(value: unknown, maximum: number, minimum = 1): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

function relativePath(value: unknown): value is string {
  return typeof value === "string" && value.length < 4096 && !/[\x00-\x1f\x7f\\]/.test(value) &&
    value.split("/").every(segment => segment && segment !== "." && segment !== ".." && segment !== ".git");
}

function lines(value: unknown): value is number[] {
  return Array.isArray(value) && value.length <= 10_000 &&
    value.every((line, index) => integer(line, 10_000_000) && (index === 0 || line > value[index - 1]));
}

function target(value: unknown): value is HoverTarget {
  return object(value) && typeof value.fileId === "string" && value.fileId.length > 0 && value.fileId.length <= 128
    && relativePath(value.path) && (value.oldPath === null || relativePath(value.oldPath))
    && lines(value.lines) && lines(value.addedLines) && lines(value.deletedLines);
}

export function supportsGoHover(targets: readonly Pick<HoverTarget, "path" | "oldPath">[]): boolean {
  return targets.length > 0 && targets.every(target => target.path.endsWith(".go") && (!target.oldPath || target.oldPath.endsWith(".go")));
}

export function supportsNativeVueWorkspace(targets: readonly Pick<HoverTarget, "path" | "oldPath">[]): boolean {
  const paths = targets.flatMap(target => [target.path, ...(target.oldPath ? [target.oldPath] : [])]);
  return paths.some(isVuePath) && paths.every(path => isVuePath(path) || isTypescriptPath(path));
}

export function parseSubstrateViewHoverInput(value: unknown, gitlabOrigin: string,
  supports: (targets: readonly HoverTarget[]) => boolean = supportsBundledTypescriptHover): SubstrateViewHoverInput | undefined {
  if (!object(value) || typeof value.runId !== "string" || !runId.test(value.runId) ||
      typeof value.repositoryUrl !== "string" || typeof value.headSha !== "string" || !sha.test(value.headSha) ||
      typeof value.baseSha !== "string" || !sha.test(value.baseSha) || !Array.isArray(value.targets) ||
      value.targets.length > 128 || !value.targets.every(target) || !supports(value.targets) ||
      !integer(value.maxTokensPerFile, 1_000_000) || !integer(value.fullFileMaxLines, 100_000, 0) ||
      !integer(value.budgetMs, 300_000)) return undefined;
  const repository = URL.parse(value.repositoryUrl);
  if (!repository || repository.protocol !== "https:" || repository.origin !== gitlabOrigin ||
      repository.username || repository.password || repository.search || repository.hash || !repository.pathname.endsWith(".git")) return undefined;
  let references: SubstrateViewHoverInput["references"];
  if (value.references !== undefined) {
    if (!object(value.references)) return undefined;
    const { budgetMs, maxSymbols, maxPerSymbol, maxPackages } = value.references;
    if (!integer(budgetMs, Number.MAX_SAFE_INTEGER) || !integer(maxSymbols, Number.MAX_SAFE_INTEGER)
      || !integer(maxPerSymbol, Number.MAX_SAFE_INTEGER) || !integer(maxPackages, Number.MAX_SAFE_INTEGER)) return undefined;
    references = { budgetMs: Math.min(budgetMs, value.budgetMs), maxSymbols, maxPerSymbol, maxPackages };
  }
  let preparedCache: SubstrateViewHoverInput["preparedCache"];
  const cache = value.preparedCache;
  if (cache !== undefined) {
    if (!object(cache) || (cache.language !== "go" && cache.language !== "vue")
      || !(cache.language === "go" ? supportsGoHover(value.targets) : supportsNativeVueWorkspace(value.targets))
      || typeof cache.startSha !== "string" || !sha.test(cache.startSha)
      || typeof cache.dependencyDigest !== "string" || !/^[a-f0-9]{64}$/.test(cache.dependencyDigest)) return undefined;
    preparedCache = { language: cache.language, startSha: cache.startSha, dependencyDigest: cache.dependencyDigest };
  }
  return { runId: value.runId, repositoryUrl: repository.href, headSha: value.headSha, baseSha: value.baseSha,
    ...(preparedCache && { preparedCache }), ...(references && { references }),
    targets: value.targets, maxTokensPerFile: value.maxTokensPerFile, fullFileMaxLines: value.fullFileMaxLines, budgetMs: value.budgetMs };
}

export function parseSubstrateViewHoverResult(value: unknown, input: SubstrateViewHoverInput) {
  if (!object(value) || value.headSha !== input.headSha || value.baseSha !== input.baseSha) return undefined;
  if (value.status === "failed" || value.status === "workspace-dependencies-required") return { status: value.status } as const;
  if (value.status !== "ready" || !object(value.result)) return undefined;
  const paths = new Set(input.targets.map(target => target.path));
  const { head } = value.result;
  if (!object(head) || !object(head.files) || Object.keys(head.files).some(path => !paths.has(path))) return undefined;
  try {
    const bytes = Buffer.from(JSON.stringify(value.result));
    if (bytes.byteLength > MAX_RESULT_BYTES) return undefined;
    if (supportsGoHover(input.targets)) {
      const { go, base } = value.result;
      if (go !== undefined && (!object(go) || typeof go.version !== "string" || !/^go1\.\d+(?:\.\d+|(?:beta|rc)\d+)?$/.test(go.version))) return undefined;
      if (!Array.isArray(head.diagnostics) || !Array.isArray(head.unindexed)
        || (base !== undefined && (!object(base) || !Array.isArray(base.diagnostics) || !Array.isArray(base.failed)))) return undefined;
      return { status: "ready", result: value.result } as const;
    }
    if (supportsNativeVueWorkspace(input.targets)) {
      const { vue, typescript, base } = value.result;
      if (!object(vue) || typeof vue.version !== "string" || vue.version.length > 32
        || !object(typescript) || typescript.from !== "bundled" || typeof typescript.version !== "string"
        || !Array.isArray(head.diagnostics) || !Array.isArray(head.unindexed)
        || (base !== undefined && (!object(base) || !Array.isArray(base.diagnostics)))) return undefined;
      return { status: "ready", result: value.result } as const;
    }
    return { status: "ready", result: parseBundledHoverSnapshotResult(bytes, input.targets.some(target => target.oldPath !== null)) } as const;
  } catch { return undefined; }
}
