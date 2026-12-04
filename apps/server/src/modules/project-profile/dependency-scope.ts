/**
 * Project profile §2.7: the scan scope is the integrated projects (Task rows
 * outside the profile's own system tasks) plus the publishers they depend on
 * directly, and a mirror's source. Publishers are located without walking a
 * group: the stored catalog first, then a Go module path mapped onto a
 * GitLab project path, then a project-name search in the integrated
 * projects' top-level groups checked against what the candidate publishes.
 * The daily sweep deletes every stored row outside the scope.
 */
import type { GitLabScanProject } from "@ci-agent/gitlab";
import type { RawManifestDependency } from "@ci-agent/shared";

import {
  goModuleFromReplaceTarget,
  parseGoMod,
  topLevelGroup,
  type CatalogEntry,
} from "./dependency-manifest.ts";
import {
  limitsOf,
  loadCatalog,
  loadProjectsByPath,
  reresolveDependencies,
  scanProjectManifests,
  settleCatalog,
  statusOf,
  stopIfCancelled,
  type DependencyScanDeps,
  type DependencyScanGitLab,
  type ProjectScanOutcome,
} from "./dependency-scan.ts";

export interface ScopeGitLab extends DependencyScanGitLab {
  /** By id or by `group/sub/repo` path. */
  getProject(project: number | string): Promise<GitLabScanProject>;
  /** One page of a group's non-archived projects (subgroups included) whose name matches `search`. */
  searchGroupProjects(group: string, search: string, options?: { perPage?: number }): Promise<GitLabScanProject[]>;
}

export type ScopeDeps = Omit<DependencyScanDeps, "gitlab"> & { gitlab: ScopeGitLab };

/** Candidates checked per searched package; mirror sources get a few more (§2.7.2). */
const SEARCH_CANDIDATES = 3;
const SOURCE_CANDIDATES = 5;
const SEARCH_PAGE = 20;

/** The access-refused statuses: the project is not readable, nothing transient. */
const refused = (status: number | undefined) => status === 401 || status === 403 || status === 404;

/**
 * §2.7.2 step 1: the publishers a project's raw dependencies resolve to in
 * the stored catalog — sources and the mirrors they were resolved through —
 * and the dependencies still to locate: unresolved ones, and Go `replace`
 * targets not scanned yet (the mirror itself joins the scope by its path).
 */
export function catalogProviders(
  consumerProjectId: number,
  rawDeps: readonly RawManifestDependency[],
  catalog: readonly CatalogEntry[],
  projectsByPath: ReadonlyMap<string, { projectId: number; sourceProjectId?: number | null }>,
): { providers: Set<number>; unresolved: RawManifestDependency[] } {
  const index = new Map<string, CatalogEntry[]>();
  for (const entry of catalog) {
    const key = `${entry.ecosystem}\t${entry.packageName}`;
    index.set(key, [...(index.get(key) ?? []), entry]);
  }
  const pick = (ecosystem: string, name: string) => {
    const entries = index.get(`${ecosystem}\t${name}`);
    return entries?.find((entry) => entry.primary) ?? entries?.[0];
  };
  const providers = new Set<number>();
  const unresolved: RawManifestDependency[] = [];
  const add = (projectId: number, sourceProjectId?: number | null) => {
    if (projectId !== consumerProjectId) providers.add(projectId);
    if (sourceProjectId !== null && sourceProjectId !== undefined && sourceProjectId !== consumerProjectId) providers.add(sourceProjectId);
  };
  for (const dep of rawDeps) {
    if (dep.ecosystem === "go" && dep.replaceTarget) {
      const target = goModuleFromReplaceTarget(dep.replaceTarget);
      const byPath = [...pathCandidates(target)].map((candidate) => projectsByPath.get(candidate)).find(Boolean);
      if (byPath) {
        add(byPath.projectId, byPath.sourceProjectId);
        continue;
      }
      const entry = pick("go", target) ?? pick("go", dep.name);
      if (entry) add(entry.projectId, entry.sourceProjectId);
      // The replace target itself (usually a mirror) is not scanned yet: still located by its path.
      unresolved.push(dep);
      continue;
    }
    const entry = pick(dep.ecosystem, dep.name);
    if (entry) add(entry.projectId, entry.sourceProjectId);
    else unresolved.push(dep);
  }
  return { providers, unresolved };
}

function pathCandidates(target: string): Set<string> {
  const bare = target.replace(/\.git$/, "");
  return new Set([target, bare, bare.replace(/\/v\d+$/, "")]);
}

/**
 * §2.7.2 step 2: a module path on this GitLab (`<host>/a/b/c[/vN][.git]`) as
 * project paths to try, longest first: `a/b/c`, `a/b`. Undefined when the
 * module does not live on this GitLab (a virtual `foo.io/api`, github.com).
 */
export function gitlabProjectPaths(modulePath: string, gitlabHost: string | undefined): string[] | undefined {
  if (!gitlabHost) return undefined;
  const prefix = `${gitlabHost}/`;
  if (!modulePath.startsWith(prefix)) return undefined;
  const segments = modulePath.slice(prefix.length).replace(/\.git$/, "").replace(/\/v\d+$/, "").split("/").filter(Boolean);
  const out: string[] = [];
  // A project lives at least one level below a group.
  for (let length = segments.length; length >= 2; length -= 1) out.push(segments.slice(0, length).join("/"));
  return out;
}

/**
 * §2.7.2 step 3: the word searched for a package — the last segment of a
 * scoped npm name (`@acme-proto/account` → `account`) or of a Go path on this
 * GitLab. Unscoped npm names and virtual Go paths are not searched.
 */
export function searchWordOf(dep: Pick<RawManifestDependency, "ecosystem" | "name" | "replaceTarget">, gitlabHost: string | undefined): string | undefined {
  if (dep.ecosystem === "npm") {
    const match = /^@[^/]+\/(.+)$/.exec(dep.name);
    return match?.[1]?.split("/")[0] || undefined;
  }
  const module = dep.replaceTarget ? goModuleFromReplaceTarget(dep.replaceTarget) : dep.name;
  const paths = gitlabProjectPaths(module, gitlabHost);
  return paths?.[0]?.split("/").pop() || undefined;
}

/** Words of an npm scope (`@acme-ui/x` → acme, ui) that rank a name match higher. */
function scopeWords(dep: Pick<RawManifestDependency, "ecosystem" | "name">): string[] {
  if (dep.ecosystem !== "npm") return [];
  const scope = /^@([^/]+)\//.exec(dep.name)?.[1] ?? "";
  return scope.split(/[-_.]/).filter((word) => word.length > 1);
}

/**
 * §2.7.2 step 3 ranking by project name (last path segment): `<word>-api` or
 * `<word>` first; then names ending in `-<word>` or holding it as a hyphenated
 * part, with a scope word ahead; then any other name containing it.
 */
export function rankSearchCandidates<T extends { id: number; path_with_namespace: string }>(word: string, scope: readonly string[], projects: readonly T[]): T[] {
  const lower = word.toLowerCase();
  const tier = (project: T): number => {
    const name = (project.path_with_namespace.split("/").pop() ?? "").toLowerCase();
    if (name === `${lower}-api` || name === lower) return 0;
    const parts = name.split(/[-_.]/);
    const hyphenated = name.endsWith(`-${lower}`) || parts.includes(lower);
    if (hyphenated && scope.some((part) => parts.includes(part.toLowerCase()))) return 1;
    if (hyphenated) return 2;
    return name.includes(lower) ? 3 : 4;
  };
  return projects
    .filter((project) => tier(project) < 4)
    .sort((a, b) => tier(a) - tier(b) || a.path_with_namespace.length - b.path_with_namespace.length || a.id - b.id);
}

export interface ScopeSweepResult {
  integrated: number;
  /** Upstream-only projects in scope (mirrors and their sources included). */
  upstream: number;
  mirrors: number;
  outcomes: Record<ProjectScanOutcome, number>;
  /** Name searches made and publishers they located (§2.7.2 step 3). */
  searches: number;
  located: number;
  /** Projects whose rows the sweep deleted (§2.7.3). */
  pruned: number;
  truncated: boolean;
  /** Consumers whose internal dependency set changed (symbol scans may follow). */
  dependencyChanged: number[];
}

/** One round's state: what is in scope, what was scanned, what could not be decided. */
class ScopeRound {
  readonly projects = new Map<number, GitLabScanProject>();
  readonly scanned = new Set<number>();
  readonly upstream = new Set<number>();
  /** Integrated projects whose upstream could not be fully determined (5xx, network). */
  readonly incomplete = new Set<number>();
  /** Every project kept by cleanup even though it was not (re)scanned now. */
  readonly kept = new Set<number>();
  readonly goModules = new Map<number, { root?: string; nested: Array<{ dir: string; module: string }> }>();
  readonly located = new Map<string, number[] | "transient">();
  readonly outcomes: Record<ProjectScanOutcome, number> = { scanned: 0, unchanged: 0, no_access: 0, empty: 0, error: 0 };
  searches = 0;
  locatedCount = 0;
  constructor(readonly deps: ScopeDeps, readonly integrated: ReadonlySet<number>, public searchGroups: readonly string[] = []) {}
}

/**
 * A project by id or path from GitLab; `undefined` when access is refused
 * (recorded `no_access` on a stored row), `"transient"` on any other failure.
 */
async function fetchProject(round: ScopeRound, ref: number | string): Promise<GitLabScanProject | undefined | "transient"> {
  try {
    const project = await round.deps.gitlab.getProject(ref);
    round.projects.set(project.id, project);
    return project;
  } catch (error) {
    if (refused(statusOf(error))) return undefined;
    round.deps.log?.(`Dependency scope: project ${ref} could not be read: ${error instanceof Error ? error.message : String(error)}`);
    return "transient";
  }
}

async function markNoAccess(round: ScopeRound, projectId: number): Promise<void> {
  const now = (round.deps.now?.() ?? new Date()).toISOString();
  // Visibility recorded while it was readable no longer holds: treat it as private so rule A
  // stops showing it to non-members.
  await round.deps.store.updateDependencyScanProject(projectId, { manifestStatus: "no_access", manifestScannedAt: now, visibility: "private" });
}

/** Scans one project once per round; upstream-only unless it is integrated. */
async function scanOnce(round: ScopeRound, project: GitLabScanProject): Promise<ProjectScanOutcome | undefined> {
  if (round.scanned.has(project.id)) return undefined;
  round.scanned.add(project.id);
  await stopIfCancelled(round.deps);
  const { deps } = round;
  const result = await scanProjectManifests(deps as DependencyScanDeps, project, topLevelGroup(project.path_with_namespace), {
    catalog: await loadCatalog(deps.store),
    projectsByPath: await loadProjectsByPath(deps.store, deps.gitlabHost),
    upstreamOnly: !round.integrated.has(project.id),
  });
  round.outcomes[result.outcome] += 1;
  if (result.manifests) {
    round.goModules.set(project.id, {
      ...(result.manifests.rootGoModule ? { root: result.manifests.rootGoModule } : {}),
      nested: result.manifests.nestedGoModules,
    });
  }
  return result.outcome;
}

/** Whether the project publishes (ecosystem, name) as stored now. */
async function publishes(round: ScopeRound, projectId: number, ecosystem: string, names: readonly string[]): Promise<boolean> {
  return (await round.deps.store.listProjectPackages({ projectId })).some((pkg) => pkg.ecosystem === ecosystem && names.includes(pkg.packageName));
}

/** Projects of the search groups matching `word`; "transient" when a search failed for another reason than 404. */
async function search(round: ScopeRound, word: string): Promise<GitLabScanProject[] | "transient"> {
  const out = new Map<number, GitLabScanProject>();
  for (const group of round.searchGroups) {
    round.searches += 1;
    try {
      for (const project of await round.deps.gitlab.searchGroupProjects(group, word, { perPage: SEARCH_PAGE })) {
        if (!project.archived) out.set(project.id, project);
      }
    } catch (error) {
      // A personal namespace is no group.
      if (statusOf(error) === 404) continue;
      round.deps.log?.(`Dependency scope: search "${word}" in ${group} failed: ${error instanceof Error ? error.message : String(error)}`);
      return "transient";
    }
  }
  return [...out.values()];
}

/** §2.7.2 steps 2–3 for one dependency the catalog does not resolve. */
async function locate(round: ScopeRound, dep: RawManifestDependency): Promise<number[] | "transient"> {
  const key = `${dep.ecosystem}\t${dep.name}\t${dep.replaceTarget ?? ""}`;
  const memo = round.located.get(key);
  if (memo) return memo;
  const result = await locateUncached(round, dep);
  round.located.set(key, result);
  return result;
}

async function locateUncached(round: ScopeRound, dep: RawManifestDependency): Promise<number[] | "transient"> {
  const { deps } = round;
  if (dep.ecosystem === "go") {
    const module = dep.replaceTarget ? goModuleFromReplaceTarget(dep.replaceTarget) : dep.name;
    for (const path of gitlabProjectPaths(module, deps.gitlabHost) ?? []) {
      const project = await fetchProject(round, path);
      if (project === "transient") return "transient";
      if (!project || project.archived) continue;
      await scanOnce(round, project);
      round.locatedCount += 1;
      return [project.id];
    }
  }
  const word = searchWordOf(dep, deps.gitlabHost);
  if (!word) return [];
  const found = await search(round, word);
  if (found === "transient") return "transient";
  const names = dep.ecosystem === "go" && dep.replaceTarget ? [dep.name, goModuleFromReplaceTarget(dep.replaceTarget)] : [dep.name];
  for (const candidate of rankSearchCandidates(word, scopeWords(dep), found).slice(0, SEARCH_CANDIDATES)) {
    if (round.integrated.has(candidate.id)) continue;
    round.projects.set(candidate.id, candidate);
    await scanOnce(round, candidate);
    if (await publishes(round, candidate.id, dep.ecosystem, names)) {
      round.locatedCount += 1;
      return [candidate.id];
    }
  }
  return [];
}

/** Scans an upstream project already known by id (from the catalog); no-access rows are kept and marked. */
async function scanUpstream(round: ScopeRound, projectId: number): Promise<"transient" | void> {
  if (round.scanned.has(projectId) || round.integrated.has(projectId)) return;
  const project = round.projects.get(projectId) ?? await fetchProject(round, projectId);
  if (project === "transient") {
    round.kept.add(projectId);
    return "transient";
  }
  if (!project) {
    round.scanned.add(projectId);
    if (await round.deps.store.getDependencyScanProject(projectId)) {
      await markNoAccess(round, projectId);
      round.outcomes.no_access += 1;
      round.kept.add(projectId);
    }
    return;
  }
  if (project.archived) return;
  await scanOnce(round, project);
}

/**
 * Finds and scans the publishers the given integrated projects depend on
 * (one hop), and the sources of the mirrors among them (§2.7.2).
 */
async function scanUpstreamOf(round: ScopeRound, consumers: readonly number[], maxUpstream: number): Promise<boolean> {
  const { deps } = round;
  let truncated = false;
  for (const consumerId of consumers) {
    await stopIfCancelled(deps);
    const scan = await deps.store.getDependencyScanProject(consumerId);
    if (!scan?.rawDeps) continue;
    const { providers, unresolved } = catalogProviders(consumerId, scan.rawDeps, await loadCatalog(deps.store), await loadProjectsByPath(deps.store, deps.gitlabHost));
    for (const dep of unresolved) {
      const located = await locate(round, dep);
      if (located === "transient") round.incomplete.add(consumerId);
      else for (const id of located) providers.add(id);
    }
    for (const id of providers) {
      if (round.integrated.has(id) || round.upstream.has(id)) continue;
      if (round.upstream.size >= maxUpstream) {
        truncated = true;
        break;
      }
      round.upstream.add(id);
      if ((await scanUpstream(round, id)) === "transient") round.incomplete.add(consumerId);
    }
  }
  await scanMirrorSources(round, maxUpstream);
  return truncated;
}

/**
 * §2.7.2 step 4: an upstream whose root Go module no project in scope keeps as
 * a locally replaced nested module may be a mirror; its source is searched by
 * name and confirmed by a `replace <module> => ./dir` in the candidate's go.mod.
 */
async function scanMirrorSources(round: ScopeRound, maxUpstream: number): Promise<void> {
  const { deps } = round;
  const packages = await deps.store.listProjectPackages();
  const inScope = (id: number) => round.integrated.has(id) || round.upstream.has(id);
  const nestedInScope = new Set(packages.filter((pkg) => pkg.ecosystem === "go" && pkg.manifestPath !== "go.mod" && inScope(pkg.projectId)).map((pkg) => pkg.packageName));
  for (const upstreamId of [...round.upstream]) {
    const root = packages.find((pkg) => pkg.projectId === upstreamId && pkg.ecosystem === "go" && pkg.manifestPath === "go.mod");
    if (!root || nestedInScope.has(root.packageName)) continue;
    if (round.upstream.size >= maxUpstream) return;
    // A relation confirmed before: its source joins the scope without a search.
    if (root.role === "mirror" && root.sourceProjectId !== null) {
      if (!inScope(root.sourceProjectId)) {
        round.upstream.add(root.sourceProjectId);
        await scanUpstream(round, root.sourceProjectId);
      }
      continue;
    }
    const path = round.projects.get(upstreamId)?.path_with_namespace ?? (await deps.store.getDependencyScanProject(upstreamId))?.pathWithNamespace ?? "";
    const name = path.split("/").pop() ?? "";
    const onThisGitLab = Boolean(deps.gitlabHost && root.packageName.startsWith(`${deps.gitlabHost}/`));
    if (onThisGitLab && !name.endsWith("-api")) continue;
    const words = [...new Set([name.replace(/-api$/, ""), onThisGitLab ? "" : root.packageName.split("/")[0]!.split(".")[0]!].filter((word) => word.length > 1))];
    const candidates = new Map<number, GitLabScanProject>();
    for (const word of words) {
      const found = await search(round, word);
      if (found === "transient") break;
      for (const project of rankSearchCandidates(word, [], found)) if (project.id !== upstreamId) candidates.set(project.id, project);
    }
    for (const candidate of [...candidates.values()].slice(0, SOURCE_CANDIDATES)) {
      if (!candidate.default_branch) continue;
      let text: string;
      try {
        text = await deps.gitlab.getProjectFileRaw(candidate.id, "go.mod", candidate.default_branch);
      } catch {
        continue;
      }
      if (!parseGoMod(text, "go.mod").localReplaces.some((local) => local.module === root.packageName)) continue;
      round.projects.set(candidate.id, candidate);
      if (!inScope(candidate.id)) round.upstream.add(candidate.id);
      round.locatedCount += 1;
      await scanOnce(round, candidate);
      break;
    }
  }
}

/** Integrated projects as GitLab has them now; refused ones are marked, failed ones kept. */
async function loadIntegrated(round: ScopeRound, ids: readonly number[], maxProjects: number): Promise<{ projects: GitLabScanProject[]; truncated: boolean }> {
  const projects: GitLabScanProject[] = [];
  for (const id of ids) {
    await stopIfCancelled(round.deps);
    const project = await fetchProject(round, id);
    if (project === "transient") {
      round.incomplete.add(id);
      round.kept.add(id);
      round.outcomes.error += 1;
      continue;
    }
    if (!project) {
      if (await round.deps.store.getDependencyScanProject(id)) {
        await markNoAccess(round, id);
        round.kept.add(id);
      }
      round.outcomes.no_access += 1;
      continue;
    }
    if (project.archived) continue;
    projects.push(project);
  }
  return { projects: projects.slice(0, maxProjects), truncated: projects.length > maxProjects };
}

/**
 * The daily sweep (§2.7): integrated projects, their one-hop upstream and
 * mirror sources; then catalog decisions, cleanup of everything outside the
 * scope, and re-resolution of the integrated projects' dependencies.
 */
export async function runScopedSweep(deps: ScopeDeps, integratedIds: readonly number[]): Promise<ScopeSweepResult> {
  const limits = limitsOf(deps as DependencyScanDeps);
  const ids = [...new Set(integratedIds)].sort((a, b) => a - b);
  const round = new ScopeRound(deps, new Set(ids));
  const integrated = await loadIntegrated(round, ids, limits.maxProjects);
  // Searched in the integrated projects' top-level groups; stored paths stand in for a project GitLab did not answer for.
  const paths = new Map((await deps.store.listDependencyScanProjects({ projectIds: ids })).map((scan) => [scan.projectId, scan.pathWithNamespace]));
  for (const project of integrated.projects) paths.set(project.id, project.path_with_namespace);
  round.searchGroups = [...new Set([...paths.values()].map(topLevelGroup).filter(Boolean))].sort();

  for (const project of integrated.projects) {
    if ((await scanOnce(round, project)) === "error") round.incomplete.add(project.id);
  }
  const upstreamTruncated = await scanUpstreamOf(round, integrated.projects.map((project) => project.id), Math.max(0, limits.maxProjects - integrated.projects.length));

  // Projects not rescanned now keep their stored modules for mirror matching.
  const packages = await deps.store.listProjectPackages();
  for (const pkg of packages) {
    if (pkg.ecosystem !== "go" || (round.scanned.has(pkg.projectId) && round.goModules.has(pkg.projectId))) continue;
    const entry = round.goModules.get(pkg.projectId) ?? { nested: [] };
    if (pkg.manifestPath === "go.mod") entry.root = pkg.packageName;
    else entry.nested.push({ dir: pkg.manifestPath.replace(/\/go\.mod$/, ""), module: pkg.packageName });
    round.goModules.set(pkg.projectId, entry);
  }
  await stopIfCancelled(deps);
  const scannedProjects = new Map([...round.projects].filter(([id]) => round.scanned.has(id)));
  const settled = await settleCatalog(deps as DependencyScanDeps, { projects: scannedProjects, goModules: round.goModules });

  // §2.7.3: the scope, plus what an undecided consumer depended on before.
  const consumers = new Set<number>([...integrated.projects.map((project) => project.id), ...[...round.kept].filter((id) => round.integrated.has(id))]);
  const keep = new Set<number>([...consumers, ...round.upstream, ...round.kept]);
  const flagged = await deps.store.listProjectPackages();
  for (const consumerId of round.incomplete) {
    for (const dep of await deps.store.listProjectDependencies({ consumerProjectId: consumerId })) {
      keep.add(dep.providerProjectId);
      for (const pkg of flagged) if (pkg.role === "mirror" && pkg.sourceProjectId === dep.providerProjectId) keep.add(pkg.projectId);
    }
  }
  await stopIfCancelled(deps);
  const pruned = await deps.store.pruneDependencyScope({ projectIds: [...keep], consumerProjectIds: [...consumers] });
  const dependencyChanged = await reresolveDependencies(deps as DependencyScanDeps, consumers);
  return {
    integrated: consumers.size,
    upstream: [...keep].filter((id) => !consumers.has(id)).length,
    mirrors: settled.mirrors.filter((entry) => keep.has(entry.mirror)).length,
    outcomes: round.outcomes,
    searches: round.searches,
    located: round.locatedCount,
    pruned,
    truncated: integrated.truncated || upstreamTruncated,
    dependencyChanged,
  };
}

/**
 * §2.7.4 manual scan of one integrated project: its manifests (already
 * scanned by the caller) are followed to its upstream, which is scanned too.
 * Nothing is deleted.
 */
export async function scanUpstreamForProject(deps: ScopeDeps, projectId: number, integratedIds: readonly number[]): Promise<{ upstream: number; incomplete: boolean }> {
  const stored = await deps.store.listDependencyScanProjects({ projectIds: integratedIds });
  const searchGroups = [...new Set(stored.map((scan) => topLevelGroup(scan.pathWithNamespace)).filter(Boolean))].sort();
  const round = new ScopeRound(deps, new Set(integratedIds), searchGroups);
  // The caller scanned the project itself just now.
  round.scanned.add(projectId);
  await scanUpstreamOf(round, [projectId], limitsOf(deps as DependencyScanDeps).maxProjects);
  const scanned = new Map([...round.projects].filter(([id]) => round.scanned.has(id)));
  if (scanned.size > 0) await settleCatalog(deps as DependencyScanDeps, { projects: scanned, goModules: round.goModules });
  return { upstream: round.upstream.size, incomplete: round.incomplete.size > 0 };
}
