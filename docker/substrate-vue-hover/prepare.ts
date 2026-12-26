import { installReviewStore } from "./review-install.ts";
import type { SubstrateViewPrewarmResult, VueWarmReason } from "../../apps/server/src/ports/review-view-hover.ts";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { hasPnpmConfigDependencies } from "../../packages/shared/src/pnpm-workspace.ts";

const exec = promisify(execFile);
const imagePnpm = "/opt/ci-agent-hover/node_modules/.bin/pnpm";
const sourceScope = (root: string, path: string) => path === root || path.startsWith(root + sep);

export class MissingVueDependencies extends Error {}

interface Options {
  root: string;
  registry: string;
  cache: string;
  scratchRoot?: string;
  cacheMode?: "prepare" | "offline";
  /** One prewarm Actor only. Never suppress installs that materialize node_modules for extraction. */
  warmedStores?: Set<string>;
  stage?: (reason: VueWarmReason) => void;
  verifyDigest?: (digest: string) => void;
  files: string[];
  deadline: number;
  caFile?: string;
}

type Install = (directory: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number) => Promise<void>;
const install: Install = async (cwd, args, env, timeoutMs) => {
  await exec("timeout", ["--kill-after=2s", `${timeoutMs / 1000}s`, imagePnpm, ...args], {
    cwd, env, maxBuffer: 512 * 1024,
  });
};

async function readConfig(path: string, maximum: number) {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!info) return undefined;
  if (!info.isFile() || info.size > maximum) throw new Error("Invalid native Vue package configuration");
  return readFile(path, "utf8");
}

export async function inspectVueWorkspace(options: Options) {
  const registry = URL.parse(options.registry);
  if (!registry || registry.protocol !== "https:" || registry.username || registry.password || registry.search || registry.hash) {
    throw new Error("Native Vue preparation requires an approved HTTPS package registry");
  }
  if (options.files.length === 0 || options.files.length > 256) throw new Error("Invalid native Vue workspace targets");
  const root = await realpath(options.root);
  const roots = new Set<string>();
  const validated = new Set<string>();
  const descriptors = new Map<string, string>();
  for (const file of options.files) {
    if (!file || file.split("/").some(segment => !segment || segment === "." || segment === "..") || /[\\\x00-\x1f\x7f]/.test(file)) {
      throw new Error("Invalid native Vue workspace target");
    }
    const absolute = resolve(root, file);
    if (await realpath(absolute).catch(() => undefined) !== absolute || !(await lstat(absolute)).isFile()) {
      throw new Error("Native Vue target escapes the pinned workspace");
    }
    let directory = dirname(absolute);
    for (;;) {
      if (!sourceScope(root, directory)) throw new MissingVueDependencies("Native Vue workspace requires a pinned pnpm lockfile");
      if (validated.has(directory)) break;
      const lockfile = await readConfig(join(directory, "pnpm-lock.yaml"), 16 * 1024 * 1024);
      if (lockfile !== undefined) {
        const workspace = await readConfig(join(directory, "pnpm-workspace.yaml"), 128 * 1024);
        if (workspace !== undefined && hasPnpmConfigDependencies(workspace)) {
          throw new Error("Native Vue preparation does not load package-manager config dependencies");
        }
        const manifest = await readConfig(join(directory, "package.json"), 128 * 1024);
        if (!manifest) throw new MissingVueDependencies("Native Vue pnpm workspace needs a package manifest");
        if (options.cacheMode) {
          const npmConfig = await readConfig(join(directory, ".npmrc"), 128 * 1024);
          const digest = createHash("sha256").update(JSON.stringify([lockfile, workspace ?? null, manifest, npmConfig ?? null])).digest("hex");
          descriptors.set(relative(root, directory), digest);
        }
        validated.add(directory);
        roots.add(directory);
        break;
      }
      directory = dirname(directory);
      if (!sourceScope(root, directory)) throw new MissingVueDependencies("Native Vue workspace requires a pinned pnpm lockfile");
    }
  }
  if (roots.size > 16) throw new Error("Native Vue workspace has too many independent package roots");
  const dependencyDigest = options.cacheMode
    ? createHash("sha256").update(JSON.stringify([...descriptors].sort())).digest("hex")
    : undefined;
  return { roots: [...roots], registry, dependencyDigest };
}

export async function prepareVueWorkspace(options: Options, run: Install = install): Promise<{ roots: string[]; dependencyDigest?: string }> {
  const { roots, registry, dependencyDigest } = await inspectVueWorkspace(options);
  if (options.cacheMode === "offline") {
    if (!dependencyDigest || !options.verifyDigest) throw new Error("Restored Vue cache requires a pinned dependency digest");
    options.verifyDigest(dependencyDigest);
  }
  const key = options.cacheMode === "prepare" && dependencyDigest
    ? JSON.stringify([options.cache, registry.href, dependencyDigest]) : undefined;
  // Both sides still contribute to the ordered receipt digest. The persisted
  // object contains the shared pnpm store, not either checkout's node_modules.
  if (key && options.warmedStores?.has(key)) return { roots, dependencyDigest };
  options.stage?.("cache");
  await mkdir(options.cache, { mode: 0o700, recursive: true });
  const args = ["install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile",
    options.cacheMode === "offline" ? "--offline" : "--prefer-offline",
    "--config.manage-package-manager-versions=false", "--config.package-manager-strict=false",
    "--config.package-manager-strict-version=false", "--config.engine-strict=false", "--config.confirmModulesPurge=false",
    "--store-dir", join(options.cache, "store")];
  const configDir = await mkdtemp(join(tmpdir(), "native-vue-npmrc-"));
  try {
    // Let pnpm resolve project and scoped registries using its normal precedence.
    const globalConfig = join(configDir, "npmrc");
    await writeFile(globalConfig, `registry=${registry.href}\n`);
    const env = {
      PATH: "/usr/local/bin:/usr/bin:/bin", HOME: options.scratchRoot ?? options.cache, CI: "1",
      NPM_CONFIG_USERCONFIG: "/dev/null", NPM_CONFIG_GLOBALCONFIG: globalConfig,
      ...(options.caFile ? { NODE_EXTRA_CA_CERTS: options.caFile } : {}),
    };
    for (const directory of roots) {
      options.stage?.("timeout");
      const remaining = Math.floor(options.deadline - performance.now());
      if (remaining < 1000 || remaining > 10 * 60_000) throw new Error("Native Vue preparation exceeded its time budget");
      try { await run(directory, args, env, remaining); }
      catch (error) {
        options.stage?.(installFailure(error, options.cacheMode));
        // A normal pnpm install failure is distinct from timeout, cancellation or process launch failure.
        if (error instanceof Error && "code" in error && error.code === 1) {
          throw new MissingVueDependencies("Native Vue dependency preparation failed");
        }
        throw new Error("Native Vue dependency preparation failed");
      }
    }
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
  if (key) options.warmedStores?.add(key);
  return { roots, ...(dependencyDigest && { dependencyDigest }) };
}

function installFailure(error: unknown, mode: Options["cacheMode"]): VueWarmReason {
  if (!(error instanceof Error)) return "process";
  const { code, stdout, stderr } = error as Error & { code?: number | string; stdout?: string; stderr?: string };
  if (code === 124) return "timeout";
  const text = String(stdout ?? "") + String(stderr ?? "");
  if (code === "ENOSPC" || /\bENOSPC\b/.test(text)) return "space";
  if (mode === "offline" && /\bERR_PNPM_NO_OFFLINE_(?:TARBALL|META)\b/.test(text)) return "offline-miss";
  if (/ERR_PNPM_(?:OUTDATED_LOCKFILE|FROZEN_LOCKFILE|LOCKFILE)/.test(text)) return "lockfile";
  if (/ERR_PNPM_(?:FETCH|META_FETCH)|\b(?:REVIEW_TARBALL_IDLE|EAI_AGAIN|ECONNREFUSED|ENOTFOUND)\b/.test(text)) return "registry";
  return code === 1 ? "install" : "process";
}

// The caller owns both disposable checkouts. Only the external store survives prewarm.
export async function prewarmVueSnapshots(workspace: string, sides: Options[], run?: Install): Promise<SubstrateViewPrewarmResult> {
  let preparedRoots = 0;
  const digests: string[] = [];
  const warmedStores = new Set<string>();
  for (const options of sides) {
    const side = options.root === join(workspace, "head") ? "head" : "base";
    let reason: VueWarmReason = "inspect";
    try {
      const result = await prepareVueWorkspace({ ...options, warmedStores, stage: value => { reason = value; } }, run);
      preparedRoots += result.roots.length;
      if (result.dependencyDigest) digests.push(result.dependencyDigest);
      if (side === "head" && sides.length > 1) {
        reason = "cleanup";
        await rm(join(workspace, "head"), { recursive: true, force: true });
      }
    } catch {
      return { status: preparedRoots ? "partial" : "failed", preparedRoots, vueFailure: `${side}-${reason}` };
    }
  }
  return { status: "prewarmed", preparedRoots,
    ...(digests.length ? { dependencyDigest: combinedDigest(digests) } : {}) };
}

export function combinedDigest(digests: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(digests)).digest("hex");
}

// Only the reserved entrypoint chooses this mode, never the MR, repository or intake payload.
export function vuePrewarmScope(argv: readonly string[]) {
  return argv[1] === "/opt/vue-hover/review-cache-gate.mjs" && argv[2] === "preparer" ? "review-root" : "diff";
}

export function prewarmReviewRoot(workspace: string, options: Pick<Options, "cache" | "deadline" | "registry" | "caFile">,
  run?: Install, signal?: AbortSignal) {
  return prewarmVueSnapshots(workspace, [{ ...options, scratchRoot: workspace, root: join(workspace, "head"),
    cacheMode: "prepare", files: ["package.json"] }], run ?? ((...args) => installReviewStore(...args, signal)));
}
