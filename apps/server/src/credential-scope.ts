import type { ActorIdentity } from "@ci-agent/shared";

import type { AuditEvent } from "./store.ts";

/**
 * payload 上记录已消耗重试次数的键；只在凭证闸门重试（access_check_unavailable / copilot_unreachable / credential_lookup_error）时写。
 * 放在这个叶子模块而非 credential-gate.ts，是为了让 provider-config.ts 的
 * payloadWithoutProviderResolved 也能剥掉它而不形成循环依赖。
 */
export const CREDENTIAL_SCOPE_RETRY_COUNT_KEY = "credentialScopeRetryCount";

/**
 * 复制 payload 到新任务时剥掉重试计数。上一条任务耗尽的预算不该跟着走：
 * 继承下来的话，新任务遇到第一次 GitLab 抖动就直接阻断，一次重试都没有。
 */
export function payloadWithoutCredentialScopeRetryCount(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return payload;
  }
  const record = payload as Record<string, unknown>;
  if (!(CREDENTIAL_SCOPE_RETRY_COUNT_KEY in record)) {
    return payload;
  }
  const { [CREDENTIAL_SCOPE_RETRY_COUNT_KEY]: _dropped, ...rest } = record;
  return rest;
}

export type CredentialAuditAction = "credential_used" | "credential_denied" | "credential_disabled";

/**
 * 审计事件形状：store.CreateAuditEventInput 的子集 + credentialId / ownerUsername。
 * 字段与 store.ts 的 AuditEvent 逐一对应；action 与 credentialId 已由 P1-1 并入
 * AuditAction 与审计表列，ownerUsername 仍需编码进 result。
 * 调用方直接 store.createAuditEvent，本类型只约束入参形状，不提供写入实现。
 */
export interface CredentialAuditRecord {
  action: CredentialAuditAction;
  /** 凭证事件由 worker/server 自身产生，固定 "system"。 */
  source: AuditEvent["source"];
  /** 触发者；运维据此判断「该给谁补绑定」，缺失则只能靠 projectId 猜。 */
  actor?: ActorIdentity;
  /** 当前为字符串（P2-11 再定结构化约定），随 store 的定义自动跟随。 */
  result: AuditEvent["result"];
  projectId: number;
  taskId?: string;
  /** 涉及的凭证；P4-1 的 GET /api/credentials/:id/audit 按此字段查使用历史。 */
  credentialId?: string;
  /** 凭证 owner 用户名，便于运维直接定位补绑对象（凭证已删/未绑时 actor 不足以还原）。 */
  ownerUsername?: string;
  mergeRequestIid?: number;
  issueIid?: number;
}
