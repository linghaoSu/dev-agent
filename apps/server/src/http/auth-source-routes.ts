/**
 * Auth sources (`/api/auth-sources/*`) and the deployment-level GitHub Copilot
 * device flow (`/api/providers/copilot/*`), moved verbatim out of app.ts
 * (phase-one route migration A8b). System credential route resolution and the
 * credential verification body stay owned by app.ts / credential-verification.ts
 * and arrive through deps.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ServerAppDependencies } from "../app.ts";
import { actorIdentityFromOAuth } from "../actor-identity.ts";
import { AUTH_CONFIGURABLE_AGENTS, AgentAuthError, updateAgentAuth, type AuthConfigurableAgent } from "../agent-auth.ts";
import { getAuthSourcesOverview, verifyAuthSource, writeVerification, type ProbeResult, type SystemCredentialRoute } from "../auth-sources.ts";
import { runnerEnvForMergeRequest, runnerExecutableMounts, credentialContainerDir, credentialMounts } from "../runner-options.ts";
import { credentialHostDir } from "../credential-dirs.ts";
import { verificationTextFor } from "../credential-verify.ts";
import { ProviderAuthError, isProviderConfigurableAgent, type CopilotAuthManager } from "../provider-auth.ts";
import { applyCopilotModelPatch, providerConfigInput } from "../provider-config.ts";
import { parseOpencodeModelsVerbose, writeOpencodeCatalog, type OpencodeCatalog } from "../opencode-catalog.ts";
import type { CredentialMethod } from "../store.ts";
import type { CredentialVerification } from "./credential-verification.ts";
import { isUsernameInList } from "./credentials.ts";
import { hasWriteScope, oauthUserFromRequest, type GitLabUserAuth } from "./gitlab-user-auth.ts";

export interface AuthSourceRouteDeps {
  config: ServerAppDependencies["config"];
  store: ServerAppDependencies["store"];
  userAuth: GitLabUserAuth;
  copilotAuth: CopilotAuthManager;
  systemPreference: NonNullable<Parameters<typeof getAuthSourcesOverview>[0]["systemPreference"]>;
  /** AX-only writer serialization for native credential writes; plain call-through on Docker. */
  nativeCredentialWrite<T>(agent: AuthConfigurableAgent, write: () => Promise<T>): Promise<T>;
  isAgentAuthManager(request: FastifyRequest): boolean;
  resolveSystemCredentialRoute(
    agent: AuthConfigurableAgent,
    methods?: readonly CredentialMethod[],
  ): Promise<{ credentialId: string; bindingId: string; method: CredentialMethod } | undefined>;
  systemCredentialRoutes(): Promise<Partial<Record<AuthConfigurableAgent, SystemCredentialRoute>>>;
  verifyCredentialById: CredentialVerification["verifyCredentialById"];
  runNativeProbe: CredentialVerification["runNativeProbe"];
}

export function registerAuthSourceRoutes(fastify: FastifyInstance, {
  config, store, userAuth, copilotAuth, systemPreference, nativeCredentialWrite, isAgentAuthManager,
  resolveSystemCredentialRoute, systemCredentialRoutes, verifyCredentialById, runNativeProbe,
}: AuthSourceRouteDeps): void {
  // Console-managed runner agent credentials. Only privileged operators (the
  // AGENT_AUTH_MANAGER_USERS allowlist, write scope) may even see whether a
  // credential exists; values are write-only and never returned.
  const requireAgentAuthManager = (request: FastifyRequest, reply: FastifyReply) => {
    if (!userAuth.enabled) {
      // No-OAuth deployments run the whole console open by design; the
      // credential endpoints follow the same trust model (values stay
      // write-only either way).
      return true;
    }
    const user = oauthUserFromRequest(request);
    if (!user || !hasWriteScope(user) || !isUsernameInList(user.username, config.agentAuthManagerUsers)) {
      reply.code(403).send({ error: "GitLab user is not an agent auth manager" });
      return false;
    }
    return true;
  };

  // Upstream model providers (GitHub Copilot). Same allowlist as the auth-sources writes:
  // connecting an account and repointing the CLIs is credential management.
  //
  // @deprecated for the SELECTION route only (`PUT /api/providers/selection/:agent`
  // → `PUT /api/auth-sources/:agent`). The device-flow and disconnect routes
  // below remain the sole way to manage the GitHub connection itself.
  const providerAudit = async (request: FastifyRequest, result: string) => {
    const user = oauthUserFromRequest(request);
    await store.createAuditEvent({
      ...(user ? { actor: actorIdentityFromOAuth(user, config.gitlabUrl) } : {}),
      action: "agent_auth_update",
      source: "console",
      result,
      projectId: 0,
    }).catch(() => undefined);
  };
  const sendProviderError = (reply: FastifyReply, error: unknown) => {
    if (error instanceof ProviderAuthError) {
      return reply.code(error.statusCode).send({ error: error.message });
    }
    throw error;
  };

  // GET /api/providers was removed in the consolidation phase: GET
  // /api/auth-sources carries the Copilot status. Copilot routing itself is
  // decided by credential bindings; the device-flow / disconnect routes below
  // only manage the deployment-level GitHub Copilot link.
  fastify.post("/api/providers/copilot/device-flow", async (request, reply) => {
    if (!requireAgentAuthManager(request, reply)) return reply;
    try {
      return await copilotAuth.startDeviceFlow();
    } catch (error) {
      return sendProviderError(reply, error);
    }
  });

  fastify.post("/api/providers/copilot/device-flow/poll", async (request, reply) => {
    if (!requireAgentAuthManager(request, reply)) return reply;
    const deviceCode = ((request.body ?? {}) as { deviceCode?: unknown }).deviceCode;
    if (typeof deviceCode !== "string" || !deviceCode) {
      return reply.code(400).send({ error: "deviceCode must be a string" });
    }
    try {
      const status = await copilotAuth.pollDeviceFlow(deviceCode);
      if (!status || "pending" in status) {
        return { pending: true, slowDown: Boolean(status && "pending" in status && status.slowDown) };
      }
      // A new account invalidates every copilot verdict on file: those
      // described the PREVIOUS token, and a failure recorded against it would
      // otherwise keep the freshly connected route showing as broken.
      for (const agent of AUTH_CONFIGURABLE_AGENTS) {
        await writeVerification(config.providerAuthDir, agent, undefined);
      }
      await providerAudit(request, "copilot:connected");
      request.log.info({ login: status.login }, "GitHub Copilot connected");
      return { pending: false, copilot: status };
    } catch (error) {
      return sendProviderError(reply, error);
    }
  });

  fastify.delete("/api/providers/copilot", async (request, reply) => {
    if (!requireAgentAuthManager(request, reply)) return reply;
    try {
      // Routing is decided by credential bindings, so there is no selection
      // to repoint here; only the stored verdicts and the link itself go.
      // Every stored verdict is now void: a copilot one described a token that
      // is being deleted, and a native one predates the copilot detour.
      for (const agent of AUTH_CONFIGURABLE_AGENTS) {
        await writeVerification(config.providerAuthDir, agent, undefined);
      }
      await copilotAuth.disconnect();
      await providerAudit(request, "copilot:disconnected");
      return { copilot: await copilotAuth.status() };
    } catch (error) {
      return sendProviderError(reply, error);
    }
  });

  const selectSystemAuthSource = async (
    agent: "codex" | "claude",
    source: "default" | "copilot",
  ): Promise<void> => {
    const resolved = await resolveSystemCredentialRoute(
      agent,
      source === "copilot" ? ["copilot"] : ["apikey", "oauth"],
    );
    if (!resolved) {
      const label = agent === "codex" ? "Codex" : "Claude Code";
      throw new ProviderAuthError(
        409,
        source === "copilot"
          ? "请先在「Runner 凭证路由」绑定 GitHub Copilot 凭证"
          : `请先在「Runner 凭证路由」绑定 ${label} 原生凭证`,
      );
    }
    const latestBinding = (await store.listCredentialBindingsByTarget("system"))[0];
    const latest = latestBinding ? Date.parse(latestBinding.boundAt) : Date.now();
    const prioritized = await store.prioritizeCredentialBinding(
      resolved.bindingId,
      new Date(Math.max(Date.now(), latest + 1)).toISOString(),
    );
    if (!prioritized) throw new ProviderAuthError(409, "凭证绑定已变更，请刷新后重试");
  };
  const authSourcesOverview = async (readOnly: boolean, operatorDetail = true) => getAuthSourcesOverview({
    config,
    providerInput: providerConfigInput(config),
    systemPreference,
    copilotStatus: await copilotAuth.status(),
    copilotCatalog: credentialId => copilotAuth.listModelsForCredential(credentialId),
    credentialVerification: { systemCredentialRoutes },
    operatorDetail,
    readOnly,
  });

  fastify.get("/api/auth-sources", async (request, reply) => {
    const manager = isAgentAuthManager(request);
    try {
      return await authSourcesOverview(!manager, manager);
    } catch (error) {
      if (error instanceof ProviderAuthError) return reply.code(error.statusCode).send({ error: error.message });
      throw error;
    }
  });

  fastify.put("/api/auth-sources/:agent", async (request, reply) => {
    if (!requireAgentAuthManager(request, reply)) return reply;
    const agent = (request.params as { agent: string }).agent as AuthConfigurableAgent;
    if (!AUTH_CONFIGURABLE_AGENTS.includes(agent)) {
      return reply.code(404).send({ error: "Unknown agent" });
    }
    const body = (request.body ?? {}) as Record<string, unknown>;
    const source = body.source;
    if (source !== "apiKey" && source !== "oauth" && source !== "copilot" && source !== "default") {
      return reply.code(400).send({ error: "source must be one of \"apiKey\", \"oauth\", \"copilot\", \"default\"" });
    }
    try {
      if (source === "copilot" || source === "default") {
        if (!isProviderConfigurableAgent(agent)) {
          return reply.code(400).send({ error: `${agent} cannot be routed through a provider; it always uses its own credentials` });
        }
        await selectSystemAuthSource(agent, source);
        // Changing route invalidates the stored native verdict either way: it
        // described a credential this agent is no longer using (copilot), or
        // one that has not been probed since the detour (default).
        await writeVerification(config.providerAuthDir, agent, undefined);
        await providerAudit(request, `provider:${agent}:${source}`);
        request.log.info({ agent, provider: source }, "Auth source selection updated");
        return authSourcesOverview(false);
      }
      const value = body.value;
      if (typeof value !== "string") {
        return reply.code(400).send({ error: "value must be a string" });
      }
      return await nativeCredentialWrite(agent, async () => {
        await updateAgentAuth(config, { agent, method: source === "apiKey" ? "apiKey" : "json", value });
        // Audit IMMEDIATELY after the write succeeds: the material has changed
        // no matter what the follow-up steps do (a previous review review).
        const auditUser = oauthUserFromRequest(request);
        const audit = (result: string) => store.createAuditEvent({
          ...(auditUser ? { actor: actorIdentityFromOAuth(auditUser, config.gitlabUrl) } : {}),
          action: "agent_auth_update",
          source: "console",
          result,
          projectId: 0,
        }).catch(() => undefined);
        await audit(`${agent}:${source}`);
        // Writing a credential invalidates any prior probe of the OLD one, and
        // returns the card to 已配置 rather than leaving a stale 已验证可用.
        await writeVerification(config.providerAuthDir, agent, undefined);
        request.log.info({ agent, source, actor: auditUser?.username }, "Auth source credential updated");
        return authSourcesOverview(false);
      });
    } catch (error) {
      if (error instanceof AgentAuthError || error instanceof ProviderAuthError) {
        return reply.code(error.statusCode).send({ error: error.message });
      }
      throw error;
    }
  });

  // Keep the operator endpoint compatible with the current system binding.
  // The binding-specific editor uses the same stored model mapping.
  fastify.put("/api/auth-sources/:agent/copilot-models", async (request, reply) => {
    if (!requireAgentAuthManager(request, reply)) return reply;
    const agent = (request.params as { agent: string }).agent;
    if (!isProviderConfigurableAgent(agent)) {
      return reply.code(404).send({ error: "Unknown agent" });
    }
    const body = (request.body ?? {}) as Record<string, unknown>;
    const models = body.models;
    if (models !== null && (typeof models !== "object" || Array.isArray(models))) {
      return reply.code(400).send({ error: "models must be an object or null" });
    }
    try {
      const route = await resolveSystemCredentialRoute(agent);
      const binding = route && await store.getCredentialBinding(route.bindingId);
      if (route?.method !== "copilot" || !binding || binding.runnerAgent !== agent) {
        throw new ProviderAuthError(409, "请先在「Runner 凭证路由」为此 Runner 绑定 GitHub Copilot 凭证");
      }
      const stored = applyCopilotModelPatch(agent, binding.modelMapping ?? {}, models as Record<string, unknown> | null);
      const updated = await store.updateCredentialBindingModelMapping(binding.id, stored, { modelMapping: binding.modelMapping });
      if (!updated) throw new ProviderAuthError(409, "模型映射已变更，请刷新后重试");
      const summary = Object.keys(stored).length > 0
        ? Object.entries(stored).map(([key, value]) => `${key}=${value}`).join(",")
        : "default";
      await providerAudit(request, `copilot_models:${agent}:${summary}`);
      request.log.info({ agent, models: stored }, "Copilot model mapping updated");
      return authSourcesOverview(false);
    } catch (error) {
      if (error instanceof ProviderAuthError) {
        return reply.code(error.statusCode).send({ error: error.message });
      }
      throw error;
    }
  });

  fastify.post("/api/auth-sources/:agent/verify", async (request, reply) => {
    if (!requireAgentAuthManager(request, reply)) return reply;
    const agent = (request.params as { agent: string }).agent as AuthConfigurableAgent;
    if (!AUTH_CONFIGURABLE_AGENTS.includes(agent)) {
      return reply.code(404).send({ error: "Unknown agent" });
    }
    try {
      const outcome = await verifyAuthSource({
        agent,
        systemCredentialRoutes,
        verifier: {
          checkCredential: async (credentialId) => {
            const credential = await store.getCredential(credentialId);
            if (!credential) throw new ProviderAuthError(409, "当前凭证绑定已变更，请刷新后重试");
            const run = await verifyCredentialById(credential, oauthUserFromRequest(request));
            if ("refusal" in run) {
              if (run.refusal === "runner_unavailable") {
                throw new ProviderAuthError(503, verificationTextFor("runner_unavailable"));
              }
              throw new ProviderAuthError(
                409,
                run.refusal === "disabled" ? "该凭证已被禁用" : "该凭证暂不支持验证",
              );
            }
            return run.outcome;
          },
        },
      });
      // A successful opencode verify is the one moment we know the credentials
      // are mounted and working, so it is also the cheapest moment to fill the
      // model autocomplete. Never allowed to fail the verify: the catalog is a
      // convenience, the verdict is the answer the operator asked for.
      if (agent === "opencode" && outcome.verified.ok) {
        await refreshOpencodeCatalog().catch(() => undefined);
      }
      // `detail` carries the probe's own output and is returned ONLY here, to
      // the manager who triggered the run. It is never persisted and never
      // appears in the GET, which is open to every console user.
      return {
        verified: outcome.verified,
        ...(outcome.detail ? { detail: outcome.detail } : {}),
        overview: await authSourcesOverview(false),
      };
    } catch (error) {
      if (error instanceof AgentAuthError || error instanceof ProviderAuthError) {
        return reply.code(error.statusCode).send({ error: error.message });
      }
      throw error;
    }
  });

  /**
   * Fetches and persists the opencode catalog. Best-effort by design: it feeds
   * an autocomplete, so every caller treats a failure as "no suggestions yet"
   * rather than an error worth failing their own action over.
   */
  const refreshOpencodeCatalog = async (): Promise<
    { ok: true; catalog: OpencodeCatalog } | { ok: false; result: ProbeResult } | { ok: false; unbound: true }
  > => {
    // Probe the credential tasks actually run on — the system-bound opencode
    // credential — not the deployment-wide OPENCODE_CONFIG_DIR, which may hold
    // a different login or nothing at all. Only native methods have a
    // directory to mount; a custom-provider route gets its model from the binding.
    const route = await resolveSystemCredentialRoute("opencode", ["apikey", "oauth"]);
    const credential = route ? await store.getCredential(route.credentialId) : undefined;
    if (!credential || credential.disabledReason) return { ok: false, unbound: true };
    const hostDir = credentialHostDir(config, credential.storageDir ?? credential.id);
    if (!hostDir) return { ok: false, result: { ok: false, code: "runner_unavailable" } };
    const result = await runNativeProbe("opencode", "models", {
      // Same env as before except the config dir, which now points at the mounted credential.
      env: { ...runnerEnvForMergeRequest(config), OPENCODE_CONFIG_DIR: credentialContainerDir("opencode", config) },
      volumeMounts: [...credentialMounts("opencode", hostDir, config), ...runnerExecutableMounts(config)],
    }, { credentialId: credential.id });
    if (!result.ok) return { ok: false, result };
    const models = parseOpencodeModelsVerbose(result.stdoutText ?? "");
    const catalog: OpencodeCatalog = { fetchedAt: new Date().toISOString(), models };
    if (config.providerAuthDir) {
      await writeOpencodeCatalog(config.providerAuthDir, catalog);
    }
    return { ok: true, catalog };
  };

  fastify.post("/api/auth-sources/:agent/models/refresh", async (request, reply) => {
    if (!requireAgentAuthManager(request, reply)) return reply;
    const agent = (request.params as { agent: string }).agent;
    if (agent !== "opencode") {
      return reply.code(404).send({ error: "Unknown agent" });
    }
    let outcome: Awaited<ReturnType<typeof refreshOpencodeCatalog>>;
    try {
      outcome = await refreshOpencodeCatalog();
    } catch (error) {
      // Route resolution's own "cannot confirm right now" (503) — the same answer verify gives.
      if (error instanceof ProviderAuthError) return reply.code(error.statusCode).send({ error: error.message });
      throw error;
    }
    if ("unbound" in outcome) {
      return reply.code(409).send({ error: "请先为此 Runner 绑定可用的系统凭证" });
    }
    if (!outcome.ok) {
      const code = outcome.result.code === "runner_unavailable" ? 503 : 502;
      return reply.code(code).send({
        error: outcome.result.code === "runner_unavailable"
          ? "运行器不可用，无法获取模型目录"
          : `获取模型目录失败${outcome.result.detail ? `：${outcome.result.detail}` : ""}`,
      });
    }
    request.log.info({ models: outcome.catalog.models.length }, "opencode model catalog refreshed");
    return authSourcesOverview(false);
  });
}
