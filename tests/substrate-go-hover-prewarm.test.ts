import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultReviewViewHoverConfig } from "../apps/server/src/config.ts";
import { describe, expect, it, vi } from "vitest";
import { goDependencyDigest } from "../docker/substrate-go-hover/dependency-digest.ts";
import { extractPreparedGoHover } from "../docker/substrate-go-hover/extract.ts";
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
      const prepared = await prewarmGoSnapshots(input, config, command);
      expect(prepared).toEqual({
        state: "partial", headSha: input.headSha, baseSha: input.baseSha, toolchain: "go1.27.1",
        modules: [{ side: "head", path: "components/api", state: "ready", toolchain: "go1.27.1", vendored: true },
          { side: "base", path: ".", state: "dependencies-incomplete", toolchain: "go1.27.0" }],
      });
      await writeFile(join(first, "entry.go"), "package api\n");
      await writeFile(join(second, "previous.go"), "package api\n");
      const references = { budgetMs: 1500, maxSymbols: 16, maxPerSymbol: 10, maxPackages: 2 };
      const { maxTokensPerFile, fullFileMaxLines } = defaultReviewViewHoverConfig(root);
      const hover = { references, headSha: input.headSha, baseSha: input.baseSha, timeoutMs: 6000, maxTokensPerFile, fullFileMaxLines,
        targets: [{ path: "components/api/entry.go", oldPath: "previous.go", lines: [2], addedLines: [2], deletedLines: [1] }] };
      const extract = vi.fn(async (request: string, binDir: string, goVersion: string, env: NodeJS.ProcessEnv, timeout: number) => {
        expect(JSON.parse(await readFile(request, "utf8"))).toMatchObject({
          references, maxTokensPerFile: 50_000, fullMaxLines: 5000,
          head: { dir: join(root, "head"), files: [{ path: "components/api/entry.go", lines: [2], added: [2] }], dependenciesIncomplete: false },
          base: { dir: join(root, "base"), files: [{ path: "previous.go", as: "components/api/entry.go", lines: [1] }],
            dependenciesIncomplete: true },
        });
        expect(binDir).toBe(join(config.cache, "bin"));
        expect(goVersion).toBe("go1.27.1");
        expect(env).toMatchObject({ GOPROXY: "off", GOVCS: "*:off", GOMODCACHE: join(config.cache, "mod"), GOTOOLCHAIN: goVersion });
        expect(timeout).toBe(6000);
        return JSON.stringify({ go: { version: goVersion }, head: { files: {}, diagnostics: [], unindexed: [] }, base: { diagnostics: [], failed: [] } });
      });
      expect(await extractPreparedGoHover(hover, prepared, config, extract)).toMatchObject({
        go: { version: "go1.27.1" }, head: { unindexed: [] }, base: { failed: [] },
      });
      await expect(extractPreparedGoHover({ ...hover, headSha: "c".repeat(40) }, prepared, config, extract))
        .rejects.toThrow("Invalid prepared native Go extraction request");
      for (const invalid of [{ maxTokensPerFile: 1_000_001 }, { maxTokensPerFile: 0 }, { fullFileMaxLines: 100_001 }]) {
        await expect(extractPreparedGoHover({ ...hover, ...invalid }, prepared, config, extract))
          .rejects.toThrow("Invalid prepared native Go extraction request");
      }
      expect(extract).toHaveBeenCalledTimes(1);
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

  it("keys the durable Go cache by both pinned snapshots and their ancestor workspace descriptors", async () => {
    const root = await mkdtemp(join(tmpdir(), "go-native-digest-"));
    const modules = [{ side: "head", path: "packages/api" }, { side: "base", path: "." }] as const;
    try {
      await mkdir(join(root, "head/packages/api"), { recursive: true });
      await mkdir(join(root, "base"), { recursive: true });
      await writeFile(join(root, "head/packages/api/go.mod"), "module example.test/project/api\n");
      await writeFile(join(root, "base/go.mod"), "module example.test/project\n");
      const initial = await goDependencyDigest(root, modules);
      expect(await goDependencyDigest(root, [...modules].reverse())).toEqual(initial);
      await writeFile(join(root, "head/go.work"), "go 1.27\n\nuse ./packages/api\n");
      const workspace = await goDependencyDigest(root, modules);
      expect(workspace).not.toEqual(initial);
      await writeFile(join(root, "base/go.sum"), "example.test/dep v1.0.0 h1:fixture\n");
      expect(await goDependencyDigest(root, modules)).not.toEqual(workspace);
      await expect(goDependencyDigest(root, [{ side: "head", path: "../base" }])).rejects.toThrow("outside the pinned snapshot");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("requires a credential-free HTTPS module proxy when preparing", () => {
    const config = { snapshotRoot: "/snapshots", cache: "/cache", tools: "/tools" };
    for (const proxy of ["direct", "off", "http://package.example.test", "https://user@package.example.test", "https://package.example.test/go|direct"]) {
      expect(() => goPrewarmEnvironment({ ...config, proxy })).toThrow("permitted HTTPS module proxy");
    }
  });
});

describe("native Go hover transport", () => {
  it("uses exact GitLab object pins and accepts the existing Go hover result", async () => {
    const { parseSubstrateViewHoverInput, parseSubstrateViewHoverResult, supportsGoHover } =
      await import("../apps/server/src/modules/review-view/hover-workload-contract.ts");
    const source = { runId: "go-view", repositoryUrl: "https://git.example.test/group/project.git",
      headSha: "a".repeat(40), baseSha: "b".repeat(40), budgetMs: 30_000, maxTokensPerFile: 5000, fullFileMaxLines: 400,
      targets: [{ fileId: "f1", path: "main.go", oldPath: "old.go", lines: [5], addedLines: [5], deletedLines: [2] }] };
    const origin = "https://git.example.test";
    expect(parseSubstrateViewHoverInput(source, origin)).toBeUndefined();
    expect(parseSubstrateViewHoverInput({ ...source, repositoryUrl: "https://example.test/group/project.git" }, origin, supportsGoHover))
      .toBeUndefined();
    const accepted = parseSubstrateViewHoverInput(source, origin, supportsGoHover)!;
    expect(accepted).toEqual(source);
    expect(parseSubstrateViewHoverInput({ ...source, maxTokensPerFile: 1_000_000, fullFileMaxLines: 100_000 }, origin, supportsGoHover)).toBeDefined();
    expect(parseSubstrateViewHoverInput({ ...source, maxTokensPerFile: 1_000_001 }, origin, supportsGoHover)).toBeUndefined();
    const result = { status: "ready", headSha: source.headSha, baseSha: source.baseSha,
      result: { go: { version: "go1.27.1" }, head: { files: { "main.go": { tokens: [] } }, diagnostics: [], unindexed: [] },
        base: { diagnostics: [], failed: [] } } };
    expect(parseSubstrateViewHoverResult(result, accepted)).toEqual({ status: "ready", result: result.result });
    expect(parseSubstrateViewHoverResult({ ...result, baseSha: "c".repeat(40) }, accepted)).toBeUndefined();
    expect(parseSubstrateViewHoverResult({ ...result, result: { ...result.result, head: {
      ...result.result.head, files: { "other.go": { tokens: [] } },
    } } }, accepted)).toBeUndefined();
  });
});

describe("native Go hover Actor network", () => {
  it("uses the existing proxy configuration without granting GitLab credentials to package servers", async () => {
    const { buildViewHoverActorTemplate } = await import("../apps/server/src/runtime/substrate/view-diff-template.ts");
    const input = { atespace: "ci", workerSelector: { pool: "isolated" },
      resources: { cpuMillicores: 1000, memoryBytes: 1024 ** 3 }, image: `registry.example.test/go-hover@sha256:${"a".repeat(64)}`,
      viewHoverOrigin: "https://agent.example.test", repositoryOrigin: "https://git.example.test",
      gitlabReadCredentialUri: "ate-secret://ci/connector/gitlab-read" };
    const template = buildViewHoverActorTemplate({ ...input, goNetwork: { goProxy: "https://proxy.example.test/go,direct", goSumDb: "" } });
    expect(template.template.containers[0]?.env).toContainEqual({ name: "CI_AGENT_GO_PROXY", value: "https://proxy.example.test/go" });
    const durable = buildViewHoverActorTemplate({ ...input, durableGoCache: true,
      goNetwork: { goProxy: "https://proxy.example.test/go,direct", goSumDb: "" } });
    expect(durable.template.metadata.name).not.toBe(template.template.metadata.name);
    expect(template.template.volumes).toHaveLength(1);
    expect(durable.template.volumes).toContainEqual({ name: "go-cache", durableDir: {} });
    expect(durable.template.containers[0]?.securityContext).toEqual({ capabilities: { drop: ["ALL"], add: ["CHOWN", "SETGID", "SETUID"] } });
    expect(template.rules).toEqual([
      { https: { hostnames: ["agent.example.test"], ports: { numbers: [443] }, effects: { replaceHeaders: [expect.any(Object)] } } },
      { https: { hostnames: ["git.example.test"], ports: { numbers: [443] }, effects: { replaceHeaders: [expect.any(Object)] } } },
      { https: { hostnames: ["proxy.example.test"], ports: { numbers: [443] } } },
      { https: { hostnames: ["sum.golang.org"], ports: { numbers: [443] } } },
    ]);
    expect(() => buildViewHoverActorTemplate({ ...input, goNetwork: { goProxy: "https://git.example.test", goSumDb: "" } }))
      .toThrow("separate HTTPS package service");
  });
});
