/**
 * 按位置从 diff 快照取新侧的上下几行（consolidation-plan-2026-11「1.2 的 MR 拆分」M8a）。
 * 从 modules/project-profile/output-filter.ts 原样搬来（原名 anchoredSnippet，半径 SNIPPET_RADIUS 不变），
 * 下沉到内核：审查视图在写回前用它给出 DiffSnippetLookup（ports/review-lifecycle.ts），画像的输出侧过滤经平台拿到这个查询，
 * 两个模块都不互相引用。画像文件保留同名再导出。
 */
import type { DiffSnapshot } from "@ci-agent/shared";

/** How many lines either side of the finding's line go into the snippet. */
const SNIPPET_RADIUS = 2;

/** The new-side lines around `line` from the review view's diff snapshot, when it has them. */
export function anchoredSnippet(diff: Pick<DiffSnapshot, "files"> | undefined, path: string | undefined, line: number | undefined): string | undefined {
  if (!diff || !path || line === undefined) return undefined;
  const file = diff.files.find((candidate) => candidate.newPath === path || candidate.oldPath === path);
  if (!file) return undefined;
  const lines = file.hunks.flatMap((hunk) => hunk.lines ?? [])
    .filter((item) => item.newLine !== undefined && Math.abs(item.newLine - line) <= SNIPPET_RADIUS)
    .sort((a, b) => a.newLine! - b.newLine!);
  return lines.length > 0 ? lines.map((item) => item.text).join("\n") : undefined;
}
