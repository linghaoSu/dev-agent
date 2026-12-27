import { publicFixPreview } from "@ci-agent/shared";
import type { ActorIdentity, Task } from "../api.ts";
import type { TaskLocale } from "./task-i18n.ts";
import { reportStatusLabel } from "../task-status.ts";

export const timeFormatter = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

export function isTerminalStatus(status: Task["status"]): boolean {
  return (
    status === "COMPLETED" ||
    status === "COMPLETED_WITH_POLICY_VIOLATION" ||
    status === "FAILED" ||
    status === "FAILED_POLICY" ||
    status === "CANCELLED" ||
    status === "BLOCKED_AUTH" ||
    status === "BLOCKED_CREDENTIAL_SCOPE" ||
    status === "SUPERSEDED" ||
    status === "IGNORED"
  );
}

export function isTaskDetailStable(task: Task): boolean {
  return isTerminalStatus(task.status) &&
    task.workerPhase === undefined &&
    (task.reportStatus === undefined ||
      task.reportStatus === "REPORTED" ||
      task.reportStatus === "FAILED_FINAL" ||
      task.reportStatus === "SUPPRESSED");
}

// Only questions pinned to a public GitLab note need a fresh /ask. A plain
// SESSION_ASK can still use the normal rerun path.
export function requiresNewMrQuestion(task: Task): boolean {
  return task.trigger === "SESSION_ASK" && !task.privateReviewQuestion &&
    Boolean((task.payload as { axPublicMrQuestion?: unknown } | undefined)?.axPublicMrQuestion);
}

export function canRerunTask(task: Task | null): boolean {
  if (task && requiresNewMrQuestion(task)) return false;
  // AGY never copies the proposal or publication. The detail page only offers
  // the original task's preview action after the server confirms that push.
  if (task?.agent === "addon-agy" && task.payload && typeof task.payload === "object" && "agyMrPatch" in task.payload) {
    if (task.trigger === "MR_FIX_PLAN" && task.payload.agyMrPatch === "plan") return false;
    if (task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" && task.payload.agyMrPatch === "publish") {
      const data = task.payload as Record<string, unknown>;
      const preview = publicFixPreview(task.id, data.fixPreviewRetry ?? data.fixPreview);
      const effect = task.execution?.effect;
      return task.status === "FAILED" && isTaskDetailStable(task) && preview?.evidence !== undefined &&
        (effect?.stage === "pushed" || effect?.stage === "verified") && effect.headSha === preview.sha;
    }
  }
  // Mirrors the server's rerun rule (isRerunnableTaskTrigger plus the profile's console hook, P2-6): a notice draft is
  // regenerated from the notices page.
  return Boolean(task && isTerminalStatus(task.status) && !(task.trigger === "MR_AUTO_FIX" && task.status === "IGNORED") &&
    task.trigger !== "SESSION_OPEN" && task.trigger !== "SESSION_CLOSE" && task.trigger !== "PROFILE_CHANGE_NOTICE");
}

export function getTaskTargetLabel(task: Task): string {
  if (task.mergeRequest) {
    return `!${task.mergeRequest.iid}`;
  }
  if (task.issue) {
    return `#${task.issue.iid}`;
  }
  return task.project.pathWithNamespace;
}

export function getTaskTitle(task: Task): string | undefined {
  return task.mergeRequest?.title ?? task.issue?.title;
}

export type TaskActor = { role: "approver" | "trigger"; roleLabel: string; identity: ActorIdentity };

function deriveProfileUrl(identity: ActorIdentity, projectWebUrl?: string): ActorIdentity {
  if (identity.profileUrl || !projectWebUrl) {
    return identity;
  }
  try {
    const origin = new URL(projectWebUrl).origin;
    return { ...identity, profileUrl: `${origin}/${identity.username}` };
  } catch {
    return identity;
  }
}

export function getTaskActor(task: Task): TaskActor | null {
  if (task.approvalActor) {
    return { role: "approver", roleLabel: "审批", identity: deriveProfileUrl(task.approvalActor, task.project.webUrl) };
  }
  if (task.triggerActor) {
    return { role: "trigger", roleLabel: "触发", identity: deriveProfileUrl(task.triggerActor, task.project.webUrl) };
  }
  return null;
}

export function getActorDisplayName(identity: ActorIdentity): string {
  return identity.name?.trim() || identity.username;
}

export function getActorInitials(identity: ActorIdentity): string {
  const source = getActorDisplayName(identity).trim();
  if (!source) {
    return "?";
  }
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}

export function formatTime(value: string): string {
  return timeFormatter.format(new Date(value));
}

const relativeTimeEnglish = new Intl.RelativeTimeFormat("en");

/**
 * "26 分钟前" style age used by the approval cards, where the design shows a
 * submission age rather than an absolute timestamp.
 */
export function relativeTime(value: string, now: number = Date.now(), locale: TaskLocale = "zh-CN"): string {
  const then = Date.parse(value);
  if (!Number.isFinite(then)) {
    return "—";
  }
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 60) {
    return locale === "en" ? "just now" : "刚刚";
  }
  const units = [
    { limit: 3600, per: 60, name: "minute", suffix: "分钟前" },
    { limit: 86_400, per: 3600, name: "hour", suffix: "小时前" },
    { limit: 30 * 86_400, per: 86_400, name: "day", suffix: "天前" },
    { limit: Infinity, per: 30 * 86_400, name: "month", suffix: "个月前" },
  ] as const;
  const unit = units.find(item => seconds < item.limit)!;
  const count = Math.floor(seconds / unit.per);
  return locale === "en" ? relativeTimeEnglish.format(-count, unit.name) : `${count} ${unit.suffix}`;
}

export function formatReportStatus(task: Task, locale: TaskLocale = "zh-CN"): string {
  if (!task.reportStatus) {
    return locale === "en" ? "Unknown" : "未知";
  }
  const status = reportStatusLabel(task.reportStatus, locale);
  if (task.reportStatus === "RETRY_SCHEDULED" && task.nextReportAt) {
    return `${status} · ${formatTime(task.nextReportAt)}`;
  }
  return status;
}

export function trimLine(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, 140);
}

export function formatTokenCount(value: number): string {
  const abs = Math.abs(value);
  if (abs < 1_000) {
    return new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(value);
  }
  const units = [
    { threshold: 1_000, suffix: "k" },
    { threshold: 1_000_000, suffix: "M" },
    { threshold: 1_000_000_000, suffix: "B" },
  ];
  let index = units.length - 1;
  while (index > 0 && abs < units[index].threshold) {
    index -= 1;
  }
  // Promote when the rounded value reaches the next unit, so 999,999 renders
  // as "1M" instead of "1000k".
  while (index < units.length - 1 && Math.abs(Number(trimmedFixed(value / units[index].threshold))) >= 1_000) {
    index += 1;
  }
  return `${trimmedFixed(value / units[index].threshold)}${units[index].suffix}`;
}

function trimmedFixed(value: number): string {
  const fixed = value >= 100 ? value.toFixed(0) : value.toFixed(value >= 10 ? 1 : 2);
  return fixed.replace(/\.0+$/, "").replace(/(\.\d*[1-9])0+$/, "$1");
}

export function formatCostUsd(value: number): string {
  if (value >= 100) {
    return `$${value.toFixed(0)}`;
  }
  if (value >= 1) {
    return `$${value.toFixed(2)}`;
  }
  return `$${value.toFixed(3)}`;
}

export function formatDuration(valueMs: number): string {
  if (valueMs < 1000) {
    return `${Math.round(valueMs)}ms`;
  }
  return `${(valueMs / 1000).toFixed(1)}s`;
}

const RUNNER_DISPLAY_NAMES: Record<Task["agent"], string> = {
  codex: "Codex",
  claude: "Claude Code",
  opencode: "opencode",
};

export function labelForAgent(agent: Task["agent"]): string {
  return RUNNER_DISPLAY_NAMES[agent] ?? agent;
}

export function formatTimestamp(iso: string): string {
  return new Date(iso).toLocaleString("zh-CN");
}
