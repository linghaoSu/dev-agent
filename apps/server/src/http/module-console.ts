/**
 * 模块任务在控制台的展示与单独取消（ports/task-handler.ts 的 TaskConsoleHooks，consolidation-plan-2026-11「1.3 的 MR 拆分」H6 / H6b-2）的
 * 平台侧接线：按触发类型查控制台钩子，按操作员权限裁剪任务。原在 app.ts 的 createServerApp 里，逐字搬来（consolidation-plan-2026-11「阶段一零散退出项」S1）；
 * 带代理令牌吊销的取消（cancelTaskIfActive）仍由 app.ts 经 cancelTask 交进来，端口经 ports 取（app.ts 里端口构造在后）。
 */
import type { Task, TriggerType } from "@ci-agent/shared";

import type { ModulePorts } from "../ports/capability-module.ts";
import type { TaskConsoleRegistry } from "../task-handlers.ts";
import { taskForOperatorApi, type TaskApiOptions } from "./operator-api.ts";
import type { ModuleChildTask } from "./task-list.ts";

export interface ModuleConsoleDeps {
  taskConsole: TaskConsoleRegistry;
  /** 平台交给模块的端口；app.ts 里在路由注册之后才构造，所以按需取。 */
  ports: () => ModulePorts;
  /** 只取消这一个任务（带代理令牌吊销等内核参数），errorMessage 是写进任务的取消原因。 */
  cancelTask(task: Task, errorMessage: string): Promise<boolean>;
}

export function createModuleConsole({ taskConsole, ports, cancelTask }: ModuleConsoleDeps) {
  async function describeModuleChildTask(task: Task, apiOptions: TaskApiOptions): Promise<ModuleChildTask> {
    const apiTask = taskForOperatorApi(task, apiOptions);
    const summary = await taskConsole.forTrigger(task.trigger)?.describe?.(task, ports());
    return { task: apiTask, ...(summary ?? { kind: "task", status: task.status }) };
  }
  /** 任务列表：模块任务挂在哪个父任务下（H6b-2）。 */
  async function moduleParentTaskId(task: Task): Promise<string | undefined> {
    return taskConsole.forTrigger(task.trigger)?.parentTaskId?.(task, ports());
  }
  /** 任务列表：父行从它的模块子任务得到的字段，按子任务所属的控制台钩子各取一次后合并；都没有时为 undefined（H6b-2）。 */
  async function moduleParentRowFields(childTasks: readonly Task[]): Promise<Record<string, unknown> | undefined> {
    const hooks = [...new Set(childTasks.map((child) => taskConsole.forTrigger(child.trigger)).filter((entry) => entry !== undefined))];
    let fields: Record<string, unknown> | undefined;
    for (const entry of hooks) {
      const own = await entry.parentRowFields?.(childTasks, ports());
      if (own) fields = { ...fields, ...own };
    }
    return fields;
  }
  /** 重跑：有控制台钩子的触发类型按它的 rerunnable（不给即不能）；没有钩子的返回 undefined，由内核的排除表判断（H6b-2）。 */
  function moduleRerunnable(trigger: TriggerType): boolean | undefined {
    const entry = taskConsole.forTrigger(trigger);
    return entry ? entry.rerunnable === true : undefined;
  }
  /** 只有系统管理员能取消的模块任务（如画像每日依赖巡扫，控制台钩子的 cancelRequiresSystemManager，P2-6）。 */
  function moduleCancelRequiresSystemManager(task: Task): boolean {
    return taskConsole.forTrigger(task.trigger)?.cancelRequiresSystemManager?.(task) === true;
  }
  /** 有模块取消钩子的任务只取消它自己（返回结果）；没有则返回 undefined，由任务动作走内核的取消分支。 */
  function cancelModuleTaskOnly(task: Task): Promise<boolean> | undefined {
    const cancel = taskConsole.forTrigger(task.trigger)?.cancel;
    if (!cancel) return undefined;
    return cancel(
      task,
      (errorMessage) => cancelTask(task, errorMessage),
      ports(),
    );
  }

  return { describeModuleChildTask, moduleParentTaskId, moduleParentRowFields, moduleRerunnable, moduleCancelRequiresSystemManager, cancelModuleTaskOnly };
}
