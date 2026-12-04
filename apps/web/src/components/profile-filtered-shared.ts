import type { ProfileFilteredFinding, ReviewViewProfileFiltered } from "@ci-agent/shared";

/**
 * project-profile-design §2.2.10: dependency-free helpers for the findings the
 * project profile kept off GitLab, shared by the review view's
 * 「已按项目画像过滤」 section and the task detail (where a review without a
 * review view is restored from).
 */

export function similarityText(similarity: number): string {
  return similarity.toFixed(2);
}

/** The dot's tooltip: 「1 条意见已按项目画像过滤（相似度 0.91）」; never the findings' text. */
export function filteredDotTitle(items: readonly Pick<ProfileFilteredFinding, "similarity">[]): string {
  if (items.length === 1) return `1 条意见已按项目画像过滤（相似度 ${similarityText(items[0]!.similarity)}）`;
  const top = Math.max(...items.map((item) => item.similarity));
  return `${items.length} 条意见已按项目画像过滤（最高相似度 ${similarityText(top)}）`;
}

/** `InvoiceList.vue:40`; the file name only, the full path is in the title. */
export function filteredLocation(finding: Pick<ProfileFilteredFinding, "path" | "line">): string {
  if (!finding.path) return "全局意见";
  const name = finding.path.split("/").pop() ?? finding.path;
  return finding.line !== undefined ? `${name}:${finding.line}` : name;
}

/** `InvoiceList.vue:40 · correctness/low · 相似度 0.91`. */
export function filteredMeta(finding: Pick<ProfileFilteredFinding, "path" | "line" | "category" | "severity" | "similarity">): string {
  const taxonomy = [finding.category, finding.severity].filter(Boolean).join("/");
  return [filteredLocation(finding), taxonomy || undefined, `相似度 ${similarityText(finding.similarity)}`].filter(Boolean).join(" · ");
}

/** 「这里 catch 之后建议补一条日志」 !471 讨论 / P-2 不要提格式意见. */
export function filteredSampleText(sample: ProfileFilteredFinding["sample"]): { quote: string; source?: string } {
  const firstLine = sample.text.split("\n")[0] ?? sample.text;
  if (sample.kind === "avoid_rule") return { quote: `${sample.label ? `${sample.label} ` : ""}${firstLine}` };
  return { quote: `「${firstLine}」`, ...(sample.label ? { source: `${sample.label} 讨论` } : {}) };
}

/** The section's header count: findings still held back (restored ones are listed but not counted). */
export function pendingFilteredCount(filtered: ReviewViewProfileFiltered | undefined): number {
  return filtered?.findings.filter((finding) => !finding.overriddenBy).length ?? 0;
}

/**
 * The finding's line in GitLab's file view at the reviewed head
 * (`…/-/blob/<sha>/<path>#L40`), for the task detail, which has no diff of its
 * own; undefined without a path, an MR URL or a head.
 */
export function filteredFindingBlobUrl(
  finding: Pick<ProfileFilteredFinding, "path" | "line">,
  mergeRequestWebUrl: string | undefined,
  headSha: string | undefined,
): string | undefined {
  if (!finding.path || !mergeRequestWebUrl || !headSha) return undefined;
  const marker = mergeRequestWebUrl.indexOf("/-/merge_requests/");
  if (marker <= 0) return undefined;
  const path = finding.path.split("/").map(encodeURIComponent).join("/");
  return `${mergeRequestWebUrl.slice(0, marker)}/-/blob/${headSha}/${path}${finding.line !== undefined ? `#L${finding.line}` : ""}`;
}
