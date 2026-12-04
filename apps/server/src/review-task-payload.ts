/**
 * 评审任务 payload 上的记录的读写器，内核与各能力模块共用（consolidation-plan-2026-11 §2.3，阶段一 1.2 M5a）。
 * 画像输出侧过滤的结果（PROFILE_OUTPUT_FILTER_RESULT_KEY）由写回流程写到评审任务上，审查视图与画像都要读；
 * outputFilterResultOf / withOutputFilterResult 从 profile-output-filter.ts（现 modules/project-profile/output-filter.ts）原样搬来，键值不变，那里保留同名再导出。
 */
import { PROFILE_OUTPUT_FILTER_RESULT_KEY, type ProfileOutputFilterResult } from "@ci-agent/shared";

export function outputFilterResultOf(payload: unknown): ProfileOutputFilterResult | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const value = (payload as Record<string, unknown>)[PROFILE_OUTPUT_FILTER_RESULT_KEY];
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const result = value as ProfileOutputFilterResult;
  return Array.isArray(result.filteredFindings) ? result : undefined;
}

export function withOutputFilterResult(payload: unknown, result: ProfileOutputFilterResult): Record<string, unknown> {
  const base = payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
  return { ...base, [PROFILE_OUTPUT_FILTER_RESULT_KEY]: result };
}
