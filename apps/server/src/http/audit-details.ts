/**
 * 审计事件 detail 的固定文案，供各路由共用（consolidation-plan-2026-11 §2.3，阶段一 1.2 M5a）。
 * SYSTEM_MANAGER_AUDIT_DETAIL 从 http/review-view-settings.ts（现 modules/review-view/http/settings.ts）原样搬来，文案不变；那里保留同名再导出。
 */

/** Written on the audit event when a system manager changed a scope GitLab was not asked about. */
export const SYSTEM_MANAGER_AUDIT_DETAIL = "以系统管理员身份修改，未校验 GitLab 权限";
