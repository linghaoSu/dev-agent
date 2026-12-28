// GitLab OAuth login routes for the console: start, callback, the signed-in
// user with what they may manage, and logout (which also closes the user's
// sessions). Moved out of createServerApp (app.ts) (consolidation-plan-2026-11 §5 1.1).
import type { FastifyInstance } from "fastify";
import type { ServerAppDependencies } from "../app.ts";
import { addonCapabilities } from "../coding-agent-addons.ts";
import { DEFAULT_DOCS_URL } from "../config.ts";
import { hasWriteScope, oauthUserFromRequest, type GitLabUserAuth } from "./gitlab-user-auth.ts";
import { isUsernameInList } from "./credentials.ts";

export interface GitLabLoginRouteDeps {
  config: ServerAppDependencies["config"];
  userAuth: Pick<GitLabUserAuth, "start" | "callback" | "logout">;
  sessions: NonNullable<ServerAppDependencies["sessions"]>;
  skillRegistry: ServerAppDependencies["skillRegistry"];
  nativeReviewEnabled: boolean;
}

export function registerGitLabLoginRoutes(fastify: FastifyInstance, {
  config, userAuth, sessions, skillRegistry, nativeReviewEnabled,
}: GitLabLoginRouteDeps): void {
  fastify.get("/api/auth/gitlab/start", async (request, reply) => userAuth.start(request, reply));
  fastify.get("/api/auth/gitlab/callback", async (request, reply) => userAuth.callback(request, reply));
  fastify.get("/api/auth/gitlab/me", async (request) => {
    const user = oauthUserFromRequest(request)!;
    const { accessToken: _accessToken, ...publicUser } = user;
    return {
      user: publicUser,
      ...(config.codingAgentAddons?.length ? {
        codingAgentAddons: config.codingAgentAddons.map(entry => ({
          id: entry.id, displayName: entry.displayName, login: entry.login,
          capabilities: addonCapabilities(entry, nativeReviewEnabled),
        })),
      } : {}),
      docsUrl: config.docsUrl ?? DEFAULT_DOCS_URL,
      canWrite: hasWriteScope(user),
      canManageAgentAuth: hasWriteScope(user) && isUsernameInList(user.username, config.agentAuthManagerUsers),
      skillRegistryEnabled: Boolean(skillRegistry),
      canAdminSkills: Boolean(skillRegistry) && hasWriteScope(user) && isUsernameInList(user.username, config.agentAuthManagerUsers),
    };
  });
  fastify.post("/api/auth/gitlab/logout", async (request, reply) =>
    userAuth.logout(request, reply, async (gitlabUserId) => {
      if (typeof sessions.closeUserSessions === "function") {
        await sessions.closeUserSessions(gitlabUserId);
      }
    })
  );
}
