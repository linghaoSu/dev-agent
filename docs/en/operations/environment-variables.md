# Deployment environment variable reference

Docker is the default backend. Configure the project scope, images and authentication separately for direct Substrate execution.

## Environment Variables

| Setting | Module |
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
| `CODING_AGENT_ADDONS` | kernel.runner |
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
| `SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE` | kernel.runner |
| `SUBSTRATE_ACTOR_JWT_ISSUER` | kernel.runner |
| `SUBSTRATE_EGRESS_ALLOWED_HOSTS` | kernel.runner |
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

## Configuration

See the Compose deployment guide and the example environment files.

### Per-project task concurrency

`TASK_QUEUE_CONCURRENCY` controls the main queue on each server process and defaults to 1. To share available capacity across projects, optionally set `TASK_QUEUE_PROJECT_CONCURRENCY` to a positive integer on every server using the database. Leave it blank to keep the current policy. For example, test two worker slots with a limit of one per project. Compare small-task wait times, failures and project isolation under the same load before enabling this setting.

Docker and Substrate share one limit for ordinary agent tasks and private review questions in the same GitLab project. Each claim counts running tasks in that project. Terminal, background lane, browser and provider limits stay unchanged. When a project is full, new work remains queued. Public tasks show `waitingReason=project_capacity`. Private questions stay visible only to their owners. Waiting for a slot neither consumes nor renews the single Docker authorization retry. The next check in `processAfter` uses the workspace retry delays with jitter. The task can start once a slot is available.

Pending cancellations consume no slot. Once a running task reaches a terminal state it no longer counts, including after cancellation. Check runner logs separately for exit confirmation. An expired claim stays counted while its run is recovered. A delayed delivery cannot start a cancelled task or switch a claimed task to another backend.

### Substrate project settings

A configured `dependencyScan` may include an optional `index` object with a digest-pinned `image` and its own resource limits for native TypeScript and mixed symbol indexing for that project. Go-only scans still use the configured Go image and resources.

The private Substrate `review.allowUpdatedReview` setting enables new Codex MR update reviews for the configured project. It requires `codex-native-oauth` and a manager image that signs updated-review discussion verdicts.

When `review.indexImage` is set, use a verified code-index workload image pinned by digest. An independent read-only Actor builds missing indexes for the current and last-reviewed commits. The review gateway must forward `GET /internal/substrate/review-index/input` and `PUT /internal/substrate/review-index/review-index-<run-hash>/result` with the Actor authorization header. Set the result request limit to 10 MiB.

The optional private `review.changeNotice` object selects verified checkout and manager image digests for native project change notices. Use native Codex OAuth and a Coding Runner built for the fixed read-only reference. Existing draft review by a Maintainer still applies.

The profile ActorTemplate sets `CI_AGENT_CODEX_PROJECT_REFERENCE` for its Coding Runner and `CI_AGENT_PROJECT_REFERENCE_REPOSITORY_ORIGIN` for its read-only checkout. The configured GitLab origin supplies the latter.

### Substrate review view comparison

An optional `viewDiff` object enables on-demand comparison of saved revisions for one exact `project` (`id` and `pathWithNamespace`). Set `viewDiffOrigin`, the verified `view-diff` image digest, `workerSelector`, `resources` (`cpuMillicores` and `memoryBytes`), and `gitlabReadCredentialUri` for a project-scoped GitLab `read_repository` credential. The HTTPS `viewDiffOrigin` must use a different hostname from GitLab. Set `SUBSTRATE_ACTOR_JWT_ISSUER` for authenticated inputs and results.

For an isolated Go hover cache pilot, set `viewHover.language` to `go` and supply `viewHover.durableGoCache.preparerDigest` as the 64-character SHA-256 of the approved preparation recipe. For persistent stores, verify the `vue-hover-durable` receipt published with Dev and Nightly releases. Use the Substrate add-on workflow for `go-hover-durable` or a missing Vue receipt. The regular `go-hover` and `vue-hover` roles are for ephemeral workloads. Use the digest-pinned `durable` target from the Go hover Dockerfile. The Control identity also needs permission to suspend the producer and get or create private Tags in its Atespace. The pilot publishes a ready Tag after a checked workspace receipt and durable checkpoint. Published Go hover borrows the Tag only for the same project, fixed GitLab refs, verified preparation and image digests, and package network configuration. The borrowing Actor rechecks the pinned dependency descriptors before reading the cache offline. Validate private Tag restoration and retirement before enabling a production project. For a Vue workspace running the image-pinned pnpm, set `viewHover.language` to `vue`, set the explicit package registry, and use `viewHover.durableVueCache.preparerDigest` with the Vue hover image's `durable` target. The Vue Actor validates the pinned pnpm workspace descriptors and uses a frozen offline install from the restored store.

For a mixed project, leave `viewHover.language` unset and supply `viewHover.mixed.goImage`, `vueImage`, and `vueRegistry`. Use `viewHover.image` for the bundled TypeScript Actor. All three images need distinct immutable digests. Go and Vue prepare dependencies in separate Actors. Published hover splits the same stored diff by language and merges the Actor results into the ordinary view. A lane failure marks its files unindexed. The optional mixed cache settings are `viewHover.mixed.durableGoCache` and `viewHover.mixed.durableVueCache`.

For Vue hover and loopback review dependency preparation, `vueRegistry` is the fallback default. pnpm honors the checked-out project's default and scoped registries. The configured HTTPS registry also defines which package hosts the preparation Actor may access. At the default HTTPS port, configuring `registry.npmjs.org` also allows `registry.npmmirror.com` and its download endpoint `cdn.npmmirror.com`. Configuring `registry.npmmirror.com` allows its CDN as well. Other deployments permit the configured registry host and port. Unapproved package hosts remain blocked.

An optional `viewHover` object uses `viewHoverOrigin` and the same project, image, worker, resource and read-only credential fields. Set `language` to `go` for the Go hover image and Go-only published diffs. Its Actor warms modules before offline extraction, using the configured HTTPS `REVIEW_VIEW_HOVER_GOPROXY` and `REVIEW_VIEW_HOVER_GOSUMDB` settings. Private modules must be available through the approved proxy. The proxy and checksum service receive separate egress rules without a GitLab credential. Set `language` to `vue` with a digest-pinned Vue hover image and `vueRegistry` set to your approved HTTPS registry. This routes a published diff containing Vue or Vue and TypeScript to the pinned pnpm workspace and trusted Volar extractor. Enable this route for pnpm workspaces that use the bundled compiler without custom language-service plugins.
