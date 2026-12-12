import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { prepareVueWorkspace } from "../docker/substrate-vue-hover/prepare.ts";

describe("native Vue workspace preparation", () => {
  it("uses one fixed package manager to install the nearest pinned workspace, with hooks disabled", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "native-vue-prep-")));
    try {
      await mkdir(join(root, "packages", "app"), { recursive: true });
      await writeFile(join(root, "packages", "app", "App.vue"), "<template />");
      await writeFile(join(root, "packages", "app", "Button.vue"), "<template />");
      await writeFile(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      await writeFile(join(root, "package.json"), '{"name":"workspace"}');
      const prepare = vi.fn(async (cwd: string, args: string[], env: NodeJS.ProcessEnv, budget: number) => {
        expect(cwd).toBe(root);
        expect(args).toEqual(expect.arrayContaining([
          "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile", "--config.manage-package-manager-versions=false",
          "--registry", "https://packages.example.test/npm/",
        ]));
        expect(env).toMatchObject({ CI: "1", NODE_EXTRA_CA_CERTS: "/run/ci-agent-trust/roots.pem" });
        expect(budget).toBeGreaterThan(1000);
      });
      const options = { root, registry: "https://packages.example.test/npm/", cache: join(root, "cache"),
        files: ["packages/app/App.vue", "packages/app/Button.vue"], deadline: performance.now() + 30_000,
        caFile: "/run/ci-agent-trust/roots.pem" };
      await expect(prepareVueWorkspace(options, prepare)).resolves.toEqual({ roots: [root] });
      expect(prepare).toHaveBeenCalledTimes(1);
      await writeFile(join(root, "pnpm-workspace.yaml"), "configDependencies:\n  example: 1.0.0\n");
      await expect(prepareVueWorkspace(options, prepare)).rejects.toThrow("does not load package-manager config dependencies");
      await expect(prepareVueWorkspace({ ...options, files: ["../exit.vue"] }, prepare)).rejects.toThrow("Invalid native Vue workspace target");
      expect(prepare).toHaveBeenCalledTimes(1);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

it("validates the pinned Vue dependency descriptors before any offline install", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "native-vue-cache-")));
  try {
    await writeFile(join(root, "App.vue"), "<template />");
    await writeFile(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    await writeFile(join(root, "package.json"), '{"name":"workspace"}');
    const options = { root, registry: "https://packages.example.test/", cache: join(root, "dependency-store"),
      scratchRoot: root, files: ["App.vue"], deadline: performance.now() + 30_000 };
    const install = vi.fn();
    const prepared = await prepareVueWorkspace({ ...options, cacheMode: "prepare" }, install);
    expect(prepared.dependencyDigest).toMatch(/^[a-f0-9]{64}$/);
    const verifyDigest = (digest: string) => {
      if (digest !== prepared.dependencyDigest) throw new Error("Vue cache digest changed");
    };
    await expect(prepareVueWorkspace({ ...options, cacheMode: "offline", verifyDigest }, install)).resolves.toEqual(prepared);
    expect(install).toHaveBeenLastCalledWith(root, expect.arrayContaining(["--offline", "--frozen-lockfile", "--ignore-scripts",
      "--store-dir", join(options.cache, "store")]), expect.objectContaining({ HOME: options.scratchRoot }), expect.any(Number));
    await writeFile(join(root, "package.json"), '{"name":"another-pinned-workspace"}');
    await expect(prepareVueWorkspace({ ...options, cacheMode: "offline", verifyDigest }, install)).rejects.toThrow("digest changed");
    expect(install).toHaveBeenCalledTimes(2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

describe("native Vue workspace result", () => {
  it("allows mixed Vue/TypeScript targets and requires the trusted Vue source in the typed result", async () => {
    const { parseSubstrateViewHoverInput, parseSubstrateViewHoverResult, supportsNativeVueWorkspace } =
      await import("../apps/server/src/modules/review-view/hover-workload-contract.ts");
    const source = { runId: "vue-view", repositoryUrl: "https://git.example.test/group/project.git",
      headSha: "a".repeat(40), baseSha: "b".repeat(40), budgetMs: 45_000, maxTokensPerFile: 5000, fullFileMaxLines: 400,
      targets: [
        { fileId: "f1", path: "src/App.vue", oldPath: null, lines: [4], addedLines: [4], deletedLines: [] },
        { fileId: "f2", path: "src/logic.ts", oldPath: null, lines: [2], addedLines: [2], deletedLines: [] },
      ] };
    const input = parseSubstrateViewHoverInput(source, "https://git.example.test", supportsNativeVueWorkspace)!;
    expect(input).toEqual(source);
    const preparedCache = { language: "vue", startSha: "c".repeat(40), dependencyDigest: "d".repeat(64) };
    expect(parseSubstrateViewHoverInput({ ...source, preparedCache }, "https://git.example.test", supportsNativeVueWorkspace))
      .toMatchObject({ preparedCache });
    expect(parseSubstrateViewHoverInput({ ...source, preparedCache: { ...preparedCache, language: "go" } },
      "https://git.example.test", supportsNativeVueWorkspace)).toBeUndefined();
    const result = { headSha: source.headSha, baseSha: source.baseSha, status: "ready",
      result: { typescript: { from: "bundled", version: "5.9.3" }, vue: { version: "2.1.10" },
        head: { files: {}, diagnostics: [], unindexed: [] } } };
    expect(parseSubstrateViewHoverResult(result, input)).toEqual({ status: "ready", result: result.result });
    expect(parseSubstrateViewHoverResult({ ...result, result: { ...result.result, vue: undefined } }, input)).toBeUndefined();
  });
});

it("uses old and new paths of pinned moves and deletions for dependency preparation", async () => {
  const { changedSnapshotFiles } = await import("../docker/substrate-review/hover-snapshots.ts");
  const result = changedSnapshotFiles(["R100", "old.vue", "new.vue", "A", "added.ts", "D", "deleted.go", "M", "normal.go", ""].join("\0"));
  expect(result).toEqual({ head: ["new.vue", "added.ts", "normal.go"], base: ["old.vue", "deleted.go", "normal.go"] });
});
