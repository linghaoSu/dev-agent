import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { omitUnavailableVueBase, vueHoverSnapshots } from "../docker/substrate-vue-hover/snapshots.ts";
import { MissingVueDependencies, prepareVueWorkspace, prewarmReviewRoot, prewarmVueSnapshots, vuePrewarmScope } from "../docker/substrate-vue-hover/prepare.ts";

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
        ]));
        expect(args).not.toContain("--registry");
        expect(env).toMatchObject({ CI: "1", NPM_CONFIG_USERCONFIG: "/dev/null", NODE_EXTRA_CA_CERTS: "/run/ci-agent-trust/roots.pem" });
        expect(await readFile(env.NPM_CONFIG_GLOBALCONFIG!, "utf8")).toBe("registry=https://packages.example.test/npm/\n");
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

it("uses the project's default and scoped registries in the real pnpm config", async () => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "review-vue-registry-")));
  try {
    const head = join(workspace, "head");
    await mkdir(head);
    await writeFile(join(head, "package.json"), '{"name":"fixture"}');
    await writeFile(join(head, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    const registry = "https://packages.example.test/";
    const options = { cache: join(workspace, "cache"), registry, deadline: performance.now() + 30_000 };
    const seen: string[] = [];
    const run = async (cwd: string, args: string[], env: NodeJS.ProcessEnv) => {
      expect(args.some(arg => arg === "--registry" || arg.startsWith("--registry="))).toBe(false);
      const config = { cwd, env: { ...env, PATH: process.env.PATH } };
      for (const key of ["registry", "@example:registry"]) {
        const result = await promisify(execFile)("pnpm", ["config", "get", key, "--location=project"], config);
        seen.push(result.stdout.trim());
      }
    };
    await expect(prewarmReviewRoot(workspace, options, run)).resolves.toMatchObject({ status: "prewarmed" });
    await writeFile(join(head, ".npmrc"), "registry=https://registry.example.test/\n@example:registry=https://scope.example.test/\n");
    await expect(prewarmReviewRoot(workspace, options, run)).resolves.toMatchObject({ status: "prewarmed" });
    expect(seen).toEqual([registry, "undefined", "https://registry.example.test/", "https://scope.example.test/"]);
  } finally { await rm(workspace, { recursive: true, force: true }); }
}, 15_000);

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
    const stage = vi.fn();
    for (const [code, reason] of [["ERR_PNPM_NO_OFFLINE_TARBALL", "offline-miss"], ["ERR_PNPM_NO_OFFLINE_META", "offline-miss"], ["ENOSPC", "space"]]) {
      const fail = async () => { throw Object.assign(new Error("private path"), { code: 1, stdout: code + " private package" }); };
      await expect(prepareVueWorkspace({ ...options, cacheMode: "offline", verifyDigest, stage }, fail)).rejects.toThrow(MissingVueDependencies);
      expect(stage).toHaveBeenLastCalledWith(reason);
    }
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

it("keeps a prepared head only for cold Vue-only base dependency gaps", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vue-cold-")));
  const target = { fileId: "f", path: "New.vue", oldPath: "Old.vue", lines: [2], addedLines: [2], deletedLines: [2] };
  const input = { runId: "vue", repositoryUrl: "https://git.example.test/project.git", targets: [target],
    headSha: "a".repeat(40), baseSha: "b".repeat(40), budgetMs: 45_000, maxTokensPerFile: 5000, fullFileMaxLines: 400 };
  const base = join(root, "base");
  const options = { root: base, registry: "https://packages.example.test/", cache: join(root, "cache"),
    files: [target.oldPath], deadline: performance.now() + 30_000 };
  try {
    await mkdir(base);
    await writeFile(join(base, target.oldPath), "<template />");
    const install = vi.fn(async () => {});
    const unavailable = await prepareVueWorkspace(options, install).catch(error => error);
    expect(unavailable).toBeInstanceOf(MissingVueDependencies);
    expect(install).not.toHaveBeenCalled();
    const request = vueHoverSnapshots(input, root);
    expect(omitUnavailableVueBase(request, request.head.dir, unavailable)).toBe(false);
    expect(omitUnavailableVueBase(request, base, new Error("invalid target"))).toBe(false);
    const restored = vueHoverSnapshots({ ...input, preparedCache: {
      language: "vue", startSha: input.baseSha, dependencyDigest: "a".repeat(64),
    } }, root);
    expect(omitUnavailableVueBase(restored, base, unavailable)).toBe(false);
    const withTs = vueHoverSnapshots({ ...input, targets: [{ ...target, oldPath: "Old.ts" }] }, root);
    expect(omitUnavailableVueBase(withTs, base, unavailable)).toBe(false);

    await writeFile(join(base, "package.json"), '{"name":"fixture"}');
    await writeFile(join(base, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    for (const code of [124, 137, "ABORT_ERR", "ENOENT"]) {
      install.mockRejectedValueOnce(Object.assign(new Error("worker failure"), { code }));
      const failure = await prepareVueWorkspace(options, install).catch(error => error);
      expect(failure).toBeInstanceOf(Error);
      expect(omitUnavailableVueBase(request, base, failure)).toBe(false);
    }
    expect(omitUnavailableVueBase(request, base, unavailable)).toBe(true);
    expect(request.base).toBeUndefined();
    expect(request.head.files[0]?.path).toBe(target.path);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("warms identical head/base descriptors once per durable store and installs both when restored", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vue-store-")));
  try {
    const warmedStores = new Set<string>();
    const sides = [join(root, "head"), join(root, "base")].map(dir => ({
      root: dir, registry: "https://packages.example.test/", cache: join(root, "store"),
      files: ["App.vue"], deadline: performance.now() + 30_000, cacheMode: "prepare" as const, warmedStores,
    }));
    for (const side of sides) {
      await mkdir(side.root);
      await writeFile(join(side.root, "App.vue"), side.root);
      await writeFile(join(side.root, "package.json"), "{}");
      await writeFile(join(side.root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'");
    }
    const install = vi.fn().mockRejectedValueOnce(new Error("aborted")).mockResolvedValue(undefined);
    await expect(prepareVueWorkspace(sides[0]!, install)).rejects.toThrow();
    expect(warmedStores.size).toBe(0);
    const head = await prepareVueWorkspace(sides[0]!, install);
    const base = await prepareVueWorkspace(sides[1]!, install);
    expect(head.dependencyDigest).toEqual(base.dependencyDigest);
    expect(install).toHaveBeenCalledTimes(2);
    const verifyDigest = vi.fn();
    for (const side of sides) await prepareVueWorkspace({ ...side, cacheMode: "offline", verifyDigest }, install);
    expect(verifyDigest).toHaveBeenCalledTimes(2);
    expect(install).toHaveBeenCalledTimes(4);
    await prepareVueWorkspace({ ...sides[0]!, cache: join(root, "different") }, install);
    await writeFile(join(sides[1]!.root, ".npmrc"), "strict-peer-dependencies=false");
    await prepareVueWorkspace(sides[1]!, install);
    expect(install).toHaveBeenCalledTimes(6);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.each(["same", "different", "space", "lockfile", "registry", "timeout", "inspect"])(
  "prewarms two disposable Vue checkouts without retaining head modules: %s", async scenario => {
    const workspace = await realpath(await mkdtemp(join(tmpdir(), "vue-pair-")));
    try {
      const cache = join(workspace, "cache");
      const sides = ["head", "base"].map(side => ({ root: join(workspace, side), files: ["App.vue"], cache,
        cacheMode: "prepare" as const, registry: "https://packages.example.test/", deadline: performance.now() + 30_000 }));
      for (const [index, side] of sides.entries()) {
        await mkdir(side.root);
        await writeFile(join(side.root, "App.vue"), "<template/>");
        if (scenario === "inspect" && index) continue;
        await writeFile(join(side.root, "package.json"), "{}");
        await writeFile(join(side.root, "pnpm-lock.yaml"), index && scenario !== "same" ? "old" : "new");
      }
      let headRemoved = false;
      const run = vi.fn(async (directory: string) => {
        if (directory === sides[0]!.root) {
          await mkdir(join(directory, "node_modules"));
          await writeFile(join(cache, "marker"), "ok");
          return;
        }
        headRemoved = !(await realpath(sides[0]!.root).catch(() => undefined));
        if (scenario !== "different") throw Object.assign(new Error("private path"), {
          code: scenario === "timeout" ? 124 : 1, stderr: scenario === "space" ? "ENOSPC"
            : scenario === "registry" ? "ERR_PNPM_FETCH_403" : "ERR_PNPM_OUTDATED_LOCKFILE",
        });
      });
      const result = await prewarmVueSnapshots(workspace, sides, run);
      expect(run).toHaveBeenCalledTimes(["same", "inspect"].includes(scenario) ? 1 : 2);
      if (run.mock.calls.length === 2) expect(headRemoved).toBe(true);
      expect(await realpath(join(cache, "marker"))).toBe(join(cache, "marker"));
      if (["same", "different"].includes(scenario)) {
        expect(result).toEqual({ status: "prewarmed", preparedRoots: 2, dependencyDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
      } else {
        expect(result).toEqual({ status: "partial", preparedRoots: 1, vueFailure: "base-" + scenario });
      }
    } finally { await rm(workspace, { recursive: true, force: true }); }
  });

it("only the gated review producer prepares the root pnpm store without a base checkout or Vue diff", async () => {
  const gate = "/opt/vue-hover/review-cache-gate.mjs";
  expect(vuePrewarmScope(["node", gate, "preparer"])).toBe("review-root");
  for (const entry of ["actor", "cache-entry"]) {
    expect(vuePrewarmScope(["node", "/opt/vue-hover/" + entry + ".mjs", "preparer"])).toBe("diff");
  }
  expect(vuePrewarmScope(["node", gate, "manager"])).toBe("diff");
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "review-vue-root-")));
  try {
    const head = join(workspace, "head");
    const nested = join(head, "subproject");
    await mkdir(nested, { recursive: true });
    for (const root of [head, nested]) await writeFile(join(root, "package.json"), "{}");
    await writeFile(join(nested, "pnpm-lock.yaml"), "nested");
    const install = vi.fn(async () => {});
    const options = { cache: join(workspace, "cache"), registry: "https://packages.example.test/",
      deadline: performance.now() + 30_000 };
    await expect(prewarmReviewRoot(workspace, options, install)).resolves.toEqual({
      status: "failed", preparedRoots: 0, vueFailure: "head-inspect",
    });
    expect(install).not.toHaveBeenCalled();
    await writeFile(join(head, "pnpm-lock.yaml"), "root");
    await expect(prewarmReviewRoot(workspace, options, install)).resolves.toEqual({
      status: "prewarmed", preparedRoots: 1, dependencyDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(install).toHaveBeenCalledWith(head, expect.arrayContaining(["--store-dir", join(options.cache, "store"),
      "--ignore-scripts", "--ignore-pnpmfile", "--frozen-lockfile"]), expect.any(Object), expect.any(Number));
    expect(install).toHaveBeenCalledOnce();
  } finally { await rm(workspace, { recursive: true, force: true }); }
});
