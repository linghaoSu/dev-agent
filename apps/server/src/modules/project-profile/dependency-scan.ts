/**
 * Project profile phase 3 (design §2.5.1, §2.5.2, §2.6.2): the manifest scan.
 * Server-side and token-free: it reads manifests through the GitLab
 * Repository Files / Tree APIs (no clone), resolves internal dependencies
 * against the catalog of packages scanned projects publish, and stores the
 * result. A project the bot cannot read is recorded as `no_access` and
 * counted, never reported as an error.
 */
import type { GitLabCommitSummary, GitLabScanProject, GitLabTreeEntry } from "@ci-agent/gitlab";
import type { ApiSchemaRootRecord, DependencyScanProjectRecord, ProjectVisibility, PublishedPackage, RawManifestDependency } from "@ci-agent/shared";

import {
  catalogVersion,
  choosePrimaryPublishers,
  looksLikeMirrorHistory,
  parseGoMod,
  parseGoWork,
  parsePackageJson,
  parsePnpmWorkspace,
  resolveDependencies,
  matchesWorkspaceGlob,
  walkableDir,
  workspaceGlobPrefix,
  type CatalogEntry,
} from "./dependency-manifest.ts";
import type { DependencyStore, ProjectPackageFlags, ProjectPackageInput } from "../../store-dependency-tables.ts";

export interface DependencyScanGitLab {
  getBranchHeadSha(projectId: number, branch: string): Promise<string>;
  getProjectFileRaw(projectId: number, filePath: string, ref: string): Promise<string>;
  listRepositoryDirectory(projectId: number, options: { ref: string; path: string; maxPages?: number }): Promise<{ items: GitLabTreeEntry[]; truncated: boolean }>;
  listRecentCommits(projectId: number, options: { ref: string; perPage?: number }): Promise<GitLabCommitSummary[]>;
  /** The project as GitLab has it now: a rewrite over a concurrent scan checks the default branch is still the one read. */
  getProject?(projectId: number): Promise<GitLabScanProject>;
}

export interface DependencyScanLimits {
  /** `PROFILE_SCAN_MAX_PROJECTS`: projects one sweep handles (integrated first, §2.7.1). */
  maxProjects: number;
  /** `PROFILE_SCAN_MAX_MANIFESTS`: manifests read per project. */
  maxManifests: number;
  /** Directory listings per project when walking workspaces and nested API modules. */
  maxDirectoryListings: number;
}

export const DEFAULT_DEPENDENCY_SCAN_LIMITS: Readonly<DependencyScanLimits> = {
  maxProjects: 2000,
  maxManifests: 100,
  maxDirectoryListings: 60,
};

export type DependencyScanDeps = {
  gitlab: DependencyScanGitLab;
  store: DependencyStore;
  limits?: Partial<DependencyScanLimits>;
  /** True once the task was cancelled: stop before the next project or write. */
  shouldStop?: () => Promise<boolean>;
  /** The GitLab host: `replace` targets on it resolve by project path (§2.6.2). */
  gitlabHost?: string;
  now?: () => Date;
  log?: (message: string) => void;
};

/** The task was cancelled mid-scan. */
export class DependencyScanCancelled extends Error {
  constructor() {
    super("任务已取消，扫描中止");
  }
}

export async function stopIfCancelled(deps: Pick<DependencyScanDeps, "shouldStop">): Promise<void> {
  if (await deps.shouldStop?.()) throw new DependencyScanCancelled();
}


/** Thrown inside a project scan when GitLab refuses access (401 / 403, or 404 on the branch). */
class NoAccess extends Error {}

export function statusOf(error: unknown): number | undefined {
  const code = (error as { statusCode?: unknown })?.statusCode;
  return typeof code === "number" ? code : undefined;
}

export function limitsOf(deps: DependencyScanDeps): DependencyScanLimits {
  return { ...DEFAULT_DEPENDENCY_SCAN_LIMITS, ...deps.limits };
}

/** A file's text, or undefined when it does not exist; access refusals become `NoAccess`. */
async function readOptional(gitlab: DependencyScanGitLab, projectId: number, filePath: string, ref: string): Promise<string | undefined> {
  try {
    return await gitlab.getProjectFileRaw(projectId, filePath, ref);
  } catch (error) {
    const status = statusOf(error);
    if (status === 404) return undefined;
    if (status === 401 || status === 403) throw new NoAccess(filePath);
    throw error;
  }
}

interface ScanBudget {
  manifests: number;
  listings: number;
}

async function listDir(
  gitlab: DependencyScanGitLab,
  projectId: number,
  ref: string,
  dir: string,
  budget: ScanBudget,
): Promise<GitLabTreeEntry[]> {
  if (budget.listings <= 0) return [];
  budget.listings -= 1;
  try {
    return (await gitlab.listRepositoryDirectory(projectId, { ref, path: dir, maxPages: 3 })).items;
  } catch (error) {
    const status = statusOf(error);
    if (status === 404) return [];
    if (status === 401 || status === 403) throw new NoAccess(dir);
    throw error;
  }
}

/** Directories matching a workspace glob (prefix + up to `depth` levels below it). */
async function expandWorkspaceGlob(
  gitlab: DependencyScanGitLab,
  projectId: number,
  ref: string,
  pattern: string,
  budget: ScanBudget,
): Promise<string[]> {
  const glob = workspaceGlobPrefix(pattern);
  if (!glob) return [];
  if (glob.depth === 0) return [glob.prefix];
  const out: string[] = [];
  let frontier = [glob.prefix];
  for (let level = 0; level < glob.depth && frontier.length > 0; level += 1) {
    const next: string[] = [];
    for (const dir of frontier) {
      for (const entry of await listDir(gitlab, projectId, ref, dir, budget)) {
        if (entry.type !== "tree" || !walkableDir(entry.name ?? entry.path.split("/").pop() ?? "")) continue;
        // Walked level by level, kept only where the whole pattern matches.
        if (matchesWorkspaceGlob(pattern, entry.path)) out.push(entry.path);
        next.push(entry.path);
      }
    }
    frontier = next;
  }
  return out;
}

const joinPath = (dir: string, file: string) => (dir ? `${dir}/${file}` : file);

/** Levels below the root an upstream candidate is walked for package.json files (§2.7.2). */
const ROOT_WALK_DEPTH = 3;

export interface ScannedManifests {
  published: Array<PublishedPackage & { apiRootPath?: string }>;
  rawDeps: RawManifestDependency[];
  apiRoots: Array<Pick<ApiSchemaRootRecord, "rootPath" | "goModule" | "npmPackages">>;
  /** The root go.mod's module, for mirror detection. */
  rootGoModule?: string;
  /** Nested Go modules this project replaces locally: candidates other projects may mirror. */
  nestedGoModules: Array<{ dir: string; module: string }>;
}

/** Reads one project's manifests at `ref` (§2.5.2 steps 2–3, §2.6.2). */
export async function readProjectManifests(
  deps: Pick<DependencyScanDeps, "gitlab" | "limits">,
  projectId: number,
  ref: string,
  options: { walkRoot?: boolean } = {},
): Promise<ScannedManifests> {
  const limits = limitsOf(deps as DependencyScanDeps);
  const budget: ScanBudget = { manifests: limits.maxManifests, listings: limits.maxDirectoryListings };
  const { gitlab } = deps;
  const published: ScannedManifests["published"] = [];
  const rawDeps: RawManifestDependency[] = [];
  const seenManifests = new Set<string>();

  const readPackageJson = async (manifestPath: string, apiRootPath?: string): Promise<void> => {
    if (seenManifests.has(manifestPath)) {
      // Already read through a workspace glob: only tie it to the API root.
      if (apiRootPath !== undefined) for (const pkg of published) if (pkg.manifestPath === manifestPath && pkg.ecosystem === "npm") pkg.apiRootPath = apiRootPath;
      return;
    }
    if (budget.manifests <= 0) return;
    seenManifests.add(manifestPath);
    budget.manifests -= 1;
    const text = await readOptional(gitlab, projectId, manifestPath, ref);
    if (text === undefined) return;
    const parsed = parsePackageJson(text, manifestPath);
    if (!parsed) return;
    if (parsed.name) {
      published.push({
        ecosystem: "npm",
        packageName: parsed.name,
        manifestPath,
        private: parsed.private,
        ...(parsed.version ? { version: parsed.version } : {}),
        ...(apiRootPath !== undefined ? { apiRootPath } : {}),
      });
    }
    rawDeps.push(...parsed.dependencies);
    return;
  };

  // Root manifests.
  const [rootPackage, pnpmWorkspace, rootGoMod, goWork] = await Promise.all([
    readOptional(gitlab, projectId, "package.json", ref),
    readOptional(gitlab, projectId, "pnpm-workspace.yaml", ref),
    readOptional(gitlab, projectId, "go.mod", ref),
    readOptional(gitlab, projectId, "go.work", ref),
  ]);
  const workspaceGlobs: string[] = [];
  if (rootPackage !== undefined) {
    seenManifests.add("package.json");
    budget.manifests -= 1;
    const parsed = parsePackageJson(rootPackage, "package.json");
    if (parsed) {
      if (parsed.name) {
        published.push({ ecosystem: "npm", packageName: parsed.name, manifestPath: "package.json", private: parsed.private, ...(parsed.version ? { version: parsed.version } : {}) });
      }
      rawDeps.push(...parsed.dependencies);
      workspaceGlobs.push(...parsed.workspaces);
    }
  }
  if (pnpmWorkspace !== undefined) workspaceGlobs.push(...parsePnpmWorkspace(pnpmWorkspace));
  for (const pattern of workspaceGlobs) {
    for (const dir of await expandWorkspaceGlob(gitlab, projectId, ref, pattern, budget)) {
      await readPackageJson(joinPath(dir, "package.json"));
    }
  }

  // Go: the root module, then nested modules reached by a local replace or go.work.
  let rootGoModule: string | undefined;
  const nestedDirs = new Map<string, string | undefined>();
  if (rootGoMod !== undefined) {
    const parsed = parseGoMod(rootGoMod, "go.mod");
    if (parsed.module) {
      rootGoModule = parsed.module;
      published.push({ ecosystem: "go", packageName: parsed.module, manifestPath: "go.mod", private: false });
    }
    rawDeps.push(...parsed.dependencies);
    for (const local of parsed.localReplaces) if (local.dir) nestedDirs.set(local.dir, local.module);
  }
  if (goWork !== undefined) for (const dir of parseGoWork(goWork, "go.work")) if (dir) nestedDirs.set(dir, nestedDirs.get(dir));

  const nestedGoModules: ScannedManifests["nestedGoModules"] = [];
  const apiRoots: ScannedManifests["apiRoots"] = [];
  for (const dir of nestedDirs.keys()) {
    if (budget.manifests <= 0) break;
    budget.manifests -= 1;
    const text = await readOptional(gitlab, projectId, joinPath(dir, "go.mod"), ref);
    if (text === undefined) continue;
    const parsed = parseGoMod(text, joinPath(dir, "go.mod"));
    if (!parsed.module) continue;
    nestedGoModules.push({ dir, module: parsed.module });
    rawDeps.push(...parsed.dependencies);
    // Walk the module for generated npm clients and .proto files (§2.6.2), up to 4 levels.
    let hasProto = false;
    const npmPackages: string[] = [];
    let frontier = [dir];
    for (let level = 0; level < 4 && frontier.length > 0; level += 1) {
      const next: string[] = [];
      for (const current of frontier) {
        for (const entry of await listDir(gitlab, projectId, ref, current, budget)) {
          const name = entry.name ?? entry.path.split("/").pop() ?? "";
          if (entry.type === "tree") {
            if (walkableDir(name)) next.push(entry.path);
          } else if (name.endsWith(".proto")) {
            hasProto = true;
          } else if (name === "package.json") {
            await readPackageJson(entry.path, dir);
            for (const pkg of published) if (pkg.manifestPath === entry.path && pkg.ecosystem === "npm") npmPackages.push(pkg.packageName);
          }
        }
      }
      frontier = next;
    }
    published.push({ ecosystem: "go", packageName: parsed.module, manifestPath: joinPath(dir, "go.mod"), private: false, ...(hasProto ? { apiRootPath: dir } : {}) });
    if (hasProto) apiRoots.push({ rootPath: dir, goModule: parsed.module, npmPackages });
    else for (const pkg of published) if (pkg.apiRootPath === dir) delete pkg.apiRootPath;
  }

  // An upstream candidate (§2.7.2): package.json files up to 3 levels below the root. A mirror
  // repository keeps the generated TS client in `ts/package.json`, which no workspace lists.
  // After the Go modules the manifests declare, with a budget of its own: a wide repository must
  // not use up the listings its API root needs.
  if (options.walkRoot) {
    const rootBudget: ScanBudget = { manifests: 0, listings: limits.maxDirectoryListings };
    let frontier = [""];
    for (let level = 0; level < ROOT_WALK_DEPTH && frontier.length > 0; level += 1) {
      const next: string[] = [];
      for (const dir of frontier) {
        for (const entry of await listDir(gitlab, projectId, ref, dir, rootBudget)) {
          const name = entry.name ?? entry.path.split("/").pop() ?? "";
          if (entry.type === "tree") {
            if (walkableDir(name)) next.push(entry.path);
          } else if (name === "package.json" && entry.path !== "package.json") {
            await readPackageJson(entry.path);
          }
        }
      }
      frontier = next;
    }
  }

  return { published, rawDeps, apiRoots, ...(rootGoModule ? { rootGoModule } : {}), nestedGoModules };
}

function visibilityOf(project: GitLabScanProject): ProjectVisibility {
  return project.visibility === "public" || project.visibility === "internal" ? project.visibility : "private";
}

function scanRowBase(project: GitLabScanProject, scopeGroup: string): Omit<DependencyScanProjectRecord, "updatedAt" | "manifestStatus" | "manifestSha" | "manifestScannedAt" | "rawDeps" | "resolvedCatalogVersion" | "lastError"> {
  return {
    projectId: project.id,
    pathWithNamespace: project.path_with_namespace,
    scopeGroup,
    visibility: visibilityOf(project),
    repositoryAccess: project.repository_access_level ?? "enabled",
    forkedFromId: project.forked_from_project?.id ?? null,
    defaultBranch: project.default_branch ?? null,
    symbolStatus: null,
    symbolSha: null,
    symbolScannedAt: null,
  };
}

export type ProjectScanOutcome = "scanned" | "unchanged" | "no_access" | "empty" | "error";

/**
 * Scans one project (§2.5.2): skipped when its default branch did not move
 * since the last successful scan (unless `force`). Dependencies are resolved
 * against `catalog`; the sweep re-resolves everyone once the catalog settles.
 */
export async function scanProjectManifests(
  deps: DependencyScanDeps,
  project: GitLabScanProject,
  scopeGroup: string,
  options: {
    catalog: readonly CatalogEntry[];
    force?: boolean;
    projectsByPath?: ReadonlyMap<string, { projectId: number; sourceProjectId?: number | null }>;
    /**
     * An upstream-only project (§2.7.1): what it publishes, read down from its root; its own
     * dependencies are stored raw but not resolved into edges.
     */
    upstreamOnly?: boolean;
  },
): Promise<{ outcome: ProjectScanOutcome; manifests?: ScannedManifests }> {
  const now = (deps.now?.() ?? new Date()).toISOString();
  const base = scanRowBase(project, scopeGroup);
  const previous = await deps.store.getDependencyScanProject(project.id);
  const keepSymbols = previous
    ? { symbolStatus: previous.symbolStatus, symbolSha: previous.symbolSha, symbolScannedAt: previous.symbolScannedAt }
    : {};
  const record = async (status: "no_access" | "empty" | "error", lastError: string | null) => {
    const row = {
      ...base,
      ...keepSymbols,
      manifestStatus: status,
      manifestSha: previous?.manifestSha ?? null,
      manifestScannedAt: now,
      rawDeps: previous?.rawDeps ?? null,
      resolvedCatalogVersion: previous?.resolvedCatalogVersion ?? null,
      lastError,
    };
    if (!previous) {
      await deps.store.upsertDependencyScanProject(row);
      return;
    }
    // Only over the row this scan read: a concurrent scan's result stays as it is.
    const { projectId: _id, ...patch } = row;
    await deps.store.updateDependencyScanProject(project.id, patch, { expectedScannedAt: previous.manifestScannedAt });
  };
  if (!project.default_branch) {
    await record("empty", null);
    return { outcome: "empty" };
  }
  try {
    let sha: string;
    try {
      sha = await deps.gitlab.getBranchHeadSha(project.id, project.default_branch);
    } catch (error) {
      const status = statusOf(error);
      if (status === 401 || status === 403 || status === 404) throw new NoAccess("branch");
      throw error;
    }
    // An upstream candidate is always read again: the root walk (§2.7.2) may find what an earlier
    // scan of the same commit could not. Upstream projects are few.
    if (!options.force && !options.upstreamOnly && previous?.manifestStatus === "ok" && previous.manifestSha === sha) {
      // Same head, but visibility / path / fork may have changed: rule A reads them.
      const { projectId: _id, symbolStatus: _s, symbolSha: _h, symbolScannedAt: _t, ...meta } = base;
      // Only over the row this scan read; a scan that wrote meanwhile has the newer visibility.
      await deps.store.updateDependencyScanProject(project.id, { ...meta, manifestScannedAt: now }, { expectedScannedAt: previous.manifestScannedAt });
      return { outcome: "unchanged" };
    }
    const manifests = await readProjectManifests(deps, project.id, sha, { walkRoot: options.upstreamOnly === true });
    const storedFlags = new Map((await deps.store.listProjectPackages({ projectId: project.id })).map((pkg) => [`${pkg.ecosystem}\t${pkg.packageName}`, pkg]));
    const flagsOf = (pkg: { ecosystem: string; packageName: string }): Pick<ProjectPackageInput, "primary" | "role" | "sourceProjectId"> => {
      const stored = storedFlags.get(`${pkg.ecosystem}\t${pkg.packageName}`);
      return stored ? { primary: stored.primary, role: stored.role, sourceProjectId: stored.sourceProjectId } : { primary: true, role: "source", sourceProjectId: null };
    };
    const resolved = options.upstreamOnly ? [] : resolveDependencies(project.id, manifests.rawDeps, options.catalog, options.projectsByPath);
    // A cancelled task writes nothing more.
    await stopIfCancelled(deps);
    const replacement = (expectedScannedAt: string | null, rowBase = base, symbols: typeof keepSymbols = keepSymbols) => deps.store.replaceProjectManifest(project.id, {
      expectedScannedAt,
      scan: {
        ...rowBase,
        ...symbols,
        manifestStatus: manifests.published.length === 0 && manifests.rawDeps.length === 0 ? "empty" : "ok",
        manifestSha: sha,
        manifestScannedAt: now,
        rawDeps: manifests.rawDeps,
        // Upstream-only: no edges were resolved, so a later integration resolves them.
        resolvedCatalogVersion: options.upstreamOnly ? null : resolutionVersion(options.catalog, options.projectsByPath),
        lastError: null,
      },
      apiRoots: manifests.apiRoots.map((root) => ({
        projectId: project.id,
        rootPath: root.rootPath,
        kind: "proto" as const,
        goModule: root.goModule,
        npmPackages: root.npmPackages,
        mirrorProjectIds: [],
        scannedSha: sha,
        scannedAt: now,
      })),
      packages: dedupePublished(manifests.published).map((pkg): ProjectPackageInput => ({
        projectId: project.id,
        ecosystem: pkg.ecosystem,
        packageName: pkg.packageName,
        manifestPath: pkg.manifestPath,
        private: pkg.private,
        // Decisions settleCatalog made before stay until it decides again: a mirror whose history
        // cannot be read this time keeps its source.
        ...flagsOf(pkg),
        version: pkg.version ?? null,
        scannedSha: sha,
        scannedAt: now,
        ...(pkg.apiRootPath ? { apiRootPath: pkg.apiRootPath } : {}),
      })),
      dependencies: resolved.map((dep) => ({ ...dep, consumerProjectId: project.id, scannedSha: sha, scannedAt: now })),
    });
    let written = await replacement(previous?.manifestScannedAt ?? null);
    if (!written) {
      // Another scan wrote the project meanwhile. Its result stands when it is of this head, or when
      // the branch moved on since this scan read it; when this scan still has the current head
      // (the other one read an older commit), this result is written over it.
      const stored = await deps.store.getDependencyScanProject(project.id);
      if ((stored?.manifestStatus !== "ok" || stored.manifestSha !== sha) && deps.gitlab.getProject) {
        // Both the default branch name and its head must still be what this scan read.
        const current = await deps.gitlab.getProject(project.id).catch(() => undefined);
        const head = current && current.default_branch === project.default_branch
          ? await deps.gitlab.getBranchHeadSha(project.id, project.default_branch).catch(() => undefined)
          : undefined;
        if (current && head === sha) {
          await stopIfCancelled(deps);
          // Written with what GitLab says now (visibility, access, path), not what the listing said.
          const storedSymbols = stored ? { symbolStatus: stored.symbolStatus, symbolSha: stored.symbolSha, symbolScannedAt: stored.symbolScannedAt } : keepSymbols;
          written = await replacement(stored?.manifestScannedAt ?? null, scanRowBase(current, scopeGroup), storedSymbols);
        }
      }
    }
    if (!written) {
      deps.log?.(`Dependency scan of project ${project.id} superseded by a newer scan; result dropped`);
      return { outcome: "unchanged" };
    }
    return { outcome: "scanned", manifests };
  } catch (error) {
    if (error instanceof DependencyScanCancelled) throw error;
    if (error instanceof NoAccess) {
      await record("no_access", null);
      return { outcome: "no_access" };
    }
    const message = error instanceof Error ? error.message : String(error);
    deps.log?.(`Dependency scan of project ${project.id} failed: ${message}`);
    await record("error", message.slice(0, 500));
    return { outcome: "error" };
  }
}

function dedupePublished<T extends { ecosystem: string; packageName: string }>(list: readonly T[]): T[] {
  const seen = new Set<string>();
  return list.filter((pkg) => {
    const key = `${pkg.ecosystem}\t${pkg.packageName}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** What a resolution depended on: the catalog and, for `replace` targets, the scanned project paths. */
export function resolutionVersion(
  catalog: readonly CatalogEntry[],
  projectsByPath?: ReadonlyMap<string, { projectId: number; sourceProjectId?: number | null }>,
): string {
  const paths = [...(projectsByPath ?? new Map())].map(([path, entry]) => ({ ecosystem: "go" as const, packageName: `path:${path}`, projectId: entry.projectId, sourceProjectId: entry.sourceProjectId ?? null }));
  return catalogVersion([...catalog, ...paths]);
}

/** Scanned projects by GitLab path, with the mirror source their packages carry (for `replace` targets). */
export async function loadProjectsByPath(
  store: Pick<DependencyStore, "listDependencyScanProjects" | "listProjectPackages">,
  /** The GitLab host (`gitlab.example.com`); without it no `replace` target is matched by path. */
  gitlabHost: string | undefined,
): Promise<Map<string, { projectId: number; sourceProjectId: number | null }>> {
  if (!gitlabHost) return new Map();
  const mirrorSource = new Map<number, number>();
  for (const pkg of await store.listProjectPackages()) if (pkg.role === "mirror" && pkg.sourceProjectId !== null) mirrorSource.set(pkg.projectId, pkg.sourceProjectId);
  return new Map((await store.listDependencyScanProjects()).map((scan) => [`${gitlabHost}/${scan.pathWithNamespace}`, { projectId: scan.projectId, sourceProjectId: mirrorSource.get(scan.projectId) ?? null }]));
}

/** The catalog every resolution runs against: published packages of all scanned projects. */
export async function loadCatalog(store: Pick<DependencyStore, "listProjectPackages">): Promise<CatalogEntry[]> {
  return (await store.listProjectPackages()).map((pkg) => ({
    ecosystem: pkg.ecosystem,
    packageName: pkg.packageName,
    projectId: pkg.projectId,
    sourceProjectId: pkg.sourceProjectId,
    primary: pkg.primary,
  }));
}


/**
 * Same-name and mirror decisions once every project is scanned (§2.5.1,
 * §2.6.2). A mirror: a project whose root Go module is another project's
 * locally-replaced nested module, and whose recent history is a bot's syncs.
 */
export async function settleCatalog(
  deps: DependencyScanDeps,
  input: {
    projects: ReadonlyMap<number, GitLabScanProject>;
    /** Root Go module and nested modules of each project scanned in this round (or before). */
    goModules: ReadonlyMap<number, { root?: string; nested: Array<{ dir: string; module: string }> }>;
  },
): Promise<{ changed: number; mirrors: Array<{ mirror: number; source: number }> }> {
  const packages = await deps.store.listProjectPackages();
  const scans = new Map((await deps.store.listDependencyScanProjects()).map((scan) => [scan.projectId, scan]));
  // Nested modules from what is stored too: a mirror rescanned alone still finds its source.
  // Several projects may declare the same nested module (a fork): candidates, decided per mirror below.
  const nestedOwners = new Map<string, Set<number>>();
  const addOwner = (module: string, projectId: number) => nestedOwners.set(module, (nestedOwners.get(module) ?? new Set()).add(projectId));
  for (const pkg of packages) {
    if (pkg.ecosystem === "go" && pkg.manifestPath !== "go.mod" && pkg.role === "source" && !input.goModules.has(pkg.projectId)) addOwner(pkg.packageName, pkg.projectId);
  }
  for (const [projectId, modules] of input.goModules) for (const nested of modules.nested) addOwner(nested.module, projectId);
  const isFork = (projectId: number) => Boolean(input.projects.get(projectId)?.forked_from_project ?? scans.get(projectId)?.forkedFromId);
  const confirmedSource = new Map(packages.filter((pkg) => pkg.role === "mirror" && pkg.sourceProjectId !== null).map((pkg) => [pkg.projectId, pkg.sourceProjectId!]));
  /** The source of a mirror: the one already confirmed if it still declares the module, else a non-fork, else the oldest. */
  const sourceFor = (module: string, mirrorId: number): number | undefined => {
    const owners = [...(nestedOwners.get(module) ?? [])].filter((id) => id !== mirrorId);
    if (owners.length === 0) return undefined;
    const confirmed = confirmedSource.get(mirrorId);
    if (confirmed !== undefined && owners.includes(confirmed)) return confirmed;
    return owners.sort((a, b) => Number(isFork(a)) - Number(isFork(b)) || a - b)[0];
  };
  // Decisions about projects not re-checked now stay as stored (a single-project scan must not undo them).
  const mirrors = new Map<number, number>();
  // Only projects with this round's data are re-judged; the rest (a capped sweep, a single-project
  // scan) keep their confirmed mirror relation even though their modules take part in matching.
  for (const pkg of packages) {
    if (pkg.role === "mirror" && pkg.sourceProjectId !== null && !input.projects.has(pkg.projectId)) mirrors.set(pkg.projectId, pkg.sourceProjectId);
  }
  for (const [projectId, modules] of input.goModules) {
    if (!input.projects.has(projectId)) continue;
    if (!modules.root) continue;
    const source = sourceFor(modules.root, projectId);
    if (source === undefined) continue;
    const project = input.projects.get(projectId);
    if (!project?.default_branch) continue;
    try {
      const commits = await deps.gitlab.listRecentCommits(projectId, { ref: project.default_branch, perPage: 20 });
      if (looksLikeMirrorHistory(commits.map((commit) => ({ authorName: commit.author_name, title: commit.title })))) mirrors.set(projectId, source);
    } catch (error) {
      deps.log?.(`Mirror check of project ${projectId} failed: ${error instanceof Error ? error.message : String(error)}`);
      // No evidence either way: a relation confirmed before and still matching the module stays.
      if (confirmedSource.get(projectId) === source) mirrors.set(projectId, source);
    }
  }
  const primaries = choosePrimaryPublishers(
    packages.map((pkg) => ({
      ecosystem: pkg.ecosystem,
      packageName: pkg.packageName,
      projectId: pkg.projectId,
      fork: isFork(pkg.projectId),
      mirror: mirrors.has(pkg.projectId),
    })),
  );
  const flags: ProjectPackageFlags[] = packages.map((pkg) => {
    const mirrorOf = mirrors.get(pkg.projectId);
    return {
      projectId: pkg.projectId,
      ecosystem: pkg.ecosystem,
      packageName: pkg.packageName,
      primary: primaries.get(`${pkg.ecosystem}\t${pkg.packageName}`) === pkg.projectId,
      role: mirrorOf !== undefined ? "mirror" : "source",
      sourceProjectId: mirrorOf ?? null,
    };
  });
  const changed = await deps.store.updateProjectPackageFlags(flags);
  return { changed, mirrors: [...mirrors].map(([mirror, source]) => ({ mirror, source })) };
}

/**
 * Re-resolves every project whose dependencies were resolved against an
 * older catalog (§2.5.2), from its stored raw dependencies; no API calls.
 * Returns the consumers whose internal dependency set changed.
 */
export async function reresolveDependencies(
  deps: Pick<DependencyScanDeps, "store" | "now" | "gitlabHost">,
  /** Only these projects have dependency edges (§2.7.1: the integrated ones); absent = every scanned project. */
  consumers?: ReadonlySet<number>,
): Promise<number[]> {
  const catalog = await loadCatalog(deps.store);
  const projectsByPath = await loadProjectsByPath(deps.store, deps.gitlabHost);
  const version = resolutionVersion(catalog, projectsByPath);
  const changed: number[] = [];
  for (const scan of await deps.store.listDependencyScanProjects()) {
    if (scan.manifestStatus !== "ok" || !scan.rawDeps || scan.resolvedCatalogVersion === version) continue;
    if (consumers && !consumers.has(scan.projectId)) continue;
    const resolved = resolveDependencies(scan.projectId, scan.rawDeps, catalog, projectsByPath);
    const before = await deps.store.listProjectDependencies({ consumerProjectId: scan.projectId });
    const key = (dep: { ecosystem: string; packageName: string; manifestPath: string; providerProjectId: number }) =>
      `${dep.ecosystem}\t${dep.packageName}\t${dep.manifestPath}\t${dep.providerProjectId}`;
    const same = before.length === resolved.length && resolved.every((dep) => before.some((old) => key(old) === key(dep)));
    const scannedAt = (deps.now?.() ?? new Date()).toISOString();
    // Written only if the manifest is still the one read here: a concurrent rescan wins.
    const written = await deps.store.replaceProjectDependencies(
      scan.projectId,
      resolved.map((dep) => ({ ...dep, consumerProjectId: scan.projectId, scannedSha: scan.manifestSha ?? "", scannedAt })),
      version,
      scan.manifestSha,
    );
    if (written && !same) changed.push(scan.projectId);
  }
  return changed;
}
