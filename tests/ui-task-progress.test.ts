import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cancelTask, fetchTaskDetail, type Task } from "../apps/web/src/api.ts";
import { reportMatchesTask, TaskProgress } from "../apps/web/src/components/TaskProgress.tsx";
import { TaskLocaleContext, type TaskLocale } from "../apps/web/src/components/task-i18n.ts";
import { operationalStatusLabel } from "../apps/web/src/task-status.ts";
import { makeWebTask } from "./helpers/web-task.ts";

const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js");
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js");
afterEach(() => vi.unstubAllGlobals());

function progress(task: Task, props: object = {}, locale: TaskLocale = "zh-CN"): string {
  const detail = { task, logs: [], skills: [], auditEvents: [
    { taskId: task.id, action: "runner_auth_checked", result: "ok", detail: "private fixture" },
    { taskId: task.id, action: "phase_entered", result: "REPORTING" },
    { taskId: "other", action: "container_started", result: "ok" },
  ] };
  return renderToStaticMarkup(createElement(TaskLocaleContext.Provider, { value: locale },
    createElement(TaskProgress, { task, detail, onObserve: () => {}, ...props })));
}

describe("task progress and recovery receipts", () => {
  it("reports only a validated first-claim interval and never carries it into a worker wait or stale read", () => {
    const task = makeWebTask({ waitingReason: "project_capacity" });
    const estimate = { lowMinutes: 2, highMinutes: 6, samples: 40, validation: { earlier: 1, within: 8, later: 1 } };
    const props = { canCancel: true, detail: { task, queueWait: { canCancel: true, estimate } } };
    const advice = progress(task, props);
    expect(advice).toContain("2–6 分钟");
    expect(advice).toContain("1 例更早，8 例在区间内，1 例更晚");
    expect(advice).toContain("不会重新入队");
    expect(advice).toContain("不支持自动改期");
    expect(progress(task)).not.toContain("预计等待领取");
    expect(progress(task, { ...props, stale: true })).not.toContain("预计等待领取");
    expect(progress({ ...task, status: "RUNNING", waitingReason: "substrate_worker_ready" }, props)).not.toContain("预计等待领取");
  });

  it("only shows the scheduler's wait reason during the matching state", async () => {
    const processAfter = new Date(Date.now() + 60_000).toISOString();
    const queued = makeWebTask({ processAfter });
    expect(progress(queued)).toBe("");
    vi.stubGlobal("fetch", async () => Response.json({ task: { ...queued, waitingReason: "project_capacity" } }));
    const { task } = await fetchTaskDetail(queued.id);
    expect(operationalStatusLabel(task, "en")).toContain("project slot");
    expect(progress(task)).toContain("计划检查名额");
    expect(progress({ ...task, processAfter: "2000-01-01T00:00:00Z" })).toContain("等待调度器重新核对");
    expect(progress({ ...task, status: "RUNNING" })).toBe("");
    const worker = makeWebTask({ status: "RUNNING", waitingReason: "substrate_worker_ready" });
    expect(progress(worker)).toContain("执行器尚未就绪");
    expect(progress(worker)).not.toContain("项目并发名额");
    expect(progress({ ...worker, status: "CANCELLED" })).not.toContain("等待 Worker");
    expect(operationalStatusLabel({ ...worker, status: "CANCELLED", reportStatus: "SUPPRESSED" })).toBe("已取消");
  });

  it("distinguishes an unclaimed queue entry from a claimed worker wait while cancellation is unconfirmed", () => {
    const queued = makeWebTask({ status: "PENDING", waitingReason: "project_capacity" });
    const props = { cancelPhase: "sending" };
    expect(progress(queued, props)).toContain("未占用项目运行名额");
    expect(progress(queued, props, "en")).toContain("held no project slot");
    for (const waitingReason of [undefined, "substrate_worker_ready"] as const) {
      const running = makeWebTask({ status: "RUNNING", waitingReason });
      const html = progress(running, props);
      expect(html).toContain("任务已被领取。如占用项目运行名额");
      expect(html).toContain("收尾完成或租约到期后才会释放");
      expect(html).toContain("执行器退出需另行核对");
      expect(progress(running, props, "en")).toContain("had been claimed. Any project slot");
    }
  });

  it("keeps cancellation, project capacity and runner exit independent", () => {
    const queued = makeWebTask({ status: "CANCELLED" });
    expect(progress(queued)).toContain("任务未被领取，未占用项目运行名额");
    expect(progress(queued)).not.toContain("执行器退出");
    const claimed = { ...queued, startedAt: queued.createdAt, completedAt: "2026-05-26T10:00:04.000Z" };
    const listed = { ...claimed, projectSlotHeld: true };
    expect(progress(listed, { detail: null })).toContain("正在取消 · 仍占用项目运行名额");
    expect(operationalStatusLabel(listed, "en")).toBe("Cancelling");
    expect(operationalStatusLabel(claimed)).toBe("已取消");
    const at = "2026-05-26T10:01:00.000Z";
    for (const [state, zh, label, en] of [
      ["held", "仍占用项目运行名额", "租约截止时间", "project slot still held"],
      ["released", "项目运行名额已释放", "名额释放时间", "project slot released"],
      ["expired", "租约已到期，不再占用项目运行名额", "租约到期时间", "lease expired"],
    ] as const) {
      const props = { detail: { task: claimed, projectSlot: { state, at } } };
      const html = progress(claimed, props);
      expect(html).toContain(zh);
      expect(html).toContain(label);
      expect(html).toContain(at);
      expect(html).toContain(claimed.completedAt);
      expect(html).toContain("尚无执行器退出的确认记录");
      expect(progress(claimed, props, "en")).toContain(en);
      if (state === "held") {
        expect(html).toContain("正在取消 · 仍占用项目运行名额");
        expect(progress(claimed, props, "en")).toContain("Cancelling · project slot still held");
        expect(html).not.toContain("名额已释放");
        expect(progress(claimed, { ...props, stale: true })).toContain("上次记录");
      } else {
        expect(html).toContain("已取消 · " + zh);
      }
    }
  });

  it("links a pending plan to the actual task and project, including plans submitted by others", () => {
    const task = makeWebTask({ status: "COMPLETED" });
    const approval = { task, project: task.project, approvalStatus: "PENDING", needsYourReview: false };
    expect(progress(task, { approval })).toContain("计划等待审批");
    expect(progress(task, { approval: { ...approval, project: { id: 2 } } })).toBe("");
    expect(progress(task, { approval: { ...approval, task: { ...task, id: "another" } } })).toBe("");
  });

  for (const backend of ["docker", "ax"]) {
    it(`keeps completed operations and uncertain writes separate on ${backend}`, async () => {
      const task = makeWebTask({ status: "COMPLETED", reportStatus: "SENDING" });
      vi.stubGlobal("fetch", async () => Response.json({ task: {
        ...task, ...(backend === "ax" ? { runnerExecution: { backend, phase: "exited", exitCode: 0 } }
          : { execution: { backend, runId: "c".repeat(64) } }),
      } }));
      const snapshot = (await fetchTaskDetail(task.id)).task;
      const html = progress(snapshot);
      expect(html).toContain("已确认 · 执行器认证、任务执行");
      expect(html).toContain("未确认的写入");
      expect(html).toContain("继续观察");
      expect(html).not.toContain("private fixture");
      expect(html).not.toContain("容器启动");
      expect(html).not.toContain("任务执行、GitLab 回报");
      const cancelled = progress({ ...snapshot, status: "CANCELLED", startedAt: task.createdAt, completedAt: task.createdAt });
      expect(cancelled).toContain("项目运行名额状态未知");
      expect(cancelled).not.toContain("名额已释放");
      expect(cancelled).toContain(task.createdAt);
      expect(cancelled).toContain(backend === "ax" ? "已收到本次执行的退出回执" : "尚无执行器退出的确认记录");
      expect(cancelled).toContain("写入仍待核对");
    });
  }

  it.each(["docker", "substrate"] as const)("uses the confirmed %s publication for the GitLab report", backend => {
    const publishedHeadSha = "b".repeat(40);
    const task = makeWebTask({ trigger: "CI_COMMITS", headSha: "a".repeat(40), status: "COMPLETED", generation: 2,
      reportableHeadSha: publishedHeadSha, reportableGeneration: 2, reportStatus: "REPORTED" });
    expect(reportMatchesTask(task)).toBe(false);
    expect(progress(task)).not.toContain("任务执行");
    const sent = { ...task, execution: { backend, publishedHeadSha } };
    expect(reportMatchesTask(sent)).toBe(true);
    expect(reportMatchesTask({ ...sent, reportableGeneration: 1 })).toBe(false);
    expect(progress({ ...sent, reportStatus: "SENDING" })).toContain("源分支推送");
  });

  it("shows a confirmed push without changing the original report target", () => {
    const original = "a".repeat(40), headSha = "b".repeat(40);
    const task = makeWebTask({ trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION", status: "COMPLETED",
      headSha: original, reportableHeadSha: original, reportStatus: "SENDING" });
    for (const effect of [{ stage: "pushed", source: "source-branch", headSha },
      { stage: "verified", source: "playwright", headSha }] as const) {
      const sent = { ...task, execution: { backend: "docker" as const, effect } };
      expect(progress(sent)).toContain("源分支推送");
      expect(reportMatchesTask({ ...sent, reportStatus: "REPORTED" })).toBe(true);
      expect(reportMatchesTask({ ...sent, reportStatus: "REPORTED", reportableHeadSha: headSha })).toBe(false);
    }
    expect(progress({ ...task, execution: { backend: "docker", effect: { stage: "committed", source: "git", headSha } } }))
      .not.toContain("源分支推送");
  });

  it("does not count an unconfirmed execution or a report for another commit as completed", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ task: {
      ...makeWebTask({ status: "RUNNING", headSha: "a".repeat(40), reportableHeadSha: "b".repeat(40), reportStatus: "REPORTED" }),
      runnerExecution: { backend: "ax", phase: "unconfirmed" },
    } }));
    const html = progress((await fetchTaskDetail("fixture")).task);
    expect(html).toContain("执行状态待核对");
    expect(html).not.toContain("任务执行");
    expect(html).not.toContain("GitLab 回报");
  });

  it("never treats the lifecycle field, missing receipts, or a successful HTTP code as proof of cancellation", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(Response.json({ ok: true, cancelled: false, lifecycleClosed: true }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ ok: true, cancelled: true, lifecycleClosed: false }));
    vi.stubGlobal("fetch", request);
    expect(await cancelTask("fixture")).toBe(false);
    await expect(cancelTask("fixture")).rejects.toThrow("Missing cancellation receipt");
    expect(await cancelTask("fixture")).toBe(true);
    const task = makeWebTask({ status: "RUNNING" });
    expect(progress(task, { cancelPhase: "accepted" })).toContain("正在核对任务状态");
    expect(progress(task, { cancelPhase: "unknown" })).toContain("取消结果待核对");
    expect(progress(task, { cancelPhase: "ignored" })).toContain("未取消任务");
  });
});
