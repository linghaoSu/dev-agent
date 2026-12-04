import { describe, expect, it, vi } from "vitest";

import { mergeRunnerContextReusePayload, runnerContextReuseEnabled } from "../apps/server/src/context-reuse.ts";
import { createLaunchRunnerSupport, launchRouteConfig } from "../apps/server/src/launch-runner-support.ts";
import { changeNoticeTaskHandler } from "../apps/server/src/modules/project-profile/change-notice-task.ts";
import { dependencyScanLaneHandler } from "../apps/server/src/modules/project-profile/dependency-scan-lane.ts";
import { profileHarvestTaskHandler } from "../apps/server/src/modules/project-profile/harvest-agent-task.ts";
import { reviewViewCompareTaskHandler } from "../apps/server/src/modules/review-view/compare-agent-task.ts";
import { reviewViewHoverLaneHandler } from "../apps/server/src/modules/review-view/hover-lane.ts";
import { reviewViewTaskHandler } from "../apps/server/src/modules/review-view/view-agent-task.ts";
import type { RunnerRouteConfig } from "../apps/server/src/runner-route.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { createCredentialResolverCache } from "../apps/server/src/credential-resolver.ts";
import { createTaskLaunchGate, deniedLaunchBody, type LaunchIntent } from "../apps/server/src/task-launch-request.ts";
import { createTaskHandlerRegistry } from "../apps/server/src/task-handlers.ts";
import type { Task } from "../packages/shared/src/index.ts";
import { enforceGitLabStub } from "./helpers/enforce-fixture.ts";

// consolidation-plan-2026-11 阶段二 2.0 E2a：入队闸门先按路由决定函数算出运行环境，路由到 AX 的再按支持表判定；拒绝时不建任务。

const registry = createTaskHandlerRegistry([
  reviewViewTaskHandler({} as never),
  reviewViewCompareTaskHandler({} as never),
  reviewViewHoverLaneHandler({} as never),
  profileHarvestTaskHandler({} as never),
  dependencyScanLaneHandler({} as never),
  changeNoticeTaskHandler({} as never),
]);
const project = { id: 7, pathWithNamespace: "group/app" };
const mergeRequest = { iid: 3, title: "t", sourceBranch: "f", targetBranch: "main" };
const ALLOWLISTED: RunnerRouteConfig = { primary: "docker", axProjects: ["7"] };

function support(store: InMemoryStore, routeConfig: RunnerRouteConfig, log?: (message: string) => void) {
  return createLaunchRunnerSupport({ store, routeConfig: () => routeConfig, handlers: () => registry, ...(log ? { log } : {}) });
}

describe("createLaunchRunnerSupport (phase 2 2.0 E2a)", () => {
  it("admits everything without reading the store when the primary is Docker and no project is listed", async () => {
    const store = new InMemoryStore();
    const getLifecycle = vi.spyOn(store, "getMergeRequestLifecycle");
    const getTask = vi.spyOn(store, "getTask");
    const decide = support(store, { primary: "docker", axProjects: [] });
    for (const trigger of ["CI_REBASE", "SESSION_ASK", "PROFILE_HARVEST", "MR_REVIEW_VIEW"] as const) {
      expect(await decide({ trigger, project, mergeRequest }), trigger).toEqual({ status: "supported" });
    }
    expect(getLifecycle).not.toHaveBeenCalled();
    expect(getTask).not.toHaveBeenCalled();
  });

  it("refuses, with the table's reason and a server log line, a type AX does not support on a listed project", async () => {
    const log = vi.fn<(message: string) => void>();
    const result = await support(new InMemoryStore(), ALLOWLISTED, log)({ trigger: "CI_REBASE", project, mergeRequest });
    expect(result.status).toBe("rejected");
    expect(result.status === "rejected" && result.reason).toContain("/ci-rebase");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("CI_REBASE on project 7 routes to AX (allowlisted)"));
    // A module trigger is answered by its handler's declaration.
    expect((await support(new InMemoryStore(), ALLOWLISTED)({ trigger: "PROFILE_HARVEST", project })).status).toBe("rejected");
  });

  it("admits what the project's route keeps off AX: an unlisted project, and a lane task", async () => {
    expect(await support(new InMemoryStore(), { primary: "docker", axProjects: ["8"] })({ trigger: "CI_REBASE", project, mergeRequest })).toEqual({ status: "supported" });
    expect(await support(new InMemoryStore(), ALLOWLISTED)({ trigger: "MR_REVIEW_VIEW_HOVER", project, mergeRequest })).toEqual({ status: "supported" });
  });

  it("admits the review view and its comparison on a listed project and on an AX primary (2.3-8): an automatic view gets its task", async () => {
    for (const routeConfig of [ALLOWLISTED, { primary: "ax", axProjects: [] } satisfies RunnerRouteConfig]) {
      for (const trigger of ["MR_REVIEW_VIEW", "MR_REVIEW_VIEW_COMPARE"] as const) {
        expect(await support(new InMemoryStore(), routeConfig)({ trigger, project, mergeRequest }), `${routeConfig.primary} ${trigger}`).toEqual({ status: "supported" });
      }
    }
  });

  it("keeps a listed project's merge request with a Docker container on Docker: the lifecycle's container goes to the route", async () => {
    const store = new InMemoryStore();
    vi.spyOn(store, "getMergeRequestLifecycle").mockResolvedValue({ containerId: "ci-agent-mr-7-3" } as Awaited<ReturnType<InMemoryStore["getMergeRequestLifecycle"]>>);
    expect(await support(store, ALLOWLISTED)({ trigger: "CI_REBASE", project, mergeRequest })).toEqual({ status: "supported" });
  });

  it("follows the previous task of a continuation: Docker admits it, AX applies the table", async () => {
    const store = new InMemoryStore();
    const previous = (backend?: "ax"): Task => ({ id: "prev", trigger: "ISSUE_ASSIGNED_PLAN", status: "COMPLETED", project, payload: {},
      ...(backend ? { runnerExecution: { backend } } : { containerId: "c-1" }) }) as unknown as Task;
    const payload = mergeRunnerContextReusePayload({}, runnerContextReuseEnabled("issue_plan", { source: "task", taskId: "prev" }));
    const getTask = vi.spyOn(store, "getTask").mockResolvedValue(previous());
    expect(await support(store, ALLOWLISTED)({ trigger: "ISSUE_PLAN_REVISED", project, payload })).toEqual({ status: "supported" });
    expect(getTask).toHaveBeenCalledWith("prev");
    getTask.mockResolvedValue(previous("ax"));
    expect((await support(store, ALLOWLISTED)({ trigger: "ISSUE_PLAN_REVISED", project, payload })).status).toBe("rejected");
  });

  it("production wiring: RUNNER_AX_PROJECTS refuses a listed project's unsupported task under a Docker primary (2.9 R4b); an AX primary still refuses", async () => {
    const docker = launchRouteConfig({ runnerBackend: "docker" });
    expect(docker).toEqual({ primary: "docker", axProjects: [] });
    expect(await support(new InMemoryStore(), docker)({ trigger: "CI_REBASE", project, mergeRequest })).toEqual({ status: "supported" });
    const listed = launchRouteConfig({ runnerBackend: "docker", axProjects: [String(project.id)] });
    expect(listed).toEqual({ primary: "docker", axProjects: [String(project.id)] });
    expect((await support(new InMemoryStore(), listed)({ trigger: "CI_REBASE", project, mergeRequest })).status).toBe("rejected");
    // 2.9 R5: a listed project's /session open is still refused on the MR, and now points to the console like an AX primary.
    const sessionOpen = await support(new InMemoryStore(), listed)({ trigger: "SESSION_OPEN", project, mergeRequest });
    expect(sessionOpen.status === "rejected" && sessionOpen.reason).toMatch(/控制台打开/);
    const other = launchRouteConfig({ runnerBackend: "docker", axProjects: ["other/project"] });
    expect(await support(new InMemoryStore(), other)({ trigger: "CI_REBASE", project, mergeRequest })).toEqual({ status: "supported" });
    const ax = launchRouteConfig({ runnerBackend: "ax" });
    expect((await support(new InMemoryStore(), ax)({ trigger: "CI_REBASE", project, mergeRequest })).status).toBe("rejected");
    const axSessionOpen = await support(new InMemoryStore(), ax)({ trigger: "SESSION_OPEN", project, mergeRequest });
    expect(axSessionOpen.status === "rejected" && axSessionOpen.reason).toMatch(/控制台打开/);
  });

  it("points session refusals to the console only when the console login is configured (2.9 R5), as index.ts wires it", async () => {
    const { gitlabUserAuthConfigured } = await import("../apps/server/src/config.ts");
    const oauth = { gitlabOAuthClientId: "id", gitlabOAuthClientSecret: "secret", gitlabUserTokenEncryptionKey: "key" };
    for (const runnerBackend of ["docker", "ax"] as const) {
      for (const [settings, consoleSessions] of [[oauth, true], [{}, false], [{ ...oauth, gitlabOAuthClientSecret: undefined }, false]] as const) {
        expect(gitlabUserAuthConfigured(settings)).toBe(consoleSessions);
        // The production shape (index.ts): consoleSessions reads gitlabUserAuthConfigured(config).
        const refuse = createLaunchRunnerSupport({ store: new InMemoryStore(), handlers: () => registry,
          routeConfig: () => launchRouteConfig({ runnerBackend, axProjects: [String(project.id)].filter(() => runnerBackend === "docker") }),
          consoleSessions: () => gitlabUserAuthConfigured(settings) });
        for (const trigger of ["SESSION_OPEN", "SESSION_ASK"] as const) {
          const refused = await refuse({ trigger, project, mergeRequest });
          expect(refused.status, `${runnerBackend} ${trigger}`).toBe("rejected");
          const reason = refused.status === "rejected" ? refused.reason : "";
          if (consoleSessions) expect(reason, `${runnerBackend} ${trigger}`).toMatch(/控制台的任务详情|控制台打开/);
          else {
            expect(reason, `${runnerBackend} ${trigger}`).toMatch(/没有启用控制台的 GitLab 登录/);
            expect(reason, `${runnerBackend} ${trigger}`).not.toMatch(/任务详情/);
          }
        }
      }
    }
  });
});

describe("the launch gate with runner support (phase 2 2.0 E2a)", () => {
  const intent: LaunchIntent = { project, mergeRequest, agent: "codex", trigger: "CI_REBASE", explicit: {} };

  it("refuses before the credential check, creating no task, and says why", async () => {
    const store = new InMemoryStore();
    const gate = createTaskLaunchGate({
      config: {}, store, gitlab: enforceGitLabStub(), cache: createCredentialResolverCache(), memoTtlMs: 0,
      runnerSupport: async () => ({ status: "rejected", reason: "AX 运行环境暂不支持 `/ci-rebase`。" }),
    });
    const result = await gate.preflight(intent);
    expect(result).toEqual({ admit: false, noteText: "AX 运行环境暂不支持 `/ci-rebase`。", runnerUnsupported: true });
    expect(await store.listTasks()).toEqual([]);
    expect(result.admit === false && deniedLaunchBody(result)).toEqual({
      status: "blocked", reason: "runner_environment_unsupported", message: "AX 运行环境暂不支持 `/ci-rebase`。",
    });
  });
});
