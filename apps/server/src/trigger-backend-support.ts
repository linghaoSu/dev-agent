import type { TriggerType } from "@ci-agent/shared";

import { runnerContextReuseFromPayload } from "./context-reuse.ts";
import type { BackendSupport, SupportedRunnerBackend, TaskHandler } from "./ports/task-handler.ts";
import { frozenRebaseTarget } from "./runtime/ax/workspace/ax-rebase-publication.ts";
import { TRIGGER_TRAITS } from "./trigger-traits.ts";

/**
 * 「触发类型 × 运行环境」支持情况（consolidation-plan-2026-11 阶段二 2.0 E1）：每种触发类型在 Docker 与 AX 运行环境下是
 * 支持、降级还是拒绝，降级与拒绝带一句给用户看的中文说明。入队拒绝（E2）、调度器跳过（E3）、worker 兜底（E4）
 * 与按任务路由（2.9）都读 backendSupport()，不再各自判断。目前的调用方是 worker 认领时的兜底（Worker.admitTask，2.9 R2b 起）。
 *
 * 内核触发类型列在本文件的表里；能力模块的触发类型由各自的任务处理器声明（ports/task-handler.ts 的 backendSupport，必填），
 * 内核不认识模块的触发类型字面量与 payload，新增模块任务类型也不用改本文件。`backend` 对 agent 任务是这条任务路由到的运行环境；
 * 车道任务在 server 进程里跑、不进沙箱，与路由无关（见端口注释）。
 *
 * 矩阵里尚未在实际运行环境验证的
 * 类型按保守值填，并在条目旁注明「待集群第一轮验证确认」。阶段二每让一种类型在 AX 下可用，就改对应的一行。
 */

export type { BackendSupport, SupportedRunnerBackend } from "./ports/task-handler.ts";

/** 能力模块的触发类型（trigger-traits.ts 里标 `module: true` 的行）：它们的支持情况由模块处理器声明，不在本表。 */
type ModuleTrigger = { [K in keyof typeof TRIGGER_TRAITS]: (typeof TRIGGER_TRAITS)[K] extends { module: true } ? K : never }[keyof typeof TRIGGER_TRAITS];
/** 内核触发类型：本表逐个列出。 */
type KernelTrigger = Exclude<TriggerType, ModuleTrigger>;

const SUPPORTED: BackendSupport = { status: "supported" };
const rejected = (reason: string): BackendSupport => ({ status: "rejected", reason });

const ISSUE_REVISION_INVALID_TEXT = rejected(
  "AX 运行环境只接受同一 Issue 已保存的计划或运行文本。请检查上一次任务，或使用 `/plan revise --no-inherit-context <反馈>` 重新出计划。",
);
const ISSUE_IMPLEMENTATION_RETRY = rejected(
  "AX 实施重试需要同一批准计划的已结束实施任务作为文本来源。请检查当前计划，或使用 `/plan approve --no-inherit-context` 重试。",
);
const MR_PLAN_REVISION_WITHOUT_ARTIFACT = rejected(
  "AX 运行环境下修订 MR 计划只能基于已保存的计划内容，这次的上一次计划没有保存下来。请改用 `/plan revise --no-inherit-context <反馈>` 重新出计划。",
);

/** 判定时的部署情形。 */
export interface BackendSupportContext {
  /**
   * 主环境是 Docker，任务因灰度名单（RUNNER_AX_PROJECTS）走 AX（2.9 R4b）。2.9 R5 起没有条目再按它区分：灰度下 AX 任务的
   * 会话与主环境 AX 一样在控制台开（http/task-session.ts 按任务路由），说明相同。调用方照旧传，留给以后按部署情形细分。
   */
  rollout?: boolean;
  /**
   * 控制台能开会话：部署配了控制台的 GitLab 登录（config.ts gitlabUserAuthConfigured）。路由到 AX 的任务所在的进程一定加载了
   * AX 会话适配器，所以这就是控制台会话可用的全部条件。`false` 时会话类说明不指向控制台；不知道（不传）时按可用说明。
   */
  consoleSessions?: boolean;
}

/** 控制台不能开会话的部署：说明不能指向控制台（说明里指的路径必须在当前配置下确实可用）。 */
const NO_CONSOLE_SESSION_OPEN = rejected(
  "AX 运行环境下不能用 `/session open` 打开会话；这个部署没有启用控制台的 GitLab 登录，控制台也打不开会话。需要会话请联系部署方。",
);
const NO_CONSOLE_SESSION_ASK = rejected(
  "AX 运行环境暂不支持 `/ask`；这个部署没有启用控制台的 GitLab 登录，也不能在控制台打开会话提问。可以改用 `/review` 让 agent 评审这条 MR。",
);

type AxEntry = BackendSupport | ((payload: unknown, context: BackendSupportContext) => BackendSupport);

/** AX 一列，只列内核触发类型。`satisfies` 让表覆盖全部内核触发类型：新增内核触发类型不填这里就编译不过。 */
const AX_SUPPORT = {
  MR_ASSIGNED_REVIEW: SUPPORTED,
  // 增量重审默认关闭（REVIEW_INCREMENTAL_ENABLED）。开启后，AX 仅使用已准备 Actor 的固定 Git 范围；
  // 缺代码索引或无法确认范围时仍全量审查（worker.ts incrementalReviewFor，阶段二 2.10-2）。
  MR_UPDATED_REVIEW: SUPPORTED,
  SLASH_REVIEW: SUPPORTED,

  ISSUE_ASSIGNED_PLAN: SUPPORTED,
  ISSUE_PLAN_REVISED: (payload) => {
    const reuse = runnerContextReuseFromPayload(payload);
    if (!reuse) return SUPPORTED;
    if (reuse.target !== "issue_plan" || reuse.nativeResume) return ISSUE_REVISION_INVALID_TEXT;
    const previous = reuse.previous;
    if (!reuse.inheritContext || !previous) return SUPPORTED;
    return previous.taskId && previous.projectId !== undefined && previous.issueIid !== undefined &&
      previous.mergeRequestIid === undefined && !previous.staleLifecycleReference &&
      (previous.source === "task" || (previous.artifactId && previous.planHash))
      ? SUPPORTED : ISSUE_REVISION_INVALID_TEXT;
  },

  MR_FIX_PLAN: SUPPORTED,
  // 续接只接受已保存的计划制品（worker.ts resolvePlanRevisionContext）。多副本下制品能否读到待集群第一轮验证确认。
  MR_FIX_PLAN_REVISED: (payload) => {
    const reuse = runnerContextReuseFromPayload(payload);
    return reuse?.inheritContext && reuse.previous && reuse.previous.source !== "plan_artifact" ? MR_PLAN_REVISION_WITHOUT_ARTIFACT : SUPPORTED;
  },
  // 写仓库的任务：沙箱里的推送（凭证可达性）待集群第一轮验证确认（2.6）。
  MR_FIX_PLAN_APPROVED_IMPLEMENTATION: SUPPORTED,
  MR_REVIEW_FOLLOWUP: SUPPORTED,
  MR_AUTO_FIX: SUPPORTED,

  // 需要发起人的 GitLab 写权限，没有时 worker 已按 IssuePolicyError 说明；沙箱推送待集群第一轮验证确认（2.6）。
  ISSUE_PLAN_APPROVED_IMPLEMENTATION: (payload) => {
    const reuse = runnerContextReuseFromPayload(payload);
    const approved = (payload as { approvedPlan?: { artifactId?: unknown; planHash?: unknown; previousTaskId?: unknown; previousContextSource?: unknown } } | undefined)?.approvedPlan;
    if (reuse && (reuse.target !== "issue_plan" || reuse.nativeResume)) return ISSUE_IMPLEMENTATION_RETRY;
    const previous = reuse?.inheritContext ? reuse.previous : undefined;
    if (!previous) return approved?.previousTaskId === undefined ? SUPPORTED : ISSUE_IMPLEMENTATION_RETRY;
    return previous.source === "task" && previous.taskTrigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION" &&
      previous.taskId && previous.projectId !== undefined && previous.issueIid !== undefined &&
      previous.mergeRequestIid === undefined && !previous.staleLifecycleReference && approved?.previousContextSource === "task" &&
      approved.previousTaskId === previous.taskId && typeof approved.artifactId === "string" && approved.artifactId &&
      typeof approved.planHash === "string" && approved.planHash
      ? SUPPORTED : ISSUE_IMPLEMENTATION_RETRY;
  },
  ISSUE_PLANNED_IMPLEMENTATION: SUPPORTED,

  // 静态推断：变基后提交归属校验与受控 postflight 不成立，推送成功但任务失败。保守按拒绝，待集群第一轮验证确认（2.10-1）。
  CI_REBASE: (payload) => frozenRebaseTarget(payload) ? SUPPORTED : rejected(
    "AX 执行 /ci-rebase 需要先从 GitLab 读取目标分支提交。请确认目标分支可访问后重新触发。",
  ),

  SLASH_FIX: SUPPORTED,
  SLASH_BATCH: SUPPORTED,

  // 会话的 OAuth 入口单独处理。问答只接受入队时固定的公开评审来源。
  SESSION_OPEN: (_payload, context) => context.consoleSessions === false ? NO_CONSOLE_SESSION_OPEN : rejected(
    "AX 运行环境下不能用 `/session open` 打开会话。请在控制台打开这条 MR 的评审或修复任务，在任务详情里打开会话（需要先用 GitLab 登录控制台）。",
  ),
  // 不建任务，直接关闭当前会话；拒绝会让远端会话关不掉，所以按支持填。远端拆除待集群第一轮验证确认。
  SESSION_CLOSE: SUPPORTED,
  SESSION_ASK: (payload, context) => (payload as { axPublicMrQuestion?: unknown } | undefined)?.axPublicMrQuestion
    ? SUPPORTED : context.consoleSessions === false ? NO_CONSOLE_SESSION_ASK : rejected(
    "AX 运行环境暂不支持 `/ask`。请在控制台的任务详情里打开会话后直接提问，或改用 `/review` 让 agent 评审这条 MR。",
  ),
  // 已停用的类型，只为解析旧任务行保留（ports/task-handler.ts）。
  SKILL_COMMAND: rejected("这是已停用的任务类型，不再运行。"),
} satisfies Record<KernelTrigger, AxEntry>;

/** 按触发类型查模块处理器（task-handlers.ts 的 TaskHandlerRegistry 满足它）。 */
export interface ModuleBackendSupportLookup {
  forTrigger(trigger: TriggerType): Pick<TaskHandler, "backendSupport"> | undefined;
}

/**
 * 某触发类型的任务在某运行环境下的支持情况。Docker 一律支持。AX 下：内核触发类型查本表，模块触发类型问认领它的处理器
 * （`modules` 即处理器注册表）。`payload` 用来细分同一触发类型的不同情形（带上一次上下文的修订与重试；模块自己的细分由模块判断），
 * 读取一律经已有的取值函数。模块触发类型查不到处理器是装配错误，抛错，不当作支持。
 */
export function backendSupport(
  trigger: TriggerType, backend: SupportedRunnerBackend, payload: unknown, modules: ModuleBackendSupportLookup, context: BackendSupportContext = {},
): BackendSupport {
  if (backend !== "ax") return SUPPORTED;
  if (trigger in AX_SUPPORT) {
    const entry: AxEntry = AX_SUPPORT[trigger as KernelTrigger];
    return typeof entry === "function" ? entry(payload, context) : entry;
  }
  const handler = modules.forTrigger(trigger);
  if (!handler) throw new Error(`No task handler declares runner backend support for module trigger ${trigger}`);
  return handler.backendSupport(backend, payload);
}
