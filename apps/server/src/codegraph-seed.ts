/**
 * CodeGraph index seeding (I3).
 *
 * A new MR / issue workspace used to build its CodeGraph index from scratch in
 * the runner preflight — 3–15 minutes on a slow disk, past the preflight's
 * 120 s bound, so the first task of every MR ran without an index. Indexes
 * store repository-relative paths and `codegraph sync` compares content
 * hashes, so a finished index from another workspace of the same project is a
 * valid starting point: sync then re-parses only the files that differ.
 *
 * Copies are SQLite snapshots (`VACUUM INTO` in one read transaction), never a
 * file copy: the source runs in WAL mode and Claude's CodeGraph MCP daemon may
 * be writing it, so copying `codegraph.db` beside its `-wal` can yield an
 * inconsistent database, and copying `daemon.pid` / `codegraph.lock` would
 * make the target look busy or locked.
 *
 * Trust: a seed carries one workspace's index into another MR, so a tampered
 * index would reach other MRs' agents through codegraph (file contents that
 * did not change are never re-parsed by sync). `.codegraph/` and the ready
 * marker sit in the workspace, writable by the agent in the sandbox: the
 * marker only says the index is *complete*, never that it is *trustworthy*.
 * Trust comes from the server's own records instead: only workspaces of this
 * project's own (non-fork) MRs are seed sources — every task the store has for
 * that MR recorded the project itself as the source project. Fork MRs, MRs
 * with no recorded tasks or no recorded source, and issue workspaces (their
 * agent works from issue text anyone who can file an issue wrote) are never
 * sources.
 *
 * Everything here is best-effort: any failure leaves the target as it was and
 * the preflight falls back to its existing init / sync path.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

/** Written by the runner preflight after a CodeGraph step exits 0 (docker-runner.ts codeGraphPreflightScript). */
export const CODEGRAPH_READY_MARKER = "ci-agent-ready";
/**
 * Written by the server after it seeded a workspace. A seeded index is
 * complete — only the sync onto this workspace's files may be unfinished, and
 * an interrupted sync on a complete index converges on the next run — so it is
 * never replaced again: re-seeding would throw away that sync's progress and,
 * where the sync keeps timing out, loop "overwrite → sync times out" forever.
 * The runner preflight does not read it. Only seedCodegraphIndex writes it;
 * the review view's copy (snapshotCodegraphIndex) does not, since its
 * snapshots are never seeding targets.
 */
export const CODEGRAPH_SEEDED_MARKER = "ci-agent-seeded";
const DB = "codegraph.db";
/** A live CodeGraph daemon (Claude's MCP server) writes this and removes it on shutdown. */
const DAEMON_PID = "daemon.pid";
const STALE_FILES = ["codegraph.lock", `${DB}-wal`, `${DB}-shm`];
const DEFAULT_TIMEOUT_MS = 60_000;

export type SnapshotOutcome =
  | { status: "copied" }
  | { status: "skipped"; reason: string }
  | { status: "failed"; reason: string };

/** The MR iids, among those given, whose workspaces may seed others (see "Trust" above). */
export type TrustedSeedMergeRequests = (projectId: number, mergeRequestIids: number[]) => Promise<Set<number>>;

export type SeedOutcome =
  | { status: "seeded"; from: string; replacedPartial: boolean }
  | { status: "skipped"; reason: string }
  | { status: "failed"; from: string; reason: string };

/**
 * Snapshots `<from>/.codegraph/codegraph.db` into `<to>/.codegraph/codegraph.db`
 * (plus `.gitignore`). The new database is written to a temporary name,
 * checked with `pragma quick_check`, and only then renamed into place after
 * the target's stale lock / WAL files are removed. On failure the temporary
 * file is removed and the target is untouched.
 */
export async function snapshotCodegraphIndex(
  from: string,
  to: string,
  options: { timeoutMs?: number; nodeExecutable?: string } = {},
): Promise<SnapshotOutcome> {
  const sourceDir = path.join(from, ".codegraph");
  const source = path.join(sourceDir, DB);
  if (!(await isFile(source))) return { status: "skipped", reason: "source has no CodeGraph index" };
  const targetDir = path.join(to, ".codegraph");
  await mkdir(targetDir, { recursive: true });
  const temporary = path.join(targetDir, `${DB}.seed-${randomUUID().slice(0, 8)}`);
  try {
    await runSnapshotChild(source, temporary, options);
    for (const name of [DB, ...STALE_FILES]) await rm(path.join(targetDir, name), { force: true });
    await rename(temporary, path.join(targetDir, DB));
    if (!(await isFile(path.join(targetDir, ".gitignore")))) {
      await copyFile(path.join(sourceDir, ".gitignore"), path.join(targetDir, ".gitignore")).catch(() => undefined);
    }
    return { status: "copied" };
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    return { status: "failed", reason: messageOf(error) };
  }
}

/**
 * Seeds a task workspace from the newest ready index of another workspace of
 * the same project. Runs only when the target has no index, or holds the
 * partial index of an interrupted init: no ready marker, no seeded marker and
 * no live daemon. A ready index, a seeded one (its sync is left to the
 * preflight), one a daemon owns, and a partial index when no seed exists (a
 * later sync may still complete it) are left alone.
 */
export async function seedCodegraphIndex(input: {
  workspaceRoot: string;
  projectId: number;
  workspacePath: string;
  trustedMergeRequests: TrustedSeedMergeRequests;
  timeoutMs?: number;
  nodeExecutable?: string;
}): Promise<SeedOutcome> {
  const targetDir = path.join(input.workspacePath, ".codegraph");
  const hasIndex = await isFile(path.join(targetDir, DB));
  if (hasIndex) {
    if (await exists(path.join(targetDir, CODEGRAPH_READY_MARKER))) return { status: "skipped", reason: "index is ready" };
    if (await exists(path.join(targetDir, CODEGRAPH_SEEDED_MARKER))) return { status: "skipped", reason: "index was seeded; the preflight syncs it" };
    if (await exists(path.join(targetDir, DAEMON_PID))) return { status: "skipped", reason: "a CodeGraph daemon owns the index" };
  }
  const seed = await findCodegraphSeed(input.workspaceRoot, input.projectId, input.workspacePath, input.trustedMergeRequests);
  if (!seed) return { status: "skipped", reason: "no ready index in a trusted workspace of this project" };
  const outcome = await snapshotCodegraphIndex(seed, input.workspacePath, input);
  if (outcome.status === "copied") {
    // Best-effort: without the marker the next task would only re-seed once more.
    await writeFile(path.join(targetDir, CODEGRAPH_SEEDED_MARKER), `${seed}\n`).catch(() => undefined);
    return { status: "seeded", from: seed, replacedPartial: hasIndex };
  }
  return { status: "failed", from: seed, reason: outcome.reason };
}

/**
 * The trusted MR workspace of the same project whose index most recently
 * finished a CodeGraph step, by the ready marker's mtime. MR workspaces are
 * named `<projectId>-mr-<iid>[-g<generation>]` directly under the workspace
 * root (workspace.ts); anything else (issue workspaces, review views) is not a
 * candidate. One trust lookup covers every candidate.
 */
export async function findCodegraphSeed(
  workspaceRoot: string,
  projectId: number,
  exclude: string,
  trustedMergeRequests: TrustedSeedMergeRequests,
): Promise<string | undefined> {
  const pattern = new RegExp(`^${projectId}-mr-(\\d+)(?:-g\\d+)?$`);
  const entries = await readdir(workspaceRoot, { withFileTypes: true }).catch(() => []);
  const ready: Array<{ path: string; iid: number; mtimeMs: number }> = [];
  for (const entry of entries) {
    const match = entry.isDirectory() ? pattern.exec(entry.name) : null;
    if (!match) continue;
    const candidate = path.join(workspaceRoot, entry.name);
    if (path.resolve(candidate) === path.resolve(exclude)) continue;
    const marker = await stat(path.join(candidate, ".codegraph", CODEGRAPH_READY_MARKER)).catch(() => undefined);
    if (!marker?.isFile() || !(await isFile(path.join(candidate, ".codegraph", DB)))) continue;
    ready.push({ path: candidate, iid: Number(match[1]), mtimeMs: marker.mtimeMs });
  }
  if (ready.length === 0) return undefined;
  const trusted = await trustedMergeRequests(projectId, [...new Set(ready.map((item) => item.iid))]);
  const best = ready.filter((item) => trusted.has(item.iid)).sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
  return best?.path;
}

/**
 * Trusted seed MRs from the store: every task recorded for the MR names this
 * project as its source project. A fork task, a task without a recorded
 * source, or no task at all makes the MR untrusted.
 */
export function trustedSeedMergeRequestsFrom(store: {
  listMergeRequestSourceProjectIds(projectId: number, mergeRequestIids: number[]): Promise<Map<number, Array<number | null>>>;
}): TrustedSeedMergeRequests {
  return async (projectId, iids) => {
    const sources = await store.listMergeRequestSourceProjectIds(projectId, iids);
    return new Set(iids.filter((iid) => {
      const ids = sources.get(iid);
      return Boolean(ids?.length) && ids!.every((id) => id === projectId);
    }));
  };
}

/**
 * `node:sqlite` is synchronous and a snapshot of a ~100 MB index takes ~10 s
 * on a slow disk, so it runs in a child Node process: the server's event loop
 * stays free and the timeout can kill it. The child prints `ok` or exits
 * non-zero with the reason on stderr.
 */
const SNAPSHOT_SCRIPT = `
const { DatabaseSync } = require("node:sqlite");
const [source, target] = process.argv.slice(1);
const db = new DatabaseSync(source, { readOnly: true });
try { db.exec("VACUUM INTO '" + target.replaceAll("'", "''") + "'"); } finally { db.close(); }
const out = new DatabaseSync(target, { readOnly: true });
try {
  const check = out.prepare("pragma quick_check").get();
  const result = check && Object.values(check)[0];
  if (result !== "ok") throw new Error("quick_check: " + String(result));
  const files = out.prepare("select count(*) as c from files").get();
  if (!files || !(Number(files.c) > 0)) throw new Error("snapshot has no indexed files");
} finally { out.close(); }
process.stdout.write("ok");
`;

function runSnapshotChild(
  source: string,
  target: string,
  options: { timeoutMs?: number; nodeExecutable?: string },
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(options.nodeExecutable ?? process.execPath, ["--no-warnings", "-e", SNAPSHOT_SCRIPT, source, target], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`snapshot timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && stdout === "ok") resolve();
      else reject(new Error(lastLine(stderr) || `snapshot exited with status ${code}`));
    });
  });
}

function lastLine(text: string): string {
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  const error = lines.find((line) => /^(?:Error|[A-Za-z]+Error)\b/.test(line));
  return (error ?? lines.at(-1) ?? "").slice(0, 300);
}

async function isFile(target: string): Promise<boolean> {
  return (await lstat(target).catch(() => undefined))?.isFile() ?? false;
}

async function exists(target: string): Promise<boolean> {
  return Boolean(await lstat(target).catch(() => undefined));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
