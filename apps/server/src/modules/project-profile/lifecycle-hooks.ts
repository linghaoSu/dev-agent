/**
 * 画像在 MR 生命周期上的钩子（ports/module-hooks.ts 的 ModuleLifecycleHooks；consolidation-plan-2026-11「P2 的 MR 拆分」P2-6）。
 * MR 合并时为下游有引用的接口变化起草变更须知（project-profile-design §2.5.8）：从 http/gitlab-webhook.ts 原样搬来，
 * 参数、限额与「失败只写一条 warn、不影响 webhook」都与原来相同。
 */
import type { AppConfig } from "../../config.ts";
import type { TaskEnqueuePort } from "../../ports/task-enqueue.ts";
import type { ModuleLifecycleHooks } from "../../ports/module-hooks.ts";
import { DEFAULT_NOTICE_MONTHLY_LIMIT, enqueueChangeNotice } from "./change-notice.ts";

export interface ProfileLifecycleDeps {
  store: Parameters<typeof enqueueChangeNotice>[0]["store"];
  config: Pick<AppConfig, "defaultAgent" | "profileNoticeMonthlyLimit">;
  /** The module task port; a getter because app.ts builds the hooks before its module ports (consolidation-plan-2026-11 phase 2 2.0 E2b-1). */
  tasks: () => Pick<TaskEnqueuePort, "create" | "enqueue">;
}

export function profileLifecycleHooks(deps: ProfileLifecycleDeps): ModuleLifecycleHooks {
  return {
    async onMerged(merge, log) {
      await enqueueChangeNotice(
        {
          store: deps.store,
          tasks: deps.tasks(),
          defaultAgent: deps.config.defaultAgent,
          monthlyLimit: deps.config.profileNoticeMonthlyLimit ?? DEFAULT_NOTICE_MONTHLY_LIMIT,
        },
        merge,
      ).then(
        // Phase 2 2.0 E3: a draft the routed runner environment does not support is skipped by the table, like a
        // monthly-limit skip: no warning (the gate's own server log line records the refusal, launch-runner-support.ts).
        () => undefined,
        (error: unknown) => log.warn({ err: error }, "Change notice draft could not be queued"),
      );
    },
  };
}
