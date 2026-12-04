/**
 * 凭证 owner 失效每日巡检（#82 P2-11）。
 *
 * 巡检把 GitLab 上已被停用/注销的 owner 名下凭证打上 `disabledReason`，并写一条
 * `credential_disabled` 审计。置位是**持久化**的单向操作：巡检不会把恢复 active 的
 * owner 的凭证重新启用，恢复出口是 `PATCH /api/admin/credentials/:id`。
 *
 * 开关默认关闭（见 `startCredentialOwnerSweep`）：`disabledReason` 有若干读者
 * （绑定端点、系统兜底、管理员列表的 systemBound 标记、验证按钮），置位会改变这些
 * 地方的可见行为。
 */

import {
  DEFAULT_CREDENTIAL_OWNER_SWEEP_CONFIG,
  type AppConfig,
} from "./config.ts";
import type { CredentialAuditRecord } from "./credential-scope.ts";
import type {
  AgentCredentialRecord,
  AuditEvent,
  CreateAuditEventInput,
  CredentialSummary,
  UpdateCredentialPatch,
} from "./store.ts";

/** 窄接口：单测只需造这 4 个方法，不必实现整个 TaskStore。签名与 TaskStore 一致。 */
export interface CredentialOwnerSweepStore {
  /** Summary 而非完整行：巡检只用 id/owner/disabledReason，不该把 copilot 密文载入内存。 */
  listAllCredentialSummaries(): Promise<CredentialSummary[]>;
  getCredential(id: string): Promise<AgentCredentialRecord | undefined>;
  updateCredential(id: string, patch: UpdateCredentialPatch): Promise<AgentCredentialRecord | undefined>;
  createAuditEvent(input: CreateAuditEventInput): Promise<AuditEvent>;
}

/** 与 `CredentialResolverGitLab.getUser` 同形，真实 `GitLabClient` 结构上满足。 */
export interface CredentialOwnerSweepGitLab {
  getUser(userId: number): Promise<{ id?: number; username?: string; state?: string } | undefined>;
}

/**
 * 刻意不用 `Pick<CredentialResolverCache, "invalidateOwner">`：那会剥掉
 * `credentialResolverCacheBrand`，而这道品牌正是「防手写 fake 混进解析器」的闸。
 * 真实 cache 结构上满足本接口，可直接传入。
 */
export interface OwnerCacheInvalidator {
  invalidateOwner(ownerGitlabUserId: number): void;
}

export interface CredentialOwnerSweepLogger {
  info(obj: unknown, msg: string): void;
  warn(obj: unknown, msg: string): void;
  error(obj: unknown, msg: string): void;
}

export interface CredentialOwnerSweepResult {
  scanned: number;
  ownersQueried: number;
  disabledBlocked: number;
  disabledDeleted: number;
  /** GitLab 5xx / 网络错误 / 白名单外的未知 state：本轮跳过，下轮重试。 */
  skippedOwners: number;
  /** owner id 非正整数（迁移哨兵 0 等）：不可判定，永不查 GitLab。 */
  skippedSentinelOwners: number;
  /** 单条凭证置位抛错（DB 约束、并发删除等）：跳过该条，不影响其余 owner。 */
  updateFailures: number;
  auditFailures: number;
  /** 置位后的容器失效回调抛错：只计数，不回滚置位、不中断巡检。 */
  invalidationFailures: number;
  durationMs: number;
}

export interface RunCredentialOwnerSweepOnceInput {
  store: CredentialOwnerSweepStore;
  gitlab: CredentialOwnerSweepGitLab;
  cache?: OwnerCacheInvalidator;
  logger?: CredentialOwnerSweepLogger;
  now?: () => number;
  /**
   * 置位并写完审计后触发：该凭证起过的 retained 容器（P2-7）与进行中的交互登录
   * 容器（P2-9）都要停掉——它们仍 RW 挂着该凭证目录。缺省只置位。
   * best-effort：停不掉不回滚置位，也不中断后续凭证。
   */
  onCredentialDisabled?: (
    credentialId: string,
    disabledReason: CredentialDisabledReason,
  ) => Promise<void> | void;
}

export interface StartCredentialOwnerSweepInput extends RunCredentialOwnerSweepOnceInput {
  config: Pick<AppConfig, "credentialOwnerSweep">;
  onError?: (error: unknown) => void;
}

export type CredentialDisabledReason = "owner_blocked" | "owner_deleted";

/**
 * 已知失效状态白名单。GitLab 私有部署可能返回自定义 state，未来版本也可能新增合法
 * 过渡态，故这里只列**确认为失效**的取值。
 */
export const KNOWN_INACTIVE_GITLAB_STATES: readonly string[] = [
  "blocked",
  "blocked_pending_approval",
  "deactivated",
  "ldap_blocked",
];

export type OwnerVerdict =
  | { kind: "active" }
  | { kind: "disabled"; reason: CredentialDisabledReason }
  | { kind: "skip" };

/**
 * 判定 owner 是否应触发凭证置位。
 *
 * 与 `credential-resolver.ts` 的 `ownerActive` **有意不同**：后者是
 * `state === "active"` 的 fail-closed 口径，误判只影响 5 分钟缓存窗口；巡检写的是
 * 持久化列，误判代价是凭证被永久置死、需人工恢复。故这里改 fail-open——只有命中
 * 已知失效白名单才置位，state 缺失/空串/未知值/任何异常一律跳过（下一轮重试）。
 * 请勿「修正」成与 `ownerActive` 一致。
 */
export function ownerVerdictOf(user: { state?: string } | undefined, error?: unknown): OwnerVerdict {
  // 异常优先：调用方把 getUser 的 reject 原样传进来，此时 user 恒为 undefined，
  // 不能与「GitLab 明确答 404」的 undefined 混为一谈。
  if (error !== undefined) {
    return { kind: "skip" };
  }
  // GitLabClient.getUser 把 404 转成 undefined，即 owner 账号已不存在。
  if (user === undefined) {
    return { kind: "disabled", reason: "owner_deleted" };
  }
  if (user.state === "active") {
    return { kind: "active" };
  }
  if (typeof user.state === "string" && KNOWN_INACTIVE_GITLAB_STATES.includes(user.state)) {
    return { kind: "disabled", reason: "owner_blocked" };
  }
  return { kind: "skip" };
}

/**
 * `AuditEvent.source` 是封闭联合，三个凭证事件写入点都只能是 `"system"`，
 * 触发路径因此编码进 `result` JSON 的 `via` 键。
 */
export function credentialDisabledAuditRecord(input: {
  credential: Pick<AgentCredentialRecord, "id" | "ownerGitlabUserId" | "ownerUsername">;
  disabledReason: CredentialDisabledReason;
  ownerState?: string;
}): CredentialAuditRecord {
  const { credential, disabledReason, ownerState } = input;
  return {
    action: "credential_disabled",
    source: "system",
    // 凭证级事件的哨兵：AuditEvent 早于「服务级资源」的概念，projectId 必填。
    projectId: 0,
    credentialId: credential.id,
    ownerUsername: credential.ownerUsername,
    result: JSON.stringify({
      via: "owner-sweep",
      disabledReason,
      ownerGitlabUserId: credential.ownerGitlabUserId,
      ownerUsername: credential.ownerUsername,
      ...(ownerState ? { ownerState } : {}),
    }),
  };
}

/** 落库投影：store 的 AuditEvent 没有 ownerUsername 列（它已编码进 result）。 */
function toStoreInput(record: CredentialAuditRecord): CreateAuditEventInput {
  const { ownerUsername: _ownerUsername, ...rest } = record;
  return rest;
}

export async function runCredentialOwnerSweepOnce(
  input: RunCredentialOwnerSweepOnceInput,
): Promise<CredentialOwnerSweepResult> {
  const { store, gitlab, cache, logger, onCredentialDisabled } = input;
  const clock = input.now ?? Date.now;
  const startedAt = clock();
  const result: CredentialOwnerSweepResult = {
    scanned: 0,
    ownersQueried: 0,
    disabledBlocked: 0,
    disabledDeleted: 0,
    skippedOwners: 0,
    skippedSentinelOwners: 0,
    updateFailures: 0,
    auditFailures: 0,
    invalidationFailures: 0,
    durationMs: 0,
  };

  const rows = await store.listAllCredentialSummaries();
  result.scanned = rows.length;

  const owners = new Map<number, CredentialSummary[]>();
  for (const credential of rows) {
    // 内存 store 用 delete 清列，故 `== null` 同时覆盖 undefined 与 null。
    if (credential.disabledReason != null) continue;
    const ownerId = credential.ownerGitlabUserId;
    if (!Number.isInteger(ownerId) || ownerId <= 0) {
      // 迁移在 owner 判定失败时写 SENTINEL_OWNER_USER_ID=0。查 GET /users/0 会得到
      // 404 → 被判 owner_deleted → 把系统级兜底凭证永久置死。
      result.skippedSentinelOwners += 1;
      logger?.warn(
        { credentialId: credential.id, ownerGitlabUserId: ownerId },
        "凭证 owner 巡检：跳过 owner 不可判定的凭证（迁移哨兵值）",
      );
      continue;
    }
    const bucket = owners.get(ownerId);
    if (bucket) bucket.push(credential);
    else owners.set(ownerId, [credential]);
  }

  for (const [ownerId, credentials] of owners) {
    result.ownersQueried += 1;
    let user: { state?: string } | undefined;
    let verdict: OwnerVerdict;
    try {
      user = await gitlab.getUser(ownerId);
      verdict = ownerVerdictOf(user);
    } catch (error: unknown) {
      verdict = ownerVerdictOf(undefined, error);
    }

    if (verdict.kind === "active") continue;
    if (verdict.kind === "skip") {
      result.skippedOwners += 1;
      logger?.warn(
        { ownerGitlabUserId: ownerId, state: user?.state },
        "凭证 owner 巡检：owner 状态不可判定，本轮跳过",
      );
      continue;
    }

    let disabledAny = false;
    for (const credential of credentials) {
      // 单条凭证的读-改-写整体容错：listAllCredentialSummaries 的顺序是确定的，若
      // 让某一行的异常冒泡出整个函数，排在它之后的 owner 会在每一轮被同一行挡住
      // 而永久饿死——巡检看上去天天在跑，实际只处理前半段。
      let fresh: AgentCredentialRecord | undefined;
      try {
        // 读-改-写而非条件更新：TaskStore 没有条件更新 API。多实例并发下最坏是同一
        // 凭证写出两条相同审计（列状态不变）。
        fresh = await store.getCredential(credential.id);
        if (!fresh || fresh.disabledReason != null) continue;
        await store.updateCredential(credential.id, { disabledReason: verdict.reason });
      } catch (error: unknown) {
        result.updateFailures += 1;
        logger?.error(
          { err: error, credentialId: credential.id, ownerGitlabUserId: ownerId },
          "凭证 owner 巡检：凭证置位失败，跳过该凭证",
        );
        continue;
      }
      disabledAny = true;
      if (verdict.reason === "owner_blocked") result.disabledBlocked += 1;
      else result.disabledDeleted += 1;
      logger?.warn(
        { credentialId: credential.id, ownerGitlabUserId: ownerId, disabledReason: verdict.reason },
        "凭证 owner 巡检：凭证已因 owner 失效被停用",
      );
      try {
        await store.createAuditEvent(toStoreInput(credentialDisabledAuditRecord({
          credential: fresh,
          disabledReason: verdict.reason,
          ...(user?.state ? { ownerState: user.state } : {}),
        })));
      } catch (error: unknown) {
        // best-effort：审计失败不回滚置位，也不中断后续凭证。
        result.auditFailures += 1;
        logger?.error(
          { err: error, credentialId: credential.id },
          "凭证 owner 巡检：credential_disabled 审计写入失败",
        );
      }
      try {
        await onCredentialDisabled?.(credential.id, verdict.reason);
      } catch (error: unknown) {
        result.invalidationFailures += 1;
        logger?.error(
          { err: error, credentialId: credential.id },
          "凭证 owner 巡检：失效容器处理失败",
        );
      }
    }
    if (disabledAny) {
      // 缓存只有 owner 维度的失效入口，一个 owner 调一次即可。
      cache?.invalidateOwner(ownerId);
    }
  }

  result.durationMs = clock() - startedAt;
  logger?.info(result, "凭证 owner 巡检完成");
  return result;
}

/**
 * 注册周期巡检，返回 `stop()`。与 `startStoredStateRetentionSweep` 同范式，差别是
 * 首跑延迟而非立即：启动期还有凭证迁移与 reconcile 在抢 GitLab 与 DB。
 */
export function startCredentialOwnerSweep(input: StartCredentialOwnerSweepInput): () => Promise<void> {
  const { config, onError, logger } = input;
  const sweep = config.credentialOwnerSweep ?? DEFAULT_CREDENTIAL_OWNER_SWEEP_CONFIG;
  if (!sweep.enabled) {
    logger?.info(
      { enabled: sweep.enabled },
      "凭证 owner 巡检未启用（需 CREDENTIAL_OWNER_SWEEP_ENABLED=true）",
    );
    return () => Promise.resolve();
  }

  let stopped = false;
  let pending: Promise<void> | undefined;
  const runSweep = (): Promise<void> => {
    if (stopped || pending) return pending ?? Promise.resolve();
    pending = (async () => {
      try {
        await runCredentialOwnerSweepOnce(input);
      } catch (error: unknown) {
        onError?.(error);
      }
    })().finally(() => { pending = undefined; });
    return pending;
  };

  let interval: ReturnType<typeof setInterval> | undefined;
  const first = setTimeout(() => {
    if (stopped) return;
    void runSweep();
    if (stopped) return;
    interval = setInterval(() => {
      void runSweep();
    }, sweep.intervalMs);
    interval.unref?.();
  }, sweep.initialDelayMs);
  first.unref?.();

  return () => {
    stopped = true;
    clearTimeout(first);
    if (interval) clearInterval(interval);
    return pending ?? Promise.resolve();
  };
}
