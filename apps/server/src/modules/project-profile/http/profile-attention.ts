import type { FastifyInstance } from "fastify";
import type { ProfileAttentionView } from "@ci-agent/shared";

import { MAINTAINER_ACCESS } from "../../../http/gitlab-project-connect.ts";
import { hasWriteScope, oauthUserFromRequest, type AuthenticatedGitLabUser } from "../../../http/gitlab-user-auth.ts";
import { isAgentAuthManager } from "../../../http/scope-gate.ts";
import type { ProjectProfileModuleDeps } from "../index.ts";

export function registerProfileAttentionRoute(
  fastify: FastifyInstance,
  { config, store, userAuth }: Pick<ProjectProfileModuleDeps, "config" | "store" | "userAuth">,
  maintainedProjects: (user: AuthenticatedGitLabUser) => Promise<{
    items: Array<{ id: number; path_with_namespace: string }>;
    truncated: boolean;
  }>,
): void {
  fastify.get<{ Querystring: { projectId?: string } }>("/api/profile/attention", async (request, reply) => {
    const user = oauthUserFromRequest(request);
    const empty: ProfileAttentionView = { candidates: [], drafts: [], truncated: false };
    if (!user || !hasWriteScope(user)) return empty;
    const asManager = isAgentAuthManager(user.username, config.agentAuthManagerUsers);
    const rawProject = request.query.projectId;
    let projectIds: number[] | undefined;
    let truncated = false;
    const projectPaths = new Map<number, string>();
    if (rawProject !== undefined) {
      const projectId = Number(rawProject);
      if (!/^[1-9]\d*$/.test(rawProject) || projectId > 2_147_483_647) {
        return reply.code(400).send({ error: "项目 id 必须是正整数" });
      }
      const level = asManager ? MAINTAINER_ACCESS : await userAuth.projectAccessLevel(user, projectId);
      if (level === "unavailable") return reply.code(503).send({ error: "暂时无法向 GitLab 确认你的权限" });
      if (level < MAINTAINER_ACCESS) return empty;
      projectIds = [projectId];
    } else if (!asManager) {
      try {
        const projects = await maintainedProjects(user);
        for (const project of projects.items) projectPaths.set(project.id, project.path_with_namespace);
        projectIds = [...projectPaths.keys()];
        truncated = projects.truncated;
      } catch {
        return reply.code(503).send({ error: "暂时无法向 GitLab 确认你的项目权限" });
      }
    }
    if (projectIds?.length === 0) return { ...empty, truncated };
    const [rules, notices] = await Promise.all([
      store.listProfileAttentionCandidates(projectIds),
      store.listChangeNotices({ statuses: ["draft"], ...(projectIds ? { providerProjectIds: projectIds } : {}) }),
    ]);
    const ids = new Set([...rules.map((rule) => Number(rule.scopeRef)), ...notices.map((notice) => notice.providerProjectId)]);
    await Promise.all([...ids].filter((id) => !projectPaths.has(id)).map(async (id) => {
      const path = await store.getKnownProjectPath(id);
      if (path) projectPaths.set(id, path);
    }));
    const project = (id: number) => ({ id, path: projectPaths.get(id) ?? `项目 #${id}` });
    const username = user.username.toLowerCase();
    return {
      candidates: rules.map((rule) => ({
        project: project(Number(rule.scopeRef)), seq: rule.seq, title: rule.title,
        mine: rule.createdByUsername?.toLowerCase() === username, updatedAt: rule.updatedAt,
      })),
      drafts: notices.map((notice) => ({
        project: project(notice.providerProjectId), id: notice.id, mergeRequestIid: notice.mergeRequestIid,
        packageName: notice.packageName, version: notice.version, updatedAt: notice.updatedAt,
        mine: notice.editedByUserId === user.id,
      })),
      truncated,
    } satisfies ProfileAttentionView;
  });
}
