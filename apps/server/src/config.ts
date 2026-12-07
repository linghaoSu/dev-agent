import path from "node:path";
import { COMPONENT_DOCS_DEFAULTS, DEFAULT_LOOKUP_CONFIG, parseComponentDocsSources, type ComponentDocsOptions, type LookupConfig } from "./review-view-config.ts";
import { DEFAULT_TRIVIA_EXTENSIONS, DEFAULT_TRIVIA_MAX_CHANGED_LINES, DEFAULT_TRIVIA_MAX_FILE_BYTES, type AgentName } from "@ci-agent/shared";
import type { MergeRequestReviewTriggerField } from "@ci-agent/gitlab";
import type { RunnerBackend } from "@ci-agent/runner";

import { DEFAULT_CREDENTIALS_ROOT } from "./credential-dirs.ts";
import { isReservedRunnerEnvKey } from "./integration-params.ts";
import { AUTH_CONFIGURABLE_AGENTS, type AuthConfigurableAgent } from "./credential-storage.ts";
import { DEFAULT_SKILL_NPM_REGISTRY } from "./skills/store.ts";
import { DEFAULT_TRANSACTION_RETRY_POLICY, type TransactionRetryPolicy } from "./transaction-retry.ts";
import { DEFAULT_AGENT_GIT_USER_EMAIL, DEFAULT_AGENT_GIT_USER_NAME } from "./agent-git-identity.ts";
import { DEFAULT_WEBHOOK_INBOX_CONFIG, type WebhookInboxConfig } from "./webhook-inbox.ts";

export interface AppConfig {
  port: number;
  publicBaseUrl: string;
  /** `loadConfig` always fills this; optional only for hand-built test configs. */
  docsUrl?: string;
  gitlabUrl: string;
  gitlabToken: string;
  gitlabOAuthClientId?: string;
  gitlabOAuthClientSecret?: string;
  gitlabUserTokenEncryptionKey?: string;
  /** Console session cookie lifetime; `loadConfig` always fills it, optional only for hand-built configs in tests. */
  gitlabUserSessionMaxAgeSeconds?: number;
  webhookSecret?: string;
  botUsername: string;
  agentGitUserName: string;
  agentGitUserEmail: string;
  agentGitCoAuthorPolicy?: "required" | "forbid";
  ignoredUsers: string[];
  mergeRequestReviewTrigger?: MergeRequestReviewTriggerField;
  autoAssignBotReviewer?: boolean;
  autoAssignBotReviewerProjects?: string[];
  mrAutoFixEnabled: boolean;
  /**
   * `ISSUE_IMPLEMENTATION_BOT_REVIEWER_ENABLED`: an Issue implementation's Draft
   * MR is opened with the bot as reviewer, so the ordinary "bot assigned as
   * reviewer" webhook path reviews it. Off by default.
   */
  issueImplementationBotReviewerEnabled?: boolean;
  /**
   * @deprecated 由 system 层 RunPreference 取代（#82 P1b-2）。只作为
   * 无任何偏好行时的回落值，仍有读者，故暂不删除。
   */
  autoFixDecisionAgent?: AgentName;
  mrAutoFixDebounceMs?: number;
  defaultAgent: AgentName;
  /**
   * Pattern-based secret fallback on stored task text. Absent = ON.
   *
   * Do not read this field directly — it is interpreted in exactly one place,
   * `patternRedactionEnabled` in `credential-redaction.ts`.
   */
  secretPatternRedactionEnabled?: boolean;
  runnerImage: string;
  /**
   * Optional per-agent overrides for `runnerImage`. Only set when a deployment
   * genuinely ships separate images per agent; otherwise every runner reports
   * the single shared `runnerImage`.
   */
  runnerImages?: Partial<Record<AgentName, string>>;
  /**
   * Per-agent CLI versions injected by the deployment that built the image
   * (CODEX_CLI_VERSION / CLAUDE_CLI_VERSION / OPENCODE_CLI_VERSION /
   * CURSOR_CLI_VERSION). Absent
   * entries surface as null rather than being inferred from the image tag.
   */
  runnerVersions?: Partial<Record<AgentName, string>>;
  redisUrl?: string;
  taskQueueConcurrency?: number;
  workspaceRoot: string;
  defaultBranch: string;
  /** Docker remains the default; AX is explicitly configured. */
  runnerBackend?: RunnerBackend;
  /**
   * consolidation-plan-2026-11 2.9 rollout: the projects whose agent tasks are to run on AX while the main backend
   * stays docker, from the operator variable RUNNER_AX_PROJECTS (settings key runner.axProjects). Each entry is a
   * project id ("123") or a path with namespace ("group/project"), trimmed, empty entries dropped. loadConfig sets it
   * only when the list is non-empty (read it as `config.axProjects ?? []`); it is only accepted with RUNNER_BACKEND=docker
   * and always comes with `ax`.
   * Read by the routing (2.9 R2a); until then a non-empty list only loads and checks the AX backend at startup.
   */
  axProjects?: readonly string[];
  /** Opt-in for new native Codex Tasks; existing Compose launches are unchanged. */
  taskControl?: { codexModel: string };
  ax?: {
    address: string;
    guestAddress: string;
    /** Controlled tasks independently verify the actual Actor and immutable template. */
    substrateAddress?: string;
    substrateInsecure?: boolean;
    substrateCaFile?: string;
    substrateTokenFile?: string;
    substrateAuthority?: string;
    /** Enable only after the entire strict-stop protocol chain is verified. */
    backendStopEnabled?: boolean;
    /** Applies to the control plane, and to the Guest channel only in isolated-network mode. */
    insecure: boolean;
    /**
     * How the Guest router channel is authorized. The router's ingress accepts
     * any caller and routes by the forgeable `ate-target-actor` header, so the
     * channel must carry a client certificate the router verifies (`mtls`), or
     * the deployment must explicitly rely on network isolation. Always set by
     * loadConfig for RUNNER_BACKEND=ax; optional only for hand-built configs.
     */
    guestAuth?: AxGuestAuth;
    /** Optional TLS identity for the control-plane channel (not enforced). */
    controlTls?: AxTlsIdentity;
    atespace: string;
    image: string;
    /** New business Task placement; auth probes and Sessions use their own routes. */
    workerOptIn?: string;
    /** New user Session placement; never inherited from business Tasks or auth probes. */
    sessionWorkerOptIn?: string;
    /** Explicit old image for retained Session checkpoints written before image pins. */
    sessionLegacyImage?: string;
    timeoutMs: number;
    /** Optional credential-free CONNECT gateway, forwarded only to AX agents. */
    httpProxy?: string;
    socksProxyFile?: string;
    /** Same shape as the AX client's task resources (`AxTask["spec"]["resources"]`). */
    resources?: {
      requests?: { cpu?: string; memory?: string };
      limits?: { cpu?: string; memory?: string };
    };
  };
  databaseUrl?: string;
  retention?: StoredStateRetentionConfig;
  /** Backoff for Serializable transactions that abort with P2034 / 40001 / 40P01. */
  transactionRetry?: TransactionRetryPolicy;
  /** Deferred replay of webhooks whose transaction retries ran out. */
  webhookInbox?: WebhookInboxConfig;
  credentialOwnerSweep?: CredentialOwnerSweepConfig;
  codexHome?: string;
  codexHomeHost?: string;
  credentialsRoot?: string;
  credentialsRootHost?: string;
  claudeConfigDir?: string;
  claudeConfigHost?: string;
  opencodeConfigDir?: string;
  opencodeConfigHost?: string;
  cursorConfigDir?: string;
  cursorConfigHost?: string;
  codexExecutable?: string;
  codexExecutableHost?: string;
  claudeExecutable?: string;
  claudeExecutableHost?: string;
  opencodeExecutable?: string;
  opencodeExecutableHost?: string;
  cursorExecutable?: string;
  cursorExecutableHost?: string;
  pnpmStoreHost?: string;
  pnpmStoreDir?: string;
  /**
   * Interactive credential login (#82 P2-9). Both optional so the 30-odd
   * hand-written `AppConfig` literals across apps/tests/packages keep
   * compiling; the defaults live at the consumption points via `??`, not in
   * the type.
   */
  interactiveLoginTimeoutMs?: number;
  /** Per-agent login argv override (`INTERACTIVE_LOGIN_COMMAND_<AGENT>`, space separated). */
  interactiveLoginCommands?: Partial<Record<AuthConfigurableAgent, string[]>>;
  runnerDockerNetwork?: string;
  /** Deployment-owned origin policy. An unlisted project keeps its existing browser path. */
  playwrightBrowser?: { proxyUrl: string; projectOrigins: Record<string, string[]> };
  seleniumRemoteUrl?: string;
  seleniumPreviewUrl?: string;
  seleniumVideoDir?: string;
  seleniumOpenWaitMs?: number;
  browserArtifactRoot?: string;
  /** Design-source artifact store root (registry.json + blobs/). */
  artifactRoot?: string;
  artifactConnectTimeoutMs?: number;
  artifactSyncTimeoutMs?: number;
  artifactAllowHttp?: boolean;
  /** GitLab usernames allowed to register and sync global artifact sources. */
  artifactManagerUsers?: string[];
  /**
   * Skill package registry (prompt-skill-separation stage 3). On by default at
   * `DEFAULT_SKILL_STORE_ROOT`; absent only when `SKILL_REGISTRY_ENABLED=0`.
   * Admins (`agentAuthManagerUsers`) register global packages and may delist
   * any package; everyone signed in may register personal packages.
   */
  skillStoreRoot?: string;
  /** Allow admins to register `dir` sources that read the server filesystem. */
  skillDirSourcesEnabled?: boolean;
  /** Extra git hosts skill packages may be fetched from; the GitLab host is always allowed. */
  skillSourceAllowedHosts?: string[];
  /** Registry npm skill packages are fetched from; defaults to the npm mirror the images use. */
  skillNpmRegistry?: string;
  /** GitLab usernames allowed to manage runner agent credentials from the console. */
  agentAuthManagerUsers?: string[];
  /**
   * Server-only directory for upstream provider credentials (GitHub Copilot
   * token, proxy token, provider selection). Deliberately NOT a runner mount —
   * runners only ever see the proxy token, never the GitHub token.
   */
  providerAuthDir?: string;
  /**
   * Deployment-scoped pseudo-key the runner CLIs present to the provider
   * proxy. Resolved at startup from providerAuthDir; absent in tests that
   * don't exercise the proxy.
   */
  providerProxyToken?: string;
  /**
   * Transitional switch (#82 P3-5): does the deployment-wide static
   * `proxy-token` still work? Default on. Turning it off both stops
   * /proxy/copilot from accepting it AND withholds it from launch config, so
   * copilot tasks degrade to the native route with a recorded
   * `proxy_token_unavailable` instead of 401-ing on every inference call.
   * Removed together with the static token in P4-3.
   */
  providerProxyLegacyToken?: boolean;
  /**
   * consolidation-plan-2026-11 2.8 N1: the SOCKS5 proxy the server's own model-upstream requests go through (outbound-http.ts),
   * from SERVER_EGRESS_PROXY (settings key gateway.serverEgressProxy; host and port only, never credentials) and the private
   * file SERVER_EGRESS_PROXY_AUTH_FILE (gateway.serverEgressProxyAuthFile, one `username:password` line). Only present when set.
   */
  serverEgressProxy?: { url: string; authFile?: string };
  artifactSweepIntervalMs?: number;
  browserRecordingEnabled?: boolean;
  /**
   * Env key prefixes that mark integration parameters in runner env and in
   * issue / MR descriptions (`INTEGRATION_PARAM_PREFIXES`). Empty disables
   * detection and redaction.
   */
  integrationParamPrefixes?: string[];
  /**
   * Integration parameters passed to every runner task (`INTEGRATION_PARAMS`,
   * a JSON object). Every key must match an entry in `integrationParamPrefixes`.
   */
  integrationParams?: Record<string, string>;
  codegraphInstallEnabled?: boolean;
  codegraphInitEnabled?: boolean;
  plannotatorExecutable?: string;
  plannotatorArtifactDir?: string;
  plannotatorMode?: "remote" | "local";
  /**
   * MR review view (docs/design/review-view-design.md §2.1, §3.1). Optional so
   * hand-built test configs keep compiling; absent means
   * `DEFAULT_REVIEW_VIEW_CONFIG`, i.e. enabled. Read it through
   * `reviewViewConfig()`.
   */
  reviewView?: ReviewViewConfig;
  /**
   * §18.8 hover types and new diagnostics, computed beside the agent at the
   * MR_REVIEW_VIEW prepare stage. Optional like `reviewView`; absent means
   * off (hand-built configs have no runner to compute it with). Read it
   * through `reviewViewHoverConfig()`.
   */
  reviewViewHover?: ReviewViewHoverConfig;
  /**
   * project-profile-design §2.2.2: the in-process scheduler that enqueues each
   * project's daily `PROFILE_HARVEST`. Optional so hand-written `AppConfig`
   * literals keep compiling; absent = on, every 10 minutes.
   */
  profileHarvest?: ProfileHarvestSchedulerConfig;
  /**
   * project-profile-design §2.5.1–§2.5.3: the dependency scan. Optional so
   * hand-written `AppConfig` literals keep compiling; absent = defaults.
   */
  profileDependency?: ProfileDependencyConfig;
  /** `PROFILE_NOTICE_TOKEN_BUDGET` (§2.5.10), default 800. */
  profileNoticeTokenBudget?: number;
  /** `PROFILE_NOTICE_MONTHLY_LIMIT` (§2.5.8): automatic drafts per project and month, default 20. */
  profileNoticeMonthlyLimit?: number;
  /**
   * How a task that finds its MR / workspace lease busy waits for it. Optional
   * so hand-built test configs keep compiling; absent means
   * `DEFAULT_WORKSPACE_BUSY_CONFIG`. Read it through `workspaceBusyConfig()`.
   */
  workspaceBusy?: WorkspaceBusyConfig;
  /**
   * §19.6.2 incremental re-review. Optional so hand-built test configs keep
   * compiling; absent means `DEFAULT_REVIEW_INCREMENTAL_CONFIG` (off). Read it
   * through `reviewIncrementalConfig()`.
   */
  reviewIncremental?: ReviewIncrementalConfig;
}

/** §19.6.2: an `MR_UPDATED_REVIEW` reviews only what changed since the last completed review, plus its direct callers. */
export interface ReviewIncrementalConfig {
  /** `REVIEW_INCREMENTAL_ENABLED`, default false: off until an offline replay shows the recall holds. */
  enabled: boolean;
  /** `REVIEW_INCREMENTAL_MAX_CHANGED_RATIO`, default 0.3: above this share of the MR's changed lines, review it all. */
  maxChangedRatio: number;
  /** `REVIEW_INCREMENTAL_FULL_EVERY`, default 5: after this many incremental reviews in a row, one full review. */
  fullEvery: number;
  /** `REVIEW_INCREMENTAL_AFFECTED_MAX_FILES`, default 30: caller files listed for the agent at most. */
  affectedMaxFiles: number;
}

export const DEFAULT_REVIEW_INCREMENTAL_CONFIG: ReviewIncrementalConfig = {
  enabled: false,
  maxChangedRatio: 0.3,
  fullEvery: 5,
  affectedMaxFiles: 30,
};

export function reviewIncrementalConfig(config: Pick<AppConfig, "reviewIncremental">): ReviewIncrementalConfig {
  return config.reviewIncremental ?? DEFAULT_REVIEW_INCREMENTAL_CONFIG;
}

export interface WorkspaceBusyConfig {
  /**
   * `WORKSPACE_BUSY_RETRY_INITIAL_SECONDS`: delay before the first retry; each
   * later retry doubles it (with ±20% jitter) up to `retryMaxMs`.
   */
  retryInitialMs: number;
  /** `WORKSPACE_BUSY_RETRY_MAX_SECONDS`: the cap on one retry delay. */
  retryMaxMs: number;
  /**
   * `WORKSPACE_BUSY_MAX_WAIT_MINUTES`: total wait after which the task fails
   * with a reason naming the holder instead of queueing again. 0 never gives up.
   */
  maxWaitMs: number;
}

export const DEFAULT_WORKSPACE_BUSY_CONFIG: WorkspaceBusyConfig = {
  retryInitialMs: 2_000,
  retryMaxMs: 30_000,
  maxWaitMs: 60 * 60_000,
};

export function workspaceBusyConfig(config: Pick<AppConfig, "workspaceBusy">): WorkspaceBusyConfig {
  return config.workspaceBusy ?? DEFAULT_WORKSPACE_BUSY_CONFIG;
}

export interface ReviewViewConfig {
  /**
   * `REVIEW_VIEW_ENABLED`, default true: the deployment-wide master switch,
   * kept for emergencies. Since §14 a project also has to opt in.
   */
  enabled: boolean;
  /**
   * `REVIEW_VIEW_DISABLED_PROJECTS`: project ids or paths, same notation as
   * `AUTO_ASSIGN_BOT_REVIEWER_PROJECTS`. An operator override: wins over the
   * project's own console switch.
   */
  disabledProjects: string[];
  /**
   * `REVIEW_VIEW_BATCH_MAX_CHANGED_LINES` (§13.1): non-generated added +
   * deleted lines one organizing round may take; larger MRs are batched (S2).
   */
  batchMaxChangedLines: number;
  /** `REVIEW_VIEW_BATCH_MAX_FILES` (§13.1): non-generated files one organizing round may take. */
  batchMaxFiles: number;
  /**
   * `REVIEW_VIEW_INLINE_DIFF_LINES` (§13.4): above this many diff lines in
   * total, `GET /api/review-views/:id` leaves hunk lines out and the console
   * loads them per file.
   */
  inlineDiffLines: number;
  /** `REVIEW_VIEW_MAX_FILE_LINES`: a single file's diff is truncated past this many lines. */
  maxFileLines: number;
  /** `REVIEW_VIEW_GENERATED_GLOBS`: extra paths treated as generated (static tier). */
  generatedGlobs: string[];
  /**
   * `REVIEW_VIEW_TRIVIA_MAX_CHANGED_LINES` (§13.9): at most this many real
   * changed lines left once whitespace / format / moved / wrap explain the
   * rest, and the view says the MR is mostly formatting or moves.
   */
  triviaMaxChangedLines: number;
  /**
   * `REVIEW_VIEW_TRIVIA_EXTENSIONS` (§13.3「判定原则」): file types judged for
   * whitespace / format / moved / wrap; others get no mark and withhold the
   * MR-wide hint. JSON array or comma-separated, e.g. `.ts,.tsx,.json`.
   */
  triviaExtensions: readonly string[];
  /**
   * `REVIEW_VIEW_TRIVIA_MAX_FILE_BYTES` (§13.3 table): YAML and Vue files are
   * read whole to be judged; a larger one gets no trivia.
   */
  triviaMaxFileBytes: number;
  /** `REVIEW_VIEW_INCREMENTAL_ENABLED` (§16.3): reorganize only what changed since the last READY view. */
  incrementalEnabled: boolean;
  /**
   * `REVIEW_VIEW_INCREMENTAL_MAX_CHANGED_RATIO` (§16.3): above this share of
   * non-generated hunks to organize again, the view is recomputed in full.
   */
  incrementalMaxChangedRatio: number;
  /**
   * `REVIEW_VIEW_SMALL_MAX_CHANGED_LINES` / `REVIEW_VIEW_SMALL_MAX_HUNKS`
   * (§15.1.1): a merge request whose non-generated part stays within both is
   * laid out diff-first. Either set to 0 turns the diff layout off.
   */
  smallMaxChangedLines: number;
  smallMaxHunks: number;
  /** `REVIEW_VIEW_BLOB_MAX_BYTES` (§15.1.4): largest binary image the blob route streams. */
  blobMaxBytes: number;
  /**
   * `REVIEW_VIEW_GROUP_CONCURRENCY` (§17.2): how many group rounds of one
   * batched view run at the same time. 1 runs them one after another.
   */
  groupConcurrency: number;
}

/** §18.8 / §18.8.5: hover index computation and its dependency cache. */
export interface ReviewViewHoverConfig {
  /** `REVIEW_VIEW_HOVER_ENABLED`, default true. */
  enabled: boolean;
  /** `REVIEW_VIEW_HOVER_TIMEOUT_MS` (§18.8.5): the whole step's budget per view, default 60 s. */
  timeoutMs: number;
  /**
   * `REVIEW_VIEW_HOVER_INSTALL_TIMEOUT_MS`: a cold dependency install may
   * outlive the budget to warm the cache for the next view (§18.8.8 risk 3);
   * it is killed after this long. Default 10 min.
   */
  installTimeoutMs: number;
  /**
   * `REVIEW_VIEW_HOVER_BACKFILL_TIMEOUT_MS` (§18.8.5): when `timeoutMs` runs
   * out the same run keeps going in the background and writes its index into
   * the view once ready; this caps the whole run, counted from its start, and
   * is the only time limit on how much gets hovered (full coverage). Default
   * 30 min; never below `timeoutMs`.
   */
  backfillTimeoutMs: number;
  /**
   * `REVIEW_VIEW_HOVER_ROOT`: scratch checkouts (`work/`) and the dependency
   * cache (`cache/`). Must be the same path on the host and in the server
   * container, like `WORKSPACE_ROOT`; default `<WORKSPACE_ROOT>/.review-view-hover`.
   */
  root: string;
  /**
   * `REVIEW_VIEW_HOVER_CACHE_MAX_BYTES` (§18.8.8 decision 3): cap of the
   * node_modules cache and the Go caches together (§18.8.11), least recently
   * used units evicted first. Default 20 GiB.
   */
  cacheMaxBytes: number;
  /**
   * `REVIEW_VIEW_HOVER_MIN_FREE_PERCENT`: below this share of free space on
   * the cache's filesystem, the cache is shrunk and no install runs. Default 15,
   * the same watermark as `DEPLOY_DISK_MIN_FREE_PERCENT`.
   */
  minFreePercent: number;
  /**
   * `REVIEW_VIEW_HOVER_MAX_TOKENS_PER_FILE` (§18.8.3), default 50 000: a guard
   * against pathological (generated, minified) files, not the usual limit —
   * a token costs about 240–330 JSON bytes and 1.5–2 ms to hover, so 50 000
   * is roughly 15 MB and under two minutes; `maxIndexBytes` decides the rest.
   */
  maxTokensPerFile: number;
  /**
   * `REVIEW_VIEW_HOVER_FULL_FILE_MAX_LINES` (§18.8.17), default 5000: a changed
   * file up to this many lines gets types on every line (the unchanged ones
   * last); a longer one on its diff lines only. 0 turns whole-file coverage off.
   */
  fullFileMaxLines: number;
  /**
   * `REVIEW_VIEW_HOVER_CONCURRENCY` (§18.8.5): `MR_REVIEW_VIEW_HOVER` tasks
   * run in a queue lane of their own, this many at once, apart from
   * `TASK_QUEUE_CONCURRENCY` — a 30-minute type run never holds up a review.
   * Default 2.
   */
  concurrency: number;
  /**
   * `REVIEW_VIEW_HOVER_MAX_INDEX_BYTES` (§18.8.3), default 40 MB (20 MB
   * before §18.8.17 added the unchanged lines, which go first past it). Files
   * are stored and served one row each, so this only bounds a view's storage;
   * 5 MB dropped whole Go test files (5000 tokens plus their symbols) on
   * ordinary MRs.
   */
  maxIndexBytes: number;
  /**
   * `REVIEW_VIEW_HOVER_MAX_SNIPPET_BYTES` (§18.8.14), default 512 KB: all of a
   * view's dependency declaration snippets together; snippets past it are not
   * stored and their peek falls back to the signature. They also count toward
   * `maxIndexBytes`, and go first when the index is over it.
   */
  maxSnippetBytes: number;
  /**
   * `REVIEW_VIEW_HOVER_REFERENCES_BUDGET_MS` (§18.8.18), default 30 s: the
   * extractors' references pass, after the hovers, on its own clock; 0 turns
   * it off (the 「引用」 tab then has only the code index's answers).
   */
  referencesBudgetMs: number;
  /** `REVIEW_VIEW_HOVER_MAX_REFERENCE_SYMBOLS` (§18.8.18): definitions looked up per run, default 400. */
  maxReferenceSymbols: number;
  /** `REVIEW_VIEW_HOVER_MAX_REFERENCES_PER_SYMBOL` (§18.8.18): places stored per definition, default 100 (the total is kept). */
  maxReferencesPerSymbol: number;
  /**
   * `REVIEW_VIEW_HOVER_MAX_REFERENCE_BYTES` (§18.8.18), default 2 MB: all of a
   * view's stored references; they also count toward `maxIndexBytes` and go
   * first when the index is over it.
   */
  maxReferenceBytes: number;
  /** `REVIEW_VIEW_HOVER_MAX_REFERENCE_PACKAGES` (§18.8.18): Go packages loaded to search, default 200. */
  maxReferencePackages: number;
  /** `REVIEW_VIEW_HOVER_GOPROXY` (§18.8.11): GOPROXY of the Go download step, default `https://proxy.golang.org,direct`. */
  goProxy: string;
  /**
   * `REVIEW_VIEW_HOVER_GOPRIVATE` (§18.8.11): modules fetched directly, without
   * proxy or checksum database. When it covers `GITLAB_URL`'s host, the
   * download step gets a `.netrc` with the bot's token. Default `gitlab.com`; `off` for none.
   */
  goPrivate: string;
  /** `REVIEW_VIEW_HOVER_GOSUMDB` (§18.8.11): empty keeps Go's default (`sum.golang.org`). */
  goSumDb: string;
  /**
   * `REVIEW_VIEW_CODE_INDEX_ENABLED` (§18.5), default true: the hover task
   * (its pre-warm too) also builds the head's code index — symbols, call
   * edges, routes — of TS / Vue projects, after the dependency install, into
   * `<root>/code-index/<projectId>/<headSha>.json.gz`. Off with hover types.
   */
  codeIndexEnabled: boolean;
  /** `REVIEW_VIEW_CODE_INDEX_TIMEOUT_MS` (§18.5): one build's limit, default 5 min (a cold build of sample-console takes about 20 s). */
  codeIndexTimeoutMs: number;
  /** `REVIEW_VIEW_CODE_INDEX_MAX_BYTES` (§18.5): cap of all index files, least recently used dropped first; default 2 GiB. */
  codeIndexMaxBytes: number;
  /**
   * §18.8.19 the definition peek's on-demand lookups (`REVIEW_VIEW_ONDEMAND_*`):
   * long-lived runner containers answering hovers and references in whole
   * files. Off with hover types.
   */
  lookup: LookupConfig;
  /**
   * §18.8.21 component documentation from llms.txt (`REVIEW_VIEW_COMPONENT_DOCS_*`):
   * `ENABLED` (default true), `SOURCES` (`pkg=url` pairs, `@scope/*` allowed;
   * the deployment's trusted documentation sites), `HOMEPAGE` (also try a
   * package's `homepage`, default true), `TIMEOUT_MS` (default 20 s per view),
   * `TTL_MS` (online documents kept, default 24 h).
   */
  componentDocs: ComponentDocsOptions;
}

export const DEFAULT_REVIEW_VIEW_HOVER_TIMEOUT_MS = 60_000;

export interface ProfileHarvestSchedulerConfig {
  /** `PROFILE_HARVEST_SCHEDULER_ENABLED`, default true. Off stops automatic runs; 「立即收集」 still works. */
  schedulerEnabled: boolean;
  /** `PROFILE_HARVEST_INTERVAL_MS`, default 600000 (10 minutes). */
  intervalMs: number;
  /** §2.2.12 `PROFILE_BACKFILL_DEFAULT_BUDGET`, default 2 000 000: a backfill's budget when the estimate gives nothing larger. */
  backfillDefaultBudget?: number;
  /** §2.2.12 `PROFILE_BACKFILL_MAX_BUDGET`, default 20 000 000: one project's backfill budget, top-ups included. */
  backfillMaxBudget?: number;
  /** §2.2.12 `PROFILE_BACKFILL_BATCH_GAP_MS`, default 60000: the pause between two backfill batches. */
  backfillBatchGapMs?: number;
}

export const DEFAULT_PROFILE_HARVEST_SCHEDULER_CONFIG: Readonly<ProfileHarvestSchedulerConfig> = {
  schedulerEnabled: true,
  intervalMs: 10 * 60 * 1000,
};

export const DEFAULT_PROFILE_BACKFILL_LIMITS = {
  defaultBudget: 2_000_000,
  maxBudget: 20_000_000,
  batchGapMs: 60_000,
} as const;

/** §2.2.12: the deployment's backfill limits, defaults filled in. */
export function profileBackfillLimits(config: Pick<AppConfig, "profileHarvest">): { defaultBudget: number; maxBudget: number; batchGapMs: number } {
  const harvest = config.profileHarvest;
  const maxBudget = harvest?.backfillMaxBudget ?? DEFAULT_PROFILE_BACKFILL_LIMITS.maxBudget;
  return {
    defaultBudget: Math.min(harvest?.backfillDefaultBudget ?? DEFAULT_PROFILE_BACKFILL_LIMITS.defaultBudget, maxBudget),
    maxBudget,
    batchGapMs: harvest?.backfillBatchGapMs ?? DEFAULT_PROFILE_BACKFILL_LIMITS.batchGapMs,
  };
}

export interface ProfileDependencyConfig {
  /** `PROFILE_DEPENDENCY_SCAN_ENABLED`, default true. Off stops the daily sweep; manual scans still work. */
  schedulerEnabled: boolean;
  /** `PROFILE_SCAN_CRON_HOUR`, default 3: the local hour of the daily sweep. */
  sweepHour: number;
  /** `PROFILE_SCAN_RPS`, default 5: GitLab API calls per second across all scans. */
  requestsPerSecond: number;
  /** `PROFILE_SCAN_MAX_PROJECTS`, default 2000: integrated plus upstream projects one sweep scans (§2.7.1). */
  maxProjects: number;
  /** `PROFILE_SCAN_MAX_MANIFESTS`, default 100. */
  maxManifests: number;
  /** `PROFILE_SYMBOL_SCAN_DAILY_LIMIT`, default 30: symbol-scan containers a sweep may queue (§2.5.3). */
  symbolScanDailyLimit: number;
}

export const DEFAULT_PROFILE_DEPENDENCY_CONFIG: Readonly<ProfileDependencyConfig> = {
  schedulerEnabled: true,
  sweepHour: 3,
  requestsPerSecond: 5,
  maxProjects: 2000,
  maxManifests: 100,
  symbolScanDailyLimit: 30,
};

export function defaultReviewViewHoverConfig(workspaceRoot: string): ReviewViewHoverConfig {
  return {
    enabled: true,
    timeoutMs: DEFAULT_REVIEW_VIEW_HOVER_TIMEOUT_MS,
    installTimeoutMs: 10 * 60_000,
    backfillTimeoutMs: 30 * 60_000,
    root: `${workspaceRoot.replace(/\/+$/, "")}/.review-view-hover`,
    cacheMaxBytes: 20 * 1024 ** 3,
    minFreePercent: 15,
    maxTokensPerFile: 50_000,
    fullFileMaxLines: 5000,
    concurrency: 2,
    maxIndexBytes: 40 * 1024 * 1024,
    maxSnippetBytes: 512 * 1024,
    referencesBudgetMs: 30_000,
    maxReferenceSymbols: 400,
    maxReferencesPerSymbol: 100,
    maxReferenceBytes: 2 * 1024 * 1024,
    maxReferencePackages: 200,
    goProxy: "https://proxy.golang.org,direct",
    goPrivate: "gitlab.com",
    goSumDb: "",
    codeIndexEnabled: true,
    codeIndexTimeoutMs: 5 * 60_000,
    codeIndexMaxBytes: 2 * 1024 ** 3,
    lookup: { ...DEFAULT_LOOKUP_CONFIG },
    componentDocs: { ...COMPONENT_DOCS_DEFAULTS, sources: [] },
  };
}

/** Undefined when the deployment has no hover config (hand-built test configs) or turned it off. */
export function reviewViewHoverConfig(config: Pick<AppConfig, "reviewViewHover">): ReviewViewHoverConfig | undefined {
  return config.reviewViewHover?.enabled ? config.reviewViewHover : undefined;
}

/**
 * Issue labels that start automation when the bot is assigned: a plan, or a
 * direct implementation. Fixed since the ISSUE_PLAN_TRIGGER_LABELS and
 * ISSUE_PLANNED_IMPLEMENTATION_LABELS variables were removed (2026-11-25):
 * neither docker compose nor deploy-vm.sh ever passed them to the server.
 */
export const ISSUE_PLAN_TRIGGER_LABELS: readonly string[] = ["kind/bug"];
export const ISSUE_PLANNED_IMPLEMENTATION_LABELS: readonly string[] = ["copilot/planned"];

/**
 * Variables that used to cap the view size and now do nothing (§13.1: a large
 * MR is batched, never SKIPPED). Still recognised so startup can say so.
 */
export const DEPRECATED_REVIEW_VIEW_ENV = ["REVIEW_VIEW_MAX_CHANGED_LINES", "REVIEW_VIEW_MAX_FILES"] as const;

export const DEFAULT_REVIEW_VIEW_CONFIG: ReviewViewConfig = {
  enabled: true,
  disabledProjects: [],
  batchMaxChangedLines: 1500,
  batchMaxFiles: 40,
  inlineDiffLines: 5000,
  maxFileLines: 2000,
  generatedGlobs: [],
  triviaMaxChangedLines: DEFAULT_TRIVIA_MAX_CHANGED_LINES,
  triviaExtensions: DEFAULT_TRIVIA_EXTENSIONS,
  triviaMaxFileBytes: DEFAULT_TRIVIA_MAX_FILE_BYTES,
  incrementalEnabled: true,
  incrementalMaxChangedRatio: 0.5,
  smallMaxChangedLines: 400,
  smallMaxHunks: 24,
  blobMaxBytes: 5 * 1024 * 1024,
  groupConcurrency: 3,
};

/** The deprecated review view variables set in `env`, for the startup warning. */
export function deprecatedReviewViewEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  return DEPRECATED_REVIEW_VIEW_ENV.filter((name) => (env[name]?.trim() ?? "") !== "");
}

export function reviewViewConfig(config: Pick<AppConfig, "reviewView">): ReviewViewConfig {
  return config.reviewView ?? DEFAULT_REVIEW_VIEW_CONFIG;
}

/**
 * §2.1 (1): the deployment switch and the operator's per-project opt-out.
 * Necessary but not sufficient since §14 — a project must also opt in from the
 * console; `decideReviewViewGate` (modules/review-view/task.ts) combines the three.
 */
export function isReviewViewEnabledForProject(
  config: Pick<AppConfig, "reviewView">,
  project: { id: number; pathWithNamespace: string },
): boolean {
  const reviewView = reviewViewConfig(config);
  if (!reviewView.enabled) {
    return false;
  }
  return !reviewView.disabledProjects.includes(String(project.id)) &&
    !reviewView.disabledProjects.includes(project.pathWithNamespace);
}

/** Hours a closed merge request's workspace is kept, when unconfigured. */
export const DEFAULT_CLOSED_WORKSPACE_TTL_HOURS = 24;

/** Days a ProxyTaskToken row is kept after it expires, when unconfigured. */
export const DEFAULT_PROXY_TASK_TOKEN_TTL_DAYS = 7;

/**
 * Days a CLOSED review view is kept after its merge request closed. Shorter
 * than the lifecycle TTL: a view carries the normalized content, hover index,
 * diff snapshot and every viewer's state, the bulk of the review-view data.
 */
export const DEFAULT_REVIEW_VIEW_TTL_DAYS = 15;

export interface StoredStateRetentionConfig {
  workspaceTtlDays: number;
  /**
   * Hours after its merge request closed that a `<project>-mr-<iid>` workspace
   * becomes reclaimable regardless of its mtime; 0 leaves closed MRs on the
   * plain `workspaceTtlDays` rule. On 2026-11-09 workspaces of already closed
   * MRs held 58 of the deploy host's 67 GB of workspaces, all younger than the
   * 30-day mtime TTL. Optional so the `retention: {...}` literals across the
   * test suite keep compiling; DEFAULT_CLOSED_WORKSPACE_TTL_HOURS applies.
   */
  closedWorkspaceTtlHours?: number;
  terminalTaskTtlDays: number;
  closedLifecycleTtlDays: number;
  /**
   * Days a CLOSED review view is kept after its merge request closed; the
   * effective value is capped at `closedLifecycleTtlDays` (see
   * `effectiveReviewViewTtlDays`). Optional so the `retention: {...}` literals
   * across the test suite keep compiling; DEFAULT_REVIEW_VIEW_TTL_DAYS applies.
   */
  reviewViewTtlDays?: number;
  closedSessionTtlDays: number;
  maxLogsPerTask: number;
  /**
   * Prompt block text TTL, deliberately far shorter than the task TTL: it
   * carries the MR diff and GitLab context as sent to the agent.
   */
  promptTextTtlDays: number;
  /**
   * How long a ProxyTaskToken row survives PAST its own expiresAt — so the
   * practical life of a token row is this plus the 24h TTL. Optional so the
   * `retention: {...}` literals across the test suite keep compiling;
   * DEFAULT_PROXY_TASK_TOKEN_TTL_DAYS applies when it is absent.
   */
  proxyTaskTokenTtlDays?: number;
  sweepIntervalMs: number;
  browserArtifactTtlDays: number;
  browserVideoTtlDays: number;
  /**
   * Upper bound on workspaces removed per sweep. Each expired workspace is a
   * full checkout with node_modules; deleting dozens back-to-back saturated
   * the deploy host's disk for hours and slowed every running task. Leftovers
   * are picked up by the next sweep, so a small cap only delays reclamation.
   */
  workspaceDeletesPerSweep: number;
  /** Pause between two workspace deletions in one sweep, to let other IO through. */
  workspaceDeletePauseMs: number;
}

/**
 * The review-view TTL actually applied, by both the retention sweep and the
 * `expiresAt` the page shows: the configured value capped at the lifecycle
 * TTL, so a review view never outlives the lifecycle it belongs to
 * (review-view-design §5.2) even when an operator sets it higher.
 */
export function effectiveReviewViewTtlDays(retention: StoredStateRetentionConfig): number {
  return Math.min(retention.reviewViewTtlDays ?? DEFAULT_REVIEW_VIEW_TTL_DAYS, retention.closedLifecycleTtlDays);
}

export const DEFAULT_RETENTION_CONFIG: StoredStateRetentionConfig = {
  workspaceTtlDays: 30,
  closedWorkspaceTtlHours: DEFAULT_CLOSED_WORKSPACE_TTL_HOURS,
  terminalTaskTtlDays: 30,
  closedLifecycleTtlDays: 30,
  reviewViewTtlDays: DEFAULT_REVIEW_VIEW_TTL_DAYS,
  closedSessionTtlDays: 7,
  maxLogsPerTask: 1000,
  promptTextTtlDays: 7,
  proxyTaskTokenTtlDays: DEFAULT_PROXY_TASK_TOKEN_TTL_DAYS,
  sweepIntervalMs: 3_600_000,
  browserArtifactTtlDays: 30,
  browserVideoTtlDays: 7,
  workspaceDeletesPerSweep: 25,
  workspaceDeletePauseMs: 5_000,
};

export interface CredentialOwnerSweepConfig {
  /**
   * 默认关闭。置位 `disabledReason` 会立刻改变绑定端点、系统兜底、管理员列表标记与
   * 「验证」按钮四处的现网行为，故必须显式开启。
   */
  enabled: boolean;
  intervalMs: number;
  /** 首跑延迟：启动期还有凭证迁移与 reconcile 在抢 GitLab 与数据库。 */
  initialDelayMs: number;
}

/** 30 days: long enough that a weekly user never re-logs in, short enough that a lost laptop ages out. */
export const DEFAULT_SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

export const DEFAULT_CREDENTIAL_OWNER_SWEEP_CONFIG: CredentialOwnerSweepConfig = {
  enabled: false,
  intervalMs: 86_400_000,
  initialDelayMs: 300_000,
};

export { DEFAULT_AGENT_GIT_USER_EMAIL, DEFAULT_AGENT_GIT_USER_NAME } from "./agent-git-identity.ts";
/** Same path on the host and in the server container (compose binds it same-path). */
export const DEFAULT_SKILL_STORE_ROOT = "/opt/fe-agent/skill-store";
export const DEFAULT_DOCS_URL = "https://github.com/linghaoSu/dev-agent";

export interface AxTlsIdentity {
  caFile?: string;
  certFile?: string;
  keyFile?: string;
  authority?: string;
}

export type AxGuestAuth =
  | ({ mode: "mtls"; certFile: string; keyFile: string } & Pick<AxTlsIdentity, "caFile" | "authority">)
  | { mode: "isolated-network" };

/** The only accepted value of AX_GUEST_UNAUTHENTICATED. */
export const AX_GUEST_UNAUTHENTICATED_ISOLATED = "isolated-network";

/**
 * Variable names that were removed (old name → the name to use instead). Only
 * setting the old name used to work as an alias; now it stops startup with a
 * pointer to the new name instead of silently running with an empty token or
 * the default bot. Setting both is fine: the new name wins, as before.
 */
const RETIRED_ENV_NAMES: ReadonlyArray<readonly [retired: string, current: string]> = [
  ["GITLAB_TOKEN", "GITLAB_FE_PR_TOKEN"],
  ["BOT_USERNAME", "GITLAB_FE_PR_TOKEN_NAME"],
  ["MR_REVIEW_TRIGGER_FIELD", "MR_REVIEW_TRIGGER"],
  ["PLANNOTATOR_ANNOTATION_MODE", "PLANNOTATOR_MODE"],
  ["CODEX_BIN", "CODEX_EXECUTABLE"],
  ["CODEX_BIN_HOST", "CODEX_EXECUTABLE_HOST"],
  ["CLAUDE_BIN", "CLAUDE_EXECUTABLE"],
  ["CLAUDE_BIN_HOST", "CLAUDE_EXECUTABLE_HOST"],
  ["OPENCODE_BIN", "OPENCODE_EXECUTABLE"],
  ["OPENCODE_BIN_HOST", "OPENCODE_EXECUTABLE_HOST"],
  ["CURSOR_BIN", "CURSOR_EXECUTABLE"],
  ["CURSOR_BIN_HOST", "CURSOR_EXECUTABLE_HOST"],
];

function assertNoRetiredEnvNames(env: NodeJS.ProcessEnv): void {
  const misses = RETIRED_ENV_NAMES.filter(([retired, current]) => env[retired] !== undefined && env[current] === undefined);
  if (misses.length === 0) return;
  throw new Error(`Removed environment variable name(s): ${misses.map(([retired, current]) => `${retired} → set ${current} instead`).join("; ")}`);
}

function parsePlaywrightBrowserPolicy(value: string | undefined): AppConfig["playwrightBrowser"] {
  if (!value?.trim()) return undefined;
  const fail = () => new Error("PLAYWRIGHT_BROWSER_POLICY requires an HTTP proxy origin and up to 32 HTTP origins per GitLab project");
  const origin = (input: unknown) => {
    if (typeof input !== "string") throw fail();
    const url = new URL(input);
    if (!["http:", "https:"].includes(url.protocol) || url.href !== url.origin + "/") throw fail();
    return url.origin;
  };
  try {
    const input: unknown = JSON.parse(value);
    if (!input || typeof input !== "object" || Array.isArray(input)) throw fail();
    const { proxyUrl, projectOrigins } = input as Record<string, unknown>;
    if (!projectOrigins || typeof projectOrigins !== "object" || Array.isArray(projectOrigins)) throw fail();
    const projects = Object.entries(projectOrigins);
    if (!projects.length) throw fail();
    const origins = projects.map(([id, values]): [string, string[]] => {
      if (!/^[1-9][0-9]*$/.test(id) || !Number.isSafeInteger(Number(id)) ||
          !Array.isArray(values) || !values.length || values.length > 32) throw fail();
      return [id, [...new Set(values.map(origin))]];
    });
    return { proxyUrl: origin(proxyUrl), projectOrigins: Object.fromEntries(origins) };
  } catch {
    // Configuration errors never copy URL values into startup logs.
    throw fail();
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  assertNoRetiredEnvNames(env);
  assertDatabaseTaskStore(env.TASK_STORE);
  const runnerBackend = parseRunnerBackend(env.RUNNER_BACKEND);
  const playwrightBrowser = parsePlaywrightBrowserPolicy(env.PLAYWRIGHT_BROWSER_POLICY);
  // 2.9 R1: a rollout list keeps docker as the main backend and needs the AX configuration all the same.
  const axProjects = parseList(env.RUNNER_AX_PROJECTS).map((entry) => entry.trim()).filter(Boolean);
  if (axProjects.length > 0 && runnerBackend !== "docker") {
    throw new Error(`RUNNER_AX_PROJECTS only applies when RUNNER_BACKEND=docker (got ${runnerBackend}): with RUNNER_BACKEND=ax every task already runs on AX`);
  }
  if (playwrightBrowser && runnerBackend === "docker" && env.RUNNER_DOCKER_NETWORK !== "none" &&
      Object.keys(playwrightBrowser.projectOrigins).some(projectId => !axProjects.includes(projectId))) {
    throw new Error("PLAYWRIGHT_BROWSER_POLICY requires RUNNER_DOCKER_NETWORK=none for Docker projects");
  }
  const ax = runnerBackend === "ax" ? parseAxConfig(env, "RUNNER_BACKEND=ax")
    : axProjects.length > 0 ? parseAxConfig(env, "RUNNER_AX_PROJECTS") : undefined;
  const substrateAddress = env.AX_SUBSTRATE_ADDRESS?.trim();
  const taskControlEnabled = parseBooleanWithDefault(env.TASK_CONTROL_ENABLED, false);
  let taskControl: AppConfig["taskControl"];
  if (taskControlEnabled) {
    const controlledRollout = runnerBackend === "docker" && axProjects.some(project =>
      (/^[1-9][0-9]*$/.test(project) && Number.isSafeInteger(Number(project))) ||
      /^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+$/.test(project));
    if (runnerBackend !== "ax" && !controlledRollout) {
      throw new Error("TASK_CONTROL_ENABLED requires RUNNER_BACKEND=ax or Docker with an explicit RUNNER_AX_PROJECTS project");
    }
    const codexModel = env.TASK_CONTROL_CODEX_MODEL?.trim();
    if (!codexModel || Buffer.byteLength(codexModel) > 256 || /[\x00-\x1f\x7f]/.test(codexModel)) {
      throw new Error("TASK_CONTROL_CODEX_MODEL is required for controlled native Codex tasks");
    }
    if (!substrateAddress) {
      throw new Error("AX_SUBSTRATE_ADDRESS is required for controlled sandbox verification");
    }
    ax!.backendStopEnabled = parseBooleanWithDefault(env.AX_BACKEND_STOP_ENABLED, false);
    taskControl = { codexModel };
  }
  if (ax && substrateAddress) {
    if (!/^[A-Za-z0-9_.:-]+:\d{1,5}$/.test(substrateAddress)) {
      throw new Error("AX_SUBSTRATE_ADDRESS must specify a host and port");
    }
    ax.substrateAddress = substrateAddress;
    ax.substrateInsecure = parseBoolean(env.AX_SUBSTRATE_INSECURE);
    for (const [field, variable] of [["substrateCaFile", "AX_SUBSTRATE_CA_FILE"], ["substrateTokenFile", "AX_SUBSTRATE_TOKEN_FILE"]] as const) {
      const filename = env[variable]?.trim();
      if (filename && (!path.isAbsolute(filename) || filename.includes("\0"))) throw new Error(`${variable} must be an absolute file path`);
      if (filename) ax[field] = filename;
    }
    const authority = env.AX_SUBSTRATE_AUTHORITY?.trim();
    if (authority && !/^[A-Za-z0-9_.-]+$/.test(authority)) throw new Error("AX_SUBSTRATE_AUTHORITY must be a hostname");
    if (authority) ax.substrateAuthority = authority;
  }
  return {
    port: Number(env.PORT ?? 8787),
    publicBaseUrl: env.PUBLIC_BASE_URL ?? "http://localhost:8787",
    docsUrl: parseDocsUrl(env.DOCS_URL),
    gitlabUrl: env.GITLAB_URL ?? "https://gitlab.com",
    gitlabToken: env.GITLAB_FE_PR_TOKEN ?? "",
    gitlabOAuthClientId: env.GITLAB_OAUTH_CLIENT_ID,
    gitlabOAuthClientSecret: env.GITLAB_OAUTH_CLIENT_SECRET,
    gitlabUserTokenEncryptionKey: env.GITLAB_USER_TOKEN_ENCRYPTION_KEY,
    gitlabUserSessionMaxAgeSeconds: parsePositiveInteger(env.GITLAB_USER_SESSION_MAX_AGE_SECONDS, DEFAULT_SESSION_MAX_AGE_SECONDS),
    webhookSecret: env.GITLAB_WEBHOOK_SECRET,
    botUsername: env.GITLAB_FE_PR_TOKEN_NAME ?? "dev-agent-bot",
    agentGitUserName: parseNonEmptyString(env.CI_AGENT_GIT_USER_NAME, DEFAULT_AGENT_GIT_USER_NAME),
    agentGitUserEmail: parseNonEmptyString(env.CI_AGENT_GIT_USER_EMAIL, DEFAULT_AGENT_GIT_USER_EMAIL),
    agentGitCoAuthorPolicy: parseGitCoAuthorPolicy(env.CI_AGENT_GIT_COAUTHOR_POLICY),
    ignoredUsers: parseList(env.IGNORED_USERS),
    mergeRequestReviewTrigger: parseMergeRequestReviewTrigger(env.MR_REVIEW_TRIGGER),
    autoAssignBotReviewer: parseBoolean(env.AUTO_ASSIGN_BOT_REVIEWER),
    autoAssignBotReviewerProjects: parseList(env.AUTO_ASSIGN_BOT_REVIEWER_PROJECTS),
    mrAutoFixEnabled: parseBooleanWithDefault(env.MR_AUTO_FIX_ENABLED, false),
    issueImplementationBotReviewerEnabled: parseBooleanWithDefault(env.ISSUE_IMPLEMENTATION_BOT_REVIEWER_ENABLED, false),
    autoFixDecisionAgent: parseOptionalAgent(env.MR_AUTO_FIX_DECISION_AGENT),
    mrAutoFixDebounceMs: parseNonNegativeInteger(env.MR_AUTO_FIX_DEBOUNCE_MS, 10_000),
    defaultAgent: parseAgent(env.DEFAULT_AGENT),
    secretPatternRedactionEnabled: parseBooleanWithDefault(env.SECRET_PATTERN_REDACTION_ENABLED, true),
    // Only the main backend picks the runner images: under the 2.9 rollout docker keeps its own (AX tasks read ax.image).
    runnerImage: (runnerBackend === "ax" ? ax?.image : undefined) ?? env.RUNNER_IMAGE ?? "ci-agent-runner:latest",
    runnerImages: runnerBackend === "ax" ? undefined : parseAgentMap({
      codex: env.CODEX_RUNNER_IMAGE,
      claude: env.CLAUDE_RUNNER_IMAGE,
      opencode: env.OPENCODE_RUNNER_IMAGE,
      cursor: env.CURSOR_RUNNER_IMAGE,
    }),
    runnerVersions: parseAgentMap({
      codex: env.CODEX_CLI_VERSION,
      claude: env.CLAUDE_CLI_VERSION,
      opencode: env.OPENCODE_CLI_VERSION,
      cursor: env.CURSOR_CLI_VERSION,
    }),
    redisUrl: env.REDIS_URL,
    taskQueueConcurrency: parsePositiveInteger(env.TASK_QUEUE_CONCURRENCY, 1),
    workspaceRoot: env.WORKSPACE_ROOT ?? "/tmp/ci-agent-workspaces",
    defaultBranch: env.DEFAULT_BRANCH ?? "main",
    runnerBackend,
    // Only present when the rollout list is set: an unset list leaves the config exactly as before (2.9 R1).
    ...(axProjects.length > 0 ? { axProjects } : {}),
    ...(taskControl ? { taskControl } : {}),
    ...(ax ? { ax } : {}),
    databaseUrl: env.DATABASE_URL,
    transactionRetry: {
      maxAttempts: parsePositiveInteger(env.SERIALIZABLE_RETRY_MAX_ATTEMPTS, DEFAULT_TRANSACTION_RETRY_POLICY.maxAttempts),
      baseDelayMs: parsePositiveInteger(env.SERIALIZABLE_RETRY_BASE_DELAY_MS, DEFAULT_TRANSACTION_RETRY_POLICY.baseDelayMs),
      maxDelayMs: parsePositiveInteger(env.SERIALIZABLE_RETRY_MAX_DELAY_MS, DEFAULT_TRANSACTION_RETRY_POLICY.maxDelayMs),
    },
    webhookInbox: {
      maxAttempts: parsePositiveInteger(env.WEBHOOK_INBOX_MAX_ATTEMPTS, DEFAULT_WEBHOOK_INBOX_CONFIG.maxAttempts),
      pollIntervalMs: parsePositiveInteger(env.WEBHOOK_INBOX_POLL_INTERVAL_MS, DEFAULT_WEBHOOK_INBOX_CONFIG.pollIntervalMs),
      baseDelayMs: parsePositiveInteger(env.WEBHOOK_INBOX_RETRY_BASE_DELAY_MS, DEFAULT_WEBHOOK_INBOX_CONFIG.baseDelayMs),
      maxDelayMs: parsePositiveInteger(env.WEBHOOK_INBOX_RETRY_MAX_DELAY_MS, DEFAULT_WEBHOOK_INBOX_CONFIG.maxDelayMs),
    },
    retention: {
      workspaceTtlDays: parseNonNegativeInteger(
        env.STORE_RETENTION_WORKSPACE_DAYS,
        DEFAULT_RETENTION_CONFIG.workspaceTtlDays,
      ),
      closedWorkspaceTtlHours: parseNonNegativeInteger(
        env.STORE_RETENTION_CLOSED_WORKSPACE_HOURS,
        DEFAULT_CLOSED_WORKSPACE_TTL_HOURS,
      ),
      terminalTaskTtlDays: parsePositiveInteger(
        env.STORE_RETENTION_TERMINAL_TASK_DAYS,
        DEFAULT_RETENTION_CONFIG.terminalTaskTtlDays,
      ),
      closedLifecycleTtlDays: parsePositiveInteger(
        env.STORE_RETENTION_CLOSED_LIFECYCLE_DAYS,
        DEFAULT_RETENTION_CONFIG.closedLifecycleTtlDays,
      ),
      reviewViewTtlDays: parsePositiveInteger(
        env.STORE_RETENTION_REVIEW_VIEW_DAYS,
        DEFAULT_REVIEW_VIEW_TTL_DAYS,
      ),
      closedSessionTtlDays: parsePositiveInteger(
        env.STORE_RETENTION_CLOSED_SESSION_DAYS,
        DEFAULT_RETENTION_CONFIG.closedSessionTtlDays,
      ),
      maxLogsPerTask: parsePositiveInteger(
        env.STORE_RETENTION_MAX_LOGS_PER_TASK,
        DEFAULT_RETENTION_CONFIG.maxLogsPerTask,
      ),
      promptTextTtlDays: parsePositiveInteger(
        env.STORE_RETENTION_PROMPT_TEXT_DAYS,
        DEFAULT_RETENTION_CONFIG.promptTextTtlDays,
      ),
      proxyTaskTokenTtlDays: parsePositiveInteger(
        env.STORE_RETENTION_PROXY_TASK_TOKEN_DAYS,
        DEFAULT_RETENTION_CONFIG.proxyTaskTokenTtlDays ?? DEFAULT_PROXY_TASK_TOKEN_TTL_DAYS,
      ),
      sweepIntervalMs: parsePositiveInteger(
        env.STORE_RETENTION_SWEEP_INTERVAL_MS,
        DEFAULT_RETENTION_CONFIG.sweepIntervalMs,
      ),
      browserArtifactTtlDays: parsePositiveInteger(
        env.BROWSER_ARTIFACT_RETENTION_DAYS,
        parsePositiveInteger(env.STORE_RETENTION_TERMINAL_TASK_DAYS, DEFAULT_RETENTION_CONFIG.terminalTaskTtlDays),
      ),
      browserVideoTtlDays: parsePositiveInteger(
        env.BROWSER_VIDEO_RETENTION_DAYS,
        DEFAULT_RETENTION_CONFIG.browserVideoTtlDays,
      ),
      workspaceDeletesPerSweep: parsePositiveInteger(
        env.STORE_RETENTION_WORKSPACE_DELETES_PER_SWEEP,
        DEFAULT_RETENTION_CONFIG.workspaceDeletesPerSweep,
      ),
      workspaceDeletePauseMs: parseNonNegativeInteger(
        env.STORE_RETENTION_WORKSPACE_DELETE_PAUSE_MS,
        DEFAULT_RETENTION_CONFIG.workspaceDeletePauseMs,
      ),
    },
    credentialOwnerSweep: {
      enabled: parseBooleanWithDefault(
        env.CREDENTIAL_OWNER_SWEEP_ENABLED,
        DEFAULT_CREDENTIAL_OWNER_SWEEP_CONFIG.enabled,
      ),
      intervalMs: parsePositiveInteger(
        env.CREDENTIAL_OWNER_SWEEP_INTERVAL_MS,
        DEFAULT_CREDENTIAL_OWNER_SWEEP_CONFIG.intervalMs,
      ),
      initialDelayMs: parsePositiveInteger(
        env.CREDENTIAL_OWNER_SWEEP_INITIAL_DELAY_MS,
        DEFAULT_CREDENTIAL_OWNER_SWEEP_CONFIG.initialDelayMs,
      ),
    },
    codexHome: env.CODEX_HOME ?? "/run/secrets/codex-home",
    codexHomeHost: env.CODEX_HOME_HOST,
    credentialsRoot: env.CREDENTIALS_ROOT ?? DEFAULT_CREDENTIALS_ROOT,
    credentialsRootHost: env.CREDENTIALS_ROOT_HOST,
    claudeConfigDir: env.CLAUDE_CONFIG_DIR ?? "/run/secrets/claude",
    claudeConfigHost: env.CLAUDE_CONFIG_HOST,
    opencodeConfigDir: env.OPENCODE_CONFIG_DIR ?? "/run/secrets/opencode",
    opencodeConfigHost: env.OPENCODE_CONFIG_HOST,
    cursorConfigDir: env.CURSOR_CONFIG_DIR ?? "/run/secrets/cursor",
    cursorConfigHost: env.CURSOR_CONFIG_HOST,
    codexExecutable: env.CODEX_EXECUTABLE,
    codexExecutableHost: env.CODEX_EXECUTABLE_HOST,
    claudeExecutable: env.CLAUDE_EXECUTABLE,
    claudeExecutableHost: env.CLAUDE_EXECUTABLE_HOST,
    opencodeExecutable: env.OPENCODE_EXECUTABLE,
    opencodeExecutableHost: env.OPENCODE_EXECUTABLE_HOST,
    cursorExecutable: env.CURSOR_EXECUTABLE,
    cursorExecutableHost: env.CURSOR_EXECUTABLE_HOST,
    pnpmStoreHost: env.PNPM_STORE_HOST,
    pnpmStoreDir: env.PNPM_STORE_DIR ?? "/pnpm-store",
    // Left undefined when unset rather than defaulted here: the consumption
    // point owns the 10-minute default, so a config literal that omits the
    // field behaves identically to the deployment default.
    ...(env.INTERACTIVE_LOGIN_TIMEOUT_MS
      ? { interactiveLoginTimeoutMs: parsePositiveInteger(env.INTERACTIVE_LOGIN_TIMEOUT_MS, 600_000) }
      : {}),
    ...(parseInteractiveLoginCommands(env) ?? {}),
    runnerDockerNetwork: env.RUNNER_DOCKER_NETWORK,
    playwrightBrowser,
    seleniumRemoteUrl: env.SELENIUM_REMOTE_URL,
    seleniumPreviewUrl: env.SELENIUM_PREVIEW_URL,
    seleniumVideoDir: env.SELENIUM_VIDEO_DIR,
    seleniumOpenWaitMs: parseNonNegativeInteger(env.SELENIUM_OPEN_WAIT_MS, 500),
    browserArtifactRoot: env.BROWSER_ARTIFACT_ROOT ?? `${env.WORKSPACE_ROOT ?? "/tmp/ci-agent-workspaces"}/browser-artifacts`,
    artifactRoot: env.ARTIFACT_ROOT?.trim() || undefined,
    artifactConnectTimeoutMs: parsePositiveInteger(env.ARTIFACT_CONNECT_TIMEOUT_MS, 10_000),
    artifactSyncTimeoutMs: parsePositiveInteger(env.ARTIFACT_SYNC_TIMEOUT_MS, 5 * 60 * 1000),
    artifactAllowHttp: parseBooleanWithDefault(env.ARTIFACT_ALLOW_HTTP, false),
    // `SKILL_REGISTRY_ENABLED=0` is the only off switch: compose's
    // `${VAR:-default}` cannot tell an empty SKILL_STORE_ROOT from an unset one.
    skillStoreRoot: parseBooleanWithDefault(env.SKILL_REGISTRY_ENABLED, true)
      ? env.SKILL_STORE_ROOT?.trim() || DEFAULT_SKILL_STORE_ROOT
      : undefined,
    skillDirSourcesEnabled: parseBooleanWithDefault(env.SKILL_DIR_SOURCES_ENABLED, false),
    skillSourceAllowedHosts: parseList(env.SKILL_SOURCE_ALLOWED_HOSTS).map((host) => host.trim().toLowerCase()).filter(Boolean),
    skillNpmRegistry: env.SKILL_NPM_REGISTRY?.trim() || DEFAULT_SKILL_NPM_REGISTRY,
    artifactManagerUsers: parseList(env.ARTIFACT_MANAGER_USERS)
      .map((username) => username.trim())
      .filter(Boolean),
    agentAuthManagerUsers: parseList(env.AGENT_AUTH_MANAGER_USERS)
      .map((username) => username.trim())
      .filter(Boolean),
    // trim: compose injects `${PROVIDER_AUTH_DIR:-}` as "" when unset, and an
    // empty string must fall back exactly like an absent variable.
    providerAuthDir: env.PROVIDER_AUTH_DIR?.trim() || `${env.WORKSPACE_ROOT ?? "/tmp/ci-agent-workspaces"}/.provider-auth`,
    providerProxyLegacyToken: parseBooleanWithDefault(env.PROVIDER_PROXY_LEGACY_TOKEN, true),
    // 2.8 N1: only present when set, so an unset deployment's config is exactly as before.
    ...serverEgressProxyFromEnv(env),
    artifactSweepIntervalMs: parseNonNegativeInteger(env.ARTIFACT_SWEEP_INTERVAL_MS, 60_000),
    browserRecordingEnabled: parseBooleanWithDefault(env.BROWSER_RECORDING_ENABLED, true),
    ...parseIntegrationParamConfig(env.INTEGRATION_PARAM_PREFIXES, env.INTEGRATION_PARAMS),
    codegraphInstallEnabled: parseBooleanWithDefault(env.CODEGRAPH_INSTALL_ENABLED, true),
    codegraphInitEnabled: parseBooleanWithDefault(env.CODEGRAPH_INIT_ENABLED, true),
    plannotatorExecutable: env.PLANNOTATOR_EXECUTABLE ?? "plannotator",
    plannotatorArtifactDir: env.PLANNOTATOR_ARTIFACT_DIR ?? `${env.WORKSPACE_ROOT ?? "/tmp/ci-agent-workspaces"}/plan-artifacts`,
    plannotatorMode: parsePlannotatorMode(env.PLANNOTATOR_MODE),
    workspaceBusy: parseWorkspaceBusyConfig(env),
    reviewIncremental: {
      enabled: parseBooleanWithDefault(env.REVIEW_INCREMENTAL_ENABLED, DEFAULT_REVIEW_INCREMENTAL_CONFIG.enabled),
      maxChangedRatio: parseRatio(env.REVIEW_INCREMENTAL_MAX_CHANGED_RATIO, DEFAULT_REVIEW_INCREMENTAL_CONFIG.maxChangedRatio),
      fullEvery: parsePositiveInteger(env.REVIEW_INCREMENTAL_FULL_EVERY, DEFAULT_REVIEW_INCREMENTAL_CONFIG.fullEvery),
      affectedMaxFiles: parsePositiveInteger(env.REVIEW_INCREMENTAL_AFFECTED_MAX_FILES, DEFAULT_REVIEW_INCREMENTAL_CONFIG.affectedMaxFiles),
    },
    reviewView: {
      enabled: parseBooleanWithDefault(env.REVIEW_VIEW_ENABLED, DEFAULT_REVIEW_VIEW_CONFIG.enabled),
      disabledProjects: parseList(env.REVIEW_VIEW_DISABLED_PROJECTS).map((project) => project.trim()).filter(Boolean),
      batchMaxChangedLines: parsePositiveInteger(
        env.REVIEW_VIEW_BATCH_MAX_CHANGED_LINES,
        DEFAULT_REVIEW_VIEW_CONFIG.batchMaxChangedLines,
      ),
      batchMaxFiles: parsePositiveInteger(env.REVIEW_VIEW_BATCH_MAX_FILES, DEFAULT_REVIEW_VIEW_CONFIG.batchMaxFiles),
      inlineDiffLines: parsePositiveInteger(env.REVIEW_VIEW_INLINE_DIFF_LINES, DEFAULT_REVIEW_VIEW_CONFIG.inlineDiffLines),
      maxFileLines: parsePositiveInteger(env.REVIEW_VIEW_MAX_FILE_LINES, DEFAULT_REVIEW_VIEW_CONFIG.maxFileLines),
      generatedGlobs: parseList(env.REVIEW_VIEW_GENERATED_GLOBS).map((glob) => glob.trim()).filter(Boolean),
      triviaMaxChangedLines: parseNonNegativeInteger(
        env.REVIEW_VIEW_TRIVIA_MAX_CHANGED_LINES,
        DEFAULT_REVIEW_VIEW_CONFIG.triviaMaxChangedLines,
      ),
      triviaExtensions: parseTriviaExtensions(env.REVIEW_VIEW_TRIVIA_EXTENSIONS),
      triviaMaxFileBytes: parsePositiveInteger(env.REVIEW_VIEW_TRIVIA_MAX_FILE_BYTES, DEFAULT_REVIEW_VIEW_CONFIG.triviaMaxFileBytes),
      // REVIEW_VIEW_DEBOUNCE_SECONDS was removed (§16.2, 2026-11-11): the view
      // runs as soon as its review completes and a head change interrupts it;
      // a value still set in an old .env is ignored.
      incrementalEnabled: parseBooleanWithDefault(
        env.REVIEW_VIEW_INCREMENTAL_ENABLED,
        DEFAULT_REVIEW_VIEW_CONFIG.incrementalEnabled,
      ),
      incrementalMaxChangedRatio: parseRatio(
        env.REVIEW_VIEW_INCREMENTAL_MAX_CHANGED_RATIO,
        DEFAULT_REVIEW_VIEW_CONFIG.incrementalMaxChangedRatio,
      ),
      smallMaxChangedLines: parseNonNegativeInteger(
        env.REVIEW_VIEW_SMALL_MAX_CHANGED_LINES,
        DEFAULT_REVIEW_VIEW_CONFIG.smallMaxChangedLines,
      ),
      smallMaxHunks: parseNonNegativeInteger(env.REVIEW_VIEW_SMALL_MAX_HUNKS, DEFAULT_REVIEW_VIEW_CONFIG.smallMaxHunks),
      blobMaxBytes: parsePositiveInteger(env.REVIEW_VIEW_BLOB_MAX_BYTES, DEFAULT_REVIEW_VIEW_CONFIG.blobMaxBytes),
      groupConcurrency: parsePositiveInteger(env.REVIEW_VIEW_GROUP_CONCURRENCY, DEFAULT_REVIEW_VIEW_CONFIG.groupConcurrency),
    },
    reviewViewHover: parseReviewViewHoverConfig(env),
    profileHarvest: {
      schedulerEnabled: parseBooleanWithDefault(env.PROFILE_HARVEST_SCHEDULER_ENABLED, DEFAULT_PROFILE_HARVEST_SCHEDULER_CONFIG.schedulerEnabled),
      intervalMs: parsePositiveInteger(env.PROFILE_HARVEST_INTERVAL_MS, DEFAULT_PROFILE_HARVEST_SCHEDULER_CONFIG.intervalMs),
      ...(env.PROFILE_BACKFILL_DEFAULT_BUDGET ? { backfillDefaultBudget: parsePositiveInteger(env.PROFILE_BACKFILL_DEFAULT_BUDGET, DEFAULT_PROFILE_BACKFILL_LIMITS.defaultBudget) } : {}),
      ...(env.PROFILE_BACKFILL_MAX_BUDGET ? { backfillMaxBudget: parsePositiveInteger(env.PROFILE_BACKFILL_MAX_BUDGET, DEFAULT_PROFILE_BACKFILL_LIMITS.maxBudget) } : {}),
      ...(env.PROFILE_BACKFILL_BATCH_GAP_MS ? { backfillBatchGapMs: parseNonNegativeInteger(env.PROFILE_BACKFILL_BATCH_GAP_MS, DEFAULT_PROFILE_BACKFILL_LIMITS.batchGapMs) } : {}),
    },
    profileNoticeTokenBudget: parsePositiveInteger(env.PROFILE_NOTICE_TOKEN_BUDGET, 800),
    profileNoticeMonthlyLimit: parseNonNegativeInteger(env.PROFILE_NOTICE_MONTHLY_LIMIT, 20),
    profileDependency: {
      schedulerEnabled: parseBooleanWithDefault(env.PROFILE_DEPENDENCY_SCAN_ENABLED, DEFAULT_PROFILE_DEPENDENCY_CONFIG.schedulerEnabled),
      sweepHour: Math.min(23, parseNonNegativeInteger(env.PROFILE_SCAN_CRON_HOUR, DEFAULT_PROFILE_DEPENDENCY_CONFIG.sweepHour)),
      requestsPerSecond: parsePositiveInteger(env.PROFILE_SCAN_RPS, DEFAULT_PROFILE_DEPENDENCY_CONFIG.requestsPerSecond),
      maxProjects: parsePositiveInteger(env.PROFILE_SCAN_MAX_PROJECTS, DEFAULT_PROFILE_DEPENDENCY_CONFIG.maxProjects),
      maxManifests: parsePositiveInteger(env.PROFILE_SCAN_MAX_MANIFESTS, DEFAULT_PROFILE_DEPENDENCY_CONFIG.maxManifests),
      symbolScanDailyLimit: parseNonNegativeInteger(env.PROFILE_SYMBOL_SCAN_DAILY_LIMIT, DEFAULT_PROFILE_DEPENDENCY_CONFIG.symbolScanDailyLimit),
    },
  };
}

function parseReviewViewHoverConfig(env: NodeJS.ProcessEnv): ReviewViewHoverConfig {
  const defaults = defaultReviewViewHoverConfig(env.WORKSPACE_ROOT ?? "/tmp/ci-agent-workspaces");
  return {
    enabled: parseBooleanWithDefault(env.REVIEW_VIEW_HOVER_ENABLED, defaults.enabled),
    timeoutMs: parsePositiveInteger(env.REVIEW_VIEW_HOVER_TIMEOUT_MS, defaults.timeoutMs),
    installTimeoutMs: parsePositiveInteger(env.REVIEW_VIEW_HOVER_INSTALL_TIMEOUT_MS, defaults.installTimeoutMs),
    backfillTimeoutMs: parsePositiveInteger(env.REVIEW_VIEW_HOVER_BACKFILL_TIMEOUT_MS, defaults.backfillTimeoutMs),
    root: parseNonEmptyString(env.REVIEW_VIEW_HOVER_ROOT, defaults.root),
    cacheMaxBytes: parsePositiveInteger(env.REVIEW_VIEW_HOVER_CACHE_MAX_BYTES, defaults.cacheMaxBytes),
    minFreePercent: parseNonNegativeInteger(env.REVIEW_VIEW_HOVER_MIN_FREE_PERCENT, defaults.minFreePercent),
    maxTokensPerFile: parsePositiveInteger(env.REVIEW_VIEW_HOVER_MAX_TOKENS_PER_FILE, defaults.maxTokensPerFile),
    fullFileMaxLines: parseNonNegativeInteger(env.REVIEW_VIEW_HOVER_FULL_FILE_MAX_LINES, defaults.fullFileMaxLines),
    concurrency: parsePositiveInteger(env.REVIEW_VIEW_HOVER_CONCURRENCY, defaults.concurrency),
    maxIndexBytes: parsePositiveInteger(env.REVIEW_VIEW_HOVER_MAX_INDEX_BYTES, defaults.maxIndexBytes),
    maxSnippetBytes: parsePositiveInteger(env.REVIEW_VIEW_HOVER_MAX_SNIPPET_BYTES, defaults.maxSnippetBytes),
    referencesBudgetMs: parseNonNegativeInteger(env.REVIEW_VIEW_HOVER_REFERENCES_BUDGET_MS, defaults.referencesBudgetMs),
    maxReferenceSymbols: parsePositiveInteger(env.REVIEW_VIEW_HOVER_MAX_REFERENCE_SYMBOLS, defaults.maxReferenceSymbols),
    maxReferencesPerSymbol: parsePositiveInteger(env.REVIEW_VIEW_HOVER_MAX_REFERENCES_PER_SYMBOL, defaults.maxReferencesPerSymbol),
    maxReferenceBytes: parsePositiveInteger(env.REVIEW_VIEW_HOVER_MAX_REFERENCE_BYTES, defaults.maxReferenceBytes),
    maxReferencePackages: parsePositiveInteger(env.REVIEW_VIEW_HOVER_MAX_REFERENCE_PACKAGES, defaults.maxReferencePackages),
    goProxy: parseNonEmptyString(env.REVIEW_VIEW_HOVER_GOPROXY, defaults.goProxy),
    // Empty is the default, like every variable compose passes through; `off` sends every module through the proxy.
    goPrivate: parseOffOrString(env.REVIEW_VIEW_HOVER_GOPRIVATE, defaults.goPrivate),
    goSumDb: parseNonEmptyString(env.REVIEW_VIEW_HOVER_GOSUMDB, defaults.goSumDb),
    codeIndexEnabled: parseBooleanWithDefault(env.REVIEW_VIEW_CODE_INDEX_ENABLED, defaults.codeIndexEnabled),
    codeIndexTimeoutMs: parsePositiveInteger(env.REVIEW_VIEW_CODE_INDEX_TIMEOUT_MS, defaults.codeIndexTimeoutMs),
    codeIndexMaxBytes: parsePositiveInteger(env.REVIEW_VIEW_CODE_INDEX_MAX_BYTES, defaults.codeIndexMaxBytes),
    lookup: {
      ...defaults.lookup,
      enabled: parseBooleanWithDefault(env.REVIEW_VIEW_ONDEMAND_ENABLED, defaults.lookup.enabled),
      maxSessions: parsePositiveInteger(env.REVIEW_VIEW_ONDEMAND_MAX_SESSIONS, defaults.lookup.maxSessions),
      idleMs: parsePositiveInteger(env.REVIEW_VIEW_ONDEMAND_IDLE_MS, defaults.lookup.idleMs),
      maxLifetimeMs: parsePositiveInteger(env.REVIEW_VIEW_ONDEMAND_MAX_LIFETIME_MS, defaults.lookup.maxLifetimeMs),
      memoryMb: parsePositiveInteger(env.REVIEW_VIEW_ONDEMAND_MEMORY_MB, defaults.lookup.memoryMb),
      requestTimeoutMs: parsePositiveInteger(env.REVIEW_VIEW_ONDEMAND_REQUEST_TIMEOUT_MS, defaults.lookup.requestTimeoutMs),
      queue: parsePositiveInteger(env.REVIEW_VIEW_ONDEMAND_QUEUE, defaults.lookup.queue),
      rate: parsePositiveInteger(env.REVIEW_VIEW_ONDEMAND_RATE, defaults.lookup.rate),
    },
    componentDocs: {
      enabled: parseBooleanWithDefault(env.REVIEW_VIEW_COMPONENT_DOCS_ENABLED, defaults.componentDocs.enabled),
      sources: parseComponentDocsSources(env.REVIEW_VIEW_COMPONENT_DOCS_SOURCES),
      homepage: parseBooleanWithDefault(env.REVIEW_VIEW_COMPONENT_DOCS_HOMEPAGE, defaults.componentDocs.homepage),
      timeoutMs: parsePositiveInteger(env.REVIEW_VIEW_COMPONENT_DOCS_TIMEOUT_MS, defaults.componentDocs.timeoutMs),
      ttlMs: parsePositiveInteger(env.REVIEW_VIEW_COMPONENT_DOCS_TTL_MS, defaults.componentDocs.ttlMs),
    },
  };
}

/** Empty or unset → `fallback`; `off` → "" (the setting turned off); anything else as given. */
function parseOffOrString(value: string | undefined, fallback: string): string {
  const trimmed = value?.trim();
  if (!trimmed) return fallback;
  return trimmed.toLowerCase() === "off" ? "" : trimmed;
}

function parseNonEmptyString(value: string | undefined, fallback: string): string {
  const trimmed = value?.trim();
  return trimmed ? trimmed : fallback;
}

/**
 * Drops blank/unset entries so an unconfigured agent stays absent (surfacing as
 * null downstream) instead of becoming an empty string. Returns undefined when
 * nothing at all was configured.
 */
function parseAgentMap(
  values: Partial<Record<AgentName, string | undefined>>,
): Partial<Record<AgentName, string>> | undefined {
  const entries = Object.entries(values)
    .map(([agent, value]) => [agent, value?.trim()] as const)
    .filter((entry): entry is readonly [string, string] => Boolean(entry[1]));
  return entries.length > 0
    ? (Object.fromEntries(entries) as Partial<Record<AgentName, string>>)
    : undefined;
}

function parseList(value: string | undefined): string[] {
  if (!value) {
    return [];
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.map(String);
    }
  } catch {
    // Fall back to comma-separated parsing below.
  }
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseIntegrationParamConfig(
  prefixesValue: string | undefined,
  paramsValue: string | undefined,
): Pick<AppConfig, "integrationParamPrefixes" | "integrationParams"> {
  const integrationParamPrefixes = parseList(prefixesValue);
  for (const prefix of integrationParamPrefixes) {
    // A prefix overlapping a runner-owned key could let a parameter replace
    // the task's GitLab credential or the git hook protection.
    if (isReservedRunnerEnvKey(prefix) || isReservedRunnerEnvKey(`${prefix}X`)) {
      throw new Error(`INTEGRATION_PARAM_PREFIXES entry ${prefix} overlaps runner-owned env keys`);
    }
  }
  const integrationParams: Record<string, string> = {};
  if (paramsValue?.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(paramsValue);
    } catch {
      throw new Error("INTEGRATION_PARAMS must be a JSON object of string values");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("INTEGRATION_PARAMS must be a JSON object of string values");
    }
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value !== "string") {
        throw new Error(`INTEGRATION_PARAMS.${key} must be a string`);
      }
      if (isReservedRunnerEnvKey(key)) {
        throw new Error(`INTEGRATION_PARAMS.${key} is a runner-owned env key`);
      }
      if (!integrationParamPrefixes.some((prefix) => key.startsWith(prefix))) {
        throw new Error(`INTEGRATION_PARAMS.${key} does not match any INTEGRATION_PARAM_PREFIXES entry`);
      }
      integrationParams[key] = value;
    }
  }
  return { integrationParamPrefixes, integrationParams };
}

function parseAgent(value: string | undefined): AgentName {
  if (value === "claude" || value === "opencode" || value === "cursor") {
    return value;
  }
  return "codex";
}

function parseOptionalAgent(value: string | undefined): AgentName | undefined {
  if (!value) {
    return undefined;
  }
  return value === "codex" || value === "claude" || value === "opencode" || value === "cursor" ? value : undefined;
}

function parseMergeRequestReviewTrigger(value: string | undefined): MergeRequestReviewTriggerField {
  return value === "assignee" ? "assignee" : "reviewer";
}

function parseBoolean(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "true" || normalized === "1" || normalized === "yes";
}

function parseBooleanWithDefault(value: string | undefined, fallback: boolean): boolean {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) {
    return fallback;
  }
  if (normalized === "true" || normalized === "1" || normalized === "yes" || normalized === "on") {
    return true;
  }
  if (normalized === "false" || normalized === "0" || normalized === "no" || normalized === "off") {
    return false;
  }
  return fallback;
}

/**
 * The server only runs on the database (Prisma) store. `TASK_STORE` is no
 * longer a setting: unset or the old "prisma" value is accepted so a leftover
 * line in a deployment's environment does not stop startup; anything else
 * (such as "memory") asked for the removed in-memory store and refuses to
 * start instead of silently writing to the database.
 */
function assertDatabaseTaskStore(value: string | undefined): void {
  if (value === undefined || value.trim() === "" || value.trim() === "prisma") return;
  throw new Error(`TASK_STORE=${value} is no longer supported: the in-memory store was removed and the server always uses the database. Remove TASK_STORE and set DATABASE_URL.`);
}

/**
 * Unset or blank keeps the compose default. An unknown value throws rather than
 * silently falling back to docker: a deployment that asked for another backend
 * must not quietly run agents on the local daemon instead.
 */
function parseRunnerBackend(value: string | undefined): RunnerBackend {
  const normalized = value?.trim().toLowerCase();
  if (!normalized || normalized === "docker") return "docker";
  if (normalized === "sandbox") return "sandbox";
  if (normalized === "ax") return "ax";
  throw new Error(`RUNNER_BACKEND must be "docker", "ax" or "sandbox", got "${value}"`);
}

/** `requiredBy` names what asked for the AX configuration in the startup errors: RUNNER_BACKEND=ax or the 2.9 rollout list. */
function parseAxConfig(env: NodeJS.ProcessEnv, requiredBy: "RUNNER_BACKEND=ax" | "RUNNER_AX_PROJECTS"): NonNullable<AppConfig["ax"]> {
  if (!env.DATABASE_URL?.trim()) {
    throw new Error(`${requiredBy} requires DATABASE_URL`);
  }
  const required = (name: string) => {
    const value = env[name]?.trim();
    if (!value || /[\0\r\n]/.test(value)) throw new Error(`${name} is required for ${requiredBy}`);
    return value;
  };
  const atespace = required("AX_ATESPACE");
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(atespace)) throw new Error("AX_ATESPACE must be a DNS label");
  const timeoutMs = env.AX_TIMEOUT_MS === undefined ? 1_800_000 : Number(env.AX_TIMEOUT_MS);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error("AX_TIMEOUT_MS must be a positive integer");
  const sessionLegacyImage = env.AX_SESSION_LEGACY_IMAGE?.trim();
  if (sessionLegacyImage && (sessionLegacyImage.length > 512 || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*@sha256:[a-f0-9]{64}$/.test(sessionLegacyImage))) {
    throw new Error("AX_SESSION_LEGACY_IMAGE must be one immutable image reference with a full sha256 digest");
  }
  const requests = { ...(env.AX_CPU_REQUEST ? { cpu: required("AX_CPU_REQUEST") } : {}), ...(env.AX_MEMORY_REQUEST ? { memory: required("AX_MEMORY_REQUEST") } : {}) };
  const limits = { ...(env.AX_CPU_LIMIT ? { cpu: required("AX_CPU_LIMIT") } : {}), ...(env.AX_MEMORY_LIMIT ? { memory: required("AX_MEMORY_LIMIT") } : {}) };
  let httpProxy: string | undefined;
  if (env.AX_HTTP_PROXY?.trim()) {
    try {
      const url = new URL(env.AX_HTTP_PROXY.trim());
      if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password ||
          url.pathname !== "/" || url.search || url.hash || /[\0\r\n]/.test(env.AX_HTTP_PROXY)) throw new Error();
      httpProxy = url.origin;
    } catch {
      throw new Error("AX_HTTP_PROXY must be a credential-free HTTP(S) proxy origin; keep upstream credentials in the gateway");
    }
  }
  const socksProxyFile = env.AX_SOCKS_PROXY_FILE?.trim();
  if (socksProxyFile && (!path.isAbsolute(socksProxyFile) || /[\0\r\n]/.test(socksProxyFile))) {
    throw new Error("AX_SOCKS_PROXY_FILE must be an absolute server-readable private file path");
  }
  if (socksProxyFile && httpProxy) throw new Error("Configure only one of AX_SOCKS_PROXY_FILE and AX_HTTP_PROXY");
  const insecure = parseBoolean(env.AX_INSECURE);
  const guestAuth = parseAxGuestAuth(env, requiredBy);
  const controlTls = parseAxTlsIdentity(env, { caFile: "AX_CA_FILE", certFile: "AX_CLIENT_CERT_FILE", keyFile: "AX_CLIENT_KEY_FILE", authority: "AX_AUTHORITY" });
  if (insecure && controlTls) throw new Error("AX_INSECURE=true cannot be combined with AX_CA_FILE, AX_CLIENT_CERT_FILE, AX_CLIENT_KEY_FILE or AX_AUTHORITY");
  const workerOptIn = env.AX_TASK_WORKER_OPT_IN?.trim();
  if (env.AX_TASK_WORKER_OPT_IN !== undefined && (/[\x00-\x1f\x7f]/.test(env.AX_TASK_WORKER_OPT_IN) ||
      (workerOptIn && !/^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?$/.test(workerOptIn)))) {
    throw new Error("AX_TASK_WORKER_OPT_IN must be a Kubernetes label value (1–63 characters)");
  }
  const sessionWorkerOptIn = env.AX_SESSION_WORKER_OPT_IN?.trim();
  if (env.AX_SESSION_WORKER_OPT_IN !== undefined && (/[\x00-\x1f\x7f]/.test(env.AX_SESSION_WORKER_OPT_IN) ||
      (sessionWorkerOptIn && !/^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?$/.test(sessionWorkerOptIn)))) {
    throw new Error("AX_SESSION_WORKER_OPT_IN must be a Kubernetes label value (1–63 characters)");
  }
  return {
    address: required("AX_ADDRESS"), guestAddress: required("AX_GUEST_ADDRESS"),
    insecure, guestAuth, ...(controlTls ? { controlTls } : {}), atespace, image: required("AX_RUNNER_IMAGE"), timeoutMs,
    ...(workerOptIn ? { workerOptIn } : {}),
    ...(sessionWorkerOptIn ? { sessionWorkerOptIn } : {}),
    ...(sessionLegacyImage ? { sessionLegacyImage } : {}),
    ...(httpProxy ? { httpProxy } : {}),
    ...(socksProxyFile ? { socksProxyFile } : {}),
    ...(Object.keys(requests).length || Object.keys(limits).length ? { resources: {
      ...(Object.keys(requests).length ? { requests } : {}), ...(Object.keys(limits).length ? { limits } : {}),
    } } : {}),
  };
}

function parseAxTlsIdentity(env: NodeJS.ProcessEnv, names: Record<keyof AxTlsIdentity, string>): AxTlsIdentity | undefined {
  const identity: AxTlsIdentity = {};
  for (const key of ["caFile", "certFile", "keyFile"] as const) {
    const value = env[names[key]]?.trim();
    if (!value) continue;
    if (!path.isAbsolute(value) || /[\0\r\n]/.test(value)) throw new Error(`${names[key]} must be an absolute file path`);
    identity[key] = value;
  }
  const authority = env[names.authority]?.trim();
  if (authority && !/^[A-Za-z0-9_.-]+$/.test(authority)) throw new Error(`${names.authority} must be a hostname`);
  if (authority) identity.authority = authority;
  if ((identity.certFile === undefined) !== (identity.keyFile === undefined)) {
    throw new Error(`${names.certFile} and ${names.keyFile} must be configured together`);
  }
  return Object.keys(identity).length ? identity : undefined;
}

/**
 * Exactly one of two Guest channel modes, decided here so no combination of
 * AX_INSECURE and the other variables can skip the decision:
 * - mtls: AX_GUEST_CLIENT_CERT_FILE + AX_GUEST_CLIENT_KEY_FILE. The channel is
 *   always TLS; AX_INSECURE never applies to it.
 * - isolated-network: AX_GUEST_UNAUTHENTICATED=isolated-network and no Guest
 *   TLS identity. The channel is unauthenticated (TLS or, with AX_INSECURE,
 *   plaintext) and safety rests on the router being reachable only by the server.
 * Anything else refuses to start.
 */
function parseAxGuestAuth(env: NodeJS.ProcessEnv, requiredBy: "RUNNER_BACKEND=ax" | "RUNNER_AX_PROJECTS"): AxGuestAuth {
  const identity = parseAxTlsIdentity(env, {
    caFile: "AX_GUEST_CA_FILE", certFile: "AX_GUEST_CLIENT_CERT_FILE", keyFile: "AX_GUEST_CLIENT_KEY_FILE", authority: "AX_GUEST_AUTHORITY",
  });
  const unauthenticated = env.AX_GUEST_UNAUTHENTICATED;
  if (unauthenticated !== undefined && unauthenticated !== AX_GUEST_UNAUTHENTICATED_ISOLATED) {
    throw new Error(`AX_GUEST_UNAUTHENTICATED accepts only "${AX_GUEST_UNAUTHENTICATED_ISOLATED}"`);
  }
  if (identity && unauthenticated !== undefined) {
    throw new Error("Configure either an AX Guest client certificate or AX_GUEST_UNAUTHENTICATED, not both");
  }
  if (identity?.certFile && identity.keyFile) {
    return { mode: "mtls", certFile: identity.certFile, keyFile: identity.keyFile,
      ...(identity.caFile ? { caFile: identity.caFile } : {}), ...(identity.authority ? { authority: identity.authority } : {}) };
  }
  if (identity) throw new Error("AX_GUEST_CA_FILE and AX_GUEST_AUTHORITY require AX_GUEST_CLIENT_CERT_FILE and AX_GUEST_CLIENT_KEY_FILE");
  if (unauthenticated === AX_GUEST_UNAUTHENTICATED_ISOLATED) return { mode: "isolated-network" };
  throw new Error(`${requiredBy} requires an AX Guest client certificate (AX_GUEST_CLIENT_CERT_FILE and AX_GUEST_CLIENT_KEY_FILE) ` +
    `or AX_GUEST_UNAUTHENTICATED=${AX_GUEST_UNAUTHENTICATED_ISOLATED} for a router reachable only by this server`);
}

function parsePlannotatorMode(value: string | undefined): AppConfig["plannotatorMode"] {
  return value?.trim().toLowerCase() === "remote" ? "remote" : "local";
}

function parseDocsUrl(value: string | undefined): string {
  const configured = value?.trim() || DEFAULT_DOCS_URL;
  let parsed: URL;
  try {
    parsed = new URL(configured);
  } catch {
    throw new Error(`DOCS_URL must be a valid HTTP(S) URL, got "${configured}"`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`DOCS_URL must use http: or https:, got "${parsed.protocol}"`);
  }
  return parsed.toString();
}

/**
 * `INTERACTIVE_LOGIN_COMMAND_CODEX="login --device"` → `{ codex: ["login", "--device"] }`.
 * Returns undefined when no agent was overridden, so the key stays absent from
 * the config object entirely.
 */
function parseInteractiveLoginCommands(
  env: NodeJS.ProcessEnv,
): { interactiveLoginCommands: Partial<Record<AuthConfigurableAgent, string[]>> } | undefined {
  const entries = AUTH_CONFIGURABLE_AGENTS.flatMap((agent) => {
    const raw = env[`INTERACTIVE_LOGIN_COMMAND_${agent.toUpperCase()}`]?.trim();
    const argv = raw ? raw.split(/\s+/).filter(Boolean) : [];
    return argv.length > 0 ? [[agent, argv] as const] : [];
  });
  return entries.length > 0
    ? { interactiveLoginCommands: Object.fromEntries(entries) as Partial<Record<AuthConfigurableAgent, string[]>> }
    : undefined;
}

function parseGitCoAuthorPolicy(value: string | undefined): "required" | "forbid" {
  if (value === undefined || value === "required") return "required";
  if (value === "forbid") return "forbid";
  throw new Error("CI_AGENT_GIT_COAUTHOR_POLICY must be required or forbid");
}

function parsePositiveInteger(value: string | undefined, fallback: number): number {
  if (!value) {
    return fallback;
  }
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function parseWorkspaceBusyConfig(env: NodeJS.ProcessEnv): WorkspaceBusyConfig {
  const retryInitialMs = parsePositiveInteger(
    env.WORKSPACE_BUSY_RETRY_INITIAL_SECONDS,
    DEFAULT_WORKSPACE_BUSY_CONFIG.retryInitialMs / 1_000,
  ) * 1_000;
  const retryMaxMs = parsePositiveInteger(
    env.WORKSPACE_BUSY_RETRY_MAX_SECONDS,
    DEFAULT_WORKSPACE_BUSY_CONFIG.retryMaxMs / 1_000,
  ) * 1_000;
  return {
    retryInitialMs,
    // A cap below the first delay would make the "backoff" shrink; the first delay wins.
    retryMaxMs: Math.max(retryInitialMs, retryMaxMs),
    maxWaitMs: parseNonNegativeInteger(
      env.WORKSPACE_BUSY_MAX_WAIT_MINUTES,
      DEFAULT_WORKSPACE_BUSY_CONFIG.maxWaitMs / 60_000,
    ) * 60_000,
  };
}

/** `.ts,tsx` → [".ts", ".tsx"]; unset or empty means the default list. */
function parseTriviaExtensions(value: string | undefined): readonly string[] {
  const list = parseList(value).map((item) => item.trim().toLowerCase()).filter(Boolean);
  return list.length === 0 ? DEFAULT_TRIVIA_EXTENSIONS : list.map((item) => (item.startsWith(".") ? item : `.${item}`));
}

/** A number in [0, 1]; anything else (blank, out of range, not a number) means the fallback. */
function parseRatio(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") {
    return fallback;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : fallback;
}

function parseNonNegativeInteger(value: string | undefined, fallback: number): number {
  if (value === undefined || value === "") {
    return fallback;
  }
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * The console's GitLab login is configured (all three OAuth settings), which is what GitLabUserAuth.enabled reads. 2.9 R5:
 * the launch gate reads it too, so a refusal never points to console Sessions a deployment without the login cannot open.
 */
export function gitlabUserAuthConfigured(
  config: Pick<AppConfig, "gitlabOAuthClientId" | "gitlabOAuthClientSecret" | "gitlabUserTokenEncryptionKey">,
): boolean {
  return Boolean(config.gitlabOAuthClientId && config.gitlabOAuthClientSecret && config.gitlabUserTokenEncryptionKey);
}

/**
 * consolidation-plan-2026-11 2.8 N1: SERVER_EGRESS_PROXY is `socks5://host:port` with nothing else (credentials go in the
 * private file SERVER_EGRESS_PROXY_AUTH_FILE, read at startup by outbound-http.ts). A malformed value refuses to start rather
 * than quietly going direct. Errors never echo the value.
 */
function serverEgressProxyFromEnv(env: NodeJS.ProcessEnv): { serverEgressProxy?: NonNullable<AppConfig["serverEgressProxy"]> } {
  const raw = env.SERVER_EGRESS_PROXY?.trim();
  const authFile = env.SERVER_EGRESS_PROXY_AUTH_FILE?.trim();
  if (!raw) {
    if (authFile) throw new Error("SERVER_EGRESS_PROXY_AUTH_FILE requires SERVER_EGRESS_PROXY");
    return {};
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("SERVER_EGRESS_PROXY must be a socks5://host:port URL");
  }
  if (url.protocol !== "socks5:" || !url.hostname || !url.port || url.username || url.password ||
      (url.pathname !== "" && url.pathname !== "/") || url.search || url.hash) {
    throw new Error("SERVER_EGRESS_PROXY must be a socks5://host:port URL without credentials, path or query (credentials go in SERVER_EGRESS_PROXY_AUTH_FILE)");
  }
  if (authFile !== undefined && authFile !== "" && (!path.isAbsolute(authFile) || /[\0\r\n]/.test(authFile))) {
    throw new Error("SERVER_EGRESS_PROXY_AUTH_FILE must be an absolute server-readable private file path");
  }
  return { serverEgressProxy: { url: `socks5://${url.host}`, ...(authFile ? { authFile } : {}) } };
}
