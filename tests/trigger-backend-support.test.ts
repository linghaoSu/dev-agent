import { describe, expect, it } from "vitest";

import { mergeRunnerContextReusePayload, runnerContextReuseDisabled, runnerContextReuseEnabled } from "../apps/server/src/context-reuse.ts";
import { changeNoticeTaskHandler } from "../apps/server/src/modules/project-profile/change-notice-task.ts";
import { dependencyScanLaneHandler } from "../apps/server/src/modules/project-profile/dependency-scan-lane.ts";
import { profileHarvestTaskHandler } from "../apps/server/src/modules/project-profile/harvest-agent-task.ts";
import { reviewViewCompareTaskHandler } from "../apps/server/src/modules/review-view/compare-agent-task.ts";
import { reviewViewHoverLaneHandler } from "../apps/server/src/modules/review-view/hover-lane.ts";
import { reviewViewTaskHandler } from "../apps/server/src/modules/review-view/view-agent-task.ts";
import { createTaskHandlerRegistry, MODULE_TRIGGERS } from "../apps/server/src/task-handlers.ts";
import { backendSupport as backendSupportOf, type BackendSupport } from "../apps/server/src/trigger-backend-support.ts";
import { TRIGGER_TRAITS } from "../apps/server/src/trigger-traits.ts";
import type { TriggerType } from "../packages/shared/src/index.ts";

// consolidation-plan-2026-11 阶段二 2.0 E1：「触发类型 × 运行环境」支持表。初值见共享笔记 phase2-2.0-trigger-matrix-draft；
// 改这里的期望值就是改某种任务在 AX 下的去留，须在 MR 描述里写明对谁、什么条件、变成什么。

const ALL_TRIGGERS = Object.keys(TRIGGER_TRAITS) as TriggerType[];

/** The six module handlers as the composition root registers them; reading their declarations touches none of their dependencies. */
const registry = createTaskHandlerRegistry([
  reviewViewTaskHandler({} as never),
  reviewViewCompareTaskHandler({} as never),
  reviewViewHoverLaneHandler({} as never),
  profileHarvestTaskHandler({} as never),
  dependencyScanLaneHandler({} as never),
  changeNoticeTaskHandler({} as never),
]);
const backendSupport = (trigger: TriggerType, backend: "docker" | "ax", payload?: unknown) => backendSupportOf(trigger, backend, payload, registry);

/** 不看 payload 时 AX 一列的状态（带上下文、symbols 等细分另测）。模块触发类型的值来自各自处理器的声明。 */
const AX_STATUS: Record<TriggerType, BackendSupport["status"]> = {
  MR_ASSIGNED_REVIEW: "supported",
  MR_UPDATED_REVIEW: "supported",
  SLASH_REVIEW: "supported",
  ISSUE_ASSIGNED_PLAN: "supported",
  ISSUE_PLAN_REVISED: "supported",
  MR_FIX_PLAN: "supported",
  MR_FIX_PLAN_REVISED: "supported",
  MR_FIX_PLAN_APPROVED_IMPLEMENTATION: "supported",
  MR_REVIEW_FOLLOWUP: "supported",
  MR_AUTO_FIX: "supported",
  ISSUE_PLAN_APPROVED_IMPLEMENTATION: "supported",
  ISSUE_PLANNED_IMPLEMENTATION: "supported",
  CI_REBASE: "rejected",
  SLASH_FIX: "supported",
  SLASH_BATCH: "supported",
  SESSION_OPEN: "rejected",
  SESSION_CLOSE: "supported",
  SESSION_ASK: "rejected",
  SKILL_COMMAND: "rejected",
  // Phase 2 2.3-8: the review view and its comparison run on AX.
  MR_REVIEW_VIEW: "supported",
  MR_REVIEW_VIEW_COMPARE: "supported",
  MR_REVIEW_VIEW_HOVER: "supported",
  PROFILE_HARVEST: "rejected",
  PROFILE_DEPENDENCY_SCAN: "supported",
  PROFILE_CHANGE_NOTICE: "rejected",
};

function withContext(target: "issue_plan" | "mr_fix_plan", source: "plan_artifact" | "task"): Record<string, unknown> {
  return mergeRunnerContextReusePayload({}, runnerContextReuseEnabled(target, { source, taskId: "previous-task" }));
}

describe("backendSupport (phase 2 2.0 E1)", () => {
  it("has a pinned AX entry for every trigger type, so a new trigger type cannot be left out", () => {
    expect(Object.keys(AX_STATUS).sort()).toEqual([...ALL_TRIGGERS].sort());
    for (const trigger of ALL_TRIGGERS) {
      expect(backendSupport(trigger, "ax", {}).status, trigger).toBe(AX_STATUS[trigger]);
    }
  });

  it("supports every trigger type on Docker, whatever the payload", () => {
    const payloads: unknown[] = [undefined, {}, withContext("issue_plan", "task"), withContext("mr_fix_plan", "task"), { profileDependencyScan: { kind: "symbols" } }];
    for (const trigger of ALL_TRIGGERS) {
      for (const payload of payloads) expect(backendSupport(trigger, "docker", payload), trigger).toEqual({ status: "supported" });
    }
  });

  it("gives every degraded or rejected AX entry a Chinese reason for the user", () => {
    for (const trigger of ALL_TRIGGERS) {
      const support = backendSupport(trigger, "ax", {});
      if (support.status === "supported") continue;
      expect(support.reason, trigger).toMatch(/[一-鿿]/);
      expect(support.reason.length, trigger).toBeGreaterThan(10);
    }
  });

  it("refuses MR session commands on AX alike under the rollout, pointing to the console only when it can open Sessions (2.9 R5)", () => {
    for (const trigger of ["SESSION_OPEN", "SESSION_ASK"] as const) {
      const primary = backendSupport(trigger, "ax", {});
      expect(primary.status === "rejected" && primary.reason, trigger).toMatch(/控制台/);
      // Console Sessions follow the task's route since 2.9 R5: a listed project's read the same as an AX primary's.
      expect(backendSupportOf(trigger, "ax", {}, registry, { rollout: true }), trigger).toEqual(primary);
      expect(backendSupportOf(trigger, "ax", {}, registry, { rollout: true, consoleSessions: true }), trigger).toEqual(primary);
      for (const rollout of [false, true]) {
        const noConsole = backendSupportOf(trigger, "ax", {}, registry, { rollout, consoleSessions: false });
        expect(noConsole.status, trigger).toBe("rejected");
        expect(noConsole.status === "rejected" && noConsole.reason, trigger).toMatch(/没有启用控制台的 GitLab 登录/);
        expect(noConsole.status === "rejected" && noConsole.reason, trigger).not.toMatch(/任务详情|灰度名单/);
      }
    }
    // Everything else reads the same whatever the deployment.
    for (const trigger of ALL_TRIGGERS.filter((t) => t !== "SESSION_OPEN" && t !== "SESSION_ASK")) {
      for (const context of [{ rollout: true }, { consoleSessions: false }, { rollout: true, consoleSessions: false }]) {
        expect(backendSupportOf(trigger, "ax", {}, registry, context), trigger).toEqual(backendSupport(trigger, "ax", {}));
      }
    }
  });

  it.each(["PROFILE_HARVEST", "PROFILE_CHANGE_NOTICE"] as const)(
    "keeps %s unavailable until AX project reference isolation is confirmed",
    (trigger) => {
      expect(backendSupport(trigger, "docker", {})).toEqual({ status: "supported" });
      expect(backendSupport(trigger, "ax", {})).toEqual({
        status: "rejected",
        reason: expect.stringContaining("尚未确认目标运行环境的项目只读工作区能力"),
      });
    },
  );

  it("asks the module handler for a module trigger: every module trigger's handler declares it, and a missing handler is an assembly error", () => {
    for (const trigger of MODULE_TRIGGERS) {
      expect(typeof registry.forTrigger(trigger)?.backendSupport, trigger).toBe("function");
    }
    expect(() => backendSupportOf("PROFILE_HARVEST", "ax", {}, { forTrigger: () => undefined })).toThrow(/No task handler declares runner backend support for module trigger PROFILE_HARVEST/);
    // Docker never asks: everything is supported there.
    expect(backendSupportOf("PROFILE_HARVEST", "docker", {}, { forTrigger: () => undefined })).toEqual({ status: "supported" });
  });

  it("supports the lane tasks on AX, the downstream symbols scan included: they run in the server, never in a task's sandbox", () => {
    for (const kind of ["manifest", "manifest-sweep", "symbols"]) {
      expect(backendSupport("PROFILE_DEPENDENCY_SCAN", "ax", { profileDependencyScan: { kind } }), kind).toEqual({ status: "supported" });
    }
    expect(backendSupport("MR_REVIEW_VIEW_HOVER", "ax", {})).toEqual({ status: "supported" });
  });

  it("accepts pinned issue revision text and requires the implementation retry binding", () => {
    const previous = { source: "task", taskId: "previous", projectId: "1001", issueIid: 9 } as const;
    const issue = runnerContextReuseEnabled("issue_plan", previous);
    const carried = mergeRunnerContextReusePayload({}, issue);
    expect(backendSupport("ISSUE_PLAN_REVISED", "ax", carried)).toEqual({ status: "supported" });
    const retry = runnerContextReuseEnabled("issue_plan", { ...previous, taskTrigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION", taskStatus: "FAILED_POLICY" });
    const approvedPlan = { artifactId: "plan", planHash: "hash", previousTaskId: previous.taskId, previousContextSource: "task" };
    expect(backendSupport("ISSUE_PLAN_APPROVED_IMPLEMENTATION", "ax", mergeRunnerContextReusePayload({ approvedPlan }, retry))).toEqual({ status: "supported" });
    expect(backendSupport("ISSUE_PLAN_APPROVED_IMPLEMENTATION", "ax", carried).status).toBe("rejected");
    expect(backendSupport("ISSUE_PLAN_APPROVED_IMPLEMENTATION", "ax",
      mergeRunnerContextReusePayload({ approvedPlan: { ...approvedPlan, previousTaskId: "different" } }, retry)).status).toBe("rejected");
    expect(backendSupport("ISSUE_PLAN_APPROVED_IMPLEMENTATION", "ax", { approvedPlan }).status).toBe("rejected");
    expect(backendSupport("ISSUE_PLAN_APPROVED_IMPLEMENTATION", "ax", { approvedPlan: { artifactId: "plan", planHash: "hash" } })).toEqual({ status: "supported" });
    expect(backendSupport("ISSUE_PLAN_REVISED", "ax", mergeRunnerContextReusePayload({}, runnerContextReuseEnabled("issue_plan", {
      ...previous, source: "plan_artifact", artifactId: "plan", planHash: "hash",
    })))).toEqual({ status: "supported" });
    expect(backendSupport("ISSUE_PLAN_REVISED", "ax", withContext("issue_plan", "task")).status).toBe("rejected");
    expect(backendSupport("ISSUE_PLAN_REVISED", "ax", withContext("mr_fix_plan", "task")).status).toBe("rejected");
    expect(backendSupport("ISSUE_PLAN_REVISED", "ax", mergeRunnerContextReusePayload({}, {
      ...issue, nativeResume: { attempted: true, succeeded: true, fallbackUsed: false, sessionId: "previous-session" },
    })).status).toBe("rejected");
    for (const cold of [runnerContextReuseDisabled("issue_plan"), runnerContextReuseEnabled("issue_plan")]) {
      for (const trigger of ["ISSUE_PLAN_REVISED", "ISSUE_PLAN_APPROVED_IMPLEMENTATION"] as const) {
        expect(backendSupport(trigger, "ax", mergeRunnerContextReusePayload({}, cold))).toEqual({ status: "supported" });
      }
    }
  });

  it("accepts an MR plan revision continued from a saved plan artifact on AX, and rejects one continued from a task", () => {
    expect(backendSupport("MR_FIX_PLAN_REVISED", "ax", withContext("mr_fix_plan", "plan_artifact"))).toEqual({ status: "supported" });
    expect(backendSupport("MR_FIX_PLAN_REVISED", "ax", withContext("mr_fix_plan", "task")).status).toBe("rejected");
  });
});
