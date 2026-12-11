import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { goPrewarmEnvironment, prewarmGoSnapshots } from "../docker/substrate-go-hover/prewarm.ts";

describe("native Go dependency preparation", () => {
  it("uses pinned snapshots with the existing Go preparer and reports dependency failures without proxy output", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "go-native-prewarm-")));
    const first = join(root, "head", "components/api"), second = join(root, "base");
    try {
      for (const dir of [first, second]) {
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "go.mod"), "module example.test/sample\n\ngo 1.27.0\n");
      }
      const config = { snapshotRoot: root, cache: join(root, "cache"), tools: "/opt/ci-agent-goindex",
        proxy: "https://package.example.test/go,direct", caFile: "/run/ci-agent-trust/roots.pem" };
      const input = { headSha: "a".repeat(40), baseSha: "b".repeat(40), timeoutMs: 40_000,
        modules: [{ side: "head", path: "components/api" }, { side: "base", path: "." }] };
      const command = vi.fn(async (request: string, env: NodeJS.ProcessEnv, budget: number) => {
        expect(JSON.parse(await readFile(request, "utf8"))).toEqual({
          modules: [first, second], binDir: join(config.cache, "bin"), src: config.tools,
        });
        expect(budget).toBe(40_000);
        expect(env).toMatchObject({ GOPROXY: "https://package.example.test/go", GONOPROXY: "none", GOVCS: "*:off",
          GOMODCACHE: join(config.cache, "mod"), CGO_ENABLED: "0", SSL_CERT_FILE: config.caFile });
        expect(env).not.toHaveProperty("NETRC");
        return { toolchain: "go1.27.1", modules: [
          { dir: first, goVersion: "go1.27.1", vendored: true },
          { dir: second, goVersion: "go1.27.0", downloadError: "server message and request URL" },
        ] };
      });
      expect(await prewarmGoSnapshots(input, config, command)).toEqual({
        state: "partial", headSha: input.headSha, baseSha: input.baseSha, toolchain: "go1.27.1",
        modules: [{ side: "head", path: "components/api", state: "ready", toolchain: "go1.27.1", vendored: true },
          { side: "base", path: ".", state: "dependencies-incomplete", toolchain: "go1.27.0" }],
      });
      await symlink(second, join(root, "head", "other"));
      await expect(prewarmGoSnapshots({ ...input, modules: [{ side: "head", path: "other" }] }, config, command))
        .rejects.toThrow("outside its pinned snapshot");
      await expect(prewarmGoSnapshots({ ...input, modules: [{ side: "head", path: "../base" }] }, config, command))
        .rejects.toThrow("Invalid native Go snapshot module");
      expect(command).toHaveBeenCalledTimes(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("requires a credential-free HTTPS module proxy when preparing", () => {
    const config = { snapshotRoot: "/snapshots", cache: "/cache", tools: "/tools" };
    for (const proxy of ["direct", "off", "http://package.example.test", "https://user@package.example.test"]) {
      expect(() => goPrewarmEnvironment({ ...config, proxy })).toThrow("permitted HTTPS module proxy");
    }
  });
});
