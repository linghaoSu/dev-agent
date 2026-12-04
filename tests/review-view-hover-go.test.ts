import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import type { ReviewViewHoverFile, ReviewViewHoverStatus, ReviewViewStatus } from "../packages/shared/src/index.ts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { defaultReviewViewHoverConfig, type ReviewViewHoverConfig } from "../apps/server/src/config.ts";
import { computeDiffSnapshot } from "../apps/server/src/modules/review-view/diff.ts";
import { computeReviewViewHover } from "../apps/server/src/modules/review-view/hover.ts";
import {
  ensureHoverFreeSpace,
  evictHoverCache,
  leaseGoCache,
  listCacheUnits,
  readGoCacheMeta,
  writeGoCacheMeta,
} from "../apps/server/src/modules/review-view/hover-cache.ts";
import { runProcess } from "../apps/server/src/container-exec/child-process.ts";
import type { CommandResult, ContainerRun, ContainerRunner } from "../apps/server/src/ports/container-exec.ts";
import {
  findGoModuleRoot,
  goContainerEnv,
  goModuleHash,
  goPrivateCoversHost,
  GOINDEX_PATH,
  newerGoToolchain,
  remeasureGoCache,
  runGoHover,
  type GoHoverDeps,
} from "../apps/server/src/modules/review-view/hover-go.ts";
import type { HoverTarget } from "../apps/server/src/modules/review-view/hover-index.ts";
import type { ReviewViewRecord, TaskStore } from "../apps/server/src/store.ts";

const execFileAsync = promisify(execFile);
const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), content);
  }
}

const ok = (stdout: unknown): CommandResult => ({ exitCode: 0, stdout: JSON.stringify(stdout), stderr: "", timedOut: false });

describe("Go helpers (§18.8.11)", () => {
  it("orders toolchains like go/version, a release after its rc", () => {
    expect(newerGoToolchain("go1.27.1", "go1.28.0")).toBe("go1.28.0");
    expect(newerGoToolchain("go1.28rc1", "go1.28.0")).toBe("go1.28.0");
    expect(newerGoToolchain("go1.27", "go1.27.0")).toBe("go1.27");
    expect(newerGoToolchain(undefined, "go1.26.4")).toBe("go1.26.4");
    expect(newerGoToolchain("devel", undefined)).toBeUndefined();
  });

  it("knows which GitLab host GOPRIVATE covers", () => {
    expect(goPrivateCoversHost("gitlab.com", "gitlab.com")).toBe(true);
    expect(goPrivateCoversHost("example.com/x, gitlab.com/sample-team", "gitlab.com")).toBe(true);
    expect(goPrivateCoversHost("*.gitlab.com", "self.gitlab.com")).toBe(true);
    // path.Match: `*` stops only at `/`.
    expect(goPrivateCoversHost("*.com", "gitlab.com")).toBe(true);
    expect(goPrivateCoversHost("gitlab.co?", "gitlab.com")).toBe(true);
    expect(goPrivateCoversHost("github.com/acme", "gitlab.com")).toBe(false);
    expect(goPrivateCoversHost("", "gitlab.com")).toBe(false);
  });

  it("gives both containers the persistent caches, no cgo and the configured proxy", () => {
    const config = { ...defaultReviewViewHoverConfig("/w"), goSumDb: "sum.golang.google.cn" };
    expect(goContainerEnv(config, "/w/.review-view-hover/cache/go")).toMatchObject({
      GOMODCACHE: "/w/.review-view-hover/cache/go/mod",
      GOCACHE: "/w/.review-view-hover/cache/go/build",
      GOFLAGS: "-modcacherw",
      CGO_ENABLED: "0",
      GOPROXY: "https://proxy.golang.org,direct",
      GOPRIVATE: "gitlab.com",
      GOSUMDB: "sum.golang.google.cn",
    });
    expect(goContainerEnv({ ...config, goPrivate: "", goSumDb: "" }, "/c")).not.toHaveProperty("GOPRIVATE");
  });

  it("finds the nearest go.mod and hashes what a download depends on", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "go-mod-"));
    try {
      await writeTree(root, { "go.mod": "module a\n", "api/go.mod": "module a/api\n", "api/v1/x.go": "", "cmd/main.go": "" });
      expect(await findGoModuleRoot(root, "api/v1")).toBe("api");
      expect(await findGoModuleRoot(root, "cmd")).toBe("");
      const before = await goModuleHash(root, "api");
      await writeFile(path.join(root, "api/v1/x.go"), "package v1\n");
      expect(await goModuleHash(root, "api")).toBe(before);
      await writeFile(path.join(root, "api/go.sum"), "x v1 h1:y\n");
      expect(await goModuleHash(root, "api")).not.toBe(before);
      const bare = await mkdtemp(path.join(os.tmpdir(), "go-mod-"));
      expect(await findGoModuleRoot(bare, "x")).toBeUndefined();
      await rm(bare, { recursive: true, force: true });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("one cache cap over node_modules and Go (§18.8.11)", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "hover-units-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function nodeEntry(name: string, sizeBytes: number, lastUsedAt: string): Promise<void> {
    const dir = path.join(root, "node", name);
    await mkdir(path.join(dir, "node_modules"), { recursive: true });
    await writeFile(path.join(dir, ".ci-agent-cache.json"), JSON.stringify({ kind: "node_modules", sizeBytes, lastUsedAt, createdAt: lastUsedAt }));
  }

  async function goUnit(sizeBytes: number, lastUsedAt: string): Promise<void> {
    for (const part of ["mod/cache/download", "build/00", "bin/abc"]) await mkdir(path.join(root, "go", part), { recursive: true });
    await writeGoCacheMeta(root, { kind: "go", sizeBytes, lastUsedAt, measuredAt: lastUsedAt });
  }

  it("counts the Go caches as one unit and evicts it in LRU order with the node entries", async () => {
    await nodeEntry("old", 600, "2026-11-01T00:00:00.000Z");
    await goUnit(900, "2026-11-03T00:00:00.000Z");
    await nodeEntry("new", 600, "2026-11-09T00:00:00.000Z");
    expect((await listCacheUnits(root)).reduce((sum, unit) => sum + unit.sizeBytes, 0)).toBe(2100);

    await evictHoverCache({ cacheRoot: root, maxBytes: 1000 });
    // 2100 → drop "old" (1500): still over → drop Go (600).
    expect(await readdir(path.join(root, "node"))).toEqual(["new"]);
    expect(await readdir(path.join(root, "go"))).toEqual([]);
    expect(await readGoCacheMeta(root)).toBeUndefined();
  });

  it("never evicts the Go caches while a Go run holds them", async () => {
    await goUnit(5000, "2026-11-01T00:00:00.000Z");
    await nodeEntry("new", 600, "2026-11-09T00:00:00.000Z");
    const release = leaseGoCache(root);
    await evictHoverCache({ cacheRoot: root, maxBytes: 100 });
    expect((await readdir(path.join(root, "go"))).sort()).toEqual(["bin", "build", "mod", "state"]);
    expect(await readdir(path.join(root, "node"))).toEqual([]);
    release();
    await evictHoverCache({ cacheRoot: root, maxBytes: 100 });
    expect(await readdir(path.join(root, "go"))).toEqual([]);
  });

  it("refuses a Go download below the watermark after emptying idle units", async () => {
    await goUnit(100, "2026-11-01T00:00:00.000Z");
    const free = [5, 7];
    await expect(
      ensureHoverFreeSpace({ cacheRoot: root, minFreePercent: 15, freePercent: async () => free.shift() ?? 80, refusal: "未下载 Go 依赖" }),
    ).rejects.toThrow("磁盘可用空间不足（7%，低于 15%），未下载 Go 依赖");
    expect(await readdir(path.join(root, "go"))).toEqual([]);
  });

  it("measures the Go unit after a download, and after an extraction at most every 10 minutes", async () => {
    await goUnit(0, "2026-11-10T00:00:00.000Z");
    let calls = 0;
    const measure = async () => (calls += 1) * 1000;
    let now = new Date("2026-11-10T01:00:00.000Z");
    const deps = { measure, now: () => now };
    await remeasureGoCache(root, deps, false);
    expect((await readGoCacheMeta(root))?.sizeBytes).toBe(1000);
    now = new Date("2026-11-10T01:05:00.000Z");
    await remeasureGoCache(root, deps, false);
    expect(calls).toBe(1);
    await remeasureGoCache(root, deps, true);
    expect((await readGoCacheMeta(root))?.sizeBytes).toBe(2000);
    // Measuring never moves the unit in the LRU order.
    expect((await readGoCacheMeta(root))?.lastUsedAt).toBe("2026-11-10T00:00:00.000Z");
  });
});

describe("runGoHover with a fake runner (§18.8.11)", () => {
  let dir: string;
  let headDir: string;
  let config: ReviewViewHoverConfig;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "go-hover-"));
    headDir = path.join(dir, "work", "v1", "head");
    await writeTree(headDir, {
      "svc/go.mod": "module example.com/m\n\ngo 1.26\n",
      "svc/a.go": "package svc\n",
      "loose/x.go": "package loose\n",
      "tools/go.mod": "module example.com/m/tools\n\ngo 1.28\n",
      "tools/t.go": "package tools\n",
    });
    config = { ...defaultReviewViewHoverConfig(dir), root: path.join(dir, "hover") };
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const target = (file: string): HoverTarget => ({ fileId: file, path: file, oldPath: null, lines: [1], addedLines: [1], deletedLines: [] });

  function input(targets: HoverTarget[], extra: { baseDir?: string } = {}) {
    return { workDir: path.join(dir, "work", "v1"), headDir, ...extra, targets, deadline: Date.now() + 60_000, isExpired: () => false };
  }

  function fakeRunner(options: { prepare?: (run: ContainerRun) => CommandResult | Promise<CommandResult>; extract?: (run: ContainerRun) => CommandResult } = {}) {
    const runs: ContainerRun[] = [];
    const requests: unknown[] = [];
    const netrcs: string[] = [];
    const runner: ContainerRunner = async (run) => {
      runs.push(run);
      requests.push(JSON.parse(await readFile(run.command.at(-1)!, "utf8")));
      if (run.command[1] === "prepare") {
        const netrc = run.mounts.find((mount) => mount.destination === "/root/.netrc");
        if (netrc) netrcs.push(await readFile(netrc.source, "utf8"));
        if (options.prepare) return options.prepare(run);
        const req = JSON.parse(await readFile(run.command.at(-1)!, "utf8")) as { modules: string[] };
        return ok({ toolchain: "go1.28.0", binary: "/bin/x", modules: req.modules.map((module) => ({ dir: module, goVersion: module.endsWith("tools") ? "go1.28.0" : "go1.27.1" })) });
      }
      if (options.extract) return options.extract(run);
      const req = JSON.parse(await readFile(run.command.at(-1)!, "utf8")) as { head: { files: Array<{ path: string }> } };
      return ok({
        go: { version: "go1.28.0" },
        head: {
          files: Object.fromEntries(req.head.files.map((f) => [f.path, { tokens: [{ line: 1, col: 9, len: 3, hover: "package svc" }] }])),
          diagnostics: [],
          unindexed: [],
        },
      });
    };
    return { runner, runs, requests, netrcs };
  }

  function deps(run: ContainerRunner, extra: Partial<GoHoverDeps> = {}): GoHoverDeps {
    return { config, image: "runner:test", network: "fe-agent", run, freePercent: async () => 80, measure: async () => 1234, ...extra };
  }

  it("downloads once per go.mod / go.sum, then extracts offline with the newest toolchain", async () => {
    const fake = fakeRunner();
    const gitlab = { url: "https://gitlab.com", token: "glpat-secret" };
    const first = await runGoHover(input([target("svc/a.go"), target("tools/t.go")]), deps(fake.runner, { gitlab }));
    expect(fake.runs.map((run) => run.command.slice(0, 2))).toEqual([
      [GOINDEX_PATH, "prepare"],
      [GOINDEX_PATH, "extract"],
    ]);
    const [prepare, extract] = fake.runs;
    expect(prepare!.network).toBe("fe-agent");
    expect(prepare!.env).toMatchObject({ GOTOOLCHAIN: "auto", GOPROXY: "https://proxy.golang.org,direct", GOPRIVATE: "gitlab.com", CGO_ENABLED: "0" });
    expect(fake.netrcs).toEqual(["machine gitlab.com\nlogin oauth2\npassword glpat-secret\n"]);
    // The token never stays on disk, nor sits inside the dir the extraction mounts.
    expect(prepare!.mounts.find((mount) => mount.destination === "/root/.netrc")!.source.startsWith(input([]).workDir + path.sep)).toBe(false);
    expect(existsSync(prepare!.mounts.find((mount) => mount.destination === "/root/.netrc")!.source)).toBe(false);

    expect(extract!.network).toBe("none");
    expect(extract!.env).toMatchObject({ GOPROXY: "off", GOTOOLCHAIN: "go1.28.0", CGO_ENABLED: "0" });
    expect(extract!.command).toContain("go1.28.0");
    expect(extract!.mounts.some((mount) => mount.destination === "/root/.netrc")).toBe(false);
    expect(extract!.mounts.find((mount) => mount.destination === input([]).workDir)?.readOnly).toBe(true);
    expect(Object.keys(first.head.files).sort()).toEqual(["svc/a.go", "tools/t.go"]);
    expect(first.go?.version).toBe("go1.28.0");
    expect((await readGoCacheMeta(path.join(config.root, "cache")))?.sizeBytes).toBe(1234);

    // Same go.mod / go.sum: no prepare container; the toolchain comes from the markers.
    const again = fakeRunner();
    await runGoHover(input([target("svc/a.go"), target("tools/t.go")]), deps(again.runner));
    expect(again.runs.map((run) => run.command[1])).toEqual(["extract"]);
    expect(again.runs[0]!.env).toMatchObject({ GOTOOLCHAIN: "go1.28.0" });

    // A changed go.sum prepares again.
    await writeFile(path.join(headDir, "svc/go.sum"), "example.com/x v1.0.0 h1:abc\n");
    const changed = fakeRunner();
    await runGoHover(input([target("svc/a.go")]), deps(changed.runner));
    expect(changed.runs.map((run) => run.command[1])).toEqual(["prepare", "extract"]);
  });

  it("gives no .netrc when GOPRIVATE does not cover the GitLab host", async () => {
    config = { ...config, goPrivate: "github.com/acme" };
    const fake = fakeRunner();
    await runGoHover(input([target("svc/a.go")]), deps(fake.runner, { gitlab: { url: "https://gitlab.com", token: "t" } }));
    expect(fake.netrcs).toEqual([]);
  });

  it("degrades a failed download to a note and drops import errors; a failed toolchain leaves its files without types", async () => {
    const fake = fakeRunner({
      prepare: async (run) => {
        const req = JSON.parse(await readFile(run.command.at(-1)!, "utf8")) as { modules: string[] };
        return ok({
          toolchain: "go1.27.1",
          modules: req.modules.map((module) =>
            module.endsWith("tools")
              ? { dir: module, toolchainError: "Go 工具链下载失败：go: download go1.28 for linux/amd64: toolchain not available" }
              : { dir: module, goVersion: "go1.27.1", downloadError: "Go 依赖下载失败：reading https://proxy.golang.org/x/@v/list: 410 Gone" },
          ),
        });
      },
    });
    const result = await runGoHover(input([target("svc/a.go"), target("tools/t.go"), target("loose/x.go")]), deps(fake.runner));
    const request = fake.requests[1] as { head: { files: Array<{ path: string }>; dependenciesIncomplete?: boolean } };
    expect(request.head.files.map((f) => f.path)).toEqual(["svc/a.go"]);
    expect(request.head.dependenciesIncomplete).toBe(true);
    expect(result.head.notes).toEqual(["Go 依赖下载失败：reading https://proxy.golang.org/x/@v/list: 410 Gone"]);
    expect(result.head.unindexed).toEqual(
      expect.arrayContaining([
        { path: "tools/t.go", reason: "Go 工具链下载失败：go: download go1.28 for linux/amd64: toolchain not available" },
        { path: "loose/x.go", reason: "没有 go.mod" },
      ]),
    );
    // Nothing was marked ready: the next view tries the download again.
    const again = fakeRunner();
    await runGoHover(input([target("svc/a.go")]), deps(again.runner));
    expect(again.runs.map((run) => run.command[1])).toEqual(["prepare", "extract"]);
  });

  it("fails the Go part with the extractor's reason, and with a clear one for an old runner image", async () => {
    const broken = fakeRunner({ extract: () => ({ exitCode: 1, stdout: JSON.stringify({ error: "没有针对 go1.28.0 编译的提取器" }), stderr: "", timedOut: false }) });
    await expect(runGoHover(input([target("svc/a.go")]), deps(broken.runner))).rejects.toThrow("没有针对 go1.28.0 编译的提取器");
    const old = fakeRunner({
      extract: () => ({ exitCode: 127, stdout: "", stderr: 'docker: Error response from daemon: exec: "/usr/local/bin/ci-agent-goindex": stat /usr/local/bin/ci-agent-goindex: no such file or directory', timedOut: false }),
    });
    await expect(runGoHover(input([target("svc/a.go")]), deps(old.runner))).rejects.toThrow("runner 镜像缺少 Go 类型提取器，需要更新 runner 镜像");
  });

  it("marks nothing ready when the extractor rebuild fails, so the next view prepares again", async () => {
    const failing = fakeRunner({
      prepare: async (run) => {
        const req = JSON.parse(await readFile(run.command.at(-1)!, "utf8")) as { modules: string[] };
        return ok({ toolchain: "go1.28.0", buildError: "提取器无法用 go1.28.0 编译：signal: killed", modules: req.modules.map((dir) => ({ dir, goVersion: "go1.28.0" })) });
      },
    });
    await expect(runGoHover(input([target("svc/a.go")]), deps(failing.runner))).rejects.toThrow("提取器无法用 go1.28.0 编译");
    const again = fakeRunner();
    await runGoHover(input([target("svc/a.go")]), deps(again.runner));
    expect(again.runs.map((run) => run.command[1])).toEqual(["prepare", "extract"]);
  });

  it("lists base files whose toolchain failed as base failures, so their head errors are not called new", async () => {
    const baseDir = path.join(dir, "work", "v1", "base");
    await writeTree(baseDir, { "svc/go.mod": "module example.com/m\n\ngo 1.30\n", "svc/a.go": "package svc\n" });
    const fake = fakeRunner({
      prepare: async (run) => {
        const req = JSON.parse(await readFile(run.command.at(-1)!, "utf8")) as { modules: string[] };
        return ok({
          toolchain: "go1.27.1",
          modules: req.modules.map((module) =>
            module.startsWith(baseDir) ? { dir: module, toolchainError: "Go 工具链下载失败：go1.30" } : { dir: module, goVersion: "go1.27.1" },
          ),
        });
      },
    });
    const result = await runGoHover(input([{ ...target("svc/a.go"), oldPath: "svc/a.go" }], { baseDir }), deps(fake.runner));
    const request = fake.requests[1] as { base?: { files: unknown[] } };
    expect(request.base?.files ?? []).toEqual([]);
    expect(result.base?.failed).toEqual([{ path: "svc/a.go", reason: "Go 工具链下载失败：go1.30" }]);
    expect(Object.keys(result.head.files)).toEqual(["svc/a.go"]);
  });

  it("does not download below the disk watermark", async () => {
    const fake = fakeRunner();
    await expect(runGoHover(input([target("svc/a.go")]), deps(fake.runner, { freePercent: async () => 3 }))).rejects.toThrow("未下载 Go 依赖");
    expect(fake.runs).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// computeReviewViewHover with Go files
// ---------------------------------------------------------------------------

interface Saved {
  status: ReviewViewHoverStatus;
  summary: { status: ReviewViewHoverStatus; reason?: string; newDiagnostics: number; source: Record<string, { tool: string; version: string }> };
  files?: Record<string, ReviewViewHoverFile>;
}

/** A current view (READY, newest, MR open), as `currentViewCheck` sees it. */
function fakeStore(viewStatus: ReviewViewStatus = "READY", current = true) {
  const saves: Saved[] = [];
  return {
    saves,
    deleted: 0,
    async saveReviewViewHover(_viewId: string, saved: Saved) {
      saves.push(saved);
      return true;
    },
    async deleteReviewViewHover() {
      this.deleted += 1;
    },
    async getReviewView(id: string) {
      return { id, status: viewStatus, projectId: 1, mergeRequestIid: 3, generation: 1, createdAt: "2026-11-10T00:00:00.000Z" } as unknown as ReviewViewRecord;
    },
    async listReviewViews() {
      return current ? [] : [{ id: "newer", createdAt: "2026-11-10T01:00:00.000Z" } as unknown as ReviewViewRecord];
    },
    async getMergeRequestLifecycle() {
      return { status: "OPEN", generation: 1 } as unknown as Awaited<ReturnType<TaskStore["getMergeRequestLifecycle"]>>;
    },
  };
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args]);
  return stdout.trim();
}

async function commitAll(repo: string, files: Record<string, string>, message: string): Promise<string> {
  await writeTree(repo, files);
  await git(repo, "add", "-A");
  await git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

describe("computeReviewViewHover with Go files (§18.8.11)", () => {
  let dir: string;
  let repo: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "hover-go-run-"));
    repo = path.join(dir, "repo");
    await mkdir(repo);
    await git(repo, "init", "-q");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function diffOf(baseSha: string, headSha: string) {
    return computeDiffSnapshot({ cwd: repo, baseSha, startSha: baseSha, headSha, maxFileLines: 2000, generatedGlobs: [] });
  }

  function deps(store: ReturnType<typeof fakeStore>, run: ContainerRunner) {
    return {
      store,
      config: { ...defaultReviewViewHoverConfig(dir), root: path.join(dir, "hover") },
      image: "runner:test",
      run,
      freePercent: async () => 80,
      measureGoCache: async () => 1,
    };
  }

  it("keeps the TS types when the Go part fails: partial, Go files listed with the reason", async () => {
    const baseSha = await commitAll(repo, { "go.mod": "module m\n", "a.go": "package m\n", "tsconfig.json": "{}", "src/a.ts": "export const a = 1;\n" }, "base");
    const headSha = await commitAll(repo, { "a.go": "package m\n\nvar X = 1\n", "src/a.ts": "export const a = 1;\nexport const b = 2;\n" }, "head");
    const run: ContainerRunner = async (container) => {
      if (container.command[0] === GOINDEX_PATH) {
        return { exitCode: 1, stdout: "", stderr: "go: module lookup disabled by GOPROXY=off", timedOut: false };
      }
      const [command, ...args] = container.command;
      return runProcess(command!, args, container.timeoutMs);
    };
    const store = fakeStore();
    const index = await computeReviewViewHover(
      { viewId: "v1", projectId: 1, workspacePath: repo, diff: await diffOf(baseSha, headSha) },
      { ...deps(store, run), extractorCommand: (request: string) => ["node", path.join(repoRoot, "docker/ci-agent-hover-ts.mjs"), request], fallbackTypescriptDir: repoRoot },
    );
    expect(index?.status).toBe("partial");
    expect(index?.unindexedFiles).toEqual([expect.objectContaining({ path: "a.go", reason: "Go 依赖准备失败：go: module lookup disabled by GOPROXY=off" })]);
    expect(Object.values(index!.files).some((file) => file.tokens.length > 0)).toBe(true);
    expect(index?.source.ts?.tool).toBe("typescript");
  });

  it("§18.8.5 downloads for a view that is no longer current but never extracts or stores its types", async () => {
    const baseSha = await commitAll(repo, { "go.mod": "module m\n", "a.go": "package m\n" }, "base");
    const headSha = await commitAll(repo, { "a.go": "package m\n\nvar X = 1\n" }, "head");
    const steps: string[] = [];
    const run: ContainerRunner = async (container) => {
      steps.push(container.command[1]!);
      const req = JSON.parse(await readFile(container.command.at(-1)!, "utf8")) as { modules?: string[] };
      return ok({ toolchain: "go1.27.1", modules: (req.modules ?? []).map((dir) => ({ dir, goVersion: "go1.27.1" })) });
    };
    const store = fakeStore("READY", false);
    const index = await computeReviewViewHover({ viewId: "v3", projectId: 1, workspacePath: repo, diff: await diffOf(baseSha, headSha) }, deps(store, run));
    expect(steps).toEqual(["prepare"]);
    expect(index?.status).not.toBe("ready");
    expect(store.saves.every((saved) => saved.status === "pending")).toBe(true);
  });

  it("is unavailable with the Go reason when only Go files changed and the Go part fails", async () => {
    const baseSha = await commitAll(repo, { "go.mod": "module m\n", "a.go": "package m\n" }, "base");
    const headSha = await commitAll(repo, { "a.go": "package m\n\nvar X = 1\n" }, "head");
    const run: ContainerRunner = async () => ({ exitCode: 0, stdout: JSON.stringify({ error: "boom" }), stderr: "", timedOut: false });
    const index = await computeReviewViewHover({ viewId: "v2", projectId: 1, workspacePath: repo, diff: await diffOf(baseSha, headSha) }, deps(fakeStore(), run));
    expect(index).toMatchObject({ status: "unavailable", unavailableReason: "Go 依赖准备失败：boom" });
  });
});

// ---------------------------------------------------------------------------
// The real extractor (needs a Go toolchain; CI's validate image has none)
// ---------------------------------------------------------------------------

const hasGo = await execFileAsync("go", ["version"]).then(() => true, () => false);

describe.skipIf(!hasGo)("computeReviewViewHover with the real ci-agent-goindex (§18.8.11)", () => {
  let dir: string;
  let binary: string;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "hover-goindex-"));
    binary = path.join(dir, "ci-agent-goindex");
    // The repo pins go 1.26+; GOTOOLCHAIN lets an older local go fetch it, as the image build does.
    await execFileAsync("go", ["build", "-o", binary, "."], {
      cwd: path.join(repoRoot, "docker/ci-agent-goindex"),
      env: { ...process.env, GOTOOLCHAIN: process.env.GOTOOLCHAIN || "auto", GOFLAGS: "-modcacherw" },
      timeout: 600_000,
    });
  }, 600_000);
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /**
   * `docker run` stand-in: the runner image's paths become the locally built
   * binary and this machine's go. GOTOOLCHAIN goes back to `local`: the test's
   * empty module cache cannot hold the toolchain prepare would have fetched.
   */
  const localGo: ContainerRunner = async (run) => {
    const [command, ...args] = run.command;
    const env = { ...process.env, ...run.env, GOTOOLCHAIN: "local", PATH: process.env.PATH ?? "" };
    return new Promise((resolve) => {
      execFile(command === GOINDEX_PATH ? binary : command!, args, { env, timeout: run.timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
        const code = error && typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : error ? 1 : 0;
        resolve({ exitCode: code, stdout, stderr, timedOut: false });
      });
    });
  };

  it("indexes a Go MR: hovers on the diff lines, the planted type error as the only new diagnostic", async () => {
    const repo = path.join(dir, "repo");
    await mkdir(repo, { recursive: true });
    await git(repo, "init", "-q");
    const baseSha = await commitAll(repo, {
      "go.mod": "module example.com/shop\n\ngo 1.22\n",
      "price/price.go": [
        "package price",
        "",
        "var legacy int = \"old\"",
        "",
        "// Cents formats an amount. It never fails.",
        "func Cents(n int) string { return \"\" }",
        "",
      ].join("\n"),
    }, "base");
    const headSha = await commitAll(repo, {
      "price/price.go": [
        "package price",
        "",
        "import \"fmt\"",
        "",
        "var legacy int = \"old\"",
        "",
        "// Cents formats an amount. It never fails.",
        "func Cents(n int) string { return fmt.Sprintf(\"%d\", n) }",
        "",
        "var Total = Cents(\"x\")",
        "",
      ].join("\n"),
    }, "head");
    const diff = await computeDiffSnapshot({ cwd: repo, baseSha, startSha: baseSha, headSha, maxFileLines: 2000, generatedGlobs: [] });
    const store = fakeStore();
    const root = path.join(dir, "hover");
    const index = await computeReviewViewHover(
      { viewId: "real", projectId: 1, workspacePath: repo, diff },
      {
        store,
        config: { ...defaultReviewViewHoverConfig(dir), root, timeoutMs: 120_000 },
        image: "runner:test",
        run: localGo,
        freePercent: async () => 80,
        measureGoCache: async () => 1,
      },
    );
    expect(index?.status, index?.unavailableReason).toBe("ready");
    expect(index?.source.go?.tool).toBe("go/types");
    const file = Object.values(index!.files)[0]!;
    const cents = file.tokens.find((token) => token.line === 10 && token.hover === "func Cents(n int) string");
    expect(cents).toMatchObject({ doc: "Cents formats an amount.", def: { path: "price/price.go", line: 8 } });
    const sprintf = file.tokens.find((token) => token.hover.startsWith("func fmt.Sprintf("));
    expect(sprintf?.def?.external).toMatch(/^std@go1\./);
    // Only the planted error is new; `legacy` moved from line 3 to 5 and is not.
    expect(file.diagnostics.map((d) => [d.source, d.line])).toEqual([["go", 10]]);
    expect(store.saves.at(-1)?.summary.newDiagnostics).toBe(1);
    // The cache is set up and counted.
    expect((await stat(path.join(root, "cache/go/mod"))).isDirectory()).toBe(true);
    expect((await readGoCacheMeta(path.join(root, "cache")))?.kind).toBe("go");
  }, 300_000);
});
