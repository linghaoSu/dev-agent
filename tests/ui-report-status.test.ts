import { describe, expect, it } from "vitest";

import {
  operationalStatusLabel,
  reportNoticeTone,
  reportTimeLabel,
  taskMatchesFilter,
} from "../apps/web/src/task-status.ts";
import { isTaskDetailStable } from "../apps/web/src/components/shared.ts";
import { makeWebTask } from "./helpers/web-task.ts";
import type { ReportStatus, Task } from "../apps/web/src/api.ts";

type ExactReportStatus =
  | "PENDING"
  | "SENDING"
  | "RETRY_SCHEDULED"
  | "REPORTED"
  | "FAILED_FINAL"
  | "SUPPRESSED";

const reportStatusUnionMatchesServer: ReportStatus extends ExactReportStatus
  ? ExactReportStatus extends ReportStatus ? true : false
  : false = true;
void reportStatusUnionMatchesServer;

describe("web report status presentation", () => {
  it("shows the scheduler's reason only while a task is actually waiting for that slot", () => {
    const task = makeWebTask({ status: "PENDING", waitingReason: "project_capacity" });
    expect(operationalStatusLabel(task)).toBe("等待项目并发名额");
    expect(operationalStatusLabel(task, "en")).toBe("Waiting for a project slot");
    expect(operationalStatusLabel({ ...task, status: "RUNNING" })).not.toContain("名额");
    expect(operationalStatusLabel({ ...task, status: "CANCELLED" })).not.toContain("名额");
  });

  it("keeps the web API status union aligned with the Stage 14 report outbox", () => {
    const statuses: ReportStatus[] = [
      "PENDING",
      "SENDING",
      "RETRY_SCHEDULED",
      "REPORTED",
      "FAILED_FINAL",
      "SUPPRESSED",
    ];

    expect(statuses).toHaveLength(6);
  });

  it("only surfaces actionable report errors and warnings", () => {
    expect(reportNoticeTone("PENDING")).toBeUndefined();
    expect(reportNoticeTone("SENDING")).toBeUndefined();
    expect(reportNoticeTone("REPORTED")).toBeUndefined();
    expect(reportNoticeTone("FAILED_FINAL")).toBe("error");
    expect(reportNoticeTone("SUPPRESSED")).toBe("warning");
    expect(reportNoticeTone("RETRY_SCHEDULED")).toBe("warning");
  });

  it("keeps report failures and suppressions discoverable from the attention queue", () => {
    const reported = makeTask({ status: "COMPLETED", reportStatus: "REPORTED" });
    const reportFailed = makeTask({ status: "COMPLETED", reportStatus: "FAILED_FINAL" });
    const reportSuppressed = makeTask({ status: "COMPLETED", reportStatus: "SUPPRESSED" });

    expect(taskMatchesFilter(reportFailed, "failed")).toBe(true);
    expect(taskMatchesFilter(reportSuppressed, "failed")).toBe(true);
    expect(taskMatchesFilter(reported, "failed")).toBe(false);
    // The tiles are counted by the server now, so this checks the rule the
    // counts are built from rather than a browser-side tally.
    const tasks = [reported, reportFailed, reportSuppressed];
    expect(tasks.filter((task) => taskMatchesFilter(task, "failed"))).toHaveLength(2);
    expect(tasks.filter((task) => taskMatchesFilter(task, "completed"))).toHaveLength(1);
    expect(operationalStatusLabel(reportFailed)).toBe("回报失败");
    expect(operationalStatusLabel(reportSuppressed)).toBe("回报已抑制");
  });

  it("labels a sending report deadline as a watchdog instead of a scheduled retry", () => {
    const nextReportAt = "2026-05-26T12:00:00.000Z";

    expect(reportTimeLabel(makeTask({ reportStatus: "SENDING", nextReportAt }))).toBe("回报看门狗");
    expect(reportTimeLabel(makeTask({ reportStatus: "RETRY_SCHEDULED", nextReportAt }))).toBe("下次回报");
  });

  it("keeps polling terminal tasks until worker cleanup and reporting are stable", () => {
    expect(isTaskDetailStable(makeTask({ status: "RUNNING" }))).toBe(false);
    expect(isTaskDetailStable(makeTask({ status: "COMPLETED", workerPhase: "EXECUTING" }))).toBe(false);
    expect(isTaskDetailStable(makeTask({ status: "COMPLETED", reportStatus: "PENDING" }))).toBe(false);
    expect(isTaskDetailStable(makeTask({ status: "COMPLETED", reportStatus: "SENDING" }))).toBe(false);
    expect(isTaskDetailStable(makeTask({ status: "COMPLETED", reportStatus: "RETRY_SCHEDULED" }))).toBe(false);
    expect(isTaskDetailStable(makeTask({ status: "COMPLETED", reportStatus: "REPORTED" }))).toBe(true);
    expect(isTaskDetailStable(makeTask({ status: "FAILED", reportStatus: "FAILED_FINAL" }))).toBe(true);
    expect(isTaskDetailStable(makeTask({ status: "IGNORED", reportStatus: "SUPPRESSED" }))).toBe(true);
    expect(isTaskDetailStable(makeTask({ status: "CANCELLED" }))).toBe(true);
  });
});

function makeTask(patch: Partial<Task>): Task {
  return makeWebTask(patch);
}
