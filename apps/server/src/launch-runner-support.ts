/**
 * 入队闸门的运行环境判定（consolidation-plan-2026-11 阶段二 2.0 E2a）：任务建出来之前，先按 2.9 的路由决定函数
 * （runner-route.ts decideRunnerRoute）算出它会走哪个运行环境，路由到 AX 的再按 trigger-backend-support.ts 判定支持情况。
 * 车道任务（route = server）不经路由，一律放行。由 task-launch-request.ts 的闸门在凭证判定之前调用，拒绝时不建任务。
 */
import type { MergeRequestRef, ProjectRef, TriggerType } from "@ci-agent/shared";

import type { AppConfig } from "./config.ts";
import { runnerContextReuseFromPayload } from "./context-reuse.ts";
import { decideRunnerRoute, type RunnerRouteConfig, type RunnerRouteHandlers } from "./runner-route.ts";
import type { TaskStore } from "./store.ts";
import { backendSupport, type BackendSupport, type ModuleBackendSupportLookup } from "./trigger-backend-support.ts";

export interface LaunchRunnerSupportInput {
  trigger: TriggerType;
  project: ProjectRef;
  mergeRequest?: MergeRequestRef;
  /** 任务将带的 payload 里入队前已知的部分（上下文续接等）；用来细分支持情况、判断是否跟随上一个任务。 */
  payload?: unknown;
}

export type LaunchRunnerSupport = (input: LaunchRunnerSupportInput) => Promise<BackendSupport>;

export interface LaunchRunnerSupportDeps {
  store: Pick<TaskStore, "getTask" | "getMergeRequestLifecycle">;
  /** 路由配置（主运行环境与灰度名单），每次判定时读。 */
  routeConfig: () => RunnerRouteConfig;
  /** 模块处理器注册表；index.ts 里注册表在闸门之后才建，所以取函数。 */
  handlers: () => RunnerRouteHandlers & ModuleBackendSupportLookup;
  /** 拒绝时写一行服务端日志（事件自动触发的拒绝只有这一处记录）。 */
  log?: (message: string) => void;
  /**
   * 控制台能开会话（2.9 R5）：生产装配读 config.ts 的 gitlabUserAuthConfigured。会话类拒绝说明按它决定是否指向控制台；
   * 不给时按可用说明（与 R5 之前主环境 AX 的说明相同）。
   */
  consoleSessions?: () => boolean;
}

const SUPPORTED: BackendSupport = { status: "supported" };

/**
 * 生产装配的路由配置（index.ts）：主运行环境与灰度名单（`RUNNER_AX_PROJECTS`）。名单分支随 2.9 R4b 打开：worker 自 R4a 起
 * 按任务取 AX 运行时，名单内项目的任务真的在 AX 上跑，入队时就按支持表拒绝 AX 不支持的类型。
 */
export function launchRouteConfig(config: Pick<AppConfig, "runnerBackend" | "axProjects">): RunnerRouteConfig {
  return { primary: config.runnerBackend === "ax" ? "ax" : "docker", axProjects: config.axProjects ?? [] };
}

export function scopedAxProjectAllowed(config: Pick<AppConfig, "runnerBackend" | "axProjects">, project: Pick<ProjectRef, "id" | "pathWithNamespace">): boolean {
  const route = launchRouteConfig(config);
  return route.primary === "ax" || route.axProjects.includes(String(project.id)) || route.axProjects.includes(project.pathWithNamespace);
}

export function createLaunchRunnerSupport(deps: LaunchRunnerSupportDeps): LaunchRunnerSupport {
  return async ({ trigger, project, mergeRequest, payload }) => {
    const config = deps.routeConfig();
    // 主运行环境是 Docker、名单为空：没有任务会路由到 AX，不读存储，现有部署零行为变化。
    if (config.primary === "docker" && config.axProjects.length === 0) return SUPPORTED;
    const handlers = deps.handlers();
    // 入队时任务还没建：把会复制进任务的 MR 生命周期 Docker 保留容器交给路由（规则 6），否则名单内项目已开着的 Docker MR 会被多拒。
    const lifecycle = mergeRequest ? await deps.store.getMergeRequestLifecycle(project.id, mergeRequest.iid) : undefined;
    // 续接跟随上一个任务的运行环境（规则 7）：读上一个任务的记录。
    const previousTaskId = runnerContextReuseFromPayload(payload)?.previous?.taskId;
    const previous = previousTaskId ? await deps.store.getTask(previousTaskId) : undefined;
    const decision = decideRunnerRoute(
      { trigger, project, payload: payload ?? {}, ...(lifecycle?.containerId ? { containerId: lifecycle.containerId } : {}) },
      config,
      handlers,
      previous,
    );
    if (decision.route !== "ax") return SUPPORTED;
    // 主环境是 Docker 而路由到 AX：灰度名单（或跟随灰度下的上一个任务）。会话类说明只按控制台能不能开会话区分（2.9 R5）。
    const support = backendSupport(trigger, "ax", payload, handlers, {
      rollout: config.primary === "docker",
      ...(deps.consoleSessions ? { consoleSessions: deps.consoleSessions() } : {}),
    });
    if (support.status === "rejected") {
      deps.log?.(`Launch refused before task creation: ${trigger} on project ${project.id} routes to AX (${decision.reason}), which does not support it`);
    }
    return support;
  };
}
