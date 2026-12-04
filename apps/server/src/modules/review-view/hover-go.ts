import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import type { ContainerMount, ContainerRunner } from "../../ports/container-exec.ts";

import type { ReviewViewHoverConfig } from "../../config.ts";
import { GOINDEX_PATH } from "../../runner-image-paths.ts";
import {
  directorySize,
  ensureHoverFreeSpace,
  evictHoverCache,
  formatBytes,
  GO_CACHE_DIR,
  GO_STATE_DIR,
  HoverUnavailableError,
  leaseGoCache,
  readGoCacheMeta,
  writeGoCacheMeta,
} from "./hover-cache.ts";
import { fullFileOf, referencesRequestOf, type ExtractorResult, type HoverTarget } from "./hover-index.ts";

/**
 * §18.8.11 (docs/design/review-view-design.md): the Go part of a review
 * view's hover index. Two throwaway runner containers per run:
 *
 *   1. prepare (with network): `go mod download` for every Go module the
 *      diff touches on both sides, the toolchain `go.mod` asks for, and a
 *      rebuild of the extractor with it when the image's Go is older. Skipped
 *      when every module's go.mod / go.sum was prepared before (`state/ready`).
 *   2. extract (`--network none`, GOPROXY=off, CGO_ENABLED=0):
 *      `ci-agent-goindex extract`, whose answer has the TS extractor's shape.
 *
 * GOMODCACHE and GOCACHE persist under `<REVIEW_VIEW_HOVER_ROOT>/cache/go`
 * and count, as one unit, against the cap shared with the node_modules
 * entries (`evictHoverCache`). A failed download degrades instead of failing:
 * the extraction runs offline on what is there and the index is `partial`.
 */

/** Moved to runner-image-paths.ts (1.2 M7a); re-exported for the module's callers and tests. */
export { GOINDEX_PATH };
export const GOINDEX_SRC = "/usr/local/lib/ci-agent/goindex-src";
/** The runner image keeps Go off the agents' PATH; the hover containers put it first. */
export const GO_CONTAINER_PATH = "/usr/local/go/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
/** `du` on a multi-GB module cache is slow on the deployment's disk: at most this often after an extraction. */
export const GO_MEASURE_INTERVAL_MS = 10 * 60_000;
const NETRC_IN_CONTAINER = "/root/.netrc";

export interface GoHoverDeps {
  config: ReviewViewHoverConfig;
  image: string;
  /** Network for prepare; extraction always runs with `none`. */
  network?: string;
  /** The bot's GitLab host and token: a `.netrc` for GOPRIVATE modules on that host (prepare only). */
  gitlab?: { url: string; token: string };
  run: ContainerRunner;
  log?: (message: string) => void;
  freePercent?: (dir: string) => Promise<number>;
  /** Injectable for tests: the size of the Go cache (default `du`). */
  measure?: (dir: string) => Promise<number>;
  now?: () => Date;
}

export interface GoHoverInput {
  workDir: string;
  headDir: string;
  /** Present when some target has a base-side path. */
  baseDir?: string;
  targets: HoverTarget[];
  /** Absolute deadline of the whole run (the backfill cap). */
  deadline: number;
  /** Set by the caller once the run is past its cap. */
  isExpired: () => boolean;
  /** Runs after the download step, before extraction; throws to stop (the view is no longer current, §18.8.5). */
  beforeExtract?: () => Promise<void>;
}

/** What `ci-agent-goindex prepare` answers. */
interface PrepareResult {
  toolchain?: string;
  binary?: string;
  buildError?: string;
  modules?: Array<{ dir: string; goVersion?: string; toolchainError?: string; downloadError?: string; vendored?: boolean }>;
  timing?: Record<string, number>;
  error?: string;
}

/** A Go module of one side the diff touches: where it is and what its download depends on. */
export interface GoModuleRef {
  side: "head" | "base";
  /** Absolute dir in the scratch checkout. */
  dir: string;
  /** Hash of go.mod, go.sum, vendor/modules.txt and the checkout's go.work. */
  hash: string;
}

interface ReadyMarker {
  goVersion: string;
}

/** The nearest directory at or above `fileDir` (checkout-relative) holding a go.mod, or undefined. */
export async function findGoModuleRoot(checkout: string, fileDir: string): Promise<string | undefined> {
  let dir = path.posix.normalize(fileDir.replace(/^\/+|\/+$/g, "") || ".");
  if (dir === ".." || dir.startsWith("../")) return undefined;
  if (dir === ".") dir = "";
  for (;;) {
    if (await stat(path.join(checkout, dir, "go.mod")).then((info) => info.isFile(), () => false)) return dir;
    if (dir === "") return undefined;
    const parent = path.posix.dirname(dir);
    dir = parent === "." ? "" : parent;
  }
}

/** What a module's `go mod download` depends on; equal hashes need no new download. */
export async function goModuleHash(checkout: string, moduleDir: string): Promise<string> {
  const hash = createHash("sha256");
  for (const file of [path.join(moduleDir, "go.mod"), path.join(moduleDir, "go.sum"), path.join(moduleDir, "vendor/modules.txt"), "go.work", "go.work.sum"]) {
    hash.update(file).update("\u0000");
    hash.update((await readFile(path.join(checkout, file)).catch(() => undefined)) ?? "-").update("\u0000");
  }
  return hash.digest("hex");
}

/** Newest of two Go toolchain names (`go1.27.1`, `go1.28rc1`); a malformed one loses. */
export function newerGoToolchain(a: string | undefined, b: string | undefined): string | undefined {
  const parse = (name: string | undefined) => {
    const match = name?.match(/^go(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:(rc|beta)(\d+))?$/);
    if (!match) return undefined;
    // A release sorts after its rc / beta.
    const pre = match[4] ? (match[4] === "rc" ? 1 : 0) * 1000 + Number(match[5]) : 9999;
    return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0), pre];
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa) return pb ? b : undefined;
  if (!pb) return a;
  for (let i = 0; i < pa.length; i += 1) {
    if (pa[i]! !== pb[i]!) return pa[i]! > pb[i]! ? a : b;
  }
  return a;
}

/** Whether `host` is covered by a GOPRIVATE-style pattern list (comma-separated path.Match globs on the first path element). */
export function goPrivateCoversHost(goprivate: string, host: string): boolean {
  return goprivate
    .split(",")
    .map((pattern) => pattern.trim().split("/")[0] ?? "")
    .filter(Boolean)
    .some((first) => new RegExp(`^${first.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, ".")}$`).test(host));
}

/** The environment both containers share; `GOPROXY=off` and GOTOOLCHAIN are added for extraction. */
export function goContainerEnv(config: ReviewViewHoverConfig, cacheDir: string): Record<string, string> {
  const env: Record<string, string> = {
    PATH: GO_CONTAINER_PATH,
    HOME: "/root",
    GOMODCACHE: path.join(cacheDir, "mod"),
    GOCACHE: path.join(cacheDir, "build"),
    // The module cache stays writable, so eviction and deploy-image-gc.sh can rm it.
    GOFLAGS: "-modcacherw",
    // `#cgo` directives would run the C toolchain on untrusted code.
    CGO_ENABLED: "0",
    GOENV: "off",
    GOTELEMETRY: "off",
    GIT_TERMINAL_PROMPT: "0",
    GOPROXY: config.goProxy,
  };
  if (config.goPrivate) env.GOPRIVATE = config.goPrivate;
  if (config.goSumDb) env.GOSUMDB = config.goSumDb;
  return env;
}

/** Runs the Go part for `targets` (all `.go`); never throws for a degraded run, only for a failed one. */
export async function runGoHover(input: GoHoverInput, deps: GoHoverDeps): Promise<ExtractorResult> {
  const { config } = deps;
  const cacheRoot = path.join(config.root, "cache");
  const cacheDir = path.join(cacheRoot, GO_CACHE_DIR);
  const imageKey = createHash("sha256").update(deps.image).digest("hex").slice(0, 12);
  const binDir = path.join(cacheDir, "bin", imageKey);
  const readyDir = path.join(cacheDir, GO_STATE_DIR, "ready", imageKey);
  const release = leaseGoCache(cacheRoot);
  try {
    const unindexed: Array<{ path: string; reason: string }> = [];
    const notes: string[] = [];

    // Which module each file belongs to, per side.
    const headFiles: Array<{ target: HoverTarget; module: string }> = [];
    const baseFiles: Array<{ target: HoverTarget; oldPath: string; module: string }> = [];
    const modules = new Map<string, GoModuleRef>();
    const moduleOf = async (side: "head" | "base", checkout: string, file: string) => {
      const rel = await findGoModuleRoot(checkout, path.posix.dirname(file));
      if (rel === undefined) return undefined;
      const dir = path.join(checkout, rel);
      if (!modules.has(dir)) modules.set(dir, { side, dir, hash: await goModuleHash(checkout, rel) });
      return dir;
    };
    for (const target of input.targets) {
      const module = await moduleOf("head", input.headDir, target.path);
      if (module === undefined) unindexed.push({ path: target.path, reason: "没有 go.mod" });
      else headFiles.push({ target, module });
      if (target.oldPath && input.baseDir) {
        const baseModule = await moduleOf("base", input.baseDir, target.oldPath);
        if (baseModule !== undefined) baseFiles.push({ target, oldPath: target.oldPath, module: baseModule });
      }
    }
    if (headFiles.length === 0) {
      return emptyResult(unindexed);
    }

    // 1. prepare, unless every module was prepared before for this image.
    const markers = new Map<string, ReadyMarker>();
    for (const module of modules.values()) {
      const marker = await readMarker(readyDir, module.hash);
      if (marker) markers.set(module.dir, marker);
    }
    const failedModules = new Map<string, string>(); // module dir -> toolchain failure
    const incompleteSides = new Set<"head" | "base">();
    let toolchain: string | undefined;
    if (markers.size < modules.size) {
      const prepared = await prepare([...modules.values()], input, deps, { cacheRoot, cacheDir, binDir });
      if (input.isExpired()) throw new HoverUnavailableError("超时");
      if (prepared.error) throw new HoverUnavailableError(`Go 依赖准备失败：${prepared.error}`);
      // A failed rebuild leaves nothing marked ready: the next view prepares (and rebuilds) again.
      if (prepared.buildError) throw new HoverUnavailableError(prepared.buildError);
      for (const result of prepared.modules ?? []) {
        const module = modules.get(result.dir);
        if (!module) continue;
        if (result.toolchainError) {
          failedModules.set(module.dir, result.toolchainError);
          continue;
        }
        if (result.downloadError) {
          incompleteSides.add(module.side);
          notes.push(result.downloadError);
        } else if (result.goVersion) {
          await writeMarker(readyDir, module.hash, { goVersion: result.goVersion });
        }
        if (result.goVersion) markers.set(module.dir, { goVersion: result.goVersion });
      }
      toolchain = prepared.toolchain;
    }
    for (const marker of markers.values()) toolchain = newerGoToolchain(toolchain, marker.goVersion);

    // 2. extract, offline.
    const request = {
      head: {
        dir: input.headDir,
        files: headFiles.flatMap(({ target, module }) => {
          const failure = failedModules.get(module);
          if (failure) {
            unindexed.push({ path: target.path, reason: failure });
            return [];
          }
          return [{ path: target.path, lines: target.lines, added: target.addedLines, ...fullFileOf(config) }];
        }),
        ...(incompleteSides.has("head") ? { dependenciesIncomplete: true } : {}),
      },
      ...(input.baseDir && baseFiles.length > 0
        ? {
            base: {
              dir: input.baseDir,
              files: baseFiles
                .filter(({ module }) => !failedModules.has(module))
                // §18.8.15 `lines`: the deleted lines get hovers on base too.
                .map(({ target, oldPath }) => ({ path: oldPath, as: target.path, ...(target.deletedLines.length > 0 ? { lines: target.deletedLines } : {}) })),
              ...(incompleteSides.has("base") ? { dependenciesIncomplete: true } : {}),
            },
          }
        : {}),
      maxTokensPerFile: config.maxTokensPerFile,
      // §18.8.17 a file longer than this keeps to its diff lines (Go reads 0 as no limit, so it is only sent on).
      ...(config.fullFileMaxLines > 0 ? { fullMaxLines: config.fullFileMaxLines } : {}),
      // §18.8.14: dependency defs record their file under the cache root; the
      // standard library's is copied there once per Go version (go/goroot).
      cacheRoot,
      // §18.8.18 the references pass, after the hovers.
      ...referencesRequestOf(config),
    };
    // Base files whose toolchain failed have no diagnostics to compare with:
    // listing them as failed keeps the head's errors there from reading as new.
    const baseFailed = baseFiles.flatMap(({ target, module }) => {
      const failure = failedModules.get(module);
      return failure ? [{ path: target.path, reason: failure }] : [];
    });
    if (request.head.files.length === 0) return emptyResult(unindexed, notes);
    await input.beforeExtract?.();
    const remaining = input.deadline - Date.now();
    if (remaining <= 0 || input.isExpired()) throw new HoverUnavailableError("超时");
    const requestPath = path.join(input.workDir, "go-request.json");
    await writeFile(requestPath, JSON.stringify(request));
    const mounts: ContainerMount[] = [
      { source: input.workDir, destination: input.workDir, readOnly: true },
      // go list -export writes the build cache; nothing of the repo runs.
      { source: cacheDir, destination: cacheDir, readOnly: false },
    ];
    const outcome = await deps.run({
      name: `ci-agent-hover-go-${randomUUID().slice(0, 12)}`,
      image: deps.image,
      command: [GOINDEX_PATH, "extract", "-toolchain", toolchain ?? "", "-bin-dir", binDir, requestPath],
      mounts,
      env: { ...goContainerEnv(config, cacheDir), GOPROXY: "off", GOTOOLCHAIN: toolchain ?? "local" },
      network: "none",
      timeoutMs: remaining,
    });
    await touchGoCache(cacheRoot, deps);
    if (outcome.timedOut) throw new HoverUnavailableError("超时");
    let parsed: (ExtractorResult & { error?: string }) | undefined;
    try {
      parsed = JSON.parse(outcome.stdout) as ExtractorResult;
    } catch {
      parsed = undefined;
    }
    if (!parsed || parsed.error || outcome.exitCode !== 0) {
      throw new HoverUnavailableError(goExtractorFailure(parsed?.error, outcome.stderr));
    }
    const timing = parsed.timing ?? {};
    deps.log?.(
      `类型信息（Go）：${parsed.go?.version ?? "?"}，加载 ${seconds(timing.loadMs)}，vet ${seconds(timing.vetMs)}，基线 ${seconds(timing.baseMs)}；` +
        `诊断 ${parsed.head.diagnostics.length} 条，基线 ${parsed.base?.diagnostics.length ?? 0} 条`,
    );
    return {
      ...parsed,
      ...(parsed.base || baseFailed.length > 0
        ? {
            base: {
              ...(parsed.base ?? { diagnostics: [] }),
              failed: [...(parsed.base?.failed ?? []), ...baseFailed],
              // §18.8.15: a base module without a toolchain has no deleted-line types either.
              ...(baseFailed.length > 0 ? { unindexed: [...(parsed.base?.unindexed ?? []), ...baseFailed] } : {}),
            },
          }
        : {}),
      head: {
        ...parsed.head,
        unindexed: [...unindexed, ...parsed.head.unindexed],
        notes: [...new Set([...notes, ...(parsed.head.notes ?? [])])],
      },
    };
  } finally {
    release();
    void remeasureGoCache(cacheRoot, deps, false);
  }
}

function emptyResult(unindexed: Array<{ path: string; reason: string }>, notes: string[] = []): ExtractorResult {
  return { head: { files: {}, diagnostics: [], unindexed, ...(notes.length > 0 ? { notes } : {}) } };
}

async function prepare(
  modules: GoModuleRef[],
  input: GoHoverInput,
  deps: GoHoverDeps,
  dirs: { cacheRoot: string; cacheDir: string; binDir: string },
): Promise<PrepareResult> {
  const { config } = deps;
  await ensureHoverFreeSpace({
    cacheRoot: dirs.cacheRoot,
    minFreePercent: config.minFreePercent,
    ...(deps.freePercent ? { freePercent: deps.freePercent } : {}),
    ...(deps.log ? { log: deps.log } : {}),
    refusal: "未下载 Go 依赖",
  });
  for (const part of ["mod", "build", "bin"]) await mkdir(path.join(dirs.cacheDir, part), { recursive: true });
  const requestPath = path.join(input.workDir, "go-prepare.json");
  await writeFile(requestPath, JSON.stringify({ modules: modules.map((module) => module.dir), binDir: dirs.binDir, src: GOINDEX_SRC }));
  const mounts: ContainerMount[] = [
    // `go mod download` may add missing sums to go.sum of the scratch checkout.
    { source: input.workDir, destination: input.workDir, readOnly: false },
    { source: dirs.cacheDir, destination: dirs.cacheDir, readOnly: false },
  ];
  // Outside the scratch dir, which the extraction container mounts.
  const netrc = await writeNetrc(input.workDir, config, deps.gitlab);
  if (netrc) mounts.push({ source: netrc, destination: NETRC_IN_CONTAINER, readOnly: true });
  const started = Date.now();
  try {
    const outcome = await deps.run({
      name: `ci-agent-hover-go-prepare-${randomUUID().slice(0, 12)}`,
      image: deps.image,
      command: [GOINDEX_PATH, "prepare", requestPath],
      mounts,
      env: { ...goContainerEnv(config, dirs.cacheDir), GOTOOLCHAIN: "auto" },
      ...(deps.network ? { network: deps.network } : {}),
      timeoutMs: Math.min(config.installTimeoutMs, Math.max(1_000, input.deadline - Date.now())),
    });
    if (outcome.timedOut) throw new HoverUnavailableError(`Go 依赖下载超时（${Math.round(config.installTimeoutMs / 1000)} 秒）`);
    let parsed: PrepareResult | undefined;
    try {
      parsed = JSON.parse(outcome.stdout) as PrepareResult;
    } catch {
      parsed = undefined;
    }
    if (!parsed || outcome.exitCode !== 0) {
      throw new HoverUnavailableError(goExtractorFailure(parsed?.error, outcome.stderr, "Go 依赖准备失败"));
    }
    deps.log?.(
      `类型信息（Go）：依赖准备 ${Math.round((Date.now() - started) / 1000)} 秒，工具链 ${parsed.toolchain ?? "?"}` +
        `${parsed.binary ? "（已为它重新编译提取器）" : ""}，${modules.length} 个模块`,
    );
    return parsed;
  } finally {
    if (netrc) await rm(netrc, { force: true }).catch(() => undefined);
    await remeasureGoCache(dirs.cacheRoot, deps, true);
    await evictHoverCache({ cacheRoot: dirs.cacheRoot, maxBytes: config.cacheMaxBytes, keep: dirs.cacheDir, ...(deps.log ? { log: deps.log } : {}) });
  }
}

/**
 * A `.netrc` with the bot's token for its own GitLab host, only when that
 * host is in GOPRIVATE (otherwise Go never asks it for credentials).
 */
export async function writeNetrc(workDir: string, config: ReviewViewHoverConfig, gitlab: GoHoverDeps["gitlab"]): Promise<string | undefined> {
  if (!gitlab?.token || !config.goPrivate) return undefined;
  let host: string;
  try {
    host = new URL(gitlab.url).hostname;
  } catch {
    return undefined;
  }
  if (!goPrivateCoversHost(config.goPrivate, host)) return undefined;
  const file = `${workDir}.netrc`;
  await writeFile(file, `machine ${host}\nlogin oauth2\npassword ${gitlab.token}\n`, { mode: 0o600 });
  return file;
}

async function readMarker(readyDir: string, hash: string): Promise<ReadyMarker | undefined> {
  try {
    const marker = JSON.parse(await readFile(path.join(readyDir, `${hash}.json`), "utf8")) as ReadyMarker;
    return typeof marker.goVersion === "string" ? marker : undefined;
  } catch {
    return undefined;
  }
}

async function writeMarker(readyDir: string, hash: string, marker: ReadyMarker): Promise<void> {
  await mkdir(readyDir, { recursive: true });
  await writeFile(path.join(readyDir, `${hash}.json`), JSON.stringify(marker));
}

/** Bumps the Go unit's last use (LRU); a unit never measured yet starts at 0 bytes until the next `du`. */
async function touchGoCache(cacheRoot: string, deps: Pick<GoHoverDeps, "now">): Promise<void> {
  const now = (deps.now?.() ?? new Date()).toISOString();
  const meta = await readGoCacheMeta(cacheRoot);
  await writeGoCacheMeta(cacheRoot, { kind: "go", sizeBytes: meta?.sizeBytes ?? 0, measuredAt: meta?.measuredAt ?? "", lastUsedAt: now }).catch(() => undefined);
}

const measuring = new Map<string, Promise<void>>();

/**
 * Measures the Go unit with `du` and records it: always after a prepare that
 * ran (`force`), otherwise at most every GO_MEASURE_INTERVAL_MS (the build
 * cache grows during extraction too).
 */
export async function remeasureGoCache(cacheRoot: string, deps: Pick<GoHoverDeps, "measure" | "now" | "log">, force: boolean): Promise<void> {
  const running = measuring.get(cacheRoot);
  if (running) return running;
  const meta = await readGoCacheMeta(cacheRoot);
  const now = deps.now?.() ?? new Date();
  if (!force && meta?.measuredAt && now.getTime() - Date.parse(meta.measuredAt) < GO_MEASURE_INTERVAL_MS) return;
  const cacheDir = path.join(cacheRoot, GO_CACHE_DIR);
  if (!(await stat(cacheDir).then(() => true, () => false))) return;
  const work = (async () => {
    const sizeBytes = await (deps.measure ?? directorySize)(cacheDir);
    const latest = await readGoCacheMeta(cacheRoot);
    await writeGoCacheMeta(cacheRoot, {
      kind: "go",
      sizeBytes,
      lastUsedAt: latest?.lastUsedAt ?? now.toISOString(),
      measuredAt: (deps.now?.() ?? new Date()).toISOString(),
    });
    if (force) deps.log?.(`类型信息（Go）：模块缓存与构建缓存共 ${formatBytes(sizeBytes)}`);
  })()
    .catch(() => undefined)
    .finally(() => measuring.delete(cacheRoot));
  measuring.set(cacheRoot, work);
  return work;
}

function goExtractorFailure(error: string | undefined, stderr: string, prefix = "Go 类型提取失败"): string {
  if (/ci-agent-goindex.*(not found|no such file)|executable file not found/i.test(stderr)) return "runner 镜像缺少 Go 类型提取器，需要更新 runner 镜像";
  if (error?.startsWith("没有针对")) return error;
  if (/out of memory|ENOMEM|signal: killed/i.test(stderr)) return "Go 类型提取内存不足";
  const detail = (error ?? stderr.split("\n").map((line) => line.trim()).filter(Boolean).at(-1) ?? "").slice(0, 200);
  return detail ? `${prefix}：${detail}` : prefix;
}

function seconds(ms: number | undefined): string {
  return ms === undefined ? "-" : `${Math.round(ms / 100) / 10} 秒`;
}
