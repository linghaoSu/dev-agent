import type { DiffSnapshot, ReviewViewDiffLineMap } from "@ci-agent/shared";
import { changedLinesOf, isComparableSha, type ReviewViewComparisonOptions } from "../../review-view-comparison.ts";

export const VIEW_DIFF_AUDIENCE = "dev-agent-substrate-view-diff-v1";
export const VIEW_DIFF_BODY_MAX_BYTES = 16 * 1024 * 1024;
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const runId = /^[A-Za-z0-9_-]{1,128}$/;

export interface SubstrateViewDiffInput {
  runId: string;
  repositoryUrl: string;
  fromSha: string;
  toSha: string;
  full: DiffSnapshot;
  options?: ReviewViewComparisonOptions;
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function fullSha(value: unknown): value is string {
  return typeof value === "string" && sha.test(value);
}

function diffSnapshot(value: unknown): value is DiffSnapshot {
  return object(value) && [value.baseSha, value.startSha, value.headSha].every(fullSha)
    && typeof value.truncated === "boolean" && Array.isArray(value.files) && value.files.every(file =>
      object(file) && Array.isArray(file.hunks) && file.hunks.every(hunk =>
        object(hunk) && typeof hunk.hunkId === "string" && (hunk.lines === undefined ||
          (Array.isArray(hunk.lines) && hunk.lines.every(line =>
            object(line) && (line.kind === "add" || line.kind === "del" || line.kind === "context")
              && typeof line.text === "string")))));
}

export function parseSubstrateViewDiffInput(value: unknown, repositoryOrigin: string): SubstrateViewDiffInput | undefined {
  if (!object(value) || typeof value.runId !== "string" || !runId.test(value.runId)
    || typeof value.repositoryUrl !== "string" || !fullSha(value.fromSha) || !fullSha(value.toSha)
    || !diffSnapshot(value.full)) return undefined;
  const repository = URL.parse(value.repositoryUrl);
  if (!repository || repository.protocol !== "https:" || repository.origin !== repositoryOrigin
    || repository.username || repository.password || repository.search || repository.hash || !repository.pathname.endsWith(".git")) return undefined;
  if ((value.full.commits !== undefined && (!Array.isArray(value.full.commits) || value.full.commits.some(commit =>
    !object(commit) || !fullSha(commit.sha) || (commit.parentSha !== null && !fullSha(commit.parentSha)))))
    || (value.full.lineage !== undefined &&
      (!Array.isArray(value.full.lineage?.heads) || !value.full.lineage.heads.every(fullSha)))) return undefined;
  if (!isComparableSha(value.full, value.fromSha) || !isComparableSha(value.full, value.toSha)) return undefined;
  return { runId: value.runId, repositoryUrl: repository.href, fromSha: value.fromSha, toSha: value.toSha, full: value.full,
    ...(object(value.options) ? { options: value.options as SubstrateViewDiffInput["options"] } : {}) };
}

export function parseSubstrateViewDiffResult(value: unknown, input: SubstrateViewDiffInput) {
  if (!object(value) || value.headSha !== input.full.headSha || value.fromSha !== input.fromSha || value.toSha !== input.toSha) {
    return undefined;
  }
  if (value.status === "failed") return { status: "failed" } as const;
  if (value.status !== "ready" || !diffSnapshot(value.diff) || value.diff.baseSha !== input.fromSha
    || value.diff.startSha !== input.fromSha || value.diff.headSha !== input.toSha || !object(value.map)) return undefined;
  const targets = new Map(input.full.files.flatMap(file => file.hunks.map(hunk => [hunk.hunkId, changedLinesOf(hunk).length] as const)));
  const source = value.diff.files.flatMap(file => file.hunks);
  const map = value.map;
  if (source.length !== Object.keys(map).length || source.some(hunk => {
    const entries = map[hunk.hunkId];
    return !Array.isArray(entries) || entries.length !== changedLinesOf(hunk).length || entries.some(entry =>
      entry !== null && entry !== "undone" && (!object(entry) || typeof entry.hunkId !== "string"
        || typeof entry.index !== "number" || !Number.isSafeInteger(entry.index) || entry.index < 0
        || entry.index >= (targets.get(entry.hunkId) ?? 0)));
  })) return undefined;
  return { status: "ready", diff: value.diff, map: value.map as ReviewViewDiffLineMap } as const;
}
