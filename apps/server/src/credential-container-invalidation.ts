import type { AgentRunner } from "@ci-agent/runner";

import type {
  AuditEvent,
  CreateAuditEventInput,
  MergeRequestLifecycle,
} from "./store.ts";

/**
 * 凭证一旦不再可用（解绑 / owner 巡检置位 / 删除），用它起过的 retained 容器就仍
 * 挂着该凭证目录，必须停掉，否则下一次 `docker exec` 会继续用一份本该失效的凭证。
 */
export type CredentialInvalidationTrigger = "unbind" | "disabled" | "delete";

export interface CredentialContainerInvalidationStore {
  listOpenMergeRequestLifecyclesByCredential(credentialId: string): Promise<MergeRequestLifecycle[]>;
  createAuditEvent(input: CreateAuditEventInput): Promise<AuditEvent>;
}

export interface CredentialContainerInvalidationLogger {
  info(obj: unknown, msg: string): void;
  warn(obj: unknown, msg: string): void;
  error(obj: unknown, msg: string): void;
}

export interface CredentialContainerInvalidatorDeps {
  store: CredentialContainerInvalidationStore;
  runner: Pick<AgentRunner, "stopPersistentContainer">;
  /**
   * 必填。停容器前必须让在跑的任务走既有 cancel 语义（清 containerId、发终态
   * 备注），否则它的 `docker exec` 会以一条「No such container」收场，并把这条
   * docker 错误写进 GitLab 终态备注。
   */
  cancelActiveTasks: (projectId: number, mergeRequestIid: number, generation: number) => Promise<void>;
  logger?: CredentialContainerInvalidationLogger;
}

export interface CredentialInvalidationResult {
  mode: "skipped" | "enforced";
  lifecycles: number;
  stopped: number;
  stopFailures: number;
  cancelFailures: number;
  auditFailures: number;
}

export interface CredentialInvalidationInput {
  credentialId: string;
  trigger: CredentialInvalidationTrigger;
  /** 删除路径先取的快照：行删掉之后按凭证反查恒空。 */
  lifecycles?: MergeRequestLifecycle[];
  reason?: string;
}

export interface CredentialContainerInvalidator {
  /** 删除路径专用：必须在 `deleteCredential` **之前**调用。 */
  collect(credentialId: string): Promise<MergeRequestLifecycle[]>;
  invalidate(input: CredentialInvalidationInput): Promise<CredentialInvalidationResult>;
}

export function createCredentialContainerInvalidator(
  deps: CredentialContainerInvalidatorDeps,
): CredentialContainerInvalidator {
  const { store, runner, cancelActiveTasks, logger } = deps;

  const collect = (credentialId: string): Promise<MergeRequestLifecycle[]> =>
    store.listOpenMergeRequestLifecyclesByCredential(credentialId);

  return {
    collect,
    async invalidate(input: CredentialInvalidationInput): Promise<CredentialInvalidationResult> {
      const { credentialId, trigger } = input;
      const result: CredentialInvalidationResult = {
        mode: "skipped",
        lifecycles: 0,
        stopped: 0,
        stopFailures: 0,
        cancelFailures: 0,
        auditFailures: 0,
      };
      const lifecycles = input.lifecycles ?? await collect(credentialId);
      result.lifecycles = lifecycles.length;
      result.mode = "enforced";

      for (const lifecycle of lifecycles) {
        // 逐条容错：一条容器停不掉不该让其余容器继续带着失效凭证跑，也不该让
        // 解绑/删除本身失败——DB 侧必须先到达终态。
        try {
          await cancelActiveTasks(lifecycle.projectId, lifecycle.mergeRequestIid, lifecycle.generation);
        } catch (error) {
          result.cancelFailures += 1;
          logger?.warn(
            { err: error, credentialId, containerId: lifecycle.containerId },
            "凭证失效：取消在途任务失败",
          );
        }
        try {
          await runner.stopPersistentContainer(lifecycle.containerId);
          result.stopped += 1;
        } catch (error) {
          result.stopFailures += 1;
          logger?.warn(
            { err: error, credentialId, containerId: lifecycle.containerId },
            "凭证失效：停止 retained 容器失败",
          );
        }
      }

      try {
        await store.createAuditEvent({
          // 专用 action：三个触发方（解绑路由 / 删除路由 / owner 巡检）都已各自写过
          // 一条业务 action，失效器再写一条同名的会让按 action 统计的运维口径翻倍。
          action: "credential_containers_invalidated",
          source: "system",
          // 凭证级事件的哨兵：失效跨多个 project，AuditEvent.projectId 必填。
          projectId: 0,
          credentialId,
          result: JSON.stringify({
            via: "credential-container-invalidation",
            trigger,
            lifecycles: result.lifecycles,
            stopped: result.stopped,
            stopFailures: result.stopFailures,
            cancelFailures: result.cancelFailures,
            ...(input.reason ? { reason: input.reason } : {}),
          }),
        });
      } catch (error) {
        result.auditFailures += 1;
        logger?.error({ err: error, credentialId, trigger }, "凭证失效：审计写入失败");
      }

      logger?.info({ credentialId, trigger, ...result }, "凭证失效处理完成");
      return result;
    },
  };
}
