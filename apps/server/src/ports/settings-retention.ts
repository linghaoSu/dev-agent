/**
 * 端口：设置与保留（consolidation-plan-2026-11 §2.3），双向。
 * 设置一半：能力模块导出自己的 SettingDefinition[]（如 modules/review-view/settings-entries.ts），经设置组合根
 * modules/settings-entries.ts 由内核 settings/catalog.ts 汇总（类型见 settings/types.ts，本端口只引用）。
 * 读侧 SettingsReadPort：整理期退出漏项 X3 起接线，平台实现是 settings/read-port.ts（与 1.5「生效配置与来源」接口同一个判定），
 * 画像的规则注入（modules/project-profile/inject.ts）是第一个使用方。
 * 保留一半：能力模块声明 RetentionRule，由内核 retention.ts 统一执行；将替换 retention.ts 的
 * FINDING_OUTCOME_TTL_DAYS 与 applyStoredStateRetention 里审查视图 / 画像的分支、CodeIndexStore 的 maxBytes 淘汰等
 * 分散实现，行为与周期不变。已接线（M7d）：审查视图的孤儿快照清扫是第一条规则（modules/review-view/maintenance.ts），
 * 经组合根的 moduleRetentionRules 交给 startStoredStateRetentionSweep，在每轮清扫最后执行；index.ts 原来引入的
 * 悬停启动清理改由组合根的 startModuleStartupCleanup 启动（不是保留规则，listen 后只跑一次）。
 * StorageAreaPort：内核给模块分配宿主机数据目录。内核实现是 storage-area.ts 的 hoverRootStorageArea（M4），
 * 代码索引服务通过这个端口为画像符号扫描、审查视图 HTTP 路由与评审上下文的代码影响分配目录。
 * 审查视图的任务路径仍用 services/code-index/code-index.ts 的 codeIndexStoreFor。
 */
import type { SettingDefinition, SettingOwner, SettingScope } from "../settings/types.ts";

export type { SettingDefinition, SettingOwner, SettingScope };

/** 读设置时的作用域；system 不带 ref，group 为 group 路径，project 为项目 id。 */
export interface SettingScopeRef {
  scope: SettingScope;
  ref?: string;
}

export interface SettingsReadPort {
  /** 生效值与来源（哪一层给的值）。 */
  effective<T>(key: string, scope: SettingScopeRef): Promise<{ value: T; source: string }>;
}

export interface RetentionRule {
  /** 唯一标识，如 `reviewView.closedViews`。 */
  key: string;
  /** 与设置注册表的 SettingOwner 同一枚举。 */
  owner: SettingOwner;
  /** 执行一次清理；抛错由内核记日志，不影响其他规则。 */
  sweep(now: Date, context: { log(message: string): void }): Promise<{ removed: number }>;
}

export interface StorageAreaPort {
  /**
   * 模块的宿主机数据目录，由平台分配。阶段一 1.2 内返回的路径必须与现在完全相同
   * （如 `<hover.root>/code-index`、`<hover.root>/code-index-symbols`），否则已有索引失效，属行为变更。
   */
  dataRoot(area: string): string;
}
