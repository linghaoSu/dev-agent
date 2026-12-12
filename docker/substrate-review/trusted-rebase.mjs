import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const sha = /^[a-f0-9]{40}$/;
const identity = /^[^<>\x00-\x1f\x7f]{1,256}$/;
const candidateRef = "refs/ci-agent/candidate";
const sourceRef = "refs/ci-agent/source";
const targetRef = "refs/ci-agent/target";
const maxBundleBytes = 8 * 1024 * 1024;

/** Git runs in the trusted role's private volume. Nothing in this store is mounted by a coding process. */
export async function buildCleanRebaseCandidate(input, privateDirectory, signal) {
  const repository = URL.parse(input.repositoryUrl);
  if (!repository || repository.protocol !== "https:" || repository.username || repository.password ||
      repository.search || repository.hash || !sha.test(input.targetSha) || !sha.test(input.baseSha) ||
      typeof input.sourceBranch !== "string" || !input.sourceBranch || input.sourceBranch.length > 255 ||
      typeof input.targetBranch !== "string" || !input.targetBranch || input.targetBranch.length > 255 ||
      input.sourceBranch === input.targetBranch || !identity.test(input.gitIdentity?.name ?? "") ||
      !identity.test(input.gitIdentity?.email ?? "")) {
    throw new Error("Invalid trusted rebase input");
  }
  const root = await mkdtemp(join(privateDirectory, "rebase-"));
  const executionSignal = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
  const env = {
    PATH: "/usr/bin:/bin", HOME: root, XDG_CONFIG_HOME: root, LANG: "C",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "/bin/false", GIT_EDITOR: "/bin/false", GIT_SEQUENCE_EDITOR: "/bin/false",
    GIT_COMMITTER_NAME: input.gitIdentity.name, GIT_COMMITTER_EMAIL: input.gitIdentity.email,
    ...(process.env.GIT_SSL_CAINFO ? { GIT_SSL_CAINFO: process.env.GIT_SSL_CAINFO } : {}),
  };
  const git = async (...args) => (await exec("git", [
    "-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
    "-c", "http.followRedirects=false", "-c", "credential.helper=", "-c", "commit.gpgSign=false", ...args,
  ], { cwd: root, signal: executionSignal, maxBuffer: 128 * 1024, env })).stdout.trim();

  try {
    const sourceBranch = `refs/heads/${input.sourceBranch}`;
    const targetBranch = `refs/heads/${input.targetBranch}`;
    await git("check-ref-format", sourceBranch);
    await git("check-ref-format", targetBranch);
    await git("init", "--quiet", "--template=", "--object-format=sha1");
    await git("-c", "http.extraHeader=Authorization: Bearer substrate-egress-placeholder", "fetch", "--no-tags",
      "--no-auto-maintenance", "--recurse-submodules=no", "--", repository.href,
      `${sourceBranch}:${sourceRef}`, `${targetBranch}:${targetRef}`);
    if (await git("rev-parse", "--verify", `${sourceRef}^{commit}`) !== input.targetSha ||
        await git("rev-parse", "--verify", `${targetRef}^{commit}`) !== input.baseSha) {
      throw new Error("A frozen rebase ref changed before checkout");
    }
    if (await git("rev-list", "--merges", "--max-count=1", `${targetRef}..${sourceRef}`)) {
      throw new Error("The clean rebase role requires a linear feature history");
    }
    await git("checkout", "--quiet", "--detach", sourceRef);
    try {
      await git("rebase", "--quiet", "--merge", "--no-autostash", "--no-fork-point", "--no-update-refs",
        "--committer-date-is-author-date", targetRef);
    } catch {
      executionSignal.throwIfAborted();
      throw new Error("The trusted role could not perform a clean rebase");
    }
    const candidateSha = await git("rev-parse", "--verify", "HEAD^{commit}");
    const candidateTree = await git("rev-parse", "--verify", "HEAD^{tree}");
    await git("merge-base", "--is-ancestor", targetRef, candidateSha);
    let bytes = Buffer.alloc(0);
    if (candidateSha !== input.targetSha && candidateSha !== input.baseSha) {
      const bundlePath = join(root, "candidate.bundle");
      await git("update-ref", candidateRef, candidateSha);
      await git("bundle", "create", bundlePath, candidateRef, `^${sourceRef}`, `^${targetRef}`);
      const info = await stat(bundlePath);
      if (!info.isFile() || info.size === 0 || info.size > maxBundleBytes) throw new Error("The rebase bundle exceeds the candidate limit");
      bytes = await readFile(bundlePath, { signal: executionSignal });
    }
    return { targetSha: input.targetSha, baseSha: input.baseSha, candidateSha, candidateTree,
      bundleSha256: createHash("sha256").update(bytes).digest("hex"), bundle: bytes.toString("base64url") };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
