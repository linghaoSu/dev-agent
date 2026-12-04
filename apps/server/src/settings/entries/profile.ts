import { DEFAULT_PROFILE_EMBEDDING_MODEL, DEFAULT_PROFILE_SETTINGS, defaultProfileHarvestState } from "@ci-agent/shared";
import { DEFAULT_PROFILE_BACKFILL_LIMITS, DEFAULT_PROFILE_DEPENDENCY_CONFIG, DEFAULT_PROFILE_HARVEST_SCHEDULER_CONFIG } from "../../config.ts";
import { deploymentSetting } from "../deployment.ts";
import type { SettingDefinition, SettingJsonValue, SettingVisibility } from "../types.ts";

/**
 * Project profile settings (owner: profile). Project scope only: the tables
 * reserve a group scope, which project-profile-design §10 leaves for later.
 * Moves into the profile module's own directory with
 * consolidation-plan-2026-11 §5 item 1.2.
 */
function profileSetting(
  name: string,
  model: "ProfileSetting" | "ProfileHarvestState",
  field: string,
  value: SettingJsonValue,
  visibility: SettingVisibility,
  effect: string,
): SettingDefinition {
  return {
    key: `profile.${name}`,
    owner: "profile",
    layer: "scoped",
    scopes: ["project"],
    default: { value },
    visibility,
    effect,
    merge: "replace",
    storage: [{ model, field }],
  };
}

const settings = DEFAULT_PROFILE_SETTINGS;
const harvest = defaultProfileHarvestState(0);

export const profileSettings: SettingDefinition[] = [
  profileSetting("injectTokenBudget", "ProfileSetting", "injectTokenBudget", settings.injectTokenBudget, "advanced",
    "注入评审 prompt 的画像规则 token 预算，200–6000。对之后的评审生效。"),
  profileSetting("injectMaxRules", "ProfileSetting", "injectMaxRules", settings.injectMaxRules, "advanced",
    "注入评审 prompt 的画像规则条数上限，1–50。对之后的评审生效。"),
  profileSetting("citeFooter", "ProfileSetting", "citeFooter", settings.citeFooter, "advanced",
    "引用了画像规则的评审意见末尾注明「依据项目约定 P-n」。对之后的评审生效。"),
  profileSetting("promotionPolicy", "ProfileSetting", "promotionPolicy", settings.promotionPolicy, "advanced",
    "收集到的候选规则如何生效：人工筛选、按独立信号次数自动通过、直接自动通过。只作用于收集来的候选。"),
  profileSetting("promotionThreshold", "ProfileSetting", "promotionThreshold", settings.promotionThreshold, "internal",
    "按次数通过时，候选需要的独立信号数，2–20。"),
  profileSetting("promotionDelayDays", "ProfileSetting", "promotionDelayDays", settings.promotionDelayDays, "internal",
    "按次数通过时的审批期天数，0–30；0 表示达到次数即生效。"),
  profileSetting("negativeAutoDisable", "ProfileSetting", "negativeAutoDisable", settings.negativeAutoDisable, "advanced",
    "引用某条规则的评审意见大多被否决时自动停用该规则。"),
  profileSetting("negativeDisableThreshold", "ProfileSetting", "negativeDisableThreshold", settings.negativeDisableThreshold, "internal",
    "自动停用需要的 90 天内否决次数，2–50。"),
  profileSetting("negativeDisableRate", "ProfileSetting", "negativeDisableRate", settings.negativeDisableRate, "internal",
    "自动停用需要的否决率，0.5–1。"),
  profileSetting("outputFilterEnabled", "ProfileSetting", "outputFilterEnabled", settings.outputFilterEnabled, "advanced",
    "输出侧过滤：去掉与已被否决的意见相似的新评审意见。需要 pgvector。对之后的评审生效。"),
  profileSetting("outputFilterThreshold", "ProfileSetting", "outputFilterThreshold", settings.outputFilterThreshold, "internal",
    "输出侧过滤的余弦相似度阈值，0.75–0.97，达到即过滤。"),
  profileSetting("embeddingCredentialId", "ProfileSetting", "embeddingCredentialId", null, "advanced",
    "输出侧过滤计算 embedding 用的凭证；留空用该项目评审所用的凭证。评审凭证不支持 embedding（只有 Copilot 与 OpenAI 兼容网关支持）时必须另选，否则无法开启输出侧过滤。"),
  profileSetting("embeddingModel", "ProfileSetting", "embeddingModel", DEFAULT_PROFILE_EMBEDDING_MODEL, "internal",
    "输出侧过滤计算 embedding 用的模型；留空用默认模型。"),
  profileSetting("harvestEnabled", "ProfileHarvestState", "enabled", harvest.enabled, "basic",
    "每天定时从已合并、已关闭的 MR 收集候选规则。会消耗 token。"),
  profileSetting("harvestMonthlyTokenCap", "ProfileHarvestState", "monthlyTokenCap", harvest.monthlyTokenCap, "advanced",
    "收集每月 token 上限，10 000–100 000 000；用满后本月暂停收集。"),
  profileSetting("harvestRunInputTokenCap", "ProfileHarvestState", "runInputTokenCap", harvest.runInputTokenCap, "internal",
    "单次收集的输入 token 上限，5 000–500 000。"),
  {
    ...profileSetting("harvestModel", "ProfileHarvestState", "modelOverride", null, "advanced",
      "收集用的 Agent 与模型；留空沿用运行偏好的整条继承链。对之后的收集生效。"),
    default: { fromSetting: "runPreference.defaultAgent" },
  },
  ...profileDeploymentSettings(),
];

/** The profile's deployment tuning, read once by config.ts at startup. */
function profileDeploymentSettings(): SettingDefinition[] {
  const scheduler = DEFAULT_PROFILE_HARVEST_SCHEDULER_CONFIG;
  const backfill = DEFAULT_PROFILE_BACKFILL_LIMITS;
  const scan = DEFAULT_PROFILE_DEPENDENCY_CONFIG;
  // The two notice defaults are literals in config.ts as well; the constants beside the notice code stay out of the kernel's imports (tests/module-boundary.test.ts).
  const notice = { tokenBudget: 800, monthlyLimit: 20 };
  const d = (key: string, env: string, value: number | boolean, effect: string) =>
    deploymentSetting({ key: `profile.${key}`, owner: "profile", env, default: { value }, effect });
  return [
    d("harvestSchedulerEnabled", "PROFILE_HARVEST_SCHEDULER_ENABLED", scheduler.schedulerEnabled, "定时收集候选规则的总开关；关闭后「立即收集」仍可用。"),
    d("harvestIntervalMs", "PROFILE_HARVEST_INTERVAL_MS", scheduler.intervalMs, "收集调度器检查到期项目的间隔（毫秒）。"),
    d("backfillDefaultBudget", "PROFILE_BACKFILL_DEFAULT_BUDGET", backfill.defaultBudget, "回填的默认 token 预算（估算值更大时用估算值），不超过回填上限。"),
    d("backfillMaxBudget", "PROFILE_BACKFILL_MAX_BUDGET", backfill.maxBudget, "单个项目回填的 token 上限，追加预算也计入。"),
    d("backfillBatchGapMs", "PROFILE_BACKFILL_BATCH_GAP_MS", backfill.batchGapMs, "两批回填之间的停顿（毫秒）。"),
    d("noticeTokenBudget", "PROFILE_NOTICE_TOKEN_BUDGET", notice.tokenBudget, "上游变更通知注入评审 prompt 的 token 预算。"),
    d("noticeMonthlyLimit", "PROFILE_NOTICE_MONTHLY_LIMIT", notice.monthlyLimit, "每月最多发起的依赖变更通知数。"),
    d("dependencyScanEnabled", "PROFILE_DEPENDENCY_SCAN_ENABLED", scan.schedulerEnabled, "每日依赖扫描的总开关；关闭后手动扫描仍可用。"),
    d("scanCronHour", "PROFILE_SCAN_CRON_HOUR", scan.sweepHour, "每日依赖扫描的本地整点（0–23）。"),
    d("scanRps", "PROFILE_SCAN_RPS", scan.requestsPerSecond, "所有扫描合计每秒调用 GitLab API 的次数上限。"),
    d("scanMaxProjects", "PROFILE_SCAN_MAX_PROJECTS", scan.maxProjects, "一轮扫描的项目数上限（已接入项目加上游项目）。"),
    d("scanMaxManifests", "PROFILE_SCAN_MAX_MANIFESTS", scan.maxManifests, "单个项目读取的依赖清单文件数上限。"),
    d("symbolScanDailyLimit", "PROFILE_SYMBOL_SCAN_DAILY_LIMIT", scan.symbolScanDailyLimit, "一轮扫描最多排队的符号扫描容器数。"),
  ];
}
