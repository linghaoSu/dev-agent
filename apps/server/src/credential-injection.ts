import { isCodingAgentAddon, type AgentName } from "@ci-agent/shared";
import { addonCredentialIssue } from "./coding-agent-addons.ts";

import type { AppConfig } from "./config.ts";
import { credentialHostDir, credentialServerDir } from "./credential-dirs.ts";
import type { CredentialMethod } from "./store.ts";
import { isCustomProviderMethod } from "./custom-provider.ts";

/**
 * 本次启动实际使用的凭证。undefined = 调用点未接线（无闸门的保留调用点）；
 * 解析抛错不再产出 undefined，调用方按「凭证门禁 / 凭证注入查询异常」重试或失败。
 */
export interface CredentialInjection {
  credentialId: string;
  /** 容器里真正跑的 agent（= task.agent），不是 AgentCredential.agent（copilot 为 null）。 */
  agent: AgentName;
  method: CredentialMethod;
  /**
   * 宿主机凭证目录。copilot 恒 undefined —— 它没有 storageDir，令牌注入走
   * providerInjection.env（P3-3 才改文件注入）。
   */
  hostDir?: string;
  /** server 进程侧同一目录，供脱敏等消费方直接读 token 字段，避免反推路径。 */
  serverDir?: string;
}

export type MissingCredentialInjectionCause =
  | "no-credential"
  | "root-host-unset"
  | "no-storage-dir"
  | "copilot-on-native-route";

export class MissingCredentialInjectionError extends Error {
  readonly reason: MissingCredentialInjectionCause;
  /**
   * 允许出现在 task.errorMessage 与 GitLab 备注里的措辞。`message` 带着部署配置
   * 线索（变量名、路由细节），只进 addLog 与审计——口径与 P2-3 的
   * `deniedErrorMessage` 一致：errorMessage 的可见范围宽于任务详情。
   */
  readonly userMessage: string;

  constructor(reason: MissingCredentialInjectionCause, message: string, userMessage: string) {
    super(message);
    this.name = "MissingCredentialInjectionError";
    this.reason = reason;
    this.userMessage = userMessage;
  }
}

/**
 * enforce 下的第二道防线（主闸门在 P2-3 的 PENDING 阶段）。native（apikey/oauth）
 * 方法必须有 hostDir，否则容器会挂空目录跑起来，并把「凭证被上游拒绝」记到用户头上。
 *
 * `actualProvider` 是本次启动真正走的路由（`providerLaunch.resolved.provider`）：
 * copilot 凭证只能经代理使用，一旦实际走原生路由，容器会既无凭证目录也无配置目录
 * 变量，必须在这里拦下而不是让它以 auth 失败收场。
 */
export function assertInjectionUnderEnforce(
  injection: CredentialInjection | undefined,
  actualProvider?: string,
): asserts injection is CredentialInjection {
  const userMessage = (agent: AgentName | undefined) =>
    `未找到可用凭证：请项目 Maintainer 绑定 ${agent ?? "对应 agent"} 凭证后重新触发`;
  if (!injection) {
    throw new MissingCredentialInjectionError(
      "no-credential",
      "凭证作用域已启用，但本次运行未解析到可用凭证",
      userMessage(undefined),
    );
  }
  if (((injection.agent === "codex" && (injection.method === "apikey" || injection.method === "oauth")) ||
    ((injection.agent === "claude" || injection.agent === "addon-agy") && injection.method === "apikey")) && actualProvider === "custom" &&
      !injection.hostDir && !injection.serverDir) {
    return;
  }
  if (injection.method === "copilot" || isCustomProviderMethod(injection.method)) {
    // copilot 没有凭证目录，令牌走 provider 注入，缺 hostDir 是正常形态——
    // 前提是本次确实走代理路由。
    const expectedProvider = injection.method === "copilot" ? "copilot" : "custom";
    if (actualProvider === undefined || actualProvider === expectedProvider) {
      return;
    }
    throw new MissingCredentialInjectionError(
      "copilot-on-native-route",
      `凭证作用域已启用，但解析到的凭证只能经 ${injection.method === "copilot" ? "Copilot 代理" : "自定义 Provider"}路由使用，本次路由不匹配（provider=${actualProvider}）`,
      userMessage(injection.agent),
    );
  }
  if (injection.hostDir) {
    return;
  }
  throw new MissingCredentialInjectionError(
    "root-host-unset",
    "凭证作用域已启用，但未配置 CREDENTIALS_ROOT_HOST，无法把凭证目录挂进容器",
    userMessage(injection.agent),
  );
}

/**
 * 启动期前置校验。未配置 CREDENTIALS_ROOT_HOST 是纯配置错误：逐任务
 * FAILED 才暴露的代价是全量任务失败，这里把故障窗口压到零。
 */
export function assertCredentialScopeConfig(
  config: Pick<AppConfig, "credentialsRootHost">,
): void {
  if (config.credentialsRootHost) {
    return;
  }
  throw new Error(
    "凭证作用域需要配置 CREDENTIALS_ROOT_HOST（且与 CREDENTIALS_ROOT 指向同一宿主目录）",
  );
}

export interface ResolveCredentialInjectionInput {
  config: AppConfig;
  agent: AgentName;
  /** 取自盖印后的 `payload.providerResolved.credentialId`。 */
  credentialId: string | undefined;
  codexApiKeyGateway?: boolean;
  codexNativeOAuthGateway?: boolean;
  claudeApiKeyGateway?: boolean;
  dockerGeminiReview?: boolean;
  getCredential: (id: string) => Promise<{ agent?: AgentName; method: CredentialMethod; storageDir?: string; id?: string;
    addonServiceId?: string; addonLoginMethod?: string; disabledReason?: string } | undefined>;
}

/**
 * 取不到凭证行时返回 undefined（= 明确判定「无凭证」，调用方可 fail-closed）。
 * `getCredential` 抛出的错误原样透出：调用方要靠错误把「明确无凭证」与「解析过程
 * 失败」分开处理，后者按「凭证门禁 / 凭证注入查询异常」重试或失败，绝不回落全局凭证。
 */
export async function resolveCredentialInjection(
  input: ResolveCredentialInjectionInput,
): Promise<CredentialInjection | undefined> {
  const { config, agent, credentialId, getCredential } = input;
  if (!credentialId) {
    return undefined;
  }
  const credential = await getCredential(credentialId);
  if (!credential || ((isCodingAgentAddon(agent) || isCodingAgentAddon(credential.agent)) &&
      (agent !== credential.agent || credential.disabledReason !== undefined || addonCredentialIssue(config, credential)))) {
    return undefined;
  }
  // storageDir 按 schema 约定等于 id，旧行可能未回填。
  const storageDir = credential.storageDir ?? credential.id ?? credentialId;
  return {
    credentialId,
    agent,
    method: credential.method,
    ...(credential.method === "copilot" || isCustomProviderMethod(credential.method) ||
      (agent === "codex" && ((input.codexApiKeyGateway && credential.method === "apikey") ||
        (input.codexNativeOAuthGateway && credential.method === "oauth"))) ||
      (agent === "claude" && input.claudeApiKeyGateway && credential.method === "apikey") ||
      (agent === "addon-agy" && input.dockerGeminiReview && credential.method === "apikey") ? {} : {
      hostDir: credentialHostDir(config, storageDir),
      serverDir: credentialServerDir(config, storageDir),
    }),
  };
}
