import { describe, expect, it } from "vitest";

import {
  TASK_QUEUE_FILTERS,
  isTaskQueueFilter,
  taskFilterClauses,
  taskMatchesFilter,
  type TaskFilterFields,
} from "../packages/shared/src/index.ts";

const STATUSES = [
  "PENDING",
  "RUNNING",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
  "BLOCKED_AUTH",
  "SUPERSEDED",
  "IGNORED",
  "FAILED_POLICY",
  "COMPLETED_WITH_POLICY_VIOLATION",
];

const REPORT_STATUSES = [
  undefined,
  null,
  "PENDING",
  "SENDING",
  "RETRY_SCHEDULED",
  "REPORTED",
  "FAILED_FINAL",
  "SUPPRESSED",
];

/** Applies the clause form the store uses, so the two can be compared directly. */
function clausesMatch(task: TaskFilterFields, filter: (typeof TASK_QUEUE_FILTERS)[number]): boolean {
  const clauses = taskFilterClauses(filter);
  if (!clauses) {
    return true;
  }
  const reportStatus = task.reportStatus ?? undefined;
  return clauses.some((clause) =>
    (!clause.statuses || clause.statuses.includes(task.status)) &&
    (!clause.notStatuses || !clause.notStatuses.includes(task.status)) &&
    (!clause.reportStatuses || (reportStatus !== undefined && clause.reportStatuses.includes(reportStatus))) &&
    // Matches the store's spelling: a row with no report status satisfies a
    // `notIn`, which SQL would otherwise drop along with the NULLs.
    (!clause.notReportStatuses || reportStatus === undefined || !clause.notReportStatuses.includes(reportStatus))
  );
}

describe("task queue filter", () => {
  /**
   * The console filters in memory and the store filters in SQL. If the two
   * disagree, a page comes back holding rows the console then hides — an
   * infinite scroll that loads and displays nothing.
   */
  it("agrees between the in-memory predicate and the store clauses for every state", () => {
    const disagreements: string[] = [];
    for (const filter of TASK_QUEUE_FILTERS) {
      for (const status of STATUSES) {
        for (const reportStatus of REPORT_STATUSES) {
          const task = { status, reportStatus } as TaskFilterFields;
          if (taskMatchesFilter(task, filter) !== clausesMatch(task, filter)) {
            disagreements.push(`${filter}/${status}/${String(reportStatus)}`);
          }
        }
      }
    }
    expect(disagreements).toEqual([]);
  });

  /**
   * The tiles are meant to partition the queue. They very nearly do — the
   * exception is a non-terminal status carrying a terminal report status,
   * which lands in both its own tile and "failed", and so is counted twice.
   *
   * BLOCKED_AUTH is genuinely reachable this way: the worker does report on a
   * blocked task, and that report can fail. PENDING/RUNNING are not, since a
   * report status is only written once a run finishes.
   *
   * This overlap predates pagination — it is the console's own filter rule,
   * moved here unchanged — so it is pinned rather than quietly fixed. Changing
   * which tile a blocked-and-report-failed task appears in is a product
   * decision, not a refactor.
   */
  it("puts every task in at most one tile, with the report-failure overlap pinned", () => {
    const overlaps: string[] = [];
    for (const status of STATUSES) {
      for (const reportStatus of REPORT_STATUSES) {
        const task = { status, reportStatus } as TaskFilterFields;
        const matched = (["running", "blocked", "failed", "completed"] as const)
          .filter((filter) => taskMatchesFilter(task, filter));
        if (matched.length > 1) {
          overlaps.push(`${status}/${String(reportStatus)}`);
        }
      }
    }
    // CANCELLED and SUPERSEDED match nothing, deliberately: nobody acts on them.
    expect(overlaps).toEqual([
      "PENDING/FAILED_FINAL",
      "PENDING/SUPPRESSED",
      "RUNNING/FAILED_FINAL",
      "RUNNING/SUPPRESSED",
      "BLOCKED_AUTH/FAILED_FINAL",
      "BLOCKED_AUTH/SUPPRESSED",
    ]);
  });

  it("counts a clean run whose report never landed as failed, not completed", () => {
    const task = { status: "COMPLETED", reportStatus: "FAILED_FINAL" };
    expect(taskMatchesFilter(task, "failed")).toBe(true);
    expect(taskMatchesFilter(task, "completed")).toBe(false);
  });

  it("does not treat a suppressed report on an ignored task as a problem", () => {
    // An ignored task was never going to report, so its suppression is the
    // expected outcome rather than something to act on.
    const task = { status: "IGNORED", reportStatus: "SUPPRESSED" };
    expect(taskMatchesFilter(task, "failed")).toBe(false);
    expect(taskMatchesFilter(task, "completed")).toBe(true);
  });

  it("rejects anything that is not a known filter, so a query string cannot widen the read", () => {
    expect(isTaskQueueFilter("running")).toBe(true);
    expect(isTaskQueueFilter("RUNNING")).toBe(false);
    expect(isTaskQueueFilter("")).toBe(false);
    expect(isTaskQueueFilter(undefined)).toBe(false);
    expect(isTaskQueueFilter("__proto__")).toBe(false);
  });
});
