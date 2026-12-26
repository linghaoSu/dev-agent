import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readdir, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { WorkspaceProvider } from "../apps/server/src/workspace.ts";
import { streamLargeReviewCheckoutPack } from "../apps/server/src/runtime/substrate/review-checkout-pack.ts";

const exec = promisify(execFile);
const project = { id: 42, pathWithNamespace: "example/tools" };
const task = {
  id: "review", project, agent: "codex", trigger: "SLASH_REVIEW", status: "RUNNING",
  mergeRequest: { iid: 6, sourceBranch: "feature", targetBranch: "main" },
  headSha: "a".repeat(40), payload: { runnerSubstrateReview: true },
} as const;
const scope = { taskId: task.id, runId: task.id, project, mergeRequestIid: 6, headSha: task.headSha,
  baseSha: "b".repeat(40), sourceProjectId: project.id, targetProjectId: project.id };
const current = async () => true;

it("rejects the server temp directory before fetching any source", async () => {
  const workspace = { prepareVerifiedViewEvidence: vi.fn() };
  await expect(streamLargeReviewCheckoutPack(task, scope, workspace, new AbortController().signal,
    tmpdir(), current, vi.fn())).rejects.toThrow("private scratch");
  expect(workspace.prepareVerifiedViewEvidence).not.toHaveBeenCalled();
});

it.runIf(process.platform === "linux")(
  "streams a pack above 64 MiB and a repeated checkout above 256 MiB under fetch limits", async () => {
    const dir = await mkdtemp(join(tmpdir(), "checkout-quota-"));
    const volume = join(dir, "volume");
    const src = join(dir, "fixture");
    const git = async (...args: string[]) => (await exec("git", ["-c", "core.hooksPath=/dev/null",
      "-c", "user.name=Fixture", "-c", "user.email=test@example.test", ...args], { cwd: src })).stdout.trim();
    try {
      await mkdir(volume, { mode: 0o700 });
      await mkdir(src);
      await git("init", "--template=", "--object-format=sha1");
      await git("commit", "--allow-empty", "-m", "base");
      const baseSha = await git("rev-parse", "HEAD");
      for (let n = 0; n < 3; n++) {
        const name = "sample-" + n;
        for (let i = 0; i < 24; i++) await appendFile(join(src, name), randomBytes(1024 ** 2));
        await git("add", name);
        const blob = await git("rev-parse", ":" + name);
        for (let i = 0; i < 3; i++) await git("update-index", "--add", "--cacheinfo", "100644", blob, name + "-" + i);
      }
      await git("commit", "-m", "synthetic pack");
      const headSha = await git("rev-parse", "HEAD");
      const lease = join(volume, "active");
      const workspace = new WorkspaceProvider({ gitlabUrl: "https://fixture.example", gitlabToken: "",
        workspaceRoot: dir, defaultBranch: "main" });
      // Substitute only the fixture transport. Keep process group, limits and cleanup.
      await writeFile(join(dir, "git"), `#!/bin/bash
set -eu
if [[ " $* " == *" fetch "* ]]; then
  [[ "$(ulimit -f)" == 1572864 && "$(ulimit -v)" == 1048576 && "$(ulimit -t)" == 60 ]]
  [[ " $* " == *" fetch.unpackLimit=1 "* && " $* " == *" --no-auto-maintenance "* ]]
  [[ " $* " == *" https://fixture.example/example/tools.git "* ]]
  for sha in "$@"; do :; done
  exec /usr/bin/git -c fetch.unpackLimit=1 fetch --no-auto-maintenance --no-tags -- "$(/usr/bin/dirname "$0")/fixture" "$sha"
fi
exec /usr/bin/git "$@"
`, { mode: 0o700 });
      vi.stubEnv("PATH", dir + ":" + process.env.PATH);
      const prepare = vi.spyOn(workspace, "prepareVerifiedViewEvidence");
      const run = (authorized: () => Promise<boolean>, open: (metadata: { size: number; sha256: string }) => Writable,
        signal = new AbortController().signal) => streamLargeReviewCheckoutPack({ ...task, headSha },
        { ...scope, baseSha, headSha }, workspace, signal, volume, authorized, open);
      const closed = vi.fn();
      const sentinel = join(volume, "another-task");
      await writeFile(sentinel, "untouched");
      await expect(run(current, closed)).rejects.toThrow("dedicated scratch");
      expect(await readdir(volume)).toEqual(["another-task"]);
      await rm(sentinel);
      await mkdir(lease);
      await expect(run(current, closed)).rejects.toMatchObject({ code: "EEXIST" });
      await rmdir(lease);
      expect(prepare).not.toHaveBeenCalled();
      await expect(streamLargeReviewCheckoutPack(task, scope, workspace, new AbortController().signal,
        volume, current, closed)).rejects.toThrow("Bounded Git fetch failed");
      expect(await readdir(volume)).not.toContain("active");
      const deny = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      await expect(run(deny, closed)).rejects.toThrow("authorization expired");
      expect(closed).not.toHaveBeenCalled();
      const cancel = new AbortController();
      await expect(run(current, () => new Writable({ write(_bytes, _encoding, done) {
        cancel.abort();
        done();
      } }), cancel.signal)).rejects.toThrow();
      expect((await readdir(volume))).not.toContain("active");
      const hash = createHash("sha256");
      let count = 0, largest = 0;
      let sent: { size: number; sha256: string } | undefined;
      const authorize = vi.fn(async () => {
        await expect(run(current, closed)).rejects.toThrow("busy");
        return true;
      });
      await run(authorize, meta => {
        sent = meta;
        return new Writable({ write(bytes, _encoding, done) {
          count += bytes.length;
          largest = Math.max(largest, bytes.length);
          hash.update(bytes);
          done();
        } });
      });
      expect(authorize).toHaveBeenCalledTimes(2);
      expect(count).toBeGreaterThan(64 * 1024 ** 2);
      expect(largest).toBeLessThanOrEqual(64 * 1024);
      expect(sent).toEqual({ size: count, sha256: hash.digest("hex") });
      expect(await readdir(volume)).not.toContain("active");
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  }, 150_000);
