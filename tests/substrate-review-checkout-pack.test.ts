import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { withReviewCheckoutPack } from "../apps/server/src/runtime/substrate/review-checkout-pack.ts";

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) =>
  (await exec("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd })).stdout.trim();
const project = { id: 42, pathWithNamespace: "example/tools" };
const task = {
  id: "review", project, agent: "codex", trigger: "SLASH_REVIEW", status: "RUNNING",
  mergeRequest: { iid: 6, sourceBranch: "feature", targetBranch: "main" },
  headSha: "a".repeat(40), payload: { runnerSubstrateReview: true },
} as const;
const scope = { taskId: task.id, runId: task.id, project, mergeRequestIid: 6, headSha: task.headSha,
  baseSha: "b".repeat(40), sourceProjectId: project.id, targetProjectId: project.id };
const signal = new AbortController().signal;

describe("bounded native MR checkout", () => {
  it("rejects changed identities, forks and out-of-scope runs before fetching", async () => {
    const workspace = { prepareVerifiedViewEvidence: vi.fn() };
    for (const invalid of [{ taskId: "other" }, { runId: "other" }, { project: { ...project, id: 41 } },
      { project: { ...project, pathWithNamespace: "example/other" } }, { mergeRequestIid: 7 },
      { targetProjectId: 40 }, { sourceProjectId: 41 }, { headSha: scope.baseSha }, { baseSha: "HEAD" }]) {
      await expect(withReviewCheckoutPack(task, { ...scope, ...invalid }, workspace, signal, vi.fn())).rejects.toThrow("binding");
    }
    for (const input of [
      { ...task, status: "COMPLETED" }, { ...task, privateReviewQuestion: true },
      { ...task, trigger: "SLASH_FIX" }, { ...task, payload: {} },
      { ...task, mergeRequest: { ...task.mergeRequest, sourceProject: { ...project, id: 41 } } },
    ] as const) {
      await expect(withReviewCheckoutPack(input, scope, workspace, signal, vi.fn())).rejects.toThrow("binding");
    }
    expect(workspace.prepareVerifiedViewEvidence).not.toHaveBeenCalled();
  });

  it.each([
    { bytes: 65 * 1024 * 1024, copies: 1, reason: "inflated size" },
    { bytes: 1024 * 1024, copies: 257, reason: "expanded tree" },
    { bytes: 4097, copies: 32769, reason: "expanded tree" },
  ])("rejects $copies paths to a $bytes-byte object before delivery", async ({ bytes, copies, reason }) => {
    const root = await mkdtemp(join(tmpdir(), "checkout-limits-"));
    const local = (...args: string[]) => git(root, ...args);
    try {
      await local("init", "--bare", "--template=", "--object-format=sha1");
      await writeFile(join(root, "sample"), "");
      await truncate(join(root, "sample"), bytes);
      const blob = await local("hash-object", "-w", "sample");
      // Build a tree directly. Do not expand the synthetic checkout in CI.
      const list = Array.from({ length: copies }, (_, i) => `100644 blob ${blob}\titem-${i}\n`).join("");
      await writeFile(join(root, "entries"), list);
      const tree = (await exec("/bin/bash", ["-c", "git mktree < entries"], { cwd: root })).stdout.trim();
      const headSha = await local("-c", "user.name=Fixture", "-c", "user.email=test@example.test", "commit-tree", tree, "-m", "fixture");
      const release = vi.fn(async () => undefined);
      const workspace = { prepareVerifiedViewEvidence: async () => ({ workspacePath: root, release }) };
      const consume = vi.fn();
      await expect(withReviewCheckoutPack({ ...task, headSha }, { ...scope, headSha, baseSha: headSha },
        workspace, signal, consume)).rejects.toThrow(reason);
      expect(consume).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledOnce();
      await expect(access(join(root, "review.pack"))).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("restores the exact diff offline with no earlier or unrelated objects and always releases the source", async () => {
    const root = await mkdtemp(join(tmpdir(), "checkout-source-"));
    const source = join(root, "source");
    const reader = join(root, "reader");
    const local = (...args: string[]) => git(source, ...args);
    try {
      await mkdir(source);
      await mkdir(reader);
      await local("init", "--initial-branch=main", "--template=", "--object-format=sha1");
      await local("config", "user.name", "Fixture");
      await local("config", "user.email", "fixture@example.test");
      await writeFile(join(source, "old"), "not in review");
      await local("add", "old");
      await local("commit", "-m", "earlier");
      const earlier = await local("rev-parse", "HEAD");
      const deleted = await local("rev-parse", "HEAD:old");
      await local("rm", "old");
      await writeFile(join(source, "app"), "base\n");
      await local("add", "app");
      await local("commit", "-m", "base");
      const baseSha = await local("rev-parse", "HEAD");
      await writeFile(join(source, "app"), "review\n");
      await local("commit", "-am", "head");
      const headSha = await local("rev-parse", "HEAD");
      await local("switch", "--orphan", "other");
      await local("commit", "--allow-empty", "-m", "other");
      const unrelated = await local("rev-parse", "HEAD");
      await local("checkout", "main");
      const cwd = join(root, "evidence");
      const prepareVerifiedViewEvidence = vi.fn(async () => {
        await git(root, "clone", "--bare", "--no-local", source, cwd);
        await git(cwd, "config", "fixture.marker", "unexported-config");
        return { workspacePath: cwd, release: () => rm(cwd, { recursive: true, force: true }) };
      });
      const workspace = { prepareVerifiedViewEvidence };
      await withReviewCheckoutPack({ ...task, headSha }, { ...scope, headSha, baseSha }, workspace, signal,
        async ({ path, size, binding }) => {
          expect(binding).toEqual({ ...scope, headSha, baseSha });
          const bytes = await readFile(path);
          expect(bytes.length).toBe(size);
          expect(bytes.includes("unexported-config")).toBe(false);
          await git(reader, "init", "--template=", "--object-format=sha1");
          await writeFile(join(reader, ".git", "shallow"), baseSha + "\n");
          // Import only the recorded pack, with no remote, alternates or source access.
          await exec("/bin/bash", ["-c", 'git unpack-objects < "$1"', "import", path], { cwd: reader });
          await git(reader, "checkout", "--detach", headSha);
          expect(await git(reader, "rev-parse", "HEAD")).toBe(headSha);
          expect(await git(reader, "diff", baseSha, headSha)).toBe(await local("diff", baseSha, headSha));
          expect(await git(reader, "rev-list", "HEAD")).toBe(headSha + "\n" + baseSha);
          for (const id of [earlier, deleted, unrelated]) await expect(git(reader, "cat-file", "-e", id)).rejects.toThrow();
        });
      expect(prepareVerifiedViewEvidence).toHaveBeenCalledWith(project, headSha, expect.any(AbortSignal));
      await expect(access(cwd)).rejects.toThrow();
      await local("merge", "--allow-unrelated-histories", "--no-edit", "other");
      const merged = await local("rev-parse", "HEAD");
      await expect(withReviewCheckoutPack({ ...task, headSha: merged }, { ...scope, headSha: merged, baseSha },
        workspace, signal, vi.fn())).rejects.toThrow("single-base");
      await expect(access(cwd)).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
