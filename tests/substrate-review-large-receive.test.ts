import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, openAsBlob } from "node:fs";
import { appendFile, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { streamLargeReviewCheckoutPack } from "../apps/server/src/runtime/substrate/review-checkout-pack.ts";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
// @ts-expect-error Native checkout is a plain ESM container entry point.
import { importReviewPack, importLargeReviewPack } from "../docker/substrate-review/checkout-pack.mjs";

const exec = promisify(execFile);

it("accepts a 72 MiB stream only with an explicit large budget and matching digest", async () => {
  const root = await mkdtemp(join(tmpdir(), "receive-large-"));
  const git = async (...args: string[]) => (await exec("git", ["-c", "user.name=Fixture", "-c",
    "user.email=fixture@example.test", ...args], { cwd: root })).stdout.trim();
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
    const scratch = join(root, "private");
    await mkdir(cwd);
    await mkdir(scratch, { mode: 0o700 });
    await exec("git", ["init", "--template=", "--object-format=sha1"], { cwd });
    const project = { id: 35, pathWithNamespace: "fixture/tools" };
    const task = { id: input.runId, project, agent: "codex", trigger: "MR_UPDATED_REVIEW", status: "RUNNING",
      mergeRequest: { iid: 9, sourceBranch: "feature", targetBranch: "main" }, headSha: targetSha,
      payload: { runnerSubstrateReview: true } } as const;
    const binding = { project, taskId: task.id, runId: task.id, mergeRequestIid: 9, sourceProjectId: 35,
      targetProjectId: 35, headSha: targetSha, baseSha };
    const transfer = new PassThrough({ highWaterMark: 64 * 1024 });
    const current = vi.fn(async () => true);
    let sent: Promise<void> | undefined;
    fetch.mockImplementationOnce(() => new Promise<Response>((resolve, reject) => {
      sent = streamLargeReviewCheckoutPack(task, binding, { async prepareVerifiedViewEvidence() {
        const workspacePath = join(scratch, "active", "bare");
        await git("clone", "--bare", "--no-local", root, workspacePath);
        return { workspacePath, release: () => rm(workspacePath, { recursive: true, force: true }) };
      } }, signal, scratch, current, meta => {
        resolve(new Response(Readable.toWeb(transfer, { strategy: { highWaterMark: 1 } }) as ReadableStream<Uint8Array>, { headers: {
          "content-type": "application/octet-stream", "content-length": String(meta.size), "x-checkout-sha256": meta.sha256,
        } }));
        return transfer;
      });
      void sent.catch(reject);
    }));
    await importLargeReviewPack(input, cwd, signal);
    await sent;
    expect(current).toHaveBeenCalledTimes(2);
    expect(await readdir(scratch)).toEqual([]);
    await exec("git", ["checkout", "--detach", targetSha], { cwd });
    for (const path of (await readdir(cwd)).filter(path => path !== ".git")) {
      expect((await stat(join(cwd, path))).size).toBe(24 * 1024 ** 2);
    }
    expect(await readdir(cwd)).toHaveLength(13);
    vi.stubEnv("CI_AGENT_SESSION_ORIGIN", "https://session.example");
    await expect(importLargeReviewPack(input, cwd, signal)).rejects.toThrow("review-only");
    expect(fetch).toHaveBeenCalledTimes(4);
  } finally {
    fetch.mockRestore();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
