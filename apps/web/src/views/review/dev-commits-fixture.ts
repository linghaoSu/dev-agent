/**
 * Dev-only §19.3 data for `/reviews/sample*`: a made-up commit list over a
 * sample's real diff (each commit takes a slice of its files), and the
 * comparison diffs a backend serves for it. The first file's first hunk is
 * rewritten by the last commit, so a comparison that stops before it shows
 * 「已被后续提交改写」. The first read of a comparison answers PENDING, the
 * next READY, so the page's「正在计算」state shows too.
 */

import { comparisonCommentRuns } from "@ci-agent/shared";
import type { DiffFile, DiffSnapshot, ReviewViewCommit, ReviewViewDiffLineMap, ReviewViewDiffResponse, ReviewViewFileResponse } from "@ci-agent/shared";

const TITLES = [
  "feat: 平台管理端作用域权限 store",
  "feat: 管理端路由守卫与可访问的默认页",
  "Merge branch 'main' into feature",
  "feat: 文件存储详情页按权限隐藏操作",
  "refactor: 权限 store 改为按作用域缓存",
  "fix: 默认路由在没有任何权限时回到 403 页",
];
const AUTHORS = ["韩梅梅", "韩梅梅", "李雷", "韩梅梅", "李雷", "李雷"];

function fakeSha(seed: string, index: number): string {
  let hash = 2166136261;
  for (const char of `${seed}:${index}`) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
  return (hash.toString(16).padStart(8, "0").repeat(5)).slice(0, 40);
}

/** Which full-diff files each commit touches: an even split, the last commit touching the first file again. */
function slices(diff: DiffSnapshot): string[][] {
  const ids = diff.files.filter((file) => !file.binary).map((file) => file.fileId);
  const count = TITLES.length - 1;
  const size = Math.max(1, Math.ceil(ids.length / count));
  const parts = Array.from({ length: count }, (_, index) => ids.slice(index * size, (index + 1) * size));
  return [...parts.slice(0, -1), [...(parts.at(-1) ?? []), ...(ids[0] ? [ids[0]] : [])]];
}

export function devCommits(diff: DiffSnapshot): ReviewViewCommit[] {
  const parts = slices(diff);
  const shas = TITLES.map((_, index) => (index === TITLES.length - 1 ? diff.headSha : fakeSha(diff.headSha, index)));
  const now = Date.parse("2026-11-12T10:00:00Z");
  return TITLES.map((title, index) => {
    const files = diff.files.filter((file) => parts[index]?.includes(file.fileId));
    return {
      sha: shas[index]!,
      parentSha: index === 0 ? diff.baseSha : shas[index - 1]!,
      title,
      authorName: AUTHORS[index]!,
      authoredAt: new Date(now - (TITLES.length - index) * 47 * 60_000).toISOString(),
      additions: files.reduce((sum, file) => sum + file.additions, 0),
      deletions: files.reduce((sum, file) => sum + file.deletions, 0),
      files: files.length,
      merge: title.startsWith("Merge"),
    };
  });
}

export function withDevCommits(diff: DiffSnapshot | undefined): void {
  if (diff && diff.files.length > 0 && !diff.commits) diff.commits = devCommits(diff);
}

function changed(hunk: DiffFile["hunks"][number]) {
  return (hunk.lines ?? []).filter((line) => line.kind !== "context");
}

/** The comparison of two of the sample's versions, built from the full diff's own hunks. */
export function devComparison(full: DiffSnapshot, fromSha: string, toSha: string): ReviewViewDiffResponse {
  const commits = full.commits ?? devCommits(full);
  const parts = slices(full);
  const from = fromSha === full.baseSha ? -1 : commits.findIndex((commit) => commit.sha === fromSha);
  const to = commits.findIndex((commit) => commit.sha === toSha);
  if (to < 0 || to <= from) return { status: "FAILED", error: "演示数据里没有这个对比" };
  const touched = new Set(parts.slice(from + 1, to + 1).flat());
  const reachesLast = to === commits.length - 1;
  const firstFile = full.files[0]?.fileId;
  const files = full.files.filter((file) => touched.has(file.fileId)).map((file, position) => ({
    ...structuredClone(file),
    fileId: `f${position + 1}`,
    hunks: file.hunks.map((hunk, index) => ({ ...structuredClone(hunk), hunkId: `f${position + 1}.h${index + 1}` })),
    newSameAsHead: reachesLast || file.fileId !== firstFile,
    oldSameAsBase: from < 0,
  }));
  const map: ReviewViewDiffLineMap = {};
  const changedLines: Record<string, number> = {};
  files.forEach((file, position) => {
    const original = full.files.find((candidate) => touched.has(candidate.fileId) && (candidate.newPath ?? candidate.oldPath) === (file.newPath ?? file.oldPath))!;
    file.hunks.forEach((hunk, index) => {
      const source = original.hunks[index]!;
      changedLines[source.hunkId] = changed(source).length;
      // The last commit rewrote the first file's first hunk: before it, those lines are not in the full diff.
      const rewritten = !reachesLast && original.fileId === firstFile && index === 0;
      map[hunk.hunkId] = changed(source).map((_, line) => (rewritten ? null : { hunkId: source.hunkId, index: line }));
    });
    void position;
  });
  const diff: DiffSnapshot = { baseSha: fromSha, startSha: fromSha, headSha: toSha, truncated: false, files };
  return { status: "READY", fromSha, toSha, diff, map, changedLines, commentRuns: comparisonCommentRuns(full, diff, map) };
}

export function devComparisonFile(comparison: ReviewViewDiffResponse, fileId: string): ReviewViewFileResponse | undefined {
  if (comparison.status !== "READY") return undefined;
  const file = comparison.diff.files.find((candidate) => candidate.fileId === fileId);
  return file ? { fileId, hunks: structuredClone(file.hunks) } : undefined;
}
