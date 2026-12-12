import type { DiffFile, DiffSnapshot, EffectiveReviewViewIgnoreRule } from "@ci-agent/shared";

export interface ReviewViewComparisonOptions {
  maxFileLines?: number;
  generatedGlobs?: string[];
  triviaExtensions?: readonly string[];
  triviaMaxFileBytes?: number;
  ignoreRules?: readonly EffectiveReviewViewIgnoreRule[];
}

/** The changed lines (add / del) of a hunk, in order; context lines left out. */
export function changedLinesOf(hunk: DiffFile["hunks"][number]): NonNullable<DiffFile["hunks"][number]["lines"]> {
  return (hunk.lines ?? []).filter((line) => line.kind !== "context");
}

/**
 * §19.3.3 whether `sha` may be an end of a comparison of this view: its base
 * or head, one of its commits or a commit's first parent.
 */
export function isComparableSha(full: DiffSnapshot, sha: string): boolean {
  if (sha === full.baseSha || sha === full.headSha || sha === full.startSha) return true;
  // §19.5.2「自上次查看以来」starts at an earlier version's head.
  if (full.lineage?.heads.includes(sha)) return true;
  return (full.commits ?? []).some((commit) => commit.sha === sha || commit.parentSha === sha);
}
