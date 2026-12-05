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
import type { acquireAxManualCredentialReservation } from "../ax-credential-reservation.ts";
import { actorIdentityFromOAuth } from "../actor-identity.ts";
import type { AuthConfigurableAgent } from "../agent-auth.ts";
import { AUTH_VERIFY_TIMEOUT_MS, type ProbeResult } from "../auth-sources.ts";
import { runnerEnvForMergeRequest, runnerExecutableMounts, runnerExecutables, runnerImageForAgent, runnerVolumeMounts, credentialContainerDir, credentialMounts } from "../runner-options.ts";
import { credentialHostDir, credentialServerDir } from "../credential-dirs.ts";
import { credentialFingerprintForDir, readCredentialTokenFields } from "../credential-storage.ts";
import { CODEX_LIVE_AUTH_REFRESHED_LINE, CredentialProbeRefusedError, isDeploymentLevelCopilotRow, liveAuthProbeResult, runCredentialAuthProbe, verificationTextFor, type CredentialProbeRefusal, type CredentialVerifyOutcome } from "../credential-verify.ts";
import { InteractiveLoginManager, interactiveLoginHandshakeRefusal } from "../interactive-login.ts";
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
  /** Only the logger: an AX probe that could not start is logged with the step that failed. */
  fastify: Pick<FastifyInstance, "log">;
  axCredentialDb: ServerAppDependencies["axCredentialDb"];
  dockerCredentialProbeOwner?: ServerAppDependencies["dockerCredentialProbeOwner"];
  axConfirmLoginStopped: ServerAppDependencies["axConfirmLoginStopped"];
  axNativeCredentialAgents: ServerAppDependencies["axNativeCredentialAgents"];
  axConfirmProbeStopped: ServerAppDependencies["axConfirmProbeStopped"];
}

export interface CredentialVerification {
  interactiveLogin: InteractiveLoginManager;
  verifyCredentialById(
    credential: AgentCredentialRecord,
    user: AuthenticatedGitLabUser | undefined,
    options?: { auditDetail?: "interactive_login"; axReservation?: Awaited<ReturnType<typeof acquireAxManualCredentialReservation>> },
  ): Promise<{ outcome: CredentialVerifyOutcome } | { refusal: CredentialProbeRefusal }>;
  runNativeProbe(
    agent: AuthConfigurableAgent,
    kind: "auth" | "models",
    overrides?: Partial<Pick<AuthCheckOptions, "taskId" | "agent" | "runnerImage" | "env" | "executables" | "volumeMounts" | "dockerNetwork" | "abortSignal" | "live">>,
    scope?: { credentialId?: string; inherited?: Awaited<ReturnType<typeof acquireAxManualCredentialReservation>> },
  ): Promise<ProbeResult & { stdoutText?: string }>;
}

export function createCredentialVerification({
  config, store, runner, copilotAuth, credentialEncryptionKey, fastify,
  axCredentialDb, axConfirmLoginStopped, axNativeCredentialAgents, axConfirmProbeStopped, dockerCredentialProbeOwner,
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

  /** The operator only sees "运行环境暂不可用"; keep the AX step that failed
   * (gRPC code and message of the sandbox call, never probe output) in the log. */
  const logAxProbeUnavailable = (taskId: string, error: object): void => {
    const { message, cause } = error as { message?: unknown; cause?: { code?: unknown; details?: unknown; message?: unknown } };
    fastify.log.warn({ taskId, code: cause?.code, cause: String(cause?.details ?? cause?.message ?? "").slice(0, 300) },
      String(message ?? "AX credential probe unavailable").slice(0, 300));
  };

  const runCredentialNativeProbe = async (
    credential: AgentCredentialRecord,
    storageDir: string,
    inherited?: Awaited<ReturnType<typeof acquireAxManualCredentialReservation>>,
  ): Promise<ProbeResult> => {
    const agent = credential.agent as AuthConfigurableAgent;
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
      env: credentialProbeEnv(),
      volumeMounts: [
        ...credentialMounts(agent, hostDir, config),
        ...runnerExecutableMounts(config),
      ],
    }, { credentialId: credential.id, inherited });
    return result;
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
    options?: { auditDetail?: "interactive_login"; axReservation?: Awaited<ReturnType<typeof acquireAxManualCredentialReservation>> },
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
      const outcome = await runCredentialAuthProbe(credential, {
        store,
        probeNative: (row, dir) => runCredentialNativeProbe(row, dir, options?.axReservation),
        probeCopilot: async (row) => {
          try {
            if (row.encryptedMaterial) {
              // The row's own token, so the verdict belongs to this credential.
              await copilotAuth.getBearerForCredential(row.id, { forceRefresh: true });
            } else if (isDeploymentLevelCopilotRow(row)) {
              // Material lives in github-copilot.json: the global exchange IS
              // this row's exchange. (Unreachable today — the migration row
              // carries its own ciphertext and takes the branch above. It waits
              // for a genuinely material-less deployment-level row from P4-3;
              // if P4-3 mints none, delete this branch with the flag.)
              await copilotAuth.getBearer({ forceRefresh: true });
            } else {
              // Defence in depth: runCredentialAuthProbe refuses this shape
              // before calling us, and a refusal must not become a 已验证=false
              // verdict written onto the row.
              throw new CredentialProbeRefusedError(
                "not_verifiable",
                `copilot credential ${row.id} has no material of its own`,
              );
            }
            return { ok: true, code: "ok" as const };
          } catch (error) {
            if (error instanceof CredentialProbeRefusedError) throw error;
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
        await audit(error.refusal);
        return { refusal: error.refusal };
      }
      throw error;
    }
  };

  const interactiveLogin = new InteractiveLoginManager({
    store,
    config,
    runner,
    ...(axCredentialDb ? { axCredentialDb, axConfirmStopped: axConfirmLoginStopped, axLoginAgents: axNativeCredentialAgents } : {}),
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
    /**
     * Per-credential probes replace the taskId, env and mounts; everything else
     * (timeout, abort handling, container cleanup) stays shared so the two
     * routes cannot drift on the parts that matter when a probe wedges.
     */
    overrides?: Partial<AuthCheckProbeOptions>,
    scope?: { credentialId?: string; inherited?: Awaited<ReturnType<typeof acquireAxManualCredentialReservation>> },
  ): Promise<ProbeResult & { stdoutText?: string }> => {
    const method = kind === "auth" ? "checkAuth" : "listModels";
    const probe = (runner as Partial<Pick<AgentRunner, "checkAuth" | "listModels">>)[method];
    if (typeof probe !== "function") {
      return { ok: false, code: "runner_unavailable" };
    }
    if (axCredentialDb && (!axConfirmProbeStopped ||
        (axNativeCredentialAgents && !axNativeCredentialAgents.includes(agent)))) return { ok: false, code: "runner_unavailable" };
    const taskId = overrides?.taskId ?? `auth-${kind === "auth" ? "verify" : "models"}-${agent}-${Date.now()}-${randomBytes(4).toString("hex")}`;
    const execute = async (reservation?: Awaited<ReturnType<typeof acquireAxManualCredentialReservation>>): Promise<ProbeResult & { stdoutText?: string }> => {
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
        env: runnerEnvForMergeRequest(config),
        executables: runnerExecutables(config),
        volumeMounts: runnerVolumeMounts(config, { agent, skillStore: false }),
        dockerNetwork: config.runnerDockerNetwork,
        abortSignal: controller.signal,
        ...overrides,
      };
      const credentialId = scope?.credentialId;
      if (!axCredentialDb && dockerCredentialProbeOwner && credentialId && agent === "codex" && probeOptions.live) {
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
      // Set when the adapter failed on local reads before any checkpoint or
      // remote call: there is no sandbox or process whose stop needs proof.
      let unstarted = false;
      // The last few lines carry the diagnosis (`Not logged in`, an expiry); the
      // head is banner noise. Bounded, and returned to the manager ONLY — this
      // string is never persisted, because a deployment can point the runner at
      // an arbitrary executable whose output could echo the credential.
      const detailTail = () => output.slice(-4).join(" ").replace(CODEX_LIVE_AUTH_REFRESHED_LINE, "")
        .trim().slice(0, 400) || undefined;
      /**
       * On timeout the container is killed asynchronously by the runner's abort
       * handler. Confirm it is really gone before telling the operator so — a
       * failed removal leaves a container holding the credential mount, and that
       * needs a name to check by hand, not a reassuring message.
       */
      const timeoutResult = async (): Promise<ProbeResult> => {
        if (axCredentialDb) return { ok: false, code: "timeout", detail: "验证超时（60s），需确认远程探针停止" };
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
        if (axCredentialDb && error && typeof error === "object" && "axLoginUnstarted" in error && error.axLoginUnstarted === true) {
          unstarted = true;
          logAxProbeUnavailable(taskId, error);
          return { ok: false, code: "runner_unavailable" };
        }
        // AX preparation failed before the native CLI ran, so it cannot judge this credential.
        if (axCredentialDb && error && typeof error === "object" && "axLoginPrepared" in error && error.axLoginPrepared === true) {
          logAxProbeUnavailable(taskId, error);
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
            code: "exit_nonzero",
            detail: error instanceof Error ? error.message : String(error),
          };
      } finally {
        clearTimeout(timer);
        if (reservation) {
          try {
            if (!unstarted) await axConfirmProbeStopped!(probeOptions.taskId);
            const { completeAxManualProbe } = await import("../ax-credential-reservation.ts");
            await completeAxManualProbe(axCredentialDb!, reservation, probeOptions.taskId);
          } catch {
            throw Object.assign(new Error("认证探针结束尚未确认，凭证占用已保留"), { statusCode: 503, code: "probe_completion_unconfirmed" });
          }
        }
      }
    };
    if (!axCredentialDb) return execute();
    const { axNativeCredentialKey, acquireAxManualCredentialReservation, releaseAxManualCredentialReservation, bindAxManualProbe } = await import("../ax-credential-reservation.ts");
    const key = axNativeCredentialKey(agent, scope?.credentialId);
    const inherited = scope?.inherited;
    if (inherited && inherited.key !== key) throw new Error("AX probe reservation differs from its credential");
    const reservation = inherited ?? await acquireAxManualCredentialReservation(axCredentialDb, key, `manual-probe:${taskId}`);
    await bindAxManualProbe(axCredentialDb, reservation, taskId);
    const result = await execute(reservation);
    if (!inherited) await releaseAxManualCredentialReservation(axCredentialDb, reservation);
    return result;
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
      return interactiveLogin.attach(credentialId, user!, socket);
    })().catch(() => socket.close(1011, "Login session attach failed"));
  });
}
