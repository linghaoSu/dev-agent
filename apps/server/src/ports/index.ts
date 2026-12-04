/**
 * 能力模块与平台之间的 6 个端口（consolidation-plan-2026-11 §2.3）、任务处理器（阶段一 1.3）及模块注册形态。
 * 只有类型；模块只依赖这里，不依赖内核的实现文件。
 */
export type * from "./capability-module.ts";
export type * from "./container-exec.ts";
export type * from "./gitlab-access.ts";
export type * from "./review-context.ts";
export type * from "./review-lifecycle.ts";
export type * from "./settings-retention.ts";
export type * from "./task-enqueue.ts";
export type * from "./task-handler.ts";
export type * from "./module-hooks.ts";
