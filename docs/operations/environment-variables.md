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

### Per-project task concurrency

`TASK_QUEUE_CONCURRENCY` controls the main queue on each server process and defaults to 1. To share available capacity across projects, optionally set `TASK_QUEUE_PROJECT_CONCURRENCY` to a positive integer on every server using the database. Leave it blank to keep the current policy. For example, test two worker slots with a limit of one per project. Compare small-task wait times, failures and project isolation under the same load before enabling this setting.

Docker and Substrate share one limit for ordinary agent tasks and private review questions in the same GitLab project. Each claim counts running tasks in that project. Terminal, background lane, browser and provider limits stay unchanged. When a project is full, new work remains queued. Public tasks show `waitingReason=project_capacity`. Review chat is private unless the owner shares the conversation with PR viewers. Waiting for a slot neither consumes nor renews the single Docker authorization retry. The next check in `processAfter` uses the workspace retry delays with jitter. The task can start once a slot is available.

Pending cancellations consume no slot. Once a running task reaches a terminal state it no longer counts, including after cancellation. Check runner logs separately for exit confirmation. An expired claim stays counted while its run is recovered. A delayed delivery cannot start a cancelled task or switch a claimed task to another backend.

### Substrate Actor cleanup

`SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE` optionally points to a private JSON file for recovery of Actor runs already persisted by this server. The file contains `address` (`host:port`), `atespace`, and absolute paths to a bearer `tokenFile` or a matching `certFile` and `keyFile`. Set `caFile` to use a private root CA. The Control API connection uses TLS. If a gateway address differs from the certificate name, set the optional `authority` to the exact DNS name. See [external Substrate setup and read-only check](./substrate-external). Use the same control plane and atespace that created the recorded runs. The identity needs permission to get and delete Actors in that atespace.

When omitted, the server leaves the Substrate recovery client closed. This option enables startup and periodic recovery of terminal or orphaned Actors.

`SUBSTRATE_ACTOR_JWT_ISSUER` enables the internal review input and result routes. Set it to the HTTPS origin configured on the Substrate identity provider. The server fetches signing keys from `/openid/v1/jwks` on that origin. Configure the review Actor egress gateway to inject a bearer Actor JWT with audience `dev-agent-substrate-run-v1`. Actors fetch their current run ID, fixed MR base and head, target branch, and prompt from `/internal/substrate/run/input`. The server verifies the Actor identity and current task claim before supplying inputs, and checks the Actor and head again before storing a result.

The review manager registers its run-scoped Ed25519 public key before starting Codex. Keep its private key on the manager's unshared filesystem. Each result request carries `X-Dev-Agent-Manager-Signature`, covering the run ID, Actor UID, and the request body's exact bytes. CI Agent accepts the first key bound to the run and requires its signature for every result.

### Substrate review trial

The private cleanup JSON can optionally include a `review` object. Removing the object stops new Substrate review admissions and keeps Actor cleanup active. Set `SUBSTRATE_ACTOR_JWT_ISSUER` when admitting review runs. The Control API identity must also be permitted to get and create ActorTemplates, create and resume Actors, and get and create Actor egress policies in the configured atespace.

| JSON field within `review` | Value |
| --- | --- |
| `project.id`, `project.pathWithNamespace` | Numeric GitLab project ID and its exact namespace path. Only this pair can use this dispatcher |
| `workerSelector` | Nonempty key/value labels selecting the trial WorkerPool |
| `resources.cpuMillicores`, `resources.memoryBytes` | Positive integer budget for the whole Actor |
| `images.codex`, `images.checkout`, `images.manager` | Three distinct, verified OCI references pinned by SHA-256 digest |
| `inFlightCodex` | Optional, time-limited approval for one exact old Codex image and ActorTemplate to finish a previously bound review waiting for Worker capacity |
| `reviewOrigin` | HTTPS origin reachable through the Actor egress gateway for intake and result callbacks |
| `playwright.image`, `playwright.codexImage` | Optional digest-pinned Playwright sidecar and Codex image built with the browser client target |
| `plannotator.image` | Optional digest-pinned `dev-agent-substrate-plannotator` image for the configured review project. Requires the Session mTLS router. Each authorized editor is isolated by user and plan revision with no checkout or external egress. Startup is bounded by 90 seconds, idle time by five minutes, and total lifetime by 30 minutes. A lost server process cannot resume the old editor. Reopen the archived plan after its lease expires. |
| `playwright.previewOrigin` | Exact HTTPS origin on a separate preview hostname, or Actor-local `http://127.0.0.1` with the preview port |
| `approvedIssueImplementation.playwright` | Optional signed-image deployment descriptor for approved Issue implementation. Set `image`, `codexImage`, `managerImage` and `previewOrigin` |
| `gitlabCredentialUri` | `ate-secret://` reference to the base64-encoded `username:token` for Git HTTPS Basic authentication. Use a token with `read_repository` scoped to the selected project |
| `model.provider` | `codex-native-oauth` resolves the task's existing scoped Codex OAuth credential and effective model. `openai-api-key-fixture` is available for isolated tests |
| `model.credentialUri` | `ate-secret://` reference to an isolated test key, required only for `openai-api-key-fixture` |
| `allowUpdatedReview` | Optional. Routes new Codex MR update reviews in the configured project to Substrate. Requires `codex-native-oauth` and a manager image that signs updated-review discussion verdicts |
| `changeNotice.checkoutImage`, `changeNotice.managerImage` | Optional digest-pinned profile runtime images for the selected project. Requires `codex-native-oauth` and a Coding Runner image that supports the fixed read-only project reference. The normal change-notice publisher still produces a Maintainer-reviewed draft |

The private deployment file can also include a top-level `additionalReviews` array (up to 64 entries). Omit it to retain the single-project deployment. Each entry independently specifies `project`, `reviewOrigin` (the same trusted intake), `workerSelector`, `resources`, `images`, `gitlabCredentialUri` and `model.provider`. Both primary and secondary reviews require `codex-native-oauth`. For direct checkout, provision a dedicated project-only GitLab read secret for each project. Do not alias secrets across tenants. Duplicate IDs, paths or read references reject startup. Optional `skillCheckoutImage` and `playwright` apply only to that entry. Only projects configured for the loopback preview on port 4173 can upload MR preview frames, checked by both project ID and full path. Secondary projects cannot set `playwright.preparedVueStore` or consume the primary project's package cache. For direct checkout update reviews set `allowUpdatedReview` and supply `indexImage`. Only ordinary Codex MR reviews use this secondary route. Review views and private questions from Docker views retain their own routes, as do fixes and public questions. Additional reviews have no native terminal by default. Before removing an entry, drain its tasks and check active leases. Removal affects future unpinned tasks only. Restore the exact entry and image pins to recover pinned work, without redirecting it to Docker.

For a review-only `additionalReviews` entry using `checkoutSource: "review-pack-v1"`, opt in to the larger budget only after pinning a checkout image that supports `--large-review` for every active checkout role. Specify `largeReviewScratch` as an existing empty private server directory with an absolute canonical path ending in `/ci-agent-review-packs`, mode 0700 and owned by the service. Keep at least 4 GiB free before starting a fetch. No host path enters the Actor. The budget allows a 512 MiB pack, 768 MiB estimated expansion and 64 MiB per object. Space checks are advisory and limits do not reserve disk. Credentials, indexes and secondary Session images cannot be combined with this path.

Drain the project's in-flight Actors before changing the budget. Remove `largeReviewScratch` and reload the deployment to return to the normal 64 MiB pack and 256 MiB checkout bounds. The same new image accepts both modes. The intake rejects a mismatched template or budget header and never switches to a direct repository fetch. The server prepares one large pack at a time. A busy response (429 with Retry-After 10) permits a single retry before transfer under the same deadline. A second busy response ends checkout. An abandoned scratch lease must be checked for a live owner before manual cleanup.

For intake-only checkout of an additional project, `checkoutSource: "review-pack-v1"` replaces `gitlabCredentialUri`. Pin a checkout image supporting that argument, including `skillCheckoutImage` when supplied. Omit `indexImage`. Updates default to off. To enable full MR reviews on updates, use an updated pack checkout image supporting `reviewMode: "updated"` and set `allowUpdatedReview: true`. The only supported optional browser preview is `http://127.0.0.1:4173`. This route admits only same-project MRs. The server needs its existing read access to this project. The Actor only receives intake access. See [bounded transfer limits](../development/substrate-review-containers.md#bounded-source-preparation-opt-in).

The additional dispatchers cover Codex MR assignment and `/review`, plus explicitly enabled updates. Each keeps its own signed review and index plans. OAuth, task environment and usage are scoped to the exact project. Plans, implementations, private questions, view generation, dependency scans and Claude retain their existing admission.

The profile ActorTemplate sets `CI_AGENT_CODEX_PROJECT_REFERENCE` for its Coding Runner and `CI_AGENT_PROJECT_REFERENCE_REPOSITORY_ORIGIN` for its read-only checkout. The configured GitLab origin supplies the latter.

The native OAuth mode requires a scoped Codex OAuth credential from the task admission gate and a resolved effective model. It allows HTTPS to the CI Agent intake and GitLab origins. CI Agent streams Responses requests at `/internal/substrate/model/v1/responses` after validating the Actor identity, live task claim, registered manager key, and frozen model binding. CI Agent holds and refreshes the OAuth credential. The Actor sees a placeholder header and the configured model and effort. The fixture mode adds a direct `api.openai.com` rule and refuses tasks with an existing model credential binding.

For rejected native Codex review requests, correlate the request ID with the server warning `Native Codex review authorization denied`. It includes a fixed reason and, only after a trusted binding is found, the task ID. Actor verification (`actor_invalid`), missing binding (`binding_unavailable`), lease changes (`lease_changed`), unavailable credentials (`credential_unavailable`), and OAuth renewal failures are separate stages. `oauth_refresh_rejected` means the token endpoint returned 400, 401 or 403. It does not establish that the account expired. The client still receives the generic local 401. An upstream model response uses its existing error envelope.

Configure `reviewOrigin` as the trusted HTTPS origin in front of the web service. Its Nginx configuration forwards explicitly listed Substrate paths to the server. Playwright evidence uses a separate signed `PUT /internal/substrate/runs/:runId/browser-artifacts` with a 1.5 MiB request limit. A compatible Manager can then upload one signed WebM, up to 8 MiB, via `PUT /internal/substrate/runs/:runId/browser-recording`. Forward this exact path with the raw `video/webm` body unchanged. Recording failure leaves the timeline and screenshots available. If a separate ingress terminates TLS, preserve the Actor's Authorization and Manager signature headers, and leave response buffering disabled for Responses.

Pilot enablement requires a verified manager image with manager-key result authorization and a verified Codex image configured for Substrate gVisor and the Responses gateway. CI Agent retains GitLab publication. The trial accepts assigned and slash-triggered Codex reviews for direct same-project MRs when the task needs no retained agent context or unsupported integrations. With `allowUpdatedReview`, the same project can run new-head updates. When incremental review is enabled, CI Agent uses the most recent successful review, exact Git commits, and saved code indexes from both heads. If that evidence is unavailable, it performs a full review on Substrate.

When `review.indexImage` is set, use a verified code-index workload image pinned by digest. An independent read-only Actor builds missing indexes for the current and last-reviewed commits. The review gateway must forward `GET /internal/substrate/review-index/input` and `PUT /internal/substrate/review-index/review-index-<run-hash>/result` with the Actor authorization header. Set the result request limit to 10 MiB.

Both native Codex review images ship pnpm 10.33.4. A repository's package manager version does not initiate a separate CLI download. This does not grant registry access or provision dependencies. Use an available offline store for frozen installs.

Set `review.playwright` only for a trial project that needs browser checks. This deployment setting only supplies the capability. An enabled visual verification rule must also match the merge request. Only then does its review template include the Playwright sidecar and pinned browser-enabled Codex image. Use a Codex Playwright build that supports the same project environment revision as the Manager. The sidecar confines navigation and requests to the configured origin. For a remote HTTPS preview, Substrate permits TLS passthrough only to the configured preview hostname and port. The preview server needs a certificate trusted by Chromium. Only Codex merge-request reviews use this sidecar and preview access. Claude reviews, plan tasks, and Profile change notices keep their existing templates.

For label-triggered direct Issue implementation, set the optional `review.approvedIssueImplementation.playwright.directManagerImage` to a verified Manager supporting direct Issue recording. It reuses the same local-only browser, independently of MR previews. Omitting this pin keeps direct implementations browser-free. Approved Issue recording never depends on this option.

For approved Issue implementations in the configured OAuth project, `review.approvedIssueImplementation.playwright` makes the task's own loopback app available to Playwright. Verify the `codex-playwright` and `playwright` receipts, and the `manager` receipt from a release that supports approved Issue recording. Set `codexImage`, `image` and `managerImage` to the corresponding immutable references. Retain the signed repository names `dev-agent-substrate-codex-playwright`, `dev-agent-substrate-playwright` and `dev-agent-substrate-manager` in an OCI mirror. Keep the standard approved implementation images in `approvedIssueImplementation.images`. Set `previewOrigin` to `http://127.0.0.1:4173` inside the Actor. Deploy the intake support before enabling this descriptor. To disable it, let active Issue implementations finish and remove the descriptor.

The active template identity includes image digests and runtime configuration. Let already started Actors return their results before changing the trial. Malformed review settings or a missing issuer fail startup. A task with an existing Substrate route requires its trial runtime to recover.

For a Codex-only image rollout, `inFlightCodex` accepts the old verified digest-pinned `image`, `templateUid`, `templateResourceVersion` (as a string), and UTC `expiresAt`. Before approving it, verify the old release receipt and inspect the complete ActorTemplate with the official `kubectl ate get actor-template` command. Record its UID and version from the same response and keep the complete spec with the private release evidence. The approval applies to a bound plain Codex OAuth review already waiting for Worker capacity and preserves its original egress policy. New tasks use `images.codex`. A different template during a pending start without a matching approval fails explicitly and the review can be rerun as a new task.

Remove the approval through the existing private configuration update and ensure running server processes see the new file. Restart after replacing a file mounted by inode. Use the existing cancellation path for immediate withdrawal. Keep approval updates and deletion or replacement of that template serialized with the cutover. Dev Agent sends a v1.0-compatible Resume request with only the Actor reference, including on Substrate v1.1.0.

A private `session` object enables the native terminal on the configured
Codex OAuth review project. Set `images.session` and `images.checkout` to
distinct approved SHA-256 OCI references. Set `routerOrigin` to the exact
HTTPS origin of the private Substrate router. `routerCaFile`, `routerCertFile`,
and `routerKeyFile` point to the server TLS trust and mTLS client identity
files. Only the CI Agent client's SPIFFE identity needs Actor ingress access.
`capabilityKeyFile` points to a stable 32-byte secret shared by CI Agent replicas.
Leave the `session` object absent until those files and both images are ready.

To enable terminals for completed Codex MR reviews in an additional project, configure the top-level `session` router and set `sessionImages: { session, checkout }` on its `review-pack-v1` entry. Pin two distinct image digests. The checkout image must support the Session audience at `/internal/substrate/session/checkout.pack`. Each project gets its own template, worker selector and resource limits. The terminal can reach only the intake host and receives no GitLab remote or `glab` grant. Checkouts are limited to a 64 MiB pack and 256 MiB expanded tree. The same project cannot also configure `largeReviewScratch`. Close active terminals and finish Actor cleanup before removing the entry or rolling back its images.

For the opted-in native Session runtime, the CI Agent ingress forwards the standard
exact paths `/internal/substrate/session/bootstrap`, `/internal/substrate/session/checkout`
and `/internal/substrate/session/model/v1/responses`. The last path streams model
output with buffering disabled. The separate exact GET path
`/internal/substrate/session/checkout.pack` requires an explicitly admitted
secondary project, a valid Session lease and current GitLab access. It streams
without caching and returns no source if access changes before delivery.
Fastify validates the Session Actor JWT before
supplying the sealed bootstrap or allowing model access. Browser attachments
continue to use the authenticated task terminal WebSocket. The CI Agent server
connects to the internal Substrate Actor router using mTLS.

See [deploying with Compose](deploy.md) and the
`deploy/.env.example`.

### Approve a fix for one draft MR {#scoped-mr-implementation}

The optional top-level `scopedMrImplementation` object in the private `SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE` routes one draft MR to Substrate for a Codex fix plan, revisions and implementation after approval. Omit the object to keep this route disabled. Use a separate project whose ID and path differ from the primary project and every entry in `additionalReviews`. This synthetic example shows the fields to add alongside `review`.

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

Use an existing deployment with `review.model.provider` set to `codex-native-oauth`, `review.allowMrFixPlan` enabled and `review.approvedMrImplementation.images` pinned. Verify that the active checkout images support standard packs for both planning and implementation. `review.skillCheckoutImage` overrides both checkout pins when present. The server needs read access to the selected project. It serves [bounded Git packs](../development/substrate-review-containers.md#bounded-source-preparation-opt-in) through the authenticated intake. The Actor has no GitLab credential, remote or `glab` grant.

Set `gitlabUserId` to the numeric ID of the user who requests or revises the plan and approves implementation. GitLab must confirm an open draft with both branches in the selected project. Match the source branch and its full 40-character lowercase SHA. A changed branch, revision, user or draft state stops the scoped operation. The Worker rechecks GitLab before pushing the verified candidate with the approver’s existing authorization. The grant excludes direct fixes, Issue tasks, rebases and commit reorganization. Other projects and MRs keep their existing routes.

After confirming publication and Actor cleanup, remove only `scopedMrImplementation` and restart the Server. A later head requires a fresh opt-in. Remove the field before rolling back to an older Server.

### Substrate Go symbol scan trial

The same private JSON file can include a `dependencyScan` object with an exact `project` (`id` and `pathWithNamespace`), `scanOrigin`, digest-pinned `image`, `workerSelector`, `resources` (`cpuMillicores` and `memoryBytes`) and `gitlabReadCredentialUri`. Supply a project-scoped GitLab `read_repository` credential and set `SUBSTRATE_ACTOR_JWT_ISSUER`. The scan has its own Actor JWT audience and ensures its pinned template via the same Control API identity. Removing `dependencyScan` stops new Go Actor admissions while the cleanup sweep remains available. See [Go dependency symbol scan](../development/substrate-dependency-scan) for the request and result contract.

A configured `dependencyScan` may include an optional `index` object with a digest-pinned `image` and its own resource limits for native TypeScript and mixed symbol indexing for that project. Go-only scans still use the configured Go image and resources.

### Substrate review view comparison

An optional `viewDiff` object enables on-demand comparison of saved revisions for one exact `project` (`id` and `pathWithNamespace`). Set `viewDiffOrigin`, the verified `view-diff` image digest, `workerSelector`, `resources` (`cpuMillicores` and `memoryBytes`), and `gitlabReadCredentialUri` for a project-scoped GitLab `read_repository` credential. The HTTPS `viewDiffOrigin` must use a different hostname from GitLab. Set `SUBSTRATE_ACTOR_JWT_ISSUER` for authenticated inputs and results.

The optional deployment field `review.playwright.preparedVueStore` defaults to false. Keep it disabled for older images. It permits a separate package-only producer for matched native Codex MR reviews with a loopback preview and the same project's durable Vue configuration. The producer has its own registry policy and template-specific cache identity. It does not receive the review prompt, model binding credentials, project variables or browser state. Enable only after verifying matching signed checkout, Manager, Playwright, Codex Playwright and durable Vue images with review cache support, and the consumer runtime. To roll back, drain active producers and consumers and remove the field before reverting images or server. Existing hover prewarm and ordinary review do not require it. The review store keeps the Actor install budget at most 300 seconds. The server allows an additional 60 seconds total for startup, the receipt and private Tag publication. With the hover worker enabled, a matching visual review may enqueue a package-only build on a cache miss even if the project disables review views. A review waits up to 365 seconds for a matching live producer and falls back to ordinary checkout when unavailable. Cancellation and lease checks still apply.

For an isolated Go hover cache pilot, set `viewHover.language` to `go` and supply `viewHover.durableGoCache.preparerDigest` as the 64-character SHA-256 of the approved preparation recipe. For persistent stores, verify the `vue-hover-durable` receipt published with Dev and Nightly releases. Use the Substrate add-on workflow for `go-hover-durable` or a missing Vue receipt. The regular `go-hover` and `vue-hover` roles are for ephemeral workloads. Use the digest-pinned `durable` target from the Go hover Dockerfile. The Control identity also needs permission to suspend the producer and get or create private Tags in its Atespace. The pilot publishes a ready Tag after a checked workspace receipt and durable checkpoint. Published Go hover borrows the Tag only for the same project, fixed GitLab refs, verified preparation and image digests, and package network configuration. The borrowing Actor rechecks the pinned dependency descriptors before reading the cache offline. Validate private Tag restoration and retirement before enabling a production project. For a Vue workspace running the image-pinned pnpm, set `viewHover.language` to `vue`, set the explicit package registry, and use `viewHover.durableVueCache.preparerDigest` with the Vue hover image's `durable` target. The Vue Actor validates the pinned pnpm workspace descriptors and uses a frozen offline install from the restored store.

For a mixed project, leave `viewHover.language` unset and supply `viewHover.mixed.goImage`, `vueImage`, and `vueRegistry`. Use `viewHover.image` for the bundled TypeScript Actor. All three images need distinct immutable digests. Go and Vue prepare dependencies in separate Actors. Published hover splits the same stored diff by language and merges the Actor results into the ordinary view. A lane failure marks its files unindexed. The optional mixed cache settings are `viewHover.mixed.durableGoCache` and `viewHover.mixed.durableVueCache`.

For Vue hover and loopback review dependency preparation, `vueRegistry` is the fallback default. pnpm honors the checked-out project's default and scoped registries. The configured HTTPS registry also defines which package hosts the preparation Actor may access. At the default HTTPS port, configuring `registry.npmjs.org` also allows `registry.npmmirror.com` and its download endpoint `cdn.npmmirror.com`. Configuring `registry.npmmirror.com` allows its CDN as well. Other deployments permit the configured registry host and port. Unapproved package hosts remain blocked.

A dedicated Playwright review producer uses the durable Vue image through its protected preparer entrypoint. It prepares only the head checkout's root `package.json` and `pnpm-lock.yaml` with lifecycle scripts disabled. An independent subdirectory lockfile cannot substitute for a missing root lockfile. Ordinary Vue hover continues to prepare both sides of the diff. Refresh the image and the preparation recipe digest together.

An optional `viewHover` object uses `viewHoverOrigin` and the same project, image, worker, resource and read-only credential fields. Set `language` to `go` for the Go hover image and Go-only published diffs. Its Actor warms modules before offline extraction, using the configured HTTPS `REVIEW_VIEW_HOVER_GOPROXY` and `REVIEW_VIEW_HOVER_GOSUMDB` settings. Private modules must be available through the approved proxy. The proxy and checksum service receive separate egress rules without a GitLab credential. Set `language` to `vue` with a digest-pinned Vue hover image and `vueRegistry` set to your approved HTTPS registry. This routes a published diff containing Vue or Vue and TypeScript to the pinned pnpm workspace and trusted Volar extractor. Enable this route for pnpm workspaces that use the bundled compiler without custom language-service plugins.

### Substrate WorkerPool observation

With a private `caFile`, client `certFile` and `keyFile` and no `tokenFile`,
the application reads the same snapshot over mutual TLS from the configured
Control host and port. Serve `GET /internal/worker-pool` there over HTTP/1.1
alongside gRPC over HTTP/2. Require the scoped client certificate. The server
certificate must cover `authority` when set, otherwise the configured hostname. Return HTTP 200 with at most
1 MiB of JSON within three seconds. Redirects and other unsuccessful responses
leave the observation unavailable. No bearer token is sent.

For token-file deployments, a trusted operator may atomically publish a read-only
`worker-pool.json` beside the control token. Keep the global Worker listing
credential outside the application. Supply the configured `atespace`, UTC
`observedAt`, one fixed `pool` (namespace, name, uid, desiredReplicas and
readyReplicas) and its `workers`. Each Worker provides name, uid, podUid,
node, native state and capacity, allocated and optionally reserved resources
in cpuMillicores, memoryBytes and actors. Refresh every minute. After two
minutes, the manager-only `GET /api/system/substrate/worker-pool` marks
the observation stale and withholds availability, assignments and stop keys.
Include the Worker's native `labels` for selector matching. The endpoint omits
labels from its output. Each `templates` entry gives the configured resource
request and the estimated additional `slots` on that Worker if only this template
is scheduled. These estimates share the same capacity and cannot be added.
Mismatched selectors return zero. Missing labels, stale or inconsistent data and
inactive Workers yield null. The raw `available.actors` counter describes only the
object limit. CPU and memory can run out first.

For multiple WorkerPools in the same namespace, retain the top-level `pool`
summary and add a `pools` array. Each entry supplies the native `name`, `uid`,
`desired` and `ready` counts. Every Worker must provide `pool` with the exact
name of its pool. Pool names and UIDs, Worker UIDs and Pod UIDs must be unique
within their respective lists. Keep the summary UID stable across observations.
The summary name is only a display label. The application compares each Actor
assignment to the native pool, shared namespace, Worker name and Pod UID before
showing it. Changing either the summary UID or member UID invalidates stop keys.
Single-pool observations can continue to omit both `pools` and each Worker's `pool`.

Managers with Reporter access can see linked project tasks. Developer access
is required to submit the exact observed `stopKey` as JSON to
`POST /api/system/substrate/worker-pool/stop`. A changed binding returns 409.
A 202 response acknowledges cancellation of that run or closure of the
specific session. The ordinary reaper releases the Actor asynchronously.
Other Actors sharing the Worker continue running.

For a matched review, the Worker checks the current GitLab base, start and head revisions, the review's active claim, and the exact template UID before consuming a ready package Tag. A prior completed preparation on the same MR generation and identical revisions may supply a valid Tag. A waiting review holds no Actor. It allows three seconds for queue scheduling, up to twenty seconds for a running matching producer to stage, and up to five minutes total while preparation is active. A missing, expired or unavailable package cache falls back to the ordinary isolated browser review. Prepared consumers never inherit the producer's package registry policy. An already reserved Actor keeps its original Tag and cannot switch templates on retry.
