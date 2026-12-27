import { createHash, randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, readdir, readFile, readlink, rename, rm, stat, statfs, symlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";

import { runProcess } from "../../container-exec/child-process.ts";
import type { CommandResult, ContainerMount, ContainerRunner } from "../../ports/container-exec.ts";

/**
 * §18.8.8 risk 5 / decision 3: one `node_modules` per (project, install root,
 * lockfile, runner image), reused across MRs and by the base side when its lockfile is the
 * same. Installed with `--ignore-scripts` in a throwaway runner container
 * (the MR's code is untrusted), in a temp dir renamed into place once
 * complete, so a reader never sees half an install.
 *
 * The cache shares `cacheMaxBytes` (20 GB) with the Go caches (§18.8.11,
 * `modules/review-view/hover-go.ts`), which count as one more unit: least recently
 * used units go first (`evictHoverCache`), and before any install or
 * download the filesystem's free share is checked against `minFreePercent`
 * (docs/operations/disk-and-images.md).
 */

export type NodePackageManager = "pnpm" | "npm" | "yarn";

const LOCKFILES: Array<{ file: string; manager: NodePackageManager }> = [
  { file: "pnpm-lock.yaml", manager: "pnpm" },
  { file: "package-lock.json", manager: "npm" },
  { file: "yarn.lock", manager: "yarn" },
];

/**
 * Files besides every package.json that an install reads. Nothing that runs
 * code: `.pnpmfile.cjs` stays out (and `--ignore-pnpmfile` covers a
 * `pnpmfile=` in `.npmrc`), and so does `.yarnrc`, whose `yarn-path` names a
 * binary to run.
 */
const INSTALL_INPUTS = ["pnpm-workspace.yaml", ".npmrc", "patches"];
const META_FILE = ".ci-agent-cache.json";
const SKIP_DIRS = new Set(["node_modules", ".git"]);
const MAX_MANIFEST_DEPTH = 6;

export interface CacheEntryMeta {
  kind: "node_modules";
  projectId: number;
  installRoot: string;
  manager: NodePackageManager;
  lockfileHash: string;
  sizeBytes: number;
  createdAt: string;
  lastUsedAt: string;
}

/** Where a lockfile sits relative to the checkout, and its content hash. */
export interface InstallRoot {
  /** "" for the repository root. */
  dir: string;
  manager: NodePackageManager;
  lockfile: string;
  lockfileHash: string;
}

/** The nearest directory at or above `fileDir` (inside `checkout`) that holds a supported lockfile. */
export async function findInstallRoot(checkout: string, fileDir: string): Promise<InstallRoot | undefined> {
  let dir = fileDir.replace(/^\/+|\/+$/g, "");
  for (;;) {
    for (const { file, manager } of LOCKFILES) {
      const lockPath = path.join(checkout, dir, file);
      const content = await readFile(lockPath).catch(() => undefined);
      if (content) {
        return { dir, manager, lockfile: file, lockfileHash: createHash("sha256").update(content).digest("hex") };
      }
    }
    if (dir === "") return undefined;
    const parent = path.posix.dirname(dir);
    dir = parent === "." ? "" : parent;
  }
}

export function cacheEntryName(projectId: number, root: Pick<InstallRoot, "dir" | "manager" | "lockfileHash">, image: string): string {
  const dirHash = createHash("sha256").update(root.dir).digest("hex").slice(0, 8);
  const key = createHash("sha256").update(JSON.stringify([root.lockfileHash, image])).digest("hex").slice(0, 20);
  return `${projectId}-${root.manager}-${dirHash}-${key}`;
}

export class HoverUnavailableError extends Error {}

export interface NodeModulesCacheOptions {
  /** `<REVIEW_VIEW_HOVER_ROOT>/cache`; the same path on the host and in the server container. */
  cacheRoot: string;
  maxBytes: number;
  minFreePercent: number;
  installTimeoutMs: number;
  image: string;
  network?: string;
  /** The deployment's pnpm store, mounted read-write for installs. */
  pnpmStore?: { host: string; container: string };
  run: ContainerRunner;
  signal?: AbortSignal;
  log?: (message: string) => void;
  /** Free share of the cache's filesystem, 0–100; injectable for tests. */
  freePercent?: (dir: string) => Promise<number>;
  now?: () => Date;
}

export interface EnsuredEntry {
  dir: string;
  hit: boolean;
}

/** In-flight installs per entry, so two views of one project share one install. */
const installs = new Map<string, { result: Promise<string>; signal: AbortSignal | undefined }>();

export class NodeModulesCache {
  constructor(private readonly options: NodeModulesCacheOptions) {}

  private get nodeRoot(): string {
    return path.join(this.options.cacheRoot, "node");
  }

  entryDir(projectId: number, root: InstallRoot): string {
    return path.join(this.nodeRoot, cacheEntryName(projectId, root, this.options.image));
  }

  /**
   * The entry for this install root, installing it if absent. The returned
   * promise may be raced against a budget by the caller: the install itself
   * keeps going (bounded by `installTimeoutMs`) so the next view finds it.
   */
  async ensure(projectId: number, checkout: string, root: InstallRoot): Promise<EnsuredEntry> {
    const dir = this.entryDir(projectId, root);
    if (await this.isComplete(dir)) {
      await this.touch(dir);
      return { dir, hit: true };
    }
    this.options.signal?.throwIfAborted();
    const pending = this.getOrInstall(projectId, checkout, root, dir);
    try {
      await pending.result;
    } catch (error) {
      if (!pending.signal?.aborted || this.options.signal?.aborted) throw error;
      // The install used another task's runner. Retry once with a live runner after its cancellation.
      await this.getOrInstall(projectId, checkout, root, dir).result;
    }
    return { dir, hit: false };
  }

  private getOrInstall(projectId: number, checkout: string, root: InstallRoot, dir: string) {
    const existing = installs.get(dir);
    if (existing) return existing;
    const pending = { result: this.install(projectId, checkout, root, dir).finally(() => installs.delete(dir)), signal: this.options.signal };
    installs.set(dir, pending);
    return pending;
  }

  /** §18.8.19 the entry for this install root when it is complete, without installing; touched as used. */
  async peek(projectId: number, root: InstallRoot): Promise<string | undefined> {
    const dir = this.entryDir(projectId, root);
    if (!(await this.isComplete(dir))) return undefined;
    await this.touch(dir);
    return dir;
  }

  private async isComplete(dir: string): Promise<boolean> {
    return Boolean(await readMeta(dir));
  }

  private async touch(dir: string): Promise<void> {
    const meta = await readMeta(dir);
    if (!meta) return;
    const now = (this.options.now?.() ?? new Date()).toISOString();
    await writeJsonAtomic(path.join(dir, META_FILE), { ...meta, lastUsedAt: now }).catch(() => undefined);
    await touchDir(dir);
  }

  private async install(projectId: number, checkout: string, root: InstallRoot, dir: string): Promise<string> {
    await mkdir(this.nodeRoot, { recursive: true });
    await this.ensureFreeSpace();
    const temp = `${dir}.tmp-${randomUUID().slice(0, 8)}`;
    try {
      await copyInstallInputs(path.join(checkout, root.dir), temp, root.lockfile);
      const mounts: ContainerMount[] = [{ source: temp, destination: temp, readOnly: false }];
      const env: Record<string, string> = { CI: "1", COREPACK_ENABLE_DOWNLOAD_PROMPT: "0", NODE_ENV: "development" };
      if (this.options.pnpmStore) {
        mounts.push({ source: this.options.pnpmStore.host, destination: this.options.pnpmStore.container, readOnly: false });
      }
      const started = Date.now();
      const result = await this.options.run({
        name: `ci-agent-hover-install-${randomUUID().slice(0, 12)}`,
        image: this.options.image,
        command: ["sh", "-c", installCommand(root.manager, this.options.pnpmStore?.container)],
        mounts,
        env,
        ...(this.options.network ? { network: this.options.network } : {}),
        workdir: temp,
        timeoutMs: this.options.installTimeoutMs,
      });
      if (result.timedOut) throw new HoverUnavailableError(`依赖安装超时（${Math.round(this.options.installTimeoutMs / 1000)} 秒）`);
      if (result.exitCode !== 0) throw new HoverUnavailableError(`依赖安装失败：${installFailureReason(result)}`);
      const sizeBytes = await directorySize(temp);
      const now = (this.options.now?.() ?? new Date()).toISOString();
      const meta: CacheEntryMeta = {
        kind: "node_modules",
        projectId,
        installRoot: root.dir,
        manager: root.manager,
        lockfileHash: root.lockfileHash,
        sizeBytes,
        createdAt: now,
        lastUsedAt: now,
      };
      await writeFile(path.join(temp, META_FILE), JSON.stringify(meta));
      await rename(temp, dir).catch(async (error: NodeJS.ErrnoException) => {
        // Another server process finished the same entry first: keep theirs.
        if (error.code !== "ENOTEMPTY" && error.code !== "EEXIST") throw error;
        await rm(temp, { recursive: true, force: true });
      });
      this.options.log?.(`类型信息：依赖已安装（${root.manager}，${Math.round((Date.now() - started) / 1000)} 秒，${formatBytes(sizeBytes)}）`);
      await this.evict(dir);
      return dir;
    } catch (error) {
      await rm(temp, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** Below the watermark: shrink the cache first, then refuse to install. */
  private async ensureFreeSpace(): Promise<void> {
    await ensureHoverFreeSpace({
      cacheRoot: this.options.cacheRoot,
      minFreePercent: this.options.minFreePercent,
      ...(this.options.freePercent ? { freePercent: this.options.freePercent } : {}),
      ...(this.options.log ? { log: this.options.log } : {}),
      refusal: "未安装依赖",
    });
  }

  /**
   * LRU down to `maxBytes` over every unit of the cache (node entries and the
   * Go caches); `all` empties every idle unit (watermark breach). `keep` (the
   * entry just installed), in-flight installs and leased entries stay in place.
   */
  async evict(keep?: string, all = false): Promise<void> {
    await evictHoverCache({
      cacheRoot: this.options.cacheRoot,
      maxBytes: this.options.maxBytes,
      ...(keep ? { keep } : {}),
      all,
      ...(this.options.log ? { log: this.options.log } : {}),
    });
    // Leftovers of a crashed install.
    for (const name of await readdir(this.nodeRoot).catch(() => [] as string[])) {
      if (!name.includes(".tmp-")) continue;
      const full = path.join(this.nodeRoot, name);
      const info = await stat(full).catch(() => undefined);
      const owner = name.slice(0, name.indexOf(".tmp-"));
      if (info && !installs.has(path.join(this.nodeRoot, owner)) && Date.now() - info.mtimeMs > this.options.installTimeoutMs * 2) {
        await rm(full, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  /** Total bytes of every unit of the cache (for the disk doc's check and the logs). */
  async totalBytes(): Promise<number> {
    return (await listCacheUnits(this.options.cacheRoot)).reduce((sum, unit) => sum + unit.sizeBytes, 0);
  }
}

// ---------------------------------------------------------------------------
// One cap over node entries and the Go caches (§18.8.11)
// ---------------------------------------------------------------------------

/** `<cacheRoot>/go`: GOMODCACHE, GOCACHE, rebuilt extractors, the standard library's source and their bookkeeping. */
export const GO_CACHE_DIR = "go";
/** The Go unit's own bookkeeping; deploy-image-gc.sh empties it with the rest (every `cache/<kind>/<part>`). */
export const GO_STATE_DIR = "state";
/** `goroot`: §18.8.14 the standard library's source, one copy per Go version (`goroot/<version>/src`), for the peek. */
export const GO_CACHE_PARTS = ["mod", "build", "bin", "goroot", GO_STATE_DIR] as const;

export interface GoCacheMeta {
  kind: "go";
  sizeBytes: number;
  lastUsedAt: string;
  /** When `sizeBytes` was last measured with `du`. */
  measuredAt: string;
}

/** Each extraction or live lookup process holds its own reference to the mounted unit. */
const leases = new Map<string, number>();
const evicting = new Set<string>();

export function leaseGoCache(cacheRoot: string): () => void {
  return leaseHoverCacheUnit(path.join(cacheRoot, GO_CACHE_DIR));
}

export function leaseHoverCacheUnit(dir: string): () => void {
  if (evicting.has(dir)) throw new HoverUnavailableError("依赖缓存正在清理，请稍后重试");
  leases.set(dir, (leases.get(dir) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (leases.get(dir) ?? 1) - 1;
    if (left > 0) leases.set(dir, left);
    else leases.delete(dir);
  };
}

function cacheUnitBusy(dir: string): boolean {
  return leases.has(dir) || installs.has(dir) || evicting.has(dir);
}

export function goCacheMetaPath(cacheRoot: string): string {
  return path.join(cacheRoot, GO_CACHE_DIR, GO_STATE_DIR, "meta.json");
}

export async function readGoCacheMeta(cacheRoot: string): Promise<GoCacheMeta | undefined> {
  try {
    const meta = JSON.parse(await readFile(goCacheMetaPath(cacheRoot), "utf8")) as GoCacheMeta;
    return typeof meta.sizeBytes === "number" && typeof meta.lastUsedAt === "string" ? meta : undefined;
  } catch {
    return undefined;
  }
}

export async function writeGoCacheMeta(cacheRoot: string, meta: GoCacheMeta): Promise<void> {
  await mkdir(path.dirname(goCacheMetaPath(cacheRoot)), { recursive: true });
  await writeJsonAtomic(goCacheMetaPath(cacheRoot), meta);
}

/** A unit the cap counts and LRU removes as a whole. */
export interface HoverCacheUnit {
  /** The node entry's dir, or `<cacheRoot>/go`. */
  dir: string;
  kind: "node_modules" | "go";
  sizeBytes: number;
  lastUsedAt: string;
  busy: boolean;
}

export async function listCacheUnits(cacheRoot: string): Promise<HoverCacheUnit[]> {
  const units: HoverCacheUnit[] = (await listEntries(path.join(cacheRoot, "node"))).map(({ dir, meta }) => ({
    dir,
    kind: "node_modules",
    sizeBytes: meta.sizeBytes,
    lastUsedAt: meta.lastUsedAt,
    busy: cacheUnitBusy(dir),
  }));
  const go = await readGoCacheMeta(cacheRoot);
  if (go) {
    const dir = path.join(cacheRoot, GO_CACHE_DIR);
    units.push({ dir, kind: "go", sizeBytes: go.sizeBytes, lastUsedAt: go.lastUsedAt, busy: cacheUnitBusy(dir) });
  }
  return units;
}

/** Removes a unit: a node entry's dir, or every part of the Go cache (its bookkeeping last). */
async function removeUnit(unit: HoverCacheUnit): Promise<void> {
  if (unit.kind === "node_modules") {
    await rm(unit.dir, { recursive: true, force: true }).catch(() => undefined);
    return;
  }
  // GOFLAGS=-modcacherw keeps the module cache writable, so a plain rm works.
  for (const part of GO_CACHE_PARTS) await rm(path.join(unit.dir, part), { recursive: true, force: true }).catch(() => undefined);
}

export interface EvictOptions {
  cacheRoot: string;
  maxBytes: number;
  /** Never removed: the unit just installed or downloaded. */
  keep?: string;
  /** Watermark breach: every idle unit goes, not just enough to fit the cap. */
  all?: boolean;
  log?: (message: string) => void;
}

/** §18.8.8 decision 3: least recently used units first, until the total fits `maxBytes`. */
export async function evictHoverCache(options: EvictOptions): Promise<void> {
  const units = await listCacheUnits(options.cacheRoot);
  units.sort((a, b) => a.lastUsedAt.localeCompare(b.lastUsedAt));
  let total = units.reduce((sum, unit) => sum + unit.sizeBytes, 0);
  for (const unit of units) {
    if (!options.all && total <= options.maxBytes) break;
    // A reader may have arrived while another unit was being removed.
    if (unit.dir === options.keep || unit.busy || cacheUnitBusy(unit.dir)) continue;
    evicting.add(unit.dir);
    try {
      await removeUnit(unit);
    } finally {
      evicting.delete(unit.dir);
    }
    total -= unit.sizeBytes;
    options.log?.(`类型信息：${unit.kind === "go" ? "Go 模块缓存与构建缓存" : "依赖缓存"}淘汰 ${path.basename(unit.dir)}（${formatBytes(unit.sizeBytes)}）`);
  }
}

export interface FreeSpaceOptions {
  cacheRoot: string;
  minFreePercent: number;
  freePercent?: (dir: string) => Promise<number>;
  log?: (message: string) => void;
  /** What is not done below the watermark: 「未安装依赖」 / 「未下载 Go 依赖」. */
  refusal: string;
}

/** Below `minFreePercent`: empty every idle unit, then refuse if that is still not enough. */
export async function ensureHoverFreeSpace(options: FreeSpaceOptions): Promise<void> {
  const measure = options.freePercent ?? filesystemFreePercent;
  const free = await measure(options.cacheRoot);
  if (free >= options.minFreePercent) return;
  await evictHoverCache({ cacheRoot: options.cacheRoot, maxBytes: 0, all: true, ...(options.log ? { log: options.log } : {}) });
  const after = await measure(options.cacheRoot);
  if (after < options.minFreePercent) {
    throw new HoverUnavailableError(`磁盘可用空间不足（${Math.round(after)}%，低于 ${options.minFreePercent}%），${options.refusal}`);
  }
}

/**
 * The install command per manager. Nothing of the dependencies runs during
 * type extraction, so neither their `engines` nor the repo's pinned package
 * manager version matter: those checks are off (a repo's `.npmrc` may turn
 * `engine-strict` on, and a dependency asking for a newer Node than the
 * runner image's then fails the install). Scripts stay off (`--ignore-scripts`).
 */
export function installCommand(manager: NodePackageManager, pnpmStore?: string): string {
  switch (manager) {
    case "pnpm": {
      // A lockfile an older pnpm wrote may not pass --frozen-lockfile on the
      // image's pnpm when the repo pins none; resolving again beats no types.
      const install = [
        "corepack pnpm install --ignore-scripts --ignore-pnpmfile --prefer-offline --config.confirmModulesPurge=false",
        "--config.engine-strict=false --config.package-manager-strict=false --config.package-manager-strict-version=false",
        pnpmStore ? `--store-dir ${shellQuote(pnpmStore)}` : "",
      ].filter(Boolean).join(" ");
      return `${install} --frozen-lockfile || ${install} --no-frozen-lockfile`;
    }
    case "npm":
      return "npm ci --ignore-scripts --no-audit --no-fund --engine-strict=false || npm install --ignore-scripts --no-audit --no-fund --engine-strict=false";
    case "yarn": {
      // Yarn 1 checks `engines` unless told not to; Yarn 2+ (a lockfile with
      // `__metadata:`) has no engines check and rejects the flag.
      const install = "corepack yarn install --frozen-lockfile --ignore-scripts --non-interactive";
      return `if grep -q '^__metadata:' yarn.lock; then ${install}; else ${install} --ignore-engines; fi`;
    }
  }
}

/** An error line of pnpm, npm or yarn (1 and 2+). */
const INSTALL_ERROR_LINE = /\bERR_PNPM_[A-Z0-9_]+\b|^npm (?:ERR!|error)\b|^error\b|^Usage Error\b|^YN\d{4}: .*\b(?:error|failed)\b|^Error:/i;
/** Errors the second attempt exists for: the frozen lockfile is out of date. The other attempt's error says more. */
const LOCKFILE_RETRY_ERROR = /\bERR_PNPM_(?:OUTDATED_LOCKFILE|LOCKFILE_CONFIG_MISMATCH|FROZEN_LOCKFILE\w*|LOCKFILE_MISSING_DEPENDENCY)\b|`npm ci` can only install|Your lockfile needs to be updated|The lockfile would have been modified/;

/**
 * Why an install failed, for 「依赖安装失败：…」. The last line is usually
 * advice (pnpm ends with 「To fix this issue, install the required Node
 * version.」), and the retry's output comes last: the first error line wins
 * instead, with the line after it when the error line is only a headline,
 * skipping errors about the frozen lockfile (the retry's reason to exist).
 */
export function installFailureReason(result: Pick<CommandResult, "stdout" | "stderr">): string {
  const lines = `${result.stdout}\n${result.stderr}`.split("\n").map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean);
  const errors = lines.flatMap((line, index) => (INSTALL_ERROR_LINE.test(line) ? [index] : []));
  const at = errors.find((index) => !LOCKFILE_RETRY_ERROR.test(lines[index]!)) ?? errors[0];
  if (at === undefined) return lastLine(`${result.stderr}\n${result.stdout}`);
  let reason = lines[at]!;
  const next = lines[at + 1];
  // pnpm's headline (「ERR_PNPM_UNSUPPORTED_ENGINE Unsupported environment …」) names no package; the next line does.
  if (next && !INSTALL_ERROR_LINE.test(next) && /^ERR_PNPM_[A-Z0-9_]+ [^:]*$/.test(reason)) reason = `${reason}：${next}`;
  return reason.slice(0, 300);
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function lastLine(text: string): string {
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  return (lines.at(-1) ?? "退出码非 0").slice(0, 300);
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.round(bytes / 1024 ** 2)} MB`;
}

/**
 * Replaces a meta file that readers may open at any moment. A plain
 * `writeFile` truncates first: a reader in between parses an empty file and
 * takes a complete entry for missing (a second install of the same entry).
 * Writing a sibling and renaming it over the target is atomic on one filesystem.
 */
async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  const temp = `${file}.tmp-${randomUUID().slice(0, 8)}`;
  try {
    await writeFile(temp, JSON.stringify(value));
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readMeta(dir: string): Promise<CacheEntryMeta | undefined> {
  try {
    const meta = JSON.parse(await readFile(path.join(dir, META_FILE), "utf8")) as CacheEntryMeta;
    return typeof meta.sizeBytes === "number" && typeof meta.lastUsedAt === "string" ? meta : undefined;
  } catch {
    return undefined;
  }
}

async function listEntries(root: string): Promise<Array<{ dir: string; meta: CacheEntryMeta }>> {
  const out: Array<{ dir: string; meta: CacheEntryMeta }> = [];
  for (const name of await readdir(root).catch(() => [] as string[])) {
    if (name.includes(".tmp-")) continue;
    const dir = path.join(root, name);
    const meta = await readMeta(dir);
    if (meta) out.push({ dir, meta });
  }
  return out;
}

/** Copies the lockfile, every package.json (workspace packages included) and the other install inputs. */
export async function copyInstallInputs(from: string, to: string, lockfile: string): Promise<void> {
  await mkdir(to, { recursive: true });
  await copyFile(path.join(from, lockfile), path.join(to, lockfile));
  for (const name of INSTALL_INPUTS) {
    const source = path.join(from, name);
    const info = await lstat(source).catch(() => undefined);
    if (!info || info.isSymbolicLink()) continue;
    if (info.isDirectory()) await copyTree(source, path.join(to, name));
    else await copyFile(source, path.join(to, name));
  }
  await copyManifests(from, to, "", 0);
}

async function copyManifests(from: string, to: string, rel: string, depth: number): Promise<void> {
  const dir = path.join(from, rel);
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isFile() && entry.name === "package.json") {
      await mkdir(path.join(to, rel), { recursive: true });
      await copyFile(path.join(dir, entry.name), path.join(to, rel, entry.name));
    } else if (entry.isDirectory() && !SKIP_DIRS.has(entry.name) && depth < MAX_MANIFEST_DEPTH) {
      await copyManifests(from, to, path.join(rel, entry.name), depth + 1);
    }
  }
}

async function copyTree(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    if (entry.isDirectory()) await copyTree(path.join(from, entry.name), path.join(to, entry.name));
    else if (entry.isFile()) await copyFile(path.join(from, entry.name), path.join(to, entry.name));
  }
}

/**
 * Mirrors every `node_modules` of the entry (root and workspace packages) into
 * the checkout at the same relative place. Third-party packages are linked
 * into the cache; a workspace package's own link (pnpm / npm workspaces point
 * `node_modules/@demo/shared` at `../../packages/shared`) is re-pointed at the
 * checkout's copy, because the cache holds only its package.json and each
 * side must resolve its own sources.
 */
export async function linkNodeModules(entryDir: string, checkoutRoot: string): Promise<number> {
  let linked = 0;
  const walk = async (rel: string, depth: number): Promise<void> => {
    const entries = await readdir(path.join(entryDir, rel), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const childRel = path.join(rel, entry.name);
      if (entry.name === "node_modules") {
        const target = path.join(checkoutRoot, childRel);
        const parent = await stat(path.dirname(target)).catch(() => undefined);
        if (!parent?.isDirectory()) continue;
        await rm(target, { recursive: true, force: true });
        await mirrorNodeModules(path.join(entryDir, childRel), target, entryDir, checkoutRoot);
        linked += 1;
      } else if (entry.name !== ".git" && depth < MAX_MANIFEST_DEPTH) {
        await walk(childRel, depth + 1);
      }
    }
  };
  await walk("", 0);
  return linked;
}

async function mirrorNodeModules(from: string, to: string, entryDir: string, checkoutRoot: string): Promise<void> {
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const dest = path.join(to, entry.name);
    if (entry.isDirectory() && entry.name.startsWith("@")) {
      await mirrorNodeModules(source, dest, entryDir, checkoutRoot);
      continue;
    }
    await symlink(await workspaceTarget(source, entryDir, checkoutRoot) ?? source, dest);
  }
}

/** The checkout-side path a workspace package link stands for; undefined for anything else. */
async function workspaceTarget(link: string, entryDir: string, checkoutRoot: string): Promise<string | undefined> {
  const info = await lstat(link).catch(() => undefined);
  if (!info?.isSymbolicLink()) return undefined;
  const resolved = path.resolve(path.dirname(link), await readlink(link));
  const inEntry = path.relative(entryDir, resolved);
  if (inEntry.startsWith("..") || path.isAbsolute(inEntry) || inEntry.split(path.sep).includes("node_modules")) return undefined;
  return path.join(checkoutRoot, inEntry);
}

export async function directorySize(dir: string): Promise<number> {
  const result = await runProcess("du", ["-sk", dir], 600_000);
  const kilobytes = Number(result.stdout.trim().split(/\s+/)[0]);
  return Number.isFinite(kilobytes) ? kilobytes * 1024 : 0;
}

async function filesystemFreePercent(dir: string): Promise<number> {
  await mkdir(dir, { recursive: true });
  const info = await statfs(dir);
  return info.blocks > 0 ? (info.bavail / info.blocks) * 100 : 100;
}

/** Bumps an entry's mtime too, so `ls -lt` on the host shows recency (operations doc). */
export async function touchDir(dir: string): Promise<void> {
  const now = new Date();
  await utimes(dir, now, now).catch(() => undefined);
}
