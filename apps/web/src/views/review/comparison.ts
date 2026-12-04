import type { DiffSnapshot, ReviewViewCommit, ReviewViewDiffLineEntry, ReviewViewDiffLineMap, ReviewViewHoverSummary, ReviewViewViewerState } from "@ci-agent/shared";

/**
 * docs/design/review-view-design.md §19.3 on the console side: the file
 * view's version switch (「比较 [从] → [到]」), and 已看 across a comparison
 * diff and the full one. One 已看 state serves both: a comparison hunk is
 * seen when every full-diff line it maps to is; ticking it marks those lines,
 * and a full hunk whose every changed line is marked counts as seen.
 */

/** The `?from=&to=` (and `commit=`) of the file view; null is the full diff. */
export interface Comparison {
  fromSha: string;
  toSha: string;
  /** A single commit was picked (`from` is its first parent); only the labels differ. */
  commit: string | null;
}

export type ComparisonKind = "commit" | "range" | "since";

const SHA = /^[0-9a-f]{7,64}$/u;

/** The comparison the URL asks for, or null for the full diff (also when it names the full diff itself). */
export function comparisonOf(params: URLSearchParams, full: Pick<DiffSnapshot, "baseSha" | "headSha">): Comparison | null {
  const from = params.get("from");
  const to = params.get("to");
  if (!from || !to || !SHA.test(from) || !SHA.test(to) || from === to) return null;
  if (from === full.baseSha && to === full.headSha) return null;
  const commit = params.get("commit");
  return { fromSha: from, toSha: to, commit: commit && SHA.test(commit) && commit === to ? commit : null };
}

/** The file view's search for a comparison (null: the full diff); other parameters but `file` / `hunk` are kept. */
export function comparisonSearch(params: URLSearchParams, comparison: Comparison | null): string {
  const next = new URLSearchParams(params);
  for (const key of ["from", "to", "commit", "file", "hunk"]) next.delete(key);
  next.set("view", "files");
  if (comparison) {
    next.set("from", comparison.fromSha);
    next.set("to", comparison.toSha);
    if (comparison.commit) next.set("commit", comparison.commit);
  }
  return `?${next.toString()}`;
}

/** A file of a comparison: the file view's search keeping `from` / `to` (and `commit`). */
export function comparisonFileSearch(comparison: Comparison, fileId: string): string {
  const params = new URLSearchParams({ view: "files", from: comparison.fromSha, to: comparison.toSha });
  if (comparison.commit) params.set("commit", comparison.commit);
  params.set("file", fileId);
  return `?${params.toString()}`;
}

/** A single commit: from its first parent to it. */
export function commitComparison(commit: ReviewViewCommit): Comparison | null {
  return commit.parentSha ? { fromSha: commit.parentSha, toSha: commit.sha, commit: commit.sha } : null;
}

/** The commits a comparison spans (exclusive of `from`, inclusive of `to`), along the view's first-parent list. */
export function commitsBetween(commits: readonly ReviewViewCommit[], fromSha: string, toSha: string): ReviewViewCommit[] {
  const end = commits.findIndex((commit) => commit.sha === toSha);
  if (end < 0) return [];
  const start = commits.findIndex((commit) => commit.sha === fromSha);
  return commits.slice(start < 0 ? 0 : start + 1, end + 1);
}

/** The 「到」options: a commit not older than `from` (by position in the list). */
export function selectableTo(commits: readonly ReviewViewCommit[], fromSha: string, sha: string): boolean {
  const from = commits.findIndex((commit) => commit.sha === fromSha);
  const at = commits.findIndex((commit) => commit.sha === sha);
  return at >= 0 && at > from;
}

/** The 「从」options: a commit older than `to`. */
export function selectableFrom(commits: readonly ReviewViewCommit[], toSha: string, sha: string): boolean {
  const to = commits.findIndex((commit) => commit.sha === toSha);
  const at = commits.findIndex((commit) => commit.sha === sha);
  return at >= 0 && (to < 0 || at < to);
}

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

// ---------------------------------------------------------------------------
// 已看 across the two diffs
// ---------------------------------------------------------------------------

type SeenState = Pick<ReviewViewViewerState, "viewedHunkIds" | "seenLines">;

type MappedLine = { hunkId: string; index: number };

function isMapped(entry: ReviewViewDiffLineEntry): entry is MappedLine {
  return entry !== null && entry !== "undone";
}

/**
 * Comparison hunks with no line in the full diff, by why:
 * - `rewritten`: a later commit changed (some of) it again — only possible when `to` is not the head;
 * - `undone`: it only takes back an earlier commit of the MR, so it nets out of the full diff.
 * A comparison ending at the head has no later commit, so a null there (rows stored before
 * "undone" existed) is an undone line too.
 */
export function unmappedHunks(map: ReviewViewDiffLineMap, toIsHead: boolean): { rewritten: Set<string>; undone: Set<string> } {
  const rewritten = new Set<string>();
  const undone = new Set<string>();
  for (const [hunkId, entries] of Object.entries(map)) {
    if (entries.length === 0 || entries.some(isMapped)) continue;
    if (!toIsHead && entries.some((entry) => entry === null)) rewritten.add(hunkId);
    else undone.add(hunkId);
  }
  return { rewritten, undone };
}

function lineSeen(state: SeenState, viewed: ReadonlySet<string>, hunkId: string, index: number): boolean {
  return viewed.has(hunkId) || Boolean(state.seenLines?.[hunkId]?.includes(index));
}

/** The comparison hunks counted as seen: every line they map to is seen. Rewritten and undone ones never are. */
export function comparisonViewed(map: ReviewViewDiffLineMap, state: SeenState): Set<string> {
  const viewed = new Set(state.viewedHunkIds);
  const seen = new Set<string>();
  for (const [hunkId, entries] of Object.entries(map)) {
    const mapped = entries.filter(isMapped);
    if (mapped.length > 0 && mapped.every((entry) => lineSeen(state, viewed, entry.hunkId, entry.index))) seen.add(hunkId);
  }
  return seen;
}

/**
 * (Un)ticks comparison hunks: their mapped lines are marked (or unmarked) in
 * `seenLines`; a full hunk whose `changedLines` are all marked moves to
 * `viewedHunkIds`, and unticking one of its lines moves it back with the
 * rest of its lines still marked.
 */
export function applyComparisonViewed(
  state: SeenState,
  map: ReviewViewDiffLineMap,
  hunkIds: readonly string[],
  seen: boolean,
  changedLines: (fullHunkId: string) => number,
): Required<SeenState> {
  const viewed = new Set(state.viewedHunkIds);
  const lines = new Map<string, Set<number>>(Object.entries(state.seenLines ?? {}).map(([hunkId, indexes]) => [hunkId, new Set(indexes)]));
  const touched = new Set<string>();
  for (const hunkId of hunkIds) {
    for (const entry of map[hunkId] ?? []) {
      if (!isMapped(entry)) continue;
      touched.add(entry.hunkId);
      if (seen) {
        if (viewed.has(entry.hunkId)) continue;
        const marked = lines.get(entry.hunkId) ?? new Set<number>();
        marked.add(entry.index);
        lines.set(entry.hunkId, marked);
      } else {
        if (viewed.has(entry.hunkId)) {
          viewed.delete(entry.hunkId);
          lines.set(entry.hunkId, new Set(Array.from({ length: changedLines(entry.hunkId) }, (_, index) => index)));
        }
        lines.get(entry.hunkId)?.delete(entry.index);
      }
    }
  }
  for (const hunkId of touched) {
    const marked = lines.get(hunkId);
    const total = changedLines(hunkId);
    if (seen && marked && total > 0 && marked.size >= total) {
      viewed.add(hunkId);
      lines.delete(hunkId);
    } else if (marked && marked.size === 0) {
      lines.delete(hunkId);
    }
  }
  const seenLines: Record<string, number[]> = {};
  for (const [hunkId, marked] of lines) {
    if (marked.size > 0 && !viewed.has(hunkId)) seenLines[hunkId] = [...marked].sort((a, b) => a - b);
  }
  return { viewedHunkIds: [...viewed], seenLines };
}

/** Full-diff hunks seen in part (from a comparison): 「已看 3/7 行」. */
export function partlySeen(state: SeenState, changedLines: (fullHunkId: string) => number): Map<string, { seen: number; total: number }> {
  const viewed = new Set(state.viewedHunkIds);
  const partly = new Map<string, { seen: number; total: number }>();
  for (const [hunkId, indexes] of Object.entries(state.seenLines ?? {})) {
    const total = changedLines(hunkId);
    if (viewed.has(hunkId) || indexes.length === 0 || total === 0) continue;
    partly.set(hunkId, { seen: Math.min(indexes.length, total), total });
  }
  return partly;
}

/**
 * §19.3.5 the view's hover summary in a comparison's file ids: a comparison
 * file the index has (the view's file of the same path) and that shares a
 * side with the view gets its slice; the rest have none. Diagnostics lists
 * name the full diff's files, so they are left out.
 */
export function comparisonHoverSummary(summary: ReviewViewHoverSummary | undefined, comparison: DiffSnapshot, full: DiffSnapshot): ReviewViewHoverSummary | undefined {
  if (!summary) return undefined;
  const fullIdOf = new Map(full.files.map((file) => [file.newPath ?? file.oldPath ?? "", file.fileId]));
  const toComparison = new Map<string, string>();
  for (const file of comparison.files) {
    if (!file.newSameAsHead && !file.oldSameAsBase) continue;
    const fullId = fullIdOf.get(file.newPath ?? file.oldPath ?? "");
    if (fullId) toComparison.set(fullId, file.fileId);
  }
  const mapIds = (ids: readonly string[] | undefined) => (ids ?? []).flatMap((id) => (toComparison.has(id) ? [toComparison.get(id)!] : []));
  return {
    ...summary,
    indexedFileIds: mapIds(summary.indexedFileIds),
    ...(summary.finalFileIds ? { finalFileIds: mapIds(summary.finalFileIds) } : {}),
    ...(summary.diffFinalFileIds ? { diffFinalFileIds: mapIds(summary.diffFinalFileIds) } : {}),
    unindexedFiles: [],
    diagnostics: [],
    outsideDiffDiagnostics: [],
  };
}

/** §19.3.4 the seen lines left once whole hunks were (un)ticked on the full diff: those hunks are settled. */
export function withoutHunks(seenLines: Record<string, number[]>, hunkIds: readonly string[]): Record<string, number[]> {
  if (!hunkIds.some((hunkId) => hunkId in seenLines)) return seenLines;
  const next = { ...seenLines };
  for (const hunkId of hunkIds) delete next[hunkId];
  return next;
}
