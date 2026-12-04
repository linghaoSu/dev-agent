/**
 * 审查视图里「接口变化影响下游」的 risk 条目（project-profile-design §2.5.6、§2.6.7）。
 * 归一化之后由服务端加上，从不让 agent 写：放到变化声明所在 hunk 的单元上，同一单元的多处变化合成一条；
 * 条目只带数字，控制台经按读者过滤的 `GET …/upstream-impact` 展开（project-profile-design §2.5.9 规则 A）。
 *
 * 1.2 M5b 从 profile-export-risk.ts（现 modules/project-profile/export-risk.ts）搬来（consolidation-plan-2026-11 §2.3）：定位（unitFor、.proto 兜底单元）、
 * 文案（CHANGE_LABEL、RISK_TITLE、detail 拼法）与清除旧条目（isServerRisk、withoutServerRisk）逐字不变；
 * 数据改由评审上下文端口的 InterfaceChangeImpact 提供（画像侧实现见 modules/project-profile/export-impact.ts），
 * 原来的 impactedItems(set) 换成 impact.items，impactTotals(own) 换成 impact.totals(changeIds)，set.id 换成 impact.changeSetId。
 */
import type { BlastItem, DiffSnapshot } from "@ci-agent/shared";

import type { InterfaceChangeImpact } from "../../ports/review-context.ts";
import type { ReviewViewNormalizeResult } from "./normalize.ts";

const CHANGE_LABEL: Record<string, string> = {
  removed: "删除",
  signature: "签名",
  endpoint: "接口地址",
  constraint: "校验收紧",
  props: "props",
  default: "默认值",
};

/** The unit holding `path:line` (a hunk covering it, else any hunk of the file); undefined when none. */
function unitFor(result: ReviewViewNormalizeResult, diff: DiffSnapshot, path: string, line: number): string | undefined {
  const content = result.content;
  if (!content) return undefined;
  const hunks = diff.files.filter((file) => file.newPath === path || file.oldPath === path).flatMap((file) => file.hunks);
  const covering = hunks.find((hunk) => hunk.newStart <= line && line < hunk.newStart + Math.max(1, hunk.newLines)) ?? hunks[0];
  if (!covering) return undefined;
  const ofHunk = (hunkId: string) => content.units.find((unit) => unit.hunkIds.includes(hunkId))?.unitId;
  return ofHunk(covering.hunkId) ?? hunks.map((hunk) => ofHunk(hunk.hunkId)).find(Boolean);
}

const RISK_TITLE = "接口变化影响下游";

/**
 * An entry this module added on an earlier run: a unit carried over by an incremental review has
 * been normalized again, which drops the `upstreamImpact` marker, so the title identifies it too.
 */
const isServerRisk = (entry: BlastItem) => Boolean(entry.upstreamImpact) || entry.title === RISK_TITLE;

/** Every unit without the entries of earlier runs: the current change set alone decides. */
function withoutServerRisk(result: ReviewViewNormalizeResult): ReviewViewNormalizeResult {
  if (!result.content || !result.content.units.some((unit) => unit.blastRadius.some(isServerRisk))) return result;
  const units = result.content.units.map((unit) => (unit.blastRadius.some(isServerRisk) ? { ...unit, blastRadius: unit.blastRadius.filter((entry) => !isServerRisk(entry)) } : unit));
  return { ...result, content: { ...result.content, units } };
}

const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** Adds the risk entries; the result is returned unchanged when nothing is used downstream. */
export function withUpstreamRisk(input: ReviewViewNormalizeResult, diff: DiffSnapshot, impact: InterfaceChangeImpact | undefined): ReviewViewNormalizeResult {
  if (input.status !== "READY" || !input.content) return input;
  const result = withoutServerRisk(input);
  if (!impact || !result.content) return result;
  const items = impact.items;
  if (items.length === 0) return result;
  const byUnit = new Map<string, typeof items>();
  const fallback = result.content.units.find((unit) =>
    unit.hunkIds.some((hunkId) => diff.files.some((file) => file.newPath?.endsWith(".proto") && file.hunks.some((hunk) => hunk.hunkId === hunkId))))?.unitId;
  for (const item of items) {
    const unitId = unitFor(result, diff, item.declPath, item.declLine) ?? fallback;
    if (!unitId) continue;
    byUnit.set(unitId, [...(byUnit.get(unitId) ?? []), item]);
  }
  if (byUnit.size === 0) return result;
  const units = result.content.units.map((unit) => {
    const own = byUnit.get(unit.unitId);
    if (!own) return unit;
    const totals = impact.totals(own.map((entry) => entry.changeId));
    const live = own.some((item) => item.effect === "deploy");
    const names = own.slice(0, 4).map((item) => `${item.exportName}（${CHANGE_LABEL[item.change] ?? item.change}）`).join("、");
    const more = own.length > 4 ? ` 等 ${own.length} 处变化` : "";
    const split = [totals.ts ? `${totals.ts} 个前端项目` : "", totals.go ? `${totals.go} 个 Go 服务` : ""].filter(Boolean).join("、");
    const item: BlastItem = {
      title: RISK_TITLE,
      detail: clip(`${names}${more}：${live ? "部署后" : "升级后"}影响 ${split || `${totals.projects} 个下游项目`}，共 ${totals.references} 处引用。`, 300),
      level: "risk",
      evidenceIds: [],
      upstreamImpact: { changeSetId: impact.changeSetId, changeIds: own.map((entry) => entry.changeId) },
    };
    return { ...unit, blastRadius: [item, ...unit.blastRadius] };
  });
  return { ...result, content: { ...result.content, units } };
}
