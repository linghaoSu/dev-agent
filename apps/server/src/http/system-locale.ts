import { DEFAULT_SYSTEM_LOCALE, isSystemLocale } from "@ci-agent/shared";
import type { FastifyInstance } from "fastify";
import { actorIdentityFromOAuth } from "../actor-identity.ts";
import type { AppConfig } from "../config.ts";
import type { TaskStore } from "../store.ts";
import { hasWriteScope, oauthUserFromRequest, type GitLabUserAuth } from "./gitlab-user-auth.ts";
import { isAgentAuthManager } from "./scope-gate.ts";

export function registerSystemLocaleRoutes(app: FastifyInstance, { store, config, userAuth }: {
  store: Pick<TaskStore, "getSystemSettings" | "updateSystemSettings" | "createAuditEvent">;
  config: Pick<AppConfig, "agentAuthManagerUsers" | "gitlabUrl">;
  userAuth: Pick<GitLabUserAuth, "enabled">;
}): void {
  app.get("/api/locale", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    return { locale: (await store.getSystemSettings()).locale ?? DEFAULT_SYSTEM_LOCALE };
  });
  app.put<{ Body: { locale?: unknown } | undefined }>("/api/system/locale", async (request, reply) => {
    const user = oauthUserFromRequest(request);
    if (userAuth.enabled) {
      if (!user) return reply.code(401).send({ error: "GitLab authentication required" });
      if (!hasWriteScope(user) || !isAgentAuthManager(user.username, config.agentAuthManagerUsers)) {
        return reply.code(403).send({ error: "System administrator permission required" });
      }
    }
    const locale = request.body?.locale;
    if (!isSystemLocale(locale)) return reply.code(400).send({ error: "Unsupported locale" });
    await store.updateSystemSettings({ locale }, user?.id);
    await store.createAuditEvent({
      ...(user ? { actor: actorIdentityFromOAuth(user, config.gitlabUrl) } : {}),
      action: "system_setting_update",
      source: "console",
      projectId: 0,
      result: `locale=${locale}`,
    }).catch(() => undefined);
    return { locale };
  });
}
