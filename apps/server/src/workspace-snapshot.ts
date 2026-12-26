import { spawn } from "node:child_process";
import type { Dirent } from "node:fs";
import { appendFile, lstat, mkdir, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";

import type { Task } from "@ci-agent/shared";
import { fixedRevisionRequest } from "./fixed-revision-workspace.ts";
import { snapshotCodegraphIndex } from "./codegraph-seed.ts";
import { isMissingGitObjectFailure } from "./workspace-git-retry.ts";

/**
 * review-view-design §17.2: a review view runs in its own snapshot of the
 * merge request, pinned at the view's head, instead of in the MR's shared
 * workspace and container. The snapshot is a `git clone --local` of the MR
 * workspace (objects are hard-linked, nothing goes over the network), so it
 * takes no MR or workspace lease: the view never blocks a /review or /fix,
 * and a task that moves the MR workspace to another head never changes the
 * tree the view is reading.
 *
 * The MR workspace is only ever read here, and only its object store and
 * refs: another task may be fetching or checking out in it at the same
 * moment. Objects are only ever added, so the clone tolerates that.
 */

/** Directory under `WORKSPACE_ROOT` holding every snapshot. Never matches a workspace name. */
export const REVIEW_VIEW_SNAPSHOT_DIR = "review-view";

const SNAPSHOT_NAME = /^(\d+)-mr-(\d+)-(.+)$/;
const GIT_TIMEOUT_MS = 10 * 60_000;

export function reviewViewSnapshotRoot(workspaceRoot: string): string {
  return path.join(path.resolve(workspaceRoot), REVIEW_VIEW_SNAPSHOT_DIR);
}

export function reviewViewSnapshotPath(
  workspaceRoot: string,
  task: Pick<Task, "id" | "project" | "mergeRequest">,
): string {
  if (!task.mergeRequest) {
    throw new Error("A review view snapshot needs a merge request");
  }
  return path.join(
    reviewViewSnapshotRoot(workspaceRoot),
    `${task.project.id}-mr-${task.mergeRequest.iid}-${sanitize(task.id)}`,
  );
}

/** The task id a snapshot directory belongs to, or undefined for a name this module never writes. */
export function reviewViewSnapshotTaskId(name: string): string | undefined {
  return SNAPSHOT_NAME.exec(name)?.[3];
}

export interface ReviewViewSnapshot {
  /** Host path of the snapshot's work tree; the task's `workspacePath` while it runs. */
  path: string;
  /** Milliseconds the snapshot took to prepare. */
  elapsedMs: number;
  /**
   * Keeps the directory past the task's own release, for work that outlives
   * the run (the hover index, §18.8.5). Call the returned function when done.
   */
  retain(): () => void;
  /** Drops the task's own hold; the directory is removed once nothing holds it. */
  release(): Promise<void>;
}

export interface PrepareReviewViewSnapshotInput {
  workspaceRoot: string;
  task: Pick<Task, "id" | "project" | "mergeRequest">;
  /** The commit the snapshot is checked out at: the view's head. */
  headSha: string;
  /**
   * Other commits the view reads by sha (base, start, the previous view's
   * head). Fetched when missing; a commit that cannot be found is logged,
   * not fatal — the read that needs it reports its own error.
   */
  requiredShas?: string[];
  /** The MR's shared workspace (the lifecycle's `workspacePath`), read only. */
  sourceWorkspace?: string;
  /** The offline Docker MR agent needs a local target ref and independent objects, never a remote URL. */
  isolatedReview?: boolean;
  /** Network fallback for commits the MR workspace does not have (or when there is none). */
  fetchMissing?: (snapshotPath: string, shas: string[]) => Promise<void>;
  log?: (message: string) => Promise<unknown> | unknown;
}

/** Snapshots this process holds, so the orphan sweep never removes a live one. */
const liveSnapshots = new Set<string>();

export function isLiveReviewViewSnapshot(snapshotPath: string): boolean {
  return liveSnapshots.has(path.resolve(snapshotPath));
}

export async function prepareReviewViewSnapshot(input: PrepareReviewViewSnapshotInput): Promise<ReviewViewSnapshot> {
  const { task, headSha } = input;
  const revision = fixedRevisionRequest({ ...task, headSha }, input.requiredShas ?? []);
  if (!revision) throw new Error("Invalid fixed-revision review workspace");
  const wanted = revision.shas;

  const started = Date.now();
  const root = reviewViewSnapshotRoot(input.workspaceRoot);
  const snapshotPath = reviewViewSnapshotPath(input.workspaceRoot, input.task);
  const log = async (message: string) => {
    await Promise.resolve(input.log?.(message)).catch(() => undefined);
  };
  liveSnapshots.add(snapshotPath);
  try {
    // A leftover of an earlier attempt of this task (a crash, a restart).
    await removeInside(root, snapshotPath);
    await mkdir(root, { recursive: true });
    const source = input.sourceWorkspace && await isGitWorkTree(input.sourceWorkspace)
      ? path.resolve(input.sourceWorkspace)
      : undefined;
    if (source) {
      await git(["clone", "--local", ...(input.isolatedReview ? ["--no-hardlinks"] : []),
        "--no-checkout", "--template=", "-q", source, snapshotPath]);
      if (input.isolatedReview) {
        // A local target branch can be stale. Use the remote-tracking commit
        // that prepareMergeRequest fetched, already in the local object copy.
        const target = `refs/remotes/origin/${revision.mergeRequest.targetBranch}`;
        const commit = (await git(["rev-parse", "--verify", `${target}^{commit}`], source)).trim();
        await git(["update-ref", "--no-deref", target, commit], snapshotPath);
        await git(["config", "--local", "--remove-section", "remote.origin"], snapshotPath);
      } else {
        // The clone maps the source's branches to origin/*; the source's own
        // remote-tracking refs (origin/<target>, origin/<source>) are what a
        // review resumed from the MR workspace knows, so they come along too.
        await git(["fetch", "-q", "--no-tags", "--no-write-fetch-head", source, "+refs/remotes/*:refs/remotes/*"], snapshotPath)
          .catch(() => undefined);
      }
    } else {
      await mkdir(snapshotPath, { recursive: true });
      await git(["init", "-q", "--template="], snapshotPath);
      await log(input.sourceWorkspace
        ? `Review view snapshot: MR workspace ${input.sourceWorkspace} is not a git repository; fetching from GitLab`
        : "Review view snapshot: the MR has no workspace yet; fetching from GitLab");
    }

    let missing = await missingCommits(snapshotPath, wanted);
    if (missing.length > 0 && source) {
      // Only the object store of the source is read: no checkout, no reset there.
      await git(["fetch", "-q", "--no-tags", "--no-write-fetch-head", source, ...missing], snapshotPath).catch(() => undefined);
      missing = await missingCommits(snapshotPath, wanted);
    }
    if (missing.length > 0 && input.fetchMissing) {
      const fetchMissing = input.fetchMissing;
      const fetch = (shas: string[]) => fetchMissing(snapshotPath, shas).then(() => undefined, async (error: unknown) => {
        await log(`Review view snapshot: fetching ${shas.map(short).join(", ")} from GitLab failed: ${messageOf(error)}`);
        return error;
      });
      // One `git fetch` for all of them fails as a whole when a single commit is gone (an old head after a force push),
      // leaving the head missing too. Only on that evidence (a remote-level failure such as a 503 is not split: it would
      // multiply the requests and retries): the head alone (only its absence fails the snapshot), then the rest one by
      // one, skipping any an earlier fetch already brought in.
      const failure = await fetch(missing);
      if (failure !== undefined && missing.length > 1 && isMissingGitObjectFailure(failure)) {
        const head = missing.filter((sha) => sha === input.headSha);
        for (const sha of [...head, ...missing.filter((sha) => sha !== input.headSha)]) {
          if ((await missingCommits(snapshotPath, [sha])).length > 0) await fetch([sha]);
          // The head still missing fails the snapshot (below); fetching the rest would be wasted.
          if (sha === input.headSha && (await missingCommits(snapshotPath, [sha])).length > 0) break;
        }
      }
      missing = await missingCommits(snapshotPath, wanted);
    }
    if (missing.includes(input.headSha)) {
      throw new Error(`Review view snapshot: commit ${input.headSha} is not available`);
    }
    if (missing.length > 0) {
      await log(`Review view snapshot: commits not available: ${missing.map(short).join(", ")}`);
    }

    await git(["-c", "advice.detachedHead=false", "checkout", "-q", "--detach", input.headSha], snapshotPath);
    if ((await git(["rev-parse", "HEAD^{commit}"], snapshotPath)).trim() !== headSha) {
      throw new Error("Review view snapshot HEAD differs from its pinned commit");
    }
    await copyConfig(input.isolatedReview ? undefined : source, snapshotPath, input.headSha);
    if (source) {
      const copied = await snapshotCodegraphIndex(source, snapshotPath).catch((error: unknown) =>
        ({ status: "failed" as const, reason: messageOf(error) }));
      if (copied.status === "failed") await log(`Review view snapshot: .codegraph not copied: ${copied.reason}`);
    }
    await excludeFromGit(snapshotPath, ["/.codegraph/"]).catch(() => undefined);
  } catch (error) {
    liveSnapshots.delete(snapshotPath);
    await removeInside(root, snapshotPath).catch(() => undefined);
    throw error;
  }

  const elapsedMs = Date.now() - started;
  let holds = 1;
  let removal: Promise<void> | undefined;
  const drop = (): Promise<void> => {
    holds -= 1;
    if (holds > 0) {
      return Promise.resolve();
    }
    removal ??= removeInside(root, snapshotPath)
      .catch(() => undefined)
      .finally(() => liveSnapshots.delete(snapshotPath));
    return removal;
  };
  let released = false;
  return {
    path: snapshotPath,
    elapsedMs,
    retain: () => {
      holds += 1;
      let done = false;
      return () => {
        if (done) return;
        done = true;
        void drop();
      };
    },
    release: () => {
      if (released) {
        return removal ?? Promise.resolve();
      }
      released = true;
      return drop();
    },
  };
}

export interface SweepReviewViewSnapshotsInput {
  workspaceRoot: string;
  /** Whether the snapshot's task may still be using it (PENDING / RUNNING). */
  isTaskActive: (taskId: string) => Promise<boolean>;
  maxDeletes: number;
  pauseMs: number;
  /** A snapshot younger than this is never swept, whatever its task says. */
  minAgeMs?: number;
  now?: Date;
  onError?: (error: unknown) => void;
}

/**
 * Removes snapshots left behind by a process that died mid-run. Runs from the
 * retention sweep, i.e. after `listen()` and capped per sweep like the
 * workspace deletes (the !113 startup constraint: nothing unbounded on disk
 * before the port opens). Returns how many were removed.
 */
export async function sweepOrphanReviewViewSnapshots(input: SweepReviewViewSnapshotsInput): Promise<number> {
  const root = reviewViewSnapshotRoot(input.workspaceRoot);
  const now = (input.now ?? new Date()).getTime();
  const minAgeMs = input.minAgeMs ?? 30 * 60_000;
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") input.onError?.(error);
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    if (removed >= input.maxDeletes) break;
    const candidate = path.join(root, entry.name);
    try {
      if (isLiveReviewViewSnapshot(candidate)) continue;
      const info = await lstat(candidate);
      if (now - info.mtime.getTime() < minAgeMs) continue;
      const taskId = reviewViewSnapshotTaskId(entry.name);
      if (taskId && await input.isTaskActive(taskId)) continue;
      if (removed > 0 && input.pauseMs > 0) await sleep(input.pauseMs);
      await removeInside(root, candidate);
      removed += 1;
    } catch (error) {
      input.onError?.(error);
    }
  }
  return removed;
}

async function copyConfig(source: string | undefined, snapshotPath: string, headSha: string): Promise<void> {
  // The tip the snapshot was prepared at, as a prepared MR workspace records it.
  await git(["config", "--local", "ci-agent.baseSha", headSha], snapshotPath);
  if (!source) return;
  for (const key of ["user.name", "user.email", "ci-agent.botName", "ci-agent.botEmail", "remote.origin.url"]) {
    const value = await git(["config", "--local", "--get", key], source).then((out) => out.trim()).catch(() => "");
    if (value) {
      await git(["config", "--local", key, value], snapshotPath);
    }
  }
}

async function excludeFromGit(snapshotPath: string, patterns: string[]): Promise<void> {
  const infoDir = path.join(snapshotPath, ".git", "info");
  await mkdir(infoDir, { recursive: true });
  await appendFile(path.join(infoDir, "exclude"), `${patterns.join("\n")}\n`);
}

async function missingCommits(cwd: string, shas: string[]): Promise<string[]> {
  const missing: string[] = [];
  for (const sha of shas) {
    const present = await git(["cat-file", "-e", `${sha}^{commit}`], cwd).then(() => true, () => false);
    if (!present) missing.push(sha);
  }
  return missing;
}

async function isGitWorkTree(workspacePath: string): Promise<boolean> {
  const info = await stat(path.join(workspacePath, ".git")).catch(() => undefined);
  return Boolean(info?.isDirectory());
}

/** `rm -rf` of `target`, refused unless it lies strictly inside `root`. */
async function removeInside(root: string, target: string): Promise<void> {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`refusing to remove ${target}: outside ${root}`);
  }
  await rm(target, { recursive: true, force: true });
}

/**
 * Git run hardened like workspace preparation: no hooks, no credential
 * helper, no fsmonitor, no replace refs. The source repository was last
 * touched by an agent, so nothing it configured may run here.
 */
function git(args: string[], cwd?: string): Promise<string> {
  const gitArgs = [
    "-c", "core.hooksPath=/dev/null",
    "-c", "credential.helper=",
    "-c", "core.fsmonitor=false",
    "-c", "protocol.allow=never",
    "-c", "protocol.file.allow=always",
    ...args,
  ];
  return new Promise((resolve, reject) => {
    const child = spawn("git", gitArgs, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1" },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), GIT_TIMEOUT_MS);
    timer.unref?.();
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(`git ${args.join(" ")} failed: ${(stderr || stdout).trim()}`));
    });
  });
}

function sanitize(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_");
}

function short(sha: string): string {
  return sha.slice(0, 8);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}
