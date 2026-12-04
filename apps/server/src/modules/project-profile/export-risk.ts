/**
 * 写回时评审 summary 里「接口变化影响下游」的一行（project-profile-design §2.5.7，归评审结果输入端口的 summaryLines）。
 * 审查视图里的 risk 条目 1.2 M5b 起由审查视图自己标注（modules/review-view/upstream-risk.ts），
 * 数据经评审上下文端口的 InterfaceChangeImpactProvider 取（实现见 modules/project-profile/export-impact.ts）。
 */
import type { ExportChangeSetRecord } from "@ci-agent/shared";

import { impactedItems, impactTotals } from "./export-impact.ts";

/**
 * §2.5.7: the summary note's line — counts only, never a downstream project
 * name (the note is read by everyone who can see this MR).
 */
export function upstreamImpactSummaryLine(set: ExportChangeSetRecord | undefined, linkUrl?: string): string | undefined {
  if (!set) return undefined;
  const items = impactedItems(set);
  if (items.length === 0) return undefined;
  const totals = impactTotals(items);
  const names = [...new Set(items.map((item) => item.exportName))];
  const shown = names.slice(0, 3).join("、") + (names.length > 3 ? ` 等` : "");
  const live = items.some((item) => item.effect === "deploy");
  const split = [totals.ts ? `${totals.ts} 个前端项目` : "", totals.go ? `${totals.go} 个 Go 服务` : ""].filter(Boolean).join("、");
  return `⚠ 本 MR 修改了 ${names.length} 个被下游使用的接口（${shown}）${live ? "，部署后即生效" : ""}：影响 ${split || `${totals.projects} 个下游项目`}，共 ${totals.references} 处引用。${linkUrl ? `[在控制台查看](${linkUrl})` : ""}`;
}
