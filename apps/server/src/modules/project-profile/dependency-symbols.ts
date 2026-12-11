/**
 * Project profile phase 3 (design §2.5.3): the symbol-level scan of one
 * consumer. Its default branch is indexed by the same extractor and into the
 * same `CodeIndexStore` as the review view (one cache: a consumer's default
 * branch index is its next MR's incremental base, and an index the review
 * view already built is reused). The index's `externalRefs` (v9) are then
 * counted per provider export into `DependencySymbolUsage`.
 *
 * No dependency install: `externalRefs` follow import bindings, which the
 * TypeScript checker sees without the package. Field-level references only
 * appear when an index was built with types (the review view's hover run).
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { SYMBOL_SCAN_INDEX_MAX_CLEAR_BYTES, type DependencySymbolUsageRecord, type GoRefs, type IndexScanAnalysis,
  type ProjectDependencyRecord } from "@ci-agent/shared";

import type { ProjectGoSymbolScan, ProjectIndexSymbolScan, SymbolConsumer } from "../../ports/project-symbol-scan.ts";
import type { CodeIndex, CodeIndexStore } from "../../services/code-index/code-index.ts";
import type { DependencyStore, DependencySymbolTaskClaim } from "../../store-dependency-tables.ts";

/** Samples kept per export (§3.3). */
export const SYMBOL_USAGE_SAMPLES = 20;

/** `@acme/ui/form` → `{ packageName: "@acme/ui", entry: "./form" }`. */
export function splitSpec(spec: string): { packageName: string; entry: string } {
  const parts = spec.split("/");
  const nameParts = spec.startsWith("@") ? 2 : 1;
  const packageName = parts.slice(0, nameParts).join("/");
  const rest = parts.slice(nameParts).join("/");
  return { packageName, entry: rest ? `./${rest}` : "." };
}

/**
 * Counts an index's external references to the consumer's internal npm
 * dependencies. Unknown packages (external ones) are ignored.
 */
export function symbolUsageFromIndex(
  index: Pick<CodeIndex, "data">,
  input: { consumerProjectId: number; dependencies: readonly Pick<ProjectDependencyRecord, "ecosystem" | "packageName">[]; sha: string; scannedAt: string },
): DependencySymbolUsageRecord[] {
  const internal = new Set(input.dependencies.filter((dep) => dep.ecosystem === "npm").map((dep) => dep.packageName));
  if (internal.size === 0) return [];
  const rows = new Map<string, DependencySymbolUsageRecord>();
  const files = Object.entries(index.data.files).sort(([a], [b]) => a.localeCompare(b));
  for (const [file, entry] of files) {
    for (const ref of entry?.externalRefs ?? []) {
      const { packageName, entry: subpath } = splitSpec(ref.spec);
      if (!internal.has(packageName) || !ref.name || ref.name === "*") continue;
      const key = `${packageName}\t${subpath}\t${ref.name}`;
      let row = rows.get(key);
      if (!row) {
        row = {
          consumerProjectId: input.consumerProjectId,
          language: "ts",
          packageName,
          entry: subpath,
          exportName: ref.name,
          schemaRef: null,
          precision: /^[A-Z][\w$]*\.[a-z_$]/.test(ref.name) ? "field" : "symbol",
          count: 0,
          samples: [],
          scannedSha: input.sha,
          scannedAt: input.scannedAt,
        };
        rows.set(key, row);
      }
      row.count += 1;
      if (row.samples.length < SYMBOL_USAGE_SAMPLES) row.samples.push({ path: file, line: ref.line });
    }
  }
  return [...rows.values()];
}

export type { GoRefs } from "@ci-agent/shared";

export type { ProjectGoSymbolScan, ProjectIndexSymbolScan, SymbolConsumer } from "../../ports/project-symbol-scan.ts";
type GoRefOutcome = { files: GoRefs } | { error: string };

export interface SymbolScanDeps {
  store: DependencyStore;
  /**
   * Where symbol scans keep the indexes they build: a store of their own, so
   * an index built without installed dependencies (`.vue` files covered only
   * syntactically) never stands in for the review view's.
   */
  codeIndex: CodeIndexStore;
  /** The review view's store: read first, an index built there (with dependencies) is the better one. */
  sharedIndex?: Pick<CodeIndexStore, "has" | "load">;
  /** Checks out the consumer's default branch, one commit deep, into `dir` (removed by the caller). */
  prepareCheckout(project: SymbolConsumer, dir: string): Promise<{ workspacePath: string; headSha: string }>;
  /** `git archive <sha>` of the checkout into `dir`. */
  exportTree(workspacePath: string, sha: string, dir: string): Promise<void>;
  /** Builds the index of `headDir` at `headSha` into `codeIndex` (the container run); returns a failure reason. */
  buildIndex(input: { projectId: number; headSha: string; headDir: string; workDir: string }): Promise<string | undefined>;
  /**
   * §2.6.6 `ci-agent-goindex refs` on `headDir` for the internal Go modules
   * (network off, syntactic). Absent = Go consumers are not counted.
   */
  goRefs?(input: { headDir: string; workDir: string; modules: string[] }): Promise<GoRefOutcome>;
  projectGoOnlyScan?(project: SymbolConsumer): (ProjectGoSymbolScan & { claim: DependencySymbolTaskClaim }) | undefined;
  projectNativeIndexScan?(project: SymbolConsumer): (ProjectIndexSymbolScan & { claim: DependencySymbolTaskClaim }) | undefined;
  projectSymbolScan?(project: SymbolConsumer): ProjectGoSymbolScan & {
    buildIndex(commit: string, workDir: string): Promise<string | undefined>;
    mixed(commit: string, workDir: string, modules: string[]): Promise<{ go: GoRefOutcome; indexFailure?: string }>;
  } | undefined;
  /** True once the task was cancelled: nothing more is built or written. */
  shouldStop?: () => Promise<boolean>;
  /** Scratch root (under the hover root, so the container can mount it). */
  workRoot: string;
  now?: () => Date;
}

export type SymbolScanOutcome = { status: "ok"; usages: number; reused: boolean } | { status: "skipped"; reason: string } | { status: "failed"; reason: string };

/**
 * Go references → usage rows (§2.6.5): `packageName` is the internal module
 * the import belongs to, `entry` the package below it, and `Type.Field` a
 * field-level reference (`XxxClient.Method` stays a symbol: it is the RPC).
 */
export function goUsageFromRefs(
  files: GoRefs,
  input: { consumerProjectId: number; modules: readonly string[]; sha: string; scannedAt: string },
): DependencySymbolUsageRecord[] {
  const modules = [...input.modules].sort((a, b) => b.length - a.length);
  const rows = new Map<string, DependencySymbolUsageRecord>();
  for (const [file, refs] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
    for (const ref of refs) {
      const module = modules.find((candidate) => ref.spec === candidate || ref.spec.startsWith(`${candidate}/`));
      if (!module || !ref.name) continue;
      const rest = ref.spec.slice(module.length).replace(/^\//, "");
      const entry = rest ? `./${rest}` : ".";
      const key = `${module}\t${entry}\t${ref.name}`;
      let row = rows.get(key);
      if (!row) {
        const dot = ref.name.indexOf(".");
        row = {
          consumerProjectId: input.consumerProjectId,
          language: "go",
          packageName: module,
          entry,
          exportName: ref.name,
          schemaRef: null,
          precision: dot > 0 && !ref.name.slice(0, dot).endsWith("Client") ? "field" : "symbol",
          count: 0,
          samples: [],
          scannedSha: input.sha,
          scannedAt: input.scannedAt,
        };
        rows.set(key, row);
      }
      row.count += 1;
      if (row.samples.length < SYMBOL_USAGE_SAMPLES) row.samples.push({ path: file, line: ref.line });
    }
  }
  return [...rows.values()];
}

/** Scans one consumer (npm through the code index, Go through `goindex refs`); records `failed` when neither works. */
export async function scanConsumerSymbols(
  deps: SymbolScanDeps,
  consumer: SymbolConsumer,
): Promise<SymbolScanOutcome> {
  // The time the dependencies were read: dependencies written after it (a manifest scan running
  // meanwhile) stay newer than the recorded scan, so the next sweep picks them up.
  const readAt = (deps.now?.() ?? new Date()).toISOString();
  const manifest = await deps.store.getDependencyScanProject(consumer.id);
  const statusGuard = manifest ? { expectedScannedAt: manifest.manifestScannedAt } : undefined;
  const superseded: SymbolScanOutcome = { status: "skipped", reason: "清单版本已更新，保留已有符号统计" };
  const all = await deps.store.listProjectDependencies({ consumerProjectId: consumer.id });
  const npm = all.filter((dep) => dep.ecosystem === "npm");
  const goModules = [...new Set(all.filter((dep) => dep.ecosystem === "go").map((dep) => dep.packageName))];
  const nativeGo = npm.length === 0 && goModules.length > 0 ? deps.projectGoOnlyScan?.(consumer) : undefined;
  const nativeIndex = npm.length > 0 ? deps.projectNativeIndexScan?.(consumer) : undefined;
  const native = nativeGo ?? nativeIndex;
  const usageGuard = native ? { expectedManifestSha: manifest?.manifestSha ?? null, claim: native.claim }
    : manifest ? { expectedManifestSha: manifest.manifestSha } : undefined;
  const scoped = native ? undefined : deps.projectSymbolScan?.(consumer);
  const wantsGo = goModules.length > 0 && Boolean(native || scoped || deps.goRefs);
  if (npm.length === 0 && !wantsGo) {
    // Nothing internal any more: counts of packages it no longer uses must not linger, and the cleared
    // state (empty sha) must stop the cleanup from being due again, rows or not.
    const saved = await deps.store.replaceDependencySymbolUsage(consumer.id, [],
      { symbolStatus: "ok", symbolSha: "", symbolScannedAt: readAt }, usageGuard);
    return saved ? { status: "skipped", reason: "没有内部依赖" } : superseded;
  }
  const stopped = async () => Boolean(await deps.shouldStop?.());
  const scanDir = path.join(deps.workRoot, `symbols-${consumer.id}-${randomUUID().slice(0, 8)}`);
  const failures: string[] = [];
  let index: CodeIndex | undefined;
  let goFiles: GoRefs | undefined;
  let reused = false;
  let headSha = "";
  try {
    const remote = native ?? scoped;
    const checkout = remote
      ? undefined
      : await deps.prepareCheckout(consumer, path.join(scanDir, "repo"));
    headSha = checkout ? checkout.headSha : await remote!.resolveHead();
    if (npm.length > 0) {
      if (deps.sharedIndex && (await deps.sharedIndex.has(consumer.id, headSha))) index = await deps.sharedIndex.load(consumer.id, headSha);
      if (!index && (await deps.codeIndex.has(consumer.id, headSha))) index = await deps.codeIndex.load(consumer.id, headSha);
      reused = Boolean(index);
    }
    const needsIndex = npm.length > 0 && !index;
    if (checkout && (needsIndex || wantsGo) && !(await stopped())) {
      const workDir = path.join(scanDir, "work");
      const headDir = path.join(workDir, "head");
      await mkdir(headDir, { recursive: true });
      await deps.exportTree(checkout.workspacePath, headSha, headDir);
      if (needsIndex) {
        const failure = await deps.buildIndex({ projectId: consumer.id, headSha, headDir, workDir });
        if (failure) failures.push(failure);
        else index = await deps.codeIndex.load(consumer.id, headSha);
        if (!failure && !index) failures.push("代码索引不可读");
      }
      if (wantsGo && !(await stopped())) {
        const refs = await deps.goRefs!({ headDir, workDir, modules: goModules });
        if ("error" in refs) failures.push(`Go 引用：${refs.error}`);
        else goFiles = refs.files;
      }
    }
    if (nativeGo && !(await stopped())) {
      const refs = await nativeGo.goRefs(headSha, goModules);
      if ("error" in refs) failures.push(`Go 引用：${refs.error}`);
      else goFiles = refs.files;
    }
    if (nativeIndex && (needsIndex || wantsGo) && !(await stopped())) {
      const analysis = wantsGo ? "mixed" : "typescript";
      const received = await nativeIndex.scan(headSha, goModules, analysis);
      goFiles = received.files;
      if (wantsGo && !goFiles) failures.push("Go 引用：未收到完整的扫描结果");
      if (needsIndex) {
        const indexPath = path.join(scanDir, "index.json.gz");
        if (received.index && !(await stopped())) {
          await mkdir(scanDir, { recursive: true });
          await writeFile(indexPath, received.index, { flag: "wx" });
          if (await deps.codeIndex.saveTransferred(consumer.id, headSha, indexPath, SYMBOL_SCAN_INDEX_MAX_CLEAR_BYTES)) {
            index = await deps.codeIndex.load(consumer.id, headSha);
          }
        }
        if (!index) failures.push("TypeScript 索引构建或传输失败");
      }
    }
    if (scoped && (needsIndex || wantsGo) && !(await stopped())) {
      // Both languages need the same scoped invocation: the first exit retires the Actor.
      const mixed = needsIndex && wantsGo ? await scoped.mixed(headSha, scanDir, goModules) : undefined;
      if (needsIndex) {
        const failure = mixed ? mixed.indexFailure : await scoped.buildIndex(headSha, scanDir);
        if (failure) failures.push(failure);
        else index = await deps.codeIndex.load(consumer.id, headSha);
        if (!failure && !index) failures.push("代码索引不可读");
      }
      if (wantsGo) {
        const refs = mixed?.go ?? await scoped.goRefs(headSha, goModules).catch(() => ({ error: "AX 项目符号扫描失败" }));
        if ("error" in refs) failures.push(`Go 引用：${refs.error}`);
        else goFiles = refs.files;
      }
    }
  } catch (error) {
    // A failed fetch or archive is a failed scan too: recorded below, so the candidate order sees it.
    failures.push(`默认分支拉取失败：${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await rm(scanDir, { recursive: true, force: true }).catch(() => undefined);
  }
  if (await stopped()) return { status: "skipped", reason: "任务已取消，未写入统计" };
  if (!index && !goFiles) {
    const reason = failures.join("；") || "代码索引不可读";
    const updated = await deps.store.updateDependencyScanProject(consumer.id, { symbolStatus: "failed", lastError: reason.slice(0, 500) }, statusGuard);
    return statusGuard && !updated ? superseded : { status: "failed", reason };
  }
  const rows = [
    ...(index ? symbolUsageFromIndex(index, { consumerProjectId: consumer.id, dependencies: npm, sha: headSha, scannedAt: readAt }) : []),
    ...(goFiles ? goUsageFromRefs(goFiles, { consumerProjectId: consumer.id, modules: goModules, sha: headSha, scannedAt: readAt }) : []),
  ];
  // One language failed: its earlier rows stay, and the scan is retried (no sha, so the branch reads
  // as moved once a day has passed) rather than recorded as complete.
  const failedTs = npm.length > 0 && !index;
  const failedGo = wantsGo && !goFiles;
  if (failedTs || failedGo) {
    const previous = await deps.store.listDependencySymbolUsage({ consumerProjectId: consumer.id });
    rows.push(...previous.filter((row) => (failedTs && row.language === "ts") || (failedGo && row.language === "go")));
  }
  const saved = await deps.store.replaceDependencySymbolUsage(consumer.id, rows,
    { symbolStatus: "ok", symbolSha: failedTs || failedGo ? "" : headSha, symbolScannedAt: readAt }, usageGuard);
  if (!saved) return await stopped() ? { status: "skipped", reason: "任务已取消，未写入统计" } : superseded;
  if (failures.length > 0) await deps.store.updateDependencyScanProject(consumer.id, { lastError: failures.join("；").slice(0, 500) }, statusGuard);
  return { status: "ok", usages: rows.length, reused };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Consumers due for a symbol scan after a sweep (§2.5.3 cost gate): an
 * internal npm dependency, and either a dependency set that changed this
 * sweep, or a default branch that moved with the last symbol scan ≥ 24 h ago.
 * Most-changed first; at most `limit`.
 */
export async function dueSymbolScans(
  store: DependencyStore,
  input: { dependencyChanged: readonly number[]; now: Date; limit: number; scope?: readonly number[] },
): Promise<number[]> {
  if (input.limit <= 0) return [];
  const changed = new Set(input.dependencyChanged);
  // A manual scan only refreshes its own project and consumers; the rest wait for the sweep.
  const scope = input.scope ? new Set(input.scope) : undefined;
  const due: Array<{ projectId: number; priority: number }> = [];
  const failed = new Set<number>();
  for (const scan of await store.listDependencyScanProjects()) {
    if (scope && !scope.has(scan.projectId)) continue;
    // Failed, or one language of the last scan failed (ok with no sha while dependencies remain):
    // both go after every other candidate.
    if (scan.symbolStatus === "failed" || (scan.symbolStatus === "ok" && scan.symbolScannedAt && !scan.symbolSha)) failed.add(scan.projectId);
    // A project left with no manifest (`empty`) still gets its old counts cleared once.
    if (scan.manifestStatus === "empty" && scan.symbolSha) {
      due.push({ projectId: scan.projectId, priority: 0 });
      continue;
    }
    if (scan.manifestStatus !== "ok" || !scan.defaultBranch) continue;
    const deps = await store.listProjectDependencies({ consumerProjectId: scan.projectId });
    if (deps.length === 0) {
      // Its last internal dependency went away: one more scan clears the counts it left.
      // Whatever the last status (a failed fetch keeps the earlier sha and rows), counts left behind are cleared.
      // Rows left by a partly failed scan (no sha) count too.
      // Only projects that wrote a scan before are looked up.
      if (scan.symbolSha || (scan.symbolScannedAt && (await store.listDependencySymbolUsage({ consumerProjectId: scan.projectId })).length > 0)) due.push({ projectId: scan.projectId, priority: 0 });
      continue;
    }
    // Dependencies written after the last symbol scan (a manifest change, a re-resolution): due now,
    // and still due next round when this one's limit left it out.
    const depsChangedSince = !scan.symbolScannedAt || deps.some((dep) => dep.scannedAt > scan.symbolScannedAt!);
    if (changed.has(scan.projectId) || depsChangedSince) {
      due.push({ projectId: scan.projectId, priority: 0 });
      continue;
    }
    const moved = scan.manifestSha !== null && scan.symbolSha !== scan.manifestSha;
    const old = !scan.symbolScannedAt || input.now.getTime() - new Date(scan.symbolScannedAt).getTime() >= DAY_MS;
    if (moved && old) due.push({ projectId: scan.projectId, priority: 1 });
  }
  // A consumer whose last scan failed goes after every other candidate: a project that keeps
  // failing (an index that always times out) cannot hold the daily budget.
  for (const entry of due) if (failed.has(entry.projectId)) entry.priority += 10;
  return due.sort((a, b) => a.priority - b.priority || a.projectId - b.projectId).slice(0, input.limit).map((entry) => entry.projectId);
}
