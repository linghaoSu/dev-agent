/**
 * 按任务路由的决定函数（consolidation-plan-2026-11 阶段二 2.9 R2a）：一条任务走 Docker 还是 AX 运行环境，以及理由。
 * 纯函数，不读存储、不写日志。入队闸门（2.0 E2a）与领取时定路由（2.9 R2b）共用它；R2a 本身没有生产调用方，不改行为。
 *
 * 只回答「走哪个运行环境」。这种触发类型在该环境下支不支持，由调用方另调 trigger-backend-support.ts 的 backendSupport：
 * 名单内、但 AX 下被拒绝的类型仍路由到 AX，由调用方按表拒绝，不悄悄降到 Docker。
 *
 * 规则按顺序先命中先返回，理由与选项见共享笔记 phase2-2.9-routing-notes：
 * 1. 车道任务不参与路由（在 server 进程里执行，worker 在 AX 判断之前就分流）；
 * 2. 已有 AX 记录的（与 worker.ts admitTask 的 savedAxRoute 同一判断，另认 runnerControlledBackend）走 AX；
 * 3. 已记录路由（payload.runnerRoute，R2b 写入）的照记录走，重试与重新排队都不换环境；
 * 4. 已开始却没有任何记录的按 Docker（R2b 之前开始的任务都是 Docker）；
 * 5. 主运行环境是 AX 的全走 AX（名单不起作用）；
 * 6. 带着 Docker 保留容器（从 MR 生命周期复制来的 containerId）的留在 Docker：AX 准备遇到它会直接抛错；
 * 7. 继承上一次上下文的续接跟随上一个任务的运行环境；
 * 8. 其余按灰度名单。
 */
import type { Task, TriggerType } from "@ci-agent/shared";

import { AX_WORKSPACE_ROOT } from "./runtime/ax/workspace/ax-workspace.ts";
import { runnerContextReuseFromPayload } from "./context-reuse.ts";

export type RunnerRoute = "docker" | "ax";

/** payload 上记录路由的键（R2b 在领取时写入，之后不再改）。重跑的新任务不继承（provider-config.ts SOURCE_TASK_RUNTIME_FIELDS）。 */
export const RUNNER_ROUTE_PAYLOAD_KEY = "runnerRoute";

export interface RunnerRouteConfig {
  /** 进程的主运行环境（RUNNER_BACKEND）。 */
  primary: RunnerRoute;
  /** 灰度名单：项目 id 或 pathWithNamespace，匹配方式与 AUTO_ASSIGN_BOT_REVIEWER_PROJECTS 相同；空表示没有项目走 AX。 */
  axProjects: readonly string[];
}

/** 路由要读的任务字段。入队闸门时任务还没建，只给 trigger / project / payload。 */
export type RunnerRouteTask = Pick<Task, "trigger" | "project" | "payload">
  & Partial<Pick<Task, "status" | "runnerExecution" | "containerId" | "workspacePath">>;

/** 续接时上一个任务的记录，由调用方按 runnerContextReuse.previous.taskId 读出；读不到就不给。 */
export type RunnerRoutePrevious = Pick<Task, "payload"> & Partial<Pick<Task, "runnerExecution" | "containerId">>;

export type RunnerRouteReason =
  | "saved_ax"
  | "saved"
  | "started_without_route"
  | "primary_ax"
  | "docker_container"
  | "follows_previous"
  | "allowlisted"
  | "not_allowlisted";

export type RunnerRouteDecision =
  | { route: "server"; reason: "lane" }
  | {
    route: RunnerRoute;
    reason: RunnerRouteReason;
    /** 走 Docker，但任务的 workspacePath 是从生命周期复制来的 AX 沙箱路径：领取时应清掉（与 AX 一侧的 lifecycleWorkspace 对称）。 */
    staleAxWorkspace?: true;
  };

/** 按触发类型查处理器的种类（task-handlers.ts 的 TaskHandlerRegistry 满足它）。 */
export interface RunnerRouteHandlers {
  forTrigger(trigger: TriggerType): { kind: "agent" | "lane" } | undefined;
}

function payloadRecord(payload: unknown): Record<string, unknown> | undefined {
  return payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : undefined;
}

export function isPinnedSubstrateReview(task: Pick<Task, "payload">): boolean {
  return payloadRecord(task.payload)?.runnerSubstrateReview === true;
}

export function payloadWithSubstrateReview(payload: unknown): Record<string, unknown> {
  return { ...(payloadRecord(payload) ?? {}), runnerSubstrateReview: true };
}

/** 已有的 AX 记录：worker.ts admitTask 的 savedAxRoute，加上受控沙箱（worker.ts prepareAxTask 同样把 runnerControlledBackend 当作 AX 记录）。 */
export function hasAxRecord(task: Pick<Task, "payload"> & Partial<Pick<Task, "runnerExecution">>): boolean {
  const payload = payloadRecord(task.payload);
  const sandbox = payloadRecord(payload?.runnerSandbox);
  return task.runnerExecution?.backend === "ax" || sandbox?.backend === "ax" || payload?.runnerControlledBackend !== undefined;
}

/** R2b 记录的路由；没有记录或值不认识时返回 undefined。已有 AX 记录的任务视为 AX。 */
export function savedRunnerRoute(task: Pick<Task, "payload"> & Partial<Pick<Task, "runnerExecution">>): RunnerRoute | undefined {
  if (hasAxRecord(task)) return "ax";
  const value = payloadRecord(task.payload)?.[RUNNER_ROUTE_PAYLOAD_KEY];
  return value === "docker" || value === "ax" ? value : undefined;
}

/** A fresh controlled rollout launch and its public controls require the
 * explicitly frozen route. An existing AX record alone cannot grant control. */
export function hasControlledAxRolloutRoute(
  task: Pick<Task, "containerId" | "payload" | "project">,
  axProjects: readonly string[],
): boolean {
  return Number.isSafeInteger(task.project.id) && task.project.id > 0 && !task.containerId
    && payloadRecord(task.payload)?.[RUNNER_ROUTE_PAYLOAD_KEY] === "ax" &&
    matchesAxProject(task.project, axProjects);
}

export function matchesAxProject(project: Task["project"], axProjects: readonly string[]): boolean {
  return axProjects.includes(String(project.id)) || axProjects.includes(project.pathWithNamespace);
}

export function isPublicMergeRequestAsk(task: Pick<Task, "trigger" | "mergeRequest" | "payload" | "runnerExecution">): boolean {
  return task.trigger === "SESSION_ASK" && Boolean(task.mergeRequest) && (isPinnedSubstrateReview(task) || savedRunnerRoute(task) === "ax");
}

/** 写入路由后的新 payload（不碰存储）。 */
export function payloadWithRunnerRoute(payload: unknown, route: RunnerRoute): Record<string, unknown> {
  return { ...(payloadRecord(payload) ?? {}), [RUNNER_ROUTE_PAYLOAD_KEY]: route };
}

function previousRoute(previous: RunnerRoutePrevious): RunnerRoute | undefined {
  return savedRunnerRoute(previous) ?? (previous.containerId ? "docker" : undefined);
}

export function decideRunnerRoute(
  task: RunnerRouteTask,
  config: RunnerRouteConfig,
  handlers: RunnerRouteHandlers,
  previous?: RunnerRoutePrevious,
): RunnerRouteDecision {
  if (handlers.forTrigger(task.trigger)?.kind === "lane") return { route: "server", reason: "lane" };
  if (hasAxRecord(task)) return { route: "ax", reason: "saved_ax" };
  const decide = (route: RunnerRoute, reason: RunnerRouteReason): RunnerRouteDecision =>
    route === "docker" && task.workspacePath?.startsWith(`${AX_WORKSPACE_ROOT}/repositories/`)
      ? { route, reason, staleAxWorkspace: true }
      : { route, reason };
  const saved = savedRunnerRoute(task);
  if (saved) return decide(saved, "saved");
  if (task.status !== undefined && task.status !== "PENDING") return decide("docker", "started_without_route");
  if (config.primary === "ax") return { route: "ax", reason: "primary_ax" };
  if (task.containerId) return decide("docker", "docker_container");
  const reuse = runnerContextReuseFromPayload(task.payload);
  const followed = reuse?.inheritContext && reuse.previous && previous ? previousRoute(previous) : undefined;
  if (followed) return decide(followed, "follows_previous");
  const listed = matchesAxProject(task.project, config.axProjects);
  return listed ? { route: "ax", reason: "allowlisted" } : decide("docker", "not_allowlisted");
}
