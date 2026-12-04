import { deploymentSetting } from "../deployment.ts";
import type { SettingDefinition } from "../types.ts";

/** Plan and approval settings (owner: plan), Plannotator included. */
export const planSettings: SettingDefinition[] = [
  deploymentSetting({ key: "plan.plannotatorMode", owner: "plan", env: "PLANNOTATOR_MODE", default: { value: "local" }, effect: "Plannotator 在本服务进程内运行（local），还是用托管的分享地址（remote）；其他值按 local。" }),
  deploymentSetting({ key: "plan.plannotatorExecutable", owner: "plan", env: "PLANNOTATOR_EXECUTABLE", default: { value: "plannotator" }, effect: "服务容器内 Plannotator CLI 的路径。", k8s: "podSpec" }),
  deploymentSetting({ key: "plan.plannotatorArtifactDir", owner: "plan", env: "PLANNOTATOR_ARTIFACT_DIR", default: { fromSetting: "workspace.root", suffix: "/plan-artifacts" }, effect: "计划 markdown 的输出目录。", k8s: "podSpec" }),
  deploymentSetting({ key: "plan.plannotatorShare", owner: "plan", env: "PLANNOTATOR_SHARE", default: { value: "enabled" }, effect: "仅 PLANNOTATOR_MODE=remote 时传给 Plannotator 进程的分享开关；local 模式恒为 disabled，设置不生效。" }),
  deploymentSetting({
    key: "plan.implementationBotReviewerEnabled",
    owner: "plan",
    env: "ISSUE_IMPLEMENTATION_BOT_REVIEWER_ENABLED",
    default: { value: false },
    effect: "Issue 实施创建的 Draft MR 自动把机器人设为 reviewer，从而触发评审；只在 MR_REVIEW_TRIGGER=reviewer 时生效。",
    cleanup: "migrateToScoped",
    productBehavior: true,
  }),
];
