/**
 * 审查视图给评审上下文端口的代码影响（ports/review-context.ts 的 CodeImpactProvider；consolidation-plan-2026-11
 * 「P2 的 MR 拆分」P2-3）：读审查视图存储区的两侧代码索引，增量评审用它取受影响的调用方。
 * 原来由 index.ts 直接构造 CodeIndexService 交给 worker；悬停类型没开时不提供，与原来一致。
 */
import { reviewViewHoverConfig, type AppConfig } from "../../config.ts";
import type { ModulePorts } from "../../ports/capability-module.ts";
import type { CodeImpactProvider } from "../../ports/review-context.ts";
import { CodeIndexService } from "../../services/code-index/service.ts";

export function reviewViewCodeImpact(config: Pick<AppConfig, "reviewViewHover">, ports: Pick<ModulePorts, "storage">): CodeImpactProvider | undefined {
  const hover = reviewViewHoverConfig(config);
  if (!hover) return undefined;
  return new CodeIndexService({ storage: ports.storage, enabled: hover.codeIndexEnabled, maxBytes: hover.codeIndexMaxBytes }).codeImpact();
}
