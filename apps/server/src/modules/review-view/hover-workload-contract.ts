import { supportsBundledTypescriptHover } from "./hover-bundled.ts";
import type { HoverTarget } from "./hover-index.ts";

export const VIEW_HOVER_AUDIENCE = "dev-agent-substrate-view-hover-v1";
export const VIEW_HOVER_INPUT_MAX_BYTES = 1024 * 1024;
export const VIEW_HOVER_RESULT_MAX_BYTES = 9 * 1024 * 1024;

const sha = /^[a-f0-9]{40}$/;
const runId = /^[A-Za-z0-9_-]{1,128}$/;

export interface SubstrateViewHoverInput {
  runId: string;
  repositoryUrl: string;
  headSha: string;
  baseSha: string;
  targets: HoverTarget[];
  maxTokensPerFile: number;
  fullFileMaxLines: number;
  budgetMs: number;
}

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

export function parseSubstrateViewHoverInput(value: unknown, gitlabOrigin: string): SubstrateViewHoverInput | undefined {
  if (!object(value) || typeof value.runId !== "string" || !runId.test(value.runId) ||
      typeof value.repositoryUrl !== "string" || typeof value.headSha !== "string" || !sha.test(value.headSha) ||
      typeof value.baseSha !== "string" || !sha.test(value.baseSha) || !Array.isArray(value.targets) ||
      value.targets.length > 128 || !value.targets.every(target) || !supportsBundledTypescriptHover(value.targets) ||
      !integer(value.maxTokensPerFile, 1_000_000) || !integer(value.fullFileMaxLines, 100_000, 0) ||
      !integer(value.budgetMs, 300_000)) return undefined;
  const repository = URL.parse(value.repositoryUrl);
  if (!repository || repository.protocol !== "https:" || repository.origin !== gitlabOrigin ||
      repository.username || repository.password || repository.search || repository.hash || !repository.pathname.endsWith(".git")) return undefined;
  return { runId: value.runId, repositoryUrl: repository.href, headSha: value.headSha, baseSha: value.baseSha,
    targets: value.targets, maxTokensPerFile: value.maxTokensPerFile, fullFileMaxLines: value.fullFileMaxLines, budgetMs: value.budgetMs };
}
