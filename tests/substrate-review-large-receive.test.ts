import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, openAsBlob } from "node:fs";
import { appendFile, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import type { Task } from "../packages/shared/src/index.ts";
import { registerReviewCheckoutIntake } from "../apps/server/src/runtime/substrate/review-checkout-intake.ts";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
// @ts-expect-error Native checkout is a plain ESM container entry point.
import { importReviewPack, importLargeReviewPack } from "../docker/substrate-review/checkout-pack.mjs";

const exec = promisify(execFile);

it("accepts a 72 MiB stream only with an explicit large budget and matching digest", async () => {
  const root = await mkdtemp(join(tmpdir(), "receive-large-"));
  const git = async (...args: string[]) => (await exec("git", ["-c", "user.name=Fixture", "-c",
    "user.email=fixture@example.test", ...args], { cwd: root })).stdout.trim();
  const app = Fastify();
  const realFetch = globalThis.fetch;
  const fetch = vi.spyOn(globalThis, "fetch");
  vi.stubEnv("CI_AGENT_REVIEW_ORIGIN", "https://fixture.example");
  try {
    await git("init", "--template=", "--object-format=sha1");
    await git("commit", "--allow-empty", "-m", "base");
    const baseSha = await git("rev-parse", "HEAD");
    for (let n = 0; n < 3; n++) {
      const file = "sample" + n;
      for (let j = 0; j < 24; j++) await appendFile(join(root, file), randomBytes(1024 ** 2));
      await git("add", file);
      const blob = await git("rev-parse", ":" + file);
      for (let k = 0; k < 3; k++) await git("update-index", "--add", "--cacheinfo", "100644", blob, file + "-" + k);
    }
    await git("commit", "-m", "repeated");
    const targetSha = await git("rev-parse", "HEAD");
    const input = { targetSha, baseSha, runId: "example" };
    const pack = exec("git", ["pack-objects", "--all", "--threads=1", "source"], { cwd: root });
    pack.child.stdin?.end();
    const suffix = (await pack).stdout.trim();
    const file = join(root, "source-" + suffix + ".pack");
    const hash = createHash("sha256");
    for await (const bytes of createReadStream(file)) hash.update(bytes);
    const digest = hash.digest("hex");
    const blob = await openAsBlob(file);
    expect(blob.size).toBeGreaterThan(64 * 1024 ** 2);
    const signal = AbortSignal.timeout(110_000);
    let i = 0;
    const fixture = async (sha?: string) => {
      const cwd = join(root, "checkout-" + ++i);
      await mkdir(cwd);
      await exec("git", ["init", "--template=", "--object-format=sha1"], { cwd });
      fetch.mockResolvedValueOnce(new Response(blob, { headers: {
        "content-type": "application/octet-stream", "content-length": String(blob.size),
        ...(sha && { "x-checkout-sha256": sha }),
      } }));
      return cwd;
    };
    await expect(importReviewPack(input, await fixture(digest), signal)).rejects.toThrow("Invalid checkout pack");
    await expect(importLargeReviewPack(input, await fixture(), signal)).rejects.toThrow("Invalid checkout pack");
    const invalid = await fixture("0".repeat(64));
    await expect(importLargeReviewPack(input, invalid, signal)).rejects.toThrow("Checkout digest mismatch");
    expect(await readdir(invalid)).toEqual([".git"]);
    const cwd = join(root, "receiver");
    const scratch = join(root, "ci-agent-review-packs");
    await mkdir(cwd);
    await mkdir(scratch, { mode: 0o700 });
    await exec("git", ["init", "--template=", "--object-format=sha1"], { cwd });
    const project = { id: 35, pathWithNamespace: "fixture/tools" };
    const task = { id: input.runId, project, agent: "codex", trigger: "MR_UPDATED_REVIEW", status: "RUNNING",
      mergeRequest: { iid: 9, sourceBranch: "feature", targetBranch: "main" }, headSha: targetSha,
      payload: { runnerSubstrateReview: true } } as const;
    const current = vi.fn(async () => ({ id: project.id, path_with_namespace: project.pathWithNamespace }));
    registerReviewCheckoutIntake(app, {
      gitlabOrigin: "https://git.example.test",
      projects: [{ ...project, allowUpdatedReview: true, largeReviewScratch: scratch, matchesTemplate: async (_, version) => version === "large" }],
      tasks: { getTask: async (id) => ({ ...task, id, runOwner: "worker" } as Task) },
      receipts: { checkoutLease: async () => ({
        projectId: project.id, projectPath: project.pathWithNamespace, mergeRequestIid: 9, generation: 1,
        runOwner: "worker", targetBranch: "main", headSha: targetSha, baseSha, templateVersion: "large",
        credentialId: "fixture", managerKey: "fixture", repositoryUrl: "https://git.example.test/fixture/tools.git",
      }) },
      gitlab: { getProject: current, getMergeRequest: async () => ({
        iid: 9, project_id: 35, target_project_id: 35, source_project_id: 35, source_branch: "feature", target_branch: "main",
        state: "opened", diff_refs: { head_sha: targetSha, base_sha: baseSha },
      }) },
      verify: async () => ({ atespace: "fixture", name: "checkout", uid: "actor" }),
      workspace: { async prepareVerifiedViewEvidence() {
        const other = await app.inject({ method: "GET", url: "/internal/substrate/runs/other/checkout.pack",
          headers: { authorization: "Bearer fixture", "x-checkout-budget": "large" } });
        expect(other.statusCode).toBe(429);
        expect(other.headers["retry-after"]).toBe("10");
        const workspacePath = join(scratch, "active", "bare");
        await git("clone", "--bare", "--no-local", root, workspacePath);
        return { workspacePath, release: () => rm(workspacePath, { recursive: true, force: true }) };
      } },
    });
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const endpoint = "/internal/substrate/runs/example/checkout.pack";
    const denied = await realFetch(origin + endpoint, { headers: { authorization: "Bearer fixture" } });
    expect(denied.status).toBe(404);
    expect(current).not.toHaveBeenCalled();
    const busy = () => new Response(null, { status: 429, headers: { "retry-after": "10" } });
    fetch.mockResolvedValueOnce(busy()).mockResolvedValueOnce(busy());
    await expect(importLargeReviewPack(input, cwd, signal)).rejects.toThrow("Checkout pack unavailable");
    expect(fetch).toHaveBeenCalledTimes(5);
    fetch.mockImplementationOnce(async (url, options) => {
      expect(url).toBe("https://fixture.example" + endpoint);
      const response = await realFetch(origin + endpoint, options);
      expect(Number(response.headers.get("content-length"))).toBeGreaterThan(64 * 1024 ** 2);
      return response;
    });
    await importLargeReviewPack(input, cwd, signal);
    expect(current).toHaveBeenCalledTimes(3);
    expect(await readdir(scratch)).toEqual([]);
    await exec("git", ["checkout", "--detach", targetSha], { cwd });
    for (const path of (await readdir(cwd)).filter(path => path !== ".git")) {
      expect((await stat(join(cwd, path))).size).toBe(24 * 1024 ** 2);
    }
    expect(await readdir(cwd)).toHaveLength(13);
    vi.stubEnv("CI_AGENT_SESSION_ORIGIN", "https://session.example");
    await expect(importLargeReviewPack(input, cwd, signal)).rejects.toThrow("review-only");
    expect(fetch).toHaveBeenCalledTimes(6);
  } finally {
    fetch.mockRestore();
    await app.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
