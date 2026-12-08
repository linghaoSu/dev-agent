/**
 * 端口：任务入队（consolidation-plan-2026-11 §2.3）。
 * 方向：能力模块 → 平台。内核实现（包 store.tryCreateTask、TaskQueue.enqueue、store.updateTaskIfStatus），能力模块调用。
 * 与 http/task-enqueue.ts（slash 命令入口）无关。
 * 阶段一 1.2 M1 定义类型。M7b 起已接线：内核实现是 module-ports.ts 的 taskEnqueuePort；审查视图建任务（视图、类型信息、
 * 依赖预热、按需 diff、对比说明、打开时启动）与建任务日志经它（modules/review-view/task-port.ts）。入队 M7c 起走本端口的 enqueue。
 * 阶段二 2.0 E2b-1 起画像的依赖扫描、变更须知、画像收集与回填接力也经它建任务；E2b-2 起 create 先按任务会路由到的运行环境判定，
 * AX 不支持的不建任务、返回 refused（与入队闸门共用同一个判定，launch-runner-support.ts）。
 * 不给 agent 时的平台解析尚未实现，缺了直接报错；P2 的画像任务都自己带 agent，等第一个不带 agent 的使用方再实现（consolidation-plan-2026-11「P2 的 MR 拆分」一节「不做的」）。
 */
import type { ActorIdentity, AgentName, MergeRequestRef, ProjectRef, Task, TriggerType } from "@ci-agent/shared";

export interface ModuleTaskRequest {
  /** 由模块注册的任务处理器认领（ports/task-handler.ts，1.3）；触发类型仍留在 shared 的 TriggerType（协调会话 2026-11-25 定）。 */
  trigger: TriggerType;
  project: ProjectRef;
  mergeRequest?: MergeRequestRef;
  headSha?: string;
  /**
   * 跑任务的 agent。审查视图任务沿用来源评审任务的 agent（reviewViewTaskInput）；
   * 不给时由平台按 项目 → group → 系统 解析（与 modules/project-profile/harvest-scheduler.ts 用的 resolveProjectTaskAgent 相同）。
   */
  agent?: AgentName;
  /** 触发人；用量归属与按人解析凭证都看它。审查视图任务沿用来源评审任务的触发人。 */
  triggerActor?: ActorIdentity;
  /** 与 CreateTaskInput 同名字段同义，审查视图任务用来对齐视图的 head 与 generation。 */
  lastReviewedSha?: string;
  generation?: number;
  payload: unknown;
  /** 去重后缀，与 CreateTaskInput.dedupeSuffix 同义。 */
  dedupeKey: string;
  /** 有记录保留时复用同一键的任务，包含终态。默认只复用活跃任务。 */
  dedupeAcrossStatuses?: boolean;
  /** 不早于此时刻处理（ISO 时间）。 */
  processAfter?: string;
}

export type ModuleTaskCreateResult =
  | { created: true; task: Task }
  | { created: false; existing: Task }
  /** 阶段二 2.0 E2b-2：任务会路由到的运行环境不支持这种任务，没有建；refused 是给用户的中文说明。 */
  | { created: false; refused: string };

export interface TaskEnqueuePort {
  /** 建任务；同一去重键已有任务时返回已有的，不再新建；运行环境不支持时不建、返回 refused。 */
  create(request: ModuleTaskRequest): Promise<ModuleTaskCreateResult>;
  /**
   * 只判定、不建任务：与 create 同一个判定，运行环境不支持时返回给用户的中文说明，支持时返回 undefined。
   * 给建任务之前要先改动现有数据的调用方用（审查视图的重新生成先判定、再清空视图内容）。
   */
  runnerRefusal(request: ModuleTaskRequest): Promise<string | undefined>;
  /** 放进队列，由平台调度与计费。 */
  enqueue(taskId: string, options?: { delayMs?: number }): Promise<void>;
  /** 仍是 PENDING 才取消；返回是否取消成功。 */
  cancelIfPending(taskId: string, reason: string): Promise<boolean>;
  /** 写一条 system 任务日志。 */
  addLog(taskId: string, message: string): Promise<void>;
}
