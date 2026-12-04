/**
 * 任务处理器注册表（consolidation-plan-2026-11「1.3 的 MR 拆分」H1）。
 * 内核按触发类型分派：能力模块经组合根（modules/index.ts 的 moduleTaskHandlers）交来的处理器认领各自的触发类型，
 * 其余全部由内核处理器覆盖，也就是 worker.ts 现有的主流程。启动时检查每种触发类型恰好一个处理器，冲突或缺失即抛错。
 */
import type { TaskConsoleHooks, TaskHandler } from "./ports/task-handler.ts";
import type { TriggerType } from "@ci-agent/shared";

import { TRIGGER_TRAITS, triggerTraits } from "./trigger-traits.ts";

/**
 * 属于能力模块的触发类型：每一种必须由模块处理器认领；内核处理器只覆盖其余的触发类型。
 * 由 trigger-traits.ts 每种触发类型那一行上的 `module: true` 推导（阶段一退出补做 X1），新增模块任务类型不再改这里。
 */
export const MODULE_TRIGGERS: readonly TriggerType[] = (Object.keys(TRIGGER_TRAITS) as TriggerType[])
  .filter((trigger) => triggerTraits(trigger).module === true);

export interface TaskHandlerRegistry {
  /** 认领该触发类型的模块处理器；内核处理器覆盖的触发类型返回 undefined（走 worker 的主流程）。 */
  forTrigger(trigger: TriggerType): TaskHandler | undefined;
  /** 该触发类型的任务进哪条队列通道；background 即悬停通道（ci-agent-hover-tasks）。 */
  laneOf(trigger: TriggerType): "foreground" | "background";
}

/**
 * moduleHandlers 只经组合根 modules/index.ts 的 moduleTaskHandlers() 交来（唯一的注册入口）。
 * 1.2 M8d-3 起全部模块触发类型都由处理器认领，过渡表（LEGACY_MODULE_TRIGGERS）随之删除。
 */
export function createTaskHandlerRegistry(moduleHandlers: readonly TaskHandler[]): TaskHandlerRegistry {
  const byTrigger = new Map<TriggerType, TaskHandler>();
  for (const handler of moduleHandlers) {
    for (const trigger of handler.triggers) {
      if (byTrigger.has(trigger)) throw new Error(`Two task handlers claim trigger ${trigger}`);
      if (!MODULE_TRIGGERS.includes(trigger)) throw new Error(`Trigger ${trigger} is not a module trigger; the core handler covers it`);
      byTrigger.set(trigger, handler);
    }
  }
  // 缺失检查：每种模块触发类型都要被认领，否则它会静默落到内核的 agent 主流程。
  for (const trigger of MODULE_TRIGGERS) {
    if (!byTrigger.has(trigger)) throw new Error(`No task handler for module trigger ${trigger}`);
  }
  return {
    forTrigger: (trigger) => byTrigger.get(trigger),
    laneOf: (trigger) => {
      const handler = byTrigger.get(trigger);
      if (handler?.kind === "lane") return handler.lane;
      return "foreground";
    },
  };
}

/** 控制台钩子按触发类型查（H6）：经组合根 moduleTaskConsoleHooks() 交来，一种触发类型至多一组，冲突启动即抛错。 */
export interface TaskConsoleRegistry {
  forTrigger(trigger: TriggerType): TaskConsoleHooks | undefined;
}

export function createTaskConsoleRegistry(hooks: readonly TaskConsoleHooks[]): TaskConsoleRegistry {
  const byTrigger = new Map<TriggerType, TaskConsoleHooks>();
  for (const entry of hooks) {
    for (const trigger of entry.triggers) {
      if (byTrigger.has(trigger)) throw new Error(`Two console hooks claim trigger ${trigger}`);
      byTrigger.set(trigger, entry);
    }
  }
  return { forTrigger: (trigger) => byTrigger.get(trigger) };
}
