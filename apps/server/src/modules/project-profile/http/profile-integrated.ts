/**
 * Project profile §2.7.5–§2.7.6: the 依赖画像 page — integrated projects and
 * their upstream / downstream. The list holds only projects the viewer is a
 * Reporter+ member of (system managers see all); on a project's detail, an
 * edge whose other end the viewer may not read (§2.5.9 rule A) becomes a
 * 「无权限项目」 placeholder without path, name, id or visibility.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import type {
  DependencyScanProjectRecord,
  IntegratedEdge,
  IntegratedProjectDetail,
  IntegratedProjectRow,
  IntegratedProjectsView,
  ProjectDependencyRecord,
  ProjectPackageRecord,
  ScopeUpstreamRow,
} from "@ci-agent/shared";
import type { AppConfig } from "../../../config.ts";
import type { ProjectProfileStore, TaskQueueStore } from "../../../store.ts";
import { hasWriteScope, oauthUserFromRequest, type AuthenticatedGitLabUser, type GitLabUserAuth } from "../../../http/gitlab-user-auth.ts";
import { memberPaths } from "./member-paths.ts";
import { viewerCanRead, type Viewer, type ViewerAccess } from "./project-dependency.ts";
import { REPORTER_ACCESS } from "./project-profile.ts";
import { isAgentAuthManager, parseProjectId, ScopeGateError } from "../../../http/scope-gate.ts";

export type IntegratedStore = Pick<
  TaskQueueStore,
  | "listIntegratedProjectIds"
> & Pick<
  ProjectProfileStore,
  | "listDependencyScanProjects"
  | "listProjectPackages"
  | "listProjectDependencies"
  | "listApiSchemaRoots"
  | "listDependencySymbolUsage"
>;

export interface ProfileIntegratedRoutesDeps {
  store: IntegratedStore & Pick<TaskQueueStore, "listConnectedProjects">;
  config: Pick<AppConfig, "agentAuthManagerUsers">;
  userAuth: Pick<GitLabUserAuth, "enabled" | "projectAccessLevel">;
  /** The viewer's Reporter+ projects (their own token, cached): the list filter and rule A's member half. */
  viewerAccess?: (user: AuthenticatedGitLabUser) => Promise<ViewerAccess>;
}

/** Everything the page reads, loaded once per request. */
interface ScopeData {
  integrated: Set<number>;
  scans: Map<number, DependencyScanProjectRecord>;
  packages: ProjectPackageRecord[];
  dependencies: ProjectDependencyRecord[];
}

async function loadScope(store: IntegratedStore): Promise<ScopeData> {
  const [integrated, scans, packages, dependencies] = await Promise.all([
    store.listIntegratedProjectIds(),
    store.listDependencyScanProjects(),
    store.listProjectPackages(),
    store.listProjectDependencies({}),
  ]);
  return { integrated: new Set(integrated), scans: new Map(scans.map((scan) => [scan.projectId, scan])), packages, dependencies };
}

function languagesOf(data: ScopeData, projectId: number): Array<"Go" | "TS"> {
  const ecosystems = new Set([
    ...data.packages.filter((pkg) => pkg.projectId === projectId).map((pkg) => pkg.ecosystem),
    ...data.dependencies.filter((dep) => dep.consumerProjectId === projectId).map((dep) => dep.ecosystem),
    ...(data.scans.get(projectId)?.rawDeps ?? []).map((dep) => dep.ecosystem),
  ]);
  return [...(ecosystems.has("go") ? (["Go"] as const) : []), ...(ecosystems.has("npm") ? (["TS"] as const) : [])];
}

const readable = (data: ScopeData, projectId: number, viewer: Viewer) => {
  const scan = data.scans.get(projectId);
  return Boolean(scan && viewerCanRead(scan, viewer));
};

/** The list (§2.7.5): integrated projects with a scan row, filtered to the viewer's own (§2.7.6). Exported for tests. */
export async function integratedProjectsView(store: IntegratedStore, viewer: Viewer): Promise<IntegratedProjectsView> {
  const data = await loadScope(store);
  const rows: IntegratedProjectRow[] = [];
  for (const projectId of data.integrated) {
    const scan = data.scans.get(projectId);
    if (!scan || !(viewer.all || viewer.memberIds.has(projectId))) continue;
    const providers = new Set(data.dependencies.filter((dep) => dep.consumerProjectId === projectId).map((dep) => dep.providerProjectId));
    const consumers = new Set(data.dependencies.filter((dep) => dep.providerProjectId === projectId).map((dep) => dep.consumerProjectId));
    rows.push({
      projectId,
      path: scan.pathWithNamespace,
      visibility: scan.visibility,
      languages: languagesOf(data, projectId),
      upstream: providers.size,
      upstreamHidden: [...providers].filter((id) => !readable(data, id, viewer)).length,
      downstream: consumers.size,
      downstreamHidden: [...consumers].filter((id) => !readable(data, id, viewer)).length,
      published: data.packages.filter((pkg) => pkg.projectId === projectId).length,
      apiRoots: (await store.listApiSchemaRoots({ projectId })).length,
      manifestStatus: scan.manifestStatus,
      manifestScannedAt: scan.manifestScannedAt,
    });
  }
  rows.sort((a, b) => a.path.localeCompare(b.path));
  const upstreamIds = [...data.scans.keys()].filter((id) => !data.integrated.has(id));
  const mirrorSource = new Map(data.packages.filter((pkg) => pkg.role === "mirror" && pkg.sourceProjectId !== null).map((pkg) => [pkg.projectId, pkg.sourceProjectId!]));
  const upstream: ScopeUpstreamRow[] = viewer.all
    ? upstreamIds.map((projectId) => {
        const scan = data.scans.get(projectId)!;
        const source = mirrorSource.get(projectId);
        const served = source ?? projectId;
        const dependents = [...new Set(data.dependencies.filter((dep) => dep.providerProjectId === served).map((dep) => dep.consumerProjectId))]
          .map((id) => data.scans.get(id)?.pathWithNamespace)
          .filter((path): path is string => Boolean(path))
          .sort();
        return { projectId, path: scan.pathWithNamespace, visibility: scan.visibility, mirrorOf: source !== undefined ? data.scans.get(source)?.pathWithNamespace ?? null : null, dependents };
      }).sort((a, b) => a.path.localeCompare(b.path))
    : [];
  const lastScannedAt = [...data.scans.values()].reduce<string | null>((latest, scan) => (scan.manifestScannedAt && (!latest || scan.manifestScannedAt > latest) ? scan.manifestScannedAt : latest), null);
  return {
    all: viewer.all,
    scope: {
      integrated: [...data.integrated].filter((id) => data.scans.has(id)).length,
      upstream: upstreamIds.length,
      mirrors: upstreamIds.filter((id) => mirrorSource.has(id)).length,
      lastScannedAt,
    },
    projects: rows,
    upstream,
  };
}

/** The mirror a dependency on `providerId` resolved through, if any. */
function mirrorOf(data: ScopeData, dep: ProjectDependencyRecord): number | undefined {
  const mirrors = data.packages.filter((pkg) => pkg.role === "mirror" && pkg.sourceProjectId === dep.providerProjectId);
  const target = dep.versionSpec.split(" ")[0] ?? "";
  return (
    mirrors.find((pkg) => pkg.ecosystem === dep.ecosystem && pkg.packageName === dep.packageName)?.projectId ??
    mirrors.find((pkg) => {
      const path = data.scans.get(pkg.projectId)?.pathWithNamespace;
      return Boolean(path && dep.ecosystem === "go" && target.replace(/\.git$/, "").endsWith(`/${path}`));
    })?.projectId
  );
}

/** One project's upstream and downstream (§2.7.5), placeholders per §2.7.6. Exported for tests. */
export async function integratedProjectDetail(store: IntegratedStore, projectId: number, viewer: Viewer): Promise<IntegratedProjectDetail | undefined> {
  const data = await loadScope(store);
  const self = data.scans.get(projectId);
  if (!self || !data.integrated.has(projectId)) return undefined;
  const usage = new Map<number, Awaited<ReturnType<IntegratedStore["listDependencySymbolUsage"]>>>();
  const usageOf = async (consumerId: number) => {
    if (!usage.has(consumerId)) usage.set(consumerId, await store.listDependencySymbolUsage({ consumerProjectId: consumerId }));
    return usage.get(consumerId)!;
  };
  const references = async (dep: ProjectDependencyRecord): Promise<number | null> => {
    const consumer = data.scans.get(dep.consumerProjectId);
    // Not covered by the last symbol scan (a dependency added since, or a partial scan): unknown, not zero.
    if (!consumer?.symbolScannedAt || !consumer.symbolSha || dep.scannedAt > consumer.symbolScannedAt) return null;
    return (await usageOf(dep.consumerProjectId))
      .filter((row) => row.packageName === dep.packageName && (row.language === "go") === (dep.ecosystem === "go"))
      .reduce((sum, row) => sum + row.count, 0);
  };
  const edgeProject = (otherId: number, viaId: number | undefined): IntegratedEdge["project"] => {
    if (!readable(data, otherId, viewer)) return null;
    const other = data.scans.get(otherId)!;
    const via = viaId === undefined ? null : readable(data, viaId, viewer) ? { path: data.scans.get(viaId)!.pathWithNamespace } : { hidden: true as const };
    return {
      projectId: otherId,
      path: other.pathWithNamespace,
      visibility: other.visibility,
      integrated: data.integrated.has(otherId),
      listed: data.integrated.has(otherId) && (viewer.all || viewer.memberIds.has(otherId)),
      via,
    };
  };
  const group = async (edges: ProjectDependencyRecord[], other: (dep: ProjectDependencyRecord) => number, direction: "up" | "down"): Promise<IntegratedEdge[]> => {
    const byOther = new Map<number, ProjectDependencyRecord[]>();
    for (const dep of edges) byOther.set(other(dep), [...(byOther.get(other(dep)) ?? []), dep]);
    const out: Array<IntegratedEdge & { sortKey: string }> = [];
    for (const [otherId, list] of byOther) {
      const project = edgeProject(otherId, direction === "up" ? list.map((dep) => mirrorOf(data, dep)).find((id) => id !== undefined) : undefined);
      // A hidden downstream's version and manifest path come from its own repository (§2.7.6).
      const showManifest = project !== null || direction === "up";
      const packages: IntegratedEdge["packages"] = [];
      for (const dep of list) {
        packages.push({
          ecosystem: dep.ecosystem,
          packageName: dep.packageName,
          ...(showManifest ? { versionSpec: dep.versionSpec, manifestPath: dep.manifestPath } : {}),
          references: await references(dep),
        });
      }
      // Placeholders after the named ones; their order carries no identity.
      out.push({ project, packages, sortKey: project ? `0${project.path}` : `1${packages[0]?.packageName ?? ""}` });
    }
    return out.sort((a, b) => a.sortKey.localeCompare(b.sortKey)).map(({ sortKey: _key, ...edge }) => edge);
  };
  const upstream = await group(data.dependencies.filter((dep) => dep.consumerProjectId === projectId), (dep) => dep.providerProjectId, "up");
  const downstream = await group(data.dependencies.filter((dep) => dep.providerProjectId === projectId), (dep) => dep.consumerProjectId, "down");
  const published = data.packages.filter((pkg) => pkg.projectId === projectId);
  return {
    all: viewer.all,
    project: {
      projectId,
      path: self.pathWithNamespace,
      visibility: self.visibility,
      languages: languagesOf(data, projectId),
      manifestStatus: self.manifestStatus,
      manifestScannedAt: self.manifestScannedAt,
      published: published.map((pkg) => ({
        ecosystem: pkg.ecosystem,
        packageName: pkg.packageName,
        consumers: new Set(data.dependencies.filter((dep) => dep.providerProjectId === projectId && dep.packageName === pkg.packageName && dep.ecosystem === pkg.ecosystem).map((dep) => dep.consumerProjectId)).size,
      })),
      apiRoots: (await store.listApiSchemaRoots({ projectId })).map((root) => ({ rootPath: root.rootPath, goModule: root.goModule, npmPackages: root.npmPackages })),
    },
    upstream,
    downstream,
  };
}

export function registerProfileIntegratedRoutes(fastify: FastifyInstance, deps: ProfileIntegratedRoutesDeps): void {
  const { store, config, userAuth } = deps;

  /** The viewer: everyone sees all without GitLab login; a system manager sees all; others their Reporter+ projects. */
  const viewerOf = async (request: FastifyRequest): Promise<{ viewer: Viewer; user?: AuthenticatedGitLabUser }> => {
    if (!userAuth.enabled) return { viewer: { all: true, memberIds: new Set() } };
    const user = oauthUserFromRequest(request);
    if (!user) throw new ScopeGateError(401, "需要 GitLab 登录", "unauthorized");
    if (hasWriteScope(user) && isAgentAuthManager(user.username, config.agentAuthManagerUsers)) return { viewer: { all: true, memberIds: new Set() }, user };
    if (!deps.viewerAccess) throw new ScopeGateError(503, "暂时无法向 GitLab 确认你的权限，请稍后重试", "access_check_unavailable");
    const access = await deps.viewerAccess(user).catch(() => {
      throw new ScopeGateError(503, "暂时无法向 GitLab 确认你的权限，请稍后重试", "access_check_unavailable");
    });
    return { viewer: { all: false, memberIds: access.memberIds, external: access.external }, user };
  };

  fastify.get<{ Querystring: { followup?: string } }>("/api/projects/connected", async (request, reply) =>
    guard(reply, async () => {
      const { viewer, user } = await viewerOf(request);
      const projects = await store.listConnectedProjects(viewer.all ? undefined : [...viewer.memberIds]);
      if (projects.every((project) => project.path)) return { projects };
      const { paths, pending } = await memberPaths(user, deps.viewerAccess, request.query.followup === "paths");
      const rows = projects.map((project) => {
        const path = !project.path && paths?.get(project.projectId);
        return path ? { ...project, path } : project;
      });
      return { projects: rows, ...(pending ? { pathsPending: true } : {}) };
    }));

  fastify.get("/api/profile/integrated", async (request, reply) =>
    guard(reply, async () => integratedProjectsView(store, (await viewerOf(request)).viewer)));

  fastify.get("/api/profile/integrated/:projectId", async (request, reply) =>
    guard(reply, async () => {
      const projectId = Number(parseProjectId((request.params as { projectId?: string }).projectId));
      const { viewer, user } = await viewerOf(request);
      if (!viewer.all && user) {
        // The same check as the project's own profile page.
        const level = await userAuth.projectAccessLevel(user, String(projectId));
        if (level === "unavailable") throw new ScopeGateError(503, "暂时无法向 GitLab 确认你的权限，请稍后重试", "access_check_unavailable");
        if (level < REPORTER_ACCESS) throw new ScopeGateError(403, "需要该项目的 Reporter 及以上权限", "forbidden");
      }
      const detail = await integratedProjectDetail(store, projectId, viewer);
      if (!detail) throw new ScopeGateError(404, "这个项目未集成，或还没有扫描过依赖", "not_found");
      return detail;
    }));
}

async function guard<T>(reply: FastifyReply, run: () => Promise<T>): Promise<T | FastifyReply> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ScopeGateError) return reply.code(error.statusCode).send({ error: error.message, code: error.code });
    throw error;
  }
}
