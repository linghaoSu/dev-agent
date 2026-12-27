/**
 * 凭证交付接口（consolidation-plan-2026-11「1.6 的 MR 拆分」C1；规划见共享笔记 phase1-1.6-credential-delivery-plan.md）。
 *
 * **只抽象、不改变任何凭证的交付方式。** 把 Copilot 网关已有的四个部件收到一个接口后面：
 * - 每任务令牌的签发、吊销、校验（原样转调 proxy-task-token.ts 的 ProxyTaskTokenService）；
 * - 令牌进容器的方式，env 还是文件（原样转调 proxy-token-file.ts 的 deliveryCapability、proxyTokenDeliveryFor、writeProxyTokenFile）；
 * - 转发时的审计出口（credential_denied，字段与 C1 之前 app.ts 自己写的逐字段相同；C4 起 http/provider-assembly.ts 改用它）；
 * - 转发路由的鉴权（resolve，与 http/provider-proxy.ts 现在收的 ProviderProxyTokenLookup 同形）。
 * 令牌格式、有效期、表结构、文件路径、env 名、转发路由、部署级静态令牌开关都不动。
 *
 * 已接线：
 * - C3（!579）：session.ts 交互会话的签发、交付方式判定、写令牌文件与吊销；
 * - C4：http/provider-proxy.ts 转发鉴权的 resolve（经 http/provider-assembly.ts 交入）；app.ts 的取消选项（REVOKE_PROXY_TASK_TOKENS）
 *   与凭证解绑、index.ts 的凭证停用、http/credentials.ts 删除凭证时的吊销；http/provider-assembly.ts 的 credential_denied 审计
 *   改由 createCredentialDeliveryAudit 写。
 * - C2：worker.ts 业务任务的签发、交付方式判定、写令牌文件、收尾与取消时的吊销（index.ts 交入同一个实例）。
 * - 2.8 N8：http/gateway-proxy.ts 的自定义网关只认绑定凭证的任务或会话令牌，经 http/provider-assembly.ts 交入同一个实例的 resolve。
 * 每任务令牌的签发、吊销、校验都经本接口。Copilot 的签发失败 → 部署级静态令牌 → 按 native 重算的回退链仍在 worker：
 * 按 native 重算要用 worker 的启动参数装配（providerLaunchForAgent），不属于凭证交付；日志原文不变。
 *
 * 不放进 ModulePorts：能力模块不签发、不交付凭证。
 */
import type { AppConfig } from "./config.ts";
import { isCustomProviderMethod } from "./custom-provider.ts";
import type { IssuedProxyTaskToken, ProxyTaskTokenService } from "./proxy-task-token.ts";
import {
  deliveryCapability,
  proxyTokenDeliveryFor,
  writeProxyTokenFile,
  type ProxyTokenDelivery,
  type ProxyTokenDeliveryCapability,
  type ProxyTokenFileHandle,
} from "./proxy-token-file.ts";
import type { AuditStore, CreateAuditEventInput, ProxyTaskTokenFilter } from "./store.ts";

/**
 * 由网关交付的凭证方式。1.6 只有 Copilot；2.8 N5 加自定义网关（`custom`，对应 provider-config.ts 的 custom 一族：
 * openai_responses / openai_chat / anthropic_messages / openai_chat_as_anthropic）；之后再接 Codex API key（N9a）。
 */
export type DeliveredCredentialMethod = "copilot" | "custom" | "codex-apikey" | "codex-native-oauth";

/** 一次签发的输入，与 ProxyTaskTokenService.issue 同形（会话作用域、rotate 都原样透传）。 */
export type CredentialDeliveryIssueInput = Parameters<ProxyTaskTokenService["issue"]>[0];

export interface CredentialDelivery {
  readonly method: DeliveredCredentialMethod;
  /** 签发一枚每任务令牌；明文只返回这一次。失败照常抛出，回退由调用方决定（与现在相同）。 */
  issue(input: CredentialDeliveryIssueInput): Promise<IssuedProxyTaskToken>;
  /** 按任务（可带会话）、凭证或令牌哈希吊销，返回吊销的行数。 */
  revoke(filter: ProxyTaskTokenFilter): Promise<number>;
  /** 转发路由鉴权：未知、已吊销、已过期一律返回空。 */
  resolve(candidate: string): Promise<{ credentialId: string; taskId: string; sessionId?: string } | undefined>;
  /** 令牌进容器的方式上限，只看三条与 provider 无关的事实。 */
  capability(input: ProxyTokenDeliveryCapability): ProxyTokenDelivery;
  /** 最终判定：上限为 file、本次是这种方式、且有令牌可交付时才走 file。 */
  deliveryFor(input: { capability: ProxyTokenDelivery; tokenAvailable: boolean }): ProxyTokenDelivery;
  /** 把令牌写成容器要 bind 的文件；失败抛出，由调用方回退到 env（与现在相同）。 */
  writeTokenFile(taskId: string, token: string): Promise<ProxyTokenFileHandle>;
}

/** 交付实现的构造输入：两种方式共用同一个令牌服务与凭证目录配置。 */
interface TokenServiceDeliveryDeps {
  tokens: ProxyTaskTokenService;
  config: Pick<AppConfig, "credentialsRoot" | "credentialsRootHost">;
}

/**
 * 经每任务令牌交付的实现，各方式只差 `method` 与交给 proxyTokenDeliveryFor 的 `provider`。签发、吊销、resolve、交付方式上限、
 * 写令牌文件全部原样转调，所以同一张令牌表在每种方式下口径相同。
 */
function createTokenServiceDelivery(input: TokenServiceDeliveryDeps & {
  method: DeliveredCredentialMethod;
  provider: "copilot" | "custom";
}): CredentialDelivery {
  const { tokens, config, method, provider } = input;
  return {
    method,
    issue: (issueInput) => tokens.issue(issueInput),
    revoke: (filter) => tokens.revoke(filter),
    resolve: (candidate) => tokens.resolve(candidate),
    capability: (capabilityInput) => deliveryCapability(capabilityInput),
    deliveryFor: ({ capability, tokenAvailable }) => proxyTokenDeliveryFor({ capability, provider, tokenAvailable }),
    // custom 的 deliveryFor 恒为 env（proxyTokenDeliveryFor 只给 copilot 选 file），调用方不会为它走到这里。
    writeTokenFile: (taskId, token) => writeProxyTokenFile(config, taskId, token),
  };
}

export function createCopilotCredentialDelivery(deps: TokenServiceDeliveryDeps): CredentialDelivery {
  return createTokenServiceDelivery({ ...deps, method: "copilot", provider: "copilot" });
}

/**
 * 自定义网关的交付实现（consolidation-plan-2026-11 阶段二 2.8 N5）。令牌与 Copilot 共用同一张表、同一个
 * ProxyTaskTokenService（签发、吊销、resolve 的口径完全相同）；网关路由 `/proxy/gateway/:credentialId` 用 resolve 鉴权时
 * 另要求令牌绑定的凭证就是路由参数（http/gateway-proxy.ts）。令牌只经 env 进沙箱：文件交付只给 Copilot
 * （proxyTokenDeliveryFor 只在 provider 为 copilot 时选 file），所以 writeTokenFile 虽在接口上，调用方不会为 custom 走到它。
 *
 * 自 N7a 起，交互会话通过注册表签发。自 N7b 起，业务任务也使用同一个注册表签发。
 */
export function createCustomCredentialDelivery(deps: TokenServiceDeliveryDeps): CredentialDelivery {
  return createTokenServiceDelivery({ ...deps, method: "custom", provider: "custom" });
}

/** N9b delivers the Codex API-key task token through the environment. */
export function createCodexApiKeyCredentialDelivery(deps: TokenServiceDeliveryDeps): CredentialDelivery {
  return createTokenServiceDelivery({ ...deps, method: "codex-apikey", provider: "custom" });
}

export function createCodexNativeOAuthCredentialDelivery(deps: TokenServiceDeliveryDeps): CredentialDelivery {
  return createTokenServiceDelivery({ ...deps, method: "codex-native-oauth", provider: "custom" });
}

/** Console actions only. Routine expiry, rotation and failed duplicate cancels are not user revocations. */
export async function revokeConsoleTaskTokens(
  delivery: Pick<CredentialDelivery, "revoke">,
  store: Pick<AuditStore, "createAuditEvent">,
  filter: { taskId: string } | { credentialId: string },
  context: Pick<CreateAuditEventInput, "actor" | "projectId" | "mergeRequestIid" | "issueIid">,
): Promise<void> {
  const count = await delivery.revoke(filter).catch(() => undefined);
  if (count === 0) return;
  // Do not serialize the filter, a bearer, its hash or any upstream failure text.
  await store.createAuditEvent({
    ...context,
    ...("taskId" in filter ? { taskId: filter.taskId } : { credentialId: filter.credentialId }),
    action: "task_token_revoke",
    source: "console",
    result: count === undefined ? "failed" : "ok",
    ...(count !== undefined && { detail: String(count) }),
  }).catch(() => undefined);
  if (count === undefined) throw new Error("Task token revocation unconfirmed");
}

export interface CredentialDeliveryAudit {
  /** 每任务令牌鉴权通过、但背后的凭证不可用（转发时）。 */
  denied(input: { taskId: string; credentialId: string }): Promise<void>;
}

/**
 * 字段与 C4 之前 app.ts / provider-assembly.ts 自己写的逐字段相同：令牌明文与哈希不进审计行（审计表是项目 REPORTER+ 可读的）；
 * result 的键集合与 task-launch-request.ts 保持一致（P4-1 按同一种形状解析）；projectId 用 0 哨兵（代理层拿不到项目）。
 */
export function createCredentialDeliveryAudit(store: Pick<AuditStore, "createAuditEvent">): CredentialDeliveryAudit {
  return {
    async denied({ taskId, credentialId }) {
      await store.createAuditEvent({
        action: "credential_denied",
        source: "system",
        result: JSON.stringify({
          reason: "credential_unusable",
          retryable: false,
          via: "proxy",
        }),
        taskId,
        credentialId,
        projectId: 0,
      });
    },
  };
}

/**
 * 凭证行的方式对应的交付方式（阶段二 2.8 N7a）：copilot 是 `copilot`，四种自定义网关方式（openai_responses / openai_chat /
 * anthropic_messages / openai_chat_as_anthropic）都是 `custom`；其余（原生凭证）不经网关，返回空。
 */
export function deliveredMethodOf(method: string | undefined): DeliveredCredentialMethod | undefined {
  if (method === "copilot") return "copilot";
  return isCustomProviderMethod(method) ? "custom" : undefined;
}

/** 按凭证方式取交付实现；没有注册的方式返回空（即仍由沙箱内文件或真实 key 交付，不经网关）。 */
export interface CredentialDeliveryRegistry {
  forMethod(method: string): CredentialDelivery | undefined;
}

export function createCredentialDeliveryRegistry(deliveries: readonly CredentialDelivery[]): CredentialDeliveryRegistry {
  const byMethod = new Map<string, CredentialDelivery>();
  for (const delivery of deliveries) {
    if (byMethod.has(delivery.method)) throw new Error(`Duplicate credential delivery for ${delivery.method}`);
    byMethod.set(delivery.method, delivery);
  }
  return { forMethod: (method) => byMethod.get(method) };
}
