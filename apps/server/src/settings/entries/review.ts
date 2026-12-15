import { DEFAULT_REVIEW_AUTO_RESOLVE_SYSTEM_MODE } from "@ci-agent/shared";
import { DEFAULT_REVIEW_INCREMENTAL_CONFIG } from "../../config.ts";
import { deploymentSetting, UNSET } from "../deployment.ts";
import type { SettingDefinition } from "../types.ts";

/** Review flow settings (owner: review). */
export const reviewSettings: SettingDefinition[] = [
  {
    key: "review.autoResolve",
    owner: "review",
    layer: "scoped",
    scopes: ["system", "group", "project"],
    default: { value: DEFAULT_REVIEW_AUTO_RESOLVE_SYSTEM_MODE },
    visibility: "basic",
    effect: "重新评审确认已修复时，机器人是否 resolve 自己开的评审讨论。系统层取默认开启 / 默认关闭 / 关闭，group 与项目层取继承 / 开启 / 关闭。对之后的重新评审生效。",
    merge: "replace",
    storage: [
      { model: "SystemSetting", field: "reviewAutoResolveMode" },
      { model: "GroupSetting", field: "reviewAutoResolveMode" },
      { model: "ProjectSetting", field: "reviewAutoResolveMode" },
    ],
  },
  {
    key: "review.visualVerification",
    owner: "review",
    layer: "scoped",
    scopes: ["system", "group", "project"],
    default: { value: false },
    visibility: "basic",
    effect: "为支持的合并请求评审启用浏览器视觉验证。默认关闭，群组或项目可覆盖上级选择。",
    merge: "replace",
    storage: [
      { model: "SystemSetting", field: "reviewVisualVerification" },
      { model: "SystemSetting", field: "reviewVisualRules" },
      { model: "GroupSetting", field: "reviewVisualVerification" },
      { model: "GroupSetting", field: "reviewVisualRules" },
      { model: "ProjectSetting", field: "reviewVisualVerification" },
      { model: "ProjectSetting", field: "reviewVisualRules" },
    ],
  },
  deploymentSetting({
    key: "review.trigger",
    owner: "review",
    env: "MR_REVIEW_TRIGGER",
    default: { value: "reviewer" },
    effect: "把机器人设为 MR 的 reviewer（reviewer）还是 assignee（assignee，旧方式）时触发评审；其他值按 reviewer。",
    cleanup: "migrateToScoped",
    productBehavior: true,
  }),
  deploymentSetting({
    key: "review.autoAssignBot",
    owner: "review",
    env: "AUTO_ASSIGN_BOT_REVIEWER",
    default: { value: false },
    effect: "新建 MR 时自动把机器人请求为 reviewer（从而触发评审）。",
    cleanup: "migrateToScoped",
    productBehavior: true,
  }),
  deploymentSetting({
    key: "review.autoAssignBotProjects",
    owner: "review",
    env: "AUTO_ASSIGN_BOT_REVIEWER_PROJECTS",
    default: UNSET,
    effect: "自动请求机器人评审只作用于这些项目（项目 ID 或路径，逗号分隔或 JSON 数组）；未设置时作用于所有项目。",
    cleanup: "migrateToScoped",
    productBehavior: true,
  }),
  ...[
    ["incremental.enabled", "REVIEW_INCREMENTAL_ENABLED", DEFAULT_REVIEW_INCREMENTAL_CONFIG.enabled, "重新评审只看上次评审之后的改动（增量评审）；离线回放确认召回率之前默认关闭。"],
    ["incremental.maxChangedRatio", "REVIEW_INCREMENTAL_MAX_CHANGED_RATIO", DEFAULT_REVIEW_INCREMENTAL_CONFIG.maxChangedRatio, "新改动行数超过 MR 改动行数的这个比例时改为全量评审。"],
    ["incremental.fullEvery", "REVIEW_INCREMENTAL_FULL_EVERY", DEFAULT_REVIEW_INCREMENTAL_CONFIG.fullEvery, "连续这么多次增量评审后做一次全量评审。"],
    ["incremental.affectedMaxFiles", "REVIEW_INCREMENTAL_AFFECTED_MAX_FILES", DEFAULT_REVIEW_INCREMENTAL_CONFIG.affectedMaxFiles, "增量评审时列给 agent 的调用方文件数上限。"],
  ].map(([key, env, value, effect]) => deploymentSetting({
    key: `review.${key}`, owner: "review", env: env as string, default: { value: value as number | boolean }, effect: effect as string,
    // Product behaviour (SettingEnvKind): whether and how far a re-review narrows; the affected-files cap is a prompt-size limit.
    ...(key === "incremental.affectedMaxFiles" ? {} : { productBehavior: true as const, cleanup: "migrateToScoped" as const }),
  })),
];
