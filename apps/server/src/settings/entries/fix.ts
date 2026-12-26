import { deploymentSetting, UNSET } from "../deployment.ts";
import type { SettingDefinition } from "../types.ts";

/** Fix flow settings (owner: fix). */
export const fixSettings: SettingDefinition[] = [
  deploymentSetting({ key: "fix.previewChecks", owner: "fix", env: "MR_FIX_PREVIEW_CHECKS", default: UNSET, effect: "按项目指定批准修复后的部署与 Playwright 作业或独立预览复验进程（JSON）。" }),
  deploymentSetting({
    key: "fix.autoFixEnabled",
    owner: "fix",
    env: "MR_AUTO_FIX_ENABLED",
    default: { value: false },
    effect: "根据 MR 评论与失败的流水线自动发起修复。",
    cleanup: "migrateToScoped",
    productBehavior: true,
  }),
  deploymentSetting({ key: "fix.autoFixDebounceMs", owner: "fix", env: "MR_AUTO_FIX_DEBOUNCE_MS", default: { value: 10_000 }, effect: "自动修复的防抖窗口（毫秒）：窗口内的多条触发合并为一次判断。" }),
  deploymentSetting({ key: "fix.autoFixDecisionAgent", owner: "fix", env: "MR_AUTO_FIX_DECISION_AGENT", default: { fromSetting: "runPreference.deploymentDefaultAgent" }, effect: "判断是否需要自动修复时用的 Agent；未设置时用部署默认 Agent。", productBehavior: true, cleanup: "migrateToScoped" }),
];
