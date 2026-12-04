import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";

import type { DiffFile, DiffSnapshot, ReviewViewCommit, ReviewViewDiffLineMap } from "@ci-agent/shared";

import { computeDiffSnapshot, type ComputeDiffSnapshotInput } from "./diff.ts";
import { gitLineMapper, type LineMapper } from "./incremental.ts";

const execFileAsync = promisify(execFileCallback);

/**
 * docs/design/review-view-design.md §19.3: the MR's commits and the
 * comparison diffs of a view — a single commit, or any two versions — with
 * each changed line mapped to the line of the view's full diff it is.
 * Everything runs on a git checkout holding the view's commits (the view
 * task's snapshot); nothing here talks to GitLab.
 */

/** §19.3.2 at most this many commits are listed (the newest). */
export const DEFAULT_REVIEW_VIEW_COMMITS_MAX = 200;
/** §19.3.2 the view task precomputes this many of the newest commits. */
export const DEFAULT_REVIEW_VIEW_PRECOMPUTE_COMMITS = 20;

const FIELD = "\x1f";
const RECORD = "\x1e";

/** `range:<from>..<to>`, the one key of a comparison diff. */
export function reviewViewDiffKey(fromSha: string, toSha: string): string {
  return `range:${fromSha}..${toSha}`;
}

const SHA = /^[0-9a-f]{7,64}$/u;

export function isSha(value: unknown): value is string {
  return typeof value === "string" && SHA.test(value);
}

/**
 * The commits of `baseSha..headSha` along the first-parent chain, oldest
 * first; a merge commit is listed once and diffed against its first parent.
 * Keeps the newest `max` when there are more.
 */
export async function listReviewViewCommits(
  cwd: string,
  baseSha: string,
  headSha: string,
  max = DEFAULT_REVIEW_VIEW_COMMITS_MAX,
): Promise<{ commits: ReviewViewCommit[]; truncated: boolean }> {
  const { stdout } = await execFileAsync(
    "git",
    [
      "-c", "core.quotePath=false",
      "log", "--first-parent", "--no-color", "--shortstat", "--diff-merges=first-parent",
      `--max-count=${max + 1}`,
      `--format=${RECORD}%H${FIELD}%P${FIELD}%an${FIELD}%aI${FIELD}%s`,
      `${baseSha}..${headSha}`,
    ],
    { cwd, maxBuffer: 64 * 1024 * 1024, timeout: 60_000 },
  );
  const commits = parseCommitLog(stdout);
  const truncated = commits.length > max;
  return { commits: (truncated ? commits.slice(0, max) : commits).reverse(), truncated };
}

/** `git log` output in the format above, newest first. Exported for tests. */
export function parseCommitLog(stdout: string): ReviewViewCommit[] {
  const commits: ReviewViewCommit[] = [];
  for (const record of stdout.split(RECORD)) {
    if (!record.trim()) continue;
    const [header = "", ...rest] = record.split("\n");
    const [sha = "", parents = "", authorName = "", authoredAt = "", subject = ""] = header.split(FIELD);
    if (!SHA.test(sha)) continue;
    const parentShas = parents.split(" ").filter(Boolean);
    const stat = rest.join("\n");
    const number = (pattern: RegExp) => Number(pattern.exec(stat)?.[1] ?? 0);
    commits.push({
      sha,
      parentSha: parentShas[0] ?? null,
      title: subject.slice(0, 200),
      authorName,
      authoredAt,
      additions: number(/(\d+) insertions?\(\+\)/u),
      deletions: number(/(\d+) deletions?\(-\)/u),
      files: number(/(\d+) files? changed/u),
      merge: parentShas.length > 1,
    });
  }
  return commits;
}

/** Paths whose content differs between the two commits (renames count as both paths). */
async function changedPaths(cwd: string, fromSha: string, toSha: string): Promise<Set<string>> {
  if (fromSha === toSha) return new Set();
  const { stdout } = await execFileAsync(
    "git",
    ["-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", "-z", fromSha, toSha, "--"],
    { cwd, maxBuffer: 64 * 1024 * 1024, timeout: 60_000 },
  );
  return new Set(stdout.split("\0").filter(Boolean));
}

const IDENTITY: LineMapper = { mapLine: (path, line) => ({ path, line }), mapPath: (path) => path };

/** The changed lines (add / del) of a hunk, in order; context lines left out. */
export function changedLinesOf(hunk: DiffFile["hunks"][number]): NonNullable<DiffFile["hunks"][number]["lines"]> {
  return (hunk.lines ?? []).filter((line) => line.kind !== "context");
}

/**
 * §19.3.4 each changed line of `comparison` → the full diff's changed line it
 * is. An add line maps through `toSha → headSha`, a del line through
 * `fromSha → baseSha`; it counts only when it lands on a line the full diff
 * adds (resp. deletes). A line the full diff lacks is null when a later
 * commit changed it again, or "undone" when it only takes back an earlier
 * commit of the MR (deletes a line the MR added, or restores a base line the
 * MR removed). Pure, given the mappers.
 */
export function mapComparisonLines(
  comparison: DiffSnapshot,
  full: DiffSnapshot,
  toHead: LineMapper,
  fromBase: LineMapper,
): ReviewViewDiffLineMap {
  const adds = new Map<string, { hunkId: string; index: number }>();
  const dels = new Map<string, { hunkId: string; index: number }>();
  for (const file of full.files) {
    for (const hunk of file.hunks) {
      changedLinesOf(hunk).forEach((line, index) => {
        if (line.kind === "add" && file.newPath && line.newLine !== undefined) adds.set(`${file.newPath}\0${line.newLine}`, { hunkId: hunk.hunkId, index });
        if (line.kind === "del" && file.oldPath && line.oldLine !== undefined) dels.set(`${file.oldPath}\0${line.oldLine}`, { hunkId: hunk.hunkId, index });
      });
    }
  }
  const map: ReviewViewDiffLineMap = {};
  for (const file of comparison.files) {
    for (const hunk of file.hunks) {
      map[hunk.hunkId] = changedLinesOf(hunk).map((line) => {
        if (line.kind === "add" && file.newPath && line.newLine !== undefined) {
          const at = toHead.mapLine(file.newPath, line.newLine);
          // Gone by head: a later commit changed it again. Still at head but not added by the
          // full diff: the line is the base's own, put back after an earlier commit of the MR took it.
          if (!at) return null;
          return adds.get(`${at.path}\0${at.line}`) ?? "undone";
        }
        if (line.kind === "del" && file.oldPath && line.oldLine !== undefined) {
          const at = fromBase.mapLine(file.oldPath, line.oldLine);
          // Not in the base: an earlier commit of the MR added it, so deleting it undoes that commit.
          // In the base yet not deleted by the full diff: a later commit put it back.
          if (!at) return "undone";
          return dels.get(`${at.path}\0${at.line}`) ?? null;
        }
        return null;
      });
    }
  }
  return map;
}

export type ComparisonDiffOptions = Omit<ComputeDiffSnapshotInput, "cwd" | "baseSha" | "startSha" | "headSha">;

export interface ComputeComparisonDiffInput {
  cwd: string;
  fromSha: string;
  toSha: string;
  /** The view's full diff (its base and head, and the lines comparison lines map onto). */
  full: DiffSnapshot;
  /** The same diff options the full diff was computed with (generated files, ignore rules, trivia). */
  options?: ComparisonDiffOptions;
}

/** §19.3.2 one comparison diff, its files' same-as-head / same-as-base flags and its line map. */
export async function computeComparisonDiff(input: ComputeComparisonDiffInput): Promise<{ diff: DiffSnapshot; map: ReviewViewDiffLineMap }> {
  const { cwd, fromSha, toSha, full } = input;
  const snapshot = await computeDiffSnapshot({ ...input.options, cwd, baseSha: fromSha, startSha: fromSha, headSha: toSha });
  const [newChanged, oldChanged, toHead, fromBase] = await Promise.all([
    changedPaths(cwd, toSha, full.headSha),
    changedPaths(cwd, fromSha, full.baseSha),
    toSha === full.headSha ? IDENTITY : gitLineMapper(cwd, toSha, full.headSha),
    fromSha === full.baseSha ? IDENTITY : gitLineMapper(cwd, fromSha, full.baseSha),
  ]);
  const diff: DiffSnapshot = {
    ...snapshot,
    files: snapshot.files.map((file) => ({
      ...file,
      ...(file.newPath ? { newSameAsHead: !newChanged.has(file.newPath) } : {}),
      ...(file.oldPath ? { oldSameAsBase: !oldChanged.has(file.oldPath) } : {}),
    })),
  };
  return { diff, map: mapComparisonLines(diff, full, toHead, fromBase) };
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

/** §19.3.2 the comparisons the view task precomputes: the newest commits, each against its first parent. */
export function precomputedComparisons(full: DiffSnapshot, count = DEFAULT_REVIEW_VIEW_PRECOMPUTE_COMMITS): Array<{ fromSha: string; toSha: string }> {
  return (full.commits ?? [])
    .slice(-count)
    .filter((commit): commit is ReviewViewCommit & { parentSha: string } => commit.parentSha !== null)
    .map((commit) => ({ fromSha: commit.parentSha, toSha: commit.sha }));
}
