import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
// @ts-expect-error The image runs a plain ESM helper.
import { importReviewPack } from "../docker/substrate-review/checkout-pack.mjs";

const exec = promisify(execFile);

it("checks split pack headers, object reachability and expanded paths before checkout", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-receive-"));
  const git = async (...args: string[]) => (await exec("git", ["-c", "user.name=Fixture",
    "-c", "user.email=fixture@example.test", ...args], { cwd: root })).stdout.trim();
  vi.stubEnv("CI_AGENT_REVIEW_ORIGIN", "https://review.example.test");
  const fetch = vi.spyOn(globalThis, "fetch");
  try {
    await git("init", "--template=", "--object-format=sha1");
    await git("commit", "--allow-empty", "-m", "base");
    const baseSha = await git("rev-parse", "HEAD");
    const pack = async () => {
      const process = exec("git", ["pack-objects", "--stdout", "--all"], { cwd: root, encoding: "buffer" });
      // --all also reads any additional revisions through stdin.
      process.child.stdin?.end();
      return (await process).stdout;
    };
    let seq = 0;
    const receive = async (data: Buffer, targetSha: string) => {
      const cwd = join(root, String(++seq));
      await mkdir(cwd);
      await exec("git", ["init", "--template=", "--object-format=sha1"], { cwd });
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(data.subarray(0, 9));
          controller.enqueue(data.subarray(9));
          controller.close();
        },
      });
      fetch.mockResolvedValueOnce(new Response(stream, { headers: {
        "content-type": "application/octet-stream", "content-length": String(data.length),
      } }));
      await importReviewPack({ runId: "fixture", baseSha, targetSha }, cwd, AbortSignal.timeout(15_000));
      return cwd;
    };
    const small = await pack();
    await receive(small, baseSha);
    vi.stubEnv("CI_AGENT_SESSION_ORIGIN", "https://session.example.test");
    fetch.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "10" } }));
    await receive(small, baseSha);
    expect(fetch).toHaveBeenLastCalledWith("https://session.example.test/internal/substrate/session/checkout.pack",
      expect.objectContaining({ redirect: "error" }));
    vi.stubEnv("CI_AGENT_SESSION_ORIGIN", "");
    await expect(receive(small, baseSha)).rejects.toThrow("Invalid review origin");
    expect(fetch).toHaveBeenCalledTimes(3);
    fetch.mockReset();
    vi.stubEnv("CI_AGENT_SESSION_ORIGIN", undefined);
    const excess = Buffer.from(small);
    excess.writeUInt32BE(100_001, 8);
    await expect(receive(excess, baseSha)).rejects.toThrow("object count exceeded");
    await writeFile(join(root, "data"), "");
    await truncate(join(root, "data"), 9 * 1024 ** 2);
    await git("add", "data");
    const blob = await git("rev-parse", ":data");
    for (let i = 0; i < 28; i++) await git("update-index", "--add", "--cacheinfo", "100644", blob, "copy-" + i);
    await git("commit", "-m", "repeated blob");
    const head = await git("rev-parse", "HEAD");
    const amplified = await pack();
    expect(amplified.length).toBeLessThan(1024 ** 2);
    await expect(receive(amplified, baseSha)).rejects.toThrow("Unexpected checkout object set");
    await expect(receive(amplified, head)).rejects.toThrow("expanded size exceeded");
    expect(await readdir(join(root, String(seq)))).toEqual([".git"]);
  } finally {
    fetch.mockRestore();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);

it("stops a waiting Session on cancellation and never polls revoked or malformed leases", async () => {
  vi.stubEnv("CI_AGENT_SESSION_ORIGIN", "https://session.example.test");
  const input = { runId: "fixture", baseSha: "1".repeat(40), targetSha: "2".repeat(40) };
  const busy = () => new Response(null, { status: 429, headers: { "retry-after": "10" } });
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("Unexpected retry"); });
  try {
    fetch.mockResolvedValueOnce(busy());
    await expect(importReviewPack(input, ".", AbortSignal.timeout(50))).rejects.toMatchObject({ name: "AbortError" });
    for (const denied of [new Response(null, { status: 404 }), new Response(null, { status: 429 })]) {
      fetch.mockResolvedValueOnce(denied);
      await expect(importReviewPack(input, ".", AbortSignal.timeout(1000))).rejects.toThrow("Session checkout unavailable");
    }
    expect(fetch).toHaveBeenCalledTimes(3);
  } finally {
    fetch.mockRestore();
    vi.unstubAllEnvs();
  }
});
