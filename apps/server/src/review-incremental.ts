import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";

import type { Task } from "@ci-agent/shared";

import type { ReviewIncrementalConfig } from "./config.ts";
import type { CodeImpactSnapshotResult } from "./ports/review-context.ts";
import { REVIEW_TRIGGERS } from "./trigger-traits.ts";
import type { ReviewComment } from "./reporter.ts";

const execFileAsync = promisify(execFileCallback);

/**
 * docs/design/review-view-design.md §19.6.2: an `MR_UPDATED_REVIEW` that
 * reviews only what changed since the last completed review of the MR, plus
 * the direct callers of the symbols it changed (from the §18.5 code index, through the code impact snapshot),
 * with previous findings for verification subject to the current discussion history.
 * Off by default (`REVIEW_INCREMENTAL_ENABLED`); any doubt reviews it all.
 */

/** Payload key on a review task that was reviewed incrementally: `{ fromHeadSha }`. */
export const REVIEW_INCREMENTAL_PAYLOAD_KEY = "incrementalReview";

export interface IncrementalReviewScope {
  fromHeadSha: string;
  toHeadSha: string;
  /** New-side line ranges (inclusive) changed between the two heads; a deletion is the line after it. */
  files: Array<{ path: string; ranges: Array<[number, number]> }>;
  /** Direct callers of the changed symbols, outside the changed files. */
  affected: Array<{ path: string; symbol: string; calls: string }>;
  previousFindings: Array<{ title: string; severity?: string; path: string; line: number }>;
  changedLines: number;
  totalLines: number;
}

export type IncrementalReviewDecision = { kind: "incremental"; scope: IncrementalReviewScope } | { kind: "full"; reason: string };

export function incrementalReviewMarkerOf(payload: unknown): { fromHeadSha: string } | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const marker = (payload as Record<string, unknown>)[REVIEW_INCREMENTAL_PAYLOAD_KEY];
  if (!marker || typeof marker !== "object") return undefined;
  const fromHeadSha = (marker as Record<string, unknown>)["fromHeadSha"];
  return typeof fromHeadSha === "string" && fromHeadSha ? { fromHeadSha } : undefined;
}

/**
 * The last completed review of the MR on another head (same generation), and
 * how many reviews in a row before this one were incremental.
 */
export function previousCompletedReview(tasks: readonly Task[], current: Pick<Task, "id" | "headSha" | "generation">): { review: Task; streak: number } | undefined {
  const reviews = tasks
    .filter((task) => REVIEW_TRIGGERS.has(task.trigger) && task.status === "COMPLETED" && task.id !== current.id && task.headSha && task.completedAt)
    .filter((task) => current.generation === undefined || task.generation === undefined || task.generation === current.generation)
    .sort((a, b) => (a.completedAt! < b.completedAt! ? 1 : a.completedAt! > b.completedAt! ? -1 : 0));
  const review = reviews.find((task) => task.headSha !== current.headSha);
  if (!review) return undefined;
  let streak = 0;
  for (const task of reviews) {
    if (!incrementalReviewMarkerOf(task.payload)) break;
    streak += 1;
  }
  return { review, streak };
}

/** `git diff -U0` → per path, the new-side ranges and the old-side ranges changed, and the changed-line count. */
export function parseChangedRanges(diffText: string): {
  files: Map<string, { oldPath: string | null; newPath: string | null; newRanges: Array<[number, number]>; oldRanges: Array<[number, number]> }>;
  changedLines: number;
  /** Files moved (`rename from` → `rename to`), with or without content changes. */
  renames: Array<{ from: string; to: string }>;
} {
  const renames: Array<{ from: string; to: string }> = [];
  let renameFrom: string | undefined;
  const files = new Map<string, { oldPath: string | null; newPath: string | null; newRanges: Array<[number, number]>; oldRanges: Array<[number, number]> }>();
  let oldPath: string | null = null;
  let current: { oldPath: string | null; newPath: string | null; newRanges: Array<[number, number]>; oldRanges: Array<[number, number]> } | undefined;
  let changedLines = 0;
  for (const line of diffText.split("\n")) {
    if (line.startsWith("rename from ")) {
      renameFrom = line.slice("rename from ".length);
    } else if (line.startsWith("rename to ") && renameFrom !== undefined) {
      renames.push({ from: renameFrom, to: line.slice("rename to ".length) });
      renameFrom = undefined;
    } else if (line.startsWith("--- ")) {
      oldPath = line === "--- /dev/null" ? null : line.slice(4).replace(/^a\//u, "");
    } else if (line.startsWith("+++ ")) {
      const newPath = line === "+++ /dev/null" ? null : line.slice(4).replace(/^b\//u, "");
      const key = newPath ?? oldPath;
      current = key ? (files.get(key) ?? { oldPath, newPath, newRanges: [], oldRanges: [] }) : undefined;
      if (key && current) files.set(key, current);
    } else if (line.startsWith("@@ ") && current) {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(line);
      if (!match) continue;
      const oldStart = Number(match[1]);
      const oldLines = match[2] === undefined ? 1 : Number(match[2]);
      const newStart = Number(match[3]);
      const newLines = match[4] === undefined ? 1 : Number(match[4]);
      changedLines += oldLines + newLines;
      current.newRanges.push(newLines > 0 ? [newStart, newStart + newLines - 1] : [Math.max(1, newStart), Math.max(1, newStart)]);
      if (oldLines > 0) current.oldRanges.push([oldStart, oldStart + oldLines - 1]);
    }
  }
  return { files, changedLines, renames };
}

/**
 * Changes to these inputs may affect callers outside the diff: indexed code,
 * JSON modules, and files that determine how imports resolve.
 */
export function needsCodeIndex(path: string): boolean {
  const name = path.split("/").pop() ?? path;
  return /\.(?:[cm]?[jt]sx?|vue|go|json)$/u.test(name)
    || /^(?:pnpm-lock\.yaml|yarn\.lock|go\.mod|go\.sum)$/u.test(name)
    || /^(?:vite|vitest|webpack|rollup)\.config\./u.test(name);
}

type ReviewSources = { head: string[]; previous: string[] };
export type IncrementalReviewGitEvidence = { ancestor: false } | {
  ancestor: true; incremental: string; full: string; sources?: ReviewSources;
};

/** Both diffs target the same head. Reuse the read when their starting commits also match. */
export function reviewDiffs(previous: string, base: string, diff: (from: string) => Promise<string>) {
  const delta = diff(previous);
  return Promise.all([delta, base === previous ? delta : diff(base)]);
}

/** Match the archive indexer's expectedSources. Older checkout indexes can
 * omit a script entirely, leaving no file note to flag a missing caller. */
export async function reviewSourceTrees(
  git: (args: string[]) => Promise<string>, head: string, previous: string,
): Promise<ReviewSources | undefined> {
  const list = async (sha: string) => (await git(["ls-tree", "--full-tree", "-rz", "--name-only", sha, "--"]))
    .split("\0").filter(path => /\.(?:ts|tsx|mts|cts|vue|js|jsx|mjs|cjs)$/.test(path)
      && !path.endsWith(".d.ts") && !path.split("/").includes("node_modules"));
  try {
    const [current, prior] = await Promise.all([list(head), list(previous)]);
    return { head: current, previous: prior };
  } catch { return undefined; }
}

export interface DecideIncrementalReviewInput {
  config: ReviewIncrementalConfig;
  task: Pick<Task, "trigger" | "headSha">;
  cwd: string;
  baseSha: string;
  previous: { headSha: string; findings: readonly ReviewComment[]; streak: number } | undefined;
  /**
   * The code impact of the head against the previous head (the code index service, through the review context
   * port), to find the users of what changed; absent or either side's index missing → review it all.
   */
  codeImpact?: CodeImpactSnapshotResult;
  git?: (args: string[]) => Promise<string>;
  readGitEvidence?: () => Promise<IncrementalReviewGitEvidence>;
  readCodeImpact?: () => Promise<CodeImpactSnapshotResult | undefined>;
}

export async function decideIncrementalReview(input: DecideIncrementalReviewInput): Promise<IncrementalReviewDecision> {
  const { config, task, previous } = input;
  if (!config.enabled) return { kind: "full", reason: "增量重审未开启" };
  if (task.trigger !== "MR_UPDATED_REVIEW") return { kind: "full", reason: "不是新提交触发的重审" };
  if (!task.headSha) return { kind: "full", reason: "任务没有 head" };
  if (!previous) return { kind: "full", reason: "没有上一次完成的审查" };
  if (previous.streak >= config.fullEvery) return { kind: "full", reason: `已连续 ${previous.streak} 次增量，这次全量` };
  const missingIndex = (impact: CodeImpactSnapshotResult | undefined): IncrementalReviewDecision =>
    ({ kind: "full", reason: `${impact?.ok === false && impact.missing === "previous" ? "上次审查的提交" : "当前 head "}没有代码索引，无法可靠找出受影响的调用方` });
  if (!input.readCodeImpact && !input.codeImpact?.ok) return missingIndex(input.codeImpact);
  const git = input.git ?? (async (args: string[]) => (await execFileAsync("git", ["-c", "core.quotePath=false", ...args], {
    cwd: input.cwd, maxBuffer: args[0] === "ls-tree" ? 4 * 1024 * 1024 : 256 * 1024 * 1024,
    timeout: args[0] === "ls-tree" ? 3_000 : 60_000,
  })).stdout);
  const readLocalGit = async (): Promise<IncrementalReviewGitEvidence> => {
    const head = task.headSha!;
    try {
      await git(["merge-base", "--is-ancestor", previous.headSha, head]);
    } catch {
      return { ancestor: false };
    }
    const diff = (from: string) => git(["diff", "-U0", "--no-color", "--no-ext-diff", "--find-renames",
      "--src-prefix=a/", "--dst-prefix=b/", from, head, "--"]);
    const [incremental, full] = await reviewDiffs(previous.headSha, input.baseSha, diff);
    return { ancestor: true, incremental, full };
  };
  const evidence = await (input.readGitEvidence ?? readLocalGit)();
  if (!evidence.ancestor) {
    return { kind: "full", reason: `上一次审查的提交 ${previous.headSha.slice(0, 8)} 不是当前 head 的祖先（强推或已回收）` };
  }
  const range = parseChangedRanges(evidence.incremental);
  const total = parseChangedRanges(evidence.full);
  // A moved file changes every import of it, and `-U0` shows a pure move with no lines (!254 review).
  if (range.renames.length > 0) {
    return { kind: "full", reason: `有文件被移动或重命名（${range.renames[0]!.from} → ${range.renames[0]!.to}${range.renames.length > 1 ? ` 等 ${range.renames.length} 个` : ""}）` };
  }
  if (range.changedLines === 0) return { kind: "full", reason: "两次 head 之间没有改动" };
  const ratio = total.changedLines > 0 ? range.changedLines / total.changedLines : 1;
  if (ratio > config.maxChangedRatio) {
    return { kind: "full", reason: `改动占 MR 的 ${Math.round(ratio * 100)}%，超过 ${Math.round(config.maxChangedRatio * 100)}%` };
  }
  const impact = input.readCodeImpact ? await input.readCodeImpact() : input.codeImpact;
  if (!impact?.ok) return missingIndex(impact);
  // A changed file the index does not cover (config deciding module resolution, a file it could not
  // analyze, another language): its users cannot be found, so review it all (!254 review).
  let checkSources = false;
  for (const [path, entry] of range.files) {
    if (!needsCodeIndex(path)) continue;
    checkSources = true;
    const newCovered = entry.newPath === null || impact.snapshot.covers("head", entry.newPath);
    const oldCovered = entry.oldPath === null || impact.snapshot.covers("previous", entry.oldPath);
    if (!newCovered || !oldCovered) return { kind: "full", reason: `改动的 ${path} 不在代码索引里，找不出它的使用方` };
    if (impact.snapshot.incomplete) {
      const side = impact.snapshot.incomplete === "head" ? "当前提交" : "上轮提交";
      return { kind: "full", reason: `${side}的代码索引覆盖不完整，无法可靠找出受影响的调用方` };
    }
  }
  if (checkSources) {
    const sources = input.readGitEvidence ? evidence.sources : await reviewSourceTrees(git, task.headSha, previous.headSha);
    if (!sources) return { kind: "full", reason: "无法核对两次提交的源码清单与代码索引" };
    for (const side of ["head", "previous"] as const) {
      const missing = sources[side].find(path => !impact.snapshot.covers(side, path));
      if (missing) return { kind: "full", reason: (side === "head" ? "当前提交" : "上轮提交")
        + "的代码索引未覆盖 " + missing + "，无法可靠找出受影响的调用方" };
    }
  }
  const newSide = new Map<string, Array<[number, number]>>();
  const oldSide = new Map<string, Array<[number, number]>>();
  const changedPaths = new Set<string>();
  for (const [path, entry] of range.files) {
    changedPaths.add(path);
    newSide.set(path, entry.newRanges);
    if (entry.oldPath) {
      changedPaths.add(entry.oldPath);
      if (entry.oldRanges.length > 0) oldSide.set(entry.oldPath, entry.oldRanges);
    }
  }
  // Read one more distinct file to detect truncation before narrowing the review.
  const affected = impact.snapshot.affectedCallers({ head: newSide, previous: oldSide }, changedPaths, config.affectedMaxFiles + 1);
  if (new Set(affected.map(entry => entry.path)).size > config.affectedMaxFiles) {
    return { kind: "full", reason: `受影响的调用方超过 ${config.affectedMaxFiles} 个文件，无法完整列出` };
  }
  const scope: IncrementalReviewScope = {
    fromHeadSha: previous.headSha,
    toHeadSha: task.headSha,
    files: [...range.files].map(([path, entry]) => ({ path, ranges: entry.newRanges })),
    affected,
    previousFindings: previous.findings
      .filter((finding): finding is ReviewComment & { location: { path: string; line: number } } => Boolean(finding.location))
      .map((finding) => ({
        title: finding.title ?? finding.body.split("\n")[0]!.slice(0, 120),
        ...(finding.severity ? { severity: finding.severity } : {}),
        path: finding.location.path,
        line: finding.location.line,
      })),
    changedLines: range.changedLines,
    totalLines: total.changedLines,
  };
  return { kind: "incremental", scope };
}

/** The prompt's task statement for an incremental re-review (English, as the rest of the prompt). */
export function incrementalReviewStatement(scope: IncrementalReviewScope): string {
  const ranges = scope.files.map((file) => `- ${file.path}: lines ${file.ranges.map(([start, end]) => (start === end ? `${start}` : `${start}-${end}`)).join(", ")}`);
  const affected = scope.affected.map((entry) => `- ${entry.path} (${entry.symbol} calls ${entry.calls})`);
  const findings = scope.previousFindings.map((finding) => `- ${finding.severity ? `[${finding.severity}] ` : ""}${finding.title} (${finding.path}:${finding.line} at ${scope.fromHeadSha.slice(0, 8)})`);
  return [
    `Incremental re-review: the previous review covered ${scope.fromHeadSha}. Review only what changed since then (${scope.changedLines} of the merge request's ${scope.totalLines} changed lines), on the current checkout:`,
    ...ranges,
    ...(affected.length > 0 ? ["Read these direct callers of what changed, and report where the change breaks them:", ...affected] : []),
    "Code outside these ranges was reviewed at the previous commit: do not report it again unless the changes above affect it.",
    ...(findings.length > 0
      ? ["Findings of the previous review for verification only. Apply the same MR discussion history rules. Skip the same risk after [resolution: human] even without a reply or after a move or rename. Reassess reopened discussions and materially changed risks only outside the scope of verified /fix decisions:", ...findings]
      : []),
  ].join("\n");
}
