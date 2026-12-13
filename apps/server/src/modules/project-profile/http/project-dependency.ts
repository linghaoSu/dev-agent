/**
 * Project profile phase 3 (design §2.5.11): the dependency page's API.
 * Reporter reads; Maintainer triggers a scan. Downstream projects are
 * filtered by what the viewer can read (§2.5.9 rule A): public / internal
 * projects whose repository is not members-only, or projects the viewer is
 * a Reporter+ member of. The rest collapse into a count.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import type { DependencyScanProjectRecord, ProjectDependencyOverview } from "@ci-agent/shared";
import { actorIdentityFromOAuth } from "../../../actor-identity.ts";
import type { AppConfig } from "../../../config.ts";
import { enqueueDependencyScan } from "../dependency-task.ts";
import { providerDependents, usageMatchesChange, usageRowKey } from "../export-impact.ts";
import type { TaskEnqueuePort } from "../../../ports/task-enqueue.ts";
import type { AuditAction, AuditStore, PreferenceSettingsStore, ProjectProfileStore, TaskQueueStore } from "../../../store.ts";
import { enqueueChangeNotice } from "../change-notice.ts";
import { latestNotices, NOTICE_MAX_AGE_DAYS } from "../upstream-notice.ts";
import type { ChangeNoticeItem, ChangeNoticeRecord } from "@ci-agent/shared";
import { hasWriteScope, oauthUserFromRequest, type AuthenticatedGitLabUser, type GitLabUserAuth } from "../../../http/gitlab-user-auth.ts";
import { MAINTAINER_ACCESS } from "../../../http/gitlab-project-connect.ts";
import { REPORTER_ACCESS } from "./project-profile.ts";
import { SYSTEM_MANAGER_AUDIT_DETAIL } from "../../../http/audit-details.ts";
import { isAgentAuthManager, parseProjectId, ScopeGateError } from "../../../http/scope-gate.ts";

export interface ProjectDependencyRoutesDeps {
  store: Pick<
    TaskQueueStore,
    | "listIntegratedProjectIds"
    | "listProjectTasksByTrigger"
    | "findTaskByDedupeKey"
  > & Pick<
    ProjectProfileStore,
    | "getDependencyScanProject"
    | "listDependencyScanProjects"
    | "listProjectPackages"
    | "listProjectDependencies"
    | "listApiSchemaRoots"
    | "getExportChangeSet"
    | "listDependencySymbolUsage"
    | "listExportChangeSets"
    | "listChangeNotices"
    | "getChangeNotice"
    | "updateChangeNotice"
  > & Pick<
    PreferenceSettingsStore,
    | "listRunPreferences"
  > & Pick<
    AuditStore,
    | "createAuditEvent"
  >;
  config: Pick<AppConfig, "gitlabUrl" | "agentAuthManagerUsers" | "defaultAgent">;
  userAuth: Pick<GitLabUserAuth, "enabled" | "projectAccessLevel">;
  /**
   * The viewer's own projects at Reporter+ and whether GitLab marks them
   * external (their OAuth token); rule A's member half.
   */
  viewerAccess?: (user: AuthenticatedGitLabUser) => Promise<ViewerAccess>;
  /** The bot's client, for the project row of a manual scan. */
  gitlab?: {
    getProject?(projectId: number | string): Promise<{
      id: number;
      path_with_namespace: string;
      web_url?: string;
      default_branch?: string | null;
      visibility?: string;
      repository_access_level?: "enabled" | "private" | "disabled";
    }>;
    getMergeRequest?(projectId: number, mergeRequestIid: number): Promise<{ state?: string }>;
  };
  /** Creates and queues scan and change-notice tasks through the module task port; absent = 「立即扫描」 answers 503. */
  tasks?: Pick<TaskEnqueuePort, "create" | "enqueue">;
  now?: () => Date;
}

type Caller = { user?: AuthenticatedGitLabUser; all: boolean; asSystemManager: boolean; maintainer: boolean };

export interface ViewerAccess {
  paths?: ReadonlyMap<number, string>;
  memberIds: Set<number>;
  /** A GitLab external user reads internal projects only as a member. */
  external: boolean;
}

export interface Viewer {
  all: boolean;
  memberIds: Set<number>;
  external?: boolean;
}

/** §2.5.9 rule A for one project, given the viewer's member set. */
export function viewerCanRead(scan: Pick<DependencyScanProjectRecord, "projectId" | "visibility" | "repositoryAccess">, viewer: Viewer): boolean {
  if (viewer.all) return true;
  if (scan.repositoryAccess === "enabled") {
    if (scan.visibility === "public") return true;
    if (scan.visibility === "internal" && !viewer.external) return true;
  }
  return viewer.memberIds.has(scan.projectId);
}

/** Rule A member sets, per user for 10 minutes (one GitLab listing instead of one call per project). */
export function cachedViewerProjects(
  list: (user: AuthenticatedGitLabUser) => Promise<{ memberIds: number[]; external: boolean; paths?: ReadonlyMap<number, string> }>,
  ttlMs = 10 * 60 * 1000,
  now: () => number = Date.now,
): (user: AuthenticatedGitLabUser) => Promise<ViewerAccess> {
  const cache = new Map<number, { at: number; access: ViewerAccess }>();
  const pending = new Map<number, Promise<ViewerAccess>>();
  return async (user) => {
    const hit = cache.get(user.id);
    if (hit && now() - hit.at < ttlMs) return hit.access;
    const loading = pending.get(user.id);
    if (loading) return loading;
    const refresh = list(user).then((listed) => {
      const access = { ...listed, memberIds: new Set(listed.memberIds) };
      const at = now();
      for (const [id, entry] of cache) if (at - entry.at >= ttlMs) cache.delete(id);
      cache.set(user.id, { at, access });
      return access;
    }).finally(() => pending.delete(user.id));
    pending.set(user.id, refresh);
    return refresh;
  };
}

export function registerProjectDependencyRoutes(fastify: FastifyInstance, deps: ProjectDependencyRoutesDeps): void {
  const { store, config, userAuth } = deps;

  const authorize = async (request: FastifyRequest, projectId: string, maintainer: boolean): Promise<Caller> => {
    if (!userAuth.enabled) return { all: true, asSystemManager: false, maintainer: true };
    const user = oauthUserFromRequest(request);
    if (!user) throw new ScopeGateError(401, "需要 GitLab 登录", "unauthorized");
    if (hasWriteScope(user) && isAgentAuthManager(user.username, config.agentAuthManagerUsers)) {
      return { user, all: true, asSystemManager: true, maintainer: true };
    }
    const level = await userAuth.projectAccessLevel(user, projectId);
    if (level === "unavailable") throw new ScopeGateError(503, "暂时无法向 GitLab 确认你的权限，请稍后重试", "access_check_unavailable");
    const needed = maintainer ? MAINTAINER_ACCESS : REPORTER_ACCESS;
    if (level < needed) throw new ScopeGateError(403, `需要该项目的 ${maintainer ? "Maintainer" : "Reporter"} 及以上权限`, "forbidden");
    return { user, all: false, asSystemManager: false, maintainer: level >= MAINTAINER_ACCESS };
  };

  const audit = async (caller: Caller, action: AuditAction, projectId: number, result: string, detail?: string) => {
    await store.createAuditEvent({
      ...(caller.user ? { actor: actorIdentityFromOAuth(caller.user, config.gitlabUrl) } : {}),
      action,
      source: "console",
      result,
      projectId,
      ...(caller.asSystemManager ? { detail: SYSTEM_MANAGER_AUDIT_DETAIL } : detail ? { detail } : {}),
    }).catch(() => undefined);
  };

  /** GitLab's answer now, for code paths: the project's visibility, and the viewer's own access (copilot !293, !295). */
  const liveAccess = (viewer: Caller) => {
    const getProject = deps.gitlab?.getProject?.bind(deps.gitlab);
    return {
      currentAccess: getProject
        ? async (id: number) => {
            const project = await getProject(id);
            return {
              visibility: project.visibility === "public" || project.visibility === "internal" ? project.visibility : "private",
              repositoryAccess: project.repository_access_level ?? "enabled",
            } as Pick<DependencyScanProjectRecord, "visibility" | "repositoryAccess">;
          }
        : undefined,
      memberCheck: viewer.user
        ? async (id: number) => {
            const level = await userAuth.projectAccessLevel(viewer.user!, id);
            return level !== "unavailable" && level >= REPORTER_ACCESS;
          }
        : undefined,
    };
  };

  fastify.get("/api/projects/:projectId/profile/dependencies", async (request, reply) =>
    guard(reply, async () => {
      const projectId = Number(parseProjectId((request.params as { projectId?: string }).projectId));
      const viewer = await authorize(request, String(projectId), false);
      const access = viewer.all || !viewer.user || !deps.viewerAccess ? { memberIds: new Set<number>(), external: false } : await deps.viewerAccess(viewer.user);
      return dependencyOverview(store, projectId, { all: viewer.all, ...access });
    }));

  fastify.get("/api/projects/:projectId/merge-requests/:iid/upstream-impact", async (request, reply) =>
    guard(reply, async () => {
      const projectId = Number(parseProjectId((request.params as { projectId?: string }).projectId));
      const query = request.query as { changeSetId?: string; changeIds?: string };
      if (!query.changeSetId) throw new ScopeGateError(400, "缺少 changeSetId", "invalid_request");
      const viewer = await authorize(request, String(projectId), false);
      const access = viewer.all || !viewer.user || !deps.viewerAccess ? { memberIds: new Set<number>(), external: false } : await deps.viewerAccess(viewer.user);
      const live = liveAccess(viewer);
      const detail = await upstreamImpactDetail(
        store,
        { projectId, changeSetId: query.changeSetId, ...(query.changeIds ? { changeIds: query.changeIds.split(",").filter(Boolean) } : {}) },
        { all: viewer.all, ...access },
        live.currentAccess,
        live.memberCheck,
      );
      if (!detail) throw new ScopeGateError(404, "没有这次接口变化的记录", "not_found");
      return detail;
    }));

  fastify.get("/api/projects/:projectId/profile/dependencies/downstream/:consumerId", async (request, reply) =>
    guard(reply, async () => {
      const params = request.params as { projectId?: string; consumerId?: string };
      const projectId = Number(parseProjectId(params.projectId));
      const consumerId = Number(params.consumerId);
      const viewer = await authorize(request, String(projectId), false);
      const access = viewer.all || !viewer.user || !deps.viewerAccess ? { memberIds: new Set<number>(), external: false } : await deps.viewerAccess(viewer.user);
      const scan = Number.isInteger(consumerId) ? await store.getDependencyScanProject(consumerId) : undefined;
      // Rule A per consumer, checked with GitLab now (code paths follow): one the viewer cannot read
      // answers as if it did not exist.
      const live = liveAccess(viewer);
      if (!scan || !(await readableNow(scan, { all: viewer.all, ...access }, live.currentAccess, live.memberCheck))) throw new ScopeGateError(404, "没有这个下游项目", "not_found");
      const providerDeps = (await store.listProjectDependencies({ consumerProjectId: consumerId })).filter((dep) => dep.providerProjectId === projectId);
      const packages = new Set(providerDeps.map((dep) => dep.packageName));
      if (packages.size === 0) throw new ScopeGateError(404, "没有这个下游项目", "not_found");
      // By ecosystem too: an npm package and a Go module of the same name from two providers stay apart.
      const usage = (await store.listDependencySymbolUsage({ consumerProjectId: consumerId })).filter((row) =>
        providerDeps.some((dep) => dep.packageName === row.packageName && (dep.ecosystem === "go") === (row.language === "go")));
      return {
        projectId: consumerId,
        path: scan.pathWithNamespace,
        symbolStatus: scan.symbolStatus,
        symbolScannedAt: scan.symbolScannedAt,
        goDependency: providerDeps.some((dep) => dep.ecosystem === "go"),
        npmDependency: providerDeps.some((dep) => dep.ecosystem === "npm"),
        // Whether the last symbol scan covers this project's npm dependencies as listed now: a package
        // added since has no rows yet, which is not "no references".
        // npm (code index) and Go (goindex refs) dependencies alike.
        // A scan one language of which failed keeps no sha: not covered until it succeeds.
        symbolsCover: Boolean(scan.symbolScannedAt) && Boolean(scan.symbolSha) && providerDeps.every((dep) => dep.scannedAt <= scan.symbolScannedAt!),
        symbols: usage
          .sort((a, b) => b.count - a.count || a.exportName.localeCompare(b.exportName))
          .map((row) => ({ packageName: row.packageName, entry: row.entry, exportName: row.exportName, precision: row.precision, count: row.count, samples: row.samples })),
      };
    }));

  // ---- §2.5.8 change notices ----

  fastify.get("/api/projects/:projectId/profile/notices", async (request, reply) =>
    guard(reply, async () => {
      const projectId = Number(parseProjectId((request.params as { projectId?: string }).projectId));
      const viewer = await authorize(request, String(projectId), false);
      const access = viewer.all || !viewer.user || !deps.viewerAccess ? { memberIds: new Set<number>(), external: false } : await deps.viewerAccess(viewer.user);
      const own = await store.listChangeNotices({ providerProjectIds: [projectId] });
      const dependencies = await store.listProjectDependencies({ consumerProjectId: projectId });
      const upstream = [...new Set(dependencies.map((dep) => dep.providerProjectId))];
      const scans = new Map((await store.listDependencyScanProjects({ projectIds: upstream })).map((scan) => [scan.projectId, scan]));
      const since = new Date((deps.now?.() ?? new Date()).getTime() - NOTICE_MAX_AGE_DAYS * 24 * 60 * 60 * 1000).toISOString();
      // Only notices of the packages this project depends on, the latest per MR and package.
      // Withdrawn notices count when picking the latest revision (withdrawing it restores no older one), then are left out.
      const inbox = upstream.length === 0 ? [] : latestNotices((await store.listChangeNotices({ providerProjectIds: upstream, statuses: ["published", "withdrawn"] }))
        .filter((notice) => (notice.publishedAt ?? "") >= since)
        .filter((notice) => dependencies.some((dep) => dep.providerProjectId === notice.providerProjectId && (dep.packageName === notice.packageName || dep.packageName === notice.goModule))))
        .filter((notice) => notice.status === "published")
        .map((notice) => {
          const scan = scans.get(notice.providerProjectId);
          // The notice is written for downstream readers; the provider's path, id and MR follow rule A.
          const readable = Boolean(scan && viewerCanRead(scan, { all: viewer.all, ...access }));
          // `changeId` holds the provider's API root path and only serves its own edits.
          const items = notice.items.map(({ changeId: _changeId, ...item }) => item);
          return readable
            ? { ...notice, items, providerPath: scan!.pathWithNamespace }
            : { ...notice, items, providerProjectId: null, mergeRequestIid: null, exportChangeSetId: null, taskId: null, providerPath: null };
        });
      const sets = await store.listExportChangeSets({ projectId });
      // Newest first from the store: each MR's latest analysis is the one kept.
      const candidates = [...new Map([...sets].reverse().filter((set) => set.mergeRequestIid !== null).map((set) => [set.mergeRequestIid!, set])).values()]
        .map((set) => ({ mergeRequestIid: set.mergeRequestIid!, computedAt: set.computedAt, changes: set.items.filter((item) => (set.impact[item.changeId]?.projects ?? 0) > 0).length }))
        .filter((entry) => entry.changes > 0);
      return { own, inbox, generatable: candidates, canEdit: viewer.maintainer };
    }));

  fastify.post("/api/projects/:projectId/profile/notices", async (request, reply) =>
    guard(reply, async () => {
      const projectId = Number(parseProjectId((request.params as { projectId?: string }).projectId));
      const caller = await authorize(request, String(projectId), true);
      const iid = Number((request.body as { mergeRequestIid?: unknown } | undefined)?.mergeRequestIid);
      if (!Number.isInteger(iid) || iid <= 0) throw new ScopeGateError(400, "mergeRequestIid 必须是正整数", "invalid_request");
      if (!deps.tasks || !deps.gitlab?.getProject) throw new ScopeGateError(503, "变更须知未启用", "unavailable");
      // Only a merged MR's changes reach downstream.
      if (deps.gitlab.getMergeRequest) {
        const mr = await deps.gitlab.getMergeRequest(projectId, iid);
        if (mr.state !== "merged") throw new ScopeGateError(409, "这个 MR 还没有合入，合入后才能生成须知", "not_merged");
      }
      const project = await deps.gitlab.getProject(projectId);
      const result = await enqueueChangeNotice(
        { store, tasks: deps.tasks, defaultAgent: config.defaultAgent },
        {
          project: { id: project.id, pathWithNamespace: project.path_with_namespace, ...(project.web_url ? { webUrl: project.web_url } : {}) },
          mergeRequestIid: iid,
          now: deps.now?.() ?? new Date(),
          manual: { ...(caller.user ? { actor: actorIdentityFromOAuth(caller.user, config.gitlabUrl) } : {}) },
        },
      );
      if (result.status === "skipped") throw new ScopeGateError(409, "这个 MR 没有被下游使用的接口变化，无须生成须知", "no_impact");
      // Phase 2 2.0 E2b-2: the routed runner environment does not support it; no task, the reason goes back.
      if (result.status === "refused") throw new ScopeGateError(409, result.reason, "runner_environment_unsupported");
      await audit(caller, "profile_notice_generate", projectId, result.status, `!${iid}`);
      return reply.code(result.status === "queued" ? 202 : 200).send({ taskId: result.task.id, created: result.status === "queued" });
    }));

  fastify.patch("/api/projects/:projectId/profile/notices/:noticeId", async (request, reply) =>
    guard(reply, async () => {
      const params = request.params as { projectId?: string; noticeId?: string };
      const projectId = Number(parseProjectId(params.projectId));
      const caller = await authorize(request, String(projectId), true);
      const notice = params.noticeId ? await store.getChangeNotice(params.noticeId) : undefined;
      if (!notice || notice.providerProjectId !== projectId) throw new ScopeGateError(404, "没有这条变更须知", "not_found");
      const patch = parseNoticePatch(request.body, notice);
      const now = (deps.now?.() ?? new Date()).toISOString();
      const userId = caller.user?.id ?? null;
      const next = patch.status === "published"
        ? { ...patch.edits, status: "published" as const, publishedAt: now, confirmedByUserId: userId, ...(Object.keys(patch.edits).length ? { editedByUserId: userId } : {}) }
        : patch.status === "withdrawn"
          ? { status: "withdrawn" as const, withdrawnAt: now }
          : { ...patch.edits, editedByUserId: userId };
      // The revision the maintainer reviewed: a draft regenerated since is not published or edited unseen.
      const expectedUpdatedAt = (request.body as { expectedUpdatedAt?: unknown } | undefined)?.expectedUpdatedAt;
      if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== notice.updatedAt) throw new ScopeGateError(409, "草稿已被重新生成或修改，请刷新后确认", "conflict");
      const updated = await store.updateChangeNotice(notice.id, notice.status, next, typeof expectedUpdatedAt === "string" ? expectedUpdatedAt : undefined);
      if (!updated) throw new ScopeGateError(409, "这条须知刚被别人改过，请刷新后重试", "conflict");
      const action = patch.status === "published" ? "profile_notice_publish" : patch.status === "withdrawn" ? "profile_notice_withdraw" : "profile_notice_update";
      await audit(caller, action, projectId, "ok", `!${notice.mergeRequestIid}`);
      return updated;
    }));

  fastify.post("/api/projects/:projectId/profile/dependencies/scan", async (request, reply) =>
    guard(reply, async () => {
      const projectId = Number(parseProjectId((request.params as { projectId?: string }).projectId));
      const viewer = await authorize(request, String(projectId), true);
      if (!deps.tasks || !deps.gitlab?.getProject) throw new ScopeGateError(503, "依赖扫描未启用", "unavailable");
      // §2.7.4: a project outside the integrated ones is only scanned as someone's upstream, in the daily sweep.
      if (!(await store.listIntegratedProjectIds()).includes(projectId)) {
        throw new ScopeGateError(409, "该项目未集成，依赖只在每日巡扫时作为上游更新", "not_integrated");
      }
      const project = await deps.gitlab.getProject(projectId);
      const { task, created } = await enqueueDependencyScan(
        { store, tasks: deps.tasks, defaultAgent: config.defaultAgent },
        {
          project: {
            id: project.id,
            pathWithNamespace: project.path_with_namespace,
            ...(project.web_url ? { webUrl: project.web_url } : {}),
            ...(project.default_branch ? { defaultBranch: project.default_branch } : {}),
          },
          payload: { kind: "manifest", force: true },
          now: deps.now?.() ?? new Date(),
          ...(viewer.user ? { actor: actorIdentityFromOAuth(viewer.user, config.gitlabUrl) } : {}),
        },
      );
      await store.createAuditEvent({
        ...(viewer.user ? { actor: actorIdentityFromOAuth(viewer.user, config.gitlabUrl) } : {}),
        action: "profile_dependency_scan",
        source: "console",
        result: created ? "queued" : "already_queued",
        projectId,
        ...(viewer.asSystemManager ? { detail: SYSTEM_MANAGER_AUDIT_DETAIL } : {}),
      }).catch(() => undefined);
      return reply.code(created ? 202 : 200).send({ taskId: task.id, created });
    }));
}

/**
 * §2.5.6: the review view's risk entry, expanded — per visible downstream
 * project its references and up to 5 sample places; the rest as a count.
 */
export async function upstreamImpactDetail(
  store: ProjectDependencyRoutesDeps["store"],
  input: { projectId: number; changeSetId: string; changeIds?: readonly string[] },
  viewer: Viewer,
  /**
   * The project's visibility as GitLab reports it now. Samples are code paths,
   * so a project readable only through its scan-time visibility is checked
   * again before they are shown; when the check fails it is hidden.
   */
  currentAccess?: (projectId: number) => Promise<Pick<DependencyScanProjectRecord, "visibility" | "repositoryAccess">>,
  /**
   * Whether the viewer can read the project's code now, asked of GitLab with
   * the viewer's own token. The member set is cached for minutes: a project
   * readable only through membership is checked again before its paths are
   * shown, and hidden when the check fails or cannot answer.
   */
  memberCheck?: (projectId: number) => Promise<boolean>,
): Promise<{
  items: Array<{ changeId: string; exportName: string; change: string; effect: string }>;
  projects: Array<{ projectId: number; path: string; visibility: string; language: "ts" | "go"; references: number; samples: Array<{ exportName: string; path: string; line: number }> }>;
  hidden: { projects: number; references: number };
} | undefined> {
  const set = await store.getExportChangeSet({ id: input.changeSetId });
  if (!set || set.projectId !== input.projectId) return undefined;
  const wanted = input.changeIds ? new Set(input.changeIds) : undefined;
  const items = set.items.filter((item) => (!wanted || wanted.has(item.changeId)) && (set.impact[item.changeId]?.projects ?? 0) > 0);
  const roots = await store.listApiSchemaRoots({ projectId: set.projectId });
  const packages = [...new Set(roots.flatMap((root) => [...root.npmPackages, ...(root.goModule ? [root.goModule] : [])]))];
  const usage = (await Promise.all(packages.map((packageName) => store.listDependencySymbolUsage({ packageName })))).flat();
  const scans = new Map((await store.listDependencyScanProjects()).map((scan) => [scan.projectId, scan]));
  // The summary's own filters (provider, root packages, version, generated file), so an expanded
  // entry shows the rows its counts came from.
  const dependentsOf = new Map<string, Set<string>>();
  for (const root of roots) {
    const providers = [root.projectId, ...root.mirrorProjectIds];
    dependentsOf.set(root.rootPath, providerDependents(root, (await Promise.all(providers.map((providerProjectId) => store.listProjectDependencies({ providerProjectId })))).flat()));
  }
  const rootOf = (file: string) =>
    roots
      .filter((root) => !root.rootPath || file === root.rootPath || file.startsWith(`${root.rootPath}/`))
      .sort((a, b) => b.rootPath.length - a.rootPath.length)[0];
  const perProject = new Map<number, { references: number; go: boolean; samples: Array<{ exportName: string; path: string; line: number }>; rows: Set<string> }>();
  for (const item of items) {
    const impact = set.impact[item.changeId];
    const root = rootOf(item.declPath);
    if (!impact || !root) continue;
    const change = { file: item.declPath, schemaRef: item.schemaRef ?? "", change: item.change, ...(item.generatedNames ? { names: item.generatedNames } : {}) };
    const dependents = dependentsOf.get(root.rootPath) ?? new Set<string>();
    for (const consumer of impact.consumers) {
      const entry = perProject.get(consumer) ?? { references: 0, go: impact.goConsumers.includes(consumer), samples: [], rows: new Set<string>() };
      for (const row of usage) {
        if (row.consumerProjectId !== consumer || !usageMatchesChange(change, root, dependents, row)) continue;
        // One row matched by two changes of one RPC is one set of references.
        const key = usageRowKey(row);
        if (entry.rows.has(key)) continue;
        entry.rows.add(key);
        entry.references += row.count;
        for (const sample of row.samples) if (entry.samples.length < 5) entry.samples.push({ exportName: row.exportName, ...sample });
      }
      perProject.set(consumer, entry);
    }
  }
  const projects: Array<{ projectId: number; path: string; visibility: string; language: "ts" | "go"; references: number; samples: Array<{ exportName: string; path: string; line: number }> }> = [];
  const hidden = { projects: 0, references: 0 };
  for (const [projectId, entry] of perProject) {
    const scan = scans.get(projectId);
    let readable = Boolean(scan && viewerCanRead(scan, viewer));
    if (scan && readable) readable = await readableNow(scan, viewer, currentAccess, memberCheck);
    if (!scan || !readable) {
      hidden.projects += 1;
      hidden.references += entry.references;
      continue;
    }
    projects.push({ projectId, path: scan.pathWithNamespace, visibility: scan.visibility, language: entry.go ? "go" : "ts", references: entry.references, samples: entry.samples });
  }
  projects.sort((a, b) => b.references - a.references || a.path.localeCompare(b.path));
  return {
    items: items.map((item) => ({ changeId: item.changeId, exportName: item.exportName, change: item.change, effect: item.effect })),
    projects,
    hidden,
  };
}

/**
 * Whether the viewer can read a project's code now (copilot !293, !295): code paths are shown only
 * after what GitLab says now, not the scan-time visibility or the cached member set. Visibility
 * first; where only membership grants access, it is confirmed with the viewer's own token.
 */
export async function readableNow(
  scan: Pick<DependencyScanProjectRecord, "projectId" | "visibility" | "repositoryAccess">,
  viewer: Viewer,
  currentAccess?: (projectId: number) => Promise<Pick<DependencyScanProjectRecord, "visibility" | "repositoryAccess">>,
  memberCheck?: (projectId: number) => Promise<boolean>,
): Promise<boolean> {
  if (viewer.all) return true;
  if (!viewerCanRead(scan, viewer)) return false;
  let current: Pick<DependencyScanProjectRecord, "projectId" | "visibility" | "repositoryAccess"> | undefined = scan;
  if (currentAccess) current = await currentAccess(scan.projectId).then((now) => ({ ...scan, ...now })).catch(() => undefined);
  // Repository turned off: no code is readable, whatever the membership.
  if (!current || current.repositoryAccess === "disabled") return false;
  if (viewerCanRead(current, { ...viewer, memberIds: new Set() })) return true;
  if (memberCheck) return memberCheck(scan.projectId).catch(() => false);
  return viewerCanRead(current, viewer);
}

/** The page's data (§2.5.11), filtered by rule A. Exported for tests. */
export async function dependencyOverview(
  store: ProjectDependencyRoutesDeps["store"],
  projectId: number,
  viewer: Viewer,
): Promise<ProjectDependencyOverview> {
  const [self, scans, published, upstream, downstream, apiRoots, integrated] = await Promise.all([
    store.getDependencyScanProject(projectId),
    store.listDependencyScanProjects(),
    store.listProjectPackages({ projectId }),
    store.listProjectDependencies({ consumerProjectId: projectId }),
    store.listProjectDependencies({ providerProjectId: projectId }),
    store.listApiSchemaRoots({ projectId }),
    store.listIntegratedProjectIds(),
  ]);
  const scanOf = new Map(scans.map((scan) => [scan.projectId, scan]));
  const consumersOf = new Map<string, Set<number>>();
  for (const dep of downstream) {
    const key = `${dep.ecosystem}\t${dep.packageName}`;
    const set = consumersOf.get(key) ?? new Set<number>();
    set.add(dep.consumerProjectId);
    consumersOf.set(key, set);
  }
  const lastScannedAt = scans.reduce<string | null>((latest, scan) => (scan.manifestScannedAt && (!latest || scan.manifestScannedAt > latest) ? scan.manifestScannedAt : latest), null);

  const byConsumer = new Map<number, typeof downstream>();
  for (const dep of downstream) {
    const list = byConsumer.get(dep.consumerProjectId) ?? [];
    list.push(dep);
    byConsumer.set(dep.consumerProjectId, list);
  }
  const visibleDownstream: ProjectDependencyOverview["downstream"] = [];
  let hiddenDownstream = 0;
  for (const [consumerId, deps] of byConsumer) {
    const scan = scanOf.get(consumerId);
    if (!scan || !viewerCanRead(scan, viewer)) {
      hiddenDownstream += 1;
      continue;
    }
    visibleDownstream.push({
      projectId: consumerId,
      path: scan.pathWithNamespace,
      visibility: scan.visibility,
      packages: [...new Set(deps.map((dep) => dep.packageName))],
      versionSpecs: [...new Set(deps.map((dep) => dep.versionSpec))],
      scannedAt: scan.manifestScannedAt,
    });
  }
  visibleDownstream.sort((a, b) => a.path.localeCompare(b.path));

  return {
    projectId,
    scan: {
      integrated: integrated.includes(projectId),
      projects: scans.length,
      noAccess: scans.filter((scan) => scan.manifestStatus === "no_access").length,
      lastScannedAt,
      status: self?.manifestStatus ?? null,
    },
    apiRoots,
    published: published.map((pkg) => {
      // A mirror's source is another project: its id only for viewers who may see it.
      const source = pkg.sourceProjectId === null ? undefined : scanOf.get(pkg.sourceProjectId);
      const sourceVisible = pkg.sourceProjectId === null || Boolean(source && viewerCanRead(source, viewer));
      return { ...pkg, sourceProjectId: sourceVisible ? pkg.sourceProjectId : null, consumers: consumersOf.get(`${pkg.ecosystem}\t${pkg.packageName}`)?.size ?? 0 };
    }),
    upstream: upstream.map((dependency) => {
      const provider = scanOf.get(dependency.providerProjectId);
      const visible = provider && viewerCanRead(provider, viewer);
      return {
        dependency: { ...dependency, providerProjectId: visible ? dependency.providerProjectId : null },
        providerPath: visible ? provider.pathWithNamespace : null,
        providerVisibility: visible ? provider.visibility : null,
      };
    }),
    downstream: visibleDownstream,
    hiddenDownstream,
  };
}

async function guard<T>(reply: FastifyReply, run: () => Promise<T>): Promise<T | FastifyReply> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ScopeGateError) return reply.code(error.statusCode).send({ error: error.message, code: error.code });
    throw error;
  }
}

const NOTICE_TEXT_MAX = 400;

/**
 * A maintainer's edit (§2.5.8): the summary, the version, each item's
 * `wire` / `upgrade` / examples, removing items; and the status move
 * draft → published → withdrawn (a published notice is no longer edited, only withdrawn).
 */
export function parseNoticePatch(
  body: unknown,
  notice: ChangeNoticeRecord,
): { edits: { summary?: string; version?: string | null; items?: ChangeNoticeItem[] }; status?: "published" | "withdrawn" } {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new ScopeGateError(400, "请求体必须是对象", "invalid_request");
  const input = body as { summary?: unknown; version?: unknown; items?: unknown; status?: unknown };
  const status = input.status === undefined ? undefined : input.status;
  if (status !== undefined && status !== "published" && status !== "withdrawn") throw new ScopeGateError(400, "status 只能是 published 或 withdrawn", "invalid_request");
  if (status === "published" && notice.status !== "draft") throw new ScopeGateError(409, "只有草稿能发布", "conflict");
  if (status === "withdrawn" && notice.status !== "published") throw new ScopeGateError(409, "只有已发布的须知能撤回", "conflict");
  const editing = input.summary !== undefined || input.version !== undefined || input.items !== undefined;
  if (editing && notice.status !== "draft") throw new ScopeGateError(409, "已发布或已撤回的须知不能再编辑", "conflict");
  const edits: { summary?: string; version?: string | null; items?: ChangeNoticeItem[] } = {};
  if (input.summary !== undefined) {
    if (typeof input.summary !== "string" || !input.summary.trim() || input.summary.length > 200) throw new ScopeGateError(400, "摘要必填，最多 200 字", "invalid_request");
    edits.summary = input.summary.trim();
  }
  if (input.version !== undefined) {
    if (input.version !== null && (typeof input.version !== "string" || input.version.length > 64)) throw new ScopeGateError(400, "版本号最多 64 字", "invalid_request");
    edits.version = typeof input.version === "string" && input.version.trim() ? input.version.trim() : null;
  }
  if (input.items !== undefined) {
    if (!Array.isArray(input.items)) throw new ScopeGateError(400, "items 必须是数组", "invalid_request");
    // Matched by changeId: one RPC changed twice (signature and address) is two items.
    const byId = new Map(notice.items.filter((item) => item.changeId).map((item) => [item.changeId!, item]));
    const byName = new Map(notice.items.filter((item) => !item.changeId).map((item) => [item.exportName, item]));
    const used = new Set<ChangeNoticeItem>();
    edits.items = input.items.map((raw, index) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ScopeGateError(400, `items[${index}] 必须是对象`, "invalid_request");
      const value = raw as { changeId?: unknown; exportName?: unknown; wire?: unknown; upgrade?: unknown; examples?: unknown };
      const base = typeof value.changeId === "string" ? byId.get(value.changeId) : typeof value.exportName === "string" ? byName.get(value.exportName) : undefined;
      if (!base || used.has(base)) throw new ScopeGateError(400, `items[${index}] 只能编辑或删除已有条目，且每条只出现一次`, "invalid_request");
      used.add(base);
      const text = (field: unknown, label: string) => {
        if (field === undefined || field === null || field === "") return undefined;
        if (typeof field !== "string" || field.length > NOTICE_TEXT_MAX) throw new ScopeGateError(400, `${label}最多 ${NOTICE_TEXT_MAX} 字`, "invalid_request");
        return field.trim();
      };
      const wire = text(value.wire, "线上协议说明");
      const upgrade = text(value.upgrade, "客户端升级说明");
      const examples = value.examples && typeof value.examples === "object" ? (value.examples as { ts?: unknown; go?: unknown }) : undefined;
      const ts = typeof examples?.ts === "string" && examples.ts.trim() ? examples.ts.slice(0, 2000) : undefined;
      const go = typeof examples?.go === "string" && examples.go.trim() ? examples.go.slice(0, 2000) : undefined;
      const { wire: _w, upgrade: _u, examples: _e, ...rest } = base;
      return { ...rest, ...(wire ? { wire } : {}), ...(upgrade ? { upgrade } : {}), ...(ts || go ? { examples: { ...(ts ? { ts } : {}), ...(go ? { go } : {}) } } : {}) };
    });
    if (edits.items.length === 0) throw new ScopeGateError(400, "至少保留一个条目", "invalid_request");
  }
  return { edits, ...(status ? { status } : {}) };
}

