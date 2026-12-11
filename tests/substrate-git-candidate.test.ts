import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import {
  withVerifiedSubstrateGitCandidate, type SubstrateGitCandidate,
} from "../apps/server/src/runtime/substrate/git-candidate.ts";

const exec = promisify(execFile);
const ref = "refs/ci-agent/candidate";
const execGit = async (cwd: string, ...args: string[]) =>
  (await exec("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd })).stdout.trim();
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function fixture<T>(run: (input: {
  baseSha: string;
  otherSha: string;
  root: string;
  bundle(options?: { extra?: boolean; oversize?: boolean }): Promise<SubstrateGitCandidate>;
  prepare(cwd: string): Promise<void>;
}) => Promise<T>) {
  const root = await mkdtemp(join(tmpdir(), "substrate-candidate-proof-"));
  try {
    await execGit(root, "init", "--initial-branch=main", "--template=", "--object-format=sha1");
    await execGit(root, "config", "user.name", "Fixture");
    await execGit(root, "config", "user.email", "fixture@example.test");
    await execGit(root, "commit", "--allow-empty", "-m", "Original");
    const baseSha = await execGit(root, "rev-parse", "HEAD");
    await execGit(root, "branch", "fixture-base", baseSha);
    await execGit(root, "checkout", "--orphan", "unrelated");
    await execGit(root, "commit", "--allow-empty", "-m", "Unrelated");
    const otherSha = await execGit(root, "rev-parse", "HEAD");
    await execGit(root, "checkout", "main");
    const prepare = async (cwd: string) => {
      await execGit(cwd, "fetch", "--no-tags", "--", root, baseSha, otherSha);
    };
    const bundle = async ({ extra = false, oversize = false } = {}) => {
      const name = join(root, "candidate.bundle");
      await writeFile(join(root, "fixture.txt"), oversize ? Buffer.alloc(33 * 1024 * 1024, "x") : "Changed");
      await writeFile(join(root, ".gitmodules"),
        '[submodule "fixture"]\n\tpath = nested\n\turl = https://git.example.test/no-fetch.git\n');
      await execGit(root, "add", "--", "fixture.txt", ".gitmodules");
      await execGit(root, "commit", "-m", "Candidate");
      await execGit(root, "update-ref", ref, "HEAD");
      await execGit(root, "bundle", "create", name, ref, ...(extra ? ["refs/heads/unrelated"] : []), `^${baseSha}`);
      const bytes = await readFile(name);
      return { candidateSha: await execGit(root, "rev-parse", "HEAD"),
        candidateTree: await execGit(root, "rev-parse", "HEAD^{tree}"), bundleSha256: sha256(bytes), bytes };
    };
    return await run({ baseSha, otherSha, root, bundle, prepare });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("native Git candidate import", () => {
  it("provides one exact candidate inside an isolated bare repository and removes it after use", async () => {
    await fixture(async ({ baseSha, otherSha, bundle, prepare }) => {
      const input = await bundle();
      let path: string | undefined;
      const result = await withVerifiedSubstrateGitCandidate(input, { kind: "rebase", sourceSha: otherSha, targetSha: baseSha },
        prepare, async ({ workspacePath, candidateSha, candidateTree }) => {
          path = workspacePath;
          expect(await execGit(workspacePath, "rev-parse", "--is-bare-repository")).toBe("true");
          expect(await execGit(workspacePath, "rev-parse", ref)).toBe(candidateSha);
          expect(await execGit(workspacePath, "show", `${candidateSha}:fixture.txt`)).toBe("Changed");
          expect(await execGit(workspacePath, "config", "--local", "--name-only", "--list")).not.toContain("submodule");
          expect(await readdir(workspacePath)).not.toContain("nested");
          return candidateTree;
        }, new AbortController().signal);
      expect(result).toBe(input.candidateTree);
      await expect(readdir(path!)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it("can reuse a trusted original object without accepting an empty bundle for a new commit", async () => {
    await fixture(async ({ baseSha, otherSha, prepare, root }) => {
      const bytes = Buffer.alloc(0);
      const candidate = { candidateSha: baseSha, candidateTree: await execGit(root, "rev-parse", `${baseSha}^{tree}`),
        bundleSha256: sha256(bytes), bytes };
      const consume = vi.fn(async ({ candidateSha }: { candidateSha: string }) => candidateSha);
      const scope = { kind: "rebase" as const, sourceSha: otherSha, targetSha: baseSha };
      const signal = new AbortController().signal;
      await expect(withVerifiedSubstrateGitCandidate(candidate, scope, prepare, consume, signal)).resolves.toBe(baseSha);
      await expect(withVerifiedSubstrateGitCandidate({ ...candidate, candidateSha: "e".repeat(40) },
        scope, prepare, consume, signal)).rejects.toThrow("bundle digest");
      expect(consume).toHaveBeenCalledTimes(1);
    });
  });

  it("rejects changed digests, incorrect ancestry and tree proof before publisher entry", async () => {
    await fixture(async ({ baseSha, otherSha, bundle, prepare }) => {
      const input = await bundle();
      const consume = vi.fn();
      const signal = new AbortController().signal;
      await expect(withVerifiedSubstrateGitCandidate({ ...input, bundleSha256: "0".repeat(64) },
        { kind: "implementation", baseSha }, prepare, consume, signal)).rejects.toThrow("digest");
      await expect(withVerifiedSubstrateGitCandidate(input,
        { kind: "implementation", baseSha: otherSha }, prepare, consume, signal)).rejects.toThrow("verification");
      await expect(withVerifiedSubstrateGitCandidate({ ...input, candidateTree: "0".repeat(40) },
        { kind: "implementation", baseSha }, prepare, consume, signal)).rejects.toThrow("signed commit and tree");
      expect(consume).not.toHaveBeenCalled();
    });
  });

  it("rejects multiple advertised refs without forwarding a candidate", async () => {
    await fixture(async ({ baseSha, bundle, prepare }) => {
      const input = await bundle({ extra: true });
      const consume = vi.fn();
      await expect(withVerifiedSubstrateGitCandidate(input, { kind: "implementation", baseSha },
        prepare, consume, new AbortController().signal)).rejects.toThrow("unexpected ref");
      expect(consume).not.toHaveBeenCalled();
    });
  });

  it("rejects a small transferred bundle containing a large expanded object", async () => {
    await fixture(async ({ baseSha, bundle, prepare }) => {
      const input = await bundle({ oversize: true });
      expect(input.bytes.byteLength).toBeLessThan(1024 * 1024);
      const consume = vi.fn();
      await expect(withVerifiedSubstrateGitCandidate(input, { kind: "implementation", baseSha },
        prepare, consume, new AbortController().signal)).rejects.toThrow("object size limit");
      expect(consume).not.toHaveBeenCalled();
    });
  });
});
