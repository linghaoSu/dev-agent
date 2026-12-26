/**
 * 认证来源的管理者判定与 system 层的 Runner 凭证路由（consolidation-plan-2026-11「阶段一零散退出项」S2）。原在 app.ts 的 createServerApp 里，
 * 由 runner / 版本路由、认证来源路由与生效配置路由共用；处理体逐字搬来，改为工厂返回。
 */
import type { FastifyRequest } from "fastify";

import type { ServerAppDependencies } from "../app.ts";
import { configuredAgents } from "../coding-agent-addons.ts";
import type { AuthConfigurableAgent } from "../credential-storage.ts";
import { credentialCandidatesForAgent } from "../credential-system-fallback.ts";
import type { SystemCredentialRoute } from "../auth-sources.ts";
import { ProviderAuthError } from "../provider-auth.ts";
import type { CredentialMethod } from "../store.ts";
import { isUsernameInList } from "./credentials.ts";
import { hasWriteScope, oauthUserFromRequest, type GitLabUserAuth } from "./gitlab-user-auth.ts";

export type SystemCredentialSelection = {
  credentialId: string;
  bindingId: string;
  method: CredentialMethod;
  modelMapping?: Record<string, string>;
};

export interface SystemCredentialRoutingDeps {
  config: ServerAppDependencies["config"];
  store: ServerAppDependencies["store"];
  userAuth: GitLabUserAuth;
  launchGate: ServerAppDependencies["launchGate"];
}

export function createSystemCredentialRouting({ config, store, userAuth, launchGate }: SystemCredentialRoutingDeps) {
  /**
   * Whether the caller may MUTATE auth sources. Reads are open to any console
   * user by design (D3): a non-manager must see real state behind a lock, so
   * a 403 on GET would force the UI to fake a read-only skeleton.
   */
  const isAgentAuthManager = (request: FastifyRequest): boolean => {
    if (!userAuth.enabled) {
      return true;
    }
    const user = oauthUserFromRequest(request);
    return Boolean(user && hasWriteScope(user) && isUsernameInList(user.username, config.agentAuthManagerUsers));
  };

  const resolveSystemCredentialRoute = async (
    agent: AuthConfigurableAgent,
    methods?: readonly CredentialMethod[],
  ): Promise<SystemCredentialSelection | undefined> => {
    if (launchGate?.resolveSystemCredential) {
      const resolved = await launchGate.resolveSystemCredential(agent, methods);
      if (!resolved.ok && resolved.reason === "access_check_unavailable") {
        throw new ProviderAuthError(503, "暂时无法确认 Runner 凭证路由，请稍后重试");
      }
      if (!resolved.ok || resolved.source !== "system") return undefined;
      return {
        credentialId: resolved.credentialId,
        bindingId: resolved.bindingId,
        method: resolved.method,
        ...(resolved.modelMapping ? { modelMapping: resolved.modelMapping } : {}),
      };
    }

    // Test assembly fallback. Production always injects the real launch gate.
    const bindings = await store.listCredentialBindingsByTarget("system");
    const candidates = credentialCandidatesForAgent(bindings, agent);
    const exact = candidates.filter((binding) => binding.runnerAgent !== undefined);
    const binding = (exact.length > 0 ? exact : candidates).find((candidate) =>
      methods === undefined || methods.includes(candidate.credential.method));
    if (!binding) return undefined;
    return {
      credentialId: binding.credentialId,
      bindingId: binding.id,
      method: binding.credential.method,
      ...(binding.modelMapping ? { modelMapping: binding.modelMapping } : {}),
    };
  };

  /** system 层的最终路由，与任务启动共用 owner/manager 资格解析。 */
  const systemCredentialRoutes = async (): Promise<Partial<Record<AuthConfigurableAgent, SystemCredentialRoute>>> => {
    const result: Partial<Record<AuthConfigurableAgent, SystemCredentialRoute>> = {};
    for (const agent of configuredAgents(config)) {
      const resolved = await resolveSystemCredentialRoute(agent);
      if (!resolved) continue;
      const row = await store.getCredential(resolved.credentialId);
      result[agent] = {
        credentialId: resolved.credentialId,
        method: resolved.method,
        ...(resolved.modelMapping?.model ? { model: resolved.modelMapping.model } : {}),
        ...(resolved.modelMapping ? { modelMapping: resolved.modelMapping } : {}),
        ...(row?.verifiedOk !== undefined
          ? {
            verification: {
              ok: row.verifiedOk,
              ...(row.verifiedAt !== undefined ? { at: row.verifiedAt } : {}),
              ...(row.verificationCode !== undefined ? { code: row.verificationCode } : {}),
              ...(row.fingerprint !== undefined ? { fingerprint: row.fingerprint } : {}),
            },
          }
          : {}),
      };
    }
    return result;
  };

  return { isAgentAuthManager, resolveSystemCredentialRoute, systemCredentialRoutes };
}
