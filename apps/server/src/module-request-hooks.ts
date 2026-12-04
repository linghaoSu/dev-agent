/**
 * 把各模块的请求分类与生命周期关闭钩子（ports/module-hooks.ts）合成内核路由要的单个函数（1.3 H6b-1）。
 */
import type { ModuleLifecycleHooks, ModuleRequestHooks } from "./ports/module-hooks.ts";

/**
 * 任一模块认定为 reader POST 即是；某个钩子抛错时按「不是」处理（权限边界取更严的一侧），并写一条 warn，
 * 否则只读用户被拒时服务端没有线索。
 */
export function readerPostClassifier(
  hooks: readonly ModuleRequestHooks[],
  log?: { warn: (object: unknown, message: string) => void },
): (method: string, path: string) => boolean {
  return (method, path) => hooks.some((hook) => {
    try {
      return hook.isReaderPost?.(method, path) === true;
    } catch (error) {
      log?.warn({ err: error, method, path }, "module reader-POST hook failed; treated as not a reader POST");
      return false;
    }
  });
}

type MovedMergeRequest = Parameters<NonNullable<ModuleLifecycleHooks["onHeadMoved"]>>[0];
type StopRunner = Parameters<NonNullable<ModuleLifecycleHooks["onHeadMoved"]>>[1];

/** head 前移时按注册顺序逐个调用；某个钩子抛错忽略（与原来 `.catch(() => undefined)` 相同），不影响其余钩子与 webhook（1.3 H8）。 */
export function headMovedDispatcher(hooks: readonly ModuleLifecycleHooks[]): (mergeRequest: MovedMergeRequest, stopRunner: StopRunner) => Promise<void> {
  return async (mergeRequest, stopRunner) => {
    for (const hook of hooks) {
      await Promise.resolve().then(() => hook.onHeadMoved?.(mergeRequest, stopRunner)).catch(() => undefined);
    }
  };
}

type ClosedLifecycle = Parameters<NonNullable<ModuleLifecycleHooks["onLifecycleClosed"]>>[0];
type WarnLog = Parameters<NonNullable<ModuleLifecycleHooks["onLifecycleClosed"]>>[1];

/** 按注册顺序逐个调用；某个钩子抛错只写 warn 日志，不影响其余钩子，也不让调用方失败。 */
export function lifecycleClosedDispatcher(hooks: readonly ModuleLifecycleHooks[]): (lifecycle: ClosedLifecycle, log: WarnLog) => Promise<void> {
  return async (lifecycle, log) => {
    for (const hook of hooks) {
      try {
        await hook.onLifecycleClosed?.(lifecycle, log);
      } catch (error) {
        log.warn({ err: error, projectId: lifecycle.projectId, mergeRequestIid: lifecycle.mergeRequestIid }, "module lifecycle close hook failed");
      }
    }
  };
}

type Merge = Parameters<NonNullable<ModuleLifecycleHooks["onMerged"]>>[0];

/** MR 合并时按注册顺序逐个调用；某个钩子抛错只写 warn 日志，不影响其余钩子，也不让 webhook 失败（P2-6）。 */
export function mergedDispatcher(hooks: readonly ModuleLifecycleHooks[]): (merge: Merge, log: WarnLog) => Promise<void> {
  return async (merge, log) => {
    for (const hook of hooks) {
      try {
        await hook.onMerged?.(merge, log);
      } catch (error) {
        log.warn({ err: error, projectId: merge.project.id, mergeRequestIid: merge.mergeRequestIid }, "module merge hook failed");
      }
    }
  };
}
