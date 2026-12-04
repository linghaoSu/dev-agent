import { DEFAULT_REVIEW_VIEW_SYSTEM_MODE, DEFAULT_REVIEW_VIEW_TIMING } from "@ci-agent/shared";
import { DEFAULT_REVIEW_VIEW_CONFIG, DEFAULT_REVIEW_VIEW_TTL_DAYS, defaultReviewViewHoverConfig } from "../../config.ts";
import { deploymentSetting, UNSET } from "../../settings/deployment.ts";
import type { SettingDefault, SettingDefinition } from "../../settings/types.ts";

/**
 * Review view settings (owner: reviewView). Moved here from
 * settings/entries/review-view.ts with consolidation-plan-2026-11 §5 item 1.2;
 * settings/catalog.ts reads it through the settings composition root
 * modules/settings-entries.ts. Import only kernel setting types, helpers and
 * default constants here, never routes or the module entry (see that file).
 *
 * Two layers with two meanings, by the user's decision of 2026-11-25
 * (consolidation-plan-2026-11 §4.3 "统一默认值": wording only, no default
 * changed): the deployment switch says whether this deployment can use review
 * views at all (default on); the console's system mode says whether projects
 * get them by default (default off). The switch only caps: off turns review
 * views off everywhere, on leaves the console's modes in charge.
 */
export const reviewViewSettings: SettingDefinition[] = [
  {
    key: "reviewView.deploymentEnabled",
    owner: "reviewView",
    layer: "deployment",
    scopes: [],
    default: { value: true },
    visibility: "internal",
    effect: "这个部署能不能用审查视图（应急关闭），不决定项目默认开不开。false 时所有项目都不生成审查视图，控制台的开关全部锁定；true（默认）时由控制台的系统 / group / 项目设置决定，系统层默认「默认关闭」。重启服务后生效。",
    env: { name: "REVIEW_VIEW_ENABLED", k8s: "configMap", kind: "deployment" },
  },
  {
    key: "reviewView.mode",
    owner: "reviewView",
    layer: "scoped",
    scopes: ["system", "group", "project"],
    default: { value: DEFAULT_REVIEW_VIEW_SYSTEM_MODE },
    visibility: "basic",
    effect: "项目的 MR 评审后是否生成审查视图，即项目默认开不开（部署能不能用由部署开关 REVIEW_VIEW_ENABLED 决定）。系统层取默认开启 / 默认关闭 / 关闭，默认「默认关闭」；group 与项目层取继承 / 开启 / 关闭。对之后完成的评审生效。",
    merge: "replace",
    storage: [
      { model: "SystemSetting", field: "reviewViewMode" },
      { model: "GroupSetting", field: "reviewViewMode" },
      { model: "ProjectSetting", field: "reviewViewMode" },
    ],
    cappedBy: "reviewView.deploymentEnabled",
  },
  {
    key: "reviewView.timing",
    owner: "reviewView",
    layer: "scoped",
    scopes: ["system", "group", "project"],
    default: { value: DEFAULT_REVIEW_VIEW_TIMING },
    visibility: "advanced",
    effect: "审查视图在评审完成后立即生成，还是有人打开时才生成。只在审查视图开启时有意义；对之后完成的评审生效。",
    merge: "replace",
    storage: [
      { model: "SystemSetting", field: "reviewViewTiming" },
      { model: "GroupSetting", field: "reviewViewTiming" },
      { model: "ProjectSetting", field: "reviewViewTiming" },
    ],
  },
  {
    key: "reviewView.ignoreRules",
    owner: "reviewView",
    layer: "scoped",
    scopes: ["system", "group", "project"],
    default: { value: [] },
    visibility: "advanced",
    effect: "按路径或文件类型把文件排除出审查视图。每层的规则都生效，近的层可以取消远处继承来的某一条。对之后生成的审查视图生效。",
    merge: "accumulate",
    storage: [
      { model: "SystemSetting", field: "reviewViewIgnoreRules" },
      { model: "GroupSetting", field: "reviewViewIgnoreRules" },
      { model: "ProjectSetting", field: "reviewViewIgnoreRules" },
    ],
  },
  ...reviewViewDeploymentSettings(),
];

/**
 * The review view's deployment tuning, read once by config.ts at startup.
 * Defaults are the constants config.ts parses with; the hover root derives
 * from the workspace root like `defaultReviewViewHoverConfig` does.
 */
function reviewViewDeploymentSettings(): SettingDefinition[] {
  const view = DEFAULT_REVIEW_VIEW_CONFIG;
  const hover = defaultReviewViewHoverConfig("");
  const lookup = hover.lookup;
  const docs = hover.componentDocs;
  const value = (v: string | number | boolean | string[]): SettingDefault => ({ value: v });
  const d = (key: string, env: string, def: SettingDefault, effect: string, extra: { productBehavior?: true; k8s?: "podSpec" } = {}) =>
    // Product behaviour (SettingEnvKind) goes to the scoped settings in phase four.
    deploymentSetting({ key: `reviewView.${key}`, owner: "reviewView", env, default: def, effect, ...extra, ...(extra.productBehavior ? { cleanup: "migrateToScoped" as const } : {}) });
  return [
    // Organizing the view (review-view-design §13, §16, §17)
    d("disabledProjects", "REVIEW_VIEW_DISABLED_PROJECTS", value(view.disabledProjects), "这些项目（项目 ID 或路径，逗号分隔或 JSON 数组）不生成审查视图，优先于控制台设置。", { productBehavior: true }),
    d("batchMaxChangedLines", "REVIEW_VIEW_BATCH_MAX_CHANGED_LINES", value(view.batchMaxChangedLines), "一轮整理最多处理的非生成代码增删行数，超出的分批整理。"),
    d("batchMaxFiles", "REVIEW_VIEW_BATCH_MAX_FILES", value(view.batchMaxFiles), "一轮整理最多处理的非生成文件数。"),
    d("inlineDiffLines", "REVIEW_VIEW_INLINE_DIFF_LINES", value(view.inlineDiffLines), "diff 总行数超过此值时，审查视图不内联 diff，改为按需加载。"),
    d("maxFileLines", "REVIEW_VIEW_MAX_FILE_LINES", value(view.maxFileLines), "单个文件的 diff 超过此行数时截断。"),
    d("generatedGlobs", "REVIEW_VIEW_GENERATED_GLOBS", value(view.generatedGlobs), "额外按生成代码处理的路径 glob（逗号分隔或 JSON 数组）。", { productBehavior: true }),
    d("triviaMaxChangedLines", "REVIEW_VIEW_TRIVIA_MAX_CHANGED_LINES", value(view.triviaMaxChangedLines), "去掉仅缩进、仅格式、移动与外层包裹的改动后，剩余真实改动行不超过此值时，审查视图提示 MR 主要是格式调整或代码移动。", { productBehavior: true }),
    d("triviaExtensions", "REVIEW_VIEW_TRIVIA_EXTENSIONS", value([...view.triviaExtensions]), "参与琐碎改动判定的文件扩展名。", { productBehavior: true }),
    d("triviaMaxFileBytes", "REVIEW_VIEW_TRIVIA_MAX_FILE_BYTES", value(view.triviaMaxFileBytes), "YAML 与 Vue 文件超过此字节数时不做琐碎改动判定。"),
    d("incrementalEnabled", "REVIEW_VIEW_INCREMENTAL_ENABLED", value(view.incrementalEnabled), "是否只重新整理上一个就绪视图之后变化的部分。"),
    d("incrementalMaxChangedRatio", "REVIEW_VIEW_INCREMENTAL_MAX_CHANGED_RATIO", value(view.incrementalMaxChangedRatio), "变化占比超过此值时放弃增量，整体重新整理。"),
    d("smallMaxChangedLines", "REVIEW_VIEW_SMALL_MAX_CHANGED_LINES", value(view.smallMaxChangedLines), "非生成部分的增删行数不超过此值（且 hunk 数不超过上限）的 MR 以 diff 为主布局；设为 0 关闭 diff 为主的布局。", { productBehavior: true }),
    d("smallMaxHunks", "REVIEW_VIEW_SMALL_MAX_HUNKS", value(view.smallMaxHunks), "diff 为主布局允许的 hunk 数上限；设为 0 关闭 diff 为主的布局。", { productBehavior: true }),
    d("blobMaxBytes", "REVIEW_VIEW_BLOB_MAX_BYTES", value(view.blobMaxBytes), "blob 路由能返回的最大二进制图片字节数。"),
    d("groupConcurrency", "REVIEW_VIEW_GROUP_CONCURRENCY", value(view.groupConcurrency), "同一个视图的分组整理轮次并发数。"),
    d("retentionDays", "STORE_RETENTION_REVIEW_VIEW_DAYS", value(DEFAULT_REVIEW_VIEW_TTL_DAYS), "审查视图的保留天数，且不超过已关闭生命周期的保留天数。"),

    // Hover and definition preview (review-view-design §18.8); the code index it builds is registered in code-index.ts
    d("hover.enabled", "REVIEW_VIEW_HOVER_ENABLED", value(hover.enabled), "是否为审查视图生成悬停信息。"),
    d("hover.timeoutMs", "REVIEW_VIEW_HOVER_TIMEOUT_MS", value(hover.timeoutMs), "每个视图悬停步骤的总时限（毫秒）。"),
    d("hover.installTimeoutMs", "REVIEW_VIEW_HOVER_INSTALL_TIMEOUT_MS", value(hover.installTimeoutMs), "冷启动安装依赖的时限（毫秒）。"),
    d("hover.backfillTimeoutMs", "REVIEW_VIEW_HOVER_BACKFILL_TIMEOUT_MS", value(hover.backfillTimeoutMs), "主时限用完后后台补全的时限（毫秒）。"),
    d("hover.root", "REVIEW_VIEW_HOVER_ROOT", { fromSetting: "workspace.root", suffix: "/.review-view-hover" }, "悬停用的临时签出与依赖缓存目录；宿主机与 server 容器里必须是同一路径。", { k8s: "podSpec" }),
    d("hover.cacheMaxBytes", "REVIEW_VIEW_HOVER_CACHE_MAX_BYTES", value(hover.cacheMaxBytes), "依赖缓存的总字节上限，超出按最近最少使用清理。"),
    d("hover.minFreePercent", "REVIEW_VIEW_HOVER_MIN_FREE_PERCENT", value(hover.minFreePercent), "缓存所在磁盘剩余空间低于此百分比时先清理缓存，仍不够则不再安装依赖。"),
    d("hover.maxTokensPerFile", "REVIEW_VIEW_HOVER_MAX_TOKENS_PER_FILE", value(hover.maxTokensPerFile), "单个文件处理的 token 上限。"),
    d("hover.fullFileMaxLines", "REVIEW_VIEW_HOVER_FULL_FILE_MAX_LINES", value(hover.fullFileMaxLines), "改动文件不超过此行数时整文件生成悬停；0 关闭。"),
    d("hover.concurrency", "REVIEW_VIEW_HOVER_CONCURRENCY", value(hover.concurrency), "同时运行的悬停任务数。"),
    d("hover.maxIndexBytes", "REVIEW_VIEW_HOVER_MAX_INDEX_BYTES", value(hover.maxIndexBytes), "一个视图悬停索引的字节上限。"),
    d("hover.maxSnippetBytes", "REVIEW_VIEW_HOVER_MAX_SNIPPET_BYTES", value(hover.maxSnippetBytes), "一个视图定义片段的总字节上限。"),
    d("hover.referencesBudgetMs", "REVIEW_VIEW_HOVER_REFERENCES_BUDGET_MS", value(hover.referencesBudgetMs), "查找引用的时间预算（毫秒）；0 关闭。"),
    d("hover.maxReferenceSymbols", "REVIEW_VIEW_HOVER_MAX_REFERENCE_SYMBOLS", value(hover.maxReferenceSymbols), "每次运行查找引用的定义数上限。"),
    d("hover.maxReferencesPerSymbol", "REVIEW_VIEW_HOVER_MAX_REFERENCES_PER_SYMBOL", value(hover.maxReferencesPerSymbol), "每个定义保存的引用位置上限（总数照常记录）。"),
    d("hover.maxReferenceBytes", "REVIEW_VIEW_HOVER_MAX_REFERENCE_BYTES", value(hover.maxReferenceBytes), "一个视图引用数据的总字节上限。"),
    d("hover.maxReferencePackages", "REVIEW_VIEW_HOVER_MAX_REFERENCE_PACKAGES", value(hover.maxReferencePackages), "查找 Go 引用时加载的包数上限。"),
    d("hover.goProxy", "REVIEW_VIEW_HOVER_GOPROXY", value(hover.goProxy), "Go 依赖下载用的 GOPROXY。"),
    d("hover.goPrivate", "REVIEW_VIEW_HOVER_GOPRIVATE", value(hover.goPrivate), "不经代理直接拉取的 Go 模块（GOPRIVATE）；off 让所有模块都走代理。"),
    d("hover.goSumDb", "REVIEW_VIEW_HOVER_GOSUMDB", UNSET, "Go 的 GOSUMDB；未设置时用 Go 默认值。"),

    // On-demand lookups of the definition preview (review-view-design §18.8.19)
    d("onDemand.enabled", "REVIEW_VIEW_ONDEMAND_ENABLED", value(lookup.enabled), "是否允许在定义预览里按需查询。"),
    d("onDemand.maxSessions", "REVIEW_VIEW_ONDEMAND_MAX_SESSIONS", value(lookup.maxSessions), "同时存在的按需查询会话数上限。"),
    d("onDemand.idleMs", "REVIEW_VIEW_ONDEMAND_IDLE_MS", value(lookup.idleMs), "会话空闲多久后关闭（毫秒）。"),
    d("onDemand.maxLifetimeMs", "REVIEW_VIEW_ONDEMAND_MAX_LIFETIME_MS", value(lookup.maxLifetimeMs), "会话最长存活时间（毫秒）。"),
    d("onDemand.memoryMb", "REVIEW_VIEW_ONDEMAND_MEMORY_MB", value(lookup.memoryMb), "每个会话进程的内存上限（MB）。"),
    d("onDemand.requestTimeoutMs", "REVIEW_VIEW_ONDEMAND_REQUEST_TIMEOUT_MS", value(lookup.requestTimeoutMs), "单次查询的时限（毫秒）。"),
    d("onDemand.queue", "REVIEW_VIEW_ONDEMAND_QUEUE", value(lookup.queue), "每个会话排队等待的请求数上限。"),
    d("onDemand.rate", "REVIEW_VIEW_ONDEMAND_RATE", value(lookup.rate), "每个读者在限速窗口内的请求数上限。"),

    // Component documentation from llms.txt (review-view-design §18.8.21)
    d("componentDocs.enabled", "REVIEW_VIEW_COMPONENT_DOCS_ENABLED", value(docs.enabled), "是否从 llms.txt 读取组件文档。"),
    d("componentDocs.sources", "REVIEW_VIEW_COMPONENT_DOCS_SOURCES", value([]), "额外的组件文档来源，`包名模式=HTTP(S) 地址` 对，逗号或空白分隔；格式不对的对被忽略。", { productBehavior: true }),
    d("componentDocs.homepage", "REVIEW_VIEW_COMPONENT_DOCS_HOMEPAGE", value(docs.homepage), "是否也尝试包主页下的 llms.txt。"),
    d("componentDocs.timeoutMs", "REVIEW_VIEW_COMPONENT_DOCS_TIMEOUT_MS", value(docs.timeoutMs), "每个视图读取组件文档的总时限（毫秒）。"),
    d("componentDocs.ttlMs", "REVIEW_VIEW_COMPONENT_DOCS_TTL_MS", value(docs.ttlMs), "在线文档的缓存时长（毫秒），过期后重新拉取。"),
  ];
}
