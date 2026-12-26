import {
  DEFAULT_AGENT_GIT_USER_EMAIL,
  DEFAULT_AGENT_GIT_USER_NAME,
  DEFAULT_CLOSED_WORKSPACE_TTL_HOURS,
  DEFAULT_CREDENTIAL_OWNER_SWEEP_CONFIG,
  DEFAULT_DOCS_URL,
  DEFAULT_PROXY_TASK_TOKEN_TTL_DAYS,
  DEFAULT_RETENTION_CONFIG,
  DEFAULT_SESSION_MAX_AGE_SECONDS,
} from "../../config.ts";
import { AUTH_CONFIGURABLE_AGENTS } from "../../credential-storage.ts";
import { DEFAULT_TRANSACTION_RETRY_POLICY } from "../../transaction-retry.ts";
import { DEFAULT_WEBHOOK_INBOX_CONFIG } from "../../webhook-inbox.ts";
import { deploymentSetting as d, UNSET } from "../deployment.ts";
import type { SettingDefinition } from "../types.ts";

/** Kernel deployment settings, by area. Defaults come from the constants config.ts parses with. */
const value = (v: string | number | boolean | string[]) => ({ value: v });
const retention = DEFAULT_RETENTION_CONFIG;
const sweep = DEFAULT_CREDENTIAL_OWNER_SWEEP_CONFIG;
const inbox = DEFAULT_WEBHOOK_INBOX_CONFIG;
const txRetry = DEFAULT_TRANSACTION_RETRY_POLICY;

export const kernelDeploymentSettings: SettingDefinition[] = [
  // Server
  d({ key: "server.port", owner: "kernel.server", env: "PORT", default: value(8787), effect: "服务监听端口。", k8s: "podSpec" }),
  d({ key: "server.publicBaseUrl", owner: "kernel.server", env: "PUBLIC_BASE_URL", default: value("http://localhost:8787"), effect: "外部可访问的服务地址，用于会话链接、任务链接与 OAuth 回调。" }),
  d({ key: "server.docsUrl", owner: "kernel.server", env: "DOCS_URL", default: value(DEFAULT_DOCS_URL), effect: "控制台里文档链接指向的地址，只接受 HTTP(S)。" }),

  // GitLab
  d({ key: "gitlab.url", owner: "kernel.gitlab", env: "GITLAB_URL", default: value("https://gitlab.com"), effect: "GitLab 实例地址。" }),
  d({ key: "gitlab.botToken", owner: "kernel.gitlab", env: "GITLAB_FE_PR_TOKEN", default: value(""), effect: "机器人账号的 GitLab API 令牌，用于读写 MR、Issue 与 note。", secret: true }),
  d({ key: "gitlab.botUsername", owner: "kernel.gitlab", env: "GITLAB_FE_PR_TOKEN_NAME", default: value("dev-agent-bot"), effect: "机器人的 GitLab 用户名，必须与令牌所属账号一致；用于识别并丢弃机器人自己产生的事件。" }),
  d({ key: "gitlab.webhookSecret", owner: "kernel.gitlab", env: "GITLAB_WEBHOOK_SECRET", default: UNSET, effect: "webhook 的 secret token；设置后不带或带错的请求被拒绝。", secret: true }),
  d({ key: "gitlab.oauthClientId", owner: "kernel.gitlab", env: "GITLAB_OAUTH_CLIENT_ID", default: UNSET, effect: "控制台 GitLab 登录用的 OAuth 应用 ID；未设置时控制台没有用户登录，凭证路由与运行偏好接口返回 503。" }),
  d({ key: "gitlab.oauthClientSecret", owner: "kernel.gitlab", env: "GITLAB_OAUTH_CLIENT_SECRET", default: UNSET, effect: "控制台 GitLab 登录用的 OAuth 应用密钥。", secret: true }),
  d({ key: "gitlab.userSessionMaxAgeSeconds", owner: "kernel.gitlab", env: "GITLAB_USER_SESSION_MAX_AGE_SECONDS", default: value(DEFAULT_SESSION_MAX_AGE_SECONDS), effect: "控制台登录会话 cookie 的有效期（秒）；期内持续轮换刷新令牌。" }),
  d({ key: "gitlab.userTokenEncryptionKey", owner: "kernel.gitlab", env: "GITLAB_USER_TOKEN_ENCRYPTION_KEY", default: UNSET, effect: "加密存储用户 OAuth 令牌的 32 字节 Base64 密钥。", secret: true }),
  d({ key: "gitlab.ignoredUsers", owner: "kernel.gitlab", env: "IGNORED_USERS", default: value([]), effect: "忽略其事件的 GitLab 用户名（JSON 数组或逗号分隔）。" }),
  d({ key: "gitlab.webhookInbox.maxAttempts", owner: "kernel.gitlab", env: "WEBHOOK_INBOX_MAX_ATTEMPTS", default: value(inbox.maxAttempts), effect: "暂存的 webhook 重放次数上限，用完标记 FAILED。" }),
  d({ key: "gitlab.webhookInbox.pollIntervalMs", owner: "kernel.gitlab", env: "WEBHOOK_INBOX_POLL_INTERVAL_MS", default: value(inbox.pollIntervalMs), effect: "暂存 webhook 的重放轮询间隔（毫秒）。" }),
  d({ key: "gitlab.webhookInbox.retryBaseDelayMs", owner: "kernel.gitlab", env: "WEBHOOK_INBOX_RETRY_BASE_DELAY_MS", default: value(inbox.baseDelayMs), effect: "首次重放前的等待（毫秒），每次失败翻倍。" }),
  d({ key: "gitlab.webhookInbox.retryMaxDelayMs", owner: "kernel.gitlab", env: "WEBHOOK_INBOX_RETRY_MAX_DELAY_MS", default: value(inbox.maxDelayMs), effect: "两次重放之间等待的上限（毫秒）。" }),

  // Storage and queue
  d({ key: "storage.databaseUrl", owner: "kernel.storage", env: "DATABASE_URL", default: UNSET, effect: "Postgres 连接串，必填；未设置时启动失败。", secret: true }),
  d({ key: "storage.redisUrl", owner: "kernel.storage", env: "REDIS_URL", default: UNSET, effect: "BullMQ 队列用的 Redis 连接串；未设置时用进程内队列。", secret: true }),
  d({ key: "storage.serializableRetry.maxAttempts", owner: "kernel.storage", env: "SERIALIZABLE_RETRY_MAX_ATTEMPTS", default: value(txRetry.maxAttempts), effect: "Serializable 事务因冲突或死锁中止时的尝试次数（含第一次）。" }),
  d({ key: "storage.serializableRetry.baseDelayMs", owner: "kernel.storage", env: "SERIALIZABLE_RETRY_BASE_DELAY_MS", default: value(txRetry.baseDelayMs), effect: "首次退避上限（毫秒），每次翻倍，全抖动。" }),
  d({ key: "storage.serializableRetry.maxDelayMs", owner: "kernel.storage", env: "SERIALIZABLE_RETRY_MAX_DELAY_MS", default: value(txRetry.maxDelayMs), effect: "单次退避上限（毫秒）。" }),
  d({ key: "task.queueConcurrency", owner: "kernel.task", env: "TASK_QUEUE_CONCURRENCY", default: value(1), effect: "每个服务 worker 同时处理的任务数。" }),

  // Retention
  d({ key: "retention.terminalTaskDays", owner: "kernel.storage", env: "STORE_RETENTION_TERMINAL_TASK_DAYS", default: value(retention.terminalTaskTtlDays), effect: "终态任务保留天数。" }),
  d({ key: "retention.closedLifecycleDays", owner: "kernel.storage", env: "STORE_RETENTION_CLOSED_LIFECYCLE_DAYS", default: value(retention.closedLifecycleTtlDays), effect: "已关闭 MR 生命周期记录的保留天数。" }),
  d({ key: "retention.closedSessionDays", owner: "kernel.storage", env: "STORE_RETENTION_CLOSED_SESSION_DAYS", default: value(retention.closedSessionTtlDays), effect: "已关闭会话的保留天数。" }),
  d({ key: "retention.maxLogsPerTask", owner: "kernel.storage", env: "STORE_RETENTION_MAX_LOGS_PER_TASK", default: value(retention.maxLogsPerTask), effect: "每个任务保留的日志条数上限。" }),
  d({ key: "retention.promptTextDays", owner: "kernel.storage", env: "STORE_RETENTION_PROMPT_TEXT_DAYS", default: value(retention.promptTextTtlDays), effect: "任务行里 prompt 原文的保留天数，过期后清空。" }),
  d({ key: "retention.proxyTaskTokenDays", owner: "kernel.storage", env: "STORE_RETENTION_PROXY_TASK_TOKEN_DAYS", default: value(DEFAULT_PROXY_TASK_TOKEN_TTL_DAYS), effect: "每任务 Copilot 代理令牌过期后的保留天数，到期删除。" }),
  d({ key: "retention.sweepIntervalMs", owner: "kernel.storage", env: "STORE_RETENTION_SWEEP_INTERVAL_MS", default: value(retention.sweepIntervalMs), effect: "保留清理的执行间隔（毫秒）。" }),
  d({ key: "retention.workspaceDays", owner: "kernel.workspace", env: "STORE_RETENTION_WORKSPACE_DAYS", default: value(retention.workspaceTtlDays), effect: "未使用的 Git 工作区保留天数；0 关闭清理。" }),
  d({ key: "retention.closedWorkspaceHours", owner: "kernel.workspace", env: "STORE_RETENTION_CLOSED_WORKSPACE_HOURS", default: value(DEFAULT_CLOSED_WORKSPACE_TTL_HOURS), effect: "MR 关闭后多少小时回收其工作区，不看修改时间；0 退回按天数清理。" }),

  // Workspace
  d({ key: "workspace.root", owner: "kernel.workspace", env: "WORKSPACE_ROOT", default: value("/tmp/ci-agent-workspaces"), effect: "Git 工作区所在的宿主机路径，也是多个产物目录的默认上级。", k8s: "podSpec" }),
  d({ key: "workspace.gitUserName", owner: "kernel.workspace", env: "CI_AGENT_GIT_USER_NAME", default: value(DEFAULT_AGENT_GIT_USER_NAME), effect: "agent 在工作区提交时用的 Git 用户名。" }),
  d({ key: "workspace.gitUserEmail", owner: "kernel.workspace", env: "CI_AGENT_GIT_USER_EMAIL", default: value(DEFAULT_AGENT_GIT_USER_EMAIL), effect: "agent 在工作区提交时用的 Git 邮箱。" }),

  // Runner, browser and integrations
  d({ key: "runner.codingAgentAddons", owner: "kernel.runner", env: "CODING_AGENT_ADDONS", default: UNSET,
    effect: "以 JSON 数组登记独立的 Coding Agent、镜像摘要和登录方式。凭证由用户在「我的凭证」单独录入。" }),
  d({ key: "runner.image", owner: "kernel.runner", env: "RUNNER_IMAGE", default: value("ci-agent-runner:latest"), effect: "Docker 后端的 runner 容器镜像；AX 后端用 AX 的镜像设置。" }),
  d({ key: "runner.dockerNetwork", owner: "kernel.runner", env: "RUNNER_DOCKER_NETWORK", default: UNSET, effect: "runner 容器加入的 Docker 网络（用于访问 Selenium）。", k8s: "podSpec" }),
  d({ key: "runner.playwrightBrowserPolicy", owner: "kernel.runner", env: "PLAYWRIGHT_BROWSER_POLICY", default: UNSET, effect: "内置 Playwright 的部署代理与项目允许访问的 HTTP 来源（JSON）。" }),
  d({ key: "runner.seleniumRemoteUrl", owner: "kernel.runner", env: "SELENIUM_REMOTE_URL", default: UNSET, effect: "现有 Selenium 任务的 WebDriver 地址。" }),
  d({ key: "runner.seleniumPreviewUrl", owner: "kernel.runner", env: "SELENIUM_PREVIEW_URL", default: UNSET, effect: "noVNC 浏览器预览地址。" }),
  d({ key: "runner.seleniumOpenWaitMs", owner: "kernel.runner", env: "SELENIUM_OPEN_WAIT_MS", default: value(500), effect: "页面就绪后的额外等待（毫秒）。" }),
  d({ key: "runner.seleniumVideoDir", owner: "kernel.runner", env: "SELENIUM_VIDEO_DIR", default: UNSET, effect: "浏览器录像的暂存目录。", k8s: "podSpec" }),
  d({ key: "runner.browserRecordingEnabled", owner: "kernel.runner", env: "BROWSER_RECORDING_ENABLED", default: value(true), effect: "是否录制 Selenium 视频。" }),
  d({ key: "runner.browserArtifactRoot", owner: "kernel.runner", env: "BROWSER_ARTIFACT_ROOT", default: { fromSetting: "workspace.root", suffix: "/browser-artifacts" }, effect: "浏览器截图、时间线与录像的存放根目录。", k8s: "podSpec" }),
  d({ key: "retention.browserArtifactDays", owner: "kernel.runner", env: "BROWSER_ARTIFACT_RETENTION_DAYS", default: { fromSetting: "retention.terminalTaskDays" }, effect: "浏览器产物保留天数；未设置时与终态任务保留天数相同。" }),
  d({ key: "retention.browserVideoDays", owner: "kernel.runner", env: "BROWSER_VIDEO_RETENTION_DAYS", default: value(retention.browserVideoTtlDays), effect: "生命周期关闭后浏览器录像的保留天数。" }),
  d({ key: "runner.integrationParamPrefixes", owner: "kernel.runner", env: "INTEGRATION_PARAM_PREFIXES", default: UNSET, effect: "标记集成参数的环境变量前缀（逗号分隔或 JSON 数组）；与 runner 自用变量重叠时启动失败。", cleanup: "migrateToScoped", productBehavior: true }),
  d({ key: "runner.integrationParams", owner: "kernel.runner", env: "INTEGRATION_PARAMS", default: UNSET, effect: "传给每个 runner 任务的集成参数（JSON 对象），每个键必须匹配一个前缀。", secret: true, cleanup: "migrateToScoped", productBehavior: true }),

  // Credentials
  d({ key: "credential.ownerSweep.enabled", owner: "kernel.credential", env: "CREDENTIAL_OWNER_SWEEP_ENABLED", default: value(sweep.enabled), effect: "是否开启凭证 owner 失效的每日巡检。" }),
  d({ key: "credential.ownerSweep.intervalMs", owner: "kernel.credential", env: "CREDENTIAL_OWNER_SWEEP_INTERVAL_MS", default: value(sweep.intervalMs), effect: "owner 失效巡检周期（毫秒）。" }),
  d({ key: "credential.ownerSweep.initialDelayMs", owner: "kernel.credential", env: "CREDENTIAL_OWNER_SWEEP_INITIAL_DELAY_MS", default: value(sweep.initialDelayMs), effect: "启动后首次巡检的延迟（毫秒）。" }),
  // Read as INTERACTIVE_LOGIN_COMMAND_<AGENT> (config.ts parseInteractiveLoginCommands), one per agent.
  ...AUTH_CONFIGURABLE_AGENTS.map((agent) => d({
    key: `credential.interactiveLoginCommand.${agent}`,
    owner: "kernel.credential",
    env: `INTERACTIVE_LOGIN_COMMAND_${agent.toUpperCase()}`,
    default: UNSET,
    effect: `覆盖 ${agent} 交互登录时执行的命令参数（空格分隔）；未设置时用内置命令。`,
  })),
  d({ key: "credential.interactiveLoginTimeoutMs", owner: "kernel.credential", env: "INTERACTIVE_LOGIN_TIMEOUT_MS", default: value(600_000), effect: "凭证交互登录单次会话上限（毫秒），超时后登录容器被删除。" }),
];
