import type { Task } from "@ci-agent/shared";

export function isDueReportSend(task: Task, now: Date): boolean {
  if ((task.reportAttempts ?? 0) >= 3) {
    return false;
  }
  if (task.reportStatus === "PENDING") {
    return true;
  }
  if (task.reportStatus !== "RETRY_SCHEDULED" && task.reportStatus !== "SENDING") {
    return false;
  }
  if (!task.nextReportAt) {
    return false;
  }
  const dueAt = new Date(task.nextReportAt).getTime();
  return Number.isFinite(dueAt) && dueAt <= now.getTime();
}

export function isReportSuccessStatus(status: Task["status"]): boolean {
  return status === "COMPLETED" || status === "COMPLETED_WITH_POLICY_VIOLATION";
}

export function isReportFailureStatus(status: Task["status"]): boolean {
  return status === "FAILED" || status === "FAILED_POLICY" || status === "BLOCKED_AUTH" ||
    status === "BLOCKED_CREDENTIAL_SCOPE";
}

export function isReportableStatus(status: Task["status"]): boolean {
  return isReportSuccessStatus(status) || isReportFailureStatus(status);
}
