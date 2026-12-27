import { quotaObserver, type QuotaTracker } from "../credential-quota.ts";
/**
 * 上游提供方装配（consolidation-plan-2026-11「阶段一零散退出项」S3）：代理令牌、操作员日志脱敏器、凭证加密密钥、
 * Copilot 认证管理器，以及提供方代理与网关代理的路由注册。原在 app.ts 的 createServerApp 里，逐字搬来；
 * 调用点仍在 cors 与其余路由注册之前，顺序不变。
 */
import { createTaskRedactor } from "@ci-agent/shared";
import type { FastifyInstance } from "fastify";
import type { PrismaClient } from "@prisma/client";

import type { ServerAppDependencies } from "../app.ts";
import { createNativeCodexModelAuthorization } from "../agents/codex/native-oauth-gateway.ts";
import { patternRedactionEnabled } from "../credential-redaction.ts";
import { CopilotAuthManager, ensureProviderProxyToken } from "../provider-auth.ts";
import { legacyCopilotProxyToken, providerResolvedFromTask } from "../provider-config.ts";
import { createCredentialDeliveryAudit, type CredentialDelivery } from "../credential-delivery.ts";
import type { ModelUpstream } from "../outbound-http.ts";
import { parseEncryptionKey } from "../token-cipher.ts";
import { registerCodexApiKeyGateway, registerDockerGeminiReviewGateway, registerGatewayProxy, registerSubstrateCodexGateway } from "./gateway-proxy.ts";
import type { GitLabUserAuth } from "./gitlab-user-auth.ts";
import { registerProviderProxy } from "./provider-proxy.ts";
import { authorizeChatGptSessionModel } from "./route-access.ts";

export interface ProviderAssemblyDeps {
  fastify: FastifyInstance;
  config: ServerAppDependencies["config"];
  store: ServerAppDependencies["store"];
  userAuth?: GitLabUserAuth;
  /** 转发鉴权用的凭证交付（1.6 C4）；app.ts 交来的是与吊销同一个实例。 */
  credentialDelivery: CredentialDelivery;
  /** 测试装配注入的 Copilot 认证管理器；不传时按部署配置新建。 */
  injectedCopilotAuth: CopilotAuthManager | undefined;
  /** 2.8 N1：模型上游出站（outbound-http.ts）；不传时用全局 fetch，与以前相同。 */
  modelUpstream?: ModelUpstream;
  nativeCodexRefreshDb?: PrismaClient;
  substrateCodexModel?: { issuer: string; project: { id: number; pathWithNamespace: string };
    scopedMrImplementation?: import("../runtime/substrate/review-config.ts").ScopedMrImplementation;
    additional?: readonly import("../runtime/substrate/review-receipt.ts").AdditionalReviewProject[] };
  substrateSessionIssuer?: string;
  observeQuota?: QuotaTracker;
}

export async function createProviderAssembly({ fastify, config, store, userAuth, credentialDelivery, injectedCopilotAuth, modelUpstream, nativeCodexRefreshDb, substrateCodexModel, substrateSessionIssuer, observeQuota: injectedObserveQuota }: ProviderAssemblyDeps) {
  // The legacy proxy token is persisted next to the provider credentials only
  // when the deployment still accepts it.
  if (config.providerProxyLegacyToken !== false) {
    config.providerProxyToken ??= await ensureProviderProxyToken(config.providerAuthDir).catch(() => undefined);
  }
  /**
   * Redaction for the two endpoints that hand raw task logs to an operator.
   *
   * The read side deliberately holds no CREDENTIAL token: the tokens a task
   * used were already redacted on the way in by the worker's task-level
   * redactor, and reading credential files per request would put file IO on a
   * polled endpoint. What is left is the deployment's own secrets plus the
   * shape fallback for anything the write side never knew to look for.
   *
   * Built after `providerProxyToken` is resolved above, and only once — the
   * values cannot change for the life of the process.
   */
  const operatorLogRedactor = createTaskRedactor({
    // 2.8 N1: the egress proxy password (outbound-http.ts) joins the deployment's own secrets.
    secrets: [config.gitlabToken, config.providerProxyToken, ...(modelUpstream?.redactionSecrets ?? [])],
    patterns: patternRedactionEnabled(config),
  });
  // Throws on a malformed value, but GitLabUserAuth's constructor already parsed
  // the same setting earlier in this startup path, so this adds no failure mode.
  const credentialEncryptionKey = parseEncryptionKey(config.gitlabUserTokenEncryptionKey);
  const copilotAuth = injectedCopilotAuth ?? new CopilotAuthManager({
    dir: config.providerAuthDir,
    // #82 P3-1: only this instance gets the per-credential capability; the
    // worker/session self-check managers stay file-only on purpose.
    store,
    ...(credentialEncryptionKey ? { encryptionKey: credentialEncryptionKey } : {}),
    ...(modelUpstream ? { fetcher: modelUpstream.fetch } : {}),
  });
  const observeQuota = injectedObserveQuota ?? quotaObserver(store, config);
  const recordModelRequest: typeof store.recordModelRequest = receipt => store.recordModelRequest(receipt);
  await registerProviderProxy(fastify, {
    observeQuota,
    copilot: copilotAuth,
    // 2.8 N1: Copilot inference goes out through the model-upstream fetch (the global fetch when no proxy is configured).
    ...(modelUpstream ? { fetcher: modelUpstream.fetch } : {}),
    proxyToken: legacyCopilotProxyToken(config),
    // 每任务令牌的校验经凭证交付接口（consolidation-plan-2026-11「1.6 的 MR 拆分」C4），与签发、吊销是同一个实例。
    taskTokens: credentialDelivery,
    // `message` 只用于排障日志，不入审计行。审计行由凭证交付的审计出口写（credential-delivery.ts，1.6 C4），
    // 字段与原来在这里写的逐字段相同：令牌明文与哈希不进 payload（审计表是项目 REPORTER+ 可读的），
    // result 的键集合与 task-launch-request.ts 保持一致（P4-1 按一种形状解析），projectId 用 0 哨兵。
    recordCredentialDenied: async ({ taskId, credentialId, message }) => {
      fastify.log.debug({ taskId, credentialId, message }, "proxy credential denied");
      await createCredentialDeliveryAudit(store).denied({ taskId, credentialId });
    },
  });
  await registerGatewayProxy(fastify, {
    observeQuota,
    store,
    encryptionKey: credentialEncryptionKey,
    // 自定义网关与 Copilot 共用令牌解析器，网关另校验令牌绑定的凭证。
    taskTokens: credentialDelivery,
    nativeClaude: { config, modelUpstream: modelUpstream ?? { fetch } },
  });

  if (config.codingAgentAddons?.some(entry => entry.dockerGeminiReview)) {
    await registerDockerGeminiReviewGateway(fastify, {
      config, store, taskTokens: credentialDelivery, observeQuota, modelUpstream: modelUpstream ?? { fetch },
    });
  }
  const nativeCodexAuthorization = createNativeCodexModelAuthorization({ config, store, db: nativeCodexRefreshDb,
    fetcher: modelUpstream?.fetch ?? fetch });
  if (substrateCodexModel) {
    if (!nativeCodexRefreshDb) throw new Error("Substrate review model gateway requires durable run authority");
    const { substrateActorVerifier } = await import("../runtime/substrate/review-intake.ts");
    const { SubstrateReviewReceipts } = await import("../runtime/substrate/review-receipt.ts");
    const { authorizeSubstrateCodexModel } = await import("../runtime/substrate/review-model-binding.ts");
    const { writeReviewModelUsage } = await import("../runtime/substrate/review-usage.ts");
    await registerSubstrateCodexGateway(fastify, {
      observeQuota, recordModelRequest,
      modelUpstream: modelUpstream ?? { fetch },
      authorize: authorizeSubstrateCodexModel({
        project: substrateCodexModel.project, additional: substrateCodexModel.additional, store,
        receipts: new SubstrateReviewReceipts(nativeCodexRefreshDb, undefined, substrateCodexModel.scopedMrImplementation),
        verify: substrateActorVerifier(substrateCodexModel.issuer), getAuthorization: nativeCodexAuthorization.withDiagnostics,
        recordUsage: (binding, usage) => writeReviewModelUsage(nativeCodexRefreshDb, { ...binding, project: binding.project ?? substrateCodexModel.project }, usage),
      }),
    });
  }
  const authorizeChatGptSession = userAuth?.enabled ? authorizeChatGptSessionModel(store, userAuth) : undefined;
  if (substrateSessionIssuer) {
    if (!nativeCodexRefreshDb || !userAuth?.enabled) throw new Error("Substrate Session requires durable GitLab model authorization");
    const { SubstrateSessionModelStore } = await import("../runtime/substrate/session-model-store.ts");
    const { registerSubstrateSessionModelGateway } = await import("../runtime/substrate/session-model-gateway.ts");
    await registerSubstrateSessionModelGateway(fastify, { issuer: substrateSessionIssuer,
      observeQuota, recordModelRequest,
      sessions: new SubstrateSessionModelStore(nativeCodexRefreshDb), credentials: store,
      getAuthorization: nativeCodexAuthorization, modelUpstream: modelUpstream ?? { fetch },
      authorizeOwner: authorizeChatGptSessionModel(store, userAuth, "substrate"),
    });
  }
  await registerCodexApiKeyGateway(fastify, {
    observeQuota, recordModelRequest,
    store,
    config,
    taskTokens: credentialDelivery,
    modelUpstream: modelUpstream ?? { fetch },
    async getNativeCodexOAuth(credential, scope, denied) {
      if (scope.sessionId) {
        const session = await store.getSession(scope.taskId);
        if (session?.id !== scope.sessionId || session.gitlabUserId === undefined ||
            !await authorizeChatGptSession?.({ taskId: scope.taskId,
              sessionId: scope.sessionId, gitlabUserId: session.gitlabUserId })) return;
      } else {
        const task = await store.getTask(scope.taskId);
        const provider = task && providerResolvedFromTask(task);
        if (provider?.gateway !== "codex-native-oauth" || provider.credentialId !== credential.id) return;
      }
      return nativeCodexAuthorization.withDiagnostics(credential, denied);
    },
  });

  return { operatorLogRedactor, credentialEncryptionKey, copilotAuth };
}
