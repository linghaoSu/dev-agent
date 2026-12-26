/** Wire boundaries shared by the native extractor and its authenticated transport. */
export const VIEW_HOVER_AUDIENCE = "dev-agent-substrate-view-hover-v1";
export const VIEW_HOVER_INPUT_MAX_BYTES = 1024 * 1024;
export const VIEW_HOVER_RESULT_MAX_BYTES = 9 * 1024 * 1024;

export interface NativeHoverTarget {
  fileId: string;
  path: string;
  oldPath: string | null;
  lines: number[];
  addedLines: number[];
  deletedLines: number[];
}

export interface NativeReferenceLimits {
  budgetMs: number;
  maxSymbols: number;
  maxPerSymbol: number;
  maxPackages: number;
}

export interface SubstrateViewHoverInput {
  references?: NativeReferenceLimits;
  runId: string;
  repositoryUrl: string;
  headSha: string;
  baseSha: string;
  targets: NativeHoverTarget[];
  preparedCache?: { language: "go" | "vue"; startSha: string; dependencyDigest: string };
  maxTokensPerFile: number;
  fullFileMaxLines: number;
  budgetMs: number;
}

export type NativeHoverOutcome = { status: "ready"; result: unknown }
  | { status: "failed" }
  | { status: "workspace-dependencies-required"; vueFailure?: VueDependencyFailure };

export interface NativeHoverProtocol {
  composeMixed(lanes: Readonly<Record<"go" | "vue" | "ts", NativeViewHoverPort>>): NativeViewHoverPort;
  parseInput(value: unknown, gitlabOrigin: string): SubstrateViewHoverInput | undefined;
  parseResult(value: unknown, input: SubstrateViewHoverInput): NativeHoverOutcome | undefined;
}

export interface SubstrateViewPrewarmInput {
  mode: "prewarm";
  language: "vue" | "go";
  runId: string;
  repositoryUrl: string;
  headSha: string;
  baseSha: string;
  startSha: string;
  budgetMs: number;
}
export const vueWarmReasons = ["inspect", "cache", "timeout", "space", "lockfile", "registry", "install", "process", "cleanup"] as const;
const vueHoverReasons = [...vueWarmReasons, "offline-miss"] as const;
export type VueWarmReason = typeof vueHoverReasons[number];
type VueDependencyFailure = `${"head" | "base"}-${VueWarmReason}`;

export function isVueDependencyFailure(value: unknown, phase: "prewarm" | "hover"): value is VueDependencyFailure {
  const reasons = phase === "prewarm" ? vueWarmReasons : vueHoverReasons;
  return reasons.some(reason => value === "head-" + reason || value === "base-" + reason);
}

export interface SubstrateViewPrewarmResult {
  /** Local aggregation only. A review store is independent of the hover cache. */
  reviewStoreFailure?: "unconfirmed" | "failed" | VueDependencyFailure;
  vueFailure?: VueDependencyFailure;
  status: "prewarmed" | "partial" | "failed";
  preparedRoots: number;
  dependencyDigest?: string;
  cachePublished?: true;
}
const sha = /^[a-f0-9]{40}$/;
const runIdPattern = /^view-prewarm-[a-f0-9]{40}$/;
export function parseSubstrateViewPrewarmInput(value: unknown, repositoryOrigin: string): SubstrateViewPrewarmInput | undefined {
  if (!value || typeof value !== "object") return undefined;
  const input = value as SubstrateViewPrewarmInput;
  if (input.mode !== "prewarm" || (input.language !== "go" && input.language !== "vue")
    || typeof input.runId !== "string" || !runIdPattern.test(input.runId)
    || ![input.headSha, input.baseSha, input.startSha].every(value => typeof value === "string" && sha.test(value))
    || !Number.isSafeInteger(input.budgetMs) || input.budgetMs < 1000 || input.budgetMs > 300_000
    || typeof input.repositoryUrl !== "string" || input.repositoryUrl.length > 2048) return undefined;
  const url = URL.parse(input.repositoryUrl);
  if (!url || url.protocol !== "https:" || url.origin !== repositoryOrigin || !url.pathname.endsWith(".git")
    || url.username || url.password || url.search || url.hash) return undefined;
  const { mode, language, runId, headSha, baseSha, startSha, budgetMs } = input;
  return { mode, language, runId, repositoryUrl: url.href, headSha, baseSha, startSha, budgetMs };
}

export interface NativeViewHoverPort {
  readonly language?: "ts" | "go" | "vue" | "mixed";
  supportsTargets?(targets: readonly NativeHoverTarget[]): boolean;
  runReviewStorePrewarm?: NativeViewHoverPort["runPrewarm"];
  runPrewarm?(context: import("./task-handler.ts").TaskExecutionContext,
    input: { baseSha: string; startSha: string; budgetMs: number }): Promise<SubstrateViewPrewarmResult>;
  supports(task: import("@ci-agent/shared").Task): boolean;
  run(context: import("./task-handler.ts").TaskExecutionContext, input: {
    diff: import("@ci-agent/shared").DiffSnapshot;
    targets: readonly NativeHoverTarget[];
    references?: NativeReferenceLimits;
    maxTokensPerFile: number;
    fullFileMaxLines: number;
    budgetMs: number;
  }): Promise<NativeHoverOutcome>;
}
