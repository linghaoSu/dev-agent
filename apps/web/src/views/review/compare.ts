import type {
  PreviousItemStatusKind,
  ReviewViewCompareResponse,
  ReviewViewPreviousComparison,
  ReviewViewRangeDiffFile,
  ReviewViewStructuralDiff,
  ReviewViewUnitDiff,
  ReviewViewUnitFieldChange,
  ReviewViewVersion,
  SelfAssessmentLevel,
} from "@ci-agent/shared";
import { SELF_ASSESSMENT_LABELS } from "@ci-agent/shared";

import { shortSha } from "./model.ts";

/**
 * C2 (docs/design/review-view-design.md §15.3, §15.4): the pure half of the
 * version picker, the「上一版建议」card and the comparison page. Everything
 * here reads what the C1 routes return; nothing is computed on top of it
 * beyond grouping and wording.
 */

// ---------------------------------------------------------------------------
// Versions (§15.3.3)
// ---------------------------------------------------------------------------

const timeFormat = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Shanghai" });

/** "11-06 16:20": when the version became ready, else when it was created. */
export function versionTime(version: Pick<ReviewViewVersion, "readyAt" | "createdAt">): string {
  const date = new Date(version.readyAt ?? version.createdAt);
  if (Number.isNaN(date.getTime())) return "—";
  const parts = Object.fromEntries(timeFormat.formatToParts(date).map((part) => [part.type, part.value]));
  return `${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

/** §18.3.3: the list spans more than one lifecycle generation (the MR was reopened). */
export function spansGenerations(versions: readonly Pick<ReviewViewVersion, "generation">[]): boolean {
  return versions.some((version) => version.generation !== versions[0]?.generation);
}

/** The newest version of the newest generation: the only one called「当前」(§18.3.3). */
export function isLatest(version: Pick<ReviewViewVersion, "generation" | "current">, versions: readonly Pick<ReviewViewVersion, "generation">[]): boolean {
  return version.current && versions.every((other) => other.generation <= version.generation);
}

/** 「版本 3」, or「第 1 轮 · 版本 3」once the list spans generations. */
export function versionName(version: Pick<ReviewViewVersion, "version" | "generation">, versions: readonly Pick<ReviewViewVersion, "generation">[]): string {
  return spansGenerations(versions) ? `第 ${version.generation} 轮 · 版本 ${version.version}` : `版本 ${version.version}`;
}

/** 「版本 2（当前）」/「第 2 轮 · 版本 2（当前）」. */
export function versionLabel(version: Pick<ReviewViewVersion, "version" | "generation" | "current">, versions: readonly Pick<ReviewViewVersion, "generation">[]): string {
  return `${versionName(version, versions)}${isLatest(version, versions) ? "（当前）" : ""}`;
}

/** Displays the short commit, time and status under each version. */
export function versionMeta(version: ReviewViewVersion): string {
  return `${shortSha(version.headSha)} · ${versionTime(version)} · ${version.status}`;
}

/** 「11-03 关闭，已超过保留期」: the second line of an expired version (§18.3.3). */
export function expiredMeta(version: Pick<ReviewViewVersion, "closedAt">): string {
  return version.closedAt ? `${versionTime({ readyAt: null, createdAt: version.closedAt }).slice(0, 5)} 关闭，已超过保留期` : "已超过保留期";
}

export const EXPIRED_HINT = "视图内容已按保留期删除，不能打开，也不能用作对比基线";

/** Both sides of a comparison need an organized view (C1 answers 409 `review_view_not_comparable` otherwise); never a tombstone (410). */
export function isComparable(version: ReviewViewVersion): boolean {
  return !version.expired && version.units !== null && (version.status === "READY" || version.status === "SUPERSEDED" || version.status === "CLOSED");
}

/** Older first: by generation, then by version within it. */
export function compareVersionOrder(left: Pick<ReviewViewVersion, "generation" | "version">, right: Pick<ReviewViewVersion, "generation" | "version">): number {
  return left.generation - right.generation || left.version - right.version;
}

/** The newest comparable version older than `viewId`, possibly of an earlier generation: what「对比两个版本…」starts from. */
export function previousVersionOf(versions: ReviewViewVersion[], viewId: string): ReviewViewVersion | undefined {
  const current = versions.find((version) => version.id === viewId);
  if (!current) return undefined;
  return versions
    .filter((version) => compareVersionOrder(version, current) < 0 && isComparable(version))
    .sort(compareVersionOrder)
    .at(-1);
}

export interface GenerationSegment {
  generation: number;
  /** 「第 2 轮 · 进行中」/「第 1 轮 · 11-03 关闭」. */
  heading: string;
  /** Newest first, as the picker lists them. */
  versions: ReviewViewVersion[];
}

function generationClosedAt(versions: readonly ReviewViewVersion[]): string | null {
  return versions.find((version) => version.closedAt)?.closedAt ?? null;
}

/** 「11-03 关闭」, or「进行中」while the newest generation is open. */
function generationState(versions: readonly ReviewViewVersion[], newest: boolean): string | null {
  const closedAt = generationClosedAt(versions);
  if (closedAt) return `${versionTime({ readyAt: null, createdAt: closedAt }).slice(0, 5)} 关闭`;
  return newest ? "进行中" : null;
}

/** §18.3.3: the picker's segments, newest generation first; one segment when the list spans no generations. */
export function generationSegments(versions: readonly ReviewViewVersion[]): GenerationSegment[] {
  const byGeneration = new Map<number, ReviewViewVersion[]>();
  for (const version of [...versions].sort(compareVersionOrder)) {
    const list = byGeneration.get(version.generation);
    if (list) list.push(version);
    else byGeneration.set(version.generation, [version]);
  }
  const generations = [...byGeneration.keys()].sort((left, right) => right - left);
  return generations.map((generation, index) => {
    const list = byGeneration.get(generation)!;
    const state = generationState(list, index === 0);
    return { generation, heading: `第 ${generation} 轮${state ? ` · ${state}` : ""}`, versions: [...list].reverse() };
  });
}

/** The comparison page's `<optgroup>` label:「第 1 轮（11-03 关闭）」. */
export function generationGroupLabel(segment: GenerationSegment, newest: boolean): string {
  const state = generationState(segment.versions, newest);
  return `第 ${segment.generation} 轮${state ? `（${state}）` : ""}`;
}

export interface FromOption {
  version: ReviewViewVersion;
  /** Expired versions are listed but cannot be chosen (§18.3.3). */
  disabled: boolean;
}

/**
 * The「从」options: every version older than `to` that is comparable, plus the
 * expired ones (disabled), grouped by generation, newest generation first.
 * Not-yet-organized versions (generating, failed, skipped) are left out.
 */
export function fromOptionGroups(versions: readonly ReviewViewVersion[], to: ReviewViewVersion): Array<{ label: string; options: FromOption[] }> {
  const older = versions.filter((version) => compareVersionOrder(version, to) < 0 && (version.expired || isComparable(version)));
  const newestGeneration = Math.max(...versions.map((version) => version.generation));
  return generationSegments(older).map((segment) => ({
    label: generationGroupLabel(segment, segment.generation === newestGeneration),
    options: segment.versions.map((version) => ({ version, disabled: version.expired })),
  }));
}

/** The「到」options: comparable versions newer than `from` (or all but `from` before one is known). */
export function toOptions(versions: readonly ReviewViewVersion[], from: ReviewViewVersion | undefined, fromId: string | null): ReviewViewVersion[] {
  return versions.filter((version) => (from ? compareVersionOrder(version, from) > 0 : version.id !== fromId) && isComparable(version));
}

/** 「版本 1 → 版本 3」/「第 1 轮 · 版本 3 → 第 2 轮 · 版本 1」. */
export function compareTitle(from: ReviewViewVersion, to: ReviewViewVersion, versions: readonly ReviewViewVersion[]): string {
  const all = versions.length > 0 ? versions : [from, to];
  return `${versionName(from, all)} → ${versionName(to, all)}`;
}

/** §18.3.3: the notice under the title when the two versions are of different generations; null otherwise. */
export function crossGenerationNotice(from: ReviewViewVersion, to: ReviewViewVersion): string | null {
  if (from.generation === to.generation) return null;
  const closed = from.closedAt ? `（第 ${from.generation} 轮于 ${versionTime({ readyAt: null, createdAt: from.closedAt }).slice(0, 5)} 关闭）` : "";
  return `跨轮对比：两个版本之间 MR 曾关闭并重新打开${closed}。单元对应按内容重新计算；range-diff 比较的是两版 MR 补丁本身，目标分支在此期间的变化不会混进来。`;
}

/** `/reviews/:id/compare?from=<viewId>` (§15.3.4); `to` is the view in the path. */
export function compareHref(toViewId: string, fromViewId: string): string {
  return `/reviews/${encodeURIComponent(toViewId)}/compare?from=${encodeURIComponent(fromViewId)}`;
}

/** A unit of either side opens in its own version. */
export function unitHref(viewId: string, unitId: string): string {
  return `/reviews/${encodeURIComponent(viewId)}?unit=${encodeURIComponent(unitId)}`;
}

// ---------------------------------------------------------------------------
// Tokens (§15.4)
// ---------------------------------------------------------------------------

const exact = new Intl.NumberFormat("en-US");

/** 「1,234,567 token」. */
export function exactTokens(tokens: number): string {
  return `${exact.format(tokens)} token`;
}

/** 「约 4.2 万 token」 from 10 000 up; smaller counts stay exact. */
export function approxTokens(tokens: number): string {
  if (tokens < 10_000) return `${exact.format(tokens)} token`;
  const wan = tokens / 10_000;
  return `约 ${wan >= 100 ? Math.round(wan) : Number(wan.toFixed(1))} 万 token`;
}

/** §15.9-7: the project's median of its last explanations, or no estimate at all. */
export function estimateText(estimate: ReviewViewCompareResponse["estimate"]): string {
  if (estimate.tokens === null) return "暂无历史数据，无法预估";
  const tokens = approxTokens(estimate.tokens);
  return `预计${tokens.startsWith("约") ? tokens : ` ${tokens}`}（本项目最近 ${estimate.samples} 次的中位数）`;
}

// ---------------------------------------------------------------------------
// 「上一版建议」 (§15.3.2)
// ---------------------------------------------------------------------------

export const PREVIOUS_STATUS_LABELS: Record<PreviousItemStatusKind, string> = { addressed: "已处理", open: "未处理", unknown: "无法判断" };
export const PREVIOUS_STATUS_ORDER: PreviousItemStatusKind[] = ["addressed", "open", "unknown"];

export type PreviousItem = ReviewViewPreviousComparison["items"][number];

/** The items under the baseline unit they belong to, in the baseline's order. */
export function previousItemsByUnit(comparison: ReviewViewPreviousComparison): Array<{ unitId: string; items: PreviousItem[] }> {
  const groups = new Map<string, PreviousItem[]>();
  for (const item of comparison.items) {
    const group = groups.get(item.unitId);
    if (group) group.push(item);
    else groups.set(item.unitId, [item]);
  }
  return [...groups].map(([unitId, items]) => ({ unitId, items }));
}

/** The note starts with「（证据未核实）」when V16 downgraded the item (§15.3.2). */
export function isDowngraded(item: PreviousItem): boolean {
  return item.status === "unknown" && item.note.startsWith("（证据未核实）");
}

/** What the card says instead of the counts while the round runs or after it failed. */
export function previousStateText(comparison: ReviewViewPreviousComparison): string | null {
  switch (comparison.status) {
    case "GENERATING":
      return "正在对比上一版建议的处理情况，完成后自动显示。";
    case "FAILED":
      return "上一版建议的处理状态未能生成";
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// The comparison page (§15.3.4)
// ---------------------------------------------------------------------------

export interface StructuralSections {
  added: ReviewViewUnitDiff[];
  /** `changed` first, then `unchanged`: both have a counterpart. */
  paired: ReviewViewUnitDiff[];
  merged: ReviewViewUnitDiff[];
  removed: ReviewViewUnitDiff[];
}

export function structuralSections(structural: ReviewViewStructuralDiff): StructuralSections {
  const of = (kind: ReviewViewUnitDiff["kind"]) => structural.units.filter((row) => row.kind === kind);
  return { added: of("added"), paired: [...of("changed"), ...of("unchanged")], merged: of("merged"), removed: of("removed") };
}

/** The older units a newer one took in, when it covers several (§15.3.4「拆分 / 合并」). */
export function mergeSourcesOf(structural: ReviewViewStructuralDiff, toUnitId: string): string[] | undefined {
  return structural.merges.find((merge) => merge.toUnitId === toUnitId)?.fromUnitIds;
}

export const FIELD_LABELS: Record<ReviewViewUnitFieldChange["field"], string> = {
  title: "标题",
  tier: "档位",
  selfAssessment: "自评",
  role: "角色",
  verdict: "结论",
  criteria: "验收项",
  risks: "风险",
};

/** A changed field's value as the page shows it: self-assessments by their words (§18.12.4), "" as「—」or「未自评」. */
export function fieldValueText(field: ReviewViewUnitFieldChange["field"], value: string): string {
  if (field === "selfAssessment") {
    return value in SELF_ASSESSMENT_LABELS ? SELF_ASSESSMENT_LABELS[value as SelfAssessmentLevel] : "未自评";
  }
  return value || "—";
}

export function similarityText(similarity: number | undefined): string | null {
  return similarity === undefined ? null : `相似度 ${Math.round(similarity * 100)}%`;
}

export const MATCH_SOURCE_TEXT: Record<ReviewViewStructuralDiff["matchSource"], string> = {
  stored: "对应关系沿用新版本生成时记下的结果",
  computed: "对应关系按这两个版本重新计算",
};

/** The badge beside a range-diff file; `changed` files need none. */
export function rangeStatusText(file: ReviewViewRangeDiffFile): string | null {
  switch (file.status) {
    case "added_to_mr":
      return "本版新加入 MR";
    case "removed_from_mr":
      return "本版移出 MR";
    case "undetermined":
      return file.binary ? "二进制，无法判断" : "被截断，无法判断";
    default:
      return file.truncated ? "被截断，只比较了保留的部分" : null;
  }
}

export function rangeDiffHeadline(rangeDiff: ReviewViewCompareResponse["rangeDiff"]): string {
  return `${rangeDiff.files.length} 个文件的补丁发生变化 · ${rangeDiff.unchangedFiles} 个文件补丁未变`;
}

export interface ExplainControl {
  /** The button; absent once there is an explanation to read. */
  label: string | null;
  enabled: boolean;
  reason?: string;
}

/**
 * 「生成说明」: READY (or CLOSED with one) needs no button; GENERATING waits;
 * FAILED may be asked for again; the server's `capabilities` decide the rest
 * and give the reason in Chinese.
 */
export function explainControl(response: ReviewViewCompareResponse): ExplainControl {
  const status = response.comparison?.status;
  if (response.explanation) return { label: null, enabled: false };
  if (status === "GENERATING") return { label: "说明生成中…", enabled: false };
  const label = status === "FAILED" ? "重新生成说明" : "生成说明";
  return response.capabilities.explain ? { label, enabled: true } : { label, enabled: false, ...(response.capabilities.reason ? { reason: response.capabilities.reason } : {}) };
}

/** Keep polling while the explanation is being made. */
export function compareNeedsPolling(response: ReviewViewCompareResponse): boolean {
  return response.comparison?.status === "GENERATING";
}

/** 「触发人 sample-maintainer」: the name when there is one, the GitLab user id otherwise. */
export function triggeredByText(comparison: ReviewViewCompareResponse["comparison"]): string | null {
  const user = comparison?.triggeredBy;
  if (!user) return null;
  return user.username ?? user.name ?? `用户 ${user.userId}`;
}
