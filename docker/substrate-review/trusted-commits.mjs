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
const maxCommits = 32;

export function commitsReorganizationRequest(input, changedFiles) {
  return [
    input.prompt,
    "Your workspace starts on " + input.targetSha + ". Inspect commits between the merge-base with " + input.baseSha + " and " + input.targetSha + ".",
    "Changed files in this MR (" + changedFiles.length + " total): " + JSON.stringify(changedFiles),
    "Group or split these changed files into 1 to " + maxCommits + " logical, atomic commits with clear Conventional Commit messages.",
    "Never push, use the network, or alter any file content. Every changed file must appear in at least one commit (or use [\"*\"] in a commit to include all remaining changed files).",
    'If the branch cannot be safely reorganized, return JSON only: {"refuse":true}.',
    'Otherwise return JSON only: {"commits":[{"message":"feat(scope): summary","files":["path/a","path/b"]}]}',
  ].join("\n");
}

function validPath(filePath) {
  return typeof filePath === "string" && filePath.length > 0 && !filePath.startsWith("/")
    && !filePath.includes("\0") && !filePath.includes("\ufffd")
    && !filePath.split("/").some(segment => !segment || [".", "..", ".git"].includes(segment.toLowerCase()));
}

/**
 * Rebuilds a clean linear commit history on top of merge-base(targetRef, sourceRef)
 * inside the trusted role's private volume, guaranteeing that the final tree is
 * byte-identical to sourceRef^{tree} before packaging a signed candidate bundle.
 */
export async function buildCleanCommitsCandidate(input, privateDirectory, signal, ask) {
  const repository = URL.parse(input.repositoryUrl);
  if (!repository || repository.protocol !== "https:" || repository.username || repository.password ||
      repository.search || repository.hash || !sha.test(input.targetSha) || !sha.test(input.baseSha) ||
      typeof input.sourceBranch !== "string" || !input.sourceBranch || input.sourceBranch.length > 255 ||
      typeof input.targetBranch !== "string" || !input.targetBranch || input.targetBranch.length > 255 ||
      input.sourceBranch === input.targetBranch || !identity.test(input.gitIdentity?.name ?? "") ||
      !identity.test(input.gitIdentity?.email ?? "")) {
    throw new Error("Invalid trusted commits input");
  }
  const root = await mkdtemp(join(privateDirectory, "commits-"));
  const executionSignal = AbortSignal.any([signal, AbortSignal.timeout(25 * 60_000)]);
  const env = {
    PATH: "/usr/bin:/bin", HOME: root, XDG_CONFIG_HOME: root, LANG: "C",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "/bin/false", GIT_EDITOR: "/bin/true", GIT_SEQUENCE_EDITOR: "/bin/false",
    GIT_AUTHOR_NAME: input.gitIdentity.name, GIT_AUTHOR_EMAIL: input.gitIdentity.email,
    GIT_COMMITTER_NAME: input.gitIdentity.name, GIT_COMMITTER_EMAIL: input.gitIdentity.email,
    ...(process.env.GIT_SSL_CAINFO ? { GIT_SSL_CAINFO: process.env.GIT_SSL_CAINFO } : {}),
  };
  const git = async (...args) => (await exec("git", [
    "-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
    "-c", "http.followRedirects=false", "-c", "credential.helper=", "-c", "commit.gpgSign=false", ...args,
  ], { cwd: root, signal: executionSignal, maxBuffer: 1024 * 1024, env })).stdout.trim();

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
      throw new Error("A frozen commits ref changed before checkout");
    }
    const mergeBase = await git("merge-base", targetRef, sourceRef);
    const expectedTree = await git("rev-parse", "--verify", `${sourceRef}^{tree}`);
    const diffNamesRaw = await git("diff", "--name-only", "-z", mergeBase, sourceRef);
    const changedFiles = diffNamesRaw ? diffNamesRaw.split("\0").filter(Boolean) : [];
    if (!changedFiles.length) {
      throw Object.assign(new Error("No file changes to reorganize"), { refusal: 73 });
    }
    const changedSet = new Set(changedFiles);
    const response = await ask(commitsReorganizationRequest(input, changedFiles));
    const plan = response?.commits;
    if (response?.refuse !== undefined || !Array.isArray(plan) || plan.length < 1 || plan.length > maxCommits) {
      throw Object.assign(new Error("Invalid commit reorganization plan"), { refusal: 73 });
    }

    await git("checkout", "--quiet", "--detach", mergeBase);
    const remaining = new Set(changedFiles);
    for (const entry of plan) {
      const message = typeof entry?.message === "string" ? entry.message.trim() : "";
      if (!message || Buffer.byteLength(message) > 4096 || message.includes("\0") || !Array.isArray(entry?.files) || !entry.files.length) {
        throw Object.assign(new Error("Invalid commit entry in reorganization plan"), { refusal: 73 });
      }
      const targets = entry.files.includes("*") ? [...remaining] : entry.files;
      if (!targets.length) continue;
      for (const filePath of targets) {
        if (!validPath(filePath) || !changedSet.has(filePath)) {
          throw Object.assign(new Error("Commit plan referenced an invalid or unchanged file"), { refusal: 73 });
        }
        remaining.delete(filePath);
        const existsInSource = await git("cat-file", "-e", `${sourceRef}:${filePath}`).then(() => true, () => false);
        if (existsInSource) {
          await git("--literal-pathspecs", "checkout", sourceRef, "--", filePath);
        } else {
          await git("--literal-pathspecs", "rm", "-f", "--ignore-unmatch", "--", filePath);
        }
      }
      const staged = await git("diff", "--cached", "--name-only");
      if (!staged) continue;
      await git("commit", "--quiet", "-m", message);
    }

    const candidateTree = await git("rev-parse", "--verify", "HEAD^{tree}");
    if (remaining.size > 0 || candidateTree !== expectedTree) {
      throw Object.assign(new Error("Reorganized tree does not match original MR HEAD tree"), { refusal: 73 });
    }
    const candidateSha = await git("rev-parse", "--verify", "HEAD^{commit}");
    let bytes = Buffer.alloc(0);
    if (candidateSha !== input.targetSha) {
      const bundlePath = join(root, "candidate.bundle");
      await git("update-ref", candidateRef, candidateSha);
      await git("bundle", "create", bundlePath, candidateRef, `^${mergeBase}`);
      const info = await stat(bundlePath);
      if (!info.isFile() || info.size === 0 || info.size > maxBundleBytes) {
        throw new Error("The commits bundle exceeds the candidate limit");
      }
      bytes = await readFile(bundlePath, { signal: executionSignal });
    }
    return {
      targetSha: input.targetSha, baseSha: input.baseSha, candidateSha, candidateTree,
      bundleSha256: createHash("sha256").update(bytes).digest("hex"), bundle: bytes.toString("base64url"),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
