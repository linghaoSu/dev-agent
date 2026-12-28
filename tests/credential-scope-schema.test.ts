import { describe, expect, it, vi } from "vitest";

import { readFileSync } from "node:fs";

import { credentialSourceLabel as serverCredentialSourceLabel } from "../apps/server/src/credential-attribution.ts";
import { isRetryableIssuePlanImplementationTask } from "../apps/server/src/worker-support/issue-plan.ts";
import { isRetryableMergeRequestPlanImplementationTask } from "../apps/server/src/http/merge-request-plan.ts";
import { TERMINAL_TASK_STATUSES } from "../apps/server/src/prisma-store.ts";
import { reconcileReportRetries } from "../apps/server/src/reconciliation.ts";
import { terminalStatusNoteStatus } from "../apps/server/src/status-note.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { getTokenUsageDashboard } from "../apps/server/src/token-usage-dashboard.ts";
import { isReportFailureStatus } from "../apps/server/src/worker-support/report-status.ts";
import { taskMatchesFilter } from "../packages/shared/src/task-filter.ts";
import type { Task, TaskAuthCredentialSource } from "../packages/shared/src/index.ts";
import { canRerunTask, isTerminalStatus } from "../apps/web/src/components/shared.ts";
import { credentialSourceLabel, operationalStatusClass, taskStatusLabel } from "../apps/web/src/task-status.ts";

const cssSource = readFileSync(new URL("../apps/web/src/styles.css", import.meta.url), "utf8");

const status = "BLOCKED_CREDENTIAL_SCOPE" satisfies Task["status"];

function taskWith(trigger: Task["trigger"]): Task {
  return { status, trigger } as Task;
}

it("only suppresses auto-fix decisions that were ignored, not cancelled work or other triggers", () => {
  expect(canRerunTask({ ...taskWith("MR_AUTO_FIX"), status: "IGNORED" })).toBe(false);
  expect(canRerunTask({ ...taskWith("MR_AUTO_FIX"), status: "CANCELLED" })).toBe(true);
  expect(canRerunTask({ ...taskWith("MR_UPDATED_REVIEW"), status: "IGNORED" })).toBe(true);
});

describe("BLOCKED_CREDENTIAL_SCOPE status wiring", () => {
  it("counts as a terminal status on both server and web", () => {
    expect(TERMINAL_TASK_STATUSES).toContain(status);
    expect(isTerminalStatus(status)).toBe(true);
  });

  it("counts as a failure that still gets reported back to GitLab", () => {
    expect(isReportFailureStatus(status)).toBe(true);
    expect(terminalStatusNoteStatus(status)).toBe(status);
  });

  it("filters as blocked rather than completed", () => {
    expect(taskMatchesFilter({ status }, "blocked")).toBe(true);
    expect(taskMatchesFilter({ status }, "completed")).toBe(false);
  });

  it("stays retryable so a user can rerun after binding a credential", () => {
    expect(isRetryableIssuePlanImplementationTask(taskWith("ISSUE_PLAN_APPROVED_IMPLEMENTATION"))).toBe(true);
    const implementation = taskWith("MR_FIX_PLAN_APPROVED_IMPLEMENTATION");
    expect(isRetryableMergeRequestPlanImplementationTask(implementation)).toBe(true);
    for (const key of ["mrPublication", "substrateApprovedMrPublication"]) {
      expect(isRetryableMergeRequestPlanImplementationTask({ ...implementation, payload: { [key]: { published: false } } })).toBe(false);
    }
  });

  it("has a web label instead of falling back to the raw status", () => {
    expect(taskStatusLabel(status)).toBe("凭证范围阻塞");
  });

  it("stays rerunnable from the console once a credential is bound", () => {
    expect(canRerunTask(taskWith("MR_UPDATED_REVIEW"))).toBe(true);
    // Session lifecycle tasks are never rerunnable, whatever their status.
    expect(canRerunTask(taskWith("SESSION_OPEN"))).toBe(false);
  });

  it("gets a warning status chip rather than the neutral default", () => {
    expect(operationalStatusClass({ status } as Task)).toBe("blocked_credential_scope");
    // Reads web CSS text: apps/web has no component test environment until the
    // phase-four redesign (docs/development/testing.md "只能读文本的守护", group 4).
    // Selector presence alone would still pass if someone moved the rule into
    // the neutral group; assert it shares blocked_auth's declaration block.
    expect(cssSource).toMatch(/\.status-chip\.blocked_auth,\s*\n\.status-chip\.blocked_credential_scope,/);
  });

  /**
   * Both judgements below compare raw strings, so dropping the new status
   * would neither fail typecheck nor fail any exhaustiveness check — only
   * these two cases stand between that and a silently mis-reported task.
   */
  it("stays reportable during startup reconciliation", async () => {
    const task = {
      id: "task-blocked-credential-scope",
      trigger: "MR_UPDATED_REVIEW",
      status,
      project: { id: 123, pathWithNamespace: "group/project" },
      agent: "codex",
      dedupeKey: "dedupe",
      payload: {},
      reportStatus: "PENDING",
      reportAttempts: 0,
      createdAt: new Date(0).toISOString(),
    } as unknown as Task;
    const store = {
      listRecoverableReportTasks: vi.fn(async () => [task]),
      updateTask: vi.fn(async () => task),
    };
    const queue = { enqueueReportRetry: vi.fn(async () => undefined) };

    await reconcileReportRetries({ store, queue, now: new Date(100_000) });

    expect(queue.enqueueReportRetry).toHaveBeenCalledWith(task.id, 0);
    expect(store.updateTask).not.toHaveBeenCalled();
  });

  it("lands in the failed bucket of the token usage dashboard", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      trigger: "ISSUE_PLAN_REVISED",
      project: { id: 1, pathWithNamespace: "group/alpha" },
      issue: { iid: 46 },
      agent: "codex",
      payload: {},
    });
    await store.updateTask(task.id, { status, completedAt: "2026-07-22T17:10:00.000Z" });

    const dashboard = await getTokenUsageDashboard(store, new Date("2026-07-23T02:00:00.000Z"));

    expect(dashboard.operations.periods.day.failed).toBe(1);
    expect(dashboard.operations.periods.day.successRate).toBe(0);
  });
});

/**
 * The console cannot import server code, so it keeps its own copy of the
 * hierarchy-layer table. A task detail wording the layer differently from the
 * GitLab note on the same task is the drift this guards against.
 */
describe("credential source labels", () => {
  it("word the hierarchy layers identically on server and web", () => {
    const sources: TaskAuthCredentialSource[] = ["explicit", "project", "group", "system"];
    for (const source of sources) {
      expect(credentialSourceLabel(source)).toBe(serverCredentialSourceLabel(source));
    }
    expect(sources.map(credentialSourceLabel)).toEqual(["显式指定", "项目", "群组", "系统"]);
  });
});
