import { AUTH_CONFIGURABLE_AGENTS, type AuthConfigurableAgent } from "./credential-storage.ts";

/**
 * 启动期凭证迁移（#82 P1-4 / P3-5）已下线：服务端不再在启动时从全局凭证目录
 * 登记 `migrated-*` 行。本模块只保留存量迁移行仍然依赖的契约常量。
 */

/**
 * 过渡态：存量 copilot 迁移行带着它，`credential-resolver.ts` 的候选过滤第一条
 * 是 `disabledReason == null`，因此这些行不进任何 agent 的候选集。
 */
export const MIGRATION_PENDING_CUTOVER = "migration_pending_cutover";

/**
 * 存量 Copilot 迁移行的保留 label，凭证创建和重命名继续保留此名称。
 */
export const MIGRATED_COPILOT_LABEL = "migrated-copilot";

function migrationLabelFor(agent: AuthConfigurableAgent): string {
  return `migrated-${agent}`;
}

/** 全部迁移保留 label；存量行仍占着它们，不让用户建同名行冒充部署级凭证。 */
export function isReservedMigrationLabel(label: string): boolean {
  return label === MIGRATED_COPILOT_LABEL
    || AUTH_CONFIGURABLE_AGENTS.some((agent) => migrationLabelFor(agent) === label);
}
