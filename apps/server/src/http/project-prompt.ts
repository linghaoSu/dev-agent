import type { FastifyInstance } from "fastify";

import type { TaskStore } from "../store.ts";
import { DEVELOPER_ACCESS, MAINTAINER_ACCESS } from "./gitlab-project-connect.ts";
import { oauthUserFromRequest, type GitLabUserAuth } from "./gitlab-user-auth.ts";
import { parseProjectId, ScopeGateError } from "./scope-gate.ts";

export function registerProjectPromptRoutes(
  app: FastifyInstance,
  deps: {
    store: Pick<TaskStore, "getProjectSettings" | "updateProjectSettings">;
    userAuth: Pick<GitLabUserAuth, "projectAccessLevel">;
  },
): void {
  app.route<{
    Params: { projectId: string };
    Body: { prompt?: unknown } | undefined;
  }>({
    method: ["GET", "PUT"],
    url: "/api/projects/:projectId/prompt",
    async handler(request, reply) {
      const user = oauthUserFromRequest(request);
      if (!user) return reply.code(401).send({ error: "请使用 GitLab 登录" });

      let projectId: number;
      try {
        projectId = Number(parseProjectId(request.params.projectId));
      } catch (error) {
        if (!(error instanceof ScopeGateError)) throw error;
        return reply.code(error.statusCode).send({ error: error.message, code: error.code });
      }

      const access = await deps.userAuth.projectAccessLevel(user, projectId);
      if (access === "unavailable") return reply.code(503).send({ error: "暂时无法验证项目权限" });
      if (access < DEVELOPER_ACCESS) return reply.code(403).send({ error: "需要项目 Developer 权限" });

      const canEdit = access >= MAINTAINER_ACCESS;
      if (request.method === "GET") {
        const settings = await deps.store.getProjectSettings(projectId);
        return { prompt: settings.projectPrompt ?? "", canEdit };
      }
      if (!canEdit) return reply.code(403).send({ error: "需要项目 Maintainer 权限" });
      const prompt = request.body?.prompt;
      if (typeof prompt !== "string" || prompt.length > 12_000) {
        return reply.code(400).send({ error: "项目全局提示词须为 12,000 字符以内的文本" });
      }
      const settings = await deps.store.updateProjectSettings(projectId, { projectPrompt: prompt.trim() ? prompt : null }, user.id);
      return { prompt: settings.projectPrompt ?? "", canEdit };
    },
  });
}
