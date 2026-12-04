/**
 * 端口：平台在请求守卫与 MR 生命周期关闭处调用的模块钩子（consolidation-plan-2026-11「1.3 的 MR 拆分」H6b-1）。
 * 方向：平台 → 能力模块。经组合根 modules/index.ts 的 moduleRequestHooks() / moduleLifecycleHooks() 交给 app.ts，
 * 由 module-request-hooks.ts 合成后注入请求守卫（http/request-guards.ts）与 webhook 路由（http/gitlab-webhook.ts）。
 * 取代组合根对审查视图 isReviewViewReaderPost / closeReviewViewsOfLifecycle 的再导出（debt-list D-16）。
 */

/** 请求分类。 */
export interface ModuleRequestHooks {
  /**
   * 只读身份（read_api）也可以发的 POST：读者「读」时产生、不写 GitLab 的请求（如审查视图记录首次打开）。
   * 属于权限边界：任一模块返回 true 即放行；抛错按 false（更严的一侧）处理，平台写一条 warn。
   */
  isReaderPost?(method: string, path: string): boolean;
}

/** MR 生命周期事件：关闭（webhook 关闭 / 合并、`/cancel`）、合并与 head 前移时模块要做的收尾。 */
export interface ModuleLifecycleHooks {
  /**
   * MR 的 head 前移时：模块停掉自己仍在旧 head 上的工作（如审查视图正在生成的旧视图，review-view-design §16.7）。
   * stopRunner 停掉本进程里该任务的 runner。三个调用点：
   * - webhook 把 head 推到新提交（head-change.ts，1.3 H8）：平台逐个调用，抛错忽略，不影响 webhook；
   * - worker 认领评审 / 修复类任务时的兜底（1.2 M8c-1）：同上，逐个调用、抛错忽略；
   * - worker 在机器人推送推进 head 之后（1.2 M8c-1）：逐个直接调用，一个钩子抛错会中止其后的钩子，
   *   并由推送路径记一条「Advancing the merge request head after push failed: …」任务日志（保留原来直调时的行为）。
   */
  onHeadMoved?(
    mergeRequest: { projectId: number; mergeRequestIid: number },
    stopRunner: (taskId: string, reason: string) => Promise<void>,
  ): Promise<void>;
  /**
   * MR 合并（webhook 的合并事件，在关闭收尾与 onLifecycleClosed 之后调用；P2-6）：如画像为下游有引用的接口变化
   * 起草变更须知（project-profile-design §2.5.8）。尽力而为：平台逐个调用，抛错只写 warn 日志，不影响 webhook。
   */
  onMerged?(
    merge: { project: { id: number; pathWithNamespace: string; webUrl?: string }; mergeRequestIid: number; now: Date },
    log: { warn: (object: unknown, message: string) => void },
  ): Promise<void>;
  /** 失败不得撤销已经发生的关闭：平台逐个调用，抛错只写 warn 日志。 */
  onLifecycleClosed?(
    lifecycle: { projectId: number; mergeRequestIid: number; generation: number; closedAt?: string },
    log: { warn: (object: unknown, message: string) => void },
  ): Promise<void>;
}
