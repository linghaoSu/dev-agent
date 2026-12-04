import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { DiffSnapshot } from "../packages/shared/src/index.ts";
import {
  changedLinesOf,
  computeComparisonDiff,
  isComparableSha,
  listReviewViewCommits,
  parseCommitLog,
  precomputedComparisons,
  reviewViewDiffKey,
} from "../apps/server/src/modules/review-view/commits.ts";
import { computeDiffSnapshot } from "../apps/server/src/modules/review-view/diff.ts";

/**
 * docs/design/review-view-design.md §19.3: the MR's commits, comparison diffs
 * of a view and the map of their changed lines onto the view's full diff, on
 * a real git repository.
 */

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function repo() {
  dir = mkdtempSync(path.join(tmpdir(), "review-view-commits-"));
  const cwd = dir;
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const write = (file: string, text: string) => writeFileSync(path.join(cwd, file), text);
  const commit = (message: string) => {
    git("add", "-A");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "李雷");
  write("a.ts", "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n");
  write("b.ts", "export const keep = true;\n");
  const base = commit("base");
  git("checkout", "-q", "-b", "feature");
  // c1: adds two lines to a.ts.
  write("a.ts", "export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\nexport const e = 5;\n");
  const c1 = commit("feat: add d and e");
  // main moves on, merged into feature.
  git("checkout", "-q", "main");
  write("main.ts", "export const fromMain = 1;\n");
  commit("main: unrelated");
  git("checkout", "-q", "feature");
  git("merge", "-q", "--no-edit", "main");
  const merge = git("rev-parse", "HEAD");
  // c3: rewrites the line c1 added (d), deletes b, touches b.ts.
  write("a.ts", "export const a = 1;\nexport const c = 3;\nexport const d = 40;\nexport const e = 5;\n");
  write("b.ts", "export const keep = false;\n");
  const c3 = commit("fix: d is 40, drop b");
  return { cwd, git, base, c1, merge, c3 };
}

describe("§19.3.2 the MR's commits", () => {
  it("lists the first-parent chain oldest first, with stats, parents and merge commits marked", async () => {
    const { cwd, base, c1, merge, c3 } = repo();
    const { commits, truncated } = await listReviewViewCommits(cwd, base, c3);
    expect(truncated).toBe(false);
    expect(commits.map((commit) => [commit.sha, commit.parentSha, commit.merge, commit.title])).toEqual([
      [c1, base, false, "feat: add d and e"],
      [merge, c1, true, "Merge branch 'main' into feature"],
      [c3, merge, false, "fix: d is 40, drop b"],
    ]);
    expect(commits[0]).toMatchObject({ authorName: "李雷", additions: 2, deletions: 0, files: 1 });
    // A merge commit's stats are against its first parent: what main brought in.
    expect(commits[1]).toMatchObject({ additions: 1, deletions: 0, files: 1 });
    expect(commits[2]).toMatchObject({ additions: 2, deletions: 3, files: 2 });
    expect(new Date(commits[0]!.authoredAt).toString()).not.toBe("Invalid Date");
  });

  it("keeps the newest when there are more than the cap", async () => {
    const { cwd, base, merge, c3 } = repo();
    const { commits, truncated } = await listReviewViewCommits(cwd, base, c3, 2);
    expect(truncated).toBe(true);
    expect(commits.map((commit) => commit.sha)).toEqual([merge, c3]);
  });

  it("parses a log without stats (an empty commit) and skips junk", () => {
    const log = "\x1e" + ["a".repeat(40), "b".repeat(40), "x", "2026-11-12T10:00:00+08:00", "empty"].join("\x1f") + "\n\n\x1enot-a-sha\x1f\x1f\x1f\x1f\n";
    expect(parseCommitLog(log)).toEqual([
      { sha: "a".repeat(40), parentSha: "b".repeat(40), title: "empty", authorName: "x", authoredAt: "2026-11-12T10:00:00+08:00", additions: 0, deletions: 0, files: 0, merge: false },
    ]);
  });
});

describe("§19.3.4 comparison diffs and their line map", () => {
  async function full(cwd: string, base: string, head: string): Promise<DiffSnapshot> {
    const diff = await computeDiffSnapshot({ cwd, baseSha: base, startSha: base, headSha: head });
    diff.commits = (await listReviewViewCommits(cwd, base, head)).commits;
    return diff;
  }

  it("maps a commit's surviving lines onto the full diff and leaves rewritten ones unmapped", async () => {
    const { cwd, base, c1, c3 } = repo();
    const view = await full(cwd, base, c3);
    const { diff, map } = await computeComparisonDiff({ cwd, fromSha: base, toSha: c1, full: view });
    expect(diff.files.map((file) => file.newPath)).toEqual(["a.ts"]);
    const aFull = view.files.find((file) => file.newPath === "a.ts")!;
    const fullHunk = aFull.hunks[0]!;
    const fullChanged = changedLinesOf(fullHunk).map((line) => `${line.kind}:${line.text}`);
    const commitHunk = diff.files[0]!.hunks[0]!;
    // c1 added d = 4 (rewritten to 40 by c3: no full-diff line) and e = 5 (still added in the full diff).
    expect(changedLinesOf(commitHunk).map((line) => line.text)).toEqual(["export const d = 4;", "export const e = 5;"]);
    const entries = map[commitHunk.hunkId]!;
    expect(entries[0]).toBeNull();
    expect(entries[1]).toEqual({ hunkId: fullHunk.hunkId, index: fullChanged.indexOf("add:export const e = 5;") });
    // a.ts at c1 differs from head; base's a.ts is the view's base.
    expect(diff.files[0]).toMatchObject({ newSameAsHead: false, oldSameAsBase: true });
  });

  it("maps a later commit's deletions to the full diff's deleted base lines", async () => {
    const { cwd, base, merge, c3 } = repo();
    const view = await full(cwd, base, c3);
    const { diff, map } = await computeComparisonDiff({ cwd, fromSha: merge, toSha: c3, full: view });
    const a = diff.files.find((file) => file.newPath === "a.ts")!;
    expect(a).toMatchObject({ newSameAsHead: true, oldSameAsBase: false });
    expect(diff.files.find((file) => file.newPath === "b.ts")).toMatchObject({ newSameAsHead: true, oldSameAsBase: true });
    const aFull = view.files.find((file) => file.newPath === "a.ts")!;
    const fullChanged = aFull.hunks.flatMap((hunk) => changedLinesOf(hunk).map((line, index) => ({ hunkId: hunk.hunkId, index, key: `${line.kind}:${line.text}` })));
    const at = (key: string) => {
      const found = fullChanged.find((entry) => entry.key === key);
      return found ? { hunkId: found.hunkId, index: found.index } : null;
    };
    const mapped = a.hunks.flatMap((hunk) => changedLinesOf(hunk).map((line, index) => [`${line.kind}:${line.text}`, map[hunk.hunkId]![index]]));
    expect(mapped).toEqual([
      // b = 2 was in base: the full diff deletes it too.
      ["del:export const b = 2;", at("del:export const b = 2;")],
      // d = 4 came from c1, not base: deleting it only undoes c1, so it is no full-diff line.
      ["del:export const d = 4;", "undone"],
      ["add:export const d = 40;", at("add:export const d = 40;")],
    ]);
    expect(mapped.every(([, entry]) => entry === "undone" || (entry as { hunkId: string }).hunkId.startsWith(aFull.fileId))).toBe(true);
  });

  it("knows which shas a view can compare, and which commits it precomputes", async () => {
    const { cwd, base, c1, merge, c3, git } = repo();
    const view = await full(cwd, base, c3);
    for (const sha of [base, c1, merge, c3]) expect([sha, isComparableSha(view, sha)]).toEqual([sha, true]);
    const mainTip = git("rev-parse", "main");
    expect(isComparableSha(view, mainTip)).toBe(false);
    expect(precomputedComparisons(view)).toEqual([
      { fromSha: base, toSha: c1 },
      { fromSha: c1, toSha: merge },
      { fromSha: merge, toSha: c3 },
    ]);
    expect(precomputedComparisons(view, 1)).toEqual([{ fromSha: merge, toSha: c3 }]);
    expect(reviewViewDiffKey(merge, c3)).toBe(`range:${merge}..${c3}`);
  });
});
