import { createHash } from "node:crypto";

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import { actorIdentityFromOAuth } from "../actor-identity.ts";
import type { AppConfig } from "../config.ts";
import { GENERIC_METHODOLOGY_BLOCKS } from "../prompt-methodology.ts";
import {
  PREVIEW_PLACEHOLDER,
  previewBindings,
  slotContractSummary,
  slotLayouts,
  type PreviewIntegration,
} from "../prompt-preview.ts";
import { SKILL_ROLES } from "../skill-roles.ts";
import { parseQualifiedSkill } from "../skills/package.ts";
import {
  describeSkillBindings,
  ownsSkillSource,
  normalizeSkillBinding,
  GROUP_PACKAGE_MANAGER_ACCESS,
  SkillRegistry,
  SkillRegistryError,
  type SkillActor,
  type SkillSourceReference,
} from "../skills/registry.ts";
import { skillBindingChainFrom } from "../skills/resolver.ts";
import { lintBindingRoles } from "../skills/slot-text-lint.ts";
import type { SkillStore } from "../skills/store.ts";
import {
  isSkillRef,
  marketplaceGroupKey,
  skillSourceScope,
  type SkillBindingInput,
  type SkillBindingScope,
  type SkillImportScope,
  type SkillSourceRecord,
} from "../skills/types.ts";
import type { AuditAction, TaskStore } from "../store.ts";
import { isUsernameInList } from "./credentials.ts";
import type { CredentialTargetsGitLab } from "./credential-targets.ts";
import type { ProjectConnectGitLab } from "./gitlab-project-connect.ts";
import { hasWriteScope, oauthUserFromRequest, type GitLabUserAuth } from "./gitlab-user-auth.ts";
import { parseGroupPath, parseProjectId, SCOPE_SETTINGS_ACCESS } from "./scope-gate.ts";

// AuditEvent requires a project id; zero denotes the service-wide registry.
const GLOBAL_SKILL_AUDIT_PROJECT_ID = 0;

export interface SkillRoutesDeps {
  registry: SkillRegistry;
  store: Pick<TaskStore, "createAuditEvent" | "getSkillSource" | "listSkillBindings" | "putSkillBinding">;
  config: Pick<AppConfig, "gitlabUrl" | "agentAuthManagerUsers"> & Partial<Pick<AppConfig, "integrationParamPrefixes" | "seleniumRemoteUrl">>;
  /**
   * Reads the manifest of a pinned version when locking a binding's
   * dependencies; the binding preview also checks a version is published.
   */
  skillStore?: Pick<SkillStore, "readVersionManifest"> & Partial<Pick<SkillStore, "versionPath" | "hasVersion" | "readVersionSkillFile">>;
  userAuth: Pick<GitLabUserAuth, "enabled" | "projectAccessLevel" | "groupAccessLevel">;
  gitlabUserClientFactory?: (token: string) => Pick<ProjectConnectGitLab, "listMemberProjects"> & Pick<CredentialTargetsGitLab, "listMemberGroups">;
  /**
   * The project's `path_with_namespace`, read with the signed-in user's own
   * GitLab token. The inherited view's group chain comes from here, never
   * from the client, so a project's Developer cannot read another group.
   */
  projectPath?: (user: NonNullable<ReturnType<typeof oauthUserFromRequest>>, projectId: string) => Promise<string>;
}

export function registerSkillRoutes(fastify: FastifyInstance, deps: SkillRoutesDeps): void {
  const { registry, config, userAuth } = deps;

  /**
   * Skill packages are per-user by design (personal packages, imports), so the
   * whole API requires GitLab OAuth; an open console has no identity to own one.
   */
  const actorFor = (request: FastifyRequest, options: { write: boolean }): SkillActor => {
    if (!userAuth.enabled) {
      throw new SkillRegistryError(503, "技能包管理需要配置 GitLab OAuth", "oauth_required");
    }
    const user = oauthUserFromRequest(request);
    if (!user) throw new SkillRegistryError(401, "需要 GitLab 登录", "unauthorized");
    if (options.write && !hasWriteScope(user)) {
      throw new SkillRegistryError(403, "需要 GitLab 写权限授权", "forbidden");
    }
    // One request may ask about the same group several times (listing many
    // of its packages); GitLab is asked once per group per request.
    const levels = new Map<string, Promise<number | "unavailable">>();
    return {
      userId: user.id,
      username: user.username,
      // System admins are the deployment's AGENT_AUTH_MANAGER_USERS; an empty
      // list leaves global packages and system bindings read-only.
      isAdmin: isUsernameInList(user.username, config.agentAuthManagerUsers),
      groupAccessLevel: (groupPath) => {
        const key = groupPath.toLowerCase();
        let level = levels.get(key);
        if (!level) {
          level = userAuth.groupAccessLevel(user, groupPath).catch(() => "unavailable" as const);
          levels.set(key, level);
        }
        return level;
      },
    };
  };

  const publicSource = async (source: SkillSourceRecord, actor: SkillActor) =>
    publicSourceView(source, await registry.canManage(actor, source));

  const audit = async (
    request: FastifyRequest,
    action: Extract<AuditAction, `skill_${string}`>,
    name: string,
    detail?: string,
  ): Promise<void> => {
    const user = oauthUserFromRequest(request);
    if (!user) return;
    await deps.store.createAuditEvent({
      actor: actorIdentityFromOAuth(user, config.gitlabUrl),
      action,
      source: "console",
      result: "authorized",
      projectId: GLOBAL_SKILL_AUDIT_PROJECT_ID,
      artifactId: name.slice(0, 128),
      ...(detail ? { detail: detail.slice(0, 500) } : {}),
    });
  };

  /** Import scopes require Developer on the project / group, same as other scope settings. */
  const importScopeFor = async (request: FastifyRequest): Promise<SkillImportScope> => {
    const user = oauthUserFromRequest(request)!;
    const params = request.params as { scopeKind?: string; scopeRef?: string };
    if (params.scopeKind === "user") {
      return { scopeKind: "user", scopeRef: String(user.id) };
    }
    const level = params.scopeKind === "project"
      ? await userAuth.projectAccessLevel(user, parseProjectId(params.scopeRef))
      : params.scopeKind === "group"
        ? await userAuth.groupAccessLevel(user, parseGroupPath(decodeURIComponent(params.scopeRef ?? "")))
        : undefined;
    if (level === undefined) throw new SkillRegistryError(400, "范围只能是 project、group 或 user", "invalid_request");
    if (level === "unavailable") throw new SkillRegistryError(503, "暂时无法向 GitLab 确认你的权限，请稍后重试", "access_check_unavailable");
    if (level < SCOPE_SETTINGS_ACCESS) throw new SkillRegistryError(403, "需要该范围的 Developer 及以上权限", "forbidden");
    return params.scopeKind === "project"
      ? { scopeKind: "project", scopeRef: parseProjectId(params.scopeRef) }
      : { scopeKind: "group", scopeRef: parseGroupPath(decodeURIComponent(params.scopeRef ?? "")) };
  };

  /**
   * Splits binding references into those the caller may read — Developer on
   * the project / group, the system layer for every signed-in user, all of
   * them for an admin — and a count of the rest. Used wherever references go
   * back to a client (where bound, the purge refusal and result), so a
   * package's owner never learns which private scopes bind it.
   */
  const readableOnly = async <T extends SkillBindingScope>(
    request: FastifyRequest,
    actor: SkillActor,
    references: readonly T[],
  ): Promise<{ readable: T[]; hiddenCount: number }> => {
    const user = oauthUserFromRequest(request)!;
    const readable: T[] = [];
    let hiddenCount = 0;
    for (const reference of references) {
      let allowed = actor.isAdmin || reference.scopeKind === "system";
      if (!allowed) {
        const level = reference.scopeKind === "project"
          ? await userAuth.projectAccessLevel(user, reference.scopeRef!).catch(() => "unavailable" as const)
          : await actor.groupAccessLevel!(reference.scopeRef!);
        allowed = level !== "unavailable" && level >= SCOPE_SETTINGS_ACCESS;
      }
      if (allowed) readable.push(reference);
      else hiddenCount += 1;
    }
    return { readable, hiddenCount };
  };

  /**
   * Binding scope plus its resolution chain. Reading and writing a project or
   * group binding both need Developer, the bar of every other scope setting
   * (D19): Developers are the ones who run the scope's tasks. The system
   * scope is admin-only to write.
   */
  const bindingScopeFor = async (
    request: FastifyRequest,
    mode: "read" | "write",
    system: boolean,
  ): Promise<{
    scope: SkillBindingScope;
    chain: SkillBindingScope[];
    auditProjectId: number;
    canWrite: boolean;
    /** Project scope, read mode: the project's `path_with_namespace`, from GitLab. */
    projectPath?: string;
    /** Group scope only: may register and manage the group's packages (D14), which still needs Maintainer. */
    canManagePackages?: boolean;
  }> => {
    const actor = actorFor(request, { write: mode === "write" });
    const user = oauthUserFromRequest(request)!;
    const params = request.params as { scopeKind?: string; scopeRef?: string };
    const writeScope = hasWriteScope(user);
    if (system) {
      if (mode === "write" && !actor.isAdmin) throw new SkillRegistryError(403, "只有管理员可以修改系统层技能绑定", "forbidden");
      return {
        scope: { scopeKind: "system" },
        chain: [{ scopeKind: "system" }],
        auditProjectId: GLOBAL_SKILL_AUDIT_PROJECT_ID,
        canWrite: actor.isAdmin && writeScope,
      };
    }
    const checkLevel = (level: number | "unavailable"): number => {
      if (level === "unavailable") throw new SkillRegistryError(503, "暂时无法向 GitLab 确认你的权限，请稍后重试", "access_check_unavailable");
      if (level < SCOPE_SETTINGS_ACCESS) throw new SkillRegistryError(403, "需要该范围的 Developer 及以上权限", "forbidden");
      return level;
    };
    if (params.scopeKind === "project") {
      const projectId = parseProjectId(params.scopeRef);
      const level = checkLevel(await userAuth.projectAccessLevel(user, projectId));
      // Writes touch only the project row; the group chain matters for the
      // inherited view and is derived server-side from the project itself.
      let groupPath: string | undefined;
      let projectPath = "";
      if (mode === "read") {
        try {
          projectPath = await deps.projectPath?.(user, projectId) ?? "";
        } catch {
          projectPath = "";
        }
        if (!projectPath) throw new SkillRegistryError(503, "暂时无法读取项目所属群组，请稍后重试", "access_check_unavailable");
        groupPath = projectPath.includes("/") ? projectPath.slice(0, projectPath.lastIndexOf("/")) : undefined;
      }
      return {
        scope: { scopeKind: "project", scopeRef: projectId },
        chain: skillBindingChainFrom(projectId, groupPath),
        auditProjectId: Number(projectId),
        canWrite: writeScope && level >= SCOPE_SETTINGS_ACCESS,
        ...(projectPath ? { projectPath } : {}),
      };
    }
    if (params.scopeKind === "group") {
      const groupPath = parseGroupPath(decodeURIComponent(params.scopeRef ?? ""));
      const level = checkLevel(await userAuth.groupAccessLevel(user, groupPath));
      return {
        scope: { scopeKind: "group", scopeRef: groupPath },
        chain: skillBindingChainFrom(undefined, groupPath),
        auditProjectId: GLOBAL_SKILL_AUDIT_PROJECT_ID,
        canWrite: writeScope && level >= SCOPE_SETTINGS_ACCESS,
        canManagePackages: writeScope && (actor.isAdmin || level >= GROUP_PACKAGE_MANAGER_ACCESS),
      };
    }
    throw new SkillRegistryError(400, "范围只能是 project、group 或 system", "invalid_request");
  };

  const handle = (fn: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        return await fn(request, reply);
      } catch (error) {
        if (error instanceof SkillRegistryError) {
          return reply.code(error.statusCode).send({ ...error.details, code: error.code, message: error.message });
        }
        if (error instanceof Error && "statusCode" in error && typeof (error as { statusCode: unknown }).statusCode === "number") {
          const scoped = error as Error & { statusCode: number; code?: string };
          return reply.code(scoped.statusCode).send({ code: scoped.code ?? "invalid_request", message: scoped.message });
        }
        request.log.error({ error }, "skill package route failed");
        return reply.code(500).send({ code: "internal", message: "技能包操作失败" });
      }
    };

  fastify.get("/api/skills/v1/me", handle(async (request) => {
    const actor = actorFor(request, { write: false });
    return { username: actor.username, isAdmin: actor.isAdmin };
  }));

  fastify.get("/api/skills/v1/binding-attention", handle(async (request) => {
    const actor = actorFor(request, { write: true });
    const user = oauthUserFromRequest(request)!;
    const { projectId } = request.query as { projectId?: string };
    const scopes: Array<SkillBindingScope & { label: string }> = [];
    let truncated = false;
    if (projectId !== undefined) {
      const ref = parseProjectId(projectId);
      const level = await userAuth.projectAccessLevel(user, ref);
      if (level === "unavailable") throw new SkillRegistryError(503, "暂时无法向 GitLab 确认你的权限，请稍后重试", "access_check_unavailable");
      if (level < SCOPE_SETTINGS_ACCESS) throw new SkillRegistryError(403, "需要该范围的 Developer 及以上权限", "forbidden");
      scopes.push({ scopeKind: "project", scopeRef: ref, label: `项目 #${ref}` });
    } else {
      const gitlab = deps.gitlabUserClientFactory?.(user.accessToken);
      if (!gitlab) throw new SkillRegistryError(503, "暂时无法读取可修改的技能绑定", "access_check_unavailable");
      const options = { minAccessLevel: SCOPE_SETTINGS_ACCESS, maxPages: 5 };
      const [projects, groups] = await Promise.all([
        gitlab.listMemberProjects({ ...options, archived: false }),
        gitlab.listMemberGroups(options),
      ]).catch(() => {
        throw new SkillRegistryError(503, "暂时无法读取可修改的技能绑定", "access_check_unavailable");
      });
      truncated = projects.truncated || groups.truncated;
      for (const project of projects.items) {
        scopes.push({ scopeKind: "project", scopeRef: String(project.id), label: project.path_with_namespace });
      }
      for (const group of groups.items) {
        scopes.push({ scopeKind: "group", scopeRef: group.full_path, label: group.full_path });
      }
      if (actor.isAdmin) scopes.push({ scopeKind: "system", label: "系统" });
    }

    const scopeKey = ({ scopeKind, scopeRef }: SkillBindingScope) => `${scopeKind}:${scopeRef ?? ""}`;
    const labels = new Map(scopes.map((scope) => [scopeKey(scope), scope.label]));
    const bindings = await deps.store.listSkillBindings(scopes);
    const sources = new Map<string, SkillSourceRecord | undefined>();
    const items = [];
    for (const binding of bindings) {
      for (const { id: slot } of SKILL_ROLES) {
        const ref = binding.roles[slot];
        if (!isSkillRef(ref) || !ref.pinnedSha) continue;
        const parsed = parseQualifiedSkill(ref.skill);
        if (!parsed) continue;
        if (!sources.has(parsed.packageName)) sources.set(parsed.packageName, await deps.store.getSkillSource(parsed.packageName));
        const source = sources.get(parsed.packageName);
        if (!source?.currentSha || source.currentSha === ref.pinnedSha || source.status === "delisted"
          || (ref.incarnation !== undefined && ref.incarnation !== source.incarnation)
          || !source.manifest?.skills.some((skill) => skill.name === parsed.skill)) continue;
        const scope = binding.scopeKind === "system"
          ? { kind: "system" as const }
          : { kind: binding.scopeKind, ref: binding.scopeRef! };
        items.push({
          scope, label: labels.get(scopeKey(binding)), slot, skill: ref.skill,
          version: source.currentSha, mine: binding.updatedByUserId === actor.userId,
        });
      }
    }
    return { items, truncated };
  }));

  /**
   * Default list: global + mine + my imports + group packages of groups I
   * belong to. With a scope: global + mine + packages imported into the scope
   * chain + group packages owned by any group in that chain.
   */
  fastify.get("/api/skills/v1/sources", handle(async (request) => {
    const actor = actorFor(request, { write: false });
    // `?projectId=` / `?groupPath=` add that scope's imports (and, for a
    // project, its parent groups'), each access-checked; the project's groups
    // come from GitLab, not the client.
    const query = request.query as { projectId?: string; groupPath?: string; deleted?: string };
    if (query.deleted === "1") {
      // Soft-deleted packages the caller manages: still reserving their names
      // and purgeable from the packages page.
      const deleted = await registry.listDeleted(actor);
      return { sources: deleted.map((source) => publicSourceView(source, true)) };
    }
    const scopes: SkillImportScope[] = [{ scopeKind: "user", scopeRef: String(actor.userId) }];
    if (query.projectId || query.groupPath) {
      const user = oauthUserFromRequest(request)!;
      const assertReadable = (level: number | "unavailable") => {
        if (level === "unavailable") throw new SkillRegistryError(503, "暂时无法向 GitLab 确认你的权限，请稍后重试", "access_check_unavailable");
        if (level < SCOPE_SETTINGS_ACCESS) throw new SkillRegistryError(403, "需要该范围的 Developer 及以上权限", "forbidden");
      };
      let groupPath: string | undefined;
      if (query.projectId) {
        const projectId = parseProjectId(query.projectId);
        assertReadable(await userAuth.projectAccessLevel(user, projectId));
        scopes.push({ scopeKind: "project", scopeRef: projectId });
        const projectPath = await deps.projectPath?.(user, projectId).catch(() => "") ?? "";
        groupPath = projectPath.includes("/") ? projectPath.slice(0, projectPath.lastIndexOf("/")) : undefined;
      } else {
        groupPath = parseGroupPath(query.groupPath!);
        assertReadable(await userAuth.groupAccessLevel(user, groupPath));
      }
      for (const scope of skillBindingChainFrom(undefined, groupPath)) {
        if (scope.scopeKind === "group" && scope.scopeRef) scopes.push({ scopeKind: "group", scopeRef: scope.scopeRef });
      }
    }
    const sources = await registry.listVisible(actor, scopes, { memberGroups: !query.projectId && !query.groupPath });
    const counts = await registry.referenceCounts();
    return {
      sources: await Promise.all(sources.map(async (source) => ({
        ...await publicSource(source, actor),
        referenceCount: counts.get(source.name)?.scopes ?? 0,
        outdatedPinCount: counts.get(source.name)?.outdatedPins ?? 0,
      }))),
    };
  }));

  fastify.get("/api/skills/v1/search", handle(async (request) => {
    const actor = actorFor(request, { write: false });
    const query = request.query as { q?: string; limit?: string };
    const hits = await registry.search(query.q ?? "", {
      ...(query.limit ? { limit: Number(query.limit) } : {}),
    });
    return {
      hits: hits.map((hit) => ({
        packageName: hit.source.name,
        owner: hit.source.owner,
        scope: skillSourceScope(hit.source),
        ownerGroupPath: hit.source.ownerGroupPath ?? null,
        skill: hit.skill,
        qualifiedName: `${hit.source.name}:${hit.skill.name}`,
        currentSha: hit.source.currentSha ?? null,
        mine: ownsSkillSource(actor, hit.source),
      })),
    };
  }));

  fastify.get("/api/skills/v1/sources/:name", handle(async (request) => {
    const actor = actorFor(request, { write: false });
    return await publicSource(await registry.get((request.params as { name: string }).name), actor);
  }));

  // The catalog exposes metadata to signed-in users. A Git or directory
  // snapshot can have been fetched with an owner or bot credential.
  fastify.get("/api/skills/v1/sources/:name/skills/:skill", handle(async (request, reply) => {
    const actor = actorFor(request, { write: false });
    const { name, skill } = request.params as { name: string; skill: string };
    const { version } = request.query as { version?: string };
    const source = await registry.get(name);
    if (source.kind !== "npm" && !await registry.canManage(actor, source)) {
      throw new SkillRegistryError(403, "只有技能包管理者可以查看已同步的正文", "forbidden");
    }
    if (!source.currentSha || !source.manifest?.skills.some((entry) => entry.name === skill)) {
      throw new SkillRegistryError(404, "当前版本没有这个技能", "not_found");
    }
    if (version !== source.currentSha) {
      throw new SkillRegistryError(409, "技能包版本已更新，请刷新包详情", "skill_version_changed");
    }
    const content = await deps.skillStore?.readVersionSkillFile?.(source.name, source.currentSha, skill);
    if (content === undefined) {
      throw new SkillRegistryError(404, "技能正文快照不可用，请同步技能包", "not_found");
    }
    reply.header("cache-control", "private, no-store");
    return { content };
  }));

  /**
   * Where a package is bound (redesign brief B2): the binding rows that name
   * it, entry by entry, limited to the scopes the caller may read (Developer
   * on the project / group; the system layer for everyone signed in; all of
   * them for an admin). The rest are only counted in `hiddenCount`.
   */
  fastify.get("/api/skills/v1/sources/:name/references", handle(async (request) => {
    const actor = actorFor(request, { write: false });
    const source = await registry.get((request.params as { name: string }).name);
    const user = oauthUserFromRequest(request)!;
    const { readable: readableRefs, hiddenCount } = await readableOnly(request, actor, await registry.referenceDetails([source.name]));
    const visible = [];
    for (const reference of readableRefs) {
      const projectPath = reference.scopeKind === "project"
        ? await deps.projectPath?.(user, reference.scopeRef!).catch(() => "") ?? ""
        : "";
      visible.push({ ...reference, ...(projectPath ? { projectPath } : {}) });
    }
    return { name: source.name, currentSha: source.currentSha ?? null, references: visible, hiddenCount };
  }));

  /**
   * Registration preview (redesign brief B1): same body, rights and fetch as
   * registering, but nothing is written. `name` is optional (a package name,
   * or a marketplace's prefix); one is suggested from the source when absent.
   */
  fastify.post("/api/skills/v1/sources/inspect", handle(async (request) => {
    const actor = actorFor(request, { write: true });
    const body = objectBody(request.body);
    const scope = body.scope === "global" || body.scope === "personal" || body.scope === "group" ? body.scope : undefined;
    const kind = body.kind === "git" || body.kind === "dir" || body.kind === "npm" ? body.kind : undefined;
    if (!scope || !kind || typeof body.location !== "string") {
      throw new SkillRegistryError(400, "需要 scope（global|personal|group）、kind（git|npm|dir）和 location", "invalid_request");
    }
    if (scope === "group" && typeof body.groupPath !== "string") {
      throw new SkillRegistryError(400, "登记 group 技能包需要 groupPath", "invalid_request");
    }
    return await registry.inspect(actor, {
      ...(typeof body.name === "string" && body.name.trim() ? { name: body.name } : {}),
      scope,
      ...(scope === "group" ? { groupPath: parseGroupPath(String(body.groupPath)) } : {}),
      kind,
      location: body.location,
      ...(typeof body.ref === "string" ? { ref: body.ref } : {}),
      ...(typeof body.subdir === "string" ? { subdir: body.subdir } : {}),
    });
  }));

  fastify.post("/api/skills/v1/sources", handle(async (request, reply) => {
    const actor = actorFor(request, { write: true });
    const body = objectBody(request.body);
    const scope = body.scope === "global" || body.scope === "personal" || body.scope === "group" ? body.scope : undefined;
    const kind = body.kind === "git" || body.kind === "dir" || body.kind === "npm" ? body.kind : undefined;
    if (!scope || !kind || typeof body.name !== "string" || typeof body.location !== "string") {
      throw new SkillRegistryError(400, "需要 name、scope（global|personal|group）、kind（git|npm|dir）和 location", "invalid_request");
    }
    if (scope === "group" && typeof body.groupPath !== "string") {
      throw new SkillRegistryError(400, "登记 group 技能包需要 groupPath", "invalid_request");
    }
    const registered = await registry.register(actor, {
      name: body.name,
      scope,
      ...(scope === "group" ? { groupPath: parseGroupPath(String(body.groupPath)) } : {}),
      kind,
      location: body.location,
      ...(typeof body.ref === "string" ? { ref: body.ref } : {}),
      ...(typeof body.subdir === "string" ? { subdir: body.subdir } : {}),
      ...(typeof body.description === "string" ? { description: body.description } : {}),
    });
    const owner = `${scope}${registered.ownerGroupPath ? `:${registered.ownerGroupPath}` : ""}`;
    if (registered.marketplace) {
      // One registration, one package per plugin (D18).
      const { marketplaceName, prefix, sources, warnings } = registered.marketplace;
      for (const source of sources) {
        await audit(request, "skill_source_create", source.name, `${owner} ${kind} ${source.location} marketplace:${marketplaceName}`);
      }
      return reply.code(201).send({
        marketplace: { name: marketplaceName, prefix, warnings },
        sources: await Promise.all(sources.map((source) => publicSource(source, actor))),
      });
    }
    await audit(request, "skill_source_create", registered.name, `${owner} ${kind} ${registered.location}`);
    return reply.code(201).send(await publicSource(registered, actor));
  }));

  fastify.patch("/api/skills/v1/sources/:name", handle(async (request) => {
    const actor = actorFor(request, { write: true });
    const name = (request.params as { name: string }).name;
    const body = objectBody(request.body);
    const source = await registry.update(actor, name, {
      ...(typeof body.location === "string" ? { location: body.location } : {}),
      ...(typeof body.ref === "string" || body.ref === null ? { ref: body.ref as string | null } : {}),
      ...(typeof body.subdir === "string" || body.subdir === null ? { subdir: body.subdir as string | null } : {}),
      ...(typeof body.description === "string" || body.description === null ? { description: body.description as string | null } : {}),
    });
    await audit(request, "skill_source_update", name);
    return await publicSource(source, actor);
  }));

  fastify.post("/api/skills/v1/sources/:name/sync", handle(async (request) => {
    const actor = actorFor(request, { write: true });
    const name = (request.params as { name: string }).name;
    const synced = await registry.sync(actor, name);
    const summary = synced.marketplaceSync;
    await audit(request, "skill_source_sync", name, summary
      ? `marketplace:${summary.marketplaceName} synced=${summary.synced.length} added=${summary.added.join(",") || "-"} removed=${summary.removed.join(",") || "-"} failed=${summary.failed.map((entry) => entry.name).join(",") || "-"}`
      : undefined);
    return { ...(await publicSource(synced, actor)), ...(summary ? { marketplaceSync: summary } : {}) };
  }));

  fastify.post("/api/skills/v1/sources/:name/delist", handle(async (request) => {
    const actor = actorFor(request, { write: true });
    const name = (request.params as { name: string }).name;
    const body = objectBody(request.body);
    const delisted = body.delisted !== false;
    const source = await registry.delist(actor, name, delisted);
    await audit(request, "skill_source_delist", name, delisted ? "delisted" : "relisted");
    return await publicSource(source, actor);
  }));

  fastify.delete("/api/skills/v1/sources/:name", handle(async (request) => {
    const actor = actorFor(request, { write: true });
    const name = (request.params as { name: string }).name;
    // `group=1` acts on a marketplace package's whole registration (D18).
    const query = request.query as { purge?: string; force?: string; group?: string };
    const group = query.group === "1";
    if (query.purge === "1") {
      const body = request.body && typeof request.body === "object" && !Array.isArray(request.body)
        ? request.body as Record<string, unknown>
        : {};
      const force = query.force === "1";
      let result;
      try {
        result = await registry.purge(actor, name, {
          ...(typeof body.confirmName === "string" ? { confirmName: body.confirmName } : {}),
          force,
          group,
        });
      } catch (error) {
        // The refusal lists only scopes the caller may read; the rest are counted.
        if (error instanceof SkillRegistryError && error.code === "referenced" && Array.isArray(error.details?.references)) {
          const { readable, hiddenCount } = await readableOnly(request, actor, error.details.references as SkillSourceReference[]);
          throw new SkillRegistryError(error.statusCode, error.message, error.code, { references: readable, hiddenCount });
        }
        throw error;
      }
      // The audit keeps every scope; the response only the readable ones.
      const scopes = result.references.map((ref) => `${ref.scopeKind}${ref.scopeRef ? `:${ref.scopeRef}` : ""}`);
      for (const purged of result.purged) {
        await audit(request, "skill_source_purged", purged.name, `force=${force} scopes=${scopes.join(",") || "-"}`);
      }
      const { readable, hiddenCount } = await readableOnly(request, actor, result.references);
      return { purged: result.purged.map((source) => source.name), references: readable, hiddenCount };
    }
    const deleted = await registry.remove(actor, name, { group });
    for (const source of deleted) await audit(request, "skill_source_delete", source.name);
    return {
      deleted: deleted[0] ? await publicSource(deleted[0], actor) : null,
      deletedNames: deleted.map((source) => source.name),
    };
  }));

  /**
   * The role slots as the console shows them: what each covers, the generic
   * methodology a bound skill or text replaces, the contract neither can
   * change, and each trigger's block list (slot-prompt-preview-plan §2.4).
   * The block lists and the contract are derived from the real prompts, so
   * they cannot drift from what tasks receive. Same bar as reading a binding:
   * a signed-in user.
   */
  fastify.get("/api/skills/v1/roles", handle(async (request) => {
    actorFor(request, { write: false });
    const layouts = slotLayouts();
    return {
      roles: SKILL_ROLES.map((role) => ({
        id: role.id,
        label: role.label,
        description: role.description,
        triggers: role.triggers,
        previewTrigger: role.previewTrigger,
        genericMethodology: role.genericMethodologyBlockIds
          .map((id) => GENERIC_METHODOLOGY_BLOCKS[id]?.() ?? "")
          .filter((text) => text !== "")
          .join("\n\n"),
        contract: slotContractSummary(layouts.get(role.id) ?? []),
        layouts: layouts.get(role.id) ?? [],
      })),
    };
  }));

  const bindingView = async (chain: SkillBindingScope[]) => {
    const view = await describeSkillBindings(deps.store, chain);
    return {
      own: view.own ? { roles: view.own.roles, extraSkills: view.own.extraSkills, updatedAt: view.own.updatedAt } : null,
      slots: view.slots,
      extraSkills: view.extraSkills,
      staleExtraSkills: view.staleExtraSkills,
    };
  };

  for (const [path, system] of [["/api/skills/v1/bindings/system", true], ["/api/skills/v1/bindings/:scopeKind/:scopeRef", false]] as const) {
    fastify.get(path, handle(async (request) => {
      const { chain, canWrite, canManagePackages } = await bindingScopeFor(request, "read", system);
      return { ...(await bindingView(chain)), canWrite, ...(canManagePackages !== undefined ? { canManagePackages } : {}) };
    }));

    fastify.put(path, handle(async (request) => {
      const { scope, chain, auditProjectId } = await bindingScopeFor(request, "write", system);
      const actor = actorFor(request, { write: true });
      const body = objectBody(request.body);
      const roles = body.roles && typeof body.roles === "object" && !Array.isArray(body.roles)
        ? body.roles as Record<string, unknown>
        : {};
      const extraSkills = Array.isArray(body.extraSkills) ? body.extraSkills : [];
      const [previous] = await deps.store.listSkillBindings([scope]);
      const normalized = await normalizeSkillBinding(deps.store, actor, { roles, extraSkills }, deps.skillStore, previous);
      await deps.store.putSkillBinding(scope, normalized, actor.userId);
      const lint = lintBindingRoles(normalized.roles);
      const user = oauthUserFromRequest(request);
      if (user) {
        await deps.store.createAuditEvent({
          actor: actorIdentityFromOAuth(user, config.gitlabUrl),
          action: "skill_binding_update",
          source: "console",
          result: "authorized",
          projectId: auditProjectId,
          detail: `${scope.scopeKind}${scope.scopeRef ? `:${scope.scopeRef}` : ""} ${JSON.stringify(auditRoles(normalized.roles))}`.slice(0, 500),
        });
      }
      // Contract-conflict hints never block a save (slot-prompt-preview-plan Q7).
      return { ...(await bindingView(chain)), lint };
    }));

    /**
     * The prompt each slot's tasks would get under this scope's binding — or
     * under an unsaved draft of it — built by the same assembly as a real
     * task from a placeholder sample task (slot-prompt-preview-plan §3).
     * Same bar as reading the binding; nothing is written or audited.
     */
    fastify.post(`${path}/preview`, handle(async (request) => {
      const { scope, chain, projectPath } = await bindingScopeFor(request, "read", system);
      const actor = actorFor(request, { write: false });
      const body = request.body === undefined || request.body === null ? {} : objectBody(request.body);
      const [saved] = await deps.store.listSkillBindings([scope]);
      let draft: SkillBindingInput | undefined;
      if (body.draft !== undefined && body.draft !== null) {
        const raw = objectBody(body.draft);
        const roles = raw.roles && typeof raw.roles === "object" && !Array.isArray(raw.roles) ? raw.roles as Record<string, unknown> : {};
        const extraSkills = Array.isArray(raw.extraSkills) ? raw.extraSkills : [];
        // Same validation and version locking as a save, so a draft that would not save does not preview.
        draft = await normalizeSkillBinding(deps.store, actor, { roles, extraSkills }, deps.skillStore, saved);
      }
      const P = PREVIEW_PLACEHOLDER;
      const project = scope.scopeKind === "project"
        ? { id: scope.scopeRef!, pathWithNamespace: projectPath ?? P.projectPath, resolverId: scope.scopeRef! }
        : scope.scopeKind === "group"
          ? { id: P.projectId, pathWithNamespace: `${scope.scopeRef}/${P.projectInGroup}` }
          : { id: P.projectId, pathWithNamespace: P.projectPath };
      const sampleInput = body.sample && typeof body.sample === "object" ? body.sample as Record<string, unknown> : {};
      const integration = ["default", "mandatory", "disabled"].includes(String(sampleInput.integration))
        ? sampleInput.integration as PreviewIntegration
        : undefined;
      const previews = await previewBindings({
        store: deps.store,
        skillStore: {
          versionPath: deps.skillStore?.versionPath?.bind(deps.skillStore) ?? ((name, sha) => `/unavailable/${name}/${sha}`),
          hasVersion: deps.skillStore?.hasVersion?.bind(deps.skillStore) ?? (async () => false),
          readVersionManifest: deps.skillStore?.readVersionManifest.bind(deps.skillStore) ?? (async () => undefined),
        },
        integrationParamPrefixes: config.integrationParamPrefixes ?? [],
        browserEnvironment: Boolean(config.seleniumRemoteUrl),
      }, {
        scope,
        chain,
        project,
        ...(draft ? { draft } : {}),
        ...(Array.isArray(body.roles) ? { roles: body.roles.filter((role): role is string => typeof role === "string") } : {}),
        ...(body.triggers && typeof body.triggers === "object" ? { triggers: body.triggers as Record<string, string> } : {}),
        sample: {
          ...(integration ? { integration } : {}),
          ...(typeof sampleInput.browserEnvironment === "boolean" ? { browserEnvironment: sampleInput.browserEnvironment } : {}),
        },
      });
      return {
        draftApplied: Boolean(draft),
        lint: lintBindingRoles((draft ?? saved)?.roles),
        previews,
      };
    }));
  }

  fastify.put("/api/skills/v1/imports/:scopeKind/:scopeRef/:name", handle(async (request) => {
    const actor = actorFor(request, { write: true });
    const scope = await importScopeFor(request);
    const name = (request.params as { name: string }).name;
    await registry.importInto(actor, scope, name);
    await audit(request, "skill_import", name, `${scope.scopeKind}:${scope.scopeRef}`);
    return { imported: true };
  }));

  fastify.delete("/api/skills/v1/imports/:scopeKind/:scopeRef/:name", handle(async (request) => {
    actorFor(request, { write: true });
    const scope = await importScopeFor(request);
    const name = (request.params as { name: string }).name;
    return { removed: await registry.removeImport(scope, name) };
  }));
}

/** A slot's text (methodology or a skill's supplement) is audited by its length, not its (up to 8 KB) body. */
function auditRoles(roles: SkillBindingInput["roles"]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(roles).map(([role, value]) => {
    if (!value || typeof value.text !== "string") return [role, value];
    const { text, ...rest } = value;
    return [role, { ...rest, textLength: text.length }];
  }));
}

function marketplaceGroupId(source: SkillSourceRecord): string {
  return createHash("sha256").update(marketplaceGroupKey(source) ?? source.name).digest("hex").slice(0, 16);
}

function objectBody(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new SkillRegistryError(400, "请求体必须是对象", "invalid_request");
  }
  return body as Record<string, unknown>;
}

function publicSourceView(source: SkillSourceRecord, canManage: boolean) {
  return {
    name: source.name,
    owner: source.owner,
    scope: skillSourceScope(source),
    ownerGroupPath: source.ownerGroupPath ?? null,
    // Packages of one marketplace registration share `groupId`; the console
    // folds them into one group (D18).
    marketplace: source.marketplaceName
      ? { name: source.marketplaceName, plugin: source.pluginName ?? null, groupId: marketplaceGroupId(source) }
      : null,
    kind: source.kind,
    location: source.location,
    ref: source.ref ?? null,
    subdir: source.subdir ?? null,
    description: source.description ?? null,
    status: source.status,
    currentSha: source.currentSha ?? null,
    skills: source.manifest?.skills ?? [],
    warnings: source.manifest?.warnings ?? [],
    lastSyncedAt: source.lastSyncedAt ?? null,
    lastError: source.lastError ?? null,
    deletedAt: source.deletedAt ?? null,
    createdAt: source.createdAt,
    updatedAt: source.updatedAt,
    canManage,
  };
}
