/**
 * §18.8.19 the production preparation of a lookup session: the sha exported
 * from the MR workspace (`git archive`), the dependency cache linked in
 * (complete entries only — a lookup never installs), and the extractor's
 * serve mode as argv with its mounts. Paths are the same on the host and in
 * the container, like the hover task's extraction.
 */
import { readdir } from "node:fs/promises";
import path from "node:path";

import type { ContainerMount } from "../../ports/container-exec.ts";
import type { ReviewViewHoverConfig } from "../../config.ts";
import { GO_CACHE_DIR, NodeModulesCache, leaseGoCache, leaseHoverCacheUnit, linkNodeModules } from "./hover-cache.ts";
import { GOINDEX_PATH, goContainerEnv } from "./hover-go.ts";
import { HOVER_EXTRACTOR_PATH, HOVER_FALLBACK_TYPESCRIPT_DIR, gitArchive, installRootsOf } from "./hover.ts";
import { LookupUnavailable, writeSessionInit, type LookupDeps, type SessionSpec } from "./lookup.ts";
import type { MergeRequestLifecycleStore } from "../../store.ts";

export interface LookupPrepareDeps {
  config: ReviewViewHoverConfig;
  image: string | ((sourceTaskId: string | undefined) => Promise<string>);
  store: Pick<MergeRequestLifecycleStore, "getMergeRequestLifecycle">;
  /** Injectable for tests (`git archive` of one sha). */
  exportTree?: (workspacePath: string, sha: string, dir: string) => Promise<void>;
  /** Injectable for tests: argv of the serve mode. */
  command?: (language: "ts" | "go", initPath: string) => string[];
}

const LOCKFILES = new Set(["pnpm-lock.yaml", "package-lock.json", "yarn.lock"]);

/** Directories of `checkout` (repo-relative, "" for the root) holding a lockfile; no node_modules or dot dirs, four levels deep. */
export async function lockfileDirs(checkout: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, depth: number) => {
    let entries;
    try {
      entries = await readdir(path.join(checkout, dir), { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((entry) => entry.isFile() && LOCKFILES.has(entry.name))) found.push(dir);
    if (depth >= 4) return;
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name !== "node_modules" && !entry.name.startsWith(".")) await walk(path.posix.join(dir, entry.name), depth + 1);
    }
  };
  await walk("", 0);
  return found;
}

export function lookupPreparer(deps: LookupPrepareDeps): LookupDeps["prepare"] {
  const cacheRoot = path.join(deps.config.root, "cache");
  return async (target, scratch): Promise<SessionSpec> => {
    const lifecycle = await deps.store.getMergeRequestLifecycle(target.projectId, target.mergeRequestIid);
    if (!lifecycle?.workspacePath) throw new LookupUnavailable("这个 MR 的工作区不存在，暂不能查询");
    const image = typeof deps.image === "string" ? deps.image : await deps.image(target.sourceTaskId);
    const checkout = path.join(scratch, "repo");
    await (deps.exportTree ?? gitArchive)(lifecycle.workspacePath, target.sha, checkout);
    const mounts: ContainerMount[] = [{ source: scratch, destination: scratch, readOnly: true }];
    if (target.language === "ts") {
      const cache = new NodeModulesCache({
        cacheRoot,
        maxBytes: deps.config.cacheMaxBytes,
        minFreePercent: deps.config.minFreePercent,
        installTimeoutMs: deps.config.installTimeoutMs,
        image,
        // Never used: `peek` does not install.
        run: () => Promise.reject(new Error("no install on lookup")),
      });
      // Every install root of the checkout, not only `from`'s: the session serves later lookups started
      // from other projects of the same sha. `from`'s must be cached; others are linked when they are.
      const own = (await installRootsOf(checkout, [target.from ?? "package.json"])).roots;
      const others = (await installRootsOf(checkout, (await lockfileDirs(checkout)).map((dir) => path.posix.join(dir, "package.json")))).roots;
      const roots = [...new Map([...own, ...others].map((root) => [root.dir, root])).values()];
      const leases: Array<() => void> = [];
      const releaseCache = () => leases.forEach((release) => release());
      try {
        for (const root of roots) {
          const release = leaseHoverCacheUnit(cache.entryDir(target.projectId, root));
          leases.push(release);
          const entry = await cache.peek(target.projectId, root);
          if (!entry) {
            release();
            if (own.some((mine) => mine.dir === root.dir)) throw new LookupUnavailable("当前工程缺少可用的依赖缓存，暂时无法按需查询");
            continue;
          }
          await linkNodeModules(entry, path.join(checkout, root.dir));
        }
        if (roots.length > 0) mounts.push({ source: path.join(cacheRoot, "node"), destination: path.join(cacheRoot, "node"), readOnly: true });
        const init = await writeSessionInit(scratch, { dir: checkout, fallbackTypescript: HOVER_FALLBACK_TYPESCRIPT_DIR, cacheRoot });
        return {
          image,
          checkout,
          cacheRoot,
          scratch,
          mounts,
          releaseCache,
          command: deps.command?.("ts", init) ?? ["node", "--max-old-space-size=3072", HOVER_EXTRACTOR_PATH, "--serve", init],
        };
      } catch (error) {
        releaseCache();
        throw error;
      }
    }
    const cacheDir = path.join(cacheRoot, GO_CACHE_DIR);
    // The build cache is written by `go list`; nothing of the repo runs.
    mounts.push({ source: cacheDir, destination: cacheDir, readOnly: false });
    const init = await writeSessionInit(scratch, { dir: checkout, cacheRoot });
    return {
      image,
      checkout,
      cacheRoot,
      scratch,
      mounts,
      env: { ...goContainerEnv(deps.config, cacheDir), GOPROXY: "off", GOTOOLCHAIN: "local" },
      command: deps.command?.("go", init) ?? [GOINDEX_PATH, "serve", init],
      releaseCache: leaseGoCache(cacheRoot),
    };
  };
}
