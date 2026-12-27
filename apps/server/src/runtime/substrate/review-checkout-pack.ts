import { isCodingAgentAddon } from "@ci-agent/shared";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, opendir, realpath, rmdir, stat, statfs, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ProjectRef, Task } from "@ci-agent/shared";
import type { WorkspaceProvider } from "../../workspace.ts";
import { isPinnedSubstrateReview } from "../../runner-route.ts";
import { matchesScopedMr } from "./approved-implementation.ts";
import type { ScopedMrImplementation } from "./review-config.ts";

const sha = /^[0-9a-f]{40}$/;
const maxObjects = 100_000;
const maxBytes = 64 * 1024 * 1024;
const maxTreeBytes = maxBytes * 4;
const blockSize = 4096;
const largePackBytes = 512 * 1024 * 1024;
const largeTreeBytes = 768 * 1024 * 1024;
export class LargeReviewBusy extends Error {}
let largeActive = false;
const projectMatches = (project: ProjectRef, expected: ProjectRef) =>
  project.id === expected.id && project.pathWithNamespace === expected.pathWithNamespace;

// The caller must derive this from the admitted deployment, live lease and verified
// GitLab MR, never from an Actor-supplied repository, ref or URL.
export interface ReviewCheckoutBinding {
  scopedMrImplementation?: ScopedMrImplementation;
  project: ProjectRef;
  taskId: string;
  runId: string;
  mergeRequestIid: number;
  sourceProjectId: number;
  targetProjectId: number;
  headSha: string;
  baseSha: string;
}

type CheckoutTask = Pick<Task, "id" | "project" | "mergeRequest" | "headSha" | "agent" | "payload"
  | "status" | "privateReviewQuestion" | "trigger" | "triggerActor" | "approvalActor" | "issue">;

function validate(task: CheckoutTask, binding: ReviewCheckoutBinding, sessionAgent?: "codex" | "addon-agy") {
  const { project, headSha, baseSha } = binding;
  const mr = task.mergeRequest;
  const status = sessionAgent ? "COMPLETED" : "RUNNING";
  const permittedAgent = (sessionAgent ? task.agent === sessionAgent : task.agent === "codex" || isCodingAgentAddon(task.agent)) &&
    (task.agent === "codex" || task.trigger !== "MR_UPDATED_REVIEW");
  if (!mr || !task.id || task.id !== binding.runId || task.id !== binding.taskId || task.status !== status
    || !permittedAgent
    || task.privateReviewQuestion || !isPinnedSubstrateReview(task)
    || (binding.scopedMrImplementation
      ? status !== "RUNNING" || !matchesScopedMr(binding.scopedMrImplementation, task)
      : !["MR_ASSIGNED_REVIEW", "SLASH_REVIEW", "MR_UPDATED_REVIEW"].includes(task.trigger))
    || !Number.isSafeInteger(project.id) || project.id <= 0 || !projectMatches(task.project, project)
    || !/^[\w.-]+(?:\/[\w.-]+)+$/.test(project.pathWithNamespace)
    || project.pathWithNamespace.split("/").some(part => part === "." || part === "..")
    || binding.sourceProjectId !== project.id || binding.targetProjectId !== project.id
    || (mr.sourceProject && !projectMatches(mr.sourceProject, project))
    || (mr.targetProject && !projectMatches(mr.targetProject, project))
    || !Number.isSafeInteger(mr.iid) || mr.iid <= 0 || mr.iid !== binding.mergeRequestIid
    || headSha !== task.headSha || !sha.test(headSha) || !sha.test(baseSha)) {
    throw new Error("Native review checkout binding mismatch");
  }
}

/** Produce a self-contained pack, not a clone of the server object store.
 * The consumer must mark baseSha shallow before checking connectivity.
 * The caller owns admission and must recheck the lease before delivery.
 */
export async function withReviewCheckoutPack<T>(
  task: CheckoutTask, binding: ReviewCheckoutBinding,
  workspace: Pick<WorkspaceProvider, "prepareVerifiedViewEvidence">,
  signal: AbortSignal, consume: (artifact: { path: string; size: number; binding: ReviewCheckoutBinding }, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  return produceCheckoutPack(task, binding, workspace, signal, consume);
}

// Only the review intake may opt in. A service-owned scratch directory serializes use.
export async function streamLargeReviewCheckoutPack(
  task: CheckoutTask, binding: ReviewCheckoutBinding,
  workspace: Pick<WorkspaceProvider, "prepareVerifiedViewEvidence">,
  signal: AbortSignal, volume: string,
  isCurrent: (scope: ReviewCheckoutBinding, signal: AbortSignal) => Promise<boolean>,
  open: (metadata: { size: number; sha256: string }) => Writable,
) {
  const scope = { ...binding, project: { id: binding.project.id, pathWithNamespace: binding.project.pathWithNamespace } };
  validate(task, scope);
  if (largeActive) throw new LargeReviewBusy("Large review volume busy");
  largeActive = true;
  const lease = join(volume, "active");
  const budget = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
  const recheck = async () => {
    budget.throwIfAborted();
    if (!await isCurrent(scope, budget)) throw new Error("Large review authorization expired");
    budget.throwIfAborted();
  };
  try {
    await recheck();
    const root = await stat(volume);
    if (await realpath(volume) !== volume || !root.isDirectory()
      || root.uid !== process.getuid?.() || (root.mode & 0o077) !== 0) {
      throw new Error("Large review requires private scratch");
    }
    // A dedicated leaf must be empty. Let exclusive mkdir reject an existing
    // lease without ever opening, reusing or removing another run's path.
    for await (const entry of await opendir(volume)) {
      if (entry.name !== "active") throw new Error("Large review requires dedicated scratch");
    }
    const space = async (reserveGiB: number) => {
      const fs = await statfs(volume);
      if (fs.bavail * fs.bsize < reserveGiB * 1024 ** 3) throw new Error("Insufficient review scratch space");
    };
    await space(4);
    // Atomic across server processes. Never reuse or delete a stale lease.
    await mkdir(lease, { mode: 0o700 });
    try {
      await produceCheckoutPack(task, scope, workspace, budget, async ({ path, size }, transfer) => {
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(path, { signal: transfer })) hash.update(chunk);
        const sha256 = hash.digest("hex");
        await space(1);
        await recheck();
        transfer.throwIfAborted();
        const output = open({ size, sha256 });
        await pipeline(createReadStream(path, { signal: transfer }), output, { signal: transfer });
      }, lease);
    } finally {
      await rmdir(lease);
    }
  } finally {
    largeActive = false;
  }
}

// Admission is a separate Session lease. Never relax the running-review entry point.
export async function withSessionCheckoutPack(
  task: CheckoutTask, lease: import("./session-pack-lease.ts").SessionPackLease,
  workspace: Pick<WorkspaceProvider, "prepareVerifiedViewEvidence">, signal: AbortSignal,
  consume: (artifact: { path: string; size: number }, signal: AbortSignal) => Promise<void>,
) {
  const scope = { project: { id: lease.projectId, pathWithNamespace: lease.projectPath },
    taskId: lease.taskId, runId: lease.taskId, sourceProjectId: lease.projectId, targetProjectId: lease.projectId,
    headSha: lease.headSha, baseSha: lease.baseSha, mergeRequestIid: lease.mergeRequestIid };
  return produceCheckoutPack(task, scope, workspace, signal, consume, undefined, lease.agentAddon ?? "codex");
}

async function produceCheckoutPack<T>(
  task: CheckoutTask, binding: ReviewCheckoutBinding,
  workspace: Pick<WorkspaceProvider, "prepareVerifiedViewEvidence">,
  signal: AbortSignal, consume: (artifact: { path: string; size: number; binding: ReviewCheckoutBinding }, signal: AbortSignal) => Promise<T>,
  scratchRoot?: string, sessionAgent?: "codex" | "addon-agy",
): Promise<T> {
  const packLimit = scratchRoot ? largePackBytes : maxBytes;
  const treeLimit = scratchRoot ? largeTreeBytes : maxTreeBytes;
  const limits = `ulimit -v 786432 && ulimit -t 45 && ulimit -f ${packLimit / 1024} && exec git "$@"`;
  const scope = { ...binding, project: { id: binding.project.id, pathWithNamespace: binding.project.pathWithNamespace } };
  validate(task, scope, sessionAgent);
  const { headSha, baseSha } = scope;
  const budget = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
  budget.throwIfAborted();
  const source = scratchRoot
    ? await workspace.prepareVerifiedViewEvidence(scope.project, headSha, budget, [], scratchRoot)
    : await workspace.prepareVerifiedViewEvidence(scope.project, headSha, budget);
  try {
    const cwd = source.workspacePath;
    if (scratchRoot && dirname(await realpath(cwd)) !== scratchRoot) throw new Error("Checkout source escaped its volume");
    const git = async (args: string[], stdin?: string, pack = false) => {
      budget.throwIfAborted();
      return new Promise<string>((resolve, reject) => {
        const failed = () => reject(new Error("Native review checkout pack failed"));
        const child = execFile("/bin/bash", ["-c", limits + (pack ? " >review.pack" : ""), "git-limited",
          "-c", "protocol.allow=never", "-c", "core.hooksPath=/dev/null", "-c", "pack.threads=1",
          ...(scratchRoot ? ["-c", "core.packedGitLimit=64m", "-c", "core.packedGitWindowSize=8m",
            "-c", "pack.windowMemory=32m", "-c", "pack.deltaCacheSize=8m"] : []), ...args],
        { cwd, signal: budget, timeout: 60_000, maxBuffer: maxObjects * 41, env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1",
        } }, (error, output) => error ? failed() : resolve(output.trim()));
        child.stdin?.on("error", failed);
        child.stdin?.end(stdin);
      });
    };
    // Only this fresh, private bare repo is modified. A side merge reaching a
    // second root would export unrelated history and must not be transferred.
    await writeFile(join(cwd, "shallow"), baseSha + "\n", { flag: "wx", mode: 0o600 });
    const commits = (await git(["rev-list", "--max-count=1025", "--parents", headSha])).split("\n");
    const roots = commits.filter(line => sha.test(line));
    if (commits.length > 1024 || roots.length !== 1 || roots[0] !== baseSha) {
      throw new Error("Native review checkout requires a bounded single-base history");
    }
    const objects = (await git(["rev-list", "--objects", "--no-object-names", headSha])).split("\n");
    if (objects.length > maxObjects || !objects.every(id => sha.test(id))) throw new Error("Invalid checkout object set");
    const list = objects.join("\n") + "\n";
    const sizes = (await git(["cat-file", "--batch-check=%(objectsize)"], list)).split("\n").map(Number);
    if (sizes.length !== objects.length || !sizes.every(Number.isSafeInteger)
      || sizes.some(n => n < 0 || n > maxBytes)
      || sizes.reduce((sum, n) => sum + n, 0) > treeLimit) throw new Error("Native review checkout exceeds inflated size");
    // A single Git object can be checked out at thousands of paths. Count each
    // path (including repeated subtrees) before packing, without reading names.
    const tree = await git(["ls-tree", "-rt", "--format=%(objectmode) %(objectsize)", headSha]);
    let expanded = 0;
    let entries = 0;
    for (const line of tree ? tree.split("\n") : []) {
      const [mode, raw] = line.split(" ");
      const n = mode === "040000" || mode === "160000" ? 0 : Number(raw);
      expanded += Math.max(1, Math.ceil(n / blockSize)) * blockSize;
      if (!Number.isSafeInteger(n) || n < 0 || ++entries > maxObjects || expanded > treeLimit) {
        throw new Error("Native review checkout exceeds expanded tree limit");
      }
    }
    await git(["pack-objects", "--stdout", "--no-reuse-delta", "--no-reuse-object"], list, true);
    const path = join(cwd, "review.pack");
    const { size } = await stat(path);
    if (!size || size > packLimit) throw new Error("Native review checkout exceeds pack size");
    budget.throwIfAborted();
    return await consume({ path, size, binding: scope }, budget);
  } finally {
    await source.release();
  }
}
