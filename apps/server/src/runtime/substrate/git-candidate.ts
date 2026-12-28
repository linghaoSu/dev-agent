import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sha = /^[a-f0-9]{40}$/;
const digest = /^[a-f0-9]{64}$/;
const candidateRef = "refs/ci-agent/candidate";
const maxBundleBytes = 8 * 1024 * 1024;
const maxObjectBytes = 32 * 1024 * 1024;
const maxInflatedBytes = 192 * 1024 * 1024;
const maxObjects = 5_000;
const limits = 'ulimit -v 524288 && ulimit -f 65536 && ulimit -t 25 && exec git "$@"';

export interface SubstrateGitCandidate {
  candidateSha: string;
  candidateTree: string;
  bundleSha256: string;
  bytes: Uint8Array;
}

export type SubstrateCandidateScope =
  | { kind: "implementation"; baseSha: string; commitEmail?: string }
  | { kind: "rebase"; sourceSha: string; targetSha: string; requireLinear?: boolean }
  | { kind: "commits"; sourceSha: string; targetSha: string };

export interface VerifiedGitCandidate {
  workspacePath: string;
  candidateSha: string;
  candidateTree: string;
}

/**
 * Import objects only, into a server-owned bare repository. prepare() can fetch
 * the original frozen refs with read-only credentials. It never receives Actor
 * code or paths. The caller's publisher still owns authorization and the
 * remote ref lease, and may only use the verified repository inside consume().
 */
export async function withVerifiedSubstrateGitCandidate<T>(
  input: SubstrateGitCandidate,
  scope: SubstrateCandidateScope,
  prepare: (workspacePath: string) => Promise<void>,
  consume: (candidate: VerifiedGitCandidate) => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  const required = scope.kind === "implementation" ? [scope.baseSha] : [scope.sourceSha, scope.targetSha];
  const { candidateSha, candidateTree, bundleSha256 } = input;
  const verifiedExistingCommit = (scope.kind === "rebase"
    && (candidateSha === scope.sourceSha || candidateSha === scope.targetSha))
    || (scope.kind === "commits" && candidateSha === scope.sourceSha);
  if (![candidateSha, candidateTree, ...required].every(value => sha.test(value))
    || !digest.test(bundleSha256) || (!input.bytes.byteLength && !verifiedExistingCommit) || input.bytes.byteLength > maxBundleBytes) {
    throw new Error("Native Git candidate has invalid objects or bundle digest");
  }

  const bytes = Buffer.from(input.bytes);
  if (createHash("sha256").update(bytes).digest("hex") !== bundleSha256) {
    throw new Error("Native Git candidate has invalid bundle digest");
  }
  return withBareCandidate(required, prepare, signal, async ({ workspacePath, git, root }) => {
    const path = join(root, "candidate.bundle");
    if (bytes.length) await writeFile(path, bytes, { mode: 0o600, flag: "wx" });
    if (bytes.length) {
      if (await git(["bundle", "list-heads", path]) !== `${candidateSha} ${candidateRef}`) {
        throw new Error("Native Git candidate advertises an unexpected ref");
      }
      const packDir = join(workspacePath, "objects", "pack");
      const prior = new Set(await readdir(packDir));
      await git(["bundle", "verify", path]);
      await git(["-c", "fetch.unpackLimit=1", "fetch", "--no-tags", "--no-write-fetch-head",
        "--no-auto-maintenance", "--recurse-submodules=no", "--", path, `${candidateRef}:${candidateRef}`]);
      let count = 0;
      let inflated = 0;
      const newPacks = (await readdir(packDir)).filter(file => /^pack-[a-f0-9]{40}\.idx$/.test(file) && !prior.has(file));
      for (const pack of newPacks) {
        const oids = (await git(["verify-pack", "-v", join(packDir, pack)])).split("\n")
          .flatMap(line => /^([a-f0-9]{40})\s+(?:commit|tree|blob|tag)\s/.exec(line)?.[1] ?? []);
        count += oids.length;
        if (count > maxObjects) throw new Error("Native Git candidate exceeds the object count limit");
        const sizes = (await git(["cat-file", "--batch-check=%(objectsize)"], oids.join("\n") + "\n")).split("\n");
        if (sizes.length !== oids.length || sizes.some(size => !/^\d+$/.test(size) || Number(size) > maxObjectBytes)) {
          throw new Error("Native Git candidate exceeds the object size limit");
        }
        inflated += sizes.reduce((sum, size) => sum + Number(size), 0);
        if (inflated > maxInflatedBytes) throw new Error("Native Git candidate exceeds the expanded size limit");
      }
    } else {
      await git(["update-ref", candidateRef, candidateSha]);
    }
    if (await git(["rev-parse", "--verify", `${candidateRef}^{commit}`]) !== candidateSha
      || await git(["rev-parse", "--verify", `${candidateRef}^{tree}`]) !== candidateTree) {
      throw new Error("Native Git candidate does not match its signed commit and tree");
    }
    if (scope.kind === "implementation" && scope.commitEmail !== undefined) {
      const identity = await git(["show", "-s", "--format=%P%n%ae%n%ce", candidateSha]);
      if (!scope.commitEmail || identity !== [scope.baseSha, scope.commitEmail, scope.commitEmail].join("\n")
        || candidateTree === await git(["rev-parse", scope.baseSha + "^{tree}"])) {
        throw new Error("本地候选必须是原批准人基于批准版本创建的单个非空提交。");
      }
    }
    if (scope.kind === "commits") {
      const mergeBase = await git(["merge-base", scope.targetSha, scope.sourceSha]);
      if (await git(["merge-base", scope.targetSha, candidateSha]) !== mergeBase) {
        throw new Error("Native commits candidate changed the original merge base");
      }
      const sourceTree = await git(["rev-parse", "--verify", `${scope.sourceSha}^{tree}`]);
      if (candidateTree !== sourceTree) {
        throw new Error("Native commits candidate tree differs from original source tree");
      }
      if (await git(["rev-list", "--merges", `${mergeBase}..${candidateSha}`])) {
        throw new Error("Native commits candidate history must be linear");
      }
    } else {
      await git(["merge-base", "--is-ancestor", scope.kind === "implementation" ? scope.baseSha : scope.targetSha, candidateSha]);
      if (scope.kind === "rebase" && scope.requireLinear && await git(["rev-list", "--merges", `${scope.targetSha}..${candidateSha}`])) {
        throw new Error("Reorganized commit history must be linear after rebase");
      }
    }
    signal.throwIfAborted();
    return await consume({ workspacePath, candidateSha, candidateTree });
  });
}

export async function withBareCandidate<T>(
  required: string[],
  prepare: (workspacePath: string) => Promise<void>,
  signal: AbortSignal,
  consume: (repo: { workspacePath: string; root: string;
    git: (command: string[], stdin?: string, raw?: boolean) => Promise<string> }) => Promise<T>,
): Promise<T> {
  if (!required.every(value => sha.test(value))) throw new Error("Invalid candidate reference");
  signal.throwIfAborted();
  const root = await mkdtemp(join(tmpdir(), "ci-agent-candidate-"));
  try {
    const workspacePath = join(root, "candidate.git");
    await mkdir(workspacePath, { mode: 0o700 });
    const git = async (command: string[], stdin?: string, raw = false) => {
      signal.throwIfAborted();
      try {
        const stdout = await new Promise<string>((resolve, reject) => {
          const child = execFileCallback("/bin/bash", ["-c", limits, "git-limited",
            "-c", `safe.directory=${workspacePath}`, "-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never",
            "-c", "protocol.file.allow=always", "-c", "fetch.fsckObjects=true", "-c", "transfer.fsckObjects=true", ...command,
          ], {
            cwd: workspacePath, signal, timeout: 30_000, maxBuffer: 2 * 1024 * 1024,
            env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, XDG_CONFIG_HOME: root,
              LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
              GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0" },
          }, (error, output) => error ? reject(error) : resolve(output));
          child.stdin?.on("error", reject);
          child.stdin?.end(stdin);
        });
        return raw ? stdout : stdout.trim();
      } catch {
        signal.throwIfAborted();
        throw new Error("Native Git candidate failed object verification");
      }
    };

    await git(["init", "--bare", "--template=", "--object-format=sha1"]);
    await prepare(workspacePath);
    for (const commit of required) {
      if (await git(["rev-parse", "--verify", `${commit}^{commit}`]) !== commit) {
        throw new Error("Native Git candidate does not have its frozen commit");
      }
    }
    return await consume({ workspacePath, root, git });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
