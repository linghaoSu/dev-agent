# 部署环境变量参考

默认后端为 Docker。直连 Substrate 的部署还需配置独立的运行范围、镜像和身份验证。

## 环境变量

| 变量 | 所属模块 |
| --- | --- |
| `AGENT_AUTH_MANAGER_USERS` | kernel.credential |
| `AUTO_ASSIGN_BOT_REVIEWER` | review |
| `AUTO_ASSIGN_BOT_REVIEWER_PROJECTS` | review |
| `BROWSER_ARTIFACT_RETENTION_DAYS` | kernel.runner |
| `BROWSER_ARTIFACT_ROOT` | kernel.runner |
| `BROWSER_RECORDING_ENABLED` | kernel.runner |
| `BROWSER_VIDEO_RETENTION_DAYS` | kernel.runner |
| `CI_AGENT_GIT_COAUTHOR_POLICY` | kernel.workspace |
| `CI_AGENT_GIT_USER_EMAIL` | kernel.workspace |
| `CI_AGENT_GIT_USER_NAME` | kernel.workspace |
| `CLAUDE_CLI_VERSION` | kernel.runner |
| `CLAUDE_CONFIG_DIR` | kernel.credential |
| `CLAUDE_CONFIG_HOST` | kernel.credential |
| `CLAUDE_EXECUTABLE` | kernel.runner |
| `CLAUDE_EXECUTABLE_HOST` | kernel.runner |
| `CLAUDE_RUNNER_IMAGE` | kernel.runner |
| `CODEGRAPH_INIT_ENABLED` | codeIndex |
| `CODEGRAPH_INSTALL_ENABLED` | codeIndex |
| `CODEX_CLI_VERSION` | kernel.runner |
| `CODEX_EXECUTABLE` | kernel.runner |
| `CODEX_EXECUTABLE_HOST` | kernel.runner |
| `CODEX_HOME` | kernel.credential |
| `CODEX_HOME_HOST` | kernel.credential |
| `CODEX_RUNNER_IMAGE` | kernel.runner |
| `CREDENTIALS_ROOT` | kernel.credential |
| `CREDENTIALS_ROOT_HOST` | kernel.credential |
| `CREDENTIAL_OWNER_SWEEP_ENABLED` | kernel.credential |
| `CREDENTIAL_OWNER_SWEEP_INITIAL_DELAY_MS` | kernel.credential |
| `CREDENTIAL_OWNER_SWEEP_INTERVAL_MS` | kernel.credential |
| `DATABASE_URL` | kernel.storage |
| `DEFAULT_AGENT` | kernel.runPreference |
| `DEFAULT_BRANCH` | kernel.workspace |
| `DOCS_URL` | kernel.server |
| `GITLAB_FE_PR_TOKEN` | kernel.gitlab |
| `GITLAB_FE_PR_TOKEN_NAME` | kernel.gitlab |
| `GITLAB_OAUTH_CLIENT_ID` | kernel.gitlab |
| `GITLAB_OAUTH_CLIENT_SECRET` | kernel.gitlab |
| `GITLAB_URL` | kernel.gitlab |
| `GITLAB_USER_SESSION_MAX_AGE_SECONDS` | kernel.gitlab |
| `GITLAB_USER_TOKEN_ENCRYPTION_KEY` | kernel.gitlab |
| `GITLAB_WEBHOOK_SECRET` | kernel.gitlab |
| `IGNORED_USERS` | kernel.gitlab |
| `INTEGRATION_PARAMS` | kernel.runner |
| `INTEGRATION_PARAM_PREFIXES` | kernel.runner |
| `INTERACTIVE_LOGIN_COMMAND_CLAUDE` | kernel.credential |
| `INTERACTIVE_LOGIN_COMMAND_CODEX` | kernel.credential |
| `INTERACTIVE_LOGIN_COMMAND_OPENCODE` | kernel.credential |
| `INTERACTIVE_LOGIN_TIMEOUT_MS` | kernel.credential |
| `ISSUE_IMPLEMENTATION_BOT_REVIEWER_ENABLED` | plan |
| `MR_AUTO_FIX_DEBOUNCE_MS` | fix |
| `MR_AUTO_FIX_DECISION_AGENT` | fix |
| `MR_AUTO_FIX_ENABLED` | fix |
| `MR_FIX_PREVIEW_CHECKS` | fix |
| `MR_REVIEW_TRIGGER` | review |
| `OPENCODE_CLI_VERSION` | kernel.runner |
| `OPENCODE_CONFIG_DIR` | kernel.credential |
| `OPENCODE_CONFIG_HOST` | kernel.credential |
| `OPENCODE_EXECUTABLE` | kernel.runner |
| `OPENCODE_EXECUTABLE_HOST` | kernel.runner |
| `OPENCODE_RUNNER_IMAGE` | kernel.runner |
| `PLANNOTATOR_ARTIFACT_DIR` | plan |
| `PLANNOTATOR_EXECUTABLE` | plan |
| `PLANNOTATOR_MODE` | plan |
| `PLANNOTATOR_SHARE` | plan |
| `PLAYWRIGHT_BROWSER_POLICY` | kernel.runner |
| `PNPM_STORE_DIR` | kernel.runner |
| `PNPM_STORE_HOST` | kernel.runner |
| `PORT` | kernel.server |
| `PROFILE_BACKFILL_BATCH_GAP_MS` | profile |
| `PROFILE_BACKFILL_DEFAULT_BUDGET` | profile |
| `PROFILE_BACKFILL_MAX_BUDGET` | profile |
| `PROFILE_DEPENDENCY_SCAN_ENABLED` | profile |
| `PROFILE_HARVEST_INTERVAL_MS` | profile |
| `PROFILE_HARVEST_SCHEDULER_ENABLED` | profile |
| `PROFILE_NOTICE_MONTHLY_LIMIT` | profile |
| `PROFILE_NOTICE_TOKEN_BUDGET` | profile |
| `PROFILE_SCAN_CRON_HOUR` | profile |
| `PROFILE_SCAN_MAX_MANIFESTS` | profile |
| `PROFILE_SCAN_MAX_PROJECTS` | profile |
| `PROFILE_SCAN_RPS` | profile |
| `PROFILE_SYMBOL_SCAN_DAILY_LIMIT` | profile |
| `PROVIDER_AUTH_DIR` | kernel.credential |
| `PROVIDER_PROXY_BASE_URL` | kernel.credential |
| `PROVIDER_PROXY_LEGACY_TOKEN` | kernel.credential |
| `PUBLIC_BASE_URL` | kernel.server |
| `REDIS_URL` | kernel.storage |
| `REVIEW_INCREMENTAL_AFFECTED_MAX_FILES` | review |
| `REVIEW_INCREMENTAL_ENABLED` | review |
| `REVIEW_INCREMENTAL_FULL_EVERY` | review |
| `REVIEW_INCREMENTAL_MAX_CHANGED_RATIO` | review |
| `REVIEW_VIEW_BATCH_MAX_CHANGED_LINES` | reviewView |
| `REVIEW_VIEW_BATCH_MAX_FILES` | reviewView |
| `REVIEW_VIEW_BLOB_MAX_BYTES` | reviewView |
| `REVIEW_VIEW_CODE_INDEX_ENABLED` | codeIndex |
| `REVIEW_VIEW_CODE_INDEX_MAX_BYTES` | codeIndex |
| `REVIEW_VIEW_CODE_INDEX_TIMEOUT_MS` | codeIndex |
| `REVIEW_VIEW_COMPONENT_DOCS_ENABLED` | reviewView |
| `REVIEW_VIEW_COMPONENT_DOCS_HOMEPAGE` | reviewView |
| `REVIEW_VIEW_COMPONENT_DOCS_SOURCES` | reviewView |
| `REVIEW_VIEW_COMPONENT_DOCS_TIMEOUT_MS` | reviewView |
| `REVIEW_VIEW_COMPONENT_DOCS_TTL_MS` | reviewView |
| `REVIEW_VIEW_DISABLED_PROJECTS` | reviewView |
| `REVIEW_VIEW_ENABLED` | reviewView |
| `REVIEW_VIEW_GENERATED_GLOBS` | reviewView |
| `REVIEW_VIEW_GROUP_CONCURRENCY` | reviewView |
| `REVIEW_VIEW_HOVER_BACKFILL_TIMEOUT_MS` | reviewView |
| `REVIEW_VIEW_HOVER_CACHE_MAX_BYTES` | reviewView |
| `REVIEW_VIEW_HOVER_CONCURRENCY` | reviewView |
| `REVIEW_VIEW_HOVER_ENABLED` | reviewView |
| `REVIEW_VIEW_HOVER_FULL_FILE_MAX_LINES` | reviewView |
| `REVIEW_VIEW_HOVER_GOPRIVATE` | reviewView |
| `REVIEW_VIEW_HOVER_GOPROXY` | reviewView |
| `REVIEW_VIEW_HOVER_GOSUMDB` | reviewView |
| `REVIEW_VIEW_HOVER_INSTALL_TIMEOUT_MS` | reviewView |
| `REVIEW_VIEW_HOVER_MAX_INDEX_BYTES` | reviewView |
| `REVIEW_VIEW_HOVER_MAX_REFERENCES_PER_SYMBOL` | reviewView |
| `REVIEW_VIEW_HOVER_MAX_REFERENCE_BYTES` | reviewView |
| `REVIEW_VIEW_HOVER_MAX_REFERENCE_PACKAGES` | reviewView |
| `REVIEW_VIEW_HOVER_MAX_REFERENCE_SYMBOLS` | reviewView |
| `REVIEW_VIEW_HOVER_MAX_SNIPPET_BYTES` | reviewView |
| `REVIEW_VIEW_HOVER_MAX_TOKENS_PER_FILE` | reviewView |
| `REVIEW_VIEW_HOVER_MIN_FREE_PERCENT` | reviewView |
| `REVIEW_VIEW_HOVER_REFERENCES_BUDGET_MS` | reviewView |
| `REVIEW_VIEW_HOVER_ROOT` | reviewView |
| `REVIEW_VIEW_HOVER_TIMEOUT_MS` | reviewView |
| `REVIEW_VIEW_INCREMENTAL_ENABLED` | reviewView |
| `REVIEW_VIEW_INCREMENTAL_MAX_CHANGED_RATIO` | reviewView |
| `REVIEW_VIEW_INLINE_DIFF_LINES` | reviewView |
| `REVIEW_VIEW_MAX_FILE_LINES` | reviewView |
| `REVIEW_VIEW_ONDEMAND_ENABLED` | reviewView |
| `REVIEW_VIEW_ONDEMAND_IDLE_MS` | reviewView |
| `REVIEW_VIEW_ONDEMAND_MAX_LIFETIME_MS` | reviewView |
| `REVIEW_VIEW_ONDEMAND_MAX_SESSIONS` | reviewView |
| `REVIEW_VIEW_ONDEMAND_MEMORY_MB` | reviewView |
| `REVIEW_VIEW_ONDEMAND_QUEUE` | reviewView |
| `REVIEW_VIEW_ONDEMAND_RATE` | reviewView |
| `REVIEW_VIEW_ONDEMAND_REQUEST_TIMEOUT_MS` | reviewView |
| `REVIEW_VIEW_SMALL_MAX_CHANGED_LINES` | reviewView |
| `REVIEW_VIEW_SMALL_MAX_HUNKS` | reviewView |
| `REVIEW_VIEW_TRIVIA_EXTENSIONS` | reviewView |
| `REVIEW_VIEW_TRIVIA_MAX_CHANGED_LINES` | reviewView |
| `REVIEW_VIEW_TRIVIA_MAX_FILE_BYTES` | reviewView |
| `RUNNER_BACKEND` | kernel.runner |
| `RUNNER_DOCKER_NETWORK` | kernel.runner |
| `RUNNER_IMAGE` | kernel.runner |
| `SECRET_PATTERN_REDACTION_ENABLED` | kernel.task |
| `SERIALIZABLE_RETRY_BASE_DELAY_MS` | kernel.storage |
| `SERIALIZABLE_RETRY_MAX_ATTEMPTS` | kernel.storage |
| `SERIALIZABLE_RETRY_MAX_DELAY_MS` | kernel.storage |
| `SERVER_EGRESS_PROXY` | kernel.gateway |
| `SERVER_EGRESS_PROXY_AUTH_FILE` | kernel.gateway |
| `SKILL_DIR_SOURCES_ENABLED` | kernel.skills |
| `SKILL_NPM_REGISTRY` | kernel.skills |
| `SKILL_REGISTRY_ENABLED` | kernel.skills |
| `SKILL_SOURCE_ALLOWED_HOSTS` | kernel.skills |
| `SKILL_STORE_ROOT` | kernel.skills |
| `STORE_RETENTION_CLOSED_LIFECYCLE_DAYS` | kernel.storage |
| `STORE_RETENTION_CLOSED_SESSION_DAYS` | kernel.storage |
| `STORE_RETENTION_CLOSED_WORKSPACE_HOURS` | kernel.workspace |
| `STORE_RETENTION_MAX_LOGS_PER_TASK` | kernel.storage |
| `STORE_RETENTION_PROMPT_TEXT_DAYS` | kernel.storage |
| `STORE_RETENTION_PROXY_TASK_TOKEN_DAYS` | kernel.storage |
| `STORE_RETENTION_REVIEW_VIEW_DAYS` | reviewView |
| `STORE_RETENTION_SWEEP_INTERVAL_MS` | kernel.storage |
| `STORE_RETENTION_TERMINAL_TASK_DAYS` | kernel.storage |
| `STORE_RETENTION_WORKSPACE_DAYS` | kernel.workspace |
| `STORE_RETENTION_WORKSPACE_DELETES_PER_SWEEP` | kernel.workspace |
| `STORE_RETENTION_WORKSPACE_DELETE_PAUSE_MS` | kernel.workspace |
| `TASK_QUEUE_CONCURRENCY` | kernel.task |
| `TASK_QUEUE_PROJECT_CONCURRENCY` | kernel.task |
| `TASK_STORE` | kernel.storage |
| `WEBHOOK_INBOX_MAX_ATTEMPTS` | kernel.gitlab |
| `WEBHOOK_INBOX_POLL_INTERVAL_MS` | kernel.gitlab |
| `WEBHOOK_INBOX_RETRY_BASE_DELAY_MS` | kernel.gitlab |
| `WEBHOOK_INBOX_RETRY_MAX_DELAY_MS` | kernel.gitlab |
| `WORKSPACE_BUSY_MAX_WAIT_MINUTES` | kernel.workspace |
| `WORKSPACE_BUSY_RETRY_INITIAL_SECONDS` | kernel.workspace |
| `WORKSPACE_BUSY_RETRY_MAX_SECONDS` | kernel.workspace |
| `WORKSPACE_ROOT` | kernel.workspace |

## 配置

请参阅[使用 Compose 部署](deploy.md)和示例 `deploy/.env.example`。跨集群运行请参阅[接入外部 Substrate 控制面](./substrate-external)。

### 单项目任务并发

`TASK_QUEUE_CONCURRENCY` 控制每个 Server 进程的主队列并发，默认值是 1。需要为其他项目预留可用并发时，可在共用数据库的全部 Server 上统一设置正整数 `TASK_QUEUE_PROJECT_CONCURRENCY`。留空沿用原策略。例如，在隔离环境用两个并发名额、每项目最多一个做对照。先以相同流量核对小任务等待分布、失败率和项目隔离，再决定是否启用。

Docker 和 Substrate 按 GitLab 项目共用普通 Agent 任务和私有问答的并发上限。领取新任务时只统计同项目运行中的任务。终端、独立车道、浏览器和模型供应商的限制保持不变。项目满额时新任务继续排队，公开任务显示 `waitingReason=project_capacity`。智能问答默认仅提问者可见，可由提问者共享给 PR 查看者。等待名额不会消耗或重置 Docker 的一次授权重查机会。`processAfter` 表示按工作区重试间隔和随机偏移安排的下次检查时间，实际启动时间取决于届时是否有空位。

取消排队任务不占用名额。运行中的任务取消或进入其他终态后退出计数，执行器是否已退出需另查日志。认领超时后仍在恢复的任务继续计数。延迟回调无法重启已取消任务，也不能替已领取的任务切换执行端。

### 仅为一张草稿 MR 启用审批后修复 {#scoped-mr-implementation}

在 `SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE` 指向的私有文件中，可在 `review` 同级添加 `scopedMrImplementation`。默认关闭。开启后，Substrate 只为指定草稿 MR 执行 Codex 修复计划、计划修订和批准后的实施。项目 ID 和完整路径均须与主项目及 `additionalReviews` 中各项目不同。下例使用合成数据。

```json
{
  "scopedMrImplementation": {
    "project": { "id": 18, "pathWithNamespace": "example/sandbox" },
    "mergeRequestIid": 17,
    "sourceBranch": "test/draft-fix",
    "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "gitlabUserId": 7
  }
}
```

适用于主路由已配置 `review.model.provider` 为 `codex-native-oauth`、已启用 `review.allowMrFixPlan` 并固定 `review.approvedMrImplementation.images` 摘要的部署。确认计划和实施使用的检出镜像都支持相应任务的标准 Git 包。若设置了 `review.skillCheckoutImage`，两个阶段都使用该镜像。Server 需要目标项目的读取权限，通过已认证的接收端提供[限制大小的 Git 包](../../development/substrate-review-containers.md#bounded-source-preparation-opt-in)。Actor 不接收 GitLab 凭据、远端配置或 `glab` 授权。

`gitlabUserId` 填发起或修订计划并批准实施的用户数字 ID。GitLab 须确认 MR 开放且为草稿，源分支和目标分支均属于该项目。源分支名称和当前提交的 40 位小写 SHA 必须完全匹配。若分支、版本、用户或草稿状态不符，本次操作会停止。Worker 在推送前再次核对 GitLab，以批准人已有的授权发布已验证的候选提交。此授权不涵盖跳过计划的修复、Issue 任务、变基或提交整理。其他项目和 MR 保留原路由。

确认提交已发布、Actor 已回收后，只移除 `scopedMrImplementation` 并重启 Server。后续提交需另行授权。回退到旧版 Server 前也需移除此字段。
