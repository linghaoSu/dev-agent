import { describe, expect, it, vi } from "vitest";

import { createLaunchRunnerSupport, launchRouteConfig } from "../apps/server/src/launch-runner-support.ts";
import { taskEnqueuePort } from "../apps/server/src/module-ports.ts";
import { enqueueChangeNotice } from "../apps/server/src/modules/project-profile/change-notice.ts";
import { changeNoticeTaskHandler } from "../apps/server/src/modules/project-profile/change-notice-task.ts";
import { dependencyScanLaneHandler } from "../apps/server/src/modules/project-profile/dependency-scan-lane.ts";
import { profileHarvestTaskHandler } from "../apps/server/src/modules/project-profile/harvest-agent-task.ts";
import { enqueueProfileHarvest } from "../apps/server/src/modules/project-profile/harvest-scheduler.ts";
import { requestCompareExplanation } from "../apps/server/src/modules/review-view/compare-task.ts";
import { reviewViewCompareTaskHandler } from "../apps/server/src/modules/review-view/compare-agent-task.ts";
import { reviewViewHoverLaneHandler } from "../apps/server/src/modules/review-view/hover-lane.ts";
import { reviewViewTaskHandler } from "../apps/server/src/modules/review-view/view-agent-task.ts";
import type { ModuleTaskRequest } from "../apps/server/src/ports/task-enqueue.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { createTaskHandlerRegistry } from "../apps/server/src/task-handlers.ts";

// consolidation-plan-2026-11 阶段二 2.0 E2b-2：模块任务入队端口按与入队闸门同一个解析器判定运行环境，被拒时不建任务、返回 refused。

const REASON = "AX 运行环境暂不支持这种任务。";
const project = { id: 7, pathWithNamespace: "group/app" };
const request: ModuleTaskRequest = { trigger: "PROFILE_HARVEST", project, agent: "codex", payload: {}, dedupeKey: "d" };
const registry = createTaskHandlerRegistry([
  reviewViewTaskHandler({} as never),
  reviewViewCompareTaskHandler({} as never),
  reviewViewHoverLaneHandler({} as never),
  profileHarvestTaskHandler({} as never),
  dependencyScanLaneHandler({} as never),
  changeNoticeTaskHandler({} as never),
]);
const refusing = async () => ({ status: "rejected" as const, reason: REASON });

describe("the module task port's runner environment check (phase 2 2.0 E2b-2)", () => {
  it.each(["PROFILE_HARVEST", "PROFILE_CHANGE_NOTICE"] as const)("pins the admitted %s task to its project revision", async trigger => {
    const store = new InMemoryStore();
    const firstSha = "a".repeat(40);
    const gitlabProject = { id: project.id, path_with_namespace: project.pathWithNamespace, default_branch: "trunk" };
    const gitlab = {
      getProject: vi.fn(async () => gitlabProject),
      getBranchHeadSha: vi.fn().mockResolvedValueOnce(firstSha).mockResolvedValue("b".repeat(40)),
    };
    const port = taskEnqueuePort({ store, projectSnapshot: { config: { runnerBackend: "docker", axProjects: [String(project.id)] }, gitlab } });
    const taskRequest = { ...request, trigger };
    const created = await port.create(taskRequest);
    expect(created).toMatchObject({ created: true, task: { headSha: firstSha, project: { ...project, defaultBranch: "trunk" } } });
    expect(gitlab.getBranchHeadSha).toHaveBeenCalledWith(project.id, "trunk");
    expect(await port.create(taskRequest)).toMatchObject({ created: false, existing: { headSha: firstSha } });
    gitlab.getProject.mockResolvedValueOnce({ ...gitlabProject, path_with_namespace: "group/other" });
    expect(await port.create({ ...taskRequest, dedupeKey: "other" })).toMatchObject({ created: false, refused: expect.any(String) });
    expect(gitlab.getBranchHeadSha).toHaveBeenCalledTimes(2);
  });

  it("pins a native change notice only for the configured project and live default commit", async () => {
    const store = new InMemoryStore();
    const headSha = "a".repeat(40);
    const gitlab = {
      getProject: vi.fn(async () => ({ id: project.id, path_with_namespace: project.pathWithNamespace, default_branch: "main" })),
      getBranchHeadSha: vi.fn(async () => headSha),
    };
    const legacyCheck = vi.fn(refusing);
    const port = taskEnqueuePort({ store, runnerSupport: legacyCheck, projectSnapshot: { config: { runnerBackend: "docker" },
      gitlab, substrateChangeNoticeProject: project } });
    const notice = { ...request, trigger: "PROFILE_CHANGE_NOTICE" as const };
    const result = await port.create(notice);
    expect(result).toMatchObject({ created: true, task: { project: { ...project, defaultBranch: "main" }, headSha } });
    expect(gitlab.getBranchHeadSha).toHaveBeenCalledTimes(1);
    expect(legacyCheck).not.toHaveBeenCalled();
    expect(await port.create({ ...notice, project: { ...project, pathWithNamespace: "group/other" }, dedupeKey: "other" }))
      .toEqual({ created: false, refused: REASON });
    expect(legacyCheck).toHaveBeenCalledTimes(1);
    expect(gitlab.getBranchHeadSha).toHaveBeenCalledTimes(1);
    expect(await port.create({ ...notice, headSha: "b".repeat(40), dedupeKey: "stale" }))
      .toMatchObject({ created: false, refused: expect.stringContaining("Substrate") });
    expect(gitlab.getBranchHeadSha).toHaveBeenCalledTimes(2);
  });

  it("refuses without touching the store, and creates as before without a check", async () => {
    const store = new InMemoryStore();
    const tryCreateTask = vi.spyOn(store, "tryCreateTask");
    expect(await taskEnqueuePort({ store, runnerSupport: refusing }).create(request)).toEqual({ created: false, refused: REASON });
    expect(tryCreateTask).not.toHaveBeenCalled();
    expect((await taskEnqueuePort({ store }).create(request)).created).toBe(true);
  });

  it("production wiring: the gate's switch — a Docker primary refuses only RUNNER_AX_PROJECTS projects (2.9 R4b), an AX primary refuses", async () => {
    const port = (runnerBackend: "docker" | "ax", axProjects?: string[]) => taskEnqueuePort({
      store: new InMemoryStore(),
      runnerSupport: createLaunchRunnerSupport({ store: new InMemoryStore(),
        routeConfig: () => launchRouteConfig({ runnerBackend, ...(axProjects ? { axProjects } : {}) }), handlers: () => registry }),
    });
    expect((await port("docker").create(request)).created).toBe(true);
    expect((await port("docker", ["other/app"]).create(request)).created).toBe(true);
    expect(await port("docker", [project.pathWithNamespace]).create(request)).toMatchObject({ created: false, refused: expect.stringMatching(/[一-鿿]/) });
    expect(await port("ax").create(request)).toMatchObject({ created: false, refused: expect.stringMatching(/[一-鿿]/) });
    // A lane task is never routed: admitted on AX too.
    expect((await port("ax").create({ ...request, trigger: "PROFILE_DEPENDENCY_SCAN", dedupeKey: "scan" })).created).toBe(true);
  });

  it("hands a manual harvest and a change notice the reason instead of a task", async () => {
    const store = new InMemoryStore();
    const tasks = taskEnqueuePort({ store, runnerSupport: refusing });
    const gitlab = { getProject: vi.fn(async () => ({ id: project.id, path_with_namespace: project.pathWithNamespace })) };
    expect(await enqueueProfileHarvest({ store, gitlab, tasks, config: { defaultAgent: "codex" } }, { state: { projectId: project.id }, now: new Date(), manual: {} }))
      .toEqual({ refused: REASON });
    vi.spyOn(store, "listExportChangeSets").mockResolvedValue([
      { id: "s", projectId: project.id, mergeRequestIid: 7, items: [{ changeId: "c" }], impact: { c: { projects: 1 } } } as never,
    ]);
    expect(await enqueueChangeNotice({ store, tasks, defaultAgent: "codex" }, { project, mergeRequestIid: 7, now: new Date(), manual: {} }))
      .toEqual({ status: "refused", reason: REASON });
    expect(await store.listTasks()).toEqual([]);
  });

  it("fails a 「生成说明」 comparison with the reason and creates no MR_REVIEW_VIEW_COMPARE task", async () => {
    const store = new InMemoryStore();
    const mergeRequest = { iid: 3, title: "Retry", sourceBranch: "fix", targetBranch: "main", webUrl: "https://gitlab.example/mr/3" };
    const sourceTask = await store.createTask({ trigger: "MR_ASSIGNED_REVIEW", project, mergeRequest, agent: "codex", payload: {}, headSha: "b".repeat(40), generation: 1 });
    // A view row is created GENERATING (the only states creation takes besides SKIPPED / DEFERRED), then made READY as a finished version would be.
    const viewAt = async (headSha: string) => {
      const { view } = await store.createReviewView({
        projectId: project.id, mergeRequestIid: 3, generation: 1, headSha, baseSha: "base", startSha: "start", reviewTaskId: sourceTask.id, status: "GENERATING",
      });
      return (await store.updateReviewView(view.id, { status: "READY" }))!;
    };
    const from = await viewAt("a".repeat(40));
    const to = await viewAt("b".repeat(40));

    const result = await requestCompareExplanation({ store, tasks: taskEnqueuePort({ store, runnerSupport: refusing }), from, to, sourceTask });

    expect(result).toMatchObject({ kind: "refused", status: 409, error: "runner_environment_unsupported", message: REASON });
    expect(await store.findReviewViewComparison(from.id, to.id, "manual")).toMatchObject({ status: "FAILED", statusReason: REASON });
    expect((await store.listTasks()).filter((task) => task.trigger === "MR_REVIEW_VIEW_COMPARE")).toEqual([]);
  });
});
