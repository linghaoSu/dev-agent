import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  prepareReviewViewSnapshot,
  reviewViewSnapshotPath,
  reviewViewSnapshotRoot,
  sweepOrphanReviewViewSnapshots,
} from "../apps/server/src/workspace-snapshot.ts";
import { DEFAULT_RETENTION_CONFIG } from "../apps/server/src/config.ts";
import { reviewViewRetentionRules } from "../apps/server/src/modules/review-view/maintenance.ts";
import type { Task } from "../packages/shared/src/index.ts";
import { readCodegraphFiles } from "./helpers/codegraph-index.ts";

/**
 * review-view-design §17.2: a review view's snapshot of the MR workspace —
 * pinned at the view's head, unaffected by what other tasks then do to the
 * MR workspace, removed when the task (and anything that retained it) is
 * done, and swept when a dead process left it behind.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function repo(tag = "") {
  const workspace = tempDir("review-view-snapshot-mr-");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "feature");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(path.join(workspace, "index.go"), `package index\n// v1${tag}\n`);
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(path.join(workspace, "index.go"), `package index\n// v2${tag}\n`);
  git("commit", "-qam", "head1");
  const head1 = git("rev-parse", "HEAD");
  writeFileSync(path.join(workspace, "index.go"), `package index\n// v3${tag}\n`);
  git("commit", "-qam", "head2");
  const head2 = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  git("config", "ci-agent.baseSha", head2);
  git("config", "remote.origin.url", "https://gitlab.example/group/project.git");
  // A CodeGraph index in WAL mode with a live daemon beside it, as Claude's
  // MCP server leaves it: the snapshot must carry the database, not the daemon.
  mkdirSync(path.join(workspace, ".codegraph"));
  execFileSync(process.execPath, ["--no-warnings", "-e", [
    'const { DatabaseSync } = require("node:sqlite");',
    "const db = new DatabaseSync(process.argv[1]);",
    'db.exec("pragma journal_mode = wal; create table files (path text primary key, content_hash text not null); insert into files values (\'index.go\', \'h\')");',
    "db.close();",
  ].join("\n"), path.join(workspace, ".codegraph", "codegraph.db")]);
  writeFileSync(path.join(workspace, ".codegraph", "daemon.pid"), "{}");
  return { workspace, git, base, head1, head2 };
}

const TASK = {
  id: "task-1",
  project: { id: 123, pathWithNamespace: "group/project" },
  mergeRequest: { iid: 7, title: "t", sourceBranch: "feature", targetBranch: "main" },
};

describe("prepareReviewViewSnapshot (§17.2)", () => {
  it("checks out the view's head in its own directory and leaves the MR workspace alone", async () => {
    const { workspace, git, base, head1, head2 } = repo();
    const root = tempDir("review-view-snapshot-root-");

    const snapshot = await prepareReviewViewSnapshot({
      workspaceRoot: root,
      task: TASK,
      headSha: head1,
      requiredShas: [base],
      sourceWorkspace: workspace,
    });

    expect(snapshot.path).toBe(reviewViewSnapshotPath(root, TASK));
    expect(snapshot.path).toBe(path.join(reviewViewSnapshotRoot(root), "123-mr-7-task-1"));
    const snapGit = (...args: string[]) => execFileSync("git", args, { cwd: snapshot.path, encoding: "utf8" }).trim();
    expect(snapGit("rev-parse", "HEAD")).toBe(head1);
    expect(readFileSync(path.join(snapshot.path, "index.go"), "utf8")).toContain("v2");
    // The MR workspace is where it was: no checkout, no reset.
    expect(git("rev-parse", "HEAD")).toBe(head2);
    expect(readFileSync(path.join(workspace, "index.go"), "utf8")).toContain("v3");
    // What the agent and the server-side reads need came along.
    expect(snapGit("rev-parse", "refs/remotes/origin/main")).toBe(base);
    expect(snapGit("config", "ci-agent.baseSha")).toBe(head1);
    expect(snapGit("config", "remote.origin.url")).toBe("https://gitlab.example/group/project.git");
    expect(await readCodegraphFiles(path.join(snapshot.path, ".codegraph", "codegraph.db"))).toEqual(["index.go"]);
    expect(existsSync(path.join(snapshot.path, ".codegraph", "daemon.pid"))).toBe(false);
    // A review view is never a seeding target, so its copy is not marked seeded.
    expect(existsSync(path.join(snapshot.path, ".codegraph", "ci-agent-seeded"))).toBe(false);
    expect(snapGit("status", "--porcelain")).toBe("");

    await snapshot.release();
    expect(existsSync(snapshot.path)).toBe(false);
  });

  it("keeps its content when the MR workspace then moves to another head", async () => {
    const { workspace, git, head1, head2 } = repo();
    const root = tempDir("review-view-snapshot-root-");
    git("checkout", "-q", "--detach", head1);

    const snapshot = await prepareReviewViewSnapshot({ workspaceRoot: root, task: TASK, headSha: head1, sourceWorkspace: workspace });
    git("checkout", "-q", "--detach", head2);
    git("reset", "-q", "--hard", head2);
    writeFileSync(path.join(workspace, "index.go"), "dirty\n");

    expect(readFileSync(path.join(snapshot.path, "index.go"), "utf8")).toContain("v2");
    expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: snapshot.path, encoding: "utf8" }).trim()).toBe(head1);
    await snapshot.release();
  });

  it("refuses a mismatched repository before preparing or fetching its revision", async () => {
    const { head1 } = repo();
    const root = tempDir("review-view-snapshot-root-");
    const fetchMissing = vi.fn();
    const task = { ...TASK, mergeRequest: { ...TASK.mergeRequest, targetProject: { ...TASK.project, id: 456 } } };

    await expect(prepareReviewViewSnapshot({ workspaceRoot: root, task, headSha: head1, fetchMissing }))
      .rejects.toThrow("merge request target project does not match task project");
    expect(fetchMissing).not.toHaveBeenCalled();
    expect(existsSync(reviewViewSnapshotRoot(root))).toBe(false);
  });

  it("stays until whatever retained it is done, then goes", async () => {
    const { workspace, head1 } = repo();
    const root = tempDir("review-view-snapshot-root-");
    const snapshot = await prepareReviewViewSnapshot({ workspaceRoot: root, task: TASK, headSha: head1, sourceWorkspace: workspace });
    const sibling = await prepareReviewViewSnapshot({
      workspaceRoot: root, task: { ...TASK, id: "other-task" }, headSha: head1, sourceWorkspace: workspace,
    });
    const releaseHover = snapshot.retain();

    await snapshot.release();
    await snapshot.release();
    expect(existsSync(snapshot.path)).toBe(true);
    releaseHover();
    await vi.waitFor(() => expect(existsSync(snapshot.path)).toBe(false));
    expect(existsSync(sibling.path)).toBe(true);
    await sibling.release();
  });

  it("fetches a head the MR workspace does not have through the network fallback, and fails without it", async () => {
    const { workspace, head1 } = repo();
    const other = repo("-other");
    const root = tempDir("review-view-snapshot-root-");
    const fetchMissing = vi.fn(async (snapshotPath: string, shas: string[]) => {
      execFileSync("git", ["fetch", "-q", other.workspace, ...shas], { cwd: snapshotPath });
    });

    const snapshot = await prepareReviewViewSnapshot({
      workspaceRoot: root, task: TASK, headSha: other.head2, requiredShas: [head1], sourceWorkspace: workspace, fetchMissing,
    });
    expect(fetchMissing).toHaveBeenCalledWith(snapshot.path, [other.head2]);
    expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: snapshot.path, encoding: "utf8" }).trim()).toBe(other.head2);
    await snapshot.release();

    await expect(prepareReviewViewSnapshot({
      workspaceRoot: root, task: { ...TASK, id: "task-2" }, headSha: other.head1, sourceWorkspace: workspace,
    })).rejects.toThrow(`commit ${other.head1} is not available`);
    expect(existsSync(reviewViewSnapshotPath(root, { ...TASK, id: "task-2" }))).toBe(false);
  });

  it("still fetches the head and the other commits when one old commit can no longer be fetched (a force-pushed head)", async () => {
    const other = repo("-other");
    // A commit off the head's history (another branch), so fetching the head does not bring it along: only the one-by-one
    // fetch can.
    const git = (...args: string[]) => execFileSync("git", args, { cwd: other.workspace, encoding: "utf8" }).trim();
    git("checkout", "-q", "-b", "side", other.head1);
    writeFileSync(path.join(other.workspace, "side.go"), "package index\n// side\n");
    git("add", ".");
    git("commit", "-qm", "side");
    const side = git("rev-parse", "HEAD");
    git("checkout", "-q", "feature");
    const root = tempDir("review-view-snapshot-root-");
    const gone = "f".repeat(40);
    // What one `git fetch url sha…` reports when GitLab no longer has one of the commits: the whole call fails.
    const notOurRef = () => Object.assign(new Error("Command failed: git fetch"), { stderr: `fatal: remote error: upload-pack: not our ref ${gone}` });
    const fetchMissing = vi.fn(async (snapshotPath: string, shas: string[]) => {
      if (shas.includes(gone)) throw notOurRef();
      execFileSync("git", ["fetch", "-q", other.workspace, ...shas], { cwd: snapshotPath });
    });
    const logs: string[] = [];
    const snapshot = await prepareReviewViewSnapshot({
      workspaceRoot: root, task: TASK, headSha: other.head2, requiredShas: [gone, side, other.head1], fetchMissing, log: (message) => logs.push(message),
    });
    // head1 came in with the head (its ancestor) and is skipped; the side commit is fetched on its own.
    expect(fetchMissing.mock.calls.map(([, shas]) => shas)).toEqual([[other.head2, gone, side, other.head1], [other.head2], [gone], [side]]);
    expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: snapshot.path, encoding: "utf8" }).trim()).toBe(other.head2);
    expect(execFileSync("git", ["cat-file", "-t", side], { cwd: snapshot.path, encoding: "utf8" }).trim()).toBe("commit");
    // Only the gone commit is reported missing; the reads that need it degrade on their own (lineage by content, full re-run).
    expect(logs).toContain("Review view snapshot: commits not available: ffffffff");
    await snapshot.release();

    // The head itself gone still fails the snapshot, right after the head was tried alone.
    const headGone = vi.fn(async (_snapshotPath: string, _shas: string[]) => { throw notOurRef(); });
    await expect(prepareReviewViewSnapshot({
      workspaceRoot: root, task: { ...TASK, id: "task-3" }, headSha: gone, requiredShas: [other.head1], fetchMissing: headGone,
    })).rejects.toThrow(`commit ${gone} is not available`);
    // Once the head alone could not be fetched, the other commits are not fetched: the snapshot fails anyway.
    expect(headGone.mock.calls.map(([, shas]) => shas)).toEqual([[gone, other.head1], [gone]]);
  });

  it("does not split a fetch that failed at the remote (a 503): one call, and the head missing fails as before", async () => {
    const root = tempDir("review-view-snapshot-root-");
    const unavailable = vi.fn(async (_snapshotPath: string, _shas: string[]) => {
      throw Object.assign(new Error("Command failed: git fetch"), { stderr: "fatal: unable to access 'https://gitlab.example/g/p.git/': The requested URL returned error: 503" });
    });
    const head = "a".repeat(40);
    await expect(prepareReviewViewSnapshot({
      workspaceRoot: root, task: { ...TASK, id: "task-4" }, headSha: head, requiredShas: ["b".repeat(40), "c".repeat(40)], fetchMissing: unavailable,
    })).rejects.toThrow(`commit ${head} is not available`);
    expect(unavailable).toHaveBeenCalledTimes(1);
  });

  it("builds from GitLab alone when the MR has no workspace yet", async () => {
    const other = repo("-other");
    const root = tempDir("review-view-snapshot-root-");
    const snapshot = await prepareReviewViewSnapshot({
      workspaceRoot: root,
      task: TASK,
      headSha: other.head1,
      fetchMissing: async (snapshotPath, shas) => {
        execFileSync("git", ["fetch", "-q", other.workspace, ...shas], { cwd: snapshotPath });
      },
    });
    expect(readFileSync(path.join(snapshot.path, "index.go"), "utf8")).toContain("v2");
    await snapshot.release();
  });

  it("replaces a leftover of an earlier attempt of the same task", async () => {
    const { workspace, head1 } = repo();
    const root = tempDir("review-view-snapshot-root-");
    const leftover = reviewViewSnapshotPath(root, TASK);
    mkdirSync(leftover, { recursive: true });
    writeFileSync(path.join(leftover, "stale"), "x");

    const snapshot = await prepareReviewViewSnapshot({ workspaceRoot: root, task: TASK, headSha: head1, sourceWorkspace: workspace });

    expect(existsSync(path.join(snapshot.path, "stale"))).toBe(false);
    await snapshot.release();
  });
});

describe("sweepOrphanReviewViewSnapshots (§17.2)", () => {
  function snapshotDir(root: string, name: string, ageMs: number): string {
    const dir = path.join(reviewViewSnapshotRoot(root), name);
    mkdirSync(dir, { recursive: true });
    const at = new Date(Date.now() - ageMs);
    utimesSync(dir, at, at);
    return dir;
  }

  it("removes old snapshots whose task is over, keeps live and young ones, and stops at the cap", async () => {
    const root = tempDir("review-view-snapshot-sweep-");
    const hour = 60 * 60_000;
    const ended = [snapshotDir(root, "123-mr-7-ended-1", 2 * hour), snapshotDir(root, "123-mr-7-ended-2", 2 * hour), snapshotDir(root, "123-mr-7-ended-3", 2 * hour)];
    const running = snapshotDir(root, "123-mr-7-running", 2 * hour);
    const young = snapshotDir(root, "123-mr-7-young", 60_000);
    const isTaskActive = vi.fn(async (taskId: string) => taskId === "running");

    const removed = await sweepOrphanReviewViewSnapshots({ workspaceRoot: root, isTaskActive, maxDeletes: 2, pauseMs: 0 });

    expect(removed).toBe(2);
    expect(ended.filter((dir) => existsSync(dir))).toHaveLength(1);
    expect(existsSync(running)).toBe(true);
    expect(existsSync(young)).toBe(true);
    expect(isTaskActive).not.toHaveBeenCalledWith("young");
  });

  it("is the review view's retention rule: same task check and per-sweep cap, only where a local runner exists (M7d)", async () => {
    const root = tempDir("review-view-snapshot-rule-");
    const hour = 60 * 60_000;
    const ended = snapshotDir(root, "123-mr-7-ended", 2 * hour);
    const running = snapshotDir(root, "123-mr-7-running", 2 * hour);
    const store = { getTask: vi.fn(async (id: string) => ({ status: id === "running" ? "RUNNING" : "COMPLETED" }) as Task) };
    const config = { workspaceRoot: root, retention: { ...DEFAULT_RETENTION_CONFIG, workspaceDeletesPerSweep: 5, workspaceDeletePauseMs: 0 } };

    expect(reviewViewRetentionRules({ store, config, hasLocalRunner: false })).toEqual([]);
    const [rule] = reviewViewRetentionRules({ store, config, hasLocalRunner: true });
    expect(rule).toMatchObject({ key: "reviewView.orphanSnapshots", owner: "reviewView" });
    await expect(rule!.sweep(new Date(), { log: () => undefined })).resolves.toEqual({ removed: 1 });
    expect(existsSync(ended)).toBe(false);
    expect(existsSync(running)).toBe(true);
  });

  it("does nothing when no snapshot was ever made", async () => {
    const root = tempDir("review-view-snapshot-sweep-");
    await expect(sweepOrphanReviewViewSnapshots({ workspaceRoot: root, isTaskActive: async () => false, maxDeletes: 5, pauseMs: 0 })).resolves.toBe(0);
  });

  it("never sweeps a snapshot this process is still using", async () => {
    const { workspace, head1 } = repo();
    const root = tempDir("review-view-snapshot-sweep-");
    const snapshot = await prepareReviewViewSnapshot({ workspaceRoot: root, task: TASK, headSha: head1, sourceWorkspace: workspace });
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    utimesSync(snapshot.path, old, old);

    await sweepOrphanReviewViewSnapshots({ workspaceRoot: root, isTaskActive: async () => false, maxDeletes: 5, pauseMs: 0 });

    expect(existsSync(snapshot.path)).toBe(true);
    await snapshot.release();
  });
});
