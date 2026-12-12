import type { ActorIdentity, ApprovalItem, Task, TaskAuthCredentialSource } from "./api.ts";

/**
 * The queue filter rules live in @ci-agent/shared, not here.
 *
 * The server filters and counts the queue in the database now, so the same
 * rules have to hold on both sides — a browser copy that drifted would hide
 * rows the server had just paged in. Re-exported rather than reimplemented so
 * there is exactly one definition.
 */
export { taskMatchesFilter, type TaskQueueFilter as Filter } from "@ci-agent/shared";

export type ApprovalTypeFilter = "all" | ApprovalItem["type"];
export type ApprovalGroupBy = "project" | "type";
/** "mine" = plans whose submitting actor is the signed-in operator. */
export type ApprovalActorFilter = "mine" | "all";

export interface ApprovalViewer {
  id?: number;
  username: string;
}

/** Whoever last put the plan in front of a reviewer, else whoever triggered the task. */
export function approvalActor(approval: ApprovalItem): ActorIdentity | undefined {
  return approval.task.approvalActor ?? approval.task.triggerActor;
}

/**
 * Prefer the GitLab user id; usernames can be renamed. Tasks that predate
 * actor capture (or came from automation) have no actor and are never "mine".
 */
export function isApprovalMine(approval: ApprovalItem, viewer: ApprovalViewer): boolean {
  const actor = approvalActor(approval);
  if (!actor) return false;
  if (actor.gitlabUserId !== undefined && viewer.id !== undefined) {
    return actor.gitlabUserId === viewer.id;
  }
  return actor.username.toLowerCase() === viewer.username.toLowerCase();
}

export function filterApprovals(
  approvals: ApprovalItem[],
  filters: { project: string; type: ApprovalTypeFilter; actor?: ApprovalActorFilter; viewer?: ApprovalViewer },
): ApprovalItem[] {
  return approvals.filter((approval) =>
    (filters.project === "all" || approval.project.pathWithNamespace === filters.project) &&
    (filters.type === "all" || approval.type === filters.type) &&
    (filters.actor !== "mine" || !filters.viewer || isApprovalMine(approval, filters.viewer))
  );
}

export function groupApprovals(approvals: ApprovalItem[], groupBy: ApprovalGroupBy): Array<{ key: string; items: ApprovalItem[] }> {
  const groups = new Map<string, ApprovalItem[]>();
  for (const approval of approvals) {
    const key = groupBy === "project" ? approval.project.pathWithNamespace : approvalTypeLabel(approval.type);
    groups.set(key, [...(groups.get(key) ?? []), approval]);
  }
  return [...groups.entries()].map(([key, items]) => ({ key, items }));
}

export function approvalTypeLabel(type: ApprovalItem["type"]): string {
  return type === "issue" ? "Issue" : "Merge Request";
}

/**
 * Plan-oriented wording used on the approval cards and filter pills. The
 * grouping headers keep the plain target names (`approvalTypeLabel`); what is
 * awaiting approval is the PLAN, not the issue or MR itself.
 */
export function approvalPlanTypeLabel(type: ApprovalItem["type"]): string {
  return type === "issue" ? "Issue 计划" : "MR 修复计划";
}

export function approvalTargetLabel(approval: ApprovalItem): string {
  return approval.type === "issue"
    ? `#${approval.target.iid}`
    : `!${approval.target.iid}`;
}

export function approvalNotificationBody(approval: ApprovalItem): string {
  if (approval.target.kind === "merge_request") {
    return `${approval.project.pathWithNamespace} ${approval.target.sourceBranch} -> ${approval.target.targetBranch}`;
  }
  return `${approval.project.pathWithNamespace} issue plan ${approvalTargetLabel(approval)}`;
}

const TASK_STATUS_LABELS: Record<Task["status"], string> = {
  PENDING: "排队中",
  RUNNING: "运行中",
  COMPLETED: "已完成",
  FAILED: "失败",
  CANCELLED: "已取消",
  BLOCKED_AUTH: "认证阻塞",
  SUPERSEDED: "已被取代",
  IGNORED: "已忽略",
  FAILED_POLICY: "策略校验失败",
  COMPLETED_WITH_POLICY_VIOLATION: "完成（含策略告警）",
  BLOCKED_CREDENTIAL_SCOPE: "凭证范围阻塞",
};

const REPORT_STATUS_LABELS: Record<NonNullable<Task["reportStatus"]>, string> = {
  PENDING: "待回报",
  SENDING: "回报中",
  RETRY_SCHEDULED: "回报重试待发",
  REPORTED: "已回报",
  FAILED_FINAL: "回报失败",
  SUPPRESSED: "回报已抑制",
};

const WORKER_PHASE_LABELS: Record<NonNullable<Task["workerPhase"]>, string> = {
  PREPARING: "准备中",
  EXECUTING: "执行中",
  REPORTING: "回报中",
};

/**
 * Copy of the server's table in `apps/server/src/credential-attribution.ts`,
 * kept here because the console must not import server code. The two are held
 * in step by a cross-side assertion in `tests/credential-scope-schema.test.ts`.
 * The server's variant also tolerates a layer outside the union (hand-built
 * note records); the console's data is union-typed API output, so it does not.
 */
const CREDENTIAL_SOURCE_LABELS: Record<TaskAuthCredentialSource, string> = {
  explicit: "显式指定",
  project: "项目",
  group: "群组",
  system: "系统",
};

export function credentialSourceLabel(source: TaskAuthCredentialSource): string {
  return CREDENTIAL_SOURCE_LABELS[source];
}

/**
 * Kept separate from the credential table above on purpose: the preference
 * hierarchy has a personal layer and a deployment fallback that credentials do
 * not, and one merged table would give either side unreachable entries. It
 * lives in the shared package rather than here because the worker's log line
 * names the same layers, and two copies had already drifted.
 */
export { preferenceSourceLabel } from "@ci-agent/shared";

export function taskStatusLabel(status: Task["status"]): string {
  return TASK_STATUS_LABELS[status] ?? status.replaceAll("_", " ");
}

export function reportStatusLabel(status: NonNullable<Task["reportStatus"]>): string {
  return REPORT_STATUS_LABELS[status] ?? status.replaceAll("_", " ");
}

export function workerPhaseLabel(phase: NonNullable<Task["workerPhase"]>): string {
  return WORKER_PHASE_LABELS[phase] ?? phase.replaceAll("_", " ");
}

export function operationalStatusLabel(task: Task): string {
  if (task.waitingReason === "substrate_worker_ready") {
    return "等待 Worker 就绪";
  }
  if (task.status === "IGNORED") {
    return taskStatusLabel("IGNORED");
  }
  if (task.reportStatus === "FAILED_FINAL") {
    return "回报失败";
  }
  if (task.reportStatus === "SUPPRESSED") {
    return "回报已抑制";
  }
  if (task.reportStatus === "RETRY_SCHEDULED") {
    return "回报重试";
  }
  if (task.reportStatus === "SENDING") {
    return "回报中";
  }
  return taskStatusLabel(task.status);
}

export function operationalStatusClass(task: Task): string {
  if (task.waitingReason === "substrate_worker_ready") {
    return "pending";
  }
  if (task.status === "IGNORED") {
    return "ignored";
  }
  if (task.reportStatus === "FAILED_FINAL") {
    return "report_failed";
  }
  if (task.reportStatus === "SUPPRESSED" || task.reportStatus === "RETRY_SCHEDULED") {
    return "report_warning";
  }
  if (task.reportStatus === "SENDING") {
    return "report_active";
  }
  return task.status.toLowerCase();
}

export function reportTimeLabel(task: Task): string {
  return task.reportStatus === "SENDING" ? "回报看门狗" : "下次回报";
}

export function reportNoticeTone(status: Task["reportStatus"]): "error" | "warning" | undefined {
  if (status === "FAILED_FINAL") {
    return "error";
  }
  if (status === "RETRY_SCHEDULED" || status === "SUPPRESSED") {
    return "warning";
  }
  return undefined;
}
