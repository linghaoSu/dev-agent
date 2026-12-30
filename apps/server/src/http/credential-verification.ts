import { isCodingAgentAddon } from "@ci-agent/shared";
import { addonCredentialIssue, addonCredentialMessages } from "../coding-agent-addons.ts";
import { isRunnerInfrastructureExitCode } from "../worker-support/misc.ts";
import { CODEX_QUOTA_LINE } from "../credential-quota.ts";
// Per-credential verification and interactive login (#82): the native / Copilot /
// custom-provider probes, the verification body shared by the verify route and
// the end of an interactive login, and the interactive login manager.
// createCredentialVerification only builds these (no routes, no hooks);
// registerCredentialVerifyRoutes decorates the app and registers the routes.
// Moved out of createServerApp (app.ts) (consolidation-plan-2026-11 §5 1.1).
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
// The `{ websocket: true }` route option and its socket handler come from this plugin's type augmentation.
import type {} from "@fastify/websocket";
import { removeAuthCheckContainerResult, type AuthCheckOptions, type AgentRunner } from "@ci-agent/runner";
import type { ServerAppDependencies } from "../app.ts";
import { actorIdentityFromOAuth } from "../actor-identity.ts";
import type { AuthConfigurableAgent } from "../credential-storage.ts";
import { AUTH_VERIFY_TIMEOUT_MS, type ProbeResult } from "../auth-sources.ts";
import { interactiveLoginEnv, interactiveLoginMounts, runnerExecutables, runnerImageForAgent, credentialContainerDir } from "../runner-options.ts";
import { credentialHostDir, credentialServerDir } from "../credential-dirs.ts";
import { credentialFingerprintForDir, readCredentialTokenFields, readAddonAuth } from "../credential-storage.ts";
import { CODEX_LIVE_AUTH_REFRESHED_LINE, CredentialProbeRefusedError, liveAuthProbeResult, runCredentialAuthProbe, verificationTextFor, type CredentialProbeRefusal, type CredentialVerifyOutcome } from "../credential-verify.ts";
import { InteractiveLoginManager, interactiveLoginHandshakeRefusal, type InteractiveLoginVerifyOptions } from "../interactive-login.ts";
import { CopilotCredentialUnusableError, type CopilotAuthManager } from "../provider-auth.ts";
import { decryptCustomProviderSecret, discoverCustomProviderModels, isCustomProviderMethod, probeCustomProviderModel } from "../custom-provider.ts";
import { customProviderConnection } from "../gateway-registry.ts";
import { toCredentialSummary, type AgentCredentialRecord } from "../store.ts";
import type { parseEncryptionKey } from "../token-cipher.ts";
import { oauthUserFromRequest, type AuthenticatedGitLabUser, type GitLabUserAuth } from "./gitlab-user-auth.ts";
import { createCredentialOwnerGate } from "./credentials.ts";

export interface CredentialVerificationDeps {
  config: ServerAppDependencies["config"];
  store: ServerAppDependencies["store"];
  runner: ServerAppDependencies["runner"];
  copilotAuth: CopilotAuthManager;
  credentialEncryptionKey: ReturnType<typeof parseEncryptionKey>;
  dockerCredentialProbeOwner?: ServerAppDependencies["dockerCredentialProbeOwner"];
}

type ScopedNativeProbeOptions = Required<Pick<AuthCheckOptions, "env" | "volumeMounts">> &
  Partial<Pick<AuthCheckOptions, "taskId" | "live">>;

type NativeProbeScope = {
  credentialId: string;
};

export interface CredentialVerification {
  interactiveLogin: InteractiveLoginManager;
  verifyCredentialById(
    credential: AgentCredentialRecord,
    user: AuthenticatedGitLabUser | undefined,
    options?: InteractiveLoginVerifyOptions,
  ): Promise<{ outcome: CredentialVerifyOutcome } | { refusal: CredentialProbeRefusal }>;
  runNativeProbe(
    agent: AuthConfigurableAgent,
    kind: "auth" | "models",
    options: ScopedNativeProbeOptions,
    scope: NativeProbeScope,
  ): Promise<ProbeResult & { stdoutText?: string }>;
}

export function createCredentialVerification({
  config, store, runner, copilotAuth, credentialEncryptionKey, dockerCredentialProbeOwner,
}: CredentialVerificationDeps): CredentialVerification {
  /**
   * Env for a per-credential probe. Deliberately NOT
   * `runnerEnvForMergeRequest`: that carries GitLab tokens and proxy
   * credentials a login-status check has no use for, and handing them to a
   * container started on somebody's personal credential widens the blast
   * radius of that credential for no diagnostic gain.
   */
  const credentialProbeEnv = (): Record<string, string> => ({
    CODEX_HOME: credentialContainerDir("codex", config),
    CLAUDE_CONFIG_DIR: credentialContainerDir("claude", config),
    OPENCODE_CONFIG_DIR: credentialContainerDir("opencode", config),
  });

  const runCredentialNativeProbe = async (
    credential: AgentCredentialRecord,
    storageDir: string,
  ): Promise<ProbeResult> => {
    const agent = credential.agent as AuthConfigurableAgent;
    if (isCodingAgentAddon(agent)) {
      const auth = await readAddonAuth(credentialServerDir(config, storageDir));
      // The AGY adapter can check either login method. The verified file must match this particular row.
      if (!auth || (agent === "addon-agy" && !auth[credential.method === "oauth" ? "agyOAuth" : "apiKey"])) {
        return { ok: false, code: "exit_nonzero" };
      }
    }
    const hostDir = credentialHostDir(config, storageDir);
    if (!hostDir) {
      // Without CREDENTIALS_ROOT_HOST there is no mount, so the probe would
      // fail against an empty directory and record "凭证被上游拒绝" for a
      // deployment configuration problem. Refuse before starting a container.
      return { ok: false, code: "runner_unavailable" };
    }
    const { stdoutText: _stdoutText, ...result } = await runNativeProbe(agent, "auth", {
      taskId: `auth-verify-cred-${credential.id}-${Date.now()}-${randomBytes(4).toString("hex")}`,
      // `codex login status` passes on a refresh token the provider has
      // already rotated away; only a request to the provider can tell.
      ...(agent === "codex" && credential.method === "oauth" ? { live: true } : {}),
      env: isCodingAgentAddon(agent) ? interactiveLoginEnv(agent, config) : credentialProbeEnv(),
      volumeMounts: interactiveLoginMounts(agent, hostDir, config),
    }, { credentialId: credential.id });
    return isCodingAgentAddon(agent) ? { ok: result.ok, code: result.code } : result;
  };

  /**
   * The verification body, shared by `POST /api/credentials/:id/verify` and by
   * the end of an interactive login (#82 P2-9) so the two can never be probing
   * through differently-wired deps. Returns either the outcome or the refusal;
   * the HTTP mapping stays in the route.
   */
  const verifyCredentialById = async (
    credential: AgentCredentialRecord,
    user: AuthenticatedGitLabUser | undefined,
    options?: InteractiveLoginVerifyOptions,
  ): Promise<{ outcome: CredentialVerifyOutcome } | { refusal: CredentialProbeRefusal }> => {
    // `result` is at most three enum segments and nothing else: every segment
    // is a closed-set value (method / probe code / optional source marker),
    // never free text. The probe's own output is attacker-influenced, and the
    // audit log is read far more widely than this response.
    const audit = (result: string) => store.createAuditEvent({
      ...(user ? { actor: actorIdentityFromOAuth(user, config.gitlabUrl) } : {}),
      action: "credential_verify",
      source: "console",
      result: `${credential.method}:${result}${options?.auditDetail ? `:${options.auditDetail}` : ""}`,
      projectId: 0,
      credentialId: credential.id,
    }).catch(() => undefined);
    try {
      const issue = addonCredentialIssue(config, credential);
      if (issue) throw new CredentialProbeRefusedError(issue, addonCredentialMessages[issue]);
      const outcome = await runCredentialAuthProbe(credential, {
        store,
        stagedLogin: options?.stagedLogin,
        probeNative: runCredentialNativeProbe,
        probeCopilot: async (row) => {
          try {
            await copilotAuth.getBearerForCredential(row.id, { forceRefresh: true });
            return { ok: true, code: "ok" as const };
          } catch (error) {
            return {
              ok: false,
              code: "copilot_exchange_failed" as const,
              // A bad credential's own message is authored in Chinese for this
              // response; everything else is GitHub's status text.
              detail: error instanceof CopilotCredentialUnusableError
                ? error.message
                : error instanceof Error ? error.message : String(error),
            };
          }
        },
        probeProvider: async (row) => {
          const method = row.method as "openai_responses" | "openai_chat" | "anthropic_messages" | "openai_chat_as_anthropic";
          const secret = decryptCustomProviderSecret(row, credentialEncryptionKey);
          try {
            const catalog = await discoverCustomProviderModels(method, secret);
            // "验证连接" must confirm the model can actually RUN, not just that
            // the catalog lists it — a listed id can still 403/404 on the
            // inference endpoint (permission scoping, stale catalog, wrong
            // deployment route). The first configured model (or the catalog's
            // first, when none is configured yet) is what a launch would pick,
            // so that's what gets a real minimal completion request.
            const model = secret.models?.[0]?.id ?? catalog.models[0]?.id;
            if (!model) {
              return { ok: true, code: "ok" as const, detail: `已获取 ${catalog.models.length} 个模型，但没有可验证的具体模型` };
            }
            await probeCustomProviderModel(method, secret, model);
            return {
              ok: true,
              code: "ok" as const,
              detail: `已获取 ${catalog.models.length} 个模型，并验证模型 ${model} 可正常推理`,
            };
          } catch (error) {
            return {
              ok: false,
              code: "provider_probe_failed" as const,
              detail: error instanceof Error ? error.message : String(error),
            };
          }
        },
        fingerprint: (storageDir, agent) =>
          credentialFingerprintForDir(credentialServerDir(config, storageDir), agent),
        redactTokens: (storageDir, agent) =>
          readCredentialTokenFields(credentialServerDir(config, storageDir), agent),
      });
      await audit(outcome.verified.code);
      return { outcome };
    } catch (error) {
      if (error instanceof CredentialProbeRefusedError) {
        // Refusals are audited too: "who tried to probe this credential" must
        // not be missing precisely for the attempts that were turned away.
        const refusal = error.refusal === "runner_unavailable" && isCodingAgentAddon(credential.agent)
          ? "addon_unavailable" : error.refusal;
        await audit(refusal);
        return { refusal };
      }
      throw error;
    }
  };

  const interactiveLogin = new InteractiveLoginManager({
    store,
    config,
    runner,
    dockerCredentialProbeOwner,
    verify: verifyCredentialById,
  });

  /**
   * One-shot `codex login status` / `claude doctor` in a throwaway container,
   * using the same mounts and env a real task would get — anything less would
   * verify a configuration the runner never sees. Bounded at
   * AUTH_VERIFY_TIMEOUT_MS: the probe is a foreground console action, and a
   * wedged docker pull must not hold the request open indefinitely.
   */
  /**
   * The slice of `AuthCheckOptions` this probe supplies. Derived from the
   * runner's own type rather than restated, so adding a required launch field
   * upstream breaks here at compile time instead of silently probing a
   * configuration the real task would not get.
   */
  type AuthCheckProbeOptions = Pick<
    AuthCheckOptions,
    "taskId" | "agent" | "runnerImage" | "env" | "executables" | "volumeMounts" | "dockerNetwork" | "abortSignal" | "live" | "reserveDisposableCredential"
  >;

  const runNativeProbe = async (
    agent: AuthConfigurableAgent,
    kind: "auth" | "models",
    options: ScopedNativeProbeOptions,
    scope: NativeProbeScope,
  ): Promise<ProbeResult & { stdoutText?: string }> => {
    const method = kind === "auth" ? "checkAuth" : "listModels";
    const probe = (runner as Partial<Pick<AgentRunner, "checkAuth" | "listModels">>)[method];
    if (typeof probe !== "function") {
      return { ok: false, code: "runner_unavailable" };
    }
    const taskId = options.taskId ?? `auth-${kind === "auth" ? "verify" : "models"}-${agent}-${Date.now()}-${randomBytes(4).toString("hex")}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), AUTH_VERIFY_TIMEOUT_MS);
    const output: string[] = [];
    const probeOptions: AuthCheckProbeOptions = {
      // Random suffix as well as the timestamp: two verifies for the same
      // agent in the same millisecond would otherwise pick the same container
      // name, and docker's name conflict (exit 125) would be persisted as a
      // credential failure.
      taskId,
      agent,
      runnerImage: runnerImageForAgent(config, agent),
      env: options.env,
      executables: runnerExecutables(config),
      volumeMounts: options.volumeMounts,
      dockerNetwork: config.runnerDockerNetwork,
      abortSignal: controller.signal,
      live: options.live,
    };
    const credentialId = scope.credentialId;
    if (dockerCredentialProbeOwner && agent === "codex" && probeOptions.live) {
      probeOptions.reserveDisposableCredential = (attemptId, engineId) =>
        dockerCredentialProbeOwner({ taskId, credentialId, attemptId, engineId }, AUTH_VERIFY_TIMEOUT_MS);
    }
    // The catalog IS the output, so stdout is accumulated whole rather than
    // sampled — but bounded in BYTES, not entries: each entry is a stream
    // chunk, so an entry cap says nothing about how much memory a misbehaving
    // executable can push into the server. stderr stays out of this buffer:
    // interleaving it would splice noise into the middle of a stdout line and
    // silently drop the model whose id line it broke.
    // A live check's stdout is kept too, but only to find its refresh
    // marker: a few short lines, so a far smaller bound.
    const MAX_STDOUT_BYTES = kind === "models" ? 2 * 1024 * 1024 : 64 * 1024;
    let stdoutText = "";
    const appendStdout = (chunk: string): void => {
      if ((kind !== "models" && !probeOptions.live) || stdoutText.length >= MAX_STDOUT_BYTES) return;
      stdoutText += chunk.slice(0, MAX_STDOUT_BYTES - stdoutText.length);
    };
    const limit = 20;
    // The last few lines carry the diagnosis (`Not logged in`, an expiry); the
    // head is banner noise. Bounded, and returned to the manager ONLY — this
    // string is never persisted, because a deployment can point the runner at
    // an arbitrary executable whose output could echo the credential.
    const detailTail = () => output.slice(-4).join(" ").replace(CODEX_LIVE_AUTH_REFRESHED_LINE, "").replace(CODEX_QUOTA_LINE, "")
      .trim().slice(0, 400) || undefined;
    /**
     * On timeout the container is killed asynchronously by the runner's abort
     * handler. Confirm it is really gone before telling the operator so — a
     * failed removal leaves a container holding the credential mount, and that
     * needs a name to check by hand, not a reassuring message.
     */
    const timeoutResult = async (): Promise<ProbeResult> => {
      const removed = await removeAuthCheckContainerResult(probeOptions.taskId);
      return {
        ok: false,
        code: "timeout",
        detail: removed
          ? `验证超时（60s），容器已终止${detailTail() ? `：${detailTail()}` : ""}`
          : `验证超时（60s），容器清理失败，请手动检查 ${probeOptions.taskId}-auth`,
      };
    };
    try {
      const exitCode = await probe.call(runner, probeOptions, {
        onStdout: (line) => { appendStdout(line); if (output.length < limit) output.push(line); },
        onStderr: (line) => { if (output.length < limit) output.push(line); },
      });
      if (probeOptions.live && !controller.signal.aborted) {
        const tail = detailTail();
        const detail = exitCode === 0 ? tail : tail ? `退出码 ${exitCode}：${tail}` : `退出码 ${exitCode}`;
        return { ...liveAuthProbeResult(exitCode, stdoutText), ...(detail ? { detail } : {}) };
      }
      if (exitCode === 0) {
        return { ok: true, code: "ok", stdoutText };
      }
      if (controller.signal.aborted) {
        return timeoutResult();
      }
      if (isCodingAgentAddon(agent) && isRunnerInfrastructureExitCode(exitCode)) {
        return { ok: false, code: "runner_unavailable" };
      }
      return {
        ok: false,
        code: "exit_nonzero",
        ...(detailTail() ? { detail: `退出码 ${exitCode}：${detailTail()}` } : { detail: `退出码 ${exitCode}` }),
      };
    } catch (error) {
      if (probeOptions.reserveDisposableCredential) {
        if (error instanceof Error && "code" in error && error.code === "credential_in_use") throw error;
        return { ok: false, code: "runner_unavailable" };
      }
      // Either signal counts as a timeout: our own controller fired, OR the
      // runner rejected with an AbortError because the container was killed.
      // Checking only `signal.aborted` misses the second, which is the shape a
      // real `docker run` failure arrives in.
      const aborted = controller.signal.aborted
        || (error instanceof Error && error.name === "AbortError");
      return aborted
        ? timeoutResult()
        : {
          ok: false,
          code: probeOptions.live ? "upstream_unconfirmed" : "exit_nonzero",
          detail: error instanceof Error ? error.message : String(error),
        };
    } finally {
      clearTimeout(timer);
    }
  };
  return { interactiveLogin, verifyCredentialById, runNativeProbe };
}

export interface CredentialVerifyRouteDeps {
  store: ServerAppDependencies["store"];
  userAuth: GitLabUserAuth;
  interactiveLogin: InteractiveLoginManager;
  verifyCredentialById: CredentialVerification["verifyCredentialById"];
}

export function registerCredentialVerifyRoutes(fastify: FastifyInstance, {
  store, userAuth, interactiveLogin, verifyCredentialById,
}: CredentialVerifyRouteDeps): void {
  /**
   * Per-credential verification (#82). Unlike the deployment-wide
   * `/api/auth-sources/:agent/verify` in http/auth-source-routes.ts — which stays as-is — this acts on
   * ONE credential row and only for the person who owns it. The gate itself is
   * shared with the credential CRUD routes so both cannot drift apart.
   */
  const requireCredentialOwner = createCredentialOwnerGate({ store, userAuth });
  // Exposed so the fatal-error path can stop live login containers before the
  // process exits. Without a handle here they would survive until the next
  // boot's reconcile sweep, each holding a RW mount of a plaintext credential
  // directory. No signal handler is added for this — that would change how the
  // deployed server shuts down today.
  fastify.decorate("interactiveLogin", interactiveLogin);

  fastify.post("/api/credentials/:id/verify", async (request, reply) => {
    const gate = await requireCredentialOwner(request, reply);
    if (!gate) return reply;
    const { credential, user } = gate;
    const run = await verifyCredentialById(credential, user);
    if ("refusal" in run) {
      if (run.refusal === "addon_unavailable" || run.refusal === "addon_service_changed" || run.refusal === "addon_login_changed") {
        return reply.code(run.refusal === "addon_unavailable" ? 503 : 409)
          .send({ error: addonCredentialMessages[run.refusal], code: run.refusal });
      }
      if (run.refusal === "runner_unavailable") {
        // 503, matching the model-catalog route: the deployment, not the
        // credential, is what is unavailable — and the row keeps whatever
        // verdict it already had.
        return reply.code(503).send({
          error: verificationTextFor("runner_unavailable"),
          code: "runner_unavailable",
        });
      }
      return reply.code(409).send({
        error: run.refusal === "disabled" ? "该凭证已被禁用" : "该凭证暂不支持验证",
        code: run.refusal === "disabled" ? "credential_disabled" : "credential_not_verifiable",
      });
    }
    const { outcome } = run;
    const updated = await store.getCredential(credential.id);
    return {
      verified: outcome.verified,
      ...(outcome.detail ? { detail: outcome.detail } : {}),
      credential: toCredentialSummary(updated ?? credential),
      ...(isCustomProviderMethod(credential.method) ? { connection: customProviderConnection(credential.method) } : {}),
    };
  });

  /**
   * Interactive credential login terminal (#82 P2-9). A sibling of the task
   * session ws (http/task-session.ts) but sharing none of its state: no attach token and no
   * `?token=` escape hatch — the path falls into `isGitLabUserProtectedRoute`'s
   * default branch, so the app-wide preValidation has already answered 401 for
   * an unauthenticated or cross-origin handshake by the time this runs. This
   * socket can drive a container that RW-mounts plaintext credentials; a cookie
   * is the only way in.
   */
  fastify.get("/api/credentials/:id/interactive-login/session", { websocket: true }, (socket, request) => {
    const credentialId = (request.params as { id: string }).id;
    void (async () => {
      const user = oauthUserFromRequest(request);
      const refusal = interactiveLoginHandshakeRefusal({
        oauthEnabled: userAuth.enabled,
        authenticated: Boolean(user),
      });
      if (refusal) return socket.close(refusal.code, refusal.reason);
      const { sessionId } = request.query as { sessionId?: string };
      return interactiveLogin.attach(credentialId, user!, socket, sessionId);
    })().catch(() => socket.close(1011, "Login session attach failed"));
  });
}
