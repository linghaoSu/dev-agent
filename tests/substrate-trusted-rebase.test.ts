import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { withVerifiedSubstrateGitCandidate } from "../apps/server/src/runtime/substrate/git-candidate.ts";
// @ts-expect-error The standalone Manager image loads this ESM helper directly.
import { buildCleanRebaseCandidate } from "../docker/substrate-review/trusted-rebase.mjs";

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await exec("git", [
  "-c", "user.name=Developer", "-c", "user.email=dev@example.test", ...args,
], { cwd })).stdout.trim();

it("exports only a verified linear rebase from two frozen HTTPS refs and rejects drift or conflict", async () => {
  const root = await mkdtemp(join(tmpdir(), "trusted-rebase-"));
  const store = await mkdtemp(join(tmpdir(), "manager-private-"));
  const key = join(root, "tls.key");
  const cert = join(root, "tls.crt");
  const signal = AbortSignal.timeout(39_000);
  try {
    await exec("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert]);
    vi.stubEnv("GIT_SSL_CAINFO", cert);
    await git(root, "init", "--initial-branch=main", "--template=", "--object-format=sha1");
    const commit = async (file: string, text: string) => {
      await writeFile(join(root, file), text);
      await git(root, "add", "--", file);
      await git(root, "commit", "-m", text);
      await git(root, "update-server-info");
      return git(root, "rev-parse", "HEAD");
    };
    await commit("base", "start");
    await git(root, "branch", "feature");
    const baseSha = await commit("base", "main edit");
    await git(root, "checkout", "feature");
    const targetSha = await commit("feature", "feature edit");
    const server = createServer({ key: await readFile(key), cert: await readFile(cert) }, async (req, res) => {
      const path = new URL(req.url!, "https://127.0.0.1").pathname;
      if (req.method !== "GET" || req.headers.authorization !== "Bearer substrate-egress-placeholder" ||
          !/^\/(HEAD|info\/refs|objects\/[0-9a-f]{2}\/[0-9a-f]{38})$/.test(path)) {
        res.writeHead(404).end();
        return;
      }
      const bytes = await readFile(join(root, ".git", path)).catch(() => undefined);
      res.writeHead(bytes ? 200 : 404, { "content-type": "text/plain" }).end(bytes);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
      const input = { repositoryUrl: "https://127.0.0.1:" + address.port, targetSha, baseSha,
        sourceBranch: "feature", targetBranch: "main", gitIdentity: { name: "CI", email: "ci@example.test" } };
      const result = await buildCleanRebaseCandidate(input, store, signal);
      await withVerifiedSubstrateGitCandidate({ ...result, bytes: Buffer.from(result.bundle, "base64url") },
        { kind: "rebase", sourceSha: targetSha, targetSha: baseSha },
        async cwd => { await git(cwd, "fetch", "--no-tags", "--", root, targetSha, baseSha); },
        async ({ workspacePath, candidateSha }) => {
          expect(await git(workspacePath, "rev-parse", candidateSha + "^")).toBe(baseSha);
          expect(await git(workspacePath, "show", candidateSha + ":feature")).toBe("feature edit");
          expect(await git(workspacePath, "show", candidateSha + ":base")).toBe("main edit");
        }, signal);
      const changed = await commit("base", "conflicting edit");
      await expect(buildCleanRebaseCandidate(input, store, signal)).rejects.toThrow("frozen rebase ref");
      await expect(buildCleanRebaseCandidate({ ...input, targetSha: changed }, store, signal))
        .rejects.toThrow("could not perform a clean rebase");
      const last = await commit("feature2", "later feature");
      const conflict = { ...input, targetSha: last };
      const blobs = await Promise.all([baseSha + "^:base", baseSha + ":base", changed + ":base"]
        .map(ref => git(root, "rev-parse", ref)));
      const fix = () => ({ commit: changed, path: "base", blobs, parts: ["main edit and conflicting edit\n"] });
      await expect(buildCleanRebaseCandidate(conflict, store, signal, async () => ({ refuse: true })))
        .rejects.toMatchObject({ refusal: 71 });
      await expect(buildCleanRebaseCandidate(conflict, store, signal, async () => ({
        resolutions: [{ ...fix(), blobs: [...blobs].reverse() }],
      }))).rejects.toMatchObject({ refusal: 71 });
      await expect(buildCleanRebaseCandidate(conflict, store, signal, async () => ({
        resolutions: [fix(), { ...fix(), path: "feature" }],
      }))).rejects.toMatchObject({ refusal: 71 });
      const propose = vi.fn(async (prompt: string) => {
        expect(prompt).toContain(last);
        expect(prompt).toContain(baseSha);
        return { resolutions: [fix()] };
      });
      const resolved = await buildCleanRebaseCandidate(conflict, store, signal, propose);
      expect(propose).toHaveBeenCalledOnce();
      await withVerifiedSubstrateGitCandidate({ ...resolved, bytes: Buffer.from(resolved.bundle, "base64url") },
        { kind: "rebase", sourceSha: last, targetSha: baseSha },
        async cwd => { await git(cwd, "fetch", "--no-tags", "--", root, last, baseSha); },
        async ({ workspacePath, candidateSha }) => {
          expect(await git(workspacePath, "rev-parse", candidateSha + "~3")).toBe(baseSha);
          expect(await git(workspacePath, "show", candidateSha + ":feature")).toBe("feature edit");
          expect(await git(workspacePath, "show", candidateSha + ":base")).toBe("main edit and conflicting edit");
          expect(await git(workspacePath, "show", candidateSha + ":feature2")).toBe("later feature");
        }, signal);
      expect(await readdir(store)).toEqual([]);
    } finally {
      server.close();
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
    await rm(store, { recursive: true, force: true });
  }
});
