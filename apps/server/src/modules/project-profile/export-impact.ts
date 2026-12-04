/**
 * Project profile phase 3 (design §2.5.4, §2.6): an MR's API changes and
 * their downstream impact, computed when the MR touches `.proto` files of one
 * of the project's API roots. Server-side and token-free: the proto files are
 * read at base and head through the Repository Files API, diffed
 * (`modules/project-profile/proto-surface.ts`), and every change is joined with the
 * consumers' recorded uses of its generated names (`DependencySymbolUsage`).
 * One result per (project, base, head), cached in `ExportChangeSet`.
 */
import type { ApiSchemaRootRecord, DependencySymbolUsageRecord, ProjectDependencyRecord, ExportChangeImpact, ExportChangeItem, ExportChangeSetRecord } from "@ci-agent/shared";
import type { GitLabTreeEntry } from "@ci-agent/gitlab";

import { diffProtoSurface, emptyProtoSurface, generatedNames, parseProtoFile, type ProtoChange } from "./proto-surface.ts";
import type { DependencyStore } from "../../store-dependency-tables.ts";
import type { InterfaceChangeImpact, InterfaceChangeImpactProvider } from "../../ports/review-context.ts";

export interface ExportImpactGitLab {
  getProjectFileRaw(projectId: number, filePath: string, ref: string): Promise<string>;
  listRepositoryDirectory(projectId: number, options: { ref: string; path: string; maxPages?: number }): Promise<{ items: GitLabTreeEntry[]; truncated: boolean }>;
}

export interface ExportImpactDeps {
  store: DependencyStore;
  gitlab: ExportImpactGitLab;
  /** Directory listings per side (§2.5.4 cost cap). */
  maxListings?: number;
  /** `.proto` files read per side. */
  maxFiles?: number;
  log?: (message: string) => void;
}

const PROTO = /\.proto$/;
const SKIP_DIRS = new Set(["third_party", "protovendor", "vendor", "node_modules", "google", "validate"]);

const isUnder = (file: string, root: string) => (root ? file === root || file.startsWith(`${root}/`) : true);

/** The API roots whose `.proto` files the MR changes. */
export function touchedApiRoots(roots: readonly ApiSchemaRootRecord[], changedPaths: readonly string[]): ApiSchemaRootRecord[] {
  return roots.filter((root) => changedPaths.some((file) => PROTO.test(file) && isUnder(file, root.rootPath)));
}

async function listProtoFiles(deps: ExportImpactDeps, projectId: number, ref: string, root: string): Promise<{ files: string[]; complete: boolean }> {
  let listings = deps.maxListings ?? 80;
  const files: string[] = [];
  let complete = true;
  let frontier = [root];
  for (let depth = 0; depth < 6 && frontier.length > 0; depth += 1) {
    const next: string[] = [];
    for (const dir of frontier) {
      if (listings <= 0) {
        complete = false;
        break;
      }
      listings -= 1;
      let entries: GitLabTreeEntry[] = [];
      try {
        const listed = await deps.gitlab.listRepositoryDirectory(projectId, { ref, path: dir, maxPages: 3 });
        entries = listed.items;
        complete &&= !listed.truncated;
      } catch {
        complete = false;
        continue;
      }
      for (const entry of entries) {
        const name = entry.name ?? entry.path.split("/").pop() ?? "";
        if (entry.type === "tree") {
          if (!SKIP_DIRS.has(name) && !name.startsWith(".")) next.push(entry.path);
        } else if (PROTO.test(name)) files.push(entry.path);
      }
    }
    frontier = next;
  }
  return { files: files.slice(0, deps.maxFiles ?? 400), complete: complete && files.length <= (deps.maxFiles ?? 400) };
}

const VERSION_SEGMENT = /^v\d+(?:(?:alpha|beta)\d*)?$/;
const versionSegments = (path: string) => path.split(/[/.]/).filter((part) => VERSION_SEGMENT.test(part));

/**
 * Whether a usage row can be of the changed file's API version: a `v1` call
 * is not a use of the same-named `v2` element. Rows or files
 * without a version segment match.
 */
export function sameApiVersion(change: { file: string }, row: DependencySymbolUsageRecord): boolean {
  const fileVersions = versionSegments(change.file.split("/").slice(0, -1).join("/"));
  // A Go row's package path is module + entry (`account.io/api` + `./user/v1`).
  const rowVersions = versionSegments(row.language === "ts" ? row.entry : `${row.packageName}/${row.entry}`);
  if (fileVersions.length === 0 || rowVersions.length === 0) return true;
  return rowVersions.includes(fileVersions[fileVersions.length - 1]!);
}

/**
 * Which consumers depend on the root's packages through this project (or its
 * `-api` mirrors): a same-named package another provider publishes is not
 * this API. Keyed `consumer\0package`.
 */
export function providerDependents(root: ApiSchemaRootRecord, dependencies: readonly ProjectDependencyRecord[]): Set<string> {
  const providers = new Set([root.projectId, ...root.mirrorProjectIds]);
  const packages = new Set([...root.npmPackages, ...(root.goModule ? [root.goModule] : [])]);
  return new Set(dependencies.filter((dep) => providers.has(dep.providerProjectId) && packages.has(dep.packageName)).map((dep) => `${dep.consumerProjectId}\0${dep.packageName}`));
}

/** Uses of an element by name, per consumer, among the rows of the root's generated packages. */
/** Head's generated names plus base's: a removed `json_name` changes the name callers use. */
export function changeNames(change: Pick<ProtoChange, "schemaRef" | "names">): { ts: string[]; go: string[] } {
  const generated = generatedNames(change);
  return { ts: [...new Set([...generated.ts, ...(change.names?.ts ?? [])])], go: [...new Set([...generated.go, ...(change.names?.go ?? [])])] };
}

/**
 * A generated TS entry names its proto file (`./v1/accounts.pb`, `./v1/accounts_pb`): a row of
 * another file's entry is not a use of this file's element, even with the same short name
 *. Entries that name no file (`.`, `./v1`) match.
 */
export function sameGeneratedFile(change: { file: string }, row: Pick<DependencySymbolUsageRecord, "language" | "entry">): boolean {
  // A Go package path need not mirror the proto directory (`go_package`): not narrowed by it.
  if (row.language === "go") return true;
  const last = row.entry.split("/").pop() ?? "";
  const stem = /^(.+?)(?:\.pb|_pb)(?:\.[cm]?[jt]s)?$/.exec(last)?.[1];
  if (!stem) return true;
  const protoStem = (change.file.split("/").pop() ?? "").replace(/\.proto$/, "");
  return stem === protoStem;
}

/**
 * Whether a usage row is a use of the change: through this provider (or a mirror), of the root's
 * packages, the same API version and generated file, by generated name or schema ref. The summary
 * and the console's expanded detail both use it, so they count the same rows.
 */
export function usageMatchesChange(
  change: Pick<ProtoChange, "file" | "schemaRef" | "names"> & { change?: string },
  root: Pick<ApiSchemaRootRecord, "npmPackages" | "goModule">,
  dependents: ReadonlySet<string>,
  row: DependencySymbolUsageRecord,
): boolean {
  // A route change does not touch Go callers of the gRPC method (`NewUsersClient(conn)`): only
  // HTTP clients are.
  if (change.change === "endpoint" && row.language === "go") return false;
  const dependencyPackage = row.language === "go" ? root.goModule : row.packageName;
  if (!dependencyPackage || !dependents.has(`${row.consumerProjectId}\0${dependencyPackage}`)) return false;
  if (!sameApiVersion(change, row) || !sameGeneratedFile(change, row)) return false;
  const names = changeNames(change);
  if (row.language === "ts" && root.npmPackages.includes(row.packageName) && names.ts.includes(row.exportName)) return true;
  if (row.language === "go" && root.goModule && (row.packageName === root.goModule || row.packageName.startsWith(`${root.goModule}/`)) && names.go.includes(row.exportName)) return true;
  return Boolean(row.schemaRef && row.schemaRef === change.schemaRef);
}

/** One usage row's identity: a call matched by two changes of one RPC (signature and address) is one reference. */
export const usageRowKey = (row: DependencySymbolUsageRecord) => `${row.consumerProjectId}\t${row.language}\t${row.packageName}\t${row.entry}\t${row.exportName}`;

function impactOf(change: ProtoChange, root: ApiSchemaRootRecord, usage: readonly DependencySymbolUsageRecord[], dependents: ReadonlySet<string>): ExportChangeImpact & { rowKeys: string[] } {
  const ts = new Map<number, number>();
  const go = new Map<number, number>();
  const rowKeys: string[] = [];
  for (const row of usage) {
    if (!usageMatchesChange(change, root, dependents, row)) continue;
    const target = row.language === "go" ? go : ts;
    target.set(row.consumerProjectId, (target.get(row.consumerProjectId) ?? 0) + row.count);
    rowKeys.push(`${usageRowKey(row)}\t${row.count}`);
  }
  const sum = (map: Map<number, number>) => [...map.values()].reduce((a, b) => a + b, 0);
  const consumers = [...new Set([...ts.keys(), ...go.keys()])].sort((a, b) => a - b);
  return {
    projects: consumers.length,
    references: sum(ts) + sum(go),
    byLanguage: { ts: { projects: ts.size, references: sum(ts) }, go: { projects: go.size, references: sum(go) } },
    consumers,
    goConsumers: [...go.keys()].sort((a, b) => a - b),
    rowKeys,
  };
}

/**
 * The MR's change set, from the cache or computed now; undefined when it
 * touches no API root. Never throws: a failure is logged and stored as
 * `failed` so the review goes on without the block (§2.5.4).
 */
export async function exportChangeSetForMergeRequest(
  deps: ExportImpactDeps,
  input: {
    projectId: number;
    mergeRequestIid: number;
    baseSha: string;
    headSha: string;
    changedPaths: readonly string[];
    /** The changed-path list may miss files (truncated, or read from another diff version): the result is never cached as ready. */
    pathsIncomplete?: boolean;
  },
): Promise<ExportChangeSetRecord | undefined> {
  const roots = touchedApiRoots(await deps.store.listApiSchemaRoots({ projectId: input.projectId }), input.changedPaths);
  if (roots.length === 0) return undefined;
  const cached = await deps.store.getExportChangeSet({ projectId: input.projectId, baseSha: input.baseSha, headSha: input.headSha });
  // A partial or failed result is computed again on the next review.
  if (cached?.status === "ready") return cached;
  const items: ExportChangeItem[] = [];
  const impact: Record<string, ExportChangeImpact> = {};
  let partial = Boolean(input.pathsIncomplete);
  try {
    for (const root of roots) {
      const headList = await listProtoFiles(deps, input.projectId, input.headSha, root.rootPath);
      partial ||= !headList.complete;
      const changed = new Set(input.changedPaths.filter((file) => PROTO.test(file) && isUnder(file, root.rootPath)));
      const headText = new Map<string, string>();
      // A file that could not be read at head is left out on both sides, so a
      // transient failure never reads as "everything in it was removed".
      const unreadable = new Set<string>();
      for (const file of new Set([...headList.files, ...changed])) {
        try {
          headText.set(file, await deps.gitlab.getProjectFileRaw(input.projectId, file, input.headSha));
        } catch (error) {
          // 404 at head: deleted (a changed path) or gone since the listing.
          if ((error as { statusCode?: number })?.statusCode === 404) continue;
          unreadable.add(file);
          partial = true;
        }
      }
      const head = emptyProtoSurface();
      const base = emptyProtoSurface();
      for (const [file, text] of headText) parseProtoFile(text, file, head);
      // Base: unchanged files are the same text; changed or deleted ones are read at base.
      const baseFiles = new Set([...headList.files.filter((file) => !changed.has(file)), ...changed]);
      for (const file of baseFiles) {
        if (unreadable.has(file)) continue;
        let text = changed.has(file) ? undefined : headText.get(file);
        if (text === undefined) {
          try {
            text = await deps.gitlab.getProjectFileRaw(input.projectId, file, input.baseSha);
          } catch (error) {
            if ((error as { statusCode?: number })?.statusCode !== 404) partial = true;
            continue;
          }
        }
        parseProtoFile(text, file, base);
      }
      const providerDependencies = (await Promise.all([root.projectId, ...root.mirrorProjectIds].map((providerProjectId) => deps.store.listProjectDependencies({ providerProjectId })))).flat();
      const dependents = providerDependents(root, providerDependencies);
      // A consumer of these npm packages whose symbol scan does not cover its dependencies yet (never
      // scanned, or a dependency added since) has no rows for them: not "no references". The result
      // is partial until that scan, so it is computed again then.
      // Go consumers too: their references come from the same symbol scan (goindex refs).
      const npmDependencies = providerDependencies.filter((dep) =>
        (dep.ecosystem === "npm" && root.npmPackages.includes(dep.packageName)) || (dep.ecosystem === "go" && dep.packageName === root.goModule));
      if (npmDependencies.length > 0) {
        const scans = new Map((await deps.store.listDependencyScanProjects({ projectIds: [...new Set(npmDependencies.map((dep) => dep.consumerProjectId))] })).map((scan) => [scan.projectId, scan]));
        partial ||= npmDependencies.some((dep) => {
          const scan = scans.get(dep.consumerProjectId);
          // Whatever the manifest status (a failed rescan keeps the dependency rows), the rows held must be covered.
          // No sha: one language of its last scan failed, so it is not covered either.
          return Boolean(scan) && (!scan!.symbolScannedAt || !scan!.symbolSha || dep.scannedAt > scan!.symbolScannedAt);
        });
      }
      const usage = (
        // Each name once: an npm package and a Go module of the same name are one read.
        await Promise.all([...new Set([...root.npmPackages, ...(root.goModule ? [root.goModule] : [])])].map((packageName) => deps.store.listDependencySymbolUsage({ packageName })))
      ).flat();
      for (const change of diffProtoSurface(base, head)) {
        const changeId = `${root.rootPath || "."}:${change.changeId}`;
        items.push({
          changeId,
          surface: "proto",
          packageName: root.npmPackages[0] ?? root.goModule ?? root.rootPath,
          exportName: change.name,
          schemaRef: change.schemaRef,
          change: change.change,
          effect: change.effect,
          ...(change.before !== undefined ? { before: change.before } : {}),
          ...(change.after !== undefined ? { after: change.after } : {}),
          declPath: change.file,
          declLine: change.line,
          generatedNames: changeNames(change),
        });
        impact[changeId] = impactOf(change, root, usage, dependents);
      }
    }
    return await deps.store.saveExportChangeSet({
      projectId: input.projectId,
      mergeRequestIid: input.mergeRequestIid,
      baseSha: input.baseSha,
      headSha: input.headSha,
      status: partial ? "partial" : "ready",
      items,
      impact,
    });
  } catch (error) {
    deps.log?.(`Export change detection failed: ${error instanceof Error ? error.message : String(error)}`);
    return deps.store
      .saveExportChangeSet({ projectId: input.projectId, mergeRequestIid: input.mergeRequestIid, baseSha: input.baseSha, headSha: input.headSha, status: "failed", items: [], impact: {} })
      .catch(() => undefined);
  }
}

/** Items with downstream impact, `deploy` first, then by references (§2.5.5 ordering). */
export function impactedItems(set: Pick<ExportChangeSetRecord, "items" | "impact">): Array<ExportChangeItem & { impact: ExportChangeImpact }> {
  return set.items
    .map((item) => ({ ...item, impact: set.impact[item.changeId] ?? { projects: 0, references: 0, byLanguage: { ts: { projects: 0, references: 0 }, go: { projects: 0, references: 0 } }, consumers: [], goConsumers: [] } }))
    .filter((item) => item.impact.projects > 0)
    .sort((a, b) => Number(a.effect !== "deploy") - Number(b.effect !== "deploy") || b.impact.references - a.impact.references || a.changeId.localeCompare(b.changeId));
}

/** Distinct downstream projects / references over several items (a project counted once; Go when only Go code uses it). */
export function impactTotals(items: ReadonlyArray<{ impact: ExportChangeImpact }>): { projects: number; references: number; ts: number; go: number } {
  const all = new Set<number>();
  const viaTs = new Set<number>();
  let references = 0;
  // A row matched by several changes (an RPC's signature and address) counts once;
  // results stored before rows were recorded add their own totals.
  const counted = new Set<string>();
  for (const { impact } of items) {
    if (impact.rowKeys) {
      for (const key of impact.rowKeys) {
        if (counted.has(key)) continue;
        counted.add(key);
        references += Number(key.slice(key.lastIndexOf("\t") + 1)) || 0;
      }
    } else references += impact.references;
    const go = new Set(impact.goConsumers);
    for (const id of impact.consumers) {
      all.add(id);
      if (!go.has(id)) viaTs.add(id);
    }
  }
  return { projects: all.size, references, ts: viaTs.size, go: all.size - viaTs.size };
}

/**
 * 评审上下文端口 InterfaceChangeImpactProvider 的画像侧实现（consolidation-plan-2026-11 §2.3，1.2 M5b）。
 * 变更集 → 中性的影响条目：只留有下游使用的变化，顺序与 impactedItems 相同（部署即生效的在前、引用多的在前）；
 * totals 对给定变化合计下游（项目去重、同一引用行只算一次），与原来对单元内条目直接调 impactTotals 相同。
 */
export function interfaceChangeImpactOf(set: ExportChangeSetRecord | undefined): InterfaceChangeImpact | undefined {
  if (!set) return undefined;
  const items = impactedItems(set);
  const byId = new Map(items.map((item) => [item.changeId, item]));
  return {
    changeSetId: set.id,
    items: items.map(({ changeId, declPath, declLine, exportName, change, effect }) => ({ changeId, declPath, declLine, exportName, change, effect })),
    totals: (changeIds) => impactTotals(changeIds.flatMap((changeId) => byId.get(changeId) ?? [])),
  };
}

/** 按 MR 的 base / head 读接口变更集；读不到或出错按没有处理（与原来 `.catch(() => undefined)` 相同）。 */
export function interfaceChangeImpactProvider(store: Pick<DependencyStore, "getExportChangeSet">): InterfaceChangeImpactProvider {
  return {
    async impactFor(projectId, baseSha, headSha) {
      return interfaceChangeImpactOf(await store.getExportChangeSet({ projectId, baseSha, headSha }).catch(() => undefined));
    },
  };
}

/** §2.5.5 budget: at most this many changes, about 600 tokens. */
export const UPSTREAM_IMPACT_MAX_ITEMS = 15;
const UPSTREAM_IMPACT_MAX_CHARS = 2400;

/**
 * The `upstream-impact` block (§2.5.5). Numbers only — the prompt's output
 * lands in this project's GitLab comments, so no downstream project is named.
 */
export function renderUpstreamImpactBlock(set: Pick<ExportChangeSetRecord, "items" | "impact">): string | undefined {
  const items = impactedItems(set);
  if (items.length === 0) return undefined;
  const lines = [
    "API changes in this merge request that other projects use (from comparing the base and head API definitions; \"live\" means deployed callers are affected as soon as this change is deployed, whatever client version they pin):",
  ];
  let shown = 0;
  let size = lines[0]!.length;
  for (const item of items.slice(0, UPSTREAM_IMPACT_MAX_ITEMS)) {
    const change = [item.before, item.after].filter((part) => part !== undefined).join(" → ");
    const line = `- ${item.exportName} · ${item.change}${item.effect === "deploy" ? " · live" : ""}${change ? `: ${change}` : ""} — ${item.impact.byLanguage.ts.projects} frontend/TS + ${item.impact.byLanguage.go.projects} Go projects, ${item.impact.references} references`;
    if (size + line.length > UPSTREAM_IMPACT_MAX_CHARS) break;
    lines.push(line);
    size += line.length;
    shown += 1;
  }
  if (shown < items.length) lines.push(`(${items.length - shown} more changed API elements are used downstream but omitted by the size budget.)`);
  lines.push(
    "When one of these changes breaks callers, raise it as a compatibility finding: say what callers must change and whether the old behaviour should be kept for a transition period. Report impact only with the numbers given here; do not name downstream projects.",
  );
  return lines.join("\n");
}

export interface MergeRequestImpactGitLab extends ExportImpactGitLab {
  getMergeRequest(projectId: number, mergeRequestIid: number): Promise<{ diff_refs?: { base_sha?: string; head_sha?: string } | null }>;
  listMergeRequestDiffs(projectId: number, mergeRequestIid: number, options?: { maxPages?: number }): Promise<{ items: Array<{ old_path: string; new_path: string }>; truncated: boolean }>;
}

/** The change set of a review task's MR at its current diff refs; undefined when nothing applies (§2.5.4 "when"). */
export async function exportChangeSetForTask(
  deps: Omit<ExportImpactDeps, "gitlab"> & { gitlab: MergeRequestImpactGitLab },
  task: { project: { id: number }; mergeRequest?: { iid: number } },
): Promise<ExportChangeSetRecord | undefined> {
  if (!task.mergeRequest) return undefined;
  if ((await deps.store.listApiSchemaRoots({ projectId: task.project.id })).length === 0) return undefined;
  const mr = await deps.gitlab.getMergeRequest(task.project.id, task.mergeRequest.iid);
  const baseSha = mr.diff_refs?.base_sha;
  const headSha = mr.diff_refs?.head_sha;
  if (!baseSha || !headSha) return undefined;
  const diffs = await deps.gitlab.listMergeRequestDiffs(task.project.id, task.mergeRequest.iid, { maxPages: 10 });
  const changedPaths = [...new Set(diffs.items.flatMap((diff) => [diff.old_path, diff.new_path]))];
  // A push between the two reads lists another commit pair's paths; a truncated list misses some.
  // Either way the result is partial, computed again next review instead of cached.
  const after = await deps.gitlab.getMergeRequest(task.project.id, task.mergeRequest.iid).catch(() => undefined);
  const moved = after?.diff_refs?.base_sha !== baseSha || after?.diff_refs?.head_sha !== headSha;
  return exportChangeSetForMergeRequest(deps, {
    projectId: task.project.id,
    mergeRequestIid: task.mergeRequest.iid,
    baseSha,
    headSha,
    changedPaths,
    ...(diffs.truncated || moved ? { pathsIncomplete: true } : {}),
  });
}
