/**
 * The task-queue filter, defined once.
 *
 * The queue filter used to be applied in the browser over the whole task list,
 * so its rules lived only in `apps/web/src/task-status.ts`. Paginating moved
 * the filtering to the database, and a filter that means one thing in SQL and
 * another in the browser would page in rows the console then hides — an
 * infinite scroll that loads and shows nothing.
 *
 * So the rules live here, as a predicate over the two fields they read, and
 * both sides derive from it: the console filters with `taskMatchesFilter`, the
 * Postgres store builds its `where` from `taskFilterStatuses`, and a test
 * checks the two agree over every status/report-status combination.
 */

export type TaskQueueFilter = "all" | "running" | "blocked" | "failed" | "completed";

export const TASK_QUEUE_FILTERS: readonly TaskQueueFilter[] = ["all", "running", "blocked", "failed", "completed"];

export function isTaskQueueFilter(value: unknown): value is TaskQueueFilter {
  return typeof value === "string" && (TASK_QUEUE_FILTERS as readonly string[]).includes(value);
}

/** The fields the filter reads. Anything with these two can be filtered. */
export interface TaskFilterFields {
  status: string;
  reportStatus?: string | null;
}

const RUNNING_STATUSES = ["PENDING", "RUNNING"];
const BLOCKED_STATUSES = ["BLOCKED_AUTH", "BLOCKED_CREDENTIAL_SCOPE"];
const FAILED_STATUSES = ["FAILED", "FAILED_POLICY"];
const COMPLETED_STATUSES = ["COMPLETED", "COMPLETED_WITH_POLICY_VIOLATION", "IGNORED"];

/**
 * Report states that need an operator's attention.
 *
 * A run that finished cleanly but whose report never reached GitLab is not
 * done from the operator's side, so it counts as failed rather than completed.
 */
const ACTIONABLE_REPORT_STATUSES = ["FAILED_FINAL", "SUPPRESSED"];

function hasActionableReportIssue(task: TaskFilterFields): boolean {
  // An ignored task was never going to report, so a suppressed report on it is
  // the expected outcome, not a problem.
  if (task.status === "IGNORED") {
    return false;
  }
  return task.reportStatus ? ACTIONABLE_REPORT_STATUSES.includes(task.reportStatus) : false;
}

export function taskMatchesFilter(task: TaskFilterFields, filter: TaskQueueFilter): boolean {
  switch (filter) {
    case "running":
      return RUNNING_STATUSES.includes(task.status);
    case "blocked":
      return BLOCKED_STATUSES.includes(task.status);
    case "failed":
      return FAILED_STATUSES.includes(task.status) || hasActionableReportIssue(task);
    case "completed":
      return COMPLETED_STATUSES.includes(task.status) && !hasActionableReportIssue(task);
    default:
      return true;
  }
}

/**
 * The same rules as a set of OR-ed status/report-status clauses, for a store
 * that filters in the database rather than in memory.
 *
 * Returns undefined for "all", meaning no restriction — distinct from an empty
 * clause list, which would match nothing.
 */
export interface TaskFilterClause {
  statuses?: string[];
  notStatuses?: string[];
  reportStatuses?: string[];
  notReportStatuses?: string[];
}

export function taskFilterClauses(filter: TaskQueueFilter): TaskFilterClause[] | undefined {
  switch (filter) {
    case "running":
      return [{ statuses: RUNNING_STATUSES }];
    case "blocked":
      return [{ statuses: BLOCKED_STATUSES }];
    case "failed":
      return [
        { statuses: FAILED_STATUSES },
        // The report-issue arm is independent of status — a COMPLETED task
        // whose report failed belongs here too — except for IGNORED, which
        // never had a report to fail.
        { notStatuses: ["IGNORED"], reportStatuses: ACTIONABLE_REPORT_STATUSES },
      ];
    case "completed":
      return [
        { statuses: ["IGNORED"] },
        {
          statuses: COMPLETED_STATUSES.filter((status) => status !== "IGNORED"),
          notReportStatuses: ACTIONABLE_REPORT_STATUSES,
        },
      ];
    default:
      return undefined;
  }
}
