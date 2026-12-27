import { ChevronRight } from "lucide-react";
import type { AuditEvent } from "../api.ts";
import type { TaskLocale } from "./task-i18n.ts";
import { formatTime } from "./shared.ts";

const ACTION_LABELS: Record<string, string> = {
  approve: "审批",
  assign_review: "指派评审",
  cancel: "取消",
  rerun: "重跑",
  revise: "修订",
  session_open: "开启会话",
  session_close: "关闭会话",
  session_bind: "绑定会话",
  plan_approve: "批准计划",
  plan_archive: "归档计划",
  plan_revise: "修订计划",
  fix_approve: "批准修复",
  container_started: "拉起容器",
  task_superseded: "任务被抢占",
  phase_entered: "进入阶段",
  runner_auth_checked: "认证检查",
  credential_create: "创建凭证",
  credential_update: "更新凭证",
  credential_delete: "删除账号凭证",
  credential_verify: "校验凭证",
  credential_bind: "绑定凭证",
  credential_unbind: "移除凭证绑定",
  credential_used: "使用凭证",
  credential_denied: "拒绝凭证",
  credential_disabled: "停用凭证",
  credential_containers_invalidated: "失效凭证容器",
  preference_update: "更新偏好",
  webhook_replay: "补跑 webhook",
  project_setting_update: "更新项目设置",
  group_setting_update: "更新 group 设置",
  system_setting_update: "更新系统设置",
  review_view_compare: "生成审查视图版本对比说明",
  profile_rule_create: "新建画像规则",
  profile_rule_update: "编辑画像规则",
  profile_rule_confirm: "确认画像规则",
  profile_rule_reject: "驳回画像候选",
  profile_rule_disable: "停用画像规则",
  profile_rule_enable: "启用画像规则",
  profile_rule_restore: "恢复画像候选",
  profile_rule_merge: "合并画像候选",
  profile_setting_update: "更新画像设置",
  profile_filter_override: "恢复被画像过滤的意见",
  profile_dependency_scan: "触发依赖扫描",
  profile_notice_generate: "生成变更须知草稿",
  profile_notice_update: "编辑变更须知",
  profile_notice_publish: "发布变更须知",
  profile_notice_withdraw: "撤回变更须知",
};

const RESULT_LABELS: Record<string, string> = {
  success: "成功",
  succeeded: "成功",
  failure: "失败",
  failed: "失败",
  error: "错误",
  cancelled: "已取消",
  expired: "已过期",
  ignored: "已忽略",
  ok: "成功",
  reused: "复用",
};

/**
 * `CredentialDeniedReason`（credential-resolver.ts）+ `CredentialRouteDeniedReason`
 * （credential-gate.ts 的路由阶段原因）+ `credential_lookup_error` + sweep 的停用原因 + 代理自身的
 * `credential_unusable`。
 */
const CREDENTIAL_REASON_LABELS: Record<string, string> = {
  explicit_not_allowed: "指定的凭证不可用",
  access_check_unavailable: "无法校验访问权限",
  owner_inactive: "凭证所有者已停用",
  owner_lost_access: "所有者已失去项目权限",
  owner_not_manager: "所有者不在管理员名单内",
  no_binding: "没有可用的凭证绑定",
  proxy_unavailable: "Copilot 代理不可用",
  copilot_token_invalid: "Copilot 令牌已失效",
  // 措辞刻意不含「失效/吊销」：这只说明 GitHub 暂时不可达，凭证本身没问题。
  copilot_unreachable: "暂时无法连接 GitHub Copilot",
  // 闸门 / 注入查询抛错（credential-gate.ts 的 credentialLookupErrorOutcome）：不是缺凭证。
  credential_lookup_error: "凭证门禁 / 凭证注入查询异常",
  owner_blocked: "所有者已被停用",
  owner_deleted: "所有者已注销",
  manual: "管理员手动停用",
  migration_owner_missing: "迁移时未能确定所有者",
  migration_pending_cutover: "已登记，待启用",
  // Written by the proxy audit closure in app.ts, which is not a
  // `CredentialDeniedReason` member but shares the `reason` key.
  credential_unusable: "代理凭证不可用",
};

/**
 * `MissingCredentialInjectionCause` (credential-injection.ts). A separate key
 * from `reason` on purpose: the two vocabularies must not be mixed on one
 * field, so they are looked up separately here too.
 */
const CREDENTIAL_INJECTION_CAUSE_LABELS: Record<string, string> = {
  "no-credential": "没有可注入的凭证",
  "root-host-unset": "未配置 CREDENTIALS_ROOT_HOST",
  "no-storage-dir": "凭证没有存储目录",
  "copilot-on-native-route": "Copilot 凭证不能走原生路由",
};

/** `credential_containers_invalidated` 的触发源（result JSON 的 `trigger`）。 */
const CREDENTIAL_TRIGGER_LABELS: Record<string, string> = {
  unbind: "因解绑",
  disabled: "因停用",
  delete: "因删除",
};

/**
 * The three `credential_used|denied|disabled` writers store `result` as a JSON
 * object rather than a word, so the plain lookup below would print the whole
 * serialized payload into the timeline. Pull the one field an operator needs.
 */
function credentialResultLabel(result: string): string | undefined {
  if (!result.startsWith("{")) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(result);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const fields = parsed as Record<string, unknown>;
  const reason = fields.reason ?? fields.disabledReason;
  if (typeof reason === "string") return CREDENTIAL_REASON_LABELS[reason] ?? reason;
  if (typeof fields.injectionCause === "string") {
    return CREDENTIAL_INJECTION_CAUSE_LABELS[fields.injectionCause] ?? fields.injectionCause;
  }
  if (typeof fields.trigger === "string") {
    const trigger = CREDENTIAL_TRIGGER_LABELS[fields.trigger] ?? fields.trigger;
    const stopped = typeof fields.stopped === "number" ? fields.stopped : undefined;
    const failures = typeof fields.stopFailures === "number" ? fields.stopFailures : 0;
    return stopped === undefined
      ? trigger
      : `${trigger}停止 ${stopped} 个容器${failures ? `，${failures} 个失败` : ""}`;
  }
  if (typeof fields.source === "string") return `来源 ${fields.source}`;
  return undefined;
}

function actionLabel(action: string): string {
  return ACTION_LABELS[action] ?? action.replaceAll("_", " ");
}

function resultLabel(action: string, result: string): string {
  if (action.startsWith("credential_")) {
    const label = credentialResultLabel(result);
    if (label) return label;
  }
  return RESULT_LABELS[result.toLowerCase()] ?? result;
}

export function AuditTimeline({ events, onOpenTrace, onSelectTask, recent = false, locale = "zh-CN" }: {
  locale?: TaskLocale;
  events: AuditEvent[];
  onOpenTrace?: () => void;
  recent?: boolean;
  /**
   * Renders a jump-to-task affordance per row. Omitted by the task detail view,
   * which is already showing that task.
   */
  onSelectTask?: (taskId: string) => void;
}) {
  const english = locale === "en";
  const title = english ? (recent ? "Recent activity" : "Audit timeline") : (recent ? "最近活动" : "审计时间线");
  const visibleEvents = recent ? events.slice(-3).reverse() : events;
  return (
    <section className={recent ? "audit-section review-overview-activity" : "audit-section"} aria-label={title}>
      {recent ? (
        <h3>{title}
          {onOpenTrace ? <button className="btn btn-link" onClick={onOpenTrace} type="button">{english ? "View run trace" : "查看运行过程"} <ChevronRight aria-hidden="true" size={14} /></button> : null}
        </h3>
      ) : <p className="sec-title">{title}</p>}
      {events.length ? (
        <ul className="audit-timeline">
          {visibleEvents.map((event) => (
            <li className={auditTone(event)} key={event.id}>
              <time>{formatTime(event.createdAt)}</time>
              <span>{eventSentence(event, english)}</span>
              {onSelectTask && event.taskId ? (
                <button
                  className="btn btn-link"
                  data-testid={`audit-task-${event.id}`}
                  onClick={() => onSelectTask(event.taskId!)}
                  type="button"
                >
                  查看任务
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="empty-hint">{english ? "No activity yet." : "暂无操作记录。"}</p>
      )}
    </section>
  );
}

/**
 * Lifecycle rows read as a sentence about the run; operator actions keep the
 * `actor · action · result` triple because there the WHO is the point. The
 * `detail` is server-written text and rendered as text — never markup.
 */
function eventSentence(event: AuditEvent, english: boolean) {
  switch (event.action) {
    case "task_token_revoke": {
      const who = event.actor ? `@${event.actor.username}` : english ? "Console" : "控制台";
      const scope = event.taskId
        ? (english ? "Temporary tokens for this task" : "本任务的临时令牌")
        : (english ? "Temporary task tokens for this credential" : "该凭证签发的临时任务令牌");
      const result = event.result === "ok"
        ? (english ? "Revoked" : "已撤销")
        : (english ? "Revocation unconfirmed" : "撤销未确认");
      const count = event.result === "ok" && /^[1-9]\d*$/.test(event.detail ?? "") ? event.detail : undefined;
      return <><b>{who}</b> · {scope} · {result}{count && (english ? ` ${count}` : ` ${count} 个`)}</>;
    }
    case "phase_entered":
      return (
        <>
          {english ? "Entered" : "进入"} <b>{event.result}</b>{event.detail ? <>{english ? " · " : "："}{event.detail}</> : null}
        </>
      );
    case "container_started":
      return (
        <>
          {event.result === "reused" ? (english ? "Reused container" : "复用容器") : (english ? "Started container" : "拉起容器")} <b>{event.detail ?? ""}</b>
        </>
      );
    case "task_superseded":
      return (
        <>
          {event.detail ?? (english ? "Superseded by a newer head" : "被更新的 head 抢占")}{english ? " · " : "，任务标记 "}<b>{event.result}</b>
        </>
      );
    case "runner_auth_checked":
      return event.detail ?? (english ? `Authentication check · ${event.result}` : `认证检查 · ${resultLabel(event.action, event.result)}`);
    default: {
      const who = event.actor ? `@${event.actor.username}` : english ? "System" : "系统";
      const action = english ? event.action.replaceAll("_", " ") : actionLabel(event.action);
      const result = english && !event.action.startsWith("credential_") ? event.result : resultLabel(event.action, event.result);
      return (
        <>
          <b>{who}</b> · {action} · {result}
          {event.detail ? <> · {event.detail}</> : null}
        </>
      );
    }
  }
}

function auditTone(event: AuditEvent): string {
  const { action } = event;
  // Denied/disabled carry a reason object, never a success word; without this
  // they would fall through to the colourless branch and read as neutral.
  if (action === "credential_denied" || action === "credential_disabled") {
    return "warn";
  }
  // 容器失效同样不带成功词，且它是运维发现「有容器没停掉」的唯一渠道。
  if (action === "credential_containers_invalidated") {
    return "warn";
  }
  const normalized = event.result.toLowerCase();
  if (action === "task_superseded") {
    return "ok";
  }
  if (normalized === "success" || normalized === "succeeded" || normalized === "ok" || normalized === "reused") {
    return "ok";
  }
  // Worker phases are milestones, not verdicts: they read as progress.
  if (action === "phase_entered") {
    return "ok";
  }
  if (normalized === "failure" || normalized === "failed" || normalized === "error") {
    return "warn";
  }
  return "";
}
