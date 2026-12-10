import { DEFAULT_SYSTEM_LOCALE } from "@ci-agent/shared";
import { artifactSettings } from "./entries/artifacts.ts";
import { codeIndexSettings } from "./entries/code-index.ts";
import { credentialSettings } from "./entries/credential.ts";
import { fixSettings } from "./entries/fix.ts";
import { kernelDeploymentSettings } from "./entries/kernel-deployment.ts";
import { kernelRuntimeSettings } from "./entries/kernel-runtime.ts";
import { planSettings } from "./entries/plan.ts";
import { profileSettings } from "./entries/profile.ts";
import { reviewSettings } from "./entries/review.ts";
import { reviewViewSettings } from "../modules/settings-entries.ts";
import { runPreferenceSettings } from "./entries/run-preference.ts";
import { skillSettings } from "./entries/skills.ts";
import { defineSettingsRegistry } from "./registry.ts";

/**
 * Where the settings registry is assembled: the one place that lists every
 * setting (consolidation-plan-2026-11 §4.2). The kernel's registrations come
 * from settings/entries/; a capability module's own come through
 * modules/settings-entries.ts, which only hands the modules' registration files
 * over (it is the composition root for settings, this file is not). Every settings
 * column and every environment variable the server reads is registered;
 * tests/settings-registry.test.ts holds both to that.
 */
export const settingsRegistry = defineSettingsRegistry([
  {
    key: "kernel.task.projectPrompt",
    owner: "kernel.task",
    layer: "scoped",
    scopes: ["project"],
    default: { value: null },
    visibility: "internal",
    merge: "replace",
    storage: [{ model: "ProjectSetting", field: "projectPrompt" }],
    effect: "项目 Maintainer 设置的跨任务提示词。对该项目后续任务生效。",
  },
  {
    key: "kernel.task.systemLocale",
    owner: "kernel.task",
    layer: "scoped",
    scopes: ["system"],
    default: { value: DEFAULT_SYSTEM_LOCALE },
    visibility: "basic",
    merge: "replace",
    storage: [{ model: "SystemSetting", field: "locale" }],
    effect: "控制台登录前后使用的系统语言。任务在创建时保存当前语言，恢复原任务沿用其快照。",
  },
  ...kernelDeploymentSettings,
  ...kernelRuntimeSettings,
  ...runPreferenceSettings,
  ...credentialSettings,
  ...skillSettings,
  ...reviewSettings,
  ...fixSettings,
  ...planSettings,
  ...reviewViewSettings,
  ...profileSettings,
  ...codeIndexSettings,
  ...artifactSettings,
]);
