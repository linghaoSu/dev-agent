import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { reviewSourceTrees, type IncrementalReviewGitEvidence } from "../../review-incremental.ts";

const exec = promisify(execFile);
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/** Read exact revisions through a bare repository with trusted server preparation. */
export async function readSubstrateIncrementalGit(input: {
  previousHead: string;
  head: string;
  base: string;
  signal: AbortSignal;
  prepare(repository: string, signal: AbortSignal): Promise<void>;
}): Promise<IncrementalReviewGitEvidence> {
  const { previousHead, head, base, prepare } = input;
  const commits = [head, base, previousHead];
  if (!commits.every(value => sha.test(value) && value.length === head.length)) throw new Error("Review evidence requires pinned commits");
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(60_000)]);
  signal.throwIfAborted();
  const cwd = await mkdtemp(join(tmpdir(), "ci-native-review-evidence-"));
  const git = (args: string[]) => exec("git", ["--no-replace-objects", "-c", "core.quotePath=false",
    "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, signal,
    timeout: args[0] === "ls-tree" ? 3_000 : 8000, maxBuffer: args[0] === "ls-tree" ? 4 * 1024 * 1024 : 768 * 1024, env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: cwd, XDG_CONFIG_HOME: cwd,
      LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null", GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1",
    } });
  try {
    await git(["init", "--bare", "--template=", "--object-format=" + (head.length === 64 ? "sha256" : "sha1")]);
    await prepare(cwd, signal);
    signal.throwIfAborted();
    // --revs-only can omit unresolved arguments. Match the complete ordered output, including duplicates.
    const resolved = await git(["rev-parse", "--revs-only", ...commits.map(commit => `${commit}^{commit}`)]);
    if (resolved.stdout !== commits.join("\n") + "\n") throw new Error("Review evidence commit changed");
    try { await git(["merge-base", "--is-ancestor", previousHead, head]); }
    catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === 1) return { ancestor: false };
      throw error;
    }
    const diff = async (from: string) => (await git(["diff", "-U0", "--no-color", "--no-ext-diff", "--no-textconv",
      "--find-renames", "--src-prefix=a/", "--dst-prefix=b/", from, head, "--"])).stdout;
    const delta = diff(previousHead);
    const [incremental, full] = await Promise.all([delta, base === previousHead ? delta : diff(base)]);
    const sources = incremental ? await reviewSourceTrees(async args => (await git(args)).stdout, head, previousHead) : undefined;
    return { ancestor: true, incremental, full, sources };
  } finally { await rm(cwd, { recursive: true, force: true }); }
}
