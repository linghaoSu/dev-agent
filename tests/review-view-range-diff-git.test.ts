import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { rangeDiff } from "../apps/server/src/modules/review-view/compare.ts";
import { computeDiffSnapshot } from "../apps/server/src/modules/review-view/diff.ts";
import type { DiffSnapshot } from "../packages/shared/src/index.ts";

/**
 * review-view-design §15.3.4: the range-diff compares the MR's two patches,
 * so a rebase onto a target branch that moved brings none of the target's
 * changes in — unlike `git diff <old head> <new head>`. Built on real
 * commits: version 1 of the MR, then the target branch moves (in a file the
 * MR does not touch and in one it does), the MR is rebased and gets one more
 * change, and version 2 is snapshotted against the new merge base.
 */
describe("range-diff across a rebase (real git)", () => {
  let repo = "";
  let v1: DiffSnapshot;
  let v2: DiffSnapshot;
  let naive: string;
  let naiveService: string;

  const git = (...args: string[]): string =>
    execFileSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();
  const write = (path: string, lines: string[]): void => {
    writeFileSync(join(repo, path), `${lines.join("\n")}\n`);
  };
  const service = (extra: { mr?: string[]; target?: string[] } = {}): string[] => [
    "export function load() {",
    "  return fetch('/api');",
    "}",
    ...(extra.target ?? []),
    "",
    "export function save() {",
    "  return post('/api');",
    "}",
    ...(extra.mr ?? []),
  ];

  beforeAll(async () => {
    repo = mkdtempSync(join(tmpdir(), "review-view-range-diff-"));
    git("init", "-q", "-b", "master");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    write("service.ts", service());
    write("other.ts", ["export const other = 1;"]);
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    const base1 = git("rev-parse", "HEAD");

    // Version 1 of the MR.
    git("checkout", "-q", "-b", "feature");
    write("service.ts", service({ mr: ["", "export function remove() {", "  return del('/api');", "}"] }));
    write("feature.ts", ["export const feature = true;"]);
    git("add", "-A");
    git("commit", "-q", "-m", "feature v1");
    const head1 = git("rev-parse", "HEAD");
    v1 = await computeDiffSnapshot({ cwd: repo, baseSha: base1, startSha: base1, headSha: head1, generatedGlobs: [] });

    // The target branch moves: a file the MR never touches, and the top of one it does.
    git("checkout", "-q", "master");
    write("other.ts", ["export const other = 2;", "export const more = 3;"]);
    write("service.ts", service({ target: ["", "export function list() {", "  return fetch('/api/list');", "}"] }));
    git("add", "-A");
    git("commit", "-q", "-m", "target moved");
    const base2 = git("rev-parse", "HEAD");

    // Rebase, then one more change on the MR: remove() now logs.
    git("checkout", "-q", "feature");
    git("rebase", "-q", "master");
    write("service.ts", service({
      target: ["", "export function list() {", "  return fetch('/api/list');", "}"],
      mr: ["", "export function remove() {", "  log('remove');", "  return del('/api');", "}"],
    }));
    git("add", "-A");
    git("commit", "-q", "-m", "feature v2");
    const head2 = git("rev-parse", "HEAD");
    v2 = await computeDiffSnapshot({ cwd: repo, baseSha: base2, startSha: base2, headSha: head2, generatedGlobs: [] });
    naive = git("diff", "--stat", head1, head2);
    naiveService = git("diff", head1, head2, "--", "service.ts");
  });

  afterAll(() => {
    if (repo) rmSync(repo, { recursive: true, force: true });
  });

  it("shows only the MR's own new change, nothing of the target branch", () => {
    // The naive diff of the two heads drags the target branch's changes in.
    expect(naive).toContain("other.ts");
    expect(naiveService).toContain("list()");

    const result = rangeDiff(v1, v2);
    expect(result.files.map((file) => file.path)).toEqual(["service.ts"]);
    expect(result.files[0]).toMatchObject({ status: "changed", addedLines: 1, revertedLines: 0 });
    expect(result.files[0]!.added).toEqual([{ kind: "add", text: "  log('remove');", count: 1 }]);
    // feature.ts is in both patches unchanged; other.ts is in neither.
    expect(result.unchangedFiles).toBe(1);
  });

  it("finds nothing between a snapshot and itself", () => {
    expect(rangeDiff(v2, v2)).toEqual({ files: [], unchangedFiles: v2.files.length });
  });
});
