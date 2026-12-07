import type { AgentName, Task } from "@ci-agent/shared";

import type { CredentialAttribution, CredentialAttributionResolver } from "./credential-attribution.ts";
import { credentialDeniedNote } from "./credential-attribution.ts";
import {
  credentialAttributionOf,
  resolveCredential,
  type CredentialDeniedReason,
  type CredentialResolution,
  type CredentialResolutionOk,
  type CredentialResolverCache,
  type CredentialResolverGitLab,
  type CredentialResolverStore,
  type ResolveCredentialInput,
} from "./credential-resolver.ts";
import {
  CREDENTIAL_SCOPE_RETRY_COUNT_KEY,
  type CredentialAuditRecord,
} from "./credential-scope.ts";
import { CopilotCredentialUnusableError, CopilotUnreachableError, ProviderAuthError, type CopilotAuthManager } from "./provider-auth.ts";
import type { CredentialMethod, CreateAuditEventInput } from "./store.ts";

/**
 * 路由阶段（非解析阶段）的拒绝原因。与 CredentialDeniedReason 是两套取值域：
 * 这三个值永远不由 resolveCredential 产出，混进解析层联合会打破
 * credential-resolver 的 DENIED_PRIORITY 与 task-launch-request.test 的穷举锁。
 */
export type CredentialRouteDeniedReason =
  | "proxy_unavailable"
  | "copilot_token_invalid"
  | "copilot_unreachable";

/**
 * 闸门本身或其后的凭证注入查询抛错（store 故障等）。既不是解析层也不是路由层的
 * 结论，而是「没能得出结论」：按可重试处理，绝不回落部署级全局凭证。
 */
export type CredentialLookupErrorReason = "credential_lookup_error";

/** 闸门 outcome 对外暴露的 reason 取值域 = 解析层 ∪ 路由层 ∪ 查询异常。 */
export type CredentialGateReason = CredentialDeniedReason | CredentialRouteDeniedReason | CredentialLookupErrorReason;

/** copilot 路由在本次启动是否真的可用。method=copilot 时才被调用。 */
export type CopilotRouteVerdict =
  | { ok: true }
  /** 凭证密文缺失或解密失败 / 行已停用 → 不可重试 */
  | { ok: false; reason: "proxy_unavailable" }
  /** GitHub 明确拒绝 → 不可重试 */
  | { ok: false; reason: "copilot_token_invalid" }
  /** 429 / 5xx / 网络故障 → 可重试，文案不得表述为「令牌已吊销」 */
  | { ok: false; reason: "copilot_unreachable" };

export type CopilotRouteProbe = (input: { credentialId: string }) => Promise<CopilotRouteVerdict>;

/** Validate the selected account before issuing a scoped launch token. */
export function createCopilotRouteProbe(copilotAuth: Pick<CopilotAuthManager, "getBearerForCredential">): CopilotRouteProbe {
  return async ({ credentialId }) => {
    try {
      await copilotAuth.getBearerForCredential(credentialId, { untracked: true });
      return { ok: true };
    } catch (error) {
      if (error instanceof CopilotUnreachableError) return { ok: false, reason: "copilot_unreachable" };
      if (error instanceof CopilotCredentialUnusableError) return { ok: false, reason: "proxy_unavailable" };
      if (error instanceof ProviderAuthError) return { ok: false, reason: "copilot_token_invalid" };
      throw error;
    }
  };
}

/**
 * 闸门对调用方（worker）的唯一输出。worker 不读 retryable，只按 kind
 * 分派副作用、遵守 halt，并在 allowed 时复用 resolution 启动任务。
 * 每个变体的 halt 都是字面量常量，中止语义因此在类型层面可判定。
 */
export type CredentialScopeGateOutcome =
  /** 闸门未运行（session 未注入闸门或闸门本身不可用）。调用方必须原样继续，且不得写任何日志/审计。 */
  | { kind: "skipped"; halt: false }
  /**
   * 解析成功。闸门不写日志：归属行由盖印块输出。
   * credential_used 审计不在这里发，它挂在盖印块上（那里才等于「确实启动过」）。
   */
  | {
    kind: "allowed";
    halt: false;
    resolution: CredentialResolutionOk;
    attribution: CredentialAttribution;
  }
  /**
   * 可重试原因（解析层 access_check_unavailable / 路由层 copilot_unreachable /
   * 闸门或注入查询抛错 credential_lookup_error）+ 未超限。worker 必须：先把 retryCount 写回 payload（CAS），
   * CAS 成功再 enqueueTask(delayMs)，然后 return true。
   */
  | {
    kind: "retry";
    halt: true;
    reason: "access_check_unavailable" | "copilot_unreachable" | CredentialLookupErrorReason;
    delayMs: number;
    nextRetryCount: number;
    audit: CredentialAuditRecord;
    logLine: string;
  }
  /** 硬失败。worker 执行 CAS + 终态收尾 + 备注 + 日志 + 审计后 return true。 */
  | {
    kind: "blocked";
    halt: true;
    reason: CredentialGateReason;
    audit: CredentialAuditRecord;
    logLine: string;
    errorMessage: string;
    comment: string;
  };

export interface CredentialScopeGateInput {
  task: Task;
  publicBaseUrl: string;
  /** 触发者身份缺失（auto-fix / 无 OAuth 部署）→ 只解析 system 层。 */
  actorless: boolean;
  /** 已消耗的重试次数（从 payload 读）。 */
  retryCount: number;
  /**
   * 与 P2-1 的入参保持子集关系，避免两处口径漂移：
   * store / gitlab / cache / now / logger 由工厂闭包提供，不出现在这个 seam 上。
   */
  resolve: (
    input: Pick<
      ResolveCredentialInput,
      "agent" | "projectId" | "projectPath" | "explicitCredentialId" | "actorless"
    >,
  ) => Promise<CredentialResolution>;
  /**
   * copilot 路由可用性探测。缺省 = 不探测（等价今天）。只在
   * 解析出的 method 为 copilot 时被调用。
   */
  copilotRoute?: CopilotRouteProbe;
}

export type CredentialScopeGateRunner = (input: {
  task: Task;
  retryCount: number;
}) => Promise<CredentialScopeGateOutcome>;

/** 凭证闸门允许的自动重试次数；超过即落 BLOCKED。 */
export const CREDENTIAL_SCOPE_RETRY_LIMIT = 3;
export const CREDENTIAL_SCOPE_RETRY_MS = 30_000;

/**
 * 归属 + 解析事实的并集。CredentialAttribution 的超集，故可直接当它用：
 * P1-8 的 CredentialAttributionResolver seam 一行不改，而盖印块仍能读出 method。
 */
export interface CredentialAttributionWithMethod extends CredentialAttribution {
  method: CredentialMethod;
  /** Present on production resolutions; optional for legacy test/custom seams. */
  bindingId?: string;
  modelMapping?: Record<string, string>;
}

export function hasMethod(attribution: CredentialAttribution): attribution is CredentialAttributionWithMethod {
  return typeof (attribution as Partial<CredentialAttributionWithMethod>).method === "string";
}

/**
 * consolidation-plan-2026-11 2.9 R4a / R5: an AX run under the rollout (a Docker main backend with RUNNER_AX_PROJECTS) on a
 * native credential that Docker runs may refresh without the AX lock — one bound at the group, system or explicit layer, or
 * the deployment's own native login (no credential) — gets this warning line; the run goes on. Only the native route of an
 * OAuth (or method-less) credential warns. Both the worker's R4a check and the Session's (R5) call this. In production
 * neither side reaches the deployment's-native-login text: the worker calls this only after its credential injection check
 * passed, and a Session with no binding is refused by the credential scope gate index.ts always wires into the
 * SessionManager (debt-list D-55). Only a test wiring without a gate reaches it.
 */
export function axRolloutCredentialWarning(input: {
  agent: string;
  provider: string;
  credential?: Pick<CredentialAttribution, "source"> & { method?: CredentialMethod };
}): string | undefined {
  const { credential } = input;
  // A string method other than oauth is skipped, as the worker's `hasMethod` reads it; a method-less credential warns.
  if (input.provider !== "default" || credential?.source === "project"
    || (typeof credential?.method === "string" && credential.method !== "oauth")) return undefined;
  return `AX rollout warning: ${input.agent} runs on AX with ${credential
    ? `a native credential bound at the ${credential.source} layer`
    : "the deployment's native login"}, which Docker tasks may also refresh; bind a native OAuth credential to this project alone`;
}

/**
 * 临时读取器：P2-2 扩完 providerRequestFromTask 后删掉本函数并改调它。
 * 当前 payload 上没有任何生产者写 credentialId，故实际恒返回 undefined。
 */
export function explicitCredentialIdFromTask(task: Task): string | undefined {
  const payload = task.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined;
  }
  const request = (payload as { providerRequest?: unknown }).providerRequest;
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    return undefined;
  }
  const credentialId = (request as { credentialId?: unknown }).credentialId;
  return typeof credentialId === "string" && credentialId !== "" ? credentialId : undefined;
}

/** 已消耗的重试次数；非法/缺失一律按 0。 */
export function credentialScopeRetryCountOf(task: Task): number {
  const payload = task.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return 0;
  }
  const raw = (payload as Record<string, unknown>)[CREDENTIAL_SCOPE_RETRY_COUNT_KEY];
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

function actorOf(task: Task) {
  return task.approvalActor ?? task.triggerActor;
}

/**
 * 落库投影。store 的 AuditEvent 没有 ownerUsername 列，直接透传会被静默丢弃；
 * 这里显式剥掉它（它已编码进 result JSON），而不是 `as` 强转。
 */
export function credentialAuditToStoreInput(record: CredentialAuditRecord): CreateAuditEventInput {
  const { ownerUsername: _ownerUsername, ...rest } = record;
  return rest;
}

export function credentialUsedAuditRecord(input: {
  task: Task;
  agent: AgentName;
  /** The superset is what this task's own resolver returns; the narrow shape is what P2-6's other injection sources may hand over. */
  credential: CredentialAttribution | CredentialAttributionWithMethod;
}): CredentialAuditRecord {
  const { task, agent, credential } = input;
  return {
    action: "credential_used",
    source: "system",
    ...(actorOf(task) ? { actor: actorOf(task) } : {}),
    projectId: task.project.id,
    taskId: task.id,
    credentialId: credential.credentialId,
    ownerUsername: credential.ownerUsername,
    ...(task.mergeRequest ? { mergeRequestIid: task.mergeRequest.iid } : {}),
    ...(task.issue ? { issueIid: task.issue.iid } : {}),
    result: JSON.stringify({
      source: credential.source,
      ownerUsername: credential.ownerUsername,
      agent,
      // 缺键与 null 的语义差别会传导到 P2-11 的聚合，故省略而非填 undefined。
      ...(hasMethod(credential) ? { method: credential.method } : {}),
    }),
  };
}

function credentialDeniedAuditRecord(input: {
  task: Task;
  resolution: Extract<CredentialResolution, { ok: false }>;
  explicitCredentialId?: string;
}): CredentialAuditRecord {
  const { task, resolution, explicitCredentialId } = input;
  return {
    action: "credential_denied",
    source: "system",
    ...(actorOf(task) ? { actor: actorOf(task) } : {}),
    projectId: task.project.id,
    taskId: task.id,
    ...(explicitCredentialId ? { credentialId: explicitCredentialId } : {}),
    ...(task.mergeRequest ? { mergeRequestIid: task.mergeRequest.iid } : {}),
    ...(task.issue ? { issueIid: task.issue.iid } : {}),
    result: JSON.stringify({
      reason: resolution.reason,
      retryable: resolution.retryable,
      requestedAgent: task.agent,
      ...(explicitCredentialId ? { explicitCredentialId } : {}),
      exclusions: resolution.exclusions,
    }),
  };
}

/**
 * 路由阶段的拒绝审计。键集合与 credentialDeniedAuditRecord 一致，另加
 * `via: "copilot_route"` —— P4-1 据此区分「解析阶段拒绝」与「路由阶段拒绝」。
 * credentialId 必填：路由被拒时解析已成功，具体是哪条凭证不可用是已知事实。
 */
function routeDeniedAuditRecord(input: {
  task: Task;
  credentialId: string;
  ownerUsername?: string;
  reason: CredentialRouteDeniedReason;
  retryable: boolean;
}): CredentialAuditRecord {
  const { task, credentialId, ownerUsername, reason, retryable } = input;
  return {
    action: "credential_denied",
    source: "system",
    ...(actorOf(task) ? { actor: actorOf(task) } : {}),
    projectId: task.project.id,
    taskId: task.id,
    credentialId,
    ...(ownerUsername ? { ownerUsername } : {}),
    ...(task.mergeRequest ? { mergeRequestIid: task.mergeRequest.iid } : {}),
    ...(task.issue ? { issueIid: task.issue.iid } : {}),
    result: JSON.stringify({
      reason,
      retryable,
      requestedAgent: task.agent,
      exclusions: [],
      via: "copilot_route",
    }),
  };
}

function deniedLogLine(task: Task, reason: CredentialGateReason): string {
  return `凭证解析被拒：reason=${reason} agent=${task.agent} projectId=${task.project.id}`;
}

/**
 * 路由阶段的日志。措辞刻意不含「失效/吊销」：copilot_unreachable 只说明 GitHub
 * 暂时不可达，把它写成令牌已被吊销会把运维引向删凭证重连这条错误处置。
 */
function routeDeniedLogLine(task: Task, reason: CredentialRouteDeniedReason): string {
  return `Copilot 路由不可用：reason=${reason} agent=${task.agent} projectId=${task.project.id}`;
}

function isRouteReason(reason: CredentialGateReason): reason is CredentialRouteDeniedReason {
  return reason === "proxy_unavailable" || reason === "copilot_token_invalid" || reason === "copilot_unreachable";
}

function gateLogLine(task: Task, reason: CredentialGateReason): string {
  if (reason === "credential_lookup_error") return `凭证门禁 / 注入查询异常：reason=${reason} agent=${task.agent} projectId=${task.project.id}`;
  return isRouteReason(reason) ? routeDeniedLogLine(task, reason) : deniedLogLine(task, reason);
}

/**
 * 唯一允许出现在 errorMessage 与 GitLab 备注里的措辞。具体 reason / ownerUsername /
 * credentialId 一律只进 addLog 与审计 result：errorMessage 会经终态状态备注与
 * /api/tasks 外泄给项目 REPORTER+，可见范围宽于任务详情。
 */
function deniedErrorMessage(agent: AgentName): string {
  return `未找到可用凭证：请项目 Maintainer 绑定 ${agent} 凭证后重新触发`;
}

/**
 * 闸门 / 注入查询抛错时唯一允许外泄的措辞，与 deniedErrorMessage 同口径：错误原文
 * （可能带库表、连接串等内部细节）只进 addLog。刻意区别于「未找到可用凭证」——
 * 这不是缺绑定，引导去重新绑定只会让人删掉一条好好的凭证。
 * `retryHint` 说明调用方的后续动作（重试已用尽 / 会话请重新打开）。
 */
export function credentialLookupErrorMessage(retryHint: string): string {
  return `凭证门禁 / 凭证注入查询异常（不是缺少凭证，无需重新绑定）：${retryHint}`;
}

const LOOKUP_ERROR_RETRY_EXHAUSTED_HINT =
  `已自动重试 ${CREDENTIAL_SCOPE_RETRY_LIMIT} 次仍未恢复，请稍后重新触发；持续出现请联系 CI Agent 管理员`;
const LOOKUP_ERROR_NO_RETRY_HINT = "请稍后重新触发；持续出现请联系 CI Agent 管理员";

/** 重试用尽或无法重入队时贴到 MR / issue 的备注。不带错误原文与凭证信息。 */
export function credentialLookupErrorNote(input: { agent: string; retried: boolean }): string {
  return [
    "### CI Agent 凭证门禁 / 凭证注入查询异常",
    "",
    `本次任务在检查 ${input.agent} 凭证时查询失败（不是缺少凭证，无需重新绑定）${input.retried ? `，已自动重试 ${CREDENTIAL_SCOPE_RETRY_LIMIT} 次仍未恢复` : ""}。`,
    "",
    "请稍后重新触发该任务；持续出现请联系 CI Agent 管理员检查服务状态。",
  ].join("\n");
}

/**
 * 闸门本身（或闸门放行后的凭证注入查询）抛错时的 outcome。与 access_check_unavailable
 * 走同一条重试链路：未超限 → retry（CREDENTIAL_SCOPE_RETRY_MS 后重入队，次数写进
 * payload 的 CREDENTIAL_SCOPE_RETRY_COUNT_KEY）；超限 → blocked（BLOCKED_CREDENTIAL_SCOPE）。
 * 不再「照常启动、挂全局凭证」。
 */
export function credentialLookupErrorOutcome(input: {
  task: Task;
  retryCount: number;
  stage: "gate" | "injection";
  error: unknown;
}): Extract<CredentialScopeGateOutcome, { kind: "retry" | "blocked" }> {
  const { task, retryCount, stage, error } = input;
  const audit: CredentialAuditRecord = {
    action: "credential_denied",
    source: "system",
    ...(actorOf(task) ? { actor: actorOf(task) } : {}),
    projectId: task.project.id,
    taskId: task.id,
    ...(task.mergeRequest ? { mergeRequestIid: task.mergeRequest.iid } : {}),
    ...(task.issue ? { issueIid: task.issue.iid } : {}),
    result: JSON.stringify({
      reason: "credential_lookup_error",
      retryable: true,
      requestedAgent: task.agent,
      exclusions: [],
      via: stage === "gate" ? "credential_gate" : "credential_injection",
    }),
  };
  const detail = error instanceof Error ? error.message : String(error);
  const rawLine = `${stage === "gate" ? "凭证门禁" : "凭证注入查询"}异常：reason=credential_lookup_error agent=${task.agent} projectId=${task.project.id} error=${detail}`;
  if (retryCount < CREDENTIAL_SCOPE_RETRY_LIMIT) {
    return {
      kind: "retry",
      halt: true,
      reason: "credential_lookup_error",
      delayMs: CREDENTIAL_SCOPE_RETRY_MS,
      nextRetryCount: retryCount + 1,
      audit,
      logLine: `${rawLine}，${CREDENTIAL_SCOPE_RETRY_MS / 1000} 秒后重试（第 ${retryCount + 1}/${CREDENTIAL_SCOPE_RETRY_LIMIT} 次）`,
    };
  }
  return {
    kind: "blocked",
    halt: true,
    reason: "credential_lookup_error",
    audit,
    logLine: `${rawLine}，已重试 ${CREDENTIAL_SCOPE_RETRY_LIMIT} 次，停止`,
    errorMessage: credentialLookupErrorMessage(LOOKUP_ERROR_RETRY_EXHAUSTED_HINT),
    comment: credentialLookupErrorNote({ agent: task.agent, retried: true }),
  };
}

/** 无重试通道（RUNNING 恢复路径等）时直接失败用的 errorMessage。 */
export function credentialLookupErrorNoRetryMessage(): string {
  return credentialLookupErrorMessage(LOOKUP_ERROR_NO_RETRY_HINT);
}

export async function runCredentialScopeGate(
  input: CredentialScopeGateInput,
): Promise<CredentialScopeGateOutcome> {
  const { task, publicBaseUrl, actorless, retryCount, resolve, copilotRoute } = input;
  const explicitCredentialId = explicitCredentialIdFromTask(task);

  const resolution = await resolve({
    agent: task.agent,
    projectId: task.project.id,
    projectPath: task.project.pathWithNamespace,
    ...(explicitCredentialId ? { explicitCredentialId } : {}),
    actorless,
  });

  if (resolution.ok) {
    const attribution = credentialAttributionOf(resolution);
    // 路由由 method 决定，copilot 路由链路坏掉不再降级为原生凭证，
    // 所以「能不能走」必须在建容器前判掉。这是尽早拒绝的优化，不是唯一防线：
    // providerLaunchForResolved 自身也校验（RUNNING 恢复路径绕过本闸门）。
    if (resolution.method === "copilot" && copilotRoute) {
      const verdict = await copilotRoute({ credentialId: resolution.credentialId });
      if (!verdict.ok) {
        const retryable = verdict.reason === "copilot_unreachable";
        const audit = routeDeniedAuditRecord({
          task,
          credentialId: resolution.credentialId,
          ...(attribution.ownerUsername ? { ownerUsername: attribution.ownerUsername } : {}),
          reason: verdict.reason,
          retryable,
        });
        const rawLine = routeDeniedLogLine(task, verdict.reason);
        if (retryable && retryCount < CREDENTIAL_SCOPE_RETRY_LIMIT) {
          return {
            kind: "retry",
            halt: true,
            reason: "copilot_unreachable",
            delayMs: CREDENTIAL_SCOPE_RETRY_MS,
            nextRetryCount: retryCount + 1,
            audit,
            logLine: `${rawLine}，${CREDENTIAL_SCOPE_RETRY_MS / 1000} 秒后重试（第 ${retryCount + 1}/${CREDENTIAL_SCOPE_RETRY_LIMIT} 次）`,
          };
        }
        return {
          kind: "blocked",
          halt: true,
          reason: verdict.reason,
          audit,
          logLine: rawLine,
          errorMessage: deniedErrorMessage(task.agent),
          comment: credentialDeniedNote({ agent: task.agent, consoleUrl: consoleUrlOf(publicBaseUrl) }),
        };
      }
    }
    // 归属行由 P1-8 的盖印块输出，闸门不重复一遍。
    return { kind: "allowed", halt: false, resolution, attribution };
  }

  const audit = credentialDeniedAuditRecord({ task, resolution, explicitCredentialId });
  const rawLogLine = deniedLogLine(task, resolution.reason);

  if (resolution.reason === "access_check_unavailable" && retryCount < CREDENTIAL_SCOPE_RETRY_LIMIT) {
    return {
      kind: "retry",
      halt: true,
      reason: "access_check_unavailable",
      delayMs: CREDENTIAL_SCOPE_RETRY_MS,
      nextRetryCount: retryCount + 1,
      audit,
      logLine: `${rawLogLine}，${CREDENTIAL_SCOPE_RETRY_MS / 1000} 秒后重试（第 ${retryCount + 1}/${CREDENTIAL_SCOPE_RETRY_LIMIT} 次）`,
    };
  }

  return {
    kind: "blocked",
    halt: true,
    reason: resolution.reason,
    audit,
    logLine: rawLogLine,
    errorMessage: deniedErrorMessage(task.agent),
    comment: credentialDeniedNote({ agent: task.agent, consoleUrl: consoleUrlOf(publicBaseUrl) }),
  };
}

/** enqueueTask 缺失的部署形态：retry 必须降级为 blocked，不能留下无声卡 PENDING 的任务。 */
export function blockedOutcomeFrom(
  outcome: Extract<CredentialScopeGateOutcome, { kind: "retry" }>,
  input: { task: Task; publicBaseUrl: string },
): Extract<CredentialScopeGateOutcome, { kind: "blocked" }> {
  return {
    kind: "blocked",
    halt: true,
    reason: outcome.reason,
    audit: outcome.audit,
    logLine: `${gateLogLine(input.task, outcome.reason)}（重入队不可用，直接阻断）`,
    ...(outcome.reason === "credential_lookup_error"
      ? {
        errorMessage: credentialLookupErrorNoRetryMessage(),
        comment: credentialLookupErrorNote({ agent: input.task.agent, retried: false }),
      }
      : {
        errorMessage: deniedErrorMessage(input.task.agent),
        comment: credentialDeniedNote({
          agent: input.task.agent,
          consoleUrl: consoleUrlOf(input.publicBaseUrl),
        }),
      }),
  };
}

/** 控制台设置页；项目级绑定入口上线后（P1-10/P1-11）改成项目深链。 */
function consoleUrlOf(publicBaseUrl: string): string {
  return `${publicBaseUrl.replace(/\/$/, "")}/settings`;
}

export interface CredentialGateDependencies {
  store: CredentialResolverStore;
  gitlab: CredentialResolverGitLab;
  cache: CredentialResolverCache;
  config: {
    publicBaseUrl: string;
    agentAuthManagerUsers?: readonly string[];
  };
  /** 无 OAuth 部署时恒 true：只解析 system 层。 */
  actorless?: (task: Task) => boolean;
  /** copilot 路由可用性探测；缺省 = 不探测。 */
  copilotRoute?: CopilotRouteProbe;
  now?: () => number;
  logger?: { warn(obj: unknown, msg: string): void };
}

function resolverFor(deps: CredentialGateDependencies) {
  return (
    input: Pick<
      ResolveCredentialInput,
      "agent" | "projectId" | "projectPath" | "explicitCredentialId" | "actorless"
    >,
  ) =>
    resolveCredential({
      ...input,
      ...(deps.config.agentAuthManagerUsers ? { agentAuthManagerUsers: deps.config.agentAuthManagerUsers } : {}),
      store: deps.store,
      gitlab: deps.gitlab,
      cache: deps.cache,
      ...(deps.now ? { now: deps.now } : {}),
      ...(deps.logger ? { logger: deps.logger } : {}),
    });
}

function actorlessOf(deps: CredentialGateDependencies, task: Task): boolean {
  return deps.actorless ? deps.actorless(task) : !actorOf(task)?.gitlabUserId;
}

export function createCredentialScopeGateRunner(deps: CredentialGateDependencies): CredentialScopeGateRunner {
  const resolve = resolverFor(deps);
  return ({ task, retryCount }) =>
    runCredentialScopeGate({
      task,
      publicBaseUrl: deps.config.publicBaseUrl,
      actorless: actorlessOf(deps, task),
      retryCount,
      resolve,
      ...(deps.copilotRoute ? { copilotRoute: deps.copilotRoute } : {}),
    });
}

/** P1-8 的盖印钩子。解析失败时返回 undefined，盖印、归属日志、备注归属行整块跳过。 */
export function createCredentialAttributionResolver(
  deps: CredentialGateDependencies,
): CredentialAttributionResolver {
  const resolve = resolverFor(deps);
  return async (task) => {
    const resolution = await resolve({
      agent: task.agent,
      projectId: task.project.id,
      projectPath: task.project.pathWithNamespace,
      ...(explicitCredentialIdFromTask(task) ? { explicitCredentialId: explicitCredentialIdFromTask(task) } : {}),
      actorless: actorlessOf(deps, task),
    });
    if (!resolution.ok) {
      return undefined;
    }
    // CredentialAttribution 的超集：多出的 method 不被 mergeProviderResolvedPayload
    // 投影，payload 形状与 P1-8 合入时一致。
    const withMethod: CredentialAttributionWithMethod = {
      ...credentialAttributionOf(resolution),
      method: resolution.method,
      bindingId: resolution.bindingId,
      ...(resolution.modelMapping ? { modelMapping: resolution.modelMapping } : {}),
    };
    return withMethod;
  };
}
