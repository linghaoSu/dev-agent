/**
 * 画像任务在控制台的钩子（ports/task-handler.ts 的 TaskConsoleHooks；consolidation-plan-2026-11「P2 的 MR 拆分」P2-6）。
 * 每日依赖巡扫跨所有扫描的 group、只是挂在某个项目下：只有系统管理员能取消，且不要求是该项目成员（project-profile-design §2.5.2，
 * copilot !287）。原来由 app.ts 把 isDependencySweepTask 交给任务动作判断，现在由这个钩子声明。
 * 不给 rerunnable：两种画像任务都不能在控制台重跑（原来在内核的重跑排除表 isRerunnableTaskTrigger 里，P2-6 收到这里）：
 * - 依赖扫描（project-profile-design §2.5.2）：每日巡扫跨所有扫描的 group、只是挂在某个项目下，该项目的 Developer 不得重跑；
 *   单个项目经 Maintainer 才能用的「立即扫描」重扫。
 * - 变更须知（project-profile-design §2.5.8）：草稿经 Maintainer 才能用的须知页重新生成；Developer 重跑会覆盖 Maintainer
 *   未发布的修改（copilot !294）。
 */
import type { TaskConsoleHooks } from "../../ports/task-handler.ts";
import { isDependencySweepTask } from "./dependency-task.ts";

export function profileConsoleHooks(): TaskConsoleHooks {
  return {
    triggers: ["PROFILE_DEPENDENCY_SCAN", "PROFILE_CHANGE_NOTICE"],
    cancelRequiresSystemManager: (task) => isDependencySweepTask(task),
  };
}
